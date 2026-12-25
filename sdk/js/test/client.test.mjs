import assert from "node:assert/strict";
import { test } from "node:test";
import { connection, FakeSocket, nextSocket, person, tick } from "./fake.mjs";
import { Condensate } from "../dist/index.js";

async function connected(options = {}) {
  const c = new Condensate({ gameId: "my-game", connection, ...options });
  const n = FakeSocket.opened.length + 1;
  const ready = c.connect();
  const ws = await nextSocket(n);
  ws.serve();
  await ready;
  return [c, ws];
}

test("connects as the right game, and says who's playing", async () => {
  const [c, ws] = await connected();
  const url = new URL(ws.url);
  assert.equal(url.searchParams.get("token"), "t&k");
  assert.equal(url.searchParams.get("game"), "my-game");
  assert.deepEqual(c.state.user, { username: "ann", displayName: "Ann" });
  const [, launched] = await connected({ connection: { ...connection, game: "launched" } });
  assert.equal(new URL(launched.url).searchParams.get("game"), "launched", "Condensate knows better which game it started");
});

test("explains why it can't connect", async () => {
  const c = new Condensate({ gameId: "nope", connection });
  const n = FakeSocket.opened.length + 1;
  const ready = c.connect();
  const ws = await nextSocket(n);
  ws.event({ op: "error", message: "Condensate has no game called nope" });
  ws.close();
  await assert.rejects(ready, /no game called nope/);
  assert.equal(c.state.status, "disconnected");
  assert.match(c.state.error, /no game called nope/);
  await assert.rejects(new Condensate({ gameId: "g", connection: () => null }).connect(), /find Condensate/);
  await assert.rejects(new Condensate({ connection }).connect(), /gameId/);
});

test("disconnecting right after connecting leaves nothing behind", async () => {
  const c = new Condensate({ gameId: "g", connection });
  const first = c.connect();
  c.disconnect();
  await assert.rejects(first);
  assert.equal(c.state.status, "disconnected");
  const n = FakeSocket.opened.length + 1;
  const second = c.connect();
  (await nextSocket(n)).serve();
  await second;
  assert.equal(c.state.status, "connected");
});

test("lobbies: create, members come and go, close", async () => {
  const [c, ws] = await connected();
  const events = [];
  for (const e of ["memberJoined", "memberLeft", "lobbyLeft"]) c.on(e, (v) => events.push([e, v.id ?? v]));
  const lobby = await c.createLobby({ maxMembers: 3, inviteOnly: true, data: { map: "dock" } });
  assert.deepEqual([lobby.maxMembers, lobby.inviteOnly, lobby.data.map, c.state.isHost, c.state.me.id], [3, true, "dock", true, 1]);
  const before = c.state;
  ws.event({ op: "member_joined", member: person(2, "ben") });
  assert.equal(c.state.lobby.members.length, 2);
  assert.equal(before.lobby.members.length, 1, "old snapshots don't change");
  ws.event({ op: "member_left", member: 2 });
  ws.event({ op: "lobby_closed", reason: "host_left" });
  assert.equal(c.state.lobby, null);
  assert.deepEqual(events, [["memberJoined", 2], ["memberLeft", 2], ["lobbyLeft", "host_left"]]);
  await assert.rejects(c.invite("zed"), /isn't one of your friends/);
});

test("messages: JSON and bytes, both ways", async () => {
  const [c, ws] = await connected();
  assert.throws(() => c.broadcast("hi"), /Join a lobby/);
  await c.createLobby();
  const got = [];
  c.on("message", (m) => got.push(m));
  c.broadcast({ x: 1 });
  let f = ws.sent.at(-1);
  assert.deepEqual([...f.slice(0, 7)], [0, 0, 0, 0, 0, 2, 1]);
  assert.equal(new TextDecoder().decode(f.slice(7)), '{"x":1}');
  c.send(2, new Uint8Array([9, 8]), { reliable: false, channel: 3 });
  f = ws.sent.at(-1);
  assert.deepEqual([...f], [2, 0, 0, 0, 3, 1, 0, 9, 8]);
  assert.throws(() => c.send(1, "me"), /That's you/);
  assert.throws(() => c.send(0, "all"), /broadcast/);
  assert.throws(() => c.broadcast(undefined), /JSON/);
  ws.json(2, { hello: true });
  ws.packet(2, new Uint8Array([0, 5, 6]), 7);
  assert.deepEqual(got[0].data, { hello: true });
  assert.deepEqual([...got[1].data], [5, 6]);
  assert.equal(got[1].channel, 7);
  // Unreliable messages give way when the connection is backed up; reliable ones don't.
  ws.bufferedAmount = 5e6;
  const n = ws.sent.length;
  c.broadcast(1, { reliable: false });
  assert.equal(ws.sent.length, n);
  c.broadcast(1);
  assert.equal(ws.sent.length, n + 1);
});

test("messages wait, in order, until something listens", async () => {
  const [c, ws] = await connected();
  await c.createLobby();
  ws.json(2, 1);
  ws.json(2, 2);
  const got = [];
  c.on("message", (m) => got.push(m.data));
  ws.json(2, 3);
  await tick();
  ws.json(2, 4);
  assert.deepEqual(got, [1, 2, 3, 4]);
});

test("accepting an invite joins the lobby, unless the game handles it", async () => {
  const [c, ws] = await connected();
  ws.event({ op: "join_requested", lobby: "INV" });
  await tick();
  assert.equal(c.state.lobby.id, "INV");
  const [d, ws2] = await connected({ autoJoin: false });
  ws2.event({ op: "join_requested", lobby: "INV" });
  await tick();
  assert.equal(d.state.lobby, null);
  const asked = [];
  d.on("joinRequested", (id) => asked.push(id));
  await tick();
  assert.deepEqual(asked, ["INV"], "even when it arrived before the game listened");
});

test("losing the app ends the lobby and fails what was waiting", async () => {
  const [c, ws] = await connected();
  await c.createLobby();
  ws.onsend = null;
  const asking = c.listFriends();
  ws.close();
  await assert.rejects(asking, /Lost the connection/);
  assert.deepEqual([c.state.status, c.state.lobby], ["disconnected", null]);
  assert.match(c.state.error, /Lost the connection/);
});

test("feedback recordings", async () => {
  const [c, ws] = await connected({ captureScreenshot: async () => new Uint8Array([0xff, 0xd8]), feedbackContext: () => ({ level: 2 }) });
  await c.createLobby();
  await c.takeScreenshot();
  assert.ok(!ws.sent.some((m) => m[5] === 4), "nothing is sent unless recording");
  ws.event({ op: "feedback", session: "s1", by: { username: "ann", display_name: "Ann" } });
  assert.equal(c.state.recording, true);
  await c.takeScreenshot("here");
  const f = ws.sent.at(-1);
  const len = new DataView(f.buffer).getUint32(6, true);
  const meta = JSON.parse(new TextDecoder().decode(f.slice(10, 10 + len)));
  assert.deepEqual([f[5], meta.note, meta.context.level, ...f.slice(10 + len)], [4, "here", 2, 0xff, 0xd8]);
  ws.event({ op: "room_feedback", session: "s2", by: "Ben" });
  ws.event({ op: "feedback", session: null, by: { display_name: "Ann" } });
  assert.equal(c.state.recording, true, "the voice room still records");
  ws.event({ op: "room_feedback", session: null, by: "Ben" });
  assert.equal(c.state.recording, false);
});

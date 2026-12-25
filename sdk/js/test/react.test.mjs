import assert from "node:assert/strict";
import { test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
GlobalRegistrator.register({ url: "http://localhost/" });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { connection, FakeSocket, person, tick } = await import("./fake.mjs");
const { act, createElement: h, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { CondensateProvider, useCondensate, useLobbies, useMessage } = await import("../dist/react.js");

test("a StrictMode game: connect, lobby, members, messages, recording, unmount", async () => {
  const seen = [];
  let api;
  function Game({ round }) {
    api = useCondensate();
    const [lobbies] = useLobbies();
    useMessage((m) => seen.push([round, m.member?.displayName, m.data]));
    return h("p", null, `${api.status} ${api.lobby?.members.map((m) => m.displayName).join("+") ?? "no lobby"} ${lobbies.length}`);
  }
  const page = document.createElement("div");
  document.body.append(page);
  const root = createRoot(page);
  const render = (round) => act(() => root.render(h(StrictMode, null, h(CondensateProvider, { gameId: "g", connection }, h(Game, { round })))));
  await render(1);
  await act(() => tick(5));
  // StrictMode mounts twice; only the second connection stays.
  const open = FakeSocket.opened.filter((s) => !s.closed);
  assert.equal(open.length, 1);
  const ws = open[0];
  await act(() => ws.serve());
  await act(() => tick(5));
  assert.equal(page.textContent, "connected no lobby 1");
  await act(() => api.createLobby());
  await act(() => ws.event({ op: "member_joined", member: person(2, "ben") }));
  assert.equal(page.textContent, "connected Ann+Ben 1");
  ws.json(2, "a");
  await tick();
  await render(2);
  ws.json(2, "b");
  assert.deepEqual(seen, [[1, "Ben", "a"], [2, "Ben", "b"]], "each message once, seen by the latest handler");

  await act(() => ws.event({ op: "feedback", session: "s", by: { display_name: "Ben" } }));
  assert.equal(document.body.children.length, 2, "the recording indicator shows");
  await act(() => root.unmount());
  await tick();
  assert.ok(ws.closed);
  assert.equal(document.body.children.length, 1, "and goes away with the game");
});

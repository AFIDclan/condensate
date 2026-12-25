// Two copies of the desktop app on one network, plus a player who can only reach the server, run by
// scripts/play-test.sh. The games use the JavaScript SDK (sdk/js, built).
// Usage: node scripts/lan-test.mjs <server url> <server pid> <game> <carol token> <alice's game-api.json> <bob's game-api.json>
// To prove packets skip the server, this pauses the server's process while the games talk.
import { readFileSync } from "node:fs";
import { Condensate } from "../sdk/js/dist/index.js";

const [server, pid, gameId, carolToken, aliceApp, bobApp] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
function check(ok, what) {
  console.log(`${ok ? "ok" : "FAIL"}: ${what}`);
  if (!ok) failed = true;
}
async function until(f, ms = 10000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) if (f()) return true;
  return false;
}
async function player(connection) {
  const c = new Condensate({ gameId, connection });
  await c.connect();
  c.got = [];
  c.on("message", (m) => c.got.push([m.from, m.data]));
  return c;
}
const app = (file) => JSON.parse(readFileSync(file, "utf8"));
const has = (c, from, data) => c.got.filter((m) => m[0] === from && m[1] === data).length;
const pause = () => process.kill(Number(pid), "SIGSTOP");
const resume = () => process.kill(Number(pid), "SIGCONT");

try {
  const alice = await player(app(aliceApp));
  const bob = await player(app(bobApp));
  const carol = await player({ api: `${server.replace(/^http/, "ws")}/api/v1/play`, token: carolToken });
  check(alice.state.user.username === "alice" && bob.state.user.username === "bob", "the SDK connects through each player's app");

  const lobby = await alice.createLobby({ maxMembers: 4, data: { map: "dock" } });
  check((await bob.listLobbies()).some((l) => l.id === lobby.id), "bob's game lists alice's lobby");
  await bob.joinLobby(lobby.id);
  await carol.joinLobby(lobby.id);
  await until(() => alice.state.lobby.members.length === 3);
  check(bob.state.lobby.data.map === "dock" && alice.state.lobby.members.length === 3, "bob and carol join");

  // Number messages from before the link is up until well after: none lost, repeated or reordered.
  for (let i = 0; i < 300; i++) {
    alice.broadcast(i);
    bob.send(1, i);
    await sleep(5);
  }
  const inOrder = (c, from) => {
    const n = c.got.filter((m) => m[0] === from).map((m) => m[1]);
    return n.length === 300 && n.every((x, i) => x === i);
  };
  await until(() => inOrder(bob, 1) && inOrder(carol, 1) && inOrder(alice, 2), 3000);
  check(inOrder(bob, 1) && inOrder(alice, 2), "alice and bob get each other's messages once, in order, while the link comes up");
  check(inOrder(carol, 1), "so does carol, through the server");

  // With the server stopped, only a direct link can deliver.
  pause();
  try {
    const start = performance.now();
    alice.broadcast("paused");
    bob.send(1, "paused too", { reliable: false });
    const direct = await until(() => has(bob, 1, "paused") && has(alice, 2, "paused too"), 2000);
    check(direct, `alice and bob still reach each other with the server paused (${(performance.now() - start).toFixed(1)} ms)`);
    check(!has(carol, 1, "paused"), "carol, who needs the server, waits");
  } finally {
    resume();
  }
  check(await until(() => has(carol, 1, "paused")), "carol gets it once the server is back");
  carol.send(2, "from afar");
  check(await until(() => has(bob, 3, "from afar")), "carol reaches bob through the server");
  await sleep(300);
  check(has(bob, 1, "paused") === 1 && has(carol, 1, "paused") === 1, "nobody gets it twice");

  // Leaving: what was sent just before still arrives, and the host closes the lobby.
  const left = [];
  bob.on("lobbyLeft", (r) => left.push(r));
  alice.broadcast("bye");
  alice.leaveLobby();
  check(await until(() => left.length), "bob hears the lobby closed");
  check(has(bob, 1, "bye") === 1 && left[0] === "host_left", "after alice's last message");
  for (const c of [alice, bob, carol]) c.disconnect();
} catch (e) {
  try {
    resume();
  } catch {}
  console.log(`FAIL: ${e.stack}`);
  failed = true;
}
console.log(failed ? "LAN test FAILED" : "LAN test passed");
process.exit(failed ? 1 : 0);

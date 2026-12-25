# Condensate multiplayer for JavaScript and React

This package lets players start or join a game with their Condensate friends. Condensate creates the lobbies, sends the invites and carries the messages, so you don't need to run a server or set up port forwarding. Players in a lobby also get voice chat, and playtests can be recorded for feedback.

It works in any page or in Node, with or without React. Condensate launches programs, not web pages, so ship a web game in [Electron](#electron) or [Tauri](#tauri).

## Install

The package isn't on npm. Download it from your Condensate server into the game's repo, and install that file:

```sh
mkdir -p vendor
curl -o vendor/condensate-js.tgz https://<server address>/download/condensate-js.tgz
npm install ./vendor/condensate-js.tgz
```

Commit the file, so everyone who builds the game gets the same version. To update, download it again and rerun the `npm install`.

## React

Put the provider around your game:

```jsx
import { CondensateProvider } from "condensate-multiplayer/react";

<CondensateProvider gameId="my-game">
  <Game />
</CondensateProvider>
```

`gameId` is your game's id in Condensate (shown in Studio). It is used while developing: when Condensate starts the game, it says which one it is.

```jsx
import { useState } from "react";
import { useCondensate, useLobbies, useMessage } from "condensate-multiplayer/react";

function Game() {
  const { status, error, connect, lobby, isHost, createLobby, joinLobby, leaveLobby, broadcast } = useCondensate();
  const [lobbies] = useLobbies();
  const [log, setLog] = useState([]);

  useMessage(({ member, data }) => {
    if (data.type === "chat") setLog((l) => [...l, `${member?.displayName}: ${data.text}`]);
  });

  if (error) return <p>{error} <button onClick={() => connect().catch(() => {})}>Try again</button></p>;
  if (status !== "connected") return <p>Connecting…</p>;
  if (!lobby)
    return (
      <>
        <button onClick={() => createLobby({ maxMembers: 4 })}>Host a game</button>
        {lobbies.map((l) => (
          <button key={l.id} onClick={() => joinLobby(l.id)}>Join {l.host.displayName}</button>
        ))}
      </>
    );
  return (
    <>
      <ul>{lobby.members.map((m) => <li key={m.id}>{m.displayName}{m.isHost && " (host)"}</li>)}</ul>
      {log.map((line, i) => <p key={i}>{line}</p>)}
      <button onClick={() => broadcast({ type: "chat", text: "hi" })}>Say hi</button>
      <button onClick={leaveLobby}>{isHost ? "Close the lobby" : "Leave"}</button>
    </>
  );
}
```

When a player clicks **Join** on a friend in Condensate, or accepts an invite, the game joins that lobby by itself and `lobby` is set. To decide yourself, pass `autoJoin={false}` and handle `useCondensateEvent("joinRequested", (lobbyId) => ...)`.

| Hook | |
|---|---|
| `useCondensate()` | The state and the actions below. Re-renders when the state changes, not on messages. |
| `useMessage(handler)` | Runs on every message from another player. |
| `useCondensateEvent(event, handler)` | Runs on any event below. |
| `useLobbies(seconds = 5)`, `useFriends(seconds = 5)` | `[list, refresh]`, checked again every few seconds. |
| `useCondensateClient()` | The client itself, for a game loop that shouldn't re-render. |

## Without React

```js
import { Condensate } from "condensate-multiplayer";

const condensate = new Condensate({ gameId: "my-game" });
condensate.on("message", ({ from, data }) => console.log(from, data));
await condensate.connect();
await condensate.createLobby({ maxMembers: 4, data: { map: "docks" } });
condensate.broadcast({ type: "ready" });
```

## Reaching the Condensate app

The game talks to the Condensate app on the player's PC, so the app has to be running and logged in. How the page finds it depends on where it runs.

### Vite, while developing

```js
// vite.config.js
import condensate from "condensate-multiplayer/vite";

export default defineConfig({ plugins: [react(), condensate()] });
```

Then open the game at `http://localhost:5173`. The plugin only answers pages on this PC, and does nothing in a build.

### Electron

In the main process, before creating windows:

```js
const { setupCondensate } = require("condensate-multiplayer/electron");
setupCondensate();
```

Pages need nothing else, and feedback screenshots show the whole window. If your windows use their own session, pass it: `setupCondensate({ session })`.

### Tauri

Pass the environment variables Condensate sets to the page, before its own scripts run:

```rust
let var = |name| std::env::var(name).ok();
let connection = serde_json::json!({
    "api": var("CONDENSATE_API"),
    "token": var("CONDENSATE_TOKEN"),
    "game": var("CONDENSATE_GAME"),
});
tauri::Builder::default().plugin(
    tauri::plugin::Builder::<tauri::Wry>::new("condensate")
        .js_init_script(format!("window.__CONDENSATE__ = {connection};"))
        .build(),
)
```

With `tauri dev`, the Vite plugin above does the job.

### Content Security Policy

If your page sets one, allow the connection to the app: `connect-src 'self' ws://127.0.0.1:*`.

## Messages

`broadcast(data)` sends to everyone else in the lobby, and `send(memberId, data)` to one member. `data` is anything `JSON.stringify` can write, or a `Uint8Array`, which arrives as one. A message can be up to 1 MB.

Messages always arrive, in order. For things sent many times a second, like positions, pass `{ reliable: false }`: a late or lost message is then skipped instead of holding up newer ones. Unreliable messages can overtake reliable ones.

**Let the host decide.** Member 1 is the host. The simplest design that stays in sync is for players to send what they want to do to the host (`send(1, action)`), and for the host to update the game and broadcast the result. You don't get your own broadcasts, so the host also applies the result itself. Someone who joins late has missed earlier messages: have the host send them the current state on `memberJoined`.

**Check what you receive.** Messages come straight from other players' games.

## API

| Method | |
|---|---|
| `connect()` / `disconnect()` | The React provider calls these. Call `connect()` again to retry. |
| `createLobby({ maxMembers = 8, inviteOnly = false, data = {} })` | Become the host of a new lobby (up to 64 members). Friends see a **Join** button in Condensate unless `inviteOnly`. |
| `joinLobby(id)` | |
| `leaveLobby()` | If the host leaves, the lobby closes for everyone. |
| `invite(username)` | They get a notification in Condensate with a **Join** button. |
| `listLobbies()` | Lobbies for this game that you can join. |
| `listFriends()` | Your friends, with their `status` and a `lobby` of theirs you can join. |
| `setLobbyData(data)`, `kick(memberId)` | Host only. |
| `broadcast(data, options)`, `send(memberId, data, options)` | `options`: `{ reliable = true, channel = 0 }`. |
| `setFeedback(on)` | Host only: start or stop a feedback recording. |
| `takeScreenshot(note)` | What F12 does, for a "report a problem" button of your own. |
| `on(event, handler)` | Returns a function that stops it. |

Those that return promises reject with an `Error` you can show to the player.

**State** (`condensate.state`, or from `useCondensate()`): `status`, `user`, `lobby` (`id`, `members`, `maxMembers`, `inviteOnly`, `data`), `me`, `isHost`, `recording`, `error`.

**Events:** `change`, `connected`, `disconnected`, `lobbyJoined`, `lobbyLeft`, `memberJoined`, `memberLeft`, `lobbyData`, `message`, `joinRequested`, `recording`, `screenshot`, `error`. The TypeScript types say what each one carries.

## Voice chat and feedback recordings

**Voice chat needs no code.** The Condensate app runs it for everyone in the lobby.

The host can **record feedback** for a playtest, from the app's voice panel or with `setFeedback(true)`. Everyone's voice chat is then saved and transcribed, and players press **F12** to save a screenshot of a moment they want to point out. The package shows a "● REC" indicator while recording. Read the result with `condensate feedback pull <game>`.

These options go to `new Condensate({...})` or `<CondensateProvider>`:

| Option | |
|---|---|
| `feedbackContext` | A function returning an object about the current moment (level, position, ...), saved with each screenshot. |
| `screenshotKey` | Default `"F12"`; `null` for none. |
| `captureScreenshot` | A function returning a JPEG. Needed for a game drawn with HTML outside Electron: by default, screenshots there show the page's largest `<canvas>`. |

## Notes

- **Routing:** messages between players on the same network go straight from one PC to the other. The rest go through the Condensate server. Each pair of players gets the best route it can, so one remote player doesn't slow down the others. Games don't need to do anything.
- **Testing alone:** open the game twice. Both log in as you, and you're allowed to join your own lobby.

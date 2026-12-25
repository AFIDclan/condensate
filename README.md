# Condensate

A self-hosted game launcher for sharing games with friends. It has accounts, friends, chat and online status, a library, a store, and fast incremental updates. Publishing is designed to be easy for AI agents.

Friends install the app (Windows or Linux) from `<server>/download/` and create an account with an invite code.

## Layout

| Path | What |
|---|---|
| `crates/core` | Manifest format, content-defined chunking, install/update engine, and API types shared by everything. |
| `crates/sdk` | HTTP client, push/pull/launch, and the login file shared by the CLI and the app. |
| `crates/lan` | Direct connections between players on the same network. |
| `crates/server` | `condensate-server`: axum + SQLite. Chunks and images are stored on disk; a WebSocket hub handles presence and chat. |
| `crates/cli` | `condensate`: publish, install/update, launch, and manage games. Shipped inside the app's installer. |
| `client/` | Tauri 2 + React desktop app: Library, Store, Friends, Studio, Account. |
| `sdk/godot/` | Godot 4 multiplayer addon (`addons/condensate`) and a demo project. |
| `sdk/js/` | Multiplayer package for JavaScript and React games. |
| `deploy/` | systemd units (server and nightly maintenance) and deploy scripts. |
| `docs/PUBLISHING.md` | How to publish a game (written for agents too). |

## How updates work

Each build is split into content-defined chunks (FastCDC, about 1 MiB on average). Each chunk is identified by its BLAKE3 hash and stored once on the server, compressed with zstd.

A version's manifest lists each file's chunks. To update, the client:
1. Downloads only the chunks it can't copy from files it already has.
2. Assembles the changed files in `.condensate/staging`.
3. Swaps them into place.

Interrupted updates resume where they stopped. `condensate pull --repair` re-checks every file on disk.

## One login for the app and the CLI

Both the app and the CLI read and write `<config dir>/com.condensate.app/settings.json`, so logging in or out in one does it for both. When the CLI needs a login and has none, it opens the app (which runs as a single instance) and waits for you to log in. Build agents use `CONDENSATE_TOKEN` and `CONDENSATE_SERVER` instead.

## Development

The Rust workspace builds and tests on Linux (the dev server is `oort`):

```sh
deploy/sync.sh                                         # copy source to oort:~/condensate
ssh oort-tunnel 'cd ~/condensate && cargo test && bash scripts/e2e.sh'
deploy/deploy-server.sh                                # release build, install systemd units, restart
```

## Multiplayer

Games get lobbies, friend invites and a packet relay without running a server. Each game connects to the Condensate app on the same PC over a local WebSocket. The app logs the game in and forwards its traffic to the server's `/api/v1/play` socket, so the game never sees the user's login token.

**Players on the same network** connect directly, so their traffic doesn't go to the server and back. Each pair of players picks its own route: at a LAN party with one remote player, everyone in the room talks directly and only the remote player's packets are relayed. Lobbies, invites and voice recording still go through the server.

- The apps in a lobby tell each other their LAN addresses through the server, then connect over QUIC. The server also passes on each app's certificate fingerprint, so nobody else on the network can pose as a player.
- Nothing is lost or repeated when a pair switches route, and reliable packets stay in order. If a direct link drops, the pair goes back to the relay.
- It needs no setup or firewall exception. A network that isolates its devices from each other (some guest Wi-Fi) just keeps using the relay.
- The voice panel shows "LAN" next to directly connected players. To turn it off, start the app with `CONDENSATE_LAN=off`.

- **Protocol:** `crates/core/src/play.rs`
- **Server side:** `crates/server/src/play.rs`
- **App side:** `client/src-tauri/src/game_api.rs`, with the direct links in `crates/lan`
- **Godot addon:** `sdk/godot`
- **JavaScript and React package:** `sdk/js` (see its [README](sdk/js/README.md)); `npm test` there runs its tests
- **Tests:** `bash scripts/play-test.sh` on oort. Set `APP=target/debug/condensate-client` to also run two copies of the app playing over the LAN. Set `GODOT=/path/to/godot` to also run three headless Godot copies playing together.

Lobbies also get **voice chat**, run by the app with no game code. Friends can also start a **voice room** from the Friends page: voice without a game, which keeps running while they play. The host can start a **feedback recording**: per-player voice transcripts (Whisper on the server) plus F12 screenshots, for the game's developers or their AI agent (`condensate feedback pull <game>`). See [docs/FEEDBACK.md](docs/FEEDBACK.md), including the one-time `deploy/install-whisper.sh` setup.

## Collaborators

A game's owner can give friends full access to it: **Studio → the game → Collaborators**, or

```sh
condensate game collaborators my-game --add bob      # or --remove bob; neither lists them
```

A collaborator can do everything the owner can: publish and delete versions, edit the store page, pull and push the source, read playtest feedback, and make publish tokens for the game. Only the owner can add and remove people. A collaborator can leave. Removing someone also stops their tokens for the game.

## Source code (git)

Each game has a private git repository on the server at `<server>/git/<game id>.git`, created the first time it's used. Only the game's owner and collaborators can read or push, whatever the game's visibility.

```sh
condensate git connect my-game     # in a repo: adds the remote `condensate` and sets up the login
git push -u condensate HEAD
condensate git clone my-game       # on another computer
```

**Studio → Source code** does the same with a folder picker.

- **Login:** `connect` and `clone` tell git (in your global config, for this server only) to ask `condensate git credential`, which answers with the Condensate login. Without the CLI, git asks for your Condensate username and password. Publish tokens are refused.
- **Large files:** Git LFS works with no extra setup (`git lfs track "*.png"`). File locking isn't supported.
- **Speed:** git goes through the main address, not the direct one, whose certificate git wouldn't accept.
- **Code:** `crates/server/src/git.rs` (checks the caller, then runs `git http-backend`; handles LFS itself) and `crates/sdk/src/git.rs`. `scripts/e2e.sh` tests it.

## Desktop client

```sh
cd client
npm install
npm run tauri dev      # run with hot reload (also builds the bundled CLI)
npm run release        # signed installer + update feed, uploaded to the server
```

`npm run release` builds Windows on this machine and Linux on oort (over ssh), then uploads these to `<server>/download/`:
- **Windows:** `Condensate_<version>_x64-setup.exe`, plus `Condensate-setup.exe` (the link to share)
- **Linux:** the AppImage (`Condensate-x86_64.AppImage`) and a .deb (`Condensate-amd64.deb`); both update themselves
- the multiplayer packages: `condensate-godot.zip` and `condensate-js.tgz`
- `latest.json`, which installed apps check to update themselves
- a small download page

Bump `version` in `client/src-tauri/tauri.conf.json` before each release. To build just one platform, use `npm run release -- --only linux` (or `--only windows`). The other platform stays in `latest.json` only if it is on the same version. `npm run release -- --only page` just rebuilds the download page.

On Linux, the .deb puts the `condensate` CLI in `/usr/bin`. The AppImage copies it to `~/.local/bin` each time it starts.

**Linux build host setup (once):** install Rust, unpack Node 22.12 or newer into `~/.local/node`, then run `sudo apt install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev libssl-dev patchelf build-essential file`. The signing key is passed to the remote build over ssh and is never stored there.

- **Signing key:** updates are signed with `~/.tauri/condensate.key`. **Back this file up.** Without it, installed apps can't be updated; they would need reinstalling with a new key.
- **Installer behaviour:** it installs per user with no admin prompt, and puts `condensate` on the user's PATH (`condensate setup add-to-path`).
- **Build requirements:** Rust and Node on every OS. Windows also needs the MSVC C++ build tools and WebView2. Linux needs the WebKitGTK packages listed at https://tauri.app/start/prerequisites/.

## Android app

A phone companion in `android/`: browse the store and your library, add games to the library, chat with friends, and create and share invite codes. No downloads or voice. The UI is `client/mobile.html` (`client/src/mobile/`, styled like the desktop). It runs in a WebView, and the server API goes through a small Java bridge (`MainActivity.java`) because the server sends no CORS headers.

```sh
cd client && npm run build:mobile          # builds the page into android/app/src/main/assets/www
cd ../android && ./gradlew assembleRelease # needs JAVA_HOME (Android Studio's jbr) and local.properties with sdk.dir
adb install -r app/build/outputs/apk/release/app-release.apk
```

`npx vite --config vite.mobile.config.ts` (in `client/`) serves the page at localhost:1430 for a desktop browser, proxying the server.

Releases: `npm run release` builds the APK too when the Android SDK is installed, and `npm run release -- --only android` publishes just the APK and the download page. People get it from the download page as `Condensate.apk`, and phones see it as the main button. It's signed with this computer's Android debug key: an APK built on another computer won't install over it until the old app is uninstalled.

## Server operations (on oort)

- **Service:** `systemctl status condensate`. Logs: `journalctl -u condensate -f`.
- **Data:** `/home/sean/condensate-server/data`. It holds:
  - `condensate.db`
  - `chunks/` and `images/`
  - `downloads/` (public: installer and update feed)
  - `repos/` and `lfs/` (games' git repositories and their large files)
  - `backups/`
- **Nightly maintenance (04:30):** `condensate-maintenance.timer` snapshots the database into `backups/`, keeping 14, then deletes chunks and images that nothing references. Run it by hand with `sudo systemctl start condensate-maintenance`.
  - The snapshots don't include `repos/`, `lfs/` or `chunks/`. Clones hold a repository's full history, but only the LFS files they have checked out.
- **Network:** the server listens on `127.0.0.1:8470`. Public access comes through Tailscale Funnel; WebSockets work through it. This is the main address, which apps log in to.
- **Direct address:** router port 7755 (TCP) is forwarded to oort, and the server serves the same API there over TLS. Downloads, uploads, the live connection and game traffic use it when it answers, and go through the main address otherwise. There's no domain, so the certificate is self-signed (`data/direct/`). The server advertises its fingerprint in `/api/v1/server`, which apps fetch over the main address, and they accept only that certificate. The server looks up its public IP every 10 minutes, so a new home IP is picked up automatically.
  - **Firewall:** Tailscale's rules drop connections from `100.64.0.0/10`, the range ISPs use for carrier-grade NAT, which includes oort's own ISP. `condensate-firewall.service` (installed by `deploy-server.sh`) puts an ACCEPT rule for 7755 in front of them at boot and whenever tailscaled starts.
  - **Check it:** `curl -k https://<public ip>:7755/api/v1/server`. In the app, **Account → This computer → Connection** says "Direct" when it's in use.
- **Settings:** in `/home/sean/condensate-server/condensate.env`: `CONDENSATE_NAME`, `CONDENSATE_DIRECT_PORT=7755` (turns on the direct address), and optionally `CONDENSATE_DIRECT_URL` to advertise a fixed address instead of the looked-up IP.
- **Admin commands:**
  ```sh
  export CONDENSATE_DATA_DIR=~/condensate-server/data
  ~/condensate-server/bin/condensate-server invite
  ~/condensate-server/bin/condensate-server reset-password <user>
  ~/condensate-server/bin/condensate-server gc --dry-run
  ~/condensate-server/bin/condensate-server backup
  ```
- **Accounts:** every account needs an invite code. The first one comes from `condensate-server invite`, and the first account becomes admin. After that, users invite friends from the app (**Account → Invite friends**, or your picture in the Android app) or with `condensate invite create`.

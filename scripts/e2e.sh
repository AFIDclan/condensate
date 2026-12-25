#!/usr/bin/env bash
# End-to-end smoke test: throwaway server, register, push, pull, incremental update, repair, git.
# Run from the repo root on Linux after `cargo build`.
set -euo pipefail

BIN="$(pwd)/target/debug"
WORK="$(mktemp -d)"
PORT=18470
export CONDENSATE_SERVER="http://127.0.0.1:$PORT"
export XDG_CONFIG_HOME="$WORK/config"      # keep the CLI login out of the real config
export CONDENSATE_PASSWORD="correct horse battery"
trap 'kill $SERVER_PID 2>/dev/null || true; rm -rf "$WORK"' EXIT

CONDENSATE_BIND="127.0.0.1:$PORT" CONDENSATE_DATA_DIR="$WORK/server" \
  "$BIN/condensate-server" serve >"$WORK/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 300); do curl -sf "$CONDENSATE_SERVER/" >/dev/null && break; sleep 0.1; done

cs() { "$BIN/condensate" "$@"; }

echo "== accounts"
if cs register mallory 2>/dev/null; then echo "FAIL: registered without invite"; exit 1; fi
BOOT=$(CONDENSATE_DATA_DIR="$WORK/server" "$BIN/condensate-server" invite 2>/dev/null)
cs register alice --display-name "Alice" --invite "$BOOT"
INVITE=$(cs invite create)
cs logout >/dev/null
XDG_CONFIG_HOME="$WORK/bob" cs register bob --invite "$INVITE"
if XDG_CONFIG_HOME="$WORK/carol" cs register carol --invite "$INVITE" 2>/dev/null; then
  echo "FAIL: invite was reusable"; exit 1
fi
# Forgot password: the invite code an account was made with sets a new one; an unused or unknown code doesn't.
SPARE=$(XDG_CONFIG_HOME="$WORK/bob" cs invite create)
if CONDENSATE_PASSWORD="another new password" XDG_CONFIG_HOME="$WORK/x" cs reset-password --invite "$SPARE" 2>/dev/null; then
  echo "FAIL: an unused invite reset a password"; exit 1
fi
CONDENSATE_PASSWORD="bob's new password" XDG_CONFIG_HOME="$WORK/bob2" cs reset-password --invite "$INVITE" | grep -q "logged in as bob" \
  || { echo "FAIL: reset with the invite code"; exit 1; }
if XDG_CONFIG_HOME="$WORK/bob" cs whoami 2>/dev/null; then echo "FAIL: old session survived the reset"; exit 1; fi
if XDG_CONFIG_HOME="$WORK/bob3" cs login bob 2>/dev/null; then echo "FAIL: old password still works"; exit 1; fi
CONDENSATE_PASSWORD="bob's new password" XDG_CONFIG_HOME="$WORK/bob" cs login bob >/dev/null
cs login alice

echo "== publish v1"
cs game create demo --title "Demo Game" --summary "A test"
mkdir -p "$WORK/build/data"
head -c 30000000 /dev/urandom >"$WORK/build/data/game.pck"
printf '#!/bin/sh\necho "demo game running from $(pwd)"\n' >"$WORK/build/run.sh"
cat >"$WORK/condensate.toml" <<EOF
game = "demo"
[[build]]
platform = "linux-x64"
dir = "build"
exe = "run.sh"
EOF
cs push --config "$WORK/condensate.toml" -m "First release"

echo "== bob installs"
export XDG_CONFIG_HOME_BOB="$WORK/bob"
XDG_CONFIG_HOME="$WORK/bob" cs game search demo
XDG_CONFIG_HOME="$WORK/bob" cs game add demo
XDG_CONFIG_HOME="$WORK/bob" cs pull demo "$WORK/install"
XDG_CONFIG_HOME="$WORK/bob" cs launch "$WORK/install"
cmp "$WORK/build/data/game.pck" "$WORK/install/data/game.pck"

echo "== publish v2 with a small patch inside the big file"
printf 'PATCHED' | dd of="$WORK/build/data/game.pck" bs=1 seek=15000000 conv=notrunc status=none
echo "new level" >"$WORK/build/data/level2.txt"
PUSH=$(cs --json push --config "$WORK/condensate.toml" -m "Added level 2, fixed a crash")
echo "$PUSH" | grep -E '"(version|uploaded_chunks|total_chunks|uploaded_bytes)"'

echo "== bob updates"
PULL=$(XDG_CONFIG_HOME="$WORK/bob" cs --json pull demo "$WORK/install")
echo "$PULL" | grep -E '"(from_version|to_version|downloaded_bytes|reused_bytes)"'
cmp "$WORK/build/data/game.pck" "$WORK/install/data/game.pck"
DL=$(echo "$PULL" | grep '"downloaded_bytes"' | grep -o '[0-9]*')
if [ "$DL" -gt 10000000 ]; then echo "FAIL: update downloaded $DL bytes"; exit 1; fi

echo "== up to date"
XDG_CONFIG_HOME="$WORK/bob" cs pull demo "$WORK/install"

echo "== repair after corruption"
printf 'XXXX' | dd of="$WORK/install/data/game.pck" bs=1 seek=100 conv=notrunc status=none
XDG_CONFIG_HOME="$WORK/bob" cs pull demo "$WORK/install" --repair
cmp "$WORK/build/data/game.pck" "$WORK/install/data/game.pck"

echo "== publish token (agent flow)"
TOKEN=$(cs token create --name agent --game demo 2>/dev/null)
CONDENSATE_TOKEN="$TOKEN" XDG_CONFIG_HOME="$WORK/agent" cs push --config "$WORK/condensate.toml" -m "Agent push" --version 1.0.0
if CONDENSATE_TOKEN="$TOKEN" XDG_CONFIG_HOME="$WORK/agent" cs invite create 2>/dev/null; then
  echo "FAIL: publish token could create invites"; exit 1
fi
cs versions demo

echo "== artwork"
printf '\x89PNG\r\n\x1a\nnot-really-a-png-but-sniffable' >"$WORK/cover.png"
cs game edit demo --cover "$WORK/cover.png" >/dev/null
COVER=$(cs --json game info demo | python3 -c 'import sys,json; print(json.load(sys.stdin)["cover"])')
curl -sf "$CONDENSATE_SERVER/images/$COVER" | cmp - "$WORK/cover.png"

echo "== screenshots"
shots() { cs --json game info demo | python3 -c 'import sys,json; print(" ".join(json.load(sys.stdin)["screenshots"]))'; }
fakepng() { printf '\x89PNG\r\n\x1a\n%s' "$2" >"$1"; }
mkdir -p "$WORK/shots"
for n in a b c; do fakepng "$WORK/shots/$n.png" "shot-$n"; done
cs game edit demo --screenshots "$WORK/shots" >/dev/null
set -- $(shots)
[ $# = 3 ] || { echo "FAIL: expected 3 screenshots, got $#"; exit 1; }
curl -sf "$CONDENSATE_SERVER/images/$1" | cmp - "$WORK/shots/a.png"
curl -sf "$CONDENSATE_SERVER/images/$3" | cmp - "$WORK/shots/c.png"
# condensate push syncs the folder named in condensate.toml (only new files are uploaded).
rm "$WORK/shots/b.png"
{ echo 'screenshots = "shots"'; cat "$WORK/condensate.toml"; } >"$WORK/shots.toml"
cs push --config "$WORK/shots.toml" -m "Screenshots" >/dev/null
[ "$(shots | wc -w)" = 2 ] || { echo "FAIL: push didn't sync screenshots"; exit 1; }
if XDG_CONFIG_HOME="$WORK/bob" cs game edit demo --clear-screenshots 2>/dev/null; then echo "FAIL: bob edited alice's screenshots"; exit 1; fi
for i in $(seq 41); do fakepng "$WORK/shots/m$i.png" "many-$i"; done
if cs game edit demo --screenshots "$WORK/shots" 2>/dev/null; then echo "FAIL: accepted over 40 screenshots"; exit 1; fi
cs game edit demo --clear-screenshots >/dev/null
[ -z "$(shots)" ] || { echo "FAIL: screenshots not cleared"; exit 1; }

echo "== friends, messages, playtime"
tok() { python3 -c 'import sys,json; print(json.load(open(sys.argv[1]))["token"])' "$1/com.condensate.app/settings.json"; }
ALICE=$(tok "$XDG_CONFIG_HOME"); BOB=$(tok "$WORK/bob")
api() { local who=$1 method=$2 path=$3; shift 3; curl -sf -X "$method" -H "Authorization: Bearer $who" -H 'content-type: application/json' "$CONDENSATE_SERVER/api/v1$path" "$@"; }
api "$ALICE" PUT /friends/bob >/dev/null
api "$BOB" GET /friends | grep -q '"incoming":\[{' || { echo "FAIL: bob has no incoming request"; exit 1; }
if api "$ALICE" POST /messages/bob -d '{"body":"too early"}' >/dev/null 2>&1; then echo "FAIL: messaged a non-friend"; exit 1; fi
api "$BOB" PUT /friends/alice >/dev/null
api "$ALICE" POST /messages/bob -d '{"body":"want to play demo?"}' >/dev/null
api "$BOB" GET /conversations | grep -q '"unread":1' || { echo "FAIL: bob should have 1 unread"; exit 1; }
api "$BOB" POST /messages/alice/read -d '{}' >/dev/null
api "$BOB" GET /conversations | grep -q '"unread":0' || { echo "FAIL: read receipt"; exit 1; }
api "$BOB" GET /messages/alice | grep -q 'want to play demo' || { echo "FAIL: history"; exit 1; }
api "$BOB" POST /games/demo/playtime -d '{"seconds":600}' >/dev/null
api "$BOB" GET "/library?platform=linux-x64" | grep -q '"playtime_seconds":600' || { echo "FAIL: playtime"; exit 1; }

echo "== git"
export GIT_CONFIG_GLOBAL="$WORK/gitconfig" GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
git config --global user.name Alice; git config --global user.email alice@example.com
git config --global credential.helper '!echo username=wrong; echo password=wrong; :' # must not be asked
fail() { echo "FAIL: $*"; exit 1; }
SRC="$WORK/src"
git init -q -b trunk "$SRC"
echo "extends Node" >"$SRC/main.gd"; head -c 20000000 /dev/urandom >"$SRC/art.bin"
git -C "$SRC" add -A; git -C "$SRC" commit -qm "First"
if cs git connect no-such-game --dir "$SRC" 2>/dev/null; then fail "connected to a game that doesn't exist"; fi
if cs git connect demo --dir "$WORK/build" 2>/dev/null; then fail "connected a folder that isn't a repository"; fi
cs git connect demo --dir "$SRC"
cs git connect demo --dir "$SRC" >/dev/null # again: no duplicates
[ "$(git config --global --get-all "credential.$CONDENSATE_SERVER.helper" | wc -l)" = 2 ] || fail "the helper was added twice"
git -C "$SRC" push -q -u condensate HEAD # over 1 MB, so sent chunked
echo "# two" >>"$SRC/main.gd"; git -C "$SRC" commit -qam "Second"; git -C "$SRC" push -q
(cd "$WORK" && cs git clone demo clone 2>/dev/null)
cmp "$SRC/art.bin" "$WORK/clone/art.bin"; cmp "$SRC/main.gd" "$WORK/clone/main.gd" # HEAD follows the pushed branch
git -C "$WORK/clone" fetch -q && git -C "$WORK/clone" fsck 2>/dev/null
URL="$CONDENSATE_SERVER/git/demo.git"
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
expect() { local want=$1; shift; local got; got=$(code "$@"); [ "$got" = "$want" ] || fail "expected $want, got $got: ${*: -1}"; }
REFS="$URL/info/refs?service=git-receive-pack"
expect 401 "$REFS"
expect 401 -u alice:wrong "$REFS"
expect 401 -u nobody:wrong "$REFS"
expect 401 -u "alice:cds_0000" "$REFS"
expect 200 -u "alice:$CONDENSATE_PASSWORD" "$REFS"
expect 200 -u "alice:$ALICE" "$REFS"
expect 200 -u "alice:$ALICE" "$CONDENSATE_SERVER/git/demo/info/refs?service=git-upload-pack"
expect 403 -u "bob:$BOB" "$REFS"
expect 403 -u "bob:$BOB" "$URL/info/refs?service=git-upload-pack"
expect 403 -u "x:$TOKEN" "$REFS"
expect 404 -u "alice:$ALICE" "$CONDENSATE_SERVER/git/nope.git/info/refs?service=git-upload-pack"
expect 404 -u "alice:$ALICE" "$CONDENSATE_SERVER/git/..%2Frepos%2Fdemo.git/info/refs?service=git-upload-pack"
expect 403 -u "alice:$ALICE" "$URL/info/refs"
expect 404 -u "alice:$ALICE" "$URL/config"
expect 404 -u "alice:$ALICE" "$URL/HEAD"
api "$ALICE" PATCH /games/demo -d '{"visibility":"private"}' >/dev/null
expect 404 -u "bob:$BOB" "$REFS"
api "$ALICE" PATCH /games/demo -d '{"visibility":"public"}' >/dev/null
GOT=$(printf 'protocol=http\nhost=127.0.0.1:%s\n\n' "$PORT" | cs git credential get); echo "$GOT" | grep -q "password=$ALICE" || fail "no credentials for its server"
GOT=$(printf 'protocol=https\nhost=evil.example\n\n' | cs git credential get); [ -z "$GOT" ] || fail "gave the login to another host"

echo "== git lfs"
head -c 3000000 /dev/urandom >"$WORK/big.bin"; OID=$(sha256sum "$WORK/big.bin" | cut -d' ' -f1)
batch() { curl -s -u "$1" -H 'Content-Type: application/vnd.git-lfs+json' -d "{\"operation\":\"$2\",\"objects\":[{\"oid\":\"$OID\",\"size\":3000000}]}" "$URL/info/lfs/objects/batch"; }
batch "alice:$ALICE" download | grep -q '"code":404' || fail "an object that isn't there"
HREF=$(batch "alice:$ALICE" upload | python3 -c 'import sys,json; print(json.load(sys.stdin)["objects"][0]["actions"]["upload"]["href"])')
[ "$HREF" = "$URL/info/lfs/objects/$OID" ] || fail "upload link: $HREF"
expect 401 -T "$WORK/big.bin" "$HREF"
expect 403 -u "bob:$BOB" -T "$WORK/big.bin" "$HREF"
expect 422 -u "alice:$ALICE" -T "$SRC/main.gd" "$HREF"
expect 200 -u "alice:$CONDENSATE_PASSWORD" -T "$WORK/big.bin" "$HREF"
[ -z "$(ls -A "$WORK/server/tmp")" ] || fail "left temporary files behind"
batch "alice:$ALICE" upload | grep -q '"actions"' && fail "asked for an object it already has"
batch "alice:$ALICE" download | grep -q '"download"' || fail "no download link"
curl -sf -u "alice:$ALICE" "$HREF" | cmp - "$WORK/big.bin"
[ "$(curl -s -u "alice:$ALICE" -r 100-199 "$HREF" | wc -c)" = 100 ] || fail "resuming a download"
expect 403 -u "bob:$BOB" "$HREF"
expect 404 -u "alice:$ALICE" "$CONDENSATE_SERVER/git/nope.git/info/lfs/objects/$OID"
curl -s -H 'X-Forwarded-Proto: https' -H 'Host: games.example' -u "alice:$ALICE" -H 'Content-Type: application/vnd.git-lfs+json' \
  -d "{\"operation\":\"download\",\"objects\":[{\"oid\":\"$OID\",\"size\":1}]}" "$URL/info/lfs/objects/batch" | grep -q 'https://games.example/git/demo.git/' || fail "links behind a proxy"

echo "== collaborators"
as_bob() { CONDENSATE_PASSWORD="bob's new password" XDG_CONFIG_HOME="$WORK/bob" cs "$@"; }
if as_bob push --config "$WORK/condensate.toml" -m "Not yet" 2>/dev/null; then fail "bob published alice's game"; fi
if as_bob game collaborators demo 2>/dev/null; then fail "bob saw who works on alice's game"; fi
if as_bob game collaborators demo --add bob 2>/dev/null; then fail "bob added himself"; fi
if cs game collaborators demo --add nobody 2>/dev/null; then fail "added someone who doesn't exist"; fi
if cs game collaborators demo --add alice 2>/dev/null; then fail "added the owner"; fi
cs game collaborators demo --add bob 2>/dev/null | grep -q '^bob .*collaborator' || fail "bob isn't listed"
api "$ALICE" PATCH /games/demo -d '{"visibility":"private"}' >/dev/null # collaborators see private games
as_bob game mine | grep -q '^demo ' || fail "the game isn't among bob's"
as_bob push --config "$WORK/condensate.toml" -m "Bob's release" --version 2.0.0 >/dev/null
as_bob pull demo "$WORK/install" >/dev/null
as_bob game library | grep -q '^demo ' || fail "a private game left the collaborator's library"
as_bob game edit demo --summary "Edited by bob" >/dev/null
as_bob game delete-version demo 1.0.0 >/dev/null
api "$BOB" GET /games/demo/feedback >/dev/null || fail "bob can't see feedback"
expect 200 -u "bob:$BOB" "$REFS"
export XDG_CONFIG_HOME="$WORK/bob"
(cd "$WORK" && cs git clone demo bobs 2>/dev/null)
echo "# bob" >>"$WORK/bobs/main.gd"; git -C "$WORK/bobs" commit -qam "Bob's change"; git -C "$WORK/bobs" push -q
expect 200 -u "bob:$BOB" "$HREF" # large files too
export XDG_CONFIG_HOME="$WORK/config"
git -C "$SRC" pull -q && grep -q '^# bob' "$SRC/main.gd" || fail "alice didn't get bob's push"
if as_bob game collaborators demo --add bob 2>/dev/null; then fail "a collaborator added people"; fi
BOBTOKEN=$(as_bob token create --name agent --game demo 2>/dev/null)
CONDENSATE_TOKEN="$BOBTOKEN" XDG_CONFIG_HOME="$WORK/agent" cs game edit demo --summary "By bob's agent" >/dev/null || fail "a collaborator's publish token"
cs game collaborators demo --remove bob >/dev/null 2>&1
api "$ALICE" PATCH /games/demo -d '{"visibility":"public"}' >/dev/null
expect 403 -u "bob:$BOB" "$REFS"
expect 403 -u "bob:$BOB" "$HREF"
if as_bob push --config "$WORK/condensate.toml" -m "Too late" 2>/dev/null; then fail "bob published after being removed"; fi
if CONDENSATE_TOKEN="$BOBTOKEN" XDG_CONFIG_HOME="$WORK/agent" cs game edit demo --summary "Too late" 2>/dev/null; then fail "a removed collaborator's token still works"; fi
cs game collaborators demo --add bob >/dev/null 2>&1
as_bob game collaborators demo --remove bob >/dev/null 2>&1 || fail "bob couldn't leave"
expect 403 -u "bob:$BOB" "$REFS"

echo "== delete version + gc"
cs game delete-version demo 0.1.0
cs versions demo | grep -q '^0.1.0' && { echo "FAIL: version not deleted"; exit 1; }
CONDENSATE_DATA_DIR="$WORK/server" "$BIN/condensate-server" gc --dry-run

echo "ALL E2E CHECKS PASSED"

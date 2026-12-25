import { useCallback, useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, Collaborators, errorMessage, GameChanges, GameDetail, GameSummary, imageUrl, platformLabel, timeAgo, TokenInfo } from "../api";
import { GameImage } from "../art";
import { pickAndUploadImage, pickAndUploadImages, Spinner, useToast } from "../components";
import { Lightbox } from "../screenshots";
import { Icon } from "../icons";
import { FeedbackCard } from "../feedback";
import { useSocial } from "../social";

/** Manage the games you publish: store page, artwork, versions and publish tokens. */
export default function Studio({ server, openStorePage }: { server: string; openStorePage: (slug: string) => void }) {
  const toast = useToast();
  const [games, setGames] = useState<GameSummary[] | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    try {
      const g = await api.myGames();
      setGames(g);
      setSel((s) => s ?? g[0]?.slug ?? null);
    } catch (e) {
      toast("error", errorMessage(e));
    }
  }, [toast]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="studio">
      <aside className="studio-side">
        <h3 className="side-title">Your games</h3>
        {!games && <Spinner />}
        {games?.map((g) => (
          <button key={g.slug} className={`studio-game ${sel === g.slug ? "on" : ""}`} onClick={() => setSel(g.slug)}>
            <span className="studio-thumb">
              <GameImage game={g} kind="cover" />
            </span>
            <span className="person-text">
              <b>{g.title}</b>
              <span>{g.latest_version ? `v${g.latest_version}` : "unreleased"} · {g.visibility}</span>
            </span>
          </button>
        ))}
        {creating ? (
          <NewGame
            onCancel={() => setCreating(false)}
            onCreated={(slug) => {
              setCreating(false);
              setSel(slug);
              load();
            }}
          />
        ) : (
          <button className="plain-btn outline new-game" onClick={() => setCreating(true)}>
            <Icon name="plus" size={15} /> New game
          </button>
        )}
      </aside>
      <div className="studio-main">
        {sel ? (
          <Editor key={sel} slug={sel} server={server} onChanged={load} openStorePage={() => openStorePage(sel)}
            onLeft={() => {
              setSel(null);
              load();
            }} />
        ) : (
          games && (
            <div className="empty">
              <h1>Make something</h1>
              <p className="dim">Create a game here, then push builds with the condensate command.</p>
            </div>
          )
        )}
      </div>
    </div>
  );
}

function NewGame({ onCancel, onCreated }: { onCancel: () => void; onCreated: (slug: string) => void }) {
  const toast = useToast();
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [touched, setTouched] = useState(false);
  const autoSlug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const finalSlug = touched ? slug : autoSlug;
  return (
    <form
      className="new-game-form"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          await api.createGame(finalSlug, title.trim());
          onCreated(finalSlug);
        } catch (err) {
          toast("error", errorMessage(err));
        }
      }}
    >
      <label className="field">
        Title
        <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} required />
      </label>
      <label className="field">
        Game id
        <input
          value={finalSlug}
          onChange={(e) => {
            setTouched(true);
            setSlug(e.target.value);
          }}
          required
        />
      </label>
      <div className="row">
        <button className="plain-btn" disabled={!title.trim() || !finalSlug}>Create</button>
        <button type="button" className="text-btn" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

function Editor({ slug, server, onChanged, openStorePage, onLeft }: { slug: string; server: string; onChanged: () => void; openStorePage: () => void; onLeft: () => void }) {
  const toast = useToast();
  const [game, setGame] = useState<GameDetail | null>(null);
  const [form, setForm] = useState({ title: "", summary: "", description: "", visibility: "public" });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api
      .game(slug)
      .then((g) => {
        setGame(g);
        setForm({ title: g.title, summary: g.summary, description: g.description, visibility: g.visibility });
      })
      .catch((e) => toast("error", errorMessage(e)));
  }, [slug, toast]);

  async function update(changes: GameChanges, note?: string) {
    try {
      setGame(await api.updateGame(slug, changes));
      onChanged();
      if (note) toast("info", note);
    } catch (e) {
      toast("error", errorMessage(e));
    }
  }

  async function uploadArt(kind: "cover" | "banner") {
    try {
      const id = await pickAndUploadImage();
      if (id) await update(kind === "cover" ? { cover_image: id } : { banner_image: id }, "Artwork updated");
    } catch (e) {
      toast("error", errorMessage(e));
    }
  }

  if (!game) return <div className="center-fill"><Spinner /></div>;
  const dirty =
    form.title !== game.title || form.summary !== game.summary || form.description !== game.description || form.visibility !== game.visibility;

  return (
    <div className="scroll page-pad">
      <div className="studio-head">
        <h1 className="page-title">{game.title}</h1>
        <button className="text-btn" onClick={openStorePage}>
          View store page <Icon name="chevron" size={14} />
        </button>
      </div>

      <section className="card">
        <h2>Artwork</h2>
        <div className="art-row">
          <ArtSlot label="Cover · 2:3, e.g. 600×900" ratio="2 / 3" game={{ slug, cover: game.cover, banner: null }} kind="cover" has={!!game.cover}
            onUpload={() => uploadArt("cover")} onRemove={() => update({ cover_image: "" })} />
          <ArtSlot label="Banner · 16:9, e.g. 1920×1080" ratio="16 / 9" game={{ slug, cover: null, banner: game.banner }} kind="banner" has={!!game.banner}
            onUpload={() => uploadArt("banner")} onRemove={() => update({ banner_image: "" })} />
        </div>
      </section>

      <ScreenshotsCard ids={game.screenshots ?? []} update={update} />

      <section className="card">
        <h2>Store page</h2>
        <label className="field">
          Title
          <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} maxLength={80} />
        </label>
        <label className="field">
          Summary (one line)
          <input value={form.summary} onChange={(e) => setForm({ ...form, summary: e.target.value })} maxLength={200} />
        </label>
        <label className="field">
          Description
          <textarea rows={6} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
        </label>
        <label className="field">
          Visibility
          <select value={form.visibility} onChange={(e) => setForm({ ...form, visibility: e.target.value })}>
            <option value="public">Public: in the store for everyone</option>
            <option value="unlisted">Unlisted: only people you send it to</option>
            <option value="private">Private: only you and collaborators</option>
          </select>
        </label>
        <div className="row">
          <button
            className="plain-btn"
            disabled={!dirty || saving}
            onClick={async () => {
              setSaving(true);
              await update(form, "Store page saved");
              setSaving(false);
            }}
          >
            Save
          </button>
        </div>
      </section>

      <section className="card">
        <h2>Versions</h2>
        {game.versions.length === 0 && <p className="dim">Nothing published yet. See "Publish with an AI agent" below, or run condensate push yourself.</p>}
        <div className="version-list">
          {game.versions.map((v) => (
            <div key={v.version} className="version-row">
              <b>v{v.version}</b>
              <span className="dim small">
                {timeAgo(v.created_at)} · {v.platforms.map(platformLabel).join(", ")}
              </span>
              <span className="version-log">{v.changelog}</span>
              <button
                className="mini-btn"
                title="Delete version"
                onClick={async () => {
                  if (!confirm(`Delete v${v.version}? Players will be offered the newest remaining version.`)) return;
                  try {
                    await api.deleteVersion(slug, v.version);
                    setGame({ ...game, versions: game.versions.filter((x) => x.version !== v.version) });
                    onChanged();
                  } catch (e) {
                    toast("error", errorMessage(e));
                  }
                }}
              >
                <Icon name="trash" size={15} />
              </button>
            </div>
          ))}
        </div>
      </section>

      <SourceCard slug={slug} server={server} />

      <CollaboratorsCard slug={slug} onLeft={onLeft} />

      <FeedbackCard slug={slug} />

      <Tokens slug={slug} />

      <AgentInstructions slug={slug} title={game.title} server={server} />
    </div>
  );
}

/** Who else can publish this game and use its source. The owner adds and removes people. */
function CollaboratorsCard({ slug, onLeft }: { slug: string; onLeft: () => void }) {
  const toast = useToast();
  const social = useSocial();
  const [list, setList] = useState<Collaborators | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.collaborators(slug).then(setList).catch(() => {}); // an older server has none
  }, [slug]);

  if (!list) return null;
  const { owner, collaborators, can_manage } = list;
  const taken = [owner, ...collaborators].map((u) => u.username);
  const suggestions = (social.friends?.friends ?? []).filter((f) => !taken.includes(f.user.username));

  async function add() {
    setBusy(true);
    try {
      setList(await api.addCollaborator(slug, name.trim()));
      setName("");
    } catch (e) {
      toast("error", errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function remove(username: string) {
    const question = can_manage
      ? `Remove ${username}? They lose access to publishing and the source right away.`
      : "Leave this game? You lose access to publishing and the source.";
    if (!confirm(question)) return;
    try {
      await api.removeCollaborator(slug, username);
      if (can_manage) setList((l) => l && { ...l, collaborators: l.collaborators.filter((u) => u.username !== username) });
      else onLeft();
    } catch (e) {
      toast("error", errorMessage(e));
    }
  }

  return (
    <section className="card">
      <h2>Collaborators</h2>
      <p className="dim">
        Collaborators can publish versions, edit the store page, read feedback, and pull and push the source. Only the owner can add people.
      </p>
      <div className="version-list people-list">
        <div className="version-row">
          <b>{owner.display_name}</b>
          <span className="dim small">{owner.username} · owner</span>
        </div>
        {collaborators.map((u) => (
          <div key={u.id} className="version-row">
            <b>{u.display_name}</b>
            <span className="dim small">{u.username}</span>
            {can_manage && (
              <button className="mini-btn" title={`Remove ${u.username}`} onClick={() => remove(u.username)}>
                <Icon name="trash" size={15} />
              </button>
            )}
          </div>
        ))}
      </div>
      {can_manage ? (
        <form
          className="collab-add"
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Username" aria-label="Username" list={`collab-${slug}`} />
          <datalist id={`collab-${slug}`}>
            {suggestions.map((f) => (
              <option key={f.user.username} value={f.user.username}>
                {f.user.display_name}
              </option>
            ))}
          </datalist>
          <button className="plain-btn outline" disabled={busy || !name.trim()}>
            <Icon name="plus" size={15} /> Add
          </button>
        </form>
      ) : (
        <div className="row">
          <button className="text-btn danger" onClick={() => social.me && remove(social.me)}>
            Leave this game
          </button>
        </div>
      )}
    </section>
  );
}

/** The game's private git repository on this server. */
function SourceCard({ slug, server }: { slug: string; server: string }) {
  const toast = useToast();
  const [connected, setConnected] = useState<string | null>(null);
  const url = `${server.replace(/\/+$/, "")}/git/${slug}.git`;
  const copy = (text: string) =>
    navigator.clipboard.writeText(text).then(
      () => toast("info", "Copied"),
      () => toast("error", "Couldn't copy. Select the text and copy it instead."),
    );
  return (
    <section className="card">
      <h2>Source code</h2>
      <p className="dim">
        Keep this game's code on the Condensate server with git, including large files with Git LFS. Only you and the game's
        collaborators can see it, even when the game is public. Git signs in with this app's login, or your Condensate username and password.
      </p>
      <pre className="snippet">{url}</pre>
      <div className="agent-actions">
        <button
          className="plain-btn"
          onClick={async () => {
            try {
              const dir = await openDialog({ directory: true, title: "Choose your game's git repository" });
              if (typeof dir !== "string") return;
              await api.gitConnect(slug, dir);
              setConnected(dir);
            } catch (e) {
              toast("error", errorMessage(e));
            }
          }}
        >
          Connect a repo…
        </button>
        <button className="text-btn" onClick={() => copy(url)}>
          Copy address
        </button>
        <button className="text-btn" onClick={() => copy(`condensate git clone ${slug}`)}>
          Copy clone command
        </button>
      </div>
      {connected && (
        <p className="dim small">
          Connected {connected}. Push from there with <code>git push -u condensate HEAD</code>
        </p>
      )}
    </section>
  );
}

/** Instructions to paste into an AI coding agent so it can publish this game with the CLI. */
function AgentInstructions({ slug, title, server }: { slug: string; title: string; server: string }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const text = agentInstructions(slug, title, server);
  return (
    <section className="card">
      <h2>Publish with an AI agent</h2>
      <p className="dim">
        Paste these instructions into Claude, Codex or another coding agent working in your game's repo. It will set up{" "}
        <code>condensate.toml</code> and publish new versions with the <code>condensate</code> command, using this app's login.
      </p>
      <div className="agent-actions">
        <button
          className="plain-btn"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(text);
              toast("info", "Instructions copied. Paste them to your agent.");
            } catch {
              setOpen(true);
              toast("error", "Couldn't copy. Select the text below and copy it instead.");
            }
          }}
        >
          Copy instructions
        </button>
        <button className="text-btn" onClick={() => setOpen((o) => !o)}>
          {open ? "Hide" : "Show"} instructions
        </button>
      </div>
      {open && <pre className="snippet agent-text">{text}</pre>}
    </section>
  );
}

function agentInstructions(slug: string, title: string, server: string) {
  return `# Publishing "${title}" to Condensate

Condensate is our self-hosted game launcher. New builds of this game are published with the \`condensate\` command-line tool, which is already installed and logged in on this computer.

Game id: ${slug}
Server: ${server}

## One-time setup: condensate.toml
Create \`condensate.toml\` in the root of the game's repo. Keep only the platforms the game actually builds, and point \`dir\` and \`exe\` at the real export:

\`\`\`toml
game = "${slug}"
cover = "art/cover.png"      # optional store poster, portrait 2:3 (e.g. 600x900)
banner = "art/banner.png"    # optional store banner, landscape 16:9 (e.g. 1920x1080)
# screenshots = "art/screenshots"  # optional folder of gameplay screenshots (16:9, in file-name order)

[[build]]
platform = "windows-x64"     # "windows-x64" or "linux-x64"
dir = "build/windows"        # folder holding the exported build, relative to this file
exe = "MyGame.exe"           # the executable, relative to dir, with / separators
# args = ["--fullscreen"]    # optional launch arguments
\`\`\`

## Publishing a release
1. Build or export the game into the \`dir\` folder(s).
2. Run: condensate push -m "<changelog>"

The changelog is required: one or two plain sentences a player would understand, for example "Added the boss fight. Fixed falling through the floor."
The version number goes up automatically (0.4.2 becomes 0.4.3). Only pass --version 1.0.0 when I ask for a specific version.
Only changed data is uploaded, so publishing again after a small fix is quick.

## Other commands
- condensate versions ${slug}  (published versions and their changelogs)
- condensate game info ${slug}
- condensate push --only windows-x64 -m "..."  (publish one platform from the project file)
- condensate game edit ${slug} --cover art/cover.png --banner art/banner.png  (update store art without a new build)
- condensate game edit ${slug} --screenshots art/screenshots  (replace the store screenshots with the images in a folder, in name order; --clear-screenshots removes them)
- condensate game delete-version ${slug} <version>  (remove a broken release; players get the newest remaining one)
- condensate git connect ${slug}  (in the game's git repo: adds the remote "condensate" for its private source repository; then git push -u condensate HEAD)
- condensate game collaborators ${slug} --add <username>  (only if I ask: gives them full access to publish the game and use its source; --remove takes it away)
- Put --json after \`condensate\` for machine-readable output, e.g. condensate --json push -m "..."

## Multiplayer (only if I ask for it)
Condensate provides lobbies, friend invites and the networking, so the game needs no server of its own. Players on the same network connect directly.
Voice chat needs no code: the Condensate app runs it for everyone in the lobby.

### Godot 4.3+
1. Download ${server}/download/condensate-godot.zip and unzip it into the Godot project (it contains addons/condensate). Read addons/condensate/README.md for the full API.
2. Enable the Condensate plugin, and set the project setting condensate/game_id to "${slug}".
3. Host: await Condensate.create_lobby(), then multiplayer.multiplayer_peer = Condensate.create_peer(). Join: await Condensate.join_lobby(id), then create_peer() the same way.
4. Connect Condensate.join_requested(lobby_id) to the join code: it fires when the player clicks Join on a friend or accepts an invite in Condensate.
The host is peer 1, as with ENet, so RPCs, MultiplayerSpawner and MultiplayerSynchronizer work as usual.
Optional, for playtest feedback: set Condensate.feedback_context to a Callable that returns a Dictionary about the current moment (level, player position, ...). It's saved with every screenshot players take with F12 during a feedback recording.

### JavaScript and React
1. Download ${server}/download/condensate-js.tgz to vendor/condensate-js.tgz in the game's repo, run npm install ./vendor/condensate-js.tgz, and commit the file. Read node_modules/condensate-multiplayer/README.md for the full API.
2. Put <CondensateProvider gameId="${slug}"> (from condensate-multiplayer/react) around the game. useCondensate() has the lobby, its members, createLobby, joinLobby, broadcast and send; useMessage() receives messages. Without React, use the Condensate class from condensate-multiplayer.
3. Add the plugin from condensate-multiplayer/vite to vite.config, so the game finds Condensate during development.
4. Condensate launches programs, not web pages, so the build has to be a desktop app. In Electron, call setupCondensate() from condensate-multiplayer/electron in the main process; for Tauri, see the README.
Member 1 is the host. Have players send their actions to the host, which updates the game and broadcasts the result.
Optional, for playtest feedback: the provider's feedbackContext function works like Condensate.feedback_context above.

## Playtest feedback
When we playtest, the lobby host can record feedback: everyone's voice chat, transcribed per player, plus screenshots players take with F12 at moments they want to point out.
- condensate feedback list ${slug}  (recordings, newest first)
- condensate feedback pull ${slug}  (saves the newest into ./feedback/<date>-<id>/ and prints the path of its transcript.md; add a recording id for an older one)
transcript.md is a timeline of "[mm:ss] **Player:** what they said", with screenshots (shots/*.jpg) placed where they were taken and what the game reported about that moment. Read it together with the screenshots, summarise the problems and suggestions, and point to the code involved. Transcription is automatic, so some words may be misheard.

## If something fails
- "not logged in": ask me to log in to the Condensate app, then run the command again.
- "launch executable ... is not part of the build": exe must be a path inside dir.
- "version X already exists": leave out --version.
- File names can't contain : * ? " < > | or end with a dot or space.
- Running somewhere other than my computer (CI, a server)? Set CONDENSATE_SERVER=${server} and CONDENSATE_TOKEN to a publish token from the Studio page.
`;
}

const MAX_SCREENSHOTS = 40;

/** Gameplay screenshots for the store page: add several at once, reorder, remove. */
function ScreenshotsCard({ ids, update }: { ids: string[]; update: (changes: GameChanges, note?: string) => Promise<void> }) {
  const toast = useToast();
  const [progress, setProgress] = useState<string | null>(null);
  const [viewing, setViewing] = useState<number | null>(null);

  async function add() {
    const { ids: added, errors } = await pickAndUploadImages((done, total) => setProgress(total > 1 ? `Uploading ${Math.min(done + 1, total)} of ${total}…` : "Uploading…"));
    setProgress(null);
    errors.forEach((e) => toast("error", e));
    const fresh = added.filter((id) => !ids.includes(id));
    if (fresh.length === 0) return;
    const list = [...ids, ...fresh];
    if (list.length > MAX_SCREENSHOTS) toast("error", `Only the first ${MAX_SCREENSHOTS} screenshots are kept`);
    await update({ screenshots: list.slice(0, MAX_SCREENSHOTS) }, fresh.length === 1 ? "Screenshot added" : `${fresh.length} screenshots added`);
  }

  const move = (i: number, d: number) => {
    const list = [...ids];
    [list[i], list[i + d]] = [list[i + d], list[i]];
    update({ screenshots: list });
  };

  return (
    <section className="card">
      <div className="card-head">
        <h2>Screenshots</h2>
        <button className="plain-btn outline" disabled={!!progress || ids.length >= MAX_SCREENSHOTS} onClick={add}>
          <Icon name="plus" size={15} /> {progress ?? "Add screenshots"}
        </button>
      </div>
      <p className="dim small">
        Gameplay shots for the store page, in this order. 16:9 works best (e.g. 1920×1080), up to 8 MB each and {MAX_SCREENSHOTS} in all. Optional:
        leave it empty and the store page simply has none.
      </p>
      {ids.length > 0 && (
        <div className="shot-grid">
          {ids.map((id, i) => (
            <div key={id} className="shot-edit">
              <button className="shot-thumb" onClick={() => setViewing(i)} title="View">
                <img src={imageUrl(id) ?? ""} alt={`Screenshot ${i + 1}`} loading="lazy" draggable={false} />
              </button>
              <div className="shot-tools">
                <span className="dim small">{i + 1}</span>
                <button className="mini-btn" title="Move earlier" disabled={i === 0} onClick={() => move(i, -1)}>
                  <Icon name="chevron" size={14} className="flip" />
                </button>
                <button className="mini-btn" title="Move later" disabled={i === ids.length - 1} onClick={() => move(i, 1)}>
                  <Icon name="chevron" size={14} />
                </button>
                <button className="mini-btn" title="Remove" onClick={() => update({ screenshots: ids.filter((x) => x !== id) })}>
                  <Icon name="trash" size={14} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      {viewing !== null && <Lightbox ids={ids} start={viewing} onClose={() => setViewing(null)} />}
    </section>
  );
}

function ArtSlot(props: {
  label: string;
  ratio: string;
  game: { slug: string; cover: string | null; banner: string | null };
  kind: "cover" | "banner";
  has: boolean;
  onUpload: () => void;
  onRemove: () => void;
}) {
  return (
    <div className="art-slot">
      <div className="art-frame" style={{ aspectRatio: props.ratio }} onClick={props.onUpload}>
        <GameImage game={props.game} kind={props.kind} />
        <div className="art-hover">{props.has ? "Replace" : "Upload"}</div>
      </div>
      <div className="art-meta">
        <span className="dim small">{props.label}</span>
        {props.has && (
          <button className="text-btn danger small" onClick={props.onRemove}>
            Remove
          </button>
        )}
      </div>
    </div>
  );
}

/** Publish tokens let a build agent push this game without your password. */
function Tokens({ slug }: { slug: string }) {
  const toast = useToast();
  const [tokens, setTokens] = useState<TokenInfo[]>([]);
  const [fresh, setFresh] = useState<string | null>(null);

  const load = useCallback(() => {
    api.listTokens().then((t) => setTokens(t.filter((x) => x.kind === "publish" && x.game === slug))).catch(() => {});
  }, [slug]);
  useEffect(load, [load]);

  return (
    <section className="card">
      <h2>Publish tokens</h2>
      <p className="dim">For build agents and AI assistants: set <code>CONDENSATE_TOKEN</code> and they can push this game, nothing else.</p>
      {fresh && (
        <div className="token-fresh">
          <code>{fresh}</code>
          <button className="text-btn" onClick={() => navigator.clipboard.writeText(fresh)}>Copy</button>
          <span className="dim small">Shown once. Copy it now.</span>
        </div>
      )}
      <div className="version-list">
        {tokens.map((t) => (
          <div key={t.id} className="version-row">
            <b>{t.name}</b>
            <span className="dim small">created {timeAgo(t.created_at)} · last used {timeAgo(t.last_used_at)}</span>
            <span />
            <button
              className="mini-btn"
              title="Revoke"
              onClick={async () => {
                try {
                  await api.revokeToken(t.id);
                  load();
                } catch (e) {
                  toast("error", errorMessage(e));
                }
              }}
            >
              <Icon name="trash" size={15} />
            </button>
          </div>
        ))}
      </div>
      <div className="row">
        <button
          className="plain-btn outline"
          onClick={async () => {
            const name = prompt("Name this token (e.g. 'Claude on my laptop')");
            if (!name) return;
            try {
              const created = await api.createToken(name, slug);
              setFresh(created.token);
              navigator.clipboard.writeText(created.token).catch(() => {});
              load();
            } catch (e) {
              toast("error", errorMessage(e));
            }
          }}
        >
          <Icon name="plus" size={15} /> New token
        </button>
      </div>
    </section>
  );
}

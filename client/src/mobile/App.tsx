import { FormEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChatMessage, Conversation, Friend, FriendsResponse, GameDetail, GameSummary, Invite, platformLabel, setServer, timeAgo, User, WsEvent, formatPlaytime } from "../api";
import { GameImage } from "../art";
import { Icon } from "../icons";
import { api, copy, DEFAULT_SERVER, errorText, LibraryEntry, loadSession, LOGGED_OUT, saveSession, session, share, wsUrl } from "./api";

// ---- routing: the URL hash, so Android's back button walks the WebView's history -------------

type Route =
  | { page: "store" }
  | { page: "library" }
  | { page: "friends" }
  | { page: "me" }
  | { page: "game"; slug: string; shot?: number }
  | { page: "chat"; user: string };

function parse(hash: string): Route {
  const [, page, arg, sub, n] = hash.replace(/^#/, "").split("/");
  if (page === "game" && arg) return { page, slug: decodeURIComponent(arg), shot: sub === "shot" && n ? Number(n) : undefined };
  if (page === "chat" && arg) return { page, user: decodeURIComponent(arg) };
  if (page === "library" || page === "friends" || page === "me") return { page };
  return { page: "store" };
}

function useRoute(): Route {
  const [route, setRoute] = useState(() => parse(location.hash));
  useEffect(() => {
    const f = () => setRoute(parse(location.hash));
    window.addEventListener("hashchange", f);
    return () => window.removeEventListener("hashchange", f);
  }, []);
  return route;
}

/** Open a page on top of the current one (back returns). */
const go = (path: string) => {
  location.hash = path;
};
/** Switch tabs: replaces the entry, so back from any tab leaves the app. */
const tab = (path: string) => {
  history.replaceState(null, "", `#${path}`);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
};

// ---- toasts --------------------------------------------------------------------------------

type Toast = { id: number; text: string; error?: boolean; onClick?: () => void };
let pushToast: (t: Omit<Toast, "id">) => void = () => {};
export const toast = (text: string, error = false, onClick?: () => void) => pushToast({ text, error, onClick });

function Toasts() {
  const [list, setList] = useState<Toast[]>([]);
  useEffect(() => {
    let n = 0;
    pushToast = (t) => {
      const id = ++n;
      setList((l) => [...l.slice(-2), { ...t, id }]);
      setTimeout(() => setList((l) => l.filter((x) => x.id !== id)), 4000);
    };
  }, []);
  return (
    <div className="m-toasts">
      {list.map((t) => (
        <button
          key={t.id}
          className={`m-toast ${t.error ? "error" : ""}`}
          onClick={() => {
            t.onClick?.();
            setList((l) => l.filter((x) => x.id !== t.id));
          }}
        >
          {t.text}
        </button>
      ))}
    </div>
  );
}

// ---- app -----------------------------------------------------------------------------------

export default function App() {
  const [user, setUser] = useState<User | null>(() => {
    const s = loadSession();
    if (!s) return null;
    session.server = s.server;
    session.token = s.token;
    setServer(s.server);
    return s.user;
  });

  useEffect(() => {
    const out = () => {
      saveSession(null);
      session.token = "";
      setUser(null);
    };
    window.addEventListener(LOGGED_OUT, out);
    return () => window.removeEventListener(LOGGED_OUT, out);
  }, []);

  // Pick up profile changes made on the desktop.
  useEffect(() => {
    if (!user) return;
    api.me().then(
      (u) => {
        setUser(u);
        saveSession({ server: session.server, token: session.token, user: u });
      },
      () => {},
    );
  }, [user?.username]);

  return (
    <>
      {user ? (
        <Main
          me={user}
          onLogout={() => {
            api.logout().catch(() => {});
            window.dispatchEvent(new Event(LOGGED_OUT));
          }}
        />
      ) : (
        <Login onDone={setUser} />
      )}
      <Toasts />
    </>
  );
}

function Wordmark() {
  return (
    <div className="m-wordmark">
      <img src="./icon.svg" alt="" />
      Condensate
    </div>
  );
}

function Spinner() {
  return <div className="m-spinner" aria-label="Loading" />;
}

function Login({ onDone }: { onDone: (u: User) => void }) {
  const [server, setServerText] = useState(session.server || DEFAULT_SERVER);
  const [showServer, setShowServer] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [reset, setReset] = useState(false);
  const [invite, setInvite] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    session.server = server.trim().replace(/\/+$/, "");
    try {
      const r = reset ? await api.resetPassword(invite.trim(), password) : await api.login(username.trim(), password);
      session.token = r.token;
      setServer(session.server);
      saveSession({ server: session.server, token: r.token, user: r.user });
      onDone(r.user);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="m-login">
      <form className="m-login-card" onSubmit={submit}>
        <Wordmark />
        {reset ? (
          <>
            <p className="m-dim m-small">
              Type the invite code you made your account with. The friend who invited you can find it on their Account page, beside your name.
            </p>
            <label className="m-field">
              Invite code
              <input value={invite} onChange={(e) => setInvite(e.target.value)} placeholder="XXXX-XXXX-XXXX" autoCapitalize="characters" autoCorrect="off" required />
            </label>
          </>
        ) : (
          <label className="m-field">
            Username
            <input value={username} onChange={(e) => setUsername(e.target.value)} autoCapitalize="none" autoCorrect="off" autoComplete="username" required />
          </label>
        )}
        <label className="m-field">
          {reset ? "New password" : "Password"}
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={reset ? "new-password" : "current-password"}
            minLength={reset ? 8 : undefined}
            required
          />
        </label>
        {showServer && (
          <label className="m-field">
            Server
            <input value={server} onChange={(e) => setServerText(e.target.value)} autoCapitalize="none" autoCorrect="off" required />
          </label>
        )}
        {error && <p className="m-error">{error}</p>}
        <button className="m-btn" disabled={busy}>
          {busy ? "…" : reset ? "Set new password" : "Log in"}
        </button>
        <button
          type="button"
          className="m-link"
          onClick={() => {
            setReset(!reset);
            setPassword("");
            setError(null);
          }}
        >
          {reset ? "Back to log in" : "Forgot password?"}
        </button>
        {!showServer && (
          <button type="button" className="m-link" onClick={() => setShowServer(true)}>
            Server: {server.replace(/^https?:\/\//, "")}
          </button>
        )}
        <p className="m-dim m-small m-center">New here? Make an account with an invite in the desktop app.</p>
      </form>
    </div>
  );
}

// ---- live data: friends, conversations, and the socket ---------------------------------------

function useSocial(me: string) {
  const [friends, setFriends] = useState<FriendsResponse | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [connected, setConnected] = useState(false);
  const listeners = useRef(new Set<(m: ChatMessage) => void>());
  const openChat = useRef<string | null>(null);

  const refresh = useCallback(() => {
    api.friends().then(setFriends, () => {});
    api.conversations().then(setConversations, () => {});
  }, []);

  useEffect(() => {
    refresh();
    let ws: WebSocket | null = null;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let backoff = 1000;
    const ping = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send('{"type":"ping"}'), 30_000);

    const connect = () => {
      if (stopped) return;
      ws = new WebSocket(wsUrl());
      ws.onopen = () => {
        backoff = 1000;
        setConnected(true);
        refresh();
      };
      ws.onclose = () => {
        setConnected(false);
        ws = null;
        if (!stopped) retry = setTimeout(connect, (backoff = Math.min(backoff * 2, 30_000)));
      };
      ws.onmessage = (e) => {
        let ev: WsEvent;
        try {
          ev = JSON.parse(e.data);
        } catch {
          return;
        }
        if (ev.type === "presence") {
          setFriends((f) => f && { ...f, friends: f.friends.map((x) => (x.user.username === ev.user ? { ...x, presence: ev.presence } : x)) });
        } else if (ev.type === "friends_changed") {
          api.friends().then(setFriends, () => {});
        } else if (ev.type === "message") {
          const m = ev.message;
          const other = m.from === me ? m.to : m.from;
          const incoming = m.from !== me;
          const viewing = openChat.current === other;
          listeners.current.forEach((f) => f(m));
          setConversations((cs) => {
            const existing = cs.find((c) => c.user.username === other);
            if (!existing) {
              api.conversations().then(setConversations, () => {});
              return cs;
            }
            const updated = { ...existing, last: m, unread: existing.unread + (incoming && !viewing ? 1 : 0) };
            return [updated, ...cs.filter((c) => c !== existing)];
          });
          if (incoming && viewing) api.markRead(other).catch(() => {});
          if (incoming && !viewing) toast(`${other}: ${m.body.length > 80 ? m.body.slice(0, 80) + "…" : m.body}`, false, () => go(`/chat/${encodeURIComponent(other)}`));
        }
      };
    };
    connect();

    // Coming back to the app: the socket may have died while the phone slept.
    window.__resume = () => {
      if (!ws) {
        clearTimeout(retry);
        backoff = 1000;
        connect();
      } else refresh();
    };
    return () => {
      stopped = true;
      clearInterval(ping);
      clearTimeout(retry);
      ws?.close();
      window.__resume = undefined;
    };
  }, [me, refresh]);

  return useMemo(
    () => ({
      friends,
      conversations,
      connected,
      refresh,
      unread: conversations.reduce((n, c) => n + c.unread, 0),
      setOpenChat: (u: string | null) => {
        openChat.current = u;
      },
      onMessage: (f: (m: ChatMessage) => void) => {
        listeners.current.add(f);
        return () => {
          listeners.current.delete(f);
        };
      },
      markRead: (u: string) => {
        setConversations((cs) => cs.map((c) => (c.user.username === u ? { ...c, unread: 0 } : c)));
        api.markRead(u).catch(() => {});
      },
    }),
    [friends, conversations, connected, refresh],
  );
}
type Social = ReturnType<typeof useSocial>;

function Main({ me, onLogout }: { me: User; onLogout: () => void }) {
  const route = useRoute();
  const social = useSocial(me.username);
  const [library, setLibrary] = useState<LibraryEntry[] | null>(null);
  const refreshLibrary = useCallback(() => api.library().then(setLibrary, (e) => toast(errorText(e), true)), []);
  useEffect(() => {
    refreshLibrary();
  }, [refreshLibrary]);
  const owned = useMemo(() => new Set(library?.map((l) => l.game.slug)), [library]);
  const requests = social.friends?.incoming.length ?? 0;

  if (route.page === "chat") return <Chat me={me.username} username={route.user} social={social} />;

  const top = route.page === "game" ? "store" : route.page;
  return (
    <div className="m-app">
      {route.page !== "game" && (
        <header className="m-top">
          <Wordmark />
          <button className={`m-me ${route.page === "me" ? "on" : ""}`} onClick={() => tab("/me")} aria-label="Account">
            <Avatar user={me} size={34} />
          </button>
        </header>
      )}
      <main className="m-main" key={route.page === "game" ? `game-${route.slug}` : route.page}>
        {route.page === "store" && <Store owned={owned} />}
        {route.page === "library" && <Library items={library} />}
        {route.page === "friends" && <Friends social={social} />}
        {route.page === "me" && <Me me={me} onLogout={onLogout} />}
        {route.page === "game" && <Game slug={route.slug} shot={route.shot} owned={owned.has(route.slug)} onLibraryChange={refreshLibrary} />}
      </main>
      <nav className="m-tabs">
        <TabButton icon="compass" label="Store" on={top === "store"} onClick={() => tab("/store")} />
        <TabButton icon="grid" label="Library" on={top === "library"} onClick={() => tab("/library")} />
        <TabButton icon="users" label="Friends" on={top === "friends"} onClick={() => tab("/friends")} badge={social.unread + requests} />
      </nav>
    </div>
  );
}

function TabButton({ icon, label, on, onClick, badge }: { icon: string; label: string; on: boolean; onClick: () => void; badge?: number }) {
  return (
    <button className={`m-tab ${on ? "on" : ""}`} onClick={onClick}>
      <span className="m-tab-icon">
        <Icon name={icon} size={22} />
        {!!badge && <span className="m-badge">{badge}</span>}
      </span>
      {label}
    </button>
  );
}

function Avatar({ user, size, status }: { user: { display_name: string; avatar?: string | null }; size: number; status?: string }) {
  const url = user.avatar ? `${session.server}/images/${user.avatar}` : null;
  return (
    <span className="m-avatar" style={{ width: size, height: size }}>
      {url ? <img src={url} alt="" /> : <span style={{ fontSize: size * 0.42 }}>{user.display_name[0]?.toUpperCase()}</span>}
      {status && <i className={`m-dot p-${status}`} />}
    </span>
  );
}

// ---- store, library, game --------------------------------------------------------------------

function Store({ owned }: { owned: Set<string> }) {
  const [q, setQ] = useState("");
  const [games, setGames] = useState<GameSummary[] | null>(null);
  useEffect(() => {
    const t = setTimeout(() => api.store(q.trim()).then(setGames, (e) => toast(errorText(e), true)), q ? 200 : 0);
    return () => clearTimeout(t);
  }, [q]);

  return (
    <div className="m-page">
      <h1 className="m-title">Store</h1>
      <label className="m-search">
        <Icon name="search" size={16} />
        <input placeholder="Search games" value={q} onChange={(e) => setQ(e.target.value)} enterKeyHint="search" />
        {q && (
          <button onClick={() => setQ("")} aria-label="Clear">
            <Icon name="x" size={16} />
          </button>
        )}
      </label>
      {!games && <Spinner />}
      {games?.length === 0 && <Empty title={q ? "No games found" : "Nothing here yet"} text="Games show up once someone publishes a version." />}
      <div className="m-wall">
        {games?.map((g) => (
          <Poster key={g.slug} game={g} sub={`by ${g.owner}`} tag={owned.has(g.slug) ? "In library" : undefined} />
        ))}
      </div>
    </div>
  );
}

function Library({ items }: { items: LibraryEntry[] | null }) {
  const sorted = useMemo(() => [...(items ?? [])].sort((a, b) => (b.last_played_at ?? 0) - (a.last_played_at ?? 0)), [items]);
  return (
    <div className="m-page">
      <h1 className="m-title">Library</h1>
      {!items && <Spinner />}
      {items?.length === 0 && <Empty title="No games yet" text="Add games from the store. Install and play them in the desktop app." />}
      <div className="m-wall">
        {sorted.map((l) => (
          <Poster key={l.game.slug} game={l.game} sub={l.playtime_seconds ? formatPlaytime(l.playtime_seconds) : "Never played"} />
        ))}
      </div>
    </div>
  );
}

function Poster({ game, sub, tag }: { game: GameSummary; sub: string; tag?: string }) {
  return (
    <button className="m-poster" onClick={() => go(`/game/${encodeURIComponent(game.slug)}`)}>
      <GameImage game={game} kind="cover" />
      <div className="m-poster-shade" />
      {tag && <span className="m-tag on-art">{tag}</span>}
      <div className="m-poster-text">
        <div className="m-poster-title">{game.title}</div>
        <div className="m-poster-sub">{sub}</div>
      </div>
    </button>
  );
}

function Empty({ title, text }: { title: string; text: string }) {
  return (
    <div className="m-empty">
      <h2>{title}</h2>
      <p className="m-dim">{text}</p>
    </div>
  );
}

function Game({ slug, shot, owned, onLibraryChange }: { slug: string; shot?: number; owned: boolean; onLibraryChange: () => void }) {
  const [game, setGame] = useState<GameDetail | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.game(slug).then(setGame, (e) => toast(errorText(e), true));
  }, [slug]);

  const toggle = async () => {
    setBusy(true);
    try {
      if (owned) await api.removeFromLibrary(slug);
      else await api.addToLibrary(slug);
      await onLibraryChange();
      toast(owned ? "Removed from your library" : "Added. Install it from the desktop app.");
    } catch (e) {
      toast(errorText(e), true);
    } finally {
      setBusy(false);
    }
  };

  if (!game) {
    return (
      <div className="m-page">
        <BackButton />
        <Spinner />
      </div>
    );
  }
  const latest = game.versions[0];
  return (
    <div className="m-game">
      <section className="m-hero">
        <div className="m-hero-art">
          <GameImage game={game} kind="banner" />
        </div>
        <BackButton />
        <div className="m-hero-inner">
          <div className="m-hero-poster">
            <GameImage game={game} kind="cover" />
          </div>
          <div className="m-hero-info">
            <h1 className="m-game-title">{game.title}</h1>
            <div className="m-byline">
              by <b>{game.owner}</b>
              {latest && <> · v{latest.version}</>}
            </div>
          </div>
        </div>
      </section>
      <div className="m-page m-game-body">
        {game.summary && <p className="m-summary">{game.summary}</p>}
        <div className="m-row">
          <button className={`m-btn ${owned ? "ghost" : "accent"}`} disabled={busy || (!owned && !latest)} onClick={toggle}>
            {owned ? (
              <>
                <Icon name="check" size={18} /> In library
              </>
            ) : (
              <>
                <Icon name="plus" size={18} /> Add to library
              </>
            )}
          </button>
        </div>
        <div className="m-tags">
          {game.platforms.map((p) => (
            <span key={p} className="m-tag">
              {platformLabel(p)}
            </span>
          ))}
          {latest && <span className="m-tag">Updated {timeAgo(latest.created_at)}</span>}
        </div>
        {game.screenshots?.length > 0 && (
          <div className="m-shots">
            {game.screenshots.map((id, i) => (
              <button key={id} className="m-shot" onClick={() => go(`/game/${encodeURIComponent(slug)}/shot/${i}`)}>
                <img src={`${session.server}/images/${id}`} alt={`Screenshot ${i + 1}`} loading="lazy" />
              </button>
            ))}
          </div>
        )}
        {game.description && (
          <section className="m-card">
            <h2>About</h2>
            <p className="m-about">{game.description}</p>
          </section>
        )}
        <section className="m-card">
          <h2>Patch notes</h2>
          {game.versions.length === 0 && <p className="m-dim">No versions published yet.</p>}
          {game.versions.slice(0, 12).map((v) => (
            <div key={v.version} className="m-note">
              <div className="m-note-head">
                <b>v{v.version}</b>
                <span className="m-dim m-small">{timeAgo(v.created_at)}</span>
              </div>
              {v.changelog && <p>{v.changelog}</p>}
            </div>
          ))}
        </section>
      </div>
      {shot !== undefined && game.screenshots?.length > 0 && <ShotViewer ids={game.screenshots} start={shot} />}
    </div>
  );
}

/** Full-screen screenshots: swipe between them; back (or tapping ×) closes. */
function ShotViewer({ ids, start }: { ids: string[]; start: number }) {
  const strip = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(start);
  useLayoutEffect(() => {
    const el = strip.current;
    if (el) el.scrollLeft = el.clientWidth * Math.min(start, ids.length - 1);
  }, []);
  return (
    <div className="m-viewer">
      <div className="m-viewer-strip" ref={strip} onScroll={(e) => setAt(Math.round(e.currentTarget.scrollLeft / e.currentTarget.clientWidth))}>
        {ids.map((id, i) => (
          <div key={id} className="m-viewer-page">
            <img src={`${session.server}/images/${id}`} alt={`Screenshot ${i + 1}`} loading={Math.abs(i - start) < 2 ? "eager" : "lazy"} />
          </div>
        ))}
      </div>
      <button className="m-viewer-close" onClick={() => history.back()} aria-label="Close">
        <Icon name="x" size={22} />
      </button>
      <div className="m-viewer-count">
        {at + 1} / {ids.length}
      </div>
    </div>
  );
}

function BackButton() {
  return (
    <button className="m-back" onClick={() => history.back()} aria-label="Back">
      <Icon name="chevron" size={20} />
    </button>
  );
}

// ---- friends & chat --------------------------------------------------------------------------

function presenceText(f: Friend): string {
  if (f.presence.status === "in_game") return `Playing ${f.presence.game?.title ?? "a game"}`;
  if (f.presence.status === "online") return f.presence.room ? "In a voice room" : "Online";
  return f.presence.last_seen_at ? `Last seen ${timeAgo(f.presence.last_seen_at)}` : "Offline";
}

const order = { in_game: 0, online: 1, offline: 2 } as const;

function Friends({ social }: { social: Social }) {
  const data = social.friends;
  const [q, setQ] = useState("");
  const [results, setResults] = useState<User[] | null>(null);

  useEffect(() => {
    if (q.trim().length < 2) return setResults(null);
    const t = setTimeout(() => api.searchUsers(q.trim()).then(setResults, () => {}), 250);
    return () => clearTimeout(t);
  }, [q]);

  const act = async (f: () => Promise<void>, done?: string) => {
    try {
      await f();
      social.refresh();
      if (done) toast(done);
    } catch (e) {
      toast(errorText(e), true);
    }
  };

  const unread = (u: string) => social.conversations.find((c) => c.user.username === u)?.unread ?? 0;
  const lastMessage = (u: string) => social.conversations.find((c) => c.user.username === u)?.last ?? null;
  const known = new Set([...(data?.friends.map((f) => f.user.username) ?? []), ...(data?.outgoing.map((u) => u.username) ?? [])]);
  const sorted = [...(data?.friends ?? [])].sort(
    (a, b) => order[a.presence.status] - order[b.presence.status] || (lastMessage(b.user.username)?.created_at ?? 0) - (lastMessage(a.user.username)?.created_at ?? 0),
  );
  const online = sorted.filter((f) => f.presence.status !== "offline").length;

  return (
    <div className="m-page">
      <h1 className="m-title">Friends</h1>
      <label className="m-search">
        <Icon name="search" size={16} />
        <input placeholder="Find people to add" value={q} onChange={(e) => setQ(e.target.value)} autoCapitalize="none" autoCorrect="off" />
        {q && (
          <button onClick={() => setQ("")} aria-label="Clear">
            <Icon name="x" size={16} />
          </button>
        )}
      </label>
      {results && (
        <section className="m-section">
          {results.length === 0 && <p className="m-dim m-small">Nobody by that name.</p>}
          {results.map((u) => (
            <div key={u.username} className="m-person">
              <Avatar user={u} size={42} />
              <div className="m-person-text">
                <b>{u.display_name}</b>
                <span>@{u.username}</span>
              </div>
              {known.has(u.username) ? (
                <span className="m-dim m-small">{data?.outgoing.some((o) => o.username === u.username) ? "Requested" : "Friends"}</span>
              ) : (
                <button className="m-mini" onClick={() => act(() => api.addFriend(u.username), `Friend request sent to ${u.display_name}`)}>
                  <Icon name="plus" size={18} />
                </button>
              )}
            </div>
          ))}
        </section>
      )}
      {!data && <Spinner />}
      {data && data.incoming.length > 0 && (
        <section className="m-section">
          <h3 className="m-side-title">Requests · {data.incoming.length}</h3>
          {data.incoming.map((u) => (
            <div key={u.username} className="m-person">
              <Avatar user={u} size={42} />
              <div className="m-person-text">
                <b>{u.display_name}</b>
                <span>@{u.username} wants to be friends</span>
              </div>
              <button className="m-mini accept" aria-label="Accept" onClick={() => act(() => api.addFriend(u.username))}>
                <Icon name="check" size={18} />
              </button>
              <button className="m-mini" aria-label="Decline" onClick={() => act(() => api.removeFriend(u.username))}>
                <Icon name="x" size={18} />
              </button>
            </div>
          ))}
        </section>
      )}
      {data && (
        <section className="m-section">
          <h3 className="m-side-title">
            Friends · {online} online
            {!social.connected && <span className="m-offline"> · reconnecting</span>}
          </h3>
          {data.friends.length === 0 && <p className="m-dim m-small">No friends yet. Search for someone above.</p>}
          {sorted.map((f) => {
            const n = unread(f.user.username);
            const last = lastMessage(f.user.username);
            return (
              <button
                key={f.user.username}
                className={`m-person tap ${f.presence.status === "offline" ? "offline" : ""}`}
                onClick={() => go(`/chat/${encodeURIComponent(f.user.username)}`)}
              >
                <Avatar user={f.user} size={42} status={f.presence.status} />
                <div className="m-person-text">
                  <b>{f.user.display_name}</b>
                  <span className={n ? "unread" : f.presence.status === "in_game" ? "in-game" : ""}>
                    {n && last ? last.body : presenceText(f)}
                  </span>
                </div>
                {n > 0 && <span className="m-badge">{n}</span>}
              </button>
            );
          })}
          {data.outgoing.length > 0 && (
            <p className="m-dim m-small">Waiting on {data.outgoing.map((u) => u.display_name).join(", ")} to accept.</p>
          )}
          <button className="m-link" onClick={() => go("/me")}>
            Invite someone who isn't on Condensate yet
          </button>
        </section>
      )}
    </div>
  );
}

function Chat({ me, username, social }: { me: string; username: string; social: Social }) {
  const friend = social.friends?.friends.find((f) => f.user.username === username);
  const convo = social.conversations.find((c) => c.user.username === username);
  const user = friend?.user ?? convo?.user ?? null;
  const [messages, setMessages] = useState<ChatMessage[] | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const { onMessage, markRead, setOpenChat } = social;

  useEffect(() => {
    setOpenChat(username);
    api.messages(username).then(setMessages, (e) => toast(errorText(e), true));
    markRead(username);
    const off = onMessage((m) => {
      if (m.from !== username && m.to !== username) return;
      setMessages((list) => (list && !list.some((x) => x.id === m.id) ? [...list, m] : list));
    });
    return () => {
      off();
      setOpenChat(null);
    };
  }, [username]);

  // Stay at the bottom as messages arrive and when the keyboard resizes the page.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const r = new ResizeObserver(() => (el.scrollTop = el.scrollHeight));
    r.observe(el);
    return () => r.disconnect();
  }, []);

  const send = async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      const m = await api.send(username, body);
      setMessages((list) => (list && !list.some((x) => x.id === m.id) ? [...list, m] : list));
      setText("");
    } catch (e) {
      toast(errorText(e), true);
    } finally {
      setSending(false);
      input.current?.focus();
    }
  };

  return (
    <div className="m-chat">
      <header className="m-chat-head">
        <button className="m-back inline" onClick={() => history.back()} aria-label="Back">
          <Icon name="chevron" size={20} />
        </button>
        {user && <Avatar user={user} size={36} status={friend?.presence.status} />}
        <div className="m-person-text">
          <div className="m-chat-name">{user?.display_name ?? username}</div>
          <span className={friend?.presence.status === "in_game" ? "in-game" : ""}>{friend ? presenceText(friend) : `@${username}`}</span>
        </div>
      </header>
      <div className="m-chat-scroll" ref={scroller}>
        {!messages && <Spinner />}
        {messages?.length === 0 && <p className="m-dim m-center m-chat-start">Say hi to {user?.display_name ?? username}.</p>}
        {messages?.map((m, i) => {
          const prev = messages[i - 1];
          const mine = m.from === me;
          const grouped = prev && prev.from === m.from && m.created_at - prev.created_at < 300;
          const gap = !prev || m.created_at - prev.created_at > 3600;
          return (
            <div key={m.id}>
              {gap && <div className="m-chat-time">{dayTime(m.created_at)}</div>}
              <div className={`m-bubble-row ${mine ? "mine" : ""} ${grouped && !gap ? "grouped" : ""}`}>
                <div className="m-bubble">{m.body}</div>
              </div>
            </div>
          );
        })}
      </div>
      {friend ? (
        <form
          className="m-composer"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <textarea ref={input} rows={1} placeholder={`Message ${user?.display_name ?? username}`} value={text} onChange={(e) => setText(e.target.value)} maxLength={4000} />
          <button className="m-send" disabled={!text.trim() || sending} aria-label="Send">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
              <path d="M3.4 20.4l17.45-7.48a1 1 0 0 0 0-1.84L3.4 3.6a.99.99 0 0 0-1.39.91L2 9.12c0 .5.37.93.87.99L17 12 2.87 13.88c-.5.07-.87.5-.87 1l.01 4.61c0 .71.73 1.2 1.39.91z" />
            </svg>
          </button>
        </form>
      ) : (
        <p className="m-dim m-small m-center m-composer-note">You can only message friends.</p>
      )}
    </div>
  );
}

function dayTime(t: number): string {
  const d = new Date(t * 1000);
  const today = new Date();
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (d.toDateString() === today.toDateString()) return time;
  return `${d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })} · ${time}`;
}

// ---- account ---------------------------------------------------------------------------------

/** Invite codes: each one lets a friend make an account. */
function Invites() {
  const [invites, setInvites] = useState<Invite[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setError(null);
    api.invites().then(setInvites, (e) => setError(errorText(e)));
  }, []);
  useEffect(load, [load]);

  const send = (code: string) => {
    const text = `Join me on Condensate. Install it from ${session.server}/download/ and make an account with this invite code: ${code}`;
    if (share(text) === "copied") toast("Invite copied");
  };

  const create = async () => {
    setBusy(true);
    try {
      const invite = await api.createInvite();
      setInvites((list) => [invite, ...(list ?? [])]);
    } catch (e) {
      toast(errorText(e), true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="m-card">
      <h2>Invite friends</h2>
      <p className="m-dim m-small">Each code makes one account, and lets that friend set a new password if they forget theirs. Tap a code to copy it.</p>
      <button className="m-btn" disabled={busy} onClick={create}>
        Create invite code
      </button>
      {error && (
        <p className="m-error">
          Couldn't load your codes: {error}{" "}
          <button className="m-link" onClick={load}>
            Try again
          </button>
        </p>
      )}
      {!invites && !error && <Spinner />}
      {invites && invites.length > 0 && (
        <ul className="m-invites">
          {invites.map((i) => (
            <li key={i.code} className={i.used_by ? "used" : ""}>
              <button
                className="m-invite-code"
                onClick={() => {
                  copy(i.code);
                  toast(`${i.code} copied`);
                }}
              >
                <code>{i.code}</code>
                <span>{i.used_by ? `Used by ${i.used_by}` : `Unused · ${timeAgo(i.created_at)}`}</span>
              </button>
              {!i.used_by && (
                <button className="m-share" onClick={() => send(i.code)}>
                  Share
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Me({ me, onLogout }: { me: User; onLogout: () => void }) {
  return (
    <div className="m-page">
      <div className="m-profile">
        <Avatar user={me} size={96} />
        <h1 className="m-title">{me.display_name}</h1>
        <div className="m-dim">@{me.username}</div>
        {me.bio && <p className="m-soft m-center">{me.bio}</p>}
      </div>
      <Invites />
      <section className="m-card">
        <h2>Account</h2>
        <dl className="m-facts">
          <dt>Server</dt>
          <dd>{session.server.replace(/^https?:\/\//, "")}</dd>
          <dt>Member since</dt>
          <dd>{new Date(me.created_at * 1000).toLocaleDateString([], { year: "numeric", month: "long" })}</dd>
        </dl>
        <p className="m-dim m-small">Edit your profile, install games and voice chat in the desktop app.</p>
        <button className="m-btn ghost" onClick={() => confirm("Log out of Condensate on this phone?") && onLogout()}>
          Log out
        </button>
      </section>
    </div>
  );
}

// The phone app talks to the server's HTTP API directly (the desktop app goes through Rust).
// In the Android app, requests go through the Java bridge, since the server sends no CORS headers.
import type { ChatMessage, Conversation, FriendsResponse, GameDetail, GameSummary, Invite, User } from "../api";

export const DEFAULT_SERVER = "https://oort-cloud.tail4b4a9d.ts.net";

interface NativeBridge {
  request(id: string, method: string, url: string, headers: string, body: string | null): void;
  /** Open Android's share sheet. */
  share(text: string): void;
  copy(text: string): void;
}

declare global {
  interface Window {
    CondensateNative?: NativeBridge;
    __nativeResponse?: (id: string, status: number, text: string) => void;
    __resume?: () => void;
  }
}

const pending = new Map<string, (r: { status: number; text: string }) => void>();
let seq = 0;
window.__nativeResponse = (id, status, text) => {
  pending.get(id)?.({ status, text });
  pending.delete(id);
};

async function http(method: string, url: string, headers: Record<string, string>, body: string | null): Promise<{ status: number; text: string }> {
  const native = window.CondensateNative;
  if (native) {
    const id = String(++seq);
    return new Promise((resolve) => {
      pending.set(id, resolve);
      native.request(id, method, url, JSON.stringify(headers), body);
    });
  }
  // In a desktop browser (development), the Vite dev server proxies /__server to the server.
  const r = await fetch(url.replace(session.server, "/__server"), { method, headers, body: body ?? undefined });
  return { status: r.status, text: await r.text() };
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

/** Send text to another app (in a desktop browser, copy it). */
export function share(text: string): "shared" | "copied" {
  if (window.CondensateNative) {
    window.CondensateNative.share(text);
    return "shared";
  }
  copy(text);
  return "copied";
}

export function copy(text: string) {
  if (window.CondensateNative) window.CondensateNative.copy(text);
  else navigator.clipboard.writeText(text).catch(() => {});
}

/** The login, kept in local storage. */
export const session = {
  server: DEFAULT_SERVER,
  token: "",
};

const KEY = "condensate.session";
export function loadSession(): { server: string; token: string; user: User } | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (s?.token && s?.server && s?.user) return s;
  } catch {
    /* ignore */
  }
  return null;
}
export function saveSession(s: { server: string; token: string; user: User } | null) {
  try {
    if (s) localStorage.setItem(KEY, JSON.stringify(s));
    else localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

export const LOGGED_OUT = "condensate:logged-out";

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (session.token) headers.Authorization = `Bearer ${session.token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await http(method, `${session.server}/api/v1${path}`, headers, body === undefined ? null : JSON.stringify(body));
  if (r.status === 0) throw new ApiError(`Can't reach the server (${r.text})`, 0);
  if (r.status === 401 && session.token) window.dispatchEvent(new Event(LOGGED_OUT));
  if (r.status >= 400) {
    let message = `${r.status}`;
    try {
      message = JSON.parse(r.text).message ?? message;
    } catch {
      /* not JSON */
    }
    throw new ApiError(message, r.status);
  }
  return (r.text ? JSON.parse(r.text) : undefined) as T;
}

const enc = encodeURIComponent;

export interface LibraryEntry {
  game: GameSummary;
  playtime_seconds: number;
  last_played_at: number | null;
}

export const api = {
  resetPassword: (invite: string, password: string) =>
    call<{ token: string; user: User }>("POST", "/auth/reset-password", { invite_code: invite, new_password: password }),
  login: (username: string, password: string) => call<{ token: string; user: User }>("POST", "/auth/login", { username, password }),
  logout: () => call<void>("POST", "/auth/logout"),
  me: () => call<User>("GET", "/me"),
  store: (q: string) => call<GameSummary[]>("GET", `/games?q=${enc(q)}&limit=200`),
  game: (slug: string) => call<GameDetail>("GET", `/games/${enc(slug)}`),
  library: () => call<LibraryEntry[]>("GET", "/library"),
  addToLibrary: (slug: string) => call<void>("PUT", `/library/${enc(slug)}`),
  removeFromLibrary: (slug: string) => call<void>("DELETE", `/library/${enc(slug)}`),
  friends: () => call<FriendsResponse>("GET", "/friends"),
  searchUsers: (q: string) => call<User[]>("GET", `/users?q=${enc(q)}`),
  addFriend: (username: string) => call<void>("PUT", `/friends/${enc(username)}`),
  removeFriend: (username: string) => call<void>("DELETE", `/friends/${enc(username)}`),
  conversations: () => call<Conversation[]>("GET", "/conversations"),
  messages: (username: string) => call<ChatMessage[]>("GET", `/messages/${enc(username)}?limit=100`),
  send: (username: string, body: string) => call<ChatMessage>("POST", `/messages/${enc(username)}`, { body }),
  invites: () => call<Invite[]>("GET", "/invites"),
  createInvite: () => call<Invite>("POST", "/invites"),
  markRead: (username: string) => call<void>("POST", `/messages/${enc(username)}/read`),
};

export function wsUrl(): string {
  const base = window.CondensateNative ? session.server : `${location.origin}/__server`;
  return `${base.replace(/^http/, "ws")}/api/v1/ws?token=${enc(session.token)}`;
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

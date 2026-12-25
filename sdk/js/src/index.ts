import { Connection, electronBridge, findConnection } from "./connection.js";
import { nextFrame, Overlay } from "./overlay.js";
import type { Events, Friend, Lobby, LobbyData, LobbySummary, Member, Message, Payload, SendOptions, State, User } from "./types.js";

export type { Connection } from "./connection.js";
export type * from "./types.js";

export interface CondensateOptions {
  /**
   * Your game's id in Condensate (shown in Studio). Needed while developing; when Condensate starts
   * the game, it says which one it is.
   */
  gameId?: string;
  /** How to reach the Condensate app, when it can't be found automatically. */
  connection?: Connection | (() => Promise<Connection | null> | Connection | null);
  /**
   * Default true: join the lobby when the player clicks Join on a friend, or accepts an invite, in
   * Condensate. Turn it off to handle `joinRequested` yourself.
   */
  autoJoin?: boolean;
  /** The key that saves a feedback screenshot, as in `KeyboardEvent.key`. Default "F12"; null for none. */
  screenshotKey?: string | null;
  /**
   * Takes a feedback screenshot. By default it's the whole window in Electron (with the helper), and
   * the largest canvas elsewhere.
   */
  captureScreenshot?: () => Promise<Blob | ArrayBuffer | Uint8Array>;
  /** Describes the current moment (level, position, ...). Saved with each feedback screenshot. */
  feedbackContext?: () => Record<string, unknown>;
}

const HEADER = 6;
const MODE_LOOSE = 1;
const MODE_RELIABLE = 2;
const MODE_SCREENSHOT = 4;
const MAX_PACKET = 1 << 20;
/** The first byte of a message says how the rest is written. */
const BYTES = 0;
const JSON_TEXT = 1;
const REQUEST_TIMEOUT = 15_000;
/** Messages kept while nothing listens for them (e.g. the game's screen is still loading). */
const MAX_WAITING = 4096;
/** Skip unreliable messages while this much waits to be sent. */
const MAX_BUFFERED = 1 << 20;
const MAX_SHOT_WIDTH = 1920;

const OFFLINE: State = { status: "disconnected", user: null, lobby: null, me: null, isHost: false, recording: false, error: null };

type Handler<K extends keyof Events> = (event: Events[K]) => void;
type Reply = Record<string, any> & { op: string };

/**
 * Condensate multiplayer: who's playing, lobbies, invites, and messages between players.
 *
 * ```js
 * const condensate = new Condensate({ gameId: "my-game" });
 * await condensate.connect();
 * condensate.on("message", ({ from, data }) => ...);
 * await condensate.createLobby({ maxMembers: 4 });
 * condensate.broadcast({ type: "move", x: 3, y: 5 });
 * ```
 */
export class Condensate {
  private current: State = OFFLINE;
  private ws: WebSocket | null = null;
  private connecting: Promise<User> | null = null;
  private readonly handlers = new Map<keyof Events, Set<Handler<any>>>();
  private readonly pending = new Map<number, { resolve: (r: Reply) => void; reject: (e: Error) => void }>();
  private lastRid = 0;
  private waiting: Message[] = [];
  private pendingJoin: string | null = null;
  // Feedback recordings that include this game: its lobby's, and the player's voice room's.
  private lobbySession: string | null = null;
  private roomSession: string | null = null;
  private readonly overlay = new Overlay();
  private capturing = false;

  constructor(readonly options: CondensateOptions = {}) {}

  /** The current state. A new object each time something changes. */
  get state(): State {
    return this.current;
  }

  /** Call `handler` on every `event`. Returns a function that stops it. */
  on<K extends keyof Events>(event: K, handler: Handler<K>): () => void {
    let set = this.handlers.get(event);
    if (!set) this.handlers.set(event, (set = new Set()));
    set.add(handler);
    // Hand over what arrived before anyone listened.
    if (event === "message" && this.waiting.length) {
      queueMicrotask(() => {
        if (!this.handlers.get("message")?.size) return;
        for (const m of this.waiting.splice(0)) this.emit("message", m);
      });
    } else if (event === "joinRequested" && this.pendingJoin) {
      const lobby = this.pendingJoin;
      this.pendingJoin = null;
      queueMicrotask(() => this.emit("joinRequested", lobby));
    }
    return () => void set.delete(handler);
  }

  // ---- connecting ---------------------------------------------------------------------------

  /** Connect to the Condensate app. Resolves with who's playing. Call again to retry. */
  connect(): Promise<User> {
    if (this.current.status === "connected" && this.current.user) return Promise.resolve(this.current.user);
    if (!this.connecting) {
      const attempt: Promise<User> = this.open(() => this.connecting === attempt).finally(() => {
        if (this.connecting === attempt) this.connecting = null;
      });
      this.connecting = attempt;
    }
    return this.connecting;
  }

  /** Leave the lobby and disconnect. */
  disconnect(): void {
    const wasConnecting = this.connecting !== null;
    this.connecting = null;
    if (this.ws || wasConnecting) this.closed("disconnected", null);
    this.overlay.remove();
  }

  private async open(wanted: () => boolean): Promise<User> {
    await Promise.resolve(); // so `connecting` is set before anything below looks at it
    if (!wanted()) throw new Error("disconnected");
    this.set({ status: "connecting", error: null });
    try {
      const { connection, gameId } = this.options;
      const found = typeof connection === "function" ? await connection() : (connection ?? (await findConnection()));
      if (!wanted()) throw new Error("disconnected");
      if (!found) throw new Error("Couldn't find Condensate. Start the game from Condensate, or keep the app running while you develop.");
      const game = found.game || gameId;
      if (!game) throw new Error("Set gameId to your game's id in Condensate.");
      const url = new URL(found.api);
      url.searchParams.set("token", found.token);
      url.searchParams.set("game", game);
      return await this.handshake(url.href, wanted);
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      if (wanted()) this.set({ status: "disconnected", error: error.message });
      throw error;
    }
  }

  private handshake(url: string, wanted: () => boolean): Promise<User> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      this.ws = ws;
      let problem: string | null = null;
      ws.onmessage = (e: MessageEvent) => {
        if (this.ws !== ws) return;
        if (typeof e.data !== "string") return this.onPacket(new Uint8Array(e.data));
        const m = JSON.parse(e.data) as Reply;
        if (m.op === "welcome") {
          const user = toUser(m.you);
          this.set({ status: "connected", user });
          resolve(user);
          this.emit("connected", user);
        } else {
          // The app explains a refusal, then hangs up.
          if (m.op === "error" && m.rid == null) problem = m.message;
          this.onEvent(m);
        }
      };
      ws.onclose = () => {
        reject(new Error(problem ?? (wanted() ? "Couldn't connect to Condensate. Is it running?" : "disconnected")));
        if (this.ws === ws && this.current.status === "connected") this.closed("disconnected", problem ?? "Lost the connection to Condensate.");
        else if (this.ws === ws) this.ws = null;
      };
      ws.onerror = () => {}; // `close` follows
    });
  }

  private closed(reason: string, error: string | null) {
    const { ws } = this;
    this.ws = null;
    if (ws) ws.close();
    for (const p of this.pending.values()) p.reject(new Error("Lost the connection to Condensate."));
    this.pending.clear();
    this.leaveLocal("disconnected");
    this.roomSession = null;
    this.updateRecording("");
    const was = this.current.status;
    this.set({ ...OFFLINE, error });
    if (was === "connected") this.emit("disconnected", error ?? reason);
  }

  // ---- lobbies ------------------------------------------------------------------------------

  /**
   * Create a lobby and become its host (member 1). Friends see a Join button in Condensate unless
   * it's `inviteOnly`. When the host leaves, the lobby closes.
   */
  async createLobby(options: { maxMembers?: number; inviteOnly?: boolean; data?: LobbyData } = {}): Promise<Lobby> {
    const { maxMembers = 8, inviteOnly = false, data = {} } = options;
    await this.request({ op: "create_lobby", max_members: maxMembers, visibility: inviteOnly ? "invite_only" : "friends", data });
    return this.lobbyOrThrow();
  }

  async joinLobby(id: string): Promise<Lobby> {
    if (this.current.lobby?.id !== id) await this.request({ op: "join_lobby", lobby: id });
    return this.lobbyOrThrow();
  }

  /** Leave the lobby. If you're the host, it closes for everyone. */
  leaveLobby(): void {
    if (!this.current.lobby) return;
    this.ws?.send(JSON.stringify({ op: "leave_lobby" }));
    this.leaveLocal("left");
  }

  /** Invite a friend. They get a notification in Condensate with a Join button. */
  async invite(username: string): Promise<void> {
    await this.request({ op: "invite", user: username });
  }

  /** Host only: replace the lobby's data (up to 8 KB of JSON). */
  async setLobbyData(data: LobbyData): Promise<void> {
    await this.request({ op: "set_lobby_data", data });
  }

  /** Host only: remove someone from the lobby. */
  async kick(memberId: number): Promise<void> {
    await this.request({ op: "kick", member: memberId });
  }

  /** Lobbies for this game that you can join: your friends', and ones you're invited to. */
  async listLobbies(): Promise<LobbySummary[]> {
    const { lobbies } = await this.request({ op: "list_lobbies" });
    return lobbies.map((l: any) => ({ id: l.id, host: toUser(l.host), members: l.members, maxMembers: l.max_members, data: l.data }));
  }

  async listFriends(): Promise<Friend[]> {
    const { friends } = await this.request({ op: "list_friends" });
    return friends.map((f: any) => ({ ...toUser(f), status: f.status, game: f.game, lobby: f.lobby }));
  }

  // ---- messages -----------------------------------------------------------------------------

  /** Send to everyone else in the lobby. (You don't get your own messages.) */
  broadcast(data: Payload, options?: SendOptions): void {
    this.sendTo(0, data, options);
  }

  /** Send to one member (1 is the host). */
  send(memberId: number, data: Payload, options?: SendOptions): void {
    if (!Number.isInteger(memberId) || memberId < 1) throw new Error(`${memberId} isn't a member id. Use broadcast() to send to everyone.`);
    if (memberId === this.current.me?.id) throw new Error("That's you: messages only go to other members.");
    this.sendTo(memberId, data, options);
  }

  private sendTo(target: number, data: Payload, { reliable = true, channel = 0 }: SendOptions = {}) {
    const { ws } = this;
    if (!ws || !this.current.lobby) throw new Error("Join a lobby before sending messages.");
    if (!reliable && ws.bufferedAmount > MAX_BUFFERED) return;
    const [kind, body] = encode(data);
    if (body.length + 1 > MAX_PACKET) throw new Error("A message can be at most 1 MB.");
    const frame = new Uint8Array(HEADER + 1 + body.length);
    new DataView(frame.buffer).setUint32(0, target, true);
    frame[4] = channel;
    frame[5] = reliable ? MODE_RELIABLE : MODE_LOOSE;
    frame[HEADER] = kind;
    frame.set(body, HEADER + 1);
    ws.send(frame);
  }

  private onPacket(frame: Uint8Array) {
    if (!this.current.lobby || frame.length <= HEADER) return;
    const from = new DataView(frame.buffer, frame.byteOffset).getUint32(0, true);
    const body = frame.subarray(HEADER + 1);
    let data: unknown = body;
    if (frame[HEADER] === JSON_TEXT) {
      try {
        data = JSON.parse(new TextDecoder().decode(body));
      } catch {
        return this.emit("error", new Error(`Member ${from} sent a message that can't be read.`));
      }
    }
    const message: Message = { from, member: this.current.lobby.members.find((m) => m.id === from), data, channel: frame[4] };
    if (this.handlers.get("message")?.size && !this.waiting.length) this.emit("message", message);
    else if (this.waiting.push(message) > MAX_WAITING) this.waiting.shift();
  }

  // ---- feedback recordings ------------------------------------------------------------------

  /**
   * Host only: start or stop recording feedback. While it's on, voice chat is saved and transcribed
   * for the game's developer, and players can save screenshots with F12. Players are told.
   */
  async setFeedback(on: boolean): Promise<void> {
    await this.request({ op: "set_feedback", on });
  }

  /** Save a feedback screenshot, like the F12 key does. Does nothing unless a recording is running. */
  async takeScreenshot(note = ""): Promise<void> {
    if (!this.current.recording || this.capturing) return;
    this.capturing = true;
    try {
      const jpeg = await this.overlay.hiddenDuring(() => this.capture());
      const meta = new TextEncoder().encode(JSON.stringify({ scene: globalThis.location?.pathname ?? "", note, context: this.options.feedbackContext?.() }));
      const frame = new Uint8Array(HEADER + 4 + meta.length + jpeg.length);
      frame[5] = MODE_SCREENSHOT;
      new DataView(frame.buffer).setUint32(HEADER, meta.length, true);
      frame.set(meta, HEADER + 4);
      frame.set(jpeg, HEADER + 4 + meta.length);
      this.ws?.send(frame);
      this.overlay.announce("Screenshot saved for feedback", 2);
      this.emit("screenshot", undefined);
    } finally {
      this.capturing = false;
    }
  }

  private async capture(): Promise<Uint8Array> {
    const custom = this.options.captureScreenshot ?? electronBridge()?.capture;
    if (custom) {
      const image = await custom();
      if (image instanceof Uint8Array) return image;
      return new Uint8Array(image instanceof Blob ? await image.arrayBuffer() : image);
    }
    const area = (c: HTMLCanvasElement) => c.clientWidth * c.clientHeight;
    const canvas = [...document.querySelectorAll("canvas")].sort((a, b) => area(b) - area(a))[0];
    if (!canvas || !area(canvas)) throw new Error("Can't take a screenshot here: set the captureScreenshot option.");
    // Right after the game draws a frame: WebGL canvases are blank at other times.
    await nextFrame();
    const scale = Math.min(1, MAX_SHOT_WIDTH / canvas.width);
    const copy = document.createElement("canvas");
    copy.width = Math.round(canvas.width * scale);
    copy.height = Math.round(canvas.height * scale);
    copy.getContext("2d")!.drawImage(canvas, 0, 0, copy.width, copy.height);
    const blob = await new Promise<Blob | null>((resolve) => copy.toBlob(resolve, "image/jpeg", 0.85));
    if (!blob) throw new Error("Couldn't capture the game's canvas.");
    return new Uint8Array(await blob.arrayBuffer());
  }

  private readonly onKey = (e: KeyboardEvent) => {
    if (e.key !== this.screenshotKey || e.repeat) return;
    e.preventDefault();
    this.takeScreenshot().catch((err) => this.emit("error", err));
  };

  private get screenshotKey(): string | null {
    return this.options.screenshotKey === undefined ? "F12" : this.options.screenshotKey;
  }

  private updateRecording(by: string) {
    const on = !!(this.lobbySession ?? this.roomSession);
    if (on === this.current.recording) return;
    const key = this.screenshotKey;
    this.set({ recording: on });
    this.overlay.recording(on, key);
    if (typeof window !== "undefined") {
      if (on) window.addEventListener("keydown", this.onKey, true);
      else window.removeEventListener("keydown", this.onKey, true);
    }
    if (on) {
      const what = key ? `Your voice chat and ${key} screenshots go` : "Your voice chat goes";
      this.overlay.announce(`${by ? `${by} started recording` : "Recording"} for feedback. ${what} to the game's developer. You can opt out in the Condensate app.`, 8);
    } else if (this.ws) {
      this.overlay.announce("Feedback recording stopped", 3);
    }
    this.emit("recording", { on, by });
  }

  // ---- internals ----------------------------------------------------------------------------

  private onEvent(m: Reply) {
    const lobby = this.current.lobby;
    switch (m.op) {
      case "lobby": {
        this.leaveLocal("left");
        const l = m.lobby;
        const members = l.members.map((x: any) => toMember(x, m.you));
        const joined: Lobby = { id: l.id, members, maxMembers: l.max_members, inviteOnly: l.visibility === "invite_only", data: l.data };
        this.setLobby(joined);
        this.lobbySession = l.feedback ?? null;
        this.settle(m); // the caller's `await` continues after the state is set
        this.emit("lobbyJoined", joined);
        this.updateRecording("");
        return;
      }
      case "member_joined":
      case "member_updated": {
        if (!lobby) break;
        const member = toMember(m.member, this.current.me?.id);
        const known = lobby.members.some((x) => x.id === member.id);
        this.setLobby({ ...lobby, members: known ? lobby.members.map((x) => (x.id === member.id ? member : x)) : [...lobby.members, member] });
        if (!known) this.emit("memberJoined", member);
        break;
      }
      case "member_left": {
        const member = lobby?.members.find((x) => x.id === m.member);
        if (!lobby || !member) break;
        this.setLobby({ ...lobby, members: lobby.members.filter((x) => x !== member) });
        this.emit("memberLeft", member);
        break;
      }
      case "lobby_data":
        if (!lobby) break;
        this.setLobby({ ...lobby, data: m.data });
        this.emit("lobbyData", m.data);
        break;
      case "lobby_closed":
        this.leaveLocal(m.reason);
        break;
      case "feedback":
        this.lobbySession = m.session ?? null;
        this.updateRecording(m.by?.display_name ?? "");
        break;
      case "room_feedback":
        this.roomSession = m.session ?? null;
        this.updateRecording(m.by ?? "");
        break;
      case "join_requested":
        this.onJoinRequested(m.lobby);
        break;
      case "error":
        if (m.rid == null && this.current.status === "connected") this.emit("error", new Error(m.message));
        break;
    }
    this.settle(m);
  }

  private onJoinRequested(lobby: string) {
    if (this.options.autoJoin !== false) {
      this.emit("joinRequested", lobby);
      this.joinLobby(lobby).catch((e) => this.emit("error", e));
    } else if (this.handlers.get("joinRequested")?.size) {
      this.emit("joinRequested", lobby);
    } else {
      this.pendingJoin = lobby; // arrives right after connecting, maybe before the game listens
    }
  }

  private settle(m: Reply) {
    const p = m.rid == null ? undefined : this.pending.get(m.rid);
    if (!p) return;
    this.pending.delete(m.rid);
    if (m.op === "error") p.reject(new Error(m.message));
    else p.resolve(m);
  }

  private request(command: Record<string, unknown>): Promise<Reply> {
    const { ws } = this;
    if (!ws || this.current.status !== "connected") return Promise.reject(new Error("Not connected to Condensate."));
    const rid = ++this.lastRid;
    return new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(rid);
        reject(new Error("Condensate didn't answer."));
      }, REQUEST_TIMEOUT);
      const done =
        <T>(f: (v: T) => void) =>
        (v: T) => {
          clearTimeout(timer);
          f(v);
        };
      this.pending.set(rid, { resolve: done(resolve), reject: done(reject) });
      ws.send(JSON.stringify({ ...command, rid }));
    });
  }

  private lobbyOrThrow(): Lobby {
    if (!this.current.lobby) throw new Error("The lobby closed.");
    return this.current.lobby;
  }

  private leaveLocal(reason: string) {
    if (!this.current.lobby) return;
    this.waiting = [];
    this.lobbySession = null;
    this.setLobby(null);
    this.updateRecording("");
    this.emit("lobbyLeft", reason);
  }

  private setLobby(lobby: Lobby | null) {
    const me = lobby?.members.find((m) => m.isMe) ?? null;
    this.set({ lobby, me, isHost: me?.isHost ?? false });
  }

  private set(changes: Partial<State>) {
    this.current = { ...this.current, ...changes };
    this.emit("change", this.current);
  }

  private emit<K extends keyof Events>(event: K, value: Events[K]) {
    for (const handler of [...(this.handlers.get(event) ?? [])]) {
      try {
        handler(value);
      } catch (e) {
        // One broken handler shouldn't stop the others, or the connection.
        console.error(`Condensate: a "${event}" handler failed`, e);
      }
    }
  }
}

function toUser(u: any): User {
  return { username: u.username, displayName: u.display_name };
}

function toMember(m: any, you: number | undefined): Member {
  return { id: m.id, ...toUser(m), isHost: m.id === 1, isMe: m.id === you, voice: !!m.voice };
}

function encode(data: Payload): [number, Uint8Array] {
  if (data instanceof Uint8Array) return [BYTES, data];
  if (data instanceof ArrayBuffer) return [BYTES, new Uint8Array(data)];
  if (ArrayBuffer.isView(data)) return [BYTES, new Uint8Array(data.buffer, data.byteOffset, data.byteLength)];
  const text = JSON.stringify(data);
  if (text === undefined) throw new Error("Send JSON data or bytes.");
  return [JSON_TEXT, new TextEncoder().encode(text)];
}

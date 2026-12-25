// Stands in for the Condensate app and server: a WebSocket whose other end the test plays.
export class FakeSocket {
  static opened = [];
  sent = [];
  bufferedAmount = 0;
  closed = false;
  constructor(url) {
    this.url = url;
    FakeSocket.opened.push(this);
  }
  send(data) {
    const m = typeof data === "string" ? JSON.parse(data) : data;
    this.sent.push(m);
    this.onsend?.(m);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.onclose?.({}));
  }
  event(m) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
  packet(from, bytes, channel = 0) {
    const f = new Uint8Array(6 + bytes.length);
    new DataView(f.buffer).setUint32(0, from, true);
    f[4] = channel;
    f[5] = 2;
    f.set(bytes, 6);
    this.onmessage?.({ data: f.buffer });
  }
  json(from, value) {
    this.packet(from, new Uint8Array([1, ...new TextEncoder().encode(JSON.stringify(value))]));
  }
  welcome() {
    this.event({ op: "welcome", you: { username: "ann", display_name: "Ann" }, game: { slug: "g", title: "G" }, lan: true });
  }
  /** Answer requests like the server does. */
  serve() {
    this.onsend = (m) => {
      if (m.op === "create_lobby" || m.op === "join_lobby") {
        const you = m.op === "create_lobby" ? 1 : 2;
        const members = [person(1, "ann"), ...(you === 2 ? [person(2, "ben")] : [])];
        this.event({ op: "lobby", rid: m.rid, you, lobby: { id: m.lobby ?? "L1", game: "g", max_members: m.max_members ?? 8, visibility: m.visibility ?? "friends", members, data: m.data ?? {}, feedback: null } });
      } else if (m.op === "invite") this.event({ op: "error", rid: m.rid, message: `${m.user} isn't one of your friends` });
      else if (m.op === "list_lobbies") this.event({ op: "lobbies", rid: m.rid, lobbies: [{ id: "L9", host: { username: "cat", display_name: "Cat" }, members: 1, max_members: 4, data: {} }] });
      else if (m.rid) this.event({ op: "ok", rid: m.rid });
    };
    this.welcome();
  }
}
export const person = (id, name) => ({ id, username: name, display_name: name[0].toUpperCase() + name.slice(1), voice: false, recorded: true });
globalThis.WebSocket = FakeSocket;
export const connection = { api: "ws://127.0.0.1:1/", token: "t&k" };
export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
export async function nextSocket(n) {
  for (let i = 0; i < 100 && FakeSocket.opened.length < n; i++) await tick(1);
  return FakeSocket.opened[n - 1];
}

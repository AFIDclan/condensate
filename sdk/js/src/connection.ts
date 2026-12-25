/** How to reach the Condensate app on this PC. */
export interface Connection {
  /** `ws://127.0.0.1:<port>/` */
  api: string;
  token: string;
  /** The game's id, when Condensate started the game. */
  game?: string | null;
}

/** What `condensate-multiplayer/electron` puts on `window` for the page. */
export interface ElectronBridge {
  connection(): Promise<Connection | null>;
  /** A JPEG of the window. */
  capture(): Promise<ArrayBuffer | Uint8Array>;
}

/** Where the Vite plugin serves the connection during development. */
export const DEV_PATH = "/__condensate";

interface Globals {
  __CONDENSATE__?: Partial<Connection> | null;
  condensateBridge?: ElectronBridge;
}

const globals = globalThis as Globals;

export function electronBridge(): ElectronBridge | undefined {
  return globals.condensateBridge;
}

function valid(c: Partial<Connection> | null | undefined): Connection | null {
  return c && typeof c.api === "string" && typeof c.token === "string" && c.api && c.token ? { api: c.api, token: c.token, game: c.game || null } : null;
}

/**
 * Find the Condensate app: from `window.__CONDENSATE__` (set by the page's host, e.g. Tauri), the
 * Electron helper, environment variables (Node), or the Vite plugin while developing.
 */
export async function findConnection(): Promise<Connection | null> {
  const given = valid(globals.__CONDENSATE__);
  if (given) return given;
  if (globals.condensateBridge) return valid(await globals.condensateBridge.connection());
  const env = typeof process !== "undefined" ? process.env : undefined;
  const fromEnv = valid({ api: env?.CONDENSATE_API, token: env?.CONDENSATE_TOKEN, game: env?.CONDENSATE_GAME });
  if (fromEnv) return fromEnv;
  if (typeof location !== "undefined" && /^https?:$/.test(location.protocol)) {
    try {
      const res = await fetch(DEV_PATH, { cache: "no-store" });
      // Without the plugin, a dev server may answer with the page itself.
      if (res.ok && res.headers.get("content-type")?.includes("json")) return valid(await res.json());
    } catch {
      // no dev server
    }
  }
  return null;
}

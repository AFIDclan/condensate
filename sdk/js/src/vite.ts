import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEV_PATH } from "./connection.js";

/** Where the running Condensate app says how to reach it. */
export function appFile(): string {
  const base =
    process.platform === "win32"
      ? (process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"))
      : process.platform === "darwin"
        ? join(homedir(), "Library", "Application Support")
        : process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "com.condensate.app", "game-api.json");
}

/** Only for the page the dev server serves to this PC: the answer lets it act as the logged-in player. */
function allowed(req: IncomingMessage): boolean {
  const local = /^(::1|(::ffff:)?127\.\d+\.\d+\.\d+)$/.test(req.socket.remoteAddress ?? "");
  const host = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host ?? "");
  const site = req.headers["sec-fetch-site"];
  return local && host && (site === undefined || site === "same-origin" || site === "none");
}

/** Vite plugin: lets the game find the Condensate app while you develop. Does nothing in builds. */
export default function condensate() {
  return {
    name: "condensate-multiplayer",
    apply: "serve" as const,
    configureServer(server: { middlewares: { use(path: string, handler: (req: IncomingMessage, res: ServerResponse) => void): unknown } }) {
      server.middlewares.use(DEV_PATH, (req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Cache-Control", "no-store");
        if (!allowed(req)) {
          res.statusCode = 403;
          return void res.end("{}");
        }
        let body = "null";
        try {
          body = JSON.stringify(JSON.parse(readFileSync(appFile(), "utf8")));
        } catch {
          // the app has never run here
        }
        res.end(body);
      });
    },
  };
}

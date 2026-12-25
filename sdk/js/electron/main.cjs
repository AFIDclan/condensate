// For an Electron game's main process: lets its pages reach the Condensate app, and take feedback
// screenshots of the window. Call setupCondensate() once, before creating windows.
const { readFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { join } = require("node:path");
const { app, ipcMain, session } = require("electron");

const MAX_SHOT_WIDTH = 1920;

function connection() {
  const { CONDENSATE_API: api, CONDENSATE_TOKEN: token, CONDENSATE_GAME: game } = process.env;
  if (api && token) return { api, token, game };
  // Not started by Condensate (in development): look for the app running on this PC.
  const base = process.platform === "linux" ? process.env.XDG_CONFIG_HOME || join(homedir(), ".config") : app.getPath("appData");
  try {
    return JSON.parse(readFileSync(join(base, "com.condensate.app", "game-api.json"), "utf8"));
  } catch {
    return null;
  }
}

let done = false;

function setupCondensate(options = {}) {
  if (done) return;
  done = true;
  ipcMain.handle("condensate:connection", () => connection());
  ipcMain.handle("condensate:capture", async (event) => {
    let image = await event.sender.capturePage();
    if (image.getSize().width > MAX_SHOT_WIDTH) image = image.resize({ width: MAX_SHOT_WIDTH });
    return image.toJPEG(85);
  });
  const preload = join(__dirname, "preload.cjs");
  app.whenReady().then(() => {
    const target = options.session ?? session.defaultSession;
    if (target.registerPreloadScript) target.registerPreloadScript({ type: "frame", filePath: preload });
    else target.setPreloads([...target.getPreloads(), preload]); // before Electron 35
  });
}

module.exports = { setupCondensate };

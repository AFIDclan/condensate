import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

/** Minimize, maximize and close: the window has no system title bar (see tauri.conf.json). */
export function WindowControls() {
  const [maximized, setMaximized] = useState(false);
  const win = getCurrentWindow();

  useEffect(() => {
    const check = () => {
      win.isMaximized().then(setMaximized).catch(() => {});
    };
    check();
    const un = win.onResized(check);
    return () => {
      un.then((f) => f());
    };
  }, []);

  return (
    <div className="win-controls">
      <button aria-label="Minimize" onClick={() => win.minimize()}>
        <Glyph d="M0.5 5.5h10" />
      </button>
      <button aria-label={maximized ? "Restore" : "Maximize"} onClick={() => win.toggleMaximize()}>
        <Glyph d={maximized ? "M0.5 3.5h7v7h-7zM3.5 3.5v-3h7v7h-3" : "M0.5 0.5h10v10h-10z"} />
      </button>
      <button className="close" aria-label="Close" onClick={() => win.close()}>
        <Glyph d="M0.5 0.5l10 10M10.5 0.5l-10 10" />
      </button>
    </div>
  );
}

/** Drawn on a pixel grid, so the thin lines stay crisp. */
function Glyph({ d }: { d: string }) {
  return (
    <svg width={11} height={11} viewBox="0 0 11 11" fill="none" stroke="currentColor" strokeWidth={1} aria-hidden>
      <path d={d} />
    </svg>
  );
}

/** A bare title bar over screens without the main top bar (login, connecting). */
export function TitleBar() {
  return (
    <div className="titlebar" data-tauri-drag-region>
      <WindowControls />
    </div>
  );
}

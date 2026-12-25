/**
 * The "recording" indicator and announcements. Players must be able to see when they're being
 * recorded, so the indicator shows for as long as a feedback recording runs.
 */
export class Overlay {
  private root: HTMLElement | null = null;
  private rec: HTMLElement | null = null;
  private banner: HTMLElement | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  private build(): boolean {
    if (typeof document === "undefined" || !document.body) return false;
    if (!this.root) {
      const box = "position:fixed;box-sizing:border-box;padding:8px 12px;border-radius:6px;background:rgba(0,0,0,.7);font:14px/1.4 system-ui,sans-serif;";
      this.root = document.createElement("div");
      this.root.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none";
      const shadow = this.root.attachShadow({ mode: "closed" });
      this.rec = document.createElement("div");
      this.rec.style.cssText = `${box}top:12px;right:12px;color:#ff7373`;
      this.banner = document.createElement("div");
      this.banner.setAttribute("role", "status");
      this.banner.style.cssText = `${box}top:48px;left:50%;transform:translateX(-50%);max-width:min(520px,90vw);color:#fff;text-align:center`;
      this.rec.hidden = this.banner.hidden = true;
      shadow.append(this.rec, this.banner);
    }
    if (!this.root.isConnected) document.body.append(this.root);
    return true;
  }

  recording(on: boolean, key: string | null) {
    if (!on && !this.root) return;
    if (!this.build()) return;
    this.rec!.textContent = key ? `● REC   ${key}: screenshot` : "● REC";
    this.rec!.hidden = !on;
  }

  announce(text: string, seconds: number) {
    if (!this.build()) return;
    clearTimeout(this.timer);
    this.banner!.textContent = text;
    this.banner!.hidden = false;
    this.timer = setTimeout(() => (this.banner!.hidden = true), seconds * 1000);
  }

  /** Hide everything while `f` captures the screen. */
  async hiddenDuring<T>(f: () => Promise<T>): Promise<T> {
    if (!this.root) return f();
    this.root.style.visibility = "hidden";
    try {
      // The first frame may already be under way; the second shows the change.
      await nextFrame();
      await nextFrame();
      return await f();
    } finally {
      this.root.style.visibility = "";
    }
  }

  remove() {
    clearTimeout(this.timer);
    this.root?.remove();
    this.root = this.rec = this.banner = null;
  }
}

export function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

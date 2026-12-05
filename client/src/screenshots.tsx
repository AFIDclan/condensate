import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { imageUrl } from "./api";
import { Icon } from "./icons";

/** A game's screenshots on its store page: a scrolling strip, opening a full-size viewer. */
export function ScreenshotStrip({ ids }: { ids: string[] }) {
  const [open, setOpen] = useState<number | null>(null);
  if (ids.length === 0) return null;
  return (
    <section className="card shots-card">
      <h2>Screenshots</h2>
      <div className="shots-strip">
        {ids.map((id, i) => (
          <button key={id} className="shot-thumb" onClick={() => setOpen(i)}>
            <img src={imageUrl(id) ?? ""} alt={`Screenshot ${i + 1}`} loading="lazy" draggable={false} />
          </button>
        ))}
      </div>
      {open !== null && <Lightbox ids={ids} start={open} onClose={() => setOpen(null)} />}
    </section>
  );
}

/** Full-window screenshot viewer: arrows or ←/→ to move, Esc or a click outside to close. */
export function Lightbox({ ids, start, onClose }: { ids: string[]; start: number; onClose: () => void }) {
  const [i, setI] = useState(start);
  const step = (d: number) => setI((n) => (n + d + ids.length) % ids.length);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowRight") step(1);
      else if (e.key === "ArrowLeft") step(-1);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [ids.length, onClose]);

  return createPortal(
    <div className="lightbox" onClick={onClose}>
      <img src={imageUrl(ids[i]) ?? ""} alt={`Screenshot ${i + 1}`} onClick={(e) => e.stopPropagation()} draggable={false} />
      {ids.length > 1 && (
        <>
          <button
            className="lightbox-nav prev"
            aria-label="Previous"
            onClick={(e) => {
              e.stopPropagation();
              step(-1);
            }}
          >
            <Icon name="chevron" size={26} />
          </button>
          <button
            className="lightbox-nav next"
            aria-label="Next"
            onClick={(e) => {
              e.stopPropagation();
              step(1);
            }}
          >
            <Icon name="chevron" size={26} />
          </button>
        </>
      )}
      <div className="lightbox-count">
        {i + 1} / {ids.length}
      </div>
      <button className="lightbox-close" aria-label="Close" onClick={onClose}>
        <Icon name="x" size={22} />
      </button>
    </div>,
    document.body,
  );
}

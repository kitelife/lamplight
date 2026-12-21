import { useRef } from "react";
import type { Tab } from "@/types";
import styles from "./app.module.css";

/** The floating document zoom control: shrink, reset, grow. */
export function ZoomControl({ zoom, onChange }: { zoom: number; onChange: (zoom: number) => void }) {
  const percent = Math.round(zoom * 100);
  const atDefault = Math.abs(zoom - 1) < 0.005;
  return (
    <div className={styles.zoomControl} role="group" aria-label="文档缩放">
      <button type="button" onClick={() => onChange(zoom / 1.1)} title="缩小" aria-label="缩小">
        −
      </button>
      <span className={styles.zoomValue}>{percent}%</span>
      <button type="button" onClick={() => onChange(zoom * 1.1)} title="放大" aria-label="放大">
        +
      </button>
      <button
        type="button"
        onClick={() => onChange(1)}
        title="重置为 100%"
        aria-label="重置缩放"
        disabled={atDefault}
      >
        ↺
      </button>
    </div>
  );
}

/** The draggable rule between the document and the results column. */
export function Divider({ tab, onPatch }: { tab: Tab; onPatch: (tabId: number, patch: Partial<Tab>) => void }) {
  const drag = useRef<{ x: number; w: number } | null>(null);
  const min = 280;
  const max = Math.max(min, window.innerWidth / 2);
  const resize = (next: number) =>
    onPatch(tab.id, { splitWidth: Math.min(max, Math.max(min, next)) });
  return (
    <div
      className={styles.divider}
      role="separator"
      aria-orientation="vertical"
      aria-label="调整阅读助手宽度"
      aria-valuemin={min}
      aria-valuemax={Math.round(max)}
      aria-valuenow={Math.round(tab.splitWidth)}
      tabIndex={0}
      title="拖动调整阅读助手宽度"
      onKeyDown={(e) => {
        const step = e.shiftKey ? 40 : 10;
        let next: number | null = null;
        if (e.key === "ArrowLeft") next = tab.splitWidth + step;
        else if (e.key === "ArrowRight") next = tab.splitWidth - step;
        else if (e.key === "Home") next = min;
        else if (e.key === "End") next = max;
        if (next === null) return;
        e.preventDefault();
        resize(next);
      }}
      onPointerDown={(e) => {
        e.preventDefault();
        const panel = e.currentTarget.nextElementSibling as HTMLElement | null;
        drag.current = { x: e.clientX, w: panel?.offsetWidth ?? 440 };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!drag.current) return;
        const w = drag.current.w - (e.clientX - drag.current.x);
        // At most half the window: the document keeps the majority.
        resize(w);
      }}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
    />
  );
}

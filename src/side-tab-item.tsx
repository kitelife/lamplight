import { useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from "react";
import type { Tab } from "@/types";
import styles from "./app.module.css";

/** One tab in the column. A right-click opens a small menu that can collect
 *  the document in the anthology or rename the tab; the new name lives in
 *  the tab and the saved session, never in the document's own file. */
export function SideTabItem({
  tab,
  active,
  canFavorite,
  favorited,
  onSelect,
  onClose,
  onRename,
  onEditTags,
  onRemoveFavorite,
}: {
  tab: Tab;
  active: boolean;
  canFavorite: boolean;
  favorited: boolean;
  onSelect: (id: number) => void;
  onClose: (id: number) => void;
  onRename: (id: number, title: string) => void;
  onEditTags: (id: number) => void;
  onRemoveFavorite: (id: number) => void;
}) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [editing, setEditing] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const tabButtonRef = useRef<HTMLButtonElement>(null);
  const cancelled = useRef(false);
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const wheelAccum = useRef(0);

  // The close button stays out of sight until the tab is swiped left, so a
  // stray click can't discard a tab; wheel (trackpad) and pointer drag both
  // count as a swipe, and swiping back right tucks the button away again.
  const onWheel = (e: ReactWheelEvent) => {
    if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
    wheelAccum.current += e.deltaX;
    if (wheelAccum.current > 40) {
      wheelAccum.current = 0;
      setRevealed(true);
    } else if (wheelAccum.current < -40) {
      wheelAccum.current = 0;
      setRevealed(false);
    }
  };

  const onPointerDown = (e: ReactPointerEvent) => {
    if (e.button !== 0 || editing) return;
    drag.current = { x: e.clientX, y: e.clientY, moved: false };
    const onMove = (ev: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      const dx = ev.clientX - d.x;
      const dy = ev.clientY - d.y;
      if (!d.moved) {
        if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 6) {
          drag.current = null;
          return;
        }
        if (Math.abs(dx) < 6) return;
        d.moved = true;
      }
      if (dx <= -24) setRevealed(true);
      else if (dx >= 24) setRevealed(false);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (drag.current?.moved) {
        // Swallow the click that follows a drag so swiping doesn't select.
        suppressClick.current = true;
        window.setTimeout(() => {
          suppressClick.current = false;
        }, 0);
      }
      drag.current = null;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  useEffect(() => {
    if (!editing) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editing]);

  // Opening a menu moves focus into it, as an assistive reader expects of a
  // menu; Escape closes it and puts focus back on the tab.
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [menu]);

  // Escape closes the menu wherever the focus is.
  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenu(null);
        tabButtonRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menu]);

  const startRename = () => {
    cancelled.current = false;
    setDraft(tab.title);
    setEditing(true);
  };

  const commit = () => {
    if (cancelled.current) return;
    if (draft.trim()) onRename(tab.id, draft);
    setEditing(false);
  };

  // Escape must not commit the draft on the blur that follows.
  const cancel = () => {
    cancelled.current = true;
    setEditing(false);
  };

  return (
    <div
      data-kind={tab.kind}
      data-format={tab.format === "epub" ? "epub" : undefined}
      data-local={tab.kind === "html" && tab.url.startsWith("/") ? "true" : undefined}
      className={
        styles.sideTab +
        (active ? " " + styles.sideTabActive : "") +
        (revealed ? " " + styles.sideTabRevealed : "")
      }
      onWheel={onWheel}
      onPointerDown={onPointerDown}
      onContextMenu={(e) => {
        e.preventDefault();
        // Only a document tab carries a name worth renaming.
        if (tab.kind === "start") return;
        onSelect(tab.id);
        // Keep the menu inside the window, clear of any edge.
        setMenu({
          x: Math.max(8, Math.min(e.clientX, window.innerWidth - 168)),
          y: Math.max(8, Math.min(e.clientY, window.innerHeight - 176)),
        });
      }}
    >
      {editing ? (
        <input
          ref={inputRef}
          className={styles.sideTabRename}
          aria-label="重命名标签页"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              cancel();
            }
          }}
        />
      ) : (
        <button
          ref={tabButtonRef}
          type="button"
          className={styles.sideTabButton}
          onClick={() => {
            if (suppressClick.current) return;
            setRevealed(false);
            onSelect(tab.id);
          }}
          title={tab.url || tab.title}
          aria-current={active ? "page" : undefined}
        >
          <span className={styles.sideTabTitle}>{tab.loading ? "加载中…" : tab.title}</span>
        </button>
      )}
      <button
        type="button"
        className={styles.sideTabClose}
        tabIndex={revealed ? 0 : -1}
        aria-hidden={revealed ? undefined : true}
        onClick={() => onClose(tab.id)}
        title="关闭标签页"
        aria-label={`关闭标签页：${tab.title}`}
      >
        ×
      </button>
      {menu && (
        <>
          <div
            className={styles.tabMenuBackdrop}
            onClick={() => setMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu(null);
            }}
          />
          <div
            ref={menuRef}
            className={styles.tabMenu}
            role="menu"
            aria-label={`标签页操作：${tab.title}`}
            style={{ left: menu.x, top: menu.y }}
            onContextMenu={(e) => e.preventDefault()}
            onKeyDown={(e) => {
              const items = menuRef.current
                ? [...menuRef.current.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
                : [];
              if (items.length === 0) return;
              const current = items.indexOf(document.activeElement as HTMLButtonElement);
              let next = -1;
              if (e.key === "ArrowDown") next = (current + 1) % items.length;
              else if (e.key === "ArrowUp") next = (current - 1 + items.length) % items.length;
              else if (e.key === "Home") next = 0;
              else if (e.key === "End") next = items.length - 1;
              if (next < 0) return;
              e.preventDefault();
              items[next]?.focus();
            }}
          >
            {canFavorite && !favorited && (
              <button
                type="button"
                role="menuitem"
                data-lp-favorite-toggle=""
                onClick={() => {
                  setMenu(null);
                  onEditTags(tab.id);
                }}
              >
                收藏…
              </button>
            )}
            {canFavorite && favorited && (
              <button
                type="button"
                role="menuitem"
                data-lp-favorite-edit=""
                onClick={() => {
                  setMenu(null);
                  onEditTags(tab.id);
                }}
              >
                编辑标签…
              </button>
            )}
            {canFavorite && favorited && (
              <button
                type="button"
                role="menuitem"
                data-lp-favorite-toggle=""
                onClick={() => {
                  setMenu(null);
                  onRemoveFavorite(tab.id);
                }}
              >
                取消收藏
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(null);
                startRename();
              }}
            >
              重命名
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(null);
                onClose(tab.id);
              }}
            >
              关闭标签页
            </button>
          </div>
        </>
      )}
    </div>
  );
}

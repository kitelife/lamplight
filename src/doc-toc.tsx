import { useEffect, useRef, useState } from "react";
import { ListTree, X } from "lucide-react";
import styles from "./app.module.css";

/** One entry of a document outline. `key` only needs to be unique within
 *  the tree; the click handler decides what the entry points at. */
export interface DocTocNode {
  key: string;
  title: string;
  children: DocTocNode[];
  /** An entry with nowhere to go is shown as plain text. */
  disabled?: boolean;
}

interface Props<T extends DocTocNode> {
  entries: T[];
  onSelect: (entry: T) => void;
  /** Bumped when a click lands in a surface this component cannot listen
   *  to directly, such as the document iframe. */
  closeSignal?: number;
}

/** The floating outline shared by PDF and Markdown documents. */
export function DocToc<T extends DocTocNode>({ entries, onSelect, closeSignal }: Props<T>) {
  const [open, setOpen] = useState(false);
  const [activeKey, setActiveKey] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  // A new document starts with its outline closed.
  useEffect(() => {
    setOpen(false);
    setActiveKey("");
  }, [entries]);

  useEffect(() => {
    if (closeSignal !== undefined) setOpen(false);
  }, [closeSignal]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [open]);

  if (entries.length === 0) return null;

  const select = (entry: T) => {
    if (entry.disabled) return;
    setActiveKey(entry.key);
    onSelect(entry);
  };

  return (
    <div ref={rootRef} className={styles.docToc}>
      <button
        type="button"
        className={styles.docTocToggle + (open ? " " + styles.docTocToggleActive : "")}
        aria-expanded={open}
        title="目录"
        onClick={() => setOpen((value) => !value)}
      >
        <ListTree size={15} strokeWidth={1.8} aria-hidden />
        <span>目录</span>
      </button>
      {open && (
        <nav className={styles.docTocPanel} aria-label="文档目录">
          <div className={styles.docTocHead}>
            <span className={styles.docTocTitle}>目录</span>
            <button
              type="button"
              className={styles.docTocClose}
              aria-label="关闭目录"
              title="关闭目录"
              onClick={() => setOpen(false)}
            >
              <X size={14} strokeWidth={2} aria-hidden />
            </button>
          </div>
          <div className={styles.docTocScroll}>
            <TocList items={entries} activeKey={activeKey} onSelect={select} />
          </div>
        </nav>
      )}
    </div>
  );
}

function TocList<T extends DocTocNode>({
  items,
  depth = 0,
  activeKey,
  onSelect,
}: {
  items: T[];
  depth?: number;
  activeKey: string;
  onSelect: (entry: T) => void;
}) {
  return (
    <ul className={styles.docTocList}>
      {items.map((item) => (
        <li key={item.key} className={styles.docTocItem}>
          {item.disabled ? (
            <span className={styles.docTocStatic} style={{ paddingLeft: 8 + depth * 14 }} title={item.title}>
              {item.title}
            </span>
          ) : (
            <button
              type="button"
              className={styles.docTocLink + (activeKey === item.key ? " " + styles.docTocActive : "")}
              style={{ paddingLeft: 8 + depth * 14 }}
              title={item.title}
              aria-current={activeKey === item.key ? "location" : undefined}
              onClick={() => onSelect(item)}
            >
              <span className={styles.docTocLabel}>{item.title}</span>
            </button>
          )}
          {item.children.length > 0 && (
            <TocList items={item.children as T[]} depth={depth + 1} activeKey={activeKey} onSelect={onSelect} />
          )}
        </li>
      ))}
    </ul>
  );
}

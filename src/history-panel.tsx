import { useEffect, useMemo, useState } from "react";
import { Search } from "lucide-react";
import { recentKey, type RecentDoc } from "@/session";
import { baseName, historyMatches, kindLabel, timeAgo } from "@/doc-utils";
import styles from "./app.module.css";

/** The right column: every document read before, newest first. Selecting
 *  one restores the context it had when it was last read. */
export function HistoryPanel({
  recent,
  activeKeys,
  onSelect,
  onRemove,
  onClose,
}: {
  recent: RecentDoc[];
  activeKeys: Set<string>;
  onSelect: (doc: RecentDoc) => void;
  onRemove: (doc: RecentDoc) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  // With nothing left to search, the field goes away; drop its text too.
  useEffect(() => {
    if (recent.length === 0) setQuery("");
  }, [recent.length]);
  const needle = query.trim().toLowerCase();
  const items = useMemo(() => {
    const sorted = [...recent].sort((a, b) => b.updatedAt - a.updatedAt);
    return needle ? sorted.filter((doc) => historyMatches(doc, needle)) : sorted;
  }, [recent, needle]);
  return (
    <aside className={styles.history} aria-label="阅读历史">
      <header className={styles.historyHeader}>
        <span className={styles.historyTitle}>
          阅读历史
          {recent.length > 0
            ? ` · ${needle ? `${items.length}/${recent.length}` : recent.length}`
            : ""}
        </span>
        <button
          className={styles.historyClose}
          onClick={onClose}
          title="收起阅读历史"
          aria-label="收起阅读历史"
        >
          ×
        </button>
      </header>
      {recent.length > 0 && (
        <div className={styles.historySearch}>
          <Search
            className={styles.historySearchIcon}
            size={13}
            strokeWidth={1.8}
            aria-hidden="true"
          />
          <input
            type="text"
            className={styles.historySearchInput}
            aria-label="搜索阅读历史"
            placeholder="搜索文档标题"
            spellCheck={false}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.stopPropagation();
                setQuery("");
              }
            }}
          />
          {query && (
            <button
              type="button"
              className={styles.historySearchClear}
              onClick={() => setQuery("")}
              title="清除搜索"
              aria-label="清除搜索"
            >
              ×
            </button>
          )}
        </div>
      )}
      {recent.length === 0 ? (
        <p className={styles.historyEmpty}>还没有阅读记录。打开过的文档会按时间列在这里。</p>
      ) : items.length === 0 ? (
        <p className={styles.historyEmpty}>没有匹配「{query.trim()}」的阅读记录。</p>
      ) : (
        <ul className={styles.historyList}>
          {items.map((doc) => {
            const open = activeKeys.has(recentKey(doc));
            return (
              <li key={recentKey(doc)} className={styles.historyRowItem}>
                <button
                  type="button"
                  data-lp-history-item=""
                  className={styles.historyItem + (open ? " " + styles.historyItemOpen : "")}
                  onClick={() => onSelect(doc)}
                  title={doc.url}
                >
                  <span className={styles.historyRow}>
                    <span className={styles.historyKind}>{kindLabel(doc)}</span>
                    <span className={styles.historyName}>{doc.title || baseName(doc.url)}</span>
                    {open && (
                      <span
                        className={styles.historyOpenDot}
                        title="已在标签页中打开"
                        role="img"
                        aria-label="已在标签页中打开"
                      />
                    )}
                  </span>
                  <span className={styles.historyMeta}>
                    {doc.resultCount > 0 ? `${doc.resultCount} 条结果 · ` : ""}
                    {timeAgo(doc.updatedAt)}
                  </span>
                </button>
                {!open && (
                  <button
                    type="button"
                    className={styles.historyRemove}
                    onClick={() => onRemove(doc)}
                    title="从阅读历史中移除"
                    aria-label="从阅读历史中移除"
                  >
                    ×
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}

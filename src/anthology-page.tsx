import { useEffect, useMemo, useState } from "react";
import { Search, Tag } from "lucide-react";
import { recentKey, type FavoriteDoc } from "@/session";
import { baseName, kindLabel, safeHost, timeAgo } from "@/doc-utils";
import styles from "./app.module.css";

/** The anthology page: documents the reader collected from a tab's menu,
 *  kept for another sitting. A click opens one; × takes it out again, and
 *  the reader can search the titles or filter by the labels they added. */
export function AnthologyPage({
  favorites,
  openKeys,
  onSelect,
  onEditTags,
  onRemove,
  onClose,
}: {
  favorites: FavoriteDoc[];
  openKeys: Set<string>;
  onSelect: (doc: FavoriteDoc) => void;
  onEditTags: (doc: FavoriteDoc) => void;
  onRemove: (doc: FavoriteDoc) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [activeTag, setActiveTag] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // With nothing left to search, the field and its filter go away.
  useEffect(() => {
    if (favorites.length === 0) {
      setQuery("");
      setActiveTag(null);
    }
  }, [favorites.length]);

  const items = useMemo(
    () => [...favorites].sort((a, b) => b.favoritedAt - a.favoritedAt),
    [favorites],
  );

  /** Every label in the anthology, with how many documents carry it. */
  const tags = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const doc of favorites) {
      for (const label of doc.tags ?? []) {
        const key = label.toLowerCase();
        const entry = counts.get(key);
        if (entry) entry.count += 1;
        else counts.set(key, { label, count: 1 });
      }
    }
    return [...counts.values()].sort((a, b) => a.label.localeCompare(b.label, "zh-Hans-CN"));
  }, [favorites]);

  // A label stops filtering once its last document leaves the anthology.
  useEffect(() => {
    if (activeTag && !tags.some((entry) => entry.label.toLowerCase() === activeTag.toLowerCase())) {
      setActiveTag(null);
    }
  }, [tags, activeTag]);

  const needle = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      items.filter((doc) => {
        if (
          activeTag &&
          !(doc.tags ?? []).some((label) => label.toLowerCase() === activeTag.toLowerCase())
        ) {
          return false;
        }
        return !needle || (doc.title || baseName(doc.url)).toLowerCase().includes(needle);
      }),
    [items, activeTag, needle],
  );

  const summary =
    items.length === 0
      ? "收藏的文档会出现在这里"
      : filtered.length === items.length
        ? `收藏了 ${items.length} 篇文档`
        : `收藏了 ${items.length} 篇文档 · 显示 ${filtered.length} 篇`;

  return (
    <section className={styles.anthology} aria-label="文选">
      <div className={styles.anthologyInner}>
        <header className={styles.anthologyHeader}>
          <div>
            <h1 className={styles.anthologyTitle}>文选</h1>
            <p className={styles.anthologySub}>{summary}</p>
          </div>
          <button
            type="button"
            className={styles.anthologyClose}
            onClick={onClose}
            title="关闭文选"
            aria-label="关闭文选"
          >
            ×
          </button>
        </header>

        {items.length === 0 ? (
          <div className={styles.anthologyEmpty}>
            <p className={styles.anthologyEmptyTitle}>还没有收藏的文档</p>
            <p className={styles.anthologyEmptyHint}>
              在左侧标签页的标题上右键，选择「收藏」，文档就会留在这里，方便以后继续阅读。
            </p>
          </div>
        ) : (
          <>
            <div className={styles.anthologyTools}>
              <div className={styles.anthologySearch}>
                <Search
                  className={styles.anthologySearchIcon}
                  size={14}
                  strokeWidth={1.8}
                  aria-hidden="true"
                />
                <input
                  type="search"
                  className={styles.anthologySearchInput}
                  aria-label="搜索收藏文档"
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
                    className={styles.anthologySearchClear}
                    onClick={() => setQuery("")}
                    title="清除搜索"
                    aria-label="清除搜索"
                  >
                    ×
                  </button>
                )}
              </div>

              {tags.length > 0 && (
                <div className={styles.anthologyFilters} role="group" aria-label="按标签筛选">
                  <span className={styles.anthologyFilterLabel}>标签</span>
                  <button
                    type="button"
                    className={
                      styles.anthologyFilterChip + (activeTag === null ? " " + styles.anthologyFilterChipActive : "")
                    }
                    aria-pressed={activeTag === null}
                    onClick={() => setActiveTag(null)}
                  >
                    全部
                  </button>
                  {tags.map(({ label, count }) => {
                    const active = activeTag !== null && activeTag.toLowerCase() === label.toLowerCase();
                    return (
                      <button
                        key={label}
                        type="button"
                        data-lp-anthology-tag=""
                        className={
                          styles.anthologyFilterChip + (active ? " " + styles.anthologyFilterChipActive : "")
                        }
                        aria-pressed={active}
                        onClick={() => setActiveTag(active ? null : label)}
                      >
                        {label}
                        <span className={styles.anthologyFilterCount}>{count}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {filtered.length === 0 ? (
              <div className={styles.anthologyEmpty}>
                <p className={styles.anthologyEmptyTitle}>没有匹配的收藏文档</p>
                <p className={styles.anthologyEmptyHint}>
                  {needle ? `没有标题包含「${query.trim()}」的文档。` : `没有带「${activeTag}」标签的文档。`}
                </p>
              </div>
            ) : (
              <ul className={styles.anthologyList}>
                {filtered.map((doc) => {
                  const open = openKeys.has(recentKey(doc));
                  return (
                    <li key={recentKey(doc)} className={styles.anthologyRowItem}>
                      <div className={styles.anthologyRowMain}>
                        <button
                          type="button"
                          data-lp-anthology-item=""
                          className={styles.anthologyItem}
                          onClick={() => onSelect(doc)}
                          title={doc.url}
                        >
                          <span className={styles.anthologyKind}>{kindLabel(doc)}</span>
                          <span className={styles.anthologyText}>
                            <span className={styles.anthologyName}>{doc.title || baseName(doc.url)}</span>
                            <span className={styles.anthologyMeta}>
                              {doc.resultCount > 0 ? `${doc.resultCount} 条结果 · ` : ""}
                              {doc.source === "file" ? "本地文件" : safeHost(doc.url)}
                              {` · 收藏于 ${timeAgo(doc.favoritedAt)}`}
                              {open ? " · 已在标签页中打开" : ""}
                            </span>
                          </span>
                        </button>
                        <button
                          type="button"
                          className={styles.anthologyTagEdit}
                          onClick={() => onEditTags(doc)}
                          title="编辑标签"
                          aria-label="编辑标签"
                        >
                          <Tag size={14} strokeWidth={1.8} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className={styles.anthologyRemove}
                          onClick={() => onRemove(doc)}
                          title="取消收藏"
                          aria-label="取消收藏"
                        >
                          ×
                        </button>
                      </div>
                      {(doc.tags ?? []).length > 0 && (
                        <div className={styles.anthologyRowTags}>
                          {(doc.tags ?? []).map((label) => {
                            const active = activeTag !== null && activeTag.toLowerCase() === label.toLowerCase();
                            return (
                              <button
                                key={label}
                                type="button"
                                data-lp-anthology-item-tag=""
                                className={
                                  styles.anthologyTag + (active ? " " + styles.anthologyTagActive : "")
                                }
                                aria-pressed={active}
                                title={`只看「${label}」标签`}
                                onClick={() => setActiveTag(active ? null : label)}
                              >
                                {label}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
}

import { useMemo } from "react";
import { Button } from "@/registry/components/button/button";
import { RECENT_HOME_LIMIT, recentKey, type RecentDoc } from "@/session";
import { kindLabel, timeAgo } from "@/doc-utils";
import styles from "./app.module.css";

/** The home page of an empty tab: open a file or pick up a recent read. */
export function StartView({
  tabId,
  onOpenFile,
  recent,
  openKeys,
  onOpenRecent,
  onRemoveRecent,
}: {
  tabId: number;
  onOpenFile: (tabId: number) => void;
  recent: RecentDoc[];
  openKeys: Set<string>;
  onOpenRecent: (doc: RecentDoc) => void;
  onRemoveRecent: (doc: RecentDoc) => void;
}) {
  const items = useMemo(() => [...recent].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT_HOME_LIMIT), [recent]);
  return (
    <div className={styles.start}>
      <h1 className={styles.startTitle}>青灯伴读</h1>
      <p className={styles.startSub}>阅读网页、本地 HTML / Markdown / EPUB 与 PDF，划选文字即可翻译、提问或写标记；右键文档可处理整篇正文</p>
      <div className={styles.startActions}>
        <Button type="button" variant="secondary" onClick={() => onOpenFile(tabId)}>
          打开文件
        </Button>
      </div>
      <p className={styles.startHint}>也可以把 PDF / EPUB / HTML / Markdown 文件拖进窗口直接打开</p>
      {items.length > 0 && (
        <section className={styles.recent}>
          <h2 className={styles.recentTitle}>最近阅读</h2>
          <ul className={styles.recentList}>
            {items.map((doc) => {
              const open = openKeys.has(recentKey(doc));
              return (
                <li key={recentKey(doc)} className={styles.recentRow}>
                  <button
                    type="button"
                    className={styles.recentItem}
                    onClick={() => onOpenRecent(doc)}
                    title={doc.url}
                  >
                    <span className={styles.recentKind}>{kindLabel(doc)}</span>
                    <span className={styles.recentName}>{doc.title || doc.url}</span>
                    <span className={styles.recentMeta}>
                      {doc.resultCount > 0 ? `${doc.resultCount} 条 · ` : ""}
                      {timeAgo(doc.updatedAt)}
                    </span>
                  </button>
                  {!open && (
                    <button
                      type="button"
                      className={styles.recentRemove}
                      onClick={() => onRemoveRecent(doc)}
                      title="从最近阅读中移除"
                      aria-label="从最近阅读中移除"
                    >
                      ×
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}

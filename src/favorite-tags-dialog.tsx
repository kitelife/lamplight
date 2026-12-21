import { useEffect, useMemo, useState } from "react";
import { Button } from "@/registry/components/button/button";
import { Input } from "@/registry/components/input/input";
import { MAX_FAVORITE_TAGS, parseTags } from "@/session";
import styles from "./app.module.css";

interface Props {
  open: boolean;
  /** Collect a document for the first time, or relabel one already kept. */
  mode: "collect" | "edit";
  title: string;
  url: string;
  tags: string[];
  /** Labels already used elsewhere, offered as one-click additions. */
  suggestions: string[];
  onSave: (tags: string[]) => void;
  onClose: () => void;
}

/** The anthology's tag editor: the reader types labels for one document and
 *  sees them as they will appear in the list. Labels are optional. */
export function FavoriteTagsDialog({
  open,
  mode,
  title,
  url,
  tags,
  suggestions,
  onSave,
  onClose,
}: Props) {
  const [value, setValue] = useState(() => tags.join("，"));

  useEffect(() => {
    if (!open) return;
    setValue(tags.join("，"));
  }, [open, tags]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const labels = useMemo(() => parseTags(value), [value]);
  const labelSet = useMemo(() => new Set(labels.map((label) => label.toLowerCase())), [labels]);
  const extraSuggestions = useMemo(
    () => suggestions.filter((label) => !labelSet.has(label.toLowerCase())),
    [suggestions, labelSet],
  );

  if (!open) return null;

  const addSuggestion = (label: string) => {
    if (labels.length >= MAX_FAVORITE_TAGS) return;
    const next = [...labels.filter((seen) => seen.toLowerCase() !== label.toLowerCase()), label];
    setValue(next.join("，"));
  };

  return (
    <div className={styles.modalBackdrop} onMouseDown={onClose}>
      <div
        className={styles.modal + " " + styles.tagModal}
        role="dialog"
        aria-modal="true"
        aria-label={mode === "collect" ? "收藏并加标签" : "编辑收藏标签"}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className={styles.modalHeader}>
          <h2>{mode === "collect" ? "收藏并加标签" : "编辑收藏标签"}</h2>
          <button
            type="button"
            className={styles.cardRemove}
            onClick={onClose}
            title="关闭"
            aria-label="关闭对话框"
          >
            ×
          </button>
        </header>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            onSave(labels);
          }}
        >
          <section className={styles.proxySection}>
            <div className={styles.proxyHead}>
              <h3 className={styles.proxyTitle}>{title || url}</h3>
              <p className={styles.proxyHint}>标签可留空，用于在文选中筛选文档</p>
            </div>
            <Input
              label="标签"
              aria-label="文档标签"
              value={value}
              autoFocus
              spellCheck={false}
              placeholder="用空格或逗号分隔，如：AI 论文"
              onChange={(e) => setValue(e.target.value)}
            />
            <div className={styles.tagPreview} aria-live="polite">
              {labels.length > 0 ? (
                labels.map((label) => (
                  <span key={label} className={styles.anthologyTag}>
                    {label}
                  </span>
                ))
              ) : (
                <span className={styles.tagPreviewEmpty}>还不加标签也可以收藏</span>
              )}
            </div>
            {extraSuggestions.length > 0 && (
              <div className={styles.tagSuggestions}>
                <span className={styles.tagSuggestionsLabel}>已有标签</span>
                <div className={styles.tagSuggestionChips}>
                  {extraSuggestions.map((label) => (
                    <button
                      key={label}
                      type="button"
                      className={styles.anthologyTag + " " + styles.tagSuggestionChip}
                      onClick={() => addSuggestion(label)}
                    >
                      + {label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </section>

          <footer className={styles.modalFooter}>
            <span className={styles.modalFooterRight}>
              <Button type="button" variant="ghost" onClick={onClose}>
                取消
              </Button>
              <Button type="submit">{mode === "collect" ? "收藏" : "保存"}</Button>
            </span>
          </footer>
        </form>
      </div>
    </div>
  );
}

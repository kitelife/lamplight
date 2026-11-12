import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/registry/components/button/button";
import { Skeleton } from "@/registry/components/skeleton/skeleton";
import { Textarea } from "@/registry/components/textarea/textarea";
import { renderRich } from "@/rich-text";
import type { ResultItem } from "@/types";
import styles from "./app.module.css";

interface Props {
  results: ResultItem[];
  onRemove: (id: number) => void;
  onClear: () => void;
  onCollapse: () => void;
  /** Highlight the source in the document while hovering or focusing a card. */
  onHover: (id: number | null) => void;
  /** Highlight and scroll the source in the document. */
  onActivate: (id: number) => void;
  /** Open a link of an answer in the reader. */
  onNavigate?: (url: string) => void;
  /** Continue a translation or ask card with a follow-up question. */
  onFollowup?: (resultId: number, prompt: string) => void;
  /** Replace the body of a note. */
  onUpdateNote?: (id: number, content: string) => void;
}

/** The right pane: one card per translation, answer or note. */
export function ResultsPanel({
  results,
  onRemove,
  onClear,
  onCollapse,
  onHover,
  onActivate,
  onNavigate,
  onFollowup,
  onUpdateNote,
}: Props) {
  const listRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  // Follow the newest content while the user is at the bottom.
  useEffect(() => {
    const list = listRef.current;
    if (!list || !stickToBottom.current) return;
    list.scrollTop = list.scrollHeight;
  }, [results]);

  const busy = (r: ResultItem) => r.status === "streaming" || (r.turns ?? []).some((t) => t.status === "streaming");
  const streaming = results.some(busy);

  return (
    <div className={styles.results}>
      <header className={styles.resultsHeader}>
        <span className={styles.resultsTitle}>
          阅读助手{results.length > 0 ? ` · ${results.length}` : ""}
          {streaming ? <span className={styles.streamingDot} /> : null}
        </span>
        <div className={styles.resultsHeaderButtons}>
          {results.length > 0 && (
            <Button size="sm" variant="ghost" onClick={onClear}>
              清空
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={onCollapse}>
            收起
          </Button>
        </div>
      </header>
      <div
        ref={listRef}
        className={styles.resultsList}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
      >
        {results.length === 0 && <p className={styles.resultsEmpty}>划选左侧文字，翻译、提问或写标记，结果会在这里出现。</p>}
        {results.map((r, i) => (
          <ResultCard
            key={r.id}
            result={r}
            index={i + 1}
            onRemove={onRemove}
            onHover={onHover}
            onActivate={onActivate}
            onNavigate={onNavigate}
            onUpdateNote={onUpdateNote}
            onFollowup={r.kind !== "note" && onFollowup && !busy(r) ? (p) => onFollowup(r.id, p) : undefined}
          />
        ))}
      </div>
    </div>
  );
}

const KIND_LABEL: Record<ResultItem["kind"], string> = { translate: "翻译", ask: "问答", note: "标记" };

function ResultCard({
  result,
  index,
  onRemove,
  onHover,
  onActivate,
  onNavigate,
  onFollowup,
  onUpdateNote,
}: {
  result: ResultItem;
  index: number;
  onRemove: (id: number) => void;
  onHover: (id: number | null) => void;
  onActivate: (id: number) => void;
  onNavigate?: (url: string) => void;
  /** Set on the last card of a session that may be continued. */
  onFollowup?: (prompt: string) => void;
  onUpdateNote?: (id: number, content: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  // The follow-up field stays out of the way until the reader asks for it.
  const [followupOpen, setFollowupOpen] = useState(false);
  const [draft, setDraft] = useState(result.content);

  const saveNote = () => {
    const v = draft.trim();
    if (!v || !onUpdateNote) return;
    onUpdateNote(result.id, v);
    setEditing(false);
  };
  return (
    <article
      data-lp-kind={result.kind}
      className={styles.card + (result.kind === "note" ? " " + styles.cardNote : "")}
      onMouseEnter={() => onHover(result.id)}
      onMouseLeave={() => onHover(null)}
    >
      <header className={styles.cardHeader}>
        <button className={styles.cardLabel} onClick={() => onActivate(result.id)} title="定位到原文">
          <span className={styles.cardIndex}>{index}</span>
          <span className={styles.cardKind}>
            {result.scope === "document" ? `正文${KIND_LABEL[result.kind]}` : KIND_LABEL[result.kind]}
          </span>
        </button>
        <div className={styles.cardHeaderActions}>
          {result.kind !== "note" && (
            <button
              className={styles.cardCollapse}
              onClick={() => setCollapsed((v) => !v)}
              title={collapsed ? "展开" : "收起"}
              aria-label={collapsed ? "展开结果" : "收起结果"}
              aria-expanded={!collapsed}
            >
              {collapsed ? "▸" : "▾"}
            </button>
          )}
          {result.kind === "note" && onUpdateNote && !editing && (
            <button
              className={styles.cardEdit}
              onClick={() => {
                setDraft(result.content);
                setEditing(true);
              }}
              title="编辑标记"
            >
              编辑
            </button>
          )}
          <button className={styles.cardRemove} onClick={() => onRemove(result.id)} title="删除">
            ×
          </button>
        </div>
      </header>
      <p
        className={styles.cardSource}
        onClick={result.scope === "document" ? undefined : () => onActivate(result.id)}
        title={result.scope === "document" ? "整篇文档正文" : "点击定位原文"}
      >
        {result.scope === "document"
          ? `正文 · ${result.sourceText.length.toLocaleString()} 字`
          : result.sourceText.length > 160
            ? result.sourceText.slice(0, 160) + "…"
            : result.sourceText}
      </p>
      {result.kind === "ask" && result.prompt && <p className={styles.cardPrompt}>？{result.prompt}</p>}
      {!collapsed && (
        <>
          <div className={styles.cardBody}>
            {editing ? (
              <div className={styles.noteEditor}>
                <Textarea
                  label="备注"
                  rows={4}
                  autoFocus
                  value={draft}
                  placeholder="修改这条标记的内容"
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setEditing(false);
                    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      saveNote();
                    }
                  }}
                />
                <div className={styles.noteEditorRow}>
                  <span className={styles.noteEditorHint}>⌘/Ctrl + Enter 保存</span>
                  <div className={styles.noteEditorButtons}>
                    <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                      取消
                    </Button>
                    <Button size="sm" onClick={saveNote} disabled={!draft.trim()}>
                      保存
                    </Button>
                  </div>
                </div>
              </div>
            ) : result.status === "streaming" && !result.content ? (
              <Skeleton label="正在生成" lines={3} />
            ) : result.kind === "ask" || result.scope === "document" ? (
              <RichAnswer id={`card-${result.id}`} content={result.content} onNavigate={onNavigate} />
            ) : (
              <p className={styles.cardContent}>{result.content}</p>
            )}
            {result.status === "streaming" && result.content && <span className={styles.caret} />}
            {result.status === "error" && <p className={styles.cardError}>{result.error ?? "生成失败"}</p>}
          </div>
          {result.turns?.map((turn, i) => (
            <div className={styles.turn} key={i}>
              <p className={styles.cardPrompt}>？{turn.prompt}</p>
              <div className={styles.cardBody}>
                {turn.status === "streaming" && !turn.content ? (
                  <Skeleton label="正在生成" lines={2} />
                ) : (
                  <RichAnswer id={`turn-${result.id}-${i}`} content={turn.content} onNavigate={onNavigate} />
                )}
                {turn.status === "streaming" && turn.content && <span className={styles.caret} />}
                {turn.status === "error" && <p className={styles.cardError}>{turn.error ?? "生成失败"}</p>}
              </div>
            </div>
          ))}
          {onFollowup &&
            (followupOpen ? (
              <FollowupBox
                onSubmit={(prompt) => {
                  setFollowupOpen(false);
                  onFollowup(prompt);
                }}
                onCancel={() => setFollowupOpen(false)}
              />
            ) : (
              <button type="button" className={styles.followupToggle} onClick={() => setFollowupOpen(true)}>
                追问
              </button>
            ))}
        </>
      )}
    </article>
  );
}

/** One rich answer block: an ask answer or a follow-up turn. */
function RichAnswer({ id, content, onNavigate }: { id: string; content: string; onNavigate?: (url: string) => void }) {
  // Markdown becomes HTML and is sanitized; the conversion reruns per delta
  // of the stream, which cards this small take in stride.
  const rich = useMemo(() => (content ? renderRich(content) : ""), [content]);

  // Mermaid diagrams render once the stream settles: half a diagram does
  // not parse, so the source stays visible until mermaid can draw it.
  // The library loads lazily; it never touches the main bundle.
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!rich || !rich.includes("data-lp-mermaid")) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        const nodes = bodyRef.current?.querySelectorAll("[data-lp-mermaid]");
        if (!nodes || nodes.length === 0 || cancelled) return;
        const mermaid = (await import("mermaid")).default;
        mermaid.initialize({ startOnLoad: false, securityLevel: "strict" });
        nodes.forEach((node, i) => {
          const src = node.textContent ?? "";
          if (!src.trim()) return;
          void mermaid
            .render(`lp-mermaid-${id}-${i}`, src)
            .then(({ svg }) => {
              if (!cancelled && node.isConnected) node.innerHTML = svg;
            })
            .catch(() => {
              /* the source stays visible while it does not parse */
            });
        });
      })();
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [rich, id]);

  if (!rich) return null;
  return (
    <div
      ref={bodyRef}
      data-lp-rich=""
      className={styles.cardRich}
      // A link of an answer opens in the reader, not a raw window.
      onClick={(e) => {
        const a = (e.target as Element | null)?.closest?.("a[href]");
        if (!a) return;
        const href = a.getAttribute("href") ?? "";
        if (!/^https?:/i.test(href)) return;
        e.preventDefault();
        onNavigate?.(href);
      }}
      dangerouslySetInnerHTML={{ __html: rich }}
    />
  );
}

/** The follow-up box of a result: continue its conversation. */
function FollowupBox({ onSubmit, onCancel }: { onSubmit: (prompt: string) => void; onCancel: () => void }) {
  const [text, setText] = useState("");
  const send = () => {
    const v = text.trim();
    if (v) onSubmit(v);
    setText("");
  };
  return (
    <div className={styles.followup}>
      <Textarea
        label="追问"
        rows={2}
        autoFocus
        value={text}
        placeholder="继续追问（Enter 发送，Shift+Enter 换行）"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className={styles.followupRow}>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          取消
        </Button>
        <Button size="sm" onClick={send} disabled={!text.trim()}>
          发送
        </Button>
      </div>
    </div>
  );
}

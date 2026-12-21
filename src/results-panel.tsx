import { memo, useEffect, useRef, useState, type CSSProperties } from "react";
import { clampResultFontSize, fontFamilyCss } from "@/result-font";
import { Button } from "@/registry/components/button/button";
import { Skeleton } from "@/registry/components/skeleton/skeleton";
import { Textarea } from "@/registry/components/textarea/textarea";
import { fitMathDiagrams, normalizeMermaidMath, wrapMathLabels } from "@/mermaid-math";
import { repairMermaid } from "@/mermaid-source";
import { renderRich, renderRichNow } from "@/rich-text";
import { highlightCodeBlocks } from "@/prism";
import type { DocImage, ResultItem } from "@/types";
import styles from "./app.module.css";

interface Props {
  results: ResultItem[];
  /** The base the document is read with; the pictures a whole-body
   *  translation kept resolve their srcs against it. */
  imageBase?: string;
  /** Show every card open on first sight; false folds them. */
  expandByDefault: boolean;
  /** Bring this card into view and open it; a new signal carries a new ts. */
  focus: { id: number; ts: number } | null;
  /** The body face, the face tried after it, and the size in px. */
  resultFont: string;
  resultFontFallback: string;
  resultFontSize: number;
  /** Called once a focus request has been shown, so it is not replayed. */
  onFocusHandled?: () => void;
  onRemove: (id: number) => void;
  onClear: () => void;
  onCollapse: () => void;
  /** Highlight the source in the document while hovering or focusing a card. */
  onHover: (id: number | null) => void;
  /** Highlight and scroll the source in the document. */
  onActivate: (id: number) => void;
  /** Open a link of an answer with the system's default application. */
  onOpenLink?: (url: string) => void;
  /** Continue a translation or ask card with a follow-up question. */
  onFollowup?: (resultId: number, prompt: string) => void;
  /** Stop a running request; turnIndex targets a follow-up turn. */
  onStop?: (resultId: number, turnIndex?: number) => void;
  /** Retry a failed or stopped card or turn. */
  onRetry?: (resultId: number, turnIndex?: number) => void;
  /** Replace the body of a note. */
  onUpdateNote?: (id: number, content: string) => void;
}

/** The right pane: one card per translation, answer or note. */
export const ResultsPanel = memo(function ResultsPanel({
  results,
  imageBase,
  expandByDefault,
  focus,
  resultFont,
  resultFontFallback,
  resultFontSize,
  onFocusHandled,
  onRemove,
  onClear,
  onCollapse,
  onHover,
  onActivate,
  onOpenLink,
  onFollowup,
  onStop,
  onRetry,
  onUpdateNote,
}: Props) {
  const listRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  // A new ts asks every mounted card to open or fold, reusing the one signal
  // path rather than lifting each card's state into this panel.
  const [bulk, setBulk] = useState<{ expanded: boolean; ts: number } | null>(null);
  // 清空 wipes every result of the tab, so it asks once through a dialog.
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    if (!confirmClear) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setConfirmClear(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmClear]);

  // Follow the newest content while the user is at the bottom.
  useEffect(() => {
    const list = listRef.current;
    if (!list || !stickToBottom.current) return;
    list.scrollTop = list.scrollHeight;
  }, [results]);

  // A focus request comes from the document (a mark was clicked) or from a
  // just-submitted selection action. Bring the card into view when it is not
  // already fully visible, preferring its top so a fresh answer reads down.
  useEffect(() => {
    const list = listRef.current;
    if (!focus || !list) return;
    const card = list.querySelector<HTMLElement>(`article[data-lp-result-id="${focus.id}"]`);
    if (!card) return;
    // Bringing an older card into view means the reader left the newest
    // answer on purpose: do not let the stream pull the list back down.
    const cards = list.querySelectorAll<HTMLElement>("article[data-lp-result-id]");
    if (cards[cards.length - 1] !== card) stickToBottom.current = false;
    // Two frames: the card may still be expanding its body after the focus
    // signal, and the reveal should measure the open card, not the folded one.
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        const listRect = list.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        const visible = cardRect.top >= listRect.top - 1 && cardRect.bottom <= listRect.bottom + 1;
        if (!visible) {
          const above = cardRect.top < listRect.top;
          const fits = cardRect.height <= list.clientHeight;
          const top = above || !fits
            ? list.scrollTop + cardRect.top - listRect.top - 8
            : list.scrollTop + cardRect.bottom - listRect.bottom + 8;
          list.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
        }
        onFocusHandled?.();
      });
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [focus, onFocusHandled]);

  const busy = (r: ResultItem) => r.status === "streaming" || (r.turns ?? []).some((t) => t.status === "streaming");
  const streaming = results.some(busy);
  const contentStyle = {
    "--lp-result-font": fontFamilyCss(resultFont, resultFontFallback) ?? "inherit",
    "--lp-result-font-size": `${clampResultFontSize(resultFontSize)}px`,
  } as CSSProperties;

  return (
    <div className={styles.results} style={contentStyle}>
      <header className={styles.resultsHeader}>
        <span className={styles.resultsTitle}>
          阅读助手{results.length > 0 ? ` · ${results.length}` : ""}
          {streaming ? <span className={styles.streamingDot} /> : null}
        </span>
        <div className={styles.resultsHeaderButtons}>
          {results.length > 0 && (
            <>
              <Button size="sm" variant="ghost" onClick={() => setBulk({ expanded: true, ts: Date.now() })}>
                展开
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setBulk({ expanded: false, ts: Date.now() })}>
                折叠
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmClear(true)}>
                清空
              </Button>
            </>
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
            imageBase={imageBase}
            index={i + 1}
            defaultExpanded={expandByDefault}
            bulk={bulk}
            focus={focus}
            onRemove={onRemove}
            onHover={onHover}
            onActivate={onActivate}
            onOpenLink={onOpenLink}
            onUpdateNote={onUpdateNote}
            onFollowup={onFollowup}
            onStop={onStop}
            onRetry={onRetry}
            followupEnabled={r.kind !== "note" && !busy(r)}
          />
        ))}
      </div>
      {confirmClear && (
        <div className={styles.modalBackdrop} onMouseDown={() => setConfirmClear(false)}>
          <div
            className={styles.confirmModal}
            role="dialog"
            aria-modal="true"
            aria-labelledby="lp-clear-results-title"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <h2 id="lp-clear-results-title" className={styles.confirmTitle}>
              清空阅读助手？
            </h2>
            <p className={styles.confirmText}>
              将删除当前文档的全部 {results.length} 条结果，此操作无法撤销。
            </p>
            <div className={styles.confirmActions}>
              <Button size="sm" variant="ghost" autoFocus onClick={() => setConfirmClear(false)}>
                取消
              </Button>
              <Button
                size="sm"
                variant="danger"
                onClick={() => {
                  setConfirmClear(false);
                  onClear();
                }}
              >
                清空
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

const KIND_LABEL: Record<ResultItem["kind"], string> = { translate: "翻译", ask: "问答", note: "标记" };

const ResultCard = memo(function ResultCard({
  result,
  imageBase,
  index,
  defaultExpanded,
  bulk,
  focus,
  onRemove,
  onHover,
  onActivate,
  onOpenLink,
  onFollowup,
  onStop,
  onRetry,
  onUpdateNote,
  followupEnabled,
}: {
  result: ResultItem;
  /** The base the document is read with; kept pictures resolve against it. */
  imageBase?: string;
  index: number;
  /** Whether the body starts open when the card first mounts. */
  defaultExpanded: boolean;
  /** A panel-wide request to open or fold every card, keyed by ts. */
  bulk: { expanded: boolean; ts: number } | null;
  /** A click in the document, or a submitted action, asks for this card. */
  focus: { id: number; ts: number } | null;
  onRemove: (id: number) => void;
  onHover: (id: number | null) => void;
  onActivate: (id: number) => void;
  onOpenLink?: (url: string) => void;
  /** Continue this card's conversation; the id is this card's. */
  onFollowup?: (resultId: number, prompt: string) => void;
  onStop?: (resultId: number, turnIndex?: number) => void;
  onRetry?: (resultId: number, turnIndex?: number) => void;
  /** Whether this card may be continued right now. */
  followupEnabled: boolean;
  onUpdateNote?: (id: number, content: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [collapsed, setCollapsed] = useState(!defaultExpanded);
  const prevDefault = useRef(defaultExpanded);
  // The configuration may arrive after the cards mount (restore races the
  // settings read): follow it when it changes.
  useEffect(() => {
    if (prevDefault.current === defaultExpanded) return;
    prevDefault.current = defaultExpanded;
    setCollapsed(!defaultExpanded);
  }, [defaultExpanded]);
  // 展开 / 折叠 apply to cards already on screen; a ts that is already current
  // at mount is ignored, so a later answer still arrives open as configured.
  const bulkTs = useRef(bulk?.ts ?? 0);
  useEffect(() => {
    if (!bulk || bulk.ts === bulkTs.current) return;
    bulkTs.current = bulk.ts;
    setCollapsed(!bulk.expanded);
  }, [bulk]);
  // The follow-up field stays out of the way until the reader asks for it.
  const [followupOpen, setFollowupOpen] = useState(false);
  const [draft, setDraft] = useState(result.content);

  // A card the reader asked for (by clicking its mark, or by submitting the
  // action that made it) opens so its body is actually shown.
  useEffect(() => {
    if (focus?.id === result.id) setCollapsed(false);
  }, [focus, result.id]);

  const saveNote = () => {
    const v = draft.trim();
    if (!v || !onUpdateNote) return;
    onUpdateNote(result.id, v);
    setEditing(false);
  };
  return (
    <article
      data-lp-kind={result.kind}
      data-lp-result-id={result.id}
      className={styles.card + (result.kind === "note" ? " " + styles.cardNote : "")}
      onMouseEnter={() => onHover(result.id)}
      onMouseLeave={() => onHover(null)}
    >
      <header className={styles.cardHeader}>
        <button type="button" className={styles.cardLabel} onClick={() => onActivate(result.id)} title="定位到原文">
          <span className={styles.cardIndex}>{index}</span>
          <span className={styles.cardKind}>
            {result.scope === "document" ? `正文${KIND_LABEL[result.kind]}` : KIND_LABEL[result.kind]}
          </span>
        </button>
        <div className={styles.cardHeaderActions}>
          {result.status === "streaming" && onStop && (
            <button
              type="button"
              className={styles.cardStop}
              onClick={() => {
                setCollapsed(false);
                onStop(result.id);
              }}
              title="停止生成"
              aria-label="停止生成"
            >
              停止
            </button>
          )}
          <button
            type="button"
            className={styles.cardCollapse}
            onClick={() => setCollapsed((v) => !v)}
            title={collapsed ? "展开" : "收起"}
            aria-label={collapsed ? "展开结果" : "收起结果"}
            aria-expanded={!collapsed}
          >
            {collapsed ? "▸" : "▾"}
          </button>
          {result.kind === "note" && onUpdateNote && !editing && (
            <button
              type="button"
              className={styles.cardEdit}
              onClick={() => {
                setDraft(result.content);
                setCollapsed(false);
                setEditing(true);
              }}
              title="编辑标记"
            >
              编辑
            </button>
          )}
          <button
            type="button"
            className={styles.cardRemove}
            onClick={() => onRemove(result.id)}
            title="删除"
            aria-label="删除结果"
          >
            ×
          </button>
        </div>
      </header>
      <p
        className={styles.cardSource}
        role={result.scope === "document" ? undefined : "button"}
        tabIndex={result.scope === "document" ? undefined : 0}
        onClick={result.scope === "document" ? undefined : () => onActivate(result.id)}
        onKeyDown={(e) => {
          if (result.scope === "document") return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onActivate(result.id);
          }
        }}
        title={result.scope === "document" ? "整篇文档正文" : "点击定位原文"}
      >
        {result.scope === "document"
          ? `正文 · ${result.sourceText.length.toLocaleString()} 字`
          : result.sourceText.length > 160
            ? result.sourceText.slice(0, 160) + "…"
            : result.sourceText}
      </p>
      {result.kind === "ask" && result.prompt && <p className={styles.cardPrompt}>？{result.prompt}</p>}
      {result.contextNote && <p className={styles.contextNote}>{result.contextNote}</p>}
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
            ) : result.kind !== "note" ? (
              // A translation keeps the source's Markdown structure, so it
              // renders with the same rich styles as an answer.
              <RichAnswer
                id={`card-${result.id}`}
                content={result.content}
                streaming={result.status === "streaming"}
                images={result.images}
                imageBase={imageBase}
                onOpenLink={onOpenLink}
              />
            ) : (
              <p className={styles.cardContent}>{result.content}</p>
            )}
            {result.status === "streaming" && result.content && <span className={styles.caret} />}
            {result.status === "error" && (
              <div className={styles.resultNotice}>
                <span className={styles.cardError}>{result.error ?? "生成失败"}</span>
                {onRetry && (
                  <button type="button" className={styles.cardRetry} onClick={() => onRetry(result.id)}>
                    重试
                  </button>
                )}
              </div>
            )}
            {result.status === "stopped" && (
              <div className={styles.resultNotice}>
                <span className={styles.cardStopped}>已停止生成</span>
                {onRetry && (
                  <button type="button" className={styles.cardRetry} onClick={() => onRetry(result.id)}>
                    重试
                  </button>
                )}
              </div>
            )}
          </div>
          {result.turns?.map((turn, i) => (
            <div className={styles.turn} key={i}>
              <p className={styles.cardPrompt}>
                <span className={styles.turnTag}>追问</span>
                {turn.prompt}
                {turn.status === "streaming" && onStop && (
                  <button
                    type="button"
                    className={styles.turnStop}
                    onClick={() => onStop(result.id, i)}
                    title="停止生成"
                    aria-label="停止生成"
                  >
                    停止
                  </button>
                )}
              </p>
              {turn.contextNote && <p className={styles.contextNote}>{turn.contextNote}</p>}
              <div className={styles.cardBody}>
                {turn.status === "streaming" && !turn.content ? (
                  <Skeleton label="正在生成" lines={2} />
                ) : (
                  <RichAnswer
                    id={`turn-${result.id}-${i}`}
                    content={turn.content}
                    streaming={turn.status === "streaming"}
                    images={result.images}
                    imageBase={imageBase}
                    onOpenLink={onOpenLink}
                  />
                )}
                {turn.status === "streaming" && turn.content && <span className={styles.caret} />}
                {turn.status === "error" && (
                  <div className={styles.resultNotice}>
                    <span className={styles.cardError}>{turn.error ?? "生成失败"}</span>
                    {onRetry && (
                      <button type="button" className={styles.cardRetry} onClick={() => onRetry(result.id, i)}>
                        重试
                      </button>
                    )}
                  </div>
                )}
                {turn.status === "stopped" && (
                  <div className={styles.resultNotice}>
                    <span className={styles.cardStopped}>已停止生成</span>
                    {onRetry && (
                      <button type="button" className={styles.cardRetry} onClick={() => onRetry(result.id, i)}>
                        重试
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          ))}
          {onFollowup &&
            followupEnabled &&
            (followupOpen ? (
              <FollowupBox
                onSubmit={(prompt) => {
                  setFollowupOpen(false);
                  onFollowup(result.id, prompt);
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
});

/** How often a streaming answer is re-rendered as rich HTML. Rendering it
 *  per delta made the cost of an answer grow with its own length; a few
 *  refreshes a second keeps up with the eye and leaves the main thread to
 *  scrolling. */
const STREAM_RENDER_INTERVAL = 120;

/** One rich answer block: an ask answer or a follow-up turn. */
function RichAnswer({
  id,
  content,
  streaming,
  images,
  imageBase,
  onOpenLink,
}: {
  id: string;
  content: string;
  /** Whether the answer is still arriving. */
  streaming?: boolean;
  /** The pictures the body showed at the markers the content carries. */
  images?: DocImage[];
  /** The base those pictures' srcs resolve against. */
  imageBase?: string;
  onOpenLink?: (url: string) => void;
}) {
  // The rich HTML lags a streaming answer by at most one interval; the final
  // render catches up when the stream ends.
  const latest = useRef(content);
  latest.current = content;
  const [rendered, setRendered] = useState(content);
  useEffect(() => {
    if (!streaming) {
      setRendered(latest.current);
      return;
    }
    let timer = 0;
    let cancelled = false;
    const tick = () => {
      if (cancelled) return;
      setRendered(latest.current);
      timer = window.setTimeout(tick, STREAM_RENDER_INTERVAL);
    };
    timer = window.setTimeout(tick, STREAM_RENDER_INTERVAL);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [streaming]);
  useEffect(() => {
    if (!streaming) setRendered(content);
  }, [content, streaming]);
  // Rich rendering may first load KaTeX, so it is async; a newer text
  // cancels the older render before its result lands. The initial value is
  // rendered synchronously when it needs no math, so a card does not flash
  // its Markdown source on the first paint.
  const [rich, setRich] = useState(() => renderRichNow(content, images, imageBase) ?? "");
  useEffect(() => {
    if (!rendered) {
      setRich("");
      return;
    }
    let cancelled = false;
    renderRich(rendered, images, imageBase).then(
      (html) => {
        if (!cancelled) setRich(html);
      },
      (err: Error) => {
        if (cancelled) return;
        console.error("rich render:", err);
        setRich("");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [rendered, images, imageBase]);

  // Code blocks light up once the stream settles: a delta rerender
  // replaces the DOM under this div, so Prism runs after the text stops
  // changing. The library — and its languages — load lazily.
  useEffect(() => {
    if (!rich || !rich.includes("language-")) return;
    const timer = setTimeout(() => {
      if (bodyRef.current) highlightCodeBlocks(bodyRef.current);
    }, 350);
    return () => clearTimeout(timer);
  }, [rich]);

  // Mermaid diagrams render once the stream settles: half a diagram does
  // not parse, so the source stays visible until Pele can draw it. The
  // library loads lazily; it never touches the main bundle.
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!rich || !rich.includes("data-lp-mermaid")) return;
    let cancelled = false;
    let stopFitting: (() => void) | undefined;
    const timer = setTimeout(() => {
      void (async () => {
        const nodes = bodyRef.current?.querySelectorAll("[data-lp-mermaid]");
        if (!nodes || nodes.length === 0 || cancelled) return;
        const [{ render }, { katexMath }] = await Promise.all([
          import("pele"),
          import("@/mermaid-math-katex"),
        ]);
        // A parse failure must not leave an error diagram in the page; the
        // block's own source is the fallback. A label Mermaid cannot read
        // gets one repaired attempt before the source stays.
        nodes.forEach((node) => {
          if (cancelled || !node.isConnected) return;
          const src = node.textContent ?? "";
          if (!src.trim()) return;
          const mermaid = normalizeMermaidMath(src);
          try {
            node.innerHTML = wrapMathLabels(render(mermaid, { math: katexMath }).svg);
          } catch {
            try {
              node.innerHTML = wrapMathLabels(render(repairMermaid(mermaid), { math: katexMath }).svg);
            } catch {
              /* the source stays visible while it does not parse */
            }
          }
        });
        if (!cancelled && bodyRef.current) stopFitting = fitMathDiagrams(bodyRef.current);
      })();
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      stopFitting?.();
    };
  }, [rich, id]);

  // Until the rich HTML (and the first math load) is ready, show the text
  // as it arrived rather than a blank block.
  if (!rich) {
    if (!rendered) return null;
    return <div className={styles.cardRich}>{rendered}</div>;
  }
  return (
    <div
      ref={bodyRef}
      data-lp-rich=""
      className={styles.cardRich}
      // A link of an answer leaves the reader for the system's browser.
      onClick={(e) => {
        const a = (e.target as Element | null)?.closest?.("a[href]");
        if (!a) return;
        const href = (a.getAttribute("href") ?? "").trim();
        if (!/^(?:https?:|mailto:)/i.test(href)) return;
        e.preventDefault();
        onOpenLink?.(href);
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

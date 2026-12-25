import { lazy, memo, Suspense, useCallback, useMemo, useState } from "react";
import { ArrowUp } from "lucide-react";
import { HtmlView } from "@/html-view";
import { LoadProgress } from "@/load-progress";
import { ResultsPanel } from "@/results-panel";
import { StartView } from "@/start-view";
import { ZoomControl, Divider } from "@/doc-controls";
import { openExternal } from "@/external";
import { clampZoom } from "@/zoom";
import type { DocImage, Tab } from "@/types";
import type { RecentDoc } from "@/session";
import type { Appearance, ThemeId } from "@/theme";
import styles from "./app.module.css";

/** The PDF pane loads lazily: pdfjs-dist (a large, engine-hungry library)
 *  stays out of the startup path — and off old WebKits that never open a
 *  PDF at all. */
const PdfView = lazy(() => import("./pdf-view").then((m) => ({ default: m.PdfView })));

interface TabContentProps {
  tab: Tab;
  visible: boolean;
  activeResult: number | null;
  scrollTo: { id: number; ts: number } | null;
  focusedResult: { id: number; ts: number } | null;
  expandResults: boolean;
  resultFont: string;
  resultFontFallback: string;
  resultFontSize: number;
  docFont: string;
  docFontFallback: string;
  docFontSize: number;
  docWidth: number;
  /** The appearance choice; the document iframes paint themselves with it. */
  theme: ThemeId;
  appearance: Appearance;
  codeTheme: string;
  /** How the source text of a result is marked, and in what color. */
  markStyle: string;
  markColor: string;
  removedResult: { id: number; ts: number } | null;
  clearedResults: { ts: number } | null;
  onPatch: (tabId: number, patch: Partial<Tab>) => void;
  onReload: (tabId: number) => void;
  onOpenLocation: (address: string) => void;
  onOpenFile: (tabId: number) => void;
  recent: RecentDoc[];
  openKeys: Set<string>;
  onOpenRecent: (tabId: number, doc: RecentDoc) => void;
  onRemoveRecent: (doc: RecentDoc) => void;
  onAction: (tabId: number, kind: "translate" | "ask" | "note", text: string, doc: Document, range: Range, prompt?: string) => void;
  onDocumentAction: (tabId: number, kind: "translate" | "ask", text: string, prompt?: string, markup?: string, images?: DocImage[]) => void;
  onFollowup: (tabId: number, resultId: number, prompt: string) => void;
  onRemoveResult: (tabId: number, id: number) => void;
  onClearResults: (tabId: number) => void;
  onStopResult: (tabId: number, id: number, turnIndex?: number) => void;
  onRetryResult: (tabId: number, id: number, turnIndex?: number) => void;
  onUpdateNote: (tabId: number, id: number, content: string) => void;
  onHoverResult: (id: number | null) => void;
  onActivateResult: (id: number) => void;
  onFocusResult: (tabId: number, id: number) => void;
  onFocusHandled: () => void;
}

export const TabContent = memo(function TabContent(props: TabContentProps) {
  const { tab } = props;
  /** The document is scrolled past its opening: offer a way back. */
  const [scrolledDown, setScrolledDown] = useState(false);
  const [toTop, setToTop] = useState<{ ts: number } | null>(null);
  const showBackToTop = tab.kind !== "start" && scrolledDown && !tab.loading && !tab.loadError;

  // A streaming delta changes the results but not the document. Hand the
  // document views a stable tab object (and stable callbacks) so an answer
  // arriving never re-renders the iframe wrapper or a sibling result card.
  // HtmlView only reads a result's immutable sourceText/id/scope, so a new
  // results array with the same length needs no new object.
  const docTab = useMemo(() => tab, [
    tab.id,
    tab.kind,
    tab.format,
    tab.html,
    tab.htmlBase,
    tab.loading,
    tab.loadError,
    tab.renderError,
    tab.title,
    tab.url,
    tab.results.length,
  ]);
  const pdfTab = useMemo(() => tab, [tab.id, tab.pdf, tab.results.length]);

  const action = useCallback(
    (kind: "translate" | "ask" | "note", text: string, doc: Document, range: Range, prompt?: string) =>
      props.onAction(tab.id, kind, text, doc, range, prompt),
    [props.onAction, tab.id],
  );
  const docAction = useCallback(
    (kind: "translate" | "ask", text: string, prompt?: string, markup?: string, images?: DocImage[]) =>
      props.onDocumentAction(tab.id, kind, text, prompt, markup, images),
    [props.onDocumentAction, tab.id],
  );
  const onZoom = useCallback(
    (z: number) => props.onPatch(tab.id, { zoom: clampZoom(z) }),
    [props.onPatch, tab.id],
  );
  const onFocusResult = useCallback(
    (id: number) => props.onFocusResult(tab.id, id),
    [props.onFocusResult, tab.id],
  );
  const onReload = useCallback(() => props.onReload(tab.id), [props.onReload, tab.id]);
  /** The pane finished mounting the document: fill and retire the bar. */
  const onRenderSettled = useCallback(
    () => props.onPatch(tab.id, { loadStage: "done" }),
    [props.onPatch, tab.id],
  );
  const onOpenRecent = useCallback(
    (doc: RecentDoc) => props.onOpenRecent(tab.id, doc),
    [props.onOpenRecent, tab.id],
  );
  const onRemove = useCallback(
    (id: number) => props.onRemoveResult(tab.id, id),
    [props.onRemoveResult, tab.id],
  );
  const onClear = useCallback(() => props.onClearResults(tab.id), [props.onClearResults, tab.id]);
  const onStop = useCallback(
    (id: number, turnIndex?: number) => props.onStopResult(tab.id, id, turnIndex),
    [props.onStopResult, tab.id],
  );
  const onRetry = useCallback(
    (id: number, turnIndex?: number) => props.onRetryResult(tab.id, id, turnIndex),
    [props.onRetryResult, tab.id],
  );
  const onUpdateNote = useCallback(
    (id: number, content: string) => props.onUpdateNote(tab.id, id, content),
    [props.onUpdateNote, tab.id],
  );
  const onFollowup = useCallback(
    (resultId: number, prompt: string) => props.onFollowup(tab.id, resultId, prompt),
    [props.onFollowup, tab.id],
  );
  const onCollapseSplit = useCallback(
    () => props.onPatch(tab.id, { split: false }),
    [props.onPatch, tab.id],
  );
  const onReopenSplit = useCallback(
    () => props.onPatch(tab.id, { split: true }),
    [props.onPatch, tab.id],
  );

  return (
    <section className={styles.tabContent + (props.visible ? "" : " " + styles.hidden)}>
      <div className={styles.main}>
        {tab.kind === "start" ? (
          <StartView
            tabId={tab.id}
            onOpenFile={props.onOpenFile}
            recent={props.recent}
            openKeys={props.openKeys}
            onOpenRecent={onOpenRecent}
            onRemoveRecent={props.onRemoveRecent}
          />
        ) : (
          <div className={styles.mainRow}>
            <div className={styles.docArea}>
              <LoadProgress stage={tab.loadStage} />
              {tab.dormant ? (
                <div className={styles.docLoading}>正在恢复标签页…</div>
              ) : tab.kind === "html" ? (
                <HtmlView
                  tab={docTab}
                  readerMode={tab.reader}
                  onOpenExternal={openExternal}
                  onAction={action}
                  onDocumentAction={docAction}
                  zoom={tab.zoom}
                  onZoom={onZoom}
                  codeTheme={props.codeTheme}
                  docFont={props.docFont}
                  docFontFallback={props.docFontFallback}
                  docFontSize={props.docFontSize}
                  docWidth={props.docWidth}
                  theme={props.theme}
                  appearance={props.appearance}
                  markStyle={props.markStyle}
                  markColor={props.markColor}
                  activeResult={props.activeResult}
                  scrollTo={props.scrollTo}
                  onFocusResult={onFocusResult}
                  removedResult={props.removedResult}
                  clearedResults={props.clearedResults}
                  onScrolledDown={setScrolledDown}
                  toTop={toTop}
                  onReload={onReload}
                  onOpenLocation={props.onOpenLocation}
                  onRenderSettled={onRenderSettled}
                />
              ) : tab.pdf ? (
                <Suspense fallback={<div className={styles.docLoading}>正在加载 PDF 组件…</div>}>
                  <PdfView
                    tab={pdfTab}
                    onAction={action}
                    onDocumentAction={docAction}
                    zoom={tab.zoom}
                    onZoom={onZoom}
                    activeResult={props.activeResult}
                    scrollTo={props.scrollTo}
                    onFocusResult={onFocusResult}
                    removedResult={props.removedResult}
                    clearedResults={props.clearedResults}
                    onScrolledDown={setScrolledDown}
                    toTop={toTop}
                    onOpenExternal={openExternal}
                    onReload={onReload}
                    onRenderSettled={onRenderSettled}
                  />
                </Suspense>
              ) : tab.loadError ? (
                <div className={styles.docError}>
                  <p className={styles.docErrorTitle}>无法加载 PDF</p>
                  <p className={styles.docErrorText}>{tab.loadError}</p>
                  <button type="button" className={styles.docRetry} onClick={onReload}>
                    重试
                  </button>
                </div>
              ) : (
                <div className={styles.docLoading}>正在加载 PDF…</div>
              )}
              <ZoomControl zoom={tab.zoom} onChange={onZoom} />
              {showBackToTop && (
                <button
                  type="button"
                  className={
                    styles.backToTop +
                    (tab.results.length > 0 && !tab.split ? " " + styles.backToTopAbove : "")
                  }
                  onClick={() => setToTop({ ts: Date.now() })}
                  title="回到文档开头"
                  aria-label="回到文档开头"
                >
                  <ArrowUp size={16} strokeWidth={2.2} aria-hidden />
                </button>
              )}
              {tab.results.length > 0 && !tab.split && (
                <button className={styles.reopenSplit} onClick={onReopenSplit}>
                  {tab.results.length} 条结果
                </button>
              )}
            </div>
            {!tab.dormant && tab.split && tab.results.length > 0 && (
              <>
                <Divider tab={tab} onPatch={props.onPatch} />
                <div className={styles.resultsWrap} style={{ width: tab.splitWidth }}>
                  <ResultsPanel
                    results={tab.results}
                    imageBase={tab.htmlBase}
                    expandByDefault={props.expandResults}
                    focus={props.focusedResult}
                    resultFont={props.resultFont}
                    resultFontFallback={props.resultFontFallback}
                    resultFontSize={props.resultFontSize}
                    onFocusHandled={props.onFocusHandled}
                    onRemove={onRemove}
                    onClear={onClear}
                    onStop={onStop}
                    onRetry={onRetry}
                    onUpdateNote={onUpdateNote}
                    onCollapse={onCollapseSplit}
                    onHover={props.onHoverResult}
                    onActivate={props.onActivateResult}
                    onOpenLink={openExternal}
                    onFollowup={onFollowup}
                  />
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
});

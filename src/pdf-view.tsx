import { memo, useCallback, useEffect, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist";
import type { PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { diag } from "@/diag";
import { BACK_TO_TOP_OFFSET } from "@/doc-scroll";
import { DOC_TEXT_LIMIT, normalizeDocText } from "@/doc-text";
import { DocMenu } from "@/doc-menu";
import { DocToc } from "@/doc-toc";
import { Skeleton } from "@/registry/components/skeleton/skeleton";
import {
  markTextsInDoc,
  readSelection,
  setActiveMark,
  scrollMarkToView,
  unwrapAllMarks,
  unwrapMarks,
  type SelectionAt,
} from "@/selection";
import { SelectionToolbar } from "@/selection-toolbar";
import type { Tab } from "@/types";
import { clampZoom, wheelZoom } from "@/zoom";
import styles from "./app.module.css";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

// CJK PDFs often use predefined CMaps (e.g. Adobe-GB1) without embedding them;
// pdf.js cannot load such a font unless it can fetch the CMap, and then draws
// no glyphs for it at all. vite.config.ts ships the copies under /pdfjs/.
const PDFJS_DATA = new URL("pdfjs/", document.baseURI).href;

interface Props {
  tab: Tab;
  onAction: (kind: "translate" | "ask" | "note", text: string, doc: Document, range: Range, prompt?: string) => void;
  /** Translate or ask about the whole document body. */
  onDocumentAction: (kind: "translate" | "ask", text: string, prompt?: string) => void;
  /** Document zoom, 1 = 100%. */
  zoom: number;
  onZoom: (zoom: number) => void;
  activeResult: number | null;
  scrollTo: { id: number; ts: number } | null;
  /** Reveal this result's card in the reading assistant column. */
  onFocusResult: (id: number) => void;
  /** Dissolve the marks of this removed result. */
  removedResult: { id: number; ts: number } | null;
  /** Dissolve every mark when the signal changes. */
  clearedResults: { ts: number } | null;
  /** Report whether the document is scrolled past its opening. */
  onScrolledDown: (down: boolean) => void;
  /** Scroll back to the start of the document when the signal changes. */
  toTop: { ts: number } | null;
  /** Open a link that lives outside the document, such as a URL entry in
   *  its outline. */
  onOpenExternal: (url: string) => void;
  /** Retry loading the document after a failed read or decode. */
  onReload: () => void;
  /** Report that the PDF finished opening, or failed to open: the load
   *  progress bar fills and retires on this signal. */
  onRenderSettled: () => void;
}

type PdfOutlineNode = Awaited<ReturnType<PDFDocumentProxy["getOutline"]>>[number];

/** One outline entry, flattened into what the panel needs. Keys stay stable
 *  across re-renders so the selected entry can be highlighted. */
interface TocEntry {
  key: string;
  title: string;
  dest: PdfOutlineNode["dest"];
  url: string | null;
  disabled: boolean;
  children: TocEntry[];
}

function tocEntries(nodes: PdfOutlineNode[], parent = ""): TocEntry[] {
  return nodes.map((node, i) => {
    const key = parent ? `${parent}.${i}` : String(i);
    return {
      key,
      title: normalizeDocText(node.title) || "未命名章节",
      dest: node.dest,
      url: node.url,
      disabled: !node.dest && !node.url,
      children: tocEntries(node.items ?? [], key),
    };
  });
}

/** Resolve an outline destination to a page and, when the destination names
 *  one, the PDF y coordinate to put near the top of the pane. */
async function outlineTarget(
  pdf: PDFDocumentProxy,
  dest: PdfOutlineNode["dest"],
): Promise<{ pageNumber: number; y: number | null } | null> {
  if (!dest) return null;
  const explicit = typeof dest === "string" ? await pdf.getDestination(dest) : dest;
  if (!Array.isArray(explicit) || explicit.length === 0) return null;
  const ref = explicit[0];
  const index =
    typeof ref === "number" ? ref : await pdf.getPageIndex(ref as { num: number; gen: number });
  if (!Number.isFinite(index) || index < 0) return null;

  // destArray[1] is the view mode, followed by its parameters, in PDF user
  // space. Zoom and horizontal position are deliberately ignored.
  const mode = (explicit[1] as { name?: string } | undefined)?.name;
  let y: number | null = null;
  if (mode === "XYZ") y = typeof explicit[3] === "number" ? explicit[3] : null;
  else if (mode === "FitH" || mode === "FitBH") y = typeof explicit[2] === "number" ? explicit[2] : null;
  else if (mode === "FitR") y = typeof explicit[5] === "number" ? explicit[5] : null;
  return { pageNumber: index + 1, y };
}

/** PDF pages are appended asynchronously after the document opens, so an
 *  outline click can land before its page placeholder exists. */
function waitForPdfPage(pane: HTMLElement, num: number, timeout = 4000): Promise<HTMLElement | null> {
  const find = () => pane.querySelector<HTMLElement>(`[data-lp-pdf-page][data-page="${num}"]`);
  const found = find();
  if (found) return Promise.resolve(found);
  return new Promise((resolve) => {
    const start = performance.now();
    const tick = () => {
      const el = find();
      if (el) {
        resolve(el);
      } else if (performance.now() - start > timeout) {
        resolve(null);
      } else {
        window.setTimeout(tick, 50);
      }
    };
    tick();
  });
}

/** The left pane of a PDF tab: pdf.js pages with a selectable text layer. */
export const PdfView = memo(function PdfView({
  tab,
  onAction,
  onDocumentAction,
  zoom,
  onZoom,
  activeResult,
  scrollTo,
  onFocusResult,
  removedResult,
  clearedResults,
  onScrolledDown,
  toTop,
  onOpenExternal,
  onReload,
  onRenderSettled,
}: Props) {
  const paneRef = useRef<HTMLDivElement>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [outline, setOutline] = useState<TocEntry[]>([]);
  /** Latest click handler for the link annotations rendered into pages. */
  const followLinkRef = useRef<(dest: PdfOutlineNode["dest"], url: string | null) => void>(() => {});
  const [error, setError] = useState("");
  const [sel, setSel] = useState<SelectionAt | null>(null);
  /** The document's context menu, in viewport coordinates. */
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [extractError, setExtractError] = useState("");
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const onZoomRef = useRef(onZoom);
  onZoomRef.current = onZoom;
  const onScrolledDownRef = useRef(onScrolledDown);
  onScrolledDownRef.current = onScrolledDown;
  const onRenderSettledRef = useRef(onRenderSettled);
  onRenderSettledRef.current = onRenderSettled;
  /** Reading position as a fraction of the pane, kept across re-renders. */
  const scrollRatio = useRef(0);
  /** "unknown" until a page renders; "none" when no text layer at all. */
  const [textInfo, setTextInfo] = useState<"unknown" | "none" | "some">("unknown");
  /** The pane's real width. A hidden tab is display:none and measures 0, so
   *  the PDF must wait until it is shown before choosing a scale. */
  const [paneWidth, setPaneWidth] = useState(0);
  const pdfRef = useRef(pdf);
  pdfRef.current = pdf;
  /** The zoom the pages are laid out at. Rapid wheel/pinch changes settle
   *  before every page is torn down and redrawn. */
  const [renderZoom, setRenderZoom] = useState(zoom);
  useEffect(() => {
    const timer = window.setTimeout(() => setRenderZoom(zoom), 150);
    return () => window.clearTimeout(timer);
  }, [zoom]);

  const checkSelection = useCallback(() => {
    const pane = paneRef.current;
    diag("check", { hasPane: !!pane });
    if (!pane) return;
    setSel(readSelection(window, pane));
  }, []);

  /** Bring back the marks of restored results, page by page: a PDF's text
   *  layers exist only as its pages render. */
  const markRestored = useCallback(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const doc = pane.ownerDocument;
    markTextsInDoc(
      doc,
      tab.results
        .filter((r) => r.scope !== "document")
        .map((r) => ({ text: r.sourceText, id: r.id })),
      pane,
    );
  }, [tab.results]);
  const markRestoredRef = useRef(markRestored);
  markRestoredRef.current = markRestored;

  // Open the document once per PDF.
  useEffect(() => {
    if (!tab.pdf) return;
    setPdf(null);
    setMenu(null);
    setExtractError("");
    setError("");
    setTextInfo("unknown");
    const task = pdfjs.getDocument({
      url: tab.pdf.url,
      cMapUrl: `${PDFJS_DATA}cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${PDFJS_DATA}standard_fonts/`,
    });
    let alive = true;
    task.promise.then(
      (doc) => {
        if (!alive) return;
        setPdf(doc);
        onRenderSettledRef.current();
      },
      (err) => {
        if (!alive) return;
        setError(String((err as Error)?.message ?? err));
        onRenderSettledRef.current();
      },
    );
    return () => {
      alive = false;
      task.destroy();
    };
  }, [tab.pdf?.path, tab.pdf?.url]);

  // Load the document outline once per PDF. A book without one keeps the
  // toolbar and its toggle out of the way.
  useEffect(() => {
    setOutline([]);
    if (!pdf) return;
    let alive = true;
    pdf.getOutline().then(
      (nodes) => alive && setOutline(tocEntries(nodes ?? [])),
      (err) => console.error("pdf outline:", err),
    );
    return () => {
      alive = false;
    };
  }, [pdf]);

  // Track the pane's width. ResizeObserver fires with 0 while the tab is
  // hidden; keeping the last positive width avoids rescaling, and rebuilding
  // on return, until the tab is actually shown at a new size.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    let timer = 0;
    let last = 0;
    const measure = () => {
      const w = Math.floor(pane.clientWidth);
      if (w <= 0 || w === last) return;
      last = w;
      setPaneWidth(w);
    };
    measure();
    const ro = new ResizeObserver((entries) => {
      const w = Math.floor(entries[0]?.contentRect.width ?? 0);
      if (w <= 0) return;
      // The first meaningful measurement (a tab becoming visible) applies
      // at once; continuous resizing settles on a trailing edge.
      if (last === 0) {
        measure();
        return;
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(measure, 120);
    });
    ro.observe(pane);
    return () => {
      window.clearTimeout(timer);
      ro.disconnect();
    };
  }, []);

  // Build the page placeholders and render them as they come into view.
  // Pages outside the release margin drop their canvases again, so a long
  // document costs a viewport of pixels rather than one canvas per page.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pdf || !pane || paneWidth <= 0) return;

    const baseScale = Math.min(1.6, Math.max(0.6, (paneWidth - 48) / 612));
    const scale = Math.min(4, Math.max(0.25, baseScale * renderZoom));
    const dpr = window.devicePixelRatio || 1;
    let cancelled = false;
    let token = 0;
    const rendered = new Set<number>();
    const rendering = new Set<number>();
    /** Pages the render margin currently covers, so a page that scrolls
     *  away mid-render is not inserted only to linger offscreen. */
    const wanted = new Set<number>();

    const renderInto = async (div: HTMLElement, num: number) => {
      if (rendered.has(num) || rendering.has(num)) return;
      rendering.add(num);
      const mine = String(++token);
      div.dataset.lpRenderToken = mine;
      try {
        const built = await buildPage(pdf, num, scale, dpr, (dest, url) =>
          followLinkRef.current(dest, url),
        );
        if (cancelled || !built || div.dataset.lpRenderToken !== mine || !div.isConnected) return;
        if (!wanted.has(num)) return;
        div.replaceChildren(built.node);
        div.dataset.lpRendered = "1";
        rendered.add(num);
        if (built.textCount > 0) setTextInfo("some");
        else setTextInfo((prev) => (prev === "some" ? prev : "none"));
        markRestoredRef.current();
      } catch (err) {
        if (!cancelled) console.error("pdf page:", err);
      } finally {
        rendering.delete(num);
      }
    };

    const release = (div: HTMLElement, num: number) => {
      wanted.delete(num);
      if (!rendered.has(num)) return;
      rendered.delete(num);
      div.dataset.lpRenderToken = "";
      delete div.dataset.lpRendered;
      div.replaceChildren();
    };

    const renderIO = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const div = entry.target as HTMLElement;
          const num = Number(div.dataset.page);
          if (!entry.isIntersecting) {
            wanted.delete(num);
            continue;
          }
          wanted.add(num);
          void renderInto(div, num);
        }
      },
      { root: pane, rootMargin: "800px 0px" },
    );

    // A wider margin: a page is released only once it is well out of sight,
    // so scrolling back a little does not repaint it.
    const releaseIO = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) continue;
          const div = entry.target as HTMLElement;
          release(div, Number(div.dataset.page));
        }
      },
      { root: pane, rootMargin: "2400px 0px" },
    );

    (async () => {
      for (let num = 1; num <= pdf.numPages; num++) {
        if (cancelled) return;
        const page = await pdf.getPage(num);
        if (cancelled) return;
        const viewport = page.getViewport({ scale });
        const div = document.createElement("div");
        div.className = styles.pdfPage ?? "pdfPage";
        div.style.width = `${Math.floor(viewport.width)}px`;
        div.style.height = `${Math.floor(viewport.height)}px`;
        div.dataset.page = String(num);
        div.dataset.lpPdfPage = "";
        pane.appendChild(div);
        renderIO.observe(div);
        releaseIO.observe(div);
      }
      if (!cancelled && scrollRatio.current > 0) {
        pane.scrollTop = scrollRatio.current * pane.scrollHeight;
      }
    })();

    return () => {
      cancelled = true;
      renderIO.disconnect();
      releaseIO.disconnect();
      scrollRatio.current = pane.scrollHeight > 0 ? pane.scrollTop / pane.scrollHeight : 0;
      pane.replaceChildren();
    };
  }, [pdf, paneWidth, renderZoom]);

  // Trackpad pinch: a ctrl+wheel, or Safari's gesture events. Native
  // listeners keep normal scrolling and text selection untouched.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    let base = 1;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      onZoomRef.current(wheelZoom(zoomRef.current, e.deltaY));
    };
    const onStart = (e: Event) => {
      e.preventDefault();
      base = zoomRef.current;
    };
    const onChange = (e: Event) => {
      e.preventDefault();
      const scale = (e as Event & { scale?: number }).scale ?? 1;
      onZoomRef.current(clampZoom(base * scale));
    };
    pane.addEventListener("wheel", onWheel, { passive: false });
    pane.addEventListener("gesturestart", onStart as EventListener);
    pane.addEventListener("gesturechange", onChange as EventListener);
    return () => {
      pane.removeEventListener("wheel", onWheel);
      pane.removeEventListener("gesturestart", onStart as EventListener);
      pane.removeEventListener("gesturechange", onChange as EventListener);
    };
  }, []);

  useEffect(() => {
    setSel(null);
    setMenu(null);
  }, [zoom]);

  // Report whether the reader has scrolled past the opening, so the pane
  // can offer a way back to the top.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const report = () => onScrolledDownRef.current(pane.scrollTop > BACK_TO_TOP_OFFSET);
    report();
    pane.addEventListener("scroll", report, { passive: true });
    return () => pane.removeEventListener("scroll", report);
  }, []);

  useEffect(() => {
    if (!toTop) return;
    paneRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, [toTop]);

  // Reflect the hovered/activated result onto its marks in the text layer.
  useEffect(() => {
    if (!paneRef.current) return;
    setActiveMark(paneRef.current.ownerDocument, activeResult);
  }, [activeResult, pdf]);

  useEffect(() => {
    if (scrollTo && paneRef.current) {
      scrollMarkToView(paneRef.current.ownerDocument, scrollTo.id);
    }
  }, [scrollTo]);

  useEffect(() => {
    if (removedResult && paneRef.current) unwrapMarks(paneRef.current.ownerDocument, removedResult.id);
  }, [removedResult]);

  useEffect(() => {
    if (clearedResults && paneRef.current) unwrapAllMarks(paneRef.current.ownerDocument);
  }, [clearedResults]);

  /** Follow a PDF destination: scroll to its page and point, or hand an
   *  external link to the system browser. Outline entries and link
   *  annotations both resolve here. */
  const followDestination = async (dest: PdfOutlineNode["dest"], url: string | null) => {
    const pane = paneRef.current;
    if (!dest) {
      if (url) onOpenExternal(url);
      return;
    }
    if (!pdf || !pane) return;
    try {
      const target = await outlineTarget(pdf, dest);
      if (!target) {
        if (url) onOpenExternal(url);
        return;
      }
      const pageEl = await waitForPdfPage(pane, target.pageNumber);
      if (!pageEl) return;
      const page = await pdf.getPage(target.pageNumber);
      const base = page.getViewport({ scale: 1 });
      const scale = pageEl.clientWidth > 0 ? pageEl.clientWidth / base.width : 1;
      const viewport = page.getViewport({ scale });
      const y =
        target.y === null
          ? 0
          : Math.max(0, Math.min(viewport.height, viewport.convertToViewportPoint(0, target.y)[1]));
      setSel(null);
      setMenu(null);
      pane.scrollTo({ top: Math.max(0, pageEl.offsetTop - 12 + y), behavior: "smooth" });
    } catch (err) {
      console.error("pdf destination:", err);
    }
  };

  // The page renderer is asynchronous and lives outside this component;
  // hand it the current resolver for the life of the render.
  followLinkRef.current = (dest, url) => {
    void followDestination(dest, url);
  };

  const runDocAction = async (kind: "translate" | "ask", prompt?: string) => {
    if (!pdf) return;
    setMenu(null);
    setExtracting(true);
    setExtractError("");
    try {
      const text = await pdfText(pdf);
      if (!text) {
        setExtractError("此 PDF 没有可提取的正文文本");
        return;
      }
      onDocumentAction(kind, text, prompt);
    } catch (err) {
      setExtractError(err instanceof Error ? err.message : String(err));
    } finally {
      setExtracting(false);
    }
  };

  return (
    <div className={styles.docShell}>
      <div
        ref={paneRef}
        className={styles.docPane + " " + styles.pdfPane}
        onMouseUp={(e) => {
          // Synchronous, and never for a press on the toolbar itself: a timer
          // here would run between the toolbar button's mouseup and its click
          // and race the toolbar away.
          if (!(e.target as Element | null)?.closest?.("[data-lp-toolbar]")) checkSelection();
        }}
        onMouseDown={(e) => {
          // A press on the toolbar is its own business; only a press on the
          // document (not on a mark) dismisses the toolbar.
          if (!(e.target as Element | null)?.closest?.("mark.lp-mark, [data-lp-toolbar]")) setSel(null);
        }}
        onClick={(e) => {
          // A click on an existing mark reveals its card in the assistant.
          const mark = (e.target as Element | null)?.closest?.("mark.lp-mark[data-lp-id]");
          const id = Number(mark?.getAttribute("data-lp-id"));
          if (Number.isFinite(id)) onFocusResult(id);
        }}
        onScroll={() => {
          setSel(null);
          setMenu(null);
        }}
        onContextMenu={(e) => {
          if (!pdf) return;
          e.preventDefault();
          setSel(null);
          setMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        {!pdf && !error && (
          <div className={styles.docLoading}>
            <Skeleton label="正在加载 PDF" lines={6} />
          </div>
        )}
        {error && (
          <div className={styles.docError}>
            <p className={styles.docErrorTitle}>无法打开 PDF</p>
            <p className={styles.docErrorText}>{error}</p>
            <button type="button" className={styles.docRetry} onClick={onReload}>
              重试
            </button>
          </div>
        )}
        {textInfo === "none" && (
          <p className={styles.paneBanner}>此 PDF 没有可选中的文本（可能是扫描图像件），无法划选翻译</p>
        )}
        {extracting && (
          <p className={styles.paneBanner} role="status">
            正在提取正文…
          </p>
        )}
        {extractError && (
          <p className={styles.paneBanner} role="alert">
            {extractError}
          </p>
        )}
        {menu && pdf && (
          <DocMenu
            x={menu.x}
            y={menu.y}
            onTranslate={() => void runDocAction("translate")}
            onAsk={(question) => void runDocAction("ask", question)}
            onClose={() => setMenu(null)}
          />
        )}
        {sel && (
          <SelectionToolbar
            sel={sel}
            paneWidth={paneRef.current?.clientWidth ?? 600}
            onTranslate={() => {
              onAction("translate", sel.text, paneRef.current!.ownerDocument, sel.range);
              setSel(null);
            }}
            onAsk={(prompt) => {
              onAction("ask", sel.text, paneRef.current!.ownerDocument, sel.range, prompt);
              setSel(null);
            }}
            onNote={(note) => {
              onAction("note", sel.text, paneRef.current!.ownerDocument, sel.range, note);
              setSel(null);
            }}
            onClose={() => setSel(null)}
          />
        )}
      </div>
      <DocToc entries={outline} onSelect={(entry) => void followDestination(entry.dest, entry.url)} />
    </div>
  );
});

/** Render one page into a detached element so the pane only ever receives a
 *  finished page, never a half-painted canvas. `textCount` reports how many
 *  spans the text layer produced, which tells the caller whether the PDF is
 *  selectable at all. */
async function buildPage(
  pdf: PDFDocumentProxy,
  num: number,
  scale: number,
  dpr: number,
  onLink: (dest: PdfOutlineNode["dest"], url: string | null) => void,
): Promise<{ node: HTMLElement; textCount: number } | null> {
  const page = await pdf.getPage(num);
  const viewport = page.getViewport({ scale });

  const node = document.createElement("div");
  node.className = styles.pdfPageContent ?? "pdfPageContent";
  node.style.position = "relative";
  node.style.width = `${Math.floor(viewport.width)}px`;
  node.style.height = `${Math.floor(viewport.height)}px`;

  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width * dpr);
  canvas.height = Math.floor(viewport.height * dpr);
  canvas.style.width = `${Math.floor(viewport.width)}px`;
  canvas.style.height = `${Math.floor(viewport.height)}px`;
  canvas.style.display = "block";
  await page.render({
    canvas,
    canvasContext: canvas.getContext("2d")!,
    viewport,
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
  }).promise;
  node.appendChild(canvas);

  const textLayer = document.createElement("div");
  textLayer.className = `textLayer ${styles.pdfText ?? "pdfText"}`;
  textLayer.style.setProperty("--total-scale-factor", String(scale));
  node.appendChild(textLayer);
  await new pdfjs.TextLayer({
    textContentSource: page.streamTextContent(),
    container: textLayer,
    viewport,
  }).render();

  // Link annotations are transparent hit areas over the page, separate from
  // the selectable text layer. This is how a printed table of contents in
  // the PDF keeps its links.
  try {
    const linkLayer = document.createElement("div");
    linkLayer.className = styles.pdfLinks ?? "pdfLinks";
    const annotations = await page.getAnnotations({ intent: "display" });
    for (const ann of annotations) {
      if (ann.subtype !== "Link") continue;
      const dest = (ann.dest ?? null) as PdfOutlineNode["dest"];
      const url = typeof ann.url === "string" ? ann.url : null;
      const rect = ann.rect;
      if ((!dest && !url) || !Array.isArray(rect) || rect.length !== 4) continue;
      const [x1, y1] = viewport.convertToViewportPoint(rect[0], rect[1]);
      const [x2, y2] = viewport.convertToViewportPoint(rect[2], rect[3]);
      if (![x1, y1, x2, y2].every(Number.isFinite)) continue;
      const left = Math.min(x1, x2);
      const top = Math.min(y1, y2);
      const width = Math.abs(x2 - x1);
      const height = Math.abs(y2 - y1);
      if (width < 1 || height < 1) continue;
      const link = document.createElement("a");
      link.className = styles.pdfLink ?? "pdfLink";
      link.href = "#";
      link.setAttribute("aria-label", url ? `打开链接 ${url}` : "跳转到文档中的章节");
      if (url) link.title = url;
      link.style.left = `${left}px`;
      link.style.top = `${top}px`;
      link.style.width = `${width}px`;
      link.style.height = `${height}px`;
      link.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        onLink(dest, url);
      });
      linkLayer.appendChild(link);
    }
    if (linkLayer.childElementCount > 0) node.appendChild(linkLayer);
  } catch (err) {
    console.error("pdf links:", err);
  }

  return { node, textCount: textLayer.childElementCount };
}

/** pdfText joins the text of every page, up to the document text limit.
 *  Pages are fetched a few at a time so a long book does not pay a serial
 *  round-trip per page, while still stopping as soon as the cap is met. */
async function pdfText(pdf: PDFDocumentProxy): Promise<string> {
  const pages: string[] = new Array(pdf.numPages);
  let total = 0;
  let next = 1;
  const CONCURRENCY = 4;

  const worker = async (): Promise<void> => {
    while (total < DOC_TEXT_LIMIT) {
      const num = next++;
      if (num > pdf.numPages) return;
      const page = await pdf.getPage(num);
      const content = await page.getTextContent();
      let line = "";
      for (const item of content.items) {
        if (!("str" in item)) continue;
        line += item.str + (item.hasEOL ? "\n" : " ");
      }
      pages[num - 1] = line;
      total += line.length;
    }
  };

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return normalizeDocText(pages.filter((p) => p !== undefined).join("\n\n"));
}

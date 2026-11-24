import { useCallback, useEffect, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist";
import type { PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { diag } from "@/diag";
import { BACK_TO_TOP_OFFSET } from "@/doc-scroll";
import { DOC_TEXT_LIMIT, normalizeDocText } from "@/doc-text";
import { DocMenu } from "@/doc-menu";
import { Skeleton } from "@/registry/components/skeleton/skeleton";
import {
  markTextInDoc,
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
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** The left pane of a PDF tab: pdf.js pages with a selectable text layer. */
export function PdfView({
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
}: Props) {
  const paneRef = useRef<HTMLDivElement>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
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
  /** Reading position as a fraction of the pane, kept across re-renders. */
  const scrollRatio = useRef(0);
  /** "unknown" until a page renders; "none" when no text layer at all. */
  const [textInfo, setTextInfo] = useState<"unknown" | "none" | "some">("unknown");
  /** The pane's real width. A hidden tab is display:none and measures 0, so
   *  the PDF must wait until it is shown before choosing a scale. */
  const [paneWidth, setPaneWidth] = useState(0);
  const pdfRef = useRef(pdf);
  pdfRef.current = pdf;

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
    for (const r of tab.results) {
      if (r.scope === "document") continue;
      if (!pane.querySelector(`mark.lp-mark[data-lp-id="${r.id}"]`)) {
        markTextInDoc(doc, r.sourceText, r.id, pane);
      }
    }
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
      data: base64ToBytes(tab.pdf.data),
      cMapUrl: `${PDFJS_DATA}cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${PDFJS_DATA}standard_fonts/`,
    });
    let alive = true;
    task.promise.then(
      (doc) => alive && setPdf(doc),
      (err) => alive && setError(String((err as Error)?.message ?? err)),
    );
    return () => {
      alive = false;
      task.destroy();
    };
  }, [tab.pdf?.path, tab.pdf?.data]);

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
  useEffect(() => {
    const pane = paneRef.current;
    if (!pdf || !pane || paneWidth <= 0) return;

    const baseScale = Math.min(1.6, Math.max(0.6, (paneWidth - 48) / 612));
    const scale = Math.min(4, Math.max(0.25, baseScale * zoom));
    const dpr = window.devicePixelRatio || 1;
    let cancelled = false;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          io.unobserve(entry.target);
          const num = Number((entry.target as HTMLElement).dataset.page);
          void renderPage(pdf, entry.target as HTMLElement, num, scale, dpr).then((spans) => {
            if (spans > 0) setTextInfo("some");
            else setTextInfo((prev) => (prev === "some" ? prev : "none"));
            markRestoredRef.current();
          });
        }
      },
      { root: pane, rootMargin: "800px 0px" },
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
        io.observe(div);
      }
      if (!cancelled && scrollRatio.current > 0) {
        pane.scrollTop = scrollRatio.current * pane.scrollHeight;
      }
    })();

    return () => {
      cancelled = true;
      io.disconnect();
      scrollRatio.current = pane.scrollHeight > 0 ? pane.scrollTop / pane.scrollHeight : 0;
      pane.replaceChildren();
    };
  }, [pdf, paneWidth, zoom]);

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
  );
}

async function renderPage(
  pdf: PDFDocumentProxy,
  div: HTMLElement,
  num: number,
  scale: number,
  dpr: number,
): Promise<number> {
  const page = await pdf.getPage(num);
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width * dpr);
  canvas.height = Math.floor(viewport.height * dpr);
  canvas.style.width = `${Math.floor(viewport.width)}px`;
  canvas.style.height = `${Math.floor(viewport.height)}px`;
  await page.render({
    canvas,
    canvasContext: canvas.getContext("2d")!,
    viewport,
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
  }).promise;
  div.appendChild(canvas);

  const textLayer = document.createElement("div");
  textLayer.className = `textLayer ${styles.pdfText ?? "pdfText"}`;
  textLayer.style.setProperty("--total-scale-factor", String(scale));
  div.appendChild(textLayer);
  await new pdfjs.TextLayer({
    textContentSource: page.streamTextContent(),
    container: textLayer,
    viewport,
  }).render();
  return textLayer.childElementCount;
}

/** pdfText joins the text of every page, up to the document text limit. */
async function pdfText(pdf: PDFDocumentProxy): Promise<string> {
  const pages: string[] = [];
  let total = 0;
  for (let num = 1; num <= pdf.numPages && total < DOC_TEXT_LIMIT; num++) {
    const page = await pdf.getPage(num);
    const content = await page.getTextContent();
    let line = "";
    for (const item of content.items) {
      if (!("str" in item)) continue;
      line += item.str + (item.hasEOL ? "\n" : " ");
    }
    pages.push(line);
    total += line.length;
  }
  return normalizeDocText(pages.join("\n\n"));
}

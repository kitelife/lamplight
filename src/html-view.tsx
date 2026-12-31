import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { diag } from "@/diag";
import { BACK_TO_TOP_OFFSET } from "@/doc-scroll";
import { renderGraphvizInDocument } from "@/graphviz";
import { highlightCodeBlocks } from "@/prism";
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
import { DocMenu } from "@/doc-menu";
import { DocToc } from "@/doc-toc";
import { documentText } from "@/doc-text";
import { documentMarkup } from "@/doc-markup";
import { markdownToc, type MarkdownTocEntry } from "@/markdown-toc";
import { SelectionToolbar } from "@/selection-toolbar";
import type { DocImage, Tab } from "@/types";
import { clampZoom, wheelZoom } from "@/zoom";
import { fontFamilyCss } from "@/result-font";
import { clampDocWidth } from "@/doc-width";
import { clampDocFontSize } from "@/doc-font";
import { applyMarkStyle } from "@/mark-style";
import { enterReaderMode, leaveReaderMode, type ReaderTheme } from "@/reader-mode";
import type { Appearance, ThemeId } from "@/theme";
import styles from "./app.module.css";

/** The Prism variables a flavor's syntax colors replace (the "soft" set). */
const CODE_TOKENS = [
  "plain",
  "comment",
  "punctuation",
  "keyword",
  "string",
  "number",
  "function",
  "class",
  "tag",
  "attr",
  "regex",
  "deleted",
  "inserted",
] as const;

/** currentReaderTheme reads the reader's colors from the app surface and
 *  its face and measure from the document settings, the way a Markdown
 *  document does. Reader mode is the app's page, not the site's. */
function currentReaderTheme(
  appearance: Appearance,
  docFont: string,
  docFontFallback: string,
  docFontSize: number,
  docWidth: number,
): ReaderTheme {
  const css = getComputedStyle(document.documentElement);
  const pick = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  const dark = appearance === "dark";
  return {
    background: pick("--background", dark ? "#101216" : "#f6f7f9"),
    foreground: pick("--foreground", dark ? "#e6e1d8" : "#24211c"),
    muted: pick("--text-secondary", dark ? "#a39d93" : "#5f5a52"),
    border: pick("--border", dark ? "#343240" : "#e2ddd3"),
    accent: pick("--accent", "#8b7cf8"),
    codeBackground: pick("--surface-raised", dark ? "#22212c" : "#f0eee9"),
    fontFamily: fontFamilyCss(docFont, docFontFallback) ?? "",
    fontSize: clampDocFontSize(docFontSize),
    width: clampDocWidth(docWidth),
    colorScheme: appearance,
  };
}

interface Props {
  tab: Tab;
  /** Whether the page is shown in reader mode. */
  readerMode: boolean;
  /** Open a link clicked in the page in the external browser. */
  onOpenExternal: (url: string) => void;
  onAction: (kind: "translate" | "ask" | "note", text: string, doc: Document, range: Range, prompt?: string) => void;
  /** Translate or ask about the whole document body. `markup` is the body's
   *  Markdown structure, sent with a translation so headings and emphasis
   *  survive; a plain page leaves it undefined. `images` are the pictures the
   *  markup's markers stand for. */
  onDocumentAction: (kind: "translate" | "ask", text: string, prompt?: string, markup?: string, images?: DocImage[]) => void;
  /** Document zoom, 1 = 100%. */
  zoom: number;
  onZoom: (zoom: number) => void;
  /** The Prism palette a Markdown document's code blocks wear. */
  codeTheme: string;
  /** The face configured for Markdown and EPUB document bodies. */
  docFont: string;
  docFontFallback: string;
  /** The body size configured for Markdown and EPUB documents, in px. */
  docFontSize: number;
  /** The body column width configured for Markdown documents, in px. */
  docWidth: number;
  /** The reader's theme choice and the appearance it resolves to. */
  theme: ThemeId;
  appearance: Appearance;
  /** How the source text of a result is marked, and in what color. */
  markStyle: string;
  markColor: string;
  /** The result to highlight in the document, on hover or activation. */
  activeResult: number | null;
  /** Scroll this result's mark into view when the signal changes. */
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
  /** Retry loading the document after a failed fetch. */
  onReload: () => void;
  /** Open the document's address outside the app. */
  onOpenLocation: (address: string) => void;
  /** Report that the frame finished mounting, or gave up trying: the load
   *  progress bar fills and retires on this signal. */
  onRenderSettled: () => void;
}

/** One event the relay script inside a sanitized page sends up. */
type FrameEvent =
  | { type: "mouseup" }
  | { type: "keyup" }
  | { type: "mousedown"; mark: boolean }
  | { type: "contextmenu"; x: number; y: number }
  | { type: "filedrop"; files: File[]; x: number; y: number }
  | { type: "zoom"; delta: number }
  | { type: "gesturestart" }
  | { type: "gesturechange"; scale: number }
  | { type: "scroll" }
  | { type: "mark"; id: string }
  | { type: "openlink"; href: string };

/** The handlers of the live reader frames, keyed by the frame element the
 *  relay identifies itself with. Module level: the relay may fire before
 *  a frame's effect runs its first attach. */
const frameHandlers = new Map<HTMLIFrameElement, (ev: FrameEvent) => void>();

/** Replay files dropped on a document frame as a drop on the app's window.
 *  The shell's runtime only hears drops on the app's own document and takes
 *  the paths from the native drag; without the replay a file dropped on a
 *  reading frame would open no tab and could replace the app page. */
function replayFileDrop(files: File[], frame: HTMLIFrameElement | null, x: number, y: number): void {
  if (files.length === 0) return;
  const rect = frame?.getBoundingClientRect();
  const clientX = (rect?.left ?? 0) + x;
  const clientY = (rect?.top ?? 0) + y;
  let dt: DataTransfer | null = null;
  try {
    const candidate = new DataTransfer();
    for (const file of files) candidate.items.add(file);
    if (candidate.files.length > 0) dt = candidate;
  } catch {
    dt = null;
  }
  let ev: Event;
  if (dt) {
    try {
      ev = new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true, clientX, clientY });
    } catch {
      ev = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperties(ev, {
        dataTransfer: { value: dt },
        clientX: { value: clientX },
        clientY: { value: clientY },
      });
    }
  } else {
    ev = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperties(ev, {
      dataTransfer: { value: { types: ["Files"], files } },
      clientX: { value: clientX },
      clientY: { value: clientY },
    });
  }
  window.dispatchEvent(ev);
}

/** The sink the relay script calls (see sanitize.ts). WebKit does not
 *  deliver events from a sandboxed frame to listeners the parent attached
 *  to its document, so the page relays them itself. */
(window as unknown as Record<string, unknown>)["__lpFrameEvent"] = (
  frame: HTMLIFrameElement | null,
  type: string,
  detail: Record<string, unknown>,
) => {
  if (!frame) return;
  const handler = frameHandlers.get(frame);
  if (handler) handler({ type, ...detail } as FrameEvent);
};

/** The left pane of an HTML tab: an iframe with the sanitized page. */
export const HtmlView = memo(function HtmlView({
  tab,
  readerMode,
  onOpenExternal,
  onAction,
  onDocumentAction,
  zoom,
  onZoom,
  codeTheme,
  activeResult,
  scrollTo,
  onFocusResult,
  removedResult,
  clearedResults,
  docFont,
  docFontFallback,
  docFontSize,
  docWidth,
  theme,
  appearance,
  markStyle,
  markColor,
  onScrolledDown,
  toTop,
  onReload,
  onOpenLocation,
  onRenderSettled,
}: Props) {
  const paneRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [sel, setSel] = useState<SelectionAt | null>(null);
  /** The document's context menu, in viewport coordinates. */
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  /** null = attaching, true = wired, false = not accessible. */
  const [docReady, setDocReady] = useState<boolean | null>(null);
  /** The wired page shows no text and no media: a JavaScript-only shell. */
  const [bodyEmpty, setBodyEmpty] = useState(false);
  /** Bumped when the frame finishes loading, to try restoring marks again. */
  const [frameLoaded, setFrameLoaded] = useState(0);
  /** Reader mode found nothing it could present as the page's body. */
  const [readerFailed, setReaderFailed] = useState(false);
  const openExternalRef = useRef(onOpenExternal);
  openExternalRef.current = onOpenExternal;
  const focusRef = useRef(onFocusResult);
  focusRef.current = onFocusResult;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const onZoomRef = useRef(onZoom);
  onZoomRef.current = onZoom;
  const activeResultRef = useRef(activeResult);
  activeResultRef.current = activeResult;
  const gestureBase = useRef(1);
  const onScrolledDownRef = useRef(onScrolledDown);
  onScrolledDownRef.current = onScrolledDown;
  const onRenderSettledRef = useRef(onRenderSettled);
  onRenderSettledRef.current = onRenderSettled;

  const checkSelection = useCallback(() => {
    const pane = paneRef.current;
    const iframe = iframeRef.current;
    const win = iframe?.contentWindow;
    diag("check", { hasPane: !!pane, hasIframe: !!iframe, hasWin: !!win });
    if (!pane || !iframe || !win) return;
    setSel(readSelection(win, pane, iframe));
  }, []);

  /** Report whether the page has scrolled past its opening, so the reader
   *  can offer a way back to the top. */
  const reportScroll = useCallback(() => {
    let top = 0;
    try {
      top = iframeRef.current?.contentWindow?.scrollY ?? 0;
    } catch {
      top = 0;
    }
    onScrolledDownRef.current(top > BACK_TO_TOP_OFFSET);
  }, []);

  // A Markdown document's headings are its outline. They carry stable ids,
  // so an entry both names a heading and scrolls to it.
  const toc = useMemo(
    () => (tab.format === "markdown" ? markdownToc(tab.html) : []),
    [tab.format, tab.html],
  );
  const tocJumpTimer = useRef(0);
  const [tocDismiss, setTocDismiss] = useState(0);
  useEffect(() => () => window.clearTimeout(tocJumpTimer.current), []);

  const jumpToHeading = useCallback((entry: MarkdownTocEntry) => {
    setSel(null);
    setMenu(null);
    window.clearTimeout(tocJumpTimer.current);
    // The frame may still be parsing when an entry is clicked.
    const attempt = (tries: number) => {
      let target: HTMLElement | null = null;
      try {
        target = iframeRef.current?.contentDocument?.getElementById(entry.id) ?? null;
      } catch {
        target = null;
      }
      if (target) {
        target.scrollIntoView({ block: "start", behavior: "smooth" });
        return;
      }
      if (tries < 20) {
        tocJumpTimer.current = window.setTimeout(() => attempt(tries + 1), 100);
      }
    };
    attempt(0);
  }, []);

  // Wire the frame once the sanitized page is in. The document starts as
  // about:blank, soon replaced by the srcdoc page, so the frame is wired
  // only once the injected <base> marker is there. Its events arrive
  // through the relay script it carries (see sanitize.ts), not through
  // listeners attached here: WebKit does not deliver those. The frame is
  // always sandboxed; an engine that keeps the srcdoc document opaque is
  // reported as a load failure instead of dropping the sandbox.
  useEffect(() => {
    setSel(null);
    setMenu(null);
    setDocReady(null);
    setBodyEmpty(false);
    onScrolledDownRef.current(false);
    // While a new document loads the frame is gone (the skeleton stands in
    // for it); wait for loading to end so the fresh frame gets wired, even
    // when the reloaded document is byte-identical to the old one.
    if (!tab.html || tab.loading) return;

    let stopped = false;
    let timer = 0;
    let measureTimer = 0;
    let wired: HTMLIFrameElement | null = null;

    // The sanitized page cannot gain content, so once it is parsed its
    // visible text decides whether the site ever rendered anything at all.
    const measure = () => {
      if (stopped) return;
      const body = iframeRef.current?.contentDocument?.body;
      if (!body) return;
      const text = (body.innerText || body.textContent || "").trim();
      const media = !!body.querySelector("img, picture, video, canvas, table");
      setBodyEmpty(text.length < 80 && !media);
    };
    const scheduleMeasure = () => {
      clearTimeout(measureTimer);
      measureTimer = window.setTimeout(measure, 120);
    };

    const onFrameEvent = (ev: FrameEvent) => {
      switch (ev.type) {
        case "mouseup":
        case "keyup":
          // Synchronous, no timer: a hidden window's timers may be
          // suspended, and a timer between mouseup and click races the
          // toolbar away.
          diag("up", { via: "relay", kind: ev.type });
          checkSelection();
          break;
        case "mousedown":
          // A click inside the iframe cannot reach the window listener the
          // outline uses for outside clicks, so the relay reports it.
          setTocDismiss((n) => n + 1);
          setMenu(null);
          if (!ev.mark) setSel(null);
          break;
        case "contextmenu": {
          const iframe = iframeRef.current;
          if (!iframe) return;
          const rect = iframe.getBoundingClientRect();
          setSel(null);
          setMenu({ x: rect.left + ev.x, y: rect.top + ev.y });
          break;
        }
        case "filedrop":
          replayFileDrop(ev.files, iframeRef.current, ev.x, ev.y);
          break;
        case "zoom":
          setSel(null);
          setMenu(null);
          onZoomRef.current(wheelZoom(zoomRef.current, ev.delta));
          break;
        case "gesturestart":
          setSel(null);
          setMenu(null);
          gestureBase.current = zoomRef.current;
          break;
        case "gesturechange":
          onZoomRef.current(clampZoom(gestureBase.current * ev.scale));
          break;
        case "scroll":
          setSel(null);
          setMenu(null);
          reportScroll();
          break;
        case "mark": {
          const id = Number(ev.id);
          setSel(null);
          if (Number.isFinite(id)) focusRef.current(id);
          break;
        }
        case "openlink":
          openExternalRef.current(ev.href);
          break;
      }
    };

    const attach = () => {
      if (stopped) return true;
      if (wired) return true; // already wired by another path (load event)
      const iframe = iframeRef.current;
      let doc: Document | null = null;
      try {
        doc = iframe?.contentDocument ?? null;
      } catch {
        doc = null;
      }
      if (!iframe || !doc || !iframe.contentWindow) return false;
      // The sanitized document always carries our <base>; about:blank does not.
      // A still-parsing document is fine: the relay hears the nodes parsed
      // after it too, and engines may never finish "loading" a hidden
      // window, so waiting for readiness would wait forever.
      if (!doc.querySelector("base[href]")) return false;

      frameHandlers.set(iframe, onFrameEvent);
      wired = iframe;
      setDocReady(true);
      onRenderSettledRef.current();
      // Tell tests (and the dump in e2e_test.go) the frame is wired.
      iframe.dataset.lpReady = "1";
      diag("attach", { mode: "sandbox" });
      // A selection may already exist (made before the relay was heard);
      // read it once now.
      checkSelection();
      reportScroll();
      console.info("[lamplight] iframe wired (relay)");
      scheduleMeasure();
      return true;
    };

    const onLoad = () => {
      // The document may still be parsing right at load; give it a tick.
      timer = window.setTimeout(attach, 0);
      scheduleMeasure();
      setFrameLoaded((n) => n + 1);
    };
    iframeRef.current?.addEventListener("load", onLoad);

    const giveUpAfter = 60; // attempts × 100ms
    const poll = (attempt: number) => {
      if (stopped) return;
      if (attach()) return;
      if (attempt < giveUpAfter) {
        timer = window.setTimeout(() => poll(attempt + 1), 100);
        return;
      }
      console.warn("[lamplight] iframe document not accessible");
      setDocReady(false);
      onRenderSettledRef.current();
    };
    poll(0);

    return () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(measureTimer);
      iframeRef.current?.removeEventListener("load", onLoad);
      if (wired) {
        frameHandlers.delete(wired);
        delete wired.dataset.lpReady;
      }
    };
  }, [tab.html, tab.loading, checkSelection, reportScroll]);

  // Scale the sanitized page with CSS zoom, which keeps the frame's own
  // viewport (and therefore selection coordinates) intact. It rides on the
  // body rather than the root element: WebKit repaints every layer of a
  // zoomed root, and a long document of drawings made that a paint storm.
  // Rapid wheel or pinch changes are coalesced into one frame.
  useEffect(() => {
    let frame = 0;
    const apply = () => {
      frame = 0;
      const body = iframeRef.current?.contentDocument?.body;
      if (!body) return;
      if (zoom === 1) body.style.removeProperty("zoom");
      else body.style.setProperty("zoom", String(zoom));
    };
    frame = window.requestAnimationFrame(apply);
    return () => window.cancelAnimationFrame(frame);
  }, [zoom, docReady, frameLoaded, tab.html]);

  // Reader mode puts the page's main body in the reader's own typography;
  // leaving it puts the page back as it came, marks and all. The body's
  // marks are rebuilt from the results, since the page the reader sees is
  // now a different subtree.
  useEffect(() => {
    if (docReady !== true) return;
    const doc = iframeRef.current?.contentDocument;
    if (!doc) return;
    setSel(null);
    setMenu(null);
    if (readerMode) {
      // The frame may have been wired before its body finished parsing;
      // once the load event says it is complete, take the page apart again
      // so the body found is the whole one.
      if (frameLoaded > 0) leaveReaderMode(doc);
      const ok = enterReaderMode(
        doc,
        currentReaderTheme(appearance, docFont, docFontFallback, docFontSize, docWidth),
      );
      setReaderFailed(!ok);
    } else {
      leaveReaderMode(doc);
      setReaderFailed(false);
    }
    unwrapAllMarks(doc);
    markTextsInDoc(
      doc,
      tab.results
        .filter((r) => r.scope !== "document")
        .map((r) => ({ text: r.sourceText, id: r.id })),
    );
    setActiveMark(doc, activeResultRef.current);
    // Typography changes are handled below without rebuilding the page.
  }, [readerMode, docReady, tab.html, frameLoaded]);

  // Reader mode follows later changes to the theme, face and measure: the
  // page stays as the reader extracted it, and only its look is rewritten.
  useEffect(() => {
    if (!readerMode || docReady !== true) return;
    const doc = iframeRef.current?.contentDocument;
    if (!doc) return;
    setReaderFailed(
      !enterReaderMode(doc, currentReaderTheme(appearance, docFont, docFontFallback, docFontSize, docWidth)),
    );
  }, [
    readerMode,
    docReady,
    tab.html,
    theme,
    appearance,
    docFont,
    docFontFallback,
    docFontSize,
    docWidth,
  ]);

  // The marks of a result follow the reader's chosen style and color in
  // every document, whatever its theme. The page was rendered without those
  // choices, so they are stamped on its root after load and kept in sync.
  useEffect(() => {
    if (docReady !== true) return;
    const doc = iframeRef.current?.contentDocument;
    const root = doc?.documentElement;
    if (!root) return;
    applyMarkStyle(root, markStyle, markColor);
  }, [docReady, frameLoaded, tab.html, tab.format, markStyle, markColor]);

  // A Markdown or EPUB document's body wears the font and size configured
  // for it. The page was rendered and cached without these choices, so they
  // ride in as a style the frame receives after load and follows later
  // changes.
  useEffect(() => {
    if (docReady !== true) return;
    if (tab.format !== "markdown" && tab.format !== "epub") return;
    const doc = iframeRef.current?.contentDocument;
    const head = doc?.head;
    if (!doc || !head) return;
    const id = "lp-doc-font-style";
    let style = doc.getElementById(id);
    if (!style || style.tagName !== "STYLE") {
      style?.remove();
      style = doc.createElement("style");
      style.id = id;
      head.appendChild(style);
    }
    const family = fontFamilyCss(docFont, docFontFallback);
    const size = clampDocFontSize(docFontSize);
    // The size is placed on html, body and the EPUB article so that text
    // inheriting relative sizes follows the reader's choice even when the
    // book's own stylesheet declares an absolute size.
    let css = `
      html { font-size: ${size}px; }
      body { font-size: ${size}px !important; }
      .lp-epub { font-size: ${size}px !important; }
    `;
    if (family) {
      css += `
        body { font-family: ${family}; }
        .lp-epub, .lp-epub * { font-family: ${family} !important; }
        .lp-epub code, .lp-epub code *, .lp-epub pre, .lp-epub pre *,
        .lp-epub kbd, .lp-epub kbd *, .lp-epub samp, .lp-epub samp * {
          font-family: "SF Mono", ui-monospace, Menlo, Consolas, "Liberation Mono", monospace !important;
        }
        .lp-epub math, .lp-epub math * { font-family: math !important; }
      `;
    }
    style.textContent = css;
  }, [docReady, frameLoaded, tab.html, tab.format, docFont, docFontFallback, docFontSize]);

  // A Markdown document's body column is as wide as the reader asked. The
  // page is rendered and cached without that choice, so it rides in as a
  // style the frame receives after load and follows later changes.
  useEffect(() => {
    if (docReady !== true || tab.format !== "markdown") return;
    const doc = iframeRef.current?.contentDocument;
    const head = doc?.head;
    if (!doc || !head) return;
    const id = "lp-doc-width-style";
    let style = doc.getElementById(id);
    if (!style || style.tagName !== "STYLE") {
      style?.remove();
      style = doc.createElement("style");
      style.id = id;
      head.appendChild(style);
    }
    style.textContent = `article { max-width: ${clampDocWidth(docWidth)}px; }`;
  }, [docReady, frameLoaded, tab.html, tab.format, docWidth]);

  useEffect(() => {
    setSel(null);
    setMenu(null);
  }, [zoom]);

  // Reflect the hovered/activated result onto its marks.
  useEffect(() => {
    const doc = iframeRef.current?.contentDocument;
    setActiveMark(doc, activeResult);
  }, [activeResult, tab.html]);

  // Results restored from the last session carry text, not a range: find
  // their text again so hovering a card still highlights the source. The
  // frame is wired as soon as its <base> parses, which may be before the
  // body is in, so keep trying for a moment.
  useEffect(() => {
    if (docReady !== true) return;
    let cancelled = false;
    const timers: number[] = [];
    let attempt = 0;
    const mark = () => {
      if (cancelled) return;
      const doc = iframeRef.current?.contentDocument;
      if (!doc) return;
      const missing = markTextsInDoc(
        doc,
        tab.results
          .filter((r) => r.scope !== "document")
          .map((r) => ({ text: r.sourceText, id: r.id })),
      );
      attempt++;
      if (missing > 0 && attempt < 10) {
        timers.push(window.setTimeout(mark, Math.min(1000, attempt * 120)));
      }
    };
    mark();
    return () => {
      cancelled = true;
      for (const t of timers) window.clearTimeout(t);
    };
  }, [docReady, tab.html, tab.results.length, frameLoaded]);

  // A Markdown document may carry ```dot fences. The sanitized page keeps
  // their source; draw the Graphviz SVG once the frame is wired. The frame
  // can be wired before its body has fully parsed, so keep looking for a
  // moment — rendered fences are skipped, so the extra passes are cheap.
  // The drawing is painted in currentColor, so it follows the reading theme
  // without a filter over it.
  useEffect(() => {
    if (docReady !== true || tab.format !== "markdown" || !tab.html?.includes("data-lp-graphviz")) return;
    let cancelled = false;
    const timers: number[] = [];
    let attempt = 0;
    const draw = () => {
      if (cancelled) return;
      const doc = iframeRef.current?.contentDocument;
      if (!doc) return;
      void renderGraphvizInDocument(doc);
      if (attempt++ < 10) timers.push(window.setTimeout(draw, 150));
    };
    draw();
    return () => {
      cancelled = true;
      for (const t of timers) window.clearTimeout(t);
    };
  }, [docReady, tab.format, tab.html, frameLoaded]);

  // The reader's theme paints the document too. The page is rendered (and
  // cached) without that choice, so the frame receives the appearance, the
  // code set, and — for an Inkstone flavor — the app's surface tokens mapped
  // onto the document's own reading variables. "auto" leaves the page to the
  // system appearance it was written for.
  useEffect(() => {
    if (docReady !== true) return;
    if (tab.format !== "markdown" && tab.format !== "epub") return;
    const doc = iframeRef.current?.contentDocument;
    const root = doc?.documentElement;
    const head = doc?.head;
    if (!doc || !root || !head) return;

    const appRoot = document.documentElement;
    const markdown = tab.format === "markdown";
    root.dataset.theme = appearance;
    if (theme === "auto") delete root.dataset.flavor;
    else root.dataset.flavor = theme;
    if (markdown) root.dataset.codeTheme = codeTheme;

    const id = "lp-doc-theme-style";
    let style = doc.getElementById(id);
    if (theme === "auto") {
      style?.remove();
      return;
    }
    if (!style || style.tagName !== "STYLE") {
      style?.remove();
      style = doc.createElement("style");
      style.id = id;
      head.appendChild(style);
    }

    const app = getComputedStyle(appRoot);
    const pick = (name: string) => app.getPropertyValue(name).trim();
    const rules = [
      `:root[data-flavor] {`,
      `  color-scheme: ${appearance};`,
      `  --lp-accent: ${pick("--accent")};`,
    ];
    if (markdown) {
      rules.push(
        `  --md-bg: ${pick("--background")};`,
        `  --md-fg: ${pick("--foreground")};`,
        `  --md-muted: ${pick("--text-secondary")};`,
        `  --md-border: ${pick("--border")};`,
        `  --md-code-bg: ${pick("--surface-raised")};`,
        `  --md-link: ${pick("--accent")};`,
      );
      // The "soft" code set becomes the flavor's syntax colors; okaidia and
      // github stay explicit reader choices.
      if (codeTheme === "soft") {
        for (const token of CODE_TOKENS) {
          rules.push(`  --lp-code-${token}: ${pick(`--doc-code-${token}`)};`);
        }
      }
    }
    rules.push("}");
    if (markdown) {
      // Diagrams are colored when they are drawn (Pele's CSS variables,
      // Graphviz's render options), so the flavor only has to tint the
      // selection here.
      rules.push(`:root[data-flavor] ::selection { background: ${pick("--accent-subtle")}; }`);
    } else {
      rules.push(
        `html[data-flavor] { background: ${pick("--background")}; }`,
        `html[data-flavor] body { background: ${pick("--background")}; color: ${pick("--foreground")}; }`,
      );
    }
    style.textContent = rules.join("\n");
  }, [docReady, frameLoaded, tab.html, tab.format, theme, appearance, codeTheme]);

  // Highlight once the page has fully loaded: a document wired before its
  // body finished parsing would miss the blocks still to come.
  useEffect(() => {
    if (docReady !== true || frameLoaded === 0 || tab.format !== "markdown") return;
    const doc = iframeRef.current?.contentDocument;
    if (doc) highlightCodeBlocks(doc);
  }, [docReady, frameLoaded, tab.format, tab.html]);

  useEffect(() => {
    if (scrollTo) {
      const doc = iframeRef.current?.contentDocument;
      scrollMarkToView(doc, scrollTo.id);
    }
  }, [scrollTo]);

  useEffect(() => {
    if (!toTop) return;
    iframeRef.current?.contentWindow?.scrollTo({ top: 0, behavior: "smooth" });
  }, [toTop]);

  useEffect(() => {
    if (removedResult) unwrapMarks(iframeRef.current?.contentDocument, removedResult.id);
  }, [removedResult]);

  useEffect(() => {
    if (clearedResults) unwrapAllMarks(iframeRef.current?.contentDocument);
  }, [clearedResults]);

  const act = (kind: "translate" | "ask" | "note", prompt?: string) => {
    const doc = iframeRef.current?.contentDocument;
    diag("act", { kind, hasSel: !!sel, hasDoc: !!doc });
    if (!sel || !doc) {
      console.info("[lamplight] act skipped:", kind, { hasSel: !!sel, hasDoc: !!doc });
      return;
    }
    console.info("[lamplight] act:", kind, JSON.stringify(sel.text.slice(0, 60)));
    onAction(kind, sel.text, doc, sel.range, prompt);
    setSel(null);
  };

  const runDocAction = (kind: "translate" | "ask", prompt?: string) => {
    const doc = iframeRef.current?.contentDocument;
    const text = documentText(doc);
    // Answers need the words; only a translation has a structure to keep,
    // with the body's pictures at their markers.
    const bodyMarkup = kind === "translate" ? documentMarkup(doc) : { markup: "", images: [] };
    setMenu(null);
    if (text) {
      onDocumentAction(
        kind,
        text,
        prompt,
        bodyMarkup.markup || undefined,
        bodyMarkup.images.length ? bodyMarkup.images : undefined,
      );
    }
  };

  return (
    <div className={styles.docShell}>
      <div ref={paneRef} className={styles.docPane}>
        {tab.loading ? (
          <div className={styles.docLoading}>
            <Skeleton label="正在加载页面" lines={6} />
          </div>
        ) : tab.loadError ? (
          <div className={styles.docError}>
            <p className={styles.docErrorTitle}>无法加载页面</p>
            <p className={styles.docErrorText}>{tab.loadError}</p>
            <button type="button" className={styles.docRetry} onClick={onReload}>
              重试
            </button>
          </div>
        ) : tab.html ? (
          <iframe
            ref={iframeRef}
            className={styles.docFrame}
            title={tab.title || tab.url}
            srcDoc={tab.html}
            sandbox="allow-scripts allow-same-origin"
          />
        ) : null}
        {docReady === false && !tab.loading && (
          <p className={styles.paneBanner}>无法访问页面内容，请右键 → Inspect Element 查看控制台日志并反馈</p>
        )}
        {tab.renderError && !tab.loading && !tab.loadError && (
          <div className={styles.renderBanner} role="status">
            <span>{tab.renderError}</span>
            <span className={styles.renderBannerActions}>
              <button type="button" className={styles.renderBannerAction} onClick={onReload}>
                重新渲染
              </button>
              <button
                type="button"
                className={styles.renderBannerAction}
                onClick={() => onOpenLocation(tab.url)}
              >
                在浏览器中打开
              </button>
            </span>
          </div>
        )}
        {bodyEmpty && docReady && !tab.loading && !tab.loadError && !tab.renderError && (
          <p className={styles.paneBanner} role="status">
            页面没有可见正文：该站点可能依赖 JavaScript 渲染，抓取后仍为空。可复制链接到浏览器中打开。
          </p>
        )}
        {readerMode && readerFailed && !tab.loading && !tab.loadError && (
          <p className={styles.paneBanner} role="status">
            未能识别页面正文，已保留原页面。可以关闭阅读模式继续阅读。
          </p>
        )}
        {menu && docReady === true && (
          <DocMenu
            x={menu.x}
            y={menu.y}
            onTranslate={() => runDocAction("translate")}
            onAsk={(question) => runDocAction("ask", question)}
            onClose={() => setMenu(null)}
          />
        )}
        {sel && (
          <SelectionToolbar
            sel={sel}
            paneWidth={paneRef.current?.clientWidth ?? 600}
            onTranslate={() => act("translate")}
            onAsk={(prompt) => act("ask", prompt)}
            onNote={(note) => act("note", note)}
            onClose={() => setSel(null)}
          />
        )}
      </div>
      <DocToc entries={toc} onSelect={jumpToHeading} closeSignal={tocDismiss} />
    </div>
  );
});

/** The kind of document a tab shows. */
export type TabKind = "start" | "html" | "pdf";

/** One follow-up exchange appended to a result. */
export interface ResultTurn {
  prompt: string;
  content: string;
  status: "streaming" | "done" | "error" | "stopped";
  error?: string;
  /** Shown when the context budget trimmed this turn's input. */
  contextNote?: string;
}

/** One picture the document body shows, kept at the marker a whole-body
 *  translation carries, so the result can show the picture at that place. */
export interface DocImage {
  /** "img" is a picture file; "svg" is a drawing kept as its source. */
  kind: "img" | "svg";
  /** "img": the src as the document wrote it; "svg": the drawing's
   *  snapshot, which paints the same away from the page it came from. */
  src: string;
  /** The URL an "img" src resolves against: the document's base. A local
   *  document is served anew each launch, so the result resolves the src
   *  again against the base it is read with rather than freezing a URL. */
  base?: string;
  /** The picture's alt text, when it says something. */
  alt?: string;
}

/** One LLM result, streaming or finished. Follow-up exchanges live inside
 *  the result they belong to rather than becoming cards of their own. */
export interface ResultItem {
  id: number;
  /** "note" is a remark the reader wrote; it never calls the model. */
  kind: "translate" | "ask" | "note";
  /** Older sessions grouped follow-up cards by this id; loading migrates
   *  them into `turns`. New results do not set it. */
  sessionId?: number;
  sourceText: string;
  /** The source's Markdown structure, sent to the model so a translation
   *  can keep its paragraphs, headings and emphasis. The card still shows
   *  `sourceText` and marks the plain selection in the document. */
  sourceMarkup?: string;
  /** The paragraph the selection sat in, sent as context to the model.
   *  It is never shown in the card, which keeps `sourceText` alone. */
  contextText?: string;
  /** The pictures the body shows at the markers `sourceMarkup` carries,
   *  in marker order: marker N draws `images[N - 1]`. */
  images?: DocImage[];
  prompt?: string;
  content: string;
  status: "streaming" | "done" | "error" | "stopped";
  error?: string;
  /** Shown when the context budget trimmed this card's input. */
  contextNote?: string;
  /** Follow-up questions and answers, oldest first. */
  turns?: ResultTurn[];
  /** "document" when this result covers the page's main body rather than a
   *  selection; such results have no mark in the document. */
  scope?: "selection" | "document";
}

/** A document load's stage, for the thin progress bar at the top of the
 *  reading pane: fetching the source, letting a script-built page render in
 *  a hidden window, cleaning or converting the document, rendering it in
 *  the reader, and finishing. "done" lingers briefly so the bar can fill
 *  and fade, then renders nothing. */
export type LoadStage = "fetch" | "prepare" | "clean" | "render" | "done";

/** A PDF opened in a tab. */
export interface PdfDoc {
  path: string;
  name: string;
  /** Loopback URL the PDF is served from, so pdf.js fetches it lazily and
   *  the document never crosses the Go/JS bridge as one large string. */
  url: string;
}

/** One reader tab. */
export interface Tab {
  id: number;
  kind: TabKind;
  title: string;
  /** "markdown" when the tab shows a rendered Markdown document, "epub"
   *  when it shows a joined EPUB book; the pane is the HTML reader either
   *  way. Undefined means HTML. */
  format?: "html" | "markdown" | "epub";
  /** The reader renamed the tab: loading the same document again must keep
   *  the chosen name instead of taking the document's own title. */
  titleLocked?: boolean;
  /** HTML tabs: the address shown in the address bar. */
  url: string;
  loading: boolean;
  /** The stage the top loading bar shows; undefined while nothing loads. */
  loadStage?: LoadStage;
  loadError: string;
  /** Why a script-rendered page fell back to its fetched shell; "" when none. */
  renderError: string;
  /** Sanitized HTML for the iframe srcdoc, with the base URL injected. */
  html: string;
  htmlBase: string;
  pdf?: PdfDoc;
  results: ResultItem[];
  /** Whether an HTML page is shown in reader mode, with its main body in
   *  the app's own typography. Markdown, EPUB and PDF tabs ignore it. */
  reader: boolean;
  /** Whether the split view shows the results column. */
  split: boolean;
  /** Results column width in px. */
  splitWidth: number;
  /** Document zoom, 1 = 100%. */
  zoom: number;
  /** The document was released while the tab sat in the background; it
   *  reloads when the reader comes back. Never persisted. */
  dormant?: boolean;
}

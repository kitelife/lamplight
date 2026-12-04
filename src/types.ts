/** The kind of document a tab shows. */
export type TabKind = "start" | "html" | "pdf";

/** One follow-up exchange appended to a result. */
export interface ResultTurn {
  prompt: string;
  content: string;
  status: "streaming" | "done" | "error";
  error?: string;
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
  prompt?: string;
  content: string;
  status: "streaming" | "done" | "error";
  error?: string;
  /** Follow-up questions and answers, oldest first. */
  turns?: ResultTurn[];
  /** "document" when this result covers the page's main body rather than a
   *  selection; such results have no mark in the document. */
  scope?: "selection" | "document";
}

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
  loadError: string;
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
}

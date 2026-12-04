import { diag } from "@/diag";
import { inertSpace } from "@/html-clean";

/**
 * wrapRange wraps every text node of a live Range in <mark class="lp-mark"
 * data-lp-id> elements, so the source of a result stays visible in the
 * document. Works on any Document: the iframe of an HTML tab or the text
 * layer of a PDF page.
 */
export function wrapRange(doc: Document, range: Range, id: number): boolean {
  const root = range.commonAncestorContainer;
  const walkerRoot =
    root.nodeType === Node.ELEMENT_NODE ? root : root.parentNode;
  if (!walkerRoot) return false;

  const walker = doc.createTreeWalker(walkerRoot, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const t = node as Text;
    if (!t.nodeValue || t.nodeValue.length === 0) continue;
    if (!range.intersectsNode(t)) continue;
    const parent = t.parentElement;
    if (parent && /^(SCRIPT|STYLE|NOSCRIPT|TITLE)$/.test(parent.tagName)) continue;
    // Whitespace between blocks renders nothing, but a mark around it — an
    // inline box with padding — would take a line of its own: the list gaps
    // in a selection would grow into empty lines.
    if (inertSpace(t)) continue;
    texts.push(t);
  }
  if (texts.length === 0) return false;

  for (const t of texts) {
    const len = t.nodeValue?.length ?? 0;
    let start = t === range.startContainer ? range.startOffset : 0;
    let end = t === range.endContainer ? range.endOffset : len;
    if (start < 0) start = 0;
    if (end > len) end = len;
    if (end <= start) continue;

    let target: Text = t;
    if (start > 0) {
      target = t.splitText(start);
      end -= start;
    }
    if (end < (target.nodeValue?.length ?? 0)) target.splitText(end);

    const mark = doc.createElement("mark");
    mark.className = "lp-mark";
    mark.setAttribute("data-lp-id", String(id));
    target.parentNode?.replaceChild(mark, target);
    mark.appendChild(target);
  }
  return true;
}

/**
 * markTextInDoc wraps the one occurrence of text under root (the whole body
 * by default) with the mark of a restored result: the range it was selected
 * with does not survive a reload, but its text usually does. Whitespace runs
 * count as one space, matching how selections are normalized; a match that
 * differs only in whitespace is tried too. An ambiguous text is left
 * unmarked rather than marked in the wrong place.
 */
export function markTextInDoc(doc: Document, text: string, id: number, root?: ParentNode): boolean {
  if (!text) return false;
  const scope = root ?? doc.body ?? doc.documentElement;
  if (!scope) return false;
  if (scope.querySelector(`mark.lp-mark[data-lp-id="${id}"]`)) return true;
  return markTextsInDoc(doc, [{ text, id }], scope) === 0;
}

/** A restored result to mark: the text it was selected from and its id. */
export interface RestoredMark {
  text: string;
  id: number;
}

/** markTextsInDoc marks a whole batch of restored results against one index
 *  of the document, instead of walking the document once per result. It
 *  returns how many entries could not be located, so a caller waiting for a
 *  page to finish loading can retry. */
export function markTextsInDoc(doc: Document, entries: RestoredMark[], root?: ParentNode): number {
  const scope = root ?? doc.body ?? doc.documentElement;
  if (!scope || entries.length === 0) return entries.length;
  let missing = 0;
  const pending: RestoredMark[] = [];
  for (const entry of entries) {
    if (!entry.text) {
      missing++;
      continue;
    }
    if (scope.querySelector(`mark.lp-mark[data-lp-id="${entry.id}"]`)) continue;
    pending.push(entry);
  }
  if (pending.length === 0) return missing;

  const index = indexDocText(doc, scope);
  const spans: MarkSpan[] = [];
  for (const entry of pending) {
    const needle = entry.text.replace(/\s+/g, " ").trim();
    if (!needle) {
      missing++;
      continue;
    }
    const span = findSpan(needle, index);
    if (!span) {
      missing++;
      continue;
    }
    spans.push({ ...span, id: entry.id });
  }
  applySpans(doc, spans);
  return missing;
}

interface CharAt {
  node: Text;
  offset: number;
}

interface TextRun {
  text: string;
  at: CharAt[];
}

interface DocTextIndex {
  collapsed: TextRun;
  tight: TextRun;
}

interface MarkSpan {
  map: CharAt[];
  /** Character index into map. */
  index: number;
  /** Characters to cover. */
  length: number;
  id: number;
}

/** indexDocText snapshots the scope's visible text once, with a character to
 *  node/offset map, in both the whitespace-collapsed and the whitespace-free
 *  form the matcher compares against. */
function indexDocText(doc: Document, scope: ParentNode): DocTextIndex {
  const walker = doc.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  const raw: string[] = [];
  const at: CharAt[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n as Text;
    const parent = t.parentElement;
    if (!parent || /^(SCRIPT|STYLE|NOSCRIPT|TITLE)$/.test(parent.tagName)) continue;
    const value = t.nodeValue ?? "";
    for (let i = 0; i < value.length; i++) {
      raw.push(value[i]!);
      at.push({ node: t, offset: i });
    }
  }
  return { collapsed: collapse(raw, at), tight: stripSpace(raw, at) };
}

/** findSpan locates a normalized needle exactly, then ignoring whitespace. */
function findSpan(needle: string, index: DocTextIndex): Omit<MarkSpan, "id"> | null {
  const exact = uniqueIndex(index.collapsed.text, needle);
  if (exact >= 0) return { map: index.collapsed.at, index: exact, length: needle.length };
  const tight = needle.replace(/ /g, "");
  const loose = uniqueIndex(index.tight.text, tight);
  if (loose >= 0) return { map: index.tight.at, index: loose, length: tight.length };
  return null;
}

/** applySpans wraps every span, later spans first so a split made for one
 *  mark never invalidates the node offsets of a span before it. */
function applySpans(doc: Document, spans: MarkSpan[]): void {
  spans.sort((a, b) => {
    const na = a.map[a.index]!.node;
    const nb = b.map[b.index]!.node;
    if (na === nb) return b.index - a.index;
    return na.compareDocumentPosition(nb) & Node.DOCUMENT_POSITION_FOLLOWING ? 1 : -1;
  });
  for (const span of spans) markAt(doc, span.map, span.index, span.length, span.id);
}

/** collapse collapses whitespace runs to one space, keeping a character map. */
function collapse(
  raw: string[],
  at: { node: Text; offset: number }[],
): { text: string; at: { node: Text; offset: number }[] } {
  const text: string[] = [];
  const map: { node: Text; offset: number }[] = [];
  let space = true; // drops leading whitespace
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (/\s/.test(ch)) {
      if (!space) {
        text.push(" ");
        map.push(at[i]!);
        space = true;
      }
      continue;
    }
    text.push(ch);
    map.push(at[i]!);
    space = false;
  }
  if (text[text.length - 1] === " ") {
    text.pop();
    map.pop();
  }
  return { text: text.join(""), at: map };
}

/** stripSpace removes whitespace, keeping a character map. */
function stripSpace(
  raw: string[],
  at: { node: Text; offset: number }[],
): { text: string; at: { node: Text; offset: number }[] } {
  const text: string[] = [];
  const map: { node: Text; offset: number }[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (/\s/.test(raw[i]!)) continue;
    text.push(raw[i]!);
    map.push(at[i]!);
  }
  return { text: text.join(""), at: map };
}

/** uniqueIndex returns where needle sits in hay, or -1 when absent or
 *  ambiguous. */
function uniqueIndex(hay: string, needle: string): number {
  if (!needle) return -1;
  const first = hay.indexOf(needle);
  if (first < 0) return -1;
  return hay.indexOf(needle, first + 1) >= 0 ? -1 : first;
}

/** markAt wraps the needle.length characters of map starting at index. */
function markAt(
  doc: Document,
  map: { node: Text; offset: number }[],
  index: number,
  length: number,
  id: number,
): boolean {
  const from = map[index];
  const to = map[index + length - 1];
  if (!from || !to) return false;
  const range = doc.createRange();
  range.setStart(from.node, from.offset);
  range.setEnd(to.node, to.offset + 1);
  return wrapRange(doc, range, id);
}

/** A selection the user just made, with its position in the pane's coords. */
export interface SelectionAt {
  text: string;
  /** Left edge of the selection, relative to the pane. */
  x: number;
  /** Bottom edge of the selection, relative to the pane. */
  y: number;
  range: Range;
}

/**
 * readSelection reads the selection of a window (the app's or an iframe's),
 * returning its text, its position relative to a pane element, and a clone of
 * its range for later wrapping.
 */
export function readSelection(
  win: Window,
  pane: HTMLElement,
  iframe?: HTMLIFrameElement | null,
): SelectionAt | null {
  const sel = win.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
    diag("sel-reject", { reason: "no selection" });
    return null;
  }
  const text = sel.toString().replace(/\s+/g, " ").trim();
  if (!text || text.length > 10000) {
    diag("sel-reject", { reason: text ? "too long" : "empty" });
    return null;
  }
  // A programmatic selection in an engine that has not laid the document
  // out (a hidden window) reports a zero rect; keep it and let the caller
  // position the toolbar at a fallback spot.
  const rect = sel.getRangeAt(0).getBoundingClientRect();
  const hasRect = rect.width !== 0 || rect.height !== 0;

  let left = rect.left;
  let top = rect.top;
  if (iframe && hasRect) {
    const iframeRect = iframe.getBoundingClientRect();
    left += iframeRect.left;
    top += iframeRect.top;
  }
  const paneRect = pane.getBoundingClientRect();
  // Absolute elements inside a scrollable pane are positioned in the pane's
  // content space, so add how far it is scrolled.
  diag("sel", { len: text.length, hasRect });
  return {
    text,
    x: hasRect ? left - paneRect.left + pane.scrollLeft : pane.clientWidth / 2,
    y: hasRect ? top - paneRect.top + rect.height + pane.scrollTop : pane.clientHeight / 2,
    range: sel.getRangeAt(0).cloneRange(),
  };
}

/** clearMarks removes the lp-active class from every mark of a document. */
export function setActiveMark(doc: Document | null | undefined, id: number | null) {
  if (!doc) return;
  doc.querySelectorAll("mark.lp-mark.lp-active").forEach((el) => el.classList.remove("lp-active"));
  if (id != null) {
    doc.querySelectorAll(`mark.lp-mark[data-lp-id="${id}"]`).forEach((el) => el.classList.add("lp-active"));
  }
}

/** scrollMarkToView scrolls the first mark of a result into view. */
export function scrollMarkToView(doc: Document | null | undefined, id: number) {
  if (!doc) return;
  const el = doc.querySelector(`mark.lp-mark[data-lp-id="${id}"]`);
  if (el) {
    (el as HTMLElement).scrollIntoView({ behavior: "smooth", block: "center" });
    const win = doc.defaultView;
    win?.getSelection()?.removeAllRanges();
  }
}

/** unwrapMarks dissolves the marks of one result back into plain text. */
export function unwrapMarks(doc: Document | null | undefined, id: number) {
  if (!doc) return;
  doc.querySelectorAll(`mark.lp-mark[data-lp-id="${id}"]`).forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parent.normalize();
  });
}

/** unwrapAllMarks dissolves every mark of the document. */
export function unwrapAllMarks(doc: Document | null | undefined) {
  if (!doc) return;
  doc.querySelectorAll("mark.lp-mark").forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parent.normalize();
  });
}

/**
 * The paragraph a selection sits in. It is sent along with a translate or ask
 * request as context, so pronouns and ambiguous words resolve, while the
 * reading assistant still shows only the selected text.
 */

/** How much surrounding text a request carries. */
const MAX_CONTEXT = 4000;

/** Tags that begin a paragraph or an equivalent block of prose. */
const PARAGRAPH_TAGS = new Set([
  "P", "LI", "DT", "DD", "BLOCKQUOTE", "PRE", "FIGCAPTION",
  "TD", "TH", "H1", "H2", "H3", "H4", "H5", "H6",
]);

/** The paragraph around a selection, or "" when it adds nothing. */
export function paragraphAround(range: Range, selected: string): string {
  const doc = range.startContainer.ownerDocument;
  const start = elementOf(range.startContainer);
  if (!doc || !start) return "";

  // A PDF's text layer has no paragraphs in its markup: its lines are
  // absolutely positioned spans, so they are grouped here instead.
  const page = start.closest("[data-lp-pdf-page]");
  if (page) return usableText(pdfParagraph(page, range), selected);

  for (let el: Element | null = start; el && el !== doc.body && el !== doc.documentElement; el = el.parentElement) {
    if (!isBlock(el)) continue;
    return usableText(blockParagraph(el, selected), selected);
  }
  return "";
}

/** elementOf returns the element holding a node. */
function elementOf(node: Node): Element | null {
  return node.nodeType === Node.ELEMENT_NODE
    ? (node as Element)
    : node.parentElement;
}

/** usableText cleans a candidate paragraph and drops it when it is empty or
 *  no more than the selection itself. */
function usableText(text: string, selected: string): string {
  const clean = cleanText(text);
  if (!clean) return "";
  if (collapse(clean) === collapse(selected)) return "";
  return clean.length > MAX_CONTEXT ? windowAround(clean, selected) : clean;
}

/** windowAround keeps the part of a long paragraph near the selection, so a
 *  cap never leaves the context talking about something else. */
function windowAround(text: string, selected: string): string {
  const needle = collapse(selected);
  const at = text.indexOf(needle);
  if (at < 0) return text.slice(0, MAX_CONTEXT).trim();
  const before = Math.max(0, Math.floor((MAX_CONTEXT - needle.length) / 2));
  let start = Math.max(0, at - before);
  const end = Math.min(text.length, start + MAX_CONTEXT);
  start = Math.max(0, end - MAX_CONTEXT);
  return text.slice(start, end).trim();
}

/** blockParagraph returns the text of one block, narrowed to the paragraphs
 *  the selection overlaps when the block is a large container. */
function blockParagraph(block: Element, selected: string): string {
  const raw = rawText(block);
  if (raw.length <= MAX_CONTEXT) return raw;

  const parts = raw.split(/\n+/).map(cleanText).filter(Boolean);
  const needle = collapse(selected);
  const hit = parts.filter((part) => {
    const p = collapse(part);
    return p.length > 0 && (needle.includes(p) || p.includes(needle));
  });
  // A large block is usually a column of paragraphs; keep the ones the
  // selection touches rather than the whole column.
  return hit.length > 0 ? hit.join(" ") : "";
}

/** isBlock reports whether an element lays its content out as a block. */
function isBlock(el: Element): boolean {
  if (PARAGRAPH_TAGS.has(el.tagName)) return true;
  const display = el.ownerDocument.defaultView?.getComputedStyle(el).display ?? "";
  return /^(block|list-item|table-cell|table-caption|flow-root)$/.test(display);
}

/** rawText is an element's rendered text, with line breaks for blocks. */
function rawText(el: Element): string {
  const html = el as HTMLElement;
  return (html.innerText || el.textContent || "")
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ");
}

/** cleanText folds whitespace, including the line breaks a block adds. */
function cleanText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** collapse folds whitespace for comparison. */
function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** One visible run of text in a PDF's text layer. */
interface PdfItem {
  node: Text;
  text: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
  height: number;
}

/** One line of a PDF page: text items sharing a baseline. */
interface PdfLine {
  items: PdfItem[];
  top: number;
  bottom: number;
  left: number;
  height: number;
}

/** pdfParagraph reconstructs the paragraph around a selection in a PDF's
 *  absolutely positioned text layer: items are grouped into lines, and
 *  neighboring lines of the same column into a paragraph. */
function pdfParagraph(page: Element, range: Range): string {
  const win = page.ownerDocument.defaultView;
  if (!win) return rawText(page);

  const items: PdfItem[] = [];
  const walker = page.ownerDocument.createTreeWalker(page, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const node = n as Text;
    const value = node.nodeValue ?? "";
    if (!value.trim()) continue;
    const parent = node.parentElement;
    if (parent && /^(SCRIPT|STYLE|NOSCRIPT|TITLE)$/.test(parent.tagName)) continue;
    const r = rangeRect(page.ownerDocument, node);
    if (!r || (r.width === 0 && r.height === 0)) continue;
    items.push({
      node,
      text: value,
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
      height: r.height,
    });
  }
  if (items.length === 0) return rawText(page);

  const lines = groupLines(items);
  const start = range.startContainer;
  const at = lines.findIndex((line) =>
    line.items.some(
      (item) =>
        item.node === start ||
        (start.nodeType === Node.ELEMENT_NODE && (start as Element).contains(item.node)),
    ),
  );
  if (at < 0) return rawText(page);

  let first = at;
  let last = at;
  const baseline = lines[at]!;
  while (first > 0 && isSameParagraph(lines[first - 1]!, lines[first]!)) first--;
  while (last + 1 < lines.length && isSameParagraph(lines[last]!, lines[last + 1]!)) last++;

  const parts: string[] = [];
  for (let i = first; i <= last; i++) parts.push(lineText(lines[i]!));
  const text = parts.join(" ");
  return text || lineText(baseline);
}

/** rangeRect is the viewport rect of one text node. */
function rangeRect(doc: Document, node: Text): DOMRect | null {
  try {
    const r = doc.createRange();
    r.selectNodeContents(node);
    const rect = r.getBoundingClientRect();
    r.detach?.();
    return rect;
  } catch {
    return null;
  }
}

/** groupLines sorts PDF text items into lines, splitting lines that sit in
 *  separate columns on the same baseline. */
function groupLines(items: PdfItem[]): PdfLine[] {
  const sorted = [...items].sort((a, b) => a.top - b.top || a.left - b.left);
  const lines: PdfLine[] = [];
  for (const item of sorted) {
    const last = lines[lines.length - 1];
    const tolerance = Math.max(2, Math.min(item.height, last?.height ?? item.height) * 0.5);
    if (last && Math.abs(item.top - last.top) <= tolerance) {
      last.items.push(item);
    } else {
      lines.push({ items: [item], top: item.top, bottom: item.bottom, left: item.left, height: item.height });
    }
  }
  // A line may hold runs from two columns; split it at a wide horizontal gap.
  const runs: PdfLine[] = [];
  for (const line of lines) {
    line.items.sort((a, b) => a.left - b.left);
    let current: PdfItem[] = [];
    let prev: PdfItem | null = null;
    for (const item of line.items) {
      const gap = prev ? item.left - prev.right : 0;
      if (prev && gap > Math.max(8, prev.height * 2)) {
        runs.push(pdfLine(current));
        current = [];
      }
      current.push(item);
      prev = item;
    }
    if (current.length > 0) runs.push(pdfLine(current));
  }
  return runs.sort((a, b) => a.top - b.top || a.left - b.left);
}

/** pdfLine summarizes the items of one run. */
function pdfLine(items: PdfItem[]): PdfLine {
  const top = Math.min(...items.map((i) => i.top));
  const bottom = Math.max(...items.map((i) => i.bottom));
  const left = Math.min(...items.map((i) => i.left));
  const height = Math.max(...items.map((i) => i.height));
  return { items, top, bottom, left, height };
}

/** isSameParagraph reports whether a line continues the paragraph of the
 *  line before it: a modest vertical gap, in the same column. */
function isSameParagraph(prev: PdfLine, line: PdfLine): boolean {
  const gap = line.top - prev.bottom;
  const size = Math.max(prev.height, line.height, 1);
  if (gap < -size * 0.5 || gap > size * 1.8) return false;
  return Math.abs(line.left - prev.left) <= size * 2.5;
}

/** lineText joins the items of a PDF line, adding the spaces the text layer
 *  leaves implicit between positioned runs. */
function lineText(line: PdfLine): string {
  let out = "";
  let prev: PdfItem | null = null;
  for (const item of line.items) {
    const text = item.text;
    if (!out) {
      out = text;
    } else {
      const gap = item.left - (prev?.right ?? item.left);
      const needSpace = gap > Math.max(1, item.height * 0.15) && !/\s$/.test(out) && !/^\s/.test(text);
      out += (needSpace ? " " : "") + text;
    }
    prev = item;
  }
  return cleanText(out);
}

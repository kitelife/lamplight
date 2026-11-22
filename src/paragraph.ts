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
  // absolutely positioned spans, so they are grouped here instead. The
  // context covers the whole selection, not just the paragraph it starts in.
  const page = start.closest("[data-lp-pdf-page]");
  if (page) return usableText(pdfParagraphsAround(range).join("\n\n"), selected);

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
  text: string;
  /** The part of text the selection covers; empty when it covers none. */
  selectedText: string;
  selected: boolean;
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

/** pdfPagesInRange lists the PDF pages a selection touches, in reading order. */
function pdfPagesInRange(range: Range): Element[] {
  const doc = range.startContainer.ownerDocument;
  if (!doc) return [];
  return Array.from(doc.querySelectorAll("[data-lp-pdf-page]")).filter((page) =>
    range.intersectsNode(page),
  );
}

/** selectedTextOf is the part of a text node a range covers. */
function selectedTextOf(node: Text, range: Range): string {
  const value = node.nodeValue ?? "";
  const start = node === range.startContainer ? Math.min(range.startOffset, value.length) : 0;
  const end =
    node === range.endContainer
      ? Math.max(start, Math.min(range.endOffset, value.length))
      : value.length;
  return value.slice(start, end);
}

/** pdfPageLines reads a PDF page's text layer into lines: items are grouped
 *  into lines, and each item records the part a range covers, if any. */
function pdfPageLines(page: Element, range?: Range): PdfLine[] {
  const doc = page.ownerDocument;
  const items: PdfItem[] = [];
  const walker = doc.createTreeWalker(page, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const node = n as Text;
    const value = node.nodeValue ?? "";
    if (!value.trim()) continue;
    const parent = node.parentElement;
    if (parent && /^(SCRIPT|STYLE|NOSCRIPT|TITLE)$/.test(parent.tagName)) continue;
    const r = rangeRect(doc, node);
    if (!r || (r.width === 0 && r.height === 0)) continue;
    const selectedText = !range
      ? value
      : range.intersectsNode(node)
        ? selectedTextOf(node, range)
        : "";
    items.push({
      text: value,
      selectedText,
      selected: selectedText.trim() !== "",
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
      height: r.height,
    });
  }
  return items.length ? groupLines(items) : [];
}

/**
 * pdfSelectionParagraphs rebuilds the paragraphs a selection covers in PDF
 * text layers. The layer has no paragraph markup, so the selected lines are
 * grouped by their vertical gaps; each paragraph is one string.
 */
export function pdfSelectionParagraphs(range: Range): string[] {
  const paragraphs: string[] = [];
  for (const page of pdfPagesInRange(range)) {
    let current: string[] = [];
    let prev: PdfLine | null = null;
    for (const line of pdfPageLines(page, range)) {
      if (!line.items.some((item) => item.selected)) continue;
      const text = lineText(line, true);
      if (!text) continue;
      if (prev && !isSameParagraph(prev, line)) {
        if (current.length) paragraphs.push(current.join(" "));
        current = [];
      }
      current.push(text);
      prev = line;
    }
    if (current.length) paragraphs.push(current.join(" "));
  }
  return paragraphs;
}

/**
 * pdfParagraphsAround returns the paragraphs a selection touches, widened to
 * the whole first and last paragraph: the context a request carries.
 */
export function pdfParagraphsAround(range: Range): string[] {
  const pages = pdfPagesInRange(range);
  const paragraphs: string[] = [];
  for (let p = 0; p < pages.length; p++) {
    const lines = pdfPageLines(pages[p]!, range);
    const firstSelected = lines.findIndex((line) => line.items.some((item) => item.selected));
    if (firstSelected < 0) continue;
    let lastSelected = firstSelected;
    for (let i = lines.length - 1; i > firstSelected; i--) {
      if (lines[i]!.items.some((item) => item.selected)) {
        lastSelected = i;
        break;
      }
    }
    // The selection is contiguous, so only its first and last page can cut
    // a paragraph; a middle page is covered whole and needs no widening.
    let first = firstSelected;
    let last = lastSelected;
    if (p === 0) {
      while (first > 0 && isSameParagraph(lines[first - 1]!, lines[first]!)) first--;
    }
    if (p === pages.length - 1) {
      while (last + 1 < lines.length && isSameParagraph(lines[last]!, lines[last + 1]!)) last++;
    }
    let current: string[] = [];
    for (let i = first; i <= last; i++) {
      const line = lines[i]!;
      const text = lineText(line);
      if (!text) continue;
      if (i > first && !isSameParagraph(lines[i - 1]!, line)) {
        if (current.length) paragraphs.push(current.join(" "));
        current = [];
      }
      current.push(text);
    }
    if (current.length) paragraphs.push(current.join(" "));
  }
  return paragraphs;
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
 *  leaves implicit between positioned runs. With selectedOnly it keeps just
 *  the part of each item the selection covers. */
function lineText(line: PdfLine, selectedOnly = false): string {
  let out = "";
  let prev: PdfItem | null = null;
  for (const item of line.items) {
    if (selectedOnly && !item.selected) continue;
    const text = selectedOnly ? item.selectedText : item.text;
    if (!text) continue;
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

/**
 * The semantic structure of a selection or a whole document, as Markdown.
 *
 * Translation sends this markup instead of plain text so the model can keep
 * paragraphs, headings, emphasis, lists, quotes, code and links, and the
 * result card renders it back with the same reading styles. A PDF's text
 * layer has no semantic markup, so its paragraphs are rebuilt from the
 * geometry of the selected lines.
 *
 * A whole-body translation also keeps the body's pictures: each becomes a
 * %%LP-IMG-n%% marker at its place in the markup, and the picture itself
 * rides along, so the model can carry the marker into its translation and
 * the result card draws the picture where the marker lands.
 *
 * The converter is deliberately small: it knows the block and inline tags a
 * reader meets in articles, Markdown, EPUB and rendered formulas, and falls
 * back to unwrapped text for anything else. It never mutates the live DOM.
 */
import { DOC_TEXT_LIMIT } from "@/doc-text";
import { pdfSelectionParagraphs } from "@/paragraph";
import { snapshotSvg } from "@/svg-embed";
import type { DocImage } from "@/types";

/** How much Markdown a selection may send. */
const SELECTION_LIMIT = 20000;

/** Elements that carry no translatable content, or whose rendered form must
 *  not be mistaken for text (a drawing, a widget, a hidden menu). */
const SKIP_TAGS = new Set([
  "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "FRAME", "FRAMESET",
  "OBJECT", "EMBED", "SVG", "CANVAS", "VIDEO", "AUDIO", "FORM", "INPUT",
  "SELECT", "TEXTAREA", "BUTTON", "IMG",
]);

/** Tags laid out as blocks. */
const BLOCK_TAGS = new Set([
  "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "CAPTION", "DD", "DETAILS",
  "DIALOG", "DIV", "DL", "DT", "FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER",
  "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HGROUP", "HR", "LI", "MAIN",
  "NAV", "OL", "P", "PRE", "SECTION", "SUMMARY", "TABLE", "TBODY", "TD",
  "TFOOT", "TH", "THEAD", "TR", "UL",
]);

/** Block containers worth keeping whole when a selection covers them. */
const CONTAINER_TAGS = new Set([
  "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DETAILS", "DIALOG", "DIV",
  "DL", "FIELDSET", "FIGURE", "FOOTER", "HEADER", "HGROUP", "MAIN", "NAV",
  "OL", "SECTION", "TABLE", "TBODY", "TFOOT", "THEAD", "UL",
]);

/** Blocks that are their own reading unit even when they hold inline markup. */
const LEAF_TAGS = new Set([
  "CAPTION", "DD", "DT", "FIGCAPTION", "H1", "H2", "H3", "H4", "H5", "H6",
  "HR", "LI", "P", "PRE", "SUMMARY", "TD", "TH", "TR",
]);

/** Tags whose presence means the markup carries more than plain text. A
 *  bare paragraph or div is not one: those lines read the same either way. */
const SEMANTIC_TAGS = new Set([
  "A", "B", "BLOCKQUOTE", "CODE", "DEL", "DL", "EM", "H1", "H2", "H3", "H4",
  "H5", "H6", "HR", "I", "LI", "OL", "PRE", "S", "STRIKE", "STRONG", "TABLE",
  "TD", "TH", "TR", "U", "UL",
]);

/** The heading level a tag names, or 0. */
function headingLevel(tag: string): number {
  return tag.length === 2 && tag[0] === "H" ? Number(tag[1]) || 0 : 0;
}

/** The element holding a node. */
function elementOf(node: Node): Element | null {
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

/** isBlock reports whether an element lays its content out as a block. */
function isBlock(el: Element): boolean {
  return BLOCK_TAGS.has(el.tagName) || el.classList.contains("katex-display");
}

/** isSkipped reports whether an element leaves no translatable text. */
function isSkipped(el: Element): boolean {
  return SKIP_TAGS.has(el.tagName) || el.classList.contains("lpMermaid");
}

/** isHidden reads the hiding attributes a clone still has, and — while the
 *  element is still in its document — what its stylesheet says. A cloned
 *  selection therefore falls back to the attributes alone. */
function isHidden(el: Element): boolean {
  if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") return true;
  const inline = (el as HTMLElement).style;
  if (inline && (inline.display === "none" || inline.visibility === "hidden")) return true;
  if (!el.isConnected) return false;
  try {
    const style = el.ownerDocument.defaultView?.getComputedStyle(el);
    return !!style && (style.display === "none" || style.visibility === "hidden");
  } catch {
    return false;
  }
}

/** textOf is an element's rendered text, used only to choose a root. */
function textOf(el: Element): string {
  return ((el as HTMLElement).innerText || el.textContent || "").trim();
}

// ---- Inline Markdown ----

/** escapeText keeps literal prose from turning into Markdown of its own. */
function escapeText(value: string): string {
  return value
    .replace(/\u00a0/g, " ")
    .replace(/([\\`*_[\]<>])/g, "\\$1")
    // A line that starts like a block would become one when rendered.
    .replace(/^([ \t]*)([#>+-]|\d+\.)(?=[ \t])/gm, "$1\\$2");
}

/** inlineCode wraps text in enough backticks to survive its own content. */
function inlineCode(text: string): string {
  const t = text.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return "";
  if (!t.includes("`")) return "`" + t + "`";
  const fence = t.includes("``") ? "```" : "``";
  const pad = t.startsWith("`") || t.endsWith("`") ? " " : "";
  return fence + pad + t + pad + fence;
}

/** wrapInline puts an emphasis marker around the text, keeping the spaces
 *  that separated it from its neighbors outside the marker. */
function wrapInline(el: Element, marker: string, ctx: MarkupContext): string {
  const inner = inlineContent(el, ctx);
  const core = inner.trim();
  if (!core) return inner;
  const lead = /^\s/.test(inner) ? " " : "";
  const trail = /\s$/.test(inner) ? " " : "";
  return lead + marker + core + marker + trail;
}

/** linkMarkup keeps the destination a safe absolute URL, or drops the link
 *  and keeps its text when the target cannot be rendered. */
function linkMarkup(a: Element, ctx: MarkupContext): string {
  const text = inlineContent(a, ctx).trim();
  if (!text) return "";
  const raw = (a.getAttribute("href") ?? "").trim();
  if (!raw || raw.startsWith("#")) return text;
  let href = raw;
  try {
    href = new URL(raw, ctx.doc.baseURI).toString();
  } catch {
    return text;
  }
  if (!/^(?:https?:|mailto:)/i.test(href)) return text;
  const dest = href
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)")
    .replace(/\s/g, "%20");
  return `[${text}](${dest})`;
}

/** katexMarkup recovers the formula a rendered KaTeX span came from. The
 *  visible KaTeX markup is a drawn formula, not source text to translate. */
function katexMarkup(el: Element): string {
  const box = el.classList.contains("katex") ? el : el.querySelector(".katex");
  const tex = box?.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
  if (!tex) return "";
  const display =
    el.classList.contains("katex-display") ||
    !!box?.closest(".katex-display");
  return display ? `\n\n$$\n${tex}\n$$\n\n` : `$${tex}$`;
}

/** elTag reads an element's tag uppercased: an <svg> keeps its lowercase
 *  tag name, unlike HTML's. */
function elTag(el: Element): string {
  return el.tagName.toUpperCase();
}

/** imageSource reads the picture an element stands for: an <img>'s src as
 *  its document wrote it (the result resolves it against the document's
 *  base again), or an <svg>'s own source. Returns null when the element
 *  shows no picture a card can draw. */
function imageSource(el: Element, ctx: MarkupContext): DocImage | null {
  if (elTag(el) === "IMG") {
    const img = el as HTMLImageElement;
    const src =
      (img.getAttribute("src") ?? "").trim() ||
      (img.getAttribute("data-src") ?? "").trim() ||
      img.currentSrc ||
      "";
    if (!src) return null;
    const alt = (img.getAttribute("alt") ?? "").trim();
    return { kind: "img", src, base: ctx.doc.baseURI, alt: alt || undefined };
  }
  const svg = elTag(el) === "SVG" ? el : el.querySelector("svg");
  if (!svg) return null;
  // The drawing goes as a snapshot: the page's CSS painted it, and only
  // the snapshot carries that paint (and the safety of an inert copy) to
  // the result card. Its words are read after the scrub, so what a script
  // or a stylesheet wrote is not mistaken for the drawing's labels.
  const snap = snapshotSvg(svg);
  const words = (snap.textContent ?? "").replace(/\s+/g, " ").trim();
  return {
    kind: "svg",
    src: snap.outerHTML,
    alt: words ? words.slice(0, 200) : undefined,
  };
}

/** imageRef stands a picture in for its place in the markup: the model
 *  keeps the marker and the result card draws the picture there. It claims
 *  an <img>, an <svg>, or a rendered mermaid or Graphviz diagram, whose
 *  drawing is a picture even though its labels are not reading text.
 *  Returns null for elements that are not one, or for a diagram whose
 *  source is still all it shows. Without a collector the marker is "" and
 *  the picture is left out. */
function imageRef(el: Element, ctx: MarkupContext): string | null {
  const tag = elTag(el);
  const isImage = tag === "IMG" || tag === "SVG";
  const diagram = el.classList.contains("lpMermaid") || el.hasAttribute("data-lp-graphviz");
  if (!isImage && !diagram) return null;
  if (!ctx.images || isHidden(el)) return diagram ? null : "";
  // A callout's icon is a glyph, not a drawing.
  if (tag === "SVG" && el.classList.contains("lpCalloutIcon")) return "";
  const image = imageSource(el, ctx);
  if (!image) return diagram ? null : "";
  // Spaces keep the marker a word of its own: a token the model copies
  // whole rather than one run into its neighbors.
  return ` %%LP-IMG-${ctx.images.push(image)}%% `;
}

/** inlineMarkdown renders one inline element. */
function inlineMarkdown(el: Element, ctx: MarkupContext): string {
  const image = imageRef(el, ctx);
  if (image !== null) return image;
  if (isSkipped(el) || isHidden(el)) return "";
  if (el.classList.contains("katex") || el.classList.contains("katex-display")) {
    return katexMarkup(el);
  }
  switch (el.tagName) {
    case "BR":
      return "\n";
    case "STRONG":
    case "B":
      return wrapInline(el, "**", ctx);
    case "EM":
    case "I":
      return wrapInline(el, "*", ctx);
    case "DEL":
    case "S":
    case "STRIKE":
      return wrapInline(el, "~~", ctx);
    case "CODE":
      return inlineCode(el.textContent ?? "");
    case "A":
      return linkMarkup(el, ctx);
    case "SUP":
    case "SUB":
      // Markdown has no syntax for these; keep them as the text they show.
      return inlineContent(el, ctx);
    default:
      return inlineContent(el, ctx);
  }
}

/** inlineContent renders an element's children as one inline run. */
function inlineContent(el: Element, ctx: MarkupContext): string {
  let out = "";
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      out += escapeText(node.nodeValue ?? "");
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    out += inlineMarkdown(node as Element, ctx);
  }
  return out;
}

// ---- Block Markdown ----

interface MarkupContext {
  doc: Document;
  /** Where the body's pictures collect, one per marker. A context without
   *  it (a selection) leaves the pictures out. */
  images?: DocImage[];
}

/** A list item's marker, indented by how deeply its list nests. */
function listMarkerFor(li: Element): string {
  const parent = li.parentElement;
  let marker = "- ";
  if (parent?.tagName === "OL") {
    const items = Array.from(parent.children).filter((c) => c.tagName === "LI");
    const startAttr = Number.parseInt(parent.getAttribute("start") ?? "1", 10);
    const start = Number.isFinite(startAttr) ? startAttr : 1;
    marker = `${start + Math.max(0, items.indexOf(li))}. `;
  }
  let depth = 0;
  for (let p = parent; p; p = p.parentElement) {
    if (p.tagName === "UL" || p.tagName === "OL") depth++;
  }
  return (depth > 1 ? "  ".repeat(depth - 1) : "") + marker;
}

/** withMarker puts a list marker on the first line and aligns the rest. */
function withMarker(marker: string, body: string): string {
  const lines = body.split("\n");
  const first = lines[0] ?? "";
  const pad = " ".repeat(marker.length);
  const rest = lines.slice(1).map((line) => (line ? "\n" + pad + line : "\n"));
  return marker + first + rest.join("");
}

/** codeLang reads the language a fenced code block carries. */
function codeLang(el: Element): string {
  const match = /(?:^|\s)language-([a-z0-9+#.-]+)/i.exec(el.className);
  return match?.[1] ?? "";
}

/** fencedMarkdown wraps code in a fence that its own content cannot close. */
function fencedMarkdown(lang: string, text: string): string {
  const body = text.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ").replace(/\n+$/, "");
  if (!body.trim()) return "";
  const fence = body.includes("```") ? "~~~" : "```";
  return fence + lang + "\n" + body + "\n" + fence + "\n\n";
}

/** preMarkdown keeps a code block verbatim, without its highlighting spans. */
function preMarkdown(pre: Element): string {
  const code = pre.querySelector("code");
  const source = code ?? pre;
  return fencedMarkdown(codeLang(source) || codeLang(pre), source.textContent ?? "");
}

/** tableMarkdown turns the rows of a simple table into a GFM table. */
function tableMarkdown(table: Element, ctx: MarkupContext): string {
  const rows = Array.from(table.querySelectorAll("tr"));
  const matrix: string[][] = [];
  for (const tr of rows) {
    const cells = Array.from(tr.children)
      .filter((c) => c.tagName === "TH" || c.tagName === "TD")
      .map((cell) =>
        inlineContent(cell, ctx)
          .replace(/\s+/g, " ")
          .replace(/\|/g, "\\|")
          .trim(),
      );
    if (cells.length) matrix.push(cells);
  }
  if (matrix.length === 0) return "";
  const width = Math.max(...matrix.map((row) => row.length));
  const pad = (row: string[]) => [...row, ...Array<string>(width - row.length).fill("")];
  const [head, ...body] = matrix;
  const lines = [
    "| " + pad(head ?? []).join(" | ") + " |",
    "| " + Array<string>(width).fill("---").join(" | ") + " |",
    ...body.map((row) => "| " + pad(row).join(" | ") + " |"),
  ];
  return lines.join("\n") + "\n\n";
}

/** listMarkdown renders one ul/ol and its nested lists. */
function listMarkdown(list: Element, ctx: MarkupContext): string {
  const items: string[] = [];
  for (const li of Array.from(list.children)) {
    if (li.tagName !== "LI") continue;
    const body = nodesMarkdown(Array.from(li.childNodes), ctx).trim();
    if (!body) continue;
    items.push(withMarker(listMarkerFor(li), body));
  }
  return items.length ? items.join("\n") + "\n\n" : "";
}

/** quoteMarkdown prefixes every line of a blockquote. */
function quoteMarkdown(quote: Element, ctx: MarkupContext): string {
  const body = nodesMarkdown(Array.from(quote.childNodes), ctx).trim();
  if (!body) return "";
  const lines = body.split("\n").map((line) => (line ? "> " + line : ">"));
  return lines.join("\n") + "\n\n";
}

/** blockMarkdown renders one block element, ending with a blank line. */
function blockMarkdown(el: Element, ctx: MarkupContext): string {
  if (isSkipped(el) || isHidden(el)) return "";
  const tag = el.tagName;

  // A rendered Graphviz diagram no longer carries its DOT source; its
  // rendered labels are not reading text. A failed render still shows the
  // source, which is worth keeping.
  if (el.hasAttribute("data-lp-graphviz")) {
    if (el.querySelector("svg")) return "";
    return fencedMarkdown("dot", el.textContent ?? "");
  }
  if (el.classList.contains("katex-display")) return katexMarkup(el);

  const level = headingLevel(tag);
  if (level > 0) {
    const text = tidy(inlineContent(el, ctx));
    return text ? "#".repeat(level) + " " + text + "\n\n" : "";
  }

  switch (tag) {
    case "P":
    case "FIGCAPTION":
    case "DT":
    case "DD":
    case "SUMMARY":
    case "CAPTION": {
      const text = tidy(inlineContent(el, ctx));
      return text ? text + "\n\n" : "";
    }
    case "UL":
    case "OL":
      return listMarkdown(el, ctx);
    case "LI": {
      const body = nodesMarkdown(Array.from(el.childNodes), ctx).trim();
      return body ? withMarker(listMarkerFor(el), body) + "\n\n" : "";
    }
    case "BLOCKQUOTE":
      return quoteMarkdown(el, ctx);
    case "PRE":
      return preMarkdown(el);
    case "HR":
      return "---\n\n";
    case "TABLE":
      return tableMarkdown(el, ctx);
    case "TR": {
      const cells = Array.from(el.children)
        .filter((c) => c.tagName === "TH" || c.tagName === "TD")
        .map((c) => tidy(inlineContent(c, ctx)))
        .filter(Boolean);
      return cells.length ? cells.join(" | ") + "\n\n" : "";
    }
    case "TD":
    case "TH": {
      const text = tidy(inlineContent(el, ctx));
      return text ? text + "\n\n" : "";
    }
    default:
      return nodesMarkdown(Array.from(el.childNodes), ctx);
  }
}

/** blockOf renders an element when it is a block, or returns null when it
 *  belongs in an inline run. */
function blockOf(el: Element, ctx: MarkupContext): string | null {
  if (el.classList.contains("katex-display")) return katexMarkup(el);
  if (!isBlock(el)) return null;
  return blockMarkdown(el, ctx);
}

/** tidy folds the whitespace of one run without losing its line breaks. */
function tidy(text: string): string {
  return text
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** nodesMarkdown renders a sequence of nodes: inline runs become
 *  paragraphs, blocks render as blocks. */
function nodesMarkdown(nodes: Node[], ctx: MarkupContext): string {
  let out = "";
  let run = "";
  const flush = () => {
    const text = tidy(run);
    run = "";
    if (text) out += text + "\n\n";
  };
  for (const node of nodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      run += escapeText(node.nodeValue ?? "");
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const el = node as Element;
    const image = imageRef(el, ctx);
    if (image !== null) {
      if (image) run += image;
      continue;
    }
    if (isSkipped(el) || isHidden(el)) continue;
    const block = blockOf(el, ctx);
    if (block !== null) {
      flush();
      out += block;
    } else {
      run += inlineMarkdown(el, ctx);
    }
  }
  flush();
  return out;
}

// ---- Selection structure ----

/** The block decoration an inline run inherits from the selection's place. */
interface InlineContext {
  heading: number;
  /** A list marker with its nesting indent, or "". */
  list: string;
  quote: number;
}

/** contextOf reads the heading, list and quote a node sits in, so a
 *  selection inside one of them keeps that style in the translation. */
function contextOf(node: Node): InlineContext {
  let heading = 0;
  let list = "";
  let quote = 0;
  for (let el = elementOf(node); el; el = el.parentElement) {
    const tag = el.tagName;
    const level = headingLevel(tag);
    if (level > 0) {
      if (!heading) heading = level;
    } else if (tag === "LI") {
      if (!list) list = listMarkerFor(el);
    } else if (tag === "BLOCKQUOTE") {
      quote++;
    } else if (tag === "BODY" || tag === "HTML") {
      break;
    }
  }
  return { heading, list, quote };
}

/** decorate puts the inherited block markers on an inline run. */
function decorateInline(text: string, ctx: InlineContext): string {
  const body = text.trim();
  if (!body) return "";
  let lines = body.split("\n");
  if (ctx.heading > 0) {
    lines[0] = "#".repeat(ctx.heading) + " " + (lines[0] ?? "");
  } else if (ctx.list) {
    const pad = " ".repeat(ctx.list.length);
    lines = lines.map((line, i) => (i === 0 ? ctx.list + line : line ? pad + line : line));
  }
  if (ctx.quote > 0) {
    const prefix = "> ".repeat(ctx.quote);
    const bare = ">".repeat(ctx.quote);
    lines = lines.map((line) => (line ? prefix + line : bare));
  }
  return lines.join("\n");
}

/** hasContext reports whether context would add block styling. */
function hasContext(ctx: InlineContext): boolean {
  return ctx.heading > 0 || ctx.list !== "" || ctx.quote > 0;
}

/** nearestBlockOf is the block a node reads as part of. */
function nearestBlockOf(node: Node): Element | null {
  for (let el = elementOf(node); el; el = el.parentElement) {
    if (isBlock(el)) return el;
    if (el.tagName === "BODY") return null;
  }
  return null;
}

/** fullyContains reports whether a range covers a whole node. */
function fullyContains(range: Range, node: Node): boolean {
  const doc = node.ownerDocument;
  if (!doc) return false;
  const whole = doc.createRange();
  whole.selectNode(node);
  return (
    range.compareBoundaryPoints(Range.START_TO_START, whole) <= 0 &&
    range.compareBoundaryPoints(Range.END_TO_END, whole) >= 0
  );
}

/** selectsContentsOf reports whether a range covers exactly an element's
 *  children: the shape a triple-click or selectNodeContents makes. */
function selectsContentsOf(range: Range, el: Element): boolean {
  return (
    range.startContainer === el &&
    range.endContainer === el &&
    range.startOffset === 0 &&
    range.endOffset === el.childNodes.length
  );
}

/** hasBlockChild reports whether an element directly contains a block. */
function hasBlockChild(el: Element): boolean {
  return Array.from(el.children).some((child) => isBlock(child) && !isSkipped(child));
}

/** isLeafBlock reports whether a block is one reading unit rather than a
 *  container of other blocks. A wrapper of inline text counts as a leaf. */
function isLeafBlock(el: Element): boolean {
  if (LEAF_TAGS.has(el.tagName)) return true;
  if (CONTAINER_TAGS.has(el.tagName)) return !hasBlockChild(el);
  return true;
}

/** collectLeafBlocks walks the blocks a range touches, recursing through
 *  containers that are only partly selected. */
function collectLeafBlocks(root: Node, range: Range, out: Element[]): void {
  for (const node of Array.from(root.childNodes)) {
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const el = node as Element;
    if (isSkipped(el) || isHidden(el) || !isBlock(el)) continue;
    if (!range.intersectsNode(el)) continue;
    if (fullyContains(range, el) || isLeafBlock(el)) {
      out.push(el);
      continue;
    }
    collectLeafBlocks(el, range, out);
  }
}

/** clipBlock renders only the part of a block the range covers. */
function clipBlock(block: Element, range: Range, ctx: MarkupContext): string {
  if (fullyContains(range, block)) return blockMarkdown(block, ctx).trim();
  const doc = block.ownerDocument;
  const part = doc.createRange();
  if (block.contains(range.startContainer)) {
    part.setStart(range.startContainer, range.startOffset);
  } else {
    part.setStart(block, 0);
  }
  if (block.contains(range.endContainer)) {
    part.setEnd(range.endContainer, range.endOffset);
  } else {
    part.setEnd(block, block.childNodes.length);
  }
  const frag = part.cloneContents();
  const body = nodesMarkdown(Array.from(frag.childNodes), ctx).trim();
  return body ? decorateInline(body, contextOf(block)) : "";
}

/** hasSemantic reports whether markup carries headings, emphasis, lists,
 *  links and the like rather than plain prose. */
function hasSemantic(node: Node): boolean {
  if (node.nodeType === Node.ELEMENT_NODE) {
    const el = node as Element;
    if (SEMANTIC_TAGS.has(el.tagName) || el.classList.contains("katex") || el.classList.contains("katex-display")) {
      return true;
    }
  }
  for (const child of Array.from(node.childNodes)) {
    if (hasSemantic(child)) return true;
  }
  return false;
}

/** normalizeMarkup tidies a whole markup document. */
function normalizeMarkup(md: string): string {
  return md
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** capMarkup shortens markup at a paragraph boundary, without leaving a
 *  code fence open for the model to complete. */
function capMarkup(md: string, limit: number): string {
  if (md.length <= limit) return md;
  const at = md.lastIndexOf("\n\n", limit);
  let out = md.slice(0, at > 0 ? at : limit);
  if (((out.match(/```|~~~/g) ?? []).length & 1) === 1) {
    const open = Math.max(out.lastIndexOf("```"), out.lastIndexOf("~~~"));
    if (open > 0) out = out.slice(0, open);
  }
  return out.trim();
}

/** elementInCommon is the element a range's two ends sit in, or null. */
function elementInCommon(range: Range): Element | null {
  const common = range.commonAncestorContainer;
  if (common.nodeType === Node.ELEMENT_NODE) return common as Element;
  return common.parentElement;
}

/**
 * selectionMarkup renders a selection as Markdown. It returns "" when the
 * selection carries no structure of its own, so the caller can send plain
 * text instead of escaped prose. A PDF selection keeps that plain-text path
 * unless it covers more than one paragraph.
 */
export function selectionMarkup(range: Range): string {
  try {
    const doc = range.startContainer.ownerDocument;
    if (!doc) return "";
    const startEl = elementOf(range.startContainer);
    if (!startEl) return "";
    if (startEl.closest("[data-lp-pdf-page]")) {
      // The unmarked case is one paragraph, which plain text already sends
      // correctly; blank lines only matter when more than one is selected.
      const paragraphs = pdfSelectionParagraphs(range).map(escapeText).filter(Boolean);
      if (paragraphs.length < 2) return "";
      return capMarkup(normalizeMarkup(paragraphs.join("\n\n")), SELECTION_LIMIT);
    }

    // A selection inside code keeps its exact whitespace and language.
    const pre = startEl.closest("pre");
    if (pre && pre.contains(range.endContainer)) {
      const code = pre.querySelector("code") ?? pre;
      const fenced = fencedMarkdown(codeLang(code) || codeLang(pre), range.toString());
      return fenced.trim();
    }

    const ctx: MarkupContext = { doc };
    const startBlock = nearestBlockOf(range.startContainer);
    const endBlock = nearestBlockOf(range.endContainer);
    let structural = false;
    let md = "";

    // A selection across blocks is rendered one touched block at a time, so
    // a paragraph it starts or ends in the middle of still becomes its own
    // paragraph instead of running into its neighbor.
    if (startBlock && endBlock && startBlock !== endBlock) {
      const root = elementInCommon(range);
      const blocks: Element[] = [];
      if (root) collectLeafBlocks(root, range, blocks);
      const parts = blocks.map((block) => clipBlock(block, range, ctx)).filter(Boolean);
      if (parts.length) {
        md = parts.join("\n\n");
        structural =
          parts.length > 1 ||
          hasContext(contextOf(range.startContainer)) ||
          hasContext(contextOf(range.endContainer)) ||
          blocks.some((block) => hasSemantic(block));
      }
    }

    // Selecting a block's whole contents (a triple-click, or
    // selectNodeContents) clones the children without their container: an
    // ordered list would forget its numbering. Render the live block instead.
    if (!md && startBlock && startBlock === endBlock && selectsContentsOf(range, startBlock)) {
      const body = blockMarkdown(startBlock, ctx).trim();
      if (body) {
        md = body;
        structural = hasSemantic(startBlock) || hasContext(contextOf(startBlock));
      }
    }

    // A selection inside one block (or only inline content) is one run.
    if (!md) {
      const frag = range.cloneContents();
      const body = nodesMarkdown(Array.from(frag.childNodes), ctx).trim();
      const startCtx = contextOf(range.startContainer);
      const endCtx = contextOf(range.endContainer);
      md = decorateInline(body, hasContext(startCtx) ? startCtx : endCtx);
      structural = hasSemantic(frag) || hasContext(startCtx) || hasContext(endCtx);
    }

    if (!structural) return "";
    md = normalizeMarkup(md);
    return md ? capMarkup(md, SELECTION_LIMIT) : "";
  } catch {
    return "";
  }
}

/** What a whole-body translation keeps of the document: the body's markup,
 *  with a %%LP-IMG-n%% marker where each picture sat, and the pictures
 *  themselves in marker order. */
export interface DocMarkup {
  markup: string;
  images: DocImage[];
}

/**
 * documentMarkup renders a whole document's main body as Markdown. The
 * model still decides which part is the article; this only gives it the
 * headings, emphasis, lists and other structure a translator must keep.
 * The body's pictures ride along, each at its marker.
 */
export function documentMarkup(doc: Document | null | undefined): DocMarkup {
  const none: DocMarkup = { markup: "", images: [] };
  try {
    const body = doc?.body;
    if (!body) return none;
    const bodyText = textOf(body);
    let root: Element = body;
    // A <main> or <article> that holds most of the page is the article; one
    // that holds a fragment is a card or a teaser, so the body stays. A page
    // with several articles is a list of stories, not one article: keep the
    // body and let the model pick.
    const candidates = Array.from(doc.querySelectorAll("main, [role='main']"));
    const articles = Array.from(doc.querySelectorAll("article"));
    if (articles.length === 1) candidates.push(articles[0]!);
    for (const candidate of candidates) {
      const text = textOf(candidate);
      if (text.length >= 80 && text.length >= bodyText.length * 0.4) {
        root = candidate;
        break;
      }
    }
    // Read the live tree: the serializer only reads, and a stylesheet's
    // display:none must hide its text here as it hides it on screen.
    const images: DocImage[] = [];
    let md = nodesMarkdown(Array.from(root.childNodes), { doc, images }).trim();
    if (!md) return none;
    // One loose paragraph is no richer than the plain text already sent —
    // unless its pictures came along.
    if (images.length === 0 && !hasSemantic(root) && !md.includes("\n\n")) return none;
    return { markup: capMarkup(normalizeMarkup(md), DOC_TEXT_LIMIT), images };
  } catch {
    return none;
  }
}

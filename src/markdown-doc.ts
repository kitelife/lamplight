/**
 * Reading a Markdown document. The app has no page to load for a .md file:
 * the file is source, so it is turned into the same kind of sanitized HTML
 * document the reader shows for a page — an <article> of reading typography
 * inside the reader's iframe, where the existing selection relay, marks,
 * math rendering and document actions all work unchanged.
 *
 * marked parses the source (GFM: tables, task lists, fenced code, strikethrough).
 * A formula is claimed by the math tokenizers before its inline rules can
 * eat it, then handed back as text for the sanitizer's KaTeX pass to render.
 * The result is sanitized with the same allow-list a fetched page goes
 * through, with math forced on because a Markdown document carries formulas
 * as text and has no script to ask for a renderer. A ```dot fence keeps its
 * source as a placeholder; the reader draws the Graphviz SVG over it.
 */
import { Marked } from "marked";
import { cleanStraySpacing } from "@/html-clean";
import { calloutExtension } from "@/markdown-callout";
import { emphasisTokenizer } from "@/markdown-emphasis";
import { repairListMarkers } from "@/markdown-lists";
import { mathExtensions } from "@/markdown-math";
import { normalizeMermaidMath, wrapMathLabels } from "@/mermaid-math";
import { repairMermaid } from "@/mermaid-source";
import { sanitizeHtml } from "@/sanitize";
import { renderSvgSource, svgImg } from "@/svg-embed";
import prismThemeCss from "./prism-theme.css?inline";

/** Formula text for the KaTeX pass: markup characters escaped so it stays
 *  text, still delimited so math-render finds the formula. A display formula
 *  gets its own paragraph, as marked would have given it. */
function mathText(tex: string, display: boolean, block: boolean): string {
  const body = tex.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  if (!display) return "$" + body + "$";
  const formula = "$$" + body + "$$";
  return block ? "<p>" + formula + "</p>" : formula;
}

/** A parser of its own: the answer cards register their math and mermaid
 *  extensions on the shared marked instance, while a document keeps its
 *  formulas as delimited text for the sanitizer's KaTeX pass to render. */
const md = new Marked({
  gfm: true,
  breaks: false,
  extensions: [calloutExtension, ...mathExtensions(mathText)],
  tokenizer: emphasisTokenizer,
});

/** The Markdown extensions a document may go by. */
const MARKDOWN_EXT = /\.(?:md|markdown|mdown|mkd)(?:[?#].*)?$/i;

/** isMarkdownPath reports whether a path or URL names a Markdown file. */
export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_EXT.test(path);
}

/** The reading typography of a rendered document. It lives inside the
 *  sanitized iframe, so it owns the whole page and follows the system's
 *  light or dark appearance by itself. */
const DOC_CSS = `
  :root {
    color-scheme: light dark;
    --lp-accent: #8b7cf8;
    --md-fg: #1f2328;
    --md-bg: #ffffff;
    --md-muted: #57606a;
    --md-border: #d8dee4;
    --md-code-bg: #f4f5f7;
    --md-link: #2f6fdd;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --md-fg: #e6e8eb;
      --md-bg: #14161a;
      --md-muted: #98a2b0;
      --md-border: #2c3038;
      --md-code-bg: #1c1f25;
      --md-link: #7aa7ff;
    }
  }
  html { background: var(--md-bg); }
  body {
    margin: 0;
    padding: 48px 28px 96px;
    background: var(--md-bg);
    color: var(--md-fg);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    font-size: 16px;
    line-height: 1.78;
    -webkit-font-smoothing: antialiased;
    overflow-wrap: break-word;
  }
  article {
    max-width: 760px;
    margin: 0 auto;
  }
  h1, h2, h3, h4, h5, h6 {
    line-height: 1.32;
    font-weight: 650;
    margin: 1.7em 0 0.6em;
  }
  h1 { font-size: 2em; margin-top: 0; letter-spacing: -0.01em; }
  h2 { font-size: 1.5em; padding-bottom: 0.25em; border-bottom: 1px solid var(--md-border); }
  h3 { font-size: 1.25em; }
  h4 { font-size: 1.08em; }
  h5, h6 { font-size: 1em; color: var(--md-muted); }
  p, ul, ol, dl, table, pre, blockquote, figure { margin: 0 0 1.15em; }
  ul, ol { padding-left: 1.6em; }
  li { margin: 0.28em 0; }
  li > ul, li > ol { margin: 0.28em 0; }
  a { color: var(--md-link); text-decoration: none; }
  a:hover { text-decoration: underline; }
  strong { font-weight: 650; }
  hr { border: none; border-top: 1px solid var(--md-border); margin: 2em 0; }
  blockquote {
    margin: 1.2em 0;
    padding: 0.15em 1em;
    border-left: 3px solid var(--md-border);
    color: var(--md-muted);
  }
  blockquote > :last-child { margin-bottom: 0; }
  /* An Obsidian callout: the blockquote marker became a card with a tinted
     ground and a colored edge, one hue per kind. A foldable callout is a
     <details> whose summary is the head. */
  .lpCallout {
    --callout-color: #448aff;
    margin: 1.2em 0;
    padding: 0.55em 1em;
    border-left: 3px solid var(--callout-color);
    border-radius: 6px;
    background: color-mix(in srgb, var(--callout-color) 8%, transparent);
  }
  .lpCalloutTitle {
    display: flex;
    align-items: flex-start;
    gap: 0.45em;
    margin: 0.15em 0 0.45em;
    color: var(--callout-color);
    font-weight: 650;
    line-height: 1.5;
  }
  /* The kind's icon rides on the head's first line. */
  .lpCalloutIcon { flex: none; width: 1em; height: 1em; margin-top: 0.25em; }
  /* The title is one inline flow inside the flex head. Without this the
     flex container would blockify every text run and code span, turning a
     single written line into a row of detached columns. */
  .lpCalloutTitleText { flex: 1 1 auto; min-width: 0; }
  details.lpCallout > summary.lpCalloutTitle { cursor: pointer; }
  details.lpCallout > summary.lpCalloutTitle::-webkit-details-marker { display: none; }
  details.lpCallout > summary.lpCalloutTitle::after {
    content: "";
    flex: none;
    margin-top: 0.5em;
    margin-left: auto;
    width: 0.45em;
    height: 0.45em;
    border-right: 1.5px solid currentColor;
    border-bottom: 1.5px solid currentColor;
    transform: rotate(-45deg);
    transition: transform .15s ease;
  }
  details.lpCallout[open] > summary.lpCalloutTitle::after { transform: rotate(45deg); }
  .lpCalloutBody > :first-child { margin-top: 0; }
  .lpCalloutBody > :last-child { margin-bottom: 0; }
  .lpCallout[data-callout="note"], .lpCallout[data-callout="todo"] { --callout-color: #448aff; }
  .lpCallout[data-callout="abstract"] { --callout-color: #00b0ff; }
  .lpCallout[data-callout="info"] { --callout-color: #00b8d4; }
  .lpCallout[data-callout="tip"] { --callout-color: #00bfa5; }
  .lpCallout[data-callout="success"] { --callout-color: #00c853; }
  .lpCallout[data-callout="question"] { --callout-color: #ff9100; }
  .lpCallout[data-callout="warning"] { --callout-color: #ff9100; }
  .lpCallout[data-callout="failure"] { --callout-color: #ff5252; }
  .lpCallout[data-callout="danger"] { --callout-color: #ff1744; }
  .lpCallout[data-callout="bug"] { --callout-color: #f50057; }
  .lpCallout[data-callout="example"] { --callout-color: #7c4dff; }
  .lpCallout[data-callout="quote"] { --callout-color: #9e9e9e; }
  @media (prefers-color-scheme: dark) {
    .lpCallout { background: color-mix(in srgb, var(--callout-color) 15%, transparent); }
  }
  code, kbd, samp {
    font-family: "SF Mono", ui-monospace, Menlo, Consolas, "Liberation Mono", monospace;
    font-size: 0.9em;
  }
  :not(pre) > code {
    background: var(--md-code-bg);
    padding: 0.16em 0.36em;
    border-radius: 4px;
  }
  pre {
    background: var(--md-code-bg);
    border: 1px solid var(--md-border);
    border-radius: 8px;
    padding: 14px 16px;
    overflow-x: auto;
    line-height: 1.58;
  }
  pre > code { font-size: 13px; }
  .lpGraphviz { margin: 0 0 1.15em; }
  .lpGraphviz > pre { margin: 0; }
  .lpGraphviz svg { display: block; max-width: 100%; height: auto; margin: 0 auto; color: var(--md-fg); }
  .lpGraphviz[data-lp-graphviz-error] > pre { border-color: #c0392b; }
  /* Diagram images: a drawing of the model's own (lpSvg) and one pasted
     into the document (lpSvgDoc). The latter keeps its own colors. */
  img.lpSvg, .lpSvgDoc { display: block; max-width: 100%; height: auto; margin: 0 0 1.15em; }
  .lpMermaid {
    margin: 0 0 1.15em;
    padding: 12px 8px;
    border: 1px solid var(--md-border);
    border-radius: 8px;
    background: var(--md-code-bg);
    overflow-x: auto;
    text-align: center;
  }
  .lpMermaid .lpSvg { margin: 0 auto; }
  /* Formula labels of a Mermaid diagram live in an HTML overlay (see
     wrapMathLabels): WKWebView does not scale foreignObject content with
     the diagram when it is narrowed. */
  .lpMathDiagram {
    position: relative;
    display: inline-block;
    max-width: 100%;
    vertical-align: middle;
    text-align: left;
  }
  .lpMathDiagram > svg { display: block; width: 100%; height: auto; }
  .lpMathLabels { position: absolute; top: 0; right: 0; bottom: 0; left: 0; pointer-events: none; }
  .lpMathLabel { position: absolute; display: flex; align-items: center; justify-content: center; overflow: visible; }
  .lpMathContent {
    white-space: nowrap;
    line-height: normal;
    transform-origin: center center;
    transform: scale(var(--lp-math-scale, 1));
  }
  /* Pele draws with CSS variables, so Mermaid follows the reading theme
     without a filter layer over the whole drawing. */
  :root[data-theme="dark"] .lpMermaid {
    --pele-bg: transparent;
    --pele-fg: var(--md-fg);
    --pele-muted: var(--md-muted);
    --pele-line: var(--md-fg);
    --pele-surface: var(--md-code-bg);
    --pele-surface-alt: color-mix(in srgb, var(--md-code-bg) 82%, var(--md-fg));
    --pele-border: var(--md-border);
    --pele-accent: var(--md-link);
  }
  /* A model-drawn image carries its light colors; flip it for the dark
     reading mode. Only the image is filtered, and only while it is on
     screen — an authored diagram (lpSvgDoc) opts out. */
  :root[data-theme="dark"] img.lpSvg:not(.lpSvgDoc) { filter: invert(1) hue-rotate(180deg); }
  :root[data-theme="light"] img.lpSvg:not(.lpSvgDoc) { filter: none; }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme]) img.lpSvg:not(.lpSvgDoc) { filter: invert(1) hue-rotate(180deg); }
  }
  table { border-collapse: collapse; width: 100%; display: block; overflow-x: auto; }
  th, td { border: 1px solid var(--md-border); padding: 0.42em 0.75em; text-align: left; }
  th { background: var(--md-code-bg); font-weight: 600; }
  img, video { max-width: 100%; height: auto; border-radius: 6px; }
  figure { margin-left: 0; margin-right: 0; }
  figcaption { color: var(--md-muted); font-size: 0.9em; text-align: center; }
`;

/** The fence languages that carry a Graphviz DOT diagram. */
const GRAPHVIZ_LANGS = new Set(["dot", "graphviz"]);

/** replaceWithHtml swaps an element for the first element of some markup. */
function replaceWithHtml(el: Element, html: string): boolean {
  const doc = el.ownerDocument;
  const tpl = doc.createElement("template");
  tpl.innerHTML = html;
  const node = tpl.content.firstElementChild;
  if (!node) return false;
  el.replaceWith(node);
  return true;
}

/**
 * renderMermaid draws one mermaid fence with Pele, which returns the SVG
 * synchronously. Label formulas are MathML in a foreignObject, which an
 * <img> of a data: URL would not render, so the diagram is inlined. The
 * library is sizeable and most documents have no diagram, so it loads on
 * first use. A diagram that does not parse keeps its source readable.
 */
async function renderMermaid(source: string): Promise<string | null> {
  if (!source.trim()) return null;
  const mermaid = normalizeMermaidMath(source);
  try {
    const [{ render }, { katexMath }] = await Promise.all([
      import("pele"),
      import("@/mermaid-math-katex"),
    ]);
    try {
      return wrapMathLabels(render(mermaid, { math: katexMath }).svg);
    } catch {
      return wrapMathLabels(render(repairMermaid(mermaid), { math: katexMath }).svg);
    }
  } catch {
    return null;
  }
}

/** breakCalloutLines keeps the line breaks a callout body is written with.
 *  Obsidian draws a single newline as a break, so a body is usually one
 *  thought per source line; marked leaves those newlines as text inside
 *  each paragraph, where they would collapse into one flowing line. Code
 *  keeps its own newlines. */
function breakCalloutLines(root: HTMLElement): void {
  const doc = root.ownerDocument;
  for (const body of [...root.querySelectorAll(".lpCalloutBody")]) {
    for (const p of [...body.querySelectorAll("p")]) {
      const walker = doc.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      const texts: Text[] = [];
      while (walker.nextNode()) {
        const text = walker.currentNode as Text;
        if (text.data.includes("\n") && !text.parentElement?.closest("pre, code")) {
          texts.push(text);
        }
      }
      for (const text of texts) {
        const frag = doc.createDocumentFragment();
        text.data.split("\n").forEach((line, i) => {
          if (i > 0) frag.append(doc.createElement("br"));
          if (line) frag.append(doc.createTextNode(line));
        });
        text.replaceWith(frag);
      }
    }
  }
}

/** slugify gives a heading the id a GitHub-style anchor names: lowercase,
 *  punctuation dropped, every space a hyphen. A table of contents written
 *  for GitHub then reaches the same heading here. */
function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** headingIds gives every heading an id, so the document's own table of
 *  contents can scroll to it. A repeated heading takes the -1, -2 suffix
 *  GitHub gives it. */
function headingIds(root: HTMLElement): void {
  const used = new Set<string>();
  for (const heading of [...root.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")]) {
    const base = heading.id || slugify(heading.textContent ?? "");
    if (!base) continue;
    let id = base;
    for (let n = 1; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    if (!heading.id) heading.id = id;
  }
}

/** prepare turns marked's fragment into what the reader can show: task-list
 *  checkboxes become text, since sanitizing strips their type; a Graphviz
 *  fence becomes a placeholder whose source stays readable until the
 *  diagram is drawn; an SVG or mermaid fence becomes the drawing itself. */
async function prepare(bodyHtml: string): Promise<string> {
  const doc = new DOMParser().parseFromString(bodyHtml, "text/html");
  for (const input of [...doc.querySelectorAll('input[type="checkbox"]')]) {
    const checked = input.hasAttribute("checked");
    input.replaceWith(doc.createTextNode(checked ? "☑ " : "☐ "));
  }
  for (const code of [...doc.querySelectorAll("pre > code")]) {
    const lang = [...code.classList]
      .find((name) => name.startsWith("language-"))
      ?.slice("language-".length)
      .toLowerCase();
    const pre = code.parentElement;
    if (!lang || !pre) continue;
    if (GRAPHVIZ_LANGS.has(lang)) {
      const box = doc.createElement("div");
      box.className = "lpGraphviz";
      box.setAttribute("data-lp-graphviz", "");
      pre.replaceWith(box);
      box.appendChild(pre);
      continue;
    }
    if (lang === "svg" || lang === "xml") {
      const img = renderSvgSource(code.textContent ?? "");
      if (img) replaceWithHtml(pre, img);
      continue;
    }
    if (lang === "mermaid") {
      const svg = await renderMermaid(code.textContent ?? "");
      if (svg) replaceWithHtml(pre, `<div class="lpMermaid"><div class="lpSvg">${svg}</div></div>`);
    }
  }
  // A diagram pasted into the document becomes a lazy <img>: one raster per
  // visible drawing instead of thousands of live SVG nodes the reader lays
  // out and repaints on every scroll. Clippings carry a dozen big drawings,
  // which is what made the web view stall. An SVG with HTML in a
  // foreignObject (Mermaid's labels) stays inline, since an image cannot
  // show it.
  for (const svg of [...doc.querySelectorAll("svg")]) {
    if (svg.parentElement?.closest("svg")) continue;
    // A callout's icon is a glyph, not a drawing: it must stay vector so it
    // follows the head's color and never rasterizes into an <img>.
    if (svg.classList.contains("lpCalloutIcon")) continue;
    if (svg.closest(".lpMermaid") || svg.querySelector("foreignObject")) continue;
    const img = svgImg(doc, svg);
    // The drawing's words stay reachable to assistive technology even
    // though the image itself is one raster.
    const words = (svg.textContent ?? "").replace(/\s+/g, " ").trim();
    if (words) img.setAttribute("alt", words.slice(0, 200));
    img.classList.add("lpSvgDoc");
    img.setAttribute("loading", "lazy");
    img.setAttribute("decoding", "async");
    svg.replaceWith(img);
  }
  headingIds(doc.body);
  breakCalloutLines(doc.body);
  // A document written — or generated — with <br> spacing and empty
  // paragraphs would otherwise show, and copy, extra blank lines.
  cleanStraySpacing(doc.body);
  return doc.body.innerHTML;
}

/** Front matter of a Markdown document, as static-site tools write it. It is
 *  metadata, not part of the reading. */
const FRONT_MATTER = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/;

/** renderMarkdownDoc renders Markdown source into the sanitized HTML
 *  document the reader shows. `baseUrl` is the document's address, so
 *  relative images and links resolve beside it. */
export async function renderMarkdownDoc(markdown: string, baseUrl: string): Promise<string> {
  const source = markdown.replace(/^\uFEFF/, "").replace(FRONT_MATTER, "");
  const parsed = md.parse(repairListMarkers(source), { async: false });
  const body = await prepare(typeof parsed === "string" ? parsed : "");
  const page = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>${DOC_CSS}${prismThemeCss}</style>
</head>
<body><article>${body}</article></body>
</html>`;
  return sanitizeHtml(page, baseUrl, { math: true });
}

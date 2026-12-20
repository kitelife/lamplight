/**
 * Rich rendering of an Ask answer: detect whether the model answered in
 * Markdown or HTML, turn Markdown into HTML with marked — with LaTeX math
 * ($…$, $$…$$, \(…\), \[…\]) rendered by KaTeX and mermaid code fences kept
 * for diagram rendering — and sanitize either with an allow-list before a
 * card renders it. A formula a model laid out as a latex fence or an
 * indented block is rendered too, not left as source.
 *
 * marked passes raw HTML through, so its output — like an HTML answer —
 * goes through sanitizeHtmlFragment: only allow-listed tags, harmless
 * attributes and safe link/image URLs survive. Math and mermaid ride
 * through as plain-text placeholders and are replaced after sanitizing:
 * KaTeX's and mermaid's output is generated here, not by the model, so it
 * is safe by construction. An SVG diagram — inline or in a ```svg fence —
 * is shown as an <img> of a data: URL, which renders it in the browser's
 * isolated image context (see svg-embed). The %%LP-IMG-n%% markers a
 * whole-body translation carries for the document's pictures are drawn the
 * same safe way, from the pictures that rode along with the source.
 */
import { marked } from "marked";
import { cleanStraySpacing } from "@/html-clean";
import { loadKatex, loadedKatex } from "@/katex-runtime";
import { emphasisTokenizer } from "@/markdown-emphasis";
import { repairListMarkers } from "@/markdown-lists";
import { mathExtensions } from "@/markdown-math";
import { renderSvgSource, svgImg } from "@/svg-embed";
import type { DocImage } from "@/types";

/** The URL schemes a link may use. */
const SAFE_URL = /^(?:https?:|mailto:)/i;

/** safeUrl checks an attribute value: quotes are escaped where it is
 *  used, so a URL cannot smuggle in an attribute; only safe schemes and
 *  images pass. */
function safeUrl(v: string): boolean {
  return SAFE_URL.test(v.replace(/[\t\n\r]/g, "").trim());
}

/** escapeHtml escapes the characters that make markup. */
function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ---- Math and mermaid, through marked extensions ----

/** One formula collected while marked parses; replaced after sanitizing. */
const mathStore: Array<{ tex: string; display: boolean }> = [];

/** One mermaid diagram source collected while marked parses. */
const mermaidStore: string[] = [];

/** One SVG diagram source collected while marked parses. */
const svgStore: string[] = [];

/**
 * A formula claimed by the markdown-math tokenizers stays as a plain-text
 * placeholder until sanitizing is done; KaTeX's output is generated here,
 * not by the document, so it is safe by construction.
 */
const mathExtension = mathExtensions((tex, display, block) => {
  const i = mathStore.push({ tex, display }) - 1;
  return block ? `<div>%%LP-MATH-${i}%%</div>` : `<span>%%LP-MATH-${i}%%</span>`;
});

/** A mermaid code fence; the diagram renders after the stream settles. */
const mermaidExtension = {
  name: "lpMermaid",
  level: "block" as const,
  start(src: string) {
    return src.indexOf("```mermaid");
  },
  tokenizer(this: TokenizerThis, src: string) {
    const m = /^```mermaid[^\n]*\n([\s\S]*?)(?:```|$)/.exec(src);
    if (m) {
      return { type: "lpMermaid", raw: m[0], code: (m[1] ?? "").trim() };
    }
  },
  renderer(this: RendererThis, token: Token & { code: string }) {
    const i = mermaidStore.push(token.code) - 1;
    return `<p>%%LP-MERMAID-${i}%%</p>`;
  },
};

/** A ```svg fence (or an ```xml one that carries an <svg>): the diagram
 *  renders after sanitizing, its source stays visible while incomplete. */
const svgExtension = {
  name: "lpSvg",
  level: "block" as const,
  start(src: string) {
    return src.search(/```(?:svg|xml)/i);
  },
  tokenizer(this: TokenizerThis, src: string) {
    const m = /^```(?:svg|xml)[^\n]*\n([\s\S]*?)(?:```|$)/i.exec(src);
    const code = m?.[1]?.trim();
    if (m && code && /<svg[\s>]/i.test(code)) {
      return { type: "lpSvg", raw: m[0], code };
    }
  },
  renderer(this: RendererThis, token: Token & { code: string }) {
    const i = svgStore.push(token.code) - 1;
    return `<div>%%LP-SVG-${i}%%</div>`;
  },
};

/** The fence languages that carry a formula rather than code. */
const MATH_LANGS = new Set(["latex", "tex", "math", "katex"]);

/** A fence body that is wholly one delimited display formula. */
const DELIMITED_MATH = /^\s*(?:\$\$([\s\S]*?)\$\$|\\\[([\s\S]*?)\\\])\s*$/;

/** fenceMath returns the TeX of a code fence that is really a formula: a
 *  latex fence, or an unlabelled fence whose whole body is a delimited
 *  display formula (which is how a mis-indented formula arrives). */
function fenceMath(lang: string, text: string): string | null {
  const name = lang.trim().toLowerCase();
  const delimited = DELIMITED_MATH.exec(text);
  if (delimited) {
    if (!name || MATH_LANGS.has(name)) return (delimited[1] ?? delimited[2] ?? "").trim();
    return null;
  }
  return MATH_LANGS.has(name) ? text.trim() : null;
}

// Types of marked's extension hooks, kept local to avoid a dependency on
// its internals in the rest of the file.
interface TokenizerThis {
  lexer: unknown;
}
interface RendererThis {
  parser: unknown;
}
interface Token {
  type: string;
  raw: string;
}

marked.use({
  extensions: [...mathExtension, svgExtension, mermaidExtension],
  tokenizer: emphasisTokenizer,
  renderer: {
    code({ text, lang }: { text: string; lang?: string }) {
      // A latex fence, or an indented formula, is math the model meant to
      // show, not code to read.
      const tex = fenceMath(lang ?? "", text);
      if (tex) {
        const i = mathStore.push({ tex, display: true }) - 1;
        return `<div>%%LP-MATH-${i}%%</div>`;
      }
      // Other code fences render as before, escaped, with their language.
      const cls = (lang ?? "").trim() ? ` class="language-${(lang ?? "").trim()}"` : "";
      return `<pre><code${cls}>${escapeHtml(text)}</code></pre>`;
    },
  },
});

// ---- The sanitizer ----

/** The tags an HTML answer may keep. */
const KEEP_TAGS = new Set([
  "p", "div", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li",
  "blockquote", "pre", "code", "em", "strong", "b", "i", "u", "s", "del", "a", "span",
  "table", "thead", "tbody", "tfoot", "tr", "th", "td", "img", "sup", "sub", "input",
  "dl", "dt", "dd", "section", "article", "aside", "figure", "figcaption", "details", "summary",
]);

/** The tags that leave with all their content. */
const DROP_TAGS = new Set(["script", "style", "noscript", "template", "iframe", "frame", "frameset", "object", "embed", "applet", "form", "link", "meta", "base", "math"]);

/** sanitizeHtmlFragment keeps the safe markup of an HTML fragment: the
 *  allow-listed tags, a few harmless attributes, safe link and image URLs.
 *  It also strips the stray breaks and empty blocks a model writes as
 *  spacing: they render — and copy — as extra blank lines. */
export function sanitizeHtmlFragment(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");

  const clean = (el: Element) => {
    const tag = el.tagName.toLowerCase();
    // An SVG is kept whole: its tags (path, g, …) are outside the allow-list,
    // and it only renders safely as an isolated image.
    if (tag === "svg") {
      el.replaceWith(svgImg(el.ownerDocument, el));
      return;
    }
    for (const child of [...el.children]) clean(child);
    if (DROP_TAGS.has(tag)) {
      el.remove();
      return;
    }
    if (!KEEP_TAGS.has(tag)) {
      // Unknown but harmless: unwrap, keep the children.
      el.replaceWith(...[...el.childNodes]);
      return;
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const keep =
        (tag === "a" && name === "href") ||
        (tag === "img" && name === "src") ||
        // The language of a code block, for Prism to highlight it.
        ((tag === "code" || tag === "pre") && name === "class" && /^language-[a-z0-9+#-]+$/i.test(attr.value.trim())) ||
        name === "alt" || name === "title" || name === "start" || name === "checked" || name === "disabled" ||
        ((tag === "td" || tag === "th") && (name === "colspan" || name === "rowspan"));
      if (!keep) el.removeAttribute(attr.name);
    }
    if (tag === "a") {
      const href = el.getAttribute("href") ?? "";
      if (!safeUrl(href)) el.removeAttribute("href");
    }
    if (tag === "img") {
      const src = el.getAttribute("src") ?? "";
      if (!/^(?:https?:|data:image\/)/i.test(src.replace(/[\t\n\r]/g, "").trim())) el.remove();
    }
  };
  for (const el of [...doc.body.children]) clean(el);
  cleanStraySpacing(doc.body);
  return doc.body.innerHTML;
}

// ---- Format detection and rendering ----

/** A whole-answer opening tag that means HTML, not Markdown. */
const HTML_BLOCK =
  /^\s*<(?:p|div|section|article|aside|header|footer|main|figure|figcaption|h[1-6]|ul|ol|li|dl|dt|dd|table|thead|tbody|tr|th|td|pre|blockquote|code|span|hr)\b/i;

/** detectFormat tells how the model answered: HTML that starts as markup,
 *  or Markdown (which is also what plain text is). */
export function detectFormat(text: string): "html" | "markdown" {
  const t = text.trim();
  if (!t) return "markdown";
  if (HTML_BLOCK.test(t)) return "html";
  // Starts with some other tag and closes it later: HTML too.
  const m = /^<([a-zA-Z][a-zA-Z0-9-]*)\b/.exec(t);
  const first = m?.[1]?.toLowerCase();
  if (first && new RegExp(`</${first}\\s*>`, "i").test(t)) return "html";
  return "markdown";
}

/** renderMathLocked renders one formula; errors stay readable in red
 *  instead of breaking the whole card (a stream renders half formulas). */
function renderMath(tex: string, display: boolean): string {
  const katex = loadedKatex();
  if (!katex) return `<code>${escapeHtml(tex)}</code>`;
  try {
    return katex.renderToString(tex, { displayMode: display, throwOnError: false });
  } catch {
    return `<code>${escapeHtml(tex)}</code>`;
  }
}

/** replacePlaceholders swaps the math and mermaid placeholders of the
 *  sanitized HTML for their renderings: KaTeX's HTML here, the mermaid
 *  source for the card to render once the stream settles. */
function replacePlaceholders(html: string): string {
  return html
    .replace(/%%LP-MATH-(\d+)%%/g, (whole, i: string) => {
      const m = mathStore[Number(i)];
      return m ? renderMath(m.tex, m.display) : whole;
    })
    .replace(/%%LP-MERMAID-(\d+)%%/g, (whole, i: string) => {
      const src = mermaidStore[Number(i)];
      return src !== undefined
        ? `<div class="lpMermaid" data-lp-mermaid>${escapeHtml(src)}</div>`
        : whole;
    })
    .replace(/%%LP-SVG-(\d+)%%/g, (whole, i: string) => {
      const src = svgStore[Number(i)];
      if (src === undefined) return whole;
      return (
        renderSvgSource(src) ??
        `<pre><code class="language-svg">${escapeHtml(src)}</code></pre>`
      );
    });
}

/** docImageHtml draws one picture of the document body. It joins the HTML
 *  after sanitizing (like the math and mermaid placeholders), so it must be
 *  safe by construction: an <img> of a checked URL, or a drawing through
 *  its isolated data: URL. A relative src resolves against the base the
 *  document is read with, so a local document's picture still loads after
 *  the document is served anew. */
function docImageHtml(image: DocImage, base?: string): string {
  if (image.kind === "svg") {
    // A drawing with HTML in a foreignObject (a mermaid diagram's labels)
    // cannot show inside an <img>: it goes into the card as the safe,
    // inert snapshot it is, the way the document keeps it. It carries its
    // labels like the diagram it usually is, so the dark theme flips it
    // the way a document flips a diagram.
    if (/<foreignObject[\s>]/i.test(image.src)) {
      const inline = new DOMParser().parseFromString(image.src, "text/html").querySelector("svg");
      if (!inline) return "";
      inline.classList.add("lpSvg");
      return inline.outerHTML;
    }
    const doc = new DOMParser().parseFromString(image.src, "text/html");
    const svg = doc.querySelector("svg");
    if (!svg) return "";
    const img = svgImg(doc, svg);
    // A drawing of the document's own keeps its own colors: no flip for
    // the dark theme, unlike a diagram drawn for a light page.
    img.classList.add("lpSvgDoc");
    if (image.alt) img.setAttribute("alt", image.alt);
    return img.outerHTML;
  }
  let src = (image.src ?? "").trim().replace(/[\t\n\r]/g, "");
  // An empty base (a document still loading) falls back to the base the
  // picture was taken with.
  const against = base || image.base || "";
  if (src && against) {
    try {
      src = new URL(src, against).toString();
    } catch {
      /* a src that resolves against nothing stays as written */
    }
  }
  if (!/^(?:https?:|data:image\/)/i.test(src)) return "";
  return `<img src="${escapeHtml(src)}" alt="${escapeHtml(image.alt ?? "")}">`;
}

/** replaceImageMarkers swaps the markers a whole-body translation kept for
 *  the pictures the body showed at those places. A marker with no picture —
 *  one the model invented or renumbered — leaves. */
function replaceImageMarkers(html: string, images?: DocImage[], base?: string): string {
  return html.replace(/%%LP-IMG-(\d+)%%/g, (_whole, n: string) => {
    const image = images?.[Number(n) - 1];
    return image ? docImageHtml(image, base) : "";
  });
}

/** The markup that can make the Markdown parser collect a formula, so the
 *  math runtime can load before the parse begins. */
const MAY_HAVE_MATH = /[$\\]|```[ \t]*(?:latex|tex|math|katex)\b/i;

/** renderRichNow renders synchronously when no math runtime is needed, which
 *  is the common case and keeps a card from flashing its Markdown source
 *  while the async path settles. It returns null when the text holds a
 *  formula but KaTeX has not loaded yet. images draws the markers a
 *  whole-body translation kept, against the base the document is read
 *  with. */
export function renderRichNow(text: string, images?: DocImage[], imageBase?: string): string | null {
  if (!text) return "";
  if (detectFormat(text) === "html") return replaceImageMarkers(sanitizeHtmlFragment(text), images, imageBase);
  if (MAY_HAVE_MATH.test(text) && !loadedKatex()) return null;
  mathStore.length = 0;
  mermaidStore.length = 0;
  svgStore.length = 0;
  const html = marked.parse(repairListMarkers(text), { async: false, gfm: true, breaks: true });
  return replaceImageMarkers(
    replacePlaceholders(sanitizeHtmlFragment(typeof html === "string" ? html : "")),
    images,
    imageBase,
  );
}

/** renderRich renders an Ask answer as safe HTML, whatever format it came
 *  in: Markdown parsed by marked, HTML read as-is, both sanitized, then
 *  math and mermaid restored. The stream reruns it per delta, which cards
 *  this small take in stride. KaTeX is loaded first when the text may hold
 *  a formula: after that await the parse and replacement run synchronously,
 *  so two renders cannot interleave their collected formulas. */
export async function renderRich(text: string, images?: DocImage[], imageBase?: string): Promise<string> {
  if (MAY_HAVE_MATH.test(text) && detectFormat(text) !== "html") await loadKatex();
  return renderRichNow(text, images, imageBase) ?? "";
}

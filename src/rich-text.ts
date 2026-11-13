/**
 * Rich rendering of an Ask answer: detect whether the model answered in
 * Markdown or HTML, turn Markdown into HTML with marked — with LaTeX math
 * ($…$, $$…$$) rendered by KaTeX and mermaid code fences kept for diagram
 * rendering — and sanitize either with an allow-list before a card renders
 * it.
 *
 * marked passes raw HTML through, so its output — like an HTML answer —
 * goes through sanitizeHtmlFragment: only allow-listed tags, harmless
 * attributes and safe link/image URLs survive. Math and mermaid ride
 * through as plain-text placeholders and are replaced after sanitizing:
 * KaTeX's and mermaid's output is generated here, not by the model, so it
 * is safe by construction.
 */
import katex from "katex";
import "katex/dist/katex.min.css";
import { marked } from "marked";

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

/**
 * One math token, inline ($x^2$) or display ($$…$$). An inline formula has
 * no space just inside its dollars, so "$5 and $10" stays money.
 */
const mathExtension = {
  name: "lpMath",
  level: "inline" as const,
  start(src: string) {
    return src.indexOf("$");
  },
  tokenizer(this: TokenizerThis, src: string) {
    let m = /^\$\$([\s\S]+?)\$\$/.exec(src);
    if (m?.[1] !== undefined) {
      return { type: "lpMath", raw: m[0], tex: m[1], display: true };
    }
    m = /^\$([^$\n]+?)\$(?!\d)/.exec(src);
    const tex = m?.[1];
    if (m && tex && !/^\s|\s$/.test(tex)) {
      return { type: "lpMath", raw: m[0], tex, display: false };
    }
  },
  renderer(this: RendererThis, token: Token & { tex: string; display: boolean }) {
    const i = mathStore.push({ tex: token.tex, display: token.display }) - 1;
    return `<span>%%LP-MATH-${i}%%</span>`;
  },
};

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
  extensions: [mathExtension, mermaidExtension],
  renderer: {
    // Other code fences render as before, escaped, with their language.
    code({ text, lang }: { text: string; lang?: string }) {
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
const DROP_TAGS = new Set(["script", "style", "noscript", "template", "iframe", "frame", "frameset", "object", "embed", "applet", "form", "link", "meta", "base", "svg", "math"]);

/** sanitizeHtmlFragment keeps the safe markup of an HTML fragment: the
 *  allow-listed tags, a few harmless attributes, safe link and image URLs. */
export function sanitizeHtmlFragment(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");

  const clean = (el: Element) => {
    for (const child of [...el.children]) clean(child);
    const tag = el.tagName.toLowerCase();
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
    });
}

/** renderRich renders an Ask answer as safe HTML, whatever format it came
 *  in: Markdown parsed by marked, HTML read as-is, both sanitized, then
 *  math and mermaid restored. The stream reruns it per delta, which cards
 *  this small take in stride. */
export function renderRich(text: string): string {
  if (!text) return "";
  mathStore.length = 0;
  mermaidStore.length = 0;
  if (detectFormat(text) === "html") return sanitizeHtmlFragment(text);
  const html = marked.parse(text, { async: false, gfm: true, breaks: true });
  return replacePlaceholders(sanitizeHtmlFragment(typeof html === "string" ? html : ""));
}

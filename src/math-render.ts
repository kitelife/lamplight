/** LaTeX rendering for sanitized pages. The reader strips a page's scripts,
 *  so a page that expects KaTeX or MathJax to run would otherwise show the
 *  raw formulas. KaTeX loads on first use (see @/katex-runtime); when a page
 *  uses math, sanitizeHtml awaits it before calling in here. The matching
 *  stylesheet is inlined with absolute font URLs because the page lives in
 *  another document. */
import { loadedKatex, loadedKatexCss } from "@/katex-runtime";
import { applyTexColors, type PageTex } from "@/tex-macros";

const IGNORED_TAGS = new Set([
  "SCRIPT",
  "NOSCRIPT",
  "STYLE",
  "TEXTAREA",
  "PRE",
  "CODE",
  "OPTION",
  "KATEX",
  "MATH",
]);

// A diagram draws its own label formulas; running the page's math pass over
// its generated SVG text nodes would break them.
const IGNORED_CLASSES = new Set(["katex", "katex-display", "katex-html", "katex-mathml", "lpMermaid"]);

type Piece = { text: string } | { tex: string; display: boolean };

/** Display environments a page may write without delimiters, as MathJax
 *  processes them. KaTeX supports every one of these. */
const DISPLAY_ENVIRONMENTS = [
  "align",
  "align*",
  "aligned",
  "alignat",
  "alignat*",
  "alignedat",
  "gather",
  "gather*",
  "gathered",
  "equation",
  "equation*",
  "split",
  "cases",
  "array",
  "matrix",
  "pmatrix",
  "bmatrix",
  "Bmatrix",
  "vmatrix",
  "Vmatrix",
  "smallmatrix",
  "CD",
];

const BEGIN = /^\\begin\{([A-Za-z]+\*?)\}/;

/** environmentAt matches a bare display environment at start and returns
 *  its TeX and end offset. Nested copies of the same environment are
 *  matched by depth. */
function environmentAt(text: string, start: number): { tex: string; end: number } | null {
  const name = BEGIN.exec(text.slice(start))?.[1];
  if (!name || !DISPLAY_ENVIRONMENTS.includes(name)) return null;
  const open = `\\begin{${name}}`;
  const close = `\\end{${name}}`;
  let depth = 1;
  let i = start + open.length;
  while (i < text.length) {
    const nextOpen = text.indexOf(open, i);
    const nextClose = text.indexOf(close, i);
    if (nextClose < 0) return null;
    if (nextOpen >= 0 && nextOpen < nextClose) {
      depth++;
      i = nextOpen + open.length;
      continue;
    }
    depth--;
    i = nextClose + close.length;
    if (depth === 0) return { tex: text.slice(start, i), end: i };
  }
  return null;
}

const ENVIRONMENT_HINT = new RegExp(
  `\\\\begin\\{(?:${DISPLAY_ENVIRONMENTS.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\}`,
);

/** pageUsesMath reports whether a page asks for a client-side math renderer,
 *  or writes a display environment that MathJax would process bare. */
export function pageUsesMath(html: string): boolean {
  return (
    ENVIRONMENT_HINT.test(html) ||
    /(?:src|href)\s*=\s*["'][^"']*(?:katex|mathjax|tex-mml|tex-svg)[^"']*["']|class\s*=\s*["'][^"']*\bkatex(?:-display)?\b|renderMathInElement\s*\(|\bMathJax\s*[.=]|\bkatex\.(?:render|renderToString)\s*\(/i.test(
      html,
    )
  );
}

/** findClose returns the index of delimiter at or after start, skipping
 *  escaped characters and `$` inside braces, as KaTeX's auto-render does. */
function findClose(text: string, start: number, delimiter: string): number {
  let brace = 0;
  for (let i = start; i < text.length; i++) {
    if (brace === 0 && text.startsWith(delimiter, i)) return i;
    const ch = text[i];
    if (ch === "\\") i++;
    else if (ch === "{") brace++;
    else if (ch === "}" && brace > 0) brace--;
  }
  return -1;
}

/** splitAtDelimiters cuts one text node into plain text and formulas. An
 *  inline `$…$` formula has no whitespace just inside its dollars, so
 *  "costs $5 and $10" is not mistaken for one. */
function splitAtDelimiters(text: string): Piece[] {
  const pieces: Piece[] = [];
  let last = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      const env = environmentAt(text, i);
      if (env) {
        if (i > last) pieces.push({ text: text.slice(last, i) });
        pieces.push({ tex: env.tex, display: true });
        i = last = env.end;
        continue;
      }
      if (text[i + 1] === "(" || text[i + 1] === "[") {
        const close = text[i + 1] === "(" ? "\\)" : "\\]";
        const end = findClose(text, i + 2, close);
        if (end >= 0) {
          const tex = text.slice(i + 2, end);
          if (tex.trim()) {
            if (i > last) pieces.push({ text: text.slice(last, i) });
            pieces.push({ tex, display: close === "\\]" });
            i = last = end + 2;
            continue;
          }
        }
        i += 2;
        continue;
      }
      i += 2; // an escaped character, not a delimiter
      continue;
    }
    if (ch === "$") {
      if (text[i + 1] === "$") {
        const end = findClose(text, i + 2, "$$");
        if (end >= 0) {
          const tex = text.slice(i + 2, end);
          if (tex.trim()) {
            if (i > last) pieces.push({ text: text.slice(last, i) });
            pieces.push({ tex, display: true });
            i = last = end + 2;
            continue;
          }
        }
        i += 2;
        continue;
      }
      const end = findClose(text, i + 1, "$");
      if (end >= 0) {
        const tex = text.slice(i + 1, end);
        if (tex.trim() && !/^\s|\s$/.test(tex)) {
          if (i > last) pieces.push({ text: text.slice(last, i) });
          pieces.push({ tex, display: false });
          i = last = end + 1;
          continue;
        }
      }
    }
    i++;
  }
  if (last < text.length) pieces.push({ text: text.slice(last) });
  return pieces;
}

/** renderFormula turns LaTeX into KaTeX markup in doc's own document. The
 *  macros and custom colors the page defined travel with every formula. */
function renderFormula(doc: Document, tex: string, display: boolean, page: PageTex): Node | null {
  const katex = loadedKatex();
  if (!katex) return null;
  try {
    const html = katex.renderToString(applyTexColors(tex, page.colors), {
      displayMode: display,
      throwOnError: false,
      strict: "ignore",
      macros: page.macros,
    });
    const template = doc.createElement("template");
    template.innerHTML = html;
    return template.content;
  } catch {
    return null;
  }
}

/** mathNodes collects the text nodes outside ignored elements, before any
 *  of them are replaced, so the walk does not see its own output. */
function mathNodes(root: Node): Text[] {
  const found: Text[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (node.nodeValue) found.push(node as Text);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (IGNORED_TAGS.has(el.tagName)) return;
    for (const cls of IGNORED_CLASSES) {
      if (el.classList.contains(cls)) return;
    }
    for (const child of [...node.childNodes]) walk(child);
  };
  walk(root);
  return found;
}

/** renderMathInDocument replaces LaTeX in doc's text nodes with KaTeX
 *  markup, carrying the macros and colors the page defined. Returns how many
 *  formulas were rendered. */
export function renderMathInDocument(doc: Document, page: PageTex = { macros: {}, colors: {} }): number {
  let rendered = 0;
  for (const node of mathNodes(doc.body ?? doc.documentElement)) {
    const text = node.nodeValue ?? "";
    if (!text.includes("$") && !text.includes("\\")) continue;
    const pieces = splitAtDelimiters(text);
    if (!pieces.some((p) => "tex" in p)) continue;
    const parent = node.parentNode;
    if (!parent) continue;
    const frag = doc.createDocumentFragment();
    for (const piece of pieces) {
      if ("text" in piece) {
        frag.appendChild(doc.createTextNode(piece.text));
        continue;
      }
      const formula = renderFormula(doc, piece.tex, piece.display, page);
      if (formula) {
        rendered++;
        frag.appendChild(formula);
      } else {
        frag.appendChild(doc.createTextNode(piece.display ? `$$${piece.tex}$$` : `$${piece.tex}$`));
      }
    }
    parent.replaceChild(frag, node);
  }
  return rendered;
}

/** absoluteUrls makes stylesheet url() references resolve from the page's
 *  document, where relative paths point at the page, not the app. */
function absoluteUrls(css: string): string {
  return css.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (match, _quote: string, url: string) => {
    if (/^(?:data:|https?:|\/\/|#)/i.test(url)) return match;
    try {
      return `url("${new URL(url, document.baseURI).href}")`;
    } catch {
      return match;
    }
  });
}

/** mathStyle returns the KaTeX stylesheet for an injected page. The caller
 *  must have awaited @/katex-runtime's loadKatex already. */
export function mathStyle(doc: Document): HTMLStyleElement {
  const style = doc.createElement("style");
  // Reader mode takes the page's own sheets out; KaTeX's stays.
  style.id = "lp-math-style";
  const css = loadedKatexCss();
  style.textContent = css ? absoluteUrls(css) : "";
  return style;
}

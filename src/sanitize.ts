import { loadKatex } from "@/katex-runtime";
import { mathStyle, pageUsesMath, renderMathInDocument } from "@/math-render";
import { extractPageTex } from "@/tex-macros";
import { dropEmptyBlocks, stripStrayBreaks } from "@/html-clean";
import {
  URL_ATTRS,
  isSafeAttrName,
  isSafeCss,
  isSafeDocumentUrl,
  isUnsafeSrcset,
} from "@/sanitize-rules";

/** Styles injected into sanitized documents so shared marks render there. */
const DOC_MARK_CSS = `
  mark.lp-mark {
    background: color-mix(in srgb, var(--lp-mark-color, var(--lp-accent, #8b7cf8)) 24%, transparent);
    color: inherit;
    border-radius: 2px;
    padding: 0 1px;
    cursor: pointer;
    transition: background .15s ease, text-decoration-color .15s ease;
  }
  mark.lp-mark.lp-active {
    background: color-mix(in srgb, var(--lp-mark-color, var(--lp-accent, #8b7cf8)) 48%, transparent);
  }
  :root[data-mark-style="underline"] mark.lp-mark {
    background: none;
    border-radius: 0;
    padding: 0;
    text-decoration: underline;
    text-decoration-color: color-mix(in srgb, var(--lp-mark-color, var(--lp-accent, #8b7cf8)) 72%, transparent);
    text-decoration-thickness: 2px;
    text-underline-offset: .18em;
  }
  :root[data-mark-style="underline"] mark.lp-mark.lp-active {
    background: none;
    text-decoration-color: var(--lp-mark-color, var(--lp-accent, #8b7cf8));
    text-decoration-thickness: 3px;
  }
`;

/** Elements removed with all their content: active, scripted or
 *  interactive parts of the page the reader never needs. */
const DROP_TAGS = new Set([
  "script", "noscript", "template", "iframe", "frame", "frameset", "object",
  "embed", "applet", "meta", "base", "button", "select", "textarea",
  "option", "optgroup", "datalist", "canvas", "dialog", "marquee", "audio",
  "animate", "animatemotion", "animatetransform", "set", "discard",
]);

/** Elements kept as written. Anything not listed (and not in DROP_TAGS) is
 *  unwrapped: its children stay, the unknown wrapper disappears. */
const KEEP_TAGS = new Set([
  "html", "head", "body", "title", "link", "style",
  "a", "abbr", "address", "article", "aside", "b", "bdi", "bdo", "blockquote",
  "br", "caption", "cite", "code", "col", "colgroup", "data", "dd", "del", "input",
  "details", "dfn", "div", "dl", "dt", "em", "figcaption", "figure", "footer",
  "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "hr", "i", "img",
  "ins", "kbd", "label", "li", "mark", "menu", "nav", "ol", "p", "picture", "pre",
  // <main> is often a page's own scroll container; unwrapping it drops the
  // height and overflow that let the page scroll.
  "main",
  "q", "rp", "rt", "ruby", "s", "samp", "section", "small", "source", "span",
  "strike", "strong", "sub", "summary", "sup", "table", "tbody", "td", "tfoot",
  "th", "thead", "time", "tr", "track", "u", "ul", "var", "video", "wbr",
  // Inline SVG and MathML: kept for diagrams and formulas, with their own
  // script/animation elements already removed above.
  "svg", "g", "defs", "symbol", "use", "path", "rect", "circle", "ellipse",
  "line", "polyline", "polygon", "text", "tspan", "textpath", "desc", "marker",
  "pattern", "lineargradient", "radialgradient", "stop", "clippath", "mask",
  "filter", "feblend", "fecolormatrix", "fecomponenttransfer", "fecomposite",
  "feconvolvematrix", "fediffuselighting", "fedisplacementmap", "fedistantlight",
  "fedropshadow", "feflood", "fefunca", "fefuncb", "fefuncg", "fefuncr",
  "fegaussianblur", "feimage", "femerge", "femergenode", "femorphology",
  "feoffset", "fepointlight", "fespecularlighting", "fespotlight", "fetile",
  "feturbulence", "image", "foreignobject", "switch", "view",
  "math", "mi", "mn", "mo", "ms", "mtext", "mrow", "mfrac", "msqrt", "mroot",
  "mstyle", "mspace", "mpadded", "menclose", "msub", "msup", "msubsup",
  "munder", "mover", "munderover", "mmultiscripts", "mprescripts", "none",
  "mtable", "mtr", "mtd", "mlabeledtr", "maction", "semantics", "annotation",
  "annotation-xml", "mglyph", "merror", "phantom",
]);

/** Random nonce for the one inline script the sanitized page runs. */
function randomNonce(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/** The relay is the one script the sanitized page runs (the sandbox gets
 *  allow-scripts for it). WebKit does not deliver events from a sandboxed
 *  frame to listeners the parent attached to its document, so the page
 *  itself forwards what the reader needs — selection releases, presses,
 *  right-clicks, scrolls, link clicks — to the parent, which listens here
 *  (html-view).
 *  It runs early in <head>, calls only window.parent.__lpFrameEvent,
 *  resolves links against the injected <base>, and reveals media whose
 *  fade-in script was stripped. */
const RELAY_SRC = `
(function () {
  "use strict";
  function relay(type, detail) {
    try {
      var p = window.parent;
      if (p && p !== window && typeof p.__lpFrameEvent === "function") {
        p.__lpFrameEvent(window.frameElement, type, detail || {});
      }
    } catch (err) {}
  }
  document.addEventListener("mouseup", function () { relay("mouseup"); });
  document.addEventListener("keyup", function (e) {
    if (e.shiftKey && e.key.lastIndexOf("Arrow", 0) === 0) relay("keyup");
  });
  document.addEventListener("mousedown", function (e) {
    var t = e.target;
    relay("mousedown", { mark: !!(t && t.closest && t.closest("mark.lp-mark")) });
  });
  document.addEventListener("contextmenu", function (e) {
    e.preventDefault();
    relay("contextmenu", { x: e.clientX, y: e.clientY });
  });
  // Files dragged in from Finder and dropped on the frame are the app's to
  // open. Left unhandled, the engine navigates the window to the file's URL
  // and replaces the reader with its raw source. The app's own drop listener
  // only sees drops on its document, so the frame cancels the drop here and
  // hands the files to the parent, which replays it there.
  function hasFiles(e) {
    var dt = e.dataTransfer;
    if (!dt) return false;
    if (dt.files && dt.files.length) return true;
    var types = dt.types;
    if (!types) return false;
    for (var i = 0; i < types.length; i++) {
      if (types[i] === "Files") return true;
    }
    return false;
  }
  document.addEventListener("dragover", function (e) {
    if (hasFiles(e)) e.preventDefault();
  }, true);
  document.addEventListener("drop", function (e) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    var files = [];
    var list = e.dataTransfer && e.dataTransfer.files;
    if (list) for (var i = 0; i < list.length; i++) files.push(list[i]);
    relay("filedrop", { files: files, x: e.clientX, y: e.clientY });
  }, true);
  document.addEventListener("wheel", function (e) {
    if (!e.ctrlKey) return;
    e.preventDefault();
    relay("zoom", { delta: e.deltaY });
  }, { passive: false });
  document.addEventListener("gesturestart", function (e) {
    e.preventDefault();
    relay("gesturestart");
  }, { passive: false });
  document.addEventListener("gesturechange", function (e) {
    e.preventDefault();
    relay("gesturechange", { scale: e.scale });
  }, { passive: false });
  window.addEventListener("scroll", function () { relay("scroll"); }, { passive: true });
  document.addEventListener("click", function (e) {
    var t = e.target;
    var mark = t && t.closest ? t.closest("mark.lp-mark") : null;
    if (mark) {
      relay("mark", { id: mark.getAttribute("data-lp-id") });
      return;
    }
    var a = t && t.closest ? t.closest("a") : null;
    if (!a) return;
    var href = a.getAttribute("href");
    if (!href) return;
    if (href.charAt(0) === "#") {
      // A link to a heading in the same document scrolls there. Left to the
      // browser, it would navigate the frame to the document's own address
      // (the injected <base>) and show its source instead of the page.
      e.preventDefault();
      var id = href.slice(1);
      try { id = decodeURIComponent(id); } catch (err) {}
      var target = id ? document.getElementById(id) : null;
      if (target && target.scrollIntoView) target.scrollIntoView({ block: "start" });
      else if (!id || id === "top") window.scrollTo(0, 0);
      return;
    }
    e.preventDefault();
    var abs = "";
    try { abs = new URL(href, document.baseURI).toString(); } catch (err) { return; }
    if (/^https?:/i.test(abs)) relay("openlink", { href: abs });
  }, true);
  function fitMathDiagrams() {
    var diagrams = document.querySelectorAll(".lpMathDiagram");
    for (var i = 0; i < diagrams.length; i++) {
      var el = diagrams[i];
      var svg = el.querySelector("svg");
      if (!svg) continue;
      var vb = svg.viewBox && svg.viewBox.baseVal;
      var natural = vb && vb.width > 0 ? vb.width : parseFloat(svg.getAttribute("width")) || 0;
      var shown = svg.getBoundingClientRect().width;
      if (natural > 0 && shown > 0) el.style.setProperty("--lp-math-scale", String(shown / natural));
    }
  }
  function watchMathDiagrams() {
    fitMathDiagrams();
    window.addEventListener("resize", fitMathDiagrams);
    if (typeof ResizeObserver === "function") {
      var observer = new ResizeObserver(fitMathDiagrams);
      var diagrams = document.querySelectorAll(".lpMathDiagram");
      for (var i = 0; i < diagrams.length; i++) observer.observe(diagrams[i]);
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", watchMathDiagrams);
  else watchMathDiagrams();
  // Sites often fade media in from opacity:0 once their script observer or
  // loader runs. The sanitized page strips those scripts, so a loaded image
  // would stay invisible forever. Reveal media that finished loading and is
  // still fully transparent; lazy ones are caught when their load fires.
  function revealHiddenMedia() {
    var media = document.querySelectorAll("img, video");
    for (var i = 0; i < media.length; i++) {
      var el = media[i];
      var loaded = el.tagName === "IMG" ? el.complete && el.naturalWidth > 0 : el.readyState >= 2;
      if (!loaded) continue;
      try {
        if (getComputedStyle(el).opacity === "0") el.style.setProperty("opacity", "1", "important");
      } catch (err) {}
    }
  }
  document.addEventListener("load", revealHiddenMedia, true);
  window.addEventListener("load", revealHiddenMedia);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", revealHiddenMedia);
  else revealHiddenMedia();
  document.addEventListener("submit", function (e) { e.preventDefault(); }, true);
})();
`;

/** cleanDom walks the parsed document and keeps only allow-listed
 *  elements and safe attributes. */
function cleanDom(doc: Document): void {
  const root = doc.documentElement;
  if (!root) return;
  const cleanElement = (el: Element): void => {
    const tag = el.localName.toLowerCase();
    if (DROP_TAGS.has(tag)) {
      el.remove();
      return;
    }
    if (tag === "link") {
      const rel = (el.getAttribute("rel") ?? "").toLowerCase();
      const href = el.getAttribute("href") ?? "";
      if (!rel.includes("stylesheet") || !isSafeDocumentUrl("link", "href", href)) {
        el.remove();
        return;
      }
      cleanAttrs(el, tag);
      return;
    }
    for (const child of Array.from(el.children)) cleanElement(child);
    if (!KEEP_TAGS.has(tag)) {
      el.replaceWith(...Array.from(el.childNodes));
      return;
    }
    cleanAttrs(el, tag);
  };
  for (const child of Array.from(root.children)) cleanElement(child);
  cleanAttrs(root, root.localName.toLowerCase());
}

/** cleanAttrs removes event handlers, dangerous attributes and unsafe
 *  URLs or CSS from one kept element. */
function cleanAttrs(el: Element, tag: string): void {
  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase();
    if (!isSafeAttrName(name)) {
      el.removeAttribute(attr.name);
      continue;
    }
    if (name === "style") {
      if (!isSafeCss(attr.value)) el.removeAttribute(attr.name);
      continue;
    }
    if (name === "srcset" || name === "imagesrcset") {
      if (isUnsafeSrcset(attr.value)) el.removeAttribute(attr.name);
      continue;
    }
    if (URL_ATTRS.has(name) && !isSafeDocumentUrl(tag, name, attr.value)) {
      el.removeAttribute(attr.name);
    }
  }
  if (tag === "input") {
    const type = (el.getAttribute("type") ?? "").toLowerCase();
    if (type !== "checkbox" && type !== "radio") el.remove();
    return;
  }
  if (tag === "style") {
    if (!isSafeCss(el.textContent ?? "")) el.remove();
  }
}

/** Options that adjust what a sanitized document gets. */
export interface SanitizeOptions {
  /** Render `$…$` formulas even when the page asks for no math renderer.
   *  A Markdown document carries formulas as text and has no script, so it
   *  turns this on. Default: render only when the page calls for it. */
  math?: boolean;
}

/**
 * sanitizeHtml parses fetched HTML, strips everything active (scripts, event
 * handlers, meta refresh, non-stylesheet links), injects a <base> so relative
 * URLs resolve, and returns a document ready for the sandboxed iframe. A
 * page that uses math loads KaTeX first, so the renderer stays out of the
 * startup path for pages that never need it.
 */
export async function sanitizeHtml(
  html: string,
  baseUrl: string,
  opts: SanitizeOptions = {},
): Promise<string> {
  const wantsMath = opts.math ?? pageUsesMath(html);
  if (wantsMath) await loadKatex();
  const doc = new DOMParser().parseFromString(html, "text/html");
  // Read the page's TeX macros and custom colors before the scripts that
  // define them are stripped below.
  const pageTex = extractPageTex(doc);

  // Declarative shadow DOM: a browser attaches shadowrootmode templates to
  // their hosts while parsing, but DOMParser leaves them inert. Move their
  // content into the host so it survives the template removal below.
  doc.querySelectorAll<HTMLTemplateElement>("template[shadowrootmode], template[shadowroot]").forEach((tpl) => {
    const host = tpl.parentElement;
    if (!host) {
      tpl.remove();
      return;
    }
    while (tpl.content.firstChild) host.appendChild(tpl.content.firstChild);
    tpl.remove();
  });

  cleanDom(doc);

  const nonce = randomNonce();
  const csp = doc.createElement("meta");
  csp.setAttribute("http-equiv", "Content-Security-Policy");
  csp.setAttribute(
    "content",
    [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      "style-src 'unsafe-inline' http: https: data:",
      "img-src http: https: data: blob:",
      "media-src http: https: data: blob:",
      "font-src http: https: data:",
      "connect-src 'none'",
      "frame-src 'none'",
      "object-src 'none'",
      "form-action 'none'",
      "worker-src 'none'",
    ].join("; "),
  );
  doc.head.prepend(csp);

  const base = doc.createElement("base");
  base.href = baseUrl;
  doc.head.insertBefore(base, csp.nextSibling);

  const relay = doc.createElement("script");
  relay.setAttribute("nonce", nonce);
  relay.textContent = RELAY_SRC;
  doc.head.insertBefore(relay, base.nextSibling);

  const style = doc.createElement("style");
  // Reader mode takes the page's own sheets out; the ones the reader
  // injected keep their look, so they carry an lp- id.
  style.id = "lp-mark-style";
  style.textContent = DOC_MARK_CSS;
  doc.head.appendChild(style);

  // The page's own KaTeX/MathJax script was stripped above; render the
  // formulas here so the reader shows math instead of LaTeX source.
  if (wantsMath) {
    renderMathInDocument(doc, pageTex);
    doc.head.appendChild(mathStyle(doc));
  }

  // Model-generated pages (and exports) space blocks with <br> and empty
  // paragraphs; in the reader those show, and copy, as extra blank lines.
  // Empty boxes are left alone here: on a fetched page they may be layout.
  stripStrayBreaks(doc.body);
  dropEmptyBlocks(doc.body, "p");

  return "<!DOCTYPE html>" + doc.documentElement.outerHTML;
}

/** extractTitle pulls the <title> out of raw HTML, before sanitizing. */
export function extractTitle(html: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!m?.[1]) return "";
  const title = m[1].replace(/\s+/g, " ").trim();
  return title.length > 120 ? title.slice(0, 120) : title;
}

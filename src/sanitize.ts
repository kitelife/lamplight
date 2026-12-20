import { loadKatex } from "@/katex-runtime";
import { mathStyle, pageUsesMath, renderMathInDocument } from "@/math-render";
import { extractPageTex } from "@/tex-macros";
import { dropEmptyBlocks, stripStrayBreaks } from "@/html-clean";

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

const DROP_TAGS = "script, noscript, template, iframe, frame, frameset, object, embed, applet";

/** The URL schemes that run code when navigated to. */
const DANGEROUS_SCHEMES = ["javascript:", "jscript:", "livescript:", "vbscript:"];

/** Reports an attribute value that would run code when navigated to. The
 *  parser has already decoded entities; URL parsing strips tabs and
 *  newlines, so a scheme can hide behind them. */
function isScriptUrl(value: string): boolean {
  const v = value.replace(/[\t\n\r]/g, "").trim().toLowerCase();
  return DANGEROUS_SCHEMES.some((s) => v.startsWith(s));
}

/** The relay is the one script the sanitized page runs (the sandbox gets
 *  allow-scripts for it). WebKit does not deliver events from a sandboxed
 *  frame to listeners the parent attached to its document, so the page
 *  itself forwards what the reader needs — selection releases, presses,
 *  right-clicks, scrolls, link clicks — to the parent, which listens here
 *  (html-view).
 *  It runs early in <head>, calls only window.parent.__lpFrameEvent, and
 *  resolves links against the injected <base>. */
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
  document.addEventListener("submit", function (e) { e.preventDefault(); }, true);
})();
`;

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

  doc.querySelectorAll(DROP_TAGS).forEach((el) => el.remove());

  doc.querySelectorAll("base").forEach((el) => el.remove());
  doc.querySelectorAll("link").forEach((el) => {
    const rel = (el.getAttribute("rel") ?? "").toLowerCase();
    if (!rel.includes("stylesheet")) el.remove();
  });
  doc.querySelectorAll("meta").forEach((el) => {
    const he = (el.getAttribute("http-equiv") ?? "").toLowerCase();
    if (he === "refresh" || he === "content-security-policy") el.remove();
  });

  doc.querySelectorAll("*").forEach((el) => {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
        continue;
      }
      if ((name === "href" || name === "src" || name === "xlink:href") && isScriptUrl(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
  });

  const base = doc.createElement("base");
  base.href = baseUrl;
  doc.head.prepend(base);

  const relay = doc.createElement("script");
  relay.textContent = RELAY_SRC;
  doc.head.prepend(relay);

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

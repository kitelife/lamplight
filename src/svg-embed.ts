/**
 * SVG diagrams in an answer and in a result card. A model may draw with
 * SVG — inline in an HTML answer or in a ```svg fence. A diagram is shown
 * as an <img> of a data: URL, so the browser renders it in its isolated
 * image context: scripts do not run, external resources are not fetched,
 * and the diagram's own <style> cannot reach the app. That isolation is
 * why this markup needs no allow-list of its own, unlike the rest of an
 * answer.
 *
 * A drawing of the document's own travels differently: the page's CSS
 * painted it, and the markup alone does not, so it is snapshotted (see
 * snapshotSvg) before it goes to a card.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

/** The URL schemes a link in a drawing may keep. */
const SAFE_LINK = /^(?:https?:|mailto:)/i;

/** svgDataUrl embeds one SVG document in a URL an <img> can show. */
function svgDataUrl(svg: Element): string {
  const clone = svg.cloneNode(true) as Element;
  if (!clone.hasAttribute("xmlns")) clone.setAttribute("xmlns", SVG_NS);
  // The image element owns the size: the drawing inside keeps only its
  // aspect ratio. A percentage width or height on the root would resolve
  // against the image box and collapse it to the 300×150 default.
  const style = clone.getAttribute("style");
  if (style) {
    const cleaned = style.replace(/(?:^|;)\s*(?:width|height)\s*:[^;]*/gi, "").trim();
    if (cleaned) clone.setAttribute("style", cleaned);
    else clone.removeAttribute("style");
  }
  const percent = (value: string | null) => !!value && value.trim().endsWith("%");
  if (percent(clone.getAttribute("width")) || percent(clone.getAttribute("height"))) {
    clone.removeAttribute("width");
    clone.removeAttribute("height");
  }
  if (!clone.hasAttribute("width") && !clone.hasAttribute("height")) {
    const box = (clone.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
    const width = box[2];
    const height = box[3];
    if (box.length === 4 && width! > 0 && height! > 0) {
      clone.setAttribute("width", String(width));
      clone.setAttribute("height", String(height));
    }
  }
  const source = new XMLSerializer().serializeToString(clone);
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`;
}

/** svgImg builds the image that shows a diagram, in the given document. */
export function svgImg(doc: Document, svg: Element): HTMLImageElement {
  const img = doc.createElement("img");
  img.className = "lpSvg";
  img.setAttribute("alt", "SVG 图");
  img.setAttribute("src", svgDataUrl(svg));
  return img;
}

/** scrubSvg strips what a drawing can smuggle into the app once it is
 *  shown outside the sandboxed page: scripts, the tags that reach out of
 *  the drawing, inline event handlers, its stylesheet (whose rules could
 *  leak into the card) and links that run code when clicked. A Graphviz
 *  diagram is scrubbed the same way before the reader shows it. */
export function scrubSvg(svg: Element): void {
  svg
    .querySelectorAll("script, style, iframe, frame, frameset, object, embed, applet, form, link, meta, base")
    .forEach((el) => el.remove());
  for (const el of [svg, ...svg.querySelectorAll("*")]) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name !== "href" && name !== "xlink:href") continue;
      const value = attr.value.replace(/[\t\n\r]/g, "").trim();
      if (!SAFE_LINK.test(value)) {
        el.removeAttribute(attr.name);
        continue;
      }
      // A card's click handling looks for the plain href to open a link in
      // the system browser; a drawing may write only the namespaced one.
      if (name === "xlink:href") el.setAttribute("href", value);
    }
  }
}

/** The presentation properties a snapshot bakes into the copy: what a
 *  page's CSS can decide about how a drawing paints. */
const SVG_PAINT = [
  "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width",
  "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "stroke-dashoffset",
  "stroke-opacity", "color", "opacity", "visibility", "display",
  "font-family", "font-size", "font-style", "font-weight", "letter-spacing",
  "text-anchor", "dominant-baseline", "paint-order", "vector-effect",
  "stop-color", "stop-opacity", "filter", "clip-path", "clip-rule", "mask",
  "transform",
];

/** The properties a copy inherits from its parent: where a value is the
 *  same all the way up, the copy reproduces it and nothing must be baked. */
const SVG_INHERITED = new Set([
  "color", "font-family", "font-size", "font-style", "font-weight",
  "letter-spacing", "text-anchor", "dominant-baseline", "visibility",
]);

/** The initial values of the properties that do not inherit: the copy
 *  computes them again where nothing is baked. */
const SVG_INITIAL: Record<string, string> = {
  "fill": "rgb(0, 0, 0)", "fill-opacity": "1", "fill-rule": "nonzero",
  "stroke": "none", "stroke-width": "1px", "stroke-linecap": "butt",
  "stroke-linejoin": "miter", "stroke-dasharray": "none",
  "stroke-dashoffset": "0px", "stroke-opacity": "1", "opacity": "1",
  "display": "inline", "paint-order": "normal", "vector-effect": "none",
  "stop-color": "rgb(0, 0, 0)", "stop-opacity": "1", "filter": "none",
  "clip-path": "none", "clip-rule": "nonzero", "mask": "none",
  "transform": "none",
};

/** samePaint compares computed values across engines: one writes "0", the
 *  other "0px", and both mean the same paint. */
function samePaint(a: string, b: string): boolean {
  return a === b || a.replace(/px$/, "") === b.replace(/px$/, "");
}

/** snapshotSvg copies a live drawing so it paints the same away from the
 *  page it came from. The styles the page's CSS computed for it are baked
 *  into the copy (a class-styled or currentColor drawing keeps neither
 *  once the markup travels), and its rendered size becomes its own where
 *  CSS was sizing it. Whatever a script, a handler or a stylesheet could
 *  do is scrubbed, so the copy is safe to show in a card. */
export function snapshotSvg(svg: Element): Element {
  const clone = svg.cloneNode(true) as Element;
  const live = [svg, ...svg.querySelectorAll("*")];
  const copy = [clone, ...clone.querySelectorAll("*")];
  const view = svg.ownerDocument.defaultView;
  if (view) {
    const seen = new Map<Element, CSSStyleDeclaration>();
    const styleOf = (el: Element): CSSStyleDeclaration => {
      let style = seen.get(el);
      if (!style) {
        style = view.getComputedStyle(el);
        seen.set(el, style);
      }
      return style;
    };
    for (let i = 0; i < live.length; i++) {
      const el = live[i]!;
      const own = styleOf(el);
      // Only the drawing's root keeps everything: the copy lands in a card
      // whose own text settings must not reach it. Below the root, a value
      // the copy reproduces by inheritance or by default stays unbaked.
      const parent = el === svg ? null : el.parentElement ? styleOf(el.parentElement) : null;
      const baked: string[] = [];
      const previous = copy[i]!.getAttribute("style");
      if (previous) baked.push(previous.replace(/;+\s*$/, ""));
      for (const prop of SVG_PAINT) {
        const value = own.getPropertyValue(prop);
        if (!value) continue;
        const initial = SVG_INITIAL[prop];
        if (initial !== undefined && samePaint(value, initial)) continue;
        if (parent && SVG_INHERITED.has(prop) && samePaint(value, parent.getPropertyValue(prop))) continue;
        baked.push(`${prop}: ${value}`);
      }
      if (baked.length) copy[i]!.setAttribute("style", baked.join("; "));
    }
  }
  // The rendered size becomes the drawing's own: a page sizes with CSS,
  // which the copy leaves behind. A numeric size the markup set stands.
  const rect = svg.getBoundingClientRect();
  for (const dim of ["width", "height"] as const) {
    const attr = (clone.getAttribute(dim) ?? "").trim();
    if (rect[dim] > 0 && !/^\d+(?:\.\d+)?$/.test(attr)) {
      clone.setAttribute(dim, String(Math.round(rect[dim])));
    }
  }
  if (!clone.hasAttribute("xmlns")) clone.setAttribute("xmlns", SVG_NS);
  scrubSvg(clone);
  return clone;
}

/** renderSvgSource renders a ```svg fence. A diagram the stream has not
 *  closed yet returns null, so the caller keeps showing its source until the
 *  whole drawing has arrived. */
export function renderSvgSource(source: string): string | null {
  if (!/<\/svg\s*>/i.test(source)) return null;
  const doc = new DOMParser().parseFromString(source, "text/html");
  const svg = doc.querySelector("svg");
  return svg ? svgImg(doc, svg).outerHTML : null;
}

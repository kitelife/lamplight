/**
 * SVG diagrams in an answer. A model may draw with SVG — inline in an HTML
 * answer or in a ```svg fence. A diagram is shown as an <img> of a data:
 * URL, so the browser renders it in its isolated image context: scripts do
 * not run, external resources are not fetched, and the diagram's own <style>
 * cannot reach the app. That isolation is why this markup needs no
 * allow-list of its own, unlike the rest of an answer.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

/** svgDataUrl embeds one SVG document in a URL an <img> can show. */
function svgDataUrl(svg: Element): string {
  const clone = svg.cloneNode(true) as Element;
  if (!clone.hasAttribute("xmlns")) clone.setAttribute("xmlns", SVG_NS);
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

/** renderSvgSource renders a ```svg fence. A diagram the stream has not
 *  closed yet returns null, so the caller keeps showing its source until the
 *  whole drawing has arrived. */
export function renderSvgSource(source: string): string | null {
  if (!/<\/svg\s*>/i.test(source)) return null;
  const doc = new DOMParser().parseFromString(source, "text/html");
  const svg = doc.querySelector("svg");
  return svg ? svgImg(doc, svg).outerHTML : null;
}

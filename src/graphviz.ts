/**
 * Graphviz diagrams for Markdown documents. A ```dot fence is left in the
 * sanitized page as its source; this module swaps each for the SVG Graphviz
 * draws. Graphviz is compiled to WebAssembly and loaded lazily, so the
 * app's main bundle does not carry it.
 */
import type { Viz } from "@viz-js/viz";

/** The renderer, created once even when several documents ask at once. */
let vizPromise: Promise<Viz> | null = null;

function loadViz(): Promise<Viz> {
  vizPromise ??= import("@viz-js/viz").then(({ instance }) => instance());
  return vizPromise;
}

/** The marker a Markdown document puts on each ```dot fence. */
const PLACEHOLDER = "[data-lp-graphviz]";

/** The URL schemes a link in a diagram may keep. */
const SAFE_LINK = /^(?:https?:|mailto:)/i;

/** The colors are drawn as this placeholder and become currentColor after,
 *  so the drawing follows the reading theme without a filter layer or a
 *  redraw when the reader switches appearance. */
const PLACEHOLDER_COLOR = "#010203";

/** scrubSvg strips what a DOT source can smuggle into the rendered SVG:
 *  scripts, inline event handlers and links that run code when clicked. The
 *  sanitizer never saw this SVG — Graphviz generated it in the parent
 *  document and the reader injects it afterwards. */
function scrubSvg(svg: Element): void {
  svg.querySelectorAll("script").forEach((el) => el.remove());
  svg.querySelectorAll("*").forEach((el) => {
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
      // The reader's relay looks for the plain href to open a clicked link
      // in the system browser; Graphviz writes only the namespaced one.
      if (name === "xlink:href") el.setAttribute("href", value);
    }
  });
}

/** paintCurrentColor turns the placeholder into currentColor, which the
 *  document's own text color resolves for both appearances. */
function paintCurrentColor(svg: Element): void {
  const placeholder = PLACEHOLDER_COLOR.toLowerCase();
  const paint = ["fill", "stroke", "color", "stop-color"];
  for (const el of [svg, ...svg.querySelectorAll("*")]) {
    for (const attr of paint) {
      const value = el.getAttribute(attr);
      if (value && value.trim().toLowerCase() === placeholder) el.setAttribute(attr, "currentColor");
    }
  }
}

/** drawOptions paints the drawing with the placeholder color while Graphviz
 *  renders it: no filter sits over the SVG afterwards, and the page's text
 *  color reaches it through currentColor. */
function drawOptions() {
  return {
    graphAttributes: { bgcolor: "transparent", color: PLACEHOLDER_COLOR, fontcolor: PLACEHOLDER_COLOR },
    nodeAttributes: { color: PLACEHOLDER_COLOR, fontcolor: PLACEHOLDER_COLOR },
    edgeAttributes: { color: PLACEHOLDER_COLOR, fontcolor: PLACEHOLDER_COLOR },
  };
}

/** renderGraphvizInDocument draws the diagrams of a sanitized document in
 *  place. A fence that does not parse keeps its source visible and is marked
 *  as failed, so a retry does not try it again. */
export async function renderGraphvizInDocument(doc: Document): Promise<void> {
  const nodes = [...doc.querySelectorAll<HTMLElement>(PLACEHOLDER)].filter(
    (node) => !node.hasAttribute("data-lp-graphviz-ready") && !node.hasAttribute("data-lp-graphviz-error"),
  );
  if (nodes.length === 0) return;
  // Claim the nodes before awaiting the renderer: a second pass must not
  // draw the same diagram twice while the renderer is still loading.
  for (const node of nodes) node.setAttribute("data-lp-graphviz-ready", "");
  let viz: Viz;
  try {
    viz = await loadViz();
  } catch {
    // The renderer could not load; leave the source visible and let a
    // later pass try again.
    for (const node of nodes) node.removeAttribute("data-lp-graphviz-ready");
    return;
  }
  for (const node of nodes) {
    if (!node.isConnected) continue;
    const src = node.textContent ?? "";
    if (!src.trim()) continue;
    try {
      const svg = viz.renderSVGElement(src, drawOptions());
      scrubSvg(svg);
      paintCurrentColor(svg);
      node.replaceChildren(node.ownerDocument.importNode(svg, true));
    } catch {
      node.setAttribute("data-lp-graphviz-error", "");
    }
  }
}

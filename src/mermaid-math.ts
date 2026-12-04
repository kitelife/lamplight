/**
 * LaTeX inside Mermaid labels. Pele leaves a `$$…$$` label as source text
 * unless the caller supplies a math resolver; that resolver lives in
 * `@/mermaid-math-katex`, which loads on demand beside Pele. This module
 * keeps the KaTeX-free parts — normalizing inline formulas and flattening
 * Pele's math markup — so importing it never pulls the math renderer in.
 *
 * Models also write inline `$…$` in a label, which Mermaid's own math syntax
 * (and Pele) does not read: normalizeMermaidMath turns those formulas into
 * the `$$…$$` form before rendering.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

/** A pure translation, the only transform Pele puts on its groups. */
const TRANSLATE = /^translate\(\s*(-?(?:\d+\.?\d*|\.\d+))(?:[\s,]+(-?(?:\d+\.?\d*|\.\d+)))?\s*\)$/;

/** translateOf returns an element's translation, or null for any other
 *  transform (which this repair cannot compose). */
function translateOf(el: Element): { x: number; y: number } | null {
  const transform = el.getAttribute("transform");
  if (!transform) return { x: 0, y: 0 };
  const m = TRANSLATE.exec(transform.trim());
  if (!m) return null;
  return { x: Number(m[1]), y: m[2] ? Number(m[2]) : 0 };
}

/**
 * flattenForeignObjects moves each math `<foreignObject>` to the SVG root
 * with its ancestors' translations folded into x and y. WKWebView ignores a
 * transformed `<g>` around foreignObject content, which piles every formula
 * at the diagram's top-left corner; at the root there is no transform left
 * to ignore. Groups carrying any other transform are left untouched.
 */
export function flattenForeignObjects(svg: string): string {
  if (!svg.includes("<foreignObject")) return svg;
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = doc.documentElement;
  if (!root || root.getElementsByTagName("parsererror").length > 0) return svg;
  const objects = [...root.getElementsByTagName("foreignObject")];
  if (objects.length === 0) return svg;

  const layer = doc.createElementNS(SVG_NS, "g");
  layer.setAttribute("class", "pele-math-layer");
  for (const fo of objects) {
    let x = Number(fo.getAttribute("x")) || 0;
    let y = Number(fo.getAttribute("y")) || 0;
    let flat = true;
    for (let el = fo.parentElement; el && el !== root; el = el.parentElement) {
      const t = translateOf(el);
      if (!t) {
        flat = false;
        break;
      }
      x += t.x;
      y += t.y;
    }
    if (!flat) continue;
    fo.setAttribute("x", String(x));
    fo.setAttribute("y", String(y));
    layer.appendChild(fo);
  }
  if (layer.childElementCount === 0) return svg;
  root.appendChild(layer);
  return new XMLSerializer().serializeToString(root);
}

/** Markup that belongs to the diagram, not to a formula: a pair of dollars
 *  that straddles a quote, a bracket, a pipe or an arrow is not math. */
const NOT_LABEL_MATH = /["\[\]|<>;\n]/;

/** normalizeMermaidMath quotes inline `$…$` formulas as `$$…$$`, the form
 *  Pele reads; `$$…$$` blocks, escaped dollars and likely money (`$5 and
 *  $10`) are left alone. */
export function normalizeMermaidMath(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      out += source.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch !== "$") {
      out += ch;
      i++;
      continue;
    }
    if (source[i + 1] === "$") {
      const end = source.indexOf("$$", i + 2);
      if (end >= 0) {
        out += source.slice(i, end + 2);
        i = end + 2;
        continue;
      }
      out += "$$";
      i += 2;
      continue;
    }
    const end = source.indexOf("$", i + 1);
    const lineEnd = source.indexOf("\n", i + 1);
    if (end > i + 1 && (lineEnd < 0 || end < lineEnd)) {
      const tex = source.slice(i + 1, end);
      // No whitespace just inside the dollars: that is how money reads.
      if (tex.trim() === tex && !NOT_LABEL_MATH.test(tex)) {
        out += `$$${tex}$$`;
        i = end + 1;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

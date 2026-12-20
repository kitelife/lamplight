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

/** One math label lifted out of the SVG, in the diagram's own units. */
interface MathLabel {
  x: number;
  y: number;
  width: number;
  height: number;
  size: number;
  html: string;
}

/** labelOf folds an FO's ancestors' translations into its x and y. It
 *  returns null when an ancestor carries any other transform (which this
 *  flattening cannot compose), leaving that FO to the SVG. */
function labelOf(fo: Element, root: Element): MathLabel | null {
  let x = Number(fo.getAttribute("x")) || 0;
  let y = Number(fo.getAttribute("y")) || 0;
  for (let el = fo.parentElement; el && el !== root; el = el.parentElement) {
    const t = translateOf(el);
    if (!t) return null;
    x += t.x;
    y += t.y;
  }
  const width = Number(fo.getAttribute("width")) || 0;
  const height = Number(fo.getAttribute("height")) || 0;
  if (!(width > 0 && height > 0)) return null;
  const host = fo.firstElementChild;
  const style = host?.getAttribute("style") ?? "";
  const size = Number(/font-size:\s*([\d.]+)px/.exec(style)?.[1]) || 16;
  return { x, y, width, height, size, html: host?.innerHTML ?? "" };
}

/**
 * wrapMathLabels turns Pele's math `<foreignObject>` labels into an HTML
 * overlay inside a wrapper around the SVG. WKWebView ignores transforms on
 * a `<g>` around foreignObject content, and when the diagram is shrunk to
 * the card's width it does not scale foreignObject content with the root
 * viewBox either: formulas drift away from their nodes as the diagram gets
 * narrower. Overlaying the MathML as HTML positions each label by
 * percentages of the diagram and scales its content with a CSS variable
 * (`fitMathDiagrams`), so the formula stays centered in its node at any
 * width.
 */
export function wrapMathLabels(svg: string): string {
  if (!svg.includes("<foreignObject")) return svg;
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = doc.documentElement;
  if (!root || root.getElementsByTagName("parsererror").length > 0) return svg;
  const objects = [...root.getElementsByTagName("foreignObject")];
  if (objects.length === 0) return svg;

  const vb = (root.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  const width = vb.length === 4 && vb[2]! > 0 ? vb[2]! : Number(root.getAttribute("width")) || 0;
  const height = vb.length === 4 && vb[3]! > 0 ? vb[3]! : Number(root.getAttribute("height")) || 0;
  if (!(width > 0 && height > 0)) return svg;

  const labels: MathLabel[] = [];
  for (const fo of objects) {
    const label = labelOf(fo, root);
    if (!label) continue;
    fo.remove();
    labels.push(label);
  }
  if (labels.length === 0) return svg;

  const pct = (n: number, total: number) => `${((n / total) * 100).toFixed(4)}%`;
  const body = labels
    .map(
      (l) =>
        `<div class="lpMathLabel" style="left:${pct(l.x, width)};top:${pct(l.y, height)};` +
        `width:${pct(l.width, width)};height:${pct(l.height, height)}">` +
        `<div class="lpMathContent" style="font-size:${l.size}px">${l.html}</div></div>`,
    )
    .join("");
  const svgOut = new XMLSerializer().serializeToString(root);
  return (
    `<div class="lpMathDiagram" style="width:${width}px;max-width:100%">` +
    `${svgOut}<div class="lpMathLabels">${body}</div></div>`
  );
}

/** fitMathDiagrams sets each diagram's scale variable from its rendered
 *  width, and keeps it current while the panel is resized. Returns a
 *  cleanup that stops observing. */
export function fitMathDiagrams(root: ParentNode): () => void {
  const diagrams = [...root.querySelectorAll<HTMLElement>(".lpMathDiagram")];
  if (diagrams.length === 0) return () => {};
  const update = (el: HTMLElement) => {
    const svg = el.querySelector("svg");
    if (!svg) return;
    const vb = (svg as SVGSVGElement).viewBox?.baseVal;
    const natural = vb && vb.width > 0 ? vb.width : Number(svg.getAttribute("width")) || 0;
    const shown = svg.getBoundingClientRect().width;
    if (natural > 0 && shown > 0) el.style.setProperty("--lp-math-scale", String(shown / natural));
  };
  const updateAll = () => diagrams.forEach(update);
  updateAll();
  if (typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) update(entry.target as HTMLElement);
    });
    diagrams.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }
  window.addEventListener("resize", updateAll);
  return () => window.removeEventListener("resize", updateAll);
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

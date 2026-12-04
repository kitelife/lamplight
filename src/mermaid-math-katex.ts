/**
 * LaTeX inside Mermaid labels, resolved through KaTeX. Pele leaves a
 * `$$…$$` label as source text unless the caller supplies a math resolver;
 * with one it measures the formula and embeds it in the SVG. KaTeX supplies
 * MathML — Pele's MathML interface, rendered natively by the browser — a
 * hidden probe gives the size Pele needs for layout, and the result is
 * cached because a stream rerenders the same diagram while it arrives.
 *
 * This module is loaded on demand, beside Pele: most documents have no
 * diagram, and a diagram without formula labels needs no KaTeX at all.
 */
import katex from "katex";
import type { MathMarkup, MathResolver } from "pele";

/** The probe that measures KaTeX's markup, reused across formulas. */
let probe: HTMLSpanElement | null = null;

function measureHost(): HTMLSpanElement {
  if (probe?.isConnected) return probe;
  const host = document.createElement("span");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText =
    "position:fixed;left:-10000px;top:0;display:inline-block;white-space:nowrap;visibility:hidden;pointer-events:none;";
  document.body.appendChild(host);
  probe = host;
  return host;
}

/** Rendered formulas by font size and TeX, so a rerendered diagram does not
 *  render and measure the same formula again. */
const cache = new Map<string, MathMarkup>();

/** katexMath resolves one `$$…$$` label formula for Pele through the MathML
 *  interface: KaTeX's MathML output is rendered natively by the browser, so a
 *  label does not depend on KaTeX's HTML spans and fonts to be readable. A
 *  formula KaTeX cannot read still returns its own error markup rather than
 *  failing the diagram. */
export const katexMath: MathResolver = (tex, size) => {
  if (!tex.trim()) return null;
  const key = `${size}\u0000${tex}`;
  const cached = cache.get(key);
  if (cached) return cached;

  let html: string;
  try {
    html = katex.renderToString(tex, { displayMode: false, output: "mathml", throwOnError: false });
  } catch {
    return null;
  }

  const host = measureHost();
  host.style.fontSize = `${size}px`;
  host.innerHTML = html;
  const rect = host.getBoundingClientRect();
  host.textContent = "";

  const markup = { html, width: Math.ceil(rect.width), height: Math.ceil(rect.height) };
  if (!(markup.width > 0 && markup.height > 0)) return null;
  if (cache.size >= 1000) cache.clear();
  cache.set(key, markup);
  return markup;
};

/**
 * Repairs Mermaid source a model wrote the way Mermaid's own parser cannot
 * read it. The repair is only applied after a render failed, so valid
 * diagrams are untouched.
 */

/** asEntities writes braces the diagram parser will not read as syntax.
 *  Mermaid decodes the entities before the label reaches the math renderer,
 *  so a formula keeps its braces too. */
function asEntities(label: string): string {
  return label.replace(/[{}]/g, (ch) => (ch === "{" ? "#123;" : "#125;"));
}

/**
 * repairMermaid escapes braces a diagram parse trips over. Mermaid reads a
 * `}` as the end of a node shape, so a label like "读入 }" — or a formula
 * such as `$$\frac{a}{b}$$` — fails the whole diagram; as entities they
 * render as the characters themselves.
 */
export function repairMermaid(source: string): string {
  // A math span first: its braces are TeX, and must survive as entities for
  // the formula rather than be dropped from it.
  const withMath = source.replace(/\$\$([\s\S]*?)\$\$/g, (_whole, tex: string) => `$$${asEntities(tex)}$$`);
  return withMath.replace(/\|([^|\n]*)\|/g, (whole: string, label: string) => {
    if (!/[{}]/.test(label)) return whole;
    return "|" + asEntities(label) + "|";
  });
}

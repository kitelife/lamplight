/**
 * Repairs Mermaid source a model wrote the way Mermaid's own parser cannot
 * read it. The repair is only applied after a render failed, so valid
 * diagrams are untouched.
 */

/**
 * repairMermaid escapes braces inside pipe-delimited edge labels. Mermaid
 * reads a `}` there as the end of a node shape, so a label like "读入 }"
 * fails the whole diagram; as entities they render as the characters
 * themselves.
 */
export function repairMermaid(source: string): string {
  return source.replace(/\|([^|\n]*)\|/g, (whole: string, label: string) => {
    if (!/[{}]/.test(label)) return whole;
    return "|" + label.replace(/[{}]/g, (ch) => (ch === "{" ? "#123;" : "#125;")) + "|";
  });
}

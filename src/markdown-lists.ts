/**
 * Bullet markers a model wrote without the space after `-`.
 *
 * CommonMark requires whitespace after a list marker, so `-MMAD 指的是…`
 * stays a paragraph with a literal hyphen while the surrounding bullets
 * render as a list. Models drop that space often enough that the marker
 * reads as a typo. Outside fenced code, a line-leading hyphen followed by
 * a non-space, non-hyphen character gets the missing space: `--flag`,
 * `---` rules and arrows keep their text.
 */

/** fenceOf returns the fence marker a line opens or closes, if any. */
function fenceOf(line: string): { marker: string; info: string } | null {
  const m = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  return m ? { marker: m[1]!, info: m[2] ?? "" } : null;
}

/** repairListMarkers inserts the space after a line-leading `-` when the
 *  Markdown writer omitted it, skipping fenced code blocks. */
export function repairListMarkers(markdown: string): string {
  if (!markdown.includes("-")) return markdown;
  let fence: string | null = null;
  return markdown
    .split("\n")
    .map((line) => {
      const candidate = fenceOf(line);
      if (fence) {
        if (
          candidate &&
          candidate.marker[0] === fence[0] &&
          candidate.marker.length >= fence.length &&
          candidate.info.trim() === ""
        ) {
          fence = null;
        }
        return line;
      }
      if (candidate) {
        fence = candidate.marker;
        return line;
      }
      return line.replace(/^((?:[ \t]*>[ \t]*)*[ \t]*)-(?=[^\s-])/, "$1- ");
    })
    .join("\n");
}

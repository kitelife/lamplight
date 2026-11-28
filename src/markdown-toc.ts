import type { DocTocNode } from "@/doc-toc";

/** One heading of a rendered Markdown document. */
export interface MarkdownTocEntry extends DocTocNode {
  /** The heading's id in the rendered document, already GitHub-style. */
  id: string;
  level: number;
}

/** markdownToc reads the headings out of a rendered Markdown document and
 *  nests them by level. The renderer gave every heading an id, so the same
 *  id both keys the entry and scrolls to it in the frame. */
export function markdownToc(html: string): MarkdownTocEntry[] {
  if (!html) return [];
  const doc = new DOMParser().parseFromString(html, "text/html");
  const flat: MarkdownTocEntry[] = [];
  for (const heading of doc.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")) {
    if (!heading.id) continue;
    const level = Number(heading.tagName.slice(1));
    if (!Number.isFinite(level)) continue;
    const title = (heading.textContent ?? "").replace(/\s+/g, " ").trim();
    flat.push({
      key: heading.id,
      id: heading.id,
      level,
      title: title || `第 ${flat.length + 1} 节`,
      children: [],
    });
  }

  const roots: MarkdownTocEntry[] = [];
  const stack: MarkdownTocEntry[] = [];
  for (const entry of flat) {
    while (stack.length > 0 && stack[stack.length - 1]!.level >= entry.level) stack.pop();
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(entry);
    else roots.push(entry);
    stack.push(entry);
  }
  return roots;
}

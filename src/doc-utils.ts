/**
 * Small pure helpers shared by the tab column, history, anthology and the
 * app shell: names and kinds of documents, local path parsing and the
 * relative wording of timestamps.
 */
import { isMarkdownPath } from "@/markdown-doc";
import type { RecentDoc } from "@/session";

export function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function baseName(path: string): string {
  const name = path.split("/").pop() ?? path;
  try {
    return decodeURIComponent(name) || path;
  } catch {
    return name;
  }
}

/** The badge a document wears in the reading lists. */
export function kindLabel(doc: { kind: string; url: string; format?: string }): string {
  if (doc.kind === "pdf") return "PDF";
  if (doc.format === "epub" || /\.epub$/i.test(doc.url)) return "EPUB";
  if (doc.format === "markdown" || isMarkdownPath(doc.url)) return "MD";
  return "HTML";
}

/** The groups the tab column can sort its tabs into. `start` holds the empty
 *  new-tab pages, which are not documents and always come first. */
export type TabGroupId = "start" | "html" | "markdown" | "epub" | "pdf";

/** The order and labels of the tab column's document-type groups. */
export const TAB_GROUPS: { id: TabGroupId; label: string }[] = [
  { id: "start", label: "新标签页" },
  { id: "html", label: "HTML" },
  { id: "markdown", label: "MD" },
  { id: "epub", label: "EPUB" },
  { id: "pdf", label: "PDF" },
];

/** tabGroup decides which document-type group a tab belongs to, mirroring
 *  the badge kindLabel gives a document. */
export function tabGroup(tab: { kind: string; url: string; format?: string }): TabGroupId {
  if (tab.kind === "start") return "start";
  if (tab.kind === "pdf") return "pdf";
  if (tab.format === "epub" || /\.epub$/i.test(tab.url)) return "epub";
  if (tab.format === "markdown" || isMarkdownPath(tab.url)) return "markdown";
  return "html";
}

/** markdownName is what a Markdown tab shows as its title: the file name
 *  without the extension, taken from a local path or a URL's last segment. */
export function markdownName(address: string): string {
  let name = baseName(address);
  if (/^https?:\/\//i.test(address)) {
    try {
      const segment = new URL(address).pathname.split("/").filter(Boolean).pop() ?? "";
      name = segment ? decodeURIComponent(segment) : safeHost(address);
    } catch {
      // Keep the address's own tail.
    }
  }
  return name.replace(/\.(?:md|markdown|mdown|mkd)$/i, "") || name;
}

/** localDocumentKind decides how to open a local file from its name. */
export function localDocumentKind(path: string): "pdf" | "epub" | "markdown" | "html" {
  if (/\.pdf$/i.test(path)) return "pdf";
  if (/\.epub$/i.test(path)) return "epub";
  if (isMarkdownPath(path)) return "markdown";
  return "html";
}

/** localFilePath reads a typed file path or file: URL, null for a web URL. */
export function localFilePath(input: string): string | null {
  if (input.startsWith("file://")) {
    try {
      return decodeURIComponent(new URL(input).pathname);
    } catch {
      return null;
    }
  }
  if (input.startsWith("/") && !input.startsWith("//")) return input;
  return null;
}

/** historyMatches reports whether the title a record shows mentions the
 *  query; documents without a title are searched by their file name. */
export function historyMatches(doc: RecentDoc, needle: string): boolean {
  return (doc.title || baseName(doc.url)).toLowerCase().includes(needle);
}

/** timeAgo words a timestamp for the recent list. */
export function timeAgo(ts: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (seconds < 60) return "刚刚";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(ts).toLocaleDateString();
}

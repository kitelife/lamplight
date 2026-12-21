/**
 * The shapes the reading state takes across a launch: the open tabs with
 * their results (stored per document), and the lightweight entries the
 * history and anthology lists render. The storage itself lives in
 * history.ts; a document's results are only loaded when it is opened.
 */
import type { ResultItem, Tab } from "@/types";
import { clampZoom } from "@/zoom";

/** How many documents the home page shows under "最近阅读". */
export const RECENT_HOME_LIMIT = 10;

/** The most labels one collected document may carry. */
export const MAX_FAVORITE_TAGS = 16;

/** One document with everything needed to open it again. Stored one row per
 *  document in SQLite, with `results` as that row's payload. */
export interface SavedTab {
  kind: "html" | "pdf";
  /** "markdown" when the tab renders a Markdown document, "epub" for a
   *  joined EPUB book; old sessions have no value and mean HTML. */
  format?: "html" | "markdown" | "epub";
  /** Set when the reader renamed the tab, so a reload keeps that name. */
  titleLocked?: boolean;
  title: string;
  /** A web URL, or a local file's path for a file tab. */
  url: string;
  source: "web" | "file";
  results: ResultItem[];
  split: boolean;
  splitWidth: number;
  zoom: number;
}

/** What the history and anthology lists need about a document, without its
 *  results: those are fetched when the document is opened. */
export interface DocMeta {
  kind: "html" | "pdf";
  format?: "html" | "markdown" | "epub";
  title: string;
  url: string;
  source: "web" | "file";
  resultCount: number;
}

/** A document read before, with when it was last read. */
export interface RecentDoc extends DocMeta {
  updatedAt: number;
}

/** A document collected in the anthology. */
export interface FavoriteDoc extends DocMeta {
  favoritedAt: number;
  tags?: string[];
}

/** What the store hands the page at startup: the open tabs with their
 *  results, the latest history and the anthology as metadata, and an id seed
 *  that keeps new results clear of every stored one. */
export interface StartupState {
  tabs: SavedTab[];
  active: number;
  recent: RecentDoc[];
  favorites: FavoriteDoc[];
  nextResultId: number;
}

/** savedTabOf snapshots a live tab for storage. A result still streaming is
 *  saved as finished with what it has, and a whole-document result drops the
 *  markup it can rebuild from the document on the next open. */
export function savedTabOf(t: Tab): SavedTab {
  return {
    kind: t.kind === "pdf" ? "pdf" : "html",
    format: t.format === "markdown" || t.format === "epub" ? t.format : undefined,
    titleLocked: t.titleLocked ? true : undefined,
    title: t.title,
    url: t.url,
    source: t.kind === "pdf" || t.url.startsWith("/") ? "file" : "web",
    results: t.results.map(persistedResult),
    split: t.split,
    splitWidth: t.splitWidth,
    zoom: clampZoom(t.zoom),
  };
}

function persistedResult(r: ResultItem): ResultItem {
  return {
    id: r.id,
    kind: r.kind,
    sessionId: r.sessionId,
    sourceText: r.sourceText,
    sourceMarkup: r.scope === "document" ? undefined : r.sourceMarkup,
    contextText: r.contextText,
    // The pictures stay with the result: its content carries their markers,
    // and a reopened card must still know which picture is which.
    images: r.images,
    prompt: r.prompt,
    content: r.content,
    status: r.status === "streaming" ? "done" : r.status,
    error: r.error,
    contextNote: r.contextNote,
    scope: r.scope,
    turns: r.turns?.map((turn) => ({
      prompt: turn.prompt,
      content: turn.content,
      status: turn.status === "streaming" ? "done" : turn.status,
      error: turn.error,
      contextNote: turn.contextNote,
    })),
  };
}

/** recentMetaOf snapshots a tab for the reading-history list. */
export function recentMetaOf(t: Tab): RecentDoc {
  const tab = savedTabOf(t);
  return {
    kind: tab.kind,
    format: tab.format,
    title: tab.title,
    url: tab.url,
    source: tab.source,
    resultCount: tab.results.length,
    updatedAt: Date.now(),
  };
}

/** favoriteMetaOf snapshots a tab for the anthology. */
export function favoriteMetaOf(t: Tab, tags?: string[]): FavoriteDoc {
  const tab = savedTabOf(t);
  const labels = normalizeTags(tags);
  const doc: FavoriteDoc = {
    kind: tab.kind,
    format: tab.format,
    title: tab.title,
    url: tab.url,
    source: tab.source,
    resultCount: tab.results.length,
    favoritedAt: Date.now(),
  };
  if (labels) doc.tags = labels;
  return doc;
}

/** parseTags reads the labels a reader typed: commas, spaces and line breaks
 *  separate them, repeats collapse, and the order is kept. */
export function parseTags(input: string): string[] {
  return normalizeTags(input.split(/[,，、;；\s]+/)) ?? [];
}

/** normalizeTags keeps the labels of a saved favorite or a typed list clean:
 *  strings only, trimmed, no empties, no case-insensitive repeats and no more
 *  than the anthology is willing to show. */
export function normalizeTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const labels: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const label = item.trim().replace(/\s+/g, " ");
    if (!label) continue;
    if (labels.some((seen) => seen.toLowerCase() === label.toLowerCase())) continue;
    labels.push(label);
    if (labels.length === MAX_FAVORITE_TAGS) break;
  }
  return labels.length > 0 ? labels : undefined;
}

/** recentKey identifies a document across sessions. */
export function recentKey(doc: { kind: string; url: string }): string {
  return doc.kind + "|" + doc.url;
}

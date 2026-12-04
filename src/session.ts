/**
 * The reader's last session: the open documents and their results, saved
 * across launches. Document bodies (HTML, PDF bytes) are never stored —
 * each tab remembers only where its document came from and reloads it.
 */
import { isMyGo } from "mygo-runtime";
import { Session } from "@/mygo";
import { isGuideUrl } from "@/guide";
import type { ResultItem, ResultTurn, Tab } from "@/types";
import { clampZoom } from "@/zoom";

/** Saved state version; a session of another version is ignored. */
export const SESSION_VERSION = 1;

/** How many documents the home page shows under "最近阅读". */
export const RECENT_HOME_LIMIT = 10;

/** How many history entries are kept at all. Beyond this the oldest are
 *  forgotten, which bounds the session file no matter how long the reader
 *  uses the app. */
export const RECENT_LIMIT = 200;

/** Only the most recent history entries keep their results and marks. Older
 *  ones are kept as a title and a URL, which is what the lists render. */
export const RECENT_RESULT_LIMIT = 20;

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

/** A document read before, with the context it had when last read. */
export interface RecentDoc extends SavedTab {
  /** When the document was last read, oldest first by comparison. */
  updatedAt: number;
}

/** A document the reader put in the anthology for later. It keeps the
 *  context of the reading that collected it, so reopening it brings back
 *  the results and marks it had. */
export interface FavoriteDoc extends SavedTab {
  /** When the reader collected it, oldest first by comparison. */
  favoritedAt: number;
  /** The reader's own labels, used to filter the anthology. */
  tags?: string[];
}

/** The most labels one collected document may carry. */
export const MAX_FAVORITE_TAGS = 16;

export interface SavedSession {
  version: number;
  tabs: SavedTab[];
  /** Index of the active tab in tabs. */
  active: number;
  /** Documents read before, most recent first. */
  recent: RecentDoc[];
  /** Documents collected for later, newest first. */
  favorites: FavoriteDoc[];
}

/** Where browser mode keeps the session, for the mock workflow. */
const LOCAL_KEY = "lamplight.session.v1";

/** loadSession returns the stored session, null when there is none or it
 *  was written by another version. */
export async function loadSession(): Promise<SavedSession | null> {
  let raw = "";
  try {
    raw = isMyGo() ? await Session.load() : (localStorage.getItem(LOCAL_KEY) ?? "");
  } catch (err) {
    console.error("session load:", err);
    return null;
  }
  if (!raw) return null;
  try {
    return normalizeSession(JSON.parse(raw) as unknown);
  } catch (err) {
    console.error("session parse:", err);
    return null;
  }
}

/** saveSession stores the session; failures only reach the console, since
 *  a lost restore is not worth interrupting the reader. Serialising a large
 *  session is deferred to idle time, so a save never competes with a render.
 *  `immediate` is for pagehide, where a deferred callback may never run. */
export function saveSession(session: SavedSession, immediate = false): void {
  if (immediate) {
    // Drop a deferred save: this newer snapshot supersedes it, and the
    // page is going away before that callback could run anyway.
    if (pendingSave !== null) {
      window.clearTimeout(pendingSave);
      pendingSave = null;
    }
    writeSession(session);
    return;
  }
  scheduleIdle(() => writeSession(session));
}

/** The pending deferred save, replaced by a newer one since each call carries
 *  the complete session. */
let pendingSave: number | null = null;

function scheduleIdle(task: () => void): void {
  if (pendingSave !== null) window.clearTimeout(pendingSave);
  const run = () => {
    pendingSave = null;
    task();
  };
  pendingSave = window.setTimeout(run, 0);
}

function writeSession(session: SavedSession): void {
  const raw = JSON.stringify(session);
  if (!isMyGo()) {
    try {
      localStorage.setItem(LOCAL_KEY, raw);
    } catch {
      // storage full or blocked
    }
    return;
  }
  Session.save(raw).catch((err: Error) => console.error("session save:", err));
}

/** sessionFrom builds what to save from the live tabs. Start tabs and tabs
 *  without a document are left out; a result still streaming is saved as
 *  finished with what it has. */
export function sessionFrom(
  tabs: Tab[],
  activeId: number,
  recent: RecentDoc[],
  favorites: FavoriteDoc[],
): SavedSession {
  const persistable = tabs.filter((t) => t.kind !== "start" && t.url);
  const active = persistable.findIndex((t) => t.id === activeId);
  // Every open document belongs in the list, even one opened too recently
  // for the reader to have recorded it. The usage guide is app help, not a
  // document, so it never joins the list.
  const byKey = new Map(recent.map((d) => [recentKey(d), d]));
  for (const t of persistable) {
    if (isGuideUrl(t.url)) continue;
    const key = t.kind + "|" + t.url;
    if (!byKey.has(key)) byKey.set(key, recentFromTab(t));
  }
  const merged = [...byKey.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    version: SESSION_VERSION,
    tabs: persistable.map(savedTab),
    active: active < 0 ? 0 : active,
    recent: capRecent(merged),
    favorites: [...favorites].sort((a, b) => b.favoritedAt - a.favoritedAt),
  };
}

/** capRecent bounds the history: the list is cut to the most recent entries,
 *  and only the newest few keep their results, since the rest exist only to
 *  be listed and reopened. */
export function capRecent(list: RecentDoc[]): RecentDoc[] {
  return list
    .slice(0, RECENT_LIMIT)
    .map((doc, i) =>
      i < RECENT_RESULT_LIMIT || doc.results.length === 0 ? doc : { ...doc, results: [] },
    );
}

/** recentFromTab snapshots a tab for the home page's list. */
export function recentFromTab(tab: Tab): RecentDoc {
  return { ...savedTab(tab), updatedAt: Date.now() };
}

/** favoriteFromTab snapshots a tab for the anthology, reading context and
 *  all, so opening it later brings back the results and marks it had. */
export function favoriteFromTab(tab: Tab, tags?: string[]): FavoriteDoc {
  const doc: FavoriteDoc = { ...savedTab(tab), favoritedAt: Date.now() };
  const labels = normalizeTags(tags);
  if (labels) doc.tags = labels;
  return doc;
}

/** recentFromFavorite opens a collected document like a history entry,
 *  with the context saved when it was collected. */
export function recentFromFavorite(doc: FavoriteDoc): RecentDoc {
  const { favoritedAt, tags, ...tab } = doc;
  void tags;
  return { ...tab, updatedAt: favoritedAt };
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

function savedTab(t: Tab): SavedTab {
  return {
    kind: t.kind === "pdf" ? "pdf" : "html",
    format:
      t.format === "markdown" || t.format === "epub" ? t.format : undefined,
    titleLocked: t.titleLocked ? true : undefined,
    title: t.title,
    url: t.url,
    source: t.kind === "pdf" || t.url.startsWith("/") ? "file" : "web",
    results: t.results.map(savedResult),
    split: t.split,
    splitWidth: t.splitWidth,
    zoom: t.zoom,
  };
}

function savedResult(r: ResultItem): ResultItem {
  return {
    id: r.id,
    kind: r.kind,
    sessionId: r.sessionId,
    sourceText: r.sourceText,
    // A selection's markup is small and keeps follow-ups structured after a
    // reload. A document's can be tens of thousands of characters and is
    // rebuilt when the document is opened again.
    sourceMarkup: r.scope === "document" ? undefined : r.sourceMarkup,
    contextText: r.contextText,
    prompt: r.prompt,
    content: r.content,
    status: r.status === "streaming" ? "done" : r.status,
    error: r.error,
    scope: r.scope,
    turns: r.turns?.length
      ? r.turns.map((t) => ({
          prompt: t.prompt,
          content: t.content,
          status: t.status === "streaming" ? "done" : t.status,
          error: t.error,
        }))
      : undefined,
  };
}

/** normalizeSession checks a parsed session before it reaches the app. */
function normalizeSession(value: unknown): SavedSession | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<SavedSession>;
  if (raw.version !== SESSION_VERSION || !Array.isArray(raw.tabs)) return null;
  const tabs = raw.tabs.flatMap((t) => {
    const tab = normalizeTab(t);
    return tab ? [tab] : [];
  });
  const recentRaw = Array.isArray(raw.recent)
    ? raw.recent.flatMap((r) => {
        const doc = normalizeRecent(r);
        return doc && !isGuideUrl(doc.url) ? [doc] : [];
      })
    : [];
  // A session written by an older build may carry repeats and no bound;
  // both are fixed here so a legacy file cannot blow up the app.
  const seen = new Set<string>();
  const recent = capRecent(
    recentRaw
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .filter((doc) => {
        const key = recentKey(doc);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
  );
  const favorites = Array.isArray(raw.favorites)
    ? raw.favorites
        .flatMap((f) => {
          const doc = normalizeFavorite(f);
          return doc && !isGuideUrl(doc.url) ? [doc] : [];
        })
        .sort((a, b) => b.favoritedAt - a.favoritedAt)
    : [];
  return {
    version: SESSION_VERSION,
    tabs,
    active: typeof raw.active === "number" && raw.active >= 0 ? raw.active : 0,
    recent,
    favorites,
  };
}

function normalizeRecent(value: unknown): RecentDoc | null {
  const tab = normalizeTab(value);
  if (!tab) return null;
  const updatedAt = (value as { updatedAt?: unknown }).updatedAt;
  return { ...tab, updatedAt: typeof updatedAt === "number" ? updatedAt : 0 };
}

function normalizeFavorite(value: unknown): FavoriteDoc | null {
  const tab = normalizeTab(value);
  if (!tab) return null;
  const favoritedAt = (value as { favoritedAt?: unknown }).favoritedAt;
  const doc: FavoriteDoc = {
    ...tab,
    favoritedAt: typeof favoritedAt === "number" ? favoritedAt : 0,
  };
  const tags = normalizeTags((value as { tags?: unknown }).tags);
  if (tags) doc.tags = tags;
  return doc;
}

function normalizeTab(value: unknown): SavedTab | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<SavedTab>;
  if (raw.kind !== "html" && raw.kind !== "pdf") return null;
  if (typeof raw.url !== "string" || raw.url === "") return null;
  const parsed = Array.isArray(raw.results)
    ? raw.results.flatMap((r) => {
        const result = normalizeResult(r);
        return result ? [result] : [];
      })
    : [];
  // Sessions saved before follow-ups moved into cards kept each exchange as
  // its own result; fold those back into the first card of the session.
  const results = foldSessions(parsed);
  return {
    kind: raw.kind,
    format:
      raw.format === "markdown" || raw.format === "epub" ? raw.format : undefined,
    titleLocked: raw.titleLocked === true ? true : undefined,
    title: typeof raw.title === "string" ? raw.title : "",
    url: raw.url,
    source: raw.source === "file" ? "file" : "web",
    results,
    split: raw.split !== false,
    splitWidth:
      typeof raw.splitWidth === "number" && Number.isFinite(raw.splitWidth)
        ? Math.max(280, raw.splitWidth)
        : 440,
    zoom: typeof raw.zoom === "number" && Number.isFinite(raw.zoom) ? clampZoom(raw.zoom) : 1,
  };
}

function normalizeResult(value: unknown): ResultItem | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<ResultItem>;
  if (typeof raw.id !== "number" || typeof raw.sourceText !== "string") return null;
  if (raw.kind !== "translate" && raw.kind !== "ask" && raw.kind !== "note") return null;
  const turns = Array.isArray(raw.turns)
    ? raw.turns.flatMap((t) => {
        const turn = normalizeTurn(t);
        return turn ? [turn] : [];
      })
    : [];
  return {
    id: raw.id,
    kind: raw.kind,
    sessionId: typeof raw.sessionId === "number" ? raw.sessionId : undefined,
    sourceText: raw.sourceText,
    sourceMarkup: typeof raw.sourceMarkup === "string" && raw.sourceMarkup ? raw.sourceMarkup : undefined,
    contextText: typeof raw.contextText === "string" && raw.contextText ? raw.contextText : undefined,
    prompt: typeof raw.prompt === "string" ? raw.prompt : undefined,
    content: typeof raw.content === "string" ? raw.content : "",
    status: raw.status === "error" ? "error" : "done",
    error: typeof raw.error === "string" ? raw.error : undefined,
    turns: turns.length ? turns : undefined,
    scope: raw.scope === "document" ? "document" : undefined,
  };
}

function normalizeTurn(value: unknown): ResultTurn | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<ResultTurn>;
  if (typeof raw.prompt !== "string" || typeof raw.content !== "string") return null;
  return {
    prompt: raw.prompt,
    content: raw.content,
    status: raw.status === "error" ? "error" : "done",
    error: typeof raw.error === "string" ? raw.error : undefined,
  };
}

/** foldSessions turns the extra cards of an old multi-card conversation into
 *  turns of its first card. */
function foldSessions(results: ResultItem[]): ResultItem[] {
  const roots = new Map<number, ResultItem>();
  const out: ResultItem[] = [];
  for (const r of results) {
    if (r.sessionId == null) {
      out.push(r);
      continue;
    }
    const root = roots.get(r.sessionId);
    if (!root) {
      roots.set(r.sessionId, r);
      out.push(r);
      continue;
    }
    root.turns = [
      ...(root.turns ?? []),
      { prompt: r.prompt ?? "", content: r.content, status: r.status, error: r.error },
    ];
  }
  return out;
}

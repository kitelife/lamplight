/**
 * The reader's last session: the open documents and their results, saved
 * across launches. Document bodies (HTML, PDF bytes) are never stored —
 * each tab remembers only where its document came from and reloads it.
 */
import { isMyGo } from "mygo-runtime";
import { Session } from "@/mygo";
import type { ResultItem, ResultTurn, Tab } from "@/types";
import { clampZoom } from "@/zoom";

/** Saved state version; a session of another version is ignored. */
export const SESSION_VERSION = 1;

/** How many documents the reading history keeps. */
export const RECENT_LIMIT = 50;

/** How many documents the home page shows under "最近阅读". */
export const RECENT_HOME_LIMIT = 10;

export interface SavedTab {
  kind: "html" | "pdf";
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

export interface SavedSession {
  version: number;
  tabs: SavedTab[];
  /** Index of the active tab in tabs. */
  active: number;
  /** Documents read before, most recent first. */
  recent: RecentDoc[];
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
 *  a lost restore is not worth interrupting the reader. */
export function saveSession(session: SavedSession): void {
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
export function sessionFrom(tabs: Tab[], activeId: number, recent: RecentDoc[]): SavedSession {
  const persistable = tabs.filter((t) => t.kind !== "start" && t.url);
  const active = persistable.findIndex((t) => t.id === activeId);
  // Every open document belongs in the list, even one opened too recently
  // for the reader to have recorded it.
  const byKey = new Map(recent.map((d) => [recentKey(d), d]));
  for (const t of persistable) {
    const key = t.kind + "|" + t.url;
    if (!byKey.has(key)) byKey.set(key, recentFromTab(t));
  }
  const merged = [...byKey.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT_LIMIT);
  return {
    version: SESSION_VERSION,
    tabs: persistable.map(savedTab),
    active: active < 0 ? 0 : active,
    recent: merged,
  };
}

/** recentFromTab snapshots a tab for the home page's list. */
export function recentFromTab(tab: Tab): RecentDoc {
  return { ...savedTab(tab), updatedAt: Date.now() };
}

/** recentKey identifies a document across sessions. */
export function recentKey(doc: { kind: string; url: string }): string {
  return doc.kind + "|" + doc.url;
}

function savedTab(t: Tab): SavedTab {
  return {
    kind: t.kind === "pdf" ? "pdf" : "html",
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
  const recent = Array.isArray(raw.recent)
    ? raw.recent
        .flatMap((r) => {
          const doc = normalizeRecent(r);
          return doc ? [doc] : [];
        })
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, RECENT_LIMIT)
    : [];
  return {
    version: SESSION_VERSION,
    tabs,
    active: typeof raw.active === "number" && raw.active >= 0 ? raw.active : 0,
    recent,
  };
}

function normalizeRecent(value: unknown): RecentDoc | null {
  const tab = normalizeTab(value);
  if (!tab) return null;
  const updatedAt = (value as { updatedAt?: unknown }).updatedAt;
  return { ...tab, updatedAt: typeof updatedAt === "number" ? updatedAt : 0 };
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

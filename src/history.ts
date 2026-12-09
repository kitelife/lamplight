/**
 * Persistence for the reading state. In the app this is SQLite behind the Go
 * session service: a document's row is written as it changes, and its results
 * are only read when the document is opened. In the browser dev build the same
 * API runs over localStorage, so the UI behaves alike without MyGo.
 */
import { isMyGo } from "mygo-runtime";
import { Session } from "@/mygo";
import type {
  DocMeta,
  FavoriteDoc,
  RecentDoc,
  SavedTab,
  StartupState,
} from "@/session";
import { normalizeTags, recentKey } from "@/session";

const LOCAL_KEY = "lamplight.history.v1";
const RECENT_LIMIT = 200;

/** A reference to a stored document: kind and address identify its row. */
type DocRef = { kind: string; url: string };

// Session calls go over RPC, and two issued together may reach the store in
// either order. Chaining them keeps writes in the order the page made them:
// a document touched just before it is forgotten must not come back.
let queue: Promise<unknown> = Promise.resolve();

function inApp<T>(run: () => Promise<T>): Promise<T> {
  const next = queue.then(run, run);
  queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/** loadStartup returns the open tabs, the latest history and the anthology. */
export async function loadStartup(): Promise<StartupState> {
  if (isMyGo()) return inApp(async () => parse<StartupState>(await Session.load()));
  return localStartup();
}

/** openDocument loads one document with its results. */
export async function openDocument(kind: string, url: string): Promise<SavedTab> {
  if (isMyGo()) return inApp(async () => parse<SavedTab>(await Session.open(kind, url)));
  const store = localRead();
  const doc = store.docs[recentKey({ kind, url })];
  if (!doc) throw new Error(`找不到文档: ${url}`);
  return toSavedTab(doc);
}

/** saveDocument stores a document and its results without moving it up the
 *  history. Layout changes and streamed answers arrive here often. */
export async function saveDocument(doc: SavedTab): Promise<void> {
  if (isMyGo()) return inApp(() => Session.saveDocument(JSON.stringify(doc)));
  const store = localRead();
  localUpsert(store, doc, false);
  localWrite(store);
}

/** touchDocument stores a document and marks it read just now. */
export async function touchDocument(doc: SavedTab): Promise<void> {
  if (isMyGo()) return inApp(() => Session.touchDocument(JSON.stringify(doc)));
  const store = localRead();
  localUpsert(store, doc, true);
  localWrite(store);
}

/** forgetDocument drops a document from the history. A favorite keeps its
 *  results so the anthology can still open it. */
export async function forgetDocument(doc: DocRef): Promise<void> {
  if (isMyGo()) return inApp(() => Session.forget(doc.kind, doc.url));
  const store = localRead();
  const key = recentKey(doc);
  const saved = store.docs[key];
  if (!saved) return;
  if (saved.favoritedAt != null) saved.inHistory = false;
  else delete store.docs[key];
  localWrite(store);
}

/** saveOpenTabs records the tab order and the active tab. */
export async function saveOpenTabs(tabs: { kind: string; url: string }[], active: number): Promise<void> {
  if (isMyGo()) return inApp(() => Session.saveOpenTabs(JSON.stringify({ tabs, active })));
  const store = localRead();
  store.open = { tabs, active };
  localWrite(store);
}

/** addFavorite collects a document, replacing any labels it already had. */
export async function addFavorite(doc: DocRef, tags?: string[]): Promise<void> {
  const labels = normalizeTags(tags) ?? [];
  if (isMyGo()) return inApp(() => Session.addFavorite(doc.kind, doc.url, JSON.stringify(labels)));
  const store = localRead();
  const saved = store.docs[recentKey(doc)];
  if (!saved) throw new Error(`找不到文档: ${doc.url}`);
  saved.favoritedAt = Date.now();
  saved.inHistory = true;
  saved.tags = labels;
  localWrite(store);
}

/** setFavoriteTags replaces a collected document's labels. */
export async function setFavoriteTags(doc: DocRef, tags?: string[]): Promise<void> {
  const labels = normalizeTags(tags) ?? [];
  if (isMyGo()) return inApp(() => Session.setFavoriteTags(doc.kind, doc.url, JSON.stringify(labels)));
  const store = localRead();
  const saved = store.docs[recentKey(doc)];
  if (!saved) throw new Error(`找不到文档: ${doc.url}`);
  saved.tags = labels;
  localWrite(store);
}

/** removeFavorite takes a document out of the anthology. */
export async function removeFavorite(doc: DocRef): Promise<void> {
  if (isMyGo()) return inApp(() => Session.removeFavorite(doc.kind, doc.url));
  const store = localRead();
  const key = recentKey(doc);
  const saved = store.docs[key];
  if (!saved) return;
  delete saved.favoritedAt;
  delete saved.tags;
  if (!saved.inHistory) delete store.docs[key];
  localWrite(store);
}

function parse<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

// ---- browser fallback ----

interface LocalDoc extends SavedTab {
  updatedAt: number;
  inHistory: boolean;
  favoritedAt?: number;
  tags?: string[];
}

interface LocalStore {
  docs: Record<string, LocalDoc>;
  open: { tabs: { kind: string; url: string }[]; active: number };
  nextId: number;
}

function emptyLocalStore(): LocalStore {
  return { docs: {}, open: { tabs: [], active: 0 }, nextId: 1 };
}

function localRead(): LocalStore {
  try {
    const raw = localStorage.getItem(LOCAL_KEY);
    if (!raw) return emptyLocalStore();
    const store = JSON.parse(raw) as LocalStore;
    if (!store.docs || !store.open) return emptyLocalStore();
    return store;
  } catch {
    return emptyLocalStore();
  }
}

function localWrite(store: LocalStore): void {
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(store));
  } catch {
    // storage full or blocked
  }
}

function toSavedTab(doc: LocalDoc): SavedTab {
  return {
    kind: doc.kind,
    format: doc.format,
    titleLocked: doc.titleLocked,
    title: doc.title,
    url: doc.url,
    source: doc.source,
    results: doc.results,
    split: doc.split,
    splitWidth: doc.splitWidth,
    zoom: doc.zoom,
  };
}

function toMeta(doc: LocalDoc): DocMeta {
  return {
    kind: doc.kind,
    format: doc.format,
    title: doc.title,
    url: doc.url,
    source: doc.source,
    resultCount: doc.results.length,
  };
}

function localUpsert(store: LocalStore, doc: SavedTab, touch: boolean): void {
  const key = recentKey(doc);
  const now = Date.now();
  const existing = store.docs[key];
  store.docs[key] = {
    ...doc,
    updatedAt: touch || !existing ? now : existing.updatedAt,
    inHistory: true,
    favoritedAt: existing?.favoritedAt,
    tags: existing?.tags,
  };
  for (const result of doc.results) {
    if (result.id >= store.nextId) store.nextId = result.id + 1;
  }
}

function localStartup(): StartupState {
  const store = localRead();
  const tabs: SavedTab[] = [];
  for (const tab of store.open.tabs) {
    const doc = store.docs[recentKey(tab)];
    if (doc) tabs.push(toSavedTab(doc));
  }
  const recent: RecentDoc[] = Object.values(store.docs)
    .filter((doc) => doc.inHistory)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, RECENT_LIMIT)
    .map((doc) => ({ ...toMeta(doc), updatedAt: doc.updatedAt }));
  const favorites: FavoriteDoc[] = Object.values(store.docs)
    .filter((doc) => doc.favoritedAt != null)
    .sort((a, b) => (b.favoritedAt ?? 0) - (a.favoritedAt ?? 0))
    .map((doc) => ({
      ...toMeta(doc),
      favoritedAt: doc.favoritedAt ?? 0,
      tags: doc.tags,
    }));
  const active = Math.min(Math.max(store.open.active, 0), Math.max(tabs.length - 1, 0));
  return { tabs, active, recent, favorites, nextResultId: store.nextId };
}

import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, BookMarked, History, PanelLeftClose, PanelLeftOpen, Search, Tag } from "lucide-react";
import { Channel, isMyGo, onFileDrop } from "mygo-runtime";
import { Docs, LLM, Settings, Shell, events, type Config, type Message } from "@/mygo";
import {
  mockConfig,
  mockFetch,
  mockOpenDocument,
  mockReadHTML,
  mockReadEPUB,
  mockReadMarkdown,
  mockReadPDF,
  mockStream,
} from "@/dev-mock";
import { diag } from "@/diag";
import { Button } from "@/registry/components/button/button";
import { sanitizeHtml } from "@/sanitize";
import { renderMarkdownDocCached } from "@/markdown-cache";
import { isMarkdownPath } from "@/markdown-doc";
import { GUIDE_TITLE, GUIDE_URL, isGuideUrl } from "@/guide";
import {
  recentKey,
  recentMetaOf,
  favoriteMetaOf,
  savedTabOf,
  normalizeTags,
  RECENT_HOME_LIMIT,
  type DocMeta,
  type FavoriteDoc,
  type RecentDoc,
  type SavedTab,
} from "@/session";
import {
  loadStartup,
  openDocument as openStoredDocument,
  saveDocument,
  touchDocument,
  forgetDocument,
  saveOpenTabs,
  addFavorite,
  setFavoriteTags,
  removeFavorite as removeFavoriteDoc,
} from "@/history";
import { wrapRange } from "@/selection";
import { paragraphAround } from "@/paragraph";
import { selectionMarkup } from "@/doc-markup";
import { HtmlView } from "@/html-view";
import { ResultsPanel } from "@/results-panel";
import { DEFAULT_RESULT_FONT_SIZE } from "@/result-font";
import { DEFAULT_DOC_WIDTH, clampDocWidth } from "@/doc-width";
import { DEFAULT_DOC_FONT_SIZE, clampDocFontSize } from "@/doc-font";
import { applyTheme, normalizeTheme, type Appearance, type ThemeId } from "@/theme";
import { applyMarkStyle } from "@/mark-style";
import { clampZoom } from "@/zoom";
import type { DocImage, ResultItem, ResultTurn, Tab } from "@/types";
import styles from "./app.module.css";
// The usage guide is the same file the repository documents in, bundled as
// text so it stays in step with the app.
import usageGuide from "../USAGE.md?raw";

/** The PDF pane loads lazily: pdfjs-dist (a large, engine-hungry library)
 *  stays out of the startup path — and off old WebKits that never open a
 *  PDF at all. */
const PdfView = lazy(() => import("./pdf-view").then((m) => ({ default: m.PdfView })));

/** Settings and the tag editor are opened now and then, not at startup;
 *  their chunks load on first use. */
const SettingsDialog = lazy(() =>
  import("@/settings-dialog").then((m) => ({ default: m.SettingsDialog })),
);
const FavoriteTagsDialog = lazy(() =>
  import("@/favorite-tags-dialog").then((m) => ({ default: m.FavoriteTagsDialog })),
);

/** In the app the services are the bound Go methods; in a plain browser they
 *  are the dev mocks, so the whole flow can be tested without MyGo. */
const inApp = isMyGo();

/** The native shell draws the title bar; the page then leaves its own out. */
const nativeBar = inApp && new URLSearchParams(location.search).get("nativebar") === "1";

/** What every document loader answers: its address, HTML (or Markdown
 *  source), title and, for local files, the path it stands for. */
type FetchedDocResult = {
  url: string;
  html: string;
  title: string;
  format?: string;
  localPath?: string;
  sourceHash?: string;
};

const docsFetch = (url: string): Promise<FetchedDocResult> =>
  inApp ? Docs.fetch(url) : mockFetch(url);

const docsFetchFresh = (url: string): Promise<FetchedDocResult> =>
  inApp ? Docs.fetchFresh(url) : mockFetch(url);

const docsOpenDocument = (): Promise<string> =>
  inApp ? Docs.openDocument() : mockOpenDocument();

const docsReadPDF = (path: string): Promise<string> =>
  inApp ? Docs.readPDF(path) : mockReadPDF(path);

const docsReadEPUB = (path: string): Promise<FetchedDocResult> =>
  inApp ? Docs.readEPUB(path) : mockReadEPUB(path);

/** Links leave the reader and open in the system's default application. */
const openExternal = (url: string): void => {
  if (!inApp) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  void Shell.openExternal(url).catch((err) => console.error("open external link:", err));
};

const docsReadHTML = (path: string): Promise<FetchedDocResult> =>
  inApp ? Docs.readHTML(path) : mockReadHTML(path);

const docsReadMarkdown = (path: string): Promise<FetchedDocResult> =>
  inApp ? Docs.readMarkdown(path) : mockReadMarkdown(path);

const settingsGet = (): Promise<Config> => (inApp ? Settings.get() : Promise.resolve(mockConfig()));

const settingsSave = (cfg: Config): Promise<void> =>
  inApp ? Settings.save(cfg) : Promise.resolve();

/** Streams a translation: the Go service through a channel in the app,
 *  the mock word by word in a browser. */
function llmTranslate(text: string, context: string, onDelta: (s: string) => void): Promise<void> {
  if (!inApp) return mockStream("translate", onDelta);
  const ch = new Channel<string>(onDelta);
  return LLM.translate(text, context, ch);
}

/** Streams an ask answer for a whole conversation: the Go service through a
 *  channel in the app, the mock word by word in a browser. */
function llmAsk(history: Message[], onDelta: (s: string) => void): Promise<void> {
  if (!inApp) return mockStream("ask", onDelta);
  const ch = new Channel<string>(onDelta);
  return LLM.ask(history, ch);
}

/** Streams a translation of a whole document's main body. */
function llmTranslateDocument(text: string, onDelta: (s: string) => void): Promise<void> {
  if (!inApp) return mockStream("translate", onDelta);
  const ch = new Channel<string>(onDelta);
  return LLM.translateDocument(text, ch);
}

/** Streams an answer about a whole document's main body. */
function llmAskDocument(question: string, text: string, onDelta: (s: string) => void): Promise<void> {
  if (!inApp) return mockStream("ask", onDelta);
  const ch = new Channel<string>(onDelta);
  return LLM.askDocument(question, text, ch);
}

/** The first user turn of an ask conversation: the selected text (or the
 *  document body) and the question about it. The paragraph around a
 *  selection rides along as context only; it is not part of the answer. */
const askUserTurn = (text: string, prompt: string, scope?: ResultItem["scope"], context?: string) => {
  const body =
    (scope === "document" ? "Document text" : "Selected text") + ":\n\n" + text;
  const around = context
    ? "\n\nSurrounding paragraph (context only; do not translate or quote it unless asked):\n\n" + context
    : "";
  return body + around + "\n\nQuestion or instruction:\n\n" + prompt;
};

/** Rebuilds a card's conversation for the next follow-up. A translation
 *  seeds it with the instruction that produced it, so the model sees the
 *  source text, its surrounding paragraph, the translation and every
 *  earlier exchange. */
function historyFromCard(card: ResultItem): Message[] {
  const msgs: Message[] = [];
  const first = card.kind === "translate" ? card.prompt || "Translate this text into Chinese." : (card.prompt ?? "");
  // A translation is continued in the format it was asked in, markup and
  // all, so the model keeps the structure it was told to preserve.
  const source = card.kind === "translate" ? (card.sourceMarkup ?? card.sourceText) : card.sourceText;
  msgs.push({ role: "user", content: askUserTurn(source, first, card.scope, card.contextText) });
  if (card.content) msgs.push({ role: "assistant", content: card.content });
  for (const turn of card.turns ?? []) {
    msgs.push({ role: "user", content: turn.prompt });
    if (turn.content) msgs.push({ role: "assistant", content: turn.content });
  }
  return msgs;
}

let tabSeq = 1;
let resultSeq = 1;

function makeTab(): Tab {
  return {
    id: tabSeq++,
    kind: "start",
    title: "新标签页",
    url: "",
    loading: false,
    loadError: "",
    html: "",
    htmlBase: "",
    results: [],
    reader: false,
    split: true,
    splitWidth: 440,
    zoom: 1,
  };
}

/** remapResults gives a document opened from the home page fresh ids, so
 *  its cards and marks cannot collide with another tab's. */
function remapResults(results: ResultItem[]): ResultItem[] {
  const ids = new Map<number, number>();
  const mapped = results.map((r) => {
    const id = resultSeq++;
    ids.set(r.id, id);
    return { ...r, id };
  });
  return mapped.map((r) =>
    r.sessionId != null ? { ...r, sessionId: ids.get(r.sessionId) ?? r.sessionId } : r,
  );
}

/** What the tag editor is working on: a tab about to be collected, or a
 *  favorite already in the anthology. */
interface TagEditorState {
  mode: "collect" | "edit";
  kind: "html" | "pdf";
  key: string;
  title: string;
  url: string;
  tags: string[];
  tabId?: number;
}

export default function App() {
  const [tabs, setTabs] = useState<Tab[]>(() => [makeTab()]);
  const [activeId, setActiveId] = useState(() => tabs[0]!.id);
  /** The left tab column; expanded by default. */
  const [sidebarOpen, setSidebarOpen] = useState(true);
  /** The address of the active tab, edited in the top bar. */
  const [address, setAddress] = useState("");
  const [config, setConfig] = useState<Config | null>(null);
  /** The light/dark appearance the chosen theme currently resolves to; the
   *  document iframes need it to pick their own surface and code palette. */
  const [appearance, setAppearance] = useState<Appearance>(() =>
    document.documentElement.dataset.theme === "dark" ? "dark" : "light",
  );
  const [activeResult, setActiveResult] = useState<number | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** The reading history column on the right; collapsed by default. */
  const [historyOpen, setHistoryOpen] = useState(false);
  /** The anthology page: documents the reader collected for later. */
  const [anthologyOpen, setAnthologyOpen] = useState(false);
  const [scrollTo, setScrollTo] = useState<{ id: number; ts: number } | null>(null);
  /** A card the reading assistant should reveal: its mark was clicked, or
   *  the action that made it was just submitted. */
  const [focusedResult, setFocusedResult] = useState<{ id: number; ts: number } | null>(null);
  const [removedResult, setRemovedResult] = useState<{ id: number; ts: number } | null>(null);
  const [clearedResults, setClearedResults] = useState<{ ts: number } | null>(null);
  /** Documents read before, for the home page and new tabs. */
  const [recent, setRecent] = useState<RecentDoc[]>([]);
  /** Documents collected in the anthology, newest first. */
  const [favorites, setFavorites] = useState<FavoriteDoc[]>([]);
  /** The tag editor: open while the reader labels one collected document. */
  const [tagEditor, setTagEditor] = useState<TagEditorState | null>(null);
  /** The dialogs load with their first opening, then stay mounted so their
   *  closing animation still plays. Keeps a rarely opened, heavy dialog out
   *  of the startup bundle. */
  const [dialogsWanted, setDialogsWanted] = useState({ settings: false, tags: false });
  useEffect(() => {
    if (!settingsOpen) return;
    setDialogsWanted((d) => (d.settings ? d : { ...d, settings: true }));
  }, [settingsOpen]);
  useEffect(() => {
    if (!tagEditor) return;
    setDialogsWanted((d) => (d.tags ? d : { ...d, tags: true }));
  }, [tagEditor]);
  /** The latest tabs, for callbacks that read state outside render. */
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  /** Whether the stored session has been read; nothing is saved before
   *  that, or an empty start view would replace it. */
  const hydrated = useRef(false);
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const recentRef = useRef(recent);
  recentRef.current = recent;
  const favoritesRef = useRef(favorites);
  favoritesRef.current = favorites;
  /** The last snapshot written for each open document, so a tab is only
   *  rewritten when something about it actually changed. */
  const savedDocs = useRef(new Map<string, string>());
  /** The last tab layout written. */
  const savedLayout = useRef("");
  /** The last dropped batch, so two reports of one drop open one tab. */
  const lastDropRef = useRef({ key: "", at: 0 });

  useEffect(() => {
    settingsGet().then(setConfig).catch((err) => console.error("settings:", err));
  }, []);

  // The chosen theme paints the app and its documents. "auto" keeps the
  // original light/dark palette and follows the system; a flavor pins one
  // appearance until the reader picks another. A layout effect puts the
  // tokens in place before the document iframes copy them.
  useLayoutEffect(() => {
    if (!config) return;
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const theme = normalizeTheme(config.theme);
    const apply = () => setAppearance(applyTheme(theme, mq.matches));
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [config]);

  // The code blocks of answers wear the theme the reader picked.
  useEffect(() => {
    document.documentElement.dataset.codeTheme = config?.codeTheme || "soft";
  }, [config?.codeTheme]);

  // Marks (in PDF tabs and the app's own document) follow the chosen style
  // and color; HTML tabs stamp the same choice on their frame document.
  useEffect(() => {
    applyMarkStyle(document.documentElement, config?.markStyle, config?.markColor);
  }, [config?.markStyle, config?.markColor]);

  const patchTab = useCallback((id: number, patch: Partial<Tab>) => {
    setTabs((ts) => ts.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }, []);

  /** Take a document's title unless the reader renamed the tab. */
  const patchTitle = useCallback((id: number, title: string) => {
    if (!title) return;
    setTabs((ts) => ts.map((t) => (t.id === id && !t.titleLocked ? { ...t, title } : t)));
  }, []);

  /** Rename one tab in the reader's own words. This changes the label in
   *  the tab column (and the saved session) only; the file itself is never
   *  touched. */
  const renameTab = useCallback(
    (id: number, title: string) => {
      const value = title.trim();
      if (!value) return;
      patchTab(id, { title: value, titleLocked: true });
    },
    [patchTab],
  );

  /** A document opened into a tab starts with its own title again; a
   *  restore of the same document keeps the name the reader gave it. */
  const unlockTitle = useCallback(
    (id: number) => {
      setTabs((ts) => ts.map((t) => (t.id === id && t.titleLocked ? { ...t, titleLocked: false } : t)));
    },
    [],
  );

  /** Load a local HTML file into a tab: Go serves its directory over
   *  loopback, so its stylesheets, images and fonts load, and scripts run
   *  while the page is rendered. */
  const loadLocalHtml = useCallback(
    async (tabId: number, path: string, keepLock = false) => {
      if (!keepLock) unlockTitle(tabId);
      patchTab(tabId, { kind: "html", format: undefined, reader: false, loading: true, loadError: "" });
      patchTitle(tabId, baseName(path));
      try {
        const doc = await docsReadHTML(path);
        patchTab(tabId, {
          kind: "html",
          format: undefined,
          html: await sanitizeHtml(doc.html, doc.url),
          htmlBase: doc.url,
          url: path,
          loading: false,
          pdf: undefined,
        });
        patchTitle(tabId, doc.title || baseName(path));
      } catch (err) {
        patchTab(tabId, { loading: false, loadError: (err as Error).message ?? String(err) });
      }
    },
    [patchTab, patchTitle, unlockTitle],
  );

  /** Show rendered Markdown in the tab's HTML pane. The address stays the
   *  document's own — a file path or a URL — so the session reloads it. */
  const showMarkdown = useCallback(
    (tabId: number, doc: FetchedDocResult, address: string, fallbackTitle: string) => {
      const show = (html: string) => {
        patchTab(tabId, {
          kind: "html",
          format: "markdown",
          html,
          htmlBase: doc.url,
          url: address,
          loading: false,
          loadError: "",
          pdf: undefined,
        });
        patchTitle(tabId, markdownName(address) || fallbackTitle);
      };
      renderMarkdownDocCached(address, doc.html, doc.sourceHash ?? "", doc.url).then(show, (err: Error) =>
        patchTab(tabId, { loading: false, loadError: err.message ?? String(err) }),
      );
    },
    [patchTab, patchTitle],
  );

  /** Load a local Markdown file into a tab: render it into the safe HTML
   *  document the reader shows, selecting and marking like any page. */
  const loadMarkdown = useCallback(
    async (tabId: number, path: string, keepLock = false) => {
      if (!keepLock) unlockTitle(tabId);
      patchTab(tabId, {
        kind: "html",
        format: "markdown",
        reader: false,
        loading: true,
        loadError: "",
      });
      patchTitle(tabId, baseName(path));
      try {
        const doc = await docsReadMarkdown(path);
        showMarkdown(tabId, doc, path, baseName(path));
      } catch (err) {
        patchTab(tabId, { loading: false, loadError: (err as Error).message ?? String(err) });
      }
    },
    [patchTab, patchTitle, showMarkdown, unlockTitle],
  );

  /** Load the app's usage guide (USAGE.md, shipped with the page) into a
   *  tab as Markdown, so it reads and translates like any other document. */
  const loadGuide = useCallback(
    (tabId: number, keepLock = false) => {
      setAnthologyOpen(false);
      if (!keepLock) unlockTitle(tabId);
      patchTab(tabId, {
        kind: "html",
        format: "markdown",
        url: GUIDE_URL,
        reader: false,
        loading: true,
        loadError: "",
        html: "",
        pdf: undefined,
      });
      patchTitle(tabId, GUIDE_TITLE);
      renderMarkdownDocCached(GUIDE_URL, usageGuide, "", GUIDE_URL).then(
        (html) => patchTab(tabId, { html, htmlBase: GUIDE_URL, loading: false, loadError: "" }),
        (err: Error) => patchTab(tabId, { loading: false, loadError: err.message ?? String(err) }),
      );
    },
    [patchTab, patchTitle, unlockTitle],
  );

  /** Open the usage guide, which the menu bar and the tray menu ask for: an
   *  open copy comes forward, else the start tab or a new one takes it. */
  const openGuide = useCallback(() => {
    const open = tabsRef.current.find((t) => t.url === GUIDE_URL);
    if (open) {
      setActiveId(open.id);
      return;
    }
    const active = tabsRef.current.find((t) => t.id === activeIdRef.current);
    if (active && active.kind === "start") {
      loadGuide(active.id);
      return;
    }
    const tab = makeTab();
    setTabs((ts) => [...ts, tab]);
    setActiveId(tab.id);
    loadGuide(tab.id);
  }, [loadGuide]);

  /** Load a local EPUB into a tab. Go unpacks the book and joins its spine
   *  into one page, served beside the book's own styles and images, so the
   *  reader selects, marks and asks about it like any other document. */
  const loadEpub = useCallback(
    async (tabId: number, path: string, keepLock = false) => {
      if (!keepLock) unlockTitle(tabId);
      patchTab(tabId, {
        kind: "html",
        format: "epub",
        reader: false,
        loading: true,
        loadError: "",
        html: "",
        htmlBase: "",
        pdf: undefined,
      });
      patchTitle(tabId, baseName(path).replace(/\.epub$/i, ""));
      try {
        const doc = await docsReadEPUB(path);
        patchTab(tabId, {
          kind: "html",
          format: "epub",
          html: await sanitizeHtml(doc.html, doc.url),
          htmlBase: doc.url,
          url: path,
          loading: false,
          loadError: "",
          pdf: undefined,
        });
        patchTitle(tabId, doc.title || baseName(path));
      } catch (err) {
        patchTab(tabId, { loading: false, loadError: (err as Error).message ?? String(err) });
      }
    },
    [patchTab, patchTitle, unlockTitle],
  );

  /** Load a PDF from a path into a tab, for the dialog and for restore. */
  const loadPdf = useCallback(
    async (tabId: number, path: string, keepLock = false) => {
      if (!keepLock) unlockTitle(tabId);
      patchTab(tabId, { kind: "pdf", reader: false, loading: true, loadError: "" });
      patchTitle(tabId, baseName(path));
      try {
        const pdfUrl = await docsReadPDF(path);
        patchTab(tabId, {
          kind: "pdf",
          pdf: { path, name: baseName(path), url: pdfUrl },
          url: path,
          loading: false,
        });
        patchTitle(tabId, baseName(path));
      } catch (err) {
        patchTab(tabId, { loading: false, loadError: (err as Error).message ?? String(err) });
      }
    },
    [patchTab, patchTitle, unlockTitle],
  );

  /** Load a local file the address bar or the file dialog names: the kind
   *  is decided from the file's name before anything is read. */
  const loadLocalPath = useCallback(
    (tabId: number, path: string, keepLock = false) => {
      setAnthologyOpen(false);
      switch (localDocumentKind(path)) {
        case "pdf":
          void loadPdf(tabId, path, keepLock);
          break;
        case "epub":
          void loadEpub(tabId, path, keepLock);
          break;
        case "markdown":
          void loadMarkdown(tabId, path, keepLock);
          break;
        default:
          void loadLocalHtml(tabId, path, keepLock);
      }
    },
    [loadEpub, loadLocalHtml, loadMarkdown, loadPdf],
  );

  /** Load a web page into a tab: fetch through Go, sanitize, show in the iframe.
   *  `fresh` bypasses Go's recent-page cache for a retry or refresh. */
  const loadUrl = useCallback(
    (tabId: number, rawUrl: string, keepLock = false, fresh = false) => {
      setAnthologyOpen(false);
      let url = rawUrl.trim();
      if (!url) return;
      if (url === GUIDE_URL) {
        loadGuide(tabId, keepLock);
        return;
      }
      const local = localFilePath(url);
      if (local) {
        loadLocalPath(tabId, local, keepLock);
        return;
      }
      if (!keepLock) unlockTitle(tabId);
      if (!/^https?:\/\//i.test(url)) url = "https://" + url;
      patchTab(tabId, {
        kind: "html",
        format: undefined,
        reader: false,
        url,
        loading: true,
        loadError: "",
        html: "",
        pdf: undefined,
      });
      patchTitle(tabId, url);
      (fresh ? docsFetchFresh : docsFetch)(url)
        .then(async (doc) => {
          const address = doc.localPath || doc.url;
          if (doc.format === "markdown") {
            showMarkdown(tabId, doc, address, safeHost(address));
            return;
          }
          patchTab(tabId, {
            format: undefined,
            html: await sanitizeHtml(doc.html, doc.url),
            htmlBase: doc.url,
            url: address,
            loading: false,
          });
          patchTitle(tabId, doc.title || safeHost(address));
        })
        .catch((err: Error) =>
          patchTab(tabId, { loading: false, loadError: err.message ?? String(err) }),
        );
    },
    [patchTab, patchTitle, loadGuide, loadLocalPath, showMarkdown, unlockTitle],
  );

  /** Retry loading a tab's document: a failed web fetch, a refreshed page,
   *  or a local file read again, keeping the reader's own title. */
  const reloadTab = useCallback(
    (tabId: number) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || tab.kind === "start" || !tab.url) return;
      if (tab.url === GUIDE_URL) {
        loadGuide(tabId, true);
        return;
      }
      if (tab.kind === "pdf") {
        void loadPdf(tabId, tab.url, true);
        return;
      }
      const local = localFilePath(tab.url);
      if (local) {
        loadLocalPath(tabId, local, true);
        return;
      }
      loadUrl(tabId, tab.url, true, true);
    },
    [loadGuide, loadLocalPath, loadPdf, loadUrl],
  );

  /** Ask for a document; its kind is detected from the picked file. */
  const openDocument = useCallback(
    async (tabId: number) => {
      try {
        const path = await docsOpenDocument();
        if (!path) return;
        loadLocalPath(tabId, path);
      } catch (err) {
        patchTab(tabId, { loading: false, loadError: (err as Error).message ?? String(err) });
      }
    },
    [loadLocalPath, patchTab],
  );

  /** Files dropped from Finder or Explorer. The first one fills the empty
   *  start tab when it is showing; every other file gets a tab of its own.
   *  The kind of each file is detected from its name before it is read. */
  const openDroppedFiles = useCallback(
    (paths: string[]) => {
      const files = paths.filter((path) => path.trim() !== "");
      if (files.length === 0) return;
      // The native surface and the page can both report the same drop;
      // open one batch once.
      const key = [...files].sort().join("\n");
      const now = Date.now();
      const last = lastDropRef.current;
      if (last.key === key && now - last.at < 1500) return;
      lastDropRef.current = { key, at: now };
      const active = tabsRef.current.find((t) => t.id === activeIdRef.current);
      const first = files[0]!;
      if (active && active.kind === "start") {
        loadLocalPath(active.id, first);
      } else {
        const tab = makeTab();
        setTabs((ts) => [...ts, tab]);
        setActiveId(tab.id);
        loadLocalPath(tab.id, first);
      }
      for (const path of files.slice(1)) {
        const tab = makeTab();
        setTabs((ts) => [...ts, tab]);
        loadLocalPath(tab.id, path);
      }
    },
    [loadLocalPath],
  );

  useEffect(() => {
    if (!inApp) return;
    // The window reports drops the native surface takes; the page reports
    // the ones it sees. Either opens the files, and duplicates are ignored.
    const offNative = onFileDrop(({ paths }) => openDroppedFiles(paths));
    const offShell = events.shellFiles.on((paths) => openDroppedFiles(paths));
    return () => {
      offNative();
      offShell();
    };
  }, [openDroppedFiles]);

  /** Put a stored document into a tab and start loading its page. */
  const applyStoredDoc = useCallback(
    (tabId: number, doc: SavedTab) => {
      const results = remapResults(doc.results);
      patchTab(tabId, {
        kind: doc.kind,
        format: doc.format,
        titleLocked: doc.titleLocked,
        url: doc.url,
        title: doc.title || baseName(doc.url),
        results,
        split: doc.split && results.length > 0,
        splitWidth: doc.splitWidth,
        zoom: doc.zoom,
        loading: true,
        loadError: "",
        html: "",
        htmlBase: "",
        pdf: undefined,
      });
      if (doc.kind === "pdf") void loadPdf(tabId, doc.url, true);
      else if (doc.source === "file") void loadLocalPath(tabId, doc.url, true);
      else loadUrl(tabId, doc.url, true);
    },
    [loadLocalPath, loadPdf, loadUrl, patchTab],
  );

  /** Load a stored document's results and open it in a tab. A document the
   *  store no longer has still opens by its address, without results. */
  const openStored = useCallback(
    async (tabId: number, doc: DocMeta) => {
      let full: SavedTab;
      try {
        full = await openStoredDocument(doc.kind, doc.url);
      } catch (err) {
        console.error("open stored document:", err);
        full = {
          kind: doc.kind,
          format: doc.format,
          title: doc.title,
          url: doc.url,
          source: doc.source,
          results: [],
          split: true,
          splitWidth: 440,
          zoom: 1,
        };
      }
      applyStoredDoc(tabId, full);
    },
    [applyStoredDoc],
  );

  /** Open a document from the home page's list into its own tab. */
  const openRecentFromHome = useCallback(
    (tabId: number, doc: RecentDoc) => {
      void openStored(tabId, doc);
    },
    [openStored],
  );

  /** Open a document from the history column: an open one is brought to
   *  the front; otherwise it opens in the start tab or in a new one. */
  const restoreRecent = useCallback(
    (doc: DocMeta) => {
      setAnthologyOpen(false);
      const open = tabsRef.current.find((t) => t.kind === doc.kind && t.url === doc.url);
      if (open) {
        setActiveId(open.id);
        return;
      }
      const active = tabsRef.current.find((t) => t.id === activeIdRef.current);
      if (active && active.kind === "start") {
        void openStored(active.id, doc);
        return;
      }
      const tab = makeTab();
      setTabs((ts) => [...ts, tab]);
      setActiveId(tab.id);
      void openStored(tab.id, doc);
    },
    [openStored],
  );

  // Restore the open tabs once: their results come from SQLite with them,
  // the documents themselves reload from their URL or path.
  useEffect(() => {
    let cancelled = false;
    const timers: number[] = [];
    let idleHandle: number | null = null;
    void loadStartup().then((saved) => {
      if (cancelled) return;
      resultSeq = Math.max(resultSeq, saved.nextResultId);
      if (saved.tabs.length === 0) {
        setRecent(saved.recent);
        setFavorites(saved.favorites);
        savedLayout.current = JSON.stringify({ tabs: [], active: 0 });
        hydrated.current = true;
        return;
      }
      const restored = saved.tabs.map((st) => {
        const tab = makeTab();
        tab.kind = st.kind;
        tab.format = st.format;
        tab.titleLocked = st.titleLocked;
        tab.title = st.title || baseName(st.url);
        tab.url = st.url;
        tab.results = st.results;
        tab.split = st.split && st.results.length > 0;
        tab.splitWidth = st.splitWidth;
        tab.zoom = st.zoom;
        tab.loading = true;
        return tab;
      });
      // New results must not reuse the ids the restored ones carry.
      resultSeq = Math.max(resultSeq, ...restored.flatMap((t) => t.results.map((r) => r.id + 1)));
      hydrated.current = true;
      setTabs(restored);
      const activeIndex = Math.min(saved.active, restored.length - 1);
      const active = restored[activeIndex] ?? restored[0]!;
      setActiveId(active.id);
      setRecent(saved.recent);
      setFavorites(saved.favorites);

      // The store already holds exactly this state: seed the save snapshots
      // so restoring does not rewrite every document.
      for (const tab of restored) {
        savedDocs.current.set(recentKey(tab), JSON.stringify(savedTabOf(tab)));
      }
      savedLayout.current = JSON.stringify({
        tabs: restored.map((t) => ({ kind: t.kind === "pdf" ? "pdf" : "html", url: t.url })),
        active: activeIndex,
      });

      const loadOne = (i: number) => {
        const tab = restored[i]!;
        const st = saved.tabs[i]!;
        if (st.kind === "pdf") void loadPdf(tab.id, st.url, true);
        else if (st.source === "file") void loadLocalPath(tab.id, st.url, true);
        else loadUrl(tab.id, st.url, true);
      };

      // The active document loads at once so the first screen is ready; the
      // rest queue in the background, one at a time, after the first paint.
      // Otherwise a many-tab restore fires every fetch, render and PDF
      // decode at once and the reader waits on all of them.
      loadOne(activeIndex);
      const queue = restored.map((_, i) => i).filter((i) => i !== activeIndex);
      const pump = () => {
        if (cancelled) return;
        const i = queue.shift();
        if (i === undefined) return;
        loadOne(i);
        timers.push(window.setTimeout(pump, 250));
      };
      const startBackground = () => {
        idleHandle = null;
        pump();
      };
      if (typeof window.requestIdleCallback === "function") {
        idleHandle = window.requestIdleCallback(startBackground, { timeout: 1500 });
      } else {
        timers.push(window.setTimeout(startBackground, 300));
      }
    }).catch((err) => {
      // Saving from an unrestored state is better than never saving.
      console.error("session restore:", err);
      hydrated.current = true;
    });
    return () => {
      cancelled = true;
      timers.forEach((t) => window.clearTimeout(t));
      if (idleHandle !== null) window.cancelIdleCallback(idleHandle);
    };
  }, [loadLocalPath, loadPdf, loadUrl]);

  /** Note a document as recently read, with the context it has now. The
   *  usage guide is app help, not a document, so it stays out of the list. */
  const recordRecent = useCallback((tab: Tab) => {
    if (tab.kind === "start" || !tab.url || isGuideUrl(tab.url)) return;
    // Persist the document (results included) and mark it read, so closing
    // the tab right after this cannot lose the answers it carries.
    void touchDocument(savedTabOf(tab)).catch((err: Error) => console.error("touch document:", err));
    setRecent((list) => {
      const entry = recentMetaOf(tab);
      const next = [entry, ...list.filter((e) => recentKey(e) !== recentKey(entry))].slice(0, 200);
      recentRef.current = next;
      return next;
    });
  }, []);

  /** Forget a document that is not open in any tab. */
  const removeRecent = useCallback((doc: RecentDoc) => {
    const key = recentKey(doc);
    // An open document is removed by closing its tab, not from history.
    if (tabsRef.current.some((t) => t.kind !== "start" && t.url && recentKey(t) === key)) return;
    void forgetDocument(doc).catch((err: Error) => console.error("forget document:", err));
    setRecent((list) => {
      const next = list.filter((e) => recentKey(e) !== key);
      recentRef.current = next;
      return next;
    });
  }, []);

  /** Open the tag editor for a tab: collecting it the first time, or
   *  relabeling the entry already in the anthology. */
  const openFavoriteTags = useCallback((id: number) => {
    const tab = tabsRef.current.find((t) => t.id === id);
    if (!tab || tab.kind === "start" || !tab.url || isGuideUrl(tab.url)) return;
    const key = recentKey(tab);
    const existing = favoritesRef.current.find((doc) => recentKey(doc) === key);
    setTagEditor({
      mode: existing ? "edit" : "collect",
      kind: tab.kind === "pdf" ? "pdf" : "html",
      key,
      title: tab.title || baseName(tab.url),
      url: tab.url,
      tabId: id,
      tags: existing?.tags ?? [],
    });
  }, []);

  /** Open the tag editor for an entry already listed in the anthology. */
  const editFavoriteTags = useCallback((doc: FavoriteDoc) => {
    setTagEditor({
      mode: "edit",
      kind: doc.kind,
      key: recentKey(doc),
      title: doc.title || baseName(doc.url),
      url: doc.url,
      tags: doc.tags ?? [],
    });
  }, []);

  /** Save what the tag editor collected: a fresh favorite, or the labels of
   *  one already in the anthology. */
  const saveFavoriteTags = useCallback(
    (tags: string[]) => {
      const editor = tagEditor;
      if (!editor) return;
      const labels = normalizeTags(tags);
      if (editor.mode === "collect") {
        const tab = tabsRef.current.find((t) => t.id === editor.tabId);
        if (!tab) {
          setTagEditor(null);
          return;
        }
        const doc = favoriteMetaOf(tab, labels);
        const stored = savedTabOf(tab);
        // Collecting keeps the reading context: write the document first, so
        // the anthology entry always has a row and its results.
        void (async () => {
          try {
            await saveDocument(stored);
            savedDocs.current.set(recentKey(tab), JSON.stringify(stored));
            await addFavorite(doc, labels);
          } catch (err) {
            console.error("add favorite:", err);
          }
        })();
        setFavorites((list) => {
          const next = [doc, ...list.filter((seen) => recentKey(seen) !== editor.key)];
          favoritesRef.current = next;
          return next;
        });
      } else {
        void setFavoriteTags({ kind: editor.kind, url: editor.url }, labels).catch((err: Error) =>
          console.error("set favorite tags:", err),
        );
        setFavorites((list) => {
          const next = list.map((doc) =>
            recentKey(doc) === editor.key ? { ...doc, tags: labels } : doc,
          );
          favoritesRef.current = next;
          return next;
        });
      }
      setTagEditor(null);
    },
    [tagEditor],
  );

  /** Take a tab's document out of the anthology from its own menu. */
  const unfavoriteTab = useCallback((id: number) => {
    const tab = tabsRef.current.find((t) => t.id === id);
    if (!tab) return;
    const key = recentKey(tab);
    void removeFavoriteDoc(tab).catch((err: Error) => console.error("remove favorite:", err));
    setFavorites((list) => {
      const next = list.filter((doc) => recentKey(doc) !== key);
      favoritesRef.current = next;
      return next;
    });
  }, []);

  /** Take a document out of the anthology. */
  const removeFavorite = useCallback((doc: FavoriteDoc) => {
    const key = recentKey(doc);
    void removeFavoriteDoc(doc).catch((err: Error) => console.error("remove favorite:", err));
    setFavorites((list) => {
      const next = list.filter((e) => recentKey(e) !== key);
      favoritesRef.current = next;
      return next;
    });
  }, []);

  /** Open a collected document and put the anthology away, so the reader
   *  lands in the document rather than on the list. */
  const openFavorite = useCallback(
    (doc: FavoriteDoc) => {
      setAnthologyOpen(false);
      restoreRecent(doc);
    },
    [restoreRecent],
  );

  const closeAnthology = useCallback(() => setAnthologyOpen(false), []);

  // A document counts as read once the active tab settles: not on every
  // streamed token, but right after reading stops.
  useEffect(() => {
    if (!hydrated.current) return;
    const timer = window.setTimeout(() => {
      const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
      if (tab) recordRecent(tab);
    }, 700);
    return () => window.clearTimeout(timer);
  }, [tabs, activeId, recordRecent]);

  // Leaving a document for another tab also counts: keep the context it had
  // at that moment, in case the tab is closed before the timer above runs.
  const prevActiveId = useRef(activeId);
  useEffect(() => {
    if (!hydrated.current) return;
    const prev = tabsRef.current.find((t) => t.id === prevActiveId.current);
    if (prev && prev.id !== activeId) recordRecent(prev);
    prevActiveId.current = activeId;
  }, [activeId, recordRecent]);

  /** Write the open documents that changed since their last snapshot, then
   *  the tab layout. A document's row holds its results, so this is the only
   *  place results are persisted; unchanged tabs are skipped. */
  const persistOpenTabs = useCallback(async () => {
    const current = tabsRef.current.filter(
      (t) => t.kind !== "start" && t.url && !isGuideUrl(t.url),
    );
    const snapshots = savedDocs.current;
    for (const tab of current) {
      const stored = savedTabOf(tab);
      const key = recentKey(tab);
      const signature = JSON.stringify(stored);
      if (snapshots.get(key) === signature) continue;
      try {
        await saveDocument(stored);
        snapshots.set(key, signature);
      } catch (err) {
        console.error("save document:", err);
      }
    }
    const live = new Set(current.map(recentKey));
    for (const key of [...snapshots.keys()]) {
      if (!live.has(key)) snapshots.delete(key);
    }
    const index = current.findIndex((t) => t.id === activeIdRef.current);
    const layout = {
      tabs: current.map((t) => ({ kind: t.kind === "pdf" ? "pdf" : "html", url: t.url })),
      active: index < 0 ? 0 : index,
    };
    const signature = JSON.stringify(layout);
    if (signature === savedLayout.current) return;
    try {
      await saveOpenTabs(layout.tabs, layout.active);
      savedLayout.current = signature;
    } catch (err) {
      console.error("save open tabs:", err);
    }
  }, []);

  // Save the open documents as they change; the delay keeps a streaming
  // answer from writing to the database on every token.
  useEffect(() => {
    if (!hydrated.current) return;
    const timer = window.setTimeout(() => {
      void persistOpenTabs();
    }, 500);
    return () => window.clearTimeout(timer);
  }, [tabs, activeId, persistOpenTabs]);

  // One last save when the window goes away, for a change made in the last
  // few hundred milliseconds.
  useEffect(() => {
    const flush = () => {
      if (hydrated.current) void persistOpenTabs();
    };
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, [persistOpenTabs]);

  /** Stream one result into its card (or one of its turns), from its
   *  starter promise. */
  const streamResult = useCallback(
    (
      tabId: number,
      id: number,
      kind: "translate" | "ask",
      start: (onDelta: (s: string) => void) => Promise<void>,
      turnIndex?: number,
    ) => {
      // An incomplete provider is the most likely failure: say so up front.
      // The logoscode engine needs no provider at all.
      const viaLogoscode = config?.engine === "logoscode";
      const active = config?.providers?.[config.activeIndex];
      if (!viaLogoscode && (!active || !active.baseUrl || !active.token || !active.model)) {
        setSettingsOpen(true);
      }
      const engineName = viaLogoscode ? "logoscode" : active ? active.name || active.baseUrl : "(none)";

      // A card streams its own content; a follow-up streams into its turn.
      const update = (r: ResultItem, change: { append?: string; status?: ResultTurn["status"]; error?: string }): ResultItem => {
        const nextError = change.status === "error" ? change.error : undefined;
        if (turnIndex == null) {
          return {
            ...r,
            content: change.append ? r.content + change.append : r.content,
            status: change.status ?? r.status,
            error: change.status ? nextError : r.error,
          };
        }
        return {
          ...r,
          turns: (r.turns ?? []).map((turn, i) =>
            i === turnIndex
              ? {
                  ...turn,
                  content: change.append ? turn.content + change.append : turn.content,
                  status: change.status ?? turn.status,
                  error: change.status ? nextError : turn.error,
                }
              : turn,
          ),
        };
      };
      const patch = (change: { append?: string; status?: ResultTurn["status"]; error?: string }) =>
        setTabs((ts) =>
          ts.map((t) =>
            t.id === tabId ? { ...t, results: t.results.map((r) => (r.id === id ? update(r, change) : r)) } : t,
          ),
        );

      // The Go service already batches deltas, but a burst can still arrive
      // between frames. Accumulate here and paint at most once per frame, so
      // a fast stream does not run a React render per token.
      let pending = "";
      let frame = 0;
      const flush = () => {
        if (frame) {
          cancelAnimationFrame(frame);
          frame = 0;
        }
        if (!pending) return;
        const text = pending;
        pending = "";
        patch({ append: text });
      };
      const onDelta = (delta: string) => {
        pending += delta;
        if (frame) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (!pending) return;
          const text = pending;
          pending = "";
          patch({ append: text });
        });
      };

      let done: Promise<void>;
      try {
        diag("llm", { kind, id, return_turn: turnIndex ?? null, provider: engineName });
        console.info("[lamplight] llm start:", kind, { id, turn: turnIndex ?? null, provider: engineName });
        done = start(onDelta);
      } catch (err) {
        diag("llm-start-failed", { msg: String(err) });
        console.error("[lamplight] llm start failed:", err);
        done = Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
      done.then(
        () => {
          flush();
          diag("done", { kind, id, return_turn: turnIndex ?? null });
          patch({ status: "done" });
        },
        (err: unknown) => {
          flush();
          diag("llm-failed", { kind, id, return_turn: turnIndex ?? null, msg: err instanceof Error ? err.message : String(err) });
          console.error("[lamplight] llm failed:", err);
          patch({ status: "error", error: err instanceof Error ? err.message : String(err) });
        },
      );
    },
    [config],
  );

  /** Show a result in the reading assistant column, reopening the column
   *  when it was collapsed. The ts makes a repeated request a new signal. */
  const focusResult = useCallback((tabId: number, id: number) => {
    setActiveResult(id);
    setTabs((ts) => ts.map((t) => (t.id === tabId && !t.split ? { ...t, split: true } : t)));
    setFocusedResult({ id, ts: Date.now() });
  }, []);
  const clearFocusedResult = useCallback(() => setFocusedResult(null), []);

  /** A card's mark was clicked: highlight it and scroll its card into view.
   *  Stable, so a memoized TabContent is not re-rendered by a new closure. */
  const activateResult = useCallback((id: number) => {
    setActiveResult(id);
    setScrollTo({ id, ts: Date.now() });
  }, []);

  /** A selection action: anchor the source with marks, then stream the answer
   *  (or, for a note, save the reader's remark without calling the model). */
  const runAction = useCallback(
    (
      tabId: number,
      kind: "translate" | "ask" | "note",
      text: string,
      doc: Document,
      range: Range,
      prompt?: string,
    ) => {
      const id = resultSeq++;
      diag("run", { kind, id });
      console.info("[lamplight] runAction:", kind, { id, textLen: text.length, hasDoc: !!doc });
      // The model gets the whole paragraph the selection sits in, so a word
      // or pronoun resolves; the card and its mark keep the selection alone.
      let context = "";
      if (kind !== "note") {
        try {
          context = paragraphAround(range, text);
        } catch (err) {
          console.error("[lamplight] paragraph context failed:", err);
        }
      }
      // Read the selection's structure before the marks split its text nodes.
      // A plain passage returns "", and the model gets the text as before.
      let sourceMarkup = "";
      if (kind === "translate") {
        try {
          sourceMarkup = selectionMarkup(range);
        } catch (err) {
          console.error("[lamplight] selection markup failed:", err);
        }
      }
      try {
        wrapRange(doc, range, id);
      } catch (err) {
        console.error("[lamplight] wrapRange failed:", err);
      }

      if (kind === "note") {
        const card: ResultItem = {
          id,
          kind,
          sourceText: text,
          content: prompt ?? "",
          status: "done",
        };
        setTabs((ts) => ts.map((t) => (t.id === tabId ? { ...t, split: true, results: [...t.results, card] } : t)));
        focusResult(tabId, id);
        return;
      }

      const card: ResultItem = {
        id,
        kind,
        sourceText: text,
        sourceMarkup: sourceMarkup || undefined,
        contextText: context || undefined,
        prompt,
        content: "",
        status: "streaming",
      };
      setTabs((ts) => ts.map((t) => (t.id === tabId ? { ...t, split: true, results: [...t.results, card] } : t)));
      focusResult(tabId, id);

      if (kind === "ask") {
        const history: Message[] = [{ role: "user", content: askUserTurn(text, prompt ?? "", undefined, context) }];
        streamResult(tabId, id, kind, (d) => llmAsk(history, d));
      } else {
        streamResult(tabId, id, kind, (d) => llmTranslate(sourceMarkup || text, context, d));
      }
    },
    [streamResult, focusResult],
  );

  /** Translate or ask about the whole document: the model receives the
   *  captured body and finds the main article itself. There is no selection
   *  range, so these results carry no mark. A translation's markup keeps the
   *  body's pictures at their markers, and the card keeps the pictures. */
  const runDocumentAction = useCallback(
    (tabId: number, kind: "translate" | "ask", text: string, prompt?: string, markup?: string, images?: DocImage[]) => {
      const body = text.trim();
      if (!body) return;
      const id = resultSeq++;
      const card: ResultItem = {
        id,
        kind,
        sourceText: body,
        sourceMarkup: kind === "translate" ? markup || undefined : undefined,
        images: kind === "translate" ? images : undefined,
        prompt,
        content: "",
        status: "streaming",
        scope: "document",
      };
      setTabs((ts) => ts.map((t) => (t.id === tabId ? { ...t, split: true, results: [...t.results, card] } : t)));
      focusResult(tabId, id);
      if (kind === "ask") {
        streamResult(tabId, id, "ask", (d) => llmAskDocument(prompt ?? "", body, d));
      } else {
        streamResult(tabId, id, "translate", (d) => llmTranslateDocument(markup || body, d));
      }
    },
    [streamResult, focusResult],
  );

  /** A follow-up on a translation or ask card belongs to that card: it is
   *  appended as a turn, and the whole conversation rides along. */
  const runFollowup = useCallback(
    (tabId: number, resultId: number, prompt: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      const card = tab?.results.find((r) => r.id === resultId);
      if (!tab || !card || card.kind === "note") return;
      if (card.status === "streaming" || (card.turns ?? []).some((t) => t.status === "streaming")) return;

      const history = historyFromCard(card);
      history.push({ role: "user", content: prompt });
      const turnIndex = card.turns?.length ?? 0;
      const turn: ResultTurn = { prompt, content: "", status: "streaming" };
      setTabs((ts) =>
        ts.map((t) =>
          t.id === tabId
            ? { ...t, results: t.results.map((r) => (r.id === resultId ? { ...r, turns: [...(r.turns ?? []), turn] } : r)) }
            : t,
        ),
      );
      streamResult(tabId, resultId, "ask", (d) => llmAsk(history, d), turnIndex);
    },
    [streamResult],
  );

  /** Replace a note's body; the mark and its place in the list stay. */
  const updateNote = useCallback((tabId: number, id: number, content: string) => {
    setTabs((ts) =>
      ts.map((t) =>
        t.id === tabId
          ? {
              ...t,
              results: t.results.map((r) => (r.id === id && r.kind === "note" ? { ...r, content } : r)),
            }
          : t,
      ),
    );
  }, []);

  const removeResult = useCallback(
    (tabId: number, id: number) => {
      setRemovedResult({ id, ts: Date.now() });
      setTabs((ts) =>
        ts.map((t) => {
          if (t.id !== tabId) return t;
          const results = t.results.filter((r) => r.id !== id);
          return { ...t, results, split: results.length > 0 && t.split };
        }),
      );
    },
    [],
  );

  const clearResults = useCallback((tabId: number) => {
    setClearedResults({ ts: Date.now() });
    setTabs((ts) => ts.map((t) => (t.id === tabId ? { ...t, results: [], split: false } : t)));
  }, []);

  const saveConfig = useCallback((cfg: Config) => {
    setConfig(cfg);
    settingsSave(cfg).catch((err: Error) => console.error("save settings:", err));
  }, []);

  const closeTab = useCallback((id: number) => {
    const closing = tabsRef.current.find((t) => t.id === id);
    if (closing) recordRecent(closing);
    setTabs((ts) => {
      if (ts.length === 1) return [makeTab()];
      const idx = ts.findIndex((t) => t.id === id);
      const next = ts.filter((t) => t.id !== id);
      setActiveId((cur) => (cur === id ? (next[Math.min(idx, next.length - 1)] ?? next[0]!).id : cur));
      return next;
    });
  }, [recordRecent]);

  const openKeys = useMemo(
    () => new Set(tabs.filter((t) => t.kind !== "start" && t.url).map((t) => recentKey(t))),
    [tabs],
  );

  const favoriteKeys = useMemo(() => new Set(favorites.map((doc) => recentKey(doc))), [favorites]);
  /** Labels already in use, so the tag editor can offer them in one click. */
  const favoriteTagSuggestions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const doc of favorites) {
      for (const label of doc.tags ?? []) {
        const key = label.toLowerCase();
        if (!seen.has(key)) seen.set(key, label);
      }
    }
    return [...seen.values()].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
  }, [favorites]);

  const activeTab = tabs.find((t) => t.id === activeId) ?? tabs[0]!;

  /** Choosing a tab leaves any full-area page, so the document shows. */
  const selectTab = useCallback((id: number) => {
    setAnthologyOpen(false);
    setActiveId(id);
  }, []);

  useEffect(() => {
    setAddress(activeTab.url);
  }, [activeTab.id, activeTab.url]);

  // The native title bar's address field, and its buttons, drive the page
  // through events; the page reports the active tab's address back.
  useEffect(() => {
    if (!nativeBar) return;
    void Shell.setAddress(activeTab.url).catch((err) => console.error("shell address:", err));
  }, [activeTab.url]);

  useEffect(() => {
    if (!nativeBar) return;
    return events.shellNavigate.on((url) => {
      const value = url.trim();
      const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
      if (value && tab) loadUrl(tab.id, value);
    });
  }, [loadUrl]);

  useEffect(() => {
    if (!nativeBar) return;
    return events.shellReload.on(() => {
      const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
      if (tab) reloadTab(tab.id);
    });
  }, [reloadTab]);

  // Only a plain HTML document has a page body for reader mode to lay out.
  // Markdown and EPUB already carry the reader's own typography.
  const readerReady =
    activeTab.kind === "html" &&
    !activeTab.format &&
    !activeTab.loading &&
    !activeTab.loadError &&
    activeTab.html !== "";

  useEffect(() => {
    if (!nativeBar) return;
    void Shell.setReaderState(readerReady, readerReady && activeTab.reader).catch((err) =>
      console.error("shell reader:", err),
    );
  }, [readerReady, activeTab.id, activeTab.reader]);

  useEffect(() => {
    if (!nativeBar) return;
    return events.shellReader.on(() => {
      const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
      if (!tab || tab.kind !== "html" || tab.format || tab.loading || tab.loadError || !tab.html) return;
      patchTab(tab.id, { reader: !tab.reader });
    });
  }, [patchTab]);

  useEffect(() => {
    if (!nativeBar) return;
    const offs = [
      events.shellAnthology.on(() => setAnthologyOpen((v) => !v)),
      events.shellHistory.on(() => setHistoryOpen((v) => !v)),
      events.shellSettings.on(() => setSettingsOpen(true)),
      events.shellGuide.on(() => openGuide()),
    ];
    return () => offs.forEach((off) => off());
  }, [openGuide]);

  return (
    <div className={styles.app} data-sidebar={sidebarOpen ? "open" : "closed"}>
      {!nativeBar && (
      <header className={styles.header}>
        <span className={styles.appTitle}>青灯伴读</span>
        <form
          className={styles.addressForm}
          onSubmit={(e) => {
            e.preventDefault();
            const url = address.trim();
            if (url) loadUrl(activeTab.id, url);
          }}
        >
          <input
            className={styles.addressInput}
            aria-label="文档地址"
            value={address}
            placeholder="输入网址或本地文件路径，回车打开"
            spellCheck={false}
            onChange={(e) => setAddress(e.target.value)}
          />
        </form>
        <div className={styles.headerRight}>
          <button
            className={styles.iconButton + (anthologyOpen ? " " + styles.iconButtonActive : "")}
            onClick={() => setAnthologyOpen((v) => !v)}
            title="文选"
            aria-label="文选"
            aria-expanded={anthologyOpen}
          >
            <BookMarked size={16} strokeWidth={1.8} />
          </button>
          <button
            className={styles.iconButton + (historyOpen ? " " + styles.iconButtonActive : "")}
            onClick={() => setHistoryOpen((v) => !v)}
            title="阅读历史"
            aria-label="阅读历史"
            aria-expanded={historyOpen}
          >
            <History size={16} strokeWidth={1.8} />
          </button>
          <button className={styles.iconButton} onClick={() => setSettingsOpen(true)} title="设置">
            ⚙
          </button>
        </div>
      </header>
      )}

      <div className={styles.body}>
        {sidebarOpen && (
          <aside className={styles.sidebar} aria-label="标签页">
            <div className={styles.sidebarHead}>
              <span className={styles.sidebarTitle}>标签页</span>
              <button
                className={styles.iconButton}
                onClick={() => {
                  const t = makeTab();
                  setAnthologyOpen(false);
                  setTabs((ts) => [...ts, t]);
                  setActiveId(t.id);
                }}
                title="新建标签页"
                aria-label="新建标签页"
              >
                +
              </button>
            </div>
            <div className={styles.sidebarList}>
              {tabs.map((tab) => (
                <SideTabItem
                  key={tab.id}
                  tab={tab}
                  active={tab.id === activeId}
                  onClose={closeTab}
                  onRename={renameTab}
                  canFavorite={tab.kind !== "start" && !!tab.url && !isGuideUrl(tab.url)}
                  favorited={favoriteKeys.has(recentKey(tab))}
                  onSelect={selectTab}
                  onEditTags={openFavoriteTags}
                  onRemoveFavorite={unfavoriteTab}
                />
              ))}
            </div>
          </aside>
        )}
        <div className={styles.workspace}>
          {tabs.map((tab) => (
            <TabContent
              key={tab.id}
              tab={tab}
              visible={tab.id === activeId}
              activeResult={tab.id === activeId ? activeResult : null}
              scrollTo={tab.id === activeId ? scrollTo : null}
              focusedResult={tab.id === activeId ? focusedResult : null}
              expandResults={config?.expandResults === true}
              resultFont={config?.resultFont ?? ""}
              resultFontFallback={config?.resultFontFallback ?? ""}
              resultFontSize={config?.resultFontSize ?? DEFAULT_RESULT_FONT_SIZE}
              docFont={config?.docFont ?? ""}
              docFontFallback={config?.docFontFallback ?? ""}
              docFontSize={clampDocFontSize(config?.docFontSize ?? DEFAULT_DOC_FONT_SIZE)}
              docWidth={clampDocWidth(config?.docWidth ?? DEFAULT_DOC_WIDTH)}
              theme={normalizeTheme(config?.theme)}
              appearance={appearance}
              codeTheme={config?.codeTheme || "soft"}
              markStyle={config?.markStyle ?? "block"}
              markColor={config?.markColor ?? ""}
              removedResult={tab.id === activeId ? removedResult : null}
              clearedResults={tab.id === activeId ? clearedResults : null}
              onPatch={patchTab}
              onReload={reloadTab}
              onOpenFile={openDocument}
              recent={recent}
              openKeys={openKeys}
              onOpenRecent={openRecentFromHome}
              onRemoveRecent={removeRecent}
              onAction={runAction}
              onDocumentAction={runDocumentAction}
              onFollowup={runFollowup}
              onRemoveResult={removeResult}
              onClearResults={clearResults}
              onUpdateNote={updateNote}
              onHoverResult={setActiveResult}
              onActivateResult={activateResult}
              onFocusResult={focusResult}
              onFocusHandled={clearFocusedResult}
            />
          ))}
          {anthologyOpen && (
            <AnthologyPage
              favorites={favorites}
              openKeys={openKeys}
              onSelect={openFavorite}
              onEditTags={editFavoriteTags}
              onRemove={removeFavorite}
              onClose={closeAnthology}
            />
          )}
        </div>
        {historyOpen && (
          <HistoryPanel
            recent={recent}
            activeKeys={openKeys}
            onSelect={restoreRecent}
            onRemove={removeRecent}
            onClose={() => setHistoryOpen(false)}
          />
        )}
      </div>

      <button
        type="button"
        className={styles.sidebarToggle + (sidebarOpen ? " " + styles.sidebarToggleOpen : "")}
        onClick={() => setSidebarOpen((v) => !v)}
        title={sidebarOpen ? "隐藏标签页栏" : "显示标签页栏"}
        aria-label={sidebarOpen ? "隐藏标签页栏" : "显示标签页栏"}
        aria-expanded={sidebarOpen}
      >
        {sidebarOpen ? <PanelLeftClose size={15} strokeWidth={1.8} /> : <PanelLeftOpen size={16} strokeWidth={1.8} />}
      </button>

      {dialogsWanted.settings && (
        <Suspense fallback={null}>
          <SettingsDialog
            open={settingsOpen}
            config={config}
            onClose={() => setSettingsOpen(false)}
            onSave={saveConfig}
          />
        </Suspense>
      )}
      {dialogsWanted.tags && (
        <Suspense fallback={null}>
          <FavoriteTagsDialog
            key={tagEditor?.key ?? "closed"}
            open={tagEditor !== null}
            mode={tagEditor?.mode ?? "collect"}
            title={tagEditor?.title ?? ""}
            url={tagEditor?.url ?? ""}
            tags={tagEditor?.tags ?? []}
            suggestions={favoriteTagSuggestions}
            onSave={saveFavoriteTags}
            onClose={() => setTagEditor(null)}
          />
        </Suspense>
      )}
    </div>
  );
}

/** One tab in the column. A right-click opens a small menu that can collect
 *  the document in the anthology or rename the tab; the new name lives in
 *  the tab and the saved session, never in the document's own file. */
function SideTabItem({
  tab,
  active,
  canFavorite,
  favorited,
  onSelect,
  onClose,
  onRename,
  onEditTags,
  onRemoveFavorite,
}: {
  tab: Tab;
  active: boolean;
  canFavorite: boolean;
  favorited: boolean;
  onSelect: (id: number) => void;
  onClose: (id: number) => void;
  onRename: (id: number, title: string) => void;
  onEditTags: (id: number) => void;
  onRemoveFavorite: (id: number) => void;
}) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelled = useRef(false);

  useEffect(() => {
    if (!editing) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editing]);

  // Escape closes the menu wherever the focus is.
  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menu]);

  const startRename = () => {
    cancelled.current = false;
    setDraft(tab.title);
    setEditing(true);
  };

  const commit = () => {
    if (cancelled.current) return;
    if (draft.trim()) onRename(tab.id, draft);
    setEditing(false);
  };

  // Escape must not commit the draft on the blur that follows.
  const cancel = () => {
    cancelled.current = true;
    setEditing(false);
  };

  return (
    <div
      data-kind={tab.kind}
      data-format={tab.format === "epub" ? "epub" : undefined}
      data-local={tab.kind === "html" && tab.url.startsWith("/") ? "true" : undefined}
      className={styles.sideTab + (active ? " " + styles.sideTabActive : "")}
      onContextMenu={(e) => {
        e.preventDefault();
        // Only a document tab carries a name worth renaming.
        if (tab.kind === "start") return;
        onSelect(tab.id);
        // Keep the menu inside the window, clear of any edge.
        setMenu({
          x: Math.max(8, Math.min(e.clientX, window.innerWidth - 168)),
          y: Math.max(8, Math.min(e.clientY, window.innerHeight - 176)),
        });
      }}
    >
      {editing ? (
        <input
          ref={inputRef}
          className={styles.sideTabRename}
          aria-label="重命名标签页"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              cancel();
            }
          }}
        />
      ) : (
        <button className={styles.sideTabButton} onClick={() => onSelect(tab.id)} title={tab.url || tab.title}>
          <span className={styles.sideTabTitle}>{tab.loading ? "加载中…" : tab.title}</span>
        </button>
      )}
      <button className={styles.sideTabClose} onClick={() => onClose(tab.id)} title="关闭标签页">
        ×
      </button>
      {menu && (
        <>
          <div
            className={styles.tabMenuBackdrop}
            onClick={() => setMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu(null);
            }}
          />
          <div
            className={styles.tabMenu}
            role="menu"
            style={{ left: menu.x, top: menu.y }}
            onContextMenu={(e) => e.preventDefault()}
          >
            {canFavorite && !favorited && (
              <button
                type="button"
                role="menuitem"
                data-lp-favorite-toggle=""
                onClick={() => {
                  setMenu(null);
                  onEditTags(tab.id);
                }}
              >
                收藏…
              </button>
            )}
            {canFavorite && favorited && (
              <button
                type="button"
                role="menuitem"
                data-lp-favorite-edit=""
                onClick={() => {
                  setMenu(null);
                  onEditTags(tab.id);
                }}
              >
                编辑标签…
              </button>
            )}
            {canFavorite && favorited && (
              <button
                type="button"
                role="menuitem"
                data-lp-favorite-toggle=""
                onClick={() => {
                  setMenu(null);
                  onRemoveFavorite(tab.id);
                }}
              >
                取消收藏
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(null);
                startRename();
              }}
            >
              重命名
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(null);
                onClose(tab.id);
              }}
            >
              关闭标签页
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function baseName(path: string): string {
  const name = path.split("/").pop() ?? path;
  try {
    return decodeURIComponent(name) || path;
  } catch {
    return name;
  }
}

/** The badge a document wears in the reading lists. */
function kindLabel(doc: { kind: string; url: string; format?: string }): string {
  if (doc.kind === "pdf") return "PDF";
  if (doc.format === "epub" || /\.epub$/i.test(doc.url)) return "EPUB";
  if (doc.format === "markdown" || isMarkdownPath(doc.url)) return "MD";
  return "HTML";
}

/** markdownName is what a Markdown tab shows as its title: the file name
 *  without the extension, taken from a local path or a URL's last segment. */
function markdownName(address: string): string {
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
function localDocumentKind(path: string): "pdf" | "epub" | "markdown" | "html" {
  if (/\.pdf$/i.test(path)) return "pdf";
  if (/\.epub$/i.test(path)) return "epub";
  if (isMarkdownPath(path)) return "markdown";
  return "html";
}

/** localFilePath reads a typed file path or file: URL, null for a web URL. */
function localFilePath(input: string): string | null {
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
function historyMatches(doc: RecentDoc, needle: string): boolean {
  return (doc.title || baseName(doc.url)).toLowerCase().includes(needle);
}

/** timeAgo words a timestamp for the recent list. */
function timeAgo(ts: number): string {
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

interface TabContentProps {
  tab: Tab;
  visible: boolean;
  activeResult: number | null;
  scrollTo: { id: number; ts: number } | null;
  focusedResult: { id: number; ts: number } | null;
  expandResults: boolean;
  resultFont: string;
  resultFontFallback: string;
  resultFontSize: number;
  docFont: string;
  docFontFallback: string;
  docFontSize: number;
  docWidth: number;
  /** The appearance choice; the document iframes paint themselves with it. */
  theme: ThemeId;
  appearance: Appearance;
  codeTheme: string;
  /** How the source text of a result is marked, and in what color. */
  markStyle: string;
  markColor: string;
  removedResult: { id: number; ts: number } | null;
  clearedResults: { ts: number } | null;
  onPatch: (tabId: number, patch: Partial<Tab>) => void;
  onReload: (tabId: number) => void;
  onOpenFile: (tabId: number) => void;
  recent: RecentDoc[];
  openKeys: Set<string>;
  onOpenRecent: (tabId: number, doc: RecentDoc) => void;
  onRemoveRecent: (doc: RecentDoc) => void;
  onAction: (tabId: number, kind: "translate" | "ask" | "note", text: string, doc: Document, range: Range, prompt?: string) => void;
  onDocumentAction: (tabId: number, kind: "translate" | "ask", text: string, prompt?: string, markup?: string, images?: DocImage[]) => void;
  onFollowup: (tabId: number, resultId: number, prompt: string) => void;
  onRemoveResult: (tabId: number, id: number) => void;
  onClearResults: (tabId: number) => void;
  onUpdateNote: (tabId: number, id: number, content: string) => void;
  onHoverResult: (id: number | null) => void;
  onActivateResult: (id: number) => void;
  onFocusResult: (tabId: number, id: number) => void;
  onFocusHandled: () => void;
}

const TabContent = memo(function TabContent(props: TabContentProps) {
  const { tab } = props;
  /** The document is scrolled past its opening: offer a way back. */
  const [scrolledDown, setScrolledDown] = useState(false);
  const [toTop, setToTop] = useState<{ ts: number } | null>(null);
  const showBackToTop = tab.kind !== "start" && scrolledDown && !tab.loading && !tab.loadError;
  const action = (kind: "translate" | "ask" | "note", text: string, doc: Document, range: Range, prompt?: string) =>
    props.onAction(tab.id, kind, text, doc, range, prompt);
  const docAction = (kind: "translate" | "ask", text: string, prompt?: string, markup?: string, images?: DocImage[]) =>
    props.onDocumentAction(tab.id, kind, text, prompt, markup, images);

  return (
    <section className={styles.tabContent + (props.visible ? "" : " " + styles.hidden)}>
      <div className={styles.main}>
        {tab.kind === "start" ? (
          <StartView
            tabId={tab.id}
            onOpenFile={props.onOpenFile}
            recent={props.recent}
            openKeys={props.openKeys}
            onOpenRecent={(doc) => props.onOpenRecent(tab.id, doc)}
            onRemoveRecent={props.onRemoveRecent}
          />
        ) : (
          <div className={styles.mainRow}>
            <div className={styles.docArea}>
              {tab.kind === "html" ? (
                <HtmlView
                  tab={tab}
                  readerMode={tab.reader}
                  onOpenExternal={openExternal}
                  onAction={action}
                  onDocumentAction={docAction}
                  zoom={tab.zoom}
                  onZoom={(z) => props.onPatch(tab.id, { zoom: clampZoom(z) })}
                  codeTheme={props.codeTheme}
                  docFont={props.docFont}
                  docFontFallback={props.docFontFallback}
                  docFontSize={props.docFontSize}
                  docWidth={props.docWidth}
                  theme={props.theme}
                  appearance={props.appearance}
                  markStyle={props.markStyle}
                  markColor={props.markColor}
                  activeResult={props.activeResult}
                  scrollTo={props.scrollTo}
                  onFocusResult={(id) => props.onFocusResult(tab.id, id)}
                  removedResult={props.removedResult}
                  clearedResults={props.clearedResults}
                  onScrolledDown={setScrolledDown}
                  toTop={toTop}
                  onReload={() => props.onReload(tab.id)}
                />
              ) : tab.pdf ? (
                <Suspense fallback={<div className={styles.docLoading}>正在加载 PDF 组件…</div>}>
                  <PdfView
                    tab={tab}
                    onAction={action}
                    onDocumentAction={docAction}
                    zoom={tab.zoom}
                    onZoom={(z) => props.onPatch(tab.id, { zoom: clampZoom(z) })}
                    activeResult={props.activeResult}
                    scrollTo={props.scrollTo}
                    onFocusResult={(id) => props.onFocusResult(tab.id, id)}
                    removedResult={props.removedResult}
                    clearedResults={props.clearedResults}
                    onScrolledDown={setScrolledDown}
                    toTop={toTop}
                    onOpenExternal={openExternal}
                    onReload={() => props.onReload(tab.id)}
                  />
                </Suspense>
              ) : tab.loadError ? (
                <div className={styles.docError}>
                  <p className={styles.docErrorTitle}>无法加载 PDF</p>
                  <p className={styles.docErrorText}>{tab.loadError}</p>
                  <button type="button" className={styles.docRetry} onClick={() => props.onReload(tab.id)}>
                    重试
                  </button>
                </div>
              ) : (
                <div className={styles.docLoading}>正在加载 PDF…</div>
              )}
              <ZoomControl zoom={tab.zoom} onChange={(z) => props.onPatch(tab.id, { zoom: clampZoom(z) })} />
              {showBackToTop && (
                <button
                  type="button"
                  className={
                    styles.backToTop +
                    (tab.results.length > 0 && !tab.split ? " " + styles.backToTopAbove : "")
                  }
                  onClick={() => setToTop({ ts: Date.now() })}
                  title="回到文档开头"
                  aria-label="回到文档开头"
                >
                  <ArrowUp size={16} strokeWidth={2.2} aria-hidden />
                </button>
              )}
              {tab.results.length > 0 && !tab.split && (
                <button className={styles.reopenSplit} onClick={() => props.onPatch(tab.id, { split: true })}>
                  {tab.results.length} 条结果
                </button>
              )}
            </div>
            {tab.split && tab.results.length > 0 && (
              <>
                <Divider tab={tab} onPatch={props.onPatch} />
                <div className={styles.resultsWrap} style={{ width: tab.splitWidth }}>
                  <ResultsPanel
                    results={tab.results}
                    imageBase={tab.htmlBase}
                    expandByDefault={props.expandResults}
                    focus={props.focusedResult}
                    resultFont={props.resultFont}
                    resultFontFallback={props.resultFontFallback}
                    resultFontSize={props.resultFontSize}
                    onFocusHandled={props.onFocusHandled}
                    onRemove={(id) => props.onRemoveResult(tab.id, id)}
                    onClear={() => props.onClearResults(tab.id)}
                    onUpdateNote={(id, content) => props.onUpdateNote(tab.id, id, content)}
                    onCollapse={() => props.onPatch(tab.id, { split: false })}
                    onHover={props.onHoverResult}
                    onActivate={props.onActivateResult}
                    onOpenLink={openExternal}
                    onFollowup={(resultId, prompt) => props.onFollowup(tab.id, resultId, prompt)}
                  />
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
});

/** The floating document zoom control: shrink, reset, grow. */
function ZoomControl({ zoom, onChange }: { zoom: number; onChange: (zoom: number) => void }) {
  const percent = Math.round(zoom * 100);
  const atDefault = Math.abs(zoom - 1) < 0.005;
  return (
    <div className={styles.zoomControl} aria-label="文档缩放">
      <button type="button" onClick={() => onChange(zoom / 1.1)} title="缩小" aria-label="缩小">
        −
      </button>
      <span className={styles.zoomValue}>{percent}%</span>
      <button type="button" onClick={() => onChange(zoom * 1.1)} title="放大" aria-label="放大">
        +
      </button>
      <button
        type="button"
        onClick={() => onChange(1)}
        title="重置为 100%"
        aria-label="重置缩放"
        disabled={atDefault}
      >
        ↺
      </button>
    </div>
  );
}

function Divider({ tab, onPatch }: { tab: Tab; onPatch: (tabId: number, patch: Partial<Tab>) => void }) {
  const drag = useRef<{ x: number; w: number } | null>(null);
  return (
    <div
      className={styles.divider}
      onPointerDown={(e) => {
        e.preventDefault();
        const panel = e.currentTarget.nextElementSibling as HTMLElement | null;
        drag.current = { x: e.clientX, w: panel?.offsetWidth ?? 440 };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!drag.current) return;
        const w = drag.current.w - (e.clientX - drag.current.x);
        // At most half the window: the document keeps the majority.
        const max = window.innerWidth / 2;
        onPatch(tab.id, { splitWidth: Math.min(max, Math.max(280, w)) });
      }}
      onPointerUp={() => (drag.current = null)}
    />
  );
}

function StartView({
  tabId,
  onOpenFile,
  recent,
  openKeys,
  onOpenRecent,
  onRemoveRecent,
}: {
  tabId: number;
  onOpenFile: (tabId: number) => void;
  recent: RecentDoc[];
  openKeys: Set<string>;
  onOpenRecent: (doc: RecentDoc) => void;
  onRemoveRecent: (doc: RecentDoc) => void;
}) {
  const items = useMemo(() => [...recent].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT_HOME_LIMIT), [recent]);
  return (
    <div className={styles.start}>
      <h1 className={styles.startTitle}>青灯伴读</h1>
      <p className={styles.startSub}>阅读网页、本地 HTML / Markdown / EPUB 与 PDF，划选文字即可翻译、提问或写标记；右键文档可处理整篇正文</p>
      <div className={styles.startActions}>
        <Button type="button" variant="secondary" onClick={() => onOpenFile(tabId)}>
          打开文件
        </Button>
      </div>
      <p className={styles.startHint}>也可以把 PDF / EPUB / HTML / Markdown 文件拖进窗口直接打开</p>
      {items.length > 0 && (
        <section className={styles.recent}>
          <h2 className={styles.recentTitle}>最近阅读</h2>
          <ul className={styles.recentList}>
            {items.map((doc) => {
              const open = openKeys.has(recentKey(doc));
              return (
                <li key={recentKey(doc)} className={styles.recentRow}>
                  <button
                    type="button"
                    className={styles.recentItem}
                    onClick={() => onOpenRecent(doc)}
                    title={doc.url}
                  >
                    <span className={styles.recentKind}>{kindLabel(doc)}</span>
                    <span className={styles.recentName}>{doc.title || doc.url}</span>
                    <span className={styles.recentMeta}>
                      {doc.resultCount > 0 ? `${doc.resultCount} 条 · ` : ""}
                      {timeAgo(doc.updatedAt)}
                    </span>
                  </button>
                  {!open && (
                    <button
                      type="button"
                      className={styles.recentRemove}
                      onClick={() => onRemoveRecent(doc)}
                      title="从最近阅读中移除"
                      aria-label="从最近阅读中移除"
                    >
                      ×
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}

/** The right column: every document read before, newest first. Selecting
 *  one restores the context it had when it was last read. */
function HistoryPanel({
  recent,
  activeKeys,
  onSelect,
  onRemove,
  onClose,
}: {
  recent: RecentDoc[];
  activeKeys: Set<string>;
  onSelect: (doc: RecentDoc) => void;
  onRemove: (doc: RecentDoc) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  // With nothing left to search, the field goes away; drop its text too.
  useEffect(() => {
    if (recent.length === 0) setQuery("");
  }, [recent.length]);
  const needle = query.trim().toLowerCase();
  const items = useMemo(() => {
    const sorted = [...recent].sort((a, b) => b.updatedAt - a.updatedAt);
    return needle ? sorted.filter((doc) => historyMatches(doc, needle)) : sorted;
  }, [recent, needle]);
  return (
    <aside className={styles.history} aria-label="阅读历史">
      <header className={styles.historyHeader}>
        <span className={styles.historyTitle}>
          阅读历史
          {recent.length > 0
            ? ` · ${needle ? `${items.length}/${recent.length}` : recent.length}`
            : ""}
        </span>
        <button
          className={styles.historyClose}
          onClick={onClose}
          title="收起阅读历史"
          aria-label="收起阅读历史"
        >
          ×
        </button>
      </header>
      {recent.length > 0 && (
        <div className={styles.historySearch}>
          <Search
            className={styles.historySearchIcon}
            size={13}
            strokeWidth={1.8}
            aria-hidden="true"
          />
          <input
            type="text"
            className={styles.historySearchInput}
            aria-label="搜索阅读历史"
            placeholder="搜索文档标题"
            spellCheck={false}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.stopPropagation();
                setQuery("");
              }
            }}
          />
          {query && (
            <button
              type="button"
              className={styles.historySearchClear}
              onClick={() => setQuery("")}
              title="清除搜索"
              aria-label="清除搜索"
            >
              ×
            </button>
          )}
        </div>
      )}
      {recent.length === 0 ? (
        <p className={styles.historyEmpty}>还没有阅读记录。打开过的文档会按时间列在这里。</p>
      ) : items.length === 0 ? (
        <p className={styles.historyEmpty}>没有匹配「{query.trim()}」的阅读记录。</p>
      ) : (
        <ul className={styles.historyList}>
          {items.map((doc) => {
            const open = activeKeys.has(recentKey(doc));
            return (
              <li key={recentKey(doc)} className={styles.historyRowItem}>
                <button
                  type="button"
                  data-lp-history-item=""
                  className={styles.historyItem + (open ? " " + styles.historyItemOpen : "")}
                  onClick={() => onSelect(doc)}
                  title={doc.url}
                >
                  <span className={styles.historyRow}>
                    <span className={styles.historyKind}>{kindLabel(doc)}</span>
                    <span className={styles.historyName}>{doc.title || baseName(doc.url)}</span>
                    {open && <span className={styles.historyOpenDot} title="已在标签页中打开" />}
                  </span>
                  <span className={styles.historyMeta}>
                    {doc.resultCount > 0 ? `${doc.resultCount} 条结果 · ` : ""}
                    {timeAgo(doc.updatedAt)}
                  </span>
                </button>
                {!open && (
                  <button
                    type="button"
                    className={styles.historyRemove}
                    onClick={() => onRemove(doc)}
                    title="从阅读历史中移除"
                    aria-label="从阅读历史中移除"
                  >
                    ×
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}

/** The anthology page: documents the reader collected from a tab's menu,
 *  kept for another sitting. A click opens one; × takes it out again, and
 *  the reader can search the titles or filter by the labels they added. */
function AnthologyPage({
  favorites,
  openKeys,
  onSelect,
  onEditTags,
  onRemove,
  onClose,
}: {
  favorites: FavoriteDoc[];
  openKeys: Set<string>;
  onSelect: (doc: FavoriteDoc) => void;
  onEditTags: (doc: FavoriteDoc) => void;
  onRemove: (doc: FavoriteDoc) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [activeTag, setActiveTag] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // With nothing left to search, the field and its filter go away.
  useEffect(() => {
    if (favorites.length === 0) {
      setQuery("");
      setActiveTag(null);
    }
  }, [favorites.length]);

  const items = useMemo(
    () => [...favorites].sort((a, b) => b.favoritedAt - a.favoritedAt),
    [favorites],
  );

  /** Every label in the anthology, with how many documents carry it. */
  const tags = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const doc of favorites) {
      for (const label of doc.tags ?? []) {
        const key = label.toLowerCase();
        const entry = counts.get(key);
        if (entry) entry.count += 1;
        else counts.set(key, { label, count: 1 });
      }
    }
    return [...counts.values()].sort((a, b) => a.label.localeCompare(b.label, "zh-Hans-CN"));
  }, [favorites]);

  // A label stops filtering once its last document leaves the anthology.
  useEffect(() => {
    if (activeTag && !tags.some((entry) => entry.label.toLowerCase() === activeTag.toLowerCase())) {
      setActiveTag(null);
    }
  }, [tags, activeTag]);

  const needle = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      items.filter((doc) => {
        if (
          activeTag &&
          !(doc.tags ?? []).some((label) => label.toLowerCase() === activeTag.toLowerCase())
        ) {
          return false;
        }
        return !needle || (doc.title || baseName(doc.url)).toLowerCase().includes(needle);
      }),
    [items, activeTag, needle],
  );

  const summary =
    items.length === 0
      ? "收藏的文档会出现在这里"
      : filtered.length === items.length
        ? `收藏了 ${items.length} 篇文档`
        : `收藏了 ${items.length} 篇文档 · 显示 ${filtered.length} 篇`;

  return (
    <section className={styles.anthology} aria-label="文选">
      <div className={styles.anthologyInner}>
        <header className={styles.anthologyHeader}>
          <div>
            <h1 className={styles.anthologyTitle}>文选</h1>
            <p className={styles.anthologySub}>{summary}</p>
          </div>
          <button
            type="button"
            className={styles.anthologyClose}
            onClick={onClose}
            title="关闭文选"
            aria-label="关闭文选"
          >
            ×
          </button>
        </header>

        {items.length === 0 ? (
          <div className={styles.anthologyEmpty}>
            <p className={styles.anthologyEmptyTitle}>还没有收藏的文档</p>
            <p className={styles.anthologyEmptyHint}>
              在左侧标签页的标题上右键，选择「收藏」，文档就会留在这里，方便以后继续阅读。
            </p>
          </div>
        ) : (
          <>
            <div className={styles.anthologyTools}>
              <div className={styles.anthologySearch}>
                <Search
                  className={styles.anthologySearchIcon}
                  size={14}
                  strokeWidth={1.8}
                  aria-hidden="true"
                />
                <input
                  type="search"
                  className={styles.anthologySearchInput}
                  aria-label="搜索收藏文档"
                  placeholder="搜索文档标题"
                  spellCheck={false}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && query) {
                      e.stopPropagation();
                      setQuery("");
                    }
                  }}
                />
                {query && (
                  <button
                    type="button"
                    className={styles.anthologySearchClear}
                    onClick={() => setQuery("")}
                    title="清除搜索"
                    aria-label="清除搜索"
                  >
                    ×
                  </button>
                )}
              </div>

              {tags.length > 0 && (
                <div className={styles.anthologyFilters} role="group" aria-label="按标签筛选">
                  <span className={styles.anthologyFilterLabel}>标签</span>
                  <button
                    type="button"
                    className={
                      styles.anthologyFilterChip + (activeTag === null ? " " + styles.anthologyFilterChipActive : "")
                    }
                    aria-pressed={activeTag === null}
                    onClick={() => setActiveTag(null)}
                  >
                    全部
                  </button>
                  {tags.map(({ label, count }) => {
                    const active = activeTag !== null && activeTag.toLowerCase() === label.toLowerCase();
                    return (
                      <button
                        key={label}
                        type="button"
                        data-lp-anthology-tag=""
                        className={
                          styles.anthologyFilterChip + (active ? " " + styles.anthologyFilterChipActive : "")
                        }
                        aria-pressed={active}
                        onClick={() => setActiveTag(active ? null : label)}
                      >
                        {label}
                        <span className={styles.anthologyFilterCount}>{count}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {filtered.length === 0 ? (
              <div className={styles.anthologyEmpty}>
                <p className={styles.anthologyEmptyTitle}>没有匹配的收藏文档</p>
                <p className={styles.anthologyEmptyHint}>
                  {needle ? `没有标题包含「${query.trim()}」的文档。` : `没有带「${activeTag}」标签的文档。`}
                </p>
              </div>
            ) : (
              <ul className={styles.anthologyList}>
                {filtered.map((doc) => {
                  const open = openKeys.has(recentKey(doc));
                  return (
                    <li key={recentKey(doc)} className={styles.anthologyRowItem}>
                      <div className={styles.anthologyRowMain}>
                        <button
                          type="button"
                          data-lp-anthology-item=""
                          className={styles.anthologyItem}
                          onClick={() => onSelect(doc)}
                          title={doc.url}
                        >
                          <span className={styles.anthologyKind}>{kindLabel(doc)}</span>
                          <span className={styles.anthologyText}>
                            <span className={styles.anthologyName}>{doc.title || baseName(doc.url)}</span>
                            <span className={styles.anthologyMeta}>
                              {doc.resultCount > 0 ? `${doc.resultCount} 条结果 · ` : ""}
                              {doc.source === "file" ? "本地文件" : safeHost(doc.url)}
                              {` · 收藏于 ${timeAgo(doc.favoritedAt)}`}
                              {open ? " · 已在标签页中打开" : ""}
                            </span>
                          </span>
                        </button>
                        <button
                          type="button"
                          className={styles.anthologyTagEdit}
                          onClick={() => onEditTags(doc)}
                          title="编辑标签"
                          aria-label="编辑标签"
                        >
                          <Tag size={14} strokeWidth={1.8} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className={styles.anthologyRemove}
                          onClick={() => onRemove(doc)}
                          title="取消收藏"
                          aria-label="取消收藏"
                        >
                          ×
                        </button>
                      </div>
                      {(doc.tags ?? []).length > 0 && (
                        <div className={styles.anthologyRowTags}>
                          {(doc.tags ?? []).map((label) => {
                            const active = activeTag !== null && activeTag.toLowerCase() === label.toLowerCase();
                            return (
                              <button
                                key={label}
                                type="button"
                                data-lp-anthology-item-tag=""
                                className={
                                  styles.anthologyTag + (active ? " " + styles.anthologyTagActive : "")
                                }
                                aria-pressed={active}
                                title={`只看「${label}」标签`}
                                onClick={() => setActiveTag(active ? null : label)}
                              >
                                {label}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
}

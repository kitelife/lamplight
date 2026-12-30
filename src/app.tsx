import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BookMarked, History, ListTree, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { Channel, isMyGo, onFileDrop } from "mygo-runtime";
import { Docs, Settings, Shell, events, type Config } from "@/mygo";
import {
  mockConfig,
  mockFetch,
  mockOpenDocument,
  mockReadHTML,
  mockReadEPUB,
  mockReadMarkdown,
  mockReadPDF,
} from "@/dev-mock";
import { cardStreamPlan, followupPlan, retryTurnPlan, type LlmStream } from "@/llm-client";
import { diag } from "@/diag";
import { sanitizeHtml } from "@/sanitize";
import { renderMarkdownDocCached } from "@/markdown-cache";
import { GUIDE_TITLE, GUIDE_URL, isGuideUrl } from "@/guide";
import {
  recentKey,
  recentMetaOf,
  favoriteMetaOf,
  savedTabOf,
  normalizeTags,
  type DocMeta,
  type FavoriteDoc,
  type RecentDoc,
  type SavedTab,
} from "@/session";
import {
  baseName,
  localDocumentKind,
  localFilePath,
  markdownName,
  safeHost,
  tabGroup,
  TAB_GROUPS,
} from "@/doc-utils";
import { SideTabItem } from "@/side-tab-item";
import { HistoryPanel } from "@/history-panel";
import { AnthologyPage } from "@/anthology-page";
import { TabContent } from "@/tab-content";
import { openLocationExternally } from "@/external";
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
import { DEFAULT_RESULT_FONT_SIZE } from "@/result-font";
import { DEFAULT_DOC_WIDTH, clampDocWidth } from "@/doc-width";
import { DEFAULT_DOC_FONT_SIZE, clampDocFontSize } from "@/doc-font";
import { clampZoom } from "@/zoom";
import {
  commandAriaKeyshortcuts,
  commandLabel,
  commandTitle,
  isMacPlatform,
  matchCommandShortcut,
  type CommandId,
} from "@/commands";
import { applyTheme, normalizeTheme, type Appearance } from "@/theme";
import { applyMarkStyle } from "@/mark-style";
import type { DocImage, LoadStage, ResultItem, ResultTurn, Tab } from "@/types";
import styles from "./app.module.css";
// The usage guide is the same file the repository documents in, bundled as
// text so it stays in step with the app.
import usageGuide from "../USAGE.md?raw";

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

/** How long a document tab may sit in the background before its parsed
 *  document (and the iframe DOM showing it) is released. Short switches keep
 *  the tab live; many open documents do not all stay in memory. */
const INACTIVE_TAB_RELEASE_MS = 60_000;

/** What every document loader answers: its address, HTML (or Markdown
 *  source), title and, for local files, the path it stands for. */
type FetchedDocResult = {
  url: string;
  html: string;
  title: string;
  format?: string;
  localPath?: string;
  sourceHash?: string;
  renderError?: string;
};

/** The Go-side stages arrive on a channel while the call is still pending:
 *  "render" means a script-built page is running in the hidden window, which
 *  the reader shows as the "prepare" stage between fetching and cleaning. */
function reportFetchStage(stage: string, report: (stage: LoadStage) => void): void {
  report(stage === "render" ? "prepare" : "fetch");
}

const docsFetchWithProgress = (
  url: string,
  fresh: boolean,
  report: (stage: LoadStage) => void,
): Promise<FetchedDocResult> => {
  if (!inApp) return mockFetch(url);
  const out = new Channel<string>((stage) => reportFetchStage(stage, report));
  return Docs.fetchWithProgress(url, fresh, out);
};

const docsReadHTMLWithProgress = (
  path: string,
  report: (stage: LoadStage) => void,
): Promise<FetchedDocResult> => {
  if (!inApp) return mockReadHTML(path);
  const out = new Channel<string>((stage) => reportFetchStage(stage, report));
  return Docs.readHTMLWithProgress(path, out);
};

const docsOpenDocument = (): Promise<string> =>
  inApp ? Docs.openDocument() : mockOpenDocument();

const docsReadPDF = (path: string): Promise<string> =>
  inApp ? Docs.readPDF(path) : mockReadPDF(path);

const docsReadEPUB = (path: string): Promise<FetchedDocResult> =>
  inApp ? Docs.readEPUB(path) : mockReadEPUB(path);

const docsReadMarkdown = (path: string): Promise<FetchedDocResult> =>
  inApp ? Docs.readMarkdown(path) : mockReadMarkdown(path);

const settingsGet = (): Promise<Config> => (inApp ? Settings.get() : Promise.resolve(mockConfig()));

const settingsSave = (cfg: Config): Promise<void> =>
  inApp ? Settings.save(cfg) : Promise.resolve();

let tabSeq = 1;
let resultSeq = 1;

/** The map key of one running model request: a card or one of its turns. */
function streamKey(tabId: number, id: number, turnIndex?: number): string {
  return `${tabId}:${id}:${turnIndex ?? -1}`;
}

function makeTab(): Tab {
  return {
    id: tabSeq++,
    kind: "start",
    title: "新标签页",
    url: "",
    loading: false,
    loadError: "",
    renderError: "",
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
  /** The web header's address field, focused by the navigate command. */
  const addressInputRef = useRef<HTMLInputElement>(null);
  /** Model requests still running, so a card can be stopped, retried,
   *  removed or its tab closed without leaving the provider generating. */
  const activeStreams = useRef(new Map<string, { stream: LlmStream; cancelled: boolean }>());
  /** Pending timers that release a background tab's document. */
  const releaseTimers = useRef(new Map<number, number>());

  useEffect(() => {
    const streams = activeStreams.current;
    return () => {
      for (const ctrl of streams.values()) {
        ctrl.cancelled = true;
        ctrl.stream.cancel();
      }
      streams.clear();
    };
  }, []);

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

  // The native title bar paints its own chrome, so it gets the same theme and
  // light/dark appearance to keep its background on the app's surface.
  useEffect(() => {
    if (!nativeBar || !config) return;
    void Shell.setTheme(normalizeTheme(config.theme), appearance === "dark").catch((err) =>
      console.error("shell theme:", err),
    );
  }, [nativeBar, config, appearance]);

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
      patchTab(tabId, { kind: "html", format: undefined, reader: false, loading: true, loadStage: "fetch", loadError: "", renderError: "" });
      patchTitle(tabId, baseName(path));
      try {
        const doc = await docsReadHTMLWithProgress(path, (stage) => patchTab(tabId, { loadStage: stage }));
        patchTab(tabId, { loadStage: "clean" });
        const html = await sanitizeHtml(doc.html, doc.url);
        patchTab(tabId, {
          kind: "html",
          format: undefined,
          html,
          htmlBase: doc.url,
          url: path,
          loading: false,
          loadStage: "render",
          loadError: "",
          renderError: doc.renderError ?? "",
          pdf: undefined,
        });
        patchTitle(tabId, doc.title || baseName(path));
      } catch (err) {
        patchTab(tabId, { loading: false, loadStage: undefined, loadError: (err as Error).message ?? String(err) });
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
          loadStage: "render",
          loadError: "",
          renderError: "",
          pdf: undefined,
        });
        patchTitle(tabId, markdownName(address) || fallbackTitle);
      };
      patchTab(tabId, { loadStage: "clean" });
      renderMarkdownDocCached(address, doc.html, doc.sourceHash ?? "", doc.url).then(show, (err: Error) =>
        patchTab(tabId, { loading: false, loadStage: undefined, loadError: err.message ?? String(err) }),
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
        loadStage: "fetch",
        loadError: "",
        renderError: "",
      });
      patchTitle(tabId, baseName(path));
      try {
        const doc = await docsReadMarkdown(path);
        showMarkdown(tabId, doc, path, baseName(path));
      } catch (err) {
        patchTab(tabId, { loading: false, loadStage: undefined, loadError: (err as Error).message ?? String(err) });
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
        loadStage: "clean",
        loadError: "",
        html: "",
        pdf: undefined,
      });
      patchTitle(tabId, GUIDE_TITLE);
      renderMarkdownDocCached(GUIDE_URL, usageGuide, "", GUIDE_URL).then(
        (html) => patchTab(tabId, { html, htmlBase: GUIDE_URL, loading: false, loadStage: "render", loadError: "" }),
        (err: Error) => patchTab(tabId, { loading: false, loadStage: undefined, loadError: err.message ?? String(err) }),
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
        loadStage: "fetch",
        loadError: "",
        renderError: "",
        html: "",
        htmlBase: "",
        pdf: undefined,
      });
      patchTitle(tabId, baseName(path).replace(/\.epub$/i, ""));
      try {
        const doc = await docsReadEPUB(path);
        patchTab(tabId, { loadStage: "clean" });
        const html = await sanitizeHtml(doc.html, doc.url);
        patchTab(tabId, {
          kind: "html",
          format: "epub",
          html,
          htmlBase: doc.url,
          url: path,
          loading: false,
          loadStage: "render",
          loadError: "",
          pdf: undefined,
        });
        patchTitle(tabId, doc.title || baseName(path));
      } catch (err) {
        patchTab(tabId, { loading: false, loadStage: undefined, loadError: (err as Error).message ?? String(err) });
      }
    },
    [patchTab, patchTitle, unlockTitle],
  );

  /** Load a PDF from a path into a tab, for the dialog and for restore. */
  const loadPdf = useCallback(
    async (tabId: number, path: string, keepLock = false) => {
      if (!keepLock) unlockTitle(tabId);
      patchTab(tabId, { kind: "pdf", reader: false, loading: true, loadStage: "fetch", loadError: "", pdf: undefined });
      patchTitle(tabId, baseName(path));
      try {
        const pdfUrl = await docsReadPDF(path);
        patchTab(tabId, {
          kind: "pdf",
          pdf: { path, name: baseName(path), url: pdfUrl },
          url: path,
          loading: false,
          loadStage: "render",
        });
        patchTitle(tabId, baseName(path));
      } catch (err) {
        patchTab(tabId, { loading: false, loadStage: undefined, loadError: (err as Error).message ?? String(err) });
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
        loadStage: "fetch",
        loadError: "",
        renderError: "",
        html: "",
        pdf: undefined,
      });
      patchTitle(tabId, url);
      docsFetchWithProgress(url, fresh, (stage) => patchTab(tabId, { loadStage: stage }))
        .then(async (doc) => {
          const address = doc.localPath || doc.url;
          if (doc.format === "markdown") {
            showMarkdown(tabId, doc, address, safeHost(address));
            return;
          }
          patchTab(tabId, { loadStage: "clean" });
          const html = await sanitizeHtml(doc.html, doc.url);
          patchTab(tabId, {
            format: undefined,
            html,
            htmlBase: doc.url,
            url: address,
            loading: false,
            loadStage: "render",
            loadError: "",
            renderError: doc.renderError ?? "",
          });
          patchTitle(tabId, doc.title || safeHost(address));
        })
        .catch((err: Error) =>
          patchTab(tabId, { loading: false, loadStage: undefined, loadError: err.message ?? String(err) }),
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

  /** Reopen a background tab whose document was released, from the cache or
   *  the file itself, keeping the reader's own title. */
  const restoreDormantTab = useCallback(
    (tab: Tab) => {
      patchTab(tab.id, { dormant: false });
      if (tab.url === GUIDE_URL) {
        loadGuide(tab.id, true);
        return;
      }
      if (tab.kind === "pdf") {
        void loadPdf(tab.id, tab.url, true);
        return;
      }
      const local = localFilePath(tab.url);
      if (local) {
        loadLocalPath(tab.id, local, true);
        return;
      }
      loadUrl(tab.id, tab.url, true);
    },
    [loadGuide, loadLocalPath, loadPdf, loadUrl, patchTab],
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
        loadStage: "fetch",
        loadError: "",
        renderError: "",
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

  /** Change one card or one of its turns. `replace` rewrites the body (a
   *  retry starts from empty), while `append` adds a streamed delta. */
  const patchResult = useCallback(
    (
      tabId: number,
      id: number,
      turnIndex: number | undefined,
      change: {
        append?: string;
        replace?: string;
        status?: ResultTurn["status"];
        error?: string;
        contextNote?: string;
      },
    ) => {
      const merge = (status: ResultTurn["status"], error: string | undefined) =>
        change.status ? (change.status === "error" ? change.error : undefined) : error;
      const note = change.contextNote !== undefined ? change.contextNote || undefined : undefined;
      setTabs((ts) =>
        ts.map((t) => {
          if (t.id !== tabId) return t;
          return {
            ...t,
            results: t.results.map((r) => {
              if (r.id !== id) return r;
              if (turnIndex == null) {
                return {
                  ...r,
                  content:
                    change.replace !== undefined
                      ? change.replace
                      : change.append
                        ? r.content + change.append
                        : r.content,
                  status: change.status ?? r.status,
                  error: merge(r.status, r.error),
                  contextNote: change.contextNote !== undefined ? note : r.contextNote,
                };
              }
              return {
                ...r,
                turns: (r.turns ?? []).map((turn, i) =>
                  i === turnIndex
                    ? {
                        ...turn,
                        content:
                          change.replace !== undefined
                            ? change.replace
                            : change.append
                              ? turn.content + change.append
                              : turn.content,
                        status: change.status ?? turn.status,
                        error: merge(turn.status, turn.error),
                        contextNote: change.contextNote !== undefined ? note : turn.contextNote,
                      }
                    : turn,
                ),
              };
            }),
          };
        }),
      );
    },
    [],
  );

  /** Stream one result into its card (or one of its turns), from its
   *  starter promise. The returned handle is tracked so stopping, retrying
   *  or closing the tab cancels the provider request. */
  const streamResult = useCallback(
    (
      tabId: number,
      id: number,
      kind: "translate" | "ask",
      start: (onDelta: (s: string) => void) => LlmStream,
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
      const key = streamKey(tabId, id, turnIndex);
      // A retry of the same slot replaces any earlier request still running.
      const stale = activeStreams.current.get(key);
      if (stale) {
        stale.cancelled = true;
        activeStreams.current.delete(key);
        stale.stream.cancel();
      }
      const patch = (change: {
        append?: string;
        replace?: string;
        status?: ResultTurn["status"];
        error?: string;
        contextNote?: string;
      }) => patchResult(tabId, id, turnIndex, change);
      const control: { stream: LlmStream; cancelled: boolean } = {
        stream: { promise: Promise.resolve(), cancel: () => {} },
        cancelled: false,
      };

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
        if (control.cancelled) return;
        pending += delta;
        if (frame) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (!pending || control.cancelled) return;
          const text = pending;
          pending = "";
          patch({ append: text });
        });
      };

      let handle: LlmStream;
      try {
        diag("llm", { kind, id, return_turn: turnIndex ?? null, provider: engineName });
        console.info("[lamplight] llm start:", kind, { id, turn: turnIndex ?? null, provider: engineName });
        handle = start(onDelta);
      } catch (err) {
        diag("llm-start-failed", { msg: String(err) });
        console.error("[lamplight] llm start failed:", err);
        patch({ status: "error", error: err instanceof Error ? err.message : String(err) });
        return;
      }
      control.stream = handle;
      activeStreams.current.set(key, control);
      const finish = (settle: () => void) => {
        if (activeStreams.current.get(key) === control) activeStreams.current.delete(key);
        if (control.cancelled) return;
        flush();
        settle();
      };
      handle.promise.then(
        () => {
          finish(() => {
            diag("done", { kind, id, return_turn: turnIndex ?? null });
            patch({ status: "done" });
          });
        },
        (err: unknown) => {
          finish(() => {
            diag("llm-failed", { kind, id, return_turn: turnIndex ?? null, msg: err instanceof Error ? err.message : String(err) });
            console.error("[lamplight] llm failed:", err);
            patch({ status: "error", error: err instanceof Error ? err.message : String(err) });
          });
        },
      );
    },
    [config, patchResult],
  );

  /** Stop one running request, keeping whatever text already arrived. */
  const stopResult = useCallback(
    (tabId: number, id: number, turnIndex?: number) => {
      const key = streamKey(tabId, id, turnIndex);
      const ctrl = activeStreams.current.get(key);
      if (!ctrl) return;
      ctrl.cancelled = true;
      activeStreams.current.delete(key);
      ctrl.stream.cancel();
      patchResult(tabId, id, turnIndex, { status: "stopped" });
    },
    [patchResult],
  );

  /** Cancel every request matching a predicate, used when a card or its tab
   *  goes away. The result is gone (or being replaced), so no status patch. */
  const cancelStreams = useCallback((match: (tabId: number, id: number) => boolean) => {
    for (const [key, ctrl] of [...activeStreams.current]) {
      const [tabId, id] = key.split(":").map(Number);
      if (!match(tabId!, id!)) continue;
      ctrl.cancelled = true;
      activeStreams.current.delete(key);
      ctrl.stream.cancel();
    }
  }, []);

  /** Retry a failed or stopped card from its original input. */
  const retryResult = useCallback(
    (tabId: number, id: number) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      const card = tab?.results.find((r) => r.id === id);
      if (!tab || !card || card.kind === "note") return;
      if (card.status !== "error" && card.status !== "stopped") return;
      const plan = cardStreamPlan(card);
      patchResult(tabId, id, undefined, {
        status: "streaming",
        replace: "",
        contextNote: plan.note ?? "",
      });
      streamResult(tabId, id, plan.kind, plan.start);
    },
    [patchResult, streamResult],
  );

  /** Retry one failed or stopped follow-up turn, keeping the earlier ones. */
  const retryTurn = useCallback(
    (tabId: number, id: number, turnIndex: number) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      const card = tab?.results.find((r) => r.id === id);
      const turn = card?.turns?.[turnIndex];
      if (!tab || !card || !turn) return;
      if (turn.status !== "error" && turn.status !== "stopped") return;
      const plan = retryTurnPlan(card, turnIndex);
      if (!plan) return;
      patchResult(tabId, id, turnIndex, {
        status: "streaming",
        replace: "",
        contextNote: plan.note ?? "",
      });
      streamResult(tabId, id, "ask", plan.start, turnIndex);
    },
    [patchResult, streamResult],
  );

  /** Retry either a card or one of its turns, chosen by the turn index. */
  const retryAt = useCallback(
    (tabId: number, id: number, turnIndex?: number) => {
      if (turnIndex == null) retryResult(tabId, id);
      else retryTurn(tabId, id, turnIndex);
    },
    [retryResult, retryTurn],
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
      const plan = cardStreamPlan(card);
      if (plan.note) card.contextNote = plan.note;
      setTabs((ts) => ts.map((t) => (t.id === tabId ? { ...t, split: true, results: [...t.results, card] } : t)));
      focusResult(tabId, id);
      streamResult(tabId, id, plan.kind, plan.start);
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
      const plan = cardStreamPlan(card);
      if (plan.note) card.contextNote = plan.note;
      setTabs((ts) => ts.map((t) => (t.id === tabId ? { ...t, split: true, results: [...t.results, card] } : t)));
      focusResult(tabId, id);
      streamResult(tabId, id, plan.kind, plan.start);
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

      const plan = followupPlan(card, prompt);
      const turnIndex = card.turns?.length ?? 0;
      const turn: ResultTurn = {
        prompt,
        content: "",
        status: "streaming",
        contextNote: plan.note,
      };
      setTabs((ts) =>
        ts.map((t) =>
          t.id === tabId
            ? { ...t, results: t.results.map((r) => (r.id === resultId ? { ...r, turns: [...(r.turns ?? []), turn] } : r)) }
            : t,
        ),
      );
      streamResult(tabId, resultId, "ask", plan.start, turnIndex);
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
      cancelStreams((t, r) => t === tabId && r === id);
      setRemovedResult({ id, ts: Date.now() });
      setTabs((ts) =>
        ts.map((t) => {
          if (t.id !== tabId) return t;
          const results = t.results.filter((r) => r.id !== id);
          return { ...t, results, split: results.length > 0 && t.split };
        }),
      );
    },
    [cancelStreams],
  );

  const clearResults = useCallback(
    (tabId: number) => {
      cancelStreams((t) => t === tabId);
      setClearedResults({ ts: Date.now() });
      setTabs((ts) => ts.map((t) => (t.id === tabId ? { ...t, results: [], split: false } : t)));
    },
    [cancelStreams],
  );

  const saveConfig = useCallback((cfg: Config) => {
    setConfig(cfg);
    settingsSave(cfg).catch((err: Error) => console.error("save settings:", err));
  }, []);

  const closeTab = useCallback(
    (id: number) => {
      cancelStreams((t) => t === id);
      const closing = tabsRef.current.find((t) => t.id === id);
      if (closing) recordRecent(closing);
      setTabs((ts) => {
        if (ts.length === 1) {
          const fresh = makeTab();
          setActiveId(fresh.id);
          return [fresh];
        }
        const idx = ts.findIndex((t) => t.id === id);
        const next = ts.filter((t) => t.id !== id);
        setActiveId((cur) => (cur === id ? (next[Math.min(idx, next.length - 1)] ?? next[0]!).id : cur));
        return next;
      });
    },
    [recordRecent, cancelStreams],
  );

  /** Open a new start tab, leaving any full-area page. */
  const newTab = useCallback(() => {
    const t = makeTab();
    setAnthologyOpen(false);
    setTabs((ts) => [...ts, t]);
    setActiveId(t.id);
  }, []);

  /** Pick a file and show it in the active start tab, or in a new tab. */
  const openFileCommand = useCallback(() => {
    const active = tabsRef.current.find((t) => t.id === activeIdRef.current);
    if (active && active.kind === "start") {
      void openDocument(active.id);
      return;
    }
    const t = makeTab();
    setAnthologyOpen(false);
    setTabs((ts) => [...ts, t]);
    setActiveId(t.id);
    void openDocument(t.id);
  }, [openDocument]);

  /** Run one of the shared reader commands. The native toolbar, macOS
   *  menus and keyboard shortcuts all land here through the same ids. */
  const runCommand = useCallback(
    (rawId: string) => {
      const id = rawId as CommandId;
      const tab = tabsRef.current.find((t) => t.id === activeIdRef.current);
      switch (id) {
        case "navigate":
          if (!nativeBar) addressInputRef.current?.focus();
          break;
        case "newTab":
          newTab();
          break;
        case "closeTab":
          closeTab(activeIdRef.current);
          break;
        case "openFile":
          openFileCommand();
          break;
        case "reload":
          if (tab) reloadTab(tab.id);
          break;
        case "reader":
          if (!tab || tab.kind !== "html" || tab.format || tab.loading || tab.loadError || !tab.html) break;
          patchTab(tab.id, { reader: !tab.reader });
          break;
        case "zoomIn":
          if (tab && tab.kind !== "start") patchTab(tab.id, { zoom: clampZoom(tab.zoom * 1.1) });
          break;
        case "zoomOut":
          if (tab && tab.kind !== "start") patchTab(tab.id, { zoom: clampZoom(tab.zoom / 1.1) });
          break;
        case "zoomReset":
          if (tab && tab.kind !== "start") patchTab(tab.id, { zoom: 1 });
          break;
        case "anthology":
          setAnthologyOpen((v) => !v);
          break;
        case "history":
          setHistoryOpen((v) => !v);
          break;
        case "settings":
          setSettingsOpen(true);
          break;
        case "openExternal":
          if (tab && tab.url && !isGuideUrl(tab.url)) {
            void Shell.openDocument(tab.url).catch((err) => console.error("open document:", err));
          }
          break;
      }
    },
    [closeTab, newTab, openFileCommand, patchTab, reloadTab],
  );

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

  // Timers free a document tab's parsed HTML and iframe DOM after it has
  // been in the background for a while; switching back restores it.
  useEffect(() => {
    if (!hydrated.current) return;
    const inactive = tabs.filter(
      (t) =>
        t.id !== activeId &&
        t.kind !== "start" &&
        !!t.url &&
        !t.loading &&
        !t.dormant &&
        (t.html !== "" || t.pdf !== undefined),
    );
    const wanted = new Set(inactive.map((t) => t.id));
    for (const [id, timer] of [...releaseTimers.current]) {
      if (!wanted.has(id)) {
        window.clearTimeout(timer);
        releaseTimers.current.delete(id);
      }
    }
    for (const tab of inactive) {
      if (releaseTimers.current.has(tab.id)) continue;
      const timer = window.setTimeout(() => {
        releaseTimers.current.delete(tab.id);
        if (activeIdRef.current === tab.id) return;
        setTabs((ts) =>
          ts.map((t) =>
            t.id === tab.id && t.id !== activeIdRef.current && !t.loading && t.url
              ? { ...t, html: "", htmlBase: "", pdf: undefined, dormant: true }
              : t,
          ),
        );
      }, INACTIVE_TAB_RELEASE_MS);
      releaseTimers.current.set(tab.id, timer);
    }
  }, [tabs, activeId]);

  useEffect(() => {
    const timers = releaseTimers.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // Coming back to a dormant tab reloads its document at once.
  useEffect(() => {
    if (!hydrated.current) return;
    const tab = tabsRef.current.find((t) => t.id === activeId);
    if (tab?.dormant) restoreDormantTab(tab);
  }, [activeId, restoreDormantTab]);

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
    const offs = [
      events.shellCommand.on((id) => runCommand(id)),
      events.shellGuide.on(() => openGuide()),
    ];
    return () => offs.forEach((off) => off());
  }, [openGuide, runCommand]);

  // In the browser header the page owns the shortcuts; on macOS the native
  // menu's accelerators carry them, and elsewhere the page handles them (the
  // shell's window shortcuts also catch keys typed inside document iframes).
  useEffect(() => {
    if (nativeBar && isMacPlatform) return;
    const onKey = (e: KeyboardEvent) => {
      const id = matchCommandShortcut(e);
      if (!id) return;
      // In the native window Cmd+L goes to the shell's address field.
      if (id === "navigate" && nativeBar) return;
      e.preventDefault();
      runCommand(id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [runCommand]);

  const tabOrder = config?.tabOrder === "type" ? "type" : "time";
  const groupedTabs = useMemo(() => {
    if (tabOrder !== "type") return null;
    return TAB_GROUPS.map((group) => ({
      ...group,
      tabs: tabs.filter((tab) => tabGroup(tab) === group.id),
    })).filter((group) => group.tabs.length > 0);
  }, [tabs, tabOrder]);

  const renderSideTab = (tab: Tab) => (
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
  );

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
            ref={addressInputRef}
            className={styles.addressInput}
            aria-label="文档地址"
            aria-keyshortcuts={commandAriaKeyshortcuts("navigate")}
            value={address}
            placeholder="输入网址或本地文件路径，回车打开"
            spellCheck={false}
            onChange={(e) => setAddress(e.target.value)}
          />
        </form>
        <div className={styles.headerRight}>
          <button
            type="button"
            className={styles.iconButton + (anthologyOpen ? " " + styles.iconButtonActive : "")}
            onClick={() => runCommand("anthology")}
            title={commandTitle("anthology")}
            aria-label={commandLabel("anthology")}
            aria-expanded={anthologyOpen}
          >
            <BookMarked size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.iconButton + (historyOpen ? " " + styles.iconButtonActive : "")}
            onClick={() => runCommand("history")}
            title={commandTitle("history")}
            aria-label={commandLabel("history")}
            aria-expanded={historyOpen}
          >
            <History size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.iconButton}
            onClick={() => runCommand("settings")}
            title={commandTitle("settings")}
            aria-label={commandLabel("settings")}
            aria-haspopup="dialog"
          >
            <span aria-hidden="true">⚙</span>
          </button>
        </div>
      </header>
      )}

      <div className={styles.body}>
        {sidebarOpen && (
          <aside id="lp-sidebar" className={styles.sidebar} aria-label="标签页">
            <div className={styles.sidebarHead}>
              <span className={styles.sidebarTitle}>标签页</span>
              <div className={styles.sidebarActions}>
                <button
                  type="button"
                  className={styles.iconButton + (tabOrder === "type" ? " " + styles.iconButtonActive : "")}
                  onClick={() => {
                    if (!config) return;
                    saveConfig({ ...config, tabOrder: tabOrder === "type" ? "time" : "type" });
                  }}
                  title={tabOrder === "type" ? "按打开时间排序" : "按文档类型分组"}
                  aria-label={tabOrder === "type" ? "按打开时间排序" : "按文档类型分组"}
                  aria-pressed={tabOrder === "type"}
                >
                  <ListTree size={15} strokeWidth={1.8} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={styles.iconButton}
                  onClick={() => runCommand("newTab")}
                  title={commandTitle("newTab")}
                  aria-label={commandLabel("newTab")}
                  aria-keyshortcuts={commandAriaKeyshortcuts("newTab")}
                >
                  +
                </button>
              </div>
            </div>
            <div className={styles.sidebarList}>
              {groupedTabs
                ? groupedTabs.map((group) => (
                    <div
                      key={group.id}
                      className={styles.sideGroup}
                      role="group"
                      aria-label={`${group.label}（${group.tabs.length}）`}
                    >
                      <div className={styles.sideGroupHead}>
                        <span>{group.label}</span>
                        <span className={styles.sideGroupCount}>{group.tabs.length}</span>
                      </div>
                      {group.tabs.map(renderSideTab)}
                    </div>
                  ))
                : tabs.map(renderSideTab)}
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
              onOpenLocation={openLocationExternally}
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
              onStopResult={stopResult}
              onRetryResult={retryAt}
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
        aria-controls="lp-sidebar"
      >
        {sidebarOpen ? <PanelLeftClose size={15} strokeWidth={1.8} aria-hidden="true" /> : <PanelLeftOpen size={16} strokeWidth={1.8} aria-hidden="true" />}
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

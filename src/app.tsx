import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { History, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { Channel, isMyGo } from "mygo-runtime";
import { Docs, LLM, Settings, Shell, events, type Config, type Message } from "@/mygo";
import {
  mockConfig,
  mockFetch,
  mockOpenHTML,
  mockOpenPDF,
  mockReadHTML,
  mockReadPDF,
  mockStream,
} from "@/dev-mock";
import { diag } from "@/diag";
import { Button } from "@/registry/components/button/button";
import { sanitizeHtml } from "@/sanitize";
import {
  loadSession,
  saveSession,
  sessionFrom,
  recentFromTab,
  recentKey,
  RECENT_LIMIT,
  RECENT_HOME_LIMIT,
  type RecentDoc,
} from "@/session";
import { wrapRange } from "@/selection";
import { HtmlView } from "@/html-view";
import { ResultsPanel } from "@/results-panel";
import { SettingsDialog } from "@/settings-dialog";
import { DEFAULT_RESULT_FONT_SIZE } from "@/result-font";
import { clampZoom } from "@/zoom";
import type { ResultItem, ResultTurn, Tab } from "@/types";
import styles from "./app.module.css";

/** The PDF pane loads lazily: pdfjs-dist (a large, engine-hungry library)
 *  stays out of the startup path — and off old WebKits that never open a
 *  PDF at all. */
const PdfView = lazy(() => import("./pdf-view").then((m) => ({ default: m.PdfView })));

/** In the app the services are the bound Go methods; in a plain browser they
 *  are the dev mocks, so the whole flow can be tested without MyGo. */
const inApp = isMyGo();

/** The native shell draws the title bar; the page then leaves its own out. */
const nativeBar = inApp && new URLSearchParams(location.search).get("nativebar") === "1";

const docsFetch = (
  url: string,
): Promise<{ url: string; html: string; title: string; localPath?: string }> =>
  inApp ? Docs.fetch(url) : mockFetch(url);

const docsOpenPDF = (): Promise<string> => (inApp ? Docs.openPDF() : mockOpenPDF());

const docsReadPDF = (path: string): Promise<string> =>
  inApp ? Docs.readPDF(path) : mockReadPDF(path);

const docsOpenHTML = (): Promise<string> => (inApp ? Docs.openHTML() : mockOpenHTML());

/** Links in a document leave the reader and open in the system browser. */
const openExternal = (url: string): void => {
  if (!inApp) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  void Shell.openExternal(url).catch((err) => console.error("open external link:", err));
};

const docsReadHTML = (
  path: string,
): Promise<{ url: string; html: string; title: string; localPath?: string }> =>
  inApp ? Docs.readHTML(path) : mockReadHTML(path);

const settingsGet = (): Promise<Config> => (inApp ? Settings.get() : Promise.resolve(mockConfig()));

const settingsSave = (cfg: Config): Promise<void> =>
  inApp ? Settings.save(cfg) : Promise.resolve();

/** Streams a translation: the Go service through a channel in the app,
 *  the mock word by word in a browser. */
function llmTranslate(text: string, onDelta: (s: string) => void): Promise<void> {
  if (!inApp) return mockStream("translate", onDelta);
  const ch = new Channel<string>(onDelta);
  return LLM.translate(text, ch);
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
 *  document body) and the question about it. */
const askUserTurn = (text: string, prompt: string, scope?: ResultItem["scope"]) =>
  (scope === "document" ? "Document text" : "Selected text") +
  ":\n\n" + text + "\n\nQuestion or instruction:\n\n" + prompt;

/** Rebuilds a card's conversation for the next follow-up. A translation
 *  seeds it with the instruction that produced it, so the model sees the
 *  source text, the translation and every earlier exchange. */
function historyFromCard(card: ResultItem): Message[] {
  const msgs: Message[] = [];
  const first = card.kind === "translate" ? card.prompt || "Translate this text into Chinese." : (card.prompt ?? "");
  msgs.push({ role: "user", content: askUserTurn(card.sourceText, first, card.scope) });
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

export default function App() {
  const [tabs, setTabs] = useState<Tab[]>(() => [makeTab()]);
  const [activeId, setActiveId] = useState(() => tabs[0]!.id);
  /** The left tab column; expanded by default. */
  const [sidebarOpen, setSidebarOpen] = useState(true);
  /** The address of the active tab, edited in the top bar. */
  const [address, setAddress] = useState("");
  const [config, setConfig] = useState<Config | null>(null);
  const [activeResult, setActiveResult] = useState<number | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** The reading history column on the right; collapsed by default. */
  const [historyOpen, setHistoryOpen] = useState(false);
  const [scrollTo, setScrollTo] = useState<{ id: number; ts: number } | null>(null);
  /** A card the reading assistant should reveal: its mark was clicked, or
   *  the action that made it was just submitted. */
  const [focusedResult, setFocusedResult] = useState<{ id: number; ts: number } | null>(null);
  const [removedResult, setRemovedResult] = useState<{ id: number; ts: number } | null>(null);
  const [clearedResults, setClearedResults] = useState<{ ts: number } | null>(null);
  /** Documents read before, for the home page and new tabs. */
  const [recent, setRecent] = useState<RecentDoc[]>([]);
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

  useEffect(() => {
    settingsGet().then(setConfig).catch((err) => console.error("settings:", err));
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const apply = () => (document.documentElement.dataset.theme = mq.matches ? "dark" : "light");
    apply();
    mq.addEventListener("change", apply);
  }, []);

  // The code blocks of answers wear the theme the reader picked.
  useEffect(() => {
    document.documentElement.dataset.codeTheme = config?.codeTheme || "soft";
  }, [config?.codeTheme]);

  const patchTab = useCallback((id: number, patch: Partial<Tab>) => {
    setTabs((ts) => ts.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }, []);

  /** Load a local HTML file into a tab: Go serves its directory over
   *  loopback, so its stylesheets, images and fonts load, and scripts run
   *  while the page is rendered. */
  const loadLocalHtml = useCallback(
    async (tabId: number, path: string) => {
      patchTab(tabId, { kind: "html", loading: true, loadError: "", title: baseName(path) });
      try {
        const doc = await docsReadHTML(path);
        patchTab(tabId, {
          kind: "html",
          html: sanitizeHtml(doc.html, doc.url),
          htmlBase: doc.url,
          url: path,
          title: doc.title || baseName(path),
          loading: false,
          pdf: undefined,
        });
      } catch (err) {
        patchTab(tabId, { loading: false, loadError: (err as Error).message ?? String(err) });
      }
    },
    [patchTab],
  );

  /** Load a PDF from a path into a tab, for the dialog and for restore. */
  const loadPdf = useCallback(
    async (tabId: number, path: string) => {
      patchTab(tabId, { kind: "pdf", loading: true, loadError: "" });
      try {
        const data = await docsReadPDF(path);
        patchTab(tabId, {
          kind: "pdf",
          pdf: { path, name: baseName(path), data },
          title: baseName(path),
          url: path,
          loading: false,
        });
      } catch (err) {
        patchTab(tabId, { loading: false, loadError: (err as Error).message ?? String(err) });
      }
    },
    [patchTab],
  );

  /** Load a local file the address bar names: an HTML document or a PDF. */
  const loadLocalPath = useCallback(
    (tabId: number, path: string) => {
      if (/\.pdf$/i.test(path)) void loadPdf(tabId, path);
      else void loadLocalHtml(tabId, path);
    },
    [loadLocalHtml, loadPdf],
  );

  /** Load a web page into a tab: fetch through Go, sanitize, show in the iframe. */
  const loadUrl = useCallback(
    (tabId: number, rawUrl: string) => {
      let url = rawUrl.trim();
      if (!url) return;
      const local = localFilePath(url);
      if (local) {
        loadLocalPath(tabId, local);
        return;
      }
      if (!/^https?:\/\//i.test(url)) url = "https://" + url;
      patchTab(tabId, { kind: "html", url, loading: true, loadError: "", html: "", pdf: undefined, title: url });
      docsFetch(url).then(
        (doc) =>
          patchTab(tabId, {
            html: sanitizeHtml(doc.html, doc.url),
            htmlBase: doc.url,
            url: doc.localPath || doc.url,
            title: doc.title || safeHost(doc.localPath || doc.url),
            loading: false,
          }),
        (err: Error) => patchTab(tabId, { loading: false, loadError: err.message ?? String(err) }),
      );
    },
    [patchTab, loadLocalPath],
  );

  /** Ask for a PDF file, then load its bytes into the tab. */
  const openPdf = useCallback(
    async (tabId: number) => {
      try {
        const path = await docsOpenPDF();
        if (!path) return;
        await loadPdf(tabId, path);
      } catch (err) {
        patchTab(tabId, { loading: false, loadError: (err as Error).message ?? String(err) });
      }
    },
    [patchTab, loadPdf],
  );

  /** Ask for a local HTML file, then load it with its assets. */
  const openLocalHtml = useCallback(
    async (tabId: number) => {
      try {
        const path = await docsOpenHTML();
        if (!path) return;
        await loadLocalHtml(tabId, path);
      } catch (err) {
        patchTab(tabId, { loading: false, loadError: (err as Error).message ?? String(err) });
      }
    },
    [patchTab, loadLocalHtml],
  );

  /** Open a document from the home page's list, with the results and split
   *  it had when it was last read. */
  const openRecentDoc = useCallback(
    (tabId: number, doc: RecentDoc) => {
      const results = remapResults(doc.results);
      patchTab(tabId, {
        kind: doc.kind,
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
      if (doc.kind === "pdf") void loadPdf(tabId, doc.url);
      else if (doc.source === "file") void loadLocalHtml(tabId, doc.url);
      else loadUrl(tabId, doc.url);
    },
    [loadLocalHtml, loadPdf, loadUrl, patchTab],
  );

  /** Open a document from the history column: an open one is brought to
   *  the front; otherwise it opens in the start tab or in a new one. */
  const restoreRecent = useCallback(
    (doc: RecentDoc) => {
      const open = tabsRef.current.find((t) => t.kind === doc.kind && t.url === doc.url);
      if (open) {
        setActiveId(open.id);
        return;
      }
      const active = tabsRef.current.find((t) => t.id === activeIdRef.current);
      if (active && active.kind === "start") {
        openRecentDoc(active.id, doc);
        return;
      }
      const tab = makeTab();
      setTabs((ts) => [...ts, tab]);
      setActiveId(tab.id);
      openRecentDoc(tab.id, doc);
    },
    [openRecentDoc],
  );

  // Restore the last session once: its tabs and results come back at once,
  // the documents themselves reload from their URL or path.
  useEffect(() => {
    let cancelled = false;
    void loadSession().then((saved) => {
      if (cancelled) return;
      if (!saved || saved.tabs.length === 0) {
        setRecent(saved?.recent ?? []);
        hydrated.current = true;
        return;
      }
      const restored = saved.tabs.map((st) => {
        const tab = makeTab();
        tab.kind = st.kind;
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
      const active = restored[Math.min(saved.active, restored.length - 1)] ?? restored[0]!;
      setActiveId(active.id);
      setRecent(saved.recent);
      restored.forEach((tab, i) => {
        const st = saved.tabs[i]!;
        if (st.kind === "pdf") void loadPdf(tab.id, st.url);
        else if (st.source === "file") void loadLocalHtml(tab.id, st.url);
        else loadUrl(tab.id, st.url);
      });
    }).catch((err) => {
      // Saving from an unrestored state is better than never saving.
      console.error("session restore:", err);
      hydrated.current = true;
    });
    return () => {
      cancelled = true;
    };
  }, [loadLocalHtml, loadPdf, loadUrl]);

  /** Note a document as recently read, with the context it has now. */
  const recordRecent = useCallback((tab: Tab) => {
    if (tab.kind === "start" || !tab.url) return;
    setRecent((list) => {
      const entry = recentFromTab(tab);
      const next = [entry, ...list.filter((e) => recentKey(e) !== recentKey(entry))].slice(
        0,
        RECENT_LIMIT,
      );
      recentRef.current = next;
      return next;
    });
  }, []);

  /** Forget a document that is not open in any tab. */
  const removeRecent = useCallback((doc: RecentDoc) => {
    const key = recentKey(doc);
    // An open document is removed by closing its tab, not from history.
    if (tabsRef.current.some((t) => t.kind !== "start" && t.url && recentKey(t) === key)) return;
    setRecent((list) => {
      const next = list.filter((e) => recentKey(e) !== key);
      recentRef.current = next;
      return next;
    });
  }, []);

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

  // Save the session as it changes; the delay keeps a streaming answer from
  // writing the file on every token.
  useEffect(() => {
    if (!hydrated.current) return;
    const timer = window.setTimeout(() => saveSession(sessionFrom(tabs, activeId, recent)), 400);
    return () => window.clearTimeout(timer);
  }, [tabs, activeId, recent]);

  // One last save when the window goes away, for a change made in the last
  // few hundred milliseconds.
  useEffect(() => {
    const flush = () => {
      if (hydrated.current) {
        saveSession(sessionFrom(tabsRef.current, activeIdRef.current, recentRef.current));
      }
    };
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, []);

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

      let done: Promise<void>;
      try {
        diag("llm", { kind, id, return_turn: turnIndex ?? null, provider: engineName });
        console.info("[lamplight] llm start:", kind, { id, turn: turnIndex ?? null, provider: engineName });
        done = start((delta) => patch({ append: delta }));
      } catch (err) {
        diag("llm-start-failed", { msg: String(err) });
        console.error("[lamplight] llm start failed:", err);
        done = Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
      done.then(
        () => {
          diag("done", { kind, id, return_turn: turnIndex ?? null });
          patch({ status: "done" });
        },
        (err: unknown) => {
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

      const card: ResultItem = { id, kind, sourceText: text, prompt, content: "", status: "streaming" };
      setTabs((ts) => ts.map((t) => (t.id === tabId ? { ...t, split: true, results: [...t.results, card] } : t)));
      focusResult(tabId, id);

      if (kind === "ask") {
        const history: Message[] = [{ role: "user", content: askUserTurn(text, prompt ?? "") }];
        streamResult(tabId, id, kind, (d) => llmAsk(history, d));
      } else {
        streamResult(tabId, id, kind, (d) => llmTranslate(text, d));
      }
    },
    [streamResult, focusResult],
  );

  /** Translate or ask about the whole document: the model receives the
   *  captured body and finds the main article itself. There is no selection
   *  range, so these results carry no mark. */
  const runDocumentAction = useCallback(
    (tabId: number, kind: "translate" | "ask", text: string, prompt?: string) => {
      const body = text.trim();
      if (!body) return;
      const id = resultSeq++;
      const card: ResultItem = {
        id,
        kind,
        sourceText: body,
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
        streamResult(tabId, id, "translate", (d) => llmTranslateDocument(body, d));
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

  const activeTab = tabs.find((t) => t.id === activeId) ?? tabs[0]!;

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
    const offs = [
      events.shellHistory.on(() => setHistoryOpen((v) => !v)),
      events.shellSettings.on(() => setSettingsOpen(true)),
    ];
    return () => offs.forEach((off) => off());
  }, []);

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
                <div
                  key={tab.id}
                  data-kind={tab.kind}
                  data-local={tab.kind === "html" && tab.url.startsWith("/") ? "true" : undefined}
                  className={styles.sideTab + (tab.id === activeId ? " " + styles.sideTabActive : "")}
                >
                  <button className={styles.sideTabButton} onClick={() => setActiveId(tab.id)} title={tab.url}>
                    <span className={styles.sideTabTitle}>{tab.loading ? "加载中…" : tab.title}</span>
                  </button>
                  <button className={styles.sideTabClose} onClick={() => closeTab(tab.id)} title="关闭标签页">
                    ×
                  </button>
                </div>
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
              activeResult={activeResult}
              scrollTo={scrollTo}
              focusedResult={focusedResult}
              expandResults={config?.expandResults === true}
              resultFont={config?.resultFont ?? ""}
              resultFontFallback={config?.resultFontFallback ?? ""}
              resultFontSize={config?.resultFontSize ?? DEFAULT_RESULT_FONT_SIZE}
              removedResult={removedResult}
              clearedResults={clearedResults}
              onPatch={patchTab}
              onLoadUrl={loadUrl}
              onOpenPdf={openPdf}
              onOpenHtml={openLocalHtml}
              recent={recent}
              openKeys={openKeys}
              onOpenRecent={openRecentDoc}
              onRemoveRecent={removeRecent}
              onAction={runAction}
              onDocumentAction={runDocumentAction}
              onFollowup={runFollowup}
              onRemoveResult={removeResult}
              onClearResults={clearResults}
              onUpdateNote={updateNote}
              onHoverResult={setActiveResult}
              onActivateResult={(id) => {
                setActiveResult(id);
                setScrollTo({ id, ts: Date.now() });
              }}
              onFocusResult={focusResult}
              onFocusHandled={clearFocusedResult}
            />
          ))}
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

      <SettingsDialog open={settingsOpen} config={config} onClose={() => setSettingsOpen(false)} onSave={saveConfig} />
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
  removedResult: { id: number; ts: number } | null;
  clearedResults: { ts: number } | null;
  onPatch: (tabId: number, patch: Partial<Tab>) => void;
  onLoadUrl: (tabId: number, url: string) => void;
  onOpenPdf: (tabId: number) => void;
  onOpenHtml: (tabId: number) => void;
  recent: RecentDoc[];
  openKeys: Set<string>;
  onOpenRecent: (tabId: number, doc: RecentDoc) => void;
  onRemoveRecent: (doc: RecentDoc) => void;
  onAction: (tabId: number, kind: "translate" | "ask" | "note", text: string, doc: Document, range: Range, prompt?: string) => void;
  onDocumentAction: (tabId: number, kind: "translate" | "ask", text: string, prompt?: string) => void;
  onFollowup: (tabId: number, resultId: number, prompt: string) => void;
  onRemoveResult: (tabId: number, id: number) => void;
  onClearResults: (tabId: number) => void;
  onUpdateNote: (tabId: number, id: number, content: string) => void;
  onHoverResult: (id: number | null) => void;
  onActivateResult: (id: number) => void;
  onFocusResult: (tabId: number, id: number) => void;
  onFocusHandled: () => void;
}

function TabContent(props: TabContentProps) {
  const { tab } = props;
  const action = (kind: "translate" | "ask" | "note", text: string, doc: Document, range: Range, prompt?: string) =>
    props.onAction(tab.id, kind, text, doc, range, prompt);
  const docAction = (kind: "translate" | "ask", text: string, prompt?: string) =>
    props.onDocumentAction(tab.id, kind, text, prompt);

  return (
    <section className={styles.tabContent + (props.visible ? "" : " " + styles.hidden)}>
      <div className={styles.main}>
        {tab.kind === "start" ? (
          <StartView
            tabId={tab.id}
            onOpenPdf={props.onOpenPdf}
            onOpenHtml={props.onOpenHtml}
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
                  onOpenExternal={openExternal}
                  onAction={action}
                  onDocumentAction={docAction}
                  zoom={tab.zoom}
                  onZoom={(z) => props.onPatch(tab.id, { zoom: clampZoom(z) })}
                  activeResult={props.activeResult}
                  scrollTo={props.scrollTo}
                  onFocusResult={(id) => props.onFocusResult(tab.id, id)}
                  removedResult={props.removedResult}
                  clearedResults={props.clearedResults}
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
                  />
                </Suspense>
              ) : tab.loadError ? (
                <div className={styles.docError}>
                  <p className={styles.docErrorTitle}>无法加载 PDF</p>
                  <p className={styles.docErrorText}>{tab.loadError}</p>
                </div>
              ) : (
                <div className={styles.docLoading}>正在加载 PDF…</div>
              )}
              <ZoomControl zoom={tab.zoom} onChange={(z) => props.onPatch(tab.id, { zoom: clampZoom(z) })} />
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
                    onNavigate={(url) => props.onLoadUrl(tab.id, url)}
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
}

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
  onOpenPdf,
  onOpenHtml,
  recent,
  openKeys,
  onOpenRecent,
  onRemoveRecent,
}: {
  tabId: number;
  onOpenPdf: (tabId: number) => void;
  onOpenHtml: (tabId: number) => void;
  recent: RecentDoc[];
  openKeys: Set<string>;
  onOpenRecent: (doc: RecentDoc) => void;
  onRemoveRecent: (doc: RecentDoc) => void;
}) {
  const items = useMemo(() => [...recent].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT_HOME_LIMIT), [recent]);
  return (
    <div className={styles.start}>
      <h1 className={styles.startTitle}>青灯伴读</h1>
      <p className={styles.startSub}>阅读网页、本地 HTML 与 PDF，划选文字即可翻译、提问或写标记；右键文档可处理整篇正文</p>
      <div className={styles.startActions}>
        <Button type="button" variant="secondary" onClick={() => onOpenPdf(tabId)}>
          打开 PDF 文件
        </Button>
        <Button type="button" variant="secondary" onClick={() => onOpenHtml(tabId)}>
          打开 HTML 文件
        </Button>
      </div>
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
                    <span className={styles.recentKind}>{doc.kind === "pdf" ? "PDF" : "HTML"}</span>
                    <span className={styles.recentName}>{doc.title || doc.url}</span>
                    <span className={styles.recentMeta}>
                      {doc.results.length > 0 ? `${doc.results.length} 条 · ` : ""}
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
  const items = useMemo(() => [...recent].sort((a, b) => b.updatedAt - a.updatedAt), [recent]);
  return (
    <aside className={styles.history} aria-label="阅读历史">
      <header className={styles.historyHeader}>
        <span className={styles.historyTitle}>
          阅读历史{items.length > 0 ? ` · ${items.length}` : ""}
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
      {items.length === 0 ? (
        <p className={styles.historyEmpty}>还没有阅读记录。打开过的文档会按时间列在这里。</p>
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
                    <span className={styles.historyKind}>{doc.kind === "pdf" ? "PDF" : "HTML"}</span>
                    <span className={styles.historyName}>{doc.title || baseName(doc.url)}</span>
                    {open && <span className={styles.historyOpenDot} title="已在标签页中打开" />}
                  </span>
                  <span className={styles.historyMeta}>
                    {doc.results.length > 0 ? `${doc.results.length} 条结果 · ` : ""}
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

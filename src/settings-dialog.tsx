import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  BookOpen,
  Check,
  Eye,
  EyeOff,
  Globe,
  Highlighter,
  MessageSquare,
  MessagesSquare,
  Minus,
  Palette,
  Plus,
  Server,
  Trash2,
} from "lucide-react";
import { Button } from "@/registry/components/button/button";
import { Dialog, DialogContent } from "@/registry/components/dialog/dialog";
import { Input } from "@/registry/components/input/input";
import { Select } from "@/registry/components/select/select";
import type { Config, Provider, ProxyEntry } from "@/mygo";
import { DEFAULT_RESULT_FONT_SIZE, MAX_RESULT_FONT_SIZE, MIN_RESULT_FONT_SIZE, clampResultFontSize, fontFamilyCss } from "@/result-font";
import { DEFAULT_DOC_WIDTH, MAX_DOC_WIDTH, MIN_DOC_WIDTH, clampDocWidth } from "@/doc-width";
import { DEFAULT_DOC_FONT_SIZE, MAX_DOC_FONT_SIZE, MIN_DOC_FONT_SIZE, clampDocFontSize } from "@/doc-font";
import { THEME_OPTIONS, normalizeTheme } from "@/theme";
import {
  DEFAULT_MARK_COLOR,
  MARK_COLORS,
  MARK_STYLE_OPTIONS,
  normalizeMarkColor,
  normalizeMarkStyle,
} from "@/mark-style";
import { listSystemFonts } from "@/system-fonts";
import styles from "./app.module.css";

interface Props {
  open: boolean;
  config: Config | null;
  onClose: () => void;
  onSave: (cfg: Config) => void;
}

const emptyProvider = (): Provider => ({ name: "", baseUrl: "https://api.anthropic.com", token: "", model: "", protocol: "anthropic" });

/** The wire protocols a provider may speak, with the base URL each defaults to. */
const PROTOCOLS = [
  { value: "anthropic", label: "Anthropic（Messages API）", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-4-5", token: "sk-…" },
  { value: "grok", label: "Grok（Responses API）", baseUrl: "https://api.x.ai/v1", model: "grok-4.7", token: "xai-…" },
] as const;

const protocolInfo = (value: string) => PROTOCOLS.find((p) => p.value === value) ?? PROTOCOLS[0];

/** Radix Select rejects an empty string value, so "follow the app default"
 *  and "no fallback font" travel as these sentinels instead. */
const FOLLOW_APP = "__follow_app__";
const NO_FALLBACK = "__no_fallback__";

const systemProxy = (): Config["proxy"] => ({ mode: "system", url: "", bypass: "" });

const emptyProxyEntry = (): ProxyEntry => ({ name: "", url: "", bypass: "" });

/** Whether a manual proxy address parses the way Go's transport accepts it. */
const validProxyURL = (raw: string): boolean => {
  try {
    const u = new URL(raw);
    return /^(https?|socks5h?):$/.test(u.protocol) && !!u.hostname;
  } catch {
    return false;
  }
};

const emptyAgentCli = (): Config["agentCli"] => ({ command: "", model: "", extraArgs: "" });

const emptyDraft = (): Config => ({
  engine: "provider",
  agentCli: emptyAgentCli(),
  providers: [],
  activeIndex: 0,
  proxy: systemProxy(),
  proxies: [],
  activeProxy: 0,
  modelProxy: "on",
  expandResults: false,
  resultFont: "",
  resultFontFallback: "",
  resultFontSize: DEFAULT_RESULT_FONT_SIZE,
  docFont: "",
  docFontFallback: "",
  docFontSize: DEFAULT_DOC_FONT_SIZE,
  docWidth: DEFAULT_DOC_WIDTH,
  codeTheme: "soft",
  theme: "auto",
  markStyle: "block",
  markColor: "",
  tabOrder: "time",
});

/** The code highlight themes an answer's code blocks may wear. */
const CODE_THEMES = [
  { value: "soft", label: "静雅" },
  { value: "okaidia", label: "明快" },
  { value: "github", label: "素朴" },
] as const;

/** The proxy picker's choices beyond the saved entries: follow the system
 *  or go direct. Picking an entry instead turns the manual mode on. */
const PROXY_FIXED = [
  { value: "system", label: "跟随系统" },
  { value: "none", label: "不使用代理" },
] as const;

type SectionId = "theme" | "mark" | "engine" | "providers" | "proxy" | "doc" | "results";

/** The settings a reader can reach, grouped the way the sidebar lists them. */
const SECTION_GROUPS: { label: string; items: { id: SectionId; label: string; icon: typeof Palette }[] }[] = [
  {
    label: "外观",
    items: [
      { id: "theme", label: "主题", icon: Palette },
      { id: "mark", label: "划选标记", icon: Highlighter },
    ],
  },
  {
    label: "模型与网络",
    items: [
      { id: "engine", label: "翻译与问答", icon: MessageSquare },
      { id: "providers", label: "模型服务商", icon: Server },
      { id: "proxy", label: "网络代理", icon: Globe },
    ],
  },
  {
    label: "阅读",
    items: [
      { id: "doc", label: "文档阅读", icon: BookOpen },
      { id: "results", label: "阅读助手", icon: MessagesSquare },
    ],
  },
];

/** A panel's heading: what it holds and, in one line, why. */
function SectionHeader({ title, hint }: { title: string; hint?: string }) {
  return (
    <header className={styles.panelHeader}>
      <h3 className={styles.panelTitle}>{title}</h3>
      {hint ? <p className={styles.panelHint}>{hint}</p> : null}
    </header>
  );
}

/** A labelled registry Select; `hint` rides along as the field description. */
function SelectField({
  label,
  value,
  options,
  onValueChange,
  hint,
}: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onValueChange: (value: string) => void;
  hint?: string;
}) {
  return <Select label={label} value={value} options={options} onValueChange={onValueChange} description={hint} />;
}

/** A labelled number field with −/+ nudges; typing is left unclamped so a
 *  partial entry like "1" on the way to "13" does not jump. */
function NumberStepper({
  label,
  value,
  min,
  max,
  step = 1,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
}) {
  const nudge = (delta: number) => onChange(Math.max(min, Math.min(max, Math.round(value) + delta)));
  return (
    <div className={styles.field}>
      <span className={styles.fieldLabel} aria-hidden="true">{label}</span>
      <div className={styles.stepper}>
        <button
          type="button"
          className={styles.stepperButton}
          onClick={() => nudge(-step)}
          disabled={value <= min}
          aria-label={`减小${label}`}
        >
          <Minus size={14} strokeWidth={2} aria-hidden="true" />
        </button>
        <input
          className={styles.stepperInput}
          type="number"
          inputMode="numeric"
          aria-label={label}
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(e.target.value === "" ? 0 : Number(e.target.value))}
        />
        <button
          type="button"
          className={styles.stepperButton}
          onClick={() => nudge(step)}
          disabled={value >= max}
          aria-label={`增大${label}`}
        >
          <Plus size={14} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

/** A full-row switch: the whole row is the control, so the copy is clickable. */
function SwitchRow({
  checked,
  onChange,
  title,
  hint,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  title: string;
  hint?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={title}
      className={styles.switchRow}
      onClick={() => onChange(!checked)}
    >
      <span className={styles.switchText}>
        <span className={styles.switchTitle}>{title}</span>
        {hint ? <span className={styles.switchHint}>{hint}</span> : null}
      </span>
      <span className={styles.switchTrack + (checked ? " " + styles.switchTrackOn : "")} aria-hidden="true">
        <span className={styles.switchThumb} />
      </span>
    </button>
  );
}

/** How much of the system font list is available, or why it is not. */
function FontStatus({ count, error }: { count: number | null; error: string }) {
  if (error) return <p className={styles.panelNoteError}>{error}</p>;
  return <p className={styles.panelNote}>{count === null ? "正在读取系统字体…" : `共 ${count} 个系统字体可选`}</p>;
}

/** The settings dialog: a sidebar of categories over one panel at a time,
 *  with the answer engine, its providers, and the page proxy among them. */
export function SettingsDialog({ open, config, onClose, onSave }: Props) {
  const [draft, setDraft] = useState<Config>(emptyDraft);
  const [error, setError] = useState("");
  const [section, setSection] = useState<SectionId>("theme");
  /** The saved configuration as opened, so edits can be told from no-ops. */
  const [baseline, setBaseline] = useState("");
  const [tokenVisible, setTokenVisible] = useState(false);
  /** The installed families; null while the system list is being read. */
  const [systemFonts, setSystemFonts] = useState<string[] | null>(null);
  const [fontsError, setFontsError] = useState("");

  // The selected provider may trail the list after a removal; keep it in range.
  const activeIndex = Math.min(draft.activeIndex, Math.max(0, draft.providers.length - 1));
  const activeProvider: Provider | undefined = draft.providers[activeIndex];
  // The selected proxy entry may trail its list after a removal too.
  const activeProxyIndex = Math.min(draft.activeProxy, Math.max(0, draft.proxies.length - 1));
  // The proxy fields edit the selected entry, which is the one in effect.
  const activeProxyEntry: ProxyEntry | undefined =
    draft.proxy.mode === "manual" ? draft.proxies[activeProxyIndex] : undefined;
  const proxySelection =
    draft.proxy.mode === "manual" ? String(activeProxyIndex) : draft.proxy.mode === "none" ? "none" : "system";

  useEffect(() => {
    if (!open || !config) return;
    const storedProxies: ProxyEntry[] = (config.proxies ?? []).map((p) => ({
      name: p.name ?? "",
      url: p.url ?? "",
      bypass: p.bypass ?? "",
    }));
    const storedMode = config.proxy?.mode ?? "";
    // An unknown stored mode would leave the Select with no matching option,
    // and manual mode without an entry to point at falls back to the
    // system's, mirroring the Go side.
    const proxyMode =
      ["system", "none", "manual"].includes(storedMode) && (storedMode !== "manual" || storedProxies.length > 0)
        ? storedMode
        : "system";
    const next: Config = {
      ...config,
      engine: config.engine === "agentcli" ? "agentcli" : "provider",
      providers: config.providers.map((p) => ({ ...p, protocol: protocolInfo(p.protocol).value })),
      agentCli: { ...emptyAgentCli(), ...config.agentCli },
      proxy: {
        ...systemProxy(),
        ...config.proxy,
        mode: proxyMode,
      },
      proxies: storedProxies,
      activeProxy: Math.min(Math.max(0, config.activeProxy ?? 0), Math.max(0, storedProxies.length - 1)),
      modelProxy: config.modelProxy === "off" ? "off" : "on",
      expandResults: config.expandResults === true,
      resultFont: config.resultFont ?? "",
      resultFontFallback: config.resultFontFallback ?? "",
      resultFontSize: clampResultFontSize(config.resultFontSize),
      docFont: config.docFont ?? "",
      docFontFallback: config.docFontFallback ?? "",
      docFontSize: clampDocFontSize(config.docFontSize),
      docWidth: clampDocWidth(config.docWidth),
      codeTheme: CODE_THEMES.some((t) => t.value === config.codeTheme) ? config.codeTheme : "soft",
      theme: normalizeTheme(config.theme),
      markStyle: normalizeMarkStyle(config.markStyle),
      markColor: normalizeMarkColor(config.markColor),
      tabOrder: config.tabOrder === "type" ? "type" : "time",
    };
    // A hand-edited settings file may name a provider that no longer exists.
    next.activeIndex = Math.min(Math.max(0, next.activeIndex), Math.max(0, next.providers.length - 1));
    setDraft(next);
    setBaseline(JSON.stringify(next));
    setSection("theme");
    setError("");
    setTokenVisible(false);
  }, [open, config]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setSystemFonts(null);
    setFontsError("");
    void listSystemFonts().then(
      (families) => {
        if (alive) setSystemFonts(families);
      },
      (err: Error) => {
        if (!alive) return;
        setSystemFonts([]);
        setFontsError(err.message || "无法读取系统字体列表");
      },
    );
    return () => {
      alive = false;
    };
  }, [open]);

  // A token belongs to the provider it was typed into; a switch hides it again.
  useEffect(() => {
    setTokenVisible(false);
  }, [activeIndex]);

  const saveRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        saveRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const previewFamily = fontFamilyCss(draft.resultFont, draft.resultFontFallback);
  const previewDocFamily = fontFamilyCss(draft.docFont, draft.docFontFallback);
  const previewSize = clampResultFontSize(draft.resultFontSize);
  const previewDocSize = clampDocFontSize(draft.docFontSize);
  const previewMarkColor = normalizeMarkColor(draft.markColor) || "var(--lp-accent, #8b7cf8)";
  const markPreviewStyle: CSSProperties =
    normalizeMarkStyle(draft.markStyle) === "underline"
      ? {
          textDecorationLine: "underline",
          textDecorationColor: previewMarkColor,
          textDecorationThickness: "2px",
          textUnderlineOffset: "0.18em",
        }
      : {
          background: `color-mix(in srgb, ${previewMarkColor} 24%, transparent)`,
          borderRadius: "2px",
          padding: "0 2px",
        };
  // The installed families plus whatever the configuration already names,
  // so a font missing on this machine stays selectable instead of vanishing.
  const fontNames = new Set(systemFonts ?? []);
  if (draft.resultFont) fontNames.add(draft.resultFont);
  if (draft.resultFontFallback) fontNames.add(draft.resultFontFallback);
  if (draft.docFont) fontNames.add(draft.docFont);
  if (draft.docFontFallback) fontNames.add(draft.docFontFallback);
  const fontOptions = [...fontNames]
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }))
    .map((name) => ({ value: name, label: name }));
  const fontSelectOptions = [{ value: FOLLOW_APP, label: "跟随应用默认" }, ...fontOptions];
  const fallbackSelectOptions = [{ value: NO_FALLBACK, label: "不设置回退字体" }, ...fontOptions];

  const dirty = baseline !== "" && JSON.stringify(draft) !== baseline;
  const providerEngine = draft.engine !== "agentcli";
  const cannotSave = providerEngine && draft.providers.length === 0;

  const setProvider = (i: number, patch: Partial<Provider>) => {
    setDraft((d) => ({
      ...d,
      providers: d.providers.map((p, j) => (j === i ? { ...p, ...patch } : p)),
    }));
  };

  /** A provider's option name, falling back to its position when unnamed. */
  const providerLabel = (p: Provider, i: number) => p.name.trim() || `服务商 ${i + 1}`;

  const addProvider = () =>
    setDraft((d) => ({ ...d, providers: [...d.providers, emptyProvider()], activeIndex: d.providers.length }));

  const removeActiveProvider = () =>
    setDraft((d) => {
      const providers = d.providers.filter((_, j) => j !== activeIndex);
      return { ...d, providers, activeIndex: Math.max(0, Math.min(activeIndex, providers.length - 1)) };
    });

  /** A proxy entry's option name, falling back to its position when unnamed. */
  const proxyLabel = (p: ProxyEntry, i: number) => p.name.trim() || `代理 ${i + 1}`;

  const setProxyEntry = (i: number, patch: Partial<ProxyEntry>) => {
    setDraft((d) => ({
      ...d,
      proxies: d.proxies.map((p, j) => (j === i ? { ...p, ...patch } : p)),
    }));
  };

  const addProxy = () =>
    setDraft((d) => ({
      ...d,
      proxies: [...d.proxies, emptyProxyEntry()],
      activeProxy: d.proxies.length,
      // Picking a fresh entry is picking the manual mode.
      proxy: { ...d.proxy, mode: "manual" },
    }));

  const removeActiveProxy = () =>
    setDraft((d) => {
      const proxies = d.proxies.filter((_, j) => j !== activeProxyIndex);
      // With nothing left to point at, fall back to the system's proxy.
      const mode = proxies.length === 0 ? "system" : d.proxy.mode;
      return {
        ...d,
        proxies,
        activeProxy: Math.max(0, Math.min(activeProxyIndex, proxies.length - 1)),
        proxy: { ...d.proxy, mode },
      };
    });

  const save = () => {
    setError("");
    const mode = draft.proxy.mode === "none" || draft.proxy.mode === "manual" ? draft.proxy.mode : "system";
    // Entries without an address cannot work and are dropped, like
    // half-filled providers; the selection follows its entry.
    const proxies: ProxyEntry[] = [];
    let activeProxy = 0;
    for (const [i, p] of draft.proxies.entries()) {
      const entry: ProxyEntry = {
        name: p.name.trim(),
        url: p.url.trim(),
        bypass: p.bypass.trim(),
      };
      if (!entry.url) {
        if (mode === "manual" && i === activeProxyIndex) {
          setError("请填写启用代理的代理地址");
          setSection("proxy");
          return;
        }
        continue;
      }
      if (!validProxyURL(entry.url)) {
        setError(`${proxyLabel(entry, i)}的代理地址无效，请填写如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080`);
        setSection("proxy");
        return;
      }
      if (i === activeProxyIndex) activeProxy = proxies.length;
      proxies.push(entry);
    }
    // The effective proxy mirrors the entry in use, so the Go side and the
    // WebView always see the switch the reader made.
    const activeEntry = proxies[activeProxy];
    const proxy: Config["proxy"] =
      mode === "manual" && activeEntry
        ? { mode, url: activeEntry.url, bypass: activeEntry.bypass }
        : { mode: mode === "manual" ? "system" : mode, url: "", bypass: "" };
    const providers = draft.providers.filter((p) => p.baseUrl.trim() && p.model.trim());
    const engine = draft.engine === "agentcli" ? "agentcli" : "provider";
    if (engine === "provider" && providers.length === 0) {
      setError("请至少配置一个模型服务商，或切换到 Agent CLI");
      setSection("providers");
      return;
    }
    const cfg: Config = {
      ...draft,
      engine,
      agentCli: {
        command: draft.agentCli.command.trim(),
        model: draft.agentCli.model.trim(),
        extraArgs: draft.agentCli.extraArgs.trim(),
      },
      proxy,
      proxies,
      activeProxy,
      providers,
      resultFont: draft.resultFont,
      resultFontFallback: draft.resultFontFallback,
      resultFontSize: clampResultFontSize(draft.resultFontSize),
      docFont: draft.docFont,
      docFontFallback: draft.docFontFallback,
      docFontSize: clampDocFontSize(draft.docFontSize),
      docWidth: clampDocWidth(draft.docWidth),
      theme: normalizeTheme(draft.theme),
      markStyle: normalizeMarkStyle(draft.markStyle),
      markColor: normalizeMarkColor(draft.markColor),
      tabOrder: draft.tabOrder === "type" ? "type" : "time",
    };
    if (providers.length > 0 && cfg.activeIndex >= providers.length) cfg.activeIndex = 0;
    onSave(cfg);
    onClose();
  };
  saveRef.current = save;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent title="设置" className={styles.settingsDialog}>
        <div className={styles.settingsShell}>
          <div className={styles.settingsBody}>
            <nav className={styles.settingsNav} aria-label="设置分类">
              {SECTION_GROUPS.map((group) => (
                <div key={group.label} className={styles.navGroup}>
                  <span className={styles.navGroupLabel}>{group.label}</span>
                  {group.items.map((item) => {
                    const Icon = item.icon;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={styles.navItem + (section === item.id ? " " + styles.navItemActive : "")}
                        aria-current={section === item.id ? "page" : undefined}
                        onClick={() => setSection(item.id)}
                      >
                        <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </nav>

            <div className={styles.settingsContent}>
              {section === "theme" && (
                <>
                  <SectionHeader title="主题" hint="应用与 Markdown / EPUB 文档的外观；「跟随系统」保留原有的亮色与暗色。" />
                  <div className={styles.themeGrid}>
                    {THEME_OPTIONS.map((option) => {
                      const selected = draft.theme === option.id;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          className={styles.themeCard + (selected ? " " + styles.themeCardActive : "")}
                          aria-pressed={selected}
                          onClick={() => setDraft((d) => ({ ...d, theme: option.id }))}
                        >
                          <span className={styles.themePreview} style={{ background: option.swatch.bg }} aria-hidden="true">
                            <span className={styles.themePreviewMark} style={{ background: option.swatch.accent }} />
                            <span className={styles.themePreviewMark} style={{ background: option.swatch.fg }} />
                            {selected && (
                              <span className={styles.themeCheck}>
                                <Check size={11} strokeWidth={3} />
                              </span>
                            )}
                          </span>
                          <span className={styles.themeName}>{option.label}</span>
                          <span className={styles.themeHint}>{option.hint}</span>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}

              {section === "mark" && (
                <>
                  <SectionHeader title="划选标记" hint="翻译或提问时，原文中选中的文字如何标出；颜色可跟随主题，也可自行选择。" />
                  <div className={styles.engineOptions}>
                    {MARK_STYLE_OPTIONS.map((option) => (
                      <label
                        key={option.value}
                        className={
                          styles.engineOption +
                          (normalizeMarkStyle(draft.markStyle) === option.value ? " " + styles.engineOptionActive : "")
                        }
                      >
                        <input
                          type="radio"
                          name="mark-style"
                          checked={normalizeMarkStyle(draft.markStyle) === option.value}
                          onChange={() => setDraft((d) => ({ ...d, markStyle: option.value }))}
                        />
                        <span className={styles.engineOptionText}>
                          <span className={styles.engineOptionTitle}>{option.label}</span>
                          <span className={styles.engineOptionHint}>{option.hint}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                  <div className={styles.markColorRow}>
                    <span className={styles.fieldLabel}>标记颜色</span>
                    <div className={styles.markColorSwatches}>
                      {MARK_COLORS.map((color) => (
                        <button
                          key={color.value || "auto"}
                          type="button"
                          className={
                            styles.markColorSwatch +
                            (normalizeMarkColor(draft.markColor) === color.value ? " " + styles.markColorSwatchActive : "")
                          }
                          aria-pressed={normalizeMarkColor(draft.markColor) === color.value}
                          title={color.label}
                          aria-label={color.label}
                          onClick={() => setDraft((d) => ({ ...d, markColor: color.value }))}
                        >
                          <span
                            className={styles.markColorDot}
                            style={{ background: color.value || "var(--lp-accent, #8b7cf8)" }}
                            aria-hidden="true"
                          />
                        </button>
                      ))}
                      <label className={styles.markColorCustom} title="自定义颜色">
                        <input
                          type="color"
                          aria-label="自定义标记颜色"
                          value={normalizeMarkColor(draft.markColor) || DEFAULT_MARK_COLOR}
                          onChange={(e) => setDraft((d) => ({ ...d, markColor: e.target.value }))}
                        />
                        <span>自定义</span>
                      </label>
                    </div>
                  </div>
                  <p className={styles.markPreview}>
                    预览：
                    <span className={styles.markPreviewText} style={markPreviewStyle}>
                      选中的原文会这样显示
                    </span>
                  </p>
                </>
              )}

              {section === "engine" && (
                <>
                  <SectionHeader title="翻译与问答方式" hint="二选一，保存后立即生效。" />
                  <div className={styles.engineOptions}>
                    <label
                      className={
                        styles.engineOption + (!providerEngine ? " " + styles.engineOptionActive : "")
                      }
                    >
                      <input
                        type="radio"
                        name="answer-engine"
                        checked={providerEngine}
                        onChange={() => setDraft((d) => ({ ...d, engine: "provider" }))}
                      />
                      <span className={styles.engineOptionText}>
                        <span className={styles.engineOptionTitle}>模型服务提供商</span>
                        <span className={styles.engineOptionHint}>调用「模型服务商」中选中的 API</span>
                      </span>
                    </label>
                    <label
                      className={
                        styles.engineOption + (draft.engine === "agentcli" ? " " + styles.engineOptionActive : "")
                      }
                    >
                      <input
                        type="radio"
                        name="answer-engine"
                        checked={draft.engine === "agentcli"}
                        onChange={() => setDraft((d) => ({ ...d, engine: "agentcli" }))}
                      />
                      <span className={styles.engineOptionText}>
                        <span className={styles.engineOptionTitle}>Agent CLI</span>
                        <span className={styles.engineOptionHint}>调用本机的 agent CLI，如 claude、codex、gemini</span>
                      </span>
                    </label>
                  </div>
                  {draft.engine === "agentcli" && (
                    <div className={styles.formGrid}>
                      <Input
                        label="可执行文件路径"
                        value={draft.agentCli.command}
                        placeholder="如 claude、codex、gemini，或可执行文件的完整路径"
                        onChange={(e) => setDraft((d) => ({ ...d, agentCli: { ...d.agentCli, command: e.target.value } }))}
                      />
                      <Input
                        label="Model（可选）"
                        value={draft.agentCli.model}
                        placeholder="填充参数中的 {model} 占位符；未写 {model} 时自动追加 --model"
                        onChange={(e) => setDraft((d) => ({ ...d, agentCli: { ...d.agentCli, model: e.target.value } }))}
                      />
                      <div className={styles.fieldSpan}>
                        <Input
                          label="命令行参数（可选）"
                          value={draft.agentCli.extraArgs}
                          description="支持 {prompt} 与 {model} 占位符；未写 {prompt} 时提示词会追加到末尾"
                          placeholder="如 -p {prompt} --model {model}（claude）或 exec --model {model} {prompt}（codex）"
                          onChange={(e) => setDraft((d) => ({ ...d, agentCli: { ...d.agentCli, extraArgs: e.target.value } }))}
                        />
                      </div>
                    </div>
                  )}
                </>
              )}

              {section === "providers" && (
                <>
                  <div className={styles.panelHeaderRow}>
                    <SectionHeader title="模型服务商" hint="下拉选择当前使用的服务商，下方编辑它的配置。" />
                    <Button size="sm" variant="secondary" onClick={addProvider}>
                      <Plus size={14} strokeWidth={2} aria-hidden="true" />
                      添加服务商
                    </Button>
                  </div>
                  {draft.engine === "agentcli" && (
                    <div className={styles.notice}>
                      <span>当前使用 Agent CLI，以下服务商配置暂不生效。</span>
                      <button type="button" className={styles.noticeAction} onClick={() => setDraft((d) => ({ ...d, engine: "provider" }))}>
                        切换到模型服务商
                      </button>
                    </div>
                  )}
                  {draft.providers.length === 0 ? (
                    <div className={styles.emptyState}>
                      <Server size={20} strokeWidth={1.6} className={styles.emptyStateIcon} aria-hidden="true" />
                      <p className={styles.emptyStateTitle}>还没有模型服务商</p>
                      <p className={styles.emptyStateHint}>配置一个 API 服务商，翻译与问答就可以开始了。</p>
                      <Button size="sm" variant="secondary" onClick={addProvider}>
                        <Plus size={14} strokeWidth={2} aria-hidden="true" />
                        添加第一个服务商
                      </Button>
                    </div>
                  ) : (
                    <>
                      <div className={styles.providerPickerRow}>
                        <SelectField
                          label="当前服务商"
                          value={String(activeIndex)}
                          options={draft.providers.map((p, i) => ({ value: String(i), label: providerLabel(p, i) }))}
                          onValueChange={(v) => setDraft((d) => ({ ...d, activeIndex: Number(v) }))}
                        />
                        <Button variant="ghost" size="sm" className={styles.providerDelete} onClick={removeActiveProvider}>
                          <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                          删除
                        </Button>
                      </div>
                      {activeProvider && (
                        <div className={styles.formGrid}>
                          <Input
                            label="名称"
                            value={activeProvider.name}
                            placeholder="如 Anthropic / Grok / Kimi"
                            onChange={(e) => setProvider(activeIndex, { name: e.target.value })}
                          />
                          <SelectField
                            label="接口格式"
                            value={protocolInfo(activeProvider.protocol).value}
                            options={PROTOCOLS.map((o) => ({ value: o.value, label: o.label }))}
                            onValueChange={(protocol) => {
                              const patch: Partial<Provider> = { protocol };
                              // Carry the base URL over to the new protocol when
                              // it still holds another protocol's default, so the
                              // switch cannot leave a stale address behind.
                              const p = activeProvider;
                              if (!p.baseUrl.trim() || PROTOCOLS.some((o) => o.baseUrl === p.baseUrl.trim())) {
                                patch.baseUrl = protocolInfo(protocol).baseUrl;
                              }
                              setProvider(activeIndex, patch);
                            }}
                          />
                          <Input
                            label="Base URL"
                            value={activeProvider.baseUrl}
                            placeholder={protocolInfo(activeProvider.protocol).baseUrl}
                            onChange={(e) => setProvider(activeIndex, { baseUrl: e.target.value })}
                          />
                          <div className={styles.tokenField}>
                            <Input
                              label="API Token"
                              value={activeProvider.token}
                              type={tokenVisible ? "text" : "password"}
                              className={styles.tokenInput}
                              placeholder={protocolInfo(activeProvider.protocol).token}
                              onChange={(e) => setProvider(activeIndex, { token: e.target.value })}
                            />
                            <button
                              type="button"
                              className={styles.tokenToggle}
                              aria-label={tokenVisible ? "隐藏 Token" : "显示 Token"}
                              aria-pressed={tokenVisible}
                              onClick={() => setTokenVisible((v) => !v)}
                            >
                              {tokenVisible ? <EyeOff size={14} strokeWidth={1.75} aria-hidden="true" /> : <Eye size={14} strokeWidth={1.75} aria-hidden="true" />}
                            </button>
                          </div>
                          <Input
                            label="Model"
                            value={activeProvider.model}
                            placeholder={protocolInfo(activeProvider.protocol).model}
                            onChange={(e) => setProvider(activeIndex, { model: e.target.value })}
                          />
                        </div>
                      )}
                    </>
                  )}
                </>
              )}

              {section === "proxy" && (
                <>
                  <div className={styles.panelHeaderRow}>
                    <SectionHeader
                      title="网络代理"
                      hint="网页抓取走这里启用的代理；可保存多套代理配置，随时切换启用哪一套。模型请求是否同样走它，由「模型代理」决定。需要 JS 渲染的页面在 macOS 14 及以上同样生效。"
                    />
                    <Button size="sm" variant="secondary" onClick={addProxy}>
                      <Plus size={14} strokeWidth={2} aria-hidden="true" />
                      添加代理
                    </Button>
                  </div>
                  {draft.proxies.length === 0 ? (
                    <div className={styles.emptyState}>
                      <Globe size={20} strokeWidth={1.6} className={styles.emptyStateIcon} aria-hidden="true" />
                      <p className={styles.emptyStateTitle}>还没有代理配置</p>
                      <p className={styles.emptyStateHint}>添加一套代理配置，网络不佳时可以随时切换启用。</p>
                      <Button size="sm" variant="secondary" onClick={addProxy}>
                        <Plus size={14} strokeWidth={2} aria-hidden="true" />
                        添加第一个代理
                      </Button>
                    </div>
                  ) : (
                    <div className={styles.providerPickerRow}>
                      <SelectField
                        label="当前启用"
                        value={proxySelection}
                        options={[
                          ...PROXY_FIXED.map((m) => ({ value: m.value, label: m.label })),
                          ...draft.proxies.map((p, i) => ({ value: String(i), label: proxyLabel(p, i) })),
                        ]}
                        onValueChange={(v) =>
                          setDraft((d) =>
                            v === "system" || v === "none"
                              ? { ...d, proxy: { ...d.proxy, mode: v } }
                              : {
                                  ...d,
                                  activeProxy: Number(v),
                                  // Picking a proxy entry is picking the manual mode.
                                  proxy: { ...d.proxy, mode: "manual" },
                                },
                          )
                        }
                      />
                      {activeProxyEntry && (
                        <Button variant="ghost" size="sm" className={styles.providerDelete} onClick={removeActiveProxy}>
                          <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                          删除
                        </Button>
                      )}
                    </div>
                  )}
                  {activeProxyEntry && (
                    <div className={styles.formGrid}>
                      <Input
                        label="名称"
                        value={activeProxyEntry.name}
                        placeholder="如 公司网络 / Clash"
                        onChange={(e) => setProxyEntry(activeProxyIndex, { name: e.target.value })}
                      />
                      <Input
                        label="代理地址"
                        value={activeProxyEntry.url}
                        placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:1080"
                        onChange={(e) => setProxyEntry(activeProxyIndex, { url: e.target.value })}
                      />
                      <div className={styles.fieldSpan}>
                        <Input
                          label="跳过代理的域名"
                          value={activeProxyEntry.bypass}
                          placeholder="example.com, *.internal（可选）"
                          onChange={(e) => setProxyEntry(activeProxyIndex, { bypass: e.target.value })}
                        />
                      </div>
                    </div>
                  )}
                  <div className={styles.switchStack}>
                    <SwitchRow
                      checked={draft.modelProxy !== "off"}
                      onChange={(on) => setDraft((d) => ({ ...d, modelProxy: on ? "on" : "off" }))}
                      title="模型代理"
                      hint="翻译与问答的模型请求也使用启用的代理配置；关闭后模型请求直连，不经过任何代理（Agent CLI 引擎不适用）。"
                    />
                  </div>
                </>
              )}

              {section === "doc" && (
                <>
                  <SectionHeader title="文档阅读" hint="Markdown 与 EPUB 文档正文使用的字体和字号，HTML / PDF 文档不受影响。" />
                  <div className={styles.formGrid}>
                    <SelectField
                      label="正文字体"
                      value={draft.docFont || FOLLOW_APP}
                      options={fontSelectOptions}
                      onValueChange={(v) => setDraft((d) => ({ ...d, docFont: v === FOLLOW_APP ? "" : v }))}
                    />
                    <SelectField
                      label="回退字体（如中文）"
                      value={draft.docFontFallback || NO_FALLBACK}
                      options={fallbackSelectOptions}
                      onValueChange={(v) => setDraft((d) => ({ ...d, docFontFallback: v === NO_FALLBACK ? "" : v }))}
                    />
                    <NumberStepper
                      label="字号（px）"
                      value={draft.docFontSize}
                      min={MIN_DOC_FONT_SIZE}
                      max={MAX_DOC_FONT_SIZE}
                      onChange={(n) => setDraft((d) => ({ ...d, docFontSize: n }))}
                    />
                  </div>
                  <div className={styles.widthRow}>
                    <span className={styles.fieldLabel} aria-hidden="true">正文宽度</span>
                    <span className={styles.widthValue}>{clampDocWidth(draft.docWidth)}px</span>
                    <input
                      className={styles.widthRange}
                      type="range"
                      aria-label="正文宽度"
                      aria-valuetext={`${clampDocWidth(draft.docWidth)}px`}
                      min={MIN_DOC_WIDTH}
                      max={MAX_DOC_WIDTH}
                      step={10}
                      value={clampDocWidth(draft.docWidth)}
                      onChange={(e) => setDraft((d) => ({ ...d, docWidth: Number(e.target.value) }))}
                    />
                    <span className={styles.widthHint}>仅影响 Markdown 文档，HTML 与 EPUB 不受影响</span>
                  </div>
                  <FontStatus count={systemFonts?.length ?? null} error={fontsError} />
                  <p className={styles.previewCard} style={{ fontFamily: previewDocFamily, fontSize: `${previewDocSize}px` }}>
                    The quick brown fox jumps over the lazy dog. 中英混排预览：Markdown 与 EPUB 文档正文会使用这组字体和字号。
                  </p>
                </>
              )}

              {section === "results" && (
                <>
                  <SectionHeader title="阅读助手" hint="新增或恢复的结果块如何显示。" />
                  <SwitchRow
                    checked={draft.expandResults}
                    onChange={(on) => setDraft((d) => ({ ...d, expandResults: on }))}
                    title="内容块默认展开"
                    hint="关闭时，打开文档后各结果块默认折叠，点击箭头展开。"
                  />
                  <div className={styles.formGrid}>
                    <SelectField
                      label="正文字体"
                      value={draft.resultFont || FOLLOW_APP}
                      options={fontSelectOptions}
                      onValueChange={(v) => setDraft((d) => ({ ...d, resultFont: v === FOLLOW_APP ? "" : v }))}
                    />
                    <SelectField
                      label="回退字体（如中文）"
                      value={draft.resultFontFallback || NO_FALLBACK}
                      options={fallbackSelectOptions}
                      onValueChange={(v) => setDraft((d) => ({ ...d, resultFontFallback: v === NO_FALLBACK ? "" : v }))}
                    />
                    <NumberStepper
                      label="字号（px）"
                      value={draft.resultFontSize}
                      min={MIN_RESULT_FONT_SIZE}
                      max={MAX_RESULT_FONT_SIZE}
                      onChange={(n) => setDraft((d) => ({ ...d, resultFontSize: n }))}
                    />
                    <SelectField
                      label="代码高亮主题"
                      value={draft.codeTheme}
                      options={CODE_THEMES.map((t) => ({ value: t.value, label: t.label }))}
                      onValueChange={(codeTheme) => setDraft((d) => ({ ...d, codeTheme }))}
                    />
                  </div>
                  <FontStatus count={systemFonts?.length ?? null} error={fontsError} />
                  <p className={styles.previewCard} style={{ fontFamily: previewFamily, fontSize: `${previewSize}px` }}>
                    The quick brown fox jumps over the lazy dog. 中英混排预览：阅读助手的结果块会使用这组字体和字号。
                  </p>
                </>
              )}
            </div>
          </div>

          <footer className={styles.settingsFooter}>
            {error ? (
              <span className={styles.statusError}>{error}</span>
            ) : dirty ? (
              <span className={styles.statusDirty}>
                <span className={styles.statusDot} aria-hidden="true" />
                有未保存的更改
              </span>
            ) : (
              <span className={styles.statusSaved}>所有更改已保存</span>
            )}
            <span className={styles.footerActions}>
              <Button variant="ghost" onClick={onClose}>
                取消
              </Button>
              <Button onClick={save} disabled={!dirty || cannotSave}>
                保存
              </Button>
            </span>
          </footer>
        </div>
      </DialogContent>
    </Dialog>
  );
}

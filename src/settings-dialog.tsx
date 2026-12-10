import { useEffect, useState, type CSSProperties } from "react";
import { Button } from "@/registry/components/button/button";
import { Input } from "@/registry/components/input/input";
import type { Config, Provider } from "@/mygo";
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

const systemProxy = (): Config["proxy"] => ({ mode: "system", url: "", bypass: "" });

const emptyLogoscode = (): Config["logoscode"] => ({ command: "", model: "", extraArgs: "" });

const emptyDraft = (): Config => ({
  engine: "provider",
  logoscode: emptyLogoscode(),
  providers: [],
  activeIndex: 0,
  proxy: systemProxy(),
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
});

/** The code highlight themes an answer's code blocks may wear. */
const codeThemes = [
  { value: "soft", label: "静雅" },
  { value: "okaidia", label: "明快" },
  { value: "github", label: "素朴" },
] as const;

/** The settings modal: the answer engine (providers or logoscode), the
 *  providers themselves, and the page proxy. */
export function SettingsDialog({ open, config, onClose, onSave }: Props) {
  const [draft, setDraft] = useState<Config>(emptyDraft);
  const [error, setError] = useState("");
  /** The installed families; null while the system list is being read. */
  const [systemFonts, setSystemFonts] = useState<string[] | null>(null);
  const [fontsError, setFontsError] = useState("");

  useEffect(() => {
    if (!open || !config) return;
    setDraft({
      ...config,
      engine: config.engine === "logoscode" ? "logoscode" : "provider",
      providers: config.providers.map((p) => ({ ...p, protocol: protocolInfo(p.protocol).value })),
      logoscode: { ...emptyLogoscode(), ...config.logoscode },
      proxy: config.proxy ?? systemProxy(),
      modelProxy: config.modelProxy === "off" ? "off" : "on",
      expandResults: config.expandResults === true,
      resultFont: config.resultFont ?? "",
      resultFontFallback: config.resultFontFallback ?? "",
      resultFontSize: clampResultFontSize(config.resultFontSize),
      docFont: config.docFont ?? "",
      docFontFallback: config.docFontFallback ?? "",
      docFontSize: clampDocFontSize(config.docFontSize),
      docWidth: clampDocWidth(config.docWidth),
      codeTheme: codeThemes.some((t) => t.value === config.codeTheme) ? config.codeTheme : "soft",
      theme: normalizeTheme(config.theme),
      markStyle: normalizeMarkStyle(config.markStyle),
      markColor: normalizeMarkColor(config.markColor),
    });
    setError("");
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

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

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
  const fontOptions = [...fontNames].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));

  const setProvider = (i: number, patch: Partial<Provider>) => {
    setDraft((d) => ({
      ...d,
      providers: d.providers.map((p, j) => (j === i ? { ...p, ...patch } : p)),
    }));
  };

  const save = () => {
    const proxy = {
      mode: ["system", "none", "manual"].includes(draft.proxy.mode) ? draft.proxy.mode : "system",
      url: draft.proxy.url.trim(),
      bypass: draft.proxy.bypass.trim(),
    };
    if (proxy.mode === "manual") {
      let ok = false;
      try {
        const u = new URL(proxy.url);
        ok = /^(https?|socks5h?):$/.test(u.protocol) && !!u.hostname;
      } catch {
        ok = false;
      }
      if (!ok) {
        setError("代理地址无效，请填写如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080");
        return;
      }
    }
    const providers = draft.providers.filter((p) => p.baseUrl.trim() && p.model.trim());
    const engine = draft.engine === "logoscode" ? "logoscode" : "provider";
    if (engine === "provider" && providers.length === 0) {
      setError("请至少配置一个模型服务商，或切换到 logoscode");
      return;
    }
    const cfg: Config = {
      ...draft,
      engine,
      logoscode: {
        command: draft.logoscode.command.trim(),
        model: draft.logoscode.model.trim(),
        extraArgs: draft.logoscode.extraArgs.trim(),
      },
      proxy,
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
    };
    if (providers.length > 0 && cfg.activeIndex >= providers.length) cfg.activeIndex = 0;
    onSave(cfg);
    onClose();
  };

  return (
    <div className={styles.modalBackdrop} onMouseDown={onClose}>
      <div className={styles.modal} onMouseDown={(e) => e.stopPropagation()}>
        <header className={styles.modalHeader}>
          <h2>设置</h2>
          <button className={styles.cardRemove} onClick={onClose} title="关闭">
            ×
          </button>
        </header>

        <section className={styles.proxySection}>
          <div className={styles.proxyHead}>
            <h3 className={styles.proxyTitle}>主题</h3>
            <p className={styles.proxyHint}>应用与 Markdown / EPUB 文档的外观；跟随系统保留原有的亮色与暗色</p>
          </div>
          <div className={styles.themeGrid}>
            {THEME_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                className={styles.themeCard + (draft.theme === option.id ? " " + styles.themeCardActive : "")}
                aria-pressed={draft.theme === option.id}
                onClick={() => setDraft((d) => ({ ...d, theme: option.id }))}
              >
                <span
                  className={styles.themePreview}
                  style={{ background: option.swatch.bg }}
                  aria-hidden="true"
                >
                  <span className={styles.themePreviewMark} style={{ background: option.swatch.accent }} />
                  <span className={styles.themePreviewMark} style={{ background: option.swatch.fg }} />
                </span>
                <span className={styles.themeName}>{option.label}</span>
                <span className={styles.themeHint}>{option.hint}</span>
              </button>
            ))}
          </div>
        </section>

        <section className={styles.proxySection}>
          <div className={styles.proxyHead}>
            <h3 className={styles.proxyTitle}>划选标记</h3>
            <p className={styles.proxyHint}>翻译或提问时，原文中选中的文字如何标出；颜色可跟随主题，也可自行选择</p>
          </div>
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
            <span className={styles.proxyModeLabel}>标记颜色</span>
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
        </section>

        <section className={styles.proxySection}>
          <div className={styles.proxyHead}>
            <h3 className={styles.proxyTitle}>翻译与问答方式</h3>
            <p className={styles.proxyHint}>二选一，切换后立即生效。</p>
          </div>
          <div className={styles.engineOptions}>
            <label
              className={
                styles.engineOption + (draft.engine !== "logoscode" ? " " + styles.engineOptionActive : "")
              }
            >
              <input
                type="radio"
                name="answer-engine"
                checked={draft.engine !== "logoscode"}
                onChange={() => setDraft((d) => ({ ...d, engine: "provider" }))}
              />
              <span className={styles.engineOptionText}>
                <span className={styles.engineOptionTitle}>模型服务提供商</span>
                <span className={styles.engineOptionHint}>调用下方选中的服务商 API</span>
              </span>
            </label>
            <label
              className={
                styles.engineOption + (draft.engine === "logoscode" ? " " + styles.engineOptionActive : "")
              }
            >
              <input
                type="radio"
                name="answer-engine"
                checked={draft.engine === "logoscode"}
                onChange={() => setDraft((d) => ({ ...d, engine: "logoscode" }))}
              />
              <span className={styles.engineOptionText}>
                <span className={styles.engineOptionTitle}>logoscode</span>
                <span className={styles.engineOptionHint}>调用本机的 logoscode run</span>
              </span>
            </label>
          </div>
          {draft.engine === "logoscode" && (
            <div className={styles.proxyGrid}>
              <Input
                label="可执行文件路径"
                value={draft.logoscode.command}
                placeholder="留空自动查找 logoscode（PATH / ~/.local/bin）"
                onChange={(e) => setDraft((d) => ({ ...d, logoscode: { ...d.logoscode, command: e.target.value } }))}
              />
              <Input
                label="Model（可选）"
                value={draft.logoscode.model}
                placeholder="provider/model，留空使用 logoscode 当前模型"
                onChange={(e) => setDraft((d) => ({ ...d, logoscode: { ...d.logoscode, model: e.target.value } }))}
              />
              <Input
                label="额外参数（可选）"
                value={draft.logoscode.extraArgs}
                placeholder="如 --attach http://localhost:4096，追加到 logoscode run 之后"
                onChange={(e) => setDraft((d) => ({ ...d, logoscode: { ...d.logoscode, extraArgs: e.target.value } }))}
              />
            </div>
          )}
        </section>

        {draft.engine !== "logoscode" && (
          <section className={styles.providerSection}>
            <div className={styles.proxyHead}>
              <h3 className={styles.proxyTitle}>模型服务商</h3>
              <div className={styles.proxyHeadActions}>
                <p className={styles.proxyHint}>选中一个作为当前服务商</p>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setDraft((d) => ({ ...d, providers: [...d.providers, emptyProvider()] }))}
                >
                  添加服务商
                </Button>
              </div>
            </div>
            <div className={styles.providerList}>
              {draft.providers.map((p, i) => (
                <div
                  key={i}
                  className={styles.providerItem + (i === draft.activeIndex ? " " + styles.providerActive : "")}
                  onClick={() => setDraft((d) => ({ ...d, activeIndex: i }))}
                >
                  <div className={styles.providerHead}>
                    <label className={styles.providerPick}>
                      <input type="radio" name="active-provider" checked={i === draft.activeIndex} readOnly />
                      当前服务商
                    </label>
                    <span className={styles.providerActions}>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={(e) => {
                          e.stopPropagation();
                          setDraft((d) => ({
                            ...d,
                            providers: d.providers.filter((_, j) => j !== i),
                            activeIndex: Math.max(0, d.activeIndex === i ? 0 : d.activeIndex > i ? d.activeIndex - 1 : d.activeIndex),
                          }));
                        }}
                      >
                        删除
                      </Button>
                    </span>
                  </div>
                  <div className={styles.providerGrid}>
                    <Input label="名称" value={p.name} placeholder="如 Anthropic / Grok / Kimi" onChange={(e) => setProvider(i, { name: e.target.value })} />
                    <label className={styles.proxyMode}>
                      <span className={styles.proxyModeLabel}>接口格式</span>
                      <select
                        className={styles.proxySelect}
                        value={protocolInfo(p.protocol).value}
                        onChange={(e) => {
                          const protocol = e.target.value;
                          const patch: Partial<Provider> = { protocol };
                          // Carry the base URL over to the new protocol when
                          // it still holds another protocol's default, so the
                          // switch cannot leave a stale address behind.
                          if (!p.baseUrl.trim() || PROTOCOLS.some((o) => o.baseUrl === p.baseUrl.trim())) {
                            patch.baseUrl = protocolInfo(protocol).baseUrl;
                          }
                          setProvider(i, patch);
                        }}
                      >
                        {PROTOCOLS.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <Input label="Base URL" value={p.baseUrl} placeholder={protocolInfo(p.protocol).baseUrl} onChange={(e) => setProvider(i, { baseUrl: e.target.value })} />
                    <Input label="API Token" value={p.token} type="password" placeholder={protocolInfo(p.protocol).token} onChange={(e) => setProvider(i, { token: e.target.value })} />
                    <Input label="Model" value={p.model} placeholder={protocolInfo(p.protocol).model} onChange={(e) => setProvider(i, { model: e.target.value })} />
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        <section className={styles.proxySection}>
          <div className={styles.proxyHead}>
            <h3 className={styles.proxyTitle}>文档阅读</h3>
            <p className={styles.proxyHint}>Markdown 与 EPUB 文档正文使用的字体和字号，HTML / PDF 文档不受影响</p>
          </div>
          <div className={styles.docFontGrid}>
            <label className={styles.proxyMode}>
              <span className={styles.proxyModeLabel}>正文字体</span>
              <select
                className={styles.proxySelect}
                value={draft.docFont}
                onChange={(e) => setDraft((d) => ({ ...d, docFont: e.target.value }))}
              >
                <option value="">跟随应用默认</option>
                {fontOptions.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className={styles.proxyMode}>
              <span className={styles.proxyModeLabel}>回退字体（如中文）</span>
              <select
                className={styles.proxySelect}
                value={draft.docFontFallback}
                onChange={(e) => setDraft((d) => ({ ...d, docFontFallback: e.target.value }))}
              >
                <option value="">不设置回退字体</option>
                {fontOptions.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className={styles.proxyMode}>
              <span className={styles.proxyModeLabel}>字号（px）</span>
              <input
                className={styles.fontSizeInput}
                type="number"
                min={MIN_DOC_FONT_SIZE}
                max={MAX_DOC_FONT_SIZE}
                step={1}
                value={draft.docFontSize}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, docFontSize: e.target.value === "" ? 0 : Number(e.target.value) }))
                }
              />
            </label>
          </div>
          <div className={styles.docWidthRow}>
            <span className={styles.proxyModeLabel}>正文宽度</span>
            <span className={styles.docWidthValue}>{clampDocWidth(draft.docWidth)}px</span>
            <input
              className={styles.docWidthRange}
              type="range"
              min={MIN_DOC_WIDTH}
              max={MAX_DOC_WIDTH}
              step={10}
              value={clampDocWidth(draft.docWidth)}
              onChange={(e) => setDraft((d) => ({ ...d, docWidth: Number(e.target.value) }))}
            />
            <span className={styles.docWidthHint}>仅影响 Markdown 文档，HTML 与 EPUB 不受影响</span>
          </div>
          <p className={styles.fontPreview} style={{ fontFamily: previewDocFamily, fontSize: `${previewDocSize}px` }}>
            The quick brown fox jumps over the lazy dog. 中英混排预览：Markdown 与 EPUB 文档正文会使用这组字体和字号。
          </p>
        </section>

        <section className={styles.proxySection}>
          <div className={styles.proxyHead}>
            <h3 className={styles.proxyTitle}>阅读助手</h3>
            <p className={styles.proxyHint}>新增或恢复的结果块如何显示</p>
          </div>
          <label className={styles.toggleRow}>
            <input
              type="checkbox"
              checked={draft.expandResults}
              onChange={(e) => setDraft((d) => ({ ...d, expandResults: e.target.checked }))}
            />
            <span className={styles.toggleText}>
              <span className={styles.engineOptionTitle}>内容块默认展开</span>
              <span className={styles.engineOptionHint}>关闭时，打开文档后各结果块默认折叠，点击箭头展开</span>
            </span>
          </label>
          <div className={styles.resultTypeGrid}>
            <label className={styles.proxyMode}>
              <span className={styles.proxyModeLabel}>正文字体</span>
              <select
                className={styles.proxySelect}
                value={draft.resultFont}
                onChange={(e) => setDraft((d) => ({ ...d, resultFont: e.target.value }))}
              >
                <option value="">跟随应用默认</option>
                {fontOptions.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className={styles.proxyMode}>
              <span className={styles.proxyModeLabel}>回退字体（如中文）</span>
              <select
                className={styles.proxySelect}
                value={draft.resultFontFallback}
                onChange={(e) => setDraft((d) => ({ ...d, resultFontFallback: e.target.value }))}
              >
                <option value="">不设置回退字体</option>
                {fontOptions.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className={styles.proxyMode}>
              <span className={styles.proxyModeLabel}>字号（px）</span>
              <input
                className={styles.fontSizeInput}
                type="number"
                min={MIN_RESULT_FONT_SIZE}
                max={MAX_RESULT_FONT_SIZE}
                step={1}
                value={draft.resultFontSize}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, resultFontSize: e.target.value === "" ? 0 : Number(e.target.value) }))
                }
              />
            </label>
            <label className={styles.proxyMode}>
              <span className={styles.proxyModeLabel}>代码高亮主题</span>
              <select
                className={styles.proxySelect}
                value={draft.codeTheme}
                onChange={(e) => setDraft((d) => ({ ...d, codeTheme: e.target.value }))}
              >
                {codeThemes.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {fontsError ? (
            <p className={styles.proxyError}>{fontsError}</p>
          ) : (
            <p className={styles.proxyHint + " " + styles.fontStatus}>
              {systemFonts === null ? "正在读取系统字体…" : `共 ${systemFonts.length} 个系统字体可选`}
            </p>
          )}
          <p
            className={styles.fontPreview}
            style={{ fontFamily: previewFamily, fontSize: `${previewSize}px` }}
          >
            The quick brown fox jumps over the lazy dog. 中英混排预览：阅读助手的结果块会使用这组字体和字号。
          </p>
        </section>

        <section className={styles.proxySection}>
          <div className={styles.proxyHead}>
            <h3 className={styles.proxyTitle}>网络代理</h3>
            <p className={styles.proxyHint}>网页抓取走这里配置的代理；模型请求是否同样走它，由下方的「模型代理」决定。需要 JS 渲染的页面在 macOS 14 及以上同样生效。</p>
          </div>
          <div className={styles.proxyGrid}>
            <label className={styles.proxyMode}>
              <span className={styles.proxyModeLabel}>模式</span>
              <select
                className={styles.proxySelect}
                value={draft.proxy.mode}
                onChange={(e) => setDraft((d) => ({ ...d, proxy: { ...d.proxy, mode: e.target.value } }))}
              >
                <option value="system">跟随系统</option>
                <option value="none">不使用代理</option>
                <option value="manual">手动配置</option>
              </select>
            </label>
            {draft.proxy.mode === "manual" && (
              <>
                <Input
                  label="代理地址"
                  value={draft.proxy.url}
                  placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:1080"
                  onChange={(e) => setDraft((d) => ({ ...d, proxy: { ...d.proxy, url: e.target.value } }))}
                />
                <Input
                  label="跳过代理的域名"
                  value={draft.proxy.bypass}
                  placeholder="example.com, *.internal（可选）"
                  onChange={(e) => setDraft((d) => ({ ...d, proxy: { ...d.proxy, bypass: e.target.value } }))}
                />
              </>
            )}
          </div>
          <label className={styles.toggleRow}>
            <input
              type="checkbox"
              checked={draft.modelProxy !== "off"}
              onChange={(e) => setDraft((d) => ({ ...d, modelProxy: e.target.checked ? "on" : "off" }))}
            />
            <span className={styles.toggleText}>
              <span className={styles.engineOptionTitle}>模型代理</span>
              <span className={styles.engineOptionHint}>翻译与问答的模型请求也使用上面的代理配置；关闭后模型请求直连，不经过任何代理（logoscode 引擎不适用）</span>
            </span>
          </label>
          {error && <p className={styles.proxyError}>{error}</p>}
        </section>

        <footer className={styles.modalFooter}>
          <span className={styles.modalFooterRight}>
            <Button variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button
              onClick={save}
              disabled={draft.engine !== "logoscode" && draft.providers.length === 0}
            >
              保存
            </Button>
          </span>
        </footer>
      </div>
    </div>
  );
}

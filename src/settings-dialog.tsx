import { useEffect, useState } from "react";
import { Button } from "@/registry/components/button/button";
import { Input } from "@/registry/components/input/input";
import type { Config, Provider } from "@/mygo";
import styles from "./app.module.css";

interface Props {
  open: boolean;
  config: Config | null;
  onClose: () => void;
  onSave: (cfg: Config) => void;
}

const emptyProvider = (): Provider => ({ name: "", baseUrl: "https://api.anthropic.com", token: "", model: "" });

const systemProxy = (): Config["proxy"] => ({ mode: "system", url: "", bypass: "" });

const emptyLogoscode = (): Config["logoscode"] => ({ command: "", model: "" });

const emptyDraft = (): Config => ({
  engine: "provider",
  logoscode: emptyLogoscode(),
  providers: [],
  activeIndex: 0,
  proxy: systemProxy(),
});

/** The settings modal: the answer engine (providers or logoscode), the
 *  providers themselves, and the page proxy. */
export function SettingsDialog({ open, config, onClose, onSave }: Props) {
  const [draft, setDraft] = useState<Config>(emptyDraft);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open || !config) return;
    setDraft({
      ...config,
      engine: config.engine === "logoscode" ? "logoscode" : "provider",
      logoscode: config.logoscode ?? emptyLogoscode(),
      proxy: config.proxy ?? systemProxy(),
    });
    setError("");
  }, [open, config]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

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
      },
      proxy,
      providers,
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
            </div>
          )}
        </section>

        <section className={styles.proxySection}>
          <div className={styles.proxyHead}>
            <h3 className={styles.proxyTitle}>网页代理</h3>
            <p className={styles.proxyHint}>仅影响网页抓取，不影响模型请求。需要 JS 渲染的页面在 macOS 14 及以上同样生效。</p>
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
          {error && <p className={styles.proxyError}>{error}</p>}
        </section>

        {draft.engine !== "logoscode" && (
          <>
            <div className={styles.proxyHead}>
              <h3 className={styles.proxyTitle}>模型服务商</h3>
              <p className={styles.proxyHint}>选中一个作为当前服务商</p>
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
                    <Input label="名称" value={p.name} placeholder="如 Anthropic / Kimi / GLM" onChange={(e) => setProvider(i, { name: e.target.value })} />
                    <Input label="Base URL" value={p.baseUrl} placeholder="https://api.anthropic.com" onChange={(e) => setProvider(i, { baseUrl: e.target.value })} />
                    <Input label="API Token" value={p.token} type="password" placeholder="sk-…" onChange={(e) => setProvider(i, { token: e.target.value })} />
                    <Input label="Model" value={p.model} placeholder="claude-sonnet-4-5" onChange={(e) => setProvider(i, { model: e.target.value })} />
                  </div>
                </div>
              ))}
            </div>
          </>
        )}

        <footer className={styles.modalFooter}>
          {draft.engine !== "logoscode" && (
            <Button
              variant="secondary"
              onClick={() => setDraft((d) => ({ ...d, providers: [...d.providers, emptyProvider()] }))}
            >
              添加服务商
            </Button>
          )}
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

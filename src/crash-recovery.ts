/**
 * The last resort for a blank page. React removes its whole tree when an
 * error escapes every boundary, which leaves an empty #root — the white
 * window with only the native title bar left. This module watches for
 * uncaught errors and, when the tree is gone, puts a panel with a reload
 * button into the document itself, independent of React.
 */

const PANEL_ID = "lp-crash-panel";

/** showPanel replaces the empty page with something the reader can act on. */
function showPanel(detail: string): void {
  if (document.getElementById(PANEL_ID)) return;
  const panel = document.createElement("div");
  panel.id = PANEL_ID;
  panel.setAttribute("role", "alert");
  panel.style.cssText = [
    "position:fixed",
    "inset:0",
    "z-index:2147483647",
    "box-sizing:border-box",
    "display:flex",
    "flex-direction:column",
    "align-items:center",
    "justify-content:center",
    "gap:10px",
    "padding:32px",
    "text-align:center",
    "background:var(--background, #f6f7f9)",
    "color:var(--foreground, #24211c)",
    "font:14px/1.7 -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif",
  ].join(";");

  const title = document.createElement("p");
  title.textContent = "界面出现异常";
  title.style.cssText = "margin:0;font-size:16px;font-weight:600";

  const text = document.createElement("p");
  text.textContent = "文档与结果已经保存，重新加载即可继续阅读。";
  text.style.cssText = "margin:0;max-width:420px;color:var(--text-secondary, #5f5a52)";

  const reason = document.createElement("pre");
  reason.textContent = detail.slice(0, 600);
  reason.style.cssText = [
    "margin:0",
    "max-width:min(560px, 90vw)",
    "max-height:32vh",
    "overflow:auto",
    "padding:8px 12px",
    "border-radius:8px",
    "background:var(--surface-muted, #eee)",
    "color:var(--text-muted, #666)",
    "font-size:11px",
    "text-align:left",
    "white-space:pre-wrap",
    "word-break:break-word",
  ].join(";");

  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "重新加载";
  button.style.cssText = [
    "margin-top:6px",
    "padding:7px 18px",
    "border:0",
    "border-radius:8px",
    "background:var(--accent, #8b7cf8)",
    "color:#fff",
    "font:inherit",
    "cursor:pointer",
  ].join(";");
  button.addEventListener("click", () => location.reload());

  panel.append(title, text);
  if (detail) panel.append(reason);
  panel.append(button);
  document.body.appendChild(panel);
}

/** A crash leaves an empty React root; anything else keeps its UI and is
 *  only logged. */
function reactTreeGone(): boolean {
  const root = document.getElementById("root");
  return !root || root.childElementCount === 0;
}

/** installCrashRecovery wires the page-level error handlers once, before the
 *  app mounts. */
export function installCrashRecovery(): void {
  const report = (detail: string) => {
    console.error("[lamplight] 页面异常:", detail);
    // React clears the root when an error escapes it; let the current task
    // finish so the check sees the final tree.
    window.setTimeout(() => {
      if (reactTreeGone()) showPanel(detail);
    }, 0);
  };

  window.addEventListener("error", (event) => {
    const err = (event as ErrorEvent).error;
    if (!err) return; // a resource failed to load, not a crash
    report(err instanceof Error ? err.stack || err.message : String(err));
  });

  window.addEventListener("unhandledrejection", (event) => {
    // An unhandled rejection does not unmount React; it would hide a real
    // failure in the console of a released app, so it is logged here.
    console.error("[lamplight] 未处理的 Promise 拒绝:", event.reason);
  });
}

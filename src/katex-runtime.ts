/**
 * KaTeX is loaded on first use. Formulas are common enough to keep the
 * renderer ready after that, but most starts never touch one, and the
 * library plus its stylesheet are a large part of the old startup bundle.
 * Both entry points below are synchronous once `loadKatex` has resolved, so
 * the code that renders a whole document or answer does not become async
 * beyond the initial load.
 */
type Katex = typeof import("katex").default;

let katex: Katex | null = null;
let cssText = "";
let loading: Promise<void> | null = null;
let appStyle: HTMLStyleElement | null = null;

/** ensureAppStyle injects the stylesheet into the app's own document once.
 *  Reusing the inline text avoids shipping a second copy of the CSS asset;
 *  a sanitized page gets its own copy through mathStyle. */
function ensureAppStyle(css: string): void {
  if (appStyle?.isConnected) return;
  const style = document.createElement("style");
  style.id = "lp-katex-style";
  style.textContent = css;
  document.head.appendChild(style);
  appStyle = style;
}

/** loadedKatex returns the renderer once the runtime is ready, else null. */
export function loadedKatex(): Katex | null {
  return katex;
}

/** loadedKatexCss returns the stylesheet text, or "" before it is loaded. */
export function loadedKatexCss(): string {
  return cssText;
}

/** loadKatex loads the renderer and both stylesheets, sharing one request
 *  across callers. A failure clears the cache so a later attempt can retry. */
export function loadKatex(): Promise<void> {
  if (loading) return loading;
  const pending = (async () => {
    const [mod, css] = await Promise.all([import("katex"), import("@/katex-css")]);
    katex = mod.default;
    cssText = css.default;
    ensureAppStyle(cssText);
  })();
  loading = pending.catch((err: unknown) => {
    loading = null;
    throw err;
  });
  return loading;
}

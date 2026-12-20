/**
 * Cached rendering of Markdown documents. marked, the sanitizer and KaTeX
 * make drawing a large document the expensive part of opening it, so the
 * page the reader rendered is kept by the Docs service and reused while the
 * source is unchanged. A local document's asset server URL changes between
 * app runs, so a cached page has its <base> refreshed on the way out.
 */
import { isMyGo } from "mygo-runtime";
import { renderMarkdownDoc } from "@/markdown-doc";
import { Docs } from "@/mygo";

/** Bump when the rendering pipeline changes: pages cached by an older
 *  version are drawn again. */
const RENDER_VERSION = "14";

const inApp = isMyGo();

/** rebase points a cached page at the asset server it is served from now. */
function rebase(html: string, baseUrl: string): string {
  const escaped = baseUrl.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return html.replace(/<base href="[^"]*"/i, `<base href="${escaped}"`);
}

/** renderMarkdownDocCached renders the document, reusing the page kept for
 *  this address when its source hash and the rendering version still
 *  match. `hash` is the source hash the document loader computed; "" skips
 *  the cache. */
export async function renderMarkdownDocCached(
  address: string,
  source: string,
  hash: string,
  baseUrl: string,
): Promise<string> {
  if (inApp && hash) {
    try {
      const cached = await Docs.getCachedMarkdown(address, RENDER_VERSION, hash);
      if (cached) return rebase(cached, baseUrl);
    } catch (err) {
      console.warn("[lamplight] markdown cache read:", err);
    }
  }
  const html = await renderMarkdownDoc(source, baseUrl);
  if (inApp && hash) {
    void Docs.cacheMarkdown(address, RENDER_VERSION, hash, html).catch((err) =>
      console.warn("[lamplight] markdown cache write:", err),
    );
  }
  return html;
}

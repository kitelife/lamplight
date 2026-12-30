/**
 * Rules shared by both sanitizers: the page sanitizer (a fetched or local
 * document shown in the reader iframe) and the rich-text sanitizer (a model
 * answer rendered in a result card). Each keeps its own element allow-list,
 * since a page and an answer need different markup, but URL schemes, CSS
 * safety, event-handler and navigation-risky attributes are decided here so
 * the two never drift apart.
 */

/** Attributes that carry a URL and must pass the scheme check. */
export const URL_ATTRS = new Set([
  "href", "src", "xlink:href", "poster", "cite", "data", "longdesc", "usemap",
  "background", "manifest", "profile", "codebase",
]);

/** Attributes that can trigger navigation or nested documents. */
export const STRIP_ATTRS = new Set(["srcdoc", "action", "formaction", "ping", "nonce"]);

/** CSS that could run code. `behavior` must be a standalone property, so
 *  `scroll-behavior` and other hyphenated properties stay allowed. */
export const UNSAFE_CSS = /(?:javascript:|vbscript:|expression\s*\(|-moz-binding|(?:^|[\s;{])behavior\s*:)/i;

/** srcset values that smuggle script or an HTML document. */
export const UNSAFE_SRCSET = /(?:^|[\s,])(?:javascript|vbscript|data:text\/html):/i;

/** cleanUrl removes the whitespace browsers ignore inside a URL attribute. */
export function cleanUrl(value: string): string {
  return value.replace(/[\t\n\r]/g, "").trim();
}

/** isEventHandler reports the on* attributes that carry script. */
export function isEventHandler(name: string): boolean {
  return name.startsWith("on");
}

/** isSafeAttrName rejects event handlers and navigation-risky attributes. */
export function isSafeAttrName(name: string): boolean {
  return !isEventHandler(name) && !STRIP_ATTRS.has(name);
}

/** isSafeCss reports whether a style attribute or stylesheet may be kept. */
export function isSafeCss(css: string): boolean {
  return !UNSAFE_CSS.test(css);
}

/** isUnsafeSrcset reports whether a srcset carries an unsafe scheme. */
export function isUnsafeSrcset(value: string): boolean {
  return UNSAFE_SRCSET.test(value);
}

/** urlScheme returns the lower-cased scheme of a URL attribute, or null for
 *  a relative URL, a fragment or an empty value. */
export function urlScheme(value: string): string | null {
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(cleanUrl(value));
  return match?.[1]?.toLowerCase() ?? null;
}

/** isSafeDocumentUrl reports whether a URL in a sanitized page may stay:
 *  relative URLs, fragments, http(s), links' mailto/tel, and data:image/video/
 *  audio for media. Everything else is dropped. */
export function isSafeDocumentUrl(tag: string, name: string, value: string): boolean {
  const v = cleanUrl(value);
  if (!v || v.startsWith("#")) return true;
  const scheme = urlScheme(v);
  if (!scheme) return true;
  if (scheme === "http" || scheme === "https") return true;
  if ((tag === "a" || tag === "area") && (scheme === "mailto" || scheme === "tel")) return true;
  if (scheme === "data" && (name === "src" || name === "poster" || name === "xlink:href")) {
    return /^data:(?:image|video|audio)\//i.test(v);
  }
  return false;
}

/** isSafeRichLink reports whether a link in a result answer may stay. */
export function isSafeRichLink(value: string): boolean {
  const scheme = urlScheme(value);
  return scheme === "http" || scheme === "https" || scheme === "mailto";
}

/** isSafeRichImageSrc reports whether an image src in a result answer may
 *  stay: http(s), or an inline data:image. */
export function isSafeRichImageSrc(value: string): boolean {
  const v = cleanUrl(value);
  if (!/^(?:https?:|data:image\/)/i.test(v)) return false;
  const scheme = urlScheme(v);
  return scheme === "https" || scheme === "http" || scheme === "data";
}

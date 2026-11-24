/** Reader mode for web pages: find the page's main body and lay it out with
 *  the reader's own typography. The recognition follows the shape of
 *  Mozilla's Readability — paragraphs score their containers, and likely
 *  navigation, ads, comments and sidebars are left out — but it works on
 *  the sanitized page already in the frame, so the page's scripts, marks
 *  and link relay stay as they are. */

/** The typography a reader page wears. Colors and the font come from the
 *  app, so the mode follows the chosen theme and reading settings. */
export interface ReaderTheme {
  background: string;
  foreground: string;
  muted: string;
  border: string;
  accent: string;
  codeBackground: string;
  /** The body face, or "" for the reader's system stack. */
  fontFamily: string;
  fontSize: number;
  /** The widest the body column grows, in px. */
  width: number;
  colorScheme: "light" | "dark";
}

interface SavedStyle {
  el: HTMLElement;
  /** The sheet's disabled state, or null when the sheet was not ready and
   *  the element's media attribute was used instead. */
  disabled: boolean | null;
  media: string | null;
}

interface SavedPage {
  bodyHtml: string;
  bodyAttrs: [string, string][];
  styles: SavedStyle[];
  scrollX: number;
  scrollY: number;
}

/** What each frame's page looked like before reader mode replaced it. */
const savedPages = new WeakMap<Document, SavedPage>();

const NOISE_TAGS = [
  "script",
  "style",
  "link",
  "meta",
  "base",
  "title",
  "noscript",
  "template",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "nav",
  "aside",
  "footer",
  "form",
  "button",
  "input",
  "select",
  "textarea",
  "dialog",
];

const NOISE_ROLES = [
  "navigation",
  "banner",
  "complementary",
  "search",
  "menu",
  "menubar",
  "dialog",
  "alertdialog",
  "tablist",
];

/** A class or id naming a part of the page around its body, not the body:
 *  ads, comments, sharing, recommendation rails and the like. It removes an
 *  element only when the element is small or mostly links, so a long
 *  article that happens to carry such a word survives. */
const NOISE_HINT =
  /(?:^|[-_\s])(?:ad|ads|advert|advertisement|sponsor|promo|share|sharing|social|comment|comments|related|recommend|newsletter|subscribe|cookie|consent|popup|modal|sidebar|nav|navbar|breadcrumb|pagination|pager|toolbar|footer|masthead|banner|widget)(?:[-_\s]|$)/i;

/** Hints that an element holds the body. */
const CONTENT_HINT =
  /(?:^|[-_\s])(?:article|body|content|entry|hentry|main|page|post|story|blog|prose|markdown|read)(?:[-_\s]|$)/i;

const PARAGRAPH_SELECTOR = "p, pre, td, th, blockquote, li";
const CANDIDATE_SELECTOR = "article, main, [role='main'], [itemprop='articleBody'], div, section, td, pre";

/** Lazy-loading attributes sites use for the real image. */
const LAZY_SRC = ["data-src", "data-original", "data-lazy-src", "data-actualsrc", "data-echo", "data-url"];

function normalizedText(el: Element): string {
  return (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

function textLength(el: Element): number {
  return normalizedText(el).length;
}

function hintOf(el: Element): string {
  return `${el.getAttribute("class") ?? ""} ${el.getAttribute("id") ?? ""}`;
}

function linkDensity(el: Element): number {
  const total = textLength(el);
  if (total === 0) return 0;
  let links = 0;
  for (const a of el.querySelectorAll("a")) links += textLength(a);
  return Math.min(1, links / total);
}

/** remove drops the nodes no reader shows, and the roles that stand around
 *  the body. It runs before scoring, so the noise cannot win the page. */
function removeNoise(root: Element): void {
  root.querySelectorAll(NOISE_TAGS.join(",")).forEach((el) => el.remove());
  const roleSelector = NOISE_ROLES.map((r) => `[role="${r}"]`).join(",");
  if (roleSelector) root.querySelectorAll(roleSelector).forEach((el) => el.remove());
  root.querySelectorAll("[hidden], [aria-hidden='true']").forEach((el) => el.remove());
  for (const el of [...root.querySelectorAll("[class], [id]")]) {
    if (!NOISE_HINT.test(hintOf(el))) continue;
    // A long block is the article even if its container name is unhelpful;
    // a short or link-covered one is furniture.
    if (textLength(el) < 240 || linkDensity(el) > 0.4) el.remove();
  }
}

/** scoreText judges one block of prose. Commas and sentences mark writing;
 *  links mark a menu or a card grid. */
function scoreText(el: Element): number {
  const text = textLength(el);
  if (text < 20) return 0;
  const density = linkDensity(el);
  if (density > 0.6) return 0;
  const punctuation = (normalizedText(el).match(/[,，、。;；.!?！？]/g) ?? []).length;
  let score = text / 100 + Math.min(punctuation, 20);
  if (CONTENT_HINT.test(hintOf(el))) score += 12;
  if (NOISE_HINT.test(hintOf(el))) score -= 12;
  return Math.max(0, score * (1 - density));
}

/** bestContainer climbs out of a table so the extracted body is a valid
 *  subtree rather than a lone row or cell. */
function bestContainer(el: Element): Element {
  if (/^(TD|TH|TR|TBODY|THEAD|TFOOT|CAPTION)$/.test(el.tagName)) {
    return el.closest("table") ?? el;
  }
  return el;
}

/** largestText picks the block holding the most non-link words. It is the
 *  fallback for pages without paragraphs, where class names say nothing. */
function largestText(body: Element): Element {
  let best: Element = body;
  let bestSize = 0;
  for (const el of body.querySelectorAll(CANDIDATE_SELECTOR)) {
    if (el === body) continue;
    const len = textLength(el);
    if (len < 120) continue;
    const size = len * (1 - linkDensity(el));
    if (size > bestSize) {
      best = el;
      bestSize = size;
    }
  }
  return best;
}

/** findBody scores the page's containers the way Readability does: every
 *  block of prose adds to its parent and grandparent, so the element that
 *  holds the running text wins over the one that merely wraps the page. */
function findBody(body: Element): Element {
  const scores = new Map<Element, number>();
  const add = (el: Element, score: number) => {
    if (score <= 0 || el === body) return;
    scores.set(el, (scores.get(el) ?? 0) + score);
  };

  for (const el of body.querySelectorAll(PARAGRAPH_SELECTOR)) {
    const score = scoreText(el);
    if (score <= 0) continue;
    const parent = el.parentElement;
    if (parent) add(parent, score);
    const grand = parent?.parentElement;
    if (grand) add(grand, score / 2);
    // Deeply nested pages put the running text several wrappers down; a
    // long paragraph still lifts those wrappers a little.
    const great = grand?.parentElement;
    if (great && textLength(el) > 200) add(great, score / 4);
  }

  for (const el of body.querySelectorAll("article, main, [role='main'], [itemprop='articleBody']")) {
    add(el, 20 + scoreText(el));
  }

  // Pages that separate paragraphs with <br> rather than <p> have no
  // paragraph scores; their text-bearing containers still count.
  for (const el of body.querySelectorAll(CANDIDATE_SELECTOR)) {
    const len = textLength(el);
    if (len < 140) continue;
    const density = linkDensity(el);
    if (density > 0.5) continue;
    let score = Math.min(len / 100, 10) * (1 - density);
    if (CONTENT_HINT.test(hintOf(el))) score += 4;
    if (NOISE_HINT.test(hintOf(el))) score -= 8;
    add(el, score);
  }

  let best: Element | null = null;
  let bestScore = 0;
  for (const [el, score] of scores) {
    if (score > bestScore) {
      best = el;
      bestScore = score;
    }
  }
  return bestContainer(best ?? largestText(body));
}

function sharesHint(a: Element, b: Element): boolean {
  const classes = (el: Element) => new Set((el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean));
  const left = classes(a);
  for (const name of classes(b)) if (left.has(name)) return true;
  return false;
}

/** isContentSibling judges the neighbours of the winning container: a page
 *  often splits one article across several sibling boxes, which a reader
 *  must put back together. */
function isContentSibling(el: Element, best: Element, threshold: number): boolean {
  if (NOISE_HINT.test(hintOf(el))) return false;
  const tag = el.tagName.toLowerCase();
  const len = textLength(el);
  if (len === 0) return false;
  if (linkDensity(el) > 0.4) return false;
  if (/^(p|pre|blockquote|figure|table)$/.test(tag) && len >= 20) return true;
  if (sharesHint(el, best) && len >= 40) return true;
  return /^(div|section|article|main)$/.test(tag) && len >= threshold;
}

/** withSiblings joins the article's split parts into one container. */
function withSiblings(best: Element): Element {
  const parent = best.parentElement;
  if (!parent) return best;
  const threshold = Math.max(60, textLength(best) * 0.3);
  const members = new Set<Element>([best]);
  for (const child of [...parent.children]) {
    if (child !== best && isContentSibling(child, best, threshold)) members.add(child);
  }
  if (members.size === 1) return best;
  const wrapper = best.ownerDocument.createElement("div");
  for (const child of [...parent.children]) {
    if (members.has(child)) wrapper.appendChild(child.cloneNode(true));
  }
  return wrapper;
}

/** upgradeImages brings the real source of lazy images into src, so a
 *  reader that disabled the page's scripts still shows them. */
function upgradeImages(root: Element): void {
  for (const img of root.querySelectorAll("img")) {
    const src = img.getAttribute("src") ?? "";
    if (src && !/^data:/i.test(src) && !/(?:blank|transparent|spacer|pixel)\.(?:gif|png|svg)/i.test(src)) {
      continue;
    }
    for (const name of LAZY_SRC) {
      const lazy = img.getAttribute(name);
      if (lazy) {
        img.setAttribute("src", lazy);
        break;
      }
    }
    if (!img.getAttribute("src")) {
      const srcset = img.getAttribute("data-srcset") ?? img.getAttribute("srcset") ?? "";
      const first = srcset.split(",")[0]?.trim().split(/\s+/)[0];
      if (first) img.setAttribute("src", first);
    }
  }
}

/** tidyArticle removes what is left of the page around the prose and makes
 *  the body survive without the site's stylesheet. */
function tidyArticle(root: Element): void {
  removeNoise(root);
  upgradeImages(root);
  for (const img of [...root.querySelectorAll("img")]) {
    const src = img.getAttribute("src") ?? "";
    if (!src) {
      img.remove();
      continue;
    }
    if (/(?:pixel|tracking|spacer)[-_./]/i.test(src)) {
      img.remove();
      continue;
    }
    const width = Number(img.getAttribute("width"));
    const height = Number(img.getAttribute("height"));
    if (width > 0 && height > 0 && width <= 2 && height <= 2) img.remove();
  }
  for (const p of [...root.querySelectorAll("p")]) {
    if (normalizedText(p).length === 0 && !p.querySelector("img, video, audio, svg, canvas, table, pre, math")) {
      p.remove();
    }
  }
  // Wide tables scroll on their own rather than pushing the column aside.
  for (const table of [...root.querySelectorAll("table")]) {
    if (table.parentElement?.classList.contains("lp-reader-table")) continue;
    const wrap = root.ownerDocument.createElement("div");
    wrap.className = "lp-reader-table";
    table.parentNode?.insertBefore(wrap, table);
    wrap.appendChild(table);
  }
}

/** extractBody returns the page's main body as an article ready for the
 *  reader, or null when the page has no words or media to read. */
function extractBody(doc: Document): HTMLElement | null {
  const body = doc.body;
  if (!body) return null;
  const clone = body.cloneNode(true) as HTMLElement;
  removeNoise(clone);
  const found = withSiblings(findBody(clone));
  const article = doc.createElement("article");
  article.className = "lp-reader-content";
  if (found.tagName === "BODY") {
    // The fallback found no body inside the page: the page itself is it.
    for (const child of [...found.childNodes]) article.appendChild(doc.importNode(child, true));
  } else {
    article.appendChild(doc.importNode(found, true));
  }
  tidyArticle(article);
  if (textLength(article) < 40 && !article.querySelector("img, video, audio, svg, canvas, table, pre, math")) {
    return null;
  }
  // A page whose heading sits outside its body still gets a title.
  const title = (doc.title ?? "").replace(/\s+/g, " ").trim();
  if (title && !article.querySelector("h1, h2")) {
    const h1 = doc.createElement("h1");
    h1.className = "lp-reader-title";
    h1.textContent = title;
    article.prepend(h1);
  }
  return article;
}

/** disablePageStyles takes the site's stylesheets out while the reader is
 *  on, keeping the styles the sanitizer injected for marks and math, and
 *  returns what it changed so they come back exactly as they were. */
function disablePageStyles(doc: Document): SavedStyle[] {
  const saved: SavedStyle[] = [];
  for (const el of doc.querySelectorAll<HTMLElement>('style, link[rel~="stylesheet"]')) {
    if (el.id.startsWith("lp-")) continue;
    const sheet = (el as HTMLStyleElement).sheet;
    if (sheet) {
      saved.push({ el, disabled: sheet.disabled, media: null });
      sheet.disabled = true;
      continue;
    }
    saved.push({ el, disabled: null, media: el.getAttribute("media") });
    el.setAttribute("media", "not all");
  }
  return saved;
}

function restorePageStyles(saved: SavedStyle[]): void {
  for (const item of saved) {
    if (item.disabled === null) {
      if (item.media === null) item.el.removeAttribute("media");
      else item.el.setAttribute("media", item.media);
      continue;
    }
    const sheet = (item.el as HTMLStyleElement).sheet;
    if (sheet) sheet.disabled = item.disabled;
  }
}

const MONO = '"SF Mono", ui-monospace, Menlo, Consolas, "Liberation Mono", monospace';
const SYSTEM_SANS =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

/** readerCSS lays the article out as a reading column and gives the page's
 *  bare elements a quiet, readable look. */
export function readerCSS(theme: ReaderTheme): string {
  return `
:root[data-lp-reader="1"] {
  color-scheme: ${theme.colorScheme};
  background: ${theme.background} !important;
}
:root[data-lp-reader="1"] body {
  margin: 0 !important;
  padding: 0 !important;
  background: ${theme.background} !important;
  color: ${theme.foreground} !important;
}
.lp-reader-content {
  box-sizing: border-box;
  max-width: ${theme.width}px;
  margin: 0 auto;
  padding: 56px 28px 140px;
  font-family: ${theme.fontFamily || SYSTEM_SANS};
  font-size: ${theme.fontSize}px;
  line-height: 1.85;
  color: ${theme.foreground};
  overflow-wrap: break-word;
  word-break: break-word;
  -webkit-text-size-adjust: 100%;
}
.lp-reader-content > :first-child { margin-top: 0 !important; }
.lp-reader-content p,
.lp-reader-content ul,
.lp-reader-content ol,
.lp-reader-content dl,
.lp-reader-content blockquote,
.lp-reader-content pre,
.lp-reader-content figure,
.lp-reader-content details { margin: 0 0 1.1em; }
.lp-reader-content ul, .lp-reader-content ol { padding-left: 1.6em; }
.lp-reader-content li { margin: 0.3em 0; }
.lp-reader-content h1, .lp-reader-content h2, .lp-reader-content h3,
.lp-reader-content h4, .lp-reader-content h5, .lp-reader-content h6 {
  line-height: 1.35;
  font-weight: 650;
  color: ${theme.foreground};
  margin: 1.7em 0 0.65em;
}
.lp-reader-content h1 { font-size: 1.85em; letter-spacing: -0.01em; }
.lp-reader-content h2 { font-size: 1.45em; }
.lp-reader-content h3 { font-size: 1.22em; }
.lp-reader-content h4 { font-size: 1.08em; }
.lp-reader-content h5, .lp-reader-content h6 { font-size: 1em; }
.lp-reader-content a { color: ${theme.accent}; text-decoration: underline; text-underline-offset: 0.16em; }
.lp-reader-content a:hover { text-decoration-thickness: 2px; }
.lp-reader-content strong, .lp-reader-content b { font-weight: 650; }
.lp-reader-content img, .lp-reader-content video, .lp-reader-content svg,
.lp-reader-content canvas { max-width: 100% !important; height: auto !important; }
.lp-reader-content figure { margin-left: 0; margin-right: 0; }
.lp-reader-content figcaption { margin-top: 0.55em; font-size: 0.88em; color: ${theme.muted}; text-align: center; }
.lp-reader-content blockquote {
  margin-left: 0;
  padding: 0.15em 0 0.15em 1em;
  border-left: 3px solid ${theme.border};
  color: ${theme.muted};
}
.lp-reader-content hr { border: 0; border-top: 1px solid ${theme.border}; margin: 2.2em 0; }
.lp-reader-content code, .lp-reader-content kbd, .lp-reader-content samp {
  font-family: ${MONO};
  font-size: 0.92em;
  background: ${theme.codeBackground};
  border-radius: 3px;
  padding: 0.12em 0.35em;
}
.lp-reader-content pre {
  overflow-x: auto;
  padding: 1em 1.15em;
  background: ${theme.codeBackground};
  border-radius: 6px;
  line-height: 1.6;
}
.lp-reader-content pre code { background: none; padding: 0; font-size: 0.9em; }
.lp-reader-content table { width: 100%; border-collapse: collapse; font-size: 0.95em; }
.lp-reader-content th, .lp-reader-content td {
  border: 1px solid ${theme.border};
  padding: 0.45em 0.7em;
  text-align: left;
  vertical-align: top;
}
.lp-reader-content th { background: ${theme.codeBackground}; font-weight: 650; }
.lp-reader-table { overflow-x: auto; margin: 1.2em 0; }
.lp-reader-table table { margin: 0; width: max-content; min-width: 100%; }
.lp-reader-content .katex-display { overflow-x: auto; overflow-y: hidden; padding: 0.2em 0; }
.lp-reader-content ::selection { background: color-mix(in srgb, ${theme.accent} 24%, transparent); }
`;
}

function writeReaderStyle(doc: Document, theme: ReaderTheme): void {
  const head = doc.head;
  if (!head) return;
  let style = doc.getElementById("lp-reader-style");
  if (!style || style.tagName !== "STYLE") {
    style?.remove();
    style = doc.createElement("style");
    style.id = "lp-reader-style";
    head.appendChild(style);
  }
  style.textContent = readerCSS(theme);
}

/** enterReaderMode replaces the frame's body with the page's main article.
 *  Calling it again only updates the typography. It returns false when the
 *  page has nothing a reader can show. */
export function enterReaderMode(doc: Document, theme: ReaderTheme): boolean {
  if (savedPages.has(doc)) {
    writeReaderStyle(doc, theme);
    return true;
  }
  const article = extractBody(doc);
  if (!article || !doc.body) return false;
  const body = doc.body;
  const win = doc.defaultView;
  const page: SavedPage = {
    bodyHtml: body.innerHTML,
    bodyAttrs: [...body.attributes].map((attr) => [attr.name, attr.value]),
    styles: disablePageStyles(doc),
    scrollX: win?.scrollX ?? 0,
    scrollY: win?.scrollY ?? 0,
  };
  savedPages.set(doc, page);

  doc.documentElement.setAttribute("data-lp-reader", "1");
  // The page's body attributes belong to the site's layout; the reader's
  // own column replaces them. Direction and language stay.
  for (const name of ["style", "class", "hidden", "aria-hidden"]) body.removeAttribute(name);
  body.replaceChildren(article);
  writeReaderStyle(doc, theme);
  win?.scrollTo(0, 0);
  return true;
}

/** leaveReaderMode puts the original page back, exactly as it was. */
export function leaveReaderMode(doc: Document): void {
  const page = savedPages.get(doc);
  if (!page) return;
  savedPages.delete(doc);
  doc.documentElement.removeAttribute("data-lp-reader");
  doc.getElementById("lp-reader-style")?.remove();
  const body = doc.body;
  if (body) {
    body.innerHTML = page.bodyHtml;
    for (const name of body.getAttributeNames()) body.removeAttribute(name);
    for (const [name, value] of page.bodyAttrs) body.setAttribute(name, value);
  }
  restorePageStyles(page.styles);
  doc.defaultView?.scrollTo(page.scrollX, page.scrollY);
}

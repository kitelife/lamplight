/**
 * Cleaning of the spacing a model writes into its markup. Models separate
 * blocks with literal <br> lines and empty paragraphs; in a rendered page
 * those become — and copy as — extra blank lines. A break beside a block
 * element or at the edge of one adds nothing, so it goes; a break between
 * two pieces of inline content is a real line break and stays.
 */

/** The tags whose line already breaks the flow: a <br> beside one of them
 *  only adds an empty line. */
const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "dd", "details", "dialog", "div",
  "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2",
  "h3", "h4", "h5", "h6", "header", "hgroup", "hr", "li", "main", "nav", "ol",
  "p", "pre", "section", "summary", "table", "tbody", "td", "tfoot", "th",
  "thead", "tr", "ul",
]);

/** blank reports a string that shows nothing: whitespace, or the zero-width
 *  characters a model leaves behind. */
function blank(text: string): boolean {
  return !/[^\s\u200b\u200c\u200d\ufeff]/.test(text);
}

/** sibling returns the nearest sibling that is not whitespace or a comment. */
function sibling(node: Node, dir: "previous" | "next"): Node | null {
  let n = dir === "previous" ? node.previousSibling : node.nextSibling;
  while (
    n &&
    (n.nodeType === Node.COMMENT_NODE ||
      (n.nodeType === Node.TEXT_NODE && blank(n.nodeValue ?? "")))
  ) {
    n = dir === "previous" ? n.previousSibling : n.nextSibling;
  }
  return n;
}

/** inlineContent tells whether a node shows something beside a <br>: text,
 *  or an element that neither is a block nor another break. */
function inlineContent(node: Node | null): boolean {
  if (!node) return false;
  if (node.nodeType === Node.TEXT_NODE) return !blank(node.nodeValue ?? "");
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  if (tag === "br" || BLOCK_TAGS.has(tag)) return false;
  return (
    !blank(el.textContent ?? "") ||
    el.querySelector("img, video, audio, svg, canvas, input") !== null
  );
}

/** stripStrayBreaks removes the <br> a model writes for spacing: a break at
 *  the start or end of a block, a break beside a block element, and a run of
 *  breaks. A break between two pieces of inline content is a real line break
 *  and stays. */
export function stripStrayBreaks(root: ParentNode): void {
  for (const br of [...root.querySelectorAll("br")]) {
    if (
      !inlineContent(sibling(br, "previous")) ||
      !inlineContent(sibling(br, "next"))
    ) {
      br.remove();
    }
  }
}

/** dropEmptyBlocks removes the paragraphs and boxes left with no content
 *  (a <br> of spacing was all they held), which would otherwise still take
 *  a line of height. A caller may narrow the tags it is safe to drop: a
 *  fetched page's empty boxes may be layout, an answer's never are. */
export function dropEmptyBlocks(root: ParentNode, selector = "p, div"): void {
  const tags = new Set(selector.split(",").map((t) => t.trim().toUpperCase()));
  const empty = (el: Element): boolean =>
    tags.has(el.tagName) &&
    blank(el.textContent ?? "") &&
    el.querySelector("img, video, audio, svg, canvas, input, table, pre, hr") === null;
  let removed = true;
  while (removed) {
    removed = false;
    for (const el of [...root.querySelectorAll(selector)]) {
      if (!empty(el)) continue;
      el.remove();
      removed = true;
    }
  }
}

/** mergeAdjacentLists joins the pieces a stray break split a list into.
 *  Two lists of the same kind with nothing between them were one list; an
 *  ordered list that sets its own start keeps its numbering and stays. */
export function mergeAdjacentLists(root: ParentNode): void {
  for (const list of [...root.querySelectorAll("ul, ol")]) {
    const prev = sibling(list, "previous");
    if (!prev || prev.nodeType !== Node.ELEMENT_NODE) continue;
    const first = prev as Element;
    if (first.tagName !== list.tagName) continue;
    if (list.tagName === "OL" && list.hasAttribute("start")) continue;
    while (list.firstChild) first.appendChild(list.firstChild);
    list.remove();
  }
}

/** keepsSpace reports whether an element's white-space keeps runs as written. */
function keepsSpace(el: Element): boolean {
  const view = el.ownerDocument.defaultView;
  if (!view) return false;
  try {
    const ws = view.getComputedStyle(el).whiteSpace;
    return ws === "pre" || ws === "pre-wrap" || ws === "pre-line" || ws === "break-spaces";
  } catch {
    return false;
  }
}

/** inertSpace tells whether a text node is spacing that renders nothing: it
 *  sits at the edge of a block or between two blocks, where collapsing drops
 *  it. Wrapping such a node in a padded inline element — a mark — gives it a
 *  line box of its own, an empty line the page never had. */
export function inertSpace(node: Node): boolean {
  if (node.nodeType !== Node.TEXT_NODE || !blank(node.nodeValue ?? "")) return false;
  const el = (node as Text).parentElement;
  if (!el || keepsSpace(el)) return false;
  const edge = (n: Node | null): boolean =>
    !n ||
    (n.nodeType === Node.ELEMENT_NODE && BLOCK_TAGS.has((n as Element).tagName.toLowerCase()));
  return edge(sibling(node, "previous")) || edge(sibling(node, "next"));
}

/** cleanStraySpacing drops the spacing-only breaks and blocks of a tree, and
 *  joins the lists they split. */
export function cleanStraySpacing(root: ParentNode): void {
  stripStrayBreaks(root);
  dropEmptyBlocks(root);
  mergeAdjacentLists(root);
}

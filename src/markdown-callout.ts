/**
 * Obsidian callouts in a Markdown document. A callout is a blockquote whose
 * first line carries a marker instead of prose:
 *
 *     > [!warning] Mind the gap
 *     > Step over the platform edge.
 *
 * Obsidian draws that as a tinted card with a titled head; a reader without
 * the syntax sees a quote with the marker spelled out. The tokenizer below
 * claims the block before marked's own blockquote rule does, so the marker
 * never reaches the page and the lines under it are parsed as ordinary
 * Markdown — a callout is a container, not a new syntax for its contents.
 * The head is inline Markdown too, and a `+` or `-` after the marker makes
 * the callout open or closed (a <details>), as in Obsidian.
 */
import type { RendererExtension, Token, TokenizerExtension } from "marked";

/** The kinds a callout may name, with the title shown when the marker names
 *  none. The names are Obsidian's; a type outside this table is not a
 *  callout, and its block stays a plain quote. */
const CALLOUTS = new Map<string, string>([
  ["note", "Note"],
  ["abstract", "Abstract"],
  ["info", "Info"],
  ["todo", "Todo"],
  ["tip", "Tip"],
  ["success", "Success"],
  ["question", "Question"],
  ["warning", "Warning"],
  ["failure", "Failure"],
  ["danger", "Danger"],
  ["bug", "Bug"],
  ["example", "Example"],
  ["quote", "Quote"],
]);

/** The spellings Obsidian accepts for a kind, mapped to the canonical one. */
const ALIASES = new Map<string, string>([
  ["summary", "abstract"],
  ["tldr", "abstract"],
  ["hint", "tip"],
  ["important", "tip"],
  ["check", "success"],
  ["done", "success"],
  ["help", "question"],
  ["faq", "question"],
  ["caution", "warning"],
  ["attention", "warning"],
  ["fail", "failure"],
  ["missing", "failure"],
  ["error", "danger"],
  ["cite", "quote"],
]);

/** canonical returns the kind a marker names, or null when it names no kind
 *  the callout syntax knows. */
function canonical(name: string): string | null {
  const kind = name.toLowerCase();
  const resolved = ALIASES.get(kind) ?? kind;
  return CALLOUTS.has(resolved) ? resolved : null;
}

/** The marker of a callout's first line: `[!kind]`, an optional `+`/`-` fold
 *  and an optional title. The `>` blockquote prefix is not part of it; the
 *  tokenizer has already claimed the block. */
const MARKER = /^\[!([^\]\s]+)\]([+-]?)[ \t]*(.*)$/;

/** The blockquote prefix of one line, in the indentation CommonMark allows. */
const QUOTE_PREFIX = /^ {0,3}>[ \t]?/;

/** calloutExtension claims an Obsidian callout block and renders it as a
 *  card: a div, or a details when the marker asked for folding. */
export const calloutExtension: TokenizerExtension & RendererExtension = {
  name: "lpCallout",
  level: "block",

  tokenizer(src) {
    const firstEnd = src.indexOf("\n");
    const firstLine = firstEnd < 0 ? src : src.slice(0, firstEnd);
    if (!QUOTE_PREFIX.test(firstLine)) return;
    const marker = MARKER.exec(firstLine.replace(QUOTE_PREFIX, ""));
    const kind = marker ? canonical(marker[1] ?? "") : null;
    if (!marker || !kind) return;

    // The callout is the run of quoted lines that follows. A line without
    // the prefix ends it, as it would end any blockquote.
    let rawEnd = firstEnd < 0 ? src.length : firstEnd + 1;
    const content: string[] = [];
    while (rawEnd < src.length) {
      const nl = src.indexOf("\n", rawEnd);
      const lineEnd = nl < 0 ? src.length : nl;
      const line = src.slice(rawEnd, lineEnd);
      if (!QUOTE_PREFIX.test(line)) break;
      content.push(line.replace(QUOTE_PREFIX, ""));
      rawEnd = nl < 0 ? src.length : nl + 1;
    }

    const title = (marker[3] ?? "").trim();
    const titleTokens: Token[] = [];
    if (title) this.lexer.inline(title, titleTokens);
    return {
      type: "lpCallout",
      raw: src.slice(0, rawEnd),
      calloutType: kind,
      fold: marker[2],
      tokens: this.lexer.blockTokens(content.join("\n"), []),
      titleTokens,
    };
  },

  renderer(token) {
    const kind = String(token.calloutType);
    const title = token.titleTokens.length
      ? this.parser.parseInline(token.titleTokens)
      : CALLOUTS.get(kind) ?? kind;
    const body = this.parser.parse(token.tokens ?? []);
    if (token.fold) {
      const open = token.fold === "+" ? " open" : "";
      return `<details class="lpCallout" data-callout="${kind}"${open}>\n` +
        `<summary class="lpCalloutTitle">${title}</summary>\n` +
        `<div class="lpCalloutBody">${body}</div>\n` +
        `</details>\n`;
    }
    return `<div class="lpCallout" data-callout="${kind}">\n` +
      `<div class="lpCalloutTitle">${title}</div>\n` +
      `<div class="lpCalloutBody">${body}</div>\n` +
      `</div>\n`;
  },
};

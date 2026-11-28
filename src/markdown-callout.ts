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

/** The glyph each kind wears in its head. Lucide's 24×24 outline drawings
 *  (ISC), drawn with currentColor so the head's hue colors them. */
const ICONS: Record<string, string> = {
  note: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>',
  abstract: '<rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  todo: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="m16 9-5.5 5.5L8 12"/>',
  tip: '<path d="M12 3q1 4 4 6.5t3 5.5a1 1 0 0 1-14 0 5 5 0 0 1 1-3 1 1 0 0 0 5 0c0-2-1.5-3-1.5-5q0-2 2.5-4"/>',
  success: '<circle cx="12" cy="12" r="10"/><path d="m16 9-5.5 5.5L8 12"/>',
  question: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
  warning: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  failure: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
  danger: '<path d="M15.914 4a1.5 1.5 0 00-2.474-1.561l-9 9A1.5 1.5 0 005.5 14h4.002a.5.5 0 01.471.666L8.086 20a1.5 1.5 0 002.475 1.56l9-9A1.5 1.5 0 0018.5 10h-3.997a.5.5 0 01-.472-.667z"/>',
  bug: '<path d="M12 20v-9"/><path d="M14 7a4 4 0 0 1 4 4v3a6 6 0 0 1-12 0v-3a4 4 0 0 1 4-4z"/><path d="M14.12 3.88 16 2"/><path d="M21 21a4 4 0 0 0-3.81-4"/><path d="M21 5a4 4 0 0 1-3.55 3.97"/><path d="M22 13h-4"/><path d="M3 21a4 4 0 0 1 3.81-4"/><path d="M3 5a4 4 0 0 0 3.55 3.97"/><path d="M6 13H2"/><path d="m8 2 1.88 1.88"/><path d="M9 7.13V6a3 3 0 1 1 6 0v1.13"/>',
  example: '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/>',
  quote: '<path d="M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z"/><path d="M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z"/>',
};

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
    // The head is one flex row: the kind's icon, the title, and (when
    // foldable) the chevron. The title itself must stay a single inline
    // flow, or each inline node — text run, code span — becomes its own
    // flex item and the line is chopped into columns.
    const icon = `<svg class="lpCalloutIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[kind] ?? ""}</svg>`;
    const head = `${icon}<span class="lpCalloutTitleText">${title}</span>`;
    if (token.fold) {
      const open = token.fold === "+" ? " open" : "";
      return `<details class="lpCallout" data-callout="${kind}"${open}>\n` +
        `<summary class="lpCalloutTitle">${head}</summary>\n` +
        `<div class="lpCalloutBody">${body}</div>\n` +
        `</details>\n`;
    }
    return `<div class="lpCallout" data-callout="${kind}">\n` +
      `<div class="lpCalloutTitle">${head}</div>\n` +
      `<div class="lpCalloutBody">${body}</div>\n` +
      `</div>\n`;
  },
};

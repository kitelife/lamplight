/**
 * LaTeX in Markdown. A Markdown parser knows nothing of math, so a formula
 * left to its inline rules comes out wrong: `_` inside it turns into
 * emphasis, which splits `$$…$$` across elements, and `\,`, `\!`, `\;`,
 * `\{`, `\}` lose their backslash, because Markdown's escapes are exactly
 * the ASCII punctuation set. `$$ \underbrace{…}_{\alpha_{tj}}\,v_j $$`
 * written inline reaches a later KaTeX pass as
 * `…<em>{\alpha</em>{tj}},v_j` and no longer renders at all.
 *
 * These tokenizers claim a formula before any of that runs — in prose, a
 * table cell, a heading — but not inside a code span or fence, which marked
 * tokenizes first. What the claimed formula becomes is the caller's choice:
 * an Ask answer stores it and renders KaTeX after sanitizing, a Markdown
 * document hands it back as text for the reader's own KaTeX pass.
 */
import type { RendererExtension, TokenizerExtension } from "marked";

/** Writes one claimed formula into marked's HTML. `block` marks a formula
 *  that opened a block (`$$…$$` on its own line, `\[…\]`). */
export type MathRender = (tex: string, display: boolean, block: boolean) => string;

type MathExtension = TokenizerExtension & RendererExtension;

/** mathExtensions returns the tokenizers for `$…$`, `$$…$$`, `\(…\)` and
 *  block-level `\[…\]`, rendering each through `render`. */
export function mathExtensions(render: MathRender): MathExtension[] {
  /** A display formula that starts a block. It is a block tokenizer as well
   *  as an inline one because a long formula may be laid out over blank
   *  lines: an inline tokenizer only sees one paragraph.
   *
   *  `\[…\]` is claimed only here, and only when it fills its line: in
   *  Markdown `\[` is a backslash escape for a literal `[`, so prose like
   *  `\[UPDATE\]` or `a\[0\]` must reach Markdown's own escape rule. A
   *  formula laid out on a line of its own is the unambiguous display
   *  form; one embedded in a sentence can use `$$…$$` instead. */
  const display: MathExtension = {
    name: "lpDisplayMath",
    level: "block",
    tokenizer(src) {
      const m = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\][ \t]*(?=\r?\n|$))/.exec(src);
      const tex = m?.[1] ?? m?.[2];
      if (m && tex?.trim()) {
        return { type: "lpDisplayMath", raw: m[0], tex };
      }
    },
    renderer(token) {
      return render(String(token.tex), true, true);
    },
  };

  /** One math token met inside a paragraph: `$x^2$`, `\(x^2\)`, or a
   *  `$$…$$` a model wrote in the middle of a sentence. A single-line
   *  `$$…$$` here stays inline, even though its delimiters look display:
   *  KaTeX's display mode is a block of its own, so honoring it would cut
   *  the sentence into text / formula / text lines. A formula laid out
   *  over several lines still is display (prose may share its opening
   *  line); one that opens a block was claimed by the block tokenizer
   *  already. An inline formula has no space just inside its dollars, so
   *  "$5 and $10" stays money. `\[…\]` is left to the block tokenizer,
   *  which can tell a display formula from Markdown's `\[` escape. */
  const inline: MathExtension = {
    name: "lpMath",
    level: "inline",
    start(src) {
      const i = src.search(/\$|\\\(/);
      return i < 0 ? undefined : i;
    },
    tokenizer(src) {
      const dollars = /^\$\$([\s\S]+?)\$\$/.exec(src);
      if (dollars?.[1] !== undefined) {
        return { type: "lpMath", raw: dollars[0], tex: dollars[1], display: dollars[1].includes("\n") };
      }
      let m = /^\$([^$\n]+?)\$(?!\d)/.exec(src);
      const tex = m?.[1];
      if (m && tex && !/^\s|\s$/.test(tex)) {
        return { type: "lpMath", raw: m[0], tex, display: false };
      }
      m = /^\\\(([\s\S]+?)\\\)/.exec(src);
      if (m?.[1] !== undefined) {
        return { type: "lpMath", raw: m[0], tex: m[1], display: false };
      }
    },
    renderer(token) {
      return render(String(token.tex), Boolean(token.display), false);
    },
  };

  return [display, inline];
}

/**
 * Emphasis that reads the way Chinese writers mean it.
 *
 * Markdown decides whether `**` opens bold by looking at the characters
 * around the run: a run that a punctuation character follows (「**“重点”**」
 * in a sentence) or that a space follows (「** 重点 **」) is not an opener,
 * so the pair stays literal — and the strays then pair across phrases:
 * 「说**“你好”**和**“世界”**」 bolds 和 and keeps the outer `**` visible,
 * exactly the wrong reading. That is the CommonMark flanking rule doing its
 * job for space-delimited scripts; Chinese prose glues punctuation and
 * spacing to emphasis every day.
 *
 * These tokenizers pair such a run first — same-marker `**`, `*`, `__`, `_`
 * and `~~` around one line of content that mentions a CJK character or
 * punctuation — and hand everything else to marked's own tokenizer, so
 * English text and the cases CommonMark resolves well keep their exact
 * behaviour. The content is kept free of its own marker, so a pair claimed
 * this way cannot swallow a nested `*强调*` or split a `***` run; those
 * stay with the stock pairing.
 */
import { Tokenizer, type Tokens } from "marked";

/** The CJK writing a pair must mention before this rule claims it: the
 *  ideographs, kana and hangul, and the punctuation and quotes Chinese
 *  prose glues to emphasis. Fullwidth digits and letters are left out:
 *  「３*４*５」 is arithmetic, not emphasis. */
const CJK =
  /[\u2018-\u201f\u2026\u2014\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff01-\uff20\uff3b-\uff40\uff5b-\uff65]/;

/** One emphasis token these rules may claim. */
type Emphasis = Tokens.Em | Tokens.Strong | Tokens.Del;

/** One pair this rule may claim: its marker, then content without that
 *  marker, then the same marker again — never longer than one line. */
const PAIRS: Array<[RegExp, Emphasis["type"]]> = [
  [/^\*\*([^*\n]+?)\*\*(?!\*)/, "strong"],
  [/^__([^_\n]+?)__(?!_)/, "strong"],
  [/^~~([^~\n]+?)~~(?!~)/, "del"],
  [/^\*(?!\*)([^*\n]+?)\*(?!\*)/, "em"],
  [/^_(?!_)([^_\n]+?)_(?!_)/, "em"],
];

/** pair returns the one emphasis run this rule claims at the head of src,
 *  or undefined when the stock tokenizer should decide. */
function pair(this: Tokenizer, src: string, prevChar: string): Emphasis | undefined {
  for (const [re, type] of PAIRS) {
    const m = re.exec(src);
    const text = m?.[1];
    if (!m || text === undefined || !text.trim() || !CJK.test(text)) continue;
    // An underscore inside a word is part of an identifier (snake_case),
    // never emphasis — the one case the stock tokenizer refuses on
    // purpose. A run of asterisks reads the same either way.
    if (m[0].startsWith("_") && /[a-zA-Z0-9]/.test(prevChar)) continue;
    return { type, raw: m[0], text, tokens: this.lexer.inlineTokens(text) } as Emphasis;
  }
  return undefined;
}

/** emStrong pairs a CJK run first, then defers to marked's own rules. */
export function emStrong(
  this: Tokenizer,
  src: string,
  maskedSrc: string,
  prevChar = "",
): Tokens.Em | Tokens.Strong | undefined {
  const ours = pair.call(this, src, prevChar);
  return (ours as Tokens.Em | Tokens.Strong | undefined) ??
    Tokenizer.prototype.emStrong.call(this, src, maskedSrc, prevChar);
}

/** del pairs a CJK strikethrough first, then defers to marked's own rules. */
export function del(
  this: Tokenizer,
  src: string,
  maskedSrc: string,
  prevChar = "",
): Tokens.Del | undefined {
  const ours = pair.call(this, src, prevChar);
  return (ours as Tokens.Del | undefined) ??
    Tokenizer.prototype.del.call(this, src, maskedSrc, prevChar);
}

/** The tokenizer overrides a marked instance takes to read CJK emphasis. */
export const emphasisTokenizer = { emStrong, del };

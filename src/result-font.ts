/**
 * The reading assistant's block typography. A block's font is a two-step
 * stack: the chosen face comes first, the fallback covers the characters it
 * lacks (typically Chinese when the first face is an English one). Names
 * come from the system's installed font list, so they are quoted rather than
 * matched against a fixed allowlist; quotes, backslashes and control
 * characters are stripped so a hand-edited settings file cannot break out of
 * the CSS font-family declaration.
 */

/** Generic families are CSS keywords and must not be quoted. */
const GENERIC_FAMILIES = new Set([
  "system-ui",
  "sans-serif",
  "serif",
  "monospace",
  "ui-monospace",
  "ui-sans-serif",
  "ui-serif",
]);

export const DEFAULT_RESULT_FONT_SIZE = 13;
export const MIN_RESULT_FONT_SIZE = 10;
export const MAX_RESULT_FONT_SIZE = 24;

function cssFamily(value: string): string | null {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/["\\]/g, "")
    .trim();
  if (!cleaned || cleaned.length > 160) return null;
  return GENERIC_FAMILIES.has(cleaned) ? cleaned : `"${cleaned}"`;
}

/** fontFamilyCss builds the CSS stack from the two configured names, or
 *  undefined when neither yields a usable face (the block then inherits). */
export function fontFamilyCss(primary: string, fallback: string): string | undefined {
  const chosen: string[] = [];
  for (const value of [primary, fallback]) {
    const css = value ? cssFamily(value) : null;
    if (!css || chosen.includes(css)) continue;
    chosen.push(css);
  }
  return chosen.length > 0 ? chosen.join(", ") : undefined;
}

/** clampResultFontSize keeps a stored size within the range the setting has
 *  always offered; a missing value falls back to the original 13px. */
export function clampResultFontSize(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : DEFAULT_RESULT_FONT_SIZE;
  return Math.min(MAX_RESULT_FONT_SIZE, Math.max(MIN_RESULT_FONT_SIZE, n));
}

/** The Markdown and EPUB body size. The reader picks a size its eyes are
 *  comfortable with; the range keeps the text from turning into fine print
 *  or swallowing the page. */

export const DEFAULT_DOC_FONT_SIZE = 16;
export const MIN_DOC_FONT_SIZE = 12;
export const MAX_DOC_FONT_SIZE = 30;

/** clampDocFontSize keeps a stored size within the range the setting offers;
 *  a missing value falls back to the original 16px. */
export function clampDocFontSize(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : DEFAULT_DOC_FONT_SIZE;
  return Math.min(MAX_DOC_FONT_SIZE, Math.max(MIN_DOC_FONT_SIZE, n));
}

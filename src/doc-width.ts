/** The Markdown body column. The reader picks the measure its eyes are
 *  comfortable with; the range keeps the text from collapsing into a sliver
 *  or stretching across a wide display. */

export const DEFAULT_DOC_WIDTH = 760;
export const MIN_DOC_WIDTH = 600;
export const MAX_DOC_WIDTH = 1800;

/** clampDocWidth keeps a stored width within the range the setting offers;
 *  a missing value falls back to the original 760px column. */
export function clampDocWidth(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : DEFAULT_DOC_WIDTH;
  return Math.min(MAX_DOC_WIDTH, Math.max(MIN_DOC_WIDTH, n));
}

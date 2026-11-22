/**
 * How the source text of a result is marked in a document: a colour block
 * painted behind it, or a line drawn under it. The colour either follows the
 * appearance's accent color or is one the reader picked.
 */

export type MarkStyle = "block" | "underline";

export interface MarkStyleOption {
  value: MarkStyle;
  label: string;
  hint: string;
}

export const MARK_STYLE_OPTIONS: MarkStyleOption[] = [
  { value: "block", label: "颜色块", hint: "用底色标出选中的原文" },
  { value: "underline", label: "下划线", hint: "用彩色线条标出选中的原文" },
];

/** The color the settings preview starts from when the reader has not
 *  picked one; the real default follows the appearance's accent color. */
export const DEFAULT_MARK_COLOR = "#8b7cf8";

/** Follow-the-accent is the empty string, which is what the config stores. */
export const MARK_COLORS = [
  { value: "", label: "跟随主题" },
  { value: "#8b7cf8", label: "紫" },
  { value: "#3b82f6", label: "蓝" },
  { value: "#14b8a6", label: "青" },
  { value: "#22c55e", label: "绿" },
  { value: "#f59e0b", label: "橙" },
  { value: "#ef4444", label: "红" },
] as const;

/** normalizeMarkStyle maps an unknown or empty value to the colour block. */
export function normalizeMarkStyle(value: unknown): MarkStyle {
  return value === "underline" ? "underline" : "block";
}

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** normalizeMarkColor keeps a valid hex color and maps anything else to "",
 *  the value that follows the accent color. */
export function normalizeMarkColor(value: unknown): string {
  if (typeof value !== "string") return "";
  const color = value.trim();
  return HEX_COLOR.test(color) ? color.toLowerCase() : "";
}

/**
 * applyMarkStyle stamps the choice on a document's root element: data-mark-style
 * picks the block or underline rules, and --lp-mark-color names the color when
 * the reader chose one. Documents without that property follow --lp-accent.
 */
export function applyMarkStyle(root: HTMLElement, style: unknown, color: unknown) {
  root.dataset.markStyle = normalizeMarkStyle(style);
  const chosen = normalizeMarkColor(color);
  if (chosen) root.style.setProperty("--lp-mark-color", chosen);
  else root.style.removeProperty("--lp-mark-color");
}

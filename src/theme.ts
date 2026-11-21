/**
 * The reader's appearance choices: the app's own light/dark palette, which
 * follows the system, or one of the six Inkstone flavors. The flavors are
 * painted by theme-flavors.css; this module only names them, resolves the
 * appearance a choice implies, and stamps it on the root element.
 */

export type ThemeId =
  | "auto"
  | "xuanmo"
  | "xuanmo-dimmed"
  | "xuanzhi"
  | "xuanzhi-dimmed"
  | "canghai"
  | "qingci";

export type Appearance = "light" | "dark";

export interface ThemeOption {
  id: ThemeId;
  /** The name the settings card shows. */
  label: string;
  /** "auto" follows the system; a flavor pins one appearance. */
  appearance: Appearance | "auto";
  /** Where the flavor comes from, for the card's small print. */
  hint: string;
  /** Preview colours: canvas, body text and the interaction colour. */
  swatch: { bg: string; fg: string; accent: string };
}

/** Painted by foundation.css and chosen before the config loads. */
export const THEME_STORAGE_KEY = "lamplight.theme";

export const THEME_OPTIONS: ThemeOption[] = [
  {
    id: "auto",
    label: "跟随系统",
    appearance: "auto",
    hint: "应用原有的亮色与暗色",
    swatch: {
      bg: "linear-gradient(100deg, #f6f7f9 0 50%, #101216 50% 100%)",
      fg: "#3f3f46",
      accent: "#8b7cf8",
    },
  },
  {
    id: "xuanmo",
    label: "玄墨",
    appearance: "dark",
    hint: "暗色 · 墨与纸",
    swatch: { bg: "#14131a", fg: "#d4cec4", accent: "#619ac3" },
  },
  {
    id: "xuanmo-dimmed",
    label: "玄墨 · 柔光",
    appearance: "dark",
    hint: "暗色 · 墨与纸",
    swatch: { bg: "#19181e", fg: "#d8d2c6", accent: "#66a9c9" },
  },
  {
    id: "xuanzhi",
    label: "宣纸",
    appearance: "light",
    hint: "亮色 · 墨与纸",
    swatch: { bg: "#f7f4ed", fg: "#35322d", accent: "#0f59a4" },
  },
  {
    id: "xuanzhi-dimmed",
    label: "宣纸 · 柔光",
    appearance: "light",
    hint: "亮色 · 墨与纸",
    swatch: { bg: "#e9e2d4", fg: "#2f2b25", accent: "#144a74" },
  },
  {
    id: "canghai",
    label: "沧海",
    appearance: "dark",
    hint: "暗色 · 海与瓷",
    swatch: { bg: "#0d1822", fg: "#c8d4dd", accent: "#63bbd0" },
  },
  {
    id: "qingci",
    label: "青瓷",
    appearance: "light",
    hint: "亮色 · 海与瓷",
    swatch: { bg: "#e8f0ec", fg: "#2b333e", accent: "#126e82" },
  },
];

const THEME_IDS = new Set<string>(THEME_OPTIONS.map((t) => t.id));

/** normalizeTheme maps a missing or unknown stored value to "auto". */
export function normalizeTheme(value: unknown): ThemeId {
  return typeof value === "string" && THEME_IDS.has(value) ? (value as ThemeId) : "auto";
}

export function themeOption(id: ThemeId): ThemeOption {
  return THEME_OPTIONS.find((t) => t.id === id) ?? THEME_OPTIONS[0]!;
}

/** resolveAppearance is the light/dark the choice lands on right now. */
export function resolveAppearance(id: ThemeId, systemDark: boolean): Appearance {
  const appearance = themeOption(id).appearance;
  if (appearance !== "auto") return appearance;
  return systemDark ? "dark" : "light";
}

/**
 * applyTheme stamps the choice on <html>: data-theme picks the light/dark
 * token set, data-flavor repaints it. The choice is cached so the next launch
 * paints the right appearance before the config arrives. Returns the
 * appearance the document is now in.
 */
export function applyTheme(id: ThemeId, systemDark: boolean): Appearance {
  const theme = normalizeTheme(id);
  const appearance = resolveAppearance(theme, systemDark);
  const root = document.documentElement;
  root.dataset.theme = appearance;
  if (theme === "auto") delete root.dataset.flavor;
  else root.dataset.flavor = theme;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // A cache that cannot be written only costs the pre-paint step.
  }
  return appearance;
}

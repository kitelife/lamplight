/** The address the usage guide opens at. The menu bar and the tray menu ask
 *  for it; the page renders the copy of USAGE.md it ships with. */
export const GUIDE_URL = "lamplight://usage-guide";

/** The tab title the usage guide opens under. */
export const GUIDE_TITLE = "使用指南";

/** isGuideUrl reports whether an address stands for the usage guide. The
 *  guide is app help rather than a document, so opening it leaves no trace
 *  in the reading history. */
export function isGuideUrl(url: string): boolean {
  return url === GUIDE_URL;
}

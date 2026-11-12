/** How much of a document's text is sent for a whole-body action. */
export const DOC_TEXT_LIMIT = 60000;

/** normalizeDocText tidies captured document text without losing its
 *  paragraph structure. */
export function normalizeDocText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, DOC_TEXT_LIMIT);
}

/** documentText is the visible text of a page, as the model receives it. */
export function documentText(doc: Document | null | undefined): string {
  const body = doc?.body;
  if (!body) return "";
  return normalizeDocText(body.innerText || body.textContent || "");
}

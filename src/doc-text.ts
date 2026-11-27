/** How much of a document's text is sent for a whole-body action. */
export const DOC_TEXT_LIMIT = 60000;

/** normalizeDocText tidies captured document text without losing its
 *  paragraph structure. */
export function normalizeDocText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    // A PDF's text layer emits a control character for every glyph it cannot
    // map to Unicode — often U+0000. They carry no text, and a NUL byte in
    // the CLI's argv makes exec fail, so drop every control except newline
    // and tab.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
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

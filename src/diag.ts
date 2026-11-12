/** Records the last pipeline step on window.__lp, so the whole flow —
 *  selection read, action, LLM start — can be checked from the Web
 *  Inspector console by typing `__lp`, even with message filters. */
export function diag(step: string, detail?: Record<string, unknown>): void {
  (window as unknown as { __lp?: unknown }).__lp = { step, ...detail, ts: Date.now() };
}

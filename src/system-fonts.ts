/**
 * The system's installed font families, for the reading assistant's font
 * pickers. The desktop app reads them through the Go Fonts service; browser
 * previews use a small mock because the web platform does not expose the
 * font list without a permission-gated API.
 */
import { isMyGo } from "mygo-runtime";
import { Fonts } from "@/mygo";
import { mockListFonts } from "@/dev-mock";

export async function listSystemFonts(): Promise<string[]> {
  const families = isMyGo() ? await Fonts.list() : await mockListFonts();
  const seen = new Map<string, string>();
  for (const raw of families) {
    const name = raw.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (!seen.has(key)) seen.set(key, name);
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

/**
 * MathJax and KaTeX pages often define their own TeX macros in an inline
 * configuration script (for example `\bc` for a bold character). The reader
 * strips page scripts, so those definitions must be read first and handed to
 * KaTeX; otherwise every use of a page macro renders as an undefined-command
 * error.
 */
export type TexMacros = Record<string, string>;

/** The TeX support a page supplies: its macros and the custom colors its
 *  MathJax color extension defines. */
export interface PageTex {
  macros: TexMacros;
  colors: Record<string, string>;
}

const MACRO_NAME = /^\\[A-Za-z]+$/;
const MAX_MACROS = 200;

/** extractPageTex reads a parsed page before the sanitizer removes its
 *  scripts and before its formulas are rendered. Macros come from two
 *  places: the inline MathJax/KaTeX configuration scripts, and TeX
 *  `\newcommand`/`\def` definitions a page may put at the start of a
 *  formula. Custom color names come from MathJax's color extension. */
export function extractPageTex(root: ParentNode): PageTex {
  const scripts: string[] = [];
  root.querySelectorAll("script").forEach((script) => {
    const text = script.textContent;
    if (text) scripts.push(text);
  });
  const page = extractPageTexFromScripts(scripts);

  const doc = root.nodeType === Node.DOCUMENT_NODE ? (root as Document) : (root as Element).ownerDocument;
  if (!doc) return page;
  const walker = doc.createTreeWalker(root as Node, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = (node as Text).parentElement;
    if (!parent || parent.closest("script, style, pre, code, textarea, option")) continue;
    const text = node.nodeValue;
    if (text && text.includes("\\")) collectNewCommands(text, page.macros, page.colors);
  }
  return page;
}

/** extractPageTexFromScripts is the pure part, kept separate for testing. */
export function extractPageTexFromScripts(scripts: string[]): PageTex {
  const colors: Record<string, string> = {};
  for (const text of scripts) collectColors(text, colors);
  const macros: TexMacros = {};
  for (const text of scripts) {
    collectMacroObjects(text, macros, colors);
    collectNewCommands(text, macros, colors);
  }
  return { macros, colors };
}

function addMacro(macros: TexMacros, rawName: string, body: string, colors: Record<string, string>): void {
  if (Object.keys(macros).length >= MAX_MACROS) return;
  let name = rawName.trim();
  if (!name) return;
  if (!name.startsWith("\\")) name = "\\" + name;
  if (!MACRO_NAME.test(name)) return;
  const replacement = body.trim();
  if (!replacement) return;
  macros[name] = applyTexColors(replacement, colors, true);
}

// MathJax v2/v3 both keep custom macros in a `macros: { ... }` object:
//   macros: { bc: ["\\mathbf{#1}", 1], v: "\\mathbf{v}" }
const MACROS_KEY = /\bmacros\s*:\s*\{/gi;
// MathJax color extension: colors["my-blue"] = '#306693';
const COLOR_DEF = /\bcolors\s*\[\s*(?:"([^"]+)"|'([^']+)')\s*\]\s*=\s*(?:"([^"]+)"|'([^']+)')/g;

function collectColors(text: string, colors: Record<string, string>): void {
  COLOR_DEF.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = COLOR_DEF.exec(text))) {
    const name = match[1] ?? match[2];
    const value = (match[3] ?? match[4] ?? "").trim();
    if (name && /^#[0-9a-fA-F]{3,8}$/.test(value)) colors[name] = value;
  }
}

/** applyTexColors replaces MathJax's custom color names with their hex
 *  values, which is what KaTeX's `\color` understands. Inside a macro body
 *  the leading `#` of a hex color must be doubled, or KaTeX reads it as a
 *  parameter reference. */
export function applyTexColors(tex: string, colors: Record<string, string>, macroBody = false): string {
  let out = tex;
  for (const [name, value] of Object.entries(colors)) {
    if (!name) continue;
    const replacement = macroBody ? value.replace(/#/g, "##") : value;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(^|[^\\w-])${escaped}(?![\\w-])`, "g"), (_all, lead: string) => lead + replacement);
  }
  return out;
}

function collectMacroObjects(text: string, macros: TexMacros, colors: Record<string, string>): void {
  MACROS_KEY.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MACROS_KEY.exec(text))) {
    const open = match.index + match[0].length - 1;
    const object = readJsBlock(text, open);
    if (!object) continue;
    MACROS_KEY.lastIndex = object.end;
    for (const entry of splitTopLevel(object.body, ",")) {
      const colon = findTopLevel(entry, ":");
      if (colon < 0) continue;
      const name = decodeKey(entry.slice(0, colon));
      const body = macroValue(entry.slice(colon + 1).trim());
      if (name && body != null) addMacro(macros, name, body, colors);
    }
  }
}

function decodeKey(raw: string): string | null {
  const key = raw.trim();
  if (!key) return null;
  if (key[0] === '"' || key[0] === "'") return readString(key, 0)?.value ?? null;
  return key;
}

/** macroValue accepts a string or the first element of MathJax's
 *  ["replacement", argumentCount] pair; functions and other objects are
 *  left to the page's own renderer. */
function macroValue(raw: string): string | null {
  if (!raw) return null;
  if (raw[0] === '"' || raw[0] === "'" || raw[0] === "`") {
    return readString(raw, 0)?.value ?? null;
  }
  if (raw[0] === "[") {
    let i = 1;
    while (i < raw.length && /\s/.test(raw[i]!)) i++;
    return readString(raw, i)?.value ?? null;
  }
  return null;
}

// \newcommand{\bc}[1]{\mathbf{#1}} and the \renewcommand/\providecommand forms.
const NEW_COMMAND =
  /\\(?:newcommand|renewcommand|providecommand)\*?\s*\{?\s*\\([A-Za-z]+)\s*\}?\s*(?:\[\s*\d+\s*\])?\s*\{/g;
// \def\v{\mathbf{v}} and \def\foo#1{...}.
const DEF_COMMAND = /\\(?:g|e|x)?def\s*\\([A-Za-z]+)\s*(?:#[1-9])?\s*\{/g;

function collectNewCommands(text: string, macros: TexMacros, colors: Record<string, string>): void {
  for (const re of [NEW_COMMAND, DEF_COMMAND]) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text))) {
      const body = readBraceBody(text, re.lastIndex);
      if (!body) continue;
      addMacro(macros, "\\" + match[1], body.body, colors);
      re.lastIndex = body.end;
    }
  }
}

/** readString reads a JavaScript string literal starting at start. */
function readString(text: string, start: number): { value: string; end: number } | null {
  const quote = text[start];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return { value: decodeString(text.slice(start, i + 1)), end: i + 1 };
    }
    i++;
  }
  return null;
}

function decodeString(raw: string): string {
  const quote = raw[0];
  if (quote === '"') {
    try {
      return JSON.parse(raw) as string;
    } catch {
      // Fall through to the escape-by-escape decoder.
    }
  }
  const inner = raw.slice(1, -1);
  return inner.replace(/\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\s\S]))/g, (_all, u: string, x: string, c: string) => {
    if (u) return String.fromCharCode(parseInt(u, 16));
    if (x) return String.fromCharCode(parseInt(x, 16));
    switch (c) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "v":
        return "\v";
      default:
        return c;
    }
  });
}

/** readJsBlock returns the body of the brace-delimited JavaScript block that
 *  starts at open. Strings are skipped, so braces inside them do not count. */
function readJsBlock(text: string, open: number): { body: string; end: number } | null {
  let depth = 0;
  let quote = "";
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { body: text.slice(open + 1, i), end: i + 1 };
    }
  }
  return null;
}

/** readBraceBody is readJsBlock for TeX, where \{ and \} are literals. */
function readBraceBody(text: string, start: number): { body: string; end: number } | null {
  let depth = 1;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { body: text.slice(start, i), end: i + 1 };
    }
  }
  return null;
}

/** splitTopLevel splits a JavaScript object body on commas outside strings
 *  and nested brackets. */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") depth--;
    else if (ch === separator && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** findTopLevel returns the first separator outside strings and brackets. */
function findTopLevel(text: string, separator: string): number {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") depth--;
    else if (ch === separator && depth === 0) return i;
  }
  return -1;
}

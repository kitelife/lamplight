import definitions from "../commands.json";

/** Every command the toolbar, menus and keyboard shortcuts share. */
export type CommandId =
  | "navigate"
  | "newTab"
  | "closeTab"
  | "openFile"
  | "reload"
  | "reader"
  | "zoomIn"
  | "zoomOut"
  | "zoomReset"
  | "anthology"
  | "history"
  | "settings"
  | "openExternal";

export interface CommandDef {
  id: CommandId;
  label: string;
  /** Electron/mygo accelerator syntax, e.g. CmdOrCtrl+Shift+R. */
  shortcut: string;
}

const COMMAND_LIST = definitions as CommandDef[];
const COMMAND_BY_ID = new Map<string, CommandDef>(COMMAND_LIST.map((def) => [def.id, def]));

const IS_MAC = /Mac|iPhone|iPad/.test(
  typeof navigator === "undefined" ? "" : navigator.platform || navigator.userAgent,
);

export const isMacPlatform = IS_MAC;

export function commandDef(id: CommandId): CommandDef {
  const def = COMMAND_BY_ID.get(id);
  return def ?? { id, label: id, shortcut: "" };
}

interface ShortcutParts {
  primary: boolean;
  shift: boolean;
  alt: boolean;
  key: string;
}

function parseShortcut(shortcut: string): ShortcutParts {
  const parts = shortcut.split("+").filter(Boolean);
  const key = (parts.pop() ?? "").toLowerCase();
  const modifiers = new Set(parts.map((part) => part.toLowerCase()));
  return {
    primary: modifiers.has("cmdorctrl") || modifiers.has("commandorcontrol") || modifiers.has("cmd") || modifiers.has("command"),
    shift: modifiers.has("shift"),
    alt: modifiers.has("alt") || modifiers.has("option"),
    key,
  };
}

const PARSED = new Map<CommandId, ShortcutParts>();
for (const def of COMMAND_LIST) {
  if (def.shortcut) PARSED.set(def.id, parseShortcut(def.shortcut));
}

function keyMatches(e: KeyboardEvent, key: string): boolean {
  if (key === "=") {
    return e.code === "Equal" || e.code === "NumpadAdd" || e.key === "=" || e.key === "+";
  }
  if (key === "-") {
    return e.code === "Minus" || e.code === "NumpadSubtract" || e.key === "-" || e.key === "_";
  }
  if (/^[a-z]$/.test(key)) {
    return e.code === `Key${key.toUpperCase()}` || e.key.toLowerCase() === key;
  }
  if (/^[0-9]$/.test(key)) {
    return e.code === `Digit${key}` || e.code === `Numpad${key}` || e.key === key;
  }
  return e.key.toLowerCase() === key;
}

/** The command a keydown asks for, or null when the key is not a command. */
export function matchCommandShortcut(e: KeyboardEvent): CommandId | null {
  if (e.isComposing || e.defaultPrevented || e.altKey) return null;
  const primary = e.metaKey || e.ctrlKey;
  for (const [id, parts] of PARSED) {
    if (parts.primary !== primary) continue;
    if (parts.alt !== e.altKey) continue;
    // "=" and "+" are the same zoom key on most layouts.
    const plusZoom = parts.key === "=" && e.shiftKey && (e.key === "+" || e.code === "Equal");
    if (parts.shift !== e.shiftKey && !plusZoom) continue;
    if (keyMatches(e, parts.key)) return id;
  }
  return null;
}

/** Human-readable shortcut for tooltips, e.g. ⌘T on macOS or Ctrl+T. */
export function shortcutLabel(shortcut: string): string {
  if (!shortcut) return "";
  const parts = shortcut.split("+").filter(Boolean);
  const key = parts.pop() ?? "";
  const modifiers = new Set(parts.map((part) => part.toLowerCase()));
  const primary = modifiers.has("cmdorctrl") || modifiers.has("commandorcontrol") || modifiers.has("cmd") || modifiers.has("command");
  const shift = modifiers.has("shift");
  const alt = modifiers.has("alt") || modifiers.has("option");
  const control = modifiers.has("ctrl") || modifiers.has("control");
  if (IS_MAC) {
    let out = "";
    if (control) out += "⌃";
    if (alt) out += "⌥";
    if (shift) out += "⇧";
    if (primary) out += "⌘";
    return out + (key.length === 1 ? key.toUpperCase() : key);
  }
  const names: string[] = [];
  if (primary || control) names.push("Ctrl");
  if (alt) names.push("Alt");
  if (shift) names.push("Shift");
  names.push(key.length === 1 ? key.toUpperCase() : key);
  return names.join("+");
}

export function commandLabel(id: CommandId): string {
  return commandDef(id).label;
}

export function commandTitle(id: CommandId): string {
  const def = commandDef(id);
  const shortcut = shortcutLabel(def.shortcut);
  return shortcut ? `${def.label} (${shortcut})` : def.label;
}

/** The platform's ARIA shortcut notation, for aria-keyshortcuts. */
export function commandAriaKeyshortcuts(id: CommandId): string | undefined {
  const shortcut = commandDef(id).shortcut;
  if (!shortcut) return undefined;
  const parts = shortcut.split("+").filter(Boolean);
  const key = parts.pop() ?? "";
  const modifiers = new Set(parts.map((part) => part.toLowerCase()));
  const names: string[] = [];
  if (modifiers.has("cmdorctrl") || modifiers.has("commandorcontrol") || modifiers.has("cmd") || modifiers.has("command")) {
    names.push(IS_MAC ? "Meta" : "Control");
  }
  if (modifiers.has("ctrl") || modifiers.has("control")) names.push("Control");
  if (modifiers.has("alt") || modifiers.has("option")) names.push("Alt");
  if (modifiers.has("shift")) names.push("Shift");
  names.push(key.length === 1 ? key.toUpperCase() : key);
  return names.join("+");
}

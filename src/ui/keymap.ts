import { runWithDiagnostic } from "../core/diagnostics.ts";

export type KeyEventType = "press" | "repeat" | "release";

export interface DecodedKeyEvent {
  kind: "key";
  raw: string;
  key: string;
  canonicalId: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  super: boolean;
  modifiers: number;
  eventType: KeyEventType;
  isRepeat: boolean;
  text?: string;
}

export interface DecodedPasteEvent {
  kind: "paste";
  raw: string;
  text: string;
}

export interface DecodedTextEvent {
  kind: "text";
  raw: string;
  text: string;
}

export type DecodedTerminalInput = DecodedKeyEvent | DecodedPasteEvent | DecodedTextEvent;

export type DrawerFocus = "drawer" | "drawer_confirm" | "drawer_output";
export type OverlayFocus = DrawerFocus | "list" | "search" | "detail" | "cancel_confirm" | "help" | "role_list" | "role_tools";
export interface OverlayActionSpec {
  focus: OverlayFocus;
  id: string;
  label: string;
  compact?: string;
  keys?: string[];
  aliases?: string[];
  host?: [action: string, defaultKey?: string][];
  fallback?: string[];
  acceptRepeat?: boolean;
  sideEffect?: "draft" | "mutate" | "destructive";
}

export interface DecodedKittyKey {
  codepoint: number;
  shiftedCodepoint?: number;
  baseCodepoint?: number;
  modifiers: number;
  eventType: number;
  textCodepoints?: number[];
}

const KITTY_CSI_U_RE = /^\x1b\[(\d+)(?::(\d*))?(?::(\d*))?(?:;(\d*)(?::(\d*))?)?(?:;([\d:]*))?u$/;
const CSI_ARROW_RE = /^\x1b\[(?:1;(\d+)(?::(\d+))?)?([ABCD])$/;
const CSI_TILDE_RE = /^\x1b\[(\d+)(?:;(\d+)(?::(\d+))?)?~$/;
const TILDE_FUNCTION_KEYS: Readonly<Record<number, string>> = {
  11: "f1", 12: "f2", 13: "f3", 14: "f4", 15: "f5", 17: "f6", 18: "f7", 19: "f8", 20: "f9", 21: "f10", 23: "f11", 24: "f12",
};
const BRACKETED_PASTE_RE = /^\x1b\[200~([\s\S]*?)\x1b\[201~$/;

export function decodeKittyCsiU(data: string): DecodedKittyKey | null {
  const match = KITTY_CSI_U_RE.exec(data);
  if (!match) return null;
  const eventType = match[5] ? Number(match[5]) : 1;
  if (eventType === 3) return null;
  const codepoint = Number(match[1]);
  const shiftedCodepoint = match[2] ? Number(match[2]) : undefined;
  const baseCodepoint = match[3] ? Number(match[3]) : undefined;
  const modifiers = match[4] ? Math.max(0, Number(match[4]) - 1) : 0;
  const textCodepoints = match[6]
    ? match[6].split(":").filter(Boolean).map(Number).filter((n) => Number.isInteger(n) && n >= 32)
    : undefined;
  return {
    codepoint,
    ...(shiftedCodepoint !== undefined ? { shiftedCodepoint } : {}),
    ...(baseCodepoint !== undefined ? { baseCodepoint } : {}),
    modifiers,
    eventType,
    ...(textCodepoints && textCodepoints.length > 0 ? { textCodepoints } : {}),
  };
}

// OMP's canonical modifier order, with the corresponding terminal protocol bits.
const modifierBits = new Map<string, number>([["ctrl", 4], ["alt", 2], ["shift", 1], ["super", 8]]);
const keyAliases = new Map([
  ["return", "enter"],
  ["esc", "escape"], ["↑", "up"], ["↓", "down"], ["←", "left"], ["→", "right"], ["pgup", "pageup"], ["pgdn", "pagedown"],
]);

function buildCanonicalId(key: string, mod: number): string {
  const parts: string[] = [];
  const isUpperSingle = key.length === 1 && key >= "A" && key <= "Z";
  if (isUpperSingle) mod |= 1;
  for (const [name, bit] of modifierBits) if (mod & bit) parts.push(name);
  parts.push(isUpperSingle ? key.toLowerCase() : key);
  return parts.join("+");
}

export function canonicalBinding(key: string): string {
  let base = key.toLowerCase(), modifiers = 0;
  // Consume modifier prefixes only. The remaining key can itself be '+'.
  for (let end = base.indexOf("+"); end > 0; end = base.indexOf("+")) {
    const bit = modifierBits.get(base.slice(0, end));
    if (bit === undefined) return key.toLowerCase();
    modifiers |= bit;
    base = base.slice(end + 1);
  }
  if (/^[A-Z]$/.test(key)) modifiers |= 1;
  const id = buildCanonicalId(keyAliases.get(base) ?? base, modifiers);
  return id === "shift+?" ? "?" : id;
}

function makeKeyEvent(raw: string, key: string, mod: number, eventTypeNum = 1, text?: string): DecodedKeyEvent {
  const eventType: KeyEventType = eventTypeNum === 2 ? "repeat" : eventTypeNum === 3 ? "release" : "press";
  return {
    kind: "key",
    raw,
    key,
    canonicalId: buildCanonicalId(key, mod),
    ctrl: (mod & 4) !== 0,
    shift: (mod & 1) !== 0,
    alt: (mod & 2) !== 0,
    super: (mod & 8) !== 0,
    modifiers: mod,
    eventType,
    isRepeat: eventType === "repeat",
    ...(text ? { text } : {}),
  };
}

export function decodeTerminalInput(data: string): DecodedTerminalInput | null {
  if (!data) return null;
  if (data.startsWith("\x1b[<") || /^\x1b\[[0-9;:]*:3[u~A-Z]$/.test(data)) return null;

  const paste = BRACKETED_PASTE_RE.exec(data);
  if (paste) return { kind: "paste", raw: data, text: paste[1] ?? "" };

  const kitty = decodeKittyCsiU(data);
  if (kitty) {
    const cp = kitty.codepoint;
    const base = kitty.baseCodepoint ?? cp;
    const mod = kitty.modifiers;
    const text = kitty.textCodepoints?.length ? String.fromCodePoint(...kitty.textCodepoints) : undefined;
    if (cp === 27) return makeKeyEvent(data, "escape", mod, kitty.eventType);
    if (cp === 13 || cp === 10) return makeKeyEvent(data, "enter", mod, kitty.eventType);
    if (cp === 9) return makeKeyEvent(data, "tab", mod, kitty.eventType);
    if (cp === 127 || cp === 8) return makeKeyEvent(data, "backspace", mod, kitty.eventType);
    if (cp === 32) return makeKeyEvent(data, "space", mod, kitty.eventType, mod === 0 ? " " : undefined);
    if (cp === 57365) return makeKeyEvent(data, "pageUp", mod, kitty.eventType);
    if (cp === 57366) return makeKeyEvent(data, "pageDown", mod, kitty.eventType);
    if (cp === 57350) return makeKeyEvent(data, "left", mod, kitty.eventType);
    if (cp === 57351) return makeKeyEvent(data, "right", mod, kitty.eventType);
    if (cp === 57352) return makeKeyEvent(data, "up", mod, kitty.eventType);
    if (cp === 57353) return makeKeyEvent(data, "down", mod, kitty.eventType);
    if (cp === 57349) return makeKeyEvent(data, "delete", mod, kitty.eventType);
    const idCp = cp >= 33 && cp <= 126 ? cp : base;
    if (idCp >= 33 && idCp <= 126) {
      if ((mod & ~1) === 0 && (mod & 1) !== 0 && kitty.shiftedCodepoint && kitty.shiftedCodepoint >= 33 && kitty.shiftedCodepoint <= 126) {
        const ch = String.fromCodePoint(kitty.shiftedCodepoint);
        return makeKeyEvent(data, ch, mod, kitty.eventType, text ?? ch);
      }
      const ch = String.fromCodePoint(idCp);
      const outKey = (mod & ~1) === 0 && (mod & 1) !== 0 ? ch.toUpperCase() : ch.toLowerCase();
      return makeKeyEvent(data, outKey, mod, kitty.eventType, (mod & ~1) === 0 ? (text ?? outKey) : undefined);
    }
    if (text) return { kind: "text", raw: data, text };
    return null;
  }

  if (data === "\x1b" || data === "\x1b\x1b") return makeKeyEvent(data, "escape", 0);
  if (data === "\r" || data === "\n") return makeKeyEvent(data, "enter", 0);
  if (data === "\t") return makeKeyEvent(data, "tab", 0);
  if (data === "\x1b[Z") return makeKeyEvent(data, "tab", 1);
  if (data === " ") return makeKeyEvent(data, "space", 0, 1, " ");
  if (data === "\x7f" || data === "\b") return makeKeyEvent(data, "backspace", 0);
  if (data.length === 1) {
    const cc = data.charCodeAt(0);
    if (cc >= 1 && cc <= 26) return makeKeyEvent(data, String.fromCharCode(cc + 96), 4);
  }
  // Legacy terminals encode Alt + a printable key as an Escape prefix.
  if (data.length === 2 && data[0] === "\x1b" && data[1]! >= "!" && data[1]! <= "~") {
    return makeKeyEvent(data, data[1]!, 2);
  }
  if (data === "\x1bOA") return makeKeyEvent(data, "up", 0);
  if (data === "\x1bOB") return makeKeyEvent(data, "down", 0);
  if (data === "\x1bOC") return makeKeyEvent(data, "right", 0);
  if (data === "\x1bOD") return makeKeyEvent(data, "left", 0);
  if (data === "\x1bOP" || data === "\x1b[[A") return makeKeyEvent(data, "f1", 0);
  if (data === "\x1bOQ" || data === "\x1b[[B") return makeKeyEvent(data, "f2", 0);
  if (data === "\x1bOR" || data === "\x1b[[C") return makeKeyEvent(data, "f3", 0);
  if (data === "\x1bOS" || data === "\x1b[[D") return makeKeyEvent(data, "f4", 0);
  if (data === "\x1b[[E") return makeKeyEvent(data, "f5", 0);

  const arrow = CSI_ARROW_RE.exec(data);
  if (arrow) {
    const mod = arrow[1] ? Math.max(0, Number(arrow[1]) - 1) : 0;
    const evType = arrow[2] ? Number(arrow[2]) : 1;
    if (evType === 3) return null;
    const map: Record<string, string> = { A: "up", B: "down", C: "right", D: "left" };
    return makeKeyEvent(data, map[arrow[3]!]!, mod, evType);
  }

  const tilde = CSI_TILDE_RE.exec(data);
  if (tilde) {
    const code = Number(tilde[1]);
    const mod = tilde[2] ? Math.max(0, Number(tilde[2]) - 1) : 0;
    const evType = tilde[3] ? Number(tilde[3]) : 1;
    if (evType === 3) return null;
    if (code === 3) return makeKeyEvent(data, "delete", mod, evType);
    if (code === 5) return makeKeyEvent(data, "pageUp", mod, evType);
    if (code === 6) return makeKeyEvent(data, "pageDown", mod, evType);
    const fnKey = TILDE_FUNCTION_KEYS[code];
    if (fnKey) return makeKeyEvent(data, fnKey, mod, evType);
    return null;
  }

  if (data.length === 1 && data >= "!" && data <= "~") {
    const isUpper = data >= "A" && data <= "Z";
    return makeKeyEvent(data, data, isUpper ? 1 : 0, 1, data);
  }
  // Multi-char or non-ASCII text (CJK / IME / direct paste)
  if (!data.startsWith("\x1b") && !/[\x00-\x1f\x7f]/.test(data)) {
    return { kind: "text", raw: data, text: data };
  }
  return null;
}

// Missing metadata allows terminal defaults. An explicit empty array disables them.
export function hostKeys(kb: any, actionId: string): string[] | undefined {
  try {
    const keys = kb?.keysFor?.(actionId);
    return Array.isArray(keys) ? uniqueKeyHints(keys) : undefined;
  } catch { return undefined; }
}

function uniqueKeyHints(keys: readonly unknown[]): string[] {
  const hints = new Map<string, string>();
  for (const key of keys) {
    if (typeof key !== "string" || !key) continue;
    const id = canonicalBinding(key);
    if (hints.has(id)) continue;
    const baseAt = key.lastIndexOf("+") + 1;
    const alias = keyAliases.get(key.slice(baseAt).toLowerCase());
    // Use Enter for the host synonym while retaining its modifier spelling and other keycaps.
    hints.set(id, alias === "enter" ? key.slice(0, baseAt) + alias : key);
  }
  return [...hints.values()];
}

export function isHostActionUnbound(kb: unknown, actionId: string): boolean {
  return hostKeys(kb, actionId)?.length === 0;
}

export function matchesHostKeybinding(kb: any, ev: DecodedKeyEvent, actionId: string): boolean {
  if (!kb) return false;
  const actual = hostKeys(kb, actionId);
  if (actual) {
    if (!actual.length) return false;
    const id = canonicalBinding(ev.canonicalId);
    if (actual.some(key => canonicalBinding(key) === id)) return true;
  }
  if (typeof kb.matchesId === "function") {
    const matched = runWithDiagnostic("keymap:match", `matchesId(${actionId}) threw`, () =>
      Boolean(kb.matchesId(ev.canonicalId, actionId) || (ev.canonicalId.toLowerCase() !== ev.canonicalId && kb.matchesId(ev.canonicalId.toLowerCase(), actionId))),
    );
    if (matched) return true;
  }
  if (typeof kb.matches === "function") {
    const payload = { key: ev.key, id: ev.canonicalId, canonicalId: ev.canonicalId, raw: ev.raw, ctrl: ev.ctrl, shift: ev.shift, alt: ev.alt, super: ev.super, repeat: ev.isRepeat };
    if (runWithDiagnostic("keymap:match", `matches(${actionId}) threw`, () => Boolean(kb.matches(payload, actionId)))) return true;
    if (typeof kb.matchesId !== "function" && typeof kb.keysFor !== "function") {
      if (runWithDiagnostic("keymap:match", `legacy matches(${actionId}) threw`, () => Boolean(kb.matches(ev.raw, actionId)))) return true;
    }
  }
  return false;
}

// The overlay passes keys after collision resolution. Callers formatting a
// single host action can still request the host's two primary shortcuts.
export function formatHostKeyHint(keys: readonly string[]): string;
export function formatHostKeyHint(kb: unknown, actionId: string, fallback: string): string;
export function formatHostKeyHint(kb: unknown, actionId?: string, fallback = ""): string {
  if (actionId === undefined) return Array.isArray(kb) ? uniqueKeyHints(kb).join("/") : "";
  return hostKeys(kb, actionId)?.slice(0, 2).join("/") ?? fallback;
}

const graphemeSegmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

export function deleteLastGrapheme(text: string): string {
  if (!text) return "";
  if (!graphemeSegmenter) return [...text].slice(0, -1).join("");
  const segs = [...graphemeSegmenter.segment(text)].map((s) => s.segment);
  segs.pop();
  return segs.join("");
}

export function extractSearchTextChunk(data: string): string | null {
  return searchText(decodeTerminalInput(data));
}

export function searchText(decoded: DecodedTerminalInput | null): string | null {
  if (!decoded) return null;
  if (decoded.kind === "paste") return decoded.text.replace(/[\r\n\t]+/g, " ");
  if (decoded.kind === "text") return decoded.text;
  if (decoded.kind === "key" && !decoded.ctrl && !decoded.alt && !decoded.super && decoded.text) {
    return decoded.text;
  }
  return null;
}

const ANSI_TOKEN_RE = /\x1b\[[0-9;:?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CLOSING_SGR_RE = /^\x1b\[(?:0|22|23|24|27|28|29|39|49|59)?m$/;
type AnsiSegment = { kind: "ansi"; raw: string } | { kind: "char"; raw: string; width: number };

function segmentAnsiText(text: string): AnsiSegment[] {
  const segments: AnsiSegment[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(ANSI_TOKEN_RE)) {
    const idx = match.index!;
    if (idx > lastIndex) for (const ch of Array.from(text.slice(lastIndex, idx))) segments.push({ kind: "char", raw: ch, width: Bun.stringWidth(ch) });
    segments.push({ kind: "ansi", raw: match[0] });
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < text.length) for (const ch of Array.from(text.slice(lastIndex))) segments.push({ kind: "char", raw: ch, width: Bun.stringWidth(ch) });
  return segments;
}

export const stripAnsi = (text: string): string => text.replace(ANSI_TOKEN_RE, "");
export const visibleWidth = (text: string): number => Bun.stringWidth(text);

export function truncateDisplay(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (Bun.stringWidth(text) <= maxWidth) return text;
  const segments = segmentAnsiText(text);
  if (!segments.some((s) => s.kind === "ansi")) {
    if (maxWidth === 1) return "…";
    let out = "", used = 0;
    for (const seg of segments) {
      if (seg.kind !== "char") continue;
      if (used + seg.width + 1 > maxWidth) break;
      out += seg.raw; used += seg.width;
    }
    return `${out}…`;
  }
  let out = "", used = 0, truncatedAt = segments.length;
  const limit = maxWidth === 1 ? 0 : maxWidth - 1;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.kind === "ansi") { out += seg.raw; continue; }
    if (used + seg.width > limit) { truncatedAt = i; break; }
    out += seg.raw; used += seg.width;
  }
  let trailingResets = "";
  for (let i = truncatedAt; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.kind === "ansi" && ANSI_CLOSING_SGR_RE.test(seg.raw)) trailingResets += seg.raw;
  }
  return `${out}…${trailingResets}`;
}

export function padLeftCell(text: string, width: number): string {
  if (width <= 0) return "";
  const clipped = truncateDisplay(text, width);
  return clipped + " ".repeat(Math.max(0, width - Bun.stringWidth(clipped)));
}

export function padRightCell(text: string, width: number): string {
  if (width <= 0) return "";
  const clipped = truncateDisplay(text, width);
  return " ".repeat(Math.max(0, width - Bun.stringWidth(clipped))) + clipped;
}

export function wrapPlainText(text: string, maxWidth: number, maxLines = 4): string[] {
  const limit = Math.max(8, maxWidth), out: string[] = [];
  for (const raw of (text || "").replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.trimEnd();
    if (!line) { if (out.length > 0 && out.length < maxLines) out.push(""); continue; }
    let cur = "", curWidth = 0;
    for (const seg of segmentAnsiText(line)) {
      if (seg.kind === "ansi") { cur += seg.raw; continue; }
      if (curWidth + seg.width > limit && curWidth > 0) {
        out.push(cur);
        if (out.length >= maxLines) return [...out.slice(0, maxLines - 1), truncateDisplay(`${out[maxLines - 1]}…`, limit)];
        cur = seg.raw; curWidth = seg.width;
      } else { cur += seg.raw; curWidth += seg.width; }
    }
    if (curWidth > 0 || cur) {
      out.push(cur);
      if (out.length > maxLines) return [...out.slice(0, maxLines - 1), truncateDisplay(`${out[maxLines - 1]}…`, limit)];
    }
  }
  return out.length > 0 ? out.slice(0, maxLines) : [""];
}

export interface ScrollWindow { start: number; end: number; hasAbove: boolean; hasBelow: boolean }

export function computeScrollWindow(total: number, selectedIndex: number, maxRows: number): ScrollWindow {
  if (total <= 0 || maxRows <= 0) return { start: 0, end: 0, hasAbove: false, hasBelow: false };
  const visible = Math.max(1, Math.min(total, maxRows)), clampedIndex = Math.max(0, Math.min(total - 1, selectedIndex));
  const start = Math.max(0, Math.min(total - visible, clampedIndex - Math.floor(visible / 2))), end = start + visible;
  return { start, end, hasAbove: start > 0, hasBelow: end < total };
}

import {
  decodeKittyCsiU,
  decodeTerminalInput,
  deleteLastGrapheme,
  extractSearchTextChunk,
  formatHostKeyHint,
  isHostActionUnbound,
  matchesHostKeybinding,
  type DecodedKeyEvent,
  type DecodedKittyKey,
  type DecodedTerminalInput,
  type OverlayActionSpec,
} from "./keymap.ts";

export {
  decodeKittyCsiU,
  decodeTerminalInput,
  deleteLastGrapheme,
  extractSearchTextChunk,
  formatHostKeyHint,
  isHostActionUnbound,
  matchesHostKeybinding,
  type DecodedKeyEvent,
  type DecodedKittyKey,
  type DecodedTerminalInput,
  type OverlayActionSpec,
};

export function parseOverlayKey(data: string, kb?: any): string | null {
  const decoded = decodeTerminalInput(data);
  if (!decoded || decoded.kind !== "key") return null;

  const matchHost = (actions: readonly string[]): boolean => actions.some((a) => matchesHostKeybinding(kb, decoded, a));
  const allUnbound = (actions: readonly string[]): boolean =>
    Boolean(kb && typeof kb.keysFor === "function") && actions.every((a) => isHostActionUnbound(kb, a));

  if (matchHost(["tui.select.cancel", "app.interrupt"])) return "escape";
  if (matchHost(["tui.select.up", "tui.editor.cursorUp"])) return "up";
  if (matchHost(["tui.select.down", "tui.editor.cursorDown"])) return "down";
  if (matchHost(["tui.editor.cursorRight"])) return "right";
  if (matchHost(["tui.editor.cursorLeft"])) return "left";
  if (matchHost(["tui.select.confirm", "tui.input.submit"])) return "enter";
  if (matchHost(["tui.input.tab"])) return "tab";

  // Respect explicit host unbinds for standard navigation/confirm keys when no host match fired.
  if (decoded.key === "escape" && decoded.modifiers === 0) return allUnbound(["tui.select.cancel", "app.interrupt"]) ? null : "escape";
  if (decoded.ctrl && !decoded.shift && !decoded.alt && !decoded.super && decoded.key === "c") return "escape";
  if (decoded.key === "enter") return decoded.modifiers === 0 ? (allUnbound(["tui.select.confirm", "tui.input.submit"]) ? null : "enter") : decoded.canonicalId;
  if (decoded.key === "tab") return decoded.modifiers === 0 ? (allUnbound(["tui.input.tab"]) ? null : "tab") : decoded.canonicalId;
  if (decoded.key === "space" && (decoded.modifiers & ~1) === 0) return "space";
  if (decoded.key === "backspace" && decoded.modifiers === 0) return "backspace";
  if (decoded.key === "delete" && decoded.modifiers === 0) return "delete";
  if ((decoded.key === "up" || decoded.key === "down" || decoded.key === "left" || decoded.key === "right") && decoded.modifiers === 0) {
    return decoded.key;
  }
  if (decoded.modifiers === 0 || (decoded.modifiers === 1 && decoded.key.length === 1)) {
    return decoded.key;
  }
  return decoded.canonicalId;
}

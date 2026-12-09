import { resolveActions } from "./overlay-actions.ts";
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

let activeEnhanceOverlayCount = 0;
export const isEnhanceOverlayActive = (): boolean => activeEnhanceOverlayCount > 0;
export async function withEnhanceOverlayScope<T>(fn: () => Promise<T>): Promise<T> {
  activeEnhanceOverlayCount += 1;
  try { return await fn(); } finally { activeEnhanceOverlayCount = Math.max(0, activeEnhanceOverlayCount - 1); }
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

// Compatibility for callers requesting terminal names. Role Studio itself
// consumes action IDs, so this adapter must not own a second binding policy.
export function parseOverlayKey(data: string, kb?: unknown): string | null {
  const ev = decodeTerminalInput(data);
  if (ev?.kind !== "key") return null;
  const action = resolveActions("role_list", kb).match(data);
  if (action === "escape" || action === "up" || action === "down") return action;
  if (action === "edit" && !["e", "E", "right", "tab"].includes(ev.key)) return "enter";
  if (!action && ["escape", "enter", "tab", "up", "down"].includes(ev.key) && !ev.modifiers) return null;
  return !ev.modifiers || (ev.modifiers === 1 && ev.key.length === 1) ? ev.key : ev.canonicalId;
}

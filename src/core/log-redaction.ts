import { stripVTControlCharacters } from "node:util";

const MASK = "[REDACTED]";
const sensitive = (key: string) =>
  /(?:apikey|accesskey|privatekey|secretkey|secret|token|password|passwd|authorization|cookie)$/i.test(key.replace(/[-_.]/g, ""));

export function redactStructuredValue(value: unknown, depth = 0): unknown {
  if (depth > 64) return MASK;
  if (typeof value === "string") return redactText(value, depth);
  const child = (item: unknown) => redactStructuredValue(item, depth + 1);
  if (Array.isArray(value)) {
    // Header tuples carry a key next to the value. In argv, a named option
    // may occur anywhere, including among unrelated options and their values.
    return value.map((item, i) => {
      const previous = value[i - 1];
      const namedPair = i === 1 && value.length === 2;
      if (typeof previous === "string" && (namedPair || previous.startsWith("--")) && sensitive(previous)) return MASK;
      return child(item);
    });
  }
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const sensitiveName = typeof record.name === "string" && sensitive(record.name);
  return Object.fromEntries(Object.entries(record).map(([key, v]) =>
    [key, sensitive(key) || (key === "value" && sensitiveName) ? MASK : child(v)]));
}

function jsonText(text: string, depth: number): string | undefined {
  if (!/^\s*[\[{]/.test(text)) return;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return; }
  return JSON.stringify(redactStructuredValue(value, depth + 1));
}

// Mixed logs can contain headers, assignments or fragments of pretty JSON.
// Scan across lines. Never resume display inside an unterminated secret.
function endOfValue(text: string, start: number): number {
  const first = text[start];
  if (first === '"' || first === "{" || first === "[") {
    const stack: string[] = [];
    let quote = "";
    for (let i = start; i < text.length; i++) {
      const c = text[i]!;
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = "";
      } else if (c === '"') quote = c;
      else if (c === "{" || c === "[") stack.push(c === "{" ? "}" : "]");
      else if ((c === "}" || c === "]") && stack.pop() !== c) return text.length;
      if (!quote && !stack.length) return i + 1;
    }
    return text.length;
  }
  // A header can carry a scheme, whitespace and folded continuation lines.
  const scheme = /^(?:Bearer|Basic)\s+/i.exec(text.slice(start));
  let end = text.indexOf("\n", start + (scheme?.[0].length ?? 0));
  while (end >= 0 && /[ \t]/.test(text[end + 1] ?? "")) end = text.indexOf("\n", end + 1);
  return end < 0 ? text.length : end;
}

// Index complete containers from the inside out. Failed log prefixes do not
// swallow their children, and an unmatched opening never rescans the suffix.
function jsonSpans(text: string) {
  const ends = new Map<number, number>();
  const scalar = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  const spaces = /[ \t\r\n]*/y;
  const skip = (pos: number) => { spaces.lastIndex = pos; spaces.test(text); return spaces.lastIndex; };
  const token = (pos: number) => {
    scalar.lastIndex = pos;
    return scalar.test(text) ? scalar.lastIndex : -1;
  };
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] !== "[" && text[i] !== "{") continue;
    const object = text[i] === "{", close = object ? "}" : "]";
    let pos = skip(i + 1);
    if (text[pos] === close) { ends.set(i, pos + 1); continue; }
    while (pos < text.length) {
      if (object) {
        if (text[pos] !== '"' || (pos = token(pos)) < 0) break;
        pos = skip(pos);
        if (text[pos] !== ":") break;
        pos = skip(pos + 1);
      }
      pos = ends.get(pos) ?? token(pos);
      if (pos < 0) break;
      pos = skip(pos);
      if (text[pos] === close) { ends.set(i, pos + 1); break; }
      if (text[pos] !== ",") break;
      pos = skip(pos + 1);
    }
  }
  return ends;
}

function redactText(raw: string, depth: number): string {
  const text = stripVTControlCharacters(raw).replace(/\r\n?/g, "\n");
  const json = jsonText(text, depth);
  if (json !== undefined) return json;
  // Keep complete JSONL records opaque to the fallback scanner. In particular
  // an escaped, already-redacted value must not swallow the next diagnostic.
  // Remove input NULs so only placeholders created here can be expanded.
  const records: string[] = [];
  const placeholder = (record: string) => "\0" + (records.push(record) - 1) + "\0";
  const mixed = text.replace(/\0/g, "");
  const spans = jsonSpans(mixed), opening = /[\[{]/g;
  let lines = "", offset = 0, open: RegExpExecArray | null;
  while ((open = opening.exec(mixed))) {
    const end = spans.get(open.index);
    if (end === undefined) continue;
    const record = jsonText(mixed.slice(open.index, end), depth);
    if (record === undefined) continue;
    lines += mixed.slice(offset, open.index) + placeholder(record);
    offset = opening.lastIndex = end;
  }
  lines += mixed.slice(offset);
  // Also recognize escaped keys inside prefixed or incomplete JSON records.
  const fields = /(?<![\w.-])((?:[\w.-]|\\u[\da-f]{4})+)\\*["']?\s*[:=]\s*|(--[\w.-]+)\s+|\b(Bearer|Basic)\s+/gi;
  let result = "", start = 0, match: RegExpExecArray | null;
  while ((match = fields.exec(lines))) {
    const key = (match[1] ?? match[2] ?? "").replace(/\\u([\da-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (!match[3] && !sensitive(key)) continue;
    const quote = lines[fields.lastIndex] === '"' ? '"' : lines[fields.lastIndex] === "'" ? "'" : "";
    result += lines.slice(start, fields.lastIndex) + quote + MASK + quote;
    fields.lastIndex = start = endOfValue(lines, fields.lastIndex);
  }
  return (result + lines.slice(start))
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-[REDACTED]")
    .replace(/((?:https?|postgres(?:ql)?|rediss?|mysql|mongodb(?:\+srv)?|amqps?):\/\/)[^/@\s]+@/gi, "$1[REDACTED]@")
    .replace(/\0(\d+)\0/g, (_, index) => records[Number(index)]!);
}

export function redactTranscriptSecrets(raw: string): string {
  return redactText(raw, 0);
}

// Compact complete JSON records and redact folded headers before locating the
// first record boundary. A closing-only line can belong to the inherited
// fragment. Quotes in diagnostics and balanced progress markers cannot.
export function redactTruncatedTail(text: string) {
  const lines = redactTranscriptSecrets(text).split("\n");
  // Masks and backslash escape pairs are data. Keep them out of delimiter
  // checks without changing the redacted lines that will actually be shown.
  const syntax = lines.map(line => line.replaceAll(MASK, "*").replace(/\\./g, "*"));
  let start = 1;
  while (start < lines.length && /^\s/.test(lines[start]!)) start++;
  for (let i = 0; i < lines.length; i++) {
    // Only an unescaped quote can terminate an inherited string. A locally
    // quoted diagnostic contains its own opening quote and cannot match.
    const close = /^(?:([^"]*)"\s*)?[}\]][\s,}\]]*$/.exec(syntax[i]!.trim());
    if (!close) continue;
    const stringTail = close[1];
    const prefix = syntax.slice(0, i).join("\n");
    // Bracketed tags may occur anywhere in the clipped string, including on
    // its final line. A locally opened container instead owns its closer.
    const structure = stringTail === undefined ? prefix
      : (prefix + "\n" + stringTail).replace(/\[[^\n\[\]{}"]*\]/g, "");
    if (/[\[{]/.test(structure)) break;
    if (stringTail === undefined) {
      const continuation = /^(?:$|\s|["\d,}\]-]|true\b|false\b|null\b)/;
      if (syntax.slice(start, i).some(line => !continuation.test(line))) break;
    }
    start = Math.max(start, i + 1);
    while (start < lines.length && /^[\s,}\]]+$/.test(lines[start]!)) start++;
    break;
  }
  return "…首段已截断并隐藏\n" + lines.slice(start).join("\n");
}

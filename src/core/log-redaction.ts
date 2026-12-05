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
  if (first === '"' || first === "'" || first === "{" || first === "[") {
    const stack: string[] = [];
    let quote = "";
    for (let i = start; i < text.length; i++) {
      const c = text[i]!;
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = "";
      } else if (c === '"' || c === "'") quote = c;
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
  // Some loggers prefix or suffix a structured record with plain text. Use
  // the same balanced-value scanner as the fallback and advance once per span.
  const opening = /[\[{]/g;
  let lines = "", offset = 0, open: RegExpExecArray | null;
  while ((open = opening.exec(mixed))) {
    const end = endOfValue(mixed, open.index);
    const record = jsonText(mixed.slice(open.index, end), depth);
    if (record !== undefined) {
      lines += mixed.slice(offset, open.index) + placeholder(record);
      offset = end;
    }
    opening.lastIndex = end;
  }
  lines = (lines + mixed.slice(offset)).split("\n").map(line => {
    const record = jsonText(line, depth);
    return record === undefined ? line : placeholder(record);
  }).join("\n");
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
    .replace(/(https?:\/\/)[^/@\s]+@/gi, "$1[REDACTED]@")
    .replace(/\0(\d+)\0/g, (_, index) => records[Number(index)]!);
}

export function redactTranscriptSecrets(raw: string): string {
  return redactText(raw, 0);
}

// A byte window may start in a header, a quoted value or a pretty JSON
// object. Drop the partial record. If later lines close an orphaned object,
// everything through that closing line is ambiguous too.
export function redactTruncatedTail(text: string) {
  const lines = text.split("\n");
  let start = 1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!/["}\]]/.test(line)) continue;
    try { JSON.parse(line); }
    catch { start = i + 1; }
  }
  const boundary = lines[start - 1] ?? "";
  const closed = /[}\]]\s*$/.test(boundary);
  if (!closed && boundary.includes('"')) return "…截断处的结构化记录不完整，已隐藏";
  // Scrub before dropping a possible folded continuation, so a header and
  // its following credential can never be separated by the cut.
  const safe = redactTranscriptSecrets(lines.slice(start).join("\n")).split("\n");
  if (!closed) safe.shift();
  while (safe.length && /^\s/.test(safe[0]!)) safe.shift();
  return "…首段已截断并隐藏\n" + safe.join("\n");
}

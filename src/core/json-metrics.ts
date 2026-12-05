// Dotted selectors are shared by gate receipts, command observations and assertions.
// Exclude ambiguous paths instead of letting a literal "a.b" hide {a: {b: ...}}.
export function numericMetrics(document: unknown): Record<string, number> {
  const fields = new Map<string, number>();
  const stack = [{ path: "", value: document }];
  while (stack.length) {
    const { path, value } = stack.pop()!;
    if (typeof value === "number" && Number.isFinite(value) && path) fields.set(path, value);
    if (!value || typeof value !== "object") continue;
    for (const [key, child] of Object.entries(value)) {
      if (!key || key.includes(".")) continue;
      stack.push({ path: path ? `${path}.${key}` : key, value: child });
    }
  }
  return Object.fromEntries(fields);
}

// A command can emit a single JSON document, with optional log lines around a compact result.
export function commandJson(stdout: string): unknown {
  const text = stdout.trim();
  try { return JSON.parse(text); } catch {}
  let found: unknown;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trimStart().startsWith("{")) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; }
    if (found !== undefined) return undefined;
    found = value;
  }
  return found;
}

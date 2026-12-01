import type { ExternalSourceRecord, ObservedToolCall, VerifiedFact } from "./types.ts";

const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"'`)\]}]+/gi;
const MD_LINK_REF_RE = /^\[[^\]]+\]\((https?:\/\/[^)\s]+)\)(?:\s+([\s\S]+))?$/i;
const DIRECT_URL_REF_RE = /^[`"']?(https?:\/\/[^\s"'`<>]+)[`"']?(?:\s+([\s\S]+))?$/i;
const CANONICAL_TEXT_RE = /(?:^|\n)\s*(?:Canonical URL|Final URL|Redirected to|Resolved URL|Location|This version)\s*:\s*(https?:\/\/[^\s<>"'`)\]]+)/i;
const CANONICAL_HTML_RE = /<link[^>]+rel=["']canonical["'][^>]+href=["'](https?:\/\/[^"']+)["']/i;
const SHELL_HTTP_RE = /\b(?:curl|wget|http|xh|lynx|w3m)\b|\b(?:python3?|node|bun)\b[\s\S]*(?:urllib|requests|httpx|fetch\(|http\.get)/i;
const SHELL_WRITES_FILE_RE = /(?:^|\s)(?:-o|--output|-O)(?:\s|=)|(?<![2&])>\s*\S+/;
const SEARCH_TOOL_NAMES = new Set(["web_search", "search_web"]);
const READ_URL_KEYS = ["url", "uri", "href", "path", "file_path", "filePath"] as const;
const THIN_PAGE_READ_CHARS = 1000;
const THIN_HTTP_FETCH_CHARS = 200;

const SHELL_FOR_LOOP_RE = /\bfor\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([^;\n]+);/g;

export function normalizeExternalUrl(raw: string): { full: string; base: string } | null {
  let s = raw.trim().replace(/^[`"'(<[]+|[`"'<>)\]]+$/g, "").replace(/[.,;!?]+$/g, "");
  s = s.replace(/:(?:raw|summary)$/i, "").replace(/^(https?:\/\/[^/]+\/[^\s#?]*?):\d+(?:-\d+)?(?=$|#)/i, "$1");
  if (!/^https?:\/\//i.test(s) || /\$[A-Za-z_{]/.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const full = u.toString();
    u.hash = "";
    const rawBase = u.toString();
    const base = u.pathname.length > 1 && !u.search && rawBase.endsWith("/") ? rawBase.slice(0, -1) : rawBase;
    return { full, base };
  } catch { return null; }
}

export function extractExternalUrlRef(rawRef: string): { url: string; base: string; sectionHint?: string } | null {
  const trimmed = rawRef.trim();
  const m = MD_LINK_REF_RE.exec(trimmed) ?? DIRECT_URL_REF_RE.exec(trimmed);
  if (!m?.[1]) return null;
  const norm = normalizeExternalUrl(m[1]);
  if (!norm) return null;
  const sectionHint = m[2]?.trim();
  return { url: norm.full, base: norm.base, ...(sectionHint ? { sectionHint } : {}) };
}

function detectCanonicalUrl(requestedUrl: string, rawText: string, details?: Record<string, unknown>): string | undefined {
  const reqNorm = normalizeExternalUrl(requestedUrl), candidates: string[] = [];
  if (details) for (const k of ["canonicalUrl", "finalUrl", "redirectUrl", "resolvedUrl", "url"] as const) if (typeof details[k] === "string") candidates.push(details[k]!);
  const tMatch = CANONICAL_TEXT_RE.exec(rawText)?.[1]; if (tMatch) candidates.push(tMatch);
  const hMatch = CANONICAL_HTML_RE.exec(rawText)?.[1]; if (hMatch) candidates.push(hMatch);
  for (const cand of candidates) { const norm = normalizeExternalUrl(cand); if (norm && reqNorm && norm.base !== reqNorm.base) return norm.full; }
  return undefined;
}
function collectUrlsFromValue(val: unknown, out: Set<string>, depth = 0): void {
  if (depth > 4 || out.size >= 24 || val == null) return;
  if (typeof val === "string") {
    for (const m of val.matchAll(URL_IN_TEXT_RE)) { const norm = normalizeExternalUrl(m[0]); if (norm) out.add(norm.full); if (out.size >= 24) break; }
    return;
  }
  if (Array.isArray(val)) { for (const item of val) collectUrlsFromValue(item, out, depth + 1); return; }
  if (typeof val === "object") for (const v of Object.values(val as Record<string, unknown>)) collectUrlsFromValue(v, out, depth + 1);
}
export function extractExternalSourcesFromTool(input: {
  toolName: string; args: unknown; rawText: string; details?: Record<string, unknown>; toolCallId: string; accessedAt: string;
}): ExternalSourceRecord[] {
  const { toolName, args, rawText, details, toolCallId, accessedAt } = input;
  const rec = typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  if (SEARCH_TOOL_NAMES.has(toolName)) {
    const query = ([rec.query, rec.q, rec.pattern].find((v): v is string => typeof v === "string" && Boolean(v.trim())) ?? "").trim();
    const urls = new Set<string>(); collectUrlsFromValue(details, urls); collectUrlsFromValue(rawText, urls);
    return [...urls].map((url) => ({ url, accessedAt, toolCallId, toolName, kind: "search" as const, ...(query ? { query } : {}) }));
  }
  if (toolName === "bash") {
    const cmd = [rec.command, rec.cmd].find((v): v is string => typeof v === "string" && Boolean(v.trim()))?.trim() ?? "";
    if (!cmd || !SHELL_HTTP_RE.test(cmd)) return [];
    const urls = new Set<string>(); collectUrlsFromValue(cmd, urls);
    for (const m of cmd.matchAll(SHELL_FOR_LOOP_RE)) {
      const varName = m[1]!, vals = m[2]!.trim().split(/\s+/).map((v) => v.replace(/^["']|["']$/g, "")).filter(Boolean).slice(0, 16);
      const varRe = new RegExp(`\\$(?:\\{${varName}\\}|${varName})\\b`, "g");
      if (varRe.test(cmd)) for (const val of vals) collectUrlsFromValue(cmd.replace(varRe, val), urls);
    }
    const writesFile = SHELL_WRITES_FILE_RE.test(cmd); const bodyChars = rawText.length;
    return [...urls].map((url) => { const canonicalUrl = detectCanonicalUrl(url, rawText, details); return { url, ...(canonicalUrl ? { canonicalUrl } : {}), accessedAt, toolCallId, toolName, kind: "http_fetch" as const, ...(!writesFile ? { bodyChars, ...(bodyChars < THIN_HTTP_FETCH_CHARS ? { thinContent: true } : {}) } : {}) }; });
  }
  const directUrls = new Set<string>();
  for (const k of READ_URL_KEYS) if (typeof rec[k] === "string") { const n = normalizeExternalUrl(rec[k]!); if (n) directUrls.add(n.full); }
  for (const k of ["urls", "paths"] as const) if (Array.isArray(rec[k])) for (const it of rec[k] as unknown[]) if (typeof it === "string") { const n = normalizeExternalUrl(it); if (n) directUrls.add(n.full); }
  if (directUrls.size === 0) return [];
  const bodyChars = rawText.length;
  return [...directUrls].map((url) => { const canonicalUrl = detectCanonicalUrl(url, rawText, details); return { url, ...(canonicalUrl ? { canonicalUrl } : {}), accessedAt, toolCallId, toolName, kind: "page_read" as const, bodyChars, ...(bodyChars < THIN_PAGE_READ_CHARS ? { thinContent: true } : {}) }; });
}

export function collectObservedExternalSources(calls: readonly ObservedToolCall[]): ExternalSourceRecord[] {
  const byKey = new Map<string, ExternalSourceRecord>();
  for (const c of calls) {
    if (c.isError || (typeof c.exitCode === "number" && c.exitCode !== 0) || !c.externalSources?.length) continue;
    for (const src of c.externalSources) {
      const norm = normalizeExternalUrl(src.url);
      if (!norm) continue;
      const key = `${norm.base}\0${src.kind === "search" ? "search" : "fetched"}`;
      const prev = byKey.get(key);
      if (!prev || (prev.thinContent && !src.thinContent) || (src.bodyChars ?? 0) > (prev.bodyChars ?? 0) || (!prev.canonicalUrl && src.canonicalUrl)) {
        byKey.set(key, { ...src, url: norm.full, ...(!src.canonicalUrl && prev?.canonicalUrl ? { canonicalUrl: prev.canonicalUrl } : {}) });
      }
    }
  }
  const fetchedBases = new Set([...byKey.values()].filter((s) => s.kind !== "search").flatMap((s) => [normalizeExternalUrl(s.url)?.base, s.canonicalUrl ? normalizeExternalUrl(s.canonicalUrl)?.base : undefined].filter((v): v is string => Boolean(v))));
  return [...byKey.values()].filter((s) => s.kind !== "search" || !fetchedBases.has(normalizeExternalUrl(s.url)?.base ?? ""));
}

export function verifyExternalEvidenceRef(input: {
  rawRef: string; label: string; basis?: VerifiedFact["basis"];
  sources: readonly ExternalSourceRecord[]; validCallIds: readonly string[];
}): { isExternal: false } | { isExternal: true; source: ExternalSourceRecord; thinWarning?: string } {
  const parsed = extractExternalUrlRef(input.rawRef);
  if (!parsed) return { isExternal: false };
  const matchesSource = (s: ExternalSourceRecord): boolean => {
    const u = normalizeExternalUrl(s.url), c = s.canonicalUrl ? normalizeExternalUrl(s.canonicalUrl) : null;
    return Boolean((u && (u.full === parsed.url || u.base === parsed.base)) || (c && (c.full === parsed.url || c.base === parsed.base)));
  };
  const fetched = input.sources.find((s) => s.kind !== "search" && !s.thinContent && matchesSource(s))
    ?? input.sources.find((s) => s.kind !== "search" && matchesSource(s));
  if (fetched) {
    const thinWarning = fetched.thinContent && input.basis !== "executor_inference"
      ? `Thin external read (${fetched.bodyChars ?? 0} chars) cited for ${input.label} (${fetched.url}) — confirm normative text was retrieved rather than a truncated TOC/header.`
      : undefined;
    return { isExternal: true, source: fetched, ...(thinWarning ? { thinWarning } : {}) };
  }
  const searchHit = input.sources.find((s) => s.kind === "search" && matchesSource(s));
  if (searchHit) {
    if (input.basis === "executor_inference") return { isExternal: true, source: searchHit };
    throw new Error(`Search-snippet-only URL "${parsed.url}" for ${input.label} — web_search snippets alone are not full-text proof; open the primary source via read/fetch/curl first (or mark basis="executor_inference" and disclose in openRisks).`);
  }
  const observedUrls = [...new Set(input.sources.filter((s) => s.kind !== "search").map((s) => s.url))];
  const hint = observedUrls.length > 0
    ? `observed fetched URLs: ${observedUrls.join(", ")}`
    : (input.validCallIds.length > 0 ? `no external URL was fetched in this turn; valid toolCallIds: ${input.validCallIds.join(", ")}` : "fetch the primary source in this turn first");
  throw new Error(`Unverified external URL "${parsed.url}" for ${input.label} (${hint}).`);
}

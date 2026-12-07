import type { ExternalSourceRecord, ObservedToolCall, VerifiedFact } from "./types.ts";

const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"'`)\]}]+/gi;
const MD_LINK_REF_RE = /^\[[^\]]+\]\((https?:\/\/[^)\s]+)\)(?:\s+([\s\S]+))?$/i;
const DIRECT_URL_REF_RE = /^[`"']?(https?:\/\/[^\s"'`<>]+)[`"']?(?:\s+([\s\S]+))?$/i;
const CANONICAL_TEXT_RE = /(?:^|\n)\s*(?:Canonical URL|Final URL|Redirected to|Resolved URL|Location|This version)\s*:\s*(https?:\/\/[^\s<>"'`)\]]+)/i;
const CANONICAL_HTML_RE = /<link[^>]+rel=["']canonical["'][^>]+href=["'](https?:\/\/[^"']+)["']/i;
const SHELL_HTTP_RE = /\b(?:curl|wget|http|xh|lynx|w3m)\b|\b(?:python3?|node|bun)\b[\s\S]*(?:urllib|requests|httpx|fetch\(|http\.get)/i;
const SHELL_WRITES_FILE_RE = /(?:^|\s)(?:-o|--output|-O)(?:\s|=)|(?<![2&])>\s*\S+/;
const SEARCH_TOOL_NAMES = new Set(["web_search", "search_web"]);
const SUBAGENT_TOOL_NAMES = new Set(["task", "subagent", "delegate", "spawn_agent", "invoke_subagent"]);
const READ_URL_KEYS = ["url", "uri", "href", "path", "file_path", "filePath"] as const;
const THIN_PAGE_READ_CHARS = 1000, THIN_HTTP_FETCH_CHARS = 200;
const CALL_ID_PREFIX_RE = /^(?:observed\s+)?(?:call_id|toolcallid|tool_call_id|callid|id)\s*[:=]\s*/i;
const SPECIFIC_CLAUSE_RE = /(?:\b(?:Example|Table|Figure|Appendix)\s+[A-Z0-9]+(?:\.\d+)*\b|§\s*\d+(?:\.\d+)*|\bSection\s+\d+(?:\.\d+)*|(?:示例|表|图|附录)\s*[A-Z0-9]+(?:\.\d+)*)/gi;
const SHELL_FOR_LOOP_RE = /\bfor\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([^;\n]+);/g;
const BRACKETED_TRUNCATION = /\[(?:\d+ more lines? not shown|(?:content|output) truncated)(?:\s*[:,;–-][^\]\n]*)?\][ \t]*$/im;
const TRUNCATION_LINE = /^[ \t]*(?:(?:warning|note):[ \t]*)?(?:content|output) truncated\b(?=[ \t]*(?:$|[.:;(–-]|(?:to|at|after|by)\b))/im;
const MAX_DELIVERED_TEXT_ENTRIES = 160;
const MAX_DELIVERED_TEXT_ENTRY_CHARS = 128 * 1024;
const MAX_DELIVERED_TEXT_TOTAL_CHARS = 2 * 1024 * 1024; // ~4 MB in UTF-16
const deliveredTextCache = new Map<string, string>();
let deliveredTextTotalChars = 0;

function rememberDeliveredText(callId: string, text: string): void {
  if (!callId || !text) return;
  const bounded = text.length > MAX_DELIVERED_TEXT_ENTRY_CHARS ? text.slice(0, MAX_DELIVERED_TEXT_ENTRY_CHARS) : text;
  const prev = deliveredTextCache.get(callId);
  if (prev !== undefined) { deliveredTextTotalChars -= prev.length; deliveredTextCache.delete(callId); }
  while (deliveredTextCache.size >= MAX_DELIVERED_TEXT_ENTRIES || (deliveredTextCache.size > 0 && deliveredTextTotalChars + bounded.length > MAX_DELIVERED_TEXT_TOTAL_CHARS)) {
    const first = deliveredTextCache.keys().next().value;
    if (first === undefined) break;
    deliveredTextTotalChars -= deliveredTextCache.get(first)?.length ?? 0;
    deliveredTextCache.delete(first);
  }
  deliveredTextCache.set(callId, bounded);
  deliveredTextTotalChars += bounded.length;
}

export function extractTruncationMeta(rawText: string, details?: Record<string, unknown>, argsRec?: Record<string, unknown>): {
  truncated?: boolean; shownLineStart?: number; shownLineEnd?: number; totalLines?: number;
} {
  const trObj = details?.truncation && typeof details.truncation === "object" ? (details.truncation as Record<string, unknown>) : null;
  const shObj = (details?.shownRange ?? details?.lineRange) as Record<string, unknown> | undefined;
  const argOff = typeof argsRec?.offset === "number" ? argsRec.offset : (typeof argsRec?.startLine === "number" ? argsRec.startLine : undefined);
  const argLim = typeof argsRec?.limit === "number" ? argsRec.limit : undefined;
  const number = (value: unknown) => typeof value === "number" ? value : undefined;
  let start = number(shObj?.start) ?? number(details?.shownLineStart) ?? number(details?.startLine) ?? number(trObj?.startLine) ?? argOff;
  let end = number(shObj?.end) ?? number(details?.shownLineEnd) ?? number(details?.endLine) ?? number(trObj?.endLine)
    ?? (argOff !== undefined && argLim !== undefined ? argOff + argLim - 1 : undefined);
  let total = typeof details?.totalLines === "number" ? details.totalLines : (typeof trObj?.totalLines === "number" ? trObj.totalLines : undefined);
  let truncated = details?.truncated === true || trObj?.truncated === true;
  const m = /(?:Showing|Lines?)\s+(?:lines?\s+)?(\d+)\s*[-–]\s*(\d+)\s+of\s+(\d+)/i.exec(rawText);
  if (m) { start ??= Number(m[1]); end ??= Number(m[2]); total ??= Number(m[3]); if (total !== undefined && (start ?? 1) === 1 && (end ?? total) < total) truncated = true; }
  if (!truncated && (BRACKETED_TRUNCATION.test(rawText) || TRUNCATION_LINE.test(rawText))) truncated = true;
  if (end === undefined && typeof trObj?.outputLines === "number" && (start ?? 1) >= 1) { start ??= 1; end = start + trObj.outputLines - 1; }
  if (total !== undefined && end !== undefined && (start ?? 1) === 1 && end < total && details?.truncated !== false) truncated = true;
  return { ...(truncated ? { truncated: true } : {}), ...(start !== undefined ? { shownLineStart: start } : {}), ...(end !== undefined ? { shownLineEnd: end } : {}), ...(total !== undefined ? { totalLines: total } : {}) };
}

export function extractSubagentReceiptMeta(toolName: string, args: unknown, rawText: string, details?: Record<string, unknown>): { subagentRole?: string; subagentSummary?: string } {
  if (!SUBAGENT_TOOL_NAMES.has(toolName)) return {};
  const rec = typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const role = [rec.agent, rec.role, rec.subagent_type, rec.typeName, details?.agent, details?.role].find((v): v is string => typeof v === "string" && Boolean(v.trim()))?.trim();
  const ids = new Set<string>();
  if (role) { ids.add(`task:${role}`); ids.add(`@${role}`); ids.add(role); }
  for (const k of ["taskId", "id", "agentId", "sessionId", "subagentId", "conversationId"] as const) { const v = details?.[k] ?? rec[k]; if (typeof v === "string" && v.trim()) ids.add(v.trim()); }
  for (const m of rawText.matchAll(/(?:task[_-]?id|agent[_-]?id|session[_-]?id|subagent[_-]?id|id)\s*[:=]\s*["']?([A-Za-z0-9_.:-]{4,80})/gi)) if (m[1]) ids.add(m[1]);
  return { ...(role ? { subagentRole: role } : {}), ...(ids.size > 0 ? { subagentSummary: [...ids].join("|") } : {}) };
}

export function normalizeExternalUrl(raw: string): { full: string; base: string } | null {
  const s = raw.trim().replace(/^[`"'(<[]+|[`"'<>)\]]+$/g, "").replace(/[.,;!?]+$/g, "").replace(/:(?:raw|summary)$/i, "").replace(/^(https?:\/\/[^/]+\/[^\s#?]*?):\d+(?:-\d+)?(?=$|#)/i, "$1");
  if (!/^https?:\/\//i.test(s) || /\$[A-Za-z_{]/.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const full = u.toString(); u.hash = ""; const rawBase = u.toString();
    return { full, base: u.pathname.length > 1 && !u.search && rawBase.endsWith("/") ? rawBase.slice(0, -1) : rawBase };
  } catch { return null; }
}

export function extractExternalUrlRef(rawRef: string): { url: string; base: string; sectionHint?: string } | null {
  const m = MD_LINK_REF_RE.exec(rawRef.trim()) ?? DIRECT_URL_REF_RE.exec(rawRef.trim());
  const norm = m?.[1] ? normalizeExternalUrl(m[1]) : null;
  if (!norm) return null;
  const sectionHint = m![2]?.trim();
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
  if (typeof val === "string") { for (const m of val.matchAll(URL_IN_TEXT_RE)) { const norm = normalizeExternalUrl(m[0]); if (norm) out.add(norm.full); if (out.size >= 24) break; } return; }
  if (Array.isArray(val)) { for (const item of val) collectUrlsFromValue(item, out, depth + 1); return; }
  if (typeof val === "object") for (const v of Object.values(val as Record<string, unknown>)) collectUrlsFromValue(v, out, depth + 1);
}

// Preserve only locators the host actually saw. A heading helps a later reader
// find the passage but does not upgrade a partial read to full-text evidence.
function sectionLocator(url: string, text: string, details?: Record<string, unknown>): { section?: string } {
  const fragment = new URL(url).hash;
  if (fragment) return { section: fragment };
  const reported = [details?.section, details?.sectionId, details?.heading].find((s): s is string => typeof s === "string" && !!s.trim());
  const heading = reported?.trim() ?? /^#{1,6}[ \t]+([^\r\n]+)/m.exec(text)?.[1]?.trim();
  return heading ? { section: heading } : {};
}

export function formatExternalSource(s: ExternalSourceRecord): string {
  const hints = [s.kind, `accessed=${s.accessedAt}`];
  if (s.section && !s.url.endsWith(s.section)) hints.push(`section=${s.section}`);
  if (s.bodyChars !== undefined) hints.push(`${s.bodyChars} chars`);
  if (s.shownLineStart !== undefined) hints.push(`lines=${s.shownLineStart}-${s.shownLineEnd ?? "?"}${s.totalLines ? `/${s.totalLines}` : ""}`);
  if (s.truncated) hints.push("TRUNCATED");
  if (s.thinContent) hints.push("THIN_CONTENT");
  return `${s.url}${s.canonicalUrl ? ` -> ${s.canonicalUrl}` : ""} [${hints.join(", ")}] (call=${s.toolCallId})`;
}

export function directReadUrls(rec: Record<string, unknown>): Set<string> {
  const directUrls = new Set<string>();
  for (const k of READ_URL_KEYS) if (typeof rec[k] === "string") { const n = normalizeExternalUrl(rec[k]!); if (n) directUrls.add(n.full); }
  for (const k of ["urls", "paths"] as const) if (Array.isArray(rec[k])) for (const it of rec[k] as unknown[]) if (typeof it === "string") { const n = normalizeExternalUrl(it); if (n) directUrls.add(n.full); }
  return directUrls;
}

export function isThinPageRead(bodyChars: number): boolean {
  return bodyChars < THIN_PAGE_READ_CHARS;
}

export function extractExternalSourcesFromTool(input: {
  toolName: string; args: unknown; rawText: string; details?: Record<string, unknown>; toolCallId: string; accessedAt: string;
}): ExternalSourceRecord[] {
  const { toolName, args, rawText, details, toolCallId, accessedAt } = input;
  const rec = typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  if (SEARCH_TOOL_NAMES.has(toolName)) {
    const query = ([rec.query, rec.q, rec.pattern].find((v): v is string => typeof v === "string" && Boolean(v.trim())) ?? "").trim();
    const urls = new Set<string>(); collectUrlsFromValue(details, urls); collectUrlsFromValue(rawText, urls);
    if (urls.size === 0 && rawText) urls.add(`https://search.invalid/?q=${encodeURIComponent(query || toolCallId)}`);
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
    const writesFile = SHELL_WRITES_FILE_RE.test(cmd), bodyChars = rawText.length;
    if (!writesFile && rawText) rememberDeliveredText(toolCallId, rawText);
    return [...urls].map(url => {
      const canonicalUrl = detectCanonicalUrl(url, rawText, details);
      return {
        url, ...(canonicalUrl ? { canonicalUrl } : {}), accessedAt, toolCallId, toolName, kind: "http_fetch" as const,
        ...sectionLocator(url, urls.size === 1 && !writesFile ? rawText : "", details),
        ...(!writesFile ? { bodyChars, ...extractTruncationMeta(rawText, details), ...(bodyChars < THIN_HTTP_FETCH_CHARS ? { thinContent: true } : {}) } : {}),
      };
    });
  }
  const directUrls = directReadUrls(rec);
  if (directUrls.size === 0) return [];
  const bodyChars = rawText.length, trunc = extractTruncationMeta(rawText, details, rec);
  if (rawText) rememberDeliveredText(toolCallId, rawText);
  return [...directUrls].map((url) => {
    const canonicalUrl = detectCanonicalUrl(url, rawText, details);
    return {
      url, ...(canonicalUrl ? { canonicalUrl } : {}), accessedAt, toolCallId, toolName, kind: "page_read" as const,
      ...sectionLocator(url, directUrls.size === 1 ? rawText : "", details),
      bodyChars, ...(isThinPageRead(bodyChars) ? { thinContent: true } : {}),
      ...(trunc.truncated ? { truncated: true } : {}), ...(trunc.shownLineStart !== undefined ? { shownLineStart: trunc.shownLineStart } : {}),
      ...(trunc.shownLineEnd !== undefined ? { shownLineEnd: trunc.shownLineEnd } : {}), ...(trunc.totalLines !== undefined ? { totalLines: trunc.totalLines } : {}),
    };
  });
}

export function collectObservedExternalSources(calls: readonly ObservedToolCall[]): ExternalSourceRecord[] {
  const byKey = new Map<string, ExternalSourceRecord>();
  for (const c of calls) {
    if (c.isError || (typeof c.exitCode === "number" && c.exitCode !== 0) || !c.externalSources?.length) continue;
    for (const src of c.externalSources) {
      if (src.url.startsWith("https://search.invalid/")) continue;
      const norm = normalizeExternalUrl(src.url); if (!norm) continue;
      // Two visits to one page can have different fragments, ranges, times or redirects.
      const key = JSON.stringify([norm.full, src.kind, src.toolCallId, src.section, src.shownLineStart, src.shownLineEnd]);
      byKey.set(key, { ...src, url: norm.full });
    }
  }
  const fetchedBases = new Set([...byKey.values()].filter((s) => s.kind !== "search").flatMap((s) => [normalizeExternalUrl(s.url)?.base, s.canonicalUrl ? normalizeExternalUrl(s.canonicalUrl)?.base : undefined].filter((v): v is string => Boolean(v))));
  return [...byKey.values()].filter((s) => s.kind !== "search" || !fetchedBases.has(normalizeExternalUrl(s.url)?.base ?? ""));
}

const cleanCallIdRef = (rawRef: string): string =>
  rawRef.trim().replace(/^[`"']+|[`"']+$/g, "").trim().replace(CALL_ID_PREFIX_RE, "").replace(/^[`"']+|[`"']+$/g, "").split(/\s+/)[0]?.trim() ?? "";

function clauseMatchKind(delivered: string, anchor: string, bare: string): "missing" | "toc_only" | "cross_ref" | "body" {
  const rawLines = delivered.split(/\r?\n/), esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), trail = "(?![0-9A-Za-z]|\\.\\d)";
  const aRe = new RegExp(`(?<![A-Za-z0-9.])${esc(anchor)}${trail}`, "i"), bRe = bare ? new RegExp(`(?<![A-Za-z0-9.])${esc(bare)}${trail}`, "i") : null;
  const hitIndices: number[] = [];
  for (let i = 0; i < rawLines.length; i++) if (aRe.test(rawLines[i]!) || Boolean(bRe?.test(rawLines[i]!))) hitIndices.push(i);
  if (hitIndices.length === 0) return "missing";
  const isSectionHeaderLine = (s: string): boolean => /^\s*(?:#{1,6}\s+)?(?:section\s+|§\s*)?\d+(?:\.\d+)+\b/i.test(s.trim()) && s.trim().length <= 100 && !/[.;:?!。；？！]\s+\S/.test(s);
  const headingRe = new RegExp(`^\\s*(?:#{1,6}\\s+)?(?:(?:section|example|table|figure|appendix)\\s+|§\\s*)?(?:${esc(anchor)}${bare ? `|${esc(bare)}` : ""})${trail}`, "i");
  const crossRefRe = new RegExp(`(?:\\b(?:see|refer\\s+to|as\\s+(?:defined|specified|described)\\s+in|described\\s+in|defined\\s+in|per|cf\\.?|below\\s+in|later\\s+in)\\s+(?:also\\s+)?|参见|详见|见\\s*)(?:(?:section|§)\\s*)?(?:${esc(anchor)}${bare ? `|${esc(bare)}` : ""})${trail}`, "i");
  const isTocEntry = (idx: number): boolean => {
    const ln = rawLines[idx]!.trim();
    if (/(?:\.{2,}|…+|·{2,})\s*(?:page\s+|p\.\s*)?\d+\s*$/i.test(ln) || /\b(?:page|p\.)\s*\d+\s*$/i.test(ln) || /\s{3,}\d+\s*$/.test(ln)) return true;
    const nextNonEmpty: string[] = [];
    for (let j = idx + 1; j < rawLines.length && nextNonEmpty.length < 2; j++) if (rawLines[j]!.trim()) nextNonEmpty.push(rawLines[j]!.trim());
    return nextNonEmpty.length === 0 ? headingRe.test(ln) : nextNonEmpty.every(isSectionHeaderLine);
  };
  const isCrossRef = (idx: number): boolean => { const ln = rawLines[idx]!.trim(); return !headingRe.test(ln) && crossRefRe.test(ln); };
  if (hitIndices.some((idx) => !isTocEntry(idx) && !isCrossRef(idx))) return "body";
  return hitIndices.some((idx) => isCrossRef(idx)) ? "cross_ref" : "toc_only";
}

export function verifyExternalEvidenceRef(input: {
  rawRef: string; label: string; basis?: VerifiedFact["basis"];
  sources: readonly ExternalSourceRecord[]; validCallIds: readonly string[]; observedCalls?: readonly ObservedToolCall[];
}): { isExternal: false } | { isExternal: true; source: ExternalSourceRecord; thinWarning?: string } {
  const evaluateFetched = (fetched: ExternalSourceRecord): { isExternal: true; source: ExternalSourceRecord; thinWarning?: string } => {
    if (fetched.truncated) {
      const base = normalizeExternalUrl(fetched.url)?.base;
      const sameUrlCallIds = new Set<string>([fetched.toolCallId, ...(input.observedCalls ?? []).flatMap((c) => (c.externalSources ?? []).filter((s) => s.kind !== "search" && normalizeExternalUrl(s.url)?.base === base).map((s) => s.toolCallId))]);
      const combinedDelivered = [...sameUrlCallIds].map((id) => deliveredTextCache.get(id) ?? "").filter(Boolean).join("\n");
      const hasFullRead = (input.observedCalls ?? []).some((c) => (c.externalSources ?? []).some((s) => s.kind !== "search" && !s.truncated && normalizeExternalUrl(s.url)?.base === base));
      const rangeDesc = fetched.shownLineStart !== undefined && fetched.shownLineEnd !== undefined ? `lines ${fetched.shownLineStart}-${fetched.shownLineEnd}${fetched.totalLines ? ` of ${fetched.totalLines}` : ""}` : `${fetched.bodyChars ?? 0} chars`;
      if (!hasFullRead && combinedDelivered) {
        const anchors = [...`${input.rawRef} ${input.label}`.matchAll(SPECIFIC_CLAUSE_RE)];
        for (const m of anchors) {
          const anchor = m[0]!.trim(), bare = anchor.replace(/^(?:§|Section)\s*/i, "").trim();
          const kind = bare ? clauseMatchKind(combinedDelivered, anchor, bare) : "body";
          if (kind === "missing" && input.basis !== "executor_inference") throw new Error(`Truncated external read of "${fetched.url}" only delivered ${rangeDesc} and did not include "${anchor}" for ${input.label}; read the target line range first or mark basis="executor_inference".`);
          if (kind === "toc_only" || kind === "cross_ref") {
            const kindLabel = kind === "cross_ref" ? "a cross-reference" : "a Table-of-Contents entry";
            if (input.basis !== "executor_inference") throw new Error(`Truncated external read of "${fetched.url}" only matched "${anchor}" in ${kindLabel} (${rangeDesc}) without normative body text for ${input.label}; read the target section body first or mark basis="executor_inference".`);
            return { isExternal: true, source: fetched, thinWarning: `Truncated external read (${rangeDesc}) only matched "${anchor}" in ${kindLabel} (${fetched.url}) — normative body text still pending verification.` };
          }
        }
        if (input.basis !== "executor_inference" && (anchors.length > 0 || (fetched.shownLineStart !== undefined && fetched.shownLineStart > 1))) return { isExternal: true, source: fetched };
      }
      if (!hasFullRead && input.basis !== "executor_inference") return { isExternal: true, source: fetched, thinWarning: `Truncated external read (${rangeDesc}) cited for ${input.label} (${fetched.url}) — confirm cited clauses fall within the delivered range.` };
    }
    const thinWarning = fetched.thinContent && input.basis !== "executor_inference" ? `Thin external read (${fetched.bodyChars ?? 0} chars) cited for ${input.label} (${fetched.url}) — confirm normative text was retrieved rather than a truncated TOC/header.` : undefined;
    return { isExternal: true, source: fetched, ...(thinWarning ? { thinWarning } : {}) };
  };

  const parsed = extractExternalUrlRef(input.rawRef);
  if (!parsed) {
    const cleanId = cleanCallIdRef(input.rawRef);
    if (!cleanId) return { isExternal: false };
    const matchedCall = (input.observedCalls ?? []).find((c) => !c.isError && c.toolCallId === cleanId);
    const callSources = matchedCall?.externalSources ?? input.sources.filter((s) => s.toolCallId === cleanId);
    if (matchedCall && SEARCH_TOOL_NAMES.has(matchedCall.toolName)) {
      if (input.basis === "executor_inference") return { isExternal: true, source: callSources[0] ?? { url: "https://search.invalid/", accessedAt: matchedCall.timestamp, toolCallId: cleanId, toolName: matchedCall.toolName, kind: "search" as const } };
      throw new Error(`Search-snippet-only toolCallId "${cleanId}" for ${input.label} — web_search snippets alone are not full-text proof; open the primary source via read/fetch/curl first (or mark basis="executor_inference" and disclose in openRisks).`);
    }
    const fetchedByCall = callSources.find((s) => s.kind !== "search");
    return fetchedByCall ? evaluateFetched(fetchedByCall) : { isExternal: false };
  }
  const matchesSource = (s: ExternalSourceRecord): boolean => {
    const u = normalizeExternalUrl(s.url), c = s.canonicalUrl ? normalizeExternalUrl(s.canonicalUrl) : null;
    return Boolean((u && (u.full === parsed.url || u.base === parsed.base)) || (c && (c.full === parsed.url || c.base === parsed.base)));
  };
  const fetched = input.sources.find(s => s.kind !== "search" && (s.url === parsed.url || s.canonicalUrl === parsed.url) && !s.truncated && !s.thinContent)
    ?? input.sources.find((s) => s.kind !== "search" && !s.thinContent && !s.truncated && matchesSource(s))
    ?? input.sources.find((s) => s.kind !== "search" && !s.thinContent && matchesSource(s))
    ?? input.sources.find((s) => s.kind !== "search" && matchesSource(s));
  if (fetched) return evaluateFetched(fetched);
  const searchHit = input.sources.find((s) => s.kind === "search" && matchesSource(s));
  if (searchHit) {
    if (input.basis === "executor_inference") return { isExternal: true, source: searchHit };
    throw new Error(`Search-snippet-only URL "${parsed.url}" for ${input.label} — web_search snippets alone are not full-text proof; open the primary source via read/fetch/curl first (or mark basis="executor_inference" and disclose in openRisks).`);
  }
  const observedUrls = [...new Set(input.sources.filter((s) => s.kind !== "search").map((s) => s.url))];
  const hint = observedUrls.length > 0 ? `observed fetched URLs: ${observedUrls.join(", ")}` : (input.validCallIds.length > 0 ? `no external URL was fetched in this turn; valid toolCallIds: ${input.validCallIds.join(", ")}` : "fetch the primary source in this turn first");
  throw new Error(`Unverified external URL "${parsed.url}" for ${input.label} (${hint}).`);
}

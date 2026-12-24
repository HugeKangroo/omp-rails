import path from "node:path";
import { normalizeRelPath } from "./paths.ts";
import { extractContentText } from "./tool-observation.ts";
import type { RecentDeliveryAnchor, RunState } from "./types.ts";
export interface InlineBudgetTracker { readonly totalChars: number; remainingChars: number; }
const DEFAULT_MODEL_CONTEXT_WINDOW = 128_000;
const MIN_INLINE_BUDGET_CHARS = 16_000;
const MAX_INLINE_BUDGET_CHARS = 300_000;
const INLINE_BUDGET_RATIO = 0.25;
const CONSERVATIVE_CHARS_PER_TOKEN = 2.5;
const TAIL_ELIGIBLE_ROLES = new Set(["user", "toolResult", "tool", "custom"]);
const SUMMARY_HEADING_RE = /^(#{1,3})\s*(?:handoff|summary|tl;dr|tldr|conclusions?|结论(?:摘要)?|核心结论|决策增量|交付摘要|交接摘要)\b/i;
const ANY_HEADING_RE = /^(#{1,3})\s+\S/;
const REPORT_MARKER_RE = /\n?\[完整报告:\s*[^\]]+\]\s*$/g;
const DIFF_CHUNK_SPLIT_RE = /^(?=diff --(?:git|cow) )/m;
const DIFF_HEADER_RE = /^diff --(?:git|cow) ("(?:\\.|[^"\\])*"|\S+) ("(?:\\.|[^"\\])*"|\S+)/;
const positiveNum = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
function readHostContextWindow(ctx: any): number | undefined {
  if (typeof ctx?.getContextUsage !== "function") return undefined;
  try { return positiveNum(ctx.getContextUsage()?.contextWindow); } catch { return undefined; }
}
function appendTextToMessage(msg: any, line: string): any {
  const content = msg?.content;
  if (typeof content === "string") return { ...msg, content: content ? `${content}\n${line}` : line };
  if (Array.isArray(content)) return { ...msg, content: [...content, { type: "text", text: `\n${line}` }] };
  return msg;
}
export function appendTailBlocksToMessages(messages: unknown, additions: readonly string[]): { messages: unknown[] } | undefined {
  if (!Array.isArray(messages) || messages.length === 0 || additions.length === 0) return undefined;
  const last = messages[messages.length - 1] as { role?: unknown; content?: unknown } | undefined;
  if (!last || typeof last.role !== "string" || !TAIL_ELIGIBLE_ROLES.has(last.role)) return undefined;
  const existing = extractContentText(last.content);
  const filtered: string[] = [];
  for (const raw of additions) {
    const trimmed = raw.trim();
    const marker = trimmed.match(/^<[^>]+>/)?.[0] ?? trimmed;
    if (trimmed && !existing.includes(marker)) filtered.push(trimmed);
  }
  if (filtered.length === 0) return undefined;
  return { messages: [...messages.slice(0, -1), appendTextToMessage(last, filtered.join("\n\n"))] };
}
function trimCleanly(text: string, maxChars: number): string {
  const flat = text.replace(/\r/g, "").trim();
  if (flat.length <= maxChars) return flat;
  const slice = flat.slice(0, maxChars);
  const cut = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf("。"), slice.lastIndexOf(". "));
  return `${(cut > Math.floor(maxChars * 0.55) ? slice.slice(0, cut + 1) : slice).trimEnd()}…`;
}
export function resolveModelContextWindow(model?: unknown, hostCtx?: any): number {
  return positiveNum((model as any)?.contextWindow)
    ?? positiveNum(hostCtx?.model?.contextWindow)
    ?? readHostContextWindow(hostCtx)
    ?? DEFAULT_MODEL_CONTEXT_WINDOW;
}
export function resolveInlineCharBudget(model?: unknown, hostCtx?: any): number {
  const computed = Math.floor(resolveModelContextWindow(model, hostCtx) * INLINE_BUDGET_RATIO * CONSERVATIVE_CHARS_PER_TOKEN);
  return Math.max(MIN_INLINE_BUDGET_CHARS, Math.min(MAX_INLINE_BUDGET_CHARS, computed));
}
export function createInlineBudget(maxChars = resolveInlineCharBudget()): InlineBudgetTracker {
  const safe = Math.floor(positiveNum(maxChars) ?? resolveInlineCharBudget());
  return { totalChars: safe, remainingChars: safe };
}
export function tryConsumeInlineBudget(budget: InlineBudgetTracker | undefined, text: string): boolean {
  if (!budget) return true;
  if (text.length > budget.remainingChars) return false;
  budget.remainingChars -= text.length;
  return true;
}
export function formatInlineOrOffloadBlock(
  head: string, body: string | undefined, filePath: string | undefined,
  budget: InlineBudgetTracker | undefined, offloadNotice: string, showSavedLine = false,
): string {
  const fits = Boolean(body) && (filePath
    ? tryConsumeInlineBudget(budget, body!)
    : (budget && (budget.remainingChars = Math.max(0, budget.remainingChars - body!.length)), true));
  if (fits) {
    const saved = showSavedLine && filePath ? `\nSaved verbatim at ${filePath}.` : "";
    return `${head}${saved}\n~~~~\n${body}\n~~~~`;
  }
  return `${head}\n${offloadNotice}`;
}
function findSummaryHeadingBody(cleaned: string): string | null {
  const lines = cleaned.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const m = SUMMARY_HEADING_RE.exec(lines[i]!.trim());
    if (!m) continue;
    const level = m[1]!.length;
    const body: string[] = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const nextHeading = ANY_HEADING_RE.exec(lines[j]!.trim());
      if (nextHeading && nextHeading[1]!.length <= level) break;
      body.push(lines[j]!);
    }
    const distilled = body.join("\n").trim();
    if (distilled) return distilled;
  }
  return null;
}
function extractCleanedAndHeading(rawText: string): { cleaned: string; headingBody: string | null } {
  const cleaned = rawText.replace(REPORT_MARKER_RE, "").trim();
  return { cleaned, headingBody: cleaned ? findSummaryHeadingBody(cleaned) : null };
}
export function extractSemanticSummarySection(
  rawText: string,
  options: { headingMaxChars?: number; inlineMaxChars?: number } = {},
): { text: string; fromHeading: boolean; complete: boolean } {
  const { cleaned, headingBody } = extractCleanedAndHeading(rawText);
  if (!cleaned) return { text: "", fromHeading: false, complete: true };
  const headingMax = options.headingMaxChars ?? 2_400, inlineMax = options.inlineMaxChars ?? 1_200;
  if (headingBody) {
    return headingBody.length <= headingMax
      ? { text: headingBody, fromHeading: true, complete: true }
      : { text: trimCleanly(headingBody, headingMax), fromHeading: true, complete: false };
  }
  return cleaned.length <= inlineMax ? { text: cleaned, fromHeading: false, complete: true } : { text: "", fromHeading: false, complete: false };
}
export function extractControlPlaneSummary(rawText: string, maxChars = 420): string {
  const { cleaned, headingBody } = extractCleanedAndHeading(rawText);
  return cleaned ? trimCleanly(headingBody ?? cleaned, maxChars) : "";
}
function unquoteDiffPath(token: string): string {
  let raw = token;
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try { raw = JSON.parse(raw); } catch { raw = raw.slice(1, -1); }
  }
  return normalizeRelPath(raw.replace(/^[ab]\//, ""));
}
function buildTargetPathSet(paths: readonly string[], scopeDir?: string): Set<string> {
  const set = new Set<string>();
  const normScope = scopeDir ? normalizeRelPath(scopeDir).replace(/\/+$/, "") : "";
  for (const raw of paths) {
    const norm = normalizeRelPath(raw);
    if (!norm) continue;
    set.add(norm);
    if (normScope && norm.startsWith(`${normScope}/`)) set.add(norm.slice(normScope.length + 1));
  }
  return set;
}
export function filterApprovalDiffPatch(diffPatch: string, mustReviewPaths: readonly string[], scopeDir?: string): string {
  const trimmed = diffPatch.trim();
  if (!trimmed || mustReviewPaths.length === 0) return "";
  const chunks = trimmed.split(DIFF_CHUNK_SPLIT_RE).filter((c) => c.trim().length > 0);
  const hasHeaders = chunks.some((c) => DIFF_HEADER_RE.test(c));
  if (!hasHeaders) return trimmed;
  const targets = buildTargetPathSet(mustReviewPaths, scopeDir);
  const kept = chunks.filter((chunk) => {
    const m = DIFF_HEADER_RE.exec(chunk);
    if (!m) return false;
    return targets.has(unquoteDiffPath(m[1]!)) || targets.has(unquoteDiffPath(m[2]!));
  });
  return kept.join("\n\n").trim();
}
function buildDeliveryAnchor(run: RunState | null): RecentDeliveryAnchor | null {
  if (!run || run.undone || (run.status !== "completed" && run.status !== "applied")) return null;
  const passed = run.steps.filter((s) => s.status === "passed");
  const lastStep = passed.at(-1);
  const rawSummary = lastStep?.summary ?? run.summary ?? "";
  const summary = extractControlPlaneSummary(rawSummary, 180).replace(/\s+/g, " ");
  const hasReport = run.steps.some((s) => Boolean(s.reportPath));
  return {
    runId: run.runId,
    goal: trimCleanly(run.goal.replace(/\s+/g, " "), 120),
    status: run.status,
    summary: summary || (run.status === "applied" ? `已写回 ${run.appliedFiles?.length ?? 0} 个文件` : "已完成"),
    ...(run.status === "applied" && run.appliedFiles?.length ? { appliedCount: run.appliedFiles.length } : {}),
    ...(hasReport ? { reportDir: path.join(run.cwd, ".omp-rails", "reports", run.runId) } : {}),
    finishedAt: run.updatedAt,
  };
}
export function collectRecentDeliveryAnchors(prior: RunState | null, excludeRunId?: string): RecentDeliveryAnchor[] {
  const merged: RecentDeliveryAnchor[] = [];
  const seen = new Set<string>(excludeRunId ? [excludeRunId] : []);
  const push = (item: RecentDeliveryAnchor | null | undefined) => {
    if (!item || seen.has(item.runId)) return;
    seen.add(item.runId);
    merged.push(item);
  };
  push(buildDeliveryAnchor(prior));
  for (const old of prior?.recentDeliveries ?? []) push(old);
  return merged.slice(0, 2);
}

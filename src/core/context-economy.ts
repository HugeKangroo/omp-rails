import path from "node:path";
import { normalizeRelPath } from "./paths.ts";
import { isUnexecutedToolResult } from "./tool-observation.ts";
import type { RecentDeliveryAnchor, RunState } from "./types.ts";

export interface ContextUsageSnapshot { tokens: number; contextWindow: number; percent: number; }
export interface InlineBudgetTracker { readonly totalChars: number; remainingChars: number; }

const DEFAULT_MODEL_CONTEXT_WINDOW = 128_000;
const MIN_INLINE_BUDGET_CHARS = 16_000;
const MAX_INLINE_BUDGET_CHARS = 300_000;
const INLINE_BUDGET_RATIO = 0.25;
const CONSERVATIVE_CHARS_PER_TOKEN = 2.5;
const METER_PREFIX = "[context:";
const TAIL_ELIGIBLE_ROLES = new Set(["user", "toolResult", "tool", "custom"]);
const DELEGATE_TOOLS = new Set(["dag_run", "task"]);
const EXCLUDED_INLINE_TOOLS = new Set(["dag_run", "dag_control", "dag_apply", "project_audit", "task", "ask", "wait"]);
const SUMMARY_HEADING_RE = /^(#{1,3})\s*(?:handoff|summary|tl;dr|tldr|conclusions?|结论(?:摘要)?|核心结论|决策增量|交付摘要|交接摘要)\b/i;
const ANY_HEADING_RE = /^(#{1,3})\s+\S/;
const REPORT_MARKER_RE = /\n?\[完整报告:\s*[^\]]+\]\s*$/g;
const DIFF_CHUNK_SPLIT_RE = /^(?=diff --(?:git|cow) )/m;
const DIFF_HEADER_RE = /^diff --(?:git|cow) ("(?:\\.|[^"\\])*"|\S+) ("(?:\\.|[^"\\])*"|\S+)/;

function readHostContextUsage(ctx: any): ContextUsageSnapshot | null {
  if (typeof ctx?.getContextUsage !== "function") return null;
  try {
    const raw = ctx.getContextUsage();
    const tokens = typeof raw?.tokens === "number" && Number.isFinite(raw.tokens) ? Math.max(0, raw.tokens) : -1;
    const contextWindow = typeof raw?.contextWindow === "number" && Number.isFinite(raw.contextWindow) ? raw.contextWindow : 0;
    if (tokens < 0 || contextWindow <= 0) return null;
    const percent = typeof raw?.percent === "number" && Number.isFinite(raw.percent)
      ? Math.max(0, raw.percent)
      : (tokens / contextWindow) * 100;
    return { tokens, contextWindow, percent };
  } catch { return null; }
}

function readCompactionCount(ctx: any): number | undefined {
  if (typeof ctx?.sessionManager?.getCompactionCount !== "function") return undefined;
  try {
    const n = ctx.sessionManager.getCompactionCount();
    return typeof n === "number" && Number.isFinite(n) ? n : undefined;
  } catch { return undefined; }
}

function measureContentChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const rec = part as { type?: unknown; text?: unknown };
    if (rec.type === "text" && typeof rec.text === "string") total += rec.text.length;
    else if (rec.type === "image") total += 3_500;
  }
  return total;
}

function formatKTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens < 1_000) return `${Math.round(tokens)}`;
  if (tokens < 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return `${Math.round(tokens / 1_000)}k`;
}

function messageContainsMarker(msg: any, marker: string): boolean {
  const content = msg?.content;
  if (typeof content === "string") return content.includes(marker);
  return Array.isArray(content) && content.some((b: any) => b?.type === "text" && typeof b.text === "string" && b.text.includes(marker));
}

function appendMeterToMessage(msg: any, line: string): any {
  const content = msg?.content;
  if (typeof content === "string") return { ...msg, content: content ? `${content}\n${line}` : line };
  if (Array.isArray(content)) return { ...msg, content: [...content, { type: "text", text: `\n${line}` }] };
  return msg;
}

function appendTailBlocksToMessages(messages: unknown, additions: readonly string[]): { messages: unknown[] } | undefined {
  if (!Array.isArray(messages) || messages.length === 0 || additions.length === 0) return undefined;
  const last = messages[messages.length - 1] as { role?: unknown } | undefined;
  if (!last || typeof last.role !== "string" || !TAIL_ELIGIBLE_ROLES.has(last.role)) return undefined;
  const filtered: string[] = [];
  for (const raw of additions) {
    const trimmed = raw.trim();
    const marker = trimmed.startsWith(METER_PREFIX) ? METER_PREFIX : (trimmed.match(/^<[^>]+>/)?.[0] ?? trimmed);
    if (trimmed && !messageContainsMarker(last, marker)) filtered.push(trimmed);
  }
  if (filtered.length === 0) return undefined;
  return { messages: [...messages.slice(0, -1), appendMeterToMessage(last, filtered.join("\n\n"))] };
}

export function createContextEconomyTracker() {
  let compactionCount: number | undefined;
  let lastUsage: ContextUsageSnapshot | null = null;
  let turnStartTokens: number | undefined;
  let turnInlineCalls = 0;
  let turnInlineChars = 0;
  let sessionInlineCalls = 0;
  let sessionInlineChars = 0;

  const resetTurn = (): void => {
    turnInlineCalls = 0;
    turnInlineChars = 0;
    turnStartTokens = undefined;
  };

  const resetSessionInline = (): void => {
    sessionInlineCalls = 0;
    sessionInlineChars = 0;
  };

  const syncCompaction = (ctx: any): void => {
    const next = readCompactionCount(ctx);
    if (next !== undefined && compactionCount !== undefined && next !== compactionCount) {
      lastUsage = null;
      resetTurn();
      resetSessionInline();
    }
    if (next !== undefined) compactionCount = next;
  };

  const formatMeterLine = (ctx: any): string | null => {
    syncCompaction(ctx);
    const usage = readHostContextUsage(ctx) ?? lastUsage;
    if (usage) lastUsage = usage;
    const estTurnTokens = Math.round(turnInlineChars / 3.5);
    const usageDelta = usage && turnStartTokens !== undefined ? Math.max(0, usage.tokens - turnStartTokens) : 0;
    const turnTokens = Math.max(estTurnTokens, usageDelta);
    const parts: string[] = [];
    if (usage) parts.push(`${formatKTokens(usage.tokens)} / ${formatKTokens(usage.contextWindow)}`);
    if (turnInlineCalls > 0) parts.push(`turn +${formatKTokens(turnTokens)} (${turnInlineCalls} inline)`);
    if (sessionInlineCalls > 0 && (turnInlineCalls === 0 || sessionInlineCalls > turnInlineCalls)) {
      const sessTokens = Math.max(Math.round(sessionInlineChars / 3.5), turnTokens);
      parts.push(`session +${formatKTokens(sessTokens)} (${sessionInlineCalls} inline)`);
    }
    return parts.length ? `${METER_PREFIX} ${parts.join(" · ")}]` : null;
  };

  return {
    reset(): void {
      compactionCount = undefined;
      lastUsage = null;
      resetTurn();
      resetSessionInline();
    },
    onTurnStart(ctx: any): void {
      syncCompaction(ctx);
      resetTurn();
      const usage = readHostContextUsage(ctx);
      if (usage) {
        lastUsage = usage;
        turnStartTokens = usage.tokens;
      }
    },
    onToolResult(ev: any, isHarnessCall: boolean): void {
      const low = String(ev?.toolName ?? "").trim().toLowerCase();
      if (!low) return;
      if (DELEGATE_TOOLS.has(low)) {
        turnInlineCalls = 0;
        turnInlineChars = 0;
        return;
      }
      if (isHarnessCall || EXCLUDED_INLINE_TOOLS.has(low)) return;
      const details = ev?.details && typeof ev.details === "object" && !Array.isArray(ev.details)
        ? ev.details as Record<string, unknown>
        : undefined;
      if (isUnexecutedToolResult(details)) return;
      const chars = measureContentChars(ev?.content);
      turnInlineCalls += 1;
      turnInlineChars += chars;
      sessionInlineCalls += 1;
      sessionInlineChars += chars;
    },
    onTurnEnd(): void {
      resetTurn();
    },
    formatMeterLine,
    attachContextMeter(messages: unknown, ctx: any, extraBlocks?: readonly string[]): { messages: unknown[] } | undefined {
      const additions = [...(extraBlocks ?? [])];
      const line = formatMeterLine(ctx);
      if (line) additions.push(line);
      return appendTailBlocksToMessages(messages, additions);
    },
  };
}

function trimCleanly(text: string, maxChars: number): string {
  const flat = text.replace(/\r/g, "").trim();
  if (flat.length <= maxChars) return flat;
  const slice = flat.slice(0, maxChars);
  const cut = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf("。"), slice.lastIndexOf(". "));
  return `${(cut > Math.floor(maxChars * 0.55) ? slice.slice(0, cut + 1) : slice).trimEnd()}…`;
}

export function resolveModelContextWindow(model?: unknown, hostCtx?: any): number {
  const fromModel = model && typeof model === "object" ? (model as { contextWindow?: unknown }).contextWindow : undefined;
  if (typeof fromModel === "number" && Number.isFinite(fromModel) && fromModel > 0) return fromModel;
  const fromHost = hostCtx?.model && typeof hostCtx.model === "object" ? (hostCtx.model as { contextWindow?: unknown }).contextWindow : undefined;
  if (typeof fromHost === "number" && Number.isFinite(fromHost) && fromHost > 0) return fromHost;
  const fromUsage = readHostContextUsage(hostCtx)?.contextWindow;
  if (typeof fromUsage === "number" && Number.isFinite(fromUsage) && fromUsage > 0) return fromUsage;
  return DEFAULT_MODEL_CONTEXT_WINDOW;
}

export function resolveInlineCharBudget(model?: unknown, hostCtx?: any): number {
  const windowTokens = resolveModelContextWindow(model, hostCtx);
  const computed = Math.floor(windowTokens * INLINE_BUDGET_RATIO * CONSERVATIVE_CHARS_PER_TOKEN);
  return Math.max(MIN_INLINE_BUDGET_CHARS, Math.min(MAX_INLINE_BUDGET_CHARS, computed));
}

export function createInlineBudget(maxChars = resolveInlineCharBudget()): InlineBudgetTracker {
  const safe = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : resolveInlineCharBudget();
  return { totalChars: safe, remainingChars: safe };
}

export function tryConsumeInlineBudget(budget: InlineBudgetTracker | undefined, text: string): boolean {
  if (!budget) return true;
  if (text.length > budget.remainingChars) return false;
  budget.remainingChars -= text.length;
  return true;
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

export function extractSemanticSummarySection(
  rawText: string,
  options: { headingMaxChars?: number; inlineMaxChars?: number } = {},
): { text: string; fromHeading: boolean; complete: boolean } {
  const cleaned = rawText.replace(REPORT_MARKER_RE, "").trim();
  if (!cleaned) return { text: "", fromHeading: false, complete: true };
  const headingMax = options.headingMaxChars ?? 2_400;
  const inlineMax = options.inlineMaxChars ?? 1_200;
  const headingBody = findSummaryHeadingBody(cleaned);
  if (headingBody) {
    return headingBody.length <= headingMax
      ? { text: headingBody, fromHeading: true, complete: true }
      : { text: trimCleanly(headingBody, headingMax), fromHeading: true, complete: false };
  }
  if (cleaned.length <= inlineMax) return { text: cleaned, fromHeading: false, complete: true };
  return { text: "", fromHeading: false, complete: false };
}

export function extractControlPlaneSummary(rawText: string, maxChars = 420): string {
  const cleaned = rawText.replace(REPORT_MARKER_RE, "").trim();
  if (!cleaned) return "";
  const headingBody = findSummaryHeadingBody(cleaned);
  if (headingBody) return trimCleanly(headingBody, maxChars);
  return trimCleanly(cleaned, maxChars);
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

export function buildDeliveryAnchor(run: RunState | null): RecentDeliveryAnchor | null {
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

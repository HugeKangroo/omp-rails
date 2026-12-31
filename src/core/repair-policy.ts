import type { RepairRoundRecord, RigorPolicy } from "./types.ts";
export const CONVERGENCE_GRACE_ROUNDS = 2;
type RepairStopReason = "stagnated" | "oscillating" | "not_converging" | "hard_cap";
export interface RepairProgressDecision { shouldContinue: boolean; reason?: RepairStopReason; converging: boolean; repeatedIssues: boolean; maxAttempts: number; }
const FEEDBACK_HEADER_RE = /^(?:独立盲审发现问题|校验失败|candidate|review)\s*[:：]?$/i;
const BULLET_PREFIX_RE = /^(?:[-*•]+|\d+[.)、])\s*/;
function normalizeIssueKey(raw: string): string {
  return raw.trim().replace(BULLET_PREFIX_RE, "").replace(/\s+/g, " ").replace(/[.。;；,，!！]+$/g, "").toLowerCase().slice(0, 160);
}
function extractIssueKeys(issues: readonly string[]): string[] {
  const keys = new Set<string>();
  for (const item of issues) { const key = normalizeIssueKey(item); if (key) keys.add(key); }
  return [...keys].sort();
}
export function extractFeedbackIssues(feedback: string, reviewIssues?: readonly string[]): string[] {
  const direct = (reviewIssues ?? []).map((item) => item.trim()).filter(Boolean);
  if (direct.length > 0) return direct;
  const lines = feedback.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const bullets = lines.filter((line) => BULLET_PREFIX_RE.test(line));
  if (bullets.length > 0) return bullets;
  const filtered = lines.filter((line) => !FEEDBACK_HEADER_RE.test(line));
  return filtered.length > 0 ? [filtered.join(" ")] : [];
}
export function recordRepairRound(history: readonly RepairRoundRecord[] | undefined, issues: readonly string[], meta?: { tried?: string; zeroChange?: boolean }): RepairRoundRecord[] {
  const issueKeys = extractIssueKeys(issues);
  const issueCount = Math.max(issues.filter((item) => item.trim().length > 0).length, issueKeys.length);
  const entry: RepairRoundRecord = {
    issueCount, issueKeys,
    ...(meta?.tried?.trim() ? { tried: meta.tried.trim().slice(0, 140) } : {}),
    ...(meta?.zeroChange ? { zeroChange: true } : {}),
  };
  return [...(history ?? []), entry];
}
export function formatNegativeKnowledgeHistory(history?: readonly RepairRoundRecord[]): string | null {
  if (!history || history.length < 2) return null;
  const recent = history.slice(-4);
  const offset = history.length - recent.length;
  const rows = recent.map((rec, idx) => {
    const attemptNum = offset + idx + 1;
    const tried = rec.tried ? `${rec.tried} -> ` : "";
    const stall = rec.zeroChange ? "zero-change stall; " : "";
    const topIssues = rec.issueKeys.slice(0, 2).join(" | ").slice(0, 180) || "failed";
    return `- Attempt ${attemptNum}: ${tried}${stall}rejected (${rec.issueCount}): ${topIssues}`;
  });
  return `Previous failed attempts (factual record — do NOT repeat an already-failed path):\n${rows.join("\n")}`;
}
function sameKeySet(a: readonly string[], b: readonly string[]): boolean {
  return a.length > 0 && a.length === b.length && a.every((item, idx) => item === b[idx]);
}
function overlapCount(a: readonly string[], b: readonly string[]): number {
  const setB = new Set(b);
  let count = 0;
  for (const item of a) if (setB.has(item)) count += 1;
  return count;
}
export const hasRepeatedHistoryIssues = (history?: readonly RepairRoundRecord[]): boolean =>
  Boolean(history && history.length >= 2 && overlapCount(history.at(-1)!.issueKeys, history.at(-2)!.issueKeys) > 0);
export function evaluateRepairProgress(input: { attempt: number; policy: RigorPolicy; history: readonly RepairRoundRecord[] }): RepairProgressDecision {
  const baseMax = input.policy.maxRepairRounds + 1, hardMax = baseMax + CONVERGENCE_GRACE_ROUNDS;
  const latest = input.history.at(-1), prev = input.history.length >= 2 ? input.history.at(-2) : undefined;
  const overlap = latest && prev ? overlapCount(latest.issueKeys, prev.issueKeys) : 0, repeatedIssues = overlap > 0;
  const zeroStall = latest?.zeroChange === true;
  const stagnated = Boolean(zeroStall || (latest && prev && sameKeySet(latest.issueKeys, prev.issueKeys)));
  const oscillating = Boolean(latest && input.history.length >= 3 && input.history.slice(0, -1).some((past) => sameKeySet(past.issueKeys, latest.issueKeys)));
  const converging = Boolean(!zeroStall && latest && prev && !stagnated && !oscillating && (latest.issueCount < prev.issueCount || (overlap === 0 && latest.issueCount <= prev.issueCount + 1)));
  if (input.attempt >= hardMax) return { shouldContinue: false, reason: "hard_cap", converging, repeatedIssues, maxAttempts: hardMax };
  if (input.attempt < baseMax) {
    if (input.attempt >= 3 && input.attempt > input.policy.escalateAfterFailures) {
      if (stagnated) return { shouldContinue: false, reason: "stagnated", converging: false, repeatedIssues: true, maxAttempts: baseMax };
      if (oscillating) return { shouldContinue: false, reason: "oscillating", converging: false, repeatedIssues, maxAttempts: baseMax };
    }
    return { shouldContinue: true, converging, repeatedIssues, maxAttempts: baseMax };
  }
  if (converging) return { shouldContinue: true, converging: true, repeatedIssues, maxAttempts: hardMax };
  const reason: RepairStopReason = stagnated ? "stagnated" : (oscillating ? "oscillating" : "not_converging");
  return { shouldContinue: false, reason, converging: false, repeatedIssues, maxAttempts: baseMax };
}
export function describeRepairStopReason(reason: RepairStopReason | undefined, attempt: number): string {
  if (reason === "stagnated") return `（连续两轮未消减同类问题，已于第 ${attempt} 轮提前停下避免空转）`;
  if (reason === "oscillating") return `（修复结果出现历史问题反复回退，已于第 ${attempt} 轮停下）`;
  if (reason === "hard_cap") return `（已达收敛宽限上限 ${attempt} 轮仍未全部通过）`;
  return "";
}

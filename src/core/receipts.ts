import { collectAncestorIds, isStepRetryable } from "./dag-graph.ts";
import type { StepState } from "./types.ts";

export function isOneShotIrreversible(step: Pick<StepState, "mode" | "retryable" | "grant">): boolean {
  return step.grant?.oneShotIrreversible === true
    || (step.mode === "action" && step.grant?.oneShotIrreversible !== false && !isStepRetryable(step));
}

export function externalIssue(step: StepState): "unknown" | undefined {
  if (!isOneShotIrreversible(step)) return undefined;
  const ledger = step.actionLedger;
  if (step.externalOutcomeUnconfirmed || ledger?.unmatched || ledger?.inFlight.length) return "unknown";
  return undefined;
}

export function requiresReconciliation(step: StepState): boolean {
  if (!isOneShotIrreversible(step)) return false;
  return externalIssue(step) !== undefined || Boolean(step.hadExternalSideEffect && step.repair);
}

export const UNCONFIRMED_OPTIONS = [
  "已确认外部已生效 → 直接标记本步完成并继续后续步骤（不重跑）",
  "暂未核实清楚 → 保持暂停，稍后再决定",
  "取消本次任务",
  "已确认外部未生效 → 重新执行一次本步骤",
] as const;

export function requiresExternalConfirmation(step: StepState): boolean {
  if (step.decision?.kind === "unconfirmed_action") return true;
  return externalIssue(step) !== undefined;
}

export const externalWarning = (step: StepState): string | undefined =>
  externalIssue(step) !== undefined ? "该一次性外部操作中断时未收到远端返回结果，请先核实外部实际状态，切勿盲目重发。" : undefined;

function receiptSources(steps: readonly StepState[], step: StepState): StepState[] {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const declared = collectAncestorIds(step.dependsOn, byId);
  return steps.filter((s) => declared.has(s.id) && s.status !== "running");
}

export function blockingReceipt(steps: readonly StepState[], step: StepState): StepState | undefined {
  if (step.mode !== "action") return undefined;
  return receiptSources(steps, step).find((s) => externalIssue(s) !== undefined);
}

export function releasedByReceipt(steps: readonly StepState[], step: StepState, target: StepState): boolean {
  if (!step.blockedByReceipt || step.status === "paused") return false;
  const sources = receiptSources(steps, step);
  return sources.includes(target) && !sources.some((s) => externalIssue(s) !== undefined);
}

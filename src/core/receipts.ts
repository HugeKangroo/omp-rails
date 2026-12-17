import { collectAncestorIds, endedWithoutPassing, isStepRetryable } from "./dag-graph.ts";
import type { RunState, StepState } from "./types.ts";

export function externalIssue(step: StepState): "unknown" | "hold" | "retry" | "review" | undefined {
  if (step.supersededByFirstPass && step.receiptResolution) return;
  const ledger = step.actionLedger;
  if (step.externalOutcomeUnconfirmed || ledger?.unmatched || ledger?.inFlight.length) return "unknown";
  if (!ledger?.failedCalls.length) return step.lastExternalFailed ? "hold" : undefined;
  if (step.mode !== "action" || !isStepRetryable(step) || step.hadExternalSideEffect) return "hold";
  if (ledger.succeededCalls) return step.lastExternalFailed === false ? "review" : "hold";
  return "retry";
}
export function requiresReconciliation(step: StepState): boolean {
  const issue = externalIssue(step);
  return issue ? issue !== "retry" : Boolean(step.hadExternalSideEffect || step.actionLedger?.succeededCalls);
}
function needsConfirmation(step: StepState): boolean {
  const issue = externalIssue(step);
  return issue !== undefined && issue !== "retry";
}
export function requiresExternalConfirmation(step: StepState): boolean {
  if (step.decision?.kind === "unconfirmed_action") return true;
  const issue = externalIssue(step);
  return issue === "unknown" || issue === "hold";
}
export const externalWarning = (step: StepState) => needsConfirmation(step) ? "外部操作结果尚未核实，请先核对回执，切勿重复执行。" : undefined;
function receiptSources(steps: readonly StepState[], step: StepState): StepState[] {
  const byId = new Map(steps.map(s => [s.id, s]));
  const declared = collectAncestorIds(step.dependsOn, byId);
  return steps.filter(s => declared.has(s.id) && (s.supersededByFirstPass || s.status !== "running"));
}
const blocksUse = (step: StepState) => step.receiptResolution === "failed" || needsConfirmation(step);
export function blockingReceipt(steps: readonly StepState[], step: StepState): StepState | undefined {
  if (step.mode === "action") return receiptSources(steps, step).find(blocksUse);
}
export function releasedByReceipt(steps: readonly StepState[], step: StepState, target: StepState): boolean {
  if (!step.blockedByReceipt || step.status === "paused") return false;
  const sources = receiptSources(steps, step);
  return sources.includes(target) && !sources.some(blocksUse);
}

export function syncReceiptQuestions({ steps, status }: RunState): void {
  for (const step of steps) {
    if (!step.supersededByFirstPass || !endedWithoutPassing(step)) continue;
    const needed = status === "failed" || status === "ready_to_apply" || steps.some(s => s.blockedByReceipt && receiptSources(steps, s).includes(step));
    if (!needed || status === "cancelled" || !needsConfirmation(step)) step.decision = undefined;
    else step.decision ??= {
      kind: "unconfirmed_action", askedAt: step.finishedAt ?? Date.now(),
      question: "该分支已停止，请核对先前发出的操作。只记录实际结果，不会重新执行。",
      options: ["已人工核实完成", "已确认未成功", "仍然无法核实（保持暂停）", "取消本次任务"],
    };
  }
}

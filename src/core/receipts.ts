import { collectAncestorIds, isStepRetryable } from "./dag-graph.ts";
import type { StepState } from "./types.ts";

export function isOneShotIrreversible(step: Pick<StepState, "mode" | "retryable" | "grant">): boolean {
  return step.grant?.oneShotIrreversible === true
    || (step.mode === "action" && step.grant?.oneShotIrreversible !== false && !isStepRetryable(step));
}

export function externalIssue(step: StepState): "unknown" | "hold" | undefined {
  if (!isOneShotIrreversible(step)) return undefined;
  const ledger = step.actionLedger;
  if (step.externalOutcomeUnconfirmed || ledger?.unmatched || ledger?.inFlight.length) return "unknown";
  if (ledger?.failedCalls.length || step.lastExternalFailed) return "hold";
  return undefined;
}

export function requiresReconciliation(step: StepState): boolean {
  if (step.mode !== "action" && step.mode !== "write") return false;
  if (step.hadExternalSideEffect) return true;
  if (!isOneShotIrreversible(step)) return false;
  return externalIssue(step) !== undefined || Boolean(step.actionLedger?.succeededCalls);
}

export function requiresExternalConfirmation(step: StepState): boolean {
  if (step.decision?.kind === "unconfirmed_action") return true;
  return externalIssue(step) !== undefined;
}

export const externalWarning = (step: StepState): string | undefined =>
  externalIssue(step) !== undefined ? "外部操作结果尚未核实，请先核对回执，切勿重复执行。" : undefined;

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

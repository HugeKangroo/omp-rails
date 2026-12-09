import type { FlowEvent, FlowMachineState } from "../core/graph-types.ts";
import type { EnhanceStore } from "../core/store.ts";
import type { HandoffEnvelope, UsageSummary } from "../core/types.ts";
import { formatAuthorizationQuestion } from "./auth-grants.ts";
import type { ExecuteRoleStepResult } from "./stage-runner.ts";

export interface StageUsage {
  stageId?: string;
  envelopeId?: string;
  observedUsage?: UsageSummary | null;
}

export function usageKeys(stageId?: string, envelopeId?: string): string[] {
  const keys: string[] = [];
  if (stageId) keys.push("stage:" + stageId);
  if (envelopeId) keys.push("env:" + envelopeId);
  return keys;
}

// Both keys identify the same charge. Learn any newly discovered alias even
// when an older checkpoint already contains the other key.
export function addKeyedObservedUsage(
  state: FlowMachineState, keys: readonly string[], usage?: UsageSummary | null,
): boolean {
  if (!usage) return false;
  const seen = new Set(state.countedUsageKeys);
  const alreadyCounted = keys.some(key => seen.has(key));
  const missing = keys.filter(key => !seen.has(key));
  if (missing.length) state.countedUsageKeys = [...seen, ...missing];
  if (alreadyCounted) return missing.length > 0;
  const prev = state.totalUsage ?? { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  state.totalUsage = {
    inputTokens: prev.inputTokens + usage.inputTokens,
    outputTokens: prev.outputTokens + usage.outputTokens,
    costUsd: prev.costUsd + usage.costUsd,
  };
  return true;
}

export function addStageUsage(state: FlowMachineState, charge: StageUsage): boolean {
  return addKeyedObservedUsage(state, usageKeys(charge.stageId, charge.envelopeId), charge.observedUsage);
}

function addEnvelopeUsage(state: FlowMachineState, h?: HandoffEnvelope, stageId?: string): boolean {
  if (!h || h.isConsultationRequest) return false;
  return addKeyedObservedUsage(state, usageKeys(h.stageId ?? stageId, h.id), h.observedUsage);
}

export function recordEventUsage(state: FlowMachineState, event: FlowEvent): boolean {
  const stageId = ("stageId" in event && event.stageId) || ("nodeId" in event && event.nodeId ? state.nodes[event.nodeId]?.activeStageId : undefined) || undefined;
  if ("observedUsage" in event) return addStageUsage(state, { ...event, stageId });
  let changed = "handoff" in event && addEnvelopeUsage(state, event.handoff, stageId);
  if ("extraHandoff" in event && addEnvelopeUsage(state, event.extraHandoff)) changed = true;
  if ("additionalUsage" in event && addKeyedObservedUsage(state, usageKeys(event.additionalUsageKey), event.additionalUsage)) changed = true;
  return changed;
}

export function reconcileStoreHandoffUsage(state: FlowMachineState, store: EnhanceStore, mandateId: string): boolean {
  if (store.isClosed()) return false;
  let changed = false;
  for (const h of store.listHandoffs(mandateId)) {
    if (state.startedAt && h.createdAt < state.startedAt) continue;
    if (addEnvelopeUsage(state, h)) changed = true;
  }
  return changed;
}

export function failedStageEvent(nodeId: string, res: Extract<ExecuteRoleStepResult, { ok: false }>): FlowEvent {
  const charge = { nodeId, stageId: res.stageId, envelopeId: res.envelopeId, observedUsage: res.observedUsage };
  switch (res.status) {
    case "needs_authorization":
      return {
        type: "NODE_NEEDS_INPUT",
        nodeId,
        ...(res.stageId ? { stageId: res.stageId } : {}),
        questions: [formatAuthorizationQuestion(res.authorizationRequest)],
        escalationTarget: "user",
        ...(res.sessionWarm ? { sessionWarm: true } : {}),
        authorizationRequest: res.authorizationRequest,
        ...(res.observedUsage ? { additionalUsage: res.observedUsage, additionalUsageKey: res.stageId ?? nodeId } : {}),
      };
    case "blocked":
      return {
        type: "NODE_BLOCKED",
        nodeId,
        ...(res.stageId ? { stageId: res.stageId } : {}),
        reason: res.reason,
        ...(res.observedUsage ? { additionalUsage: res.observedUsage, additionalUsageKey: res.stageId ?? nodeId } : {}),
      };
    case "violation":
      return { ...charge, type: "NODE_VIOLATION", violations: res.violations, reason: res.reason };
    case "aborted_by_supervisor":
      return { ...charge, type: "NODE_ABORTED_BY_SUPERVISOR", reason: res.reason };
    case "stalled":
      return { ...charge, type: "NODE_STALLED", idleSec: res.idleSec, currentModel: res.modelLabel, noProgress: res.noProgress };
    default:
      return {
        ...charge, type: "NODE_HOST_ERROR", error: res.reason,
        retryable: (res.status === "host_error" && Boolean(res.retryable)) || res.status === "missing_handoff",
        currentModel: res.status === "host_error" ? res.modelLabel : undefined,
        noProgress: "noProgress" in res && res.noProgress,
      };
  }
}

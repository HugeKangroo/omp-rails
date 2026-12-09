import { isFlowResumable } from "../core/flow-recovery.ts";
import { bindMergeResolver } from "./graph.ts";
import { awaitResolution, resolutionFailure } from "./merge-resolution.ts";
import { proxyHumanOnlyReason } from "./auth-pause.ts";
import { migrateBudgetPause } from "./budget-pause.ts";
import { recordEventUsage } from "./usage-ledger.ts";
import type { FlowCommand, FlowEvent, FlowGraphSpec, FlowMachineState, FlowNodeRuntime, GraphValidationResult } from "../core/graph-types.ts";
import { evaluateHumanReply } from "./human-policy.ts";
import {
  areWaitingNodesSingleGroup, buildFlowGraphSnapshot, cloneState, computeHumanOptionsSig, finishTransition,
  makeNodeRuntime, normalizeWaitingQuestionKeyText, type MachineTransitionOptions,
} from "./machine-helpers.ts";
import { FLOW_EVENT_HANDLERS, retryableNode, type TransitionCtx, type TransitionResult } from "./machine-handlers.ts";
import type { RoleSpec } from "../core/types.ts";

export {
  areWaitingNodesSingleGroup, buildFlowGraphSnapshot, computeHumanOptionsSig, isFlowResumable,
  normalizeWaitingQuestionKeyText, proxyHumanOnlyReason, retryableNode, type MachineTransitionOptions,
};

const SETTLED_FLOW_STATUSES = new Set([
  "completed", "blocked", "stagnated", "rejected_max_rounds",
  "violation", "aborted_by_supervisor", "failed", "cancelled",
]);

/** True when the current execution loop has reached a settled outcome (note: failed/cancelled remain explicitly resumable via FLOW_RESUME). */
export const isFlowTerminal = (status: FlowMachineState["status"]): boolean => SETTLED_FLOW_STATUSES.has(status);

function isStaleNodeEvent(state: FlowMachineState, nodeId: string, eventStageId?: string): boolean {
  const rt = state.nodes[nodeId];
  if (!rt || isFlowTerminal(state.status) || state.status !== "running" || rt.status !== "running") return true;
  return Boolean(eventStageId && rt.activeStageId && rt.activeStageId !== eventStageId);
}

export function createInitialFlowState(input: {
  flowId: string; mandateId: string; cwd: string; spec: FlowGraphSpec; validation: GraphValidationResult;
  initialHandoffId?: string | null; roleSnapshots?: Record<string, RoleSpec>;
  initialMandateRev?: number; initialGoal?: string; nowIso: string;
}): FlowMachineState {
  const draft = input.validation.normalizedSpec ?? input.spec;
  const effectiveSpec = { ...draft, nodes: draft.nodes.map((node) => bindMergeResolver(node, (id) => input.roleSnapshots?.[id], true)) };
  const nodes: Record<string, FlowNodeRuntime> = {};
  for (const node of effectiveSpec.nodes) {
    nodes[node.id] = makeNodeRuntime(
      node,
      input.validation.waveByNode[node.id] ?? 0,
      input.validation.effectiveWorkspaceByNode[node.id] ?? node.workspace ?? "inherit",
    );
  }
  return {
    flowId: input.flowId, mandateId: input.mandateId, cwd: input.cwd, spec: effectiveSpec, status: "draft",
    nodes, nodeOrder: effectiveSpec.nodes.map((n) => n.id), waves: input.validation.waves.map((w) => [...w]),
    repairRound: 0, maxRepairRounds: effectiveSpec.policies.maxRepairRounds, lastRejectionSig: null,
    nextStageSeq: 0, boardSeq: 0, initialHandoffId: input.initialHandoffId ?? null,
    lastHandoffId: input.initialHandoffId ?? null, mergedRef: null,
    ...(input.roleSnapshots ? { roleSnapshots: { ...input.roleSnapshots } } : {}),
    ...(input.initialMandateRev !== undefined ? { initialMandateRev: input.initialMandateRev } : {}),
    ...(input.initialGoal !== undefined ? { initialGoal: input.initialGoal } : {}),
    startedAt: null, endedAt: null,
  };
}

export function transitionFlow(
  state: FlowMachineState,
  event: FlowEvent,
  nowIso: string,
  opts?: MachineTransitionOptions,
): TransitionResult {
  const next = cloneState(state);
  migrateBudgetPause(next);
  const commands: FlowCommand[] = [];
  const finish = (): TransitionResult => finishTransition(state, next, commands);
  // A stale result cannot change control state, but the underlying request can still have incurred a bill.
  const usageChanged = recordEventUsage(next, event);
  const unchanged = (): TransitionResult => (usageChanged ? finish() : { state: next, commands });

  if ("nodeId" in event && event.nodeId && next.nodes[event.nodeId]?.resolution) {
    const reason = resolutionFailure(event);
    if (reason !== undefined) {
      if (isStaleNodeEvent(next, event.nodeId, "stageId" in event ? event.stageId : undefined)) return unchanged();
      awaitResolution(next, commands, event.nodeId, reason);
      return finish();
    }
  }

  // An accepted negative decision survives a crash before the next scheduling pass.
  if (event.type === "FLOW_CONTINUE" || (event.type === "FLOW_RESUME" && state.status === "interrupted")) {
    const rejected = next.spec.nodes.find((n) => {
      const rt = next.nodes[n.id];
      return n.kind === "human" && n.human && rt?.status === "cancelled" && rt.lastReply && evaluateHumanReply(n.human, rt.lastReply).decision === "cancel";
    });
    if (rejected) return transitionFlow(next, { type: "FLOW_CANCEL", reason: next.nodes[rejected.id]!.lastError ?? "Cancelled by user." }, nowIso, opts);
  }

  const ctx: TransitionCtx = {
    next, commands, nowIso, opts, finish, unchanged,
    isStale: (nodeId, stageId) => isStaleNodeEvent(next, nodeId, stageId),
    isTerminal: isFlowTerminal,
    cancel: (reason) => transitionFlow(next, { type: "FLOW_CANCEL", reason }, nowIso, opts),
  };
  const handler = FLOW_EVENT_HANDLERS[event.type] as (c: TransitionCtx, e: FlowEvent) => TransitionResult;
  return handler(ctx, event);
}

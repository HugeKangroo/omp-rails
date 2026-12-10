import type { FlowCommand, FlowEvent, FlowGraphSpec, FlowMachineState, GraphValidationResult, MandateReuseAttestation } from "../core/graph-types.ts";
import type { EnhanceStore } from "../core/store.ts";
import type { FlowRunResult, FlowStepResult, FlowUserSteer, HandoffEnvelope, Mandate, RoleSpec } from "../core/types.ts";
import { isFlowResumable } from "../core/flow-recovery.ts";
import { appendBoardEntrySafe } from "./board.ts";
import { bindLiveAssertions } from "./check-assertions.ts";
import { recordFlowSettledToDecisionTrail } from "./decision-trail.ts";
import { finishFlowDelivery, mergeCompletion, settleDelivery } from "./delivery.ts";
import { reconcileStoreHandoffUsage, runDeterministicGate, snapshotReferencedRoles, type LivePatchHandler, type WorktreeManagerLike } from "./executor-gate.ts";
import { createInitialFlowState, transitionFlow } from "./machine.ts";
import type { RoleSessionPoolLike, RoleSessionRunner, RoleSupervisorConfig } from "./stage-runner.ts";
import type { FlowObserver } from "./state.ts";
import { inspectRecoveryWorkspace, prepareNodeMerge } from "./swarm-workspace.ts";
import { resolveFlowDeliveryEnvelope } from "./work-packages.ts";
import { migrateLegacySubStateMachine } from "./workflow.ts";

export interface ExecuteFlowGraphInput {
  cwd: string; store: EnhanceStore; flowId: string; mandate: Mandate;
  spec: FlowGraphSpec; validation: GraphValidationResult;
  roles: ReadonlyMap<string, RoleSpec>; runner: RoleSessionRunner;
  initialState?: FlowMachineState | null; resumeReplyText?: string; resumeTargetNodeId?: string; roleReplySteerIds?: readonly string[];
  continueAcceptedReply?: boolean; lostRecoveryInputs?: string[];
  initialHandoff?: HandoffEnvelope | null; userSteers?: readonly FlowUserSteer[];
  observer?: FlowObserver; supervisor?: RoleSupervisorConfig; signal?: AbortSignal;
  sessionPool?: RoleSessionPoolLike; worktreeManager?: WorktreeManagerLike;
  onStateChange?: (state: FlowMachineState, opts?: { strictPersist?: boolean }) => number | void;
  getReuseAttestations?: () => readonly MandateReuseAttestation[] | undefined;
  runnerLeaseToken?: string | null; getLiveRoles?: () => ReadonlyMap<string, RoleSpec>;
  registerLivePatchHandler?: (handler: LivePatchHandler | null) => void;
  propagateRunnerException?: boolean; enabledPacks?: readonly string[];
}

export function initFlowExecutionState(input: ExecuteFlowGraphInput, nowIso: string): FlowMachineState {
  const effectiveSpec = input.validation.normalizedSpec ?? input.spec;
  const state: FlowMachineState = input.initialState
    ? migrateLegacySubStateMachine({ ...input.initialState }, input.roles)
    : createInitialFlowState({
        flowId: input.flowId, mandateId: input.mandate.id, cwd: input.cwd,
        spec: effectiveSpec, validation: input.validation, initialHandoffId: input.initialHandoff?.id ?? null,
        roleSnapshots: snapshotReferencedRoles(effectiveSpec, input.roles),
        initialMandateRev: input.mandate.rev, initialGoal: input.mandate.goal, nowIso,
      });
  if (input.initialState) state.roleSnapshots = snapshotReferencedRoles(state.spec, input.roles, state.roleSnapshots);
  if (state.initialMandateRev === undefined) {
    if (input.initialState && !input.store.isClosed()) {
      const revs = input.store.listMandateRevisions(input.mandate.id);
      state.initialMandateRev = revs.find((r) => r.changedFields.includes("flowId"))?.rev
        ?? revs.find((r) => r.goal === (state.initialGoal ?? state.spec.goal))?.rev
        ?? revs[0]?.rev ?? input.initialHandoff?.mandateRev ?? input.mandate.rev;
    } else state.initialMandateRev = input.mandate.rev;
  }
  if (state.initialGoal === undefined) state.initialGoal = input.initialState ? state.spec.goal : input.mandate.goal;
  if (input.initialState && state.startedAt) reconcileStoreHandoffUsage(state, input.store, input.mandate.id);
  return state;
}

export async function checkStartupAbortOrMissingRecovery(
  input: ExecuteFlowGraphInput, state: FlowMachineState, isRo: (roleId: string) => boolean, nowIso: string,
): Promise<(FlowRunResult & { finalState: FlowMachineState }) | null> {
  if (input.signal?.aborted || input.observer?.isCancelled?.()) {
    const cancelled = await settleDelivery(input, { ...state, status: "cancelled", reason: "Cancelled by user.", endedAt: nowIso });
    recordFlowSettledToDecisionTrail(input.store, input.cwd, input.flowId, cancelled.status, cancelled, input.initialHandoff ?? null);
    return { status: "cancelled", cwd: input.cwd, steps: [], finalEnvelope: input.initialHandoff ?? null, reason: cancelled.reason, finalState: cancelled };
  }
  const recovering = input.initialState && (isFlowResumable(state.status) || input.continueAcceptedReply);
  const missing = input.lostRecoveryInputs ?? (recovering ? inspectRecoveryWorkspace(state, input.roles, input.worktreeManager, input.validation) : undefined);
  if (!missing?.length) return null;
  const out = transitionFlow(state, { type: "RECOVERY_INPUTS_LOST", nodeIds: missing }, nowIso, { isRoleReadOnly: isRo });
  const next = out.state;
  input.onStateChange?.(next, { strictPersist: true });
  for (const cmd of out.commands) {
    if (cmd.type === "APPEND_BOARD") appendBoardEntrySafe(input.store, input.flowId, cmd.entry);
    if (cmd.type === "DISPOSE_SESSION") await input.sessionPool?.disposeNode(input.flowId, cmd.nodeId);
  }
  recordFlowSettledToDecisionTrail(input.store, input.cwd, input.flowId, next.status, next, null);
  return { status: "blocked", cwd: input.cwd, steps: [], finalEnvelope: null, reason: next.reason, finalState: next };
}

type Command = Extract<FlowCommand, { type: "RUN_GATE_NODE" | "RUN_MERGE_NODE" }>;
type Completion = Extract<FlowEvent, { type: "GATE_COMPLETED" | "MERGE_COMPLETED" }> & { handoff: HandoffEnvelope };

// Bind checks and receipts to the mandate seen at launch. The executor owns
// cancellation and publication, including discarding stale completions.
export async function executeCandidateCommand(
  cmd: Command, input: ExecuteFlowGraphInput, getState: () => FlowMachineState,
  mandate: Mandate, defaultCwd: string, signal: AbortSignal,
): Promise<Completion> {
  const { cwd, flowId, store, worktreeManager } = input;
  const { nodeId, stageId } = cmd;
  if (cmd.type === "RUN_MERGE_NODE") {
    if (!worktreeManager) throw new Error(`Worktree manager unavailable for merge node "${nodeId}".`);
    const result = await prepareNodeMerge(worktreeManager, getState, defaultCwd, cmd, signal);
    return mergeCompletion(cmd, mandate, result, new Date().toISOString());
  }

  const spec = getState().spec.nodes.find(n => n.id === nodeId)!;
  const assertions = bindLiveAssertions(spec, mandate.checkAssertions).checkAssertions;
  const config = assertions?.length ? { ...cmd.config, assertions: [...(cmd.config.assertions ?? []), ...assertions] } : cmd.config;
  const evaluate = (gateCwd: string, testedCommitSha?: string) => runDeterministicGate({
    cwd: gateCwd, flowId, mandate, store, nodeId, stageId, config, testedCommitSha, signal,
  });
  const commitRef = cmd.targetCommitSha ?? cmd.targetCommitRef;
  let gate: Awaited<ReturnType<typeof evaluate>>;
  if (commitRef) {
    if (!worktreeManager?.withCommitWorktree) throw new Error(`Worktree manager unavailable to evaluate candidate ref "${commitRef}" for gate "${nodeId}".`);
    gate = await worktreeManager.withCommitWorktree({ cwd, flowId, nodeId, commitRef }, ({ worktreePath, commitSha }) => evaluate(worktreePath, commitSha));
  } else gate = await evaluate(cmd.worktreePath ?? defaultCwd);
  return {
    type: "GATE_COMPLETED", nodeId, stageId, passed: gate.passed, evidence: gate.evidence, handoff: gate.handoff,
    ...(gate.feedback ? { feedback: gate.feedback } : {}),
  };
}

export async function finalizeFlowRunResult(
  input: ExecuteFlowGraphInput,
  rawState: FlowMachineState,
  steps: FlowStepResult[],
  workspace: Parameters<typeof finishFlowDelivery>[3],
): Promise<FlowRunResult & { finalState: FlowMachineState }> {
  if (reconcileStoreHandoffUsage(rawState, input.store, input.mandate.id) && rawState.status !== "completed") {
    input.onStateChange?.(rawState);
  }
  const finalEnvelope = resolveFlowDeliveryEnvelope(rawState, input.store, input.initialHandoff);
  const hasActiveMerge = rawState.spec.nodes.some((n) => n.kind === "merge" && rawState.nodes[n.id]?.status !== "skipped");
  const state = await finishFlowDelivery(input, rawState, finalEnvelope, hasActiveMerge ? null : workspace);
  const resultStatus: FlowRunResult["status"] =
    state.status === "completed" || state.status === "waiting_input" || state.status === "interrupted" || state.status === "rejected_max_rounds" ||
    state.status === "stagnated" || state.status === "blocked" || state.status === "violation" || state.status === "aborted_by_supervisor" || state.status === "cancelled"
      ? state.status : "failed";
  recordFlowSettledToDecisionTrail(input.store, input.cwd, input.flowId, resultStatus, state, finalEnvelope);
  return {
    status: resultStatus, cwd: input.cwd, steps, finalEnvelope, finalState: state,
    ...(resultStatus === "completed" && state.netChangedFiles ? { netChangedFiles: state.netChangedFiles } : {}),
    ...(state.mergedRef ? { mergedRef: state.mergedRef } : {}),
    ...(state.mergedCommitSha ? { mergedCommitSha: state.mergedCommitSha } : {}),
    ...(state.mainWorkspaceModified !== undefined ? { mainWorkspaceModified: state.mainWorkspaceModified } : {}),
    ...(state.reason ? { reason: state.reason } : {}),
  };
}

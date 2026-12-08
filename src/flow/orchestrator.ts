import type { EnhanceStore } from "../core/store.ts";
import type { FlowRunResult, FlowUserSteer, HandoffEnvelope, Mandate, RoleSpec } from "../core/types.ts";
import { evaluateMandateCompletionGuard } from "./board.ts";
import { executeFlowGraph } from "./executor.ts";
import { compileLinearChain, validateFlowGraph } from "./graph.ts";
import { createInitialFlowState } from "./machine.ts";
import {
  executeRoleStep, resolveRepairTargetIndex,
  type ActiveStageControls, type ExecuteRoleStepInput, type ExecuteRoleStepResult, type FlowObserver,
  type RoleSessionPoolLike, type RoleSessionRunner, type RoleStepContext, type RoleSupervisorConfig,
  type RoleTurnOutcome, type SubagentBatchDelegateFn, type SubagentBatchItemOutcome,
  type SubagentBatchRequest, type SubagentBatchResult, type SubagentBatchTaskSpec,
  type SupervisorInspectorLike, type WorkPackageDelegateFn, type WorkPackageRequest, type WorkPackageResult,
} from "./stage-runner.ts";

export {
  executeRoleStep, resolveRepairTargetIndex,
  type ActiveStageControls, type ExecuteRoleStepInput, type ExecuteRoleStepResult, type FlowObserver,
  type RoleSessionPoolLike, type RoleSessionRunner, type RoleStepContext, type RoleSupervisorConfig,
  type RoleTurnOutcome, type SubagentBatchDelegateFn, type SubagentBatchItemOutcome,
  type SubagentBatchRequest, type SubagentBatchResult, type SubagentBatchTaskSpec,
  type SupervisorInspectorLike, type WorkPackageDelegateFn, type WorkPackageRequest, type WorkPackageResult,
};

export interface ExecuteRoleFlowInput {
  cwd: string;
  store: EnhanceStore;
  roles: readonly RoleSpec[];
  mandate: Mandate;
  flowId?: string | null;
  initialHandoff?: HandoffEnvelope | null;
  userSteers?: readonly FlowUserSteer[];
  runner: RoleSessionRunner;
  maxRepairRounds?: number;
  startIndex?: number;
  initialRepairRound?: number;
  initialStageSeq?: number;
  initialLastRejectionSig?: string | null;
  pendingInputHeld?: boolean;
  supervisor?: RoleSupervisorConfig;
  observer?: FlowObserver;
  signal?: AbortSignal;
  enabledPacks?: readonly string[];
  worktreeManager?: import("./executor-gate.ts").WorktreeManagerLike;
  workspaceStrategy?: import("../core/graph-types.ts").FlowPolicies["workspaceStrategy"];
}

export async function executeRoleFlow(input: ExecuteRoleFlowInput): Promise<FlowRunResult> {
  if (input.roles.length < 1) throw new Error("executeRoleFlow requires at least one role.");
  const flowId = input.flowId ?? `flow-lin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const rolesMap = new Map<string, RoleSpec>(input.roles.map((r) => [r.id, r]));
  const compiled = compileLinearChain(input.roles, input.mandate.goal, {
    maxConcurrency: 1,
    maxRepairRounds: input.maxRepairRounds ?? 2,
    workspaceStrategy: input.workspaceStrategy ?? "inherit_only",
    pauseOnWaitingInput: "whole_flow",
    enableSessionReuse: false,
  });
  const spec = { ...compiled, nodes: compiled.nodes.map((n) => ({ ...n, maxAttempts: 1 })) };
  const validation = validateFlowGraph({ spec, roles: rolesMap, isGitRepo: false });
  const initialState = createInitialFlowState({
    flowId,
    mandateId: input.mandate.id,
    cwd: input.cwd,
    spec,
    validation,
    initialHandoffId: input.initialHandoff?.id ?? null,
    nowIso: new Date().toISOString(),
  });
  if (input.initialStageSeq || input.pendingInputHeld) {
    const revs = !input.store.isClosed() ? input.store.listMandateRevisions(input.mandate.id) : [];
    const byFlow = revs.find((r) => r.changedFields.includes("flowId"))?.rev;
    initialState.initialMandateRev = byFlow ?? revs[0]?.rev ?? input.initialHandoff?.mandateRev ?? input.mandate.rev;
  } else {
    initialState.initialMandateRev = input.mandate.rev;
  }
  initialState.repairRound = input.initialRepairRound ?? 0;
  initialState.nextStageSeq = input.initialStageSeq ?? 0;
  initialState.lastRejectionSig = input.initialLastRejectionSig ?? null;

  let startIdx = Math.max(0, Math.min(input.startIndex ?? 0, initialState.nodeOrder.length - 1));
  if (input.pendingInputHeld && input.initialHandoff) {
    const currentMandate = (!input.store.isClosed() ? input.store.getMandate(input.mandate.id) : null) ?? input.mandate;
    const openPending = input.flowId && !input.store.isClosed() ? input.store.listOpenPendingFlowInputs(input.flowId) : [];
    if (openPending.length === 0 && input.initialHandoff.mandateRev >= currentMandate.rev) {
      input.store.completeMandate(input.mandate.id, input.initialHandoff.mandateRev);
      return { status: "completed", cwd: input.cwd, steps: [], finalEnvelope: input.initialHandoff };
    }
    if (currentMandate.rev > input.initialHandoff.mandateRev) {
      startIdx = resolveRepairTargetIndex(input.roles);
      const guard = evaluateMandateCompletionGuard(input.store, input.mandate.id, input.initialHandoff);
      initialState.nodes[initialState.nodeOrder[startIdx]!]!.lastRepairFeedback = guard.ok
        ? "Mandate was revised while awaiting user input; execute strictly against the latest mandate revision."
        : guard.feedback;
    }
  }
  if (startIdx > 0) {
    initialState.status = "interrupted";
    for (let i = 0; i < startIdx; i++) {
      const nid = initialState.nodeOrder[i]!;
      initialState.nodes[nid]!.status = "succeeded";
      if (i === startIdx - 1 && input.initialHandoff) {
        initialState.nodes[nid]!.lastHandoff = input.initialHandoff;
        initialState.nodes[nid]!.lastHandoffId = input.initialHandoff.id;
      }
    }
    initialState.nodes[initialState.nodeOrder[startIdx]!]!.status = "ready";
  }
  const { finalState: _fs, ...res } = await executeFlowGraph({
    cwd: input.cwd,
    store: input.store,
    flowId,
    mandate: input.mandate,
    spec,
    validation,
    roles: rolesMap,
    runner: input.runner,
    initialState,
    initialHandoff: input.initialHandoff,
    userSteers: input.userSteers,
    observer: input.observer,
    supervisor: input.supervisor,
    signal: input.signal,
    ...(input.worktreeManager ? { worktreeManager: input.worktreeManager } : {}),
    ...(input.enabledPacks ? { enabledPacks: input.enabledPacks } : {}),
    propagateRunnerException: true,
  });
  return res;
}

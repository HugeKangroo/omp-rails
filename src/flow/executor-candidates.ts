import type { FlowCommand, FlowEvent, FlowMachineState } from "../core/graph-types.ts";
import type { FlowRunResult, FlowStepResult, HandoffEnvelope, Mandate } from "../core/types.ts";
import { bindLiveAssertions } from "./check-assertions.ts";
import { recordFlowSettledToDecisionTrail } from "./decision-trail.ts";
import { finishFlowDelivery, mergeCompletion } from "./delivery.ts";
import type { ExecuteFlowGraphInput } from "./executor.ts";
import { reconcileStoreHandoffUsage, runDeterministicGate } from "./executor-gate.ts";
import { prepareNodeMerge } from "./swarm-workspace.ts";
import { resolveFlowDeliveryEnvelope } from "./work-packages.ts";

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

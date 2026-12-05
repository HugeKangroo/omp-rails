import type { FlowCommand, FlowEvent, FlowMachineState } from "../core/graph-types.ts";
import type { HandoffEnvelope, Mandate } from "../core/types.ts";
import { bindLiveAssertions } from "./check-assertions.ts";
import { mergeCompletion } from "./delivery.ts";
import type { ExecuteFlowGraphInput } from "./executor.ts";
import { runDeterministicGate } from "./executor-gate.ts";
import { prepareNodeMerge } from "./swarm-workspace.ts";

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

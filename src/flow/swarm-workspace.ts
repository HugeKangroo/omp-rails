import type { FlowCommand, FlowMachineState } from "../core/graph-types.ts";
import { captureWorkspaceBaseline } from "./delivery-verify.ts";
import type { ExecuteFlowGraphInput, WorktreeManagerLike } from "./executor.ts";
import { isRoleReadOnly } from "../core/policy.ts";
import type { RoleSpec } from "../core/types.ts";
import { computeAncestorMap, validateFlowGraph } from "./graph.ts";

type WorkspaceInput = Pick<ExecuteFlowGraphInput, "cwd" | "worktreeManager" | "validation">;

function defaultWorkspaceMode(input: WorkspaceInput, state: FlowMachineState, isReadOnly?: (role: string) => boolean) {
  const manager = input.worktreeManager;
  const hasWritable = input.validation.hasWritableNodes
    || Boolean(isReadOnly && state.spec.nodes.some((n) => n.kind === "role" && n.role && !isReadOnly(n.role)));
  if (!manager || state.spec.policies.workspaceStrategy !== "auto_worktree" || !hasWritable
      || !(manager.hasGitHead?.(input.cwd) ?? manager.isGitRepo(input.cwd))) return null;
  const usesWt = input.validation.usesWorktree || state.nodeOrder.some((id) => state.nodes[id]?.effectiveWorkspace === "worktree");
  return !usesWt && !state.spec.nodes.some(n => n.kind === "merge") && manager.prepareFlowSandbox ? "flow" : "shared";
}

export function inspectRecoveryWorkspace(
  state: FlowMachineState, roles: ReadonlyMap<string, RoleSpec>, manager?: WorktreeManagerLike, validation?: WorkspaceInput["validation"],
): string[] {
  if (!manager?.missingRecoveryInputs) return [];
  const effective = new Map([...roles, ...Object.entries(state.roleSnapshots ?? {})]);
  const checked = validation ?? validateFlowGraph({ spec: state.spec, roles: effective, isGitRepo: manager.isGitRepo(state.cwd) });
  const mode = defaultWorkspaceMode({ validation: checked, cwd: state.cwd, worktreeManager: manager }, state);
  const writers = state.spec.nodes.filter(n => n.role && !isRoleReadOnly(effective.get(n.role))).map(n => n.id);
  return manager.missingRecoveryInputs(state, { writers, kind: mode ?? "project" });
}

// An inherited writer can park in a tool and later continue in the *same* cwd.
// Reserve that checkout before dispatch. Moving a live session after a batch joins
// would leave its tools, evidence tracker and open files pointing at the main tree.
export function hasFlowSandboxEdits(
  input: Pick<ExecuteFlowGraphInput, "cwd" | "flowId" | "worktreeManager">,
  state: FlowMachineState,
  workspace: { kind: "flow" | "shared"; sandboxCwd: string; baseRef: string } | null,
): boolean {
  if (workspace?.kind !== "flow") return false;
  if (input.worktreeManager?.listSandboxChanges?.({ cwd: input.cwd, sandboxCwd: workspace.sandboxCwd, baseRef: workspace.baseRef, flowId: input.flowId }).length) return true;
  return state.nodeOrder.some((id) => {
    const rt = state.nodes[id];
    return rt?.effectiveWorkspace === "inherit" && Boolean(rt.lastHandoff?.artifacts.some((a) => a.role !== "inspected") || rt.lastHandoff?.deletedFiles?.length);
  });
}

export async function prepareDefaultWorkspace(
  input: ExecuteFlowGraphInput,
  state: FlowMachineState,
  isReadOnly: (role: string) => boolean,
) {
  const manager = input.worktreeManager, mode = defaultWorkspaceMode(input, state, isReadOnly);
  const hasWritable = input.validation.hasWritableNodes || state.spec.nodes.some((n) => n.kind === "role" && n.role && !isReadOnly(n.role));
  if (!manager || !mode) {
    if (hasWritable && (!state.startedAt || !input.store.getWorkspaceBaseline(state.flowId, state.mandateId))) {
      captureWorkspaceBaseline(input.store, state);
    }
    return null;
  }
  const args = { cwd: input.cwd, flowId: input.flowId };
  const merges = state.spec.nodes.filter(n => n.kind === "merge");
  if (mode === "flow") return { kind: "flow" as const, ...await manager.prepareFlowSandbox!(args) };
  const ancestors = computeAncestorMap(state.spec.nodes);
  const inheritedWriters = state.spec.nodes.filter(n =>
    !state.nodes[n.id]?.resolution && n.role && !isReadOnly(n.role) && state.nodes[n.id]?.effectiveWorkspace === "inherit"
    && !merges.some(m => ancestors.get(n.id)?.has(m.id)));
  if (!inheritedWriters.length) return null;
  // Only a still-attached checkpoint path may be reopened. Allocation after
  // invalidation always starts a new checkout, never the fixed solo sandbox.
  const active = inheritedWriters.map(n => state.nodes[n.id]!).filter(rt => rt.status !== "skipped");
  const resumePath = active.find(rt => rt.worktreePath)?.worktreePath ?? undefined;
  const wt = await manager.prepareNodeWorktree({ ...args, nodeId: "_inherited", resumePath });
  return { kind: "shared" as const, sandboxCwd: wt.worktreePath, baseRef: wt.baseRef };
}

function parkedParentWorkspace(state: FlowMachineState, nodeId: string, defaultCwd: string) {
  const spec = state.spec.nodes.find(n => n.id === nodeId);
  if (!spec?.workPackageId || !spec.spawnedByNodeId) return;
  const pkg = state.workPackages?.[spec.workPackageId];
  if (!pkg || pkg.requesterNodeId !== spec.spawnedByNodeId || !pkg.nodeIds.includes(nodeId)) {
    throw new Error("Cannot establish the requesting work package for this checkout.");
  }
  return state.nodes[pkg.requesterNodeId]?.worktreePath ?? defaultCwd;
}

export async function forkParkedParent(
  manager: WorktreeManagerLike, state: FlowMachineState, nodeId: string, defaultCwd: string,
) {
  const parent = parkedParentWorkspace(state, nodeId, defaultCwd);
  if (!parent) return;
  // Read-only parents can run directly in main. Their isolated readers
  // start from the ordinary captured base, without staging the main index.
  if (parent === state.cwd) return;
  const requester = state.spec.nodes.find(n => n.id === nodeId)!.spawnedByNodeId!;
  state.nodes[requester]!.worktreePath = parent;
  if (!manager.snapshotParkedParent) throw new Error("Cannot fork an isolated Swarm parent checkout.");
  return manager.snapshotParkedParent({ cwd: state.cwd, flowId: state.flowId, worktreePath: parent });
}

// The merge is private until ordinary final delivery. Advance the parked parent
// only while this stage still owns the join, before its waiter receives success.
export async function prepareNodeMerge(
  manager: WorktreeManagerLike, getState: () => FlowMachineState, defaultCwd: string,
  cmd: Extract<FlowCommand, { type: "RUN_MERGE_NODE" }>, signal: AbortSignal,
) {
  const state = getState(), { cwd, flowId } = state;
  // An exhausted repair must not erase a human's inspection checkout on
  // repeated resume. Upstream invalidation retires this specific conflict.
  const checkout = state.nodes[cmd.nodeId]?.pendingConflict;
  if (checkout) return { ok: false as const, checkout, conflicts: checkout.conflicts, summary: "Merge still needs a resolution." };
  const parent = parkedParentWorkspace(state, cmd.nodeId, defaultCwd);
  const baseCommitSha = cmd.resolvedBase ?? (parent ? await forkParkedParent(manager, state, cmd.nodeId, defaultCwd) : cmd.baseCommitSha);
  const retainConflict = cmd.config.conflictPolicy !== "fail";
  const merged = await manager.prepareMergeCandidate({ cwd, flowId, nodeId: cmd.nodeId, sourceRefs: cmd.sourceRefs, baseCommitSha, retainConflict });
  if (parent && merged.ok && !signal.aborted && getState().nodes[cmd.nodeId]?.activeStageId === cmd.stageId) {
    if (!manager.advanceParkedParent) throw new Error("Cannot continue the parked Swarm parent on its candidate.");
    manager.advanceParkedParent({ cwd, flowId, worktreePath: parent, commitSha: merged.candidateCommitSha });
  }
  return merged;
}

export function lostSharedCheckout(before: FlowMachineState, after: FlowMachineState, cwd: string): boolean {
  const attached = (s: FlowMachineState) => Object.values(s.nodes).some(rt => rt.worktreePath === cwd);
  return after.status === "running" && attached(before) && !attached(after);
}

import { compileDelegatedAuthority } from "../core/authority.ts";
import { usesMergeResolver } from "../core/graph-types.ts";
import type { FlowCommand, FlowEvent, FlowMachineState, FlowNodeSpec } from "../core/graph-types.ts";
import { resolveNodeEffectiveRole } from "../core/scope.ts";
import type { RoleSpec } from "../core/types.ts";
import { graphWaves, resolverRoleIssue } from "./graph.ts";
import { getNodeSpec, makeNodeRuntime, scheduleReadyNodes, suspendRunningNodes } from "./machine-helpers.ts";

export function resolverRole(state: FlowMachineState, mergeId: string, role: RoleSpec): RoleSpec | undefined {
  const merge = getNodeSpec(state, mergeId);
  if (!merge || resolverRoleIssue(mergeId, role.id, role)) return;
  if (!merge.workPackageId) return role;
  const requester = state.workPackages?.[merge.workPackageId]?.requesterNodeId;
  const parent = requester && getNodeSpec(state, requester);
  const base = parent && parent.role && state.roleSnapshots?.[parent.role];
  if (!parent || !base) return;
  const effective = resolveNodeEffectiveRole(base, parent);
  if (!effective.ok) return;
  const child = compileDelegatedAuthority(effective.role, role, { allowSameRoleFork: true });
  return child.ok ? child.effectiveRole : undefined;
}

// A conflict becomes a normal predecessor of the merge. Its immutable result
// is the next merge base, so later inputs are still integrated and gated.
export function spawnResolver(
  state: FlowMachineState, merge: FlowNodeSpec, event: Extract<FlowEvent, { type: "MERGE_COMPLETED" }>,
  commands: FlowCommand[], now: string,
): boolean {
  const checkout = event.checkout, role = usesMergeResolver(merge.merge) && merge.merge?.resolverRoleId;
  if (!checkout || !role || state.repairRound >= state.maxRepairRounds) return false;
  const frozen = state.roleSnapshots?.[role];
  const effective = frozen && resolverRole(state, merge.id, frozen);
  if (!effective || !checkout.conflicts.length || checkout.conflicts.some(file => /[*?{}[\]\\!]|^\s|\s$/.test(file))) return false;
  let seq = state.nextStageSeq, id: string;
  do { id = `resolve-merge-${++seq}`; } while (state.nodes[id]);
  const spec: FlowNodeSpec = {
    id, kind: "role", role, title: `Resolve conflicts for ${merge.id}`, dependsOn: [...merge.dependsOn],
    sessionMode: "fresh", workspace: "inherit", writableScope: [...checkout.conflicts],
    brief: `Resolve only these Git conflicts in this checkout: ${JSON.stringify(checkout.conflicts)}. `
      + "Remove markers. Read every manually edited conflict in full this turn. List conflicts in enhance_handoff.artifactPaths or deletedFiles. Leave the merge commit to the host.",
  };
  if (!resolveNodeEffectiveRole(effective, spec).ok) return false;
  if (merge.workPackageId) {
    const pkg = state.workPackages?.[merge.workPackageId];
    if (!pkg) return false;
    spec.workPackageId = pkg.id;
    spec.spawnedByNodeId = pkg.requesterNodeId;
    pkg.nodeIds.push(id);
  }
  state.repairRound++;
  state.spec.nodes.push(spec);
  merge.dependsOn.push(id);
  const rt = state.nodes[merge.id]!;
  delete rt.pendingConflict;
  rt.status = "pending"; rt.activeStageId = null; rt.repairRound = state.repairRound;
  state.nodes[id] = {
    ...makeNodeRuntime(spec, 0, "inherit"), worktreePath: checkout.worktreePath, repairRound: state.repairRound,
    resolution: { ...checkout, mergeId: merge.id },
  };
  const { waves, waveByNode } = graphWaves(state.spec.nodes);
  state.waves = waves;
  state.nodeOrder = waves.flat();
  for (const key of state.nodeOrder) state.nodes[key]!.waveIndex = waveByNode[key]!;
  commands.push({ type: "APPEND_BOARD", entry: { nodeId: id, kind: "system", speaker: merge.id, target: id, text: String(spec.brief) } });
  scheduleReadyNodes(state, commands, now);
  return true;
}

export function resolutionFailure(event: FlowEvent): string | undefined {
  switch (event.type) {
    case "NODE_BLOCKED": case "NODE_VIOLATION": case "NODE_ABORTED_BY_SUPERVISOR": return event.reason;
    case "NODE_HOST_ERROR": return event.error;
    case "NODE_REJECTED": return event.feedback;
    case "NODE_STALLED": return "Resolver stalled";
    case "NODE_NEEDS_INPUT": return event.questions.join("\n") || event.handoff?.summary || "需要用户确认";
    case "NODE_SUCCEEDED": return event.commitSha ? undefined : "Missing resolved merge commit";
  }
}

export function awaitResolution(state: FlowMachineState, commands: FlowCommand[], nodeId: string, reason: string) {
  const rt = state.nodes[nodeId]!;
  const checkout = rt.resolution;
  const detail = checkout ? `${reason} (${checkout.conflicts.join(", ")} in ${checkout.worktreePath})` : reason;
  rt.status = "waiting_input"; rt.activeStageId = null; rt.lastError = detail; rt.escalationTarget = "user";
  const prompt = checkout?.publication ? "已保留复核过的树。请处理发布故障后回复，重试时会核对候选，无需重复复核。" : checkout ? "请说明解决策略，或在上述工作树中处理冲突后回复，由专员复核。"
    : "请修订上游改动以消除冲突，或另行处理保留的候选。原输入不变时会保留现场，不会自动发布人工修改。";
  rt.questionsForUser = [`${detail}。${prompt}`];
  suspendRunningNodes(state, commands, "Paused while flow resolves merge conflict.");
  state.status = "waiting_input"; state.reason = detail;
  commands.push({ type: "WAKE_COORDINATOR", kind: "conflict", summary: detail, nodeId });
}

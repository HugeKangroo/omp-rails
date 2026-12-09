import { createHash } from "node:crypto";
import { compileDelegatedAuthority } from "../core/authority.ts";
import type { FlowMachineState, FlowNodeSpec, WorkPackageRecord } from "../core/graph-types.ts";
import { isRoleReadOnly } from "../core/policy.ts";
import { globScopesMayOverlap, resolveEffectiveWritableScope } from "../core/scope.ts";
import { resolveSoloHarnessSpec } from "../core/solo-harness.ts";
import type { RoleSpec } from "../core/types.ts";
import type { SubagentBatchRequest, SubagentBatchResult, WorkPackageResult } from "./orchestrator.ts";
import { excludedBatchNodes, judgeHandoff, taskNodes } from "./swarm-selection.ts";

export function batchFingerprint(req: SubagentBatchRequest) {
  const tasks = req.tasks.map(t => ({
    role: t.role.id, brief: t.brief, acceptance: t.acceptance ?? [], scope: t.writableScope, isolated: t.isolatedWorktree,
  }));
  return createHash("sha256").update(JSON.stringify({ tasks, join: req.join, judge: req.judgeRole?.id })).digest("hex");
}

export function countBatchTasks(state: FlowMachineState, pkg: WorkPackageRecord): number {
  if (pkg.batch) return pkg.batch.taskIds.length;
  // Standalone work_package occupies 1 task slot; legacy batch checkpoints count distinct role groups.
  if (!pkg.joinPolicy) return 1;
  return new Set(state.spec.nodes.filter(n => pkg.nodeIds.includes(n.id) && n.kind === "role").map(n => n.parentGroupId ?? n.id)).size;
}

export function checkStageSubagentQuota(input: {
  state: FlowMachineState;
  requesterNodeId: string;
  additionalTasks: number;
  maxFanout: number;
  currentRev: number;
  currentRound: number;
  ignorePackageId?: string;
}): { ok: true; used: number } | { ok: false; used: number; error: string } {
  const { state, requesterNodeId, additionalTasks, maxFanout, currentRev, currentRound, ignorePackageId } = input;
  let used = 0;
  for (const pkg of Object.values(state.workPackages ?? {})) {
    if (pkg.requesterNodeId !== requesterNodeId || pkg.replacedByPackageId || pkg.id === ignorePackageId) continue;
    const pkgRev = pkg.initialHandoff?.mandateRev ?? currentRev;
    const pkgRound = pkg.batch ? pkg.batch.requesterRound : (pkg.requesterRound ?? currentRound);
    if (pkgRev !== currentRev || pkgRound !== currentRound) continue;
    used += countBatchTasks(state, pkg);
  }
  if (additionalTasks < 1 || used + additionalTasks > maxFanout) {
    return {
      ok: false,
      used,
      error: `Local swarm fanout must be 1..${maxFanout} total tasks per stage (${used} already allocated).`,
    };
  }
  return { ok: true, used };
}

export function planBatch(state: FlowMachineState, req: SubagentBatchRequest, parent: RoleSpec, seq: number, git: boolean) {
  const fail = (status: string, error: string) => ({ ok: false as const, status, error });
  const { localSwarm } = resolveSoloHarnessSpec(parent);
  if (!localSwarm.enabled || !localSwarm.joinPolicies.includes(req.join)) return fail("invalid_requester", "Local swarm policy forbids this request.");
  const batchId = `wp-${seq}-batch`, judgeId = req.join === "judge" ? `${batchId}-judge` : undefined;
  const opts = { allowSameRoleFork: localSwarm.allowSameRoleFork };
  const patchRoles = new Map<string, RoleSpec>();
  const tasks = [];
  for (const task of req.tasks) {
    const role = state.roleSnapshots?.[task.role.id] ?? task.role;
    const compiled = compileDelegatedAuthority(parent, role, {
      allowSameRoleFork: localSwarm.allowSameRoleFork,
      requestedWritableScope: task.writableScope,
    });
    if (!compiled.ok) return fail("scope_rejected", compiled.reason);
    const { writableScope, lockedProtected, delegatedPermissions } = compiled;
    const globs = resolveEffectiveWritableScope(role, writableScope);
    tasks.push({ ...task, role, scope: { writableScope, lockedProtected, delegatedPermissions }, globs, writable: globs?.length !== 0 });
    patchRoles.set(role.id, role);
  }
  const writers = tasks.filter(t => t.writable);
  const overlap = writers.some((a, i) => writers.slice(i + 1).some(b => globScopesMayOverlap(a.globs, b.globs)));
  const explicit = tasks.some(t => t.isolatedWorktree);
  const canFork = git && state.spec.policies.workspaceStrategy === "auto_worktree";
  // Even disjoint losers can write before an any winner finishes. Aborting
  // cannot undo those writes in the requester's checkout.
  const selectsOne = Boolean(judgeId) || (req.join === "any" && tasks.length > 1);
  const needsBranches = Boolean(selectsOne && writers.length) || explicit;
  const isolate = needsBranches || (canFork && overlap && writers.every(t => t.isolatedWorktree !== false) && req.join !== "any");
  if (needsBranches && (!canFork || writers.some(t => t.isolatedWorktree === false))) {
    return fail("isolation_unavailable", "This batch requires Git auto_worktree isolation for its writers.");
  }
  const link = { workPackageId: batchId, spawnedByNodeId: req.requesterNodeId };
  const addNodes: FlowNodeSpec[] = [], taskIds: string[] = [], sources: string[] = [];
  let previous: string | undefined;
  for (const [i, task] of tasks.entries()) {
    const slug = task.role.id.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 18) || "role";
    const id = `wp-${seq}-${i + 1}-${slug}`;
    const serial = task.writable && overlap && !isolate;
    taskIds.push(id);
    if (task.writable && isolate) sources.push(id);
    addNodes.push({
      ...link, ...task.scope, id, kind: "role", role: task.role.id, dependsOn: serial && previous ? [previous] : [],
      workspace: task.isolatedWorktree || (isolate && task.writable) ? "worktree" : "inherit", sessionMode: "fresh",
      brief: { owns: task.brief, acceptance: [...(task.acceptance ?? [])] },
    });
    if (serial) previous = id;
  }
  if (judgeId) {
    const judge = req.judgeRole && (state.roleSnapshots?.[req.judgeRole.id] ?? req.judgeRole);
    if (!judge || !isRoleReadOnly(judge) || patchRoles.has(judge.id)) {
      return fail("invalid_judge", "Choose an independent read-only judge outside the task roles.");
    }
    const compiledJudge = compileDelegatedAuthority(parent, judge, { allowSameRoleFork: false, requestedWritableScope: [] });
    if (!compiledJudge.ok) return fail("invalid_judge", compiledJudge.reason);
    patchRoles.set(judge.id, judge);
    addNodes.push({
      ...link, id: judgeId, kind: "role", role: judge.id, dependsOn: [...taskIds], workspace: "inherit", sessionMode: "fresh",
      writableScope: [], lockedProtected: compiledJudge.lockedProtected,
      delegatedPermissions: { ...compiledJudge.delegatedPermissions, transcriptScope: "none" },
      brief: "Compare all upstream results independently. Explain the decision with evidence.",
    });
  }
  if (sources.length) {
    addNodes.push({
      ...link, id: `${batchId}-merge`, kind: "merge", dependsOn: judgeId ? [judgeId] : [...taskIds],
      merge: { sourceNodeIds: sources, landingMode: judgeId ? "branch_preview" : "apply" },
    });
  }
  const requesterRound = state.nodes[req.requesterNodeId]!.repairRound;
  return { ok: true as const, batchId, addNodes, patchRoles, batch: { taskIds, judgeId, fingerprint: batchFingerprint(req), requesterRound } };
}

export function batchResult(state: FlowMachineState, pkg: WorkPackageRecord, res: WorkPackageResult): SubagentBatchResult {
  const { taskIds, judgeId } = pkg.batch!;
  const excluded = excludedBatchNodes(state);
  const phaseEnvelopes = pkg.nodeIds.filter(id => !excluded.has(id)).flatMap(id => state.nodes[id]?.lastHandoff ?? []);
  return {
    ok: res.ok, status: res.status, batchId: pkg.id, receiptId: res.receiptId,
    joinPolicy: pkg.joinPolicy!, workPackageNodeIds: res.workPackageNodeIds, phaseEnvelopes,
    results: taskIds.map(id => {
      const nodes = taskNodes(state, id), nodeId = nodes.at(-1)!.id;
      const rt = state.nodes[nodeId];
      return { nodeId, roleId: nodes.find(n => n.role)!.role!, status: rt?.status ?? "unknown", envelope: rt?.lastHandoff ?? null };
    }),
    ...(judgeId ? { judgeEnvelope: judgeHandoff(state, judgeId) } : {}),
    ...(res.error ? { error: res.error } : {}),
  };
}

// A local batch occupies one outer slot. Only its own siblings share that slot,
// even if another independent node becomes ready at the same time.
export function localConcurrency(state: FlowMachineState) {
  const groups = new Map<string, number>();
  const group = (spec: FlowNodeSpec) => {
    const pkg = spec.workPackageId && state.workPackages?.[spec.workPackageId];
    return pkg && pkg.batch
      ? { key: "batch:" + pkg.id, limit: pkg.batch.taskIds.length }
      : { key: "node:" + spec.id, limit: 1 };
  };
  return {
    admits(spec: FlowNodeSpec) {
      const { key, limit } = group(spec), used = groups.get(key);
      return used === undefined ? groups.size < state.spec.policies.maxConcurrency : used < limit;
    },
    add(spec: FlowNodeSpec) {
      const { key } = group(spec);
      groups.set(key, (groups.get(key) ?? 0) + 1);
    },
  };
}

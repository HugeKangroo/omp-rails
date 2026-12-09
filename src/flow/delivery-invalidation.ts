import { existsSync } from "node:fs";
import path from "node:path";
import { normalizeRelPath, verifyArtifactDigest } from "../core/fs.ts";
import type { FlowCommand, FlowMachineState, FlowNodeSpec } from "../core/graph-types.ts";
import { computeAncestorMap } from "./graph.ts";

// A worktree group shares one mutable checkout. Once a phase is invalidated,
// resume its group from the last surviving ancestor receipt, never the dirty tree.
export function retainedGroupBase(state: FlowMachineState, node: FlowNodeSpec): string | undefined {
  if (!node.worktreeGroup) return;
  const ancestors = computeAncestorMap(state.spec.nodes).get(node.id);
  const prior = state.spec.nodes
    .filter(n => n.worktreeGroup === node.worktreeGroup && ancestors?.has(n.id))
    .map(n => state.nodes[n.id]!)
    .filter(rt => rt.status === "succeeded" && (rt.commitSha || rt.commitRef))
    .sort((a, b) => b.waveIndex - a.waveIndex)[0];
  return prior?.commitSha ?? prior?.commitRef ?? undefined;
}

export function resolveInheritedCheckoutCwd(
  state: FlowMachineState,
  spec: FlowNodeSpec,
  defaultExecCwd: string,
): string {
  if (spec.workspace !== "worktree" && spec.spawnedByNodeId) {
    const parentWt = state.nodes[spec.spawnedByNodeId]?.worktreePath;
    if (parentWt) return parentWt;
  }
  return defaultExecCwd;
}

export function collectPriorCheckoutCarryover(input: {
  cwd: string;
  projectCwd: string;
  state: FlowMachineState;
  nodeId: string;
  readOnly?: boolean;
  baseRef?: string | null;
  listSandboxChanges?: (opts: { cwd: string; sandboxCwd: string; baseRef?: string; flowId?: string }) => string[];
}): { priorTurnChangedPaths?: string[]; priorTurnDeletedPaths?: string[] } {
  const { cwd, projectCwd, state, nodeId, readOnly, baseRef, listSandboxChanges } = input;
  if (readOnly || !listSandboxChanges || path.resolve(cwd) === path.resolve(projectCwd)) {
    return {};
  }
  let sandboxPaths: string[];
  try {
    sandboxPaths = listSandboxChanges({
      cwd: projectCwd,
      sandboxCwd: cwd,
      ...(baseRef ? { baseRef } : {}),
      flowId: state.flowId,
    });
  } catch {
    return {};
  }
  if (sandboxPaths.length === 0) return {};
  const otherArtSha = new Map<string, string>();
  const otherDeleted = new Set<string>();
  const orderedOther = state.nodeOrder
    .filter((id) => id !== nodeId)
    .map((id) => state.nodes[id]!)
    .filter((rt) => rt && rt.status === "succeeded" && rt.lastHandoff?.verdict === "ready")
    .sort((a, b) => a.waveIndex - b.waveIndex || (a.endedAt ?? "").localeCompare(b.endedAt ?? ""));
  for (const rt of orderedOther) {
    const ho = rt.lastHandoff!;
    for (const a of ho.artifacts) {
      if (a.role === "inspected") continue;
      const p = normalizeRelPath(a.path);
      otherArtSha.set(p, a.sha256);
      otherDeleted.delete(p);
    }
    for (const d of ho.deletedFiles ?? []) {
      const p = normalizeRelPath(d);
      otherArtSha.delete(p);
      otherDeleted.add(p);
    }
  }
  const changed: string[] = [];
  const deleted: string[] = [];
  for (const raw of sandboxPaths) {
    const rel = normalizeRelPath(raw);
    if (!rel || rel === "." || rel.startsWith("../")) continue;
    const abs = path.join(cwd, rel);
    if (existsSync(abs)) {
      const ownedSha = otherArtSha.get(rel);
      if (ownedSha && verifyArtifactDigest(abs, { sha256: ownedSha }).ok) continue;
      changed.push(rel);
    } else {
      if (otherDeleted.has(rel)) continue;
      deleted.push(rel);
    }
  }
  return {
    ...(changed.length ? { priorTurnChangedPaths: changed } : {}),
    ...(deleted.length ? { priorTurnDeletedPaths: deleted } : {}),
  };
}

export function invalidateNodeDeliveries(state: FlowMachineState, redispatch: Set<string>, commands: FlowCommand[]): void {
  const dirty = new Set(redispatch);
  for (const id of retireParkedBatches(state, redispatch, commands)) {
    dirty.add(id);
    redispatch.delete(id);
  }
  // A resolver is bound to one specific pair of parents. Recreate it from
  // a new merge conflict if an upstream receipt is superseded.
  for (const [id, rt] of Object.entries(state.nodes)) {
    if (!rt.resolution || !dirty.has(rt.resolution.mergeId)) continue;
    if (rt.status === "running") commands.push({ type: "ABORT_NODE", nodeId: id, reason: "Merge invalidated" });
    rt.status = "skipped"; rt.activeStageId = null;
    dirty.add(id); redispatch.delete(id);
  }
  const invalidPaths = new Set([...dirty].map(id => state.nodes[id]?.worktreePath).filter(Boolean));
  const disposed = new Set<string>();
  const merges = state.spec.nodes.filter(n => n.kind === "merge");
  const invalidMerge = merges.some(n => dirty.has(n.id));
  const invalidTip = [...dirty].some(id => state.nodes[id]?.commitSha);
  for (const node of state.spec.nodes) {
    const rt = state.nodes[node.id]!;
    if (!dirty.has(node.id) && !invalidPaths.has(rt.worktreePath)) continue;
    // A solo repair in the same cwd can continue its session. A replaced
    // checkout or a retired package cannot keep a session bound to its old cwd.
    if (rt.sessionResidency === "warm" && (rt.worktreePath || rt.status === "skipped")) {
      const slot = node.sessionGroup ?? node.id;
      if (!disposed.has(slot)) commands.push({ type: "DISPOSE_SESSION", nodeId: slot });
      disposed.add(slot);
      rt.sessionResidency = "disposed";
    }
    rt.worktreePath = null;
    if (!dirty.has(node.id)) continue;
    delete rt.pendingConflict;
    rt.commitRef = null;
    rt.commitSha = null;
    rt.lastGateEvidence = null;
    rt.critiquedHandoffId = rt.critiquedWorkspaceFingerprint = rt.handoffWorkspaceFingerprint = null;
  }
  if (state.preparingWorktreeGroups) {
    for (const [group, ids] of Object.entries(state.preparingWorktreeGroups)) {
      const keep = ids.filter(id => !dirty.has(id));
      if (keep.length && keep[0] === ids[0]) {
        state.preparingWorktreeGroups[group] = keep;
      } else {
        // The group's sole preparation belonged to the invalidated leader.
        // Remaining waiters must be scheduled onto the replacement checkout.
        delete state.preparingWorktreeGroups[group];
        for (const id of keep) state.nodes[id]!.status = "pending";
      }
    }
    if (!Object.keys(state.preparingWorktreeGroups).length) state.preparingWorktreeGroups = undefined;
  }
  if (!state.pendingLanding || (merges.length && !invalidMerge && !invalidTip)) return;
  // Retain the original base and mode only while a merged chain survives.
  // Final delivery combines all remaining independent tips before publication.
  const hasMerge = merges.some(n => !dirty.has(n.id) && state.nodes[n.id]?.status === "succeeded");
  const surviving = !hasMerge ? undefined : state.nodeOrder.map(id => state.nodes[id]!)
    .filter(rt => rt.status === "succeeded" && rt.commitSha && rt.effectiveWorkspace !== "worktree")
    .sort((a, b) => b.waveIndex - a.waveIndex)[0];
  const { mode, baseRef } = state.pendingLanding;
  state.pendingLanding = surviving?.commitSha ? { mode, baseRef, candidateCommitSha: surviving.commitSha } : undefined;
  state.mergedRef = state.mergedCommitSha = null;
}

// Local joins have no graph edge back to the parked requester. Its replacement
// gets to delegate again. Do not independently rerun old children or publish
// their stale receipts as parallel tips of the replacement delivery.
function retireParkedBatches(state: FlowMachineState, dirty: ReadonlySet<string>, commands: FlowCommand[]): string[] {
  const retired: string[] = [];
  for (const pkg of Object.values(state.workPackages ?? {})) {
    if (!dirty.has(pkg.requesterNodeId) || pkg.status === "cancelled") continue;
    pkg.status = "cancelled";
    const parent = state.nodes[pkg.requesterNodeId]!;
    parent.parkedWorkPackageIds = parent.parkedWorkPackageIds?.filter(id => id !== pkg.id);
    parent.parkedForWorkPackage = Boolean(parent.parkedWorkPackageIds?.length);
    for (const id of pkg.nodeIds) {
      const rt = state.nodes[id]!;
      if (rt.status === "running") commands.push({ type: "ABORT_NODE", nodeId: id, reason: "Requester invalidated" });
      rt.status = "skipped";
      rt.activeStageId = null;
      retired.push(id);
    }
  }
  return retired;
}

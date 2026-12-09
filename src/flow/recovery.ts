import path from "node:path";
import { ownsGitCheckout, resolveGitLayout, runGit } from "../core/git-layout.ts";
import { existsSync, realpathSync } from "node:fs";
import type { FlowCommand, FlowMachineState } from "../core/graph-types.ts";
import { pinnedNodeCommit } from "./node-receipt.ts";
import { directRef, flowRefPrefix, requireObject, safeToken } from "./change-refs.ts";
import { invalidateNodeDeliveries, retainedGroupBase } from "./delivery-invalidation.ts";
import { driftedWorkspaceProducers, recoveryHandoff } from "./delivery-verify.ts";
import { findUpstreamCommitBase } from "./machine-helpers.ts";
import { consumeTemporaryGrants } from "./auth-pause.ts";
import { computeDescendantMap } from "./graph.ts";

export interface RecoveryWorkspace {
  kind: "flow" | "project" | "shared";
  writers: readonly string[];
}

function validRecoveryCheckout(state: FlowMachineState, checkout: string, base: string): boolean {
  const root = realpathSync(resolveGitLayout(state.cwd).gitRoot);
  return realpathSync(checkout) === checkout && ownsGitCheckout(root, realpathSync(state.cwd), checkout, safeToken(state.flowId))
    && runGit(checkout, ["symbolic-ref", "-q", "HEAD"]).status === 1 && runGit(checkout, ["merge-base", "--is-ancestor", base, "HEAD"]).ok;
}

function checkRetainedCheckouts(state: FlowMachineState, workspace: RecoveryWorkspace, missing: Set<string>) {
  for (const spec of state.spec.nodes) {
    const rt = state.nodes[spec.id]!, checkout = rt.worktreePath;
    if (!checkout || !spec.role || rt.resolution || rt.status === "succeeded" || rt.status === "skipped") continue;
    try {
      const base = directRef(state.cwd, flowRefPrefix(state.flowId) + "/base");
      const upstream = findUpstreamCommitBase(state, spec.id);
      const pinned = retainedGroupBase(state, spec) ?? upstream?.commitSha ?? upstream?.commitRef;
      if (!base || !validRecoveryCheckout(state, checkout, pinned ?? base)) { missing.add(spec.id); continue; }
      const writers = workspace.writers.filter(id => state.nodes[id]?.worktreePath === checkout);
      const candidate = pinned ? { cwd: state.cwd, baseRef: base, commitSha: pinned, consumer: spec.id } : undefined;
      for (const id of driftedWorkspaceProducers(checkout, state, writers, candidate)) missing.add(id);
    } catch { missing.add(spec.id); }
  }
}

// Older releases deleted refs even for retryable failures. A missing branch
// must not be silently replaced with current HEAD or reconstructed at user cost.
export function missingRecoveryInputs(state: FlowMachineState, workspace?: RecoveryWorkspace): string[] {
  const prefix = flowRefPrefix(state.flowId), missing = new Set<string>();
  let baseAvailable: boolean | undefined;
  const prior = (workspace?.writers ?? []).filter(id => {
    const rt = state.nodes[id];
    const receipt = rt && recoveryHandoff(rt);
    return receipt && !rt.worktreePath && !rt.commitSha && !rt.commitRef
      && (receipt.deletedFiles?.length || receipt.artifacts.some(a => a.role !== "inspected"));
  });
  if (prior.length && !state.pendingLanding && workspace?.kind === "project") {
    for (const id of driftedWorkspaceProducers(state.cwd, state, prior)) missing.add(id);
  } else if (prior.length && !state.pendingLanding && workspace?.kind === "flow") {
    const { gitRoot, relSubdir } = resolveGitLayout(state.cwd), flow = safeToken(state.flowId);
    const cwd = path.join(realpathSync(gitRoot), ".omp-enhance", "worktrees", flow, "_flow", relSubdir);
    const base = directRef(state.cwd, prefix + "/base");
    try {
      if (!base || !directRef(state.cwd, prefix + "/base-index", "tree") || !validRecoveryCheckout(state, cwd, base)) throw new Error("Lost Flow checkout");
      for (const id of driftedWorkspaceProducers(cwd, state, prior)) missing.add(id);
    } catch { for (const id of prior) missing.add(id); }
  }
  if (workspace) checkRetainedCheckouts(state, workspace, missing);
  for (const [id, rt] of Object.entries(state.nodes)) {
    if (rt.status === "skipped") continue;
    const checkout = rt.worktreePath ?? rt.pendingConflict?.worktreePath ?? rt.resolution?.worktreePath;
    const ref = rt.commitRef;
    if (!ref && !checkout) continue;
    baseAvailable ??= !!directRef(state.cwd, prefix + "/base") && !!directRef(state.cwd, prefix + "/base-index", "tree");
    if (!baseAvailable || (checkout && !existsSync(checkout))) missing.add(id);
    if (rt.status !== "succeeded" || !ref) continue;
    // A detached checkout can still pin the immutable receipt while its
    // publication namespace is temporarily unavailable. Merge by object ID.
    const expected = rt.commitSha ?? pinnedNodeCommit(state.flowId, id, ref);
    if (!expected) { missing.add(id); continue; }
    try { requireObject(state.cwd, expected); }
    catch { missing.add(id); }
  }
  return [...missing];
}

export function requireRecovery(state: FlowMachineState, lost: string[], commands: FlowCommand[], now: string) {
  const descendants = computeDescendantMap(state.spec.nodes);
  const dirty = new Set(lost);
  for (const id of dirty) {
    const rt = state.nodes[id]!;
    if (rt.resolution) dirty.add(rt.resolution.mergeId);
    const parent = state.spec.nodes.find(n => n.id === id)?.spawnedByNodeId;
    if (parent) dirty.add(parent);
    for (const child of descendants.get(id) ?? []) if (state.nodes[child]?.status !== "skipped") dirty.add(child);
  }
  invalidateNodeDeliveries(state, dirty, commands);
  for (const id of dirty) {
    const rt = state.nodes[id]!;
    rt.status = "pending"; rt.endedAt = null; rt.activeStageId = null;
    rt.lastHandoff = null; rt.lastHandoffId = null; rt.lastError = null;
    rt.questionsForUser = []; rt.critiquePendingQuestions = []; rt.pendingReplyText = null;
  }
  const reason = "恢复依赖缺失或已改变（" + lost.join(", ") + "）。已作废 " + [...dirty].join(", ")
    + "。再次恢复会重跑这些节点，可能产生额外模型费用，请先核对范围。";
  state.status = "blocked"; state.endedAt = now; state.reason = reason;
  delete state.pendingAuthorization;
  delete state.pendingBudgetPause;
  consumeTemporaryGrants(state, now);
  commands.push({ type: "APPEND_BOARD", entry: { kind: "system", speaker: "flow", target: "user", text: reason } });
}

export function applyFlowPause(state: FlowMachineState, commands: FlowCommand[], reason: string | undefined, nowIso: string): void {
  state.status = "interrupted"; state.endedAt = nowIso; state.reason = reason ?? "Paused by user.";
  for (const id of state.nodeOrder) {
    const rt = state.nodes[id]!;
    if (rt.status !== "running") continue;
    commands.push({ type: "ABORT_NODE", nodeId: id, reason: state.reason });
    rt.status = "ready"; rt.activeStageId = null; rt.sessionResidency = "disposed";
  }
}

export function applyFlowCancel(state: FlowMachineState, commands: FlowCommand[], reason: string | undefined, nowIso: string): void {
  delete state.pendingBudgetPause; delete state.pendingAuthorization; consumeTemporaryGrants(state, nowIso);
  state.status = "cancelled"; state.endedAt = nowIso; state.reason = reason ?? "Cancelled by user.";
  for (const id of state.nodeOrder) {
    const rt = state.nodes[id]!;
    if (rt.status === "running") commands.push({ type: "ABORT_NODE", nodeId: id, reason: state.reason });
    if (rt.status === "running" || rt.status === "ready" || rt.status === "pending" || rt.status === "waiting_input") {
      rt.status = "cancelled"; rt.activeStageId = null; rt.endedAt = nowIso;
    }
  }
}

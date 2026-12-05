import { existsSync } from "node:fs";
import type { FlowCommand, FlowMachineState } from "../core/graph-types.ts";
import { pinnedNodeCommit } from "./node-receipt.ts";
import { directRef, flowRefPrefix, requireObject } from "./change-refs.ts";
import { invalidateNodeDeliveries } from "./delivery-invalidation.ts";
import { computeDescendantMap } from "./graph.ts";

// Older releases deleted refs even for retryable failures. A missing branch
// must not be silently replaced with current HEAD or reconstructed at user cost.
export function missingRecoveryInputs(state: FlowMachineState): string[] {
  const prefix = flowRefPrefix(state.flowId), missing = new Set<string>();
  let baseAvailable: boolean | undefined;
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
  commands.push({ type: "APPEND_BOARD", entry: { kind: "system", speaker: "flow", target: "user", text: reason } });
}

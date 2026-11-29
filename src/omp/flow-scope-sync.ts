import type { Mandate } from "../core/types.ts";
import type { ManagedWorkspace } from "./workspace.ts";

const asString = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const asStringArray = (v: unknown): string[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const items = v.filter((it): it is string => typeof it === "string" && it.trim().length > 0).map((it) => it.trim());
  return items.length > 0 ? items : undefined;
};

export function syncMandateScopeToWorkspaceFlow(
  ws: ManagedWorkspace,
  mandate: Mandate,
  opts?: { flowId?: string },
): { syncedFlowId?: string } {
  const roomSnap = ws.room.getSnapshot();
  const byMandate = !ws.store.isClosed() ? ws.store.findFlowCheckpointByMandate(mandate.id) : null;
  const targetFlowId = opts?.flowId
    ?? mandate.flowId
    ?? byMandate?.flowId
    ?? (roomSnap.mandateId === mandate.id ? roomSnap.flowId ?? undefined : undefined);
  if (!targetFlowId) return {};
  if (roomSnap.flowId === targetFlowId) {
    ws.room.syncGoal(mandate.goal);
  }
  if (!ws.store.isClosed()) {
    ws.store.updateFlowRunGoal(targetFlowId, mandate.goal);
  }
  return { syncedFlowId: targetFlowId };
}

export function applySteerScopeRevision(
  ws: ManagedWorkspace,
  flowId: string,
  params: Record<string, unknown>,
): { scopeUpdated: boolean; mandate?: Mandate } {
  const nextGoal = asString(params.goal);
  const nextConstraints = asStringArray(params.constraints);
  const nextAcceptance = asStringArray(params.acceptance);
  const nonGoals = asStringArray(params.nonGoals);
  if (!nextGoal && !nextConstraints && !nextAcceptance && !nonGoals) {
    return { scopeUpdated: false };
  }
  const roomSnap = ws.room.getSnapshot();
  const cp = !ws.store.isClosed() ? ws.store.getFlowCheckpoint(flowId) : null;
  const mandateId = (roomSnap.flowId === flowId ? roomSnap.mandateId : undefined) ?? cp?.mandateId;
  const existing = mandateId && !ws.store.isClosed() ? ws.store.getMandate(mandateId) : null;
  const effectiveGoal = nextGoal ?? existing?.goal ?? cp?.goal ?? roomSnap.goal;
  if (!effectiveGoal) return { scopeUpdated: false };

  const nonGoalConstraints = (nonGoals ?? []).map((g) => (g.toLowerCase().startsWith("non-goal") ? g : `Non-goal: ${g}`));
  const baseConstraints = nextConstraints ?? existing?.constraints ?? [];
  const mergedConstraints = [...new Set([...baseConstraints, ...nonGoalConstraints])];
  const mergedAcceptance = nextAcceptance ?? existing?.acceptance ?? [];

  const updated = ws.store.upsertMandate({
    ...(existing?.id ? { id: existing.id } : mandateId ? { id: mandateId } : {}),
    flowId,
    goal: effectiveGoal,
    constraints: mergedConstraints,
    acceptance: mergedAcceptance,
  });
  syncMandateScopeToWorkspaceFlow(ws, updated, { flowId });
  return { scopeUpdated: true, mandate: updated };
}

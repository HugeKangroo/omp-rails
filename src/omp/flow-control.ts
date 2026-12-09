import { cleanupCancelledFlow } from "../flow/worktree.ts";
import type { PersistedFlowCheckpoint } from "../core/types.ts";
import { recordDiagnostic } from "../core/diagnostics.ts";
import { PENDING_INPUT_HOLD_PREFIX } from "../flow/board.ts";
import { snapshotFromCheckpoint } from "../flow/state.ts";
import { checkpointAuthorizationPause } from "./budget-authority.ts";
import type { WorkspaceHub } from "./hub.ts";
import type { ManagedWorkspace } from "./workspace.ts";

type StopAction = "pause" | "cancel";

// Capture identities before requesting the stop. A delayed worker acknowledgement
// cannot consume a newer request or another window's hold.
function stopReceipt(hub: WorkspaceHub, ws: ManagedWorkspace, flowId: string, sessionId: string, action: StopAction) {
  const open = ws.store.listOpenPendingFlowInputs(flowId).filter((p) => p.sessionId === sessionId);
  const bound = open.some((p) => p.classification === "pending") ? hub.inputSync.getBoundInputId(sessionId) : undefined;
  const targets = open.filter((p) => p.classification === action || (p.classification === "pending" && p.inputId === bound));
  return () => {
    if (ws.store.isClosed()) return false;
    const status = ws.store.getFlowCheckpoint(flowId)?.status;
    if (status !== (action === "cancel" ? "cancelled" : "interrupted")) return false;
    for (const { inputId } of targets) ws.store.resolvePendingFlowInput(flowId, { sessionId, inputId, classification: action });
    hub.inputSync.resolveClarifyingInputs(sessionId, flowId, action);
    return true;
  };
}

async function stopLive(hub: WorkspaceHub, ws: ManagedWorkspace, flowId: string, sid: string, action: StopAction, ctx: any, message?: string) {
  const confirm = stopReceipt(hub, ws, flowId, sid, action);
  const requested = action === "pause" ? await ws.room.pauseActiveFlow(message, ctx) : await ws.room.cancelActiveFlow(ctx);
  if (!requested) return false;
  const isRunning = () => {
    const snap = ws.room.getSnapshot();
    return snap.flowId === flowId && snap.status === "running";
  };
  for (let i = 0; i < 120 && isRunning(); i++) await Bun.sleep(25);
  if (!isRunning()) return confirm();
  // A stop request may outlive the tool call. The room notifies after persisting settlement.
  const off = ws.room.subscribe(() => {
    if (isRunning()) return;
    off();
    try { confirm(); }
    catch (error) { recordDiagnostic("input:stop", "未能确认停止请求。", { cwd: ws.cwd, error }); }
  });
  return false;
}

export function cancelStoredFlowCheckpoint(
  ws: ManagedWorkspace,
  flowId: string,
  guard?: { expectedStatus?: string; expectedUpdatedAt?: string | null; expectedStateVersion?: number },
  opts?: { ctx?: any; resolveAllPendingInputs?: boolean },
): { cancelled: boolean; checkpoint: PersistedFlowCheckpoint | null; reason?: string } {
  if (ws.store.isClosed()) return { cancelled: false, checkpoint: null, reason: "Store closed." };
  const tx = ws.store.cancelFlowCheckpoint(flowId, undefined, guard, (cp) => cleanupCancelledFlow(ws.cwd, cp));
  if (tx.cancelled && tx.checkpoint) {
    void ws.disposeFlowSessions?.(flowId);
    if (!ws.room.isRunning() && ws.room.getSnapshot().flowId === flowId) ws.room.syncFromCheckpoint(tx.checkpoint, opts?.ctx);
    if (opts?.resolveAllPendingInputs) {
      for (const p of ws.store.listOpenPendingFlowInputs(flowId)) {
        ws.store.resolvePendingFlowInput(flowId, { sessionId: p.sessionId, inputId: p.inputId, classification: "cancel" });
      }
    }
  }
  return tx;
}

export async function executeCancelFlow(
  hub: WorkspaceHub,
  originWs: ManagedWorkspace,
  params: { flowId?: string; cwd?: string },
  ctx: any,
  authorizeCheckpoint?: (cp: PersistedFlowCheckpoint) => boolean,
): Promise<{ cancelled: boolean; cwd: string; flowId: string | null; status: string; reason?: string }> {
  const reqFlowId = params.flowId?.trim() || undefined, reqCwd = params.cwd?.trim() || undefined;
  const ws = hub.resolveFlowWorkspace(originWs, { flowId: reqFlowId, cwd: reqCwd }, ctx, (w) => w.room.hasActiveLeaseOwnership());
  const sid = originWs.getSessionId(ctx);
  const snap = ws.room.getSnapshot();
  if (ws.room.hasActiveLeaseOwnership() && snap.flowId && (!reqFlowId || reqFlowId === snap.flowId)) {
    const cancelled = await stopLive(hub, ws, snap.flowId, sid, "cancel", ctx);
    hub.syncGlobalUi(ctx, originWs);
    const status = ws.store.getFlowCheckpoint(snap.flowId)?.status ?? ws.room.getSnapshot().status;
    return { cancelled, cwd: ws.cwd, flowId: snap.flowId, status, ...(!cancelled ? { reason: "Cancellation is not yet confirmed." } : {}) };
  }
  if (reqFlowId) {
    const cp = ws.store.getFlowCheckpoint(reqFlowId);
    if (cp && authorizeCheckpoint && !authorizeCheckpoint(cp)) {
      const reason = checkpointAuthorizationPause(cp) ? "外部授权暂停中。需要用户明确取消。" : "预算暂停中。需要用户明确取消。";
      return { cancelled: false, cwd: ws.cwd, flowId: reqFlowId, status: cp.status, reason };
    }
    const confirm = stopReceipt(hub, ws, reqFlowId, sid, "cancel");
    const tx = cancelStoredFlowCheckpoint(ws, reqFlowId, { expectedStatus: cp?.status, expectedStateVersion: cp?.stateVersion }, { ctx, resolveAllPendingInputs: true });
    if (!tx.checkpoint) throw new Error(tx.reason ?? `Unknown flowId "${reqFlowId}".`);
    if (tx.cancelled) confirm();
    hub.syncGlobalUi(ctx, originWs);
    return { cancelled: tx.cancelled, cwd: ws.cwd, flowId: reqFlowId, status: tx.checkpoint.status, ...(tx.reason ? { reason: tx.reason } : {}) };
  }
  const lease = !ws.store.isClosed() ? ws.store.getProjectFlowLease() ?? ws.store.listActiveFlowLeases()[0] : null;
  if (lease) {
    return {
      cancelled: false, cwd: ws.cwd, flowId: lease.flowId, status: "running",
      reason: `Flow "${lease.flowId}" is actively running in another OMP window (pid=${lease.ownerPid}).`,
    };
  }
  return { cancelled: false, cwd: ws.cwd, flowId: snap.flowId, status: snap.status, reason: "No running Flow in target workspace." };
}

export async function executePauseFlow(
  hub: WorkspaceHub, originWs: ManagedWorkspace, params: { flowId?: string; cwd?: string; message?: string }, ctx: any,
): Promise<{ paused: boolean; resumable: boolean; cwd: string; flowId: string | null; status: string; alreadyPaused?: boolean; reason?: string }> {
  const reqFlowId = params.flowId?.trim() || undefined, reqCwd = params.cwd?.trim() || undefined;
  const targetWs = hub.resolveFlowWorkspace(originWs, { flowId: reqFlowId, cwd: reqCwd }, ctx, (w) => w.room.hasActiveLeaseOwnership());
  const snap = targetWs.room.getSnapshot();
  const targetFlowId = reqFlowId ?? snap.flowId ?? undefined;
  if (targetFlowId && targetWs.room.hasActiveLeaseOwnership() && snap.flowId === targetFlowId) {
    const paused = await stopLive(hub, targetWs, targetFlowId, originWs.getSessionId(ctx), "pause", ctx, params.message);
    hub.syncGlobalUi(ctx, originWs);
    const after = targetWs.room.getSnapshot();
    return { paused, resumable: targetWs.room.isResumable(), cwd: targetWs.cwd, flowId: targetFlowId, status: after.status, ...(after.reason ? { reason: after.reason } : {}) };
  }
  const cp = targetFlowId && !targetWs.store.isClosed() ? targetWs.store.getFlowCheckpoint(targetFlowId) : null;
  if (cp && (cp.status === "waiting_input" || cp.status === "interrupted")) {
    // A temporary delivery hold auto-resumes when its last input clears. Convert it
    // to an explicit pause first, retaining the held draft for a later manual resume.
    if (cp.status === "interrupted" && snapshotFromCheckpoint(cp).reason?.startsWith(PENDING_INPUT_HOLD_PREFIX)) {
      const confirm = stopReceipt(hub, targetWs, cp.flowId, originWs.getSessionId(ctx), "pause");
      const reason = params.message?.trim() ? `Paused by user: ${params.message.trim()}` : "Paused by user";
      const withReason = (json: string) => JSON.stringify({ ...JSON.parse(json), reason });
      const saved = targetWs.store.saveFlowCheckpoint({
        ...cp, snapshotJson: withReason(cp.snapshotJson), updatedAt: new Date().toISOString(),
        ...(cp.machineStateJson ? { machineStateJson: withReason(cp.machineStateJson) } : {}),
      }, { expectedLeaseToken: null, expectedStateVersion: cp.stateVersion ?? 0 });
      if (!saved || !confirm()) throw new Error("Could not confirm the explicit Flow pause. Recheck the current checkpoint.");
      if (!targetWs.room.isRunning() && snap.flowId === cp.flowId) targetWs.room.syncFromCheckpoint(saved, ctx);
      return { paused: true, resumable: true, cwd: targetWs.cwd, flowId: cp.flowId, status: cp.status, reason };
    }
    return { paused: true, alreadyPaused: true, resumable: true, cwd: targetWs.cwd, flowId: cp.flowId, status: cp.status };
  }
  const activeLeases = !targetWs.store.isClosed() ? targetWs.store.listActiveFlowLeases() : [];
  const activeLease = reqFlowId
    ? (activeLeases.find((l) => l.flowId === reqFlowId) ?? null)
    : (!targetWs.store.isClosed() ? (targetWs.store.getProjectFlowLease() ?? activeLeases[0] ?? null) : null);
  if (activeLease) {
    return {
      paused: false,
      resumable: false,
      cwd: targetWs.cwd,
      flowId: activeLease.flowId,
      status: "running",
      reason: `Flow "${activeLease.flowId}" is actively running in another OMP window (pid=${activeLease.ownerPid}).`,
    };
  }
  return { paused: false, resumable: false, cwd: targetWs.cwd, flowId: targetFlowId ?? null, status: cp?.status ?? snap.status, reason: "No running Flow in target workspace to pause." };
}

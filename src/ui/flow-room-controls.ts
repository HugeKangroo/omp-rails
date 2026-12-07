import { canDiscard } from "../core/flow-recovery.ts";
import type { FlowRoomSnapshot } from "../flow/state.ts";
import { targetSnap, type FlowMonitorTarget } from "./flow-cards.ts";

const DIRECT_RESUME_STATUSES = new Set(["interrupted", "failed", "blocked"]);
export const isOverlayCancellable = (snap: FlowRoomSnapshot) => snap.status === "running" || canDiscard(snap.status, snap.blockedOrigin);

export interface PendingFlowCancel {
  cwd: string;
  flowId: string;
  goal: string;
  status: string;
  updatedAt: string | null;
  remoteOwnerPid: number | null;
  version?: number;
  activeRun?: AbortSignal;
}

export function resolveOverlayBodyRows(tui: any, chromeRows: number): number {
  let hostRows: unknown;
  try { hostRows = typeof tui?.size === "function" ? tui.size()?.rows : undefined; } catch { hostRows = undefined; }
  const termRows = Number(hostRows ?? tui?.terminal?.rows ?? process.stdout?.rows ?? 0);
  if (!Number.isFinite(termRows) || termRows < 16) return 16;
  return Math.max(12, Math.floor(termRows) - chromeRows);
}

export function canPauseInOverlay(target: FlowMonitorTarget | undefined, snap: FlowRoomSnapshot | undefined): boolean {
  return Boolean(target?.pauseActive && snap?.flowId && snap.status === "running" && !snap.remoteOwnerPid);
}

export function canResumeInOverlay(target: FlowMonitorTarget | undefined, snap: FlowRoomSnapshot | undefined): boolean {
  return Boolean(target?.resumeFlow && snap?.flowId && DIRECT_RESUME_STATUSES.has(snap.status) && !snap.remoteOwnerPid);
}

export function triggerOverlayControl(input: {
  kind: "pause" | "resume";
  target: FlowMonitorTarget | undefined;
  snap: FlowRoomSnapshot | undefined;
  ctx: unknown;
  setBusy: (busy: boolean) => void;
  setNote: (note: string) => void;
  onSettled: () => void;
}): boolean {
  const { kind, target, snap, ctx, setBusy, setNote, onSettled } = input;
  if (!target || !snap?.flowId) return false;
  if (snap.remoteOwnerPid) {
    setNote(`⚠ 任务由另一窗口 (pid=${snap.remoteOwnerPid}) 持有，无法从本窗口直接${kind === "pause" ? "暂停" : "续跑"}`);
    return true;
  }
  if (kind === "pause") {
    if (!target.pauseActive || snap.status !== "running") return false;
    setBusy(true);
    setNote(`正在暂停任务 ${snap.flowId}…`);
    void target.pauseActive(ctx, snap.flowId).then(
      res => { setNote(res.paused ? `⏸ 已暂停 ${snap.flowId}（按 F5 或 r 可随时续跑）` : (res.reason ?? "当前任务未在运行")); },
      err => { setNote(`✕ 暂停失败: ${err instanceof Error ? err.message : String(err)}`); },
    ).finally(() => { setBusy(false); onSettled(); });
    return true;
  }
  if (snap.status === "waiting_input") {
    setNote("该任务正等你拍板，请按 Esc 回主会话回复");
    return true;
  }
  if (!target.resumeFlow || !DIRECT_RESUME_STATUSES.has(snap.status)) return false;
  setBusy(true);
  setNote(`正在续跑任务 ${snap.flowId}…`);
  void target.resumeFlow(ctx, snap.flowId, snap.checkpointVersion).then(
    res => { setNote(res.resumed ? (res.message ?? `▶ 已续跑 ${snap.flowId}`) : (res.message ?? "当前无法续跑该任务")); },
    err => { setNote(`✕ 续跑失败: ${err instanceof Error ? err.message : String(err)}`); },
  ).finally(() => { setBusy(false); onSettled(); });
  return true;
}

export function executeOverlayCancel(input: {
  bound: PendingFlowCancel;
  targets: readonly FlowMonitorTarget[];
  ctx: unknown;
  setBusy: (busy: boolean) => void;
  setNote: (note: string) => void;
  markDirty: () => void;
  onSettled: () => void;
}): void {
  const { bound, targets, ctx, setBusy, setNote, markDirty, onSettled } = input;
  const tgt = targets.find((t) => t.cwd === bound.cwd);
  const liveSnap = tgt ? ([...(tgt.listSnapshots?.() ?? []), targetSnap(tgt)].find((s) => s.flowId === bound.flowId) ?? null) : null;
  if (!tgt || !liveSnap) { setNote("⚠ 目标任务已不存在，已取消中止操作"); return; }
  if (liveSnap.remoteOwnerPid || bound.remoteOwnerPid) {
    setNote(`⚠ 由另一窗口 (pid=${liveSnap.remoteOwnerPid ?? bound.remoteOwnerPid}) 持有，无法从本窗口直接取消`);
    return;
  }
  const changedCheckpoint = !bound.activeRun && (bound.version === undefined || liveSnap.checkpointVersion !== bound.version
    || (liveSnap.updatedAt ?? null) !== bound.updatedAt);
  if (changedCheckpoint || liveSnap.status !== bound.status || !isOverlayCancellable(liveSnap)) {
    setNote(`⚠ 任务状态已变化（当前: ${liveSnap.status}），已取消中止操作`);
    return;
  }
  const active = tgt.room.hasActiveLeaseOwnership() && tgt.room.getSnapshot().flowId === bound.flowId;
  if (active !== Boolean(bound.activeRun) || (active && tgt.room.getAbortSignal() !== bound.activeRun)) {
    setNote("⚠ 执行窗口已变化，请重新确认。");
    return;
  }
  if (active && bound.activeRun) {
    const cancel = tgt.cancelActive;
    if (!cancel) { setNote("当前视图没有中止权限。"); return; }
    setBusy(true);
    setNote("正在发送中止指令…");
    void cancel(ctx, bound.flowId, bound.activeRun).then(
      ok => { setNote(ok ? "⏹ 已发送安全中止指令" : "当前任务未在运行"); },
      e => { setNote(`✕ ${e instanceof Error ? e.message : String(e)}`); },
    ).finally(() => { setBusy(false); onSettled(); });
  } else if (tgt.cancelFlowById && bound.version !== undefined) {
    const res = tgt.cancelFlowById(bound.flowId, {
      expectedStatus: bound.status, expectedUpdatedAt: bound.updatedAt, expectedStateVersion: bound.version,
    });
    markDirty();
    setNote(res.cancelled ? (res.reason ?? "⏹ 已取消该任务") : (res.reason ?? "无法取消该任务"));
  } else {
    setNote("当前任务无法取消");
  }
}

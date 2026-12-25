import { isAwaitingWinnerSelect, MAX_CONCURRENT_LANES, MAX_CONCURRENT_PLANS } from "../core/dag-graph.ts";
import { isPlanSlotOccupied, runProgress, summarizeRunWriteScope } from "../core/deliverable.ts";
import { resolveRunLaneCap } from "../core/resource-pool.ts";
import type { RunState } from "../core/types.ts";
import { DagScheduler, type SchedulerPoolHooks, type SchedulerRuntime, type StartRunInput } from "./dag-scheduler.ts";
import { restoreLastApplyUndo, type RestoreUndoResult } from "./fs-diff.ts";
import { loadSessionRuns, normalizeSessionId, saveSessionRun, withRunLock } from "./run-lock.ts";
import { formatDeliveryReport, normalizeHydratedRun, RunLaunchConflictError } from "./run-store.ts";
import { inspectGitRepo } from "./worktree.ts";
export type PoolTargetKind = "answer" | "select" | "resume" | "apply" | "preview" | "mutate" | "discard" | "status";
const TERMINAL_EVICT_STATUSES = new Set<RunState["status"]>(["completed", "applied", "cancelled"]);
const ACTIVE_STATUS_RANK: Record<RunState["status"], number> = {
  waiting_decision: 0, apply_failed: 1, ready_to_apply: 2, running: 3, verifying: 4, applying: 5,
  paused: 6, failed: 7, applied: 8, completed: 9, cancelled: 10,
};
const summarizeRunChoices = (runs: readonly RunState[]) =>
  runs.map((r) => `${r.runId}「${r.goal.slice(0, 32)}」[${r.status}，${summarizeRunWriteScope(r)}]`).join("；");
const byAge = (a: RunState, b: RunState) => (a.updatedAt ?? a.createdAt ?? 0) - (b.updatedAt ?? b.createdAt ?? 0);
function collectEvictableRuns(runs: readonly RunState[], targetMax: number): RunState[] {
  const cancelled = runs.filter((r) => r.status === "cancelled");
  const rest = runs.filter((r) => r.status !== "cancelled");
  const surplus = Math.max(0, rest.length - (targetMax - 1));
  const eligible = rest.filter((r) => TERMINAL_EVICT_STATUSES.has(r.status) || r.status === "failed");
  const rank = (r: RunState) => (TERMINAL_EVICT_STATUSES.has(r.status) ? 0 : 1);
  return [...cancelled, ...eligible.sort((a, b) => rank(a) - rank(b) || byAge(a, b)).slice(0, surplus)];
}
function selectCandidates(kind: PoolTargetKind, runs: readonly RunState[], stepId?: string): RunState[] {
  if (kind === "answer") {
    const waiting = runs.filter((r) => runProgress(r).waiting.length > 0);
    const byStep = waiting.length > 1 && stepId ? waiting.filter((r) => runProgress(r).waiting.some((s) => s.id === stepId)) : [];
    return byStep.length === 1 ? byStep : waiting;
  }
  if (kind === "select") return runs.filter(isAwaitingWinnerSelect);
  if (kind === "resume") return runs.filter((r) => r.status === "paused" || r.status === "failed");
  if (kind === "apply" || kind === "preview") {
    let cands = runs.filter((r) => r.status === "ready_to_apply" || r.status === "apply_failed");
    if (!cands.length && kind === "preview") cands = runs.filter((r) => Boolean(r.candidateCommit) || (isPlanSlotOccupied(r) && r.steps.some((s) => s.mode === "write")));
    return !cands.length && runs.length === 1 ? [...runs] : cands;
  }
  return runs.filter((r) => isPlanSlotOccupied(r) || r.status === "failed");
}
export class SessionPlanPool {
  private readonly sessionId?: string;
  private readonly slots = new Map<string, DagScheduler>();
  private wakeQueued = false;
  private readonly hooks: SchedulerPoolHooks = {
    multiSlot: true,
    allocateSlots: (run, runningInRun, runCap) => this.allocateSlots(run, runningInRun, runCap),
    onSlotReleased: () => this.scheduleWake(),
    disambiguateLabel: (stepId, runId) => (this.slots.size > 1 ? `${runId.slice(-6)}-${stepId}` : stepId),
    activeSessionLanes: () => Math.max(1, this.totalRunningSteps()),
  };
  private currentMaxLanes(preferred?: DagScheduler | null): number {
    const prefRt = preferred?.getRuntime?.();
    if (prefRt?.pi) return resolveRunLaneCap(prefRt);
    for (const slot of this.slots.values()) {
      const rt = slot.getRuntime?.();
      if (rt?.pi) return resolveRunLaneCap(rt);
    }
    return MAX_CONCURRENT_LANES;
  }
  constructor(sessionId?: string) { this.sessionId = normalizeSessionId(sessionId); }
  private totalRunningSteps(): number {
    let total = 0;
    for (const slot of this.slots.values()) total += slot.runningStepCount();
    return total;
  }
  private allocateSlots(run: RunState, runningInRun: number, runCap: number): number {
    const freeLanes = Math.max(0, this.currentMaxLanes(this.slots.get(run.runId)) - this.totalRunningSteps());
    if (!freeLanes) return 0;
    let otherStarved = 0;
    for (const slot of this.slots.values()) {
      const peer = slot.getRun();
      if (peer && peer.runId !== run.runId && !slot.runningStepCount() && slot.hasReadyWork()) otherStarved += 1;
    }
    const base = Math.max(0, freeLanes - otherStarved);
    const poolAllowance = runningInRun === 0 ? Math.min(freeLanes, Math.max(1, base)) : base;
    return Math.max(0, Math.min(runCap - runningInRun, poolAllowance));
  }
  private scheduleWake(): void {
    if (this.wakeQueued) return;
    this.wakeQueued = true;
    queueMicrotask(() => {
      this.wakeQueued = false;
      const cap = this.currentMaxLanes();
      const ready = [...this.slots.values()].filter((s) => s.hasReadyWork()).sort((a, b) =>
        ((a.runningStepCount() ? 1 : 0) - (b.runningStepCount() ? 1 : 0)) || ((a.getRun()?.createdAt ?? 0) - (b.getRun()?.createdAt ?? 0)));
      for (const slot of ready) { if (this.totalRunningSteps() >= cap) break; slot.wakeSchedule(); }
    });
  }
  hydrate(cwd: string): RunState[] {
    const seen = new Set<string>();
    for (const raw of loadSessionRuns(cwd, this.sessionId)) {
      seen.add(raw.runId);
      const existing = this.slots.get(raw.runId);
      if (existing?.hasOwnedActiveRun()) continue;
      const slot = existing ?? new DagScheduler(this.sessionId, this.hooks);
      slot.bindRun(normalizeHydratedRun(raw)); this.slots.set(raw.runId, slot);
    }
    for (const [id, slot] of [...this.slots.entries()]) if (!seen.has(id) && !slot.hasOwnedActiveRun()) this.slots.delete(id);
    return this.listRuns();
  }
  listRuns(): RunState[] {
    return [...this.slots.values()].map((s) => s.getRun()).filter((r): r is RunState => Boolean(r)).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  }
  getPrimaryRun = (): RunState | null =>
    [...this.listRuns()].sort((a, b) => (ACTIVE_STATUS_RANK[a.status] - ACTIVE_STATUS_RANK[b.status]) || ((b.updatedAt ?? 0) - (a.updatedAt ?? 0)))[0] ?? null;
  getScheduler = (runId?: string): DagScheduler | null => {
    const id = runId ?? this.getPrimaryRun()?.runId;
    return id ? (this.slots.get(id) ?? null) : null;
  };
  hasOwnedActiveRun = (): boolean => [...this.slots.values()].some((s) => s.hasOwnedActiveRun());
  pauseAllInterrupted = (): void => {
    for (const slot of this.slots.values()) if (slot.hasOwnedActiveRun()) { try { slot.pauseRun(undefined, true); } catch (err) { void err; } }
  };
  waitForIdle = async (): Promise<void> => { await Promise.allSettled([...this.slots.values()].map((s) => s.waitForIdle())); };
  async resumeInterrupted(cwd: string, runtime: SchedulerRuntime, includeAll = false): Promise<RunState[]> {
    const resumed: RunState[] = [];
    for (const run of this.hydrate(cwd)) {
      const ok = (run.status === "paused" && (includeAll || run.interrupted)) || (includeAll && run.status === "failed");
      const slot = ok ? this.slots.get(run.runId) : undefined;
      if (!slot || slot.hasOwnedActiveRun()) continue;
      try { resumed.push(await slot.resumeRun(runtime, true)); } catch (err) { void err; }
    }
    return resumed;
  }
  startRun(input: StartRunInput): RunState {
    const runs = this.hydrate(input.cwd), occupied = runs.filter(isPlanSlotOccupied);
    if (occupied.length >= MAX_CONCURRENT_PLANS) {
      throw new RunLaunchConflictError(
        `当前会话并存的未完结计划已达上限（${occupied.length}/${MAX_CONCURRENT_PLANS}：${summarizeRunChoices(occupied)}）。`
        + '同目标补充请改用 dag_control(action="extend"|"steer", runId=...)；若确需新开独立计划，请先完成确认写回（preview/apply）、放弃（discard）或取消（cancel）其中一项腾出槽位。',
      );
    }
    const evict = collectEvictableRuns(runs, MAX_CONCURRENT_PLANS), slot = new DagScheduler(this.sessionId, this.hooks);
    const run = slot.startRun({ ...input, priorRuns: runs, evictRunIds: evict.map((r) => r.runId) });
    for (const old of evict) if (!this.slots.get(old.runId)?.hasOwnedActiveRun()) this.slots.delete(old.runId);
    this.slots.set(run.runId, slot);
    return run;
  }
  resolveTarget(kind: PoolTargetKind, cwd: string, runId?: string, stepId?: string): DagScheduler | null {
    const runs = this.hydrate(cwd);
    if (runId) {
      const hit = this.slots.get(runId);
      if (!hit) throw new Error(`未找到计划 runId="${runId}"。${runs.length ? `当前会话计划：${summarizeRunChoices(runs)}` : "当前会话暂无任务计划。"}`);
      return hit;
    }
    if (!runs.length) return null;
    if (kind === "status") return this.getScheduler();
    const candidates = selectCandidates(kind, runs, stepId);
    if (!candidates.length) return this.getScheduler();
    if (candidates.length === 1) return this.slots.get(candidates[0]!.runId) ?? null;
    throw new Error(`当前有 ${candidates.length} 个计划同时处于可操作状态，请显式传入 runId：${summarizeRunChoices(candidates)}`);
  }
  undoApply(cwd: string, runId?: string): RestoreUndoResult {
    const runs = this.hydrate(cwd);
    if (runs.some((r) => r.status === "applying")) {
      return { ok: false, restoredFiles: [], skippedFiles: [], driftedFiles: [], error: "当前正有计划正在写回落盘，请待写回结束后再撤回。" };
    }
    const anchor = (runId ? runs.find((r) => r.runId === runId) : undefined) ?? runs[0];
    const lockRoot = anchor?.cwd ?? inspectGitRepo(cwd).root;
    return withRunLock(lockRoot, () => {
      const res = restoreLastApplyUndo(anchor?.cwd ?? lockRoot, runId), slot = res.ok && res.runId ? this.slots.get(res.runId) : undefined;
      const matched = slot?.getRun();
      if (slot && matched && (matched.status === "applied" || matched.status === "apply_failed")) {
        Object.assign(matched, { status: matched.status === "applied" ? "completed" : "cancelled", undone: true, error: undefined, autoApplied: undefined, appliedFiles: undefined });
        matched.summary = formatDeliveryReport(matched); matched.updatedAt = Date.now();
        try { saveSessionRun(matched, { multiSlot: true }); } catch (err) { void err; }
        slot.bindRun(matched);
      }
      return res;
    });
  }
}

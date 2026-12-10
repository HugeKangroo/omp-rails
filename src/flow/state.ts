import { blockedOrigin } from "../core/flow-recovery.ts";
import { recordDiagnostic, runWithDiagnostic } from "../core/diagnostics.ts";
import {
  DEFAULT_LEASE_HEARTBEAT_MS, DEFAULT_LEASE_TTL_MS, isProcessAliveWithToken, LeaseLostError,
  projectDeadCheckpointAsInterrupted, type EnhanceStore, type PersistedFlowCheckpoint, type SettlementOutboxSeed,
} from "../core/store.ts";
import type {
  FlowGraphSnapshot, FlowLeaseMode, FlowMachineState, FlowRoomStatus, FlowRunResult,
  FlowUserSteer, RoleSpec, RoomEntry, VerificationCheckItem,
} from "../core/types.ts";
import {
  appendDuringSettlement, buildRoomObserver, createInitialRoomState, prepareRoomSettlement,
  saveSettledCheckpointWithRetry, type RoomExecution, type RoomIdentity, type RoomOutcome, type RoomProjection, type RoomRuntime,
} from "./state-settlement.ts";
import {
  acquireFlowRoomLease, buildPersistedFlowCheckpoint, cloneFlowRoomSnapshot, computeMaxIdSeq,
  deriveRoomFieldsFromMachine, drainPendingFlowSteers, extractReusedHandoffIdsFromMachineJson, findMatchingActiveControl,
  formatWorkerSteerPayload, isCheckpointResumable, resumableStatus, markInterruptedStagesAndEntries, parseDirectedSteer,
  recoverInterruptedMachineJson, snapshotFromCheckpoint, syncSteerRecord, updateJsonGoalField,
  type ActiveStageControls, type ConfirmedResume, type FlowObserver, type FlowRoomSnapshot, type StageTurnSummaryLike,
} from "./state-helpers.ts";

export { isCheckpointResumable, parseDirectedSteer, snapshotFromCheckpoint };
export type { ActiveStageControls, ConfirmedResume, FlowObserver, FlowRoomSnapshot, StageTurnSummaryLike, FlowRoomStatus };
export interface FlowRoomUiAdapter {
  mountWidget?: (room: FlowRoomManager, ctx?: any) => void; clearWidget?: (ctx?: any) => void;
  sendSummaryCard?: (snapshot: FlowRoomSnapshot, summary: string, ctx?: any) => void; requestRender?: () => void;
}

type DerivedRoomFields = Omit<ReturnType<typeof deriveRoomFieldsFromMachine>, "graphSnapshot" | "graphSpecJson" | "machineStateJson"> & {
  graphSnapshot: FlowGraphSnapshot | null; graphSpecJson: string | null; machineStateJson: string | null;
};

export class FlowRoomManager {
  private readonly id: RoomIdentity;
  private readonly exec: RoomExecution;
  private readonly view: RoomProjection;
  private readonly rt: RoomRuntime;
  get publicationRunnerToken() { return this.exec.leaseToken; }

  constructor(private readonly ui?: FlowRoomUiAdapter, private readonly store?: EnhanceStore, cwd?: string) {
    const init = createInitialRoomState(cwd);
    this.id = init.id; this.exec = init.exec; this.view = init.view; this.rt = init.rt;
    this.hydrateFromStore();
  }

  setGraphState(state: FlowMachineState, opts?: { strictPersist?: boolean }): number {
    const prev: DerivedRoomFields = {
      graphSnapshot: this.view.graphSnapshot, graphSpecJson: this.view.graphSpecJson, machineStateJson: this.view.machineStateJson,
      goal: this.id.goal, reason: this.exec.reason, currentIndex: this.exec.currentIndex, repairRound: this.exec.repairRound,
      lastHandoffId: this.exec.lastHandoffId, lastRejectionSig: this.exec.lastRejectionSig,
      nextStageSeq: this.exec.nextStageSeq, roleSnapshots: this.view.roleSnapshots,
    };
    this.applyDerivedFields(deriveRoomFieldsFromMachine(state, this.exec.nextStageSeq, this.id.goal, this.view.roleSnapshots));
    try {
      const saved = this.persist({ throwOnError: opts?.strictPersist });
      if (opts?.strictPersist && !saved) throw new Error("Required Flow checkpoint was not persisted.");
    } catch (err) {
      this.applyDerivedFields(prev);
      throw err;
    }
    this.notify(); return this.exec.stateVersion;
  }
  private applyDerivedFields(f: DerivedRoomFields): void {
    this.view.graphSnapshot = f.graphSnapshot; this.view.graphSpecJson = f.graphSpecJson;
    this.view.machineStateJson = f.machineStateJson; this.view.roleSnapshots = f.roleSnapshots;
    this.id.goal = f.goal; this.exec.reason = f.reason; this.exec.currentIndex = f.currentIndex;
    this.exec.repairRound = f.repairRound; this.exec.lastHandoffId = f.lastHandoffId;
    this.exec.lastRejectionSig = f.lastRejectionSig; this.exec.nextStageSeq = f.nextStageSeq;
  }
  getPersistedMachineState(): FlowMachineState | null {
    if (!this.view.machineStateJson) return null;
    try { return JSON.parse(this.view.machineStateJson) as FlowMachineState; } catch { return null; }
  }
  recordReuseAttestations(attestations: readonly import("../core/graph-types.ts").MandateReuseAttestation[]): void {
    const st = this.getPersistedMachineState();
    if (!st || attestations.length === 0) return;
    st.reuseAttestations = [...(st.reuseAttestations ?? []).filter((a) => !attestations.some((n) => n.nodeId === a.nodeId && n.toRev === a.toRev)), ...attestations];
    this.view.machineStateJson = JSON.stringify(st);
    if (this.hasActiveLeaseOwnership()) this.persist();
  }
  isRunning(): boolean { return this.exec.status === "running"; }
  getUserSteers(): readonly FlowUserSteer[] { return this.view.userSteers; }
  getAbortSignal(): AbortSignal | undefined { return this.rt.flowAbortController?.signal; }
  hasActiveLeaseOwnership(): boolean {
    if (this.exec.status !== "running" || !this.id.flowId) return false;
    if (!this.store || this.store.isClosed()) return true;
    if (!this.exec.leaseToken) return false;
    try { const live = this.store.getProjectFlowLease(this.id.flowId); return Boolean(live && live.flowId === this.id.flowId && live.leaseToken === this.exec.leaseToken); }
    catch { return false; }
  }
  isResumable(): boolean {
    return Boolean(this.id.flowId && this.id.mandateId && this.id.roleChain.length > 0
      && (this.view.graphSnapshot !== null || this.exec.currentIndex < this.id.roleChain.length)
      && resumableStatus(this.exec.status, this.view.machineStateJson));
  }

  subscribe(fn: () => void): () => void { this.rt.listeners.add(fn); return () => { this.rt.listeners.delete(fn); }; }
  private notify(): void {
    this.view.viewRevision++;
    runWithDiagnostic("room:render", "UI requestRender failed", () => this.ui?.requestRender?.(), this.id.cwd);
    for (const fn of this.rt.listeners) runWithDiagnostic("room:listener", "Room subscriber threw", fn, this.id.cwd);
  }
  private startSteerPoll(): void {
    this.stopSteerPoll();
    if (!this.store || this.store.isClosed() || this.exec.status !== "running") return;
    this.rt.steerPollTimer = setInterval(() => { if (this.exec.status !== "running") { this.stopSteerPoll(); return; } void this.drainPendingSteersInternal({ phase: "mid_stage" }); }, 150);
    this.rt.steerPollTimer.unref?.();
    this.rt.leaseHeartbeatTimer = setInterval(() => {
      if (this.exec.status !== "running" || !this.id.flowId || !this.exec.leaseToken || !this.store || this.store.isClosed()) { this.stopSteerPoll(); return; }
      try { if (!this.store.renewFlowLease(this.id.flowId, this.exec.leaseToken, DEFAULT_LEASE_TTL_MS, { nonBlocking: true })) this.onOwnershipLost(); }
      catch (error) { recordDiagnostic("room:lease-renew", "Failed to renew Flow lease", { cwd: this.id.cwd, error }); }
    }, DEFAULT_LEASE_HEARTBEAT_MS);
    this.rt.leaseHeartbeatTimer.unref?.();
  }
  private onOwnershipLost(ctx?: unknown): void {
    this.exec.leaseToken = null; this.exec.cancelled = true; this.exec.status = "idle";
    this.stopSteerPoll(); this.rt.flowAbortController?.abort(); this.ui?.clearWidget?.(ctx); this.notify();
  }
  private stopSteerPoll(keepHeartbeat = false): void {
    if (this.rt.steerPollTimer !== null) { clearInterval(this.rt.steerPollTimer); this.rt.steerPollTimer = null; }
    if (!keepHeartbeat && this.rt.leaseHeartbeatTimer !== null) { clearInterval(this.rt.leaseHeartbeatTimer); this.rt.leaseHeartbeatTimer = null; }
  }

  private checkpoint(snap: FlowRoomSnapshot, machineStateJson = this.view.machineStateJson): PersistedFlowCheckpoint {
    const owned = snap.status === "running";
    return buildPersistedFlowCheckpoint(snap, {
      lastHandoffId: this.exec.lastHandoffId, maxRepairRounds: this.exec.maxRepairRounds,
      ownerPid: owned ? process.pid : null, ownerStartToken: owned ? this.rt.selfStartToken : null,
      leaseToken: owned ? this.exec.leaseToken : null, stateVersion: this.exec.stateVersion,
      nextStageSeq: this.exec.nextStageSeq, lastRejectionSig: this.exec.lastRejectionSig,
      graphSpecJson: this.view.graphSpecJson, machineStateJson,
      leaseMode: this.id.leaseMode, originSessionId: this.id.originSessionId, updatedAt: new Date().toISOString(),
    });
  }
  private persist(opts?: { allowUnfencedRecovery?: boolean; throwOnError?: boolean; settlementOutbox?: SettlementOutboxSeed }): boolean | undefined {
    if (this.exec.settling || this.exec.disposed || !this.store || this.store.isClosed() || !this.id.flowId || !this.id.mandateId) return;
    if (!this.exec.leaseToken && !opts?.allowUnfencedRecovery) return;
    try {
      const saveOpts = this.exec.leaseToken || opts?.settlementOutbox
        ? { ...(this.exec.leaseToken ? { expectedLeaseToken: this.exec.leaseToken } : {}), ...(opts?.settlementOutbox ? { settlementOutbox: opts.settlementOutbox } : {}) }
        : undefined;
      const saved = this.store.saveFlowCheckpoint(this.checkpoint(this.buildRawSnapshot()), saveOpts);
      if (saved) {
        if (typeof saved.stateVersion === "number") this.exec.stateVersion = saved.stateVersion;
        if (Array.isArray(saved.userSteers)) this.view.userSteers = saved.userSteers.map((u) => ({ ...u }));
        return true;
      }
    } catch (err) {
      if (err instanceof LeaseLostError) this.onOwnershipLost();
      else recordDiagnostic("room:persist", `Failed to persist Flow "${this.id.flowId}" checkpoint`, { cwd: this.id.cwd, error: err });
      if (opts?.throwOnError) throw err;
    }
  }
  syncGoal(nextGoal: string): void {
    const clean = nextGoal.trim();
    if (!clean || clean === this.id.goal) return;
    this.id.goal = clean;
    this.view.graphSpecJson = updateJsonGoalField(this.view.graphSpecJson, clean, false);
    this.view.machineStateJson = updateJsonGoalField(this.view.machineStateJson, clean, true);
    if (this.exec.settling) { this.notify(); return; }
    if (this.hasActiveLeaseOwnership()) this.persist();
    else if (this.id.flowId && this.store && !this.store.isClosed()) this.store.updateFlowRunGoal(this.id.flowId, clean);
    this.notify();
  }

  private applyCheckpointState(cp: PersistedFlowCheckpoint): void {
    const snap = snapshotFromCheckpoint(cp, this.id.cwd);
    this.id.flowId = cp.flowId; this.id.mandateId = cp.mandateId; this.id.goal = cp.goal;
    this.id.cwd = snap.cwd ?? this.id.cwd; this.id.roleChain = [...cp.roleChain]; this.id.leaseMode = cp.leaseMode ?? "write_main";
    this.id.verifiedSourceFlowId = snap.verifiedSourceFlowId; this.id.inheritedVerificationChecks = snap.inheritedVerificationChecks;
    this.exec.currentIndex = cp.currentIndex; this.exec.repairRound = cp.repairRound;
    this.exec.lastHandoffId = cp.lastHandoffId; this.exec.maxRepairRounds = cp.maxRepairRounds;
    this.exec.stateVersion = cp.stateVersion ?? 0; this.exec.startedAt = snap.startedAt;
    this.exec.endedAt = snap.endedAt; this.exec.reason = snap.reason; this.exec.lastRejectionSig = cp.lastRejectionSig ?? null;
    this.view.entries = snap.entries; this.view.stages = snap.stages; this.view.userSteers = snap.userSteers ?? [];
    this.view.graphSnapshot = snap.graphSnapshot ?? null; this.view.roleSnapshots = snap.roleSnapshots ?? null;
    this.view.graphSpecJson = cp.graphSpecJson ?? null; this.view.machineStateJson = cp.machineStateJson ?? null;
    this.view.seq = Math.max(this.view.entries.length, computeMaxIdSeq(this.view.entries, this.view.stages)) + 1;
    this.exec.nextStageSeq = Math.max(cp.nextStageSeq ?? 0, this.view.stages.length, this.view.seq);
  }
  syncFromCheckpoint(cp: PersistedFlowCheckpoint, ctx?: any): void {
    if (this.exec.status === "running" || this.id.flowId !== cp.flowId || cp.status === "running") return;
    this.applyCheckpointState(cp);
    this.exec.status = cp.status as FlowRoomStatus; this.exec.activeStageId = null;
    if (this.exec.status !== "waiting_input") this.ui?.clearWidget?.(ctx);
    this.notify();
  }
  private hydrateFromStore(): void {
    if (process.env.OMP_ENHANCE_SUBPROCESS === "1") return;
    let cp;
    try { cp = this.store?.getLatestFlowCheckpoint(); } catch { return; }
    if (!cp || (cp.status === "running" && cp.ownerPid != null && isProcessAliveWithToken(cp.ownerPid, cp.ownerStartToken))) return;
    this.applyCheckpointState(cp);
    if (cp.status !== "running") { this.exec.status = cp.status as FlowRoomStatus; return; }
    this.exec.status = "interrupted"; this.exec.activeStageId = null; this.exec.endedAt = new Date().toISOString();
    this.exec.reason = "上次进程中断，可在总秘书 (/coord) 中断点续跑";
    markInterruptedStagesAndEntries(this.view.stages, this.view.entries, this.exec.endedAt);
    const rec = recoverInterruptedMachineJson(this.view.machineStateJson, this.exec.endedAt);
    if (rec) { this.view.machineStateJson = rec.machineStateJson; this.view.graphSnapshot = rec.graphSnapshot; }
  }

  private buildRawSnapshot(): FlowRoomSnapshot {
    if (this.view.reusedCache.json !== this.view.machineStateJson) {
      this.view.reusedCache = { json: this.view.machineStateJson, ids: extractReusedHandoffIdsFromMachineJson(this.view.machineStateJson) };
    }
    return {
      viewRevision: this.view.viewRevision, flowId: this.id.flowId, mandateId: this.id.mandateId, goal: this.id.goal,
      ...(this.id.cwd ? { cwd: this.id.cwd } : {}), roleChain: this.id.roleChain, status: this.exec.status,
      currentIndex: this.exec.currentIndex, repairRound: this.exec.repairRound,
      ...(this.exec.reason ? { reason: this.exec.reason } : {}), startedAt: this.exec.startedAt, endedAt: this.exec.endedAt,
      activeStageId: this.exec.activeStageId, entries: this.view.entries, stages: this.view.stages, userSteers: this.view.userSteers,
      ...(this.view.graphSnapshot ? { graphSnapshot: this.view.graphSnapshot } : {}),
      ...(this.view.roleSnapshots ? { roleSnapshots: this.view.roleSnapshots } : {}),
      ...(this.id.verifiedSourceFlowId ? { verifiedSourceFlowId: this.id.verifiedSourceFlowId } : {}),
      ...(this.id.inheritedVerificationChecks?.length ? { inheritedVerificationChecks: this.id.inheritedVerificationChecks } : {}),
      ...(this.view.reusedCache.ids.length > 0 ? { reusedHandoffIds: this.view.reusedCache.ids } : {}),
    };
  }
  getSnapshot(): FlowRoomSnapshot {
    if (this.exec.status === "idle" && this.id.flowId) {
      const persisted = this.getPersistedSnapshotById(this.id.flowId);
      if (persisted) return persisted;
    }
    return cloneFlowRoomSnapshot({ ...this.buildRawSnapshot(), checkpointVersion: this.exec.stateVersion, blockedOrigin: blockedOrigin(this.exec.status, this.view.machineStateJson) });
  }
  private mapPersistedCheckpoint(raw: PersistedFlowCheckpoint): FlowRoomSnapshot {
    const isLiveSelf = this.hasActiveLeaseOwnership() && this.id.flowId === raw.flowId;
    const cp = raw.status === "running" && !isLiveSelf ? projectDeadCheckpointAsInterrupted(raw) : raw;
    const snap = snapshotFromCheckpoint(cp, this.id.cwd);
    return cp.status === "running" && !isLiveSelf ? { ...snap, remoteOwnerPid: cp.ownerPid ?? process.pid } : snap;
  }
  getPersistedSnapshotById(flowId: string): FlowRoomSnapshot | null {
    if (!this.store || this.store.isClosed()) return null;
    try { const raw = this.store.getFlowCheckpoint(flowId); return raw ? this.mapPersistedCheckpoint(raw) : null; } catch { return null; }
  }
  listPersistedSnapshots(limit = 200): FlowRoomSnapshot[] {
    if (!this.store || this.store.isClosed()) return [];
    try { return this.store.listFlowSummaryCheckpoints(limit).map((raw) => this.mapPersistedCheckpoint(raw)); } catch { return []; }
  }
  searchPersistedSnapshots(query: string, limit = 200): FlowRoomSnapshot[] {
    if (!this.store || this.store.isClosed()) return [];
    const q = query.trim();
    if (!q) return this.listPersistedSnapshots(limit);
    try {
      const rows = this.store.searchFlowCheckpoints(q, limit), exact = this.store.getFlowCheckpoint(q);
      const merged = exact && !rows.some((r) => r.flowId === exact.flowId) ? [exact, ...rows] : rows;
      return merged.map((raw) => this.mapPersistedCheckpoint(raw));
    } catch { return []; }
  }
  private insertBeforeRunning(entry: RoomEntry): void {
    const idx = this.exec.activeStageId ? this.view.entries.findIndex((e) => e.id === `stage-${this.exec.activeStageId}`) : -1;
    if (idx >= 0) this.view.entries.splice(idx, 0, entry); else this.view.entries.push(entry);
  }
  private syncSteerIntoMemory(s: FlowUserSteer, deliveredLive: boolean, stageId?: string | null): boolean {
    return syncSteerRecord(this.view.userSteers, (e) => this.insertBeforeRunning(e), this.view.entries, () => ++this.view.seq, s, deliveredLive, stageId);
  }
  private async drainPendingSteersInternal(info?: { roleId?: string; nodeId?: string; stageId?: string; phase?: "pre_stage" | "mid_stage" }): Promise<number> {
    if (this.exec.drainingSteers || this.exec.disposed || this.exec.status !== "running" || !this.id.flowId || !this.store || this.store.isClosed() || !this.hasActiveLeaseOwnership()) return 0;
    this.exec.drainingSteers = true;
    try {
      const drained = await drainPendingFlowSteers({
        store: this.store, flowId: this.id.flowId, stages: this.view.stages, controlStack: this.rt.controlStack, activeStageId: this.exec.activeStageId,
        syncSteer: (s, live, sid) => this.syncSteerIntoMemory(s, live, sid),
        onChanged: (persisted) => { if (persisted) this.persist(); this.notify(); }, info,
      });
      if (this.id.mandateId && this.exec.activeStageMandateRev > 0) {
        const liveM = this.store.getMandate(this.id.mandateId);
        if (liveM && liveM.rev > this.exec.activeStageMandateRev) { this.syncGoal(liveM.goal); await this.preemptActiveStageForRevision(); }
      }
      return drained;
    } finally { this.exec.drainingSteers = false; }
  }
  async preemptActiveStageForRevision(): Promise<boolean> {
    if (this.exec.status !== "running" || !this.hasActiveLeaseOwnership()) return false;
    const targets = [...this.rt.controlStack].reverse().filter((i) => typeof i.controls.preemptForRevision === "function");
    if (!targets.length) return false;
    this.exec.activeStageMandateRev = 0;
    let preempted = false;
    for (const item of targets) {
      try { await item.controls.preemptForRevision!(); preempted = true; }
      catch (error) { recordDiagnostic("room:preempt", "Stage revision preemption failed", { cwd: this.id.cwd, error }); }
    }
    return preempted;
  }

  private resetRunLifecycle(leaseToken: string | null, stateVersion: number): void {
    this.exec.leaseToken = leaseToken; this.exec.stateVersion = stateVersion;
    this.exec.disposed = false; this.exec.status = "running"; this.exec.cancelled = false;
    this.exec.pauseRequestedReason = null; this.exec.endedAt = null; this.exec.reason = undefined;
    this.exec.activeStageId = null; this.rt.controlStack = []; this.rt.flowAbortController = new AbortController();
    this.view.seq += 1;
  }
  beginFlow(input: {
    flowId?: string; mandateId?: string; goal: string; roleChain: string[]; leaseMode?: FlowLeaseMode;
    maxRepairRounds?: number; lastHandoffId?: string | null; initiatorText?: string; roleSnapshots?: Record<string, RoleSpec>;
    verifiedSourceFlowId?: string; inheritedVerificationChecks?: VerificationCheckItem[]; originSessionId?: string | null; ctx?: any;
  }): string {
    if (this.exec.status === "running") throw new Error("已有正在运行的协作 Flow；可通过 steer 插话、/flow 查看或 cancel 取消。");
    const nextFlowId = input.flowId ?? `flow-${Date.now().toString(36)}-${this.view.seq + 1}`;
    this.id.leaseMode = input.leaseMode ?? "write_main";
    const acq = acquireFlowRoomLease(this.store, nextFlowId, this.id.leaseMode, this.rt.selfStartToken);
    this.resetRunLifecycle(acq.leaseToken, acq.stateVersion);
    this.id.flowId = nextFlowId; this.id.originSessionId = input.originSessionId ?? null; this.exec.activeStageMandateRev = 0;
    this.id.verifiedSourceFlowId = input.verifiedSourceFlowId;
    this.id.inheritedVerificationChecks = input.inheritedVerificationChecks?.length ? input.inheritedVerificationChecks.map((c) => ({ ...c })) : undefined;
    this.id.mandateId = input.mandateId ?? ""; this.id.goal = input.goal; this.id.roleChain = [...input.roleChain];
    this.exec.currentIndex = 0; this.exec.repairRound = 0; this.exec.lastHandoffId = input.lastHandoffId ?? null;
    this.exec.maxRepairRounds = input.maxRepairRounds ?? 2; this.exec.nextStageSeq = 0; this.exec.lastRejectionSig = null;
    this.exec.startedAt = new Date().toISOString();
    this.view.graphSnapshot = null; this.view.graphSpecJson = null; this.view.machineStateJson = null;
    this.view.roleSnapshots = input.roleSnapshots ? { ...input.roleSnapshots } : null;
    this.view.userSteers = []; this.view.stages = [];
    this.view.entries = [{ id: `user-${this.view.seq}-init`, side: "right", speaker: "你", badge: "目标", tone: "success", text: input.initiatorText ?? input.goal, timestamp: this.exec.startedAt }];
    this.persist(); this.startSteerPoll(); this.ui?.mountWidget?.(this, input.ctx); this.notify();
    return this.id.flowId;
  }

  private loadResumableCheckpoint(targetFlowId?: string, confirmed?: ConfirmedResume): { cp: PersistedFlowCheckpoint | null; leaseFlowId: string } {
    const effectiveId = targetFlowId ?? this.id.flowId;
    let cp: PersistedFlowCheckpoint | null = null;
    if (this.store && !this.store.isClosed() && effectiveId) {
      cp = confirmed ? this.store.getFlowCheckpoint(effectiveId) : this.store.reclaimDeadCheckpoint(effectiveId);
      if (cp && !isCheckpointResumable(cp)) throw new Error(`Flow "${effectiveId}" 当前状态为 ${cp.status}，无法断点续跑。`);
      if (!cp && targetFlowId && targetFlowId !== this.id.flowId) throw new Error(`Unknown flowId "${targetFlowId}".`);
    }
    if (!cp && !this.isResumable()) throw new Error("当前没有可断点续跑的中断/失败 Flow。");
    return { cp, leaseFlowId: cp?.flowId ?? effectiveId! };
  }
  resumeFlow(ctx?: any, targetFlowId?: string, confirmed?: ConfirmedResume): {
    flowId: string; mandateId: string; roleChain: string[]; startIndex: number; repairRound: number;
    lastHandoffId: string | null; maxRepairRounds: number; initialStageSeq: number; lastRejectionSig: string | null;
  } {
    if (this.exec.status === "running") throw new Error("已有正在运行的协作 Flow；可通过 steer 插话、/flow 查看或 cancel 取消。");
    const { cp: initialCp, leaseFlowId } = this.loadResumableCheckpoint(targetFlowId, confirmed);
    const acq = acquireFlowRoomLease(this.store, leaseFlowId, initialCp?.leaseMode ?? this.id.leaseMode, this.rt.selfStartToken, confirmed);
    const cp = this.store && !this.store.isClosed() ? (this.store.getFlowCheckpoint(leaseFlowId) ?? initialCp) : initialCp;
    if (cp) this.applyCheckpointState(cp);
    this.resetRunLifecycle(acq.leaseToken, acq.stateVersion);
    const now = new Date().toISOString();
    const rec = confirmed?.proxy || confirmed?.human ? null : recoverInterruptedMachineJson(this.view.machineStateJson, now);
    if (rec) { this.view.machineStateJson = rec.machineStateJson; this.view.graphSnapshot = rec.graphSnapshot; }
    for (const st of this.view.stages) if (st.status === "running") { st.status = "aborted"; st.endedAt = now; st.activeTool = null; }
    const roleId = this.id.roleChain[this.exec.currentIndex] ?? this.id.roleChain[0]!, proxy = confirmed?.steer?.source === "coordinator";
    this.view.entries.push({
      id: `${proxy ? "coord" : "user"}-${this.view.seq}-resume`, side: proxy ? "left" : "right", speaker: proxy ? "coordinator" : "你",
      badge: "续跑", tone: "success", text: `从阶段 ${this.exec.currentIndex + 1}/${this.id.roleChain.length} (${roleId}) 断点继续`, timestamp: now,
    });
    this.persist(); this.startSteerPoll(); this.ui?.mountWidget?.(this, ctx); this.notify();
    return {
      flowId: this.id.flowId!, mandateId: this.id.mandateId, roleChain: [...this.id.roleChain],
      startIndex: this.exec.currentIndex, repairRound: this.exec.repairRound, lastHandoffId: this.exec.lastHandoffId,
      maxRepairRounds: this.exec.maxRepairRounds, initialStageSeq: this.exec.nextStageSeq, lastRejectionSig: this.exec.lastRejectionSig,
    };
  }

  private async recordSteer(
    steerText: string, targetRole: string | undefined, source: "user" | "coordinator" | undefined, evidenceRef: string | undefined,
    now: string, canDeliverNow: boolean, currentStageId: string | null, opts?: { expectedWaitingVersion?: number | null },
  ): Promise<{ steerId: string | undefined; savedToCheckpoint: boolean }> {
    if (this.store && !this.store.isClosed() && this.id.flowId) {
      const steer = { text: steerText, targetRole: targetRole ?? null, source, evidenceRef, createdAt: now };
      let appended: FlowUserSteer;
      if (this.exec.settling) {
        const write = appendDuringSettlement(this.store, this.id.flowId, steer, opts?.expectedWaitingVersion);
        this.rt.settlingSteers.add(write);
        try { appended = await write; } finally { this.rt.settlingSteers.delete(write); }
      } else appended = this.store.appendFlowSteer(this.id.flowId, steer, opts);
      this.syncSteerIntoMemory(appended, canDeliverNow, currentStageId);
      return { steerId: appended.steerId, savedToCheckpoint: true };
    }
    this.view.seq += 1;
    const localSteer: FlowUserSteer = { steerId: `local-${this.view.seq}`, text: steerText, ...(targetRole ? { targetRole } : {}), ...(source ? { source } : {}), ...(evidenceRef ? { evidenceRef } : {}), createdAt: now };
    this.syncSteerIntoMemory(localSteer, canDeliverNow, currentStageId);
    return { steerId: localSteer.steerId, savedToCheckpoint: false };
  }
  private async deliverSteerLive(
    matched: NonNullable<ReturnType<typeof findMatchingActiveControl>>, currentStageId: string, savedToCheckpoint: boolean,
    steerId: string | undefined, steerText: string, source: "user" | "coordinator" | undefined, evidenceRef: string | undefined, now: string,
  ): Promise<boolean> {
    const claimed = savedToCheckpoint && this.store && this.id.flowId && steerId
      ? this.store.markFlowSteersConsumed(this.id.flowId, [steerId], currentStageId) > 0 : true;
    if (!claimed) return false;
    await matched.control.controls.steer(formatWorkerSteerPayload(steerText, source, evidenceRef));
    const activeStage = matched.stage ?? this.view.stages.find((s) => s.stageId === currentStageId);
    if (activeStage) activeStage.notes.push(`${source === "coordinator" ? "协调员目检" : "你插话"}: ${steerText}`);
    const hit = steerId ? this.view.userSteers.find((u) => u.steerId === steerId) : undefined;
    if (hit) { hit.consumedAt = now; hit.consumedByStage = currentStageId; }
    return true;
  }
  async postUserSteer(message: string, ctx?: any, opts?: { source?: "user" | "coordinator"; evidenceRef?: string; expectedWaitingVersion?: number | null }): Promise<{
    steerId?: string; deliveryState: "delivered_to_stage" | "saved_pending_delivery";
    savedToCheckpoint: boolean; delivered: boolean; queuedForRole?: string; activeStageId: string | null;
  }> {
    const clean = message.trim();
    if (!clean) return { deliveryState: "saved_pending_delivery", savedToCheckpoint: false, delivered: false, activeStageId: this.exec.activeStageId };
    const { text: steerText, targetRole } = parseDirectedSteer(clean), now = new Date().toISOString();
    const source = opts?.source, evidenceRef = opts?.evidenceRef?.trim() || undefined;
    const ownsLive = !this.exec.settling && this.hasActiveLeaseOwnership();
    const matched = ownsLive ? findMatchingActiveControl(this.rt.controlStack, this.view.stages, targetRole, this.exec.activeStageId) : null;
    const currentStageId = matched?.control.stageId ?? this.exec.activeStageId, canDeliverNow = ownsLive && Boolean(matched);
    const { steerId, savedToCheckpoint } = await this.recordSteer(steerText, targetRole, source, evidenceRef, now, canDeliverNow, currentStageId, opts);
    const delivered = canDeliverNow && matched && currentStageId
      ? await this.deliverSteerLive(matched, currentStageId, savedToCheckpoint, steerId, steerText, source, evidenceRef, now) : false;
    if (ownsLive) { this.ui?.mountWidget?.(this, ctx); this.persist(); }
    this.notify();
    return {
      ...(steerId ? { steerId } : {}), deliveryState: delivered ? "delivered_to_stage" : "saved_pending_delivery",
      savedToCheckpoint, delivered, ...(targetRole && !delivered ? { queuedForRole: targetRole } : {}), activeStageId: canDeliverNow ? currentStageId : null,
    };
  }

  private actorSpeaker(actor: "user" | "coordinator" | "supervisor" | "budget" | "timeout"): string {
    return actor === "user" ? "你" : actor === "coordinator" ? "协调员" : actor === "supervisor" ? "督导" : actor === "budget" ? "预算护栏" : "超时护栏";
  }
  async cancelActiveFlow(ctx?: any, opts?: { actor?: "user" | "coordinator" | "supervisor" | "budget" | "timeout"; reason?: string }): Promise<boolean> {
    const run = this.rt.flowAbortController;
    if (this.exec.settling || this.exec.status !== "running" || !run || run.signal.aborted) return false;
    const actor = opts?.actor ?? "user", speaker = this.actorSpeaker(actor);
    const text = opts?.reason?.trim() || (actor === "user" ? "停止当前协作 Flow" : `由 ${speaker} 中止当前协作 Flow`);
    const controls = [...this.rt.controlStack].reverse();
    this.exec.pauseRequestedReason = null; this.exec.cancelled = true; this.stopSteerPoll(true); this.view.seq += 1;
    this.insertBeforeRunning({ id: `${actor}-${this.view.seq}-cancel`, side: actor === "user" ? "right" : "left", speaker, badge: "中止", tone: "warning", text, timestamp: new Date().toISOString() });
    run.abort(); await this.abortControls(controls, "cancel");
    if (this.rt.flowAbortController === run) { this.ui?.clearWidget?.(ctx); this.persist(); this.notify(); }
    return true;
  }
  async pauseActiveFlow(reason?: string, ctx?: any, opts?: { actor?: "user" | "coordinator" | "supervisor" | "budget" | "timeout" }): Promise<boolean> {
    if (this.exec.settling || this.exec.status !== "running") return false;
    const actor = opts?.actor ?? "user", speaker = this.actorSpeaker(actor);
    const prefix = actor === "user" ? "Paused by user" : `Paused by ${actor}`, label = reason?.trim() || prefix;
    this.exec.pauseRequestedReason = label.startsWith(prefix) ? label : `${prefix}: ${label}`;
    this.stopSteerPoll(true); this.rt.flowAbortController?.abort(); this.view.seq += 1;
    this.insertBeforeRunning({ id: `${actor}-${this.view.seq}-pause`, side: actor === "user" ? "right" : "left", speaker, badge: "⏸ 暂停", tone: "warning", text: `暂停当前协作 Flow（保留现场）：${this.exec.pauseRequestedReason}`, timestamp: new Date().toISOString() });
    await this.abortControls([...this.rt.controlStack].reverse(), "pause");
    this.ui?.clearWidget?.(ctx); this.persist(); this.notify(); return true;
  }
  private async abortControls(controls: Array<{ stageId: string; controls: ActiveStageControls }>, op: string): Promise<void> {
    for (const item of controls) {
      try { await item.controls.abort(); }
      catch (error) { recordDiagnostic(`room:${op}`, `Failed to abort stage ${item.stageId}`, { cwd: this.id.cwd, error }); }
    }
  }

  createObserver(_ctx?: any): FlowObserver {
    return buildRoomObserver({
      id: this.id, exec: this.exec, view: this.view, rt: this.rt,
      insertBeforeRunning: (e) => this.insertBeforeRunning(e), drainPendingSteers: (i) => this.drainPendingSteersInternal(i),
      syncGoal: (g) => this.syncGoal(g), persist: () => { this.persist(); }, notify: () => this.notify(),
    });
  }

  private prepareSettlement(outcome: RoomOutcome, keepHeartbeat = false) {
    this.stopSteerPoll(keepHeartbeat);
    return prepareRoomSettlement(this.buildRawSnapshot(), this.view.machineStateJson, this.view.seq, outcome, this.exec.cancelled, this.exec.pauseRequestedReason);
  }
  private applySettlement(candidate: ReturnType<typeof prepareRoomSettlement>): void {
    const { snap } = candidate;
    this.exec.status = snap.status; this.exec.reason = snap.reason; this.exec.endedAt = snap.endedAt;
    this.view.entries = snap.entries; this.view.graphSnapshot = snap.graphSnapshot ?? null;
    this.view.machineStateJson = candidate.machineStateJson; this.view.seq = candidate.seq;
    this.exec.pauseRequestedReason = null; this.exec.activeStageId = null; this.exec.activeStageMandateRev = 0;
    this.rt.controlStack = []; this.rt.flowAbortController = null;
  }
  private publishSettlement(summary: string, ctx?: any): FlowRoomSnapshot {
    this.stopSteerPoll(); this.exec.leaseToken = null; this.ui?.clearWidget?.(ctx);
    const snap = this.getSnapshot(); this.ui?.sendSummaryCard?.(snap, summary, ctx); this.notify(); return snap;
  }
  private settleRoom(outcome: RoomOutcome, ctx?: any, build?: (snap: FlowRoomSnapshot) => SettlementOutboxSeed | undefined): FlowRoomSnapshot {
    if (this.exec.disposed) return this.getSnapshot();
    const candidate = this.prepareSettlement(outcome);
    this.applySettlement(candidate);
    const seed = candidate.paused ? undefined : build?.(candidate.snap);
    const saved = this.persist(seed ? { settlementOutbox: seed } : undefined);
    if (this.exec.leaseToken && !saved) {
      try { this.store?.releaseProjectFlowLease(this.id.flowId ?? undefined, this.exec.leaseToken); }
      catch (error) { recordDiagnostic("room:release", "Failed to release flow lease after unsaved settlement", { cwd: this.id.cwd, error }); }
    }
    return this.publishSettlement(candidate.summary, ctx);
  }
  finishFlow(result: FlowRunResult, ctx?: any, build?: (snap: FlowRoomSnapshot) => SettlementOutboxSeed | undefined): FlowRoomSnapshot { return this.settleRoom({ result }, ctx, build); }
  failFlow(error: unknown, ctx?: any, build?: (snap: FlowRoomSnapshot) => SettlementOutboxSeed | undefined): FlowRoomSnapshot { return this.settleRoom({ error }, ctx, build); }
  async settleBackground(outcome: RoomOutcome, ctx: any, build: (snap: FlowRoomSnapshot) => SettlementOutboxSeed | undefined) {
    if (this.exec.settling) throw new Error("Background settlement already in progress.");
    this.exec.settling = true;
    try { return await this.commitBackground(outcome, ctx, build); } finally { this.exec.settling = false; }
  }
  private async commitBackground(outcome: RoomOutcome, ctx: unknown, build: (snap: FlowRoomSnapshot) => SettlementOutboxSeed | undefined) {
    const store = this.store, token = this.exec.leaseToken;
    if (this.exec.disposed || !store || store.isClosed() || !token) {
      if (this.exec.status === "running") this.onOwnershipLost(ctx);
      throw new Error("Cannot settle a background Flow without ownership.");
    }
    const candidate = this.prepareSettlement(outcome, true);
    const seed = candidate.paused ? undefined : build(candidate.snap);
    const saved = await saveSettledCheckpointWithRetry({
      store, cwd: this.id.cwd, token, stateVersion: this.exec.stateVersion, seed,
      isOwned: () => !this.exec.disposed && !store.isClosed() && this.exec.leaseToken === token,
      waitSettlingSteers: async () => { if (!this.rt.settlingSteers.size) return false; await Promise.allSettled(this.rt.settlingSteers); return true; },
      buildCheckpoint: () => {
        if (candidate.snap.goal !== this.id.goal) { candidate.snap.goal = this.id.goal; candidate.machineStateJson = updateJsonGoalField(candidate.machineStateJson, this.id.goal, true); }
        return this.checkpoint(candidate.snap, candidate.machineStateJson);
      },
      onAbandon: () => this.onOwnershipLost(ctx),
    });
    this.applySettlement(candidate); this.exec.stateVersion = saved.stateVersion ?? this.exec.stateVersion; this.view.userSteers = saved.userSteers ?? this.view.userSteers;
    return { seed, saved, snap: this.publishSettlement(candidate.summary, ctx) };
  }
  dispose(ctx?: any): void {
    this.exec.disposed = true; this.exec.cancelled = true; this.stopSteerPoll();
    this.rt.flowAbortController?.abort(); this.rt.flowAbortController = null;
    const tok = this.exec.leaseToken; this.exec.leaseToken = null;
    if (this.exec.status === "running" && tok) {
      runWithDiagnostic("room:dispose", "Release ownership on dispose", () => this.store?.releaseFlowOwnership(this.id.flowId, process.pid, tok), this.id.cwd);
      runWithDiagnostic("room:dispose", "Release lease on dispose", () => this.store?.releaseProjectFlowLease(this.id.flowId ?? undefined, tok), this.id.cwd);
    }
    for (const item of [...this.rt.controlStack].reverse()) {
      void Promise.resolve(item.controls.abort()).catch((error) => { recordDiagnostic("room:dispose", `Abort ${item.stageId} on dispose`, { cwd: this.id.cwd, error }); });
    }
    this.rt.controlStack = []; this.view.reusedCache = { json: null, ids: [] }; this.ui?.clearWidget?.(ctx); this.rt.listeners.clear();
  }
}

import { blockedOrigin } from "../core/flow-recovery.ts";
import { recordDiagnostic } from "../core/diagnostics.ts";
import {
  captureProcessStartToken, DEFAULT_LEASE_HEARTBEAT_MS, DEFAULT_LEASE_TTL_MS, isProcessAliveWithToken, isSqliteBusyError,
  LeaseLostError, projectDeadCheckpointAsInterrupted, type EnhanceStore, type PersistedFlowCheckpoint, type SettlementOutboxSeed,
} from "../core/store.ts";
import type { FlowGraphSnapshot, FlowLeaseMode, FlowMachineState, FlowRoomStatus, FlowRunResult, FlowStageTrace, FlowUserSteer, RoleSpec, RoomEntry, VerificationCheckItem } from "../core/types.ts";
import { buildFlowGraphSnapshot } from "./machine.ts";
import { abandonSettlement, appendDuringSettlement, prepareRoomSettlement, type RoomOutcome } from "./state-settlement.ts";
import {
  acquireFlowRoomLease, applyStageEndToRoom, buildPersistedFlowCheckpoint, cloneFlowRoomSnapshot, computeMaxIdSeq, drainPendingFlowSteers,
  extractReusedHandoffIdsFromMachineJson, findMatchingActiveControl, formatWorkerSteerPayload, isCheckpointResumable, resumableStatus, markInterruptedStagesAndEntries, parseDirectedSteer, recoverInterruptedMachineJson,
  snapshotFromCheckpoint, syncSteerRecord, updateJsonGoalField, type ActiveStageControls, type ConfirmedResume, type FlowObserver, type FlowRoomSnapshot, type StageTurnSummaryLike,
} from "./state-helpers.ts";

export { isCheckpointResumable, parseDirectedSteer, snapshotFromCheckpoint };
export type { ActiveStageControls, ConfirmedResume, FlowObserver, FlowRoomSnapshot, StageTurnSummaryLike, FlowRoomStatus };
export interface FlowRoomUiAdapter {
  mountWidget?: (room: FlowRoomManager, ctx?: any) => void; clearWidget?: (ctx?: any) => void;
  sendSummaryCard?: (snapshot: FlowRoomSnapshot, summary: string, ctx?: any) => void; requestRender?: () => void;
}

export class FlowRoomManager {
  private flowId: string | null = null; private mandateId = ""; private goal = ""; private roleChain: string[] = [];
  private status: FlowRoomStatus = "idle"; private currentIndex = 0; private repairRound = 0;
  private lastHandoffId: string | null = null; private maxRepairRounds = 2; private nextStageSeq = 0;
  private lastRejectionSig: string | null = null; private userSteers: FlowUserSteer[] = [];
  private graphSnapshot: FlowGraphSnapshot | null = null; private graphSpecJson: string | null = null;
  private machineStateJson: string | null = null; private leaseMode: FlowLeaseMode = "write_main";
  private roleSnapshots: Record<string, RoleSpec> | null = null; private verifiedSourceFlowId: string | undefined; private inheritedVerificationChecks: VerificationCheckItem[] | undefined;
  private reason: string | undefined; private startedAt: string | null = null; private endedAt: string | null = null;
  private activeStageId: string | null = null; private entries: RoomEntry[] = []; private stages: FlowStageTrace[] = [];
  private controlStack: Array<{ stageId: string; controls: ActiveStageControls }> = []; private flowAbortController: AbortController | null = null;
  get publicationRunnerToken() { return this.leaseToken; }
  private leaseToken: string | null = null; private stateVersion = 0; private originSessionId: string | null = null; private activeStageMandateRev = 0;
  private steerPollTimer: ReturnType<typeof setInterval> | null = null;
  private leaseHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private settling = false;
  private readonly settlingSteers = new Set<Promise<FlowUserSteer>>();
  private drainingSteers = false;
  private cancelled = false; private pauseRequestedReason: string | null = null; private disposed = false; private seq = 0; private cwd: string | undefined;
  private viewRevision = 0;
  private readonly selfStartToken = captureProcessStartToken(process.pid); private readonly listeners = new Set<() => void>();

  constructor(private readonly ui?: FlowRoomUiAdapter, private readonly store?: EnhanceStore, cwd?: string) { this.cwd = cwd; this.hydrateFromStore(); }

  setGraphState(state: FlowMachineState, opts?: { strictPersist?: boolean }): number {
    const prev = [this.graphSnapshot, this.graphSpecJson, this.machineStateJson, this.currentIndex, this.repairRound, this.lastHandoffId, this.lastRejectionSig, this.nextStageSeq, this.roleSnapshots] as const;
    this.graphSnapshot = buildFlowGraphSnapshot(state); this.graphSpecJson = JSON.stringify(state.spec);
    this.machineStateJson = JSON.stringify(state); this.repairRound = state.repairRound;
    const remIdx = state.nodeOrder.findIndex((id) => state.nodes[id]?.status !== "succeeded" && state.nodes[id]?.status !== "skipped");
    this.currentIndex = remIdx >= 0 ? remIdx : state.nodeOrder.length;
    this.lastHandoffId = state.lastHandoffId; this.lastRejectionSig = state.lastRejectionSig;
    this.nextStageSeq = Math.max(this.nextStageSeq, state.nextStageSeq);
    if (state.roleSnapshots) this.roleSnapshots = { ...state.roleSnapshots };
    try {
      const saved = this.persist({ throwOnError: opts?.strictPersist });
      if (opts?.strictPersist && !saved) throw new Error("Required Flow checkpoint was not persisted.");
    }
    catch (err) {
      [this.graphSnapshot, this.graphSpecJson, this.machineStateJson, this.currentIndex, this.repairRound, this.lastHandoffId, this.lastRejectionSig, this.nextStageSeq, this.roleSnapshots] = prev;
      throw err;
    }
    this.notify(); return this.stateVersion;
  }
  getPersistedMachineState(): FlowMachineState | null {
    if (!this.machineStateJson) return null;
    try { return JSON.parse(this.machineStateJson) as FlowMachineState; } catch { return null; }
  }
  recordReuseAttestations(attestations: readonly import("../core/graph-types.ts").MandateReuseAttestation[]): void {
    const st = this.getPersistedMachineState();
    if (!st || attestations.length === 0) return;
    st.reuseAttestations = [...(st.reuseAttestations ?? []).filter((a) => !attestations.some((n) => n.nodeId === a.nodeId && n.toRev === a.toRev)), ...attestations];
    this.machineStateJson = JSON.stringify(st);
    if (this.hasActiveLeaseOwnership()) this.persist();
  }
  isRunning(): boolean { return this.status === "running"; }
  getUserSteers(): readonly FlowUserSteer[] { return this.userSteers; }
  getAbortSignal(): AbortSignal | undefined { return this.flowAbortController?.signal; }
  hasActiveLeaseOwnership(): boolean {
    if (this.status !== "running" || !this.flowId) return false;
    if (!this.store || this.store.isClosed()) return true;
    if (!this.leaseToken) return false;
    try { const live = this.store.getProjectFlowLease(this.flowId); return Boolean(live && live.flowId === this.flowId && live.leaseToken === this.leaseToken); }
    catch { return false; }
  }
  isResumable(): boolean {
    return Boolean(this.flowId && this.mandateId && this.roleChain.length > 0 && (this.graphSnapshot !== null || this.currentIndex < this.roleChain.length) &&
      resumableStatus(this.status, this.machineStateJson));
  }

  subscribe(fn: () => void): () => void { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private notify(): void { this.viewRevision++; try { this.ui?.requestRender?.(); } catch {} for (const fn of this.listeners) { try { fn(); } catch {} } }
  private startSteerPoll(): void {
    this.stopSteerPoll();
    if (!this.store || this.store.isClosed() || this.status !== "running") return;
    this.steerPollTimer = setInterval(() => { if (this.status !== "running") { this.stopSteerPoll(); return; } void this.drainPendingSteersInternal({ phase: "mid_stage" }); }, 150);
    this.steerPollTimer.unref?.();
    this.leaseHeartbeatTimer = setInterval(() => {
      if (this.status !== "running" || !this.flowId || !this.leaseToken || !this.store || this.store.isClosed()) {
        this.stopSteerPoll();
        return;
      }
      try { this.store.renewFlowLease(this.flowId, this.leaseToken, DEFAULT_LEASE_TTL_MS); } catch {}
    }, DEFAULT_LEASE_HEARTBEAT_MS);
    this.leaseHeartbeatTimer.unref?.();
  }
  private stopSteerPoll(): void {
    if (this.steerPollTimer !== null) { clearInterval(this.steerPollTimer); this.steerPollTimer = null; }
    if (this.leaseHeartbeatTimer !== null) { clearInterval(this.leaseHeartbeatTimer); this.leaseHeartbeatTimer = null; }
  }

  private checkpoint(snap: FlowRoomSnapshot, machineStateJson = this.machineStateJson): PersistedFlowCheckpoint {
    const owned = snap.status === "running";
    return buildPersistedFlowCheckpoint(snap, {
      lastHandoffId: this.lastHandoffId, maxRepairRounds: this.maxRepairRounds,
      ownerPid: owned ? process.pid : null, ownerStartToken: owned ? this.selfStartToken : null,
      leaseToken: owned ? this.leaseToken : null, stateVersion: this.stateVersion,
      nextStageSeq: this.nextStageSeq, lastRejectionSig: this.lastRejectionSig,
      graphSpecJson: this.graphSpecJson, machineStateJson,
      leaseMode: this.leaseMode, originSessionId: this.originSessionId, updatedAt: new Date().toISOString(),
    });
  }

  private persist(opts?: { allowUnfencedRecovery?: boolean; throwOnError?: boolean; settlementOutbox?: SettlementOutboxSeed }): boolean | undefined {
    if (this.settling) return;
    if (this.disposed || !this.store || this.store.isClosed() || !this.flowId || !this.mandateId) return;
    if (!this.leaseToken && !opts?.allowUnfencedRecovery) return;
    try {
      const cp = this.checkpoint(this.buildRawSnapshot());
      const saveOpts = this.leaseToken || opts?.settlementOutbox
        ? { ...(this.leaseToken ? { expectedLeaseToken: this.leaseToken } : {}), ...(opts?.settlementOutbox ? { settlementOutbox: opts.settlementOutbox } : {}) }
        : undefined;
      const saved = this.store.saveFlowCheckpoint(cp, saveOpts);
      if (saved) {
        if (typeof saved.stateVersion === "number") this.stateVersion = saved.stateVersion;
        if (Array.isArray(saved.userSteers)) this.userSteers = saved.userSteers.map((u) => ({ ...u }));
        return true;
      }
    } catch (err) {
      if (err instanceof LeaseLostError) {
        this.leaseToken = null;
        this.cancelled = true;
        this.stopSteerPoll();
        this.flowAbortController?.abort();
      } else {
        recordDiagnostic("room:persist", `Failed to persist Flow "${this.flowId}" checkpoint`, { cwd: this.cwd, error: err });
      }
      if (opts?.throwOnError) throw err;
    }
  }

  syncGoal(nextGoal: string): void {
    const clean = nextGoal.trim();
    if (!clean || clean === this.goal) return;
    this.goal = clean;
    this.graphSpecJson = updateJsonGoalField(this.graphSpecJson, clean, false);
    this.machineStateJson = updateJsonGoalField(this.machineStateJson, clean, true);
    if (this.settling) { this.notify(); return; }
    if (this.hasActiveLeaseOwnership()) this.persist();
    else if (this.flowId && this.store && !this.store.isClosed()) this.store.updateFlowRunGoal(this.flowId, clean);
    this.notify();
  }

  private applyCheckpointState(cp: PersistedFlowCheckpoint): void {
    const snap = snapshotFromCheckpoint(cp, this.cwd);
    this.flowId = cp.flowId; this.mandateId = cp.mandateId; this.goal = cp.goal; this.cwd = snap.cwd ?? this.cwd;
    this.roleChain = [...cp.roleChain]; this.currentIndex = cp.currentIndex; this.repairRound = cp.repairRound;
    this.lastHandoffId = cp.lastHandoffId; this.maxRepairRounds = cp.maxRepairRounds; this.stateVersion = cp.stateVersion ?? 0;
    this.startedAt = snap.startedAt; this.endedAt = snap.endedAt; this.reason = snap.reason;
    this.entries = snap.entries; this.stages = snap.stages; this.userSteers = snap.userSteers ?? [];
    this.graphSnapshot = snap.graphSnapshot ?? null; this.roleSnapshots = snap.roleSnapshots ?? null; this.graphSpecJson = cp.graphSpecJson ?? null;
    this.verifiedSourceFlowId = snap.verifiedSourceFlowId; this.inheritedVerificationChecks = snap.inheritedVerificationChecks;
    this.machineStateJson = cp.machineStateJson ?? null; this.leaseMode = cp.leaseMode ?? "write_main";
    this.lastRejectionSig = cp.lastRejectionSig ?? null;
    this.seq = Math.max(this.entries.length, computeMaxIdSeq(this.entries, this.stages)) + 1;
    this.nextStageSeq = Math.max(cp.nextStageSeq ?? 0, this.stages.length, this.seq);
  }

  syncFromCheckpoint(cp: PersistedFlowCheckpoint, ctx?: any): void {
    if (this.status === "running" || this.flowId !== cp.flowId || cp.status === "running") return;
    this.applyCheckpointState(cp);
    this.status = cp.status as FlowRoomStatus; this.activeStageId = null;
    if (this.status !== "waiting_input") this.ui?.clearWidget?.(ctx);
    this.notify();
  }

  private hydrateFromStore(): void {
    if (process.env.OMP_ENHANCE_SUBPROCESS === "1") return;
    let cp;
    try { cp = this.store?.getLatestFlowCheckpoint(); } catch { return; }
    if (!cp || (cp.status === "running" && cp.ownerPid != null && isProcessAliveWithToken(cp.ownerPid, cp.ownerStartToken))) return;
    this.applyCheckpointState(cp);
    if (cp.status !== "running") { this.status = cp.status as FlowRoomStatus; return; }
    this.status = "interrupted"; this.activeStageId = null; this.endedAt = new Date().toISOString();
    this.reason = "上次进程中断，可在总秘书 (/coord) 中断点续跑";
    markInterruptedStagesAndEntries(this.stages, this.entries, this.endedAt);
    const rec = recoverInterruptedMachineJson(this.machineStateJson, this.endedAt);
    if (rec) { this.machineStateJson = rec.machineStateJson; this.graphSnapshot = rec.graphSnapshot; }
  }

  private buildRawSnapshot(): FlowRoomSnapshot {
    return {
      viewRevision: this.viewRevision, flowId: this.flowId, mandateId: this.mandateId, goal: this.goal, ...(this.cwd ? { cwd: this.cwd } : {}),
      roleChain: this.roleChain, status: this.status, currentIndex: this.currentIndex, repairRound: this.repairRound,
      ...(this.reason ? { reason: this.reason } : {}), startedAt: this.startedAt, endedAt: this.endedAt,
      activeStageId: this.activeStageId, entries: this.entries, stages: this.stages, userSteers: this.userSteers,
      ...(this.graphSnapshot ? { graphSnapshot: this.graphSnapshot } : {}),
      ...(this.roleSnapshots ? { roleSnapshots: this.roleSnapshots } : {}),
      ...(this.verifiedSourceFlowId ? { verifiedSourceFlowId: this.verifiedSourceFlowId } : {}),
      ...(this.inheritedVerificationChecks?.length ? { inheritedVerificationChecks: this.inheritedVerificationChecks } : {}),
      ...(() => { const rIds = extractReusedHandoffIdsFromMachineJson(this.machineStateJson); return rIds.length > 0 ? { reusedHandoffIds: rIds } : {}; })(),
    };
  }

  getSnapshot(): FlowRoomSnapshot {
    // After losing ownership there is no local runner. Follow the committed
    // checkpoint (including a replacement owner's progress) until next start.
    if (this.status === "idle" && this.flowId) {
      const persisted = this.getPersistedSnapshotById(this.flowId);
      if (persisted) return persisted;
    }
    return cloneFlowRoomSnapshot({
      ...this.buildRawSnapshot(), checkpointVersion: this.stateVersion, blockedOrigin: blockedOrigin(this.status, this.machineStateJson),
    });
  }
  private mapPersistedCheckpoint(raw: PersistedFlowCheckpoint): FlowRoomSnapshot {
    const isLiveSelf = this.hasActiveLeaseOwnership() && this.flowId === raw.flowId;
    const cp = raw.status === "running" && !isLiveSelf ? projectDeadCheckpointAsInterrupted(raw) : raw;
    const snap = snapshotFromCheckpoint(cp, this.cwd);
    return cp.status === "running" && !isLiveSelf ? { ...snap, remoteOwnerPid: cp.ownerPid ?? process.pid } : snap;
  }
  getPersistedSnapshotById(flowId: string): FlowRoomSnapshot | null {
    if (!this.store || this.store.isClosed()) return null;
    try {
      const raw = this.store.getFlowCheckpoint(flowId);
      return raw ? this.mapPersistedCheckpoint(raw) : null;
    } catch { return null; }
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
      const rows = this.store.searchFlowCheckpoints(q, limit);
      const exact = this.store.getFlowCheckpoint(q);
      const merged = exact && !rows.some((r) => r.flowId === exact.flowId) ? [exact, ...rows] : rows;
      return merged.map((raw) => this.mapPersistedCheckpoint(raw));
    } catch { return []; }
  }
  private insertBeforeRunning(entry: RoomEntry): void {
    const idx = this.activeStageId ? this.entries.findIndex((e) => e.id === `stage-${this.activeStageId}`) : -1;
    if (idx >= 0) this.entries.splice(idx, 0, entry); else this.entries.push(entry);
  }
  private syncSteerIntoMemory(s: FlowUserSteer, deliveredLive: boolean, stageId?: string | null): boolean {
    return syncSteerRecord(this.userSteers, (e) => this.insertBeforeRunning(e), this.entries, () => ++this.seq, s, deliveredLive, stageId);
  }
  private async drainPendingSteersInternal(info?: { roleId?: string; nodeId?: string; stageId?: string; phase?: "pre_stage" | "mid_stage" }): Promise<number> {
    if (this.drainingSteers || this.disposed || this.status !== "running" || !this.flowId || !this.store || this.store.isClosed() || !this.hasActiveLeaseOwnership()) return 0;
    this.drainingSteers = true;
    try {
      const drained = await drainPendingFlowSteers({
        store: this.store, flowId: this.flowId, stages: this.stages, controlStack: this.controlStack, activeStageId: this.activeStageId,
        syncSteer: (s, live, sid) => this.syncSteerIntoMemory(s, live, sid),
        onChanged: (persisted) => { if (persisted) this.persist(); this.notify(); }, info,
      });
      if (this.mandateId && this.activeStageMandateRev > 0) {
        const liveM = this.store.getMandate(this.mandateId);
        if (liveM && liveM.rev > this.activeStageMandateRev) { this.syncGoal(liveM.goal); await this.preemptActiveStageForRevision(); }
      }
      return drained;
    } finally { this.drainingSteers = false; }
  }
  async preemptActiveStageForRevision(): Promise<boolean> {
    if (this.status !== "running" || !this.hasActiveLeaseOwnership()) return false;
    const top = this.controlStack.at(-1);
    if (!top?.controls.preemptForRevision) return false;
    this.activeStageMandateRev = 0;
    try { await top.controls.preemptForRevision(); return true; } catch { return false; }
  }

  beginFlow(input: {
    flowId?: string; mandateId?: string; goal: string; roleChain: string[]; leaseMode?: FlowLeaseMode;
    maxRepairRounds?: number; lastHandoffId?: string | null; initiatorText?: string; roleSnapshots?: Record<string, RoleSpec>;
    verifiedSourceFlowId?: string; inheritedVerificationChecks?: VerificationCheckItem[]; originSessionId?: string | null; ctx?: any;
  }): string {
    if (this.status === "running") throw new Error("已有正在运行的协作 Flow；可通过 steer 插话、/flow 查看或 cancel 取消。");
    const nextFlowId = input.flowId ?? `flow-${Date.now().toString(36)}-${this.seq + 1}`;
    this.leaseMode = input.leaseMode ?? "write_main";
    const acq = acquireFlowRoomLease(this.store, nextFlowId, this.leaseMode, this.selfStartToken);
    this.leaseToken = acq.leaseToken; this.stateVersion = acq.stateVersion;
    this.disposed = false; this.seq += 1; this.flowId = nextFlowId; this.graphSnapshot = null; this.graphSpecJson = null; this.machineStateJson = null;
    this.originSessionId = input.originSessionId ?? null; this.activeStageMandateRev = 0;
    this.roleSnapshots = input.roleSnapshots ? { ...input.roleSnapshots } : null;
    this.verifiedSourceFlowId = input.verifiedSourceFlowId; this.inheritedVerificationChecks = input.inheritedVerificationChecks?.length ? input.inheritedVerificationChecks.map((c) => ({ ...c })) : undefined;
    this.mandateId = input.mandateId ?? ""; this.goal = input.goal; this.roleChain = [...input.roleChain];
    this.currentIndex = 0; this.repairRound = 0; this.lastHandoffId = input.lastHandoffId ?? null;
    this.maxRepairRounds = input.maxRepairRounds ?? 2; this.nextStageSeq = 0; this.lastRejectionSig = null;
    this.userSteers = []; this.status = "running"; this.reason = undefined;
    this.startedAt = new Date().toISOString(); this.endedAt = null; this.activeStageId = null;
    this.controlStack = []; this.flowAbortController = new AbortController(); this.cancelled = false; this.pauseRequestedReason = null; this.stages = [];
    this.entries = [{ id: `user-${this.seq}-init`, side: "right", speaker: "你", badge: "目标", tone: "success", text: input.initiatorText ?? input.goal, timestamp: this.startedAt }];
    this.persist(); this.startSteerPoll(); this.ui?.mountWidget?.(this, input.ctx); this.notify();
    return this.flowId;
  }

  resumeFlow(ctx?: any, targetFlowId?: string, confirmed?: ConfirmedResume): {
    flowId: string; mandateId: string; roleChain: string[]; startIndex: number; repairRound: number;
    lastHandoffId: string | null; maxRepairRounds: number; initialStageSeq: number; lastRejectionSig: string | null;
  } {
    if (this.status === "running") throw new Error("已有正在运行的协作 Flow；可通过 steer 插话、/flow 查看或 cancel 取消。");
    const effectiveId = targetFlowId ?? this.flowId;
    let cp: PersistedFlowCheckpoint | null = null;
    if (this.store && !this.store.isClosed() && effectiveId) {
      cp = confirmed ? this.store.getFlowCheckpoint(effectiveId) : this.store.reclaimDeadCheckpoint(effectiveId);
      if (cp && !isCheckpointResumable(cp)) throw new Error(`Flow "${effectiveId}" 当前状态为 ${cp.status}，无法断点续跑。`);
      if (!cp && targetFlowId && targetFlowId !== this.flowId) throw new Error(`Unknown flowId "${targetFlowId}".`);
    }
    if (!cp && !this.isResumable()) throw new Error("当前没有可断点续跑的中断/失败 Flow。");
    const leaseFlowId = cp?.flowId ?? effectiveId!;
    const resumeLeaseMode = cp?.leaseMode ?? this.leaseMode;
    const acq = acquireFlowRoomLease(this.store, leaseFlowId, resumeLeaseMode, this.selfStartToken, confirmed);
    if (this.store && !this.store.isClosed()) { cp = this.store.getFlowCheckpoint(leaseFlowId) ?? cp; if (cp) this.applyCheckpointState(cp); }
    this.leaseToken = acq.leaseToken; this.stateVersion = acq.stateVersion;

    this.disposed = false; this.status = "running"; this.cancelled = false; this.pauseRequestedReason = null;
    this.endedAt = null; this.reason = undefined; this.controlStack = [];
    this.flowAbortController = new AbortController(); this.activeStageId = null; this.seq += 1;
    const now = new Date().toISOString();
    const rec = confirmed?.proxy || confirmed?.human ? null : recoverInterruptedMachineJson(this.machineStateJson, now);
    if (rec) { this.machineStateJson = rec.machineStateJson; this.graphSnapshot = rec.graphSnapshot; }
    for (const st of this.stages) if (st.status === "running") { st.status = "aborted"; st.endedAt = now; st.activeTool = null; }
    const roleId = this.roleChain[this.currentIndex] ?? this.roleChain[0]!;
    const proxy = confirmed?.steer?.source === "coordinator";
    this.entries.push({
      id: `${proxy ? "coord" : "user"}-${this.seq}-resume`, side: proxy ? "left" : "right", speaker: proxy ? "coordinator" : "你",
      badge: "续跑", tone: "success", text: `从阶段 ${this.currentIndex + 1}/${this.roleChain.length} (${roleId}) 断点继续`, timestamp: now,
    });
    this.persist(); this.startSteerPoll(); this.ui?.mountWidget?.(this, ctx); this.notify();
    return {
      flowId: this.flowId!, mandateId: this.mandateId, roleChain: [...this.roleChain],
      startIndex: this.currentIndex, repairRound: this.repairRound, lastHandoffId: this.lastHandoffId,
      maxRepairRounds: this.maxRepairRounds, initialStageSeq: this.nextStageSeq, lastRejectionSig: this.lastRejectionSig,
    };
  }

  async postUserSteer(message: string, ctx?: any, opts?: { source?: "user" | "coordinator"; evidenceRef?: string; expectedWaitingVersion?: number | null }): Promise<{
    steerId?: string; deliveryState: "delivered_to_stage" | "saved_pending_delivery";
    savedToCheckpoint: boolean; delivered: boolean; queuedForRole?: string; activeStageId: string | null;
  }> {
    const clean = message.trim();
    if (!clean) return { deliveryState: "saved_pending_delivery", savedToCheckpoint: false, delivered: false, activeStageId: this.activeStageId };
    const { text: steerText, targetRole } = parseDirectedSteer(clean), now = new Date().toISOString();
    const source = opts?.source, evidenceRef = opts?.evidenceRef?.trim() || undefined;
    const ownsLive = !this.settling && this.hasActiveLeaseOwnership();
    const matched = ownsLive ? findMatchingActiveControl(this.controlStack, this.stages, targetRole, this.activeStageId) : null;
    const currentStageId = matched?.control.stageId ?? this.activeStageId;
    const activeStage = matched?.stage ?? (currentStageId ? this.stages.find((s) => s.stageId === currentStageId) : undefined);
    const canDeliverNow = ownsLive && Boolean(matched);

    let steerId: string | undefined, savedToCheckpoint = false;
    if (this.store && !this.store.isClosed() && this.flowId) {
      const steer = { text: steerText, targetRole: targetRole ?? null, source, evidenceRef, createdAt: now };
      let appended: FlowUserSteer;
      if (this.settling) {
        const write = appendDuringSettlement(this.store, this.flowId, steer, opts?.expectedWaitingVersion);
        this.settlingSteers.add(write);
        try { appended = await write; } finally { this.settlingSteers.delete(write); }
      } else appended = this.store.appendFlowSteer(this.flowId, steer, opts);
      steerId = appended.steerId; savedToCheckpoint = true;
      this.syncSteerIntoMemory(appended, canDeliverNow, currentStageId);
    } else {
      this.seq += 1;
      const localSteer: FlowUserSteer = { steerId: `local-${this.seq}`, text: steerText, ...(targetRole ? { targetRole } : {}), ...(source ? { source } : {}), ...(evidenceRef ? { evidenceRef } : {}), createdAt: now };
      steerId = localSteer.steerId;
      this.syncSteerIntoMemory(localSteer, canDeliverNow, currentStageId);
    }

    let delivered = false;
    if (canDeliverNow && matched && currentStageId) {
      const claimed = savedToCheckpoint && this.store && this.flowId && steerId
        ? this.store.markFlowSteersConsumed(this.flowId, [steerId], currentStageId) > 0 : true;
      if (claimed) {
        await matched.control.controls.steer(formatWorkerSteerPayload(steerText, source, evidenceRef));
        if (activeStage) activeStage.notes.push(`${source === "coordinator" ? "协调员目检" : "你插话"}: ${steerText}`);
        const hit = steerId ? this.userSteers.find((u) => u.steerId === steerId) : undefined;
        if (hit) { hit.consumedAt = now; hit.consumedByStage = currentStageId; }
        delivered = true;
      }
    }
    if (ownsLive) { this.ui?.mountWidget?.(this, ctx); this.persist(); }
    this.notify();
    return {
      ...(steerId ? { steerId } : {}), deliveryState: delivered ? "delivered_to_stage" : "saved_pending_delivery",
      savedToCheckpoint, delivered, ...(targetRole && !delivered ? { queuedForRole: targetRole } : {}),
      activeStageId: canDeliverNow ? currentStageId : null,
    };
  }

  async cancelActiveFlow(ctx?: any, opts?: { actor?: "user" | "coordinator" | "supervisor" | "budget" | "timeout"; reason?: string }): Promise<boolean> {
    const run = this.flowAbortController;
    if (this.settling || this.status !== "running" || !run || run.signal.aborted) return false;
    const actor = opts?.actor ?? "user";
    const speaker = actor === "user" ? "你" : actor === "coordinator" ? "协调员" : actor === "supervisor" ? "督导" : actor === "budget" ? "预算护栏" : "超时护栏";
    const text = opts?.reason?.trim() || (actor === "user" ? "停止当前协作 Flow" : `由 ${speaker} 中止当前协作 Flow`);
    const controls = [...this.controlStack].reverse();
    this.pauseRequestedReason = null; this.cancelled = true; this.stopSteerPoll(); this.seq += 1;
    this.insertBeforeRunning({ id: `${actor}-${this.seq}-cancel`, side: actor === "user" ? "right" : "left", speaker, badge: "中止", tone: "warning", text, timestamp: new Date().toISOString() });
    run.abort();
    for (const item of controls) { try { await item.controls.abort(); } catch {} }
    if (this.flowAbortController === run) { this.ui?.clearWidget?.(ctx); this.persist(); this.notify(); }
    return true;
  }
  async pauseActiveFlow(reason?: string, ctx?: any, opts?: { actor?: "user" | "coordinator" | "supervisor" | "budget" | "timeout" }): Promise<boolean> {
    if (this.settling || this.status !== "running") return false;
    const actor = opts?.actor ?? "user";
    const speaker = actor === "user" ? "你" : actor === "coordinator" ? "协调员" : actor === "supervisor" ? "督导" : actor === "budget" ? "预算护栏" : "超时护栏";
    const prefix = actor === "user" ? "Paused by user" : `Paused by ${actor}`;
    const label = reason?.trim() || prefix;
    this.pauseRequestedReason = label.startsWith(prefix) ? label : `${prefix}: ${label}`;
    this.cancelled = true; this.stopSteerPoll(); this.flowAbortController?.abort(); this.seq += 1;
    this.insertBeforeRunning({ id: `${actor}-${this.seq}-pause`, side: actor === "user" ? "right" : "left", speaker, badge: "⏸ 暂停", tone: "warning", text: `暂停当前协作 Flow（保留现场）：${this.pauseRequestedReason}`, timestamp: new Date().toISOString() });
    for (const item of [...this.controlStack].reverse()) { try { await item.controls.abort(); } catch {} }
    this.ui?.clearWidget?.(ctx); this.persist(); this.notify(); return true;
  }

  createObserver(_ctx?: any): FlowObserver {
    return {
      isCancelled: () => this.cancelled,
      allocateStageId: ({ roleId, round, stepIndex }) => `step-${++this.nextStageSeq}-r${round}-${stepIndex}-${roleId}`,
      getUserSteers: () => this.userSteers,
      drainPendingSteers: (info) => this.drainPendingSteersInternal(info),
      bindControls: (controls, stageId) => {
        const key = stageId ?? this.activeStageId ?? "stage";
        if (controls) this.controlStack = [...this.controlStack.filter((i) => i.stageId !== key), { stageId: key, controls }];
        else if (stageId) this.controlStack = this.controlStack.filter((i) => i.stageId !== stageId);
        else this.controlStack.pop();
      },
      onProgress: ({ currentIndex, repairRound, lastHandoffId, lastRejectionSig, nextStageSeq }) => {
        this.currentIndex = currentIndex; this.repairRound = repairRound; this.lastHandoffId = lastHandoffId;
        if (lastRejectionSig !== undefined) this.lastRejectionSig = lastRejectionSig;
        if (typeof nextStageSeq === "number") this.nextStageSeq = Math.max(this.nextStageSeq, nextStageSeq);
        this.persist();
      },
      onMandateSynced: (goal) => this.syncGoal(goal),
      onStageMandateSynced: (stageId, mandate) => {
        if (this.activeStageId === stageId && this.mandateId === mandate.id) this.activeStageMandateRev = Math.max(this.activeStageMandateRev, mandate.rev);
      },
      onStageStart: ({ stageId, nodeId, role, round, toTarget, modelLabel, mandateRev }) => {
        if (typeof mandateRev === "number") this.activeStageMandateRev = mandateRev;
        const existing = this.stages.find((s) => s.stageId === stageId);
        if (existing && existing.status === "running") { existing.modelLabel = modelLabel; if (nodeId) existing.nodeId = nodeId; this.activeStageId = stageId; this.persist(); this.notify(); return; }
        const finalStageId = existing ? `${stageId}-${++this.nextStageSeq}` : stageId, now = new Date().toISOString();
        this.insertBeforeRunning({ id: `stage-${finalStageId}`, side: "left", speaker: nodeId ?? role.id, target: toTarget, badge: round > 0 ? `● 返修#${round}` : "● 执行中", tone: "info", text: "正在分析上下文并准备执行...", timestamp: now, stageId: finalStageId });
        this.stages.push({ stageId: finalStageId, ...(nodeId ? { nodeId } : {}), roleId: role.id, roleName: role.name, round, status: "running", modelLabel, startedAt: now, endedAt: null, activeTool: null, calls: [], assistantText: "", envelope: null, notes: [] });
        this.activeStageId = finalStageId; this.persist(); this.notify();
      },
      onStageModelResolved: (stageId, modelLabel) => {
        const st = this.stages.find((s) => s.stageId === stageId && s.status === "running");
        if (st && st.modelLabel !== modelLabel) { st.modelLabel = modelLabel; this.persist(); this.notify(); }
      },
      onToolStart: (stageId, summary) => {
        const st = this.stages.find((s) => s.stageId === stageId); if (st) st.activeTool = summary;
        const en = this.entries.find((e) => e.id === `stage-${stageId}`); if (en) en.text = `⚙ ${summary}`;
        this.notify();
      },
      onToolEnd: (stageId, call) => {
        const st = this.stages.find((s) => s.stageId === stageId);
        if (st) {
          st.activeTool = null;
          if (!st.calls.some((c) => c.toolCallId === call.toolCallId)) st.calls.push(call);
          const en = this.entries.find((e) => e.id === `stage-${stageId}`);
          if (en) {
            const execCount = st.calls.filter((c) => c.executionOutcome !== "not_executed").length;
            en.text = call.executionOutcome === "not_executed"
              ? `⊘ 未执行（输出截断） · 已执行 ${execCount} 步 · ${call.summary ?? call.toolName}`
              : `${call.isError ? "✕" : "✓"} 已执行 ${execCount} 步 · ${call.summary ?? call.toolName}`;
          }
        }
        this.persist(); this.notify();
      },
      onSupervisorNote: (stageId, note) => {
        const st = this.stages.find((s) => s.stageId === stageId); if (st) st.notes.push(note);
        this.seq += 1;
        this.insertBeforeRunning({ id: `sup-${this.seq}`, side: "left", speaker: "supervisor", target: st?.roleId, badge: "↺ 督导", tone: "warning", text: note, timestamp: new Date().toISOString(), stageId });
        this.persist(); this.notify();
      },
      onStageEnd: (stageId, { status, outcome, reason, hostError }) => {
        this.activeStageId = applyStageEndToRoom({ stageId, status, outcome, reason, hostError, stages: this.stages, entries: this.entries, roleChain: this.roleChain });
        this.persist(); this.notify();
      },
    };
  }

  private prepareSettlement(outcome: RoomOutcome) {
    this.stopSteerPoll();
    return prepareRoomSettlement(this.buildRawSnapshot(), this.machineStateJson, this.seq, outcome, this.cancelled, this.pauseRequestedReason);
  }

  private applySettlement(candidate: ReturnType<typeof prepareRoomSettlement>): void {
    const { snap } = candidate;
    this.status = snap.status; this.reason = snap.reason; this.endedAt = snap.endedAt;
    this.entries = snap.entries; this.graphSnapshot = snap.graphSnapshot ?? null;
    this.machineStateJson = candidate.machineStateJson; this.seq = candidate.seq;
    this.pauseRequestedReason = null; this.activeStageId = null; this.controlStack = [];
    this.flowAbortController = null; this.activeStageMandateRev = 0;
  }

  private publishSettlement(summary: string, ctx?: any): FlowRoomSnapshot {
    this.leaseToken = null;
    this.ui?.clearWidget?.(ctx);
    const snap = this.getSnapshot();
    this.ui?.sendSummaryCard?.(snap, summary, ctx);
    this.notify(); return snap;
  }

  private settleRoom(outcome: RoomOutcome, ctx?: any, build?: (snap: FlowRoomSnapshot) => SettlementOutboxSeed | undefined): FlowRoomSnapshot {
    if (this.disposed) return this.getSnapshot();
    const candidate = this.prepareSettlement(outcome);
    this.applySettlement(candidate);
    const seed = candidate.paused ? undefined : build?.(candidate.snap);
    const saved = this.persist(seed ? { settlementOutbox: seed } : undefined);
    if (this.leaseToken && !saved) {
      try { this.store?.releaseProjectFlowLease(this.flowId ?? undefined, this.leaseToken); } catch {}
    }
    return this.publishSettlement(candidate.summary, ctx);
  }

  finishFlow(result: FlowRunResult, ctx?: any, build?: (snap: FlowRoomSnapshot) => SettlementOutboxSeed | undefined): FlowRoomSnapshot {
    return this.settleRoom({ result }, ctx, build);
  }
  failFlow(error: unknown, ctx?: any, build?: (snap: FlowRoomSnapshot) => SettlementOutboxSeed | undefined): FlowRoomSnapshot {
    return this.settleRoom({ error }, ctx, build);
  }

  async settleBackground(outcome: RoomOutcome, ctx: any, build: (snap: FlowRoomSnapshot) => SettlementOutboxSeed | undefined) {
    if (this.settling) throw new Error("Background settlement already in progress.");
    this.settling = true;
    try { return await this.commitBackground(outcome, ctx, build); }
    finally { this.settling = false; }
  }

  private async commitBackground(outcome: RoomOutcome, ctx: unknown, build: (snap: FlowRoomSnapshot) => SettlementOutboxSeed | undefined) {
    const store = this.store, token = this.leaseToken;
    if (this.disposed || !store || store.isClosed() || !token) throw new Error("Cannot settle a background Flow without ownership.");
    const candidate = this.prepareSettlement(outcome);
    const seed = candidate.paused ? undefined : build(candidate.snap);
    let cp = this.checkpoint(candidate.snap, candidate.machineStateJson);
    const options = { expectedLeaseToken: token, expectedStateVersion: this.stateVersion, settlementOutbox: seed, nonBlocking: true };
    const deadline = Date.now() + DEFAULT_LEASE_TTL_MS;
    while (!this.disposed && !store.isClosed() && this.leaseToken === token) {
      if (this.settlingSteers.size) { await Promise.allSettled(this.settlingSteers); continue; }
      // Carry forward the latest goal without rebasing the ownership fence,
      // changing the completed outcome or resampling the notification cursor.
      if (candidate.snap.goal !== this.goal) {
        candidate.snap.goal = this.goal;
        candidate.machineStateJson = updateJsonGoalField(candidate.machineStateJson, this.goal, true);
        cp = this.checkpoint(candidate.snap, candidate.machineStateJson);
      }
      let saved: PersistedFlowCheckpoint | null;
      try {
        saved = store.saveFlowCheckpoint(cp, options);
        if (!saved) throw new Error("Background checkpoint was not saved.");
      } catch (error) {
        if (isSqliteBusyError(error) && Date.now() < deadline) { await Bun.sleep(150); continue; }
        // Never publish or enqueue for an uncommitted result. On takeover the
        // old runner must not release the replacement owner's lease.
        recordDiagnostic("room:settle", "Background checkpoint did not commit", { cwd: this.cwd, error });
        abandonSettlement(store, cp.flowId, token);
        this.leaseToken = null;
        this.status = "idle";
        this.ui?.clearWidget?.(ctx);
        this.notify();
        throw error;
      }
      this.applySettlement(candidate);
      this.stateVersion = saved.stateVersion ?? this.stateVersion;
      this.userSteers = saved.userSteers ?? this.userSteers;
      const snap = this.publishSettlement(candidate.summary, ctx);
      return { seed, saved, snap };
    }
    throw new Error("Background Flow lost ownership before its checkpoint committed.");
  }
  dispose(ctx?: any): void {
    this.disposed = true; this.cancelled = true; this.stopSteerPoll(); this.flowAbortController?.abort(); this.flowAbortController = null;
    const tok = this.leaseToken; this.leaseToken = null;
    if (this.status === "running" && tok) {
      try { this.store?.releaseFlowOwnership(this.flowId, process.pid, tok); } catch {}
      try { this.store?.releaseProjectFlowLease(this.flowId ?? undefined, tok); } catch {}
    }
    for (const item of [...this.controlStack].reverse()) void Promise.resolve(item.controls.abort()).catch(() => {});
    this.controlStack = []; this.ui?.clearWidget?.(ctx); this.listeners.clear();
  }
}

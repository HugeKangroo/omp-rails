import { recordDiagnostic } from "../core/diagnostics.ts";
import {
  captureProcessStartToken, DEFAULT_LEASE_TTL_MS, isSqliteBusyError,
  type EnhanceStore, type PersistedFlowCheckpoint, type SettlementOutboxSeed,
} from "../core/store.ts";
import type {
  FlowGraphSnapshot, FlowLeaseMode, FlowMachineState, FlowRoomStatus, FlowRunResult,
  FlowStageTrace, FlowUserSteer, RoleSpec, RoomEntry, VerificationCheckItem,
} from "../core/types.ts";
import { buildFlowGraphSnapshot } from "./machine.ts";
import {
  applyStageEndToRoom, mapFlowRunStatusToRoomStatus, recoverInterruptedMachineJson,
  type ActiveStageControls, type FlowObserver, type FlowRoomSnapshot,
} from "./state-helpers.ts";

export type RoomOutcome = { result: FlowRunResult } | { error: unknown };

export interface RoomIdentity {
  flowId: string | null; mandateId: string; goal: string; cwd: string | undefined; roleChain: string[];
  leaseMode: FlowLeaseMode; originSessionId: string | null;
  verifiedSourceFlowId: string | undefined; inheritedVerificationChecks: VerificationCheckItem[] | undefined;
}
export interface RoomExecution {
  status: FlowRoomStatus; currentIndex: number; repairRound: number; maxRepairRounds: number;
  lastHandoffId: string | null; lastRejectionSig: string | null; nextStageSeq: number;
  reason: string | undefined; startedAt: string | null; endedAt: string | null;
  activeStageId: string | null; activeStageMandateRev: number; leaseToken: string | null; stateVersion: number;
  settling: boolean; drainingSteers: boolean; cancelled: boolean; pauseRequestedReason: string | null; disposed: boolean;
}
export interface RoomProjection {
  entries: RoomEntry[]; stages: FlowStageTrace[]; userSteers: FlowUserSteer[];
  graphSnapshot: FlowGraphSnapshot | null; graphSpecJson: string | null; machineStateJson: string | null;
  roleSnapshots: Record<string, RoleSpec> | null; seq: number; viewRevision: number;
  reusedCache: { json: string | null; ids: string[] };
}
export interface RoomRuntime {
  controlStack: Array<{ stageId: string; controls: ActiveStageControls }>;
  flowAbortController: AbortController | null;
  steerPollTimer: ReturnType<typeof setInterval> | null;
  leaseHeartbeatTimer: ReturnType<typeof setInterval> | null;
  settlingSteers: Set<Promise<FlowUserSteer>>;
  selfStartToken: string | null;
  listeners: Set<() => void>;
}

export function createInitialRoomState(cwd?: string): { id: RoomIdentity; exec: RoomExecution; view: RoomProjection; rt: RoomRuntime } {
  return {
    id: { flowId: null, mandateId: "", goal: "", cwd, roleChain: [], leaseMode: "write_main", originSessionId: null, verifiedSourceFlowId: undefined, inheritedVerificationChecks: undefined },
    exec: { status: "idle", currentIndex: 0, repairRound: 0, maxRepairRounds: 2, lastHandoffId: null, lastRejectionSig: null, nextStageSeq: 0, reason: undefined, startedAt: null, endedAt: null, activeStageId: null, activeStageMandateRev: 0, leaseToken: null, stateVersion: 0, settling: false, drainingSteers: false, cancelled: false, pauseRequestedReason: null, disposed: false },
    view: { entries: [], stages: [], userSteers: [], graphSnapshot: null, graphSpecJson: null, machineStateJson: null, roleSnapshots: null, seq: 0, viewRevision: 0, reusedCache: { json: null, ids: [] } },
    rt: { controlStack: [], flowAbortController: null, steerPollTimer: null, leaseHeartbeatTimer: null, settlingSteers: new Set(), selfStartToken: captureProcessStartToken(process.pid), listeners: new Set() },
  };
}

export function buildRoomObserver(ctx: {
  id: RoomIdentity; exec: RoomExecution; view: RoomProjection; rt: RoomRuntime;
  insertBeforeRunning: (entry: RoomEntry) => void;
  drainPendingSteers: (info?: { roleId?: string; nodeId?: string; stageId?: string; phase?: "pre_stage" | "mid_stage" }) => Promise<number>;
  syncGoal: (goal: string) => void; persist: () => void; notify: () => void;
}): FlowObserver {
  const { id, exec, view, rt, insertBeforeRunning, drainPendingSteers, syncGoal, persist, notify } = ctx;
  return {
    isCancelled: () => exec.cancelled, isPaused: () => Boolean(exec.pauseRequestedReason),
    getPauseReason: () => exec.pauseRequestedReason, getUserSteers: () => view.userSteers,
    allocateStageId: ({ roleId, round, stepIndex }) => `step-${++exec.nextStageSeq}-r${round}-${stepIndex}-${roleId}`,
    drainPendingSteers, onMandateSynced: syncGoal,
    bindControls: (controls, stageId) => {
      const key = stageId ?? exec.activeStageId ?? "stage";
      if (controls) rt.controlStack = [...rt.controlStack.filter((i) => i.stageId !== key), { stageId: key, controls }];
      else if (stageId) rt.controlStack = rt.controlStack.filter((i) => i.stageId !== stageId);
      else rt.controlStack.pop();
    },
    onProgress: ({ currentIndex, repairRound, lastHandoffId, lastRejectionSig, nextStageSeq }) => {
      exec.currentIndex = currentIndex; exec.repairRound = repairRound; exec.lastHandoffId = lastHandoffId;
      if (lastRejectionSig !== undefined) exec.lastRejectionSig = lastRejectionSig;
      if (typeof nextStageSeq === "number") exec.nextStageSeq = Math.max(exec.nextStageSeq, nextStageSeq);
      persist();
    },
    onStageMandateSynced: (stageId, mandate) => {
      if (exec.activeStageId === stageId && id.mandateId === mandate.id) exec.activeStageMandateRev = Math.max(exec.activeStageMandateRev, mandate.rev);
    },
    onStageStart: ({ stageId, nodeId, role, round, toTarget, modelLabel, mandateRev }) => {
      if (typeof mandateRev === "number") exec.activeStageMandateRev = mandateRev;
      const existing = view.stages.find((s) => s.stageId === stageId);
      if (existing && existing.status === "running") { existing.modelLabel = modelLabel; if (nodeId) existing.nodeId = nodeId; exec.activeStageId = stageId; persist(); notify(); return; }
      const finalStageId = existing ? `${stageId}-${++exec.nextStageSeq}` : stageId, now = new Date().toISOString();
      insertBeforeRunning({ id: `stage-${finalStageId}`, side: "left", speaker: nodeId ?? role.id, target: toTarget, badge: round > 0 ? `● 返修#${round}` : "● 执行中", tone: "info", text: "正在分析上下文并准备执行...", timestamp: now, stageId: finalStageId });
      view.stages.push({ stageId: finalStageId, ...(nodeId ? { nodeId } : {}), roleId: role.id, roleName: role.name, round, status: "running", modelLabel, startedAt: now, endedAt: null, activeTool: null, calls: [], assistantText: "", envelope: null, notes: [] });
      exec.activeStageId = finalStageId; persist(); notify();
    },
    onStageModelResolved: (stageId, modelLabel) => {
      const st = view.stages.find((s) => s.stageId === stageId && s.status === "running");
      if (st && st.modelLabel !== modelLabel) { st.modelLabel = modelLabel; persist(); notify(); }
    },
    onToolStart: (stageId, summary) => {
      const st = view.stages.find((s) => s.stageId === stageId); if (st) st.activeTool = summary;
      const en = view.entries.find((e) => e.id === `stage-${stageId}`); if (en) en.text = `⚙ ${summary}`;
      notify();
    },
    onToolEnd: (stageId, call) => {
      const st = view.stages.find((s) => s.stageId === stageId);
      if (st) {
        st.activeTool = null;
        if (!st.calls.some((c) => c.toolCallId === call.toolCallId)) st.calls.push(call);
        const en = view.entries.find((e) => e.id === `stage-${stageId}`);
        if (en) {
          const n = st.calls.filter((c) => c.executionOutcome !== "not_executed").length;
          en.text = call.executionOutcome === "not_executed" ? `⊘ 未执行（输出截断） · 已执行 ${n} 步 · ${call.summary ?? call.toolName}` : `${call.isError ? "✕" : "✓"} 已执行 ${n} 步 · ${call.summary ?? call.toolName}`;
        }
      }
      persist(); notify();
    },
    onSupervisorNote: (stageId, note) => {
      const st = view.stages.find((s) => s.stageId === stageId); if (st) st.notes.push(note);
      view.seq += 1;
      insertBeforeRunning({ id: `sup-${view.seq}`, side: "left", speaker: "supervisor", target: st?.roleId, badge: "↺ 督导", tone: "warning", text: note, timestamp: new Date().toISOString(), stageId });
      persist(); notify();
    },
    onStageEnd: (stageId, { status, outcome, reason, hostError }) => {
      exec.activeStageId = applyStageEndToRoom({ stageId, status, outcome, reason, hostError, stages: view.stages, entries: view.entries, roleChain: id.roleChain });
      persist(); notify();
    },
  };
}

// Compute a candidate without publishing it. A busy terminal transaction must
// leave the room running until checkpoint, lease and outbox commit together.
export function prepareRoomSettlement(
  current: FlowRoomSnapshot, machineStateJson: string | null, seq: number, outcome: RoomOutcome,
  cancelled: boolean, pauseReason: string | null,
) {
  const endedAt = new Date().toISOString();
  const snap: FlowRoomSnapshot = { ...current, entries: [...current.entries], activeStageId: null, endedAt };
  const result = "result" in outcome ? outcome.result : undefined;
  const paused = Boolean(pauseReason && (!result || result.status === "cancelled" || result.status === "interrupted"));
  if (paused) {
    snap.status = "interrupted"; snap.reason = pauseReason!;
    const rec = recoverInterruptedMachineJson(machineStateJson, endedAt);
    if (rec) { machineStateJson = rec.machineStateJson; snap.graphSnapshot = rec.graphSnapshot; }
  } else if (cancelled && result?.status !== "completed") {
    snap.status = "cancelled"; snap.reason = result?.reason || "Cancelled by user";
  } else if (result) {
    snap.reason = result.reason; snap.status = mapFlowRunStatusToRoomStatus(result.status);
    if (result.status === "rejected_max_rounds" || result.status === "stagnated") {
      snap.entries.push({ id: `sys-${++seq}`, side: "left", speaker: "flow", target: "user", badge: result.status === "stagnated" ? "! 停滞升级" : "! 超轮次升级", tone: "warning", text: result.reason ?? "多轮修复未收敛，请介入决策。", timestamp: endedAt });
    }
  } else {
    const error = "error" in outcome ? outcome.error : undefined;
    snap.status = "failed"; snap.reason = error instanceof Error ? error.message : String(error);
    snap.entries.push({ id: `err-${++seq}`, side: "left", speaker: "flow", target: "user", badge: "✕ 错误", tone: "error", text: snap.reason, timestamp: endedAt });
  }
  if (machineStateJson) {
    if (snap.status === "waiting_input") {
      const machine = JSON.parse(machineStateJson) as FlowMachineState;
      for (const rt of Object.values(machine.nodes ?? {})) if (rt.status === "waiting_input") rt.questionIssuedAt ??= endedAt;
      if (!snap.reason && machine.reason) snap.reason = machine.reason;
      machineStateJson = JSON.stringify(machine);
    } else if (snap.status === "cancelled" || snap.status === "failed" || snap.status === "blocked" || snap.status === "violation" || snap.status === "completed") {
      const machine = JSON.parse(machineStateJson) as FlowMachineState;
      if (machine.status === "running" || machine.status === "draft" || (snap.status === "cancelled" && machine.status !== "cancelled")) {
        machine.status = snap.status; machine.reason = snap.reason; machine.endedAt = snap.endedAt ?? endedAt;
        if (snap.status === "cancelled") { delete machine.pendingBudgetPause; delete machine.pendingAuthorization; }
        snap.graphSnapshot = buildFlowGraphSnapshot(machine);
        machineStateJson = JSON.stringify(machine);
      }
    }
  }
  const summary = (!paused && snap.status !== "cancelled" ? result?.finalEnvelope?.summary : undefined) ?? snap.reason ?? snap.status;
  return { snap, machineStateJson, seq, summary, paused };
}

const MAX_ABANDON_RETRIES = 20;

export function abandonSettlement(store: EnhanceStore, flowId: string, token: string, attempt = 0): void {
  if (store.isClosed()) return;
  try { store.releaseFlowOwnership(flowId, process.pid, token, { nonBlocking: true }); }
  catch (error) {
    if (isSqliteBusyError(error) && attempt < MAX_ABANDON_RETRIES) {
      setTimeout(() => abandonSettlement(store, flowId, token, attempt + 1), Math.min(2000, 150 * Math.pow(1.4, attempt))).unref?.();
    } else recordDiagnostic("room:settle", `Could not release failed settlement ownership for ${flowId}`, { error });
  }
}

export async function appendDuringSettlement(
  store: EnhanceStore, flowId: string, steer: Parameters<EnhanceStore["appendFlowSteer"]>[1], expectedWaitingVersion?: number | null,
) {
  const deadline = Date.now() + DEFAULT_LEASE_TTL_MS;
  for (;;) {
    try { return store.appendFlowSteer(flowId, steer, { nonBlocking: true, expectedWaitingVersion }); }
    catch (error) {
      if (!isSqliteBusyError(error) || Date.now() >= deadline) throw error;
      await Bun.sleep(150);
    }
  }
}

export async function saveSettledCheckpointWithRetry(input: {
  store: EnhanceStore; cwd: string | undefined; token: string; stateVersion: number;
  seed: SettlementOutboxSeed | undefined; isOwned: () => boolean; waitSettlingSteers: () => Promise<boolean>;
  buildCheckpoint: () => PersistedFlowCheckpoint; onAbandon: () => void;
}): Promise<PersistedFlowCheckpoint> {
  const { store, cwd, token, stateVersion, seed, isOwned, waitSettlingSteers, buildCheckpoint, onAbandon } = input;
  const options = { expectedLeaseToken: token, expectedStateVersion: stateVersion, settlementOutbox: seed, nonBlocking: true };
  const deadline = Date.now() + DEFAULT_LEASE_TTL_MS;
  while (isOwned()) {
    if (await waitSettlingSteers()) continue;
    const cp = buildCheckpoint();
    try {
      const saved = store.saveFlowCheckpoint(cp, options);
      if (!saved) throw new Error("Background checkpoint was not saved.");
      return saved;
    } catch (error) {
      if (isSqliteBusyError(error) && Date.now() < deadline) { await Bun.sleep(150); continue; }
      recordDiagnostic("room:settle", "Background checkpoint did not commit", { cwd, error });
      abandonSettlement(store, cp.flowId, token);
      onAbandon();
      throw error;
    }
  }
  onAbandon();
  throw new Error("Background Flow lost ownership before its checkpoint committed.");
}

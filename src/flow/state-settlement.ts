import { recordDiagnostic } from "../core/diagnostics.ts";
import {
  DEFAULT_LEASE_TTL_MS, isSqliteBusyError,
  type EnhanceStore, type PersistedFlowCheckpoint, type SettlementOutboxSeed,
} from "../core/store.ts";
import type { FlowMachineState, FlowRunResult } from "../core/types.ts";
import { buildFlowGraphSnapshot } from "./machine.ts";
import { mapFlowRunStatusToRoomStatus, recoverInterruptedMachineJson, type FlowRoomSnapshot } from "./state-helpers.ts";

export type RoomOutcome = { result: FlowRunResult } | { error: unknown };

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
    snap.status = "interrupted";
    snap.reason = pauseReason!;
    const rec = recoverInterruptedMachineJson(machineStateJson, endedAt);
    if (rec) { machineStateJson = rec.machineStateJson; snap.graphSnapshot = rec.graphSnapshot; }
  } else if (cancelled && result?.status !== "completed") {
    snap.status = "cancelled";
    snap.reason = result?.reason || "Cancelled by user";
  } else if (result) {
    snap.reason = result.reason;
    snap.status = mapFlowRunStatusToRoomStatus(result.status);
    if (result.status === "rejected_max_rounds" || result.status === "stagnated") {
      snap.entries.push({
        id: `sys-${++seq}`, side: "left", speaker: "flow", target: "user",
        badge: result.status === "stagnated" ? "! 停滞升级" : "! 超轮次升级",
        tone: "warning", text: result.reason ?? "多轮修复未收敛，请介入决策。", timestamp: endedAt,
      });
    }
  } else {
    const error = "error" in outcome ? outcome.error : undefined;
    snap.status = "failed";
    snap.reason = error instanceof Error ? error.message : String(error);
    snap.entries.push({
      id: `err-${++seq}`, side: "left", speaker: "flow", target: "user", badge: "✕ 错误",
      tone: "error", text: snap.reason, timestamp: endedAt,
    });
  }
  if (machineStateJson) {
    if (snap.status === "waiting_input") {
      const machine = JSON.parse(machineStateJson) as FlowMachineState;
      for (const rt of Object.values(machine.nodes ?? {})) {
        if (rt.status === "waiting_input") rt.questionIssuedAt ??= endedAt;
      }
      if (!snap.reason && machine.reason) snap.reason = machine.reason;
      machineStateJson = JSON.stringify(machine);
    } else if (snap.status === "cancelled" || snap.status === "failed" || snap.status === "blocked" || snap.status === "violation" || snap.status === "completed") {
      const machine = JSON.parse(machineStateJson) as FlowMachineState;
      if (machine.status === "running" || machine.status === "draft" || (snap.status === "cancelled" && machine.status !== "cancelled")) {
        machine.status = snap.status;
        machine.reason = snap.reason;
        machine.endedAt = snap.endedAt ?? endedAt;
        if (snap.status === "cancelled") { delete machine.pendingBudgetPause; delete machine.pendingAuthorization; }
        snap.graphSnapshot = buildFlowGraphSnapshot(machine);
        machineStateJson = JSON.stringify(machine);
      }
    }
  }
  const summary = (!paused && snap.status !== "cancelled" ? result?.finalEnvelope?.summary : undefined) ?? snap.reason ?? snap.status;
  return { snap, machineStateJson, seq, summary, paused };
}

// A timeout can outlive the writer lock and the lease TTL. Clear only this
// token so the last running checkpoint can be recovered even while our PID
// stays alive. A peer may have taken over by the time the lock is released.
const MAX_ABANDON_RETRIES = 20;

export function abandonSettlement(store: EnhanceStore, flowId: string, token: string, attempt = 0): void {
  if (store.isClosed()) return;
  try { store.releaseFlowOwnership(flowId, process.pid, token, { nonBlocking: true }); }
  catch (error) {
    if (isSqliteBusyError(error) && attempt < MAX_ABANDON_RETRIES) {
      const delay = Math.min(2000, 150 * Math.pow(1.4, attempt));
      setTimeout(() => abandonSettlement(store, flowId, token, attempt + 1), delay).unref?.();
    } else recordDiagnostic("room:settle", `Could not release failed settlement ownership for ${flowId}`, { error });
  }
}

// A steer accepted while running must reach flow_steers before a terminal
// checkpoint makes the Flow non-steerable. Never sleep on SQLite's UI thread.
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
  store: EnhanceStore;
  cwd: string | undefined;
  token: string;
  stateVersion: number;
  seed: SettlementOutboxSeed | undefined;
  isOwned: () => boolean;
  waitSettlingSteers: () => Promise<boolean>;
  buildCheckpoint: () => PersistedFlowCheckpoint;
  onAbandon: () => void;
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

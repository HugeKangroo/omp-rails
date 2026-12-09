import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { blockedOrigin, canDiscard } from "./flow-recovery.ts";
import type { FlowMachineState } from "./graph-types.ts";
import { assertPublicationIdle, finishLease } from "./store-publication.ts";
import { recordDiagnostic } from "./diagnostics.ts";
import {
  captureProcessStartToken, isLeaseHolderAlive, isLiveOwnerTtlTakeover, isProcessAliveWithToken,
  type LeaseRow, listFlowSteersQuery, mutateSnapshotForCancel, safeParseObject, toFlowCheckpoint,
} from "./store-schema.ts";
import type { PersistedFlowCheckpoint } from "./types.ts";

export interface CancelCheckpointGuard { expectedStatus?: string; expectedUpdatedAt?: string | null; expectedStateVersion?: number }

export function mutateMachineStateForCancel(machineStateJson: string | null | undefined, ts: string): string | null {
  if (!machineStateJson || !machineStateJson.trim()) return machineStateJson ?? null;
  const parsed = safeParseObject<FlowMachineState>(machineStateJson);
  if (!parsed) throw new Error("Corrupt flow machine_state_json cannot be mutated during cancel.");
  if (!parsed.nodes || typeof parsed.nodes !== "object") return machineStateJson;
  const nextNodes: FlowMachineState["nodes"] = {};
  const preserveWaiting = parsed.status === "waiting_input";
  for (const [id, rt] of Object.entries(parsed.nodes)) {
    if (!rt) continue;
    if (rt.status === "running" || (!preserveWaiting && (rt.status === "ready" || rt.status === "pending"))) {
      nextNodes[id] = { ...rt, status: "cancelled", activeStageId: null, sessionResidency: "disposed", endedAt: ts };
    } else {
      nextNodes[id] = rt;
    }
  }
  if (preserveWaiting) {
    // Preserve waiting_input gates (human/budget/authorization) so resuming a cancelled waiting Flow
    // still requires explicit user adjudication in the main session.
    return JSON.stringify({ ...parsed, nodes: nextNodes, preparingWorktreeGroups: undefined });
  }
  const next: FlowMachineState = {
    ...parsed,
    status: "cancelled",
    endedAt: ts,
    reason: "已由用户取消",
    nodes: nextNodes,
  };
  delete next.pendingBudgetPause;
  delete next.pendingAuthorization;
  delete next.temporaryGrants;
  delete next.preparingWorktreeGroups;
  return JSON.stringify(next);
}

export function runCancelCheckpointTx(
  db: Database,
  flowId: string,
  ts: string,
  expectedLeaseToken?: string | null,
  guard?: CancelCheckpointGuard,
): { cancelled: boolean; checkpoint: PersistedFlowCheckpoint | null; reason?: string } {
  const row = db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(flowId) as Record<string, unknown> | null;
  if (!row) return { cancelled: false, checkpoint: null, reason: `Unknown flowId "${flowId}".` };
  const cp = toFlowCheckpoint(row, listFlowSteersQuery(db, flowId));
  const deadRunning = cp.status === "running" && (cp.ownerPid == null || !isProcessAliveWithToken(cp.ownerPid, cp.ownerStartToken));
  const presentedStatus = deadRunning ? "interrupted" : cp.status;
  if (guard?.expectedStatus && presentedStatus !== guard.expectedStatus && cp.status !== guard.expectedStatus) {
    return { cancelled: false, checkpoint: cp, reason: `Flow "${flowId}" status changed (${guard.expectedStatus} -> ${cp.status}); cancel aborted.` };
  }
  if (guard?.expectedUpdatedAt && cp.updatedAt !== guard.expectedUpdatedAt) {
    return { cancelled: false, checkpoint: cp, reason: `Flow "${flowId}" updated concurrently; cancel aborted.` };
  }
  if (guard?.expectedStateVersion !== undefined && cp.stateVersion !== guard.expectedStateVersion) {
    return { cancelled: false, checkpoint: cp, reason: `Flow "${flowId}" version changed (${guard.expectedStateVersion} -> ${cp.stateVersion}); cancel aborted.` };
  }
  const recoverable = canDiscard(cp.status, blockedOrigin(cp.status, cp.machineStateJson));
  if (!recoverable && !deadRunning) {
    return { cancelled: false, checkpoint: cp, reason: `Flow "${flowId}" cannot be checkpoint-cancelled while in status "${cp.status}".` };
  }
  const leases = db.query("SELECT * FROM project_leases WHERE flow_id = ?").all(flowId) as LeaseRow[];
  for (const lease of leases) {
    if ((isLeaseHolderAlive(lease) || isLiveOwnerTtlTakeover(lease)) && (!expectedLeaseToken || lease.lease_token !== expectedLeaseToken)) {
      return { cancelled: false, checkpoint: cp, reason: `Flow "${flowId}" is actively owned by another runner.` };
    }
  }
  db.query("DELETE FROM project_leases WHERE flow_id = ?").run(flowId);
  const nextVer = Number(row.state_version ?? 0) + 1;
  let nextSnap: string;
  try {
    nextSnap = mutateSnapshotForCancel(cp.snapshotJson, ts);
  } catch (err) {
    recordDiagnostic("store:corrupt_cancel", `Replaced corrupt snapshot_json while cancelling Flow "${flowId}"`, { cwd: cp.cwd, error: err });
    nextSnap = JSON.stringify({
      flowId: cp.flowId, mandateId: cp.mandateId, goal: cp.goal, status: "cancelled",
      roleChain: cp.roleChain, currentIndex: cp.currentIndex, activeStageId: null, stages: [], entries: [],
      startedAt: ts, endedAt: ts, reason: "已由用户取消（原检查点快照已损坏）",
    });
  }
  let nextMachine: string | null;
  try {
    nextMachine = mutateMachineStateForCancel(cp.machineStateJson, ts);
  } catch (err) {
    recordDiagnostic("store:corrupt_cancel", `Cleared corrupt machine_state_json while cancelling Flow "${flowId}"`, { cwd: cp.cwd, error: err });
    nextMachine = null;
  }
  db.query(
    "UPDATE flow_runs SET status = 'cancelled', cancelled_from_status = ?, owner_pid = NULL, owner_start_token = NULL, lease_token = NULL, state_version = ?, snapshot_json = ?, machine_state_json = ?, updated_at = ? WHERE flow_id = ?",
  ).run(cp.status, nextVer, nextSnap, nextMachine, ts, flowId);
  return {
    cancelled: true,
    checkpoint: toFlowCheckpoint(db.query("SELECT * FROM flow_runs WHERE flow_id = ?").get(flowId) as Record<string, unknown>, listFlowSteersQuery(db, flowId)),
  };
}

export function cancelWithCleanup(
  db: Database, flowId: string, cancel: () => ReturnType<typeof runCancelCheckpointTx>,
  cleanup?: (checkpoint: PersistedFlowCheckpoint) => void,
) {
  const token = randomUUID();
  const result = db.transaction(() => {
    assertPublicationIdle(db, { flowId });
    const tx = cancel();
    if (tx.cancelled && cleanup) {
      const now = new Date().toISOString();
      db.query("INSERT INTO project_leases (lease_key, flow_id, owner_pid, owner_start_token, lease_token, acquired_at, heartbeat_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run("cleanup:" + flowId, flowId, process.pid, captureProcessStartToken(process.pid), token, now, now);
    }
    return tx;
  }).immediate();
  if (result.cancelled && result.checkpoint && cleanup) {
    try { cleanup(result.checkpoint); }
    catch (err) {
      result.reason = "已取消，保留或未完全清理恢复资源。" + String(err);
      recordDiagnostic("flow:cleanup", result.reason);
    } finally {
      finishLease(db.filename, "cleanup:" + flowId, token);
    }
  }
  return result;
}

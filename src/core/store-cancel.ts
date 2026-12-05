import type { Database } from "bun:sqlite";
import { assertPublicationIdle } from "./store-publication.ts";
import { randomUUID } from "node:crypto";
import { recordDiagnostic } from "./diagnostics.ts";
import { captureProcessStartToken, type runCancelCheckpointTx } from "./store-schema.ts";
import type { PersistedFlowCheckpoint } from "./types.ts";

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
      db.query("DELETE FROM project_leases WHERE lease_key = ? AND lease_token = ?").run("cleanup:" + flowId, token);
    }
  }
  return result;
}

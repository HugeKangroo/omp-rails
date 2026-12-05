import type { Database } from "bun:sqlite";
import { createFlowSearch, type SearchableFlow } from "./flow-search.ts";
import { blockedOriginSql } from "./flow-recovery.ts";
import { hasCol, toFlowCheckpoint } from "./store-schema.ts";

// SQLite's built-in LOWER is ASCII-only. Even an ASCII query can match a
// Unicode title after normalization. Apply the shared predicate before the
// result limit and page by a stable tuple, including rows with equal timestamps.
export function searchFlowRows(db: Database, columns: string, query: string, limit: number) {
  const match = createFlowSearch(query).matches, found: Record<string, unknown>[] = [];
  const select = `SELECT rowid AS search_rowid, ${columns} FROM flow_runs`;
  const order = "ORDER BY updated_at DESC, rowid DESC LIMIT 32";
  const page = db.query(`${select} WHERE (updated_at, rowid) < (?, ?) ${order}`);
  let rows = db.query(`${select} ${order}`).all() as Record<string, unknown>[];
  while (rows.length) {
    for (const row of rows) {
      const cp = toFlowCheckpoint(row);
      let hit = match(cp);
      if (!hit) {
        // Configured stage names and graph-only specialists can be absent from role_chain.
        try {
          const snap = JSON.parse(cp.snapshotJson) as Partial<SearchableFlow>;
          hit = match({ ...cp, stages: snap.stages, graphSnapshot: snap.graphSnapshot });
        } catch { /* Legacy malformed snapshots remain searchable by checkpoint metadata. */ }
      }
      if (hit) found.push(row);
      if (found.length >= limit) break;
    }
    if (rows.length < 32 || found.length >= limit) break;
    const last = rows.at(-1)!;
    rows = page.all(String(last.updated_at), Number(last.search_rowid)) as Record<string, unknown>[];
  }
  return found;
}

export function summarySelectClause(db: Database, currentSchema: boolean): string {
  const hasFullCols = currentSchema || hasCol(db, "flow_runs", "cancelled_from_status");
  if (!hasFullCols) return "*";
  return [
    "flow_id, mandate_id, goal, cwd, role_chain, status, current_index, repair_round, last_handoff_id,",
    "max_repair_rounds, snapshot_json, updated_at, owner_pid, owner_start_token, lease_token, state_version,",
    "next_stage_seq, last_rejection_sig, user_steers, NULL AS graph_spec_json, NULL AS machine_state_json,",
    blockedOriginSql + " AS blocked_origin,",
    "lease_mode, has_pending_verification, verified_source_flow_id, origin_session_id, reviser_session_ids,",
    "waiting_question_key, waiting_user_msg_count, waiting_last_user_turn_key, waiting_consumed_turn_key, cancelled_from_status",
  ].join(" ");
}

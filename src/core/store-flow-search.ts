import type { Database } from "bun:sqlite";
import { createFlowSearch, type SearchableFlow } from "./flow-search.ts";
import { toFlowCheckpoint } from "./store-schema.ts";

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

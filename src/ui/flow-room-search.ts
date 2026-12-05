import { createFlowSearch, normalizeFlowSearch } from "../core/flow-search.ts";
import { flowSnapshotSignature, snapshotPendingItems, type FlowRoomSnapshot } from "../flow/state-helpers.ts";
import type { FlowMonitorTarget } from "./flow-cards.ts";
import { extractSpecialistEntries, isCoordinatorOnlyWaiting, taskPriorityRank, type FlowTaskEntry } from "./flow-graph-view.ts";

export interface CachedTargetSnapshots {
  target: FlowMonitorTarget;
  targetIdx: number;
  projectLabel: string;
  snaps: FlowRoomSnapshot[];
}

export const computeBucketsSig = (buckets: readonly CachedTargetSnapshots[]) =>
  JSON.stringify(buckets.map(b => [b.target.cwd, b.projectLabel, b.snaps.map(flowSnapshotSignature)]));

export function taskEntry(input: Pick<FlowTaskEntry, "key" | "cwd" | "projectLabel" | "isCurrentProject" | "targetIdx">, snap: FlowRoomSnapshot): FlowTaskEntry {
  return { ...input, kind: "task", snap, pendingItems: snapshotPendingItems(snap) };
}

export function buildTaskTreeFromCache(
  cached: readonly CachedTargetSnapshots[], scope: "current" | "all", query: string,
) {
  const q = normalizeFlowSearch(query), search = createFlowSearch(q);
  const tasks: Array<{ entry: FlowTaskEntry; rank: number; ts: number }> = [];
  const seen = new Set<string>();
  let otherCount = 0, waitingCount = 0, runningCount = 0;
  for (const { target, targetIdx, projectLabel, snaps } of cached) {
    const byProject = search.contains(projectLabel) || search.contains(target.cwd);
    const archive = !q ? [] : byProject || !target.room.searchPersistedSnapshots
      ? target.room.listPersistedSnapshots?.(Number.MAX_SAFE_INTEGER) ?? []
      : target.room.searchPersistedSnapshots(q, Number.MAX_SAFE_INTEGER);
    for (const snap of [...snaps, ...archive]) {
      if (!snap.flowId && snap.status === "idle" && !snap.entries.length && !snap.stages.length) continue;
      const key = `${target.cwd}::${snap.flowId ?? `live-${targetIdx}`}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!byProject && !search.matches(snap)) continue;
      if (scope === "current" && targetIdx !== 0) { otherCount++; continue; }
      const entry = taskEntry({ key, cwd: target.cwd, projectLabel, isCurrentProject: targetIdx === 0, targetIdx }, snap);
      const time = Date.parse(snap.updatedAt ?? snap.startedAt ?? "");
      tasks.push({ entry, rank: taskPriorityRank(snap, entry.pendingItems.length), ts: Number.isFinite(time) ? time : 0 });
      if (snap.status === "waiting_input" && !isCoordinatorOnlyWaiting(snap)) waitingCount++;
      if (snap.status === "running") runningCount++;
    }
  }
  tasks.sort((a, b) => a.rank - b.rank
    || Number(b.entry.isCurrentProject) - Number(a.entry.isCurrentProject)
    || b.ts - a.ts || a.entry.key.localeCompare(b.entry.key));
  const items = tasks.flatMap(({ entry }) => [entry, ...extractSpecialistEntries(entry)]);
  return { items, otherCount, waitingCount, runningCount };
}

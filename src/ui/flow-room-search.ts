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

export const isActiveTaskStatus = (status: string): boolean =>
  status === "running" || status === "waiting_input" || status === "interrupted";

export const computeBucketsSig = (buckets: readonly CachedTargetSnapshots[]) =>
  JSON.stringify(buckets.slice(0, 1).map(b => [b.target.cwd, b.projectLabel, b.snaps.map(flowSnapshotSignature)]));

export function taskEntry(input: Pick<FlowTaskEntry, "key" | "cwd" | "projectLabel" | "isCurrentProject" | "targetIdx">, snap: FlowRoomSnapshot): FlowTaskEntry {
  return { ...input, kind: "task", snap, pendingItems: snapshotPendingItems(snap) };
}

export function buildTaskTreeFromCache(
  cached: readonly CachedTargetSnapshots[], tab: "current" | "activity" | "history", query: string,
) {
  const bucket = cached[0];
  if (!bucket) {
    return {
      items: [] as FlowTaskEntry[], currentItems: [] as FlowTaskEntry[], historyItems: [] as FlowTaskEntry[],
      showingLatestFallback: false, waitingCount: 0, runningCount: 0, historyCount: 0,
    };
  }
  const { target, targetIdx, projectLabel, snaps } = bucket;
  const q = normalizeFlowSearch(query), search = createFlowSearch(q);
  const byProject = q ? (search.contains(projectLabel) || search.contains(target.cwd)) : false;
  const archive = q
    ? (byProject || !target.room.searchPersistedSnapshots
      ? target.room.listPersistedSnapshots?.(Number.MAX_SAFE_INTEGER) ?? []
      : target.room.searchPersistedSnapshots(q, Number.MAX_SAFE_INTEGER))
    : (tab === "history" ? target.room.listPersistedSnapshots?.(80) ?? [] : []);

  const activeTasks: Array<{ entry: FlowTaskEntry; rank: number; ts: number }> = [];
  const archivedTasks: Array<{ entry: FlowTaskEntry; rank: number; ts: number }> = [];
  const seen = new Set<string>();
  let waitingCount = 0, runningCount = 0;

  for (const snap of [...snaps, ...archive]) {
    if (!snap.flowId && snap.status === "idle" && !snap.entries.length && !snap.stages.length) continue;
    const key = `${target.cwd}::${snap.flowId ?? `live-${targetIdx}`}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (q && !byProject && !search.matches(snap)) continue;
    const entry = taskEntry({ key, cwd: target.cwd, projectLabel, isCurrentProject: true, targetIdx: 0 }, snap);
    const time = Date.parse(snap.updatedAt ?? snap.startedAt ?? "");
    const item = { entry, rank: taskPriorityRank(snap, entry.pendingItems.length), ts: Number.isFinite(time) ? time : 0 };
    if (isActiveTaskStatus(snap.status)) {
      activeTasks.push(item);
      if (snap.status === "waiting_input" && !isCoordinatorOnlyWaiting(snap)) waitingCount++;
      if (snap.status === "running") runningCount++;
    } else {
      archivedTasks.push(item);
    }
  }

  activeTasks.sort((a, b) => a.rank - b.rank || b.ts - a.ts || a.entry.key.localeCompare(b.entry.key));
  archivedTasks.sort((a, b) => b.ts - a.ts || a.rank - b.rank || a.entry.key.localeCompare(b.entry.key));

  const showingLatestFallback = !q && activeTasks.length === 0 && archivedTasks.length > 0;
  const currentRoots = q
    ? [...activeTasks, ...archivedTasks]
    : activeTasks.length > 0 ? activeTasks : (archivedTasks.length > 0 ? [archivedTasks[0]!] : []);
  const currentItems = currentRoots.flatMap(({ entry }) => [entry, ...extractSpecialistEntries(entry)]);
  const historyItems = archivedTasks.map(({ entry }) => entry);
  const items = tab === "history" ? historyItems : currentItems;

  return {
    items, currentItems, historyItems, showingLatestFallback,
    waitingCount, runningCount, historyCount: historyItems.length,
  };
}

import { FlowActionDrawer, type FlowDrawerModel } from "./flow-action-drawer.ts";
import { resolveActions } from "./overlay-actions.ts";
import { cancelHint, flowFooter } from "./overlay-hints.ts";
import { normalizeFlowSearch } from "../core/flow-search.ts";
import { buildTaskTreeFromCache, computeBucketsSig, taskEntry, type CachedTargetSnapshots } from "./flow-room-search.ts";
import { FlowRoomManager, type FlowRoomSnapshot, type FlowRoomStatus, type FlowRoomUiAdapter } from "../flow/state.ts";
import {
  appendActivitySplitView, collectGlobalActivityItems, collectTaskActivityItems, createFlowFrameBuilder,
  type FlowActivityItem,
} from "./flow-activity.ts";
import {
  buildFlowHelpLines, buildTechnicalDetailsLines, createFlowRoomUiAdapter,
  flowStatusIcon, registerRoomMessageRenderer, renderChatBubbleLines, renderMultiProjectWidgetLines,
  renderRoomCardLines, shortProjectLabel, targetSnap, type FlowMonitorTarget,
} from "./flow-cards.ts";
import {
  computeProjectLabels, createUiPen, formatCostUsd, parseFlowOverlayInput, summarizeSnapshotMetrics,
  type MonitorInputEvent,
} from "./flow-formatters.ts";
import {
  buildTaskPreviewLines, compactTaskStatus, extractSpecialistEntries,
  renderTaskRosterWindow, type FlowDetailTab, type FlowTaskEntry,
} from "./flow-graph-view.ts";
import {
  canPauseInOverlay, canResumeInOverlay, executeOverlayCancel, isOverlayCancellable, resolveOverlayBodyRows,
  triggerOverlayControl, type PendingFlowCancel,
} from "./flow-room-controls.ts";
import { deleteLastGrapheme } from "./keymap.ts";
import { padLeftCell, padRightCell, truncateDisplay, withEnhanceOverlayScope, wrapPlainText } from "./kit.ts";

export {
  createFlowRoomUiAdapter, FlowRoomManager, flowStatusIcon, padLeftCell, padRightCell, parseFlowOverlayInput,
  registerRoomMessageRenderer, renderChatBubbleLines, renderMultiProjectWidgetLines, renderRoomCardLines,
  truncateDisplay, wrapPlainText,
  type FlowMonitorTarget, type FlowRoomSnapshot, type FlowRoomStatus, type FlowRoomUiAdapter, type MonitorInputEvent,
};
export interface FlowRoomOverlayDeps {
  getActions?: (item: FlowTaskEntry) => Promise<FlowDrawerModel>;
  ctx: any; room?: FlowRoomManager; targets?: readonly FlowMonitorTarget[]; getTargets?: () => readonly FlowMonitorTarget[];
}

export async function openFlowRoomOverlay(deps: FlowRoomOverlayDeps): Promise<void> {
  const ui = deps.ctx?.ui;
  if (typeof ui?.custom !== "function") return;
  const resolveTargets = (): readonly FlowMonitorTarget[] => {
    const d = deps.getTargets?.() ?? deps.targets;
    return d?.length ? d : (deps.room ? [{ cwd: deps.room.getSnapshot().cwd ?? deps.ctx?.cwd ?? process.cwd(), room: deps.room }] : []);
  };
  await withEnhanceOverlayScope(() => ui.custom((tui: any, theme: any, kb: any, done: (res: undefined) => void) => {
    const pen = createUiPen(theme);
    const fg = pen.fg;
    let focused = true, mode: "list" | "detail" = "list";
    let topTab: "current" | "activity" | "history" = "current", detailTab: FlowDetailTab = "overview";
    let searchMode = false, searchQuery = "", showHelp = false, helpScroll = 0;
    let selectedKey: string | null = null, detailScroll = 0, activityCursor = 0, selectedActivityId: string | null = null, statusNote = "";
    let timelineCursorPinnedByUser = false;
    let pinnedDetail: {
      key: string; parentTaskKey: string; cwd: string; flowId: string | null;
      nodeId: string | null; stageId: string | null; entry: FlowTaskEntry;
    } | null = null;
    let sendingCancel = false;
    const pendingControls = new Set<string>();
    let pendingCancel: PendingFlowCancel | null = null;

    let cachedTargets: readonly FlowMonitorTarget[] = [];
    let cachedBuckets: CachedTargetSnapshots[] = [];
    let cacheDirty = true;
    let cacheVersion = 0;
    let cachedTreeKey = "";
    let cachedTree: ReturnType<typeof buildTaskTreeFromCache> | null = null;
    let cachedActivityKey = "";
    let cachedGlobalActivity: FlowActivityItem[] = [];
    let lastSig = "";
    let disposed = false;
    const unsubs = new Map<FlowRoomManager, () => void>();
    const rr = () => tui?.requestRender?.();

    const syncSubs = (targets: readonly FlowMonitorTarget[]) => {
      for (const t of targets) {
        if (!unsubs.has(t.room)) {
          unsubs.set(t.room, t.room.subscribe(() => { cacheDirty = true; rr(); }));
        }
      }
    };
    const ensureCache = (force = false) => {
      if (!force && !cacheDirty) return;
      cachedTargets = resolveTargets();
      syncSubs(cachedTargets);
      const labels = computeProjectLabels(cachedTargets.map((t) => t.cwd));
      cachedBuckets = cachedTargets.map((t, targetIdx) => ({
        target: t, targetIdx, projectLabel: labels[targetIdx] ?? shortProjectLabel(t.cwd),
        snaps: t.listSnapshots ? t.listSnapshots() : [targetSnap(t)],
      }));
      const nextSig = computeBucketsSig(cachedBuckets);
      if (nextSig !== lastSig || cachedTree === null) {
        lastSig = nextSig;
        cacheVersion += 1;
        cachedTree = null;
        cachedTreeKey = "";
        cachedActivityKey = "";
      }
      cacheDirty = false;
    };
    ensureCache(true);

    const timer = setInterval(() => {
      if (disposed) return;
      const prevSig = lastSig;
      const hadLive = cachedBuckets.some((b) => b.snaps.some((s) => s.status === "running" || Boolean(s.remoteOwnerPid)));
      try { ensureCache(true); drawer?.tick(); } catch { return; }
      if (hadLive || lastSig !== prevSig) rr();
    }, 400);
    const cleanup = () => { disposed = true; drawer?.close(); clearInterval(timer); for (const u of unsubs.values()) u(); unsubs.clear(); };

    const syncActivityCursor = (rows: readonly FlowActivityItem[], defaultToEnd: boolean): number => {
      if (rows.length === 0) { activityCursor = 0; selectedActivityId = null; return 0; }
      if (selectedActivityId) {
        const found = rows.findIndex((r) => r.id === selectedActivityId);
        if (found >= 0) { activityCursor = found; return found; }
      }
      activityCursor = defaultToEnd ? rows.length - 1 : Math.max(0, Math.min(activityCursor, rows.length - 1));
      selectedActivityId = rows[activityCursor]?.id ?? null;
      return activityCursor;
    };
    const resolveGlobalActivity = (items: readonly FlowTaskEntry[], actKey: string): FlowActivityItem[] => {
      if (cachedActivityKey !== actKey) {
        cachedGlobalActivity = collectGlobalActivityItems(items);
        cachedActivityKey = actKey;
      }
      return cachedGlobalActivity;
    };

    let evictedRead: { buckets: CachedTargetSnapshots[]; key: string } | undefined;
    const resolvePinnedEvictedEntry = (): FlowTaskEntry | undefined => {
      if (!pinnedDetail) return undefined;
      if (evictedRead?.buckets === cachedBuckets && evictedRead.key === pinnedDetail.key) return pinnedDetail.entry;
      evictedRead = { buckets: cachedBuckets, key: pinnedDetail.key };
      const bucket = cachedBuckets.find((b) => b.target.cwd === pinnedDetail!.cwd);
      const freshSnap = pinnedDetail.flowId ? bucket?.target.room.getPersistedSnapshotById?.(pinnedDetail.flowId) : null;
      const snap = freshSnap ?? pinnedDetail.entry.snap;
      if (!snap) return pinnedDetail.entry;
      const baseParent = taskEntry({
        key: pinnedDetail.parentTaskKey, cwd: pinnedDetail.cwd,
        projectLabel: bucket?.projectLabel ?? pinnedDetail.entry.projectLabel,
        isCurrentProject: bucket ? bucket.targetIdx === 0 : pinnedDetail.entry.isCurrentProject,
        ...(bucket ? { targetIdx: bucket.targetIdx } : {}),
      }, snap);
      if (pinnedDetail.entry.kind === "specialist") {
        const kids = extractSpecialistEntries(baseParent);
        const match = (pinnedDetail.stageId ? kids.find((k) => k.stage?.stageId === pinnedDetail!.stageId) : undefined)
          ?? (pinnedDetail.nodeId ? [...kids].reverse().find((k) => k.node?.nodeId === pinnedDetail!.nodeId || k.stage?.nodeId === pinnedDetail!.nodeId) : undefined);
        pinnedDetail.entry = match ?? { ...pinnedDetail.entry, snap, pendingItems: baseParent.pendingItems, projectLabel: baseParent.projectLabel };
      } else {
        pinnedDetail.entry = baseParent;
      }
      return pinnedDetail.entry;
    };

    const resolveSelection = () => {
      ensureCache(false);
      const treeKey = `${cacheVersion}\0${topTab}\0${normalizeFlowSearch(searchQuery)}`;
      if (!cachedTree || cachedTreeKey !== treeKey) {
        cachedTree = buildTaskTreeFromCache(cachedBuckets, topTab, searchQuery);
        cachedTreeKey = treeKey;
      }
      const tree = cachedTree;
      let idx = selectedKey ? tree.items.findIndex((it) => it.key === selectedKey) : 0;
      if (idx < 0 && selectedKey?.includes("::node::")) {
        const [parentKey, nodeId] = selectedKey.split("::node::");
        for (let i = tree.items.length - 1; i >= 0; i--) {
          const it = tree.items[i]!;
          if (it.kind === "specialist" && it.parentTaskKey === parentKey && (it.node?.nodeId === nodeId || it.stage?.nodeId === nodeId || it.stage?.envelope?.nodeId === nodeId)) {
            idx = i;
            break;
          }
        }
      }
      if (idx < 0 && selectedKey?.includes("::stage::") && pinnedDetail?.nodeId) {
        const parentKey = selectedKey.split("::stage::")[0]!;
        for (let i = tree.items.length - 1; i >= 0; i--) {
          const it = tree.items[i]!;
          if (it.kind === "specialist" && it.parentTaskKey === parentKey && (it.node?.nodeId === pinnedDetail.nodeId || it.stage?.nodeId === pinnedDetail.nodeId)) {
            idx = i;
            break;
          }
        }
      }
      if (idx < 0 && selectedKey?.includes("::")) {
        const parentKey = selectedKey.split("::stage::")[0]!.split("::node::")[0]!;
        idx = tree.items.findIndex((it) => it.key === parentKey);
      }
      if (mode === "detail" && pinnedDetail) {
        const cand = idx >= 0 ? tree.items[idx] : undefined;
        const candParent = cand ? (cand.parentTaskKey ?? cand.key) : null;
        if (!cand || candParent !== pinnedDetail.parentTaskKey) {
          const evicted = resolvePinnedEvictedEntry();
          if (evicted) return { ...tree, idx: -1, selected: evicted };
        } else {
          selectedKey = cand.key;
          pinnedDetail = {
            key: cand.key, parentTaskKey: candParent, cwd: cand.cwd, flowId: cand.snap?.flowId ?? pinnedDetail.flowId,
            nodeId: cand.node?.nodeId ?? cand.stage?.nodeId ?? pinnedDetail.nodeId,
            stageId: cand.stage?.stageId ?? pinnedDetail.stageId, entry: cand,
          };
          return { ...tree, idx, selected: cand };
        }
      }
      if (idx < 0) idx = 0;
      selectedKey = tree.items[idx]?.key ?? null;
      return { ...tree, idx, selected: tree.items[idx] };
    };

    const quit = () => { cleanup(); done(undefined); };
    const drawer = deps.getActions && new FlowActionDrawer({
      kb, getActions: deps.getActions, quit,
      redraw: () => { if (!disposed) rr(); },
      invalidate: () => { cacheDirty = true; if (!disposed) rr(); },
      current(fresh) {
        ensureCache(fresh);
        const selected = resolveSelection().selected;
        if (!selected?.snap?.flowId) return;
        const bucket = cachedBuckets.find(b => b.target.cwd === selected.cwd);
        if (!bucket) return;
        if (fresh && !bucket.snaps.some(s => s.flowId === selected.snap?.flowId)
            && !bucket.target.room.getPersistedSnapshotById?.(selected.snap.flowId)) return;
        return selected;
      },
    });
    const targetFor = (entry?: FlowTaskEntry) => entry ? cachedTargets.find(t => t.cwd === entry.cwd) : undefined;
    const globalActivityKey = () => `${cacheVersion}\0${normalizeFlowSearch(searchQuery)}`;
    const focusedEntryForControl = (sel = resolveSelection()) => {
      if (mode === "list" && topTab === "activity") {
        const feed = resolveGlobalActivity(sel.currentItems, globalActivityKey());
        const row = feed[syncActivityCursor(feed, false)];
        if (row) return sel.currentItems.find(it => it.key === row.taskKey) ?? sel.selected;
      }
      return sel.selected;
    };
    const browseActions = () => {
      const selected = focusedEntryForControl(), snap = selected?.snap, tgt = targetFor(selected), disabled: string[] = [];
      const busy = Boolean(snap?.flowId && pendingControls.has(snap.flowId));
      if (busy || !canPauseInOverlay(tgt, snap)) disabled.push("pause_flow");
      if (busy || !canResumeInOverlay(tgt, snap)) disabled.push("resume_flow");
      if (mode === "detail") {
        if (!drawer || !snap?.flowId) disabled.push("drawer");
        if (sendingCancel || !snap?.flowId || snap.remoteOwnerPid || !isOverlayCancellable(snap)) disabled.push("cancel_flow");
      }
      return resolveActions(mode, kb, disabled);
    };
    const actionsNow = () => {
      if (showHelp || searchMode || pendingCancel) return resolveActions(showHelp ? "help" : searchMode ? "search" : "cancel_confirm", kb);
      return browseActions();
    };

    return {
      get focused() { return focused; }, set focused(v: boolean) { focused = v; },
      capturesInput() { return true; }, invalidate() {}, dispose() { cleanup(); },
      handleInput(data: string) {
        if (drawer?.active) return drawer.handle(data);
        const actions = actionsNow(), { action: key, text } = actions.read(data);
        if (searchMode) {
          if (key === "escape") { searchMode = false; searchQuery = ""; return rr(); }
          if (key === "enter") { searchMode = false; return rr(); }
          if (key === "erase") { searchQuery = deleteLastGrapheme(searchQuery); return rr(); }
          if (text) { searchQuery += text; rr(); }
          return;
        }
        if (!key) {
          if (!showHelp && !pendingCancel) {
            const rawAct = resolveActions(mode, kb).match(data);
            const curSnap = focusedEntryForControl()?.snap;
            if (rawAct === "resume_flow" && curSnap?.status === "waiting_input") {
              statusNote = "该任务正等你拍板，请按 Esc 回主会话回复";
              rr();
            }
          }
          return;
        }
        if (key === "quit") return quit();

        if (showHelp) {
          if (key === "escape") {
            showHelp = false; helpScroll = 0; return rr();
          }
          if (key === "up" || key === "down") { helpScroll = Math.max(0, helpScroll + (key === "up" ? -1 : 1)); return rr(); }
          if (key === "scroll_up" || key === "scroll_down") { helpScroll = Math.max(0, helpScroll + (key === "scroll_up" ? -4 : 4)); return rr(); }
          return;
        }

        if (mode === "detail" && pendingCancel) {
          if (key === "confirm_no") {
            pendingCancel = null; statusNote = "已取消中止操作"; return rr();
          }
          if (key === "confirm_yes") {
            const bound = pendingCancel; pendingCancel = null;
            ensureCache(true);
            executeOverlayCancel({
              bound, targets: cachedTargets, ctx: deps.ctx,
              setBusy: v => { sendingCancel = v; }, setNote: n => { statusNote = n; },
              markDirty: () => { cacheDirty = true; },
              onSettled: () => { cacheDirty = true; if (!disposed) rr(); },
            });
            rr();
          }
          return;
        }

        if (key === "help") { showHelp = true; helpScroll = 0; return rr(); }

        const sel = resolveSelection(), { items, idx, selected } = sel;
        if (key === "pause_flow" || key === "resume_flow") {
          const activeTarget = focusedEntryForControl(sel);
          const fid = activeTarget?.snap?.flowId;
          if (fid && pendingControls.has(fid)) return;
          if (triggerOverlayControl({
            kind: key === "pause_flow" ? "pause" : "resume",
            target: targetFor(activeTarget), snap: activeTarget?.snap, ctx: deps.ctx,
            setBusy: v => { if (fid) { if (v) pendingControls.add(fid); else pendingControls.delete(fid); } },
            setNote: n => { statusNote = n; },
            onSettled: () => { cacheDirty = true; if (!disposed) rr(); },
          })) rr();
          return;
        }
        const openDetail = (targetItem: FlowTaskEntry, tab: FlowDetailTab, focusActivityId?: string) => {
          mode = "detail";
          detailTab = tab;
          detailScroll = 0; pendingCancel = null; statusNote = "";
          timelineCursorPinnedByUser = Boolean(focusActivityId);
          selectedActivityId = focusActivityId ?? null;
          activityCursor = 0;
          pinnedDetail = {
            key: targetItem.key, parentTaskKey: targetItem.parentTaskKey ?? targetItem.key, cwd: targetItem.cwd,
            flowId: targetItem.snap?.flowId ?? null, nodeId: targetItem.node?.nodeId ?? targetItem.stage?.nodeId ?? null,
            stageId: targetItem.stage?.stageId ?? null, entry: targetItem,
          };
        };

        if (mode === "list") {
          const topOrder: Array<"current" | "activity" | "history"> = ["current", "activity", "history"];
          if (key === "escape") {
            if (searchQuery) { searchQuery = ""; return rr(); }
            if (topTab !== "current") { topTab = "current"; detailScroll = 0; return rr(); }
            cleanup(); return done(undefined);
          }
          if (key === "search") { searchMode = true; statusNote = ""; return rr(); }
          if (key === "next_project" || key === "prev_project") {
            topTab = topOrder[(topOrder.indexOf(topTab) + (key === "next_project" ? 1 : 2)) % 3]!;
            detailScroll = 0; statusNote = ""; selectedActivityId = null; activityCursor = 0; return rr();
          }
          if (key === "tab_1") { topTab = "current"; detailScroll = 0; statusNote = ""; return rr(); }
          if (key === "tab_2") {
            topTab = "activity"; detailScroll = 0; selectedActivityId = null; activityCursor = 0; statusNote = ""; return rr();
          }
          if (key === "tab_3") { topTab = "history"; detailScroll = 0; statusNote = ""; return rr(); }
          if (key === "up" || key === "down") {
            if (topTab === "activity") {
              const feed = resolveGlobalActivity(sel.currentItems, globalActivityKey());
              if (feed.length > 0) {
                const cur = syncActivityCursor(feed, false);
                activityCursor = key === "up" ? Math.max(0, cur - 1) : Math.min(feed.length - 1, cur + 1);
                selectedActivityId = feed[activityCursor]?.id ?? null;
                detailScroll = 0;
              }
            } else if (items.length > 0) {
              const nextIdx = key === "up" ? Math.max(0, idx - 1) : Math.min(items.length - 1, idx + 1);
              selectedKey = items[nextIdx]?.key ?? selectedKey;
              detailScroll = 0; statusNote = "";
            }
            return rr();
          }
          if (key === "scroll_up" || key === "scroll_down") {
            detailScroll = Math.max(0, detailScroll + (key === "scroll_up" ? -4 : 4)); return rr();
          }
          if (key === "enter" || key === "open_trail") {
            if (topTab === "activity") {
              const feed = resolveGlobalActivity(sel.currentItems, globalActivityKey());
              const curRow = feed[syncActivityCursor(feed, false)];
              const targetItem = curRow ? sel.currentItems.find((it) => it.key === curRow.taskKey) : selected;
              if (!targetItem?.snap) return;
              openDetail(targetItem, key === "open_trail" ? "trail" : "timeline", key === "open_trail" ? undefined : curRow?.id);
              return rr();
            }
            if (!selected || !selected.snap) {
              if (key === "enter") { cleanup(); return done(undefined); }
              return;
            }
            openDetail(selected, key === "open_trail" ? "trail" : "overview");
            return rr();
          }
          if (key === "cancel_flow") {
            const enterHint = actions.hint("enter");
            statusNote = `安全保护: 请先按 ${enterHint} 进入任务详情后再中止`;
            rr();
          }
          return;
        }

        if (key === "escape") {
          mode = "list"; detailScroll = 0; pendingCancel = null; pinnedDetail = null; selectedActivityId = null; timelineCursorPinnedByUser = false; statusNote = ""; return rr();
        }
        if (key === "drawer" && selected && drawer) {
          statusNote = "";
          drawer.open(selected);
          return;
        }
        const tabOrder: FlowDetailTab[] = ["overview", "timeline", "trail"];
        if (key === "tab_1" || key === "tab_2" || key === "tab_3") {
          detailTab = tabOrder[key === "tab_1" ? 0 : key === "tab_2" ? 1 : 2]!;
          if (detailTab === "timeline" && !timelineCursorPinnedByUser) selectedActivityId = null;
          detailScroll = 0; return rr();
        }
        if (key === "next_project" || key === "prev_project") {
          detailTab = tabOrder[(tabOrder.indexOf(detailTab) + (key === "next_project" ? 1 : 2)) % 3]!;
          if (detailTab === "timeline" && !timelineCursorPinnedByUser) selectedActivityId = null;
          detailScroll = 0; return rr();
        }
        const snap = selected?.snap;
        if (key === "up" || key === "down") {
          if (detailTab === "timeline" && selected && snap) {
            const rows = collectTaskActivityItems(selected, { specialistOnly: selected.kind === "specialist" });
            if (rows.length > 0) {
              const cur = syncActivityCursor(rows, !timelineCursorPinnedByUser);
              activityCursor = key === "up" ? Math.max(0, cur - 1) : Math.min(rows.length - 1, cur + 1);
              selectedActivityId = rows[activityCursor]?.id ?? null;
              timelineCursorPinnedByUser = true;
              detailScroll = 0;
            }
          } else {
            detailScroll = Math.max(0, detailScroll + (key === "up" ? -1 : 1));
          }
          return rr();
        }
        if (key === "scroll_up" || key === "scroll_down") {
          detailScroll = Math.max(0, detailScroll + (key === "scroll_up" ? -4 : 4)); return rr();
        }
        if (key === "cancel_flow" && snap && selected) {
          if (snap.remoteOwnerPid) statusNote = `⚠ 由另一窗口 (pid=${snap.remoteOwnerPid}) 持有，无法从本窗口直接取消`;
          else if (!snap.flowId || !isOverlayCancellable(snap)) {
            statusNote = `任务已处于 ${snap.status}，无需中止`;
          } else {
            const room = cachedTargets.find(t => t.cwd === selected.cwd)?.room;
            pendingCancel = {
              activeRun: room?.hasActiveLeaseOwnership() && room.getSnapshot().flowId === snap.flowId ? room.getAbortSignal() : undefined,
              version: snap.checkpointVersion, cwd: selected.cwd, flowId: snap.flowId,
              goal: snap.goal, status: snap.status, updatedAt: snap.updatedAt ?? null, remoteOwnerPid: snap.remoteOwnerPid ?? null,
            };
            statusNote = "";
          }
          rr();
        }
      },
      render(width: number): string[] {
        if (drawer?.active) return drawer.render(width, fg, resolveOverlayBodyRows(tui, 6));
        const frame = createFlowFrameBuilder(width, pen);
        const { inner, boxRow, topRule, hRule, splitTopRule, splitBotRule, botBorder } = frame;
        const wide = width >= 88;
        const chromeRows = 6 + (mode === "list" && (searchMode || searchQuery) ? 1 : 0) + (statusNote ? 1 : 0);
        const bodyRows = resolveOverlayBodyRows(tui, chromeRows);

        const { items, currentItems, idx, selected, showingLatestFallback, waitingCount, runningCount, historyCount } = resolveSelection();
        if (mode === "detail" && !pendingCancel && (!selected || !selected.snap)) mode = "list";

        const actions = actionsNow();
        const finish = (out: string[], split?: [number, number]) => {
          out.push(split ? splitBotRule(split[0], split[1]) : hRule());
          if (statusNote) out.push(boxRow(fg("accent", padLeftCell(statusNote, inner))));
          out.push(boxRow(pen.dim(padLeftCell(flowFooter(actions, inner, !!searchQuery), inner))));
          out.push(botBorder());
          return out;
        };
        const cancelKey = actions.hint("escape");
        if (showHelp) {
          const helpLines = buildFlowHelpLines(mode, inner, kb, browseActions());
          helpScroll = Math.min(helpScroll, Math.max(0, helpLines.length - bodyRows));
          const out = [topRule("Flow 快捷键与边界说明"), hRule()];
          for (let r = 0; r < bodyRows; r++) out.push(boxRow(padLeftCell(helpLines[helpScroll + r] ?? "", inner)));
          return finish(out);
        }

        if (mode === "list") {
          const curName = cachedBuckets[0]?.projectLabel ?? shortProjectLabel(cachedTargets[0]?.cwd ?? deps.ctx?.cwd);
          const feed = resolveGlobalActivity(currentItems, globalActivityKey());
          let totalCost = 0;
          for (const it of items) if (it.kind === "task" && it.snap) totalCost += summarizeSnapshotMetrics(it.snap).costUsd;
          const costTag = formatCostUsd(totalCost);
          const navTabs = [
            pen.pill(`${actions.hint("tab_1") || "1"} 当前`, topTab === "current"),
            pen.pill(`${actions.hint("tab_2") || "2"} 动态${feed.length ? `(${feed.length})` : ""}`, topTab === "activity"),
            pen.pill(`${actions.hint("tab_3") || "3"} 历史${historyCount ? `(${historyCount})` : ""}`, topTab === "history"),
          ].join(" ");
          const stateBadge = waitingCount > 0 ? fg("warning", `? 等你拍板 ${waitingCount}`)
            : runningCount > 0 ? fg("accent", `● 运行中 ${runningCount}`)
            : showingLatestFallback ? pen.muted("最近任务") : "";
          const barParts = [navTabs, ...(stateBadge ? [stateBadge] : []), ...(costTag ? [pen.dim(costTag)] : [])].join(pen.dimSep);
          const out = [topRule(`Flow · ${curName}`), boxRow(padLeftCell(barParts, inner))];
          if (searchMode || searchQuery) {
            out.push(boxRow(fg("accent", padLeftCell(`🔍 搜索: ${searchQuery}${searchMode ? "▏" : ""}`, inner))));
          }

          if (topTab === "activity") {
            const cur = syncActivityCursor(feed, false);
            const res = appendActivitySplitView({
              out, frame, rows: feed, cursor: cur, showProject: false, wide, leftRatio: 0.56, bodyRows, detailScroll, pen,
              emptyLabel: searchQuery ? `无匹配动态（按 ${cancelKey} 清除搜索）` : "当前任务暂无活动记录",
            });
            detailScroll = res.nextDetailScroll;
            return finish(out, res.split);
          }

          const leftW = wide ? Math.max(28, Math.floor(inner * 0.44)) : inner, rightW = wide ? inner - leftW - 3 : 0;
          const leftLines: string[] = [];
          if (items.length === 0) {
            const emptyMsg = searchQuery
              ? `  无匹配任务（按 ${cancelKey} 清除搜索）`
              : topTab === "history" ? "  当前项目暂无历史任务记录" : "  当前项目暂无协作任务";
            leftLines.push(pen.muted(padLeftCell(emptyMsg, leftW)));
            if (searchQuery && topTab === "current" && historyCount > 0) {
              leftLines.push(fg("accent", padLeftCell(`  按 ${actions.hint("tab_3") || "3"} 查看历史匹配 (${historyCount} 条)`, leftW)));
            }
          } else {
            leftLines.push(...renderTaskRosterWindow(items, idx, false, leftW, bodyRows, pen));
          }
          if (wide) {
            const rightLines = buildTaskPreviewLines(selected, rightW, { inDetail: false, multiProject: false, actions, theme });
            detailScroll = Math.min(detailScroll, Math.max(0, rightLines.length - bodyRows));
            out.push(splitTopRule(leftW, rightW));
            for (let r = 0; r < bodyRows; r++) {
              out.push(`${fg("border", "│")} ${leftLines[r] ?? " ".repeat(leftW)} ${fg("border", "│")} ${padLeftCell(rightLines[detailScroll + r] ?? "", rightW)} ${fg("border", "│")}`);
            }
            return finish(out, [leftW, rightW]);
          }
          out.push(hRule());
          for (let r = 0; r < bodyRows; r++) out.push(boxRow(leftLines[r] ?? " ".repeat(leftW)));
          return finish(out);
        }

        if (pendingCancel) {
          const title = `[${shortProjectLabel(pendingCancel.cwd)}] ${pendingCancel.goal || pendingCancel.flowId}`;
          const out = [topRule(title), hRule()];
          const [yes, no] = cancelHint(actions);
          const together = yes + " · " + no;
          const split = Bun.stringWidth(together) > inner - 2;
          const cf = [
            fg("warning", padLeftCell("⚠ 确认安全中止以下后台任务？", inner)),
            padLeftCell(`  项目: ${shortProjectLabel(pendingCancel.cwd)} (${pendingCancel.cwd})`, inner),
            ...wrapPlainText(`  目标: ${pendingCancel.goal || "(未命名任务)"}`, inner, 3).map((l) => padLeftCell(l, inner)),
            ...wrapPlainText("中止并清理临时工作树，未交付修改可能丢失。重跑可能产生费用。不会删除主工作区已有文件", inner, 5).map((l) => padLeftCell(l, inner)),
            " ".repeat(inner),
            fg("accent", padLeftCell("  默认放弃中止", inner)),
            ...(split ? [padLeftCell(yes, inner)] : []),
          ];
          for (let r = 0; r < bodyRows; r++) out.push(boxRow(cf[r] ?? " ".repeat(inner)));
          out.push(hRule(), boxRow(pen.dim(padLeftCell(split ? no : together, inner))), botBorder());
          return out;
        }

        const item = selected!, snap = item.snap!;
        const st = compactTaskStatus(snap, item.pendingItems.length);
        const taskActivity = collectTaskActivityItems(item, { specialistOnly: item.kind === "specialist" });
        const headName = item.kind === "specialist" ? `${item.specialistLabel ?? "专员"} · ${snap.goal || "任务详情"}` : (snap.goal || "任务详情");
        const out = [topRule(`[${item.projectLabel}] ${headName}`)];
        const tabs = ([
          ["overview", `${actions.hint("tab_1") || "1"} 摘要`],
          ["timeline", `${actions.hint("tab_2") || "2"} 动态(${taskActivity.length})`],
          ["trail", `${actions.hint("tab_3") || "3"} 技术/轨迹`],
        ] as const)
          .map(([k, lbl]) => pen.pill(lbl, detailTab === k))
          .join(" ");
        const statusRight = fg(st.color, st.text);
        const tabGap = Math.max(1, inner - Bun.stringWidth(tabs) - Bun.stringWidth(statusRight));
        const tabRow = Bun.stringWidth(tabs) + 1 + Bun.stringWidth(statusRight) <= inner
          ? `${tabs}${" ".repeat(tabGap)}${statusRight}`
          : padLeftCell(`${tabs} ${statusRight}`, inner);
        out.push(boxRow(padLeftCell(tabRow, inner)));

        if (detailTab === "timeline") {
          const cur = syncActivityCursor(taskActivity, !timelineCursorPinnedByUser);
          const queued = item.node?.status === "pending" || item.node?.status === "ready";
          const emptyLabel = item.kind === "specialist"
            ? `${item.specialistLabel ?? "专员"} ${queued ? "尚在排队，" : ""}暂无本人操作记录`
            : "暂无活动记录";
          const res = appendActivitySplitView({
            out, frame, rows: taskActivity, cursor: cur, emptyLabel, showProject: false, wide, leftRatio: 0.5, bodyRows, detailScroll, pen,
          });
          detailScroll = res.nextDetailScroll;
          return finish(out, res.split);
        }

        const allLines = detailTab === "trail"
          ? buildTechnicalDetailsLines(item, inner, theme, cachedTargets.find(t => t.cwd === item.cwd)?.audit)
          : buildTaskPreviewLines(item, inner, { inDetail: true, multiProject: false, actions, theme });
        detailScroll = Math.min(detailScroll, Math.max(0, allLines.length - bodyRows));
        out.push(hRule());
        for (let r = 0; r < bodyRows; r++) out.push(boxRow(padLeftCell(allLines[detailScroll + r] ?? "", inner)));
        return finish(out);
      },
    };
  }, { overlay: true, fullscreen: true, mouse: "off" }));
}

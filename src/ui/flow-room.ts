import { canDiscard } from "../core/flow-recovery.ts";
import { FlowActionDrawer, type FlowDrawerModel } from "./flow-action-drawer.ts";
import { resolveActions } from "./overlay-actions.ts";
import { cancelHint, flowFooter } from "./overlay-hints.ts";
import { normalizeFlowSearch } from "../core/flow-search.ts";
import { buildTaskTreeFromCache, computeBucketsSig, taskEntry, type CachedTargetSnapshots } from "./flow-room-search.ts";
import { FlowRoomManager, type FlowRoomSnapshot, type FlowRoomStatus, type FlowRoomUiAdapter } from "../flow/state.ts";
import {
  buildEntryStageDetailLines, buildFlowHelpLines, buildTechnicalDetailsLines, createFlowRoomUiAdapter,
  flowStatusIcon, registerRoomMessageRenderer, renderChatBubbleLines, renderMultiProjectWidgetLines,
  renderRoomCardLines, shortProjectLabel, targetSnap, type FlowMonitorTarget,
} from "./flow-cards.ts";
import {
  computeProjectLabels, parseFlowOverlayInput, resolveInitialEntryCursor,
  type MonitorInputEvent,
} from "./flow-formatters.ts";
import {
  buildTaskPreviewLines, compactTaskStatus, extractSpecialistEntries,
  renderTaskRowLine, type FlowDetailTab, type FlowTaskEntry,
} from "./flow-graph-view.ts";
import { deleteLastGrapheme } from "./keymap.ts";
import { computeScrollWindow, padLeftCell, padRightCell, truncateDisplay, wrapPlainText } from "./kit.ts";

const cancellable = (snap: FlowRoomSnapshot) => snap.status === "running" || canDiscard(snap.status, snap.blockedOrigin);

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
  await ui.custom((tui: any, theme: any, kb: any, done: (res: undefined) => void) => {
    const fg = (c: string, s: string): string => (typeof theme?.fg === "function" ? theme.fg(c, s) : s);
    let focused = true, scope: "current" | "all" = "current", mode: "list" | "detail" = "list", detailTab: FlowDetailTab = "overview";
    let searchMode = false, searchQuery = "", showHelp = false, helpScroll = 0;
    let selectedKey: string | null = null, detailScroll = 0, entryCursor = 0, selectedEntryId: string | null = null, statusNote = "";
    let timelineCursorPinnedByUser = false;
    let pinnedDetail: {
      key: string; parentTaskKey: string; cwd: string; flowId: string | null;
      nodeId: string | null; stageId: string | null; entry: FlowTaskEntry;
    } | null = null;
    let sendingCancel = false;
    let pendingCancel: {
      cwd: string; flowId: string; goal: string; status: string; updatedAt: string | null; remoteOwnerPid: number | null; version?: number; activeRun?: AbortSignal;
    } | null = null;

    let cachedTargets: readonly FlowMonitorTarget[] = [];
    let cachedBuckets: CachedTargetSnapshots[] = [];
    let cacheDirty = true;
    let cacheVersion = 0;
    let cachedTreeKey = "";
    let cachedTree: ReturnType<typeof buildTaskTreeFromCache> | null = null;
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

    const syncEntryCursor = (entries: readonly { id: string }[]): number => {
      if (entries.length === 0) { entryCursor = 0; selectedEntryId = null; return 0; }
      if (selectedEntryId) {
        const found = entries.findIndex((e) => e.id === selectedEntryId);
        if (found >= 0) { entryCursor = found; return found; }
      }
      entryCursor = Math.max(0, Math.min(entryCursor, entries.length - 1));
      selectedEntryId = entries[entryCursor]?.id ?? null;
      return entryCursor;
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
      const treeKey = `${cacheVersion}\0${scope}\0${normalizeFlowSearch(searchQuery)}`;
      if (!cachedTree || cachedTreeKey !== treeKey) {
        cachedTree = buildTaskTreeFromCache(cachedBuckets, scope, searchQuery);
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
    const browseActions = () => {
      if (mode === "list") return resolveActions(mode, kb);
      const snap = resolveSelection().selected?.snap, disabled: string[] = [];
      if (!drawer || !snap?.flowId) disabled.push("drawer");
      if (sendingCancel || !snap?.flowId || snap.remoteOwnerPid || !cancellable(snap)) disabled.push("cancel_flow");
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
        if (!key) return;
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
            const tgt = cachedTargets.find((t) => t.cwd === bound.cwd);
            const liveSnap = tgt ? ([...(tgt.listSnapshots?.() ?? []), targetSnap(tgt)].find((s) => s.flowId === bound.flowId) ?? null) : null;
            if (!tgt || !liveSnap) { statusNote = "⚠ 目标任务已不存在，已取消中止操作"; return rr(); }
            if (liveSnap.remoteOwnerPid || bound.remoteOwnerPid) {
              statusNote = `⚠ 由另一窗口 (pid=${liveSnap.remoteOwnerPid ?? bound.remoteOwnerPid}) 持有，无法从本窗口直接取消`; return rr();
            }
            const changedCheckpoint = !bound.activeRun && (bound.version === undefined || liveSnap.checkpointVersion !== bound.version
              || (liveSnap.updatedAt ?? null) !== bound.updatedAt);
            if (changedCheckpoint || liveSnap.status !== bound.status || !cancellable(liveSnap)) {
              statusNote = `⚠ 任务状态已变化（当前: ${liveSnap.status}），已取消中止操作`; return rr();
            }
            const active = tgt.room.hasActiveLeaseOwnership() && tgt.room.getSnapshot().flowId === bound.flowId;
            if (active !== Boolean(bound.activeRun) || (active && tgt.room.getAbortSignal() !== bound.activeRun)) {
              statusNote = "⚠ 执行窗口已变化，请重新确认。"; return rr();
            }
            if (active && bound.activeRun) {
              const cancel = tgt.cancelActive;
              if (!cancel) { statusNote = "当前视图没有中止权限。"; return rr(); }
              sendingCancel = true;
              statusNote = "正在发送中止指令…";
              void cancel(deps.ctx, bound.flowId, bound.activeRun).then(
                ok => { statusNote = ok ? "⏹ 已发送安全中止指令" : "当前任务未在运行"; },
                e => { statusNote = `✕ ${e instanceof Error ? e.message : String(e)}`; },
              ).finally(() => { sendingCancel = false; cacheDirty = true; if (!disposed) rr(); });
            } else if (tgt.cancelFlowById && bound.version !== undefined) {
              const res = tgt.cancelFlowById(bound.flowId, { expectedStatus: bound.status, expectedUpdatedAt: bound.updatedAt, expectedStateVersion: bound.version });
              cacheDirty = true;
              statusNote = res.cancelled ? (res.reason ?? "⏹ 已取消该任务") : (res.reason ?? "无法取消该任务");
            } else statusNote = "当前任务无法取消";
            rr();
          }
          return;
        }

        if (key === "help") { showHelp = true; helpScroll = 0; return rr(); }

        const { items, idx, selected } = resolveSelection();
        if (mode === "list") {
          if (key === "escape") {
            if (searchQuery) { searchQuery = ""; return rr(); }
            cleanup(); return done(undefined);
          }
          if (key === "search") { searchMode = true; statusNote = ""; return rr(); }
          if (key === "next_project" || key === "prev_project") {
            scope = scope === "current" ? "all" : "current"; cacheDirty = true; statusNote = ""; return rr();
          }
          if (key === "up" || key === "down") {
            if (items.length > 0) {
              const nextIdx = key === "up" ? Math.max(0, idx - 1) : Math.min(items.length - 1, idx + 1);
              selectedKey = items[nextIdx]?.key ?? selectedKey;
              statusNote = "";
            }
            return rr();
          }
          if (key === "enter" || key === "tab_1" || key === "tab_2" || key === "tab_3") {
            if (!selected || !selected.snap) {
              if (key === "enter") {
                cleanup();
                deps.ctx?.ui?.notify?.("已返回聊天框 — 直接输入你的目标即可（未开启总秘书可先发送 /coord）", "info");
                return done(undefined);
              }
              return;
            }
            mode = "detail";
            detailTab = key === "tab_3" ? "trail" : key === "tab_2" ? "timeline" : "overview";
            detailScroll = 0; pendingCancel = null; statusNote = "";
            timelineCursorPinnedByUser = false;
            pinnedDetail = {
              key: selected.key, parentTaskKey: selected.parentTaskKey ?? selected.key, cwd: selected.cwd,
              flowId: selected.snap.flowId ?? null, nodeId: selected.node?.nodeId ?? selected.stage?.nodeId ?? null,
              stageId: selected.stage?.stageId ?? null, entry: selected,
            };
            entryCursor = resolveInitialEntryCursor(selected);
            selectedEntryId = selected.snap.entries[entryCursor]?.id ?? null;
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
          mode = "list"; detailScroll = 0; pendingCancel = null; pinnedDetail = null; selectedEntryId = null; timelineCursorPinnedByUser = false; statusNote = ""; return rr();
        }
        if (key === "drawer" && selected && drawer) {
          statusNote = "";
          drawer.open(selected);
          return;
        }
        const tabOrder: FlowDetailTab[] = ["overview", "timeline", "trail"];
        if (key === "tab_1" || key === "tab_2" || key === "tab_3") {
          detailTab = tabOrder[key === "tab_1" ? 0 : key === "tab_2" ? 1 : 2]!;
          if (detailTab === "timeline" && !timelineCursorPinnedByUser && selected) {
            entryCursor = resolveInitialEntryCursor(selected);
            selectedEntryId = selected.snap?.entries[entryCursor]?.id ?? null;
          }
          detailScroll = 0; return rr();
        }
        if (key === "next_project" || key === "prev_project") {
          detailTab = tabOrder[(tabOrder.indexOf(detailTab) + (key === "next_project" ? 1 : 2)) % 3]!;
          if (detailTab === "timeline" && !timelineCursorPinnedByUser && selected) {
            entryCursor = resolveInitialEntryCursor(selected);
            selectedEntryId = selected.snap?.entries[entryCursor]?.id ?? null;
          }
          detailScroll = 0; return rr();
        }
        const snap = selected?.snap;
        if (key === "up" || key === "down") {
          if (detailTab === "timeline" && snap) {
            if (selected?.kind === "specialist" && resolveInitialEntryCursor(selected) < 0) return rr();
            const cur = syncEntryCursor(snap.entries);
            entryCursor = key === "up" ? Math.max(0, cur - 1) : Math.min(Math.max(0, snap.entries.length - 1), cur + 1);
            selectedEntryId = snap.entries[entryCursor]?.id ?? null;
            timelineCursorPinnedByUser = true;
            detailScroll = 0;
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
          else if (!snap.flowId || !cancellable(snap)) {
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
        if (drawer?.active) return drawer.render(width, fg);
        const inner = Math.max(8, width - 4), bodyRows = 14, wide = width >= 88;
        const boxRow = (txt: string) => `${fg("border", "│")} ${txt} ${fg("border", "│")}`;
        const { items, idx, selected, otherCount, waitingCount, runningCount } = resolveSelection();
        if (mode === "detail" && !pendingCancel && (!selected || !selected.snap)) mode = "list";

        const multiProject = cachedTargets.length > 1;
        const actions = actionsNow();
        const footer = (text: string) => fg("border", `╰─ ${padLeftCell(text, inner - 2)} ─╯`);
        const finish = (out: string[]) => {
          if (statusNote) out.push(boxRow(fg("accent", padLeftCell(statusNote, inner))));
          return [...out, footer(flowFooter(actions, inner, !!searchQuery))];
        };
        const cancelKey = actions.hint("escape"), tabKey = actions.hint("next_project");
        const closeHint = searchQuery ? actions.hint("quit") : cancelKey;
        const backBadge = `← 返回(${cancelKey}) · 关闭(${actions.hint("quit")})`;
        if (showHelp) {
          const helpLines = buildFlowHelpLines(mode, inner, kb, browseActions());
          helpScroll = Math.min(helpScroll, Math.max(0, helpLines.length - bodyRows));
          const out = [fg("border", `╭─ ${padLeftCell("/flow 监控窗快捷键与边界说明", inner - 2)} ─╮`)];
          for (let r = 0; r < bodyRows; r++) out.push(boxRow(padLeftCell(helpLines[helpScroll + r] ?? "", inner)));
          return [...out, footer(flowFooter(actions, inner))];
        }

        if (mode === "list") {
          const curName = cachedBuckets[0]?.projectLabel ?? shortProjectLabel(cachedTargets[0]?.cwd ?? deps.ctx?.cwd);
          const scopeLabel = scope === "current" ? `当前项目 (${curName}) ▾` : `所有项目 (${cachedTargets.length}) ▾`;
          const badges = [waitingCount > 0 ? `等你拍板 ${waitingCount}` : "", runningCount > 0 ? `运行中 ${runningCount}` : ""].filter(Boolean).join(" · ");
          const headTitle = `⇄ Flow 任务面板 · ${scopeLabel}${badges ? ` · ${badges}` : ""}`;
          const out = [fg("border", `╭─ ${padLeftCell(headTitle, inner - 2)} ─╮`)];
          if (searchMode || searchQuery) {
            out.push(boxRow(fg("accent", padLeftCell(`🔍 搜索: ${searchQuery}${searchMode ? "▏" : ""}`, inner))));
          }
          const leftW = wide ? Math.max(26, Math.floor(inner * 0.44)) : inner, rightW = wide ? inner - leftW - 3 : 0;
          const leftLines: string[] = [];
          if (items.length === 0) {
            const emptyMsg = searchQuery
              ? `  无匹配任务（按 ${cancelKey} 清除搜索）`
              : "  当前项目暂无协作任务";
            leftLines.push(fg("muted", padLeftCell(emptyMsg, leftW)));
            if (!searchQuery && !searchMode) {
              leftLines.push(fg("muted", padLeftCell(`  按 ${closeHint} 回主聊天框输入目标即可开始`, leftW)));
              if (otherCount > 0) leftLines.push(fg("accent", padLeftCell(`  按 ${tabKey} 查看所有项目 (${otherCount} 个任务)`, leftW)));
            }
          } else {
            const win = computeScrollWindow(items.length, idx, bodyRows);
            for (let i = win.start; i < win.end && leftLines.length < bodyRows; i++) {
              const it = items[i]!;
              leftLines.push(renderTaskRowLine(it, i === idx, scope === "all", leftW, fg));
            }
          }
          const rightLines = wide ? buildTaskPreviewLines(selected, rightW, { inDetail: false, multiProject, actions }) : [];
          for (let r = 0; r < bodyRows; r++) {
            out.push(wide
              ? `${fg("border", "│")} ${leftLines[r] ?? " ".repeat(leftW)} ${fg("border", "│")} ${padLeftCell(rightLines[r] ?? "", rightW)} ${fg("border", "│")}`
              : boxRow(leftLines[r] ?? " ".repeat(leftW)));
          }
          return finish(out);
        }

        if (pendingCancel) {
          const title = `[${shortProjectLabel(pendingCancel.cwd)}] ${pendingCancel.goal || pendingCancel.flowId}`;
          const out = [fg("border", `╭─ ${padLeftCell(title, inner - 2)} ─╮`), fg("border", `├─${"─".repeat(inner)}─┤`)];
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
          return [...out, footer(split ? no : together)];
        }

        const item = selected!, snap = item.snap!;
        const st = compactTaskStatus(snap, item.pendingItems.length);
        const headName = item.kind === "specialist" ? `${item.specialistLabel ?? "专员"} · ${snap.goal || "任务详情"}` : (snap.goal || "任务详情");
        const out = [fg("border", `╭─ ${padLeftCell(`${backBadge} · [${item.projectLabel}] ${headName}`, inner - 2)} ─╮`)];
        const tabs = ([
          ["overview", `${actions.hint("tab_1")} 摘要`],
          ["timeline", `${actions.hint("tab_2")} 对话记录(${snap.entries.length})`],
          ["trail", `${actions.hint("tab_3")} 技术/轨迹`],
        ] as const)
          .map(([k, lbl]) => (detailTab === k ? fg("accent", `[${lbl}]`) : fg("muted", ` ${lbl} `)))
          .join(" ");
        out.push(boxRow(padLeftCell(`${tabs}  ${fg(st.color, st.text)}`, inner)));
        out.push(fg("border", `├─${"─".repeat(inner)}─┤`));

        if (detailTab === "timeline") {
          if (!timelineCursorPinnedByUser) {
            entryCursor = resolveInitialEntryCursor(item);
            selectedEntryId = snap.entries[entryCursor]?.id ?? null;
          } else {
            syncEntryCursor(snap.entries);
          }
          const leftW = wide ? Math.max(24, Math.floor(inner * 0.48)) : inner, rightW = wide ? inner - leftW - 3 : 0;
          const empty = item.kind === "specialist" && entryCursor < 0;
          const queued = item.node?.status === "pending" || item.node?.status === "ready";
          const emptyLabel = `${item.specialistLabel ?? "专员"} ${queued ? "尚在排队，" : ""}暂无本人操作记录`;
          const inspect = (width: number) => empty ? wrapPlainText(emptyLabel, width, 3)
            : buildEntryStageDetailLines(snap, snap.entries[entryCursor], width);
          const flatLeft: string[] = [];
          let selEnd = 0;
          if (!empty) snap.entries.forEach((e, i) => {
            for (const l of renderChatBubbleLines(e, leftW, { selected: i === entryCursor, maxBodyLines: 3, theme })) flatLeft.push(l);
            if (i === entryCursor) selEnd = flatLeft.length;
          });
          if (wide) {
            const start = Math.max(0, Math.min(Math.max(0, flatLeft.length - bodyRows), selEnd - bodyRows + 2));
            const visL = flatLeft.length ? flatLeft.slice(start, start + bodyRows) : [fg("muted", padLeftCell("  (暂无对话记录)", leftW))];
            const ins = inspect(rightW);
            detailScroll = Math.min(detailScroll, Math.max(0, ins.length - bodyRows));
            for (let r = 0; r < bodyRows; r++) {
              out.push(`${fg("border", "│")} ${visL[r] ?? " ".repeat(leftW)} ${fg("border", "│")} ${padLeftCell(ins[detailScroll + r] ?? "", rightW)} ${fg("border", "│")}`);
            }
          } else {
            const topRows = 8, botRows = bodyRows - topRows - 1;
            const start = Math.max(0, Math.min(Math.max(0, flatLeft.length - topRows), selEnd - topRows + 2));
            const visL = flatLeft.length ? flatLeft.slice(start, start + topRows) : [fg("muted", padLeftCell("  (暂无对话记录)", inner))];
            const ins = inspect(inner);
            detailScroll = Math.min(detailScroll, Math.max(0, ins.length - botRows));
            for (let r = 0; r < topRows; r++) out.push(boxRow(visL[r] ?? " ".repeat(inner)));
            out.push(fg("border", `├─${"─".repeat(inner)}─┤`));
            for (let r = 0; r < botRows; r++) out.push(boxRow(padLeftCell(ins[detailScroll + r] ?? "", inner)));
          }
        } else {
          const allLines = detailTab === "trail"
            ? buildTechnicalDetailsLines(item, inner, theme, cachedTargets.find(t => t.cwd === item.cwd)?.audit)
            : buildTaskPreviewLines(item, inner, { inDetail: true, multiProject, actions });
          detailScroll = Math.min(detailScroll, Math.max(0, allLines.length - bodyRows));
          for (let r = 0; r < bodyRows; r++) out.push(boxRow(padLeftCell(allLines[detailScroll + r] ?? "", inner)));
        }

        return finish(out);
      },
    };
  }, { overlay: true });
}

import { FlowRoomManager, type FlowRoomSnapshot, type FlowRoomStatus, type FlowRoomUiAdapter } from "../flow/state.ts";
import {
  buildEntryStageDetailLines, buildFlowHelpLines, buildTechnicalDetailsLines, createFlowRoomUiAdapter,
  flowStatusIcon, registerRoomMessageRenderer, renderChatBubbleLines, renderMultiProjectWidgetLines,
  renderRoomCardLines, shortProjectLabel, snapshotPendingItems, targetSnap, type FlowMonitorTarget,
} from "./flow-cards.ts";
import {
  buildTaskPreviewLines, compactTaskStatus, extractSpecialistEntries, friendlyRoleLabel, isCoordinatorOnlyWaiting,
  renderTaskRowLine, taskPriorityRank, type FlowDetailTab, type FlowTaskEntry,
} from "./flow-graph-view.ts";
import {
  decodeTerminalInput, deleteLastGrapheme, extractSearchTextChunk, isHostActionUnbound, matchesHostKeybinding,
} from "./keymap.ts";
import { computeScrollWindow, padLeftCell, padRightCell, truncateDisplay, wrapPlainText } from "./kit.ts";

export {
  createFlowRoomUiAdapter, FlowRoomManager, flowStatusIcon, padLeftCell, padRightCell,
  registerRoomMessageRenderer, renderChatBubbleLines, renderMultiProjectWidgetLines, renderRoomCardLines,
  truncateDisplay, wrapPlainText,
  type FlowMonitorTarget, type FlowRoomSnapshot, type FlowRoomStatus, type FlowRoomUiAdapter,
};
export type MonitorInputEvent = {
  kind: "escape" | "next_project" | "prev_project" | "up" | "down" | "scroll_up" | "scroll_down"
    | "cancel_flow" | "enter" | "search" | "tab_1" | "tab_2" | "tab_3" | "confirm_yes" | "confirm_no" | "help";
};
export interface FlowRoomOverlayDeps {
  ctx: any; room?: FlowRoomManager; targets?: readonly FlowMonitorTarget[]; getTargets?: () => readonly FlowMonitorTarget[];
}

export function parseFlowOverlayInput(data: string, kb?: any): MonitorInputEvent | null {
  if (!data || data.startsWith("\x1b[<") || /^\x1b\[[0-9;:]*:3[u~A-Z]$/.test(data)) return null;
  if (data === "\x1b[") return { kind: "scroll_up" };
  if (data === "\x1b]") return { kind: "scroll_down" };

  const decoded = decodeTerminalInput(data);
  if (!decoded || decoded.kind !== "key") return null;
  const ev = decoded;

  if (matchesHostKeybinding(kb, ev, "tui.select.pageUp")) return { kind: "scroll_up" };
  if (matchesHostKeybinding(kb, ev, "tui.select.pageDown")) return { kind: "scroll_down" };
  if (matchesHostKeybinding(kb, ev, "tui.select.cancel")) return ev.isRepeat ? null : { kind: "escape" };
  if (matchesHostKeybinding(kb, ev, "tui.select.confirm")) return ev.isRepeat ? null : { kind: "enter" };
  if (matchesHostKeybinding(kb, ev, "tui.select.up")) return { kind: "up" };
  if (matchesHostKeybinding(kb, ev, "tui.select.down")) return { kind: "down" };
  if (matchesHostKeybinding(kb, ev, "tui.input.tab")) return ev.isRepeat ? null : { kind: "next_project" };

  if (ev.ctrl && !ev.shift && !ev.alt && !ev.super && ev.key.toLowerCase() === "x") {
    return ev.isRepeat ? null : { kind: "cancel_flow" };
  }
  if (ev.alt && !ev.ctrl && !ev.shift && !ev.super) {
    if (ev.key === "[") return { kind: "scroll_up" };
    if (ev.key === "]") return { kind: "scroll_down" };
    return null;
  }
  if (ev.alt || ev.ctrl || ev.super) return null;

  if (ev.key === "tab") {
    if (ev.isRepeat) return null;
    if (ev.shift) return { kind: "prev_project" };
    if (isHostActionUnbound(kb, "tui.input.tab")) return null;
    return { kind: "next_project" };
  }
  if (ev.key === "escape" && ev.modifiers === 0) {
    if (ev.isRepeat || isHostActionUnbound(kb, "tui.select.cancel")) return null;
    return { kind: "escape" };
  }
  if (ev.key === "enter" && ev.modifiers === 0) {
    if (ev.isRepeat || isHostActionUnbound(kb, "tui.select.confirm")) return null;
    return { kind: "enter" };
  }
  if (ev.key === "pageUp" && ev.modifiers === 0) return isHostActionUnbound(kb, "tui.select.pageUp") ? null : { kind: "scroll_up" };
  if (ev.key === "pageDown" && ev.modifiers === 0) return isHostActionUnbound(kb, "tui.select.pageDown") ? null : { kind: "scroll_down" };
  if (ev.key === "up" && ev.modifiers === 0) return isHostActionUnbound(kb, "tui.select.up") ? null : { kind: "up" };
  if (ev.key === "down" && ev.modifiers === 0) return isHostActionUnbound(kb, "tui.select.down") ? null : { kind: "down" };
  if (ev.key === "right" && ev.modifiers === 0) return ev.isRepeat ? null : { kind: "next_project" };
  if (ev.key === "left" && ev.modifiers === 0) return ev.isRepeat ? null : { kind: "prev_project" };

  const k = ev.key, kl = k.toLowerCase();
  if (k === "?") return ev.isRepeat ? null : { kind: "help" };
  if (k === "/" && !ev.shift) return ev.isRepeat ? null : { kind: "search" };
  if (k === "]") return ev.isRepeat ? null : { kind: "next_project" };
  if (k === "[") return ev.isRepeat ? null : { kind: "prev_project" };
  if (kl === "k" && !ev.shift) return { kind: "up" };
  if (kl === "j" && !ev.shift) return { kind: "down" };
  if (kl === "q") return ev.isRepeat ? null : { kind: "escape" };
  if (k === "1" || kl === "g") return ev.isRepeat ? null : { kind: "tab_1" };
  if (k === "2" || kl === "t") return ev.isRepeat ? null : { kind: "tab_2" };
  if (k === "3" || kl === "d") return ev.isRepeat ? null : { kind: "tab_3" };
  if (kl === "y" && ev.modifiers === 0) return ev.isRepeat ? null : { kind: "confirm_yes" };
  if (kl === "n" && ev.modifiers === 0) return ev.isRepeat ? null : { kind: "confirm_no" };
  return null;
}

interface CachedTargetSnapshots {
  target: FlowMonitorTarget;
  targetIdx: number;
  projectLabel: string;
  snaps: FlowRoomSnapshot[];
}

function buildTaskTreeFromCache(
  cached: readonly CachedTargetSnapshots[],
  pendingCache: Map<string, string[]>,
  scope: "current" | "all",
  query: string,
): { items: FlowTaskEntry[]; otherCount: number; waitingCount: number; runningCount: number } {
  const q = query.trim().toLowerCase();
  const buildFor = (list: readonly CachedTargetSnapshots[]): FlowTaskEntry[] => {
    const tasks: Array<{ entry: FlowTaskEntry; rank: number; ts: number }> = [];
    const seen = new Set<string>();
    for (const bucket of list) {
      for (const s of bucket.snaps) {
        if (!s.flowId && s.status === "idle" && s.entries.length === 0 && s.stages.length === 0) continue;
        const key = `${bucket.target.cwd}::${s.flowId ?? `live-${bucket.targetIdx}`}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (!pendingCache.has(key)) pendingCache.set(key, snapshotPendingItems(s));
        const pending = pendingCache.get(key)!;
        const entry: FlowTaskEntry = {
          key, kind: "task", cwd: bucket.target.cwd, projectLabel: bucket.projectLabel,
          isCurrentProject: bucket.targetIdx === 0, snap: s, targetIdx: bucket.targetIdx,
        };
        const children = extractSpecialistEntries(entry);
        if (q) {
          const hay = [
            s.goal, s.flowId ?? "", bucket.projectLabel, bucket.target.cwd, s.status, s.roleChain.join(" "),
            ...children.map((c) => c.specialistLabel ?? ""),
          ].join(" ").toLowerCase();
          if (!hay.includes(q)) continue;
        }
        const tsRaw = Date.parse(s.updatedAt ?? s.startedAt ?? "");
        tasks.push({ entry, rank: taskPriorityRank(s, pending.length), ts: Number.isFinite(tsRaw) ? tsRaw : 0 });
      }
    }
    tasks.sort((a, b) =>
      a.rank - b.rank
      || (a.entry.isCurrentProject === b.entry.isCurrentProject ? 0 : (a.entry.isCurrentProject ? -1 : 1))
      || b.ts - a.ts
      || a.entry.key.localeCompare(b.entry.key));
    const flat: FlowTaskEntry[] = [];
    for (const t of tasks) {
      flat.push(t.entry);
      for (const ch of extractSpecialistEntries(t.entry)) flat.push(ch);
    }
    return flat;
  };

  const active = scope === "current" ? cached.slice(0, 1) : cached;
  const items = buildFor(active);
  const taskOnly = items.filter((it) => it.kind === "task");
  const waitingCount = taskOnly.filter((it) => it.snap?.status === "waiting_input" && !isCoordinatorOnlyWaiting(it.snap)).length;
  const runningCount = taskOnly.filter((it) => it.snap?.status === "running").length;
  const otherCount = scope === "current" && cached.length > 1
    ? buildFor(cached.slice(1)).filter((it) => it.kind === "task").length
    : 0;
  return { items, otherCount, waitingCount, runningCount };
}

function resolveInitialEntryCursor(selected: FlowTaskEntry): number {
  const entries = selected.snap?.entries ?? [];
  if (entries.length === 0) return 0;
  if (selected.kind === "specialist") {
    const wantStageId = selected.stage?.stageId ?? selected.node?.activeStageId;
    if (wantStageId) {
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i]!.stageId === wantStageId) return i;
      }
    }
    const roleId = selected.stage?.roleId ?? selected.node?.role;
    const roleName = selected.stage?.roleName;
    const friendly = roleId ? friendlyRoleLabel(roleId, roleName) : undefined;
    const candidates = new Set(
      [roleId, roleName, friendly, selected.specialistLabel].filter((x): x is string => Boolean(x)).map((x) => x.toLowerCase()),
    );
    if (candidates.size > 0) {
      for (let i = entries.length - 1; i >= 0; i--) {
        if (candidates.has(entries[i]!.speaker.toLowerCase())) return i;
      }
      if (roleId) {
        const rid = roleId.toLowerCase();
        for (let i = entries.length - 1; i >= 0; i--) {
          const sp = entries[i]!.speaker.toLowerCase();
          if (sp.startsWith(`${rid} `) || sp.includes(`(${rid})`)) return i;
        }
      }
    }
  }
  return entries.length - 1;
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
    let selectedKey: string | null = null, detailScroll = 0, entryCursor = 0, statusNote = "";
    let pendingCancel: { key: string; cwd: string; flowId: string; goal: string; status: string; updatedAt: string | null; remoteOwnerPid: number | null } | null = null;

    let cachedTargets: readonly FlowMonitorTarget[] = [];
    let cachedBuckets: CachedTargetSnapshots[] = [];
    const pendingCache = new Map<string, string[]>();
    let cacheDirty = true;
    let lastSig = "";
    let disposed = false;
    const unsubs = new Map<FlowRoomManager, () => void>();
    const rr = () => tui?.requestRender?.();

    const computeBucketsSig = (buckets: readonly CachedTargetSnapshots[]): string =>
      buckets.map((b) => `${b.target.cwd}:${b.snaps.map((s) => [
        s.flowId ?? "", s.status, s.updatedAt ?? "", s.goal, s.reason ?? "", s.entries.length,
        s.stages.map((st) => `${st.stageId}:${st.status}:${st.envelope?.questionsForUser?.length ?? 0}`).join(","),
        s.graphSnapshot?.nodes.map((n) => `${n.nodeId}:${n.status}:${n.escalationTarget ?? ""}`).join(",") ?? "",
        s.remoteOwnerPid ?? "",
      ].join("|")).join(";")}`).join("##");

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
      pendingCache.clear();
      cachedBuckets = cachedTargets.map((t, targetIdx) => ({
        target: t, targetIdx, projectLabel: shortProjectLabel(t.cwd),
        snaps: t.listSnapshots ? t.listSnapshots() : [targetSnap(t)],
      }));
      lastSig = computeBucketsSig(cachedBuckets);
      cacheDirty = false;
    };
    ensureCache(true);

    const timer = setInterval(() => {
      if (disposed) return;
      const prevSig = lastSig;
      const hadLive = cachedBuckets.some((b) => b.snaps.some((s) => s.status === "running" || Boolean(s.remoteOwnerPid)));
      try { ensureCache(true); } catch { return; }
      if (hadLive || lastSig !== prevSig) rr();
    }, 400);
    const cleanup = () => { disposed = true; clearInterval(timer); for (const u of unsubs.values()) u(); unsubs.clear(); };

    const resolveSelection = () => {
      ensureCache(false);
      const tree = buildTaskTreeFromCache(cachedBuckets, pendingCache, scope, searchQuery);
      let idx = selectedKey ? tree.items.findIndex((it) => it.key === selectedKey) : 0;
      if (idx < 0 && selectedKey?.includes("::")) {
        const parentKey = selectedKey.split("::stage::")[0]!.split("::node::")[0]!;
        idx = tree.items.findIndex((it) => it.key === parentKey);
      }
      if (idx < 0) idx = 0;
      selectedKey = tree.items[idx]?.key ?? null;
      return { ...tree, idx, selected: tree.items[idx] };
    };

    const isDirectQuitKey = (data: string): boolean => {
      const d = decodeTerminalInput(data);
      return Boolean(d && d.kind === "key" && !d.ctrl && !d.alt && !d.super && d.key.toLowerCase() === "q");
    };

    return {
      get focused() { return focused; }, set focused(v: boolean) { focused = v; },
      capturesInput() { return true; }, invalidate() {}, dispose() { cleanup(); },
      handleInput(data: string) {
        if (searchMode) {
          const decoded = decodeTerminalInput(data);
          if (decoded?.kind === "key") {
            if ((decoded.key === "escape" && decoded.modifiers === 0) || matchesHostKeybinding(kb, decoded, "tui.select.cancel")) {
              searchMode = false; searchQuery = ""; return rr();
            }
            if ((decoded.key === "enter" && decoded.modifiers === 0) || matchesHostKeybinding(kb, decoded, "tui.select.confirm")) {
              searchMode = false; return rr();
            }
            if (decoded.key === "backspace") { searchQuery = deleteLastGrapheme(searchQuery); return rr(); }
            if (decoded.key === "delete") return;
          }
          const chunk = extractSearchTextChunk(data);
          if (chunk) { searchQuery += chunk; rr(); }
          return;
        }

        const ev = parseFlowOverlayInput(data, kb);
        if (!ev) return;

        if (showHelp) {
          if (ev.kind === "help" || ev.kind === "escape") {
            if (isDirectQuitKey(data)) { cleanup(); return done(undefined); }
            showHelp = false; helpScroll = 0; return rr();
          }
          if (ev.kind === "up" || ev.kind === "down") { helpScroll = Math.max(0, helpScroll + (ev.kind === "up" ? -1 : 1)); return rr(); }
          if (ev.kind === "scroll_up" || ev.kind === "scroll_down") { helpScroll = Math.max(0, helpScroll + (ev.kind === "scroll_up" ? -4 : 4)); return rr(); }
          return;
        }

        if (mode === "detail" && pendingCancel) {
          if (ev.kind === "confirm_no" || ev.kind === "escape" || ev.kind === "enter") {
            pendingCancel = null; statusNote = "已取消中止操作"; return rr();
          }
          if (ev.kind === "confirm_yes") {
            const bound = pendingCancel; pendingCancel = null;
            ensureCache(true);
            const tgt = cachedTargets.find((t) => t.cwd === bound.cwd);
            const liveSnap = tgt ? ([...(tgt.listSnapshots?.() ?? []), targetSnap(tgt)].find((s) => s.flowId === bound.flowId) ?? null) : null;
            if (!tgt || !liveSnap) { statusNote = "⚠ 目标任务已不存在，已取消中止操作"; return rr(); }
            if (liveSnap.remoteOwnerPid || bound.remoteOwnerPid) {
              statusNote = `⚠ 由另一窗口 (pid=${liveSnap.remoteOwnerPid ?? bound.remoteOwnerPid}) 持有，无法从本窗口直接取消`; return rr();
            }
            if (liveSnap.status !== bound.status || (liveSnap.updatedAt ?? null) !== bound.updatedAt || !["running", "waiting_input", "interrupted"].includes(liveSnap.status)) {
              statusNote = `⚠ 任务状态已变化（当前: ${liveSnap.status}），已取消中止操作`; return rr();
            }
            if (tgt.room.hasActiveLeaseOwnership() && tgt.room.getSnapshot().flowId === bound.flowId) {
              void tgt.room.cancelActiveFlow(deps.ctx).then(
                (ok) => { cacheDirty = true; statusNote = ok ? "⏹ 已发送安全中止指令" : "当前任务未在运行"; rr(); },
                (e) => { cacheDirty = true; statusNote = `✕ ${e instanceof Error ? e.message : String(e)}`; rr(); },
              );
            } else if (tgt.cancelFlowById) {
              const res = tgt.cancelFlowById(bound.flowId, { expectedStatus: bound.status, expectedUpdatedAt: bound.updatedAt });
              cacheDirty = true;
              statusNote = res.cancelled ? "⏹ 已取消该任务" : (res.reason ?? "无法取消该任务");
            } else statusNote = "当前任务无法取消";
            rr();
          }
          return;
        }

        if (ev.kind === "help") { showHelp = true; helpScroll = 0; return rr(); }

        const { items, idx, selected } = resolveSelection();
        if (mode === "list") {
          if (ev.kind === "escape") {
            if (searchQuery && !isDirectQuitKey(data)) { searchQuery = ""; return rr(); }
            cleanup(); return done(undefined);
          }
          if (ev.kind === "search") { searchMode = true; statusNote = ""; return rr(); }
          if (ev.kind === "next_project" || ev.kind === "prev_project") {
            scope = scope === "current" ? "all" : "current"; cacheDirty = true; statusNote = ""; return rr();
          }
          if (ev.kind === "up" || ev.kind === "down") {
            if (items.length > 0) {
              const nextIdx = ev.kind === "up" ? Math.max(0, idx - 1) : Math.min(items.length - 1, idx + 1);
              selectedKey = items[nextIdx]?.key ?? selectedKey;
              statusNote = "";
            }
            return rr();
          }
          if (ev.kind === "enter" || ev.kind === "tab_2" || ev.kind === "tab_3") {
            if (!selected || !selected.snap) {
              if (ev.kind === "enter") {
                cleanup();
                deps.ctx?.ui?.notify?.("已返回聊天框 — 直接输入你的目标即可（未开启总秘书可先发送 /coord）", "info");
                return done(undefined);
              }
              return;
            }
            mode = "detail";
            detailTab = ev.kind === "tab_3" ? "trail" : ev.kind === "tab_2" ? "timeline" : "overview";
            detailScroll = 0; pendingCancel = null; statusNote = "";
            entryCursor = resolveInitialEntryCursor(selected);
            return rr();
          }
          if (ev.kind === "cancel_flow") { statusNote = "安全保护: 请先按 Enter 进入任务详情后再中止"; rr(); }
          return;
        }

        if (ev.kind === "escape") {
          if (isDirectQuitKey(data)) { cleanup(); return done(undefined); }
          mode = "list"; detailScroll = 0; pendingCancel = null; statusNote = ""; return rr();
        }
        const tabOrder: FlowDetailTab[] = ["overview", "timeline", "trail"];
        if (ev.kind === "tab_1" || ev.kind === "tab_2" || ev.kind === "tab_3") {
          detailTab = tabOrder[ev.kind === "tab_1" ? 0 : ev.kind === "tab_2" ? 1 : 2]!;
          detailScroll = 0; return rr();
        }
        if (ev.kind === "next_project" || ev.kind === "prev_project") {
          detailTab = tabOrder[(tabOrder.indexOf(detailTab) + (ev.kind === "next_project" ? 1 : 2)) % 3]!;
          detailScroll = 0; return rr();
        }
        const snap = selected?.snap;
        if (ev.kind === "up" || ev.kind === "down") {
          if (detailTab === "timeline" && snap) {
            entryCursor = ev.kind === "up" ? Math.max(0, entryCursor - 1) : Math.min(Math.max(0, snap.entries.length - 1), entryCursor + 1);
            detailScroll = 0;
          } else {
            detailScroll = Math.max(0, detailScroll + (ev.kind === "up" ? -1 : 1));
          }
          return rr();
        }
        if (ev.kind === "scroll_up" || ev.kind === "scroll_down") {
          detailScroll = Math.max(0, detailScroll + (ev.kind === "scroll_up" ? -4 : 4)); return rr();
        }
        if (ev.kind === "cancel_flow" && snap && selected) {
          if (snap.remoteOwnerPid) statusNote = `⚠ 由另一窗口 (pid=${snap.remoteOwnerPid}) 持有，无法从本窗口直接取消`;
          else if (!snap.flowId || !["running", "waiting_input", "interrupted"].includes(snap.status)) {
            statusNote = `任务已处于 ${snap.status}，无需中止`;
          } else {
            pendingCancel = {
              key: selected.parentTaskKey ?? selected.key, cwd: selected.cwd, flowId: snap.flowId,
              goal: snap.goal, status: snap.status, updatedAt: snap.updatedAt ?? null, remoteOwnerPid: snap.remoteOwnerPid ?? null,
            };
            statusNote = "";
          }
          rr();
        }
      },
      render(width: number): string[] {
        const inner = Math.max(24, width - 4), bodyRows = 14, wide = width >= 88;
        const boxRow = (txt: string) => `${fg("border", "│")} ${txt} ${fg("border", "│")}`;
        const { items, idx, selected, otherCount, waitingCount, runningCount } = resolveSelection();
        if (mode === "detail" && !pendingCancel && (!selected || !selected.snap)) mode = "list";

        if (showHelp) {
          const helpLines = buildFlowHelpLines(mode, inner, kb);
          helpScroll = Math.min(helpScroll, Math.max(0, helpLines.length - bodyRows));
          const out = [fg("border", `╭─ ${padLeftCell("? /flow 监控窗快捷键与边界说明", inner - 2)} ─╮`)];
          for (let r = 0; r < bodyRows; r++) out.push(boxRow(padLeftCell(helpLines[helpScroll + r] ?? "", inner)));
          return [...out, fg("border", `╰─ ${padLeftCell("↑↓ 滚动 · ? / Esc 返回 · q 关闭监控窗（不会中断后台任务）", inner - 2)} ─╯`)];
        }

        const multiProject = cachedTargets.length > 1;
        if (mode === "list") {
          const curName = shortProjectLabel(cachedTargets[0]?.cwd ?? deps.ctx?.cwd);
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
            leftLines.push(fg("muted", padLeftCell(searchQuery ? "  无匹配任务（按 Esc 清除搜索）" : "  当前项目暂无协作任务", leftW)));
            if (!searchQuery) {
              leftLines.push(fg("muted", padLeftCell("  按 Esc 回主聊天框输入目标即可开始", leftW)));
              if (otherCount > 0) leftLines.push(fg("accent", padLeftCell(`  按 Tab 查看所有项目 (${otherCount} 个任务)`, leftW)));
            }
          } else {
            const win = computeScrollWindow(items.length, idx, bodyRows);
            for (let i = win.start; i < win.end && leftLines.length < bodyRows; i++) {
              const it = items[i]!;
              const pendCnt = it.kind === "task" ? (pendingCache.get(it.key)?.length ?? 0) : 0;
              leftLines.push(renderTaskRowLine(it, i === idx, scope === "all", leftW, pendCnt, fg));
            }
          }
          const selPending = selected ? (pendingCache.get(selected.parentTaskKey ?? selected.key) ?? []) : [];
          const rightLines = wide ? buildTaskPreviewLines(selected, rightW, selPending, { inDetail: false, multiProject }) : [];
          for (let r = 0; r < bodyRows; r++) {
            out.push(wide
              ? `${fg("border", "│")} ${leftLines[r] ?? " ".repeat(leftW)} ${fg("border", "│")} ${padLeftCell(rightLines[r] ?? "", rightW)} ${fg("border", "│")}`
              : boxRow(leftLines[r] ?? " ".repeat(leftW)));
          }
          const defaultFoot = inner >= 72
            ? "↑↓/jk 选择 · Enter 详情 · d 技术 · Tab 范围 · / 搜 · ? 帮助 · Esc 关闭(不中断任务)"
            : "↑↓选 Enter详 Tab范围 /搜 ?助 Esc关";
          const foot = `${statusNote ? `${statusNote} · ` : ""}${defaultFoot}`;
          return [...out, fg("border", `╰─ ${padLeftCell(foot, inner - 2)} ─╯`)];
        }

        if (pendingCancel) {
          const title = `← 返回(Esc) · [${shortProjectLabel(pendingCancel.cwd)}] ${pendingCancel.goal || pendingCancel.flowId}`;
          const out = [fg("border", `╭─ ${padLeftCell(title, inner - 2)} ─╮`), fg("border", `├─${"─".repeat(inner)}─┤`)];
          const cf = [
            fg("warning", padLeftCell("⚠ 确认安全中止以下后台任务？", inner)),
            padLeftCell(`  项目: ${shortProjectLabel(pendingCancel.cwd)} (${pendingCancel.cwd})`, inner),
            ...wrapPlainText(`  目标: ${pendingCancel.goal || "(未命名任务)"}`, inner, 3).map((l) => padLeftCell(l, inner)),
            ...wrapPlainText("  效果: 立即停止后台专员，不会删除主工作区已有文件", inner, 2).map((l) => padLeftCell(l, inner)),
            "",
            fg("accent", padLeftCell("  默认放弃中止：按 y 确认中止 · 按 Enter / n / Esc 放弃", inner)),
          ];
          for (let r = 0; r < bodyRows; r++) out.push(boxRow(cf[r] ?? " ".repeat(inner)));
          return [...out, fg("border", `╰─ ${padLeftCell("按 y 确认中止 · 按 Enter / n / Esc 放弃（默认不中止）", inner - 2)} ─╯`)];
        }

        const item = selected!, snap = item.snap!;
        const pending = pendingCache.get(item.parentTaskKey ?? item.key) ?? snapshotPendingItems(snap);
        const st = compactTaskStatus(snap, pending.length);
        const headName = item.kind === "specialist" ? `${item.specialistLabel ?? "专员"} · ${snap.goal || "任务详情"}` : (snap.goal || "任务详情");
        const out = [fg("border", `╭─ ${padLeftCell(`← 返回(Esc) · [${item.projectLabel}] ${headName}`, inner - 2)} ─╮`)];
        const tabs = ([["overview", "1 摘要"], ["timeline", `2 对话记录(${snap.entries.length})`], ["trail", "3 技术/轨迹"]] as const)
          .map(([k, lbl]) => (detailTab === k ? fg("accent", `[${lbl}]`) : fg("muted", ` ${lbl} `)))
          .join(" ");
        out.push(boxRow(padLeftCell(`${tabs}  ${fg(st.color, st.text)}`, inner)));
        out.push(fg("border", `├─${"─".repeat(inner)}─┤`));

        if (detailTab === "timeline") {
          if (entryCursor >= snap.entries.length) entryCursor = Math.max(0, snap.entries.length - 1);
          const leftW = wide ? Math.max(24, Math.floor(inner * 0.48)) : inner, rightW = wide ? inner - leftW - 3 : 0;
          const flatLeft: string[] = [];
          let selEnd = 0;
          snap.entries.forEach((e, i) => {
            for (const l of renderChatBubbleLines(e, leftW, { selected: i === entryCursor, maxBodyLines: 3, theme })) flatLeft.push(l);
            if (i === entryCursor) selEnd = flatLeft.length;
          });
          if (wide) {
            const start = Math.max(0, Math.min(Math.max(0, flatLeft.length - bodyRows), selEnd - bodyRows + 2));
            const visL = flatLeft.length ? flatLeft.slice(start, start + bodyRows) : [fg("muted", padLeftCell("  (暂无对话记录)", leftW))];
            const ins = buildEntryStageDetailLines(snap, snap.entries[entryCursor], rightW);
            detailScroll = Math.min(detailScroll, Math.max(0, ins.length - bodyRows));
            for (let r = 0; r < bodyRows; r++) {
              out.push(`${fg("border", "│")} ${visL[r] ?? " ".repeat(leftW)} ${fg("border", "│")} ${padLeftCell(ins[detailScroll + r] ?? "", rightW)} ${fg("border", "│")}`);
            }
          } else {
            const topRows = 8, botRows = bodyRows - topRows - 1;
            const start = Math.max(0, Math.min(Math.max(0, flatLeft.length - topRows), selEnd - topRows + 2));
            const visL = flatLeft.length ? flatLeft.slice(start, start + topRows) : [fg("muted", padLeftCell("  (暂无对话记录)", inner))];
            const ins = buildEntryStageDetailLines(snap, snap.entries[entryCursor], inner);
            detailScroll = Math.min(detailScroll, Math.max(0, ins.length - botRows));
            for (let r = 0; r < topRows; r++) out.push(boxRow(visL[r] ?? " ".repeat(inner)));
            out.push(fg("border", `├─${"─".repeat(inner)}─┤`));
            for (let r = 0; r < botRows; r++) out.push(boxRow(padLeftCell(ins[detailScroll + r] ?? "", inner)));
          }
        } else {
          const allLines = detailTab === "trail"
            ? buildTechnicalDetailsLines(item, inner, theme)
            : buildTaskPreviewLines(item, inner, pending, { inDetail: true, multiProject });
          detailScroll = Math.min(detailScroll, Math.max(0, allLines.length - bodyRows));
          for (let r = 0; r < bodyRows; r++) out.push(boxRow(padLeftCell(allLines[detailScroll + r] ?? "", inner)));
        }

        const defaultFoot = inner >= 72
          ? "1/2/3 切标签 · ↑↓/PgUpDn 滚动 · Ctrl+X 安全中止 · ? 帮助 · Esc 返回 · q 关闭"
          : "1/2/3签 Ctrl+X止 ?助 Esc返 q关";
        const foot = `${statusNote ? `${statusNote} · ` : ""}${defaultFoot}`;
        return [...out, fg("border", `╰─ ${padLeftCell(foot, inner - 2)} ─╯`)];
      },
    };
  }, { overlay: true });
}

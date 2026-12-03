import path from "node:path";
import { formatStageTranscriptPreview } from "../core/transcript.ts";
import type { ObservedToolCall, RoomEntry } from "../core/types.ts";
import { aggregatePendingVerification, filterActiveRevisionEnvelopes } from "../flow/handoff-coverage.ts";
import { FlowRoomManager, type FlowRoomSnapshot, type FlowRoomStatus, type FlowRoomUiAdapter } from "../flow/state.ts";
import {
  buildDecisionTrailViewLines, buildTaskPreviewLines, compactTaskStatus, renderConcurrentWidgetSummary,
  renderGraphNodeInspectorSection, renderTaskRowLine, renderWaveOverviewBar, type FlowDetailTab, type FlowTaskEntry,
} from "./flow-graph-view.ts";
import { computeScrollWindow, decodeKittyCsiU, padLeftCell, padRightCell, parseOverlayKey, truncateDisplay, wrapPlainText } from "./kit.ts";

export { FlowRoomManager, padLeftCell, padRightCell, truncateDisplay, wrapPlainText, type FlowRoomSnapshot, type FlowRoomStatus, type FlowRoomUiAdapter };
export type MonitorInputEvent = {
  kind: "escape" | "next_project" | "prev_project" | "up" | "down" | "scroll_up" | "scroll_down"
    | "cancel_flow" | "enter" | "search" | "tab_1" | "tab_2" | "tab_3" | "confirm_yes" | "confirm_no";
};
export interface FlowMonitorTarget {
  cwd: string; room: FlowRoomManager; getSnapshot?: () => FlowRoomSnapshot;
  listSnapshots?: () => FlowRoomSnapshot[];
  cancelFlowById?: (flowId: string, guard?: { expectedStatus?: string; expectedUpdatedAt?: string | null }) => { cancelled: boolean; reason?: string };
}
export interface FlowRoomOverlayDeps { ctx: any; room?: FlowRoomManager; targets?: readonly FlowMonitorTarget[]; getTargets?: () => readonly FlowMonitorTarget[] }

const targetSnap = (t?: FlowMonitorTarget): FlowRoomSnapshot =>
  t ? (t.getSnapshot ? t.getSnapshot() : t.room.getSnapshot()) : { flowId: null, goal: "", roleChain: [], status: "idle", startedAt: null, endedAt: null, activeStageId: null, entries: [], stages: [] };
const toneColor = (t: RoomEntry["tone"]): string => t === "success" ? "success" : t === "warning" ? "warning" : t === "error" ? "error" : "accent";
export const flowStatusIcon = (status: string): string =>
  status === "running" ? "●" : status === "waiting_input" ? "?" : status === "completed" ? "✓"
    : (status === "interrupted" || status === "cancelled") ? "⏸"
    : ["blocked", "rejected_max_rounds", "stagnated", "violation", "aborted_by_supervisor", "failed"].includes(status) ? "!" : "○";

function snapshotPendingItems(snap: Pick<FlowRoomSnapshot, "status" | "stages" | "inheritedVerificationChecks" | "reusedHandoffIds" | "cwd">): string[] {
  if (snap.status !== "completed" || snap.stages.at(-1)?.envelope?.verdict === "rejected") return [];
  const envs = snap.stages.map((st) => st.envelope).filter((e): e is NonNullable<typeof e> => Boolean(e));
  return aggregatePendingVerification(filterActiveRevisionEnvelopes(envs, undefined, snap.reusedHandoffIds?.length ? new Set(snap.reusedHandoffIds) : undefined), { inheritedChecks: snap.inheritedVerificationChecks, ...(snap.cwd ? { cwd: snap.cwd } : {}) }).pending;
}

const snapshotStatusBadge = (snap: Pick<FlowRoomSnapshot, "status" | "stages" | "inheritedVerificationChecks" | "reusedHandoffIds" | "cwd" | "remoteOwnerPid">): { text: string; color: string } =>
  compactTaskStatus(snap, snapshotPendingItems(snap).length);

const shortProjectLabel = (cwd?: string): string => (cwd ? path.basename(cwd) || cwd : "workspace");

export function renderChatBubbleLines(
  entry: RoomEntry, width: number, options?: { selected?: boolean; maxBodyLines?: number; theme?: any },
): string[] {
  const w = Math.max(20, width), sel = options?.selected === true, maxBody = options?.maxBodyLines ?? 3;
  const fg = (c: string, s: string): string => (typeof options?.theme?.fg === "function" ? options.theme.fg(c, s) : s);
  if (entry.side === "right") {
    const head = `${sel ? "◂ " : ""}${entry.badge ? `[${entry.badge}] ` : ""}◀ ${entry.speaker || "你"}`;
    const body = wrapPlainText(entry.text, Math.max(10, Math.floor(w * 0.76) - 2), maxBody);
    return [
      fg(sel ? "accent" : "success", padRightCell(head, w)),
      ...body.map((l) => sel ? fg("accent", `${padRightCell(l, w - 2)} │`) : `${padRightCell(l, w - 2)} ${fg("border", "│")}`),
    ];
  }
  const target = entry.target ? ` → @${entry.target === "user" ? "你" : entry.target}` : "";
  const head = `${sel ? "▸ " : "  "}▶ [${entry.speaker}${target}]${entry.badge ? ` ${entry.badge}` : ""}`;
  const body = wrapPlainText(entry.text, Math.max(10, Math.floor(w * 0.84) - 4), maxBody);
  return [
    fg(sel ? "accent" : toneColor(entry.tone), padLeftCell(head, w)),
    ...body.map((l) => { const row = padLeftCell(`  │ ${l}`, w); return sel ? fg("accent", row) : row; }),
  ];
}

export function renderMultiProjectWidgetLines(targets: readonly FlowMonitorTarget[], width: number, theme?: any): string[] {
  const active = targets.filter((t) => { const st = targetSnap(t).status; return st === "running" || st === "waiting_input"; });
  if (active.length === 0) return [];
  const inner = Math.max(28, width - 4), fg = (c: string, s: string): string => (typeof theme?.fg === "function" ? theme.fg(c, s) : s);
  const lines = [fg("border", `╭─ ${padLeftCell(`⇄ 后台专员动态 (${active.length} 个项目活跃 · /flow 打开监控窗)`, inner - 2)} ─╮`)];
  for (const item of active.slice(0, 4)) {
    const snap = targetSnap(item), curStage = snap.stages.find((s) => s.stageId === snap.activeStageId) ?? snap.stages.at(-1);
    const graphSummary = snap.graphSnapshot && snap.graphSnapshot.preset !== "linear" ? renderConcurrentWidgetSummary(snap.graphSnapshot) : null;
    const remoteTag = snap.remoteOwnerPid ? ` [另一窗口 pid=${snap.remoteOwnerPid}]` : "";
    const detail = snap.status === "waiting_input"
      ? (graphSummary ?? `待确认: ${curStage?.envelope?.questionsForUser?.[0] ?? snap.reason ?? snap.goal}`)
      : graphSummary ?? (curStage ? `${curStage.roleId} (${curStage.modelLabel})${curStage.activeTool ? ` → ${curStage.activeTool}` : ` · 工具 ${curStage.calls.length} 次`}` : snap.goal);
    const row = `${flowStatusIcon(snap.status)} [${shortProjectLabel(item.cwd)}]${remoteTag} ${snap.roleChain.join("→")} · ${detail}`;
    lines.push(`${fg("border", "│")} ${fg(snap.status === "waiting_input" ? "warning" : "accent", padLeftCell(row, inner))} ${fg("border", "│")}`);
  }
  const foot = `${active.length > 4 ? ` (+${active.length - 4} 个项目) · ` : ""}目标: ${targetSnap(active[0]).goal}`;
  lines.push(fg("border", `╰─ ${padLeftCell(foot, inner - 2)} ─╯`));
  return lines;
}
export function renderRoomCardLines(snapshot: FlowRoomSnapshot, width: number, expanded: boolean, theme?: any): string[] {
  const inner = Math.max(28, width - 4), fg = (c: string, s: string): string => (typeof theme?.fg === "function" ? theme.fg(c, s) : s);
  const totalCalls = snapshot.stages.reduce((acc, s) => acc + s.calls.length, 0), proj = snapshot.cwd ? `[${shortProjectLabel(snapshot.cwd)}] ` : "";
  const totalCost = snapshot.stages.reduce((acc, s) => acc + (s.envelope?.observedUsage?.costUsd ?? 0), 0);
  const costTag = totalCost > 0 ? ` · $${totalCost.toFixed(4)}` : "";
  const lines = [fg("border", `╭─ ${padLeftCell(`⇄ 协作纪要 · ${proj}${snapshot.roleChain.join(" → ")} [${snapshotStatusBadge(snapshot).text}] · 工具 ${totalCalls} 次${costTag}`, inner - 2)} ─╮`)];
  if (snapshot.graphSnapshot && snapshot.graphSnapshot.waves.length > 0) lines.push(`${fg("border", "│")} ${padLeftCell(renderWaveOverviewBar(snapshot.graphSnapshot, inner, theme), inner)} ${fg("border", "│")}`);
  if (snapshot.graphSnapshot?.mergedRef) {
    const sha = snapshot.graphSnapshot.mergedCommitSha ? ` (${snapshot.graphSnapshot.mergedCommitSha.slice(0, 12)})` : "";
    lines.push(`${fg("border", "│")} ${fg("success", padLeftCell(`📦 交付引用: ${snapshot.graphSnapshot.mergedRef}${sha}`, inner))} ${fg("border", "│")}`);
  }
  const pendingItems = snapshotPendingItems(snapshot);
  if (pendingItems.length > 0) {
    lines.push(`${fg("border", "│")} ${fg("warning", padLeftCell(`⏳ 待验证项 (${pendingItems.length}):`, inner))} ${fg("border", "│")}`);
    for (const item of pendingItems) for (const row of wrapPlainText(`- ${item}`, Math.max(16, inner - 2), 3)) lines.push(`${fg("border", "│")} ${fg("warning", padLeftCell(`  ${row}`, inner))} ${fg("border", "│")}`);
  }
  for (const entry of snapshot.entries) for (const row of renderChatBubbleLines(entry, inner, { maxBodyLines: expanded ? 5 : 2, theme })) lines.push(`${fg("border", "│")} ${row} ${fg("border", "│")}`);
  if (expanded && snapshot.stages.length > 0) {
    lines.push(fg("border", `├─ ${padLeftCell("🔎 专员动作轨迹 (Ctrl+O 收起)", inner - 2)} ─┤`));
    for (const st of snapshot.stages) {
      lines.push(`${fg("border", "│")} ${fg("accent", padLeftCell(`• ${st.roleId} (${st.modelLabel}) [${st.status}] · 工具 ${st.calls.length} 次`, inner))} ${fg("border", "│")}`);
      st.calls.forEach((c: ObservedToolCall, i: number) => lines.push(`${fg("border", "│")} ${padLeftCell(`  ${i + 1}. ${c.isError ? "✕" : "✓"} ${c.summary ?? c.toolName}`, inner)} ${fg("border", "│")}`));
      if (st.envelope && st.envelope.artifacts.length > 0) lines.push(`${fg("border", "│")} ${fg("muted", padLeftCell(`  📦 ${st.envelope.artifacts.map((a) => `${a.path}#${a.sha256.slice(0, 8)} [${a.role}]`).join(", ")}`, inner))} ${fg("border", "│")}`);
      if (st.envelope?.deletedFiles?.length) lines.push(`${fg("border", "│")} ${fg("warning", padLeftCell(`  🗑 ${st.envelope.deletedFiles.join(", ")}`, inner))} ${fg("border", "│")}`);
      if (st.envelope?.questionsForUser?.length) lines.push(`${fg("border", "│")} ${fg("warning", padLeftCell(`  ❓ ${st.envelope.questionsForUser.join(" | ")}`, inner))} ${fg("border", "│")}`);
    }
  }
  lines.push(fg("border", `╰─ ${padLeftCell(expanded ? "Ctrl+O 收起工具轨迹 · /flow 打开只读监控窗" : "Ctrl+O 展开每个专员工具轨迹 · /flow 打开只读监控窗", inner - 2)} ─╯`));
  return lines;
}
export function createFlowRoomUiAdapter(pi: any, getActiveTargets?: () => readonly FlowMonitorTarget[]): FlowRoomUiAdapter {
  let widgetTui: any = null;
  const syncWidget = (fallbackRoom: FlowRoomManager | null, ctx?: any) => {
    if (!ctx?.hasUI || typeof ctx?.ui?.setWidget !== "function") return;
    const targets = getActiveTargets
      ? getActiveTargets().filter((t) => { const st = targetSnap(t).status; return st === "running" || st === "waiting_input"; })
      : (fallbackRoom && (fallbackRoom.isRunning() || fallbackRoom.getSnapshot().status === "waiting_input") ? [{ cwd: fallbackRoom.getSnapshot().cwd ?? ctx?.cwd ?? process.cwd(), room: fallbackRoom }] : []);
    if (targets.length === 0) { widgetTui = null; try { ctx.ui.setWidget("omp-enhance-flow", undefined); } catch {} return; }
    try { ctx.ui.setWidget("omp-enhance-flow", (tui: any, theme: any) => { widgetTui = tui; return { invalidate() {}, render: (width: number): string[] => renderMultiProjectWidgetLines(getActiveTargets ? getActiveTargets() : targets, width, theme) }; }, { placement: "aboveEditor" }); } catch {}
  };
  return {
    mountWidget(room, ctx) { syncWidget(room, ctx); }, clearWidget(ctx) { syncWidget(null, ctx); },
    sendSummaryCard(snap, summary, ctx) {
      if (!ctx?.hasUI || typeof pi?.sendMessage !== "function") return;
      try { pi.sendMessage({ customType: "omp-enhance-room", display: true, excludeFromContext: true, details: snap, content: `[Flow ${snap.roleChain.join(" → ")} · ${snapshotStatusBadge(snap).text}] ${summary}` }, { triggerTurn: false, ...(ctx?.isIdle?.() === false ? { deliverAs: "followUp" } : {}) }); } catch {}
    },
    requestRender() { try { widgetTui?.requestRender?.(); } catch {} },
  };
}
export function registerRoomMessageRenderer(pi: any): void {
  if (typeof pi?.registerMessageRenderer !== "function") return;
  pi.registerMessageRenderer("omp-enhance-room", (message: any, opts: any, theme: any) => ({
    invalidate() {}, render: (width: number): string[] => { const snap = message?.details as FlowRoomSnapshot | undefined; return snap && Array.isArray(snap.entries) ? renderRoomCardLines(snap, width, Boolean(opts?.expanded), theme) : [String(message?.content ?? "")]; },
  }));
}

export function parseFlowOverlayInput(data: string, kb?: any): MonitorInputEvent | null {
  if (!data || data.startsWith("\x1b[<") || /^\x1b\[[0-9;:]*:3[u~A-Z]$/.test(data)) return null;
  if (data === "\x18") return { kind: "cancel_flow" };
  if (data === "\x1b[Z") return { kind: "prev_project" };
  if (data === "\x1b[" || data === "\x1b[5~" || kb?.matches?.(data, "tui.select.pageUp")) return { kind: "scroll_up" };
  if (data === "\x1b]" || data === "\x1b[6~" || kb?.matches?.(data, "tui.select.pageDown")) return { kind: "scroll_down" };

  const kitty = decodeKittyCsiU(data);
  if (kitty) {
    const cp = kitty.codepoint, base = kitty.baseCodepoint ?? cp, mod = kitty.modifiers;
    if ((mod & 4) !== 0 && (base === 120 || base === 88)) return { kind: "cancel_flow" };
    if (cp === 57365 || ((mod & 2) !== 0 && base === 91)) return { kind: "scroll_up" };
    if (cp === 57366 || ((mod & 2) !== 0 && base === 93)) return { kind: "scroll_down" };
    if (cp === 9 && (mod & 1) !== 0) return { kind: "prev_project" };
  }

  const key = parseOverlayKey(data, kb);
  if (key === "escape" || key === "q" || key === "Q") return { kind: "escape" };
  if (key === "enter") return { kind: "enter" };
  if (key === "tab" || key === "right" || key === "]") return { kind: "next_project" };
  if (key === "left" || key === "[") return { kind: "prev_project" };
  if (key === "up") return { kind: "up" };
  if (key === "down") return { kind: "down" };
  if (data === "/") return { kind: "search" };
  if (data === "1" || data === "g" || data === "G") return { kind: "tab_1" };
  if (data === "2" || data === "t" || data === "T") return { kind: "tab_2" };
  if (data === "3" || data === "d" || data === "D") return { kind: "tab_3" };
  if (data === "y" || data === "Y") return { kind: "confirm_yes" };
  if (data === "n" || data === "N") return { kind: "confirm_no" };
  return null;
}

function buildInspectorLines(snap: FlowRoomSnapshot, selected: RoomEntry | undefined, rightW: number, cwd?: string): string[] {
  const stage = selected?.stageId ? snap.stages.find((s) => s.stageId === selected.stageId) : undefined;
  if (!stage) {
    const pendingItems = snapshotPendingItems(snap);
    const lines = [
      ...(cwd ? [`目录: ${cwd}`] : []),
      `Flow: ${snap.flowId ?? "(空闲)"}`,
      `状态: ${snapshotStatusBadge(snap).text}${snap.remoteOwnerPid ? ` (在另一窗口运行 pid=${snap.remoteOwnerPid})` : ""}`,
      ...(pendingItems.length > 0 ? [
        `待验证项 (${pendingItems.length}):`,
        ...pendingItems.flatMap((it) => wrapPlainText(`- ${it}`, Math.max(16, rightW - 2), 4)),
      ] : []),
      ...(snap.updatedAt ? [`更新时间: ${snap.updatedAt}`] : []),
      `专员链: ${snap.roleChain.length > 0 ? snap.roleChain.join(" → ") : "(无)"}`, "─".repeat(Math.min(28, rightW)),
      selected ? `发言者: ${selected.speaker} (${selected.badge ?? "消息"})` : "说明: 只读监控窗；任务派发与补充回答请在 /coord 聊天框进行",
    ];
    if (selected?.text) lines.push(...wrapPlainText(selected.text, rightW - 2, 8));
    if (snap.graphSnapshot && snap.graphSnapshot.nodes.length > 0) {
      lines.push("", ...renderGraphNodeInspectorSection(snap.graphSnapshot, rightW));
    } else if (snap.stages.length > 0) {
      lines.push("", `阶段概览 (${snap.stages.length}):`);
      snap.stages.forEach((s, i) => lines.push(` ${i + 1}. ${s.roleId} [${s.status}] · 工具 ${s.calls.length} 次`));
    }
    return lines;
  }
  const elapsedSec = Math.max(0, Math.round(((stage.endedAt ? Date.parse(stage.endedAt) : Date.now()) - Date.parse(stage.startedAt)) / 1000));
  const out: string[] = [
    `专员: ${stage.roleId} (${stage.roleName}) · R${stage.round}`,
    `模型: ${stage.modelLabel}  状态: ${stage.status}  耗时: ${elapsedSec}s`,
    ...(stage.activeTool ? [`当前动作: ⚙ ${stage.activeTool}`] : []),
    ...(stage.hostError ? wrapPlainText(`异常原因: ${stage.hostError}`, rightW - 2, 3) : []),
    "─".repeat(Math.min(28, rightW)), `动作时间线 (${stage.calls.length}):`,
  ];
  if (stage.calls.length === 0) out.push("  (尚无工具调用)");
  stage.calls.forEach((c, i) => out.push(`  ${i + 1}. ${c.isError ? "✕" : "✓"} ${c.summary ?? c.toolName}`));
  if (stage.envelope?.questionsForUser?.length) {
    out.push("", `待用户确认问题 (${stage.envelope.questionsForUser.length}):`);
    for (const q of stage.envelope.questionsForUser) out.push(...wrapPlainText(`  ❓ ${q}`, rightW - 2, 3));
  }
  if (stage.envelope && stage.envelope.artifacts.length > 0) {
    out.push("", `产物快照 (${stage.envelope.artifacts.length}):`);
    for (const a of stage.envelope.artifacts) out.push(`  📦 ${a.path} [${a.role}] (${a.sha256.slice(0, 8)})`);
  }
  if (stage.envelope?.deletedFiles?.length) {
    out.push("", `已删除文件 (${stage.envelope.deletedFiles.length}):`);
    for (const d of stage.envelope.deletedFiles) out.push(`  🗑 ${d}`);
  }
  if (stage.notes.length > 0) {
    out.push("", "留言与督导:");
    for (const n of stage.notes) out.push(...wrapPlainText(`  • ${n}`, rightW - 2, 2));
  }
  const conclusion = stage.envelope?.feedbackForUpstream ?? stage.envelope?.summary ?? stage.assistantText;
  if (conclusion) out.push("", "交付结论:", ...wrapPlainText(conclusion, rightW - 2, 8));
  const transcriptPath = stage.transcriptPath ?? stage.envelope?.transcriptPath;
  if (transcriptPath) {
    out.push("", `对话日志: ${transcriptPath}`);
    if (cwd) {
      const preview = formatStageTranscriptPreview(cwd, transcriptPath, 8);
      for (const line of preview.slice(1, 6)) {
        out.push(...wrapPlainText(`  ${line}`, rightW - 2, 2));
      }
    }
  }
  if (snap.graphSnapshot && snap.graphSnapshot.nodes.length > 0) {
    out.push("", ...renderGraphNodeInspectorSection(snap.graphSnapshot, rightW));
  }
  return out;
}

function collectTaskItems(targets: readonly FlowMonitorTarget[], scope: "current" | "all", query: string): { items: FlowTaskEntry[]; otherCount: number } {
  const q = query.trim().toLowerCase(), active = scope === "current" ? targets.slice(0, 1) : targets;
  const toEntries = (list: readonly FlowMonitorTarget[], base: number): FlowTaskEntry[] => {
    const out: FlowTaskEntry[] = [], seen = new Set<string>();
    list.forEach((t, idx) => {
      for (const s of t.listSnapshots ? t.listSnapshots() : [targetSnap(t)]) {
        if (!s.flowId && s.status === "idle" && s.entries.length === 0 && s.stages.length === 0) continue;
        const key = `${t.cwd}::${s.flowId ?? `live-${base + idx}`}`, projectLabel = shortProjectLabel(t.cwd);
        if (seen.has(key) || (q && !`${s.goal} ${s.flowId ?? ""} ${projectLabel} ${t.cwd} ${s.status} ${s.roleChain.join(" ")}`.toLowerCase().includes(q))) continue;
        seen.add(key);
        out.push({ key, kind: "task", cwd: t.cwd, projectLabel, isCurrentProject: base + idx === 0, snap: s, targetIdx: base + idx });
      }
    });
    return out;
  };
  const items = toEntries(active, 0), otherCount = scope === "current" && targets.length > 1 ? toEntries(targets.slice(1), 1).length : 0;
  const curCwd = targets[0]?.cwd ?? process.cwd();
  items.push({ key: "__new_goal__", kind: "new_goal", cwd: curCwd, projectLabel: shortProjectLabel(curCwd), isCurrentProject: true });
  return { items, otherCount };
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
    let searchMode = false, searchQuery = "", selectedKey: string | null = null, detailScroll = 0, entryCursor = 0, statusNote = "";
    let pendingCancel: { key: string; cwd: string; flowId: string; goal: string; status: string; updatedAt: string | null; remoteOwnerPid: number | null } | null = null;
    const unsubs = new Map<FlowRoomManager, () => void>();
    const syncSubs = () => { for (const t of resolveTargets()) if (!unsubs.has(t.room)) unsubs.set(t.room, t.room.subscribe(() => tui?.requestRender?.())); };
    syncSubs();
    const timer = setInterval(() => { syncSubs(); if (resolveTargets().some((t) => targetSnap(t).status === "running")) tui?.requestRender?.(); }, 400);
    const cleanup = () => { clearInterval(timer); for (const u of unsubs.values()) u(); unsubs.clear(); };
    const resolveSelection = (targets: readonly FlowMonitorTarget[]) => {
      const { items, otherCount } = collectTaskItems(targets, scope, searchQuery);
      const rawIdx = selectedKey ? items.findIndex((it) => it.key === selectedKey) : 0, idx = rawIdx >= 0 ? rawIdx : 0;
      selectedKey = items[idx]?.key ?? "__new_goal__";
      return { items, idx, selected: items[idx], otherCount };
    };
    const rr = () => tui?.requestRender?.();

    return {
      get focused() { return focused; }, set focused(v: boolean) { focused = v; },
      capturesInput() { return true; }, invalidate() {}, dispose() { cleanup(); },
      handleInput(data: string) {
        const targets = resolveTargets();
        if (searchMode) {
          const pk = parseOverlayKey(data, kb);
          if (data === "\x1b" || pk === "escape") { searchMode = false; searchQuery = ""; return rr(); }
          if (pk === "enter") { searchMode = false; return rr(); }
          if (data === "\x7f" || data === "\b" || pk === "backspace") { searchQuery = searchQuery.slice(0, -1); return rr(); }
          if (data.length === 1 && data >= " " && data !== "\x7f") { searchQuery += data; rr(); }
          return;
        }
        const ev = parseFlowOverlayInput(data, kb);
        if (!ev) return;
        if (mode === "detail" && pendingCancel) {
          if (ev.kind === "confirm_no" || ev.kind === "escape") { pendingCancel = null; statusNote = "已取消中止操作"; return rr(); }
          if (ev.kind === "confirm_yes" || ev.kind === "enter") {
            const bound = pendingCancel; pendingCancel = null;
            const tgt = targets.find((t) => t.cwd === bound.cwd);
            const liveSnap = tgt ? ([...(tgt.listSnapshots?.() ?? []), targetSnap(tgt)].find((s) => s.flowId === bound.flowId) ?? null) : null;
            if (!tgt || !liveSnap) { statusNote = `⚠ 目标任务 ${bound.flowId} 已不存在，已中止取消操作，请刷新确认`; return rr(); }
            if (liveSnap.remoteOwnerPid || bound.remoteOwnerPid) { statusNote = `⚠ 由另一窗口 (pid=${liveSnap.remoteOwnerPid ?? bound.remoteOwnerPid}) 持有，无法从本窗口直接取消`; return rr(); }
            if (liveSnap.status !== bound.status || (liveSnap.updatedAt ?? null) !== bound.updatedAt || !["running", "waiting_input", "interrupted"].includes(liveSnap.status)) {
              statusNote = `⚠ 目标任务 ${bound.flowId} 状态已变化（当前: ${liveSnap.status}），已中止取消操作，请刷新确认`; return rr();
            }
            if (tgt.room.hasActiveLeaseOwnership() && tgt.room.getSnapshot().flowId === bound.flowId) {
              void tgt.room.cancelActiveFlow(deps.ctx).then((ok) => { statusNote = ok ? "⏹ 已发送中止指令" : "当前任务未在运行"; rr(); }, (e) => { statusNote = `✕ ${e instanceof Error ? e.message : String(e)}`; rr(); });
            } else if (tgt.cancelFlowById) {
              const res = tgt.cancelFlowById(bound.flowId, { expectedStatus: bound.status, expectedUpdatedAt: bound.updatedAt });
              statusNote = res.cancelled ? "⏹ 已取消该任务" : (res.reason ?? "无法取消该任务");
            } else statusNote = "当前任务无法取消";
            rr();
          }
          return;
        }
        const { items, idx, selected } = resolveSelection(targets);
        if (mode === "list") {
          if (ev.kind === "escape") { if (searchQuery && data !== "q" && data !== "Q") { searchQuery = ""; return rr(); } cleanup(); return done(undefined); }
          if (ev.kind === "search") { searchMode = true; statusNote = ""; return rr(); }
          if (ev.kind === "next_project" || ev.kind === "prev_project") { scope = scope === "current" ? "all" : "current"; if (selectedKey === "__new_goal__") selectedKey = null; statusNote = ""; return rr(); }
          if (ev.kind === "up" || ev.kind === "down") { selectedKey = items[ev.kind === "up" ? Math.max(0, idx - 1) : Math.min(items.length - 1, idx + 1)]?.key ?? selectedKey; statusNote = ""; return rr(); }
          if (ev.kind === "enter") {
            if (!selected || selected.kind === "new_goal") { cleanup(); deps.ctx?.ui?.notify?.("已返回聊天框 — 直接输入你的目标即可（未开启总秘书可先发送 /coord）", "info"); return done(undefined); }
            mode = "detail"; detailTab = "overview"; detailScroll = 0; pendingCancel = null; statusNote = ""; entryCursor = Math.max(0, (selected.snap?.entries.length ?? 1) - 1); return rr();
          }
          if (ev.kind === "cancel_flow") { statusNote = "安全保护: 请先按 Enter 进入任务详情后再中止"; rr(); }
          return;
        }
        if (ev.kind === "escape") { if (data === "q" || data === "Q") { cleanup(); return done(undefined); } mode = "list"; detailScroll = 0; pendingCancel = null; statusNote = ""; return rr(); }
        const tabOrder: FlowDetailTab[] = ["overview", "timeline", "trail"];
        if (ev.kind === "tab_1" || ev.kind === "tab_2" || ev.kind === "tab_3") { detailTab = tabOrder[ev.kind === "tab_1" ? 0 : ev.kind === "tab_2" ? 1 : 2]!; detailScroll = 0; return rr(); }
        if (ev.kind === "next_project" || ev.kind === "prev_project") { detailTab = tabOrder[(tabOrder.indexOf(detailTab) + (ev.kind === "next_project" ? 1 : 2)) % 3]!; detailScroll = 0; return rr(); }
        const snap = selected?.snap;
        if (ev.kind === "up" || ev.kind === "down") {
          if (detailTab === "timeline" && snap) { entryCursor = ev.kind === "up" ? Math.max(0, entryCursor - 1) : Math.min(Math.max(0, snap.entries.length - 1), entryCursor + 1); detailScroll = 0; }
          else detailScroll = Math.max(0, detailScroll + (ev.kind === "up" ? -1 : 1));
          return rr();
        }
        if (ev.kind === "scroll_up" || ev.kind === "scroll_down") { detailScroll = Math.max(0, detailScroll + (ev.kind === "scroll_up" ? -4 : 4)); return rr(); }
        if (ev.kind === "cancel_flow" && snap && selected?.kind === "task") {
          if (snap.remoteOwnerPid) statusNote = `⚠ 由另一窗口 (pid=${snap.remoteOwnerPid}) 持有，无法从本窗口直接取消`;
          else if (!snap.flowId || !["running", "waiting_input", "interrupted"].includes(snap.status)) statusNote = `任务已处于 ${snap.status}，无需中止`;
          else { pendingCancel = { key: selected.key, cwd: selected.cwd, flowId: snap.flowId, goal: snap.goal, status: snap.status, updatedAt: snap.updatedAt ?? null, remoteOwnerPid: snap.remoteOwnerPid ?? null }; statusNote = ""; }
          rr();
        }
      },
      render(width: number): string[] {
        const targets = resolveTargets(), inner = Math.max(24, width - 4), bodyRows = 14, wide = width >= 88;
        const { items, idx, selected, otherCount } = resolveSelection(targets);
        if (mode === "detail" && !pendingCancel && (!selected || selected.kind !== "task" || !selected.snap)) mode = "list";
        const boxRow = (txt: string) => `${fg("border", "│")} ${txt} ${fg("border", "│")}`;
        if (mode === "list") {
          const scopeLabel = scope === "current" ? `当前项目 (${shortProjectLabel(targets[0]?.cwd ?? deps.ctx?.cwd)}) ▾` : `所有项目 (${targets.length}) ▾`;
          const out = [fg("border", `╭─ ${padLeftCell(`⇄ Flow 任务面板 · ${scopeLabel}`, inner - 2)} ─╮`)];
          if (searchMode || searchQuery) out.push(boxRow(fg("accent", padLeftCell(`🔍 搜索: ${searchQuery}${searchMode ? "▏" : ""}`, inner))));
          const win = computeScrollWindow(items.length, idx, bodyRows), leftW = wide ? Math.max(26, Math.floor(inner * 0.44)) : inner, rightW = wide ? inner - leftW - 3 : 0;
          const leftLines: string[] = [];
          if (items.length === 1 && items[0]?.kind === "new_goal") {
            leftLines.push(fg("muted", padLeftCell(searchQuery ? "  (无匹配任务；Esc 清除搜索)" : "  当前项目暂无协作任务", leftW)));
            if (otherCount > 0) leftLines.push(fg("accent", padLeftCell(`  Tab 查看所有项目 (${otherCount} 个任务)`, leftW)));
          }
          for (let i = win.start; i < win.end && leftLines.length < bodyRows; i++) leftLines.push(renderTaskRowLine(items[i]!, i === idx, scope === "all", leftW, items[i]!.snap ? snapshotPendingItems(items[i]!.snap!).length : 0, fg));
          const rightLines = wide ? buildTaskPreviewLines(selected, rightW, selected?.snap ? snapshotPendingItems(selected.snap) : []) : [];
          for (let r = 0; r < bodyRows; r++) out.push(wide ? `${fg("border", "│")} ${leftLines[r] ?? " ".repeat(leftW)} ${fg("border", "│")} ${padLeftCell(rightLines[r] ?? "", rightW)} ${fg("border", "│")}` : boxRow(leftLines[r] ?? " ".repeat(leftW)));
          const foot = `${statusNote ? `${statusNote} · ` : ""}${inner >= 68 ? "↑↓ 选择 · Enter 详情 · Tab 切换范围 · / 搜索 · Esc/q 关闭" : "↑↓选 Enter详情 Tab范围 /搜 Esc退"}`;
          return [...out, fg("border", `╰─ ${padLeftCell(foot, inner - 2)} ─╯`)];
        }
        if (pendingCancel) {
          const out = [fg("border", `╭─ ${padLeftCell(`← 返回(Esc) · [${shortProjectLabel(pendingCancel.cwd)}] ${pendingCancel.goal || pendingCancel.flowId}`, inner - 2)} ─╮`), fg("border", `├─${"─".repeat(inner)}─┤`)];
          const cf = [fg("warning", padLeftCell("⚠ 确认安全中止以下任务？", inner)), padLeftCell(`  项目: ${pendingCancel.cwd}`, inner), padLeftCell(`  Flow: ${pendingCancel.flowId}`, inner), ...wrapPlainText(`  目标: ${pendingCancel.goal}`, inner, 3).map((l) => padLeftCell(l, inner)), "", fg("accent", padLeftCell("  按 y / Enter 确认中止 · 按 n / Esc 取消操作", inner))];
          for (let r = 0; r < bodyRows; r++) out.push(boxRow(cf[r] ?? " ".repeat(inner)));
          return [...out, fg("border", `╰─ ${padLeftCell("按 y/Enter 确认中止目标任务 · n/Esc 取消", inner - 2)} ─╯`)];
        }
        const item = selected!, snap = item.snap!, pending = snapshotPendingItems(snap), st = compactTaskStatus(snap, pending.length);
        const out = [fg("border", `╭─ ${padLeftCell(`← 返回(Esc) · [${item.projectLabel}] ${snap.goal || snap.flowId || "任务详情"}`, inner - 2)} ─╮`)];
        const tabs = ([["overview", "1 概览"], ["timeline", `2 执行记录(${snap.entries.length})`], ["trail", "3 决策轨迹"]] as const).map(([k, lbl]) => (detailTab === k ? fg("accent", `[${lbl}]`) : fg("muted", ` ${lbl} `))).join(" ");
        out.push(boxRow(padLeftCell(`${tabs}  ${fg(st.color, st.text)}`, inner)));
        if (snap.graphSnapshot?.waves.length) out.push(boxRow(padLeftCell(renderWaveOverviewBar(snap.graphSnapshot, inner, theme), inner)));
        out.push(fg("border", `├─${"─".repeat(inner)}─┤`));
        if (detailTab === "timeline") {
          if (entryCursor >= snap.entries.length) entryCursor = Math.max(0, snap.entries.length - 1);
          const leftW = wide ? Math.max(24, Math.floor(inner * 0.48)) : inner, rightW = wide ? inner - leftW - 3 : 0, flatLeft: string[] = [];
          let selEnd = 0;
          snap.entries.forEach((e, i) => { for (const l of renderChatBubbleLines(e, leftW, { selected: i === entryCursor, maxBodyLines: 3, theme })) flatLeft.push(l); if (i === entryCursor) selEnd = flatLeft.length; });
          const visL = flatLeft.length ? flatLeft.slice(Math.max(0, Math.min(flatLeft.length - bodyRows, selEnd - bodyRows + 2)), Math.max(0, Math.min(flatLeft.length - bodyRows, selEnd - bodyRows + 2)) + bodyRows) : [fg("muted", padLeftCell("  (暂无执行记录)", leftW))];
          const ins = wide ? buildInspectorLines(snap, snap.entries[entryCursor], rightW, item.cwd) : [];
          detailScroll = Math.min(detailScroll, Math.max(0, ins.length - bodyRows));
          for (let r = 0; r < bodyRows; r++) out.push(wide ? `${fg("border", "│")} ${visL[r] ?? " ".repeat(leftW)} ${fg("border", "│")} ${padLeftCell(ins[detailScroll + r] ?? "", rightW)} ${fg("border", "│")}` : boxRow(visL[r] ?? " ".repeat(leftW)));
        } else {
          const allLines = detailTab === "trail" ? buildDecisionTrailViewLines(item.cwd, snap.flowId, inner) : [...buildTaskPreviewLines(item, inner, pending), "", ...buildInspectorLines(snap, undefined, inner, item.cwd)];
          detailScroll = Math.min(detailScroll, Math.max(0, allLines.length - bodyRows));
          for (let r = 0; r < bodyRows; r++) out.push(boxRow(padLeftCell(allLines[detailScroll + r] ?? "", inner)));
        }
        const foot = `${statusNote ? `${statusNote} · ` : ""}${inner >= 68 ? "1/2/3 切标签 · ↑↓/PgUpDn 滚动 · Ctrl+X 安全中止 · Esc 返回 · q 关闭" : "1/2/3标签 Ctrl+X中止 Esc返 q退"}`;
        return [...out, fg("border", `╰─ ${padLeftCell(foot, inner - 2)} ─╯`)];
      },
    };
  }, { overlay: true });
}

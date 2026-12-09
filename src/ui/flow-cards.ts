import path from "node:path";
import { recordDiagnostic, runWithDiagnostic } from "../core/diagnostics.ts";
import type { ObservedToolCall, RoomEntry } from "../core/types.ts";
import type { auditDecisionTrail } from "../flow/decision-trail.ts";
import { snapshotPendingItems } from "../flow/state-helpers.ts";
export { snapshotPendingItems };
import type { FlowRoomManager, FlowRoomSnapshot, FlowRoomUiAdapter } from "../flow/state.ts";
import {
  countExecutedToolCalls, createUiPen, describeToolCallPlain, formatDurationChinese, formatLocalClock,
  formatLocalDateTime, formatToolCallCountLabel, friendlyRoleLabel, resolveSpecialistBadge,
} from "./flow-formatters.ts";
import {
  compactTaskStatus, renderConcurrentWidgetSummary, renderGraphNodeInspectorSection,
  renderWaveOverviewBar, type FlowTaskEntry,
} from "./flow-graph-view.ts";
export { flowHelp as buildFlowHelpLines } from "./overlay-hints.ts";
import { padLeftCell, padRightCell, wrapPlainText } from "./kit.ts";

export interface FlowMonitorTarget {
  cwd: string;
  room: FlowRoomManager;
  getSnapshot?: () => FlowRoomSnapshot;
  listSnapshots?: () => FlowRoomSnapshot[];
  audit?: (flowId: string) => ReturnType<typeof auditDecisionTrail>;
  pauseActive?: (ctx: unknown, flowId: string) => Promise<{ paused: boolean; reason?: string }>;
  resumeFlow?: (ctx: unknown, flowId: string, expectedVersion?: number) => Promise<{ resumed: boolean; message?: string }>;
  cancelActive?: (ctx: unknown, flowId: string, activeRun: AbortSignal) => Promise<boolean>;
  cancelFlowById?: (
    flowId: string,
    guard: { expectedStatus: string; expectedUpdatedAt: string | null; expectedStateVersion: number },
  ) => { cancelled: boolean; reason?: string };
}

export const targetSnap = (t?: FlowMonitorTarget): FlowRoomSnapshot =>
  t
    ? (t.getSnapshot ? t.getSnapshot() : t.room.getSnapshot())
    : { flowId: null, goal: "", roleChain: [], status: "idle", startedAt: null, endedAt: null, activeStageId: null, entries: [], stages: [] };

const toneColor = (t: RoomEntry["tone"]): string =>
  t === "success" ? "success" : t === "warning" ? "warning" : t === "error" ? "error" : "accent";

export const flowStatusIcon = (status: string): string =>
  status === "running" ? "●" : status === "waiting_input" ? "?" : status === "completed" ? "✓"
    : (status === "interrupted" || status === "cancelled") ? "⏸"
    : ["blocked", "rejected_max_rounds", "stagnated", "violation", "aborted_by_supervisor", "failed"].includes(status) ? "!" : "○";

export const snapshotStatusBadge = (
  snap: Pick<FlowRoomSnapshot, "status" | "stages" | "inheritedVerificationChecks" | "reusedHandoffIds" | "graphSnapshot" | "cwd" | "remoteOwnerPid">,
): { text: string; color: string } => compactTaskStatus(snap, snapshotPendingItems(snap).length);

export const shortProjectLabel = (cwd?: string): string => (cwd ? path.basename(cwd) || cwd : "workspace");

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
      ...body.map((l) => (sel ? fg("accent", `${padRightCell(l, w - 2)} │`) : `${padRightCell(l, w - 2)} ${fg("border", "│")}`)),
    ];
  }
  const targetLabel = entry.target === "user" ? "你" : entry.target === "coordinator" ? "总秘书" : entry.target;
  const target = entry.target ? ` → @${targetLabel}` : "";
  const head = `${sel ? "▸ " : "  "}▶ [${entry.speaker}${target}]${entry.badge ? ` ${entry.badge}` : ""}`;
  const body = wrapPlainText(entry.text, Math.max(10, Math.floor(w * 0.84) - 4), maxBody);
  return [
    fg(sel ? "accent" : toneColor(entry.tone), padLeftCell(head, w)),
    ...body.map((l) => { const row = padLeftCell(`  │ ${l}`, w); return sel ? fg("accent", row) : row; }),
  ];
}

export function renderMultiProjectWidgetLines(targets: readonly FlowMonitorTarget[], width: number, theme?: any): string[] {
  const active = targets
    .map((item) => ({ item, snap: targetSnap(item) }))
    .filter(({ snap }) => snap.status === "running" || snap.status === "waiting_input");
  if (active.length === 0) return [];
  const inner = Math.max(28, width - 4), fg = (c: string, s: string): string => (typeof theme?.fg === "function" ? theme.fg(c, s) : s);
  const lines = [fg("border", `╭─ ${padLeftCell(`⇄ 后台专员动态 (${active.length} 个项目活跃 · /flow 打开监控窗)`, inner - 2)} ─╮`)];
  for (const { item, snap } of active.slice(0, 4)) {
    const curStage = snap.stages.find((s) => s.stageId === snap.activeStageId) ?? snap.stages.at(-1);
    const graphSummary = snap.graphSnapshot && snap.graphSnapshot.preset !== "linear" ? renderConcurrentWidgetSummary(snap.graphSnapshot) : null;
    const remoteTag = snap.remoteOwnerPid ? ` [另一窗口 pid=${snap.remoteOwnerPid}]` : "";
    const dur = formatDurationChinese(snap.startedAt, snap.endedAt);
    const durSuffix = dur && !curStage?.activeTool ? ` · ${dur}` : "";
    const detail = snap.status === "waiting_input"
      ? (graphSummary ?? `待拍板: ${curStage?.envelope?.questionsForUser?.[0] ?? snap.reason ?? snap.goal}`)
      : graphSummary ?? (curStage ? `${curStage.roleId} (${curStage.modelLabel})${curStage.activeTool ? ` → ${curStage.activeTool}` : ` · ${curStage.calls.length} 步`}` : snap.goal);
    const row = `${flowStatusIcon(snap.status)} [${shortProjectLabel(item.cwd)}]${remoteTag} ${snap.roleChain.join("→")} · ${detail}${durSuffix}`;
    lines.push(`${fg("border", "│")} ${fg(snap.status === "waiting_input" ? "warning" : "accent", padLeftCell(row, inner))} ${fg("border", "│")}`);
  }
  const foot = `${active.length > 4 ? ` (+${active.length - 4} 个项目) · ` : ""}目标: ${active[0]!.snap.goal}`;
  lines.push(fg("border", `╰─ ${padLeftCell(foot, inner - 2)} ─╯`));
  return lines;
}

export function renderRoomCardLines(snapshot: FlowRoomSnapshot, width: number, expanded: boolean, theme?: any, expandKey = ""): string[] {
  const inner = Math.max(28, width - 4), fg = (c: string, s: string): string => (typeof theme?.fg === "function" ? theme.fg(c, s) : s);
  const totalCalls = snapshot.stages.reduce((acc, s) => acc + countExecutedToolCalls(s.calls).executed, 0), proj = snapshot.cwd ? `[${shortProjectLabel(snapshot.cwd)}] ` : "";
  const totalCost = snapshot.stages.reduce((acc, s) => acc + (s.envelope?.observedUsage?.costUsd ?? 0), 0);
  const costTag = totalCost > 0 ? ` · $${totalCost.toFixed(4)}` : "";
  const pendingItems = snapshotPendingItems(snapshot);
  const title = `⇄ 协作纪要 · ${proj}${snapshot.roleChain.join(" → ")} [${compactTaskStatus(snapshot, pendingItems.length).text}] · 工具 ${totalCalls} 次${costTag}`;
  const lines = [fg("border", `╭─ ${padLeftCell(title, inner - 2)} ─╮`)];
  if (snapshot.graphSnapshot && snapshot.graphSnapshot.waves.length > 0) {
    lines.push(`${fg("border", "│")} ${padLeftCell(renderWaveOverviewBar(snapshot.graphSnapshot, inner, theme), inner)} ${fg("border", "│")}`);
  }
  if (snapshot.graphSnapshot?.mergedRef) {
    const sha = snapshot.graphSnapshot.mergedCommitSha ? ` (${snapshot.graphSnapshot.mergedCommitSha.slice(0, 12)})` : "";
    lines.push(`${fg("border", "│")} ${fg("success", padLeftCell(`📦 交付引用: ${snapshot.graphSnapshot.mergedRef}${sha}`, inner))} ${fg("border", "│")}`);
  }
  if (pendingItems.length > 0) {
    lines.push(`${fg("border", "│")} ${fg("warning", padLeftCell(`⏳ 待验证项 (${pendingItems.length}):`, inner))} ${fg("border", "│")}`);
    for (const item of pendingItems) {
      for (const row of wrapPlainText(`- ${item}`, Math.max(16, inner - 2), 3)) {
        lines.push(`${fg("border", "│")} ${fg("warning", padLeftCell(`  ${row}`, inner))} ${fg("border", "│")}`);
      }
    }
  }
  for (const entry of snapshot.entries) {
    for (const row of renderChatBubbleLines(entry, inner, { maxBodyLines: expanded ? 5 : 2, theme })) {
      lines.push(`${fg("border", "│")} ${row} ${fg("border", "│")}`);
    }
  }
  if (expanded && snapshot.stages.length > 0) {
    const heading = expandKey ? `🔎 专员动作轨迹 (${expandKey} 收起)` : "🔎 专员动作轨迹";
    lines.push(fg("border", `├─ ${padLeftCell(heading, inner - 2)} ─┤`));
    for (const st of snapshot.stages) {
      lines.push(`${fg("border", "│")} ${fg("accent", padLeftCell(`• ${st.roleId} (${st.modelLabel}) [${st.status}] · 工具 ${formatToolCallCountLabel(st.calls)}`, inner))} ${fg("border", "│")}`);
      st.calls.forEach((c: ObservedToolCall, i: number) => {
        const mark = c.executionOutcome === "not_executed" ? "⊘ 未执行(截断)" : c.isError ? "✕" : "✓";
        for (const row of wrapPlainText(`  ${i + 1}. ${mark} ${c.summary ?? c.toolName}`, inner, 4)) {
          lines.push(`${fg("border", "│")} ${padLeftCell(row, inner)} ${fg("border", "│")}`);
        }
      });
      if (st.envelope && st.envelope.artifacts.length > 0) {
        const arts = st.envelope.artifacts.map((a) => `${a.path}#${a.sha256.slice(0, 8)} [${a.role}]`).join(", ");
        for (const row of wrapPlainText(`  📦 ${arts}`, inner, 4)) {
          lines.push(`${fg("border", "│")} ${fg("muted", padLeftCell(row, inner))} ${fg("border", "│")}`);
        }
      }
      if (st.envelope?.deletedFiles?.length) {
        for (const row of wrapPlainText(`  🗑 ${st.envelope.deletedFiles.join(", ")}`, inner, 4)) {
          lines.push(`${fg("border", "│")} ${fg("warning", padLeftCell(row, inner))} ${fg("border", "│")}`);
        }
      }
      if (st.envelope?.questionsForUser?.length) {
        for (const row of wrapPlainText(`  ❓ ${st.envelope.questionsForUser.join(" | ")}`, inner, 6)) {
          lines.push(`${fg("border", "│")} ${fg("warning", padLeftCell(row, inner))} ${fg("border", "│")}`);
        }
      }
    }
  }
  const toggle = expandKey ? expandKey + (expanded ? " 收起工具轨迹 · " : " 展开每个专员工具轨迹 · ") : "";
  const foot = toggle + "/flow 打开只读监控窗";
  lines.push(fg("border", `╰─ ${padLeftCell(foot, inner - 2)} ─╯`));
  return lines;
}

export function createFlowRoomUiAdapter(
  pi: any,
  getActiveTargets?: () => readonly FlowMonitorTarget[],
  opts?: { shouldSendSummaryCard?: (ctx?: any) => boolean },
): FlowRoomUiAdapter {
  let widgetTui: any = null;
  const syncWidget = (fallbackRoom: FlowRoomManager | null, ctx?: any) => {
    if (!ctx?.hasUI || typeof ctx?.ui?.setWidget !== "function") return;
    const targets = getActiveTargets
      ? getActiveTargets().filter((t) => { const st = targetSnap(t).status; return st === "running" || st === "waiting_input"; })
      : (fallbackRoom && (fallbackRoom.isRunning() || fallbackRoom.getSnapshot().status === "waiting_input")
        ? [{ cwd: fallbackRoom.getSnapshot().cwd ?? ctx?.cwd ?? process.cwd(), room: fallbackRoom }]
        : []);
    if (targets.length === 0) { widgetTui = null; runWithDiagnostic("ui:widget", "Clear flow widget", () => ctx.ui.setWidget("omp-enhance-flow", undefined)); return; }
    try {
      ctx.ui.setWidget("omp-enhance-flow", (tui: any, theme: any) => {
        widgetTui = tui;
        return {
          invalidate() {},
          render: (width: number): string[] => renderMultiProjectWidgetLines(getActiveTargets ? getActiveTargets() : targets, width, theme),
        };
      }, { placement: "aboveEditor" });
    } catch (error) { recordDiagnostic("ui:widget", "Failed mounting flow widget", { error }); }
  };
  return {
    mountWidget(room, ctx) { syncWidget(room, ctx); }, clearWidget(ctx) { syncWidget(null, ctx); },
    sendSummaryCard(snap, summary, ctx) {
      if (!ctx?.hasUI || typeof pi?.sendMessage !== "function") return;
      if (opts?.shouldSendSummaryCard && !opts.shouldSendSummaryCard(ctx)) return;
      try {
        pi.sendMessage(
          {
            customType: "omp-enhance-room", display: true, excludeFromContext: true, details: snap,
            content: `[Flow ${snap.roleChain.join(" → ")} · ${snapshotStatusBadge(snap).text}] ${summary}`,
          },
          { triggerTurn: false, ...(ctx?.isIdle?.() === false ? { deliverAs: "followUp" } : {}) },
        );
      } catch (error) { recordDiagnostic("ui:summary_card", "Failed sending flow summary card", { error }); }
    },
    requestRender() { runWithDiagnostic("ui:widget", "Widget requestRender failed", () => widgetTui?.requestRender?.()); },
  };
}

export function registerRoomMessageRenderer(pi: any, getExpandKey: () => string = () => ""): void {
  if (typeof pi?.registerMessageRenderer !== "function") return;
  pi.registerMessageRenderer("omp-enhance-room", (message: any, opts: any, theme: any) => ({
    invalidate() {},
    render: (width: number): string[] => {
      const snap = message?.details as FlowRoomSnapshot | undefined;
      return snap && Array.isArray(snap.entries)
        ? renderRoomCardLines(snap, width, Boolean(opts?.expanded), theme, getExpandKey())
        : [String(message?.content ?? "")];
    },
  }));
}

export function buildEntryStageDetailLines(snap: FlowRoomSnapshot, selected: RoomEntry | undefined, width: number, theme?: any): string[] {
  const pen = createUiPen(theme);
  const w = Math.max(16, width);
  const stage = selected?.stageId ? snap.stages.find((s) => s.stageId === selected.stageId) : undefined;
  const entryTime = selected?.timestamp ? formatLocalDateTime(selected.timestamp) : "";
  if (!stage) {
    return [
      selected ? pen.bold(`${selected.speaker}${selected.badge ? ` (${selected.badge})` : ""}`) : pen.bold("执行记录说明"),
      ...(entryTime ? [pen.dim(`时间: ${entryTime}`)] : []),
      "",
      ...(selected?.text ? wrapPlainText(selected.text, w, 8) : wrapPlainText("选中左侧记录可查看对应专员的操作明细。", w, 3).map((l) => pen.muted(l))),
    ];
  }
  const matchedNode = snap.graphSnapshot?.nodes.find((n) =>
    n.activeStageId === stage.stageId || (stage.nodeId && n.nodeId === stage.nodeId) || (stage.envelope?.nodeId && n.nodeId === stage.envelope.nodeId),
  );
  const badge = resolveSpecialistBadge(snap, stage, matchedNode);
  const dur = formatDurationChinese(stage.startedAt, stage.endedAt);
  const startClock = formatLocalDateTime(stage.startedAt);
  const out: string[] = [
    `${pen.fg(badge.color, badge.glyph)} ${pen.bold(friendlyRoleLabel(stage.roleId, stage.roleName))} ${pen.fg(badge.color, badge.label)}`,
    pen.dim([stage.modelLabel, dur ? `耗时 ${dur}` : "", startClock ? `${startClock} 开始` : ""].filter(Boolean).join(pen.sep)),
    ...(stage.activeTool ? ["", pen.section("当前正在"), ...wrapPlainText(`⚙ ${stage.activeTool}`, w, 2).map((l) => pen.fg("accent", l))] : []),
    ...(stage.hostError ? ["", pen.strong("error", "异常说明"), ...wrapPlainText(stage.hostError, w, 3).map((l) => pen.fg("error", l))] : []),
  ];
  if (stage.envelope?.questionsForUser?.length) {
    out.push(
      "",
      pen.strong(
        badge.isHistorical || badge.isCancelledUnanswered ? "muted" : "warning",
        badge.isCancelledUnanswered
          ? "中止前未答复的问题"
          : badge.isHistorical
            ? (badge.isCoordNode ? "历史向总秘书确认（已答复）" : "历史确认问题（已答复）")
            : (badge.isCoordNode ? "待总秘书确认" : "待你拍板"),
      ),
    );
    for (const q of stage.envelope.questionsForUser) {
      out.push(...wrapPlainText(`  ${badge.isHistorical || badge.isCancelledUnanswered ? "•" : "?"} ${q}`, w, 2));
    }
  }
  out.push("", pen.section(`操作记录 (${formatToolCallCountLabel(stage.calls)})`));
  if (stage.calls.length === 0) out.push(pen.dim("  暂无工具调用"));
  for (const c of stage.calls.slice(-8)) {
    const clk = formatLocalClock(c.timestamp);
    out.push(...wrapPlainText(`  ${clk ? `${pen.dim(clk)}  ` : ""}${describeToolCallPlain(c)}`, w, 2));
  }
  if (stage.envelope?.artifacts.length) {
    out.push("", pen.section("产出文件"), ...stage.envelope.artifacts.slice(-6).map((a) => pen.muted(`  • ${a.path}`)));
  }
  const summary = stage.envelope?.summary ?? stage.envelope?.feedbackForUpstream ?? stage.assistantText;
  if (summary) out.push("", pen.section("阶段小结"), ...wrapPlainText(summary, w, 6));
  return out;
}

export function buildDecisionTrailViewLines(cwd: string, flowId: string | null, width: number, read?: FlowMonitorTarget["audit"], theme?: any): string[] {
  const pen = createUiPen(theme);
  const w = Math.max(20, width);
  if (!flowId) return [pen.muted("当前任务暂无 Flow ID，无法加载决策轨迹。")];
  if (!read) return [pen.muted(`当前项目未接入决策审计 · ${cwd}`)];
  let audit: ReturnType<typeof auditDecisionTrail>;
  try { audit = read(flowId); }
  catch (error) { return wrapPlainText(`决策审计不可用 · ${String(error)}`, w, 3).map((l) => pen.fg("error", l)); }
  if (!audit.exists) return [pen.muted("尚未生成决策审计轨迹 (decisions.tsv)"), ...wrapPlainText(`预期路径: ${audit.path}`, w, Infinity).map((l) => pen.dim(l))];
  const counts = "执行记录匹配 " + (audit.recordedExecutions ?? 0) + " 项，含失败 " + (audit.recordedFailures ?? 0) + " 项";
  const badge = !audit.rows.length ? pen.muted("无可核验记录") : audit.ok ? pen.fg("success", `✓ 审计通过 (${audit.rows.length} 条)`) : pen.fg("warning", `⚠ ${audit.issues.length} 项异常 (${audit.rows.length} 条)`);
  const out = [`${pen.section("决策轨迹")} · ${badge}`, ...wrapPlainText(counts, w, 4).map((l) => pen.muted(l)), ...wrapPlainText(`路径: ${audit.path}`, w, Infinity).map((l) => pen.dim(l)), ""];
  for (const r of audit.rows.slice(-25)) {
    const clk = formatLocalClock(r.ts);
    const prefix = clk ? `${pen.dim(clk)} ` : "";
    out.push(...wrapPlainText(`${prefix}[${r.phase}] ${r.decision} → ${r.result} | why=${r.why} | ev=${r.evidence}`, w, Infinity));
  }
  for (const iss of audit.issues.slice(0, 10)) out.push(...wrapPlainText(`! L${iss.line}: ${iss.reason}`, w, Infinity).map((l) => pen.fg("error", l)));
  return out;
}

export function buildTechnicalDetailsLines(item: FlowTaskEntry, width: number, theme?: any, audit?: FlowMonitorTarget["audit"]): string[] {
  const pen = createUiPen(theme);
  const w = Math.max(20, width), snap = item.snap!;
  const startLabel = snap.startedAt ? `${formatLocalDateTime(snap.startedAt)} (${snap.startedAt})` : "";
  const updateLabel = snap.updatedAt ? `${formatLocalDateTime(snap.updatedAt)} (${snap.updatedAt})` : "";
  const out: string[] = [
    ...buildDecisionTrailViewLines(item.cwd, snap.flowId, w, audit, theme),
    "",
    pen.section(`技术诊断 · Flow: ${snap.flowId ?? "(无)"}`),
    ...wrapPlainText(`工作目录: ${item.cwd}`, w, Infinity).map((l) => pen.muted(l)),
    ...(startLabel ? wrapPlainText(`开始时间: ${startLabel}`, w, 3).map((l) => pen.dim(l)) : []),
    ...(updateLabel ? wrapPlainText(`更新时间: ${updateLabel}`, w, 3).map((l) => pen.dim(l)) : []),
    ...wrapPlainText(`专员链: ${snap.roleChain.join(" → ") || "(无)"}`, w, 4).map((l) => pen.muted(l)),
  ];
  if (snap.graphSnapshot?.waves.length) {
    out.push(`波次概览: ${renderWaveOverviewBar(snap.graphSnapshot, Math.max(16, w - 10), theme)}`);
  }
  if (snap.graphSnapshot?.nodes.length) out.push("", ...renderGraphNodeInspectorSection(snap.graphSnapshot, w));
  const targetStage = item.stage ?? snap.stages.find((s) => s.stageId === snap.activeStageId) ?? snap.stages.at(-1);
  if (targetStage) {
    out.push("", ...wrapPlainText(pen.section(`阶段明细: ${targetStage.roleId} (${targetStage.modelLabel}) · R${targetStage.round} · [${targetStage.status}]`), w, 3));
    if (targetStage.envelope?.artifacts.length) {
      for (const a of targetStage.envelope.artifacts) {
        out.push(...wrapPlainText(`  📦 ${a.path} [${a.role}] (${a.sha256.slice(0, 8)})`, w, Infinity).map((l) => pen.muted(l)));
      }
    }
    const transcriptPath = targetStage.transcriptPath ?? targetStage.envelope?.transcriptPath;
    if (transcriptPath) {
      out.push(...wrapPlainText(`对话日志: ${transcriptPath}`, w, Infinity).map((l) => pen.dim(l)));
    }
  }
  return out;
}

import path from "node:path";
import { formatStageTranscriptPreview } from "../core/transcript.ts";
import type { ObservedToolCall, RoomEntry } from "../core/types.ts";
import { auditDecisionTrail } from "../flow/decision-trail.ts";
import { aggregatePendingVerification, filterActiveRevisionEnvelopes } from "../flow/handoff-coverage.ts";
import type { FlowRoomManager, FlowRoomSnapshot, FlowRoomUiAdapter } from "../flow/state.ts";
import {
  countExecutedToolCalls, describeToolCallPlain, formatToolCallCountLabel,
  friendlyRoleLabel, resolveSpecialistBadge,
} from "./flow-formatters.ts";
import {
  compactTaskStatus, renderConcurrentWidgetSummary, renderGraphNodeInspectorSection,
  renderWaveOverviewBar, type FlowTaskEntry,
} from "./flow-graph-view.ts";
import { formatHostKeyHint } from "./keymap.ts";
import { padLeftCell, padRightCell, wrapPlainText } from "./kit.ts";

export interface FlowMonitorTarget {
  cwd: string;
  room: FlowRoomManager;
  getSnapshot?: () => FlowRoomSnapshot;
  listSnapshots?: () => FlowRoomSnapshot[];
  cancelFlowById?: (
    flowId: string,
    guard?: { expectedStatus?: string; expectedUpdatedAt?: string | null },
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

export function snapshotPendingItems(
  snap: Pick<FlowRoomSnapshot, "status" | "stages" | "inheritedVerificationChecks" | "reusedHandoffIds" | "graphSnapshot" | "cwd">,
): string[] {
  if (snap.status !== "completed" || snap.stages.at(-1)?.envelope?.verdict === "rejected") return [];
  const envs = snap.stages.map((st) => st.envelope).filter((e): e is NonNullable<typeof e> => Boolean(e));
  return aggregatePendingVerification(
    filterActiveRevisionEnvelopes(envs, undefined, snap.reusedHandoffIds?.length ? new Set(snap.reusedHandoffIds) : undefined),
    { target: snap.graphSnapshot, inheritedChecks: snap.inheritedVerificationChecks, ...(snap.cwd ? { cwd: snap.cwd } : {}) },
  ).pending;
}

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
  const totalCalls = snapshot.stages.reduce((acc, s) => acc + countExecutedToolCalls(s.calls).executed, 0), proj = snapshot.cwd ? `[${shortProjectLabel(snapshot.cwd)}] ` : "";
  const totalCost = snapshot.stages.reduce((acc, s) => acc + (s.envelope?.observedUsage?.costUsd ?? 0), 0);
  const costTag = totalCost > 0 ? ` · $${totalCost.toFixed(4)}` : "";
  const title = `⇄ 协作纪要 · ${proj}${snapshot.roleChain.join(" → ")} [${snapshotStatusBadge(snapshot).text}] · 工具 ${totalCalls} 次${costTag}`;
  const lines = [fg("border", `╭─ ${padLeftCell(title, inner - 2)} ─╮`)];
  if (snapshot.graphSnapshot && snapshot.graphSnapshot.waves.length > 0) {
    lines.push(`${fg("border", "│")} ${padLeftCell(renderWaveOverviewBar(snapshot.graphSnapshot, inner, theme), inner)} ${fg("border", "│")}`);
  }
  if (snapshot.graphSnapshot?.mergedRef) {
    const sha = snapshot.graphSnapshot.mergedCommitSha ? ` (${snapshot.graphSnapshot.mergedCommitSha.slice(0, 12)})` : "";
    lines.push(`${fg("border", "│")} ${fg("success", padLeftCell(`📦 交付引用: ${snapshot.graphSnapshot.mergedRef}${sha}`, inner))} ${fg("border", "│")}`);
  }
  const pendingItems = snapshotPendingItems(snapshot);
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
    lines.push(fg("border", `├─ ${padLeftCell("🔎 专员动作轨迹 (Ctrl+O 收起)", inner - 2)} ─┤`));
    for (const st of snapshot.stages) {
      lines.push(`${fg("border", "│")} ${fg("accent", padLeftCell(`• ${st.roleId} (${st.modelLabel}) [${st.status}] · 工具 ${formatToolCallCountLabel(st.calls)}`, inner))} ${fg("border", "│")}`);
      st.calls.forEach((c: ObservedToolCall, i: number) => {
        const mark = c.executionOutcome === "not_executed" ? "⊘ 未执行(截断)" : c.isError ? "✕" : "✓";
        lines.push(`${fg("border", "│")} ${padLeftCell(`  ${i + 1}. ${mark} ${c.summary ?? c.toolName}`, inner)} ${fg("border", "│")}`);
      });
      if (st.envelope && st.envelope.artifacts.length > 0) {
        const arts = st.envelope.artifacts.map((a) => `${a.path}#${a.sha256.slice(0, 8)} [${a.role}]`).join(", ");
        lines.push(`${fg("border", "│")} ${fg("muted", padLeftCell(`  📦 ${arts}`, inner))} ${fg("border", "│")}`);
      }
      if (st.envelope?.deletedFiles?.length) {
        lines.push(`${fg("border", "│")} ${fg("warning", padLeftCell(`  🗑 ${st.envelope.deletedFiles.join(", ")}`, inner))} ${fg("border", "│")}`);
      }
      if (st.envelope?.questionsForUser?.length) {
        lines.push(`${fg("border", "│")} ${fg("warning", padLeftCell(`  ❓ ${st.envelope.questionsForUser.join(" | ")}`, inner))} ${fg("border", "│")}`);
      }
    }
  }
  const foot = expanded ? "Ctrl+O 收起工具轨迹 · /flow 打开只读监控窗" : "Ctrl+O 展开每个专员工具轨迹 · /flow 打开只读监控窗";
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
    if (targets.length === 0) { widgetTui = null; try { ctx.ui.setWidget("omp-enhance-flow", undefined); } catch {} return; }
    try {
      ctx.ui.setWidget("omp-enhance-flow", (tui: any, theme: any) => {
        widgetTui = tui;
        return {
          invalidate() {},
          render: (width: number): string[] => renderMultiProjectWidgetLines(getActiveTargets ? getActiveTargets() : targets, width, theme),
        };
      }, { placement: "aboveEditor" });
    } catch {}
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
      } catch {}
    },
    requestRender() { try { widgetTui?.requestRender?.(); } catch {} },
  };
}

export function registerRoomMessageRenderer(pi: any): void {
  if (typeof pi?.registerMessageRenderer !== "function") return;
  pi.registerMessageRenderer("omp-enhance-room", (message: any, opts: any, theme: any) => ({
    invalidate() {},
    render: (width: number): string[] => {
      const snap = message?.details as FlowRoomSnapshot | undefined;
      return snap && Array.isArray(snap.entries) ? renderRoomCardLines(snap, width, Boolean(opts?.expanded), theme) : [String(message?.content ?? "")];
    },
  }));
}

export function buildEntryStageDetailLines(snap: FlowRoomSnapshot, selected: RoomEntry | undefined, width: number): string[] {
  const w = Math.max(16, width);
  const stage = selected?.stageId ? snap.stages.find((s) => s.stageId === selected.stageId) : undefined;
  if (!stage) {
    return [
      selected ? `发言者: ${selected.speaker}${selected.badge ? ` (${selected.badge})` : ""}` : "执行记录说明",
      "─".repeat(Math.min(24, w)),
      ...(selected?.text ? wrapPlainText(selected.text, w, 8) : wrapPlainText("选中左侧记录可查看对应专员的操作明细。", w, 3)),
    ];
  }
  const matchedNode = snap.graphSnapshot?.nodes.find((n) =>
    n.activeStageId === stage.stageId || (stage.nodeId && n.nodeId === stage.nodeId) || (stage.envelope?.nodeId && n.nodeId === stage.envelope.nodeId),
  );
  const badge = resolveSpecialistBadge(snap, stage, matchedNode);
  const out: string[] = [
    `专员: ${friendlyRoleLabel(stage.roleId, stage.roleName)} · ${badge.glyph} ${badge.label}`,
    ...(stage.activeTool ? wrapPlainText(`当前正在: ${stage.activeTool}`, w, 2) : []),
    ...(stage.hostError ? wrapPlainText(`异常说明: ${stage.hostError}`, w, 3) : []),
    "─".repeat(Math.min(24, w)),
  ];
  if (stage.envelope?.questionsForUser?.length) {
    out.push(
      badge.isCancelledUnanswered
        ? "中止前未答复的问题:"
        : badge.isHistorical
          ? (badge.isCoordNode ? "历史向总秘书确认的问题（已答复）:" : "历史确认问题（已答复）:")
          : (badge.isCoordNode ? "待总秘书确认的问题:" : "待你确认的问题:"),
    );
    for (const q of stage.envelope.questionsForUser) {
      out.push(...wrapPlainText(`  ${badge.isHistorical || badge.isCancelledUnanswered ? "•" : "?"} ${q}`, w, 2));
    }
    out.push("");
  }
  out.push(`操作记录 (${formatToolCallCountLabel(stage.calls)}):`);
  if (stage.calls.length === 0) out.push("  (尚无工具操作)");
  for (const c of stage.calls.slice(-8)) out.push(...wrapPlainText(`  ${describeToolCallPlain(c)}`, w, 2));
  if (stage.envelope?.artifacts.length) {
    out.push(...wrapPlainText(`产出文件: ${stage.envelope.artifacts.map((a) => a.path).join(", ")}`, w, 2));
  }
  const summary = stage.envelope?.summary ?? stage.envelope?.feedbackForUpstream ?? stage.assistantText;
  if (summary) out.push("", "阶段小结:", ...wrapPlainText(summary, w, 6));
  return out;
}

export function buildDecisionTrailViewLines(cwd: string, flowId: string | null, width: number): string[] {
  const w = Math.max(20, width);
  if (!flowId) return ["当前任务暂无 Flow ID，无法加载决策轨迹。"];
  const audit = auditDecisionTrail(cwd, flowId);
  if (!audit.exists) return ["尚未生成决策审计轨迹 (decisions.tsv)", ...wrapPlainText(`预期路径: ${audit.path}`, w, 2)];
  const badge = audit.ok ? `✓ 审计通过 (${audit.rows.length} 条)` : `⚠ ${audit.issues.length} 项异常 (${audit.rows.length} 条)`;
  const out = [`决策轨迹 · ${badge}`, ...wrapPlainText(`路径: ${audit.path}`, w, 2), "─".repeat(Math.min(36, w))];
  for (const r of audit.rows.slice(-25)) {
    out.push(...wrapPlainText(`[${r.phase}] ${r.decision} → ${r.result} | why=${r.why} | ev=${r.evidence}`, w, 3));
  }
  for (const iss of audit.issues.slice(0, 5)) out.push(...wrapPlainText(`! L${iss.line}: ${iss.reason}`, w, 2));
  return out;
}

export function buildTechnicalDetailsLines(item: FlowTaskEntry, width: number, theme?: any): string[] {
  const w = Math.max(20, width), snap = item.snap!;
  const out: string[] = [
    ...buildDecisionTrailViewLines(item.cwd, snap.flowId, w),
    "",
    "─".repeat(Math.min(36, w)),
    `技术诊断 · Flow: ${snap.flowId ?? "(无)"}`,
    ...wrapPlainText(`工作目录: ${item.cwd}`, w, 2),
    ...(snap.updatedAt ? [`更新时间: ${snap.updatedAt}`] : []),
    `专员链: ${snap.roleChain.join(" → ") || "(无)"}`,
  ];
  if (snap.graphSnapshot?.waves.length) {
    out.push(`波次概览: ${renderWaveOverviewBar(snap.graphSnapshot, Math.max(16, w - 10), theme)}`);
  }
  if (snap.graphSnapshot?.nodes.length) out.push("", ...renderGraphNodeInspectorSection(snap.graphSnapshot, w));
  const targetStage = item.stage ?? snap.stages.find((s) => s.stageId === snap.activeStageId) ?? snap.stages.at(-1);
  if (targetStage) {
    out.push("", `阶段明细: ${targetStage.roleId} (${targetStage.modelLabel}) · R${targetStage.round} · [${targetStage.status}]`);
    if (targetStage.envelope?.artifacts.length) {
      for (const a of targetStage.envelope.artifacts) out.push(`  📦 ${a.path} [${a.role}] (${a.sha256.slice(0, 8)})`);
    }
    const transcriptPath = targetStage.transcriptPath ?? targetStage.envelope?.transcriptPath;
    if (transcriptPath) {
      out.push(`对话日志: ${transcriptPath}`);
      for (const line of formatStageTranscriptPreview(item.cwd, transcriptPath, 6).slice(1, 6)) {
        out.push(...wrapPlainText(`  ${line}`, w, 2));
      }
    }
  }
  return out;
}

export function buildFlowHelpLines(mode: "list" | "detail", width: number, kb?: any): string[] {
  const w = Math.max(20, width);
  const upK = formatHostKeyHint(kb, "tui.select.up", "↑");
  const downK = formatHostKeyHint(kb, "tui.select.down", "↓");
  const enterK = formatHostKeyHint(kb, "tui.select.confirm", "Enter");
  const escK = formatHostKeyHint(kb, "tui.select.cancel", "Esc");
  const tabK = formatHostKeyHint(kb, "tui.input.tab", "Tab");
  const pgUp = formatHostKeyHint(kb, "tui.select.pageUp", "PgUp");
  const pgDn = formatHostKeyHint(kb, "tui.select.pageDown", "PgDn");
  const navKey = upK || downK ? `${upK || "-"} / ${downK || "-"} 或 j / k` : "j / k";
  const pageKey = pgUp || pgDn ? `${pgUp || "-"} / ${pgDn || "-"}` : "";
  const abortKeys = [enterK, "n", escK].filter(Boolean).join("/");
  const confirmCancelHint = `默认放弃中止（按 y 确认，${abortKeys} 放弃）`;
  const scopeKeyLabel = tabK ? `${tabK} / Shift+Tab` : "[ / ]";
  return [
    `快捷键帮助（当前页面：${mode === "list" ? "任务与专员列表" : "任务详情"}）`,
    "─".repeat(Math.min(36, w)),
    "【纯查看 · 无任何副作用】",
    `  ${navKey.padEnd(18)} 切换选中项 / 滚动内容`,
    ...(enterK ? [`  ${enterK.padEnd(18)} ${mode === "list" ? "进入选中任务或专员的完整详情" : "当前已在详情页"}`] : []),
    `  ${scopeKeyLabel.padEnd(18)} ${mode === "list" ? "在「当前项目 / 所有项目」之间切换" : "切换 1 摘要 / 2 对话记录 / 3 技术轨迹"}`,
    "  /                  按关键词过滤任务（支持中文与粘贴）",
    "  1 / 2 / 3 (或 d)   直达摘要 / 对话记录 / 技术与决策轨迹",
    ...(pageKey ? [`  ${pageKey.padEnd(18)} 上下翻页滚动长内容`] : []),
    ...(escK ? [`  ${escK.padEnd(18)} ${mode === "list" ? "清除搜索或关闭窗口（绝不中断后台任务）" : "返回任务列表（绝不中断后台任务）"}`] : []),
    "  q                  直接关闭监控窗口（绝不中断后台任务）",
    "  ?                  打开或关闭本帮助面板",
    "",
    "【安全控制 · 有副作用，需显式二次确认】",
    "  Ctrl+X             在详情页请求安全中止当前本地任务",
    `                     ${confirmCancelHint}`,
    "                     效果：停止后台专员，不会删除主工作区已有文件",
    "",
    "【如何给专员回复或补充要求？】",
    ...wrapPlainText("  本面板为只读监控窗；关闭后直接在主聊天框用自然语言回复即可。", w, 2),
  ];
}

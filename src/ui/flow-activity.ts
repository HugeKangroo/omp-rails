import type { ObservedToolCall, RoomEntry } from "../core/types.ts";
import type { FlowRoomSnapshot } from "../flow/state.ts";
import {
  describeToolCallPlain, formatDurationChinese, formatLocalClock, formatLocalDateTime, formatRelativeAge,
  formatToolCallCountLabel, friendlyRoleLabel, resolveSpecialistBadge, type UiPen,
} from "./flow-formatters.ts";
import type { FlowTaskEntry } from "./flow-graph-view.ts";
import { computeScrollWindow, padLeftCell, truncateDisplay, wrapPlainText } from "./kit.ts";

type FlowStageState = FlowRoomSnapshot["stages"][number];

export interface FlowActivityItem {
  readonly id: string;
  readonly timestamp: string;
  readonly tsMs: number;
  readonly isLive: boolean;
  readonly clock: string;
  readonly cwd: string;
  readonly projectLabel: string;
  readonly flowId: string | null;
  readonly taskKey: string;
  readonly taskGoal: string;
  readonly glyph: string;
  readonly tone: string;
  readonly speaker: string;
  readonly badge?: string;
  readonly summary: string;
  readonly snap: FlowRoomSnapshot;
  readonly stage?: FlowStageState;
  readonly entry?: RoomEntry;
  readonly call?: ObservedToolCall;
}

const oneLine = (s: string): string => s.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();

function entryGlyphAndTone(entry: RoomEntry): { glyph: string; tone: string } {
  if (entry.side === "right") return { glyph: "▸", tone: "success" };
  if (entry.tone === "error") return { glyph: "✕", tone: "error" };
  if (entry.tone === "warning") return { glyph: entry.badge?.includes("?") ? "?" : "!", tone: "warning" };
  if (entry.tone === "success") return { glyph: "✓", tone: "success" };
  return { glyph: "▶", tone: "accent" };
}

function callGlyphAndTone(call: ObservedToolCall): { glyph: string; tone: string } {
  if (call.executionOutcome === "not_executed") return { glyph: "⊘", tone: "warning" };
  if (call.isError) return { glyph: "✕", tone: "error" };
  return { glyph: "✓", tone: "success" };
}

function displaySpeaker(raw: string, stage?: FlowStageState): string {
  if (stage) return friendlyRoleLabel(stage.roleId, stage.roleName);
  if (raw === "你" || raw === "协调员" || raw === "督导" || raw === "预算护栏" || raw === "超时护栏") return raw;
  return friendlyRoleLabel(raw);
}

export function collectTaskActivityItems(
  item: FlowTaskEntry,
  opts?: { specialistOnly?: boolean; newestFirst?: boolean; includeToolCalls?: boolean },
): FlowActivityItem[] {
  const snap = item.snap;
  if (!snap) return [];
  const taskKey = item.parentTaskKey ?? item.key;
  const stageFilter = opts?.specialistOnly
    ? (item.stage?.stageId ?? item.node?.activeStageId ?? "__none__")
    : null;
  const stageById = new Map<string, FlowStageState>(snap.stages.map((s) => [s.stageId, s]));
  const out: FlowActivityItem[] = [];
  let seq = 0;

  for (const e of snap.entries) {
    if (stageFilter && e.stageId !== stageFilter) continue;
    const st = e.stageId ? stageById.get(e.stageId) : undefined;
    const ms = Date.parse(e.timestamp || "");
    const { glyph, tone } = entryGlyphAndTone(e);
    const sp = displaySpeaker(e.speaker, st);
    const targetSuffix = e.target && e.target !== "user"
      ? ` → ${e.target === "coordinator" ? "总秘书" : friendlyRoleLabel(e.target)}`
      : "";
    out.push({
      id: `entry:${taskKey}:${e.id}`,
      timestamp: e.timestamp || "",
      tsMs: Number.isFinite(ms) ? ms : ++seq,
      isLive: false,
      clock: formatLocalClock(e.timestamp) || "--:--:--",
      cwd: item.cwd,
      projectLabel: item.projectLabel,
      flowId: snap.flowId,
      taskKey,
      taskGoal: snap.goal || "(未命名任务)",
      glyph,
      tone,
      speaker: `${sp}${targetSuffix}`,
      ...(e.badge ? { badge: e.badge } : {}),
      summary: oneLine(e.text || e.badge || sp),
      snap,
      ...(st ? { stage: st } : {}),
      entry: e,
    });
  }

  if (opts?.includeToolCalls !== false) {
    for (const st of snap.stages) {
      if (stageFilter && st.stageId !== stageFilter) continue;
      const roleLabel = friendlyRoleLabel(st.roleId, st.roleName);
      for (const c of st.calls) {
        const ms = Date.parse(c.timestamp || st.startedAt || "");
        const { glyph, tone } = callGlyphAndTone(c);
        out.push({
          id: `call:${taskKey}:${st.stageId}:${c.toolCallId}`,
          timestamp: c.timestamp || st.startedAt || "",
          tsMs: Number.isFinite(ms) ? ms : ++seq,
          isLive: false,
          clock: formatLocalClock(c.timestamp || st.startedAt) || "--:--:--",
          cwd: item.cwd,
          projectLabel: item.projectLabel,
          flowId: snap.flowId,
          taskKey,
          taskGoal: snap.goal || "(未命名任务)",
          glyph,
          tone,
          speaker: roleLabel,
          summary: oneLine(describeToolCallPlain(c).replace(/^[✓✕⊘]\s*/, "")),
          snap,
          stage: st,
          call: c,
        });
      }
      if (st.status === "running" && st.activeTool) {
        const nowIso = snap.updatedAt ?? new Date().toISOString();
        const ms = Date.parse(nowIso);
        out.push({
          id: `live:${taskKey}:${st.stageId}`,
          timestamp: nowIso,
          tsMs: Number.isFinite(ms) ? ms + 1 : Date.now(),
          isLive: true,
          clock: "实时",
          cwd: item.cwd,
          projectLabel: item.projectLabel,
          flowId: snap.flowId,
          taskKey,
          taskGoal: snap.goal || "(未命名任务)",
          glyph: "●",
          tone: "accent",
          speaker: roleLabel,
          badge: "执行中",
          summary: oneLine(st.activeTool),
          snap,
          stage: st,
        });
      }
    }
  }

  out.sort((a, b) => {
    if (a.isLive !== b.isLive) return opts?.newestFirst ? (a.isLive ? -1 : 1) : (a.isLive ? 1 : -1);
    return opts?.newestFirst ? (b.tsMs - a.tsMs) : (a.tsMs - b.tsMs);
  });
  return out;
}

export function collectGlobalActivityItems(items: readonly FlowTaskEntry[], limit = 200): FlowActivityItem[] {
  const all: FlowActivityItem[] = [];
  for (const it of items) {
    if (it.kind !== "task" || !it.snap) continue;
    all.push(...collectTaskActivityItems(it, { newestFirst: true }));
  }
  all.sort((a, b) => {
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
    return b.tsMs - a.tsMs;
  });
  return all.slice(0, limit);
}

export function renderActivityRowLine(
  row: FlowActivityItem,
  selected: boolean,
  showProject: boolean,
  width: number,
  pen: UiPen,
): string {
  const w = Math.max(12, width);
  const cursor = selected ? pen.fg("accent", "❯") : " ";
  const clockCol = padLeftCell(row.clock, 8);
  const styledClock = row.isLive ? pen.strong("accent", clockCol) : pen.dim(clockCol);
  const glyph = pen.fg(row.tone, row.glyph);
  const speakerMax = Math.min(14, Math.max(6, Math.floor(w * 0.24)));
  const spText = padLeftCell(truncateDisplay(row.speaker, speakerMax), speakerMax);
  const styledSp = selected ? pen.strong("accent", spText) : pen.fg(row.entry?.side === "right" ? "success" : "muted", spText);
  const projPrefix = showProject && w >= 56 ? `[${truncateDisplay(row.projectLabel, 12)}] ` : "";
  const fixedW = 2 + 8 + 2 + 1 + 2 + speakerMax + 2;
  const bodyBudget = Math.max(4, w - fixedW);
  const body = truncateDisplay(`${projPrefix}${row.summary}`, bodyBudget);
  const styledBody = selected ? pen.strong("accent", body) : (row.isLive ? pen.fg("accent", body) : body);
  const raw = `${cursor} ${styledClock}  ${glyph}  ${styledSp}  ${styledBody}`;
  return padLeftCell(raw, w);
}

export function renderActivityDetailLines(
  row: FlowActivityItem | undefined,
  width: number,
  pen: UiPen,
): string[] {
  const w = Math.max(16, width);
  if (!row) {
    return [pen.muted("暂无活动记录"), pen.dim("当后台专员启动或执行工具时，实时时间线将自动出现。")];
  }
  const timeText = row.isLive
    ? `实时执行中 · ${formatLocalClock(row.timestamp)}`
    : `${formatLocalDateTime(row.timestamp) || "未知时间"}${row.timestamp ? ` (${formatRelativeAge(row.timestamp)})` : ""}`;
  const out: string[] = [
    ...wrapPlainText(`${pen.fg(row.tone, row.glyph)} ${pen.bold(`${row.speaker}${row.badge ? ` · ${row.badge}` : ""}`)}`, w, 4),
    ...wrapPlainText(`${timeText} · ${row.projectLabel}`, w, 4).map((l) => pen.dim(l)),
    ...wrapPlainText(`所属任务: ${row.taskGoal}`, w, 6).map((l) => pen.muted(l)),
  ];

  const stage = row.stage;
  const matchedNode = stage
    ? row.snap.graphSnapshot?.nodes.find((n) =>
        n.activeStageId === stage.stageId || (stage.nodeId && n.nodeId === stage.nodeId) || (stage.envelope?.nodeId && n.nodeId === stage.envelope.nodeId),
      )
    : undefined;
  const stageBadge = stage ? resolveSpecialistBadge(row.snap, stage, matchedNode) : null;
  const activeStageQuestions = stage && stageBadge && !stageBadge.isHistorical && !stageBadge.isCancelledUnanswered
    ? (stage.envelope?.questionsForUser ?? [])
    : [];

  if (activeStageQuestions.length > 0) {
    out.push(
      "",
      stageBadge?.isCoordNode ? pen.strong("accent", "待总秘书确认") : `${pen.strong("warning", "待你拍板")} ${pen.dim("(主会话答复)")}`,
    );
    for (const q of activeStageQuestions) out.push(...wrapPlainText(`  ? ${q}`, w, Infinity));
  }

  if (row.call) {
    out.push("", pen.section("工具调用"));
    const outcome = row.call.executionOutcome === "not_executed"
      ? pen.fg("warning", "未执行（输出截断）")
      : row.call.isError ? pen.fg("error", "执行失败") : pen.fg("success", "执行成功");
    out.push(`${pen.muted("工具:")} ${row.call.toolName} · ${outcome}`);
    if (row.call.command) out.push(...wrapPlainText(`命令: ${row.call.command}`, w, Infinity).map((l) => pen.dim(l)));
    if (row.call.touchedPaths.length > 0) {
      out.push(...wrapPlainText(`涉及路径: ${row.call.touchedPaths.slice(0, 20).join(", ")}`, w, Infinity).map((l) => pen.muted(l)));
    }
    if (typeof row.call.exitCode === "number") out.push(pen.dim(`退出码: ${row.call.exitCode}`));
    out.push("", pen.section("调用摘要"), ...wrapPlainText(row.call.summary || describeToolCallPlain(row.call), w, Infinity));
  } else if (row.entry?.text) {
    out.push("", pen.section("事件内容"), ...wrapPlainText(row.entry.text, w, Infinity));
  } else if (row.isLive) {
    out.push("", pen.section("当前正在"), ...wrapPlainText(`⚙ ${row.summary}`, w, Infinity).map((l) => pen.fg("accent", l)));
  }

  if (stage && stageBadge) {
    const dur = formatDurationChinese(stage.startedAt, stage.endedAt);
    const startClock = formatLocalClock(stage.startedAt);
    out.push("", pen.section("阶段上下文"));
    out.push(
      ...wrapPlainText(
        `${pen.fg(stageBadge.color, `${stageBadge.glyph} ${stageBadge.label}`)}${pen.dimSep}${pen.muted(stage.modelLabel)}`
        + `${dur ? `${pen.dimSep}${pen.dim(dur)}` : ""}${startClock ? `${pen.dimSep}${pen.dim(`${startClock} 开始`)}` : ""}`,
        w,
        4,
      ),
    );
    if (stage.activeTool && !row.isLive) {
      out.push(...wrapPlainText(`当前正在: ${stage.activeTool}`, w, Infinity).map((l) => pen.fg("accent", l)));
    }
    if (stage.hostError) out.push(...wrapPlainText(`异常: ${stage.hostError}`, w, Infinity).map((l) => pen.fg("error", l)));
    if (stage.envelope?.questionsForUser?.length && activeStageQuestions.length === 0) {
      const qTitle = stageBadge.isCancelledUnanswered ? "中止前未答复的问题"
        : (stageBadge.isCoordNode ? "历史向总秘书确认（已答复）" : "历史确认问题（已答复）");
      out.push("", pen.muted(qTitle));
      for (const q of stage.envelope.questionsForUser) out.push(...wrapPlainText(`  • ${q}`, w, Infinity).map((l) => pen.dim(l)));
    }
    if (!row.call && stage.calls.length > 0) {
      out.push("", pen.section(`操作记录 (${formatToolCallCountLabel(stage.calls)})`));
      for (const c of stage.calls.slice(-12)) {
        const clk = formatLocalClock(c.timestamp);
        const line = `${clk ? `${pen.dim(clk)}  ` : ""}${describeToolCallPlain(c)}`;
        out.push(...wrapPlainText(line, w, 6));
      }
    }
    if (stage.envelope?.artifacts.length) {
      out.push("", pen.section("产出文件"));
      for (const a of stage.envelope.artifacts) out.push(...wrapPlainText(`  • ${a.path}`, w, Infinity).map((l) => pen.muted(l)));
    }
    const summary = stage.envelope?.summary ?? stage.envelope?.feedbackForUpstream ?? stage.assistantText;
    if (summary && !row.call) out.push("", pen.section("阶段小结"), ...wrapPlainText(summary, w, Infinity));
  }

  return out;
}

export interface FlowFrameBuilder {
  inner: number;
  boxRow: (txt: string) => string;
  topRule: (title: string) => string;
  hRule: () => string;
  splitTopRule: (lw: number, rw: number) => string;
  splitBotRule: (lw: number, rw: number) => string;
  botBorder: () => string;
}

export function createFlowFrameBuilder(width: number, pen: UiPen): FlowFrameBuilder {
  const inner = Math.max(8, width - 4), fg = pen.fg;
  return {
    inner,
    boxRow: (txt) => `${fg("border", "│")} ${txt} ${fg("border", "│")}`,
    topRule: (title) => {
      const shown = ` ${truncateDisplay(title, Math.max(4, width - 6))} `;
      const fill = Math.max(0, width - 3 - Bun.stringWidth(shown));
      return `${fg("border", "╭─")}${pen.strong("accent", shown)}${fg("border", `${"─".repeat(fill)}╮`)}`;
    },
    hRule: () => fg("border", `├${"─".repeat(Math.max(0, width - 2))}┤`),
    splitTopRule: (lw, rw) => fg("border", `├${"─".repeat(lw + 2)}┬${"─".repeat(rw + 2)}┤`),
    splitBotRule: (lw, rw) => fg("border", `├${"─".repeat(lw + 2)}┴${"─".repeat(rw + 2)}┤`),
    botBorder: () => fg("border", `╰${"─".repeat(Math.max(0, width - 2))}╯`),
  };
}

export function appendActivitySplitView(input: {
  out: string[];
  frame: FlowFrameBuilder;
  rows: readonly FlowActivityItem[];
  cursor: number;
  emptyLabel: string;
  showProject: boolean;
  wide: boolean;
  leftRatio: number;
  bodyRows: number;
  detailScroll: number;
  pen: UiPen;
}): { split?: [number, number]; nextDetailScroll: number } {
  const { out, frame, rows, cursor, emptyLabel, showProject, wide, leftRatio, bodyRows, pen } = input;
  const { inner, boxRow, hRule, splitTopRule } = frame;
  const fg = pen.fg;
  const leftW = wide ? Math.max(28, Math.floor(inner * leftRatio)) : inner;
  const rightW = wide ? inner - leftW - 3 : 0;
  const selectedRow = rows[cursor];
  const topRows = wide ? bodyRows : Math.max(6, Math.floor(bodyRows * 0.52));
  const win = computeScrollWindow(rows.length, cursor, topRows);
  const leftLines: string[] = rows.length === 0
    ? [pen.muted(padLeftCell(`  ${emptyLabel}`, leftW))]
    : Array.from({ length: win.end - win.start }, (_, off) =>
        renderActivityRowLine(rows[win.start + off]!, win.start + off === cursor, showProject, leftW, pen));
  const ins = rows.length === 0
    ? wrapPlainText(emptyLabel, wide ? rightW : inner, 3).map((l) => pen.muted(l))
    : renderActivityDetailLines(selectedRow, wide ? rightW : inner, pen);
  if (wide) {
    const nextDetailScroll = Math.min(input.detailScroll, Math.max(0, ins.length - bodyRows));
    out.push(splitTopRule(leftW, rightW));
    for (let r = 0; r < bodyRows; r++) {
      out.push(`${fg("border", "│")} ${leftLines[r] ?? " ".repeat(leftW)} ${fg("border", "│")} ${padLeftCell(ins[nextDetailScroll + r] ?? "", rightW)} ${fg("border", "│")}`);
    }
    return { split: [leftW, rightW], nextDetailScroll };
  }
  const botRows = Math.max(4, bodyRows - topRows - 1);
  const nextDetailScroll = Math.min(input.detailScroll, Math.max(0, ins.length - botRows));
  out.push(hRule());
  for (let r = 0; r < topRows; r++) out.push(boxRow(leftLines[r] ?? " ".repeat(inner)));
  out.push(hRule());
  for (let r = 0; r < botRows; r++) out.push(boxRow(padLeftCell(ins[nextDetailScroll + r] ?? "", inner)));
  return { nextDetailScroll };
}

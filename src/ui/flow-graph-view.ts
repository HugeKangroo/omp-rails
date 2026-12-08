import { describeSpecialistStages } from "../core/flow-search.ts";
import type { FlowGraphNodeView, FlowGraphSnapshot, NodeStatus } from "../core/graph-types.ts";
import type { FlowRoomSnapshot } from "../flow/state.ts";
import { flowStatusPriorityRank, isRejectedAuditOutcome } from "../flow/outcome-projection.ts";
import {
  createUiPen, describeToolCallPlain, formatCostUsd, formatDurationChinese, formatRelativeAge,
  formatToolCallCountLabel, friendlyRoleLabel, friendlySpecialistStatus, isHistoricalNeedsInputStage,
  resolveSpecialistBadge, summarizeCurrentTaskActivity, summarizeSnapshotMetrics, type UiPen,
} from "./flow-formatters.ts";
import { padLeftCell, truncateDisplay, wrapPlainText } from "./kit.ts";
export { buildTaskPreviewLines } from "./flow-preview.ts";

export {
  describeToolCallPlain, formatDurationChinese, formatToolCallCountLabel,
  friendlyRoleLabel, friendlySpecialistStatus, isHistoricalNeedsInputStage, resolveSpecialistBadge,
};

type FlowStageState = FlowRoomSnapshot["stages"][number];

export function nodeStatusGlyph(status: NodeStatus): string {
  if (status === "succeeded") return "✓";
  if (status === "running") return "●";
  if (status === "waiting_input") return "?";
  if (status === "failed" || status === "violation") return "✕";
  if (status === "blocked") return "!";
  if (status === "skipped") return "↷";
  if (status === "cancelled") return "⏹";
  return "○";
}

function nodeStatusTone(status: NodeStatus): string {
  if (status === "succeeded") return "success";
  if (status === "running") return "accent";
  if (status === "waiting_input" || status === "blocked") return "warning";
  if (status === "failed" || status === "violation") return "error";
  return "muted";
}

const shortSubId = (n: FlowGraphNodeView): string =>
  n.parentGroupId && n.nodeId.startsWith(`${n.parentGroupId}__`)
    ? n.nodeId.slice(n.parentGroupId.length + 2)
    : n.nodeId;

function summarizeGroup(members: readonly FlowGraphNodeView[]): { glyph: string; status: NodeStatus; label: string } {
  const groupId = members[0]!.parentGroupId!;
  const done = members.filter((m) => m.status === "succeeded" || m.status === "skipped").length;
  const active = members.find((m) => m.status === "running" || m.status === "waiting_input");
  const bad = members.find((m) => m.status === "violation" || m.status === "failed" || m.status === "blocked");
  const status: NodeStatus = bad?.status ?? active?.status ?? (done === members.length ? "succeeded" : "pending");
  const wt = members.some((m) => m.workspace === "worktree") ? ":wt" : "";
  const activeShort = active ? `:${shortSubId(active)}` : "";
  return { glyph: nodeStatusGlyph(status), status, label: `${groupId}${wt}(${done}/${members.length}${activeShort})` };
}

export function renderWaveOverviewBar(graph: FlowGraphSnapshot, maxWidth: number, theme?: any): string {
  const fg = (c: string, s: string): string => (typeof theme?.fg === "function" ? theme.fg(c, s) : s);
  const byId = new Map<string, FlowGraphNodeView>(graph.nodes.map((n) => [n.nodeId, n]));
  const grouped = new Map<string, FlowGraphNodeView[]>();
  for (const n of graph.nodes) {
    if (n.parentGroupId) grouped.set(n.parentGroupId, [...(grouped.get(n.parentGroupId) ?? []), n]);
  }
  const seenGroups = new Set<string>();
  const waveEntries: Array<{ idx: number; items: Array<{ tone: string; text: string }> }> = [];

  graph.waves.forEach((wave, idx) => {
    const items: Array<{ tone: string; text: string }> = [];
    for (const id of wave) {
      const n = byId.get(id);
      if (!n) continue;
      if (n.parentGroupId) {
        if (seenGroups.has(n.parentGroupId)) continue;
        seenGroups.add(n.parentGroupId);
        const gs = summarizeGroup(grouped.get(n.parentGroupId)!);
        items.push({ tone: nodeStatusTone(gs.status), text: `${gs.glyph} ${gs.label}` });
      } else {
        const wt = n.workspace === "worktree" ? ":wt" : "";
        items.push({ tone: nodeStatusTone(n.status), text: `${nodeStatusGlyph(n.status)} ${n.nodeId}${wt}` });
      }
    }
    if (items.length > 0) waveEntries.push({ idx, items });
  });

  const plain = waveEntries.map((w, i) => `W${i}[${w.items.map((x) => x.text).join(" | ")}]`).join(" → ");
  if (plain.length <= maxWidth && typeof theme?.fg === "function") {
    return waveEntries
      .map((w, i) =>
        `${fg("muted", `W${i}[`)}${w.items.map((x) => fg(x.tone, x.text)).join(fg("border", " | "))}${fg("muted", "]")}`,
      )
      .join(fg("muted", " → "));
  }
  return fg("accent", truncateDisplay(plain, Math.max(12, maxWidth)));
}

export function renderConcurrentWidgetSummary(graph: FlowGraphSnapshot): string | null {
  const running = graph.nodes.filter((n) => n.status === "running");
  const waiting = graph.nodes.filter((n) => n.status === "waiting_input");
  const done = graph.nodes.filter((n) => n.status === "succeeded" || n.status === "skipped").length;
  if (running.length > 1) {
    const labels = running.map((n) => `${n.nodeId}${n.role ? `(${n.role})` : `(${n.kind})`}`).join(", ");
    return `● ${running.length} 并行中 (${done}/${graph.nodes.length}): ${labels}`;
  }
  if (waiting.length > 0) {
    return `? 待确认 (${done}/${graph.nodes.length}): ${waiting.map((n) => n.nodeId).join(", ")}`;
  }
  if (running.length === 1) {
    const n = running[0]!;
    const wt = n.workspace === "worktree" ? " [worktree]" : "";
    return `● W${n.waveIndex} ${n.nodeId} (${n.role ?? n.kind}${wt}) · ${done}/${graph.nodes.length} 完成`;
  }
  return null;
}

export function renderGraphNodeInspectorSection(graph: FlowGraphSnapshot, rightW: number): string[] {
  const out: string[] = [`任务图 (${graph.preset} · ${graph.waves.length} 波次 / ${graph.nodes.length} 节点):`];
  const seenGroups = new Set<string>();
  for (const n of graph.nodes) {
    if (n.parentGroupId) {
      if (seenGroups.has(n.parentGroupId)) continue;
      seenGroups.add(n.parentGroupId);
      const members = graph.nodes.filter((m) => m.parentGroupId === n.parentGroupId);
      const gs = summarizeGroup(members);
      out.push(` ${gs.glyph} ${gs.label}`);
      members.forEach((ph, idx) => {
        const branch = idx === members.length - 1 ? "└─" : "├─";
        out.push(`   ${branch} ${nodeStatusGlyph(ph.status)} ${shortSubId(ph)} (${ph.kind})`);
      });
      continue;
    }
    const glyph = nodeStatusGlyph(n.status);
    const kindLabel = n.kind === "role" ? (n.role ?? "role") : n.kind;
    const tags: string[] = [];
    if (n.workspace === "worktree") tags.push("wt");
    if (n.sessionResidency === "warm") tags.push("warm");
    if (n.repairRound > 0) tags.push(`R${n.repairRound}`);
    if (n.triedModels.length > 1) tags.push(`切模×${n.triedModels.length - 1}`);
    const tagStr = tags.length > 0 ? ` [${tags.join(",")}]` : "";
    out.push(` ${glyph} W${n.waveIndex} ${n.nodeId} (${kindLabel})${tagStr}`);
    if (n.writableScope?.length) {
      out.push(...wrapPlainText(`   scope: ${n.writableScope.join(", ")}`, Math.max(16, rightW - 2), Infinity));
    }
  }
  if (graph.mergedRef) {
    const sha = graph.mergedCommitSha ? ` (${graph.mergedCommitSha.slice(0, 12)})` : "";
    out.push(` 交付引用: ${graph.mergedRef}${sha}`);
  }
  return out;
}

export interface FlowTaskEntry {
  readonly pendingItems: readonly string[];
  key: string;
  kind: "task" | "specialist" | "new_goal";
  cwd: string;
  projectLabel: string;
  isCurrentProject: boolean;
  snap?: FlowRoomSnapshot;
  targetIdx?: number;
  stage?: FlowStageState;
  node?: FlowGraphNodeView;
  specialistLabel?: string;
  isLastChild?: boolean;
  depth?: number;
  parentHasMoreSiblings?: boolean;
  parentTaskKey?: string;
}
export type FlowDetailTab = "overview" | "timeline" | "trail";

export interface FlowStatusDescriptor { text: string; short: string; color: string; nextAction: string }

export function isCoordinatorOnlyWaiting(snap: Pick<FlowRoomSnapshot, "status" | "stages" | "graphSnapshot">): boolean {
  if (snap.status !== "waiting_input") return false;
  const waitingNodes = (snap.graphSnapshot?.nodes ?? []).filter((n) => n.status === "waiting_input");
  if (waitingNodes.length > 0) {
    return waitingNodes.every((n) => n.escalationTarget === "coordinator" && !n.humanOptions?.length);
  }
  const waitingStages = snap.stages.filter((s) => (s.status as string) === "waiting_input" || s.status === "needs_input" || s.envelope?.verdict === "needs_input");
  return waitingStages.length > 0 && waitingStages.every((s) => s.envelope?.escalationTarget === "coordinator");
}

export function taskPriorityRank(snap: FlowRoomSnapshot, pendingCount: number): number {
  return flowStatusPriorityRank({
    status: snap.status,
    isCoordinatorOnlyWaiting: isCoordinatorOnlyWaiting(snap),
    isRejectedAudit: isRejectedAuditOutcome(snap.status, snap.stages.at(-1)?.envelope?.verdict),
    pendingCount,
  });
}

export function extractSpecialistEntries(parent: FlowTaskEntry): FlowTaskEntry[] {
  const snap = parent.snap;
  if (!snap) return [];
  const graphNodes = snap.graphSnapshot?.nodes ?? [];
  type RawEntry = { entry: FlowTaskEntry; nodeId?: string; spawnedByNodeId?: string };
  const rawEntries: RawEntry[] = [];
  const coveredNodes = new Set<string>();
  const unmatchedStageRoles = new Set<string>();

  for (const { stage: st, matched, label } of describeSpecialistStages(snap.stages, graphNodes)) {
    const spawnedBy = matched?.spawnedByNodeId;
    if (!matched && !spawnedBy) unmatchedStageRoles.add(st.roleId);
    if (st.stageId) coveredNodes.add(st.stageId);
    if (matched) coveredNodes.add(matched.nodeId);
    rawEntries.push({
      nodeId: matched?.nodeId ?? st.envelope?.nodeId ?? st.stageId, spawnedByNodeId: spawnedBy,
      entry: {
        key: `${parent.key}::stage::${st.stageId}`, kind: "specialist", cwd: parent.cwd, projectLabel: parent.projectLabel,
        isCurrentProject: parent.isCurrentProject, pendingItems: parent.pendingItems, snap, targetIdx: parent.targetIdx, stage: st,
        ...(matched ? { node: matched } : {}), specialistLabel: label, parentTaskKey: parent.key,
      },
    });
  }
  for (const node of graphNodes) {
    const spawnedBy = node.spawnedByNodeId;
    if (coveredNodes.has(node.nodeId)) continue;
    if (!spawnedBy && node.role && unmatchedStageRoles.has(node.role) && node.status !== "pending") continue;
    if (node.kind !== "role" && node.status === "pending") continue;
    const roleId = node.role ?? node.nodeId;
    rawEntries.push({
      nodeId: node.nodeId, spawnedByNodeId: spawnedBy,
      entry: {
        key: `${parent.key}::node::${node.nodeId}`, kind: "specialist", cwd: parent.cwd, projectLabel: parent.projectLabel,
        isCurrentProject: parent.isCurrentProject, pendingItems: parent.pendingItems, snap, targetIdx: parent.targetIdx, node,
        specialistLabel: friendlyRoleLabel(roleId), parentTaskKey: parent.key,
      },
    });
  }

  const topItems = rawEntries.filter((r) => !r.spawnedByNodeId);
  const subByParent = new Map<string, RawEntry[]>();
  for (const r of rawEntries) {
    if (!r.spawnedByNodeId) continue;
    subByParent.set(r.spawnedByNodeId, [...(subByParent.get(r.spawnedByNodeId) ?? []), r]);
  }
  const lastTopIdxByNodeId = new Map<string, number>();
  topItems.forEach((top, i) => { if (top.nodeId) lastTopIdxByNodeId.set(top.nodeId, i); });
  const attachedParents = new Set<string>();
  const children: FlowTaskEntry[] = [];
  topItems.forEach((top, i) => {
    const hasMoreTop = i < topItems.length - 1;
    top.entry.depth = 0; top.entry.isLastChild = !hasMoreTop;
    children.push(top.entry);
    const shouldAttachSubs = Boolean(top.nodeId && lastTopIdxByNodeId.get(top.nodeId) === i);
    const subs = shouldAttachSubs ? (subByParent.get(top.nodeId!) ?? []) : [];
    if (shouldAttachSubs && subs.length > 0) attachedParents.add(top.nodeId!);
    subs.forEach((sub, j) => {
      sub.entry.depth = 1; sub.entry.isLastChild = j === subs.length - 1; sub.entry.parentHasMoreSiblings = hasMoreTop;
      children.push(sub.entry);
    });
  });
  for (const [parentId, subs] of subByParent.entries()) {
    if (attachedParents.has(parentId)) continue;
    subs.forEach((sub, j) => {
      sub.entry.depth = 1; sub.entry.isLastChild = j === subs.length - 1; sub.entry.parentHasMoreSiblings = false;
      children.push(sub.entry);
    });
  }
  return children;
}

export function describeFlowStatusAndAction(input: {
  status: string; resumable?: boolean; rejectedAudit?: boolean; coordinatorOnlyWaiting?: boolean;
  pendingVerification?: readonly string[]; questionsForUser?: readonly string[]; remoteOwnerPid?: number | null;
}): FlowStatusDescriptor {
  const s = input.status, pending = input.pendingVerification ?? [], qs = input.questionsForUser ?? [];
  if (s === "completed" && input.rejectedAudit) {
    return { text: "✓ 审查完成（发现阻断项）", short: "审查阻断", color: "warning", nextAction: "审查发现阻断项，待主会话处理" };
  }
  if (s === "completed" && pending.length > 0) {
    return { text: "◐ 已完成（待验证）", short: "待验证", color: "warning", nextAction: `已完成（待验证: ${pending[0]}）` };
  }
  if (s === "running") {
    return {
      text: input.remoteOwnerPid ? `● 执行中 (pid=${input.remoteOwnerPid})` : "● 执行中",
      short: input.remoteOwnerPid ? "外窗运行" : "运行中",
      color: "accent",
      nextAction: input.remoteOwnerPid ? `在另一窗口运行 (pid=${input.remoteOwnerPid})` : "后台执行中",
    };
  }
  if (s === "waiting_input") {
    if (input.coordinatorOnlyWaiting) {
      return { text: "? 待主控确认", short: "主控确认", color: "accent", nextAction: qs[0] ?? "等待总秘书确认" };
    }
    return { text: "? 待你确认", short: "待确认", color: "warning", nextAction: qs[0] ?? "等待主会话回复" };
  }
  if (s === "interrupted") {
    return { text: "⏸ 中断可续跑", short: "中断", color: "warning", nextAction: input.resumable !== false ? "已中断，可续跑或取消" : "已中断" };
  }
  if (s === "completed") return { text: "✓ 已完成", short: "已完成", color: "success", nextAction: "已完成" };
  if (s === "violation") return { text: "✕ 越界拦截", short: "越界", color: "error", nextAction: "越界已拦截，请检查修改范围" };
  if (s === "blocked" || s === "rejected_max_rounds" || s === "stagnated" || s === "aborted_by_supervisor") {
    return { text: "! 需你介入", short: "需介入", color: "warning", nextAction: input.resumable ? "已暂停，可续跑或调整" : "已中止，需调整后重试" };
  }
  if (s === "failed") {
    return { text: "✕ 异常中止", short: "异常", color: "error", nextAction: input.resumable ? "异常中止，可续跑或取消" : "异常中止" };
  }
  if (s === "cancelled") {
    return { text: "⏹ 已取消", short: "已取消", color: "muted", nextAction: input.resumable ? "已取消，可重新发起或续跑" : "已取消" };
  }
  return { text: "○ 空闲", short: "空闲", color: "muted", nextAction: "待命" };
}

export const compactTaskStatus = (
  snap: Pick<FlowRoomSnapshot, "status" | "stages" | "remoteOwnerPid" | "graphSnapshot">,
  pendingCount: number,
): { text: string; short: string; color: string } => {
  const d = describeFlowStatusAndAction({
    status: snap.status,
    coordinatorOnlyWaiting: isCoordinatorOnlyWaiting(snap),
    rejectedAudit: snap.status === "completed" && snap.stages.at(-1)?.envelope?.verdict === "rejected",
    pendingVerification: pendingCount > 0 ? ["pending"] : [],
    remoteOwnerPid: snap.remoteOwnerPid,
  });
  return { text: d.text, short: d.short, color: d.color };
};

export function renderTaskRowLine(
  item: FlowTaskEntry, selected: boolean, showProject: boolean, width: number, fg: (c: string, s: string) => string,
): string {
  const pen = createUiPen({ fg });
  return renderTaskEntryRows(item, selected, showProject, width, pen, true)[0]!;
}

export function renderTaskEntryRows(
  item: FlowTaskEntry,
  selected: boolean,
  showProject: boolean,
  width: number,
  pen: UiPen,
  singleLine = false,
): string[] {
  const w = Math.max(12, width);
  const mark = selected ? pen.fg("accent", "❯ ") : "  ";
  if (item.kind === "specialist") {
    const branch = item.isLastChild ? "└─" : "├─";
    const indent = (item.depth ?? 0) > 0 ? (item.parentHasMoreSiblings ? " │  " : "    ") : " ";
    const st = resolveSpecialistBadge(item.snap!, item.stage, item.node);
    const dur = item.stage ? formatDurationChinese(item.stage.startedAt, item.stage.endedAt) : "";
    const rightPlain = dur && w >= 36 ? `${st.label} ${dur}` : st.label;
    const tagW = Bun.stringWidth(rightPlain);
    const leftBudget = Math.max(8, w - tagW - 1);
    const label = item.specialistLabel ?? friendlyRoleLabel(item.stage?.roleId ?? item.node?.role ?? "专员");
    const liveHint = item.stage?.activeTool && w >= 42 ? ` · ${item.stage.activeTool}` : "";
    const rawLeft = `${mark}${pen.dim(`${indent}${branch}`)} ${pen.fg(st.color, st.glyph)} ${selected ? pen.strong("accent", label) : label}${liveHint ? pen.fg("accent", liveHint) : ""}`;
    const left = padLeftCell(truncateDisplay(rawLeft, leftBudget), leftBudget);
    const rightStyled = dur && w >= 36
      ? `${pen.fg(st.color, st.label)} ${pen.dim(dur)}`
      : pen.fg(st.color, st.label);
    return [padLeftCell(`${left} ${selected ? pen.fg("accent", rightPlain) : rightStyled}`, w)];
  }
  const snap = item.snap!;
  const st = compactTaskStatus(snap, item.pendingItems.length);
  const icon = snap.status === "running" ? "●" : snap.status === "waiting_input" ? "?" : snap.status === "completed" ? (item.pendingItems.length ? "◐" : "✓") : snap.status === "interrupted" || snap.status === "cancelled" ? "⏸" : "!";
  const tag = `[${st.short}]`;
  const tagW = Bun.stringWidth(tag);
  const leftBudget = Math.max(8, w - tagW - 1);
  const projMaxW = Math.min(18, Math.max(8, Math.floor(leftBudget * 0.36)));
  const projSuffix = singleLine && showProject && leftBudget >= 24 ? ` · ${truncateDisplay(item.projectLabel, projMaxW)}` : "";
  const goalBudget = Math.max(6, leftBudget - 4 - Bun.stringWidth(projSuffix));
  const goalText = truncateDisplay(snap.goal || "(未命名任务)", goalBudget);
  const styledGoal = selected ? pen.strong("accent", goalText) : pen.bold(goalText);
  const line1Left = padLeftCell(`${mark}${pen.fg(st.color, icon)} ${styledGoal}${projSuffix ? pen.dim(projSuffix) : ""}`, leftBudget);
  const line1 = padLeftCell(`${line1Left} ${selected ? pen.strong("accent", tag) : pen.fg(st.color, tag)}`, w);
  if (singleLine || w < 30) return [line1];

  const rows = [line1];
  const activity = summarizeCurrentTaskActivity(snap, item.pendingItems, friendlyRoleLabel);
  const subBudget = Math.max(8, w - 4);
  rows.push(padLeftCell(`    ${pen.fg(activity.tone, truncateDisplay(activity.text, subBudget))}`, w));

  if (w >= 36) {
    const metrics = summarizeSnapshotMetrics(snap);
    const dur = formatDurationChinese(snap.startedAt, snap.endedAt);
    const age = formatRelativeAge(snap.updatedAt ?? snap.endedAt ?? snap.startedAt);
    const cost = formatCostUsd(metrics.costUsd);
    const metaParts = [
      ...(showProject ? [truncateDisplay(item.projectLabel, 14)] : []),
      `${metrics.executedCalls} 步`,
      ...(dur ? [dur] : []),
      ...(cost ? [cost] : []),
      ...(age ? [age] : []),
    ];
    rows.push(padLeftCell(`    ${pen.dim(truncateDisplay(metaParts.join(pen.sep), subBudget))}`, w));
  }
  return rows;
}

export function renderTaskRosterWindow(
  items: readonly FlowTaskEntry[],
  selectedIdx: number,
  showProject: boolean,
  width: number,
  budget: number,
  pen: UiPen,
): string[] {
  if (items.length === 0 || budget <= 0) return [];
  const compact = budget <= 10 || width < 32;
  const cache = new Map<number, string[]>();
  const at = (i: number): string[] => {
    let r = cache.get(i);
    if (!r) {
      r = renderTaskEntryRows(items[i]!, i === selectedIdx, showProject, width, pen, compact);
      cache.set(i, r);
    }
    return r;
  };
  const sel = Math.max(0, Math.min(items.length - 1, selectedIdx));
  let start = sel, end = sel + 1, used = at(sel).length;
  if (used > budget) return at(sel).slice(0, budget);
  for (let grew = true; grew;) {
    grew = false;
    if (end < items.length && used + at(end).length <= budget) { used += at(end).length; end++; grew = true; }
    if (start > 0 && used + at(start - 1).length <= budget) { start--; used += at(start).length; grew = true; }
  }
  for (let markers = Number(start > 0) + Number(end < items.length); used + markers > budget && start < end; markers = Number(start > 0) + Number(end < items.length)) {
    if (end - 1 > sel) { end--; used -= at(end).length; }
    else if (start < sel) { used -= at(start).length; start++; }
    else break;
  }
  const out: string[] = [];
  if (start > 0 && used < budget) out.push(padLeftCell(pen.dim(`  … 上方还有 ${start} 项`), width));
  for (let i = start; i < end; i++) out.push(...at(i));
  if (end < items.length && out.length < budget) out.push(padLeftCell(pen.dim(`  … 下方还有 ${items.length - end} 项`), width));
  return out.slice(0, budget);
}


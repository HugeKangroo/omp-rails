import path from "node:path";
import type { FlowGraphNodeView, FlowGraphSnapshot, NodeStatus } from "../core/graph-types.ts";
import type { ObservedToolCall } from "../core/types.ts";
import type { FlowRoomSnapshot } from "../flow/state.ts";
import { padLeftCell, truncateDisplay, wrapPlainText } from "./kit.ts";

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
      out.push(...wrapPlainText(`   scope: ${n.writableScope.join(", ")}`, Math.max(16, rightW - 2), 2));
    }
  }
  if (graph.mergedRef) {
    const sha = graph.mergedCommitSha ? ` (${graph.mergedCommitSha.slice(0, 12)})` : "";
    out.push(` 交付引用: ${graph.mergedRef}${sha}`);
  }
  return out;
}

export interface FlowTaskEntry {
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

const FRIENDLY_ROLE_NAMES: Record<string, string> = {
  dev: "开发专员",
  qa: "测试专员",
  reviewer: "审查专员",
  planner: "规划专员",
  algo: "算法专员",
  vision: "视觉诊断",
  worker: "执行专员",
  verifier: "核验专员",
  coordinator: "总秘书",
};

export function friendlyRoleLabel(roleId: string, roleName?: string): string {
  const cleanName = roleName?.trim();
  if (cleanName && cleanName.toLowerCase() !== roleId.toLowerCase()) return cleanName;
  return FRIENDLY_ROLE_NAMES[roleId.toLowerCase()] ?? roleId;
}

export function friendlySpecialistStatus(status: string): { glyph: string; label: string; color: string } {
  if (status === "running") return { glyph: "●", label: "处理中", color: "accent" };
  if (status === "waiting_input" || status === "needs_input") return { glyph: "?", label: "等你拍板", color: "warning" };
  if (status === "completed" || status === "succeeded") return { glyph: "✓", label: "已交付", color: "success" };
  if (status === "failed" || status === "violation") return { glyph: "✕", label: "出错", color: "error" };
  if (status === "blocked") return { glyph: "!", label: "卡住", color: "warning" };
  if (status === "cancelled") return { glyph: "⏹", label: "已中止", color: "muted" };
  if (status === "skipped") return { glyph: "↷", label: "已跳过", color: "muted" };
  return { glyph: "○", label: "排队中", color: "muted" };
}

export function describeToolCallPlain(call: ObservedToolCall): string {
  const mark = call.isError ? "✕" : "✓";
  const raw = (call.summary ?? "").trim();
  if (raw) {
    const clean = raw
      .replace(/^read\s+/i, "查看 ")
      .replace(/^write\s+/i, "写入 ")
      .replace(/^edit\s+/i, "修改 ")
      .replace(/^bash\s+/i, "执行命令 ")
      .replace(/^(?:grep|rg|find)\s+/i, "检索 ");
    return `${mark} ${clean}`;
  }
  const name = call.toolName.toLowerCase();
  const target = call.touchedPaths[0] ? ` ${path.basename(call.touchedPaths[0])}` : "";
  if (name === "read") return `${mark} 查看文件${target}`;
  if (name === "write") return `${mark} 写入文件${target}`;
  if (name === "edit") return `${mark} 修改文件${target}`;
  if (name === "bash") return `${mark} 执行终端命令`;
  if (name === "grep" || name === "find") return `${mark} 检索项目文件`;
  return `${mark} 调用 ${call.toolName}${target}`;
}

export function formatDurationChinese(startedAt?: string | null, endedAt?: string | null): string {
  if (!startedAt) return "";
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return "";
  const endMs = endedAt ? Date.parse(endedAt) : Date.now();
  const sec = Math.max(0, Math.round(((Number.isFinite(endMs) ? endMs : Date.now()) - startMs) / 1000));
  if (sec < 60) return `${sec}秒`;
  const min = Math.floor(sec / 60), rem = sec % 60;
  if (min < 60) return rem > 0 ? `${min}分${rem}秒` : `${min}分`;
  const hr = Math.floor(min / 60), remMin = min % 60;
  return remMin > 0 ? `${hr}小时${remMin}分` : `${hr}小时`;
}

function formatSilenceHint(updatedAt?: string | null, status?: string): string {
  if (status !== "running" || !updatedAt) return "";
  const ts = Date.parse(updatedAt);
  if (!Number.isFinite(ts)) return "";
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 15) return "";
  if (sec < 60) return ` · 最近动态 ${sec}秒前`;
  return ` · 已静默 ${Math.floor(sec / 60)}分${sec % 60}秒`;
}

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
  if (snap.status === "waiting_input") return isCoordinatorOnlyWaiting(snap) ? 2 : 0;
  const rejectedAudit = snap.status === "completed" && snap.stages.at(-1)?.envelope?.verdict === "rejected";
  if (
    rejectedAudit
    || ["failed", "violation", "interrupted", "blocked", "rejected_max_rounds", "stagnated", "aborted_by_supervisor"].includes(snap.status)
  ) {
    return 1;
  }
  if (snap.status === "running") return 2;
  if (snap.status === "completed" && pendingCount > 0) return 3;
  if (snap.status === "completed") return 4;
  return 5;
}

export function extractSpecialistEntries(parent: FlowTaskEntry): FlowTaskEntry[] {
  const snap = parent.snap;
  if (!snap) return [];
  const graphNodes = snap.graphSnapshot?.nodes ?? [];
  const nodeById = new Map(graphNodes.map((n) => [n.nodeId, n]));
  const nodeByStageId = new Map<string, FlowGraphNodeView>();
  for (const n of graphNodes) if (n.activeStageId) nodeByStageId.set(n.activeStageId, n);

  const matchNodeForStage = (st: FlowStageState): FlowGraphNodeView | undefined => {
    const byActive = st.stageId ? nodeByStageId.get(st.stageId) : undefined;
    if (byActive) return byActive;
    const byEnv = st.envelope?.nodeId ? nodeById.get(st.envelope.nodeId) : undefined;
    if (byEnv) return byEnv;
    if (st.stageId && nodeById.has(st.stageId)) return nodeById.get(st.stageId);
    if (st.stageId) {
      const byPrefix = graphNodes.find((n) => st.stageId.startsWith(`${n.nodeId}-`));
      if (byPrefix) return byPrefix;
    }
    return undefined;
  };

  type RawEntry = { entry: FlowTaskEntry; nodeId?: string; spawnedByNodeId?: string };
  const rawEntries: RawEntry[] = [];
  const roleTotals = new Map<string, number>();
  for (const st of snap.stages) roleTotals.set(st.roleId, (roleTotals.get(st.roleId) ?? 0) + 1);
  const coveredNodes = new Set<string>();
  const unmatchedStageRoles = new Set<string>();

  for (const st of snap.stages) {
    const matched = matchNodeForStage(st);
    const spawnedBy = matched?.spawnedByNodeId;
    if (!matched && !spawnedBy) unmatchedStageRoles.add(st.roleId);
    if (st.stageId) coveredNodes.add(st.stageId);
    if (matched) coveredNodes.add(matched.nodeId);
    const base = friendlyRoleLabel(st.roleId, st.roleName);
    const label = !spawnedBy && (roleTotals.get(st.roleId) ?? 0) > 1 ? `${base}（第${st.round}轮）` : base;
    rawEntries.push({
      nodeId: matched?.nodeId ?? st.envelope?.nodeId ?? st.stageId, spawnedByNodeId: spawnedBy,
      entry: {
        key: `${parent.key}::stage::${st.stageId}`, kind: "specialist", cwd: parent.cwd, projectLabel: parent.projectLabel,
        isCurrentProject: parent.isCurrentProject, snap, targetIdx: parent.targetIdx, stage: st,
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
        isCurrentProject: parent.isCurrentProject, snap, targetIdx: parent.targetIdx, node,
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
    return { text: "✓ 审查完成（发现阻断项）", short: "审查阻断", color: "warning", nextAction: "审查发现阻断项，请查看详情并在 /coord 处理" };
  }
  if (s === "completed" && pending.length > 0) {
    return { text: "◐ 已完成（待验证）", short: "待验证", color: "warning", nextAction: `已完成（待验证: ${pending[0]}）` };
  }
  if (s === "running") {
    return {
      text: input.remoteOwnerPid ? `● 执行中 (pid=${input.remoteOwnerPid})` : "● 执行中",
      short: input.remoteOwnerPid ? "外窗运行" : "运行中",
      color: "accent",
      nextAction: input.remoteOwnerPid ? `在另一窗口运行 (pid=${input.remoteOwnerPid})` : "后台执行中 (/flow 查看详情)",
    };
  }
  if (s === "waiting_input") {
    if (input.coordinatorOnlyWaiting) {
      return { text: "? 待主控确认", short: "主控确认", color: "accent", nextAction: `等待总秘书确认: ${qs[0] ?? "无需你操作，总秘书处理中"}` };
    }
    return { text: "? 待你确认", short: "待确认", color: "warning", nextAction: `待你答复: ${qs[0] ?? "请在 /coord 中回复确认"}` };
  }
  if (s === "interrupted") {
    return { text: "⏸ 中断可续跑", short: "中断", color: "warning", nextAction: input.resumable !== false ? "需介入: 可在 /coord 续跑或 /flow cancel 取消" : "已中断" };
  }
  if (s === "completed") return { text: "✓ 已完成", short: "已完成", color: "success", nextAction: "已完成" };
  if (s === "violation") return { text: "✕ 越界拦截", short: "越界", color: "error", nextAction: "越界已拦截: 检查修改范围后在 /coord 重新发起" };
  if (s === "blocked" || s === "rejected_max_rounds" || s === "stagnated" || s === "aborted_by_supervisor") {
    return { text: "! 需你介入", short: "需介入", color: "warning", nextAction: input.resumable ? "需介入: 可在 /coord 续跑或 /flow cancel 取消" : "已中止需处理: 查看说明并在 /coord 调整后重试" };
  }
  if (s === "failed") {
    return { text: "✕ 异常中止", short: "异常", color: "error", nextAction: input.resumable ? "需介入: 可在 /coord 续跑或 /flow cancel 取消" : "已中止需处理: 查看说明并在 /coord 调整后重试" };
  }
  if (s === "cancelled") {
    return { text: "⏹ 已取消", short: "已取消", color: "muted", nextAction: input.resumable ? "需介入: 可在 /coord 续跑或 /flow cancel 取消" : "已取消" };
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
  item: FlowTaskEntry, selected: boolean, showProject: boolean, width: number, pendingCount: number, fg: (c: string, s: string) => string,
): string {
  const mark = selected ? "❯ " : "  ";
  if (item.kind === "specialist") {
    const branch = item.isLastChild ? "└─" : "├─";
    const indent = (item.depth ?? 0) > 0 ? (item.parentHasMoreSiblings ? " │  " : "    ") : " ";
    const status = item.stage
      ? (item.stage.status === "ready" ? "succeeded" : item.stage.status)
      : (item.node?.status ?? "pending");
    const isCoordNode = (item.node?.escalationTarget ?? item.stage?.envelope?.escalationTarget) === "coordinator" && !item.node?.humanOptions?.length;
    const st = (status === "waiting_input" || status === "needs_input") && isCoordNode
      ? { glyph: "?", label: "主控确认", color: "accent" }
      : friendlySpecialistStatus(status);
    const rightTag = st.label;
    const tagW = Bun.stringWidth(rightTag);
    const leftBudget = Math.max(8, width - tagW - 1);
    const label = item.specialistLabel ?? friendlyRoleLabel(item.stage?.roleId ?? item.node?.role ?? "专员");
    const rawLeft = `${mark}${indent}${branch} ${st.glyph} ${label}`;
    const left = padLeftCell(truncateDisplay(rawLeft, leftBudget), leftBudget);
    const row = `${left} ${rightTag}`;
    return selected ? fg("accent", padLeftCell(row, width)) : `${left} ${fg(st.color, rightTag)}`;
  }
  const snap = item.snap!;
  const st = compactTaskStatus(snap, pendingCount);
  const tag = `[${st.short}]`;
  const tagW = Bun.stringWidth(tag);
  const leftBudget = Math.max(8, width - tagW - 1);
  const projSuffix = showProject && leftBudget >= 24 ? ` · ${truncateDisplay(item.projectLabel, 10)}` : "";
  const goalBudget = Math.max(6, leftBudget - Bun.stringWidth(mark) - Bun.stringWidth(projSuffix));
  const title = `${mark}${truncateDisplay(snap.goal || "(未命名任务)", goalBudget)}${projSuffix}`;
  const left = padLeftCell(truncateDisplay(title, leftBudget), leftBudget);
  return selected ? fg("accent", padLeftCell(`${left} ${tag}`, width)) : `${left} ${fg(st.color, tag)}`;
}

function buildSpecialistPreviewLines(
  item: FlowTaskEntry, width: number, opts?: { inDetail?: boolean; multiProject?: boolean },
): string[] {
  const snap = item.snap!, st = item.stage, node = item.node;
  const label = item.specialistLabel ?? friendlyRoleLabel(st?.roleId ?? node?.role ?? "专员", st?.roleName);
  const rawStatus = st
    ? (st.status === "ready" ? "succeeded" : st.status)
    : (node?.status ?? "pending");
  const isCoordNode = (node?.escalationTarget ?? st?.envelope?.escalationTarget) === "coordinator" && !node?.humanOptions?.length;
  const badge = (rawStatus === "waiting_input" || rawStatus === "needs_input") && isCoordNode
    ? { glyph: "?", label: "主控确认", color: "accent" }
    : friendlySpecialistStatus(rawStatus);
  const dur = st ? formatDurationChinese(st.startedAt, st.endedAt) : "";
  const qs = st?.envelope?.questionsForUser?.length
    ? st.envelope.questionsForUser
    : (node?.questionsForUser ?? []);
  const out: string[] = [
    ...wrapPlainText(`专员: ${label}`, width, 2),
    ...(node?.spawnedByNodeId ? wrapPlainText(`隶属单兵: ${node.spawnedByNodeId}`, width, 2) : []),
    ...wrapPlainText(`所属任务: ${snap.goal || "(未命名任务)"}`, width, 2),
    `状态: ${badge.glyph} ${badge.label}${dur ? ` · ${rawStatus === "running" ? "已耗时" : "耗时"} ${dur}` : ""}`,
  ];
  if (st?.activeTool) out.push(...wrapPlainText(`当前正在: ${st.activeTool}`, width, 2));
  if (st?.hostError) out.push(...wrapPlainText(`异常说明: ${st.hostError}`, width, 3));
  out.push("─".repeat(Math.min(28, width)));
  if (qs.length > 0 && isCoordNode) {
    out.push("待总秘书确认（无需你操作）:");
    for (const q of qs.slice(0, 4)) out.push(...wrapPlainText(`  ? ${q}`, width, 3));
  } else if (qs.length > 0) {
    out.push("需要你拍板:");
    for (const q of qs.slice(0, 4)) out.push(...wrapPlainText(`  ? ${q}`, width, 3));
    const replyHint = opts?.multiProject
      ? `按 Esc 回主聊天框回复，例如：“[${item.projectLabel}] 你的决定”`
      : "按 Esc 关闭窗口回到主聊天框直接回答即可";
    out.push(...wrapPlainText(`  如何回复: ${replyHint}`, width, 2));
  } else if (rawStatus === "running" || snap.status === "running") {
    out.push(...wrapPlainText("是否需要你: 无需操作 — 后台运行中，随时可按 Esc 关闭窗口，不会中断任务", width, 2));
  } else {
    out.push(`是否需要你: 无需操作（本阶段已${badge.label}）`);
  }
  const calls = st?.calls ?? [];
  out.push("", `刚才做了什么 (${calls.length} 步):`);
  if (calls.length === 0) {
    out.push(rawStatus === "pending" ? "  排队等待上游专员交付" : "  (尚无工具操作记录)");
  } else {
    for (const c of calls.slice(-5)) out.push(...wrapPlainText(`  ${describeToolCallPlain(c)}`, width, 2));
  }
  const artifacts = st?.envelope?.artifacts?.map((a) => a.path) ?? [];
  if (artifacts.length > 0) out.push(...wrapPlainText(`产出文件: ${artifacts.slice(-5).join(", ")}`, width, 2));
  if (st?.envelope?.deletedFiles?.length) out.push(...wrapPlainText(`删除文件: ${st.envelope.deletedFiles.join(", ")}`, width, 2));
  const summary = st?.envelope?.summary ?? st?.envelope?.feedbackForUpstream ?? node?.summary ?? st?.assistantText;
  if (summary) out.push("", "阶段小结:", ...wrapPlainText(summary, width, 4));
  out.push(
    "",
    ...wrapPlainText(
      opts?.inDetail
        ? "可用操作: 2 看完整对话 · 3 看技术与轨迹 · Ctrl+X 安全中止 · Esc 返回 · ? 帮助"
        : "可用操作: Enter 看完整详情 · d 看技术与轨迹 · Esc 关闭(不中断任务) · ? 帮助",
      width,
      2,
    ),
  );
  return out;
}

export function buildTaskPreviewLines(
  item: FlowTaskEntry | undefined, rightW: number, pendingItems: string[],
  opts?: { inDetail?: boolean; multiProject?: boolean },
): string[] {
  const w = Math.max(16, rightW);
  if (!item || !item.snap) {
    return [
      "当前项目暂无协作任务",
      "─".repeat(Math.min(28, w)),
      ...wrapPlainText("本窗口只用于查看后台进度，所有对话和派单都在主聊天框进行。", w, 3),
      "",
      ...wrapPlainText("如何开始: 按 Esc 关闭窗口回到主聊天框，直接描述你的目标即可。", w, 3),
      ...wrapPlainText("查看其他项目: 按 Tab 切换到「所有项目」列表。", w, 2),
    ];
  }
  if (item.kind === "specialist") return buildSpecialistPreviewLines(item, w, opts);
  const snap = item.snap, coordOnlyWait = isCoordinatorOnlyWaiting(snap);
  const waitingNodes = (snap.graphSnapshot?.nodes ?? []).filter((n) => n.status === "waiting_input");
  const userQs = waitingNodes.length > 0
    ? waitingNodes.filter((n) => !(n.escalationTarget === "coordinator" && !n.humanOptions?.length)).flatMap((n) => n.questionsForUser ?? [])
    : (!coordOnlyWait ? (snap.stages.at(-1)?.envelope?.questionsForUser ?? []) : []);
  const coordQs = waitingNodes.length > 0
    ? waitingNodes.filter((n) => n.escalationTarget === "coordinator" && !n.humanOptions?.length).flatMap((n) => n.questionsForUser ?? [])
    : (coordOnlyWait ? (snap.stages.at(-1)?.envelope?.questionsForUser ?? []) : []);
  const desc = describeFlowStatusAndAction({
    status: snap.status, coordinatorOnlyWaiting: coordOnlyWait,
    resumable: ["waiting_input", "interrupted", "failed"].includes(snap.status),
    rejectedAudit: snap.status === "completed" && snap.stages.at(-1)?.envelope?.verdict === "rejected",
    pendingVerification: pendingItems, questionsForUser: userQs.length > 0 ? userQs : coordQs,
    remoteOwnerPid: snap.remoteOwnerPid,
  });
  const dur = formatDurationChinese(snap.startedAt, snap.endedAt);
  const durTag = dur ? ` · ${snap.status === "running" ? "已运行" : "耗时"} ${dur}` : "";
  const silenceTag = formatSilenceHint(snap.updatedAt, snap.status);
  const out: string[] = [
    ...wrapPlainText(`任务: ${snap.goal || "(未填写目标)"}`, w, 3),
    `项目: ${item.projectLabel}`,
    `状态: ${desc.text}${durTag}${silenceTag}`,
  ];
  if (snap.remoteOwnerPid) out.push(...wrapPlainText(`运行位置: 在另一终端窗口运行 (pid=${snap.remoteOwnerPid})，此处仅可查看`, w, 2));
  if (snap.reason) out.push(...wrapPlainText(`说明: ${snap.reason}`, w, 3));
  out.push("─".repeat(Math.min(28, w)));

  if (userQs.length > 0) {
    out.push("需要你拍板:");
    for (const q of userQs.slice(0, 3)) out.push(...wrapPlainText(`  ? ${q}`, w, 3));
    const replyHint = opts?.multiProject
      ? `按 Esc 回主聊天框回复，例如：“[${item.projectLabel}] 你的决定”`
      : "按 Esc 关闭窗口回到主聊天框直接回复即可";
    out.push(...wrapPlainText(`  如何回复: ${replyHint}`, w, 2));
  } else if (coordQs.length > 0) {
    out.push("待总秘书确认（无需你操作）:");
    for (const q of coordQs.slice(0, 3)) out.push(...wrapPlainText(`  ? ${q}`, w, 3));
  } else if (pendingItems.length > 0) {
    out.push(`待验证项 (${pendingItems.length}):`);
    for (const p of pendingItems.slice(0, 3)) out.push(...wrapPlainText(`  - ${p}`, w, 2));
  } else if (snap.status === "running") {
    out.push(...wrapPlainText("是否需要你: 无需操作 — 后台运行中，随时可按 Esc 关闭窗口，不会中断任务", w, 2));
  } else {
    out.push(...wrapPlainText(`是否需要你: ${desc.nextAction}`, w, 2));
  }

  const stageSummary = snap.stages.length > 0
    ? snap.stages.map((s) => `${friendlyRoleLabel(s.roleId, s.roleName)}(${friendlySpecialistStatus(s.status === "ready" ? "succeeded" : s.status).label})`).join(" → ")
    : snap.roleChain.map((r) => friendlyRoleLabel(r)).join(" → ");
  if (stageSummary) out.push("", ...wrapPlainText(`专员进展: ${stageSummary}`, w, 2));

  const curStage = snap.stages.find((s) => s.stageId === snap.activeStageId) ?? snap.stages.at(-1);
  if (curStage?.calls.length) {
    out.push("最近动作:");
    for (const c of curStage.calls.slice(-4)) out.push(...wrapPlainText(`  ${describeToolCallPlain(c)}`, w, 2));
  } else if (curStage?.activeTool) {
    out.push(...wrapPlainText(`最近动作: ${friendlyRoleLabel(curStage.roleId, curStage.roleName)} 正在执行 ${curStage.activeTool}`, w, 2));
  } else if (snap.entries.length > 0) {
    const last = snap.entries.at(-1)!;
    out.push(...wrapPlainText(`最近动态: ${last.speaker} — ${last.text}`, w, 2));
  }

  const artifacts = [...new Set(snap.stages.flatMap((s) => s.envelope?.artifacts?.map((a) => a.path) ?? []))];
  if (artifacts.length > 0) out.push(...wrapPlainText(`已产出文件: ${artifacts.slice(-4).join(", ")}`, w, 2));

  out.push("", ...wrapPlainText(`下一步: ${desc.nextAction}`, w, 2));
  out.push(
    ...wrapPlainText(
      opts?.inDetail
        ? "可用操作: 2 看对话记录 · 3 看技术与轨迹 · Ctrl+X 安全中止 · Esc 返回 · ? 帮助"
        : "可用操作: Enter 看完整详情 · d 看技术与轨迹 · Esc 关闭(不中断任务) · ? 帮助",
      w,
      2,
    ),
  );
  return out;
}


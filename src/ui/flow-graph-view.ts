import type { FlowGraphNodeView, FlowGraphSnapshot, NodeStatus } from "../core/graph-types.ts";
import { auditDecisionTrail } from "../flow/decision-trail.ts";
import type { FlowRoomSnapshot } from "../flow/state.ts";
import { padLeftCell, truncateDisplay, wrapPlainText } from "./kit.ts";

export function nodeStatusGlyph(status: NodeStatus): string {
  if (status === "succeeded") return "✓";
  if (status === "running") return "●";
  if (status === "waiting_input") return "?";
  if (status === "retrying" || status === "invalidated") return "↺";
  if (status === "failed" || status === "violation") return "✕";
  if (status === "blocked") return "!";
  if (status === "skipped") return "↷";
  if (status === "cancelled") return "⏹";
  return "○";
}

function nodeStatusTone(status: NodeStatus): string {
  if (status === "succeeded") return "success";
  if (status === "running") return "accent";
  if (status === "waiting_input" || status === "retrying" || status === "invalidated" || status === "blocked") return "warning";
  if (status === "failed" || status === "violation") return "error";
  return "muted";
}

const shortSubId = (n: FlowGraphNodeView): string =>
  n.parentGroupId && n.nodeId.startsWith(`${n.parentGroupId}__`) ? n.nodeId.slice(n.parentGroupId.length + 2) : n.nodeId;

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
      .map((w, i) => `${fg("muted", `W${i}[`)}${w.items.map((x) => fg(x.tone, x.text)).join(fg("border", " | "))}${fg("muted", "]")}`)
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
  key: string; kind: "task" | "new_goal"; cwd: string; projectLabel: string; isCurrentProject: boolean;
  snap?: FlowRoomSnapshot; targetIdx?: number;
}
export type FlowDetailTab = "overview" | "timeline" | "trail";

export interface FlowStatusDescriptor { text: string; short: string; color: string; nextAction: string }

export function describeFlowStatusAndAction(input: {
  status: string; resumable?: boolean; rejectedAudit?: boolean;
  pendingVerification?: readonly string[]; questionsForUser?: readonly string[]; remoteOwnerPid?: number | null;
}): FlowStatusDescriptor {
  const s = input.status, pending = input.pendingVerification ?? [], qs = input.questionsForUser ?? [];
  if (s === "completed" && input.rejectedAudit) return { text: "✓ 审查完成（发现阻断项）", short: "审查阻断", color: "warning", nextAction: "审查发现阻断项，请查看详情并在 /coord 处理" };
  if (s === "completed" && pending.length > 0) return { text: "◐ 已完成（待验证）", short: "待验证", color: "warning", nextAction: `已完成（待验证: ${pending[0]}）` };
  if (s === "running") return { text: input.remoteOwnerPid ? `● 执行中 (pid=${input.remoteOwnerPid})` : "● 执行中", short: input.remoteOwnerPid ? "外窗运行" : "运行中", color: "accent", nextAction: input.remoteOwnerPid ? `在另一窗口运行 (pid=${input.remoteOwnerPid})` : "后台执行中 (/flow 查看详情)" };
  if (s === "waiting_input") return { text: "? 待你确认", short: "待确认", color: "warning", nextAction: `待你答复: ${qs[0] ?? "请在 /coord 中回复确认"}` };
  if (s === "interrupted") return { text: "⏸ 中断可续跑", short: "中断", color: "warning", nextAction: input.resumable !== false ? "需介入: 可在 /coord 续跑或 /flow cancel 取消" : "已中断" };
  if (s === "completed") return { text: "✓ 已完成", short: "已完成", color: "success", nextAction: "已完成" };
  if (s === "violation") return { text: "✕ 越界拦截", short: "越界", color: "error", nextAction: "越界已拦截: 检查修改范围后在 /coord 重新发起" };
  if (s === "blocked" || s === "rejected_max_rounds" || s === "stagnated" || s === "aborted_by_supervisor") return { text: "! 需你介入", short: "需介入", color: "warning", nextAction: input.resumable ? "需介入: 可在 /coord 续跑或 /flow cancel 取消" : "已中止需处理: 查看说明并在 /coord 调整后重试" };
  if (s === "failed") return { text: "✕ 异常中止", short: "异常", color: "error", nextAction: input.resumable ? "需介入: 可在 /coord 续跑或 /flow cancel 取消" : "已中止需处理: 查看说明并在 /coord 调整后重试" };
  if (s === "cancelled") return { text: "⏹ 已取消", short: "已取消", color: "muted", nextAction: input.resumable ? "需介入: 可在 /coord 续跑或 /flow cancel 取消" : "已取消" };
  return { text: "○ 空闲", short: "空闲", color: "muted", nextAction: "待命" };
}

export const compactTaskStatus = (snap: Pick<FlowRoomSnapshot, "status" | "stages" | "remoteOwnerPid">, pendingCount: number): { text: string; short: string; color: string } => {
  const d = describeFlowStatusAndAction({
    status: snap.status, rejectedAudit: snap.status === "completed" && snap.stages.at(-1)?.envelope?.verdict === "rejected",
    pendingVerification: pendingCount > 0 ? ["pending"] : [], remoteOwnerPid: snap.remoteOwnerPid,
  });
  return { text: d.text, short: d.short, color: d.color };
};

export function renderTaskRowLine(
  item: FlowTaskEntry, selected: boolean, showProject: boolean, width: number, pendingCount: number, fg: (c: string, s: string) => string,
): string {
  const mark = selected ? "❯ " : "  ";
  if (item.kind === "new_goal") {
    const raw = padLeftCell(`${mark}＋ 给一个新目标`, width);
    return selected ? fg("accent", raw) : fg("success", raw);
  }
  const snap = item.snap!;
  const st = compactTaskStatus(snap, pendingCount);
  const tag = `[${st.short}]`;
  const tagW = Bun.stringWidth(tag);
  const leftBudget = Math.max(10, width - tagW - 1);
  const projSuffix = showProject && leftBudget >= 24 ? ` · ${truncateDisplay(item.projectLabel, 10)}` : "";
  const goalBudget = Math.max(8, leftBudget - Bun.stringWidth(mark) - Bun.stringWidth(projSuffix));
  const title = `${mark}${truncateDisplay(snap.goal || snap.flowId || "(未命名任务)", goalBudget)}${projSuffix}`;
  const left = padLeftCell(truncateDisplay(title, leftBudget), leftBudget);
  return selected ? fg("accent", `${left} ${tag}`) : `${left} ${fg(st.color, tag)}`;
}

export function buildTaskPreviewLines(item: FlowTaskEntry | undefined, rightW: number, pendingItems: string[]): string[] {
  const w = Math.max(16, rightW);
  if (!item || item.kind === "new_goal") {
    return [
      "＋ 给一个新目标",
      "─".repeat(Math.min(28, w)),
      ...wrapPlainText("按 Enter 关闭监控窗并返回聊天框，直接用自然语言描述你要完成的任务。", w, 3),
      "",
      ...wrapPlainText("提示：如果当前是标准 OMP，可先发送 /coord 开启总秘书，或直接输入目标让总秘书接管编排。", w, 3),
    ];
  }
  const snap = item.snap!;
  const qs = snap.graphSnapshot?.nodes.flatMap((n) => n.status === "waiting_input" ? (n.questionsForUser ?? []) : [])
    ?? snap.stages.at(-1)?.envelope?.questionsForUser ?? [];
  const desc = describeFlowStatusAndAction({
    status: snap.status, resumable: ["waiting_input", "interrupted", "failed"].includes(snap.status),
    rejectedAudit: snap.status === "completed" && snap.stages.at(-1)?.envelope?.verdict === "rejected",
    pendingVerification: pendingItems, questionsForUser: qs, remoteOwnerPid: snap.remoteOwnerPid,
  });
  const curStage = snap.stages.find((s) => s.stageId === snap.activeStageId) ?? snap.stages.at(-1);
  const lastEntry = snap.entries.at(-1);
  const activity = curStage?.activeTool
    ? `${curStage.roleId} 正在执行 ${curStage.activeTool}`
    : (curStage ? `${curStage.roleId} [${curStage.status}] · 工具 ${curStage.calls.length} 次` : (lastEntry ? `${lastEntry.speaker}: ${lastEntry.text}` : "暂无活动记录"));
  const artifacts = [...new Set(snap.stages.flatMap((s) => s.envelope?.artifacts?.map((a) => a.path) ?? []))];
  return [
    ...wrapPlainText(`目标: ${snap.goal || "(未填写目标)"}`, w, 3),
    `状态: ${desc.text}`,
    ...wrapPlainText(`项目: ${item.cwd}`, w, 2),
    `Flow: ${snap.flowId ?? "(无)"} · 专员: ${snap.roleChain.join(" → ") || "待命"}`,
    ...(snap.updatedAt ? [`更新: ${snap.updatedAt}`] : []),
    "─".repeat(Math.min(28, w)),
    ...wrapPlainText(`最近活动: ${activity}`, w, 3),
    ...(qs.length > 0 ? ["待你确认:", ...qs.slice(0, 3).flatMap((q) => wrapPlainText(`  ? ${q}`, w, 2))] : []),
    ...(pendingItems.length > 0 ? [`待验证项 (${pendingItems.length}):`, ...pendingItems.slice(0, 3).flatMap((p) => wrapPlainText(`  - ${p}`, w, 2))] : []),
    ...(artifacts.length > 0 ? [...wrapPlainText(`产物: ${artifacts.slice(-4).join(", ")}`, w, 2)] : []),
    ...(snap.reason ? [...wrapPlainText(`说明: ${snap.reason}`, w, 3)] : []),
    "",
    ...wrapPlainText(`下一步: ${desc.nextAction}（按 Enter 查看详情）`, w, 2),
  ];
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

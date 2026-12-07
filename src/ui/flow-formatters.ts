export { expandSearchRoleTokens, friendlyRoleLabel } from "../core/flow-search.ts";
import path from "node:path";
import type { FlowGraphNodeView } from "../core/graph-types.ts";
import type { ObservedToolCall } from "../core/types.ts";
import type { FlowRoomSnapshot } from "../flow/state.ts";
import { resolveActions } from "./overlay-actions.ts";
import { flowFooter } from "./overlay-hints.ts";

export interface UiPen {
  fg: (color: string, text: string) => string;
  bg: (color: string, text: string) => string;
  bold: (text: string) => string;
  strong: (color: string, text: string) => string;
  dim: (text: string) => string;
  muted: (text: string) => string;
  pill: (label: string, active: boolean) => string;
  section: (title: string) => string;
  sep: string;
  dimSep: string;
}

export function createUiPen(theme?: any): UiPen {
  const hasFg = typeof theme?.fg === "function";
  const fg = (color: string, text: string): string => {
    if (!hasFg || !text) return text;
    try { return theme.fg(color, text); } catch {
      try { return color === "dim" ? theme.fg("muted", text) : text; } catch { return text; }
    }
  };
  const bg = (color: string, text: string): string => {
    if (typeof theme?.bg !== "function" || !text) return text;
    try { return theme.bg(color, text); } catch { return text; }
  };
  const bold = (text: string): string => {
    if (!text) return text;
    if (typeof theme?.style === "function") { try { return theme.style("strong", text); } catch {} }
    if (typeof theme?.bold === "function") { try { return theme.bold(text); } catch {} }
    return text;
  };
  const strong = (color: string, text: string): string => bold(fg(color, text));
  const dim = (text: string): string => fg("dim", text);
  const muted = (text: string): string => fg("muted", text);
  const pill = (label: string, active: boolean): string => {
    if (!active) return muted(` ${label} `);
    return typeof theme?.bg === "function" ? bg("selectedBg", strong("accent", ` ${label} `)) : strong("accent", `[${label}]`);
  };
  const section = (title: string): string => strong("accent", title);
  const sep = " · ";
  return { fg, bg, bold, strong, dim, muted, pill, section, sep, dimSep: dim(sep) };
}

const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n));

export function formatLocalClock(iso?: string | null): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatLocalDateTime(iso?: string | null, nowMs = Date.now()): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms), now = new Date(nowMs);
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatRelativeAge(iso?: string | null, nowMs = Date.now()): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const sec = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (sec < 15) return "刚刚";
  if (sec < 60) return `${sec}秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}分前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}小时前`;
  return `${Math.floor(hr / 24)}天前`;
}

export function formatCostUsd(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return "";
  if (costUsd < 0.001) return `$${costUsd.toFixed(4)}`;
  if (costUsd < 1) return `$${costUsd.toFixed(3)}`;
  return `$${costUsd.toFixed(2)}`;
}

export function summarizeSnapshotMetrics(snap: Pick<FlowRoomSnapshot, "stages">): { executedCalls: number; costUsd: number; tokens: number } {
  let executedCalls = 0, costUsd = 0, tokens = 0;
  for (const st of snap.stages) {
    executedCalls += countExecutedToolCalls(st.calls).executed;
    const u = st.envelope?.observedUsage;
    if (u) {
      if (Number.isFinite(u.costUsd)) costUsd += u.costUsd;
      if (Number.isFinite(u.inputTokens)) tokens += u.inputTokens;
      if (Number.isFinite(u.outputTokens)) tokens += u.outputTokens;
    }
  }
  return { executedCalls, costUsd, tokens };
}

export type MonitorInputEvent = {
  kind: "escape" | "next_project" | "prev_project" | "up" | "down" | "scroll_up" | "scroll_down"
    | "drawer" | "cancel_flow" | "enter" | "search" | "tab_1" | "tab_2" | "tab_3" | "confirm_yes" | "confirm_no" | "help";
};

// Compatibility decoder for callers without overlay state. The live overlay
// always dispatches against its actual focus, including the confirmation dialog.
export function parseFlowOverlayInput(data: string, kb?: unknown): MonitorInputEvent | null {
  for (const focus of ["list", "detail", "cancel_confirm"] as const) {
    const id = resolveActions(focus, kb).match(data);
    if (id) return { kind: (id === "quit" ? "escape" : id === "open_trail" ? "tab_3" : id) as MonitorInputEvent["kind"] };
  }
  return null;
}

type FlowStageState = FlowRoomSnapshot["stages"][number];

export function friendlySpecialistStatus(status: string): { glyph: string; label: string; color: string } {
  if (status === "running") return { glyph: "●", label: "处理中", color: "accent" };
  if (status === "waiting_input" || status === "needs_input") return { glyph: "?", label: "等你拍板", color: "warning" };
  if (status === "answered") return { glyph: "✓", label: "已答复", color: "muted" };
  if (status === "completed" || status === "succeeded" || status === "ready") return { glyph: "✓", label: "已交付", color: "success" };
  if (status === "rejected") return { glyph: "↩", label: "已打回", color: "warning" };
  if (status === "failed" || status === "violation") return { glyph: "✕", label: "出错", color: "error" };
  if (status === "blocked") return { glyph: "!", label: "卡住", color: "warning" };
  if (status === "aborted") return { glyph: "⏹", label: "已中止", color: "error" };
  if (status === "cancelled") return { glyph: "⏹", label: "已中止", color: "muted" };
  if (status === "skipped") return { glyph: "↷", label: "已跳过", color: "muted" };
  return { glyph: "○", label: "排队中", color: "muted" };
}

export function isHistoricalNeedsInputStage(
  snap: Pick<FlowRoomSnapshot, "status" | "stages" | "graphSnapshot">,
  stage: FlowStageState | undefined,
  matchedNode?: FlowGraphNodeView,
): boolean {
  if (!stage) return false;
  if (stage.status !== "needs_input" && (stage.status as string) !== "waiting_input") return false;
  const idx = snap.stages.findIndex((s) => s.stageId === stage.stageId);
  if (idx >= 0) {
    const stageNodeId = matchedNode?.nodeId ?? stage.nodeId ?? stage.envelope?.nodeId;
    for (let i = idx + 1; i < snap.stages.length; i++) {
      const later = snap.stages[i]!;
      const laterNodeId = later.nodeId ?? later.envelope?.nodeId;
      if (stageNodeId && laterNodeId) {
        if (laterNodeId === stageNodeId) return true;
      } else if (later.roleId === stage.roleId) {
        return true;
      }
    }
  }
  if (matchedNode) {
    if (matchedNode.status === "cancelled") return false;
    if (matchedNode.status === "running" || matchedNode.status === "succeeded") return true;
    if (matchedNode.status === "waiting_input") return false;
  }
  if (snap.status === "cancelled") return false;
  if (snap.status === "completed" || snap.status === "running") return true;
  return false;
}

export function resolveSpecialistBadge(
  snap: Pick<FlowRoomSnapshot, "status" | "stages" | "graphSnapshot">,
  stage: FlowStageState | undefined,
  node?: FlowGraphNodeView,
): { glyph: string; label: string; color: string; isHistorical: boolean; isCancelledUnanswered: boolean; isCoordNode: boolean; rawStatus: string } {
  const rawStatus = stage
    ? (stage.status === "ready" ? "succeeded" : stage.status)
    : (node?.status ?? "pending");
  const isHistorical = isHistoricalNeedsInputStage(snap, stage, node);
  const stageTarget = stage?.envelope?.escalationTarget;
  const effectiveTarget = stage
    ? (stageTarget ?? (isHistorical ? undefined : node?.escalationTarget))
    : node?.escalationTarget;
  const effectiveHumanOptions = stage
    ? (!isHistorical && Boolean(node?.humanOptions?.length))
    : Boolean(node?.humanOptions?.length);
  const isCoordNode = effectiveTarget === "coordinator" && !effectiveHumanOptions;
  if (isHistorical) {
    return { ...friendlySpecialistStatus("answered"), isHistorical: true, isCancelledUnanswered: false, isCoordNode, rawStatus };
  }
  const isCancelledUnanswered = (rawStatus === "waiting_input" || rawStatus === "needs_input")
    && (snap.status === "cancelled" || node?.status === "cancelled");
  if (isCancelledUnanswered) {
    return { ...friendlySpecialistStatus("cancelled"), isHistorical: false, isCancelledUnanswered: true, isCoordNode, rawStatus: "cancelled" };
  }
  if ((rawStatus === "waiting_input" || rawStatus === "needs_input") && isCoordNode) {
    return { glyph: "?", label: "主控确认", color: "accent", isHistorical: false, isCancelledUnanswered: false, isCoordNode: true, rawStatus };
  }
  return { ...friendlySpecialistStatus(rawStatus), isHistorical: false, isCancelledUnanswered: false, isCoordNode, rawStatus };
}

export function countExecutedToolCalls(calls: readonly ObservedToolCall[]): { executed: number; notExecuted: number } {
  let notExecuted = 0;
  for (const c of calls) if (c.executionOutcome === "not_executed") notExecuted += 1;
  return { executed: calls.length - notExecuted, notExecuted };
}

export function formatToolCallCountLabel(calls: readonly ObservedToolCall[]): string {
  const { executed, notExecuted } = countExecutedToolCalls(calls);
  if (notExecuted > 0) return `已执行 ${executed} 步 · 未执行 ${notExecuted} 步`;
  return `${executed} 步`;
}

export function describeToolCallPlain(call: ObservedToolCall): string {
  const notExec = call.executionOutcome === "not_executed";
  const mark = notExec ? "⊘ 未执行（输出截断）" : call.isError ? "✕" : "✓";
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

export function formatSilenceHint(updatedAt?: string | null, status?: string): string {
  if (status !== "running" || !updatedAt) return "";
  const ts = Date.parse(updatedAt);
  if (!Number.isFinite(ts)) return "";
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 15) return "";
  if (sec < 60) return ` · 最近动态 ${sec}秒前`;
  return ` · 已静默 ${Math.floor(sec / 60)}分${sec % 60}秒`;
}

export function summarizeCurrentTaskActivity(
  snap: FlowRoomSnapshot,
  pendingItems: readonly string[] = [],
  friendlyRole: (roleId: string, roleName?: string) => string = (id, name) => name || id,
): { text: string; tone: string } {
  const curStage = snap.stages.find((s) => s.stageId === snap.activeStageId) ?? snap.stages.at(-1);
  const roleName = curStage ? friendlyRole(curStage.roleId, curStage.roleName) : "";
  if (snap.status === "waiting_input") {
    const waitingNodes = (snap.graphSnapshot?.nodes ?? []).filter((n) => n.status === "waiting_input");
    const q = waitingNodes.flatMap((n) => n.questionsForUser ?? [])[0]
      ?? curStage?.envelope?.questionsForUser?.[0]
      ?? snap.reason;
    if (q) return { text: `? ${q}`, tone: "warning" };
  }
  if (snap.status === "running") {
    if (curStage?.activeTool) return { text: `${roleName ? `${roleName} · ` : ""}⚙ ${curStage.activeTool}`, tone: "accent" };
    const lastCall = curStage?.calls.at(-1);
    if (lastCall) return { text: `${roleName ? `${roleName} · ` : ""}${describeToolCallPlain(lastCall)}`, tone: "muted" };
    if (roleName) return { text: `${roleName} · 正在分析上下文`, tone: "muted" };
    return { text: "准备执行中…", tone: "muted" };
  }
  if (snap.status === "completed") {
    if (pendingItems.length > 0) return { text: `⏳ 待验证: ${pendingItems[0]}`, tone: "warning" };
    const summary = curStage?.envelope?.summary?.trim();
    if (summary) return { text: summary, tone: "muted" };
    const arts = [...new Set(snap.stages.flatMap((s) => s.envelope?.artifacts?.map((a) => a.path) ?? []))];
    if (arts.length > 0) return { text: `产出: ${arts.slice(-3).join(", ")}`, tone: "muted" };
  }
  const errOrReason = curStage?.hostError || snap.reason || curStage?.envelope?.summary || snap.entries.at(-1)?.text;
  if (errOrReason) return { text: errOrReason, tone: snap.status === "failed" || snap.status === "violation" ? "error" : "muted" };
  return { text: snap.roleChain.map((r) => friendlyRole(r)).join(" → ") || "无动态", tone: "muted" };
}

export function computeProjectLabels(cwds: readonly string[]): string[] {
  const splitParts = cwds.map((c) => {
    const clean = (c || "").replaceAll("\\", "/").replace(/\/+$/, "");
    const segs = clean.split("/").filter(Boolean);
    return segs.length > 0 ? segs : [c || "workspace"];
  });
  const depths = cwds.map(() => 1);
  const labelAt = (i: number): string => {
    const segs = splitParts[i]!;
    return segs.slice(-depths[i]!).join("/");
  };
  for (let pass = 0; pass < 8; pass++) {
    const counts = new Map<string, number[]>();
    for (let i = 0; i < cwds.length; i++) {
      const lbl = labelAt(i);
      counts.set(lbl, [...(counts.get(lbl) ?? []), i]);
    }
    let changed = false;
    for (const idxs of counts.values()) {
      if (idxs.length <= 1) continue;
      const distinctCwds = new Set(idxs.map((i) => cwds[i]));
      if (distinctCwds.size <= 1) continue;
      for (const i of idxs) {
        if (depths[i]! < splitParts[i]!.length) {
          depths[i] = depths[i]! + 1;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return cwds.map((_, i) => labelAt(i));
}

export function formatFlowFooterHint(mode: "list" | "detail", inner: number, kb?: unknown): string {
  return flowFooter(resolveActions(mode, kb), inner);
}

export function resolveInitialEntryCursor(selected: {
  kind: string;
  snap?: FlowRoomSnapshot;
  stage?: FlowStageState;
  node?: FlowGraphNodeView;
  specialistLabel?: string;
}): number {
  const entries = selected.snap?.entries ?? [];
  if (selected.kind === "specialist") {
    const stageId = selected.stage?.stageId ?? selected.node?.activeStageId;
    // Role names are not unique. A queued instance cannot own a namesake's entry.
    if (stageId) for (let i = entries.length - 1; i >= 0; i--) if (entries[i]!.stageId === stageId) return i;
    return -1;
  }
  return entries.length - 1;
}

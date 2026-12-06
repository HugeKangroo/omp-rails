export { expandSearchRoleTokens, friendlyRoleLabel } from "../core/flow-search.ts";
import path from "node:path";
import type { FlowGraphNodeView } from "../core/graph-types.ts";
import type { ObservedToolCall } from "../core/types.ts";
import type { FlowRoomSnapshot } from "../flow/state.ts";
import { resolveActions } from "./overlay-actions.ts";
import { flowFooter } from "./overlay-hints.ts";

export type MonitorInputEvent = {
  kind: "escape" | "next_project" | "prev_project" | "up" | "down" | "scroll_up" | "scroll_down"
    | "drawer" | "cancel_flow" | "enter" | "search" | "tab_1" | "tab_2" | "tab_3" | "confirm_yes" | "confirm_no" | "help";
};

// Compatibility decoder for callers without overlay state. The live overlay
// always dispatches against its actual focus, including the confirmation dialog.
export function parseFlowOverlayInput(data: string, kb?: unknown): MonitorInputEvent | null {
  for (const focus of ["list", "detail", "cancel_confirm"] as const) {
    const id = resolveActions(focus, kb).match(data);
    if (id) return { kind: (id === "quit" ? "escape" : id) as MonitorInputEvent["kind"] };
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

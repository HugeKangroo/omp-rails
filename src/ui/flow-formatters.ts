import path from "node:path";
import type { FlowGraphNodeView } from "../core/graph-types.ts";
import type { ObservedToolCall } from "../core/types.ts";
import type { FlowRoomSnapshot } from "../flow/state.ts";
import { decodeTerminalInput, formatHostKeyHint, isHostActionUnbound, matchesHostKeybinding } from "./keymap.ts";

export type MonitorInputEvent = {
  kind: "escape" | "next_project" | "prev_project" | "up" | "down" | "scroll_up" | "scroll_down"
    | "cancel_flow" | "enter" | "search" | "tab_1" | "tab_2" | "tab_3" | "confirm_yes" | "confirm_no" | "help";
};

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

type FlowStageState = FlowRoomSnapshot["stages"][number];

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
  if (status === "answered") return { glyph: "✓", label: "已答复", color: "muted" };
  if (status === "completed" || status === "succeeded") return { glyph: "✓", label: "已交付", color: "success" };
  if (status === "failed" || status === "violation") return { glyph: "✕", label: "出错", color: "error" };
  if (status === "blocked") return { glyph: "!", label: "卡住", color: "warning" };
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

export function formatFlowFooterHint(mode: "list" | "detail", inner: number, kb?: any): string {
  const upK = formatHostKeyHint(kb, "tui.select.up", "↑");
  const downK = formatHostKeyHint(kb, "tui.select.down", "↓");
  const enterK = formatHostKeyHint(kb, "tui.select.confirm", "Enter");
  const escK = formatHostKeyHint(kb, "tui.select.cancel", "Esc");
  const tabK = formatHostKeyHint(kb, "tui.input.tab", "Tab");
  const pgUp = formatHostKeyHint(kb, "tui.select.pageUp", "PgUp");
  const pgDn = formatHostKeyHint(kb, "tui.select.pageDown", "PgDn");
  const navK = upK || downK ? `${upK}${downK}/jk` : "jk";
  const openK = enterK || "1";
  const scopeK = tabK || "[/]";
  const closeK = escK || "q";
  if (mode === "list") {
    return inner >= 72
      ? `${navK} 选择 · ${openK} 详情 · d 技术 · ${scopeK} 范围 · / 搜 · ? 帮助 · ${closeK} 关闭(不中断任务)`
      : `${navK}选 ${openK}详 ${scopeK}范围 /搜 ?助 ${closeK}关`;
  }
  const scrollK = [upK || downK ? `${upK}${downK}` : "jk", pgUp || pgDn ? `${pgUp}${pgDn}` : ""].filter(Boolean).join("/");
  const backPart = escK ? `${escK} 返回 · q 关闭` : "q 关闭";
  return inner >= 72
    ? `1/2/3 切标签 · ${scrollK} 滚动 · Ctrl+X 安全中止 · ? 帮助 · ${backPart}`
    : `1/2/3签 Ctrl+X止 ?助 ${escK ? `${escK}返 ` : ""}q关`;
}

export function resolveInitialEntryCursor(selected: {
  kind: string;
  snap?: FlowRoomSnapshot;
  stage?: FlowStageState;
  node?: FlowGraphNodeView;
  specialistLabel?: string;
}): number {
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

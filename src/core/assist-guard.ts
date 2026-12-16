import path from "node:path";
import { isReadOnlyInspectionBash, standaloneCommandName } from "./loop-guard.ts";
import { isHostReadOnlyTool } from "./settings.ts";
import { appendToolNotice, extractDirectWritePaths, isUnexecutedToolResult, LOCAL_FILE_MUTATE_TOOLS } from "./tool-observation.ts";

const COORD_NUDGE_TAG = "[omp-rails coordinator]";
export const HARNESS_TOOL_NAMES = ["dag_run", "dag_control", "dag_apply", "project_audit"] as const;
const HARNESS_TOOL_SET = new Set<string>(HARNESS_TOOL_NAMES);
const ROUTE_A_SOFT_CALLS = 4;
const ROUTE_A_HARD_CALLS = 6;

function harnessCall(toolName: string, ev: any): boolean {
  if (toolName !== "bash") return HARNESS_TOOL_SET.has(toolName);
  const command = ev?.input?.command;
  return typeof command === "string" && HARNESS_TOOL_SET.has(standaloneCommandName(command) ?? "");
}

const appendCoordinatorNotice = (content: unknown, notice: string) => appendToolNotice(content, notice, COORD_NUDGE_TAG);

function formatHardCutReason(kind: "multi_file" | "substantive_cap", count: number, editedCount: number, hasPlan: boolean): string {
  const detail = kind === "multi_file" ? `已超过伴随模式单文件直改上限（涉及 ${count} 个本地文件）` : `已在主会话连续执行 ${count} 次非只读实质操作`;
  const state = hasPlan ? "当前项目已有待处理的后台计划，本次主会话直接操作已拦截" : "本次操作已拦截，当前没有待处理的后台计划";
  const handoff = editedCount > 0
    ? `${state}；此前已直接修改的 ${editedCount} 个本地文件仍保留在当前目录。之前直改不属于后台写回或撤回范围，先核对已有编辑。`
    : `${state}（Git 与非 Git 目录均支持隔离写、联网、浏览器、MCP 与零历史盲审）。`;
  return `${COORD_NUDGE_TAG} ${detail}。${handoff}`
    + (hasPlan ? "请根据已有计划的状态继续处理，切勿在主会话并行直改或连续代办。"
      : '请改用 dag_run（改文件用 template="implement"，外部/浏览器/本地复算用 template="action"，并附清晰 acceptance）；切勿继续在主会话拆步代办。');
}

function pickSoftNotice(canWrite: boolean, nudgeCount: number, editedCount: number, subCalls: number): string | null {
  if (canWrite) {
    return nudgeCount === 0 && subCalls === ROUTE_A_SOFT_CALLS
      ? `${COORD_NUDGE_TAG} 你已在主会话连续执行 ${subCalls} 次实质操作（无隔离与零历史盲审）；修改第 2 个本地文件或第 ${ROUTE_A_HARD_CALLS} 次实质操作会被拦截，请优先派入 dag_run 并附 acceptance。`
      : null;
  }
  const first = nudgeCount === 0 && (editedCount >= 2 || subCalls >= ROUTE_A_HARD_CALLS);
  const esc = nudgeCount >= 1 && subCalls >= ROUTE_A_HARD_CALLS * 2 && subCalls % ROUTE_A_HARD_CALLS === 0;
  if (!first && !esc) return null;
  const reason = editedCount >= 2 && !esc ? `直接修改了 ${editedCount} 个本地文件` : `连续执行了 ${subCalls} 次实质工具调用`;
  const prefix = esc ? `⚠️ ${COORD_NUDGE_TAG} 再次提醒：你仍在主会话${reason}！` : `${COORD_NUDGE_TAG} 你正在主会话${reason}（无流程编排与零历史盲审）；`;
  return `${prefix}请优先派入 dag_run（研究/外部/复算可用 mode="action", retryable=true）并附 acceptance。`;
}

export const isReadOnlyAssistCall = (pi: any, toolName: string, ev: any): boolean =>
  !LOCAL_FILE_MUTATE_TOOLS.has(toolName.toLowerCase()) && (isHostReadOnlyTool(pi, toolName) || isReadOnlyInspectionBash(toolName.toLowerCase(), ev?.input));

export function createAssistDelegationGuard(pi: any, hasPlan: (cwd: string) => boolean) {
  let turnKey = "", nudgeCount = 0, substantiveCalls = 0, anonInFlightSub = 0, webSearchCalls = 0;
  const inFlightSubIds = new Set<string>(), editedPaths = new Set<string>(), inFlightEdits = new Map<string, string[]>(), anonInFlight: string[][] = [];
  const callIdOf = (ev: any): string => (typeof ev?.toolCallId === "string" ? ev.toolCallId : (typeof ev?.id === "string" ? ev.id : ""));
  const reset = (k: string): void => {
    if (turnKey === k) return;
    turnKey = k; nudgeCount = 0; substantiveCalls = 0; anonInFlightSub = 0; webSearchCalls = 0;
    inFlightSubIds.clear(); editedPaths.clear(); inFlightEdits.clear(); anonInFlight.length = 0;
  };
  const release = (ev: any, isMut: boolean, unexecuted: boolean): void => {
    const id = callIdOf(ev);
    if (id) {
      if (inFlightSubIds.delete(id) && isMut) inFlightEdits.delete(id);
      return;
    }
    if (unexecuted) return;
    if (anonInFlightSub > 0) anonInFlightSub -= 1;
    if (isMut && anonInFlight.length > 0) anonInFlight.shift();
  };

  const beforeToolCall = (k: string, ev: any, cwd: string, getCanWrite: () => boolean): { block: true; reason: string } | undefined => {
    reset(k);
    const toolName = String(ev?.toolName ?? "");
    if (!toolName || harnessCall(toolName, ev) || isReadOnlyAssistCall(pi, toolName, ev) || !getCanWrite()) return undefined;
    const isMut = LOCAL_FILE_MUTATE_TOOLS.has(toolName.toLowerCase());
    const incoming = isMut ? extractDirectWritePaths(ev).map((p) => path.resolve(cwd, p)) : [];
    if (isMut) {
      const union = new Set<string>([...editedPaths, ...[...inFlightEdits.values()].flat(), ...anonInFlight.flat(), ...incoming]);
      if (union.size > 1) return { block: true, reason: formatHardCutReason("multi_file", union.size, editedPaths.size, hasPlan(cwd)) };
    }
    const activeSub = substantiveCalls + inFlightSubIds.size + anonInFlightSub;
    if (activeSub >= ROUTE_A_HARD_CALLS - 1) return { block: true, reason: formatHardCutReason("substantive_cap", activeSub + 1, editedPaths.size, hasPlan(cwd)) };
    const id = callIdOf(ev);
    if (id) inFlightSubIds.add(id); else anonInFlightSub += 1;
    if (isMut) { if (id) inFlightEdits.set(id, incoming); else anonInFlight.push(incoming); }
    return undefined;
  };

  const recordResult = (low: string, isMut: boolean, isRo: boolean, failed: boolean, ev: any, cwd: string, getCanWrite: () => boolean): { content: unknown[] } | undefined => {
    if (isMut && !failed) for (const p of extractDirectWritePaths(ev)) editedPaths.add(path.resolve(cwd, p));
    if (isMut && failed) return undefined;
    if (low === "web_search") {
      if (hasPlan(cwd) || failed || ++webSearchCalls !== 6 || nudgeCount > 0) return undefined;
      nudgeCount += 1;
      const next = appendCoordinatorNotice(ev?.content, `${COORD_NUDGE_TAG} 你已连续联网调研 ${webSearchCalls} 次；复杂多源核查请优先派入 dag_run(template="investigate" 或 "swarm_explore") 并附 acceptance。`);
      return next ? { content: next } : undefined;
    }
    if (isRo) return undefined;
    const nextSub = ++substantiveCalls;
    if (hasPlan(cwd)) return undefined;
    const notice = pickSoftNotice(getCanWrite(), nudgeCount, editedPaths.size, nextSub);
    if (!notice) return undefined;
    nudgeCount += 1;
    const next = appendCoordinatorNotice(ev?.content, notice);
    return next ? { content: next } : undefined;
  };

  const afterToolResult = (k: string, ev: any, cwd: string, getCanWrite: () => boolean): { content: unknown[] } | undefined => {
    reset(k);
    const toolName = String(ev?.toolName ?? "");
    if (!toolName) return undefined;
    const details = ev?.details && typeof ev.details === "object" && !Array.isArray(ev.details) ? ev.details as Record<string, unknown> : undefined;
    const unexecuted = isUnexecutedToolResult(details), failed = ev?.isError === true || unexecuted;
    if (harnessCall(toolName, ev)) return undefined;
    const low = toolName.toLowerCase(), isMut = LOCAL_FILE_MUTATE_TOOLS.has(low), isRo = isReadOnlyAssistCall(pi, toolName, ev);
    if (!isRo) release(ev, isMut, unexecuted);
    return unexecuted ? undefined : recordResult(low, isMut, isRo, failed, ev, cwd, getCanWrite);
  };

  return { beforeToolCall, afterToolResult };
}

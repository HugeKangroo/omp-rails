import path from "node:path";
import { extractSafeHarnessCommand, isReadOnlyInspectionBash } from "./loop-guard.ts";
import { isHostReadOnlyTool } from "./settings.ts";
import { appendToolNotice, extractDirectWritePaths, isUnexecutedToolResult, LOCAL_FILE_MUTATE_TOOLS } from "./tool-observation.ts";

const COORD_NUDGE_TAG = "[omp-rails coordinator]";
export const HARNESS_TOOL_NAMES = ["dag_run", "dag_control", "dag_apply", "project_audit"] as const;
const HARNESS_TOOL_SET = new Set<string>(HARNESS_TOOL_NAMES);
const ROUTE_A_SOFT_CALLS = 4;
const UNISOLATED_SOFT_CALLS = 6;

export function isHarnessToolCall(toolName: string, ev: any): boolean {
  if (toolName !== "bash") return HARNESS_TOOL_SET.has(toolName);
  const command = ev?.input?.command;
  return typeof command === "string" && Boolean(extractSafeHarnessCommand(command, HARNESS_TOOL_SET));
}

const appendCoordinatorNotice = (content: unknown, notice: string) => appendToolNotice(content, notice, COORD_NUDGE_TAG);

function formatMultiFileBlockReason(count: number, editedCount: number, hasPlan: boolean): string {
  const detail = `伴随模式每轮只允许直接修改 1 个文件，计入本次将涉及 ${count} 个文件`;
  const prior = editedCount ? `先核对已有编辑。主会话此前直接修改了 ${editedCount} 个文件，后台撤回不会还原这些编辑。` : "";
  const next = hasPlan
    ? "当前项目已有待处理的后台计划，请按计划状态继续，勿并行直改。"
    : '当前没有待处理的后台计划。请把剩余工作一次性拆解为完整的 dag_run 计划并附 acceptance'
      + '（独立模块/查证可并行，用 steps + dependsOn 串联阶段依赖，避免逐个串行派发；单目标可用 template="implement"、本地核验 mode="check" 或 template="action"）。';
  return `${COORD_NUDGE_TAG} 本次直接修改已拦截，未执行。${detail}。主会话仍可用原生只读工具核查。${prior}${next}`;
}

function pickSoftNotice(canWrite: boolean, nudgeCount: number, editedCount: number, subCalls: number): string | null {
  if (canWrite) {
    return nudgeCount === 0 && subCalls === ROUTE_A_SOFT_CALLS
      ? `${COORD_NUDGE_TAG} 伴随模式提醒：本轮已有 ${subCalls} 次工具操作（未拦截）。`
        + "为避免幻觉与漏检，伴随模式默认推荐将实质工作一次性交给 dag_run（steps + dependsOn）拿隔离、并行、校验与零历史盲审；若仅是轻量探查可继续。"
      : null;
  }
  const first = nudgeCount === 0 && (editedCount >= 2 || subCalls >= UNISOLATED_SOFT_CALLS);
  const esc = nudgeCount >= 1 && subCalls >= UNISOLATED_SOFT_CALLS * 2 && subCalls % UNISOLATED_SOFT_CALLS === 0;
  if (!first && !esc) return null;
  const reason = editedCount >= 2 && !esc ? `已直接修改 ${editedCount} 个文件` : `已有 ${subCalls} 次调用未识别为只读`;
  const prefix = `${COORD_NUDGE_TAG} ${esc ? "再次提醒" : "伴随模式提醒"}。本轮${reason}，本次未拦截。`;
  return `${prefix}当前目录无法隔离。只读核查可用 dag_run(template="investigate") 并附 acceptance。写入或外部操作前，请恢复隔离，或选择涵盖输入、产出和校验依赖的可隔离项目目录或 scopeDir。`;
}

export const isReadOnlyAssistCall = (pi: any, toolName: string, ev: any): boolean =>
  !LOCAL_FILE_MUTATE_TOOLS.has(toolName.toLowerCase()) && (isHostReadOnlyTool(pi, toolName) || isReadOnlyInspectionBash(toolName.toLowerCase(), ev?.input));

export function createAssistDelegationGuard(pi: any, hasPlan: (cwd: string, ctx?: any) => boolean) {
  let turnKey = "", nudgeCount = 0, substantiveCalls = 0, webSearchCalls = 0;
  const editedPaths = new Set<string>(), inFlightEdits = new Map<string, string[]>(), anonInFlight: string[][] = [];
  const callIdOf = (ev: any): string => (typeof ev?.toolCallId === "string" ? ev.toolCallId : (typeof ev?.id === "string" ? ev.id : ""));
  const reset = (k: string): void => {
    if (turnKey === k) return;
    turnKey = k; nudgeCount = 0; substantiveCalls = 0; webSearchCalls = 0;
    editedPaths.clear(); inFlightEdits.clear(); anonInFlight.length = 0;
  };
  const releaseEdit = (ev: any, cwd: string, unexecuted: boolean): void => {
    const id = callIdOf(ev);
    if (id) { inFlightEdits.delete(id); return; }
    if (!anonInFlight.length) return;
    const key = extractDirectWritePaths(ev).map((p) => path.resolve(cwd, p)).join("\0");
    const idx = key ? anonInFlight.findIndex((entry) => entry.join("\0") === key) : -1;
    if (idx >= 0) anonInFlight.splice(idx, 1);
    else if (!unexecuted) anonInFlight.shift();
  };

  const beforeToolCall = (k: string, ev: any, cwd: string, getCanWrite: () => boolean, ctx?: any): { block: true; reason: string } | undefined => {
    reset(k);
    const toolName = String(ev?.toolName ?? "");
    if (!toolName || isHarnessToolCall(toolName, ev) || !LOCAL_FILE_MUTATE_TOOLS.has(toolName.toLowerCase()) || !getCanWrite()) return undefined;
    const incoming = extractDirectWritePaths(ev).map((p) => path.resolve(cwd, p));
    const union = new Set<string>([...editedPaths, ...[...inFlightEdits.values()].flat(), ...anonInFlight.flat(), ...incoming]);
    if (union.size > 1) return { block: true, reason: formatMultiFileBlockReason(union.size, editedPaths.size, hasPlan(cwd, ctx)) };
    const id = callIdOf(ev);
    if (id) inFlightEdits.set(id, incoming); else anonInFlight.push(incoming);
    return undefined;
  };

  const recordResult = (low: string, isMut: boolean, isRo: boolean, failed: boolean, ev: any, cwd: string, getCanWrite: () => boolean, ctx?: any): { content: unknown[] } | undefined => {
    if (isMut && !failed) for (const p of extractDirectWritePaths(ev)) editedPaths.add(path.resolve(cwd, p));
    if (isMut && failed) return undefined;
    if (low === "web_search") {
      if (hasPlan(cwd, ctx) || failed || ++webSearchCalls !== 6 || nudgeCount > 0) return undefined;
      nudgeCount += 1;
      const next = appendCoordinatorNotice(ev?.content, `${COORD_NUDGE_TAG} 本轮已联网查询 ${webSearchCalls} 次，可继续只读核查。多源并行调研与交叉核证可用 dag_run(template="investigate" 或 "swarm_explore") 并附 acceptance。`);
      return next ? { content: next } : undefined;
    }
    if (isRo) return undefined;
    const nextSub = ++substantiveCalls;
    if (hasPlan(cwd, ctx)) return undefined;
    const notice = pickSoftNotice(getCanWrite(), nudgeCount, editedPaths.size, nextSub);
    if (!notice) return undefined;
    nudgeCount += 1;
    const next = appendCoordinatorNotice(ev?.content, notice);
    return next ? { content: next } : undefined;
  };

  const afterToolResult = (k: string, ev: any, cwd: string, getCanWrite: () => boolean, ctx?: any): { content: unknown[] } | undefined => {
    reset(k);
    const toolName = String(ev?.toolName ?? "");
    if (!toolName || isHarnessToolCall(toolName, ev)) return undefined;
    const details = ev?.details && typeof ev.details === "object" && !Array.isArray(ev.details) ? ev.details as Record<string, unknown> : undefined;
    const unexecuted = isUnexecutedToolResult(details), failed = ev?.isError === true || unexecuted;
    const low = toolName.toLowerCase(), isMut = LOCAL_FILE_MUTATE_TOOLS.has(low), isRo = isReadOnlyAssistCall(pi, toolName, ev);
    if (isMut) releaseEdit(ev, cwd, unexecuted);
    return unexecuted ? undefined : recordResult(low, isMut, isRo, failed, ev, cwd, getCanWrite, ctx);
  };

  return { beforeToolCall, afterToolResult };
}

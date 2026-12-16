import path from "node:path";
import { isReadOnlyInspectionBash, standaloneCommandName } from "./loop-guard.ts";
import { isHostReadOnlyTool } from "./settings.ts";
import { appendToolNotice, extractDirectWritePaths, isUnexecutedToolResult, LOCAL_FILE_MUTATE_TOOLS } from "./tool-observation.ts";

const COORD_NUDGE_TAG = "[omp-rails coordinator]";
export const HARNESS_TOOL_NAMES = ["dag_run", "dag_control", "dag_apply", "project_audit"] as const;
const HARNESS_TOOL_SET = new Set<string>(HARNESS_TOOL_NAMES);
const ROUTE_A_SOFT_CALLS = 4;
const ROUTE_A_HARD_CALLS = 6;

const QUOTED_HEREDOC_RE = /^(.*?)\s*(<<-?)\s*(?:'([A-Za-z_][A-Za-z0-9_-]*)'|"([A-Za-z_][A-Za-z0-9_-]*)"|\\([A-Za-z_][A-Za-z0-9_-]*))\s*\r?\n([\s\S]*)$/;
function standaloneHarnessCommandName(command: string): string | undefined {
  const direct = standaloneCommandName(command);
  if (direct) return direct;
  const match = QUOTED_HEREDOC_RE.exec(command.trim());
  if (!match) return undefined;
  const headerCmd = standaloneCommandName(match[1]!);
  if (!headerCmd) return undefined;
  const stripTabs = match[2] === "<<-";
  const delim = match[3] ?? match[4] ?? match[5]!;
  const lines = match[6]!.split(/\r?\n/);
  const endIdx = lines.findIndex((line) => (stripTabs ? line.replace(/^\t+/, "") : line) === delim);
  if (endIdx < 0 || lines.slice(endIdx + 1).some((line) => line.trim() !== "")) return undefined;
  return headerCmd;
}
function harnessCall(toolName: string, ev: any): boolean {
  if (toolName !== "bash") return HARNESS_TOOL_SET.has(toolName);
  const command = ev?.input?.command;
  return typeof command === "string" && HARNESS_TOOL_SET.has(standaloneHarnessCommandName(command) ?? "");
}

const appendCoordinatorNotice = (content: unknown, notice: string) => appendToolNotice(content, notice, COORD_NUDGE_TAG);

function formatHardCutReason(kind: "multi_file" | "substantive_cap", count: number, editedCount: number, hasPlan: boolean): string {
  const detail = kind === "multi_file"
    ? `伴随模式每轮只允许直接修改 1 个文件，计入本次将涉及 ${count} 个文件`
    : `本次调用未识别为只读，计为本轮第 ${count} 次。伴随模式从第 ${ROUTE_A_HARD_CALLS} 次起要求转交后台`;
  const prior = editedCount ? `先核对已有编辑。主会话此前直接修改了 ${editedCount} 个文件，后台撤回不会还原这些编辑。` : "";
  const next = hasPlan
    ? "当前项目已有待处理的后台计划，请按计划状态继续，勿并行直改。"
    : '当前没有待处理的后台计划。请用 dag_run 派发后续操作并附 acceptance，改文件用 template="implement"，本地核验或复算用 steps 的 mode="check"，外部操作用 template="action"。';
  return `${COORD_NUDGE_TAG} 本次操作已拦截，未执行。${detail}。主会话仍可用原生只读工具核查。${prior}${next}`;
}

function pickSoftNotice(canWrite: boolean, nudgeCount: number, editedCount: number, subCalls: number): string | null {
  if (canWrite) {
    return nudgeCount === 0 && subCalls === ROUTE_A_SOFT_CALLS
      ? `${COORD_NUDGE_TAG} 伴随模式提醒。本轮已有 ${subCalls} 次调用未识别为只读。第 ${ROUTE_A_HARD_CALLS} 次此类调用或直接修改第 2 个文件前会拦截。后续操作请用 dag_run 并附 acceptance，只读核查可继续。`
      : null;
  }
  const first = nudgeCount === 0 && (editedCount >= 2 || subCalls >= ROUTE_A_HARD_CALLS);
  const esc = nudgeCount >= 1 && subCalls >= ROUTE_A_HARD_CALLS * 2 && subCalls % ROUTE_A_HARD_CALLS === 0;
  if (!first && !esc) return null;
  const reason = editedCount >= 2 && !esc ? `已直接修改 ${editedCount} 个文件` : `已有 ${subCalls} 次调用未识别为只读`;
  const prefix = `${COORD_NUDGE_TAG} ${esc ? "再次提醒" : "伴随模式提醒"}。本轮${reason}，本次未拦截。`;
  return `${prefix}当前目录无法隔离。只读核查可用 dag_run(template="investigate") 并附 acceptance。写入或外部操作前，请恢复隔离，或选择涵盖输入、产出和校验依赖的可隔离项目目录或 scopeDir。`;
}

export const isReadOnlyAssistCall = (pi: any, toolName: string, ev: any): boolean =>
  !LOCAL_FILE_MUTATE_TOOLS.has(toolName.toLowerCase()) && (isHostReadOnlyTool(pi, toolName) || isReadOnlyInspectionBash(toolName.toLowerCase(), ev?.input));

export function createAssistDelegationGuard(pi: any, hasPlan: (cwd: string, ctx?: any) => boolean) {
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

  const beforeToolCall = (k: string, ev: any, cwd: string, getCanWrite: () => boolean, ctx?: any): { block: true; reason: string } | undefined => {
    reset(k);
    const toolName = String(ev?.toolName ?? "");
    if (!toolName || harnessCall(toolName, ev) || isReadOnlyAssistCall(pi, toolName, ev) || !getCanWrite()) return undefined;
    const isMut = LOCAL_FILE_MUTATE_TOOLS.has(toolName.toLowerCase());
    const incoming = isMut ? extractDirectWritePaths(ev).map((p) => path.resolve(cwd, p)) : [];
    if (isMut) {
      const union = new Set<string>([...editedPaths, ...[...inFlightEdits.values()].flat(), ...anonInFlight.flat(), ...incoming]);
      if (union.size > 1) return { block: true, reason: formatHardCutReason("multi_file", union.size, editedPaths.size, hasPlan(cwd, ctx)) };
    }
    const activeSub = substantiveCalls + inFlightSubIds.size + anonInFlightSub;
    if (activeSub >= ROUTE_A_HARD_CALLS - 1) return { block: true, reason: formatHardCutReason("substantive_cap", activeSub + 1, editedPaths.size, hasPlan(cwd, ctx)) };
    const id = callIdOf(ev);
    if (id) inFlightSubIds.add(id); else anonInFlightSub += 1;
    if (isMut) { if (id) inFlightEdits.set(id, incoming); else anonInFlight.push(incoming); }
    return undefined;
  };

  const recordResult = (low: string, isMut: boolean, isRo: boolean, failed: boolean, ev: any, cwd: string, getCanWrite: () => boolean, ctx?: any): { content: unknown[] } | undefined => {
    if (isMut && !failed) for (const p of extractDirectWritePaths(ev)) editedPaths.add(path.resolve(cwd, p));
    if (isMut && failed) return undefined;
    if (low === "web_search") {
      if (hasPlan(cwd, ctx) || failed || ++webSearchCalls !== 6 || nudgeCount > 0) return undefined;
      nudgeCount += 1;
      const next = appendCoordinatorNotice(ev?.content, `${COORD_NUDGE_TAG} 本轮已联网查询 ${webSearchCalls} 次，可继续只读核查。复杂多源核查可用 dag_run(template="investigate" 或 "swarm_explore") 并附 acceptance。`);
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
    if (!toolName) return undefined;
    const details = ev?.details && typeof ev.details === "object" && !Array.isArray(ev.details) ? ev.details as Record<string, unknown> : undefined;
    const unexecuted = isUnexecutedToolResult(details), failed = ev?.isError === true || unexecuted;
    if (harnessCall(toolName, ev)) return undefined;
    const low = toolName.toLowerCase(), isMut = LOCAL_FILE_MUTATE_TOOLS.has(low), isRo = isReadOnlyAssistCall(pi, toolName, ev);
    if (!isRo) release(ev, isMut, unexecuted);
    return unexecuted ? undefined : recordResult(low, isMut, isRo, failed, ev, cwd, getCanWrite, ctx);
  };

  return { beforeToolCall, afterToolResult };
}

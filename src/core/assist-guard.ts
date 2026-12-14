import path from "node:path";
import { isReadOnlyInspectionBash } from "./loop-guard.ts";
import { isHostReadOnlyTool } from "./settings.ts";
import { isUnexecutedToolResult, LOCAL_FILE_MUTATE_TOOLS } from "./tool-observation.ts";

const COORD_NUDGE_TAG = "[omp-rails coordinator]";
const HARNESS_TOOL_SET = new Set(["dag_run", "dag_control", "dag_apply", "project_audit"]);
const HARNESS_CLI_RE = /^\s*(?:dag_run|dag_control|dag_apply|project_audit)\b/;
const DELEGATE_CLI_RE = /^\s*(?:dag_run\b|dag_control\b.*(?:"action"\s*:\s*"(?:extend|resume|answer)"|--action(?:=|\s+)(?:extend|resume|answer)))/;
const SHELL_CHAIN_RE = /[\n\r;&|><`$]/;
const DELEGATE_CONTROL_ACTIONS = new Set(["extend", "resume", "answer"]);
const ROUTE_A_SOFT_CALLS = 4;
const ROUTE_A_HARD_CALLS = 6;

function isHarnessToolCall(toolName: string, ev: any): boolean {
  if (HARNESS_TOOL_SET.has(toolName)) return true;
  if (toolName !== "bash" || typeof ev?.input?.command !== "string") return false;
  const cmd = ev.input.command.trim();
  return !SHELL_CHAIN_RE.test(cmd) && HARNESS_CLI_RE.test(cmd);
}

function isDelegatingHarnessCall(toolName: string, ev: any): boolean {
  if (toolName === "dag_run") return true;
  if (toolName === "dag_control") return DELEGATE_CONTROL_ACTIONS.has(String(ev?.input?.action ?? ""));
  if (toolName !== "bash" || typeof ev?.input?.command !== "string") return false;
  const cmd = ev.input.command.trim();
  return !SHELL_CHAIN_RE.test(cmd) && DELEGATE_CLI_RE.test(cmd);
}

const isFailedHarnessResultText = (content: unknown): boolean => {
  const first = typeof content === "string" ? content : (Array.isArray(content) ? String((content[0] as { text?: unknown } | undefined)?.text ?? "") : "");
  return /^(?:错误：|启动失败：|拍板回复已拦截：|预算续批已拦截：|已保持预算暂停|操作失败：)/.test(first.trim());
};

export function extractDirectWritePaths(ev: any): string[] {
  const inp = ev?.input;
  if (!inp || typeof inp !== "object") return [];
  const out = new Set<string>();
  const add = (raw: unknown): void => {
    if (typeof raw !== "string") return;
    const cleaned = raw.trim().replace(/^["']|["']$/g, "");
    if (cleaned && cleaned !== "/dev/null") out.add(cleaned);
  };
  add(inp.path); add(inp.file_path);
  for (const list of [inp.paths, inp.files]) if (Array.isArray(list)) for (const p of list) add(p);
  const lowTool = String(ev?.toolName ?? "").toLowerCase();
  if (out.size > 0 && lowTool !== "patch" && lowTool !== "apply_patch") return [...out];
  for (const blob of [inp.input, inp.patch, inp.diff]) {
    if (typeof blob !== "string") continue;
    for (const m of blob.matchAll(/^@@:(?:open|create|delete|move|rename|write)\s+(.+)$/gm)) for (const seg of m[1]!.split(/\s*->\s*/)) add(seg);
    for (const m of blob.matchAll(/^\*\*\*\s+(?:Update|Add|Delete|Move to)\s+File:\s+(.+)$/gm)) add(m[1]);
  }
  return [...out];
}

function appendCoordinatorNotice(content: unknown, notice: string): unknown[] | undefined {
  if (typeof content === "string") return content.includes(COORD_NUDGE_TAG) ? undefined : [{ type: "text", text: content }, { type: "text", text: notice }];
  if (!Array.isArray(content)) return undefined;
  const last = content.at(-1) as { text?: unknown } | undefined;
  return typeof last?.text === "string" && last.text.includes(COORD_NUDGE_TAG) ? undefined : [...content, { type: "text", text: notice }];
}

function formatHardCutReason(kind: "multi_file" | "substantive_cap", count: number, editedCount: number, usedHarness: boolean): string {
  const detail = kind === "multi_file" ? `已超过伴随模式单文件直改上限（涉及 ${count} 个本地文件）` : `已在主会话连续执行 ${count} 次非只读实质操作`;
  const state = usedHarness ? "当前回合已启动后台计划，本次主会话直接操作已拦截" : "本次操作已拦截且尚未启动后台计划";
  const handoff = editedCount > 0
    ? `${state}；此前已直接修改的 ${editedCount} 个本地文件仍保留在当前目录（不在后台隔离与撤回范围内；Git 仓后台从已提交基线起步看不到未提交改动）。`
    : `${state}（Git 与非 Git 目录均支持隔离写、联网、浏览器、MCP 与零历史盲审）。`;
  return `${COORD_NUDGE_TAG} ${detail}。${handoff}`
    + (usedHarness ? "请先等待后台计划结果或通过 dag_control(extend) 追加步骤，切勿在主会话并行直改或连续代办。"
      : '请改用 dag_run（改文件用 template="implement"，外部/浏览器/本地复算用 template="action"，并附清晰 acceptance）；切勿继续在主会话拆步代办。');
}

function pickSoftNotice(canWrite: boolean, nudgeCount: number, editedCount: number, subCalls: number): string | null {
  if (canWrite) {
    return nudgeCount === 0 && subCalls === ROUTE_A_SOFT_CALLS
      ? `${COORD_NUDGE_TAG} 你已在主会话连续执行 ${subCalls} 次实质操作（无隔离与零历史盲审）；修改第 2 个本地文件或第 ${ROUTE_A_HARD_CALLS} 次实质操作将硬切至 dag_run，请优先派入 dag_run 并附 acceptance。`
      : null;
  }
  const first = nudgeCount === 0 && (editedCount >= 2 || subCalls >= ROUTE_A_HARD_CALLS);
  const esc = nudgeCount >= 1 && subCalls >= ROUTE_A_HARD_CALLS * 2 && subCalls % ROUTE_A_HARD_CALLS === 0;
  if (!first && !esc) return null;
  const reason = editedCount >= 2 && !esc ? `直接修改了 ${editedCount} 个本地文件` : `连续执行了 ${subCalls} 次实质工具调用`;
  const prefix = esc ? `⚠️ ${COORD_NUDGE_TAG} 再次提醒：你仍在主会话${reason}！` : `${COORD_NUDGE_TAG} 你正在主会话${reason}（无流程编排与零历史盲审）；`;
  return `${prefix}请优先派入 dag_run（研究/外部/复算可用 mode="action", retryable=true）并附 acceptance。`;
}

const isReadOnlyAssistCall = (pi: any, toolName: string, ev: any): boolean =>
  !LOCAL_FILE_MUTATE_TOOLS.has(toolName.toLowerCase()) && (isHostReadOnlyTool(pi, toolName) || isReadOnlyInspectionBash(toolName.toLowerCase(), ev?.input));

export function createAssistDelegationGuard(pi: any) {
  let turnKey = "", usedHarness = false, nudgeCount = 0, substantiveCalls = 0, anonInFlightSub = 0, webSearchCalls = 0;
  const inFlightSubIds = new Set<string>(), editedPaths = new Set<string>(), inFlightEdits = new Map<string, string[]>(), anonInFlight: string[][] = [];
  const callIdOf = (ev: any): string => (typeof ev?.toolCallId === "string" ? ev.toolCallId : (typeof ev?.id === "string" ? ev.id : ""));
  const reset = (k: string): void => {
    if (turnKey === k) return;
    turnKey = k; usedHarness = false; nudgeCount = 0; substantiveCalls = 0; anonInFlightSub = 0; webSearchCalls = 0;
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
    if (!toolName || isHarnessToolCall(toolName, ev) || isReadOnlyAssistCall(pi, toolName, ev) || !getCanWrite()) return undefined;
    const isMut = LOCAL_FILE_MUTATE_TOOLS.has(toolName.toLowerCase());
    const incoming = isMut ? extractDirectWritePaths(ev).map((p) => path.resolve(cwd, p)) : [];
    if (isMut) {
      const union = new Set<string>([...editedPaths, ...[...inFlightEdits.values()].flat(), ...anonInFlight.flat(), ...incoming]);
      if (union.size > 1) return { block: true, reason: formatHardCutReason("multi_file", union.size, editedPaths.size, usedHarness) };
    }
    const activeSub = substantiveCalls + inFlightSubIds.size + anonInFlightSub;
    if (activeSub >= ROUTE_A_HARD_CALLS - 1) return { block: true, reason: formatHardCutReason("substantive_cap", activeSub + 1, editedPaths.size, usedHarness) };
    const id = callIdOf(ev);
    if (id) inFlightSubIds.add(id); else anonInFlightSub += 1;
    if (isMut) { if (id) inFlightEdits.set(id, incoming); else anonInFlight.push(incoming); }
    return undefined;
  };

  const recordResult = (low: string, isMut: boolean, isRo: boolean, failed: boolean, ev: any, cwd: string, getCanWrite: () => boolean): { content: unknown[] } | undefined => {
    if (isMut && !failed) for (const p of extractDirectWritePaths(ev)) editedPaths.add(path.resolve(cwd, p));
    if (isMut && failed) return undefined;
    if (low === "web_search") {
      if (usedHarness || failed || ++webSearchCalls !== 6 || nudgeCount > 0) return undefined;
      nudgeCount += 1;
      const next = appendCoordinatorNotice(ev?.content, `${COORD_NUDGE_TAG} 你已连续联网调研 ${webSearchCalls} 次；复杂多源核查请优先派入 dag_run(template="investigate" 或 "swarm_explore") 并附 acceptance。`);
      return next ? { content: next } : undefined;
    }
    if (isRo) return undefined;
    const nextSub = ++substantiveCalls;
    if (usedHarness) return undefined;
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
    if (isHarnessToolCall(toolName, ev)) {
      if (!failed && details?.blocked !== true && isDelegatingHarnessCall(toolName, ev) && !isFailedHarnessResultText(ev?.content)) usedHarness = true;
      return undefined;
    }
    const low = toolName.toLowerCase(), isMut = LOCAL_FILE_MUTATE_TOOLS.has(low), isRo = isReadOnlyAssistCall(pi, toolName, ev);
    if (!isRo) release(ev, isMut, unexecuted);
    return unexecuted ? undefined : recordResult(low, isMut, isRo, failed, ev, cwd, getCanWrite);
  };

  return { beforeToolCall, afterToolResult };
}

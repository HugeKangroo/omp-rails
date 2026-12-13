import path from "node:path";
import { isHostReadOnlyTool } from "./settings.ts";
import { isUnexecutedToolResult, LOCAL_FILE_MUTATE_TOOLS } from "./tool-observation.ts";

export const COORD_NUDGE_TAG = "[omp-rails coordinator]";
const HARNESS_TOOL_SET = new Set(["dag_run", "dag_control", "dag_apply", "project_audit"]);
const HARNESS_CLI_RE = /^\s*(?:dag_run|dag_control|dag_apply|project_audit)\b/;

export const ROUTE_A_SOFT_CALLS = 4;
export const ROUTE_A_HARD_CALLS = 6;
export const ROUTE_A_MAX_DIRECT_FILES = 1;

export function isHarnessToolCall(toolName: string, ev: any): boolean {
  if (HARNESS_TOOL_SET.has(toolName)) return true;
  return toolName === "bash" && typeof ev?.input?.command === "string" && HARNESS_CLI_RE.test(ev.input.command);
}

export function extractDirectWritePaths(ev: any): string[] {
  const inp = ev?.input;
  if (!inp || typeof inp !== "object") return [];
  const out = new Set<string>();
  const add = (raw: unknown): void => {
    if (typeof raw !== "string") return;
    const cleaned = raw.trim().replace(/^["']|["']$/g, "");
    if (cleaned && cleaned !== "/dev/null") out.add(cleaned);
  };
  add(inp.path);
  add(inp.file_path);
  for (const list of [inp.paths, inp.files]) if (Array.isArray(list)) for (const p of list) add(p);
  for (const blob of [inp.input, inp.patch, inp.diff]) {
    if (typeof blob !== "string") continue;
    for (const m of blob.matchAll(/^@@:(?:open|create|delete|move|rename|write)\s+(.+)$/gm)) {
      for (const seg of m[1]!.split(/\s*->\s*/)) add(seg);
    }
    for (const m of blob.matchAll(/^\*\*\*\s+(?:Update|Add|Delete|Move to)\s+File:\s+(.+)$/gm)) add(m[1]);
  }
  return [...out];
}

function appendCoordinatorNotice(content: unknown, notice: string): unknown[] | undefined {
  if (typeof content === "string") {
    return content.includes(COORD_NUDGE_TAG) ? undefined : [{ type: "text", text: content }, { type: "text", text: notice }];
  }
  if (!Array.isArray(content)) return undefined;
  const last = content.at(-1) as { text?: unknown } | undefined;
  if (typeof last?.text === "string" && last.text.includes(COORD_NUDGE_TAG)) return undefined;
  return [...content, { type: "text", text: notice }];
}

function formatHardCutReason(kind: "multi_file" | "substantive_cap", count: number): string {
  const detail = kind === "multi_file"
    ? `已超过伴随模式单文件直改上限（涉及 ${count} 个本地文件）`
    : `已在主会话连续执行 ${count} 次非只读实质操作`;
  return `${COORD_NUDGE_TAG} ${detail}，已自动硬切至后台隔离流水线（Git 与非 Git 目录均完整支持隔离写、联网、浏览器、MCP 与零历史盲审）。`
    + '请改用 dag_run（改文件用 template="implement"，外部/浏览器/本地复算用 template="action"，并附清晰 acceptance）；切勿继续在主会话拆步代办。';
}

function formatSoftNotice(hardEnabled: boolean, escalate: boolean, editedCount: number, subCalls: number): string {
  if (hardEnabled) {
    return `${COORD_NUDGE_TAG} 你已在主会话连续执行 ${subCalls} 次实质操作（无隔离与零历史盲审）；`
      + `修改第 2 个本地文件或第 ${ROUTE_A_HARD_CALLS} 次实质操作将硬切至 dag_run，请优先把剩余工作派入 dag_run 并附 acceptance。`;
  }
  const reason = editedCount >= 2 && !escalate ? `直接修改了 ${editedCount} 个本地文件` : `连续执行了 ${subCalls} 次实质工具调用`;
  const prefix = escalate ? `⚠️ ${COORD_NUDGE_TAG} 再次提醒：你仍在主会话${reason}！` : `${COORD_NUDGE_TAG} 你正在主会话${reason}（无流程编排与零历史盲审）；`;
  return `${prefix}请优先派入 dag_run（研究/外部/复算可用 mode="action", retryable=true）并附 acceptance。`;
}

function pickSoftNotice(canWriteWorkspace: boolean, nudgeCount: number, editedCount: number, subCalls: number): string | null {
  if (canWriteWorkspace) {
    return nudgeCount === 0 && subCalls === ROUTE_A_SOFT_CALLS ? formatSoftNotice(true, false, editedCount, subCalls) : null;
  }
  const firstFallback = nudgeCount === 0 && (editedCount >= 2 || subCalls >= ROUTE_A_HARD_CALLS);
  const escalateFallback = nudgeCount >= 1 && subCalls >= ROUTE_A_HARD_CALLS * 2 && subCalls % ROUTE_A_HARD_CALLS === 0;
  return firstFallback || escalateFallback ? formatSoftNotice(false, escalateFallback, editedCount, subCalls) : null;
}

export function createAssistDelegationGuard(pi: any) {
  let turnKey = "", usedHarness = false, nudgeCount = 0, substantiveCalls = 0, webSearchCalls = 0;
  const editedPaths = new Set<string>();

  const resetIfNeeded = (currentTurnKey: string): void => {
    if (turnKey === currentTurnKey) return;
    turnKey = currentTurnKey;
    usedHarness = false; nudgeCount = 0; substantiveCalls = 0; webSearchCalls = 0;
    editedPaths.clear();
  };

  const beforeToolCall = (currentTurnKey: string, ev: any, cwd: string, canWriteWorkspace: boolean): { block: true; reason: string } | undefined => {
    resetIfNeeded(currentTurnKey);
    const toolName = String(ev?.toolName ?? "");
    if (!toolName || isHarnessToolCall(toolName, ev)) { if (toolName) usedHarness = true; return undefined; }
    if (usedHarness || !canWriteWorkspace) return undefined;
    const isMut = LOCAL_FILE_MUTATE_TOOLS.has(toolName.toLowerCase());
    if (!isMut && isHostReadOnlyTool(pi, toolName)) return undefined;
    if (isMut) {
      const incoming = extractDirectWritePaths(ev).map((p) => path.resolve(cwd, p));
      const union = new Set([...editedPaths, ...incoming]);
      if (union.size > ROUTE_A_MAX_DIRECT_FILES) return { block: true, reason: formatHardCutReason("multi_file", union.size) };
      for (const p of incoming) editedPaths.add(p);
    }
    if (substantiveCalls >= ROUTE_A_HARD_CALLS - 1) return { block: true, reason: formatHardCutReason("substantive_cap", substantiveCalls + 1) };
    return undefined;
  };

  const afterToolResult = (currentTurnKey: string, ev: any, cwd: string, canWriteWorkspace: boolean): { content: unknown[] } | undefined => {
    resetIfNeeded(currentTurnKey);
    const toolName = String(ev?.toolName ?? "");
    if (!toolName || isHarnessToolCall(toolName, ev)) { if (toolName) usedHarness = true; return undefined; }
    const details = ev?.details && typeof ev.details === "object" && !Array.isArray(ev.details) ? ev.details as Record<string, unknown> : undefined;
    if (usedHarness || ev?.isError === true || isUnexecutedToolResult(details)) return undefined;
    const low = toolName.toLowerCase();
    if (low === "web_search") {
      webSearchCalls += 1;
      if (webSearchCalls !== 6 || nudgeCount > 0) return undefined;
      nudgeCount += 1;
      const next = appendCoordinatorNotice(ev?.content, `${COORD_NUDGE_TAG} 你已连续联网调研 ${webSearchCalls} 次；复杂多源核查请优先派入 dag_run(template="investigate" 或 "swarm_explore") 并附 acceptance。`);
      return next ? { content: next } : undefined;
    }
    const isMut = LOCAL_FILE_MUTATE_TOOLS.has(low);
    if (!isMut && isHostReadOnlyTool(pi, toolName)) return undefined;
    if (isMut) for (const p of extractDirectWritePaths(ev)) editedPaths.add(path.resolve(cwd, p));
    substantiveCalls += 1;
    const notice = pickSoftNotice(canWriteWorkspace, nudgeCount, editedPaths.size, substantiveCalls);
    if (!notice) return undefined;
    nudgeCount += 1;
    const next = appendCoordinatorNotice(ev?.content, notice);
    return next ? { content: next } : undefined;
  };

  return { beforeToolCall, afterToolResult };
}

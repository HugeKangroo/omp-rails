import { createHash } from "node:crypto";
import { modeToCapabilityGrant } from "./capability-grant.ts";
import { isHostReadOnlyTool } from "./settings.ts";
import { HARNESS_TOOL_SET, type CapabilityGrant, type StepMode } from "./types.ts";
export const shortHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);
interface ToolResultObservationInput {
  toolName: string; input?: unknown; content?: unknown; details?: unknown; isError?: boolean;
}
type ToolCapabilityClass = "control" | "read_only" | "local_compute" | "local_file_mutate" | "external";
export const LOCAL_FILE_MUTATE_TOOLS = new Set(["write", "edit", "multi_edit", "patch", "apply_patch", "ast_edit", "notebook_edit"]);
const LOCAL_COMPUTE_TOOLS = new Set(["bash", "eval", "lsp", "debug", "python"]);
const FALLBACK_LSP_READONLY = new Set(["diagnostics", "definition", "type_definition", "implementation", "references", "hover", "symbols", "status", "capabilities"]);
const FALLBACK_DEBUG_READONLY = new Set(["output", "threads", "stack_trace", "scopes", "variables", "disassemble", "read_memory", "loaded_sources", "modules", "sessions"]);
interface HostToolDescriptor {
  name?: string; mcpServerName?: string; sourceInfo?: { source?: string };
  approval?: string | { tier?: string }; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}
function findHostToolDescriptor(pi: any, rawName: string): HostToolDescriptor | undefined {
  const all = pi?.getAllTools?.();
  if (!Array.isArray(all)) return undefined;
  const low = rawName.toLowerCase();
  return all.find((t: HostToolDescriptor) => t?.name === rawName)
    ?? all.find((t: HostToolDescriptor) => typeof t?.name === "string" && t.name.toLowerCase() === low);
}
export function resolveMcpServerName(pi: any, rawName: string): string | undefined {
  const desc = findHostToolDescriptor(pi, rawName);
  if (typeof desc?.mcpServerName === "string" && desc.mcpServerName.trim()) return desc.mcpServerName.trim().toLowerCase();
  const m = /^mcp_([^_]+)_/i.exec(rawName.trim());
  return m?.[1]?.toLowerCase();
}
export function isReadOnlyMcpTool(pi: any, rawName: string): boolean {
  const low = rawName.trim().toLowerCase(), desc = findHostToolDescriptor(pi, rawName);
  if (!desc?.mcpServerName && !low.startsWith("mcp_")) return false;
  if (desc?.annotations?.destructiveHint === true) return false;
  const declaredTier = typeof desc?.approval === "string" ? desc.approval : desc?.approval?.tier;
  return declaredTier === "read" || desc?.annotations?.readOnlyHint === true;
}
const actionInList = (rawList: unknown, fallback: ReadonlySet<string>, action: unknown): boolean => {
  if (typeof action !== "string" || !action.trim()) return true;
  const target = action.trim().toLowerCase();
  if (Array.isArray(rawList) || rawList instanceof Set) return [...rawList].some((x) => typeof x === "string" && x.toLowerCase() === target);
  return fallback.has(target);
};
export const isLspReadOnlyAction = (pi: any, action: unknown): boolean => actionInList(pi?.pi?.LSP_READONLY_ACTIONS, FALLBACK_LSP_READONLY, action);
export const isDebugReadOnlyAction = (pi: any, action: unknown): boolean => actionInList(pi?.pi?.DEBUG_READONLY_ACTIONS, FALLBACK_DEBUG_READONLY, action);
export function classifyToolCapability(pi: any, rawName: string): ToolCapabilityClass {
  const low = rawName.trim().toLowerCase();
  if (!low) return "external";
  if (low === "need_decision") return "control";
  const desc = findHostToolDescriptor(pi, rawName);
  if (desc?.mcpServerName || low.startsWith("mcp_")) return "external";
  const declaredTier = typeof desc?.approval === "string" ? desc.approval : desc?.approval?.tier;
  if (declaredTier === "read" || isHostReadOnlyTool(pi, rawName)) return "read_only";
  if (LOCAL_FILE_MUTATE_TOOLS.has(low)) return "local_file_mutate";
  const source = desc?.sourceInfo?.source;
  if (LOCAL_COMPUTE_TOOLS.has(low) && (!source || source === "builtin")) return "local_compute";
  return "external";
}
function isExternalToolAllowedByGrant(pi: any, grant: CapabilityGrant, rawName: string, low: string): boolean {
  if (grant.external === "none") return false;
  const desc = findHostToolDescriptor(pi, rawName), isMcp = Boolean(desc?.mcpServerName || low.startsWith("mcp_"));
  if (isMcp && grant.tools?.mcpServers !== undefined) {
    const srv = resolveMcpServerName(pi, rawName);
    if (!srv || !grant.tools.mcpServers.some((s) => s.toLowerCase() === srv)) return false;
  }
  if (grant.external === "read_only") return isReadOnlyMcpTool(pi, rawName);
  return isMcp && grant.tools?.allowMutatingMcp === false ? isReadOnlyMcpTool(pi, rawName) : true;
}
export function isToolAllowedByGrant(
  pi: any, grant: CapabilityGrant, rawName: string, enableWorkflowz = (grant.delegate?.maxDepth ?? 0) >= 1,
): boolean {
  const low = rawName.trim().toLowerCase();
  if (low === "manage_skill" || HARNESS_TOOL_SET.has(low)) return false;
  if (grant.tools?.deny?.some((d) => d.toLowerCase() === low)) return false;
  if (grant.tools?.allow && !grant.tools.allow.some((a) => a.toLowerCase() === low)) return false;
  if (low === "task" || low === "wait") return Boolean(enableWorkflowz && (grant.delegate?.maxDepth ?? 0) >= 1);
  const cls = classifyToolCapability(pi, rawName);
  if (cls === "control") return false;
  if (cls === "read_only") return low === "web_search" ? (grant.fs !== "none" || grant.external !== "none") : (grant.fs !== "none" || Boolean(grant.externalPaths?.read?.length));
  if (cls === "local_file_mutate") return grant.fs === "write";
  if (cls === "local_compute") return low === "lsp" ? (grant.exec !== "none" || Boolean(grant.tools?.allow?.some((a) => a.toLowerCase() === "lsp"))) : grant.exec !== "none";
  return isExternalToolAllowedByGrant(pi, grant, rawName, low);
}
export function isToolAllowedInMode(
  pi: any, mode: StepMode, rawName: string, readOnlyRepair = false, enableWorkflowz = false,
): boolean {
  return isToolAllowedByGrant(pi, modeToCapabilityGrant(mode, { readOnlyRepair }), rawName, enableWorkflowz && mode !== "read" && !readOnlyRepair);
}
export function shouldObserveToolSideEffect(pi: any, mode: StepMode, rawName: string, grant?: CapabilityGrant): boolean {
  if (mode === "read" || mode === "check") return false;
  if (grant && grant.external !== "mutating") return false;
  const low = rawName.trim().toLowerCase();
  if (low === "lsp" || low === "task" || low === "wait" || isReadOnlyMcpTool(pi, rawName)) return false;
  const cls = classifyToolCapability(pi, rawName);
  if (mode === "write") return cls === "external";
  return cls === "external" || cls === "local_compute";
}
export function shouldCaptureToolReceipt(pi: any, mode: StepMode, rawName: string): boolean {
  if (shouldObserveToolSideEffect(pi, mode, rawName)) return true;
  if (mode !== "check" || rawName.trim().toLowerCase() === "lsp") return false;
  return classifyToolCapability(pi, rawName) === "local_compute";
}
export function extractDirectWritePaths(ev: ToolResultObservationInput): string[] {
  if (!ev?.input || typeof ev.input !== "object") return [];
  const inp = ev.input as Record<string, unknown>;
  const out = new Set<string>();
  const add = (raw: unknown): void => {
    if (typeof raw !== "string") return;
    const cleaned = raw.trim().replace(/^["']|["']$/g, "");
    if (cleaned && cleaned !== "/dev/null") out.add(cleaned);
  };
  const addFields = (rec: Record<string, unknown>): void => { add(rec.path); add(rec.file_path); add(rec.rename); add(rec.move); };
  addFields(inp);
  for (const list of [inp.paths, inp.files]) if (Array.isArray(list)) for (const p of list) add(p);
  if (Array.isArray(inp.edits)) {
    for (const item of inp.edits) if (item && typeof item === "object") addFields(item as Record<string, unknown>);
  }
  const lowTool = String(ev?.toolName ?? "").toLowerCase();
  if (out.size > 0 && lowTool !== "patch" && lowTool !== "apply_patch") return [...out];
  for (const blob of [inp.input, inp.patch, inp.diff]) {
    if (typeof blob !== "string") continue;
    for (const m of blob.matchAll(/^@@:(?:open|create|delete|move|rename|write)\s+(.+)$/gm)) for (const seg of m[1]!.split(/\s*->\s*/)) add(seg);
    for (const m of blob.matchAll(/^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move\s+to):\s+(.+)$/gm)) add(m[1]);
  }
  return [...out];
}
export const cleanToolResultText = (text: string): string =>
  text.replace(/\x1b\[[0-9;:?]*[A-Za-z]/g, "").trim();
export function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n");
}
export function isUnexecutedToolResult(details?: Record<string, unknown>): boolean {
  return details?.__synthetic === true || details?.executed === false;
}
const SECRET_KEY_ALT = "(?:api[_-]?key|(?<![a-z0-9])(?:[a-z0-9]{1,32}[_-])?token|secret|password|passwd|cookie)";
const RECEIPT_SECRET_RE = new RegExp(`((?:authorization\\s*:\\s*(?:bearer|basic)\\s+|${SECRET_KEY_ALT}\\s*[:=]\\s*["']?))[^\\s"'&,;}{]+`, "gi");
const RECEIPT_JSON_SECRET_RE = new RegExp(`("${SECRET_KEY_ALT}"\\s*:\\s*")[^"]*(")`, "gi");
const URL_BASIC_AUTH_RE = /(\bhttps?:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi;
const CLI_USER_AUTH_RE = /((?:^|\s)(?:-u|--user)\s+["']?[^:\s"']+:)[^\s"']+/gi;
const CLI_HEADER_VALUE_RE = /((?:^|\s)(?:-H|--header)\s+["'][^:"']+:\s*)[^"']+(["'])/gi;
export function redactReceiptText(raw: string): string {
  return cleanToolResultText(raw)
    .replace(URL_BASIC_AUTH_RE, "$1[REDACTED]$2")
    .replace(CLI_USER_AUTH_RE, "$1[REDACTED]")
    .replace(CLI_HEADER_VALUE_RE, "$1[REDACTED]$2")
    .replace(RECEIPT_JSON_SECRET_RE, "$1[REDACTED]$2")
    .replace(RECEIPT_SECRET_RE, "$1[REDACTED]")
    .trim();
}
export function sanitizeReceiptText(raw: string, maxChars = 600): string {
  const cleaned = redactReceiptText(raw);
  if (cleaned.length <= maxChars) return cleaned;
  const tailLen = Math.min(1_000, Math.floor(maxChars * 0.35)), headLen = Math.max(0, maxChars - tailLen - 24);
  const omitted = Math.max(1, cleaned.length - headLen - tailLen);
  return `${cleaned.slice(0, headLen)}…[已截断 ${omitted} 字符]…${tailLen > 0 ? cleaned.slice(cleaned.length - tailLen) : ""}`;
}
const CREDENTIAL_KEY = /(?:token|password|passwd|secret|api[_-]?key|signature|authorization|credential)/i;
export function queryHint(input: any): string {
  if (typeof input?.command === "string") return sanitizeReceiptText(input.command.trim().replace(/\s+/g, " "), 240);
  const target = input?.url ?? input?.path ?? input?.file_path ?? input?.query ?? input?.pattern;
  if (typeof target !== "string" || !target) return "";
  if (/^https?:\/\//i.test(target)) {
    const url = URL.parse(target);
    if (!url) return "";
    for (const key of [...url.searchParams.keys()]) if (CREDENTIAL_KEY.test(key)) url.searchParams.delete(key);
    return url.origin + url.pathname + (url.search ? " ref=" + shortHash(url.search) : "");
  }
  const extra = Object.keys(input).filter(k => !CREDENTIAL_KEY.test(k) && input[k] !== target).sort();
  return extra.length ? target + " ref=" + shortHash(JSON.stringify(extra.map(k => [k, input[k]]))) : target;
}
interface ObservedSideEffectPayload { isError?: boolean; receipt?: string; fullReceipt?: string; }
interface ObservedSideEffectEvent extends ObservedSideEffectPayload {
  toolName: string; phase: "start" | "result" | "unexecuted"; callId?: string; sideEffect?: boolean;
}
export interface ToolLifecycleTracker {
  onStart: (toolName: string, callId: string | undefined, input: unknown) => void;
  onResult: (toolName: string, callId: string | undefined, input: unknown, details: Record<string, unknown> | undefined, build: () => ObservedSideEffectPayload) => void;
  onEnd: (toolName: string, callId: string | undefined, isError: boolean) => void;
  hadExternalSideEffect: () => boolean;
}
export function createToolLifecycleTracker(
  pi: any, mode: StepMode, emit?: (ev: ObservedSideEffectEvent) => void, grant?: CapabilityGrant,
): ToolLifecycleTracker {
  const pending: Array<{ toolName: string; callId?: string; sideEffect: boolean }> = [];
  let executed = false;
  const take = (toolName: string, callId?: string) => {
    if (callId) {
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        if (pending[i]!.callId === callId && pending[i]!.toolName === toolName) return pending.splice(i, 1)[0];
      }
      return undefined;
    }
    const idx = pending.findIndex(e => !e.callId && e.toolName === toolName);
    return idx >= 0 ? pending.splice(idx, 1)[0] : undefined;
  };
  const emitUnexecuted = (toolName: string, callId?: string) => {
    const tracked = take(toolName, callId);
    if (tracked) {
      emit?.({
        toolName: tracked.toolName, phase: "unexecuted",
        ...(tracked.callId ? { callId: tracked.callId } : {}), sideEffect: tracked.sideEffect,
      });
    }
  };
  return {
    onStart(toolName, callId) {
      if (!shouldCaptureToolReceipt(pi, mode, toolName)) return;
      const sideEffect = shouldObserveToolSideEffect(pi, mode, toolName, grant);
      pending.push({ toolName, callId, sideEffect });
      emit?.({ toolName, phase: "start", ...(callId ? { callId: callId } : {}), sideEffect });
    },
    onResult(toolName, callId, _input, details, build) {
      if (isUnexecutedToolResult(details)) { emitUnexecuted(toolName, callId); return; }
      if (!shouldCaptureToolReceipt(pi, mode, toolName)) return;
      const tracked = take(toolName, callId);
      const sideEffect = tracked ? tracked.sideEffect : shouldObserveToolSideEffect(pi, mode, toolName, grant);
      if (sideEffect) executed = true;
      emit?.({ toolName, phase: "result", ...(callId ? { callId } : {}), sideEffect, ...build() });
    },
    onEnd(toolName, callId, isError) { if (isError) emitUnexecuted(toolName, callId); },
    hadExternalSideEffect: () => executed || pending.some((p) => p.sideEffect),
  };
}
export function extractAskHumanAnswers(ev: any): string[] {
  if (String(ev?.toolName ?? "").toLowerCase() !== "ask" || ev?.isError === true) return [];
  const details = ev?.details && typeof ev.details === "object" && !Array.isArray(ev.details) ? ev.details as Record<string, unknown> : undefined;
  if (!details || isUnexecutedToolResult(details) || details.timedOut === true || !Array.isArray(details.answers)) return [];
  const out: string[] = [];
  const pushClean = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const cleaned = raw.trim().replace(/^(?:Other|其他)\s*[:：]\s*/i, "").trim();
    if (cleaned) out.push(cleaned);
  };
  for (const item of details.answers) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.timedOut === true) continue;
    if (typeof rec.answer === "string") pushClean(rec.answer);
    else {
      if (Array.isArray(rec.selectedOptions)) for (const opt of rec.selectedOptions) pushClean(opt);
      pushClean(rec.customInput);
    }
  }
  if (Array.isArray(details.notes)) {
    for (const note of details.notes) if (note && typeof note === "object") pushClean((note as Record<string, unknown>).text);
  }
  return out;
}

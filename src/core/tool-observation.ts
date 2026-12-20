import { createHash } from "node:crypto";
import { isHostReadOnlyTool } from "./settings.ts";
import type { StepMode } from "./types.ts";

export const HARNESS_TOOL_NAMES = ["dag_run", "dag_control", "dag_apply", "project_audit"] as const;
const HARNESS_TOOL_SET = new Set<string>(HARNESS_TOOL_NAMES);
const HARNESS_PIPE_SINKS = new Set(["head", "tail", "cat", "wc", "grep"]);
const HEREDOC_OP_RE = /^<<(-?)\s*(?:'([A-Za-z_][A-Za-z0-9_-]*)'|"([A-Za-z_][A-Za-z0-9_-]*)"|\\([A-Za-z_][A-Za-z0-9_-]*))(?=$|[\s|])/;
const SAFE_STDERR_RE = /^(?:2>&1|2>\/dev\/null)(?=$|[\s|])/;

export const shortHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

function readSafeQuote(cmd: string, start: number, quote: "'" | '"'): { text: string; end: number } | null {
  let out = "";
  for (let i = start + 1; i < cmd.length; i += 1) {
    const ch = cmd[i]!;
    if (quote === "'") { if (ch === "'") return { text: out, end: i }; out += ch; continue; }
    if (ch === "$" || ch === "`") return null;
    if (ch === "\\") { if (++i >= cmd.length) return null; out += cmd[i]!; continue; }
    if (ch === '"') return { text: out, end: i };
    out += ch;
  }
  return null;
}

function stripQuotedHeredoc(command: string): string | undefined {
  const nl = command.indexOf("\n");
  if (nl < 0) return undefined;
  const first = command.slice(0, nl).replace(/\r$/, ""), rest = command.slice(nl + 1);
  for (let i = 0; i < first.length; i += 1) {
    const ch = first[i]!;
    if (ch === "\\") { i += 1; continue; }
    if (ch === "'" || ch === '"') { const span = readSafeQuote(first, i, ch); if (!span) return undefined; i = span.end; continue; }
    if (ch !== "<" || first[i + 1] !== "<") continue;
    const m = HEREDOC_OP_RE.exec(first.slice(i));
    if (!m) return undefined;
    const stripTabs = m[1] === "-", delim = m[2] ?? m[3] ?? m[4]!, lines = rest.split(/\r?\n/);
    const endIdx = lines.findIndex((line) => (stripTabs ? line.replace(/^\t+/, "") : line) === delim);
    if (endIdx < 0 || lines.slice(endIdx + 1).some((line) => line.trim() !== "")) return undefined;
    return `${first.slice(0, i)} ${first.slice(i + m[0].length)}`;
  }
  return undefined;
}

function tokenizeHarnessHeader(cmd: string): string[][] {
  const segments: string[][] = [];
  let args: string[] = [], token: string | undefined;
  const flush = () => { if (token !== undefined) { args.push(token); token = undefined; } };
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!;
    if (/[\n\r;&<>`$]/.test(ch)) return [];
    if (token === undefined && ch === "2") { const m = SAFE_STDERR_RE.exec(cmd.slice(i)); if (m) { i += m[0].length - 1; continue; } }
    if (/\s/.test(ch)) { flush(); continue; }
    if (ch === "|") { flush(); if (cmd[i + 1] === "|" || !args.length) return []; segments.push(args); args = []; continue; }
    if (ch === "'" || ch === '"') { const span = readSafeQuote(cmd, i, ch); if (!span) return []; token = (token ?? "") + span.text; i = span.end; continue; }
    if (ch === "\\") { if (++i >= cmd.length) return []; token = (token ?? "") + cmd[i]!; continue; }
    token = (token ?? "") + ch;
  }
  flush();
  if (!args.length) return [];
  segments.push(args);
  return segments;
}

export function extractSafeHarnessCommand(command: string, allowed: ReadonlySet<string> = HARNESS_TOOL_SET): string | undefined {
  const trimmed = command.trim();
  const check = (header: string): string | undefined => {
    const segs = tokenizeHarnessHeader(header), head = segs[0]?.[0];
    return head && allowed.has(head) && segs.slice(1).every(([c]) => Boolean(c && HARNESS_PIPE_SINKS.has(c))) ? head : undefined;
  };
  return check(trimmed) ?? (stripQuotedHeredoc(trimmed) ? check(stripQuotedHeredoc(trimmed)!) : undefined);
}

export function isHarnessToolCall(toolName: string, ev: any): boolean {
  if (toolName !== "bash") return HARNESS_TOOL_SET.has(toolName);
  const command = ev?.input?.command;
  return typeof command === "string" && Boolean(extractSafeHarnessCommand(command, HARNESS_TOOL_SET));
}

export interface ToolResultObservationInput {
  toolName: string; input?: unknown; content?: unknown; details?: unknown; isError?: boolean;
}
export type ToolCapabilityClass = "control" | "read_only" | "local_compute" | "local_file_mutate" | "external";

export const LOCAL_FILE_MUTATE_TOOLS = new Set([
  "write", "edit", "multi_edit", "patch", "apply_patch", "ast_edit", "notebook_edit",
]);
export const LOCAL_COMPUTE_TOOLS = new Set(["bash", "eval", "lsp", "debug", "python"]);

interface HostToolDescriptor { name?: string; mcpServerName?: string; sourceInfo?: { source?: string }; }

function findHostToolDescriptor(pi: any, rawName: string): HostToolDescriptor | undefined {
  const all = pi?.getAllTools?.();
  if (!Array.isArray(all)) return undefined;
  const low = rawName.toLowerCase();
  return all.find((t: HostToolDescriptor) => t?.name === rawName)
    ?? all.find((t: HostToolDescriptor) => typeof t?.name === "string" && t.name.toLowerCase() === low);
}

export function classifyToolCapability(pi: any, rawName: string): ToolCapabilityClass {
  const low = rawName.trim().toLowerCase();
  if (!low) return "external";
  if (low === "need_decision") return "control";
  const desc = findHostToolDescriptor(pi, rawName);
  if (desc?.mcpServerName || low.startsWith("mcp_")) return "external";
  if (isHostReadOnlyTool(pi, rawName)) return "read_only";
  if (LOCAL_FILE_MUTATE_TOOLS.has(low)) return "local_file_mutate";
  const source = desc?.sourceInfo?.source;
  if (LOCAL_COMPUTE_TOOLS.has(low) && (!source || source === "builtin")) return "local_compute";
  return "external";
}

export function isToolAllowedInMode(pi: any, mode: StepMode, rawName: string, readOnlyRepair = false): boolean {
  if (rawName === "manage_skill") return false;
  const cls = classifyToolCapability(pi, rawName);
  if (cls === "control") return false;
  if (mode === "read") return cls === "read_only";
  if (mode === "check") return cls === "read_only" || cls === "local_compute";
  if (mode === "action") return readOnlyRepair ? cls === "read_only" : cls !== "local_file_mutate";
  return readOnlyRepair ? cls !== "external" : true;
}

export function shouldObserveToolSideEffect(pi: any, mode: StepMode, rawName: string): boolean {
  if (mode === "read" || mode === "check") return false;
  const low = rawName.trim().toLowerCase();
  if (low === "lsp") return false;
  const cls = classifyToolCapability(pi, rawName);
  if (mode === "write") return cls === "external";
  return cls === "external" || cls === "local_compute";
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
  add(inp.path); add(inp.file_path); add(inp.rename); add(inp.move);
  for (const list of [inp.paths, inp.files]) if (Array.isArray(list)) for (const p of list) add(p);
  if (Array.isArray(inp.edits)) {
    for (const item of inp.edits) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      add(rec.path); add(rec.file_path); add(rec.rename); add(rec.move);
    }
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

export interface ObservedSideEffectPayload { isError?: boolean; receipt?: string; fullReceipt?: string; }
export interface ObservedSideEffectEvent extends ObservedSideEffectPayload {
  toolName: string; phase: "start" | "result" | "unexecuted"; callId?: string;
}
export interface ToolLifecycleTracker {
  onStart: (toolName: string, callId: string | undefined, input: unknown) => void;
  onResult: (toolName: string, callId: string | undefined, input: unknown, details: Record<string, unknown> | undefined, build: () => ObservedSideEffectPayload) => void;
  onEnd: (toolName: string, callId: string | undefined, isError: boolean) => void;
  hadExternalSideEffect: () => boolean;
}
export function createToolLifecycleTracker(
  pi: any, mode: StepMode, emit?: (ev: ObservedSideEffectEvent) => void,
): ToolLifecycleTracker {
  const pending: Array<{ toolName: string; callId?: string }> = [];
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
  return {
    onStart(toolName, callId) {
      if (!shouldObserveToolSideEffect(pi, mode, toolName)) return;
      pending.push({ toolName, callId });
      emit?.({ toolName, phase: "start", ...(callId ? { callId } : {}) });
    },
    onResult(toolName, callId, _input, details, build) {
      if (isUnexecutedToolResult(details)) {
        const tracked = take(toolName, callId);
        if (tracked) emit?.({ toolName: tracked.toolName, phase: "unexecuted", ...(tracked.callId ? { callId: tracked.callId } : {}) });
        return;
      }
      if (!shouldObserveToolSideEffect(pi, mode, toolName)) return;
      take(toolName, callId);
      executed = true;
      emit?.({ toolName, phase: "result", ...(callId ? { callId } : {}), ...build() });
    },
    onEnd(toolName, callId, isError) {
      if (!isError) return;
      const tracked = take(toolName, callId);
      if (tracked) emit?.({ toolName: tracked.toolName, phase: "unexecuted", ...(tracked.callId ? { callId: tracked.callId } : {}) });
    },
    hadExternalSideEffect: () => executed || pending.length > 0,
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

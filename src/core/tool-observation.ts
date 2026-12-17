import { isHostReadOnlyTool } from "./settings.ts";
import type { StepMode } from "./types.ts";

export interface ToolResultObservationInput {
  toolName: string;
  input?: unknown;
  content?: unknown;
  details?: unknown;
  isError?: boolean;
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

export function isToolAllowedInMode(pi: any, mode: StepMode, rawName: string, lockWriteExternal = false): boolean {
  if (rawName === "manage_skill") return false;
  const cls = classifyToolCapability(pi, rawName);
  if (cls === "control") return false;
  if (mode === "read") return cls === "read_only";
  if (mode === "check") return cls === "read_only" || cls === "local_compute";
  if (mode === "action") return cls !== "local_file_mutate";
  return !lockWriteExternal || cls !== "external";
}

export function shouldObserveToolSideEffect(pi: any, mode: StepMode, rawName: string, input?: any): boolean {
  const cls = classifyToolCapability(pi, rawName);
  if (cls === "control") return false;
  if (mode === "write") return cls === "external";
  if (mode !== "action") return false;
  const low = rawName.trim().toLowerCase();
  if (low === "read") return /^https?:\/\//i.test(String(input?.path ?? input?.file_path ?? "").trim());
  if (cls === "read_only") return low === "web_search";
  return cls !== "local_file_mutate";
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

export function appendToolNotice(content: unknown, notice: string, marker: string): unknown[] | undefined {
  const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;
  if (!Array.isArray(parts)) return;
  const last = parts.at(-1)?.text;
  if (typeof last === "string" && last.includes(marker)) return;
  return [...parts, { type: "text", text: notice }];
}

const RECEIPT_SECRET_RE = /((?:authorization\s*:\s*bearer\s+|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd|token)\s*[:=]\s*["']?))[^\s"',;}{]+/gi;
const RECEIPT_JSON_SECRET_RE = /("(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd|token)"\s*:\s*")[^"]*(")/gi;
export function sanitizeReceiptText(raw: string, maxChars = 600): string {
  const cleaned = cleanToolResultText(raw).replace(RECEIPT_JSON_SECRET_RE, "$1[REDACTED]$2").replace(RECEIPT_SECRET_RE, "$1[REDACTED]").trim();
  if (cleaned.length <= maxChars) return cleaned;
  const tailLen = Math.min(1_000, Math.floor(maxChars * 0.35)), headLen = Math.max(0, maxChars - tailLen - 24);
  const omitted = Math.max(1, cleaned.length - headLen - tailLen);
  return `${cleaned.slice(0, headLen)}…[已截断 ${omitted} 字符]…${tailLen > 0 ? cleaned.slice(cleaned.length - tailLen) : ""}`;
}

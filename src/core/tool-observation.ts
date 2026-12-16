export interface ToolResultObservationInput {
  toolName: string;
  input?: unknown;
  content?: unknown;
  details?: unknown;
  isError?: boolean;
}

export const LOCAL_FILE_MUTATE_TOOLS = new Set([
  "write", "edit", "multi_edit", "patch", "apply_patch", "ast_edit", "notebook_edit",
]);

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

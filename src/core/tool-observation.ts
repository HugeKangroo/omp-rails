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

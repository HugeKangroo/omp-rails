export interface ToolResultObservationInput {
  toolName: string;
  input?: unknown;
  content?: unknown;
  details?: unknown;
  isError?: boolean;
}

export const cleanToolResultText = (text: string): string =>
  text.replace(/\x1b\[[0-9;:?]*[A-Za-z]/g, "").trim();

export function isUnexecutedToolResult(details?: Record<string, unknown>): boolean {
  return details?.__synthetic === true || details?.executed === false;
}

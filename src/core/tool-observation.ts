import { directReadUrls, extractTruncationMeta, isThinPageRead } from "./external-sources.ts";

export interface ToolResultObservationInput {
  toolName: string; input?: unknown; content?: unknown; details?: unknown; isError?: boolean;
}

export interface ObservationSignal {
  code: "truncated_output" | "partial_pagination" | "thin_external_fetch";
  detail: string;
}

const marker = "[omp-enhance observation]";
const LOOP_GUARD_NOTICE_RE = /^\[omp-enhance loop-guard\] (?:Repeated|Persistent) /;
const record = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

export function formatObservationNotice(toolName: string, signals: readonly ObservationSignal[]): string {
  return `${marker} Review the ${toolName} result. ${signals.map(signal => signal.detail).join(" ")}`;
}

function textOfBlock(block: unknown): string | undefined {
  const text = record(block)?.text;
  return typeof text === "string" ? text : undefined;
}

function rawContentText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return;
  const texts = content.map(textOfBlock).filter((text): text is string => text !== undefined);
  return texts.length ? texts.join("\n") : undefined;
}

function fallbackResultText(result?: Record<string, unknown>): string | undefined {
  let empty: string | undefined;
  for (const key of ["output", "stdout", "stderr", "text"] as const) {
    const value = result?.[key];
    if (typeof value !== "string") continue;
    if (value) return value;
    empty = value;
  }
  return empty;
}

export const cleanToolResultText = (text: string) => text.replace(/\x1b\[[0-9;:?]*[A-Za-z]/g, "").trim();

function hasNextPage(text: string): boolean {
  if (!text.startsWith("{") || !text.endsWith("}")) return false;
  let root: Record<string, unknown>;
  try { root = JSON.parse(text); } catch { return false; }
  // Only inspect response envelopes. A row containing e.g. {"partial": true} is data.
  function pending(obj: Record<string, unknown>, depth: number): boolean {
    if (["has_more", "partial", "incomplete", "truncated"].some(key => obj[key] === true)) return true;
    if (["next_cursor", "nextPageToken"].some(key => typeof obj[key] === "string" && obj[key].trim() !== "")) return true;
    return depth < 3 && ["meta", "pagination", "data"].some(key => {
      const child = record(obj[key]);
      return child !== undefined && pending(child, depth + 1);
    });
  }
  return pending(root, 0);
}

export function isUnexecutedToolResult(details?: Record<string, unknown>): boolean {
  return details?.__synthetic === true || details?.executed === false;
}

export function inspectToolResultCompleteness(event: ToolResultObservationInput): ObservationSignal[] {
  const details = record(event.details);
  if (event.isError || event.toolName.startsWith("enhance_") || isUnexecutedToolResult(details)
      || (typeof details?.exitCode === "number" && details.exitCode !== 0)
      || (typeof details?.code === "number" && details.code !== 0)) return [];
  const text = cleanToolResultText(rawContentText(event.content) ?? "");
  const args = record(event.input) ?? {};
  const meta = extractTruncationMeta(text, details, args);
  const signals: ObservationSignal[] = [];
  if (meta.truncated || (meta.shownLineEnd !== undefined && meta.totalLines !== undefined && meta.shownLineEnd < meta.totalLines)) {
    signals.push({ code: "truncated_output", detail: "Request the missing range of truncated output." });
  }
  if (hasNextPage(text)) signals.push({ code: "partial_pagination", detail: "Check the remaining pages of the partial response." });
  const external = event.toolName === "web_fetch" || event.toolName === "fetch" || (event.toolName === "read" && directReadUrls(args).size > 0);
  // A short caption does not measure the completeness of an image or attachment.
  const hasMedia = Array.isArray(event.content) && event.content.some(block => block?.type && block.type !== "text");
  if (external && event.content !== undefined && !hasMedia && isThinPageRead(text.length)) {
    signals.push({ code: "thin_external_fetch", detail: "Verify that the short external response covers the claim." });
  }
  return signals;
}

// On replay the host may include the annotation in the result. Only remove a
// separate trailing block that the original evidence would actually generate.
function originalContent(event: ToolResultObservationInput) {
  if (!Array.isArray(event.content)) return event.content;
  const last = textOfBlock(event.content.at(-1));
  if (!last?.startsWith(marker + " ")) return event.content;
  const original = event.content.slice(0, -1);
  const signals = inspectToolResultCompleteness({ ...event, content: original });
  return signals.length && last === formatObservationNotice(event.toolName, signals) ? original : event.content;
}

export function appendObservationNotice(event: ToolResultObservationInput) {
  if (!Array.isArray(event?.content) || originalContent(event) !== event.content) return;
  const signals = inspectToolResultCompleteness(event);
  if (!signals.length) return;
  return { content: [...event.content, { type: "text", text: formatObservationNotice(event.toolName, signals) }] };
}

function stripTrailingLoopGuard(content: unknown): unknown {
  if (!Array.isArray(content) || content.length === 0) return content;
  const last = textOfBlock(content.at(-1));
  return last && LOOP_GUARD_NOTICE_RE.test(last) ? content.slice(0, -1) : content;
}

export function observeToolExecutionResult(
  event: { toolName: string; result?: unknown; output?: unknown; details?: unknown; isError?: boolean }, input: unknown,
) {
  const result = record(event.result);
  const details = record(event.details) ?? record(result?.details);
  const base = { toolName: event.toolName, isError: event.isError, input, details };
  const content = originalContent({ ...base, content: stripTrailingLoopGuard(result?.content) });
  const text = typeof event.output === "string" ? event.output
    : typeof event.result === "string" ? event.result : rawContentText(content) ?? fallbackResultText(result);
  const signals = inspectToolResultCompleteness({ ...base, content: content ?? text });
  return { text, details, signals };
}

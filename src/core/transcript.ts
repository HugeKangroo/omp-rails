import { redactStructuredValue } from "./log-redaction.ts";
export { redactTranscriptSecrets } from "./log-redaction.ts";
import { readFileSync } from "node:fs";
import { recordDiagnostic } from "./diagnostics.ts";
import type { ReadOnlyIsolationMode } from "./sandbox.ts";
import { listFlowTranscriptFiles as listRegisteredFiles, validateTranscriptRead, writeStageTranscript } from "./transcript-storage.ts";
export { pruneArchivedTranscriptDirs, resolveStageTranscriptRelPath } from "./transcript-storage.ts";
import type { ObservedToolCall, UsageSummary } from "./types.ts";

export interface StageTranscriptInput {
  projectCwd: string;
  flowId: string;
  stageId: string;
  nodeId?: string;
  roleId: string;
  modelLabel: string;
  execCwd: string;
  startedAt: string;
  endedAt: string;
  verdict: string;
  usage: UsageSummary | null;
  assistantText: string;
  messages: readonly unknown[];
  observedCalls: readonly ObservedToolCall[];
  error?: string | null;
  readOnlyIsolationMode?: ReadOnlyIsolationMode;
  maxRetainedFlows?: number;
}

const MAX_TOOL_RESULT_CHARS = 4_000;
const clipToolText = (s: string): string => (s.length > MAX_TOOL_RESULT_CHARS ? `${s.slice(0, MAX_TOOL_RESULT_CHARS)}…[truncated ${s.length - MAX_TOOL_RESULT_CHARS} chars]` : s);

function sanitizeContentPart(p: any, isToolResult: boolean): Record<string, unknown> {
  if (typeof p === "string") return { type: "text", text: isToolResult ? clipToolText(p) : p };
  if (!p || typeof p !== "object") return { type: "unknown", value: String(p) };
  if (p.type === "text" && typeof p.text === "string") return { type: "text", text: isToolResult ? clipToolText(p.text) : p.text };
  if (p.type === "toolCall") {
    return { type: "toolCall", id: p.id, name: p.name ?? p.toolName, args: p.arguments ?? p.input ?? p.args };
  }
  if ((p.type === "image" || p.type === "image_url") || (typeof p.data === "string" && p.data.length > 512)) {
    const rawLen = typeof p.data === "string" ? p.data.length : (typeof p.image_url?.url === "string" ? p.image_url.url.length : 0);
    return {
      type: typeof p.type === "string" ? p.type : "binary",
      ...(typeof p.mimeType === "string" ? { mimeType: p.mimeType } : {}),
      ...(rawLen > 0 ? { omittedBase64Chars: rawLen } : {}),
    };
  }
  return p as Record<string, unknown>;
}

function summarizeMessageItem(msg: any): Record<string, unknown> {
  if (!msg || typeof msg !== "object") return { raw: String(msg ?? "") };
  const role = typeof msg.role === "string" ? msg.role : "unknown";
  const isToolResult = role === "toolResult";
  if (typeof msg.content === "string") {
    return {
      role,
      ...(isToolResult && typeof msg.toolCallId === "string" ? { toolCallId: msg.toolCallId } : {}),
      ...(typeof msg.toolName === "string" ? { toolName: msg.toolName } : {}),
      text: isToolResult ? clipToolText(msg.content) : msg.content,
    };
  }
  if (Array.isArray(msg.content)) {
    const parts = msg.content.map((p: any) => sanitizeContentPart(p, isToolResult));
    return {
      role,
      ...(isToolResult && typeof msg.toolCallId === "string" ? { toolCallId: msg.toolCallId } : {}),
      ...(typeof msg.toolName === "string" ? { toolName: msg.toolName } : {}),
      parts,
    };
  }
  if (isToolResult) {
    const rawOut = typeof msg.output === "string"
      ? msg.output
      : typeof msg.text === "string"
        ? msg.text
        : undefined;
    return {
      role,
      toolCallId: msg.toolCallId,
      toolName: msg.toolName,
      isError: Boolean(msg.isError),
      ...(typeof msg.exitCode === "number" ? { exitCode: msg.exitCode } : {}),
      ...(rawOut !== undefined ? { output: clipToolText(rawOut) } : {}),
    };
  }
  return msg as Record<string, unknown>;
}

/**
 * Persists a specialist sub-session's full turn messages and tool calls as JSONL
 * under `<projectCwd>/.omp-enhance/transcripts/<flowId>/<stageId>.jsonl`.
 */
export function persistStageTranscript(input: StageTranscriptInput): string | null {
  try {
    const rows: Array<Record<string, unknown>> = [
      {
        kind: "stage_meta",
        flowId: input.flowId,
        stageId: input.stageId,
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        roleId: input.roleId,
        modelLabel: input.modelLabel,
        execCwd: input.execCwd,
        ...(input.readOnlyIsolationMode ? { readOnlyIsolationMode: input.readOnlyIsolationMode } : {}),
        startedAt: input.startedAt,
        endedAt: input.endedAt,
      },
    ];
    for (let i = 0; i < input.messages.length; i++) {
      rows.push({ kind: "message", index: i, ...summarizeMessageItem(input.messages[i]) });
    }
    for (const call of input.observedCalls) {
      rows.push({
        kind: "tool_call",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        isError: call.isError,
        ...(call.summary ? { summary: call.summary } : {}),
        ...(call.command ? { command: call.command } : {}),
        ...(call.exitCode !== undefined ? { exitCode: call.exitCode } : {}),
        ...(call.outputSnippet ? { outputSnippet: call.outputSnippet } : {}),
        touchedPaths: call.touchedPaths,
        timestamp: call.timestamp,
      });
    }
    rows.push({
      kind: "stage_outcome",
      verdict: input.verdict,
      usage: input.usage,
      assistantText: input.assistantText,
      ...(input.error ? { error: input.error } : {}),
      endedAt: input.endedAt,
    });
    const lines = rows.map((row) => JSON.stringify(redactStructuredValue(row)));
    return writeStageTranscript(input.projectCwd, input.flowId, input.stageId, lines.join("\n") + "\n", input.maxRetainedFlows);
  } catch (err) {
    recordDiagnostic("transcript:persist", `Failed to write transcript for stage "${input.stageId}"`, {
      cwd: input.projectCwd,
      error: err,
      persist: false,
    });
    return null;
  }
}

export function listFlowTranscriptFiles(projectCwd: string, flowId: string): string[] {
  try {
    return listRegisteredFiles(projectCwd, flowId).map(file => file.path);
  } catch {
    return [];
  }
}

export function formatStageTranscriptPreview(projectCwd: string, relOrAbsPath: string, maxLines = 40): string[] {
  try {
    const absPath = validateTranscriptRead(projectCwd, relOrAbsPath);
    const rawLines = readFileSync(absPath, "utf8").split("\n").filter((l) => l.trim().length > 0);
    const out: string[] = [];
    for (const raw of rawLines) {
      let row: any;
      try { row = redactStructuredValue(JSON.parse(raw)); } catch { continue; }
      if (row.kind === "stage_meta") {
        out.push(`=== 阶段 ${row.stageId} · 专员=${row.roleId} (${row.modelLabel}) ===`);
      } else if (row.kind === "message") {
        if (typeof row.text === "string" && row.text.trim()) {
          out.push(`[${row.role}] ${row.text.trim().slice(0, 320)}`);
        } else if (Array.isArray(row.parts)) {
          for (const p of row.parts) {
            if (p?.type === "text" && p.text?.trim()) out.push(`[${row.role}] ${String(p.text).trim().slice(0, 320)}`);
            else if (p?.type === "toolCall") out.push(`[${row.role} -> tool] ${p.name}(${JSON.stringify(p.args ?? {}).slice(0, 140)})`);
          }
        } else if (row.role === "toolResult") {
          out.push(`[toolResult ${row.toolName ?? ""}] ${row.isError ? "ERROR " : ""}${String(row.output ?? "").trim().slice(0, 200)}`);
        }
      } else if (row.kind === "stage_outcome") {
        const tok = row.usage ? ` · tokens=${row.usage.inputTokens}+${row.usage.outputTokens} ($${row.usage.costUsd.toFixed(4)})` : "";
        out.push(`--- 结论: ${row.verdict}${tok}${row.error ? ` · 错误: ${row.error}` : ""} ---`);
      }
      if (out.length >= maxLines) break;
    }
    return out;
  } catch (err) {
    return [`(读取对话记录失败: ${err instanceof Error ? err.message : String(err)})`];
  }
}

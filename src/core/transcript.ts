import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { recordDiagnostic } from "./diagnostics.ts";
import type { ReadOnlyIsolationMode } from "./sandbox.ts";
import { MAX_ARCHIVED_FLOW_RUNS } from "./store-schema.ts";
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

export function redactTranscriptSecrets(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-[REDACTED]")
    .replace(/\b([A-Za-z0-9_]*?(?:api[_-]?key|token|secret|password|authorization))\s*([=:])\s*(["']?)([^\s"'\\,;}\]&]+)\3/gi, "$1$2$3[REDACTED]$3")
    .replace(/(https?:\/\/)([^/@\s:]+):([^/@\s]+)@/gi, "$1[REDACTED]:[REDACTED]@");
}

function redactStructuredValue<T>(val: T): T {
  if (typeof val === "string") return redactTranscriptSecrets(val) as unknown as T;
  if (Array.isArray(val)) return val.map((item) => redactStructuredValue(item)) as unknown as T;
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = redactStructuredValue(v);
    }
    return out as T;
  }
  return val;
}

function ensureEnhanceGitignore(projectCwd: string): void {
  const enhanceDir = path.join(projectCwd, ".omp-enhance");
  const gitignorePath = path.join(enhanceDir, ".gitignore");
  if (!existsSync(gitignorePath)) {
    mkdirSync(enhanceDir, { recursive: true });
    writeFileSync(gitignorePath, "*\n", "utf8");
  }
}

export function pruneArchivedTranscriptDirs(
  projectCwd: string,
  keepFlowId: string,
  maxRetainedFlows = MAX_ARCHIVED_FLOW_RUNS,
): number {
  const transcriptsRoot = path.join(projectCwd, ".omp-enhance", "transcripts");
  if (!existsSync(transcriptsRoot) || maxRetainedFlows < 1) return 0;
  const keepSeg = safeSegment(keepFlowId);
  const dirs = readdirSync(transcriptsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (dirs.length <= maxRetainedFlows) return 0;
  const candidates = dirs
    .filter((d) => d.name !== keepSeg)
    .map((d) => {
      const fullPath = path.join(transcriptsRoot, d.name);
      let mtimeMs = 0;
      try { mtimeMs = statSync(fullPath).mtimeMs; } catch {}
      return { name: d.name, fullPath, mtimeMs };
    })
    .sort((a, b) => (a.mtimeMs !== b.mtimeMs ? a.mtimeMs - b.mtimeMs : a.name.localeCompare(b.name)));
  const excess = dirs.length - maxRetainedFlows;
  let removed = 0;
  for (let i = 0; i < excess && i < candidates.length; i += 1) {
    try {
      rmSync(candidates[i]!.fullPath, { recursive: true, force: true });
      removed += 1;
    } catch {}
  }
  return removed;
}

const safeSegment = (raw: string): string =>
  raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "stage";

export function resolveStageTranscriptRelPath(flowId: string, stageId: string): string {
  return path.posix.join(".omp-enhance", "transcripts", safeSegment(flowId), `${safeSegment(stageId)}.jsonl`);
}

function summarizeMessageItem(msg: any): Record<string, unknown> {
  if (!msg || typeof msg !== "object") return { raw: String(msg ?? "") };
  const role = typeof msg.role === "string" ? msg.role : "unknown";
  if (typeof msg.content === "string") {
    return { role, text: msg.content };
  }
  if (Array.isArray(msg.content)) {
    const parts = msg.content.map((p: any) => {
      if (typeof p === "string") return { type: "text", text: p };
      if (!p || typeof p !== "object") return { type: "unknown", value: String(p) };
      if (p.type === "text" && typeof p.text === "string") return { type: "text", text: p.text };
      if (p.type === "toolCall") {
        return {
          type: "toolCall",
          id: p.id,
          name: p.name ?? p.toolName,
          args: p.arguments ?? p.input ?? p.args,
        };
      }
      return p;
    });
    return { role, parts };
  }
  if (role === "toolResult") {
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
      ...(rawOut !== undefined ? { output: rawOut.slice(0, 4_000) } : {}),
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
    const relPath = resolveStageTranscriptRelPath(input.flowId, input.stageId);
    const absPath = path.join(input.projectCwd, relPath);
    ensureEnhanceGitignore(input.projectCwd);
    mkdirSync(path.dirname(absPath), { recursive: true });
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
    writeFileSync(absPath, `${lines.join("\n")}\n`, "utf8");
    pruneArchivedTranscriptDirs(input.projectCwd, input.flowId, input.maxRetainedFlows);
    return relPath;
  } catch (err) {
    recordDiagnostic("transcript:persist", `Failed to write transcript for stage "${input.stageId}"`, {
      cwd: input.projectCwd,
      error: err,
    });
    return null;
  }
}

export function listFlowTranscriptFiles(projectCwd: string, flowId: string): string[] {
  const dir = path.join(projectCwd, ".omp-enhance", "transcripts", safeSegment(flowId));
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort()
      .map((f) => path.posix.join(".omp-enhance", "transcripts", safeSegment(flowId), f));
  } catch {
    return [];
  }
}

export function formatStageTranscriptPreview(projectCwd: string, relOrAbsPath: string, maxLines = 40): string[] {
  const absPath = path.isAbsolute(relOrAbsPath) ? relOrAbsPath : path.join(projectCwd, relOrAbsPath);
  if (!existsSync(absPath)) return [`(未找到对话记录文件: ${relOrAbsPath})`];
  try {
    const rawLines = readFileSync(absPath, "utf8").split("\n").filter((l) => l.trim().length > 0);
    const out: string[] = [];
    for (const raw of rawLines) {
      let row: any;
      try { row = JSON.parse(raw); } catch { continue; }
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

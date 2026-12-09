import { cleanToolResultText, isUnexecutedToolResult, type ToolResultObservationInput } from "./tool-observation.ts";

export const LOOP_GUARD_MARKER = "[omp-enhance loop-guard]";
export type LoopGuardKind = "repeated_edit_failure" | "repeated_error_loop" | "redundant_read_loop";
export type LoopGuardSeverity = "none" | "nudge" | "escalate";

export interface LoopGuardDecision {
  severity: LoopGuardSeverity;
  kind?: LoopGuardKind;
  count: number;
  target?: string;
  notice?: string;
  reason?: string;
}

const MUTATE_FILE_TOOLS = new Set(["edit", "apply_patch", "multi_edit", "ast_edit", "write"]);
const STATIC_READ_TOOLS = new Set(["read", "grep", "glob", "find", "ls", "view_file", "list_dir"]);
const ERROR_LINE_RE = new RegExp(
  "\\b(error|failed|failure|exception|traceback|syntaxerror|typeerror|referenceerror"
  + "|enoent|eacces|permission denied|command not found|not found|cannot find"
  + "|modulenotfounderror|importerror|assertionerror)\\b",
  "i",
);

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

function extractResultText(content: unknown, details?: Record<string, unknown>): string {
  if (typeof content === "string") return cleanToolResultText(content);
  if (Array.isArray(content)) {
    const parts = content
      .map((b) => (typeof asRecord(b)?.text === "string" ? String(asRecord(b)!.text) : ""))
      .filter(Boolean);
    if (parts.length > 0) return cleanToolResultText(parts.join("\n"));
  }
  for (const key of ["stderr", "error", "message", "output", "stdout"] as const) {
    if (typeof details?.[key] === "string" && details[key]) return cleanToolResultText(String(details[key]));
  }
  return "";
}

function extractTargetPath(input: unknown): string {
  const rec = asRecord(input);
  if (!rec) return "";
  for (const key of ["path", "file_path", "filePath", "target", "filename"] as const) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function normalizeErrorLine(line: string): string {
  return line
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\b\d+(?:\.\d+)?(?:ms|s|us|ns)?\b/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 120);
}

function buildErrorSignature(toolName: string, details: Record<string, unknown> | undefined, content: unknown, input: unknown): string {
  const exitVal = typeof details?.exitCode === "number" ? details.exitCode
    : typeof details?.code === "number" ? details.code : "err";
  const text = extractResultText(content, details);
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const tail = lines.slice(-12);
  const informative = [...tail].reverse().find((l) => ERROR_LINE_RE.test(l))
    ?? tail.at(-1)
    ?? extractTargetPath(input)
    ?? String(asRecord(input)?.command ?? "").slice(0, 80);
  return `${toolName}|${exitVal}|${normalizeErrorLine(informative || "unknown")}`;
}

function canonicalizeArgs(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input !== "object") return String(input).slice(0, 160);
  if (Array.isArray(input)) return `[${input.slice(0, 12).map(canonicalizeArgs).join(",")}]`;
  const rec = input as Record<string, unknown>;
  const keys = Object.keys(rec).sort().slice(0, 16);
  return `{${keys.map((k) => `${k}:${canonicalizeArgs(rec[k])}`).join(",")}}`;
}

export function appendLoopGuardNotice(content: unknown, notice: string): unknown[] | undefined {
  if (!Array.isArray(content) || !notice) return undefined;
  const last = asRecord(content.at(-1))?.text;
  if (typeof last === "string" && last.startsWith(`${LOOP_GUARD_MARKER} `)) return undefined;
  return [...content, { type: "text", text: notice }];
}

/**
 * Domain-agnostic deterministic stall & thrash detector for specialist stage turns.
 * Catches repeated failing edits, repeated identical command/tool errors (both
 * consecutive and recurring across failed edits), and redundant identical read loops.
 */
export class StageLoopGuard {
  private readonly strict: boolean;
  private lastEditFail: { target: string; count: number } | null = null;
  private lastErrorConsecutive: { sig: string; count: number } | null = null;
  private lastErrorAcrossEdits: { sig: string; count: number } | null = null;
  private lastReadCall: { key: string; count: number } | null = null;
  private totalNudges = 0;

  constructor(options?: { strict?: boolean }) {
    this.strict = options?.strict === true;
  }

  reset(): void {
    this.lastEditFail = null;
    this.lastErrorConsecutive = null;
    this.lastErrorAcrossEdits = null;
    this.lastReadCall = null;
    this.totalNudges = 0;
  }

  observeToolResult(ev: ToolResultObservationInput): LoopGuardDecision {
    if (!ev || typeof ev.toolName !== "string" || !ev.toolName || ev.toolName.startsWith("enhance_")) {
      return { severity: "none", count: 0 };
    }
    const details = asRecord(ev.details);
    if (isUnexecutedToolResult(details)) return { severity: "none", count: 0 };
    const isFailure = ev.isError === true
      || (typeof details?.exitCode === "number" && details.exitCode !== 0)
      || (typeof details?.code === "number" && details.code !== 0);
    const toolName = ev.toolName;

    if (isFailure) {
      this.lastReadCall = null;
      if (MUTATE_FILE_TOOLS.has(toolName)) {
        this.lastErrorConsecutive = null;
        const target = extractTargetPath(ev.input) || "(unknown target)";
        const count = this.lastEditFail?.target === target ? this.lastEditFail.count + 1 : 1;
        this.lastEditFail = { target, count };
        if (count >= 3) {
          const reason = `persistent ${toolName} failure (${count}x) on ${target}`;
          return {
            severity: "escalate", kind: "repeated_edit_failure", count, target, reason,
            notice: `${LOOP_GUARD_MARKER} Persistent ${toolName} failure (${count}x) on "${target}". Stop repeating the same edit; re-read the exact surrounding lines or rewrite the section cleanly.`,
          };
        }
        if (count === 2) {
          this.totalNudges += 1;
          const escalate = this.totalNudges >= 3;
          return {
            severity: escalate ? "escalate" : "nudge", kind: "repeated_edit_failure", count, target,
            ...(escalate ? { reason: `repeated thrash across tools (${toolName} on ${target})` } : {}),
            notice: `${LOOP_GUARD_MARKER} Repeated ${toolName} failure (${count}x) on "${target}". Re-read the exact lines around your target before retrying.`,
          };
        }
        return { severity: "none", count };
      }

      this.lastEditFail = null;
      const sig = buildErrorSignature(toolName, details, ev.content, ev.input);
      const consec = this.lastErrorConsecutive?.sig === sig ? this.lastErrorConsecutive.count + 1 : 1;
      const across = this.lastErrorAcrossEdits?.sig === sig ? this.lastErrorAcrossEdits.count + 1 : 1;
      this.lastErrorConsecutive = { sig, count: consec };
      this.lastErrorAcrossEdits = { sig, count: across };

      const acrossNudgeAt = this.strict ? 2 : 3;
      const acrossEscalateAt = this.strict ? 3 : 4;
      if (consec >= 3 || across >= acrossEscalateAt) {
        const count = Math.max(consec, across);
        const reason = `persistent identical ${toolName} error (${count}x): ${sig.split("|")[2] ?? sig}`;
        return {
          severity: "escalate", kind: "repeated_error_loop", count, target: toolName, reason,
          notice: `${LOOP_GUARD_MARKER} Persistent identical ${toolName} error (${count}x). Stop repeating the same failing approach; inspect the root cause or switch strategy.`,
        };
      }
      if (consec === 2 || across === acrossNudgeAt) {
        this.totalNudges += 1;
        const escalate = this.totalNudges >= 3;
        const acrossHint = across === acrossNudgeAt && consec < 2
          ? `Repeated identical ${toolName} error (${across}x across edits). Your recent edits did not resolve the root cause; inspect the failing code/data directly before editing again.`
          : `Repeated identical ${toolName} error (${consec}x). Do not re-run the same failing command unchanged; inspect the error output and change your approach.`;
        return {
          severity: escalate ? "escalate" : "nudge", kind: "repeated_error_loop", count: Math.max(consec, across), target: toolName,
          ...(escalate ? { reason: `repeated thrash across tools (${toolName})` } : {}),
          notice: `${LOOP_GUARD_MARKER} ${acrossHint}`,
        };
      }
      return { severity: "none", count: Math.max(consec, across) };
    }

    // Successful tool execution:
    if (MUTATE_FILE_TOOLS.has(toolName)) {
      this.lastEditFail = null;
      this.lastErrorConsecutive = null;
      this.lastReadCall = null;
      // Preserve lastErrorAcrossEdits so repeated failed fix cycles are still detected.
      return { severity: "none", count: 0 };
    }
    if (STATIC_READ_TOOLS.has(toolName)) {
      const key = `${toolName}:${canonicalizeArgs(ev.input)}`;
      const count = this.lastReadCall?.key === key ? this.lastReadCall.count + 1 : 1;
      this.lastReadCall = { key, count };
      const readNudgeAt = this.strict ? 2 : 3;
      const readEscalateAt = this.strict ? 3 : 4;
      if (count >= readEscalateAt) {
        return {
          severity: "escalate", kind: "redundant_read_loop", count, target: toolName,
          reason: `persistent identical ${toolName} read loop (${count}x)`,
          notice: `${LOOP_GUARD_MARKER} Persistent identical ${toolName} call (${count}x) with unchanged arguments. Stop re-reading the same result; proceed to action or call enhance_handoff.`,
        };
      }
      if (count === readNudgeAt) {
        this.totalNudges += 1;
        const escalate = this.totalNudges >= 3;
        return {
          severity: escalate ? "escalate" : "nudge", kind: "redundant_read_loop", count, target: toolName,
          ...(escalate ? { reason: `repeated thrash across tools (${toolName} spin)` } : {}),
          notice: `${LOOP_GUARD_MARKER} Repeated identical ${toolName} call (${count}x) with unchanged arguments.`
            + " You already have this result in context; move to the next step or submit enhance_handoff.",
        };
      }
      return { severity: "none", count };
    }

    // Non-read tool succeeded (e.g. bash/python/fetch passed): clear all error/spin streaks.
    this.lastEditFail = null;
    this.lastErrorConsecutive = null;
    this.lastErrorAcrossEdits = null;
    this.lastReadCall = null;
    return { severity: "none", count: 0 };
  }
}

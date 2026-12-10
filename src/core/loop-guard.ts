import { cleanToolResultText, isUnexecutedToolResult, type ToolResultObservationInput } from "./tool-observation.ts";

export const LOOP_GUARD_MARKER = "[omp-enhance loop-guard]";
export type LoopGuardKind = "repeated_edit_failure" | "repeated_error_loop" | "redundant_read_loop";
export type LoopGuardSeverity = "none" | "nudge" | "escalate" | "stop";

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
const READONLY_BASH_RE = /^(?:git\s+(?:status|diff|log|show|branch|rev-parse)\b|ls\b|pwd\b|cat\b|head\b|tail\b|wc\b|find\b|rg\b|grep\b|sort\b|uniq\b|cut\b|tr\b|stat\b|file\b|which\b|tree\b|true\b|:)/;

function isReadOnlyInspectionBash(toolName: string, input: unknown): boolean {
  if (toolName !== "bash") return false;
  const cmd = String(asRecord(input)?.command ?? "").replace(/(?:^|\s)2>\/dev\/null(?=\s|$)/g, " ").trim();
  if (!cmd || /[><`;]|\$\(/.test(cmd)) return false;
  const segs = cmd.split(/\s*(?:&&|\|\||\|)\s*/).map((s) => s.trim()).filter(Boolean);
  return segs.length > 0 && segs.every((s) => READONLY_BASH_RE.test(s) && !(s.startsWith("find") && /\s-(?:delete|exec|execdir|ok|okdir)\b/.test(s)));
}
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
  private errorHistory = new Map<string, number>();
  private lastReadCall: { key: string; count: number } | null = null;
  private recentReadKeys: string[] = [];
  private totalNudges = 0;
  private totalEscalations = 0;

  constructor(options?: { strict?: boolean }) {
    this.strict = options?.strict === true;
  }

  reset(): void {
    this.lastEditFail = null;
    this.lastErrorConsecutive = null;
    this.lastErrorAcrossEdits = null;
    this.errorHistory.clear();
    this.lastReadCall = null;
    this.recentReadKeys = [];
    this.totalNudges = 0;
    this.totalEscalations = 0;
  }

  private escalateOrStop(kind: LoopGuardKind, count: number, target: string, reason: string, notice: string): LoopGuardDecision {
    this.totalEscalations += 1;
    const stop = this.totalEscalations >= 3;
    return { severity: stop ? "stop" : "escalate", kind, count, target, reason, notice };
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
      this.recentReadKeys = [];
      if (MUTATE_FILE_TOOLS.has(toolName)) {
        this.lastErrorConsecutive = null;
        const target = extractTargetPath(ev.input) || "(unknown target)";
        const count = this.lastEditFail?.target === target ? this.lastEditFail.count + 1 : 1;
        this.lastEditFail = { target, count };
        const editKey = `edit:${target}`;
        const totalOnTarget = (this.errorHistory.get(editKey) ?? 0) + 1;
        this.errorHistory.set(editKey, totalOnTarget);
        const effCount = Math.max(count, totalOnTarget);
        if (effCount >= 3) {
          const reason = `persistent ${toolName} failure (${effCount}x) on ${target}`;
          return this.escalateOrStop(
            "repeated_edit_failure", effCount, target, reason,
            `${LOOP_GUARD_MARKER} Persistent ${toolName} failure (${effCount}x) on "${target}". Stop repeating the same edit; re-read the exact surrounding lines or rewrite the section cleanly.`,
          );
        }
        if (effCount === 2) {
          this.totalNudges += 1;
          if (this.totalNudges >= 3) {
            return this.escalateOrStop(
              "repeated_edit_failure", effCount, target,
              `repeated thrash across tools (${toolName} on ${target})`,
              `${LOOP_GUARD_MARKER} Repeated ${toolName} failure (${effCount}x) on "${target}". Re-read the exact lines around your target before retrying.`,
            );
          }
          return {
            severity: "nudge", kind: "repeated_edit_failure", count: effCount, target,
            notice: `${LOOP_GUARD_MARKER} Repeated ${toolName} failure (${effCount}x) on "${target}". Re-read the exact lines around your target before retrying.`,
          };
        }
        return { severity: "none", count: effCount };
      }

      this.lastEditFail = null;
      const sig = buildErrorSignature(toolName, details, ev.content, ev.input);
      const consec = this.lastErrorConsecutive?.sig === sig ? this.lastErrorConsecutive.count + 1 : 1;
      const across = this.lastErrorAcrossEdits?.sig === sig ? this.lastErrorAcrossEdits.count + 1 : 1;
      const seen = (this.errorHistory.get(sig) ?? 0) + 1;
      this.errorHistory.set(sig, seen);
      this.lastErrorConsecutive = { sig, count: consec };
      this.lastErrorAcrossEdits = { sig, count: across };

      const acrossNudgeAt = this.strict ? 2 : 3;
      const acrossEscalateAt = this.strict ? 3 : 4;
      const effAcross = Math.max(across, seen);
      if (consec >= 3 || effAcross >= acrossEscalateAt) {
        const count = Math.max(consec, effAcross);
        const reason = `persistent identical ${toolName} error (${count}x): ${sig.split("|")[2] ?? sig}`;
        return this.escalateOrStop(
          "repeated_error_loop", count, toolName, reason,
          `${LOOP_GUARD_MARKER} Persistent identical ${toolName} error (${count}x). Stop repeating the same failing approach; inspect the root cause or switch strategy.`,
        );
      }
      if (consec === 2 || effAcross === acrossNudgeAt) {
        this.totalNudges += 1;
        const acrossHint = effAcross === acrossNudgeAt && consec < 2
          ? `Repeated identical ${toolName} error (${effAcross}x across edits). Your recent edits did not resolve the root cause; inspect the failing code/data directly before editing again.`
          : `Repeated identical ${toolName} error (${consec}x). Do not re-run the same failing command unchanged; inspect the error output and change your approach.`;
        if (this.totalNudges >= 3) {
          return this.escalateOrStop("repeated_error_loop", Math.max(consec, effAcross), toolName, `repeated thrash across tools (${toolName})`, `${LOOP_GUARD_MARKER} ${acrossHint}`);
        }
        return {
          severity: "nudge", kind: "repeated_error_loop", count: Math.max(consec, effAcross), target: toolName,
          notice: `${LOOP_GUARD_MARKER} ${acrossHint}`,
        };
      }
      return { severity: "none", count: Math.max(consec, effAcross) };
    }

    // Successful tool execution:
    if (MUTATE_FILE_TOOLS.has(toolName)) {
      this.lastEditFail = null;
      this.lastErrorConsecutive = null;
      this.lastReadCall = null;
      this.recentReadKeys = [];
      const target = extractTargetPath(ev.input);
      if (target) this.errorHistory.delete(`edit:${target}`);
      // Preserve lastErrorAcrossEdits & non-edit errorHistory so repeated failed fix cycles are detected.
      return { severity: "none", count: 0 };
    }
    if (STATIC_READ_TOOLS.has(toolName) || isReadOnlyInspectionBash(toolName, ev.input)) {
      const key = `${toolName}:${canonicalizeArgs(ev.input)}`;
      const consec = this.lastReadCall?.key === key ? this.lastReadCall.count + 1 : 1;
      this.lastReadCall = { key, count: consec };
      this.recentReadKeys.push(key);
      if (this.recentReadKeys.length > 8) this.recentReadKeys.shift();
      // Detect strict 2-step read oscillation (A -> B -> A -> B -> A -> B) without false-triggering on distinct sweeps.
      const len = this.recentReadKeys.length;
      const alt4 = len >= 4
        && this.recentReadKeys[len - 1] === this.recentReadKeys[len - 3]
        && this.recentReadKeys[len - 2] === this.recentReadKeys[len - 4]
        && this.recentReadKeys[len - 1] !== this.recentReadKeys[len - 2];
      const alt6 = alt4 && len >= 6
        && this.recentReadKeys[len - 3] === this.recentReadKeys[len - 5]
        && this.recentReadKeys[len - 4] === this.recentReadKeys[len - 6];
      const readNudgeAt = this.strict ? 2 : 3;
      const readEscalateAt = this.strict ? 3 : 4;
      const count = alt6 ? Math.max(consec, readEscalateAt) : alt4 ? Math.max(consec, readNudgeAt) : consec;
      if (count >= readEscalateAt) {
        return this.escalateOrStop(
          "redundant_read_loop", count, toolName, `persistent identical ${toolName} read loop (${count}x)`,
          `${LOOP_GUARD_MARKER} Persistent identical ${toolName} call (${count}x) with unchanged arguments. Stop re-reading the same result; proceed to action or call enhance_handoff.`,
        );
      }
      if (count === readNudgeAt) {
        this.totalNudges += 1;
        const notice = `${LOOP_GUARD_MARKER} Repeated identical ${toolName} call (${count}x) with unchanged arguments.`
          + " You already have this result in context; move to the next step or submit enhance_handoff.";
        if (this.totalNudges >= 3) {
          return this.escalateOrStop("redundant_read_loop", count, toolName, `repeated thrash across tools (${toolName} spin)`, notice);
        }
        return { severity: "nudge", kind: "redundant_read_loop", count, target: toolName, notice };
      }
      return { severity: "none", count };
    }

    // Non-read tool succeeded (e.g. non-inspection bash/python/fetch passed): clear all error/spin streaks.
    this.lastEditFail = null;
    this.lastErrorConsecutive = null;
    this.lastErrorAcrossEdits = null;
    this.errorHistory.clear();
    this.lastReadCall = null;
    this.recentReadKeys = [];
    return { severity: "none", count: 0 };
  }
}

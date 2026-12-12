import { createHash } from "node:crypto";
import { cleanToolResultText, isUnexecutedToolResult, LOCAL_FILE_MUTATE_TOOLS, type ToolResultObservationInput } from "./tool-observation.ts";

export const LOOP_GUARD_MARKER = "[omp-rails loop-guard]";
export type LoopGuardKind = "repeated_edit_failure" | "repeated_error_loop" | "redundant_read_loop" | "high_tool_churn";
export type LoopGuardSeverity = "none" | "nudge" | "escalate" | "stop";

export interface LoopGuardDecision {
  severity: LoopGuardSeverity;
  kind?: LoopGuardKind;
  count: number;
  target?: string;
  notice?: string;
  reason?: string;
}

const STATIC_READ_TOOLS = new Set(["read", "grep", "glob", "find", "ls", "view_file", "list_dir", "lsp", "ast_grep", "web_search"]);
const READONLY_BASH_RE = /^(?:git\s+(?:status|diff|log|show|branch|rev-parse)\b|ls\b|pwd\b|cat\b|head\b|tail\b|wc\b|find\b|rg\b|grep\b|sort\b|uniq\b|cut\b|tr\b|stat\b|file\b|which\b|tree\b|true\b|:)/;
const READONLY_GIT_BRANCH_RE = /^git\s+branch(?:\s+(?:-[arvl]+|--(?:all|remotes|list|verbose|show-current|contains|no-contains|merged|no-merged)))*\s*$/;
const GENERIC_FOOTER_RE = /^(?:error:\s*script\b.*exited with code|found\s+\d+\s+errors?\b|ran\s+\d+\s+tests?\b|=+\s*\d+\s+failed\b|command failed\b|exit(?:ed)?\s+(?:with\s+)?code\s+\d+)/i;

function splitUnquotedShellSegments(cmd: string): string[] {
  const segs: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote && cmd[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if ((ch === "&" && cmd[i + 1] === "&") || (ch === "|" && cmd[i + 1] === "|")) {
      segs.push(cur.trim()); cur = ""; i += 1; continue;
    }
    if (ch === "|") { segs.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) segs.push(cur.trim());
  return segs.filter(Boolean);
}

export function isReadOnlyInspectionBash(toolName: string, input: unknown): boolean {
  if (toolName !== "bash") return false;
  const cmd = String(asRecord(input)?.command ?? "").replace(/(?:^|\s)2>\/dev\/null(?=\s|$)/g, " ").trim();
  if (!cmd || /[\n\r><`;]|\$\(|(?<!&)&(?!&)/.test(cmd)) return false;
  const segs = splitUnquotedShellSegments(cmd);
  return segs.length > 0 && segs.every((s) =>
    READONLY_BASH_RE.test(s)
    && (!s.startsWith("git branch") || READONLY_GIT_BRANCH_RE.test(s))
    && !(s.startsWith("git diff") && /(?:^|\s)--output(?:=|\s)/.test(s))
    && !(s.startsWith("sort") && /(?:^|\s)(?:-o|--output(?:=|\s))/.test(s))
    && !(s.startsWith("find") && /\s-(?:delete|exec|execdir|ok|okdir)\b/.test(s)));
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

function normalizeBashKey(input: unknown): string {
  const cmd = String(asRecord(input)?.command ?? "").trim().replace(/\s+/g, " ");
  return cmd.slice(0, 80).toLowerCase();
}

function buildErrorSignature(toolName: string, details: Record<string, unknown> | undefined, content: unknown, input: unknown): string {
  const exitVal = typeof details?.exitCode === "number" ? details.exitCode
    : typeof details?.code === "number" ? details.code : "err";
  const text = extractResultText(content, details);
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const tail = lines.slice(-24);
  const specific = tail.filter((l) => !GENERIC_FOOTER_RE.test(l));
  const informative = specific.find((l) => ERROR_LINE_RE.test(l))
    || [...specific].reverse()[0]
    || [...tail].reverse().find((l) => ERROR_LINE_RE.test(l))
    || tail.at(-1)
    || extractTargetPath(input)
    || normalizeBashKey(input);
  const cmdScope = toolName === "bash" ? `:${normalizeBashKey(input)}` : "";
  return `${toolName}${cmdScope}|${exitVal}|${normalizeErrorLine(informative || "unknown")}`;
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function canonicalizeArgs(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input !== "object") {
    const s = String(input);
    return s.length <= 160 ? s : `${s.slice(0, 120)}#${shortHash(s)}`;
  }
  if (Array.isArray(input)) return `[${input.slice(0, 12).map(canonicalizeArgs).join(",")}]`;
  const rec = input as Record<string, unknown>;
  const keys = Object.keys(rec).sort().slice(0, 16);
  return `{${keys.map((k) => `${k}:${canonicalizeArgs(rec[k])}`).join(",")}}`;
}

export function appendLoopGuardNotice(content: unknown, notice: string): unknown[] | undefined {
  if (!notice) return undefined;
  if (typeof content === "string") {
    if (content.includes(`${LOOP_GUARD_MARKER} `)) return undefined;
    return [{ type: "text", text: content }, { type: "text", text: notice }];
  }
  if (!Array.isArray(content)) return undefined;
  const last = asRecord(content.at(-1))?.text;
  if (typeof last === "string" && last.startsWith(`${LOOP_GUARD_MARKER} `)) return undefined;
  return [...content, { type: "text", text: notice }];
}

export class StageLoopGuard {
  private readonly strict: boolean;
  private readonly repeatThreshold: number;
  private readonly convergenceNudgeAt: number;
  private lastEditFail: { target: string; count: number } | null = null;
  private lastErrorConsecutive: { sig: string; count: number } | null = null;
  private lastErrorAcrossEdits: { sig: string; count: number } | null = null;
  private errorHistory = new Map<string, number>();
  private lastReadCall: { key: string; count: number } | null = null;
  private recentReadKeys: string[] = [];
  private totalToolCalls = 0;
  private totalNudges = 0;
  private totalEscalations = 0;

  constructor(options?: { strict?: boolean; repeatThreshold?: number; convergenceNudgeAt?: number }) {
    this.strict = options?.strict === true;
    const defaultThresh = this.strict ? 2 : 3;
    this.repeatThreshold = typeof options?.repeatThreshold === "number" && options.repeatThreshold >= 2
      ? Math.round(options.repeatThreshold)
      : defaultThresh;
    this.convergenceNudgeAt = typeof options?.convergenceNudgeAt === "number" && options.convergenceNudgeAt >= 5
      ? Math.round(options.convergenceNudgeAt)
      : (this.strict ? 20 : 30);
  }

  reset(): void {
    this.lastEditFail = null;
    this.lastErrorConsecutive = null;
    this.lastErrorAcrossEdits = null;
    this.errorHistory.clear();
    this.lastReadCall = null;
    this.recentReadKeys = [];
    this.totalToolCalls = 0;
    this.totalNudges = 0;
    this.totalEscalations = 0;
  }

  private checkConvergenceBudget(toolName: string): LoopGuardDecision {
    if (this.totalToolCalls === this.convergenceNudgeAt) {
      return {
        severity: "nudge", kind: "high_tool_churn", count: this.totalToolCalls, target: toolName,
        notice: `${LOOP_GUARD_MARKER} This step has executed ${this.totalToolCalls} tool calls. Batch remaining actions where possible, verify results, and converge cleanly — or call need_decision if blocked.`,
      };
    }
    if (this.totalToolCalls === this.convergenceNudgeAt + 20) {
      return {
        severity: "escalate", kind: "high_tool_churn", count: this.totalToolCalls, target: toolName,
        notice: `${LOOP_GUARD_MARKER} High tool-call count (${this.totalToolCalls} calls in one step). Stop micro-stepping; summarize verified progress and finish now, or call need_decision to hand blockers back to the user.`,
      };
    }
    return { severity: "none", count: 0 };
  }

  private escalateOrStop(kind: LoopGuardKind, count: number, target: string, reason: string, notice: string): LoopGuardDecision {
    this.totalEscalations += 1;
    const stop = this.totalEscalations >= 3;
    return { severity: stop ? "stop" : "escalate", kind, count, target, reason, notice };
  }

  private handleEditFailure(toolName: string, input: unknown): LoopGuardDecision {
    this.lastErrorConsecutive = null;
    const target = extractTargetPath(input) || "(unknown target)";
    const count = this.lastEditFail?.target === target ? this.lastEditFail.count + 1 : 1;
    this.lastEditFail = { target, count };
    const editKey = `edit:${target}`;
    const totalOnTarget = (this.errorHistory.get(editKey) ?? 0) + 1;
    this.errorHistory.set(editKey, totalOnTarget);
    const effCount = Math.max(count, totalOnTarget);
    if (effCount >= 3) {
      return this.escalateOrStop(
        "repeated_edit_failure", effCount, target, `persistent ${toolName} failure (${effCount}x) on ${target}`,
        `${LOOP_GUARD_MARKER} Persistent ${toolName} failure (${effCount}x) on "${target}". Stop repeating the same edit; re-read the exact surrounding lines or rewrite the section cleanly.`,
      );
    }
    if (effCount === 2) {
      this.totalNudges += 1;
      const notice = `${LOOP_GUARD_MARKER} Repeated ${toolName} failure (${effCount}x) on "${target}". Re-read the exact lines around your target before retrying.`;
      if (this.totalNudges >= 3) {
        return this.escalateOrStop("repeated_edit_failure", effCount, target, `repeated thrash across tools (${toolName} on ${target})`, notice);
      }
      return { severity: "nudge", kind: "repeated_edit_failure", count: effCount, target, notice };
    }
    return { severity: "none", count: effCount };
  }

  private handleCommandFailure(toolName: string, details: Record<string, unknown> | undefined, content: unknown, input: unknown): LoopGuardDecision {
    this.lastEditFail = null;
    const sig = buildErrorSignature(toolName, details, content, input);
    const consec = this.lastErrorConsecutive?.sig === sig ? this.lastErrorConsecutive.count + 1 : 1;
    const across = this.lastErrorAcrossEdits?.sig === sig ? this.lastErrorAcrossEdits.count + 1 : 1;
    const seen = (this.errorHistory.get(sig) ?? 0) + 1;
    this.errorHistory.set(sig, seen);
    this.lastErrorConsecutive = { sig, count: consec };
    this.lastErrorAcrossEdits = { sig, count: across };

    const acrossNudgeAt = this.repeatThreshold;
    const acrossEscalateAt = this.repeatThreshold + 1;
    const effAcross = Math.max(across, seen);
    if (consec >= 3 || effAcross >= acrossEscalateAt) {
      const count = Math.max(consec, effAcross);
      return this.escalateOrStop(
        "repeated_error_loop", count, toolName, `persistent identical ${toolName} error (${count}x): ${sig.split("|")[2] ?? sig}`,
        `${LOOP_GUARD_MARKER} Persistent identical ${toolName} error (${count}x). Stop repeating the same failing approach; inspect the root cause or switch strategy.`,
      );
    }
    if (consec === 2 || effAcross === acrossNudgeAt) {
      this.totalNudges += 1;
      const hint = effAcross === acrossNudgeAt && consec < 2
        ? `Repeated identical ${toolName} error (${effAcross}x across edits). Your recent edits did not resolve the root cause; inspect the failing code/data directly before editing again.`
        : `Repeated identical ${toolName} error (${consec}x). Do not re-run the same failing command unchanged; inspect the error output and change your approach.`;
      if (this.totalNudges >= 3) {
        return this.escalateOrStop("repeated_error_loop", Math.max(consec, effAcross), toolName, `repeated thrash across tools (${toolName})`, `${LOOP_GUARD_MARKER} ${hint}`);
      }
      return { severity: "nudge", kind: "repeated_error_loop", count: Math.max(consec, effAcross), target: toolName, notice: `${LOOP_GUARD_MARKER} ${hint}` };
    }
    return { severity: "none", count: Math.max(consec, effAcross) };
  }

  private handleReadRepeat(toolName: string, input: unknown, resultSig?: string): LoopGuardDecision {
    const key = `${toolName}:${canonicalizeArgs(input)}${resultSig ? `|out:${resultSig}` : ""}`;
    const consec = this.lastReadCall?.key === key ? this.lastReadCall.count + 1 : 1;
    this.lastReadCall = { key, count: consec };
    this.recentReadKeys.push(key);
    if (this.recentReadKeys.length > 8) this.recentReadKeys.shift();
    const len = this.recentReadKeys.length;
    const alt4 = len >= 4
      && this.recentReadKeys[len - 1] === this.recentReadKeys[len - 3]
      && this.recentReadKeys[len - 2] === this.recentReadKeys[len - 4]
      && this.recentReadKeys[len - 1] !== this.recentReadKeys[len - 2];
    const alt6 = alt4 && len >= 6
      && this.recentReadKeys[len - 3] === this.recentReadKeys[len - 5]
      && this.recentReadKeys[len - 4] === this.recentReadKeys[len - 6];
    const readNudgeAt = this.repeatThreshold;
    const readEscalateAt = this.repeatThreshold + 1;
    const count = alt6 ? Math.max(consec, readEscalateAt) : alt4 ? Math.max(consec, readNudgeAt) : consec;
    if (count >= readEscalateAt) {
      return this.escalateOrStop(
        "redundant_read_loop", count, toolName, `persistent identical ${toolName} read loop (${count}x)`,
        `${LOOP_GUARD_MARKER} Persistent identical ${toolName} call (${count}x) with unchanged arguments. Stop re-reading the same result; proceed to action or finish your step cleanly.`,
      );
    }
    if (count === readNudgeAt) {
      this.totalNudges += 1;
      const notice = `${LOOP_GUARD_MARKER} Repeated identical ${toolName} call (${count}x) with unchanged arguments.`
        + " You already have this result in context; move to the next step or finish your step cleanly.";
      if (this.totalNudges >= 3) {
        return this.escalateOrStop("redundant_read_loop", count, toolName, `repeated thrash across tools (${toolName} spin)`, notice);
      }
      return { severity: "nudge", kind: "redundant_read_loop", count, target: toolName, notice };
    }
    return { severity: "none", count };
  }

  observeToolResult(ev: ToolResultObservationInput): LoopGuardDecision {
    if (!ev || typeof ev.toolName !== "string" || !ev.toolName || ev.toolName === "need_decision" || ev.toolName.startsWith("dag_")) {
      return { severity: "none", count: 0 };
    }
    const details = asRecord(ev.details);
    if (isUnexecutedToolResult(details)) return { severity: "none", count: 0 };
    this.totalToolCalls += 1;
    const isFailure = ev.isError === true
      || (typeof details?.exitCode === "number" && details.exitCode !== 0)
      || (typeof details?.code === "number" && details.code !== 0);
    const toolName = ev.toolName;

    if (isFailure) {
      this.lastReadCall = null;
      this.recentReadKeys = [];
      const res = LOCAL_FILE_MUTATE_TOOLS.has(toolName)
        ? this.handleEditFailure(toolName, ev.input)
        : this.handleCommandFailure(toolName, details, ev.content, ev.input);
      return res.severity !== "none" ? res : this.checkConvergenceBudget(toolName);
    }
    if (LOCAL_FILE_MUTATE_TOOLS.has(toolName)) {
      this.lastEditFail = null;
      this.lastErrorConsecutive = null;
      this.lastReadCall = null;
      this.recentReadKeys = [];
      const target = extractTargetPath(ev.input);
      if (target) this.errorHistory.delete(`edit:${target}`);
      return this.checkConvergenceBudget(toolName);
    }
    if (STATIC_READ_TOOLS.has(toolName) || isReadOnlyInspectionBash(toolName, ev.input)) {
      const res = this.handleReadRepeat(toolName, ev.input);
      return res.severity !== "none" ? res : this.checkConvergenceBudget(toolName);
    }
    this.lastEditFail = null;
    this.lastErrorConsecutive = null;
    const clearPrefix = toolName === "bash" ? `bash:${normalizeBashKey(ev.input)}|` : `${toolName}|`;
    if (this.lastErrorAcrossEdits?.sig.startsWith(clearPrefix)) {
      this.lastErrorAcrossEdits = null;
    }
    for (const key of [...this.errorHistory.keys()]) {
      if (key.startsWith(clearPrefix)) this.errorHistory.delete(key);
    }
    if (toolName !== "bash" && toolName !== "wait") {
      const outSig = shortHash(extractResultText(ev.content, details).slice(0, 4_000));
      const res = this.handleReadRepeat(toolName, ev.input, outSig);
      if (res.severity !== "none") return res;
    } else {
      this.lastReadCall = null;
      this.recentReadKeys = [];
    }
    return this.checkConvergenceBudget(toolName);
  }
}

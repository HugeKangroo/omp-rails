import { createHash } from "node:crypto";
import { cleanToolResultText, extractDirectWritePaths, isUnexecutedToolResult, LOCAL_FILE_MUTATE_TOOLS, type ToolResultObservationInput } from "./tool-observation.ts";

export const LOOP_GUARD_MARKER = "[omp-rails loop-guard]";
export type LoopGuardKind = "repeated_edit_failure" | "repeated_error_loop" | "redundant_read_loop" | "high_tool_churn";
export type LoopGuardSeverity = "none" | "nudge" | "escalate" | "stop";

export interface LoopGuardDecision {
  severity: LoopGuardSeverity; kind?: LoopGuardKind; count: number; target?: string; notice?: string; reason?: string;
}

const STATIC_READ_TOOLS = new Set(["read", "grep", "glob", "find", "ls", "view_file", "list_dir", "lsp", "ast_grep", "web_search"]);
const READONLY_CMD_SET = new Set(["ls", "pwd", "cat", "head", "tail", "wc", "find", "rg", "grep", "sort", "uniq", "cut", "tr", "stat", "file", "which", "tree", "true", ":"]);
const READONLY_GIT_SUBCMDS = new Set(["status", "diff", "log", "show", "branch", "rev-parse"]);
const READONLY_GIT_BRANCH_FLAG_RE = /^(?:-[arvl]+|--(?:all|remotes|list|verbose|show-current|contains|no-contains|merged|no-merged))$/;
const FIND_WRITE_FLAG_RE = /^-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)(?:=|$)/;
const GENERIC_FOOTER_RE = /^(?:error:\s*script\b.*exited with code|found\s+\d+\s+errors?\b|ran\s+\d+\s+tests?\b|=+\s*\d+\s+failed\b|command failed\b|exit(?:ed)?\s+(?:with\s+)?code\s+\d+)/i;

function tokenizeInspection(cmd: string): string[][] {
  const segments: string[][] = [];
  let args: string[] = [], token: string | undefined, quote = "";
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!;
    if (!quote && /[\s|&]/.test(ch)) {
      if (token !== undefined) args.push(token);
      token = undefined;
      if (ch !== "|" && ch !== "&") continue;
      if (cmd[i + 1] === ch) i++;
      else if (ch === "&") return [];
      if (args.length) segments.push(args);
      args = [];
      continue;
    }
    token ??= "";
    if (ch === "\\" && quote !== "'") {
      i++;
      if (i === cmd.length || (!quote && /^\s+[|&]/.test(cmd.slice(i)))) return [];
      token += cmd[i]!;
    } else if (ch === quote) quote = "";
    else if (!quote && (ch === "'" || ch === '"')) quote = ch;
    else token += ch;
  }
  if (quote) return [];
  if (token !== undefined) args.push(token);
  if (args.length) segments.push(args);
  return segments;
}

const HEREDOC_OP_RE = /^<<(-?)\s*(?:'([A-Za-z_][A-Za-z0-9_-]*)'|"([A-Za-z_][A-Za-z0-9_-]*)"|\\([A-Za-z_][A-Za-z0-9_-]*))(?=$|[\s|])/;
const SAFE_STDERR_RE = /^(?:2>&1|2>\/dev\/null)(?=$|[\s|])/;
const BLOCKED_UNQUOTED_CH_RE = /[\n\r;&<>$`]/;

function readQuotedSpan(cmd: string, start: number, quote: "'" | '"'): { text: string; end: number } | null {
  let out = "";
  for (let i = start + 1; i < cmd.length; i += 1) {
    const ch = cmd[i]!;
    if (quote === "'") {
      if (ch === "'") return { text: out, end: i };
      out += ch;
      continue;
    }
    if (ch === "$" || ch === "`") return null;
    if (ch === "\\") { if (++i >= cmd.length) return null; out += cmd[i]!; continue; }
    if (ch === '"') return { text: out, end: i };
    out += ch;
  }
  return null;
}

function stripSingleQuotedHeredoc(command: string): string | undefined {
  const nl = command.indexOf("\n");
  if (nl < 0) return undefined;
  const first = command.slice(0, nl).replace(/\r$/, ""), rest = command.slice(nl + 1);
  for (let i = 0; i < first.length; i += 1) {
    const ch = first[i]!;
    if (ch === "\\") { i++; continue; }
    if (ch === "'" || ch === '"') {
      const span = readQuotedSpan(first, i, ch);
      if (!span) return undefined;
      i = span.end;
      continue;
    }
    if (ch !== "<" || first[i + 1] !== "<") continue;
    const m = HEREDOC_OP_RE.exec(first.slice(i));
    if (!m) return undefined;
    const stripTabs = m[1] === "-", delim = m[2] ?? m[3] ?? m[4]!;
    const lines = rest.split(/\r?\n/);
    const endIdx = lines.findIndex((line) => (stripTabs ? line.replace(/^\t+/, "") : line) === delim);
    if (endIdx < 0 || lines.slice(endIdx + 1).some((line) => line.trim() !== "")) return undefined;
    return `${first.slice(0, i)} ${first.slice(i + m[0].length)}`;
  }
  return undefined;
}

function tokenizeSafeHarnessPipeline(cmd: string): string[][] {
  const segments: string[][] = [];
  let args: string[] = [], token: string | undefined;
  const flushToken = () => { if (token !== undefined) { args.push(token); token = undefined; } };
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!;
    if (BLOCKED_UNQUOTED_CH_RE.test(ch)) return [];
    if (token === undefined && ch === "2") {
      const m = SAFE_STDERR_RE.exec(cmd.slice(i));
      if (m) { i += m[0].length - 1; continue; }
    }
    if (/\s/.test(ch)) { flushToken(); continue; }
    if (ch === "|") {
      flushToken();
      if (cmd[i + 1] === "|" || !args.length) return [];
      segments.push(args); args = [];
      continue;
    }
    if (ch === "'" || ch === '"') {
      const span = readQuotedSpan(cmd, i, ch);
      if (!span) return [];
      token = (token ?? "") + span.text; i = span.end;
      continue;
    }
    if (ch === "\\") { if (++i >= cmd.length) return []; token = (token ?? "") + cmd[i]!; continue; }
    token = (token ?? "") + ch;
  }
  flushToken();
  if (!args.length) return [];
  segments.push(args);
  return segments;
}

export function extractSafeHarnessCommand(command: string, allowed: ReadonlySet<string>): string | undefined {
  const trimmed = command.trim();
  const check = (header: string): string | undefined => {
    const segs = tokenizeSafeHarnessPipeline(header);
    const head = segs[0]?.[0];
    return head && allowed.has(head) && segs.slice(1).every(isSafeReadOnlySegment) ? head : undefined;
  };
  const direct = check(trimmed);
  if (direct) return direct;
  const header = stripSingleQuotedHeredoc(trimmed);
  return header ? check(header) : undefined;
}

function isSafeReadOnlySegment(toks: string[]): boolean {
  const [cmd, sub] = toks;
  if (cmd === "git") {
    if (!sub || !READONLY_GIT_SUBCMDS.has(sub)) return false;
    if (sub === "branch") return toks.slice(2).every((t) => READONLY_GIT_BRANCH_FLAG_RE.test(t));
    if (sub === "diff" || sub === "log" || sub === "show") return !toks.slice(2).some((t) => /^--out/.test(t));
    return true;
  }
  if (!READONLY_CMD_SET.has(cmd!)) return false;
  if (cmd === "sort") return !toks.slice(1).some((t) => /^-[a-zA-Z]*o/.test(t) || /^--(?:o|co)/.test(t));
  if (cmd === "tree") return !toks.slice(1).some((t) => /^-[a-zA-Z]*o/.test(t) || /^--out/.test(t));
  if (cmd === "rg") return !toks.slice(1).some((t) => /^--pre(?:=|$)/.test(t));
  if (cmd === "find") return !toks.slice(1).some((t) => FIND_WRITE_FLAG_RE.test(t));
  if (cmd === "uniq") {
    let pos = 0, afterDd = false;
    for (const t of toks.slice(1)) {
      if (!afterDd && t === "--") { afterDd = true; continue; }
      if (afterDd || t === "-" || !t.startsWith("-")) pos += 1;
    }
    return pos < 2;
  }
  return true;
}

export function isReadOnlyInspectionBash(toolName: string, input: unknown): boolean {
  if (toolName !== "bash") return false;
  const cmd = String(asRecord(input)?.command ?? "").replace(/(?:^|\s)2>\/dev\/null(?=\s|$)/g, " ").trim();
  if (!cmd || /[\n\r><`;]|\$['"({]|(?<!&)&(?!&)/.test(cmd)) return false;
  const segs = tokenizeInspection(cmd);
  return segs.length > 0 && segs.every(isSafeReadOnlySegment);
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
  const paths = [rec?.path, rec?.file_path, rec?.filePath, rec?.target, rec?.filename];
  return paths.find((value): value is string => typeof value === "string" && Boolean(value.trim()))?.trim() ?? "";
}

function editTarget(ev: ToolResultObservationInput): string {
  const paths = extractDirectWritePaths(ev);
  if (paths.length > 1) return JSON.stringify(paths.sort());
  return paths[0] ?? extractTargetPath(ev.input);
}

function normalizeErrorLine(line: string): string {
  return line
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>").replace(/\b\d+(?:\.\d+)?(?:ms|s|us|ns)?\b/g, "#")
    .replace(/\s+/g, " ").trim().toLowerCase().slice(0, 120);
}

const normalizeBashKey = (input: unknown): string => String(asRecord(input)?.command ?? "").trim().replace(/\s+/g, " ").slice(0, 80).toLowerCase();
export const shortHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

function buildErrorSignature(toolName: string, details: Record<string, unknown> | undefined, content: unknown, input: unknown): string {
  const exitVal = typeof details?.exitCode === "number" ? details.exitCode : (typeof details?.code === "number" ? details.code : "err");
  const tail = extractResultText(content, details).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-24);
  const specific = tail.filter((l) => !GENERIC_FOOTER_RE.test(l));
  const informative = specific.find((l) => ERROR_LINE_RE.test(l))
    || specific.at(-1) || [...tail].reverse().find((l) => ERROR_LINE_RE.test(l))
    || tail.at(-1) || extractTargetPath(input) || normalizeBashKey(input);
  return `${toolName}${toolName === "bash" ? `:${normalizeBashKey(input)}` : ""}|${exitVal}|${normalizeErrorLine(informative || "unknown")}`;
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

export class StageLoopGuard {
  private readonly repeatThreshold: number;
  private readonly convergenceNudgeAt: number;
  private lastErrorConsecutive: { sig: string; count: number } | null = null;
  private errorHistory = new Map<string, number>();
  private lastReadCall: { key: string; count: number } | null = null;
  private recentReadKeys: string[] = [];
  private totalToolCalls = 0; private totalNudges = 0; private totalEscalations = 0;

  constructor(options?: { strict?: boolean; repeatThreshold?: number; convergenceNudgeAt?: number }) {
    const strict = options?.strict === true;
    this.repeatThreshold = typeof options?.repeatThreshold === "number" && options.repeatThreshold >= 2 ? Math.round(options.repeatThreshold) : (strict ? 2 : 3);
    this.convergenceNudgeAt = typeof options?.convergenceNudgeAt === "number" && options.convergenceNudgeAt >= 5 ? Math.round(options.convergenceNudgeAt) : (strict ? 20 : 30);
  }

  reset(): void {
    this.lastErrorConsecutive = null;
    this.errorHistory.clear(); this.lastReadCall = null; this.recentReadKeys = [];
    this.totalToolCalls = 0; this.totalNudges = 0; this.totalEscalations = 0;
  }

  private checkConvergenceBudget(toolName: string): LoopGuardDecision {
    if (this.totalToolCalls === this.convergenceNudgeAt) {
      const notice = `${LOOP_GUARD_MARKER} This step has executed ${this.totalToolCalls} tool calls. Batch remaining actions where possible, verify results, and converge cleanly — or call need_decision if blocked.`;
      return { severity: "nudge", kind: "high_tool_churn", count: this.totalToolCalls, target: toolName, notice };
    }
    if (this.totalToolCalls === this.convergenceNudgeAt + 20) {
      const notice = `${LOOP_GUARD_MARKER} High tool-call count (${this.totalToolCalls} calls in one step). Stop micro-stepping; summarize verified progress and finish now, or call need_decision to hand blockers back to the user.`;
      return { severity: "escalate", kind: "high_tool_churn", count: this.totalToolCalls, target: toolName, notice };
    }
    return { severity: "none", count: 0 };
  }

  private escalateOrStop(kind: LoopGuardKind, count: number, target: string, reason: string, notice: string): LoopGuardDecision {
    this.totalEscalations += 1;
    return { severity: this.totalEscalations >= 3 ? "stop" : "escalate", kind, count, target, reason, notice };
  }

  private nudgeOrEscalate(kind: LoopGuardKind, count: number, target: string, reason: string, notice: string): LoopGuardDecision {
    this.totalNudges += 1;
    return this.totalNudges >= 3 ? this.escalateOrStop(kind, count, target, reason, notice) : { severity: "nudge", kind, count, target, notice };
  }

  private handleEditFailure(ev: ToolResultObservationInput): LoopGuardDecision {
    this.lastErrorConsecutive = null;
    const { toolName } = ev;
    const target = editTarget(ev) || "(unknown target)";
    const count = (this.errorHistory.get(`edit:${target}`) ?? 0) + 1;
    this.errorHistory.set(`edit:${target}`, count);
    if (count >= 3) {
      return this.escalateOrStop(
        "repeated_edit_failure", count, target, `persistent ${toolName} failure (${count}x) on ${target}`,
        `${LOOP_GUARD_MARKER} Persistent ${toolName} failure (${count}x) on "${target}". Stop repeating the same edit; re-read the exact surrounding lines or rewrite the section cleanly.`,
      );
    }
    if (count === 2) {
      const notice = `${LOOP_GUARD_MARKER} Repeated ${toolName} failure (${count}x) on "${target}". Re-read the exact lines around your target before retrying.`;
      return this.nudgeOrEscalate("repeated_edit_failure", count, target, `repeated thrash across tools (${toolName} on ${target})`, notice);
    }
    return { severity: "none", count };
  }

  private handleCommandFailure(toolName: string, details: Record<string, unknown> | undefined, content: unknown, input: unknown): LoopGuardDecision {
    const sig = buildErrorSignature(toolName, details, content, input);
    const consec = this.lastErrorConsecutive?.sig === sig ? this.lastErrorConsecutive.count + 1 : 1;
    const count = (this.errorHistory.get(sig) ?? 0) + 1;
    this.errorHistory.set(sig, count);
    this.lastErrorConsecutive = { sig, count: consec };
    if (consec >= 3 || count >= this.repeatThreshold + 1) {
      return this.escalateOrStop(
        "repeated_error_loop", count, toolName, `persistent identical ${toolName} error (${count}x): ${sig.split("|")[2] ?? sig}`,
        `${LOOP_GUARD_MARKER} Persistent identical ${toolName} error (${count}x). Stop repeating the same failing approach; inspect the root cause or switch strategy.`,
      );
    }
    if (consec === 2 || count === this.repeatThreshold) {
      const hint = count === this.repeatThreshold && consec < 2
        ? `Repeated identical ${toolName} error (${count}x across edits). Your recent edits did not resolve the root cause; inspect the failing code/data directly before editing again.`
        : `Repeated identical ${toolName} error (${consec}x). Do not re-run the same failing command unchanged; inspect the error output and change your approach.`;
      return this.nudgeOrEscalate("repeated_error_loop", count, toolName, `repeated thrash across tools (${toolName})`, `${LOOP_GUARD_MARKER} ${hint}`);
    }
    return { severity: "none", count };
  }

  private handleReadRepeat(toolName: string, input: unknown, resultSig?: string): LoopGuardDecision {
    const key = `${toolName}:${canonicalizeArgs(input)}${resultSig ? `|out:${resultSig}` : ""}`;
    const consec = this.lastReadCall?.key === key ? this.lastReadCall.count + 1 : 1;
    this.lastReadCall = { key, count: consec };
    this.recentReadKeys.push(key);
    if (this.recentReadKeys.length > 8) this.recentReadKeys.shift();
    const r = this.recentReadKeys, len = r.length;
    const alt4 = len >= 4 && r[len - 1] === r[len - 3] && r[len - 2] === r[len - 4] && r[len - 1] !== r[len - 2];
    const alt6 = alt4 && len >= 6 && r[len - 3] === r[len - 5] && r[len - 4] === r[len - 6];
    const count = alt6 ? Math.max(consec, this.repeatThreshold + 1) : (alt4 ? Math.max(consec, this.repeatThreshold) : consec);
    if (count >= this.repeatThreshold + 1) {
      return this.escalateOrStop(
        "redundant_read_loop", count, toolName, `persistent identical ${toolName} read loop (${count}x)`,
        `${LOOP_GUARD_MARKER} Persistent identical ${toolName} call (${count}x) with unchanged arguments. Stop re-reading the same result; proceed to action or finish your step cleanly.`,
      );
    }
    if (count === this.repeatThreshold) {
      const notice = `${LOOP_GUARD_MARKER} Repeated identical ${toolName} call (${count}x) with unchanged arguments.`
        + " You already have this result in context; move to the next step or finish your step cleanly.";
      return this.nudgeOrEscalate("redundant_read_loop", count, toolName, `repeated thrash across tools (${toolName} spin)`, notice);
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
        ? this.handleEditFailure(ev)
        : this.handleCommandFailure(toolName, details, ev.content, ev.input);
      return res.severity !== "none" ? res : this.checkConvergenceBudget(toolName);
    }
    if (LOCAL_FILE_MUTATE_TOOLS.has(toolName)) {
      this.lastErrorConsecutive = null;
      this.lastReadCall = null;
      this.recentReadKeys = [];
      const target = editTarget(ev);
      if (target) this.errorHistory.delete(`edit:${target}`);
      return this.checkConvergenceBudget(toolName);
    }
    if (STATIC_READ_TOOLS.has(toolName) || isReadOnlyInspectionBash(toolName, ev.input)) {
      const res = this.handleReadRepeat(toolName, ev.input);
      return res.severity !== "none" ? res : this.checkConvergenceBudget(toolName);
    }
    this.lastErrorConsecutive = null;
    const clearPrefix = toolName === "bash" ? `bash:${normalizeBashKey(ev.input)}|` : `${toolName}|`;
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

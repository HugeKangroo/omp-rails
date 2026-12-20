import { tmpdir } from "node:os";
import path from "node:path";
import { resolveSafeTargetRealpath, safeRealpath } from "./paths.ts";

export const HARNESS_TOOL_NAMES = ["dag_run", "dag_control", "dag_apply", "project_audit"] as const;
export const HARNESS_TOOL_SET = new Set<string>(HARNESS_TOOL_NAMES);

interface ParsedShellSegment { raw: string; cmd: string; args: string[]; redirects: string[]; piped: boolean; }
interface RawShellToken { text: string; rawSlice: string; leadingQuoted: boolean; unsafe: boolean; end: number; }

const HARNESS_PIPE_SINKS = new Set(["head", "tail", "cat", "wc", "grep"]);
const HEREDOC_OP_RE = /^<<(-?)\s*(?:'([A-Za-z_][A-Za-z0-9_-]*)'|"([A-Za-z_][A-Za-z0-9_-]*)"|\\([A-Za-z_][A-Za-z0-9_-]*))(?=$|[\s|;&>)])/;
const TRANSPARENT_PREFIXES = new Set(["command", "env", "time", "nice", "nohup", "builtin", "sudo"]);
const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);
const MAIN_GIT_SUBCMDS = new Set([
  "status", "diff", "log", "show", "branch", "tag", "rev-parse", "remote", "symbolic-ref", "merge-base", "ls-files", "shortlog",
  "describe", "reflog", "ls-remote", "for-each-ref", "check-ignore", "add", "commit", "checkout", "switch", "stash", "reset", "restore", "fetch", "push",
]);
const MAIN_HOST_PROBE_CMDS = new Set([
  "ls", "pwd", "which", "type", "whoami", "id", "uname", "date", "ps", "lsof", "df", "du", "stat", "file", "wc", "env", "printenv", "echo", "printf", "true", "false",
]);
const MAIN_PIPE_FILTER_CMDS = new Set(["head", "tail", "grep", "egrep", "fgrep", "sort", "uniq", "cut", "tr"]);
const GH_READ_RESOURCES = new Set(["pr", "issue", "run", "repo", "release", "workflow"]), GH_READ_ACTIONS = new Set(["view", "list", "status", "checks", "diff"]);
const SYSTEM_DANGER_DIRS = new Set(["/", "/etc", "/usr", "/bin", "/sbin", "/var", "/opt", "/System", "/Library", "/Applications", "/Users", "/home", "/root", "/tmp", "/private/tmp", "/private/var"]);
const DIRECT_FS_MUTATORS = new Set(["mv", "cp", "rm", "touch", "mkdir", "install", "chmod", "ln", "truncate"]);
const RAW_DEVICE_RE = /(?:^|\s)(?:mkfs(?:\.[a-z0-9]+)?\b|dd\b[^\n]*\bof=\/dev\/|>\s*\/dev\/(?:disk|sd|nvme|hd))|chmod\s+-[a-zA-Z]*R[a-zA-Z]*\s+777\s+\/(?:\s|$)/;

function splitShellSegments(command: string): { segments: Array<{ raw: string; piped: boolean }>; pipeOnly: boolean } {
  const segments: Array<{ raw: string; piped: boolean }> = [];
  let cur = "", quote: "" | "'" | '"' = "", nextPiped = false, pipeOnly = true;
  const push = (pipedAfter: boolean) => {
    const trimmed = cur.trim();
    if (trimmed) segments.push({ raw: trimmed, piped: nextPiped });
    else if (pipedAfter || nextPiped) pipeOnly = false;
    cur = "";
    nextPiped = pipedAfter;
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!, next = command[i + 1];
    if (quote === "'") { cur += ch; if (ch === "'") quote = ""; continue; }
    if (quote === '"') {
      if (ch === "\\" && next !== undefined) { cur += ch + next; i += 1; continue; }
      cur += ch; if (ch === '"') quote = ""; continue;
    }
    if (ch === "\\" && next !== undefined) { cur += ch + next; i += 1; continue; }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === ";" || ch === "\n" || ch === "\r") { pipeOnly = false; push(false); continue; }
    if (ch === "|") { const isOr = next === "|"; if (isOr) pipeOnly = false; push(!isOr); if (isOr) i += 1; continue; }
    if (ch === "&" && next === "&") { pipeOnly = false; push(false); i += 1; continue; }
    cur += ch;
  }
  if (quote !== "") pipeOnly = false;
  push(false);
  return { segments, pipeOnly };
}

function readToken(raw: string, start: number): RawShellToken {
  let text = "", quote: "" | "'" | '"' = "", unsafe = false, i = start;
  const leadingQuoted = raw[start] === "'" || raw[start] === '"';
  for (; i < raw.length; i += 1) {
    const ch = raw[i]!, next = raw[i + 1];
    if (quote === "'") { if (ch === "'") quote = ""; else text += ch; continue; }
    if (!quote && /\s/.test(ch)) break;
    if (!quote && ch === ">" && text && !/^(?:\d|&|(?:\d|&)?>)$/.test(text)) break;
    if (!quote && (ch === "'" || ch === '"')) { quote = ch; continue; }
    if (ch === "\\" && next !== undefined) { text += next; i += 1; continue; }
    if (ch === "\\") { unsafe = true; break; }
    if (quote === '"') {
      if (ch === "$" || ch === "`") unsafe = true;
      if (ch === '"') quote = ""; else text += ch;
      continue;
    }
    if (/[;&<>`$]/.test(ch)) unsafe = true;
    text += ch;
  }
  if (quote !== "") unsafe = true;
  return { text, rawSlice: raw.slice(start, i), leadingQuoted, unsafe, end: i };
}

function tokenizeRawSegment(raw: string): RawShellToken[] {
  const tokens: RawShellToken[] = [];
  for (let i = 0; i < raw.length; ) {
    if (/\s/.test(raw[i]!)) { i += 1; continue; }
    const tok = readToken(raw, i);
    tokens.push(tok);
    i = tok.end;
  }
  return tokens;
}

function parseShellSegment(raw: string, piped: boolean): ParsedShellSegment {
  const tokens = tokenizeRawSegment(raw);
  const words: string[] = [], redirects: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const m = !tok.leadingQuoted ? /^(?:\d?|&)>>?(.*)$/.exec(tok.text) : null;
    if (m) {
      const inline = m[1]!;
      if (!inline.startsWith("&")) {
        const target = inline || tokens[i + 1]?.text;
        if (!inline && target) i += 1;
        if (target && !target.startsWith("&") && !/^\/dev\/(?:null|stdout|stderr)$/.test(target)) redirects.push(target);
      }
      continue;
    }
    words.push(tok.text);
  }
  let idx = 0;
  while (idx < words.length) {
    const w = words[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { idx += 1; continue; }
    if (TRANSPARENT_PREFIXES.has(w)) {
      idx += 1;
      while (idx < words.length && words[idx]!.startsWith("-")) idx += 1;
      continue;
    }
    break;
  }
  return { raw, cmd: path.posix.basename(words[idx] ?? "").toLowerCase(), args: words.slice(idx + 1), redirects, piped };
}

function scanQuotedHeredocLine(line: string, quote: "" | "'" | '"') {
  let op: { start: number; len: number; delim: string; stripTabs: boolean } | undefined;
  let invalid = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote === "'") { if (ch === "'") quote = ""; continue; }
    if (quote === '"') { if (ch === "\\") { i += 1; continue; } if (ch === '"') quote = ""; continue; }
    if (ch === "\\") { i += 1; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) break;
    if (ch === "<" && line[i + 1] === "<") {
      const m = !op && line[i + 2] !== "<" ? HEREDOC_OP_RE.exec(line.slice(i)) : null;
      if (!m) { invalid = true; break; }
      op = { start: i, len: m[0].length, delim: m[2] ?? m[3] ?? m[4]!, stripTabs: m[1] === "-" };
      i += m[0].length - 1;
    }
  }
  if (!op || invalid || quote !== "") return { quote };
  return { quote, stripped: `${line.slice(0, op.start)} ${line.slice(op.start + op.len)}`, delim: op.delim, stripTabs: op.stripTabs };
}

const findHeredocEnd = (lines: readonly string[], start: number, delim: string, stripTabs?: boolean): number =>
  lines.findIndex((l, j) => j > start && (stripTabs ? l.replace(/^\t+/, "") : l) === delim);

function stripGitQuotedHeredocs(command: string): string {
  if (!command.includes("<<") || !command.includes("\n")) return command;
  const lines = command.split(/\r?\n/), out: string[] = [];
  let quote: "" | "'" | '"' = "";
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!, res = scanQuotedHeredocLine(line, quote);
    quote = res.quote;
    const endIdx = res.delim ? findHeredocEnd(lines, i, res.delim, res.stripTabs) : -1;
    const segs = endIdx > i ? splitShellSegments(res.stripped!).segments.map((s) => parseShellSegment(s.raw, s.piped)) : [];
    if (segs.length > 0 && segs.every((s) => s.cmd === "git")) { out.push(res.stripped!); i = endIdx; }
    else out.push(line);
  }
  return out.join("\n");
}

export function parseShellCommandSegments(command: string): ParsedShellSegment[] {
  return command.trim() ? splitShellSegments(stripGitQuotedHeredocs(command)).segments.map((s) => parseShellSegment(s.raw, s.piped)) : [];
}

function stripQuotedHeredoc(command: string): string | undefined {
  const lines = command.split(/\r?\n/);
  const res = lines.length >= 2 ? scanQuotedHeredocLine(lines[0]!, "") : undefined;
  const endIdx = res?.delim ? findHeredocEnd(lines, 0, res.delim, res.stripTabs) : -1;
  return endIdx < 0 || lines.slice(endIdx + 1).some((l) => l.trim() !== "") ? undefined : res!.stripped;
}

function isSafeHarnessHeader(header: string): boolean {
  const { segments, pipeOnly } = splitShellSegments(header);
  if (!pipeOnly || !segments.length) return false;
  return segments.every((seg, idx) => {
    const words: string[] = [];
    for (const tok of tokenizeRawSegment(seg.raw)) {
      if (tok.rawSlice === "2>&1" || tok.rawSlice === "2>/dev/null") continue;
      if (tok.unsafe) return false;
      words.push(tok.text);
    }
    const head = words[0];
    return Boolean(head && (idx === 0 ? HARNESS_TOOL_SET.has(head) : HARNESS_PIPE_SINKS.has(head)));
  });
}

export function isHarnessToolCall(toolName: string, ev: any): boolean {
  if (toolName !== "bash") return HARNESS_TOOL_SET.has(toolName);
  const raw = typeof ev?.input?.command === "string" ? ev.input.command.trim() : "";
  if (!raw) return false;
  const header = raw.includes("\n") ? stripQuotedHeredoc(raw) : raw;
  return Boolean(header && isSafeHarnessHeader(header));
}

export function parseGitCommand(args: readonly string[]): { subcmd: string; subArgs: string[] } | null {
  for (let i = 0; i < args.length; ) {
    const a = args[i]!;
    if (!a.startsWith("-")) return { subcmd: a.toLowerCase(), subArgs: args.slice(i + 1) };
    i += GIT_VALUE_FLAGS.has(a) ? 2 : 1;
  }
  return null;
}

export function hasShortFlag(args: readonly string[], letter: string, longFlag?: string): boolean {
  for (const a of args) {
    if (a === "--") break;
    if (longFlag && (a === longFlag || a.startsWith(`${longFlag}=`))) return true;
    if (a.startsWith("-") && !a.startsWith("--") && a.slice(1).includes(letter)) return true;
  }
  return false;
}

function nonFlagArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  let rawMode = false;
  for (const a of args) {
    if (!rawMode && a === "--") { rawMode = true; continue; }
    if (!rawMode && a.startsWith("-")) continue;
    out.push(a);
  }
  return out;
}

function isTempSubpath(cwd: string, rawTarget: string, workspaceRoot?: string): boolean {
  if (!rawTarget || /[*?[\]]/.test(rawTarget)) return false;
  const abs = path.resolve(cwd, rawTarget);
  if (workspaceRoot) {
    const rootReal = safeRealpath(workspaceRoot);
    if (!resolveSafeTargetRealpath(rootReal, abs, rootReal).escapesWorkspace) return false;
  }
  return [safeRealpath(tmpdir()), safeRealpath("/tmp")].some((root) => {
    const safe = resolveSafeTargetRealpath(root, abs, root);
    return !safe.escapesWorkspace && Boolean(safe.relPath) && safe.relPath !== ".";
  });
}

function isDangerousRmTarget(rawTarget: string, cwd: string, workspaceRoot: string): boolean {
  const t = rawTarget.trim();
  if (!t) return false;
  const norm = t.length > 1 ? t.replace(/\/+$/, "") : t;
  if (/^(?:\/|\/\*|~|~\/\*|\$HOME|\$\{HOME\}|\$HOME\/\*|\$\{HOME\}\/\*|\.{1,2}|\*|\.\/\*|\.\.\/\*)$/.test(norm)) return true;
  if (SYSTEM_DANGER_DIRS.has(norm.endsWith("/*") ? norm.slice(0, -2) : norm)) return true;
  const abs = safeRealpath(path.resolve(cwd, t)), rootReal = safeRealpath(workspaceRoot);
  if (abs === rootReal || rootReal.startsWith(abs + path.sep)) return true;
  return resolveSafeTargetRealpath(rootReal, abs, rootReal).escapesWorkspace && !isTempSubpath(cwd, t, workspaceRoot);
}

export function detectCatastrophicShellReason(
  seg: ParsedShellSegment, isWorker: boolean, cwd: string, workspaceRoot: string,
): string | null {
  if (RAW_DEVICE_RE.test(seg.raw)) return "本次命令已拦截（L3 灾难防护）：禁止执行高危磁盘/系统权限覆写命令。";
  if (seg.cmd === "rm" && (hasShortFlag(seg.args, "r", "--recursive") || hasShortFlag(seg.args, "R"))) {
    const bad = nonFlagArgs(seg.args).find((t) => isDangerousRmTarget(t, cwd, workspaceRoot));
    if (bad) return `本次命令已拦截（L3 灾难防护）：递归删除目标 "${bad}" 指向系统目录、主目录、工作区根目录或越界路径。`;
  }
  if (seg.cmd !== "git") return null;
  const git = parseGitCommand(seg.args);
  if (!git) return null;
  const { subcmd, subArgs } = git;
  if (subcmd === "push") {
    const force = hasShortFlag(subArgs, "f", "--force")
      || subArgs.some((a) => a === "--force-with-lease" || a === "--force-if-includes" || (!a.startsWith("-") && a.startsWith("+")));
    if (force) return "本次命令已拦截（L3 灾难防护）：禁止执行强制推送（git push --force / -f / +refspec）。";
  }
  if (subcmd === "reset" && subArgs.includes("--hard")) return "本次命令已拦截（L3 灾难防护）：禁止执行 git reset --hard 抹除未提交工作区改动。";
  if (subcmd === "clean" && hasShortFlag(subArgs, "f", "--force")) return "本次命令已拦截（L3 灾难防护）：禁止执行 git clean -f 永久删除未跟踪文件。";
  if (!isWorker && (subcmd === "checkout" || subcmd === "restore")) {
    const stagedOnly = subcmd === "restore" && (subArgs.includes("--staged") || subArgs.includes("-S"))
      && !subArgs.includes("--worktree") && !subArgs.includes("-W");
    if (!stagedOnly && nonFlagArgs(subArgs).some((a) => a === "." || a === "./")) {
      return `本次命令已拦截（L3 灾难防护）：禁止在主会话用 git ${subcmd} . 批量丢弃工作区改动。`;
    }
  }
  return null;
}

function extractInPlaceEditFiles(cmd: string, args: readonly string[]): string[] {
  const files: string[] = [];
  let hasScriptFlag = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") { files.push(...args.slice(i + 1)); break; }
    if (a === "-e" || a === "-f" || a === "-E") { hasScriptFlag = true; i += 1; continue; }
    if (a === "-i" && cmd === "sed" && args[i + 1] === "") { i += 1; continue; }
    if (a.startsWith("-")) continue;
    files.push(a);
  }
  return !hasScriptFlag && files.length > 1 ? files.slice(1) : files;
}

export function collectBashWriteTargets(seg: ParsedShellSegment): { mutating: boolean; targets: string[] } {
  const targets = [...seg.redirects];
  let mutating = targets.length > 0;
  if (seg.cmd === "tee") {
    const files = nonFlagArgs(seg.args).filter((f) => !/^\/dev\/(?:null|stdout|stderr)$/.test(f));
    if (files.length) { mutating = true; targets.push(...files); }
  } else if (seg.cmd === "sed" && hasShortFlag(seg.args, "i", "--in-place")) {
    mutating = true; targets.push(...extractInPlaceEditFiles("sed", seg.args));
  } else if (seg.cmd === "perl" && hasShortFlag(seg.args, "i")) {
    mutating = true; targets.push(...extractInPlaceEditFiles("perl", seg.args));
  } else if (DIRECT_FS_MUTATORS.has(seg.cmd)) {
    const files = nonFlagArgs(seg.args);
    if (files.length) { mutating = true; targets.push(...files); }
  }
  return { mutating, targets };
}

export function isGitStageOrCommitCommand(command: unknown): boolean {
  if (typeof command !== "string" || !command.trim()) return false;
  return parseShellCommandSegments(command).some((seg) => seg.cmd === "git" && ["add", "commit"].includes(parseGitCommand(seg.args)?.subcmd ?? ""));
}

function isAllowedMainGitSegment(args: readonly string[]): boolean {
  const git = parseGitCommand(args);
  if (!git) return false;
  if (MAIN_GIT_SUBCMDS.has(git.subcmd)) return true;
  if (git.subcmd === "worktree") return git.subArgs[0]?.toLowerCase() === "list";
  return git.subcmd === "config" && (hasShortFlag(git.subArgs, "l", "--list") || git.subArgs.some((a) => a === "--get" || a === "--get-all" || a === "--get-regexp"));
}

function isAllowedMainGhSegment(args: readonly string[]): boolean {
  const pos = nonFlagArgs(args).map((a) => a.toLowerCase());
  if (pos[0] === "status" || (pos[0] === "auth" && pos[1] === "status")) return true;
  return Boolean(pos[0] && pos[1] && GH_READ_RESOURCES.has(pos[0]) && GH_READ_ACTIONS.has(pos[1]));
}

export function isAllowedMainHostBashSegment(seg: ParsedShellSegment, cwd: string, repoRoot: string): boolean {
  if (seg.redirects.some((t) => !isTempSubpath(cwd, t, repoRoot))) return false;
  if (!seg.cmd) return true;
  if (seg.cmd === "git") return isAllowedMainGitSegment(seg.args);
  if (seg.cmd === "gh") return isAllowedMainGhSegment(seg.args);
  if (MAIN_HOST_PROBE_CMDS.has(seg.cmd)) return true;
  return seg.piped && MAIN_PIPE_FILTER_CMDS.has(seg.cmd);
}

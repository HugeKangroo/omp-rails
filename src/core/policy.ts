import path from "node:path";
import { collectSensitiveGovernance, findImmutableViolations, loadProjectDocSyncRules } from "./doc-governance.ts";
import { normalizeRelPath, resolveSafeTargetRealpath, safeRealpath } from "./paths.ts";
import { isHostReadOnlyTool, isHostSessionMetaTool } from "./settings.ts";
import { classifyToolCapability, extractDirectWritePaths } from "./tool-observation.ts";
import type { RailsMode, RunState, StepMode } from "./types.ts";

export const HARNESS_TOOL_NAMES = ["dag_run", "dag_control", "dag_apply", "project_audit"] as const;
export const HARNESS_TOOL_SET = new Set<string>(HARNESS_TOOL_NAMES);

const HARNESS_BASH_CMD_RE = /^\s*(?:dag_run|dag_control|dag_apply|project_audit)(?:$|[\s|])/;
const GIT_CMD_PREFIX = "(?:^|[;&|\\n]\\s*)(?:(?:[A-Za-z_]\\w*=\\S*\\s+)*)?git(?:\\s+(?:-[Cc]\\s+\\S+|--(?:git-dir|work-tree)(?:=|\\s+)\\S+|-\\S+))*\\s+";
const PURE_LOCAL_GIT_SEG_RE = /^(?:(?:[A-Za-z_]\w*=\S*\s+)*)?git(?:\s+(?:-[Cc]\s+\S+|--(?:git-dir|work-tree)(?:=|\s+)\S+|-\S+))*\s+[a-z][a-z0-9-]*(?:$|\s)/;
const GIT_STAGE_OR_COMMIT_RE = new RegExp(`${GIT_CMD_PREFIX}(?:add|commit)\\b`);
const GIT_DRIFT_CMD_RE = new RegExp(`${GIT_CMD_PREFIX}(commit|checkout|switch|merge|rebase|cherry-pick|stash(?!\\s+(?:list|show)\\b)|reset|revert|pull|am)\\b`);
const LIVE_GIT_PUSH_RE = new RegExp(`${GIT_CMD_PREFIX}push\\b(?![^\\n;&|]*(?:\\s--dry-run\\b|\\s-[a-zA-Z]*n\\b))`);
const BASH_FS_MUTATORS = new Set(["mv", "cp", "rm", "tee", "truncate", "ln", "install", "touch"]);
const INTERNAL_RUN_STATE_RE = /(?:^|[\s"'`=:/\\])\.omp-rails\/(?:runs|active-run\.(?:json|lock))(?:$|[\s"'`:/\\;,)])/;
const INTERNAL_WORKSPACE_RE = /(?:^|[\s"'`=:/\\])(?:\.omp-rails\/worktrees|\.omp\/rails-workspaces)(?:$|[\s"'`:/\\;,)])/;
const NON_FS_TOOLS = new Set(["ask", "web_search", "todo", "todo_write", "wait"]);
const PATH_INSPECT_TOOLS = new Set(["read", "grep", "glob", "find", "ls", "view_file", "list_dir", "lsp", "ast_grep"]);
const PATH_FIELD_KEYS = ["path", "file_path", "dir", "cwd", "directory", "root", "paths", "files"] as const;
const ACTIVE_DRIFT_STATUSES = new Set(["running", "verifying", "waiting_decision", "paused", "ready_to_apply", "apply_failed"]);
const DELIVERY_RUN_STATUSES = new Set([...ACTIVE_DRIFT_STATUSES, "failed"]);
const MAIN_READ_BUDGET_TOOLS = new Set(["read", "grep", "ast_grep"]);
const MAIN_READ_EXEMPT_FILES = new Set(["agents.md", "claude.md", "readme.md", "spec.md", "docs/spec.md", "package.json", "pyproject.toml", "cargo.toml", "go.mod"]);
export const MAIN_READ_MAX_CALLS = 4;
export const MAIN_READ_MAX_CHARS = 16_000;

export interface MainReadBudget { calls: number; chars: number; }
type PolicyActor = "main" | "recursive" | "worker";
export type PolicyDecision = { action: "allow" } | { action: "block"; level: "L1" | "L2" | "L3"; reason: string };

interface PolicyEvalInput {
  actor: PolicyActor; pi: any; ev: any; cwd: string; repoRoot: string; trusted: boolean; mode: RailsMode;
  directActive?: boolean; run?: RunState | null; stepMode?: StepMode; readOnlyRepair?: boolean; readBudget?: MainReadBudget;
  immutablePaths?: readonly string[]; readOnlyAgents?: ReadonlySet<string>;
}
interface AgentDefLike { name?: unknown; source?: unknown; tools?: unknown; }

function readBundledAgents(pi: any): AgentDefLike[] {
  const raw = pi?.pi?.BUNDLED_AGENTS;
  const list = typeof raw === "function" ? raw() : raw;
  return Array.isArray(list) ? list as AgentDefLike[] : [];
}

function isVerifiedReadOnlyAgent(pi: any, agent: AgentDefLike): boolean {
  if (typeof pi?.pi?.isReadOnlyAgent !== "function") return false;
  try { return Boolean(pi.pi.isReadOnlyAgent(agent)); } catch (err) { void err; return false; }
}

function collectReadOnlyNames(pi: any, agents: readonly AgentDefLike[], trusted: boolean): Set<string> {
  const out = new Set<string>();
  for (const raw of agents) {
    const name = typeof raw?.name === "string" ? raw.name.trim().toLowerCase() : "";
    if (!name || (!trusted && raw.source === "project")) continue;
    if (isVerifiedReadOnlyAgent(pi, raw)) out.add(name);
  }
  return out;
}

export function fallbackReadOnlyAgentNames(pi: any): ReadonlySet<string> {
  const bundled = readBundledAgents(pi);
  if (bundled.length) return collectReadOnlyNames(pi, bundled, true);
  if (typeof pi?.pi?.discoverAgents !== "function" && typeof pi?.pi?.isReadOnlyAgent === "function") return new Set(["scout"]);
  return new Set();
}

export async function resolveReadOnlyAgentNames(pi: any, cwd: string, trusted: boolean): Promise<ReadonlySet<string>> {
  if (typeof pi?.pi?.discoverAgents !== "function") return fallbackReadOnlyAgentNames(pi);
  try {
    const discovered = await pi.pi.discoverAgents(cwd);
    const list: AgentDefLike[] = Array.isArray(discovered?.agents) ? discovered.agents : [];
    return collectReadOnlyNames(pi, list, trusted);
  } catch (err) {
    void err;
    const bundled = readBundledAgents(pi);
    return bundled.length ? collectReadOnlyNames(pi, bundled, true) : new Set();
  }
}

const ALLOW: PolicyDecision = { action: "allow" };
const block = (level: "L1" | "L2" | "L3", reason: string): PolicyDecision => ({ action: "block", level, reason });
const strictBlock = (name: string): PolicyDecision =>
  block("L1", `本次 ${name} 已拦截，未执行。严格总控模式下主会话只允许读取和调度。核查请用 read、grep 等原生只读工具，写入或外部操作交由 dag_run 执行。`);

export function isHarnessToolCall(toolName: string, ev: any): boolean {
  if (toolName !== "bash") return HARNESS_TOOL_SET.has(toolName);
  const raw: string = typeof ev?.input?.command === "string" ? ev.input.command.trim() : "";
  if (!raw) return false;
  const lines = raw.split(/\r?\n/);
  const m = lines.length >= 2 ? /^(.*?)<<-?\s*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)")\s*$/.exec(lines[0]!) : null;
  const end = m ? lines.findIndex((l, i) => i > 0 && l.trim() === (m[2] ?? m[3])) : -1;
  const header = m && end > 0 && lines.slice(end + 1).every((l) => !l.trim()) ? m[1]!.trim() : (lines.length === 1 ? raw : "");
  const clean = header.replace(/\s+2>(?:&1|\/dev\/null)\b/g, "");
  return Boolean(clean && HARNESS_BASH_CMD_RE.test(clean) && !/[;&<>`$]|\|\|/.test(clean));
}

export function isGitStageOrCommitCommand(command: unknown): boolean {
  return typeof command === "string" && GIT_STAGE_OR_COMMIT_RE.test(command);
}

export function isMainVisibleTool(pi: any, toolName: string, mode: RailsMode): boolean {
  if (!toolName) return false;
  if (mode === "strict_coordinator") return toolName !== "wait" && isHostReadOnlyTool(pi, toolName);
  const low = toolName.toLowerCase();
  if (low === "bash" || low === "task") return true;
  if (isHostReadOnlyTool(pi, toolName) || isHostSessionMetaTool(pi, toolName)) return true;
  return classifyToolCapability(pi, toolName) === "read_only";
}

export function isPureLocalGitCommand(command: string): boolean {
  const stripped = stripGitHeredocLines(command).trim();
  if (!stripped || /\$\(|`/.test(stripped.replace(/'[^']*'/g, "''"))) return false;
  const unquoted = stripped
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "\"\"")
    .split(/\r?\n/)
    .map((line) => (/^\s*(?:(?:[A-Za-z_]\w*=\S*\s+)*)?git\b/.test(line) ? line.replace(/<<-?\s*(?:""|[A-Za-z_]\w*)\s*$/, "") : line))
    .join("\n");
  if (/[<>|]|\|\|/.test(unquoted)) return false;
  const segments = unquoted.split(/(?:\n|&&|;)+/).map((seg) => seg.trim()).filter(Boolean);
  return segments.length > 0 && segments.every((seg) => PURE_LOCAL_GIT_SEG_RE.test(seg));
}

export function isMainReadBudgetExempt(toolName: string, ev: any, cwd: string, repoRoot: string): boolean {
  if (!MAIN_READ_BUDGET_TOOLS.has(toolName.toLowerCase())) return true;
  const inp = ev?.input && typeof ev.input === "object" && !Array.isArray(ev.input) ? ev.input as Record<string, unknown> : null;
  const raw = typeof inp?.path === "string" ? inp.path : (typeof inp?.file_path === "string" ? inp.file_path : (typeof inp?.dir === "string" ? inp.dir : ""));
  const clean = raw.trim().replace(/:\d+(?:-\d+)?(?:\?.*)?$/, "").replace(/\?.*$/, "");
  if (!clean) return false;
  if (/^(?:agent|local|proc|memory):\/\//i.test(clean)) return true;
  const rel = normalizeRepoTargets([clean], cwd, repoRoot)[0]?.toLowerCase() ?? "";
  return Boolean(rel && (rel === ".omp-rails/reports" || rel.startsWith(".omp-rails/reports/") || MAIN_READ_EXEMPT_FILES.has(rel)));
}

function unquoteToken(raw: string): string {
  const s = raw.trim();
  return (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) ? s.slice(1, -1) : s;
}

function stripGitHeredocLines(command: string): string {
  const lines = command.split(/\r?\n/), kept: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!, m = /^\s*git\b.*<<-?\s*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)")/.exec(line);
    if (m) {
      const delim = m[1] ?? m[2]!;
      const end = lines.findIndex((l, j) => j > i && l.trim() === delim);
      if (end > i) { kept.push(line); i = end; continue; }
    }
    kept.push(line);
  }
  return kept.join("\n");
}

function collectSegmentProtectedTargets(trimmed: string, targets: string[]): void {
  const parts = trimmed.match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
  let idx = 0;
  while (idx < parts.length && (/^[A-Za-z_]\w*=/.test(parts[idx]!) || parts[idx] === "env" || parts[idx] === "command")) idx += 1;
  const cmd = path.posix.basename(unquoteToken(parts[idx] ?? "")).toLowerCase();
  for (let i = idx; i < parts.length; i += 1) {
    const m = /^(?:\d?|&)>>?(.*)$/.exec(parts[i]!);
    if (!m) continue;
    const rawTarget = unquoteToken(m[1] || parts[i + 1] || "");
    if (!m[1] && rawTarget) i += 1;
    if (rawTarget && !rawTarget.startsWith("&") && !/^\/dev\/(?:null|stdout|stderr)$/.test(rawTarget)) targets.push(rawTarget);
  }
  const isInPlace = (cmd === "sed" || cmd === "perl") && parts.slice(idx + 1).some((a) => a === "--in-place" || /^-[a-zA-Z]*i/.test(a));
  if (BASH_FS_MUTATORS.has(cmd) || isInPlace) {
    for (const a of parts.slice(idx + 1)) {
      if (!a.startsWith("-") && !a.includes(">")) { const clean = unquoteToken(a); if (clean) targets.push(clean); }
    }
  }
}

function extractBashProtectedTargets(command: string): string[] {
  const targets: string[] = [];
  for (const seg of stripGitHeredocLines(command).split(/(?:\n|&&|\|\||[;|])+/)) {
    const trimmed = seg.trim();
    if (trimmed) collectSegmentProtectedTargets(trimmed, targets);
  }
  return targets;
}

function normalizeRepoTargets(rawPaths: readonly string[], cwd: string, repoRoot: string): string[] {
  const base = safeRealpath(cwd), root = safeRealpath(repoRoot), prefix = path.resolve(cwd) + path.sep;
  return rawPaths.map((file) => {
    const abs = path.resolve(base, file.startsWith(prefix) ? path.relative(cwd, file) : file);
    if (abs === root) return ".";
    if (abs.startsWith(root + path.sep)) return normalizeRelPath(path.relative(root, abs));
    const parent = resolveSafeTargetRealpath(root, path.dirname(abs));
    return parent.escapesWorkspace ? "" : path.posix.join(parent.relPath, path.basename(abs));
  }).filter(Boolean);
}

function checkProtectedPaths(rawPaths: readonly string[], cwd: string, repoRoot: string, trusted: boolean): PolicyDecision | null {
  const files = normalizeRepoTargets(rawPaths, cwd, repoRoot);
  if (!files.length) return null;
  const expanded = files.flatMap((f) => f === ".omp" ? [".omp/plugin-overrides.json"] : [f]);
  const base = safeRealpath(cwd), root = safeRealpath(repoRoot);
  const rules = loadProjectDocSyncRules(cwd, trusted);
  const { sensitive } = collectSensitiveGovernance(base, root, expanded, path.relative(root, base), rules);
  if (!sensitive.size) return null;
  return block("L2", `本次修改已拦截，未执行。受保护文件（${[...sensitive].join(", ")}）须由主会话通过 dag_run 隔离修改，预览并经用户确认后写回，勿直接覆写。`);
}

function checkInternalIsolationAccess(pi: any, ev: any, run: RunState | null | undefined): PolicyDecision | null {
  if (!run || !DELIVERY_RUN_STATUSES.has(run.status)) return null;
  const name = String(ev?.toolName ?? ""), low = name.toLowerCase();
  if (NON_FS_TOOLS.has(low)) return null;
  const inp = ev?.input;
  const raw = (PATH_INSPECT_TOOLS.has(low) || isHostReadOnlyTool(pi, name)) && inp && typeof inp === "object" && !Array.isArray(inp)
    ? (() => {
        const fields = PATH_FIELD_KEYS.map((k) => (inp as Record<string, unknown>)[k]).filter((v) => v !== undefined);
        return fields.length ? JSON.stringify(fields) : "";
      })()
    : (typeof inp === "string" ? inp : JSON.stringify(inp ?? ""));
  if (!raw) return null;
  if (INTERNAL_RUN_STATE_RE.test(raw)) {
    return block("L3", "本次操作已拦截，未执行。禁止主会话直接读取或改写插件内部运行状态文件（.omp-rails/runs）；查看状态请用 dag_control。");
  }
  if (name && isHostReadOnlyTool(pi, name)) return null;
  const roots = [run.candidateWorktree, run.workspaceCacheDir, ...run.steps.map((s) => s.worktreePath)]
    .filter((d): d is string => typeof d === "string" && Boolean(d.trim())).map((d) => d.trim());
  if (!INTERNAL_WORKSPACE_RE.test(raw) && !roots.some((dir) => raw.includes(dir))) return null;
  return block("L3", "本次操作已拦截，未执行。禁止主会话直接改写或通过命令复制隔离工作区文件；写回必须经 dag_apply 取得确认。");
}

function evaluateMainBashPolicy(input: PolicyEvalInput): PolicyDecision {
  const command = typeof input.ev?.input?.command === "string" ? input.ev.input.command : "";
  if (!command.trim()) return ALLOW;
  const prot = checkProtectedPaths(extractBashProtectedTargets(command), input.cwd, input.repoRoot, input.trusted);
  if (prot) return prot;
  if (input.actor === "main" && input.mode === "assist" && !input.directActive && !isPureLocalGitCommand(command)) {
    return block(
      "L1",
      "本次 bash 非本地 Git 命令已拦截，未执行。伴随模式下主会话只负责规划协调与本地 Git，跑测/脚本/排查/改文件请交由 dag_run（check/write/action）隔离执行；"
        + "若用户明确要求主会话直跑 Shell，请调用 dag_control(action=\"direct\", reason=\"...\") 经用户确认。",
    );
  }
  if (input.actor === "main" && input.run && ACTIVE_DRIFT_STATUSES.has(input.run.status)) {
    const drift = GIT_DRIFT_CMD_RE.exec(command);
    if (drift) {
      return block("L2", `主仓 Git 操作已阻止：当前存在未收口的后台任务（${input.run.runId}，状态 ${input.run.status}），请先完成、写回或放弃该任务后再执行 git ${drift[1]}，避免工作区基线漂移。`);
    }
  }
  return ALLOW;
}

function checkWorkerImmutablePaths(rawPaths: readonly string[], cwd: string, patterns?: readonly string[]): PolicyDecision | null {
  if (!patterns?.length || !rawPaths.length) return null;
  const rels = normalizeRepoTargets(rawPaths, cwd, cwd);
  const hits = findImmutableViolations(rels, patterns);
  if (!hits.length) return null;
  return block("L2", `本次修改已拦截，未执行。文件（${hits.join(", ")}）属于冻结只读路径，禁止在执行期间修改；请只修改允许改动的实现代码。`);
}

function evaluateWorkerToolPolicy(input: PolicyEvalInput): PolicyDecision {
  const rawName = String(input.ev?.toolName ?? ""), cls = classifyToolCapability(input.pi, rawName);
  const stepMode = input.stepMode ?? "write";
  if (rawName.toLowerCase() === "bash" && typeof input.ev?.input?.command === "string") {
    if ((stepMode === "write" || stepMode === "check") && LIVE_GIT_PUSH_RE.test(input.ev.input.command)) {
      return block("L2", `当前步骤为 mode="${stepMode}"，已阻止在隔离副本内执行 git push；远端推送须由主会话确认或显式使用 mode="action"。`);
    }
    const imm = checkWorkerImmutablePaths(extractBashProtectedTargets(input.ev.input.command), input.cwd, input.immutablePaths);
    if (imm) return imm;
  }
  if (stepMode === "read" || cls === "control" || cls === "read_only") return ALLOW;
  if (cls === "local_file_mutate") {
    if (stepMode === "action" || stepMode === "check") {
      return block("L1", `当前步骤为 mode="${stepMode}"（不改本地文件），已阻止 ${rawName}；如需改本地文件请改用 mode="write"。`);
    }
    const targets = extractDirectWritePaths(input.ev);
    if (targets.some((file) => resolveSafeTargetRealpath(input.cwd, file).escapesWorkspace)) {
      return block("L2", "请使用当前副本内的文件路径，交付由主会话处理。");
    }
    const imm = checkWorkerImmutablePaths(targets, input.cwd, input.immutablePaths);
    if (imm) return imm;
  } else if (stepMode === "check" && cls === "external") {
    return block("L1", `当前步骤为 mode="check"（仅限本地隔离验证），已阻止外部工具 ${rawName}；如需访问外部系统请改用 mode="action"。`);
  }
  if (!input.readOnlyRepair || (stepMode === "write" && cls !== "external")) return ALLOW;
  return block("L2", `上一轮已执行过一次性外部操作，为防重复产生外部副作用，本返修轮次已锁定只读补证模式，已阻止 ${rawName}；如需人工核对或重放请调用 need_decision。`);
}

function isReadOnlyTaskItem(item: unknown, allowed: ReadonlySet<string>): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const rec = item as Record<string, unknown>;
  if (rec.isolated === true || (Array.isArray(rec.tools) && rec.tools.length > 0)) return false;
  const agent = typeof rec.agent === "string" ? rec.agent.trim().toLowerCase() : "";
  return Boolean(agent && allowed.has(agent));
}

function evaluateMainTaskPolicy(input: PolicyEvalInput): PolicyDecision {
  if (input.actor !== "main" || input.mode !== "assist" || input.directActive) return ALLOW;
  const inp = input.ev?.input;
  const allowed = input.readOnlyAgents ?? fallbackReadOnlyAgentNames(input.pi);
  if (inp && typeof inp === "object" && !Array.isArray(inp)) {
    const rec = inp as Record<string, unknown>;
    const topBlocked = rec.isolated === true || (Array.isArray(rec.tools) && rec.tools.length > 0);
    const items = rec.tasks !== undefined ? (Array.isArray(rec.tasks) ? rec.tasks : []) : [rec];
    if (!topBlocked && items.length > 0 && items.every((item) => isReadOnlyTaskItem(item, allowed))) return ALLOW;
  }
  return block(
    "L1",
    "本次 task 非只读专员调用已拦截，未执行。伴随模式下主会话原生 task 仅限只读侦察专员（如 scout，且禁 isolated/自定义 tools）；"
      + "改文件、跑测或外部操作请交由 dag_run 隔离执行，或经 dag_control(action=\"direct\", reason=\"...\") 确认切原生。",
  );
}

function checkMainReadBudget(input: PolicyEvalInput, name: string): PolicyDecision | null {
  if (input.actor !== "main" || input.directActive || !input.readBudget) return null;
  if (isMainReadBudgetExempt(name, input.ev, input.cwd, input.repoRoot)) return null;
  if (input.readBudget.calls < MAIN_READ_MAX_CALLS && input.readBudget.chars < MAIN_READ_MAX_CHARS) return null;
  const delegate = input.mode === "assist"
    ? '只读 task(agent="scout") 快速侦察汇总，或交由 dag_run(mode="read") 独立调研'
    : 'dag_run(mode="read") 隔离执行并带回精炼摘要';
  return block(
    "L1",
    `主会话本轮内联源码读取已达轻量定位上限（${MAIN_READ_MAX_CALLS} 次 / ${Math.round(MAIN_READ_MAX_CHARS / 1000)}KB），已拦截本次批量读取。`
      + `请停止在主会话继续批量深读，将多文件源码分析或调研交由${delegate}（读取 .omp-rails/reports/ 报告与项目入口文档不受限制）。`,
  );
}

export function evaluateToolPolicy(input: PolicyEvalInput): PolicyDecision {
  if (input.actor === "worker") return evaluateWorkerToolPolicy(input);
  if (input.mode === "off") return ALLOW;
  const name = String(input.ev?.toolName ?? "");
  if (!name) return ALLOW;
  const harnessCall = isHarnessToolCall(name, input.ev);
  if (input.actor === "main" && !harnessCall) {
    const iso = checkInternalIsolationAccess(input.pi, input.ev, input.run);
    if (iso) return iso;
  }
  if (harnessCall) {
    return input.actor === "recursive"
      ? block("L2", "子代理不可调用 dag_* 或 project_audit 调度工具，请直接完成本子任务并向主会话汇报。")
      : ALLOW;
  }
  const low = name.toLowerCase();
  if (low === "bash") return input.actor === "main" && input.mode === "strict_coordinator" ? strictBlock("bash") : evaluateMainBashPolicy(input);
  if (low === "task") return input.actor === "main" && input.mode === "strict_coordinator" ? strictBlock("task") : evaluateMainTaskPolicy(input);
  if (!isHostReadOnlyTool(input.pi, name)) {
    const prot = checkProtectedPaths(extractDirectWritePaths(input.ev), input.cwd, input.repoRoot, input.trusted);
    if (prot) return prot;
  }
  const budget = checkMainReadBudget(input, name);
  if (budget) return budget;
  if (input.actor === "recursive" || isMainVisibleTool(input.pi, name, input.mode)) return ALLOW;
  if (input.mode === "strict_coordinator") return strictBlock(name);
  if (!input.directActive) {
    return block(
      "L1",
      `本次 ${name} 已拦截，未执行。伴随模式下主会话专注沟通规划与本地 Git，改文件、执行与外部/MCP 工具请交由 dag_run 隔离执行；`
        + "若用户明确要求不用后台直连工具，请调用 dag_control(action=\"direct\", reason=\"...\") 经用户确认切回原生模式。",
    );
  }
  return ALLOW;
}

import path from "node:path";
import { checkWorkerApprovalTier, checkWorkerTargetPaths } from "./capability-grant.ts";
import { findHarnessToolInVerifyCommand } from "./dag-graph.ts";
import { collectSensitiveGovernance, loadProjectDocSyncRules } from "./doc-governance.ts";
import { normalizeRelPath, resolveSafeTargetRealpath, safeLstat, safeRealpath } from "./paths.ts";
import { isHostReadOnlyTool, isHostSessionMetaTool } from "./settings.ts";
import { classifyToolCapability, extractDirectWritePaths, isDebugReadOnlyAction, isLspReadOnlyAction, isReadOnlyMcpTool } from "./tool-observation.ts";
import { HARNESS_TOOL_SET, isGuidedMode, type CapabilityGrant, type RailsMode, type RunState, type StepMode } from "./types.ts";
const HARNESS_BASH_CMD_RE = /^\s*(?:dag_run|dag_control|dag_apply|project_audit)(?:$|[\s|])/;
const PROC_KILL_URI_RE = /proc:\/\/[^\s"'`]+\/kill\b/i;
const GIT_CMD_PREFIX = "(?:^|[;&|\\n]\\s*)(?:(?:[A-Za-z_]\\w*=\\S*\\s+)*)?git(?:\\s+(?:-[Cc]\\s+\\S+|--(?:git-dir|work-tree)(?:=|\\s+)\\S+|-\\S+))*\\s+";
const PURE_LOCAL_GIT_SEG_RE = /^(?:(?:[A-Za-z_]\w*=\S*\s+)*)?git(?:\s+(?:-[Cc]\s+\S+|--(?:git-dir|work-tree)(?:=|\s+)\S+|-\S+))*\s+[a-z][a-z0-9-]*(?:$|\s)/;
const GIT_STAGE_OR_COMMIT_RE = new RegExp(`${GIT_CMD_PREFIX}(?:add|commit)\\b`);
const GIT_REPO_SEARCH_CMD_RE = new RegExp(`${GIT_CMD_PREFIX}(?:ls-files|ls-tree|grep)\\b`);
const GIT_DRIFT_CMD_RE = new RegExp(`${GIT_CMD_PREFIX}(commit|checkout|switch|merge|rebase|cherry-pick|stash(?!\\s+(?:list|show)\\b)|reset|revert|pull|am)\\b`);
const LIVE_GIT_PUSH_RE = new RegExp(`${GIT_CMD_PREFIX}push\\b(?![^\\n;&|]*(?:\\s--dry-run\\b|\\s-[a-zA-Z]*n\\b))`);
const PURE_READ_BASH_CMDS = new Set(["cat", "head", "tail", "less", "more", "wc", "stat", "file", "ls", "grep", "rg", "echo", "printf", "true", "false"]);
const INTERNAL_RUN_STATE_RE = /(?:^|[\s"'`=:/\\])\.omp-rails\/(?:runs|active-run\.(?:json|lock))(?:$|[\s"'`:/\\;,)])/;
const INTERNAL_WORKSPACE_RE = /(?:^|[\s"'`=:/\\])(?:\.omp-rails\/worktrees|\.omp\/rails-workspaces)(?:$|[\s"'`:/\\;,)])/;
const NON_FS_TOOLS = new Set(["ask", "web_search", "todo", "todo_write", "wait"]);
const PATH_INSPECT_TOOLS = new Set(["read", "grep", "glob", "find", "ls", "view_file", "list_dir", "lsp", "ast_grep"]);
const PATH_FIELD_KEYS = ["path", "file_path", "dir", "cwd", "directory", "root", "paths", "files"] as const;
const ACTIVE_DRIFT_STATUSES = new Set(["running", "verifying", "waiting_decision", "paused", "ready_to_apply", "apply_failed"]);
const DELIVERY_RUN_STATUSES = new Set([...ACTIVE_DRIFT_STATUSES, "failed"]);
const SCOUT_DELEGATED_SEARCH_TOOLS = new Set(["glob", "find", "grep", "ast_grep", "web_search"]);
type PolicyActor = "main" | "recursive" | "worker";
export type PolicyDecision = { action: "allow" } | { action: "block"; level: "L1" | "L2" | "L3"; reason: string };
interface PolicyEvalInput {
  actor: PolicyActor; pi: any; ev: any; cwd: string; repoRoot: string; trusted: boolean; mode: RailsMode;
  directActive?: boolean; run?: RunState | null; runs?: readonly RunState[]; stepMode?: StepMode; readOnlyRepair?: boolean;
  immutablePaths?: readonly string[]; readOnlyAgents?: ReadonlySet<string>;
  grant?: CapabilityGrant; explicitExternalMutating?: boolean; requiredTools?: readonly string[];
}
interface AgentDefLike { name?: unknown; source?: unknown; tools?: unknown; }
export function readBundledAgents(pi: any): AgentDefLike[] {
  const raw = pi?.pi?.BUNDLED_AGENTS, list = typeof raw === "function" ? raw() : raw;
  return Array.isArray(list) ? list as AgentDefLike[] : [];
}
function isVerifiedReadOnlyAgent(pi: any, agent: AgentDefLike): boolean {
  if (typeof pi?.pi?.isReadOnlyAgent !== "function") return false;
  try { return Boolean(pi.pi.isReadOnlyAgent(agent)); } catch { return false; }
}
function collectReadOnlyNames(pi: any, agents: readonly AgentDefLike[], trusted: boolean): Set<string> {
  const out = new Set<string>();
  for (const raw of agents) {
    const name = typeof raw?.name === "string" ? raw.name.trim().toLowerCase() : "";
    if (name && (trusted || raw.source !== "project") && isVerifiedReadOnlyAgent(pi, raw)) out.add(name);
  }
  return out;
}
export function fallbackReadOnlyAgentNames(pi: any): ReadonlySet<string> {
  const bundled = readBundledAgents(pi);
  if (bundled.length) return collectReadOnlyNames(pi, bundled, true);
  return typeof pi?.pi?.discoverAgents !== "function" && typeof pi?.pi?.isReadOnlyAgent === "function" ? new Set(["scout"]) : new Set();
}
export async function resolveReadOnlyAgentNames(pi: any, cwd: string, trusted: boolean): Promise<ReadonlySet<string>> {
  if (typeof pi?.pi?.discoverAgents !== "function") return fallbackReadOnlyAgentNames(pi);
  try {
    const discovered = await pi.pi.discoverAgents(cwd);
    return collectReadOnlyNames(pi, Array.isArray(discovered?.agents) ? discovered.agents : [], trusted);
  } catch { return collectReadOnlyNames(pi, readBundledAgents(pi), true); }
}
const ALLOW: PolicyDecision = { action: "allow" };
const block = (level: "L1" | "L2" | "L3", reason: string): PolicyDecision => ({ action: "block", level, reason });
const strictBlock = (name: string): PolicyDecision =>
  block("L1", `本次 ${name} 已拦截，未执行。严格总控模式下主会话只允许读取和调度。核查请用 read、grep 等原生只读工具，写入或外部操作交由 dag_run 执行。`);
export function isHarnessToolCall(toolName: string, ev: any): boolean {
  if (toolName !== "bash") return HARNESS_TOOL_SET.has(toolName);
  const head = String(ev?.input?.command ?? "").trim().split(/\r?\n/)[0]?.replace(/\s+2>(?:&1|\/dev\/null)\b/g, "") ?? "";
  return Boolean(head && HARNESS_BASH_CMD_RE.test(head) && !/[;&<>`$]|\|\|/.test(head));
}
export function isGitStageOrCommitCommand(command: unknown): boolean {
  return typeof command === "string" && GIT_STAGE_OR_COMMIT_RE.test(command);
}
export function isMainVisibleTool(pi: any, toolName: string, mode: RailsMode): boolean {
  if (!toolName) return false;
  const low = toolName.toLowerCase();
  if (low === "wait") return false;
  if (mode === "strict_coordinator") return isHostReadOnlyTool(pi, toolName);
  if (SCOUT_DELEGATED_SEARCH_TOOLS.has(low)) return false;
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
function collectRedirectionTargets(parts: readonly string[], startIdx: number, targets: string[]): void {
  for (let i = startIdx; i < parts.length; i += 1) {
    const m = /^(?:\d?|&)>>?(.*)$/.exec(parts[i]!);
    if (!m) continue;
    const rawTarget = unquoteToken(m[1] || parts[i + 1] || "");
    if (!m[1] && rawTarget) i += 1;
    if (rawTarget && !rawTarget.startsWith("&") && !/^\/dev\/(?:null|stdout|stderr)$/.test(rawTarget)) targets.push(rawTarget);
  }
}
function collectSegmentProtectedTargets(trimmed: string, targets: string[]): void {
  const parts = trimmed.match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
  let idx = 0;
  while (idx < parts.length && (/^[A-Za-z_]\w*=/.test(parts[idx]!) || parts[idx] === "env" || parts[idx] === "command")) idx += 1;
  const cmd = path.posix.basename(unquoteToken(parts[idx] ?? "")).toLowerCase();
  collectRedirectionTargets(parts, idx, targets);
  const isInPlace = (cmd === "sed" || cmd === "perl") && parts.slice(idx + 1).some((a) => a === "--in-place" || /^-[a-zA-Z]*i/.test(a));
  if (!cmd || cmd === "git" || PURE_READ_BASH_CMDS.has(cmd) || ((cmd === "sed" || cmd === "perl") && !isInPlace)) return;
  for (const a of parts.slice(idx + 1)) {
    if (!a.startsWith("-") && !a.includes(">")) { const clean = unquoteToken(a); if (clean) targets.push(clean); }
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
function serializeToolPathFields(pi: any, name: string, low: string, inp: unknown): string {
  if ((PATH_INSPECT_TOOLS.has(low) || isHostReadOnlyTool(pi, name)) && inp && typeof inp === "object" && !Array.isArray(inp)) {
    const fields = PATH_FIELD_KEYS.map((k) => (inp as Record<string, unknown>)[k]).filter((v) => v !== undefined);
    return fields.length ? JSON.stringify(fields) : "";
  }
  return typeof inp === "string" ? inp : JSON.stringify(inp ?? "");
}
function resolvePolicyRuns(input: PolicyEvalInput): readonly RunState[] {
  return input.runs?.length ? input.runs : (input.run ? [input.run] : []);
}
function checkInternalIsolationAccess(pi: any, ev: any, runs: readonly RunState[]): PolicyDecision | null {
  const guarded = runs.filter((r) => DELIVERY_RUN_STATUSES.has(r.status));
  if (!guarded.length) return null;
  const name = String(ev?.toolName ?? ""), low = name.toLowerCase();
  if (NON_FS_TOOLS.has(low)) return null;
  const raw = serializeToolPathFields(pi, name, low, ev?.input);
  if (!raw) return null;
  if (INTERNAL_RUN_STATE_RE.test(raw)) return block("L3", "本次操作已拦截，未执行。禁止主会话直接读取或改写插件内部运行状态文件（.omp-rails/runs）；查看状态请用 dag_control。");
  if (!isHostReadOnlyTool(pi, name) && PROC_KILL_URI_RE.test(raw)) return block("L3", "本次操作已拦截，未执行。禁止通过 proc://.../kill 直接强杀后台任务；如需中止请调用 dag_control(action=\"cancel\")。");
  if (name && isHostReadOnlyTool(pi, name)) return null;
  const roots = guarded.flatMap((run) => [run.candidateWorktree, run.workspaceCacheDir, ...run.steps.map((s) => s.worktreePath)])
    .filter((d): d is string => typeof d === "string" && Boolean(d.trim())).map((d) => d.trim());
  if (!INTERNAL_WORKSPACE_RE.test(raw) && !roots.some((dir) => raw.includes(dir))) return null;
  return block("L3", "本次操作已拦截，未执行。禁止主会话直接改写或通过命令复制隔离工作区文件；写回必须经 dag_apply 取得确认。");
}
function evaluateMainBashPolicy(input: PolicyEvalInput): PolicyDecision {
  const command = typeof input.ev?.input?.command === "string" ? input.ev.input.command : "";
  if (!command.trim()) return ALLOW;
  const prot = checkProtectedPaths(extractBashProtectedTargets(command), input.cwd, input.repoRoot, input.trusted);
  if (prot) return prot;
  if (input.actor === "main" && isGuidedMode(input.mode) && !input.directActive) {
    const harnessTool = findHarnessToolInVerifyCommand(command);
    if (harnessTool) {
      return block("L1", `"${harnessTool}" 是主会话原生工具而非 Shell 命令，请直接在主会话调用 ${harnessTool} 工具，无需经 bash 或 dag_run 执行。`);
    }
    if (!isPureLocalGitCommand(command)) {
      return block(
        "L1",
        "本次 bash 非本地 Git 命令已拦截，未执行。伴随模式下主会话只负责规划协调与本地 Git，跑测/脚本/排查/改文件请交由 dag_run（check/write/action）隔离执行。",
      );
    }
    if (GIT_REPO_SEARCH_CMD_RE.test(command)) return scoutDelegatedBlock("git 仓内搜索/列举");
  }
  const activeDriftRun = input.actor === "main" ? resolvePolicyRuns(input).find((r) => ACTIVE_DRIFT_STATUSES.has(r.status)) : undefined;
  if (activeDriftRun) {
    const drift = GIT_DRIFT_CMD_RE.exec(command);
    if (drift) {
      return block("L2", `主仓 Git 操作已阻止：当前存在未收口的后台任务（${activeDriftRun.runId}，状态 ${activeDriftRun.status}），请先完成、写回或放弃该任务后再执行 git ${drift[1]}，避免工作区基线漂移。`);
    }
  }
  return ALLOW;
}
function checkWorkerToolAllowDeny(input: PolicyEvalInput, rawName: string, low: string): PolicyDecision | null {
  const grant = input.grant;
  if (isHarnessToolCall(rawName, input.ev)) return block("L2", "后台步骤不可递归调用 dag_* 或 project_audit 调度工具。");
  if (grant?.tools?.deny?.some((d) => d.toLowerCase() === low)) return block("L2", `当前授权已禁止调用工具 ${rawName}。`);
  if (grant?.tools?.allow && low !== "need_decision" && low !== "yield" && !grant.tools.allow.some((a) => a.toLowerCase() === low)) {
    return block("L2", `当前授权白名单未开放工具 ${rawName}。`);
  }
  const tierMsg = checkWorkerApprovalTier(input.pi, rawName, input.ev, grant, input.explicitExternalMutating, input.requiredTools);
  return tierMsg ? block("L2", tierMsg) : null;
}
function checkWorkerActionRestriction(input: PolicyEvalInput, low: string, stepMode: StepMode): PolicyDecision | null {
  const grant = input.grant, actionArg = input.ev?.input?.action ?? input.ev?.input?.op;
  if (low === "lsp" && (grant ? grant.fs !== "write" : stepMode !== "write") && !isLspReadOnlyAction(input.pi, actionArg)) {
    return block("L1", `当前步骤为只读文件权限，已阻止 lsp 修改动作 "${String(actionArg)}"。`);
  }
  if (low === "debug" && grant && grant.exec !== "full" && !isDebugReadOnlyAction(input.pi, actionArg)) {
    return block("L1", `当前步骤仅为只读探针权限，已阻止 debug 动作 "${String(actionArg)}"。`);
  }
  if (low === "bash" && typeof input.ev?.input?.command === "string" && (stepMode === "write" || stepMode === "check") && LIVE_GIT_PUSH_RE.test(input.ev.input.command)) {
    return block("L2", `当前步骤为 mode="${stepMode}"，已阻止在隔离副本内执行 git push；远端推送须由主会话确认或显式使用 mode="action"。`);
  }
  return null;
}
const isExternalBlocked = (pi: any, rawName: string, grant: CapabilityGrant | undefined, stepMode: StepMode): boolean =>
  grant ? (grant.external === "none" || (grant.external === "read_only" && !isReadOnlyMcpTool(pi, rawName))) : (stepMode === "check" || stepMode === "read");
function evaluateWorkerToolPolicy(input: PolicyEvalInput): PolicyDecision {
  const rawName = String(input.ev?.toolName ?? ""), low = rawName.toLowerCase(), cls = classifyToolCapability(input.pi, rawName), grant = input.grant;
  const preBlock = checkWorkerToolAllowDeny(input, rawName, low);
  if (preBlock) return preBlock;
  const stepMode = input.stepMode ?? "write";
  if (low === "task") return evaluateWorkerTaskPolicy(input, stepMode);
  const actBlock = checkWorkerActionRestriction(input, low, stepMode);
  if (actBlock) return actBlock;
  if (cls === "read_only" || cls === "control") {
    const rt = extractReadTarget(input.ev);
    const msg = rt && (grant?.deniedPaths?.length || grant?.uris?.local === "none" || /^ssh:\/\//i.test(rt)) ? checkWorkerTargetPaths([rt], input.cwd, false, grant) : null;
    return msg ? block("L2", msg) : ALLOW;
  }
  if (cls === "local_file_mutate") {
    if (grant ? grant.fs !== "write" : stepMode !== "write") return block("L1", `当前步骤为 mode="${stepMode}"（不改本地文件），已阻止 ${rawName}；如需改本地文件请改用 mode="write"。`);
    const msg = checkWorkerTargetPaths(extractDirectWritePaths(input.ev), input.cwd, true, grant, input.immutablePaths);
    return msg ? block("L2", msg) : ALLOW;
  }
  if (cls === "external" && isExternalBlocked(input.pi, rawName, grant, stepMode)) {
    return block("L1", `当前步骤权限（mode="${stepMode}"）已阻止外部工具 ${rawName}；如需外部变更请显式授权 external="mutating"。`);
  }
  if (!input.readOnlyRepair || (stepMode === "write" && cls !== "external")) return ALLOW;
  return block("L2", `上一轮已执行过一次性外部操作，为防重复产生外部副作用，本返修轮次已锁定只读补证模式，已阻止 ${rawName}；如需人工核对或重放请调用 need_decision。`);
}
function parseTaskDispatch(inp: unknown): { items: unknown[]; hasIsolated: boolean; hasCustomTools: boolean } | null {
  if (!inp || typeof inp !== "object" || Array.isArray(inp)) return null;
  const rec = inp as Record<string, unknown>;
  const items = rec.tasks !== undefined ? (Array.isArray(rec.tasks) ? rec.tasks : []) : [rec];
  const hasIsolated = rec.isolated === true || items.some((x: any) => x?.isolated === true);
  const hasCustomTools = (Array.isArray(rec.tools) && rec.tools.length > 0) || items.some((x: any) => Array.isArray(x?.tools) && x.tools.length > 0);
  return { items, hasIsolated, hasCustomTools };
}
function isAllowedTaskAgent(item: unknown, allowed: ReadonlySet<string>): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const agent = typeof (item as Record<string, unknown>).agent === "string" ? (item as Record<string, string>).agent!.trim().toLowerCase() : "";
  return Boolean(agent && allowed.has(agent));
}
function evaluateWorkerTaskPolicy(input: PolicyEvalInput, stepMode: StepMode): PolicyDecision {
  const grant = input.grant;
  if (!input.trusted || (grant ? (grant.delegate?.maxDepth ?? 0) < 1 : stepMode === "read") || input.readOnlyRepair) {
    return block("L1", "当前步骤为只读或补证锁定模式，已阻止派生子代理 task。");
  }
  const parsed = parseTaskDispatch(input.ev?.input);
  if (!parsed || !parsed.items.length) return block("L1", "task 参数无效，请提供非空任务项。");
  if (parsed.hasIsolated) return block("L1", "当前步骤已处于独立隔离工作区内，子 task 请勿传 isolated=true，直接共享当前步骤副本。");
  const aa = grant?.delegate?.allowedAgents;
  if (Array.isArray(aa)) {
    const allowed = new Set(aa.map((n) => n.toLowerCase()));
    if (parsed.hasCustomTools || !parsed.items.every((item) => isAllowedTaskAgent(item, allowed))) {
      return block("L1", `当前步骤子 task 仅允许指定授权专员 [${aa.join(", ")}]，且禁传自定义 tools。`);
    }
  } else if (grant ? (aa === "read_only" || grant.fs !== "write") : (stepMode === "check" || stepMode === "action")) {
    const allowed = input.readOnlyAgents ?? fallbackReadOnlyAgentNames(input.pi);
    if (parsed.hasCustomTools || !parsed.items.every((item) => isAllowedTaskAgent(item, allowed))) {
      return block("L1", `当前步骤为 mode="${stepMode}"（不改本地文件），子 task 的 tasks[] 每项须显式指定只读专员（如 agent: "scout"）且禁传自定义 tools。`);
    }
  }
  return ALLOW;
}
function evaluateMainTaskPolicy(input: PolicyEvalInput): PolicyDecision {
  if (input.actor !== "main" || !isGuidedMode(input.mode) || input.directActive) return ALLOW;
  const parsed = parseTaskDispatch(input.ev?.input);
  const allowed = input.readOnlyAgents ?? fallbackReadOnlyAgentNames(input.pi);
  if (parsed && parsed.items.length > 0 && !parsed.hasIsolated && !parsed.hasCustomTools && parsed.items.every((item) => isAllowedTaskAgent(item, allowed))) {
    return ALLOW;
  }
  return block(
    "L1",
    "本次 task 非只读专员调用已拦截，未执行。伴随模式下主会话原生 task 仅限只读侦察专员（如 scout，且禁 isolated/自定义 tools）；"
      + "改文件、跑测或外部操作请交由 dag_run 隔离执行。",
  );
}
function extractReadTarget(ev: any): string {
  const inp = ev?.input && typeof ev.input === "object" && !Array.isArray(ev.input) ? ev.input as Record<string, unknown> : null;
  const raw = typeof inp?.path === "string"
    ? inp.path
    : (typeof inp?.file_path === "string" ? inp.file_path : (typeof inp?.url === "string" ? inp.url : ""));
  return raw.trim();
}
function isRemoteHttpRead(ev: any): boolean {
  return /^https?:\/\//i.test(extractReadTarget(ev));
}
function isDirectoryRead(ev: any, cwd: string): boolean {
  const clean = extractReadTarget(ev).replace(/:\d+(?:-\d+)?(?:\?.*)?$/, "").replace(/\?.*$/, "");
  if (!clean || /^[a-z][a-z\d+.-]*:\/\//i.test(clean)) return false;
  return Boolean(safeLstat(path.resolve(cwd, clean), true)?.isDirectory());
}
function scoutDelegatedBlock(label: string, external = false): PolicyDecision {
  const route = external
    ? '联网检索与远程网页/PDF 读取请交由只读 task（tasks 每项显式指定 agent: "scout"）轻量核实，或交由 dag_run(template="investigate"|"swarm_explore") 做多源深度调研并带回精炼结论'
    : '目录探索与全仓搜索请交由只读 task（tasks 每项须显式指定 agent: "scout"）并发执行并带回文件清单与摘要';
  return block(
    "L1",
    `本次 ${label} 已拦截，未执行。伴随模式下${route}（已知本地文件路径、图片、报告或 skill:// 可直接用 read）。`,
  );
}
function checkScoutDelegatedSearch(input: PolicyEvalInput, name: string, low: string): PolicyDecision | null {
  if (input.actor !== "main" || !isGuidedMode(input.mode) || input.directActive) return null;
  if (low === "read" && isRemoteHttpRead(input.ev)) return scoutDelegatedBlock("read 远程网页/PDF", true);
  const isDir = low === "read" && isDirectoryRead(input.ev, input.cwd);
  return !SCOUT_DELEGATED_SEARCH_TOOLS.has(low) && !isDir ? null : scoutDelegatedBlock(isDir ? "read 目录列举" : name, low === "web_search");
}
function hiddenMainToolBlock(name: string, low: string): PolicyDecision {
  return low === "wait"
    ? block("L1", "本次 wait 已拦截，未执行。主会话采用事件驱动调度，派发只读 scout 或 dag_run 后直接简报并结束本轮即可，结果完成后会自动唤醒。")
    : block("L1", `本次 ${name} 已拦截，未执行。伴随模式下主会话专注沟通规划与本地 Git，改文件、执行与外部/MCP 工具请交由 dag_run 隔离执行。`);
}
function evaluateCoordinatorToolPolicy(input: PolicyEvalInput, name: string, low: string): PolicyDecision {
  if (low === "bash") return input.actor === "main" && input.mode === "strict_coordinator" ? strictBlock("bash") : evaluateMainBashPolicy(input);
  if (low === "task") return input.actor === "main" && input.mode === "strict_coordinator" ? strictBlock("task") : evaluateMainTaskPolicy(input);
  if (!isHostReadOnlyTool(input.pi, name)) {
    const prot = checkProtectedPaths(extractDirectWritePaths(input.ev), input.cwd, input.repoRoot, input.trusted);
    if (prot) return prot;
  }
  const searchGate = checkScoutDelegatedSearch(input, name, low);
  if (searchGate) return searchGate;
  if (input.actor === "recursive" || isMainVisibleTool(input.pi, name, input.mode)) return ALLOW;
  return input.mode === "strict_coordinator" ? strictBlock(name) : (input.directActive ? ALLOW : hiddenMainToolBlock(name, low));
}
export function evaluateToolPolicy(input: PolicyEvalInput): PolicyDecision {
  if (input.actor === "worker") return evaluateWorkerToolPolicy(input);
  if (input.mode === "off") return ALLOW;
  const name = String(input.ev?.toolName ?? "");
  if (!name) return ALLOW;
  const low = name.toLowerCase(), harnessCall = isHarnessToolCall(name, input.ev);
  if (input.actor === "main" && !harnessCall) {
    const iso = checkInternalIsolationAccess(input.pi, input.ev, resolvePolicyRuns(input));
    if (iso) return iso;
  }
  if (harnessCall && !(input.actor === "main" && low === "bash" && isGuidedMode(input.mode) && !input.directActive)) {
    return input.actor === "recursive"
      ? block("L2", "子代理不可调用 dag_* 或 project_audit 调度工具，请直接完成本子任务并向主会话汇报。")
      : ALLOW;
  }
  return evaluateCoordinatorToolPolicy(input, name, low);
}

import path from "node:path";
import { collectSensitiveGovernance, loadProjectDocSyncRules } from "./doc-governance.ts";
import { normalizeRelPath, resolveSafeTargetRealpath, safeRealpath } from "./paths.ts";
import { isHostReadOnlyTool } from "./settings.ts";
import {
  collectBashWriteTargets, detectCatastrophicShellReason, hasShortFlag, isAllowedMainHostBashSegment,
  isGitStageOrCommitCommand, parseGitCommand, parseShellCommandSegments,
} from "./shell-policy.ts";
import { classifyToolCapability, extractDirectWritePaths, isHarnessToolCall, LOCAL_FILE_MUTATE_TOOLS } from "./tool-observation.ts";
import type { RailsMode, RunState, StepMode } from "./types.ts";

export { isGitStageOrCommitCommand };
export const MAIN_HIDDEN_PRODUCER_TOOLS = new Set<string>([...LOCAL_FILE_MUTATE_TOOLS, "task", "eval"]);

export type PolicyActor = "main" | "recursive" | "worker";
export type PolicyDecision =
  | { action: "allow" }
  | { action: "block"; level: "L1" | "L2" | "L3"; reason: string }
  | { action: "confirm"; level: "L2" | "L3"; title: string; body: string; cancelReason: string };

export interface PolicyEvalInput {
  actor: PolicyActor;
  pi: any;
  ev: any;
  cwd: string;
  repoRoot: string;
  trusted: boolean;
  mode: RailsMode;
  directActive?: boolean;
  run?: RunState | null;
  stepMode?: StepMode;
  readOnlyRepair?: boolean;
}

const ALLOW: PolicyDecision = { action: "allow" };
const block = (level: "L1" | "L2" | "L3", reason: string): PolicyDecision => ({ action: "block", level, reason });

export function isMainVisibleTool(pi: any, toolName: string, mode: RailsMode): boolean {
  if (!toolName) return false;
  if (mode === "strict_coordinator") return toolName !== "wait" && isHostReadOnlyTool(pi, toolName);
  return !MAIN_HIDDEN_PRODUCER_TOOLS.has(toolName.toLowerCase());
}

const INTERNAL_RUN_STATE_RE = /(?:^|[\s"'`=:/\\])\.omp-rails\/(?:runs|active-run\.(?:json|lock))(?:$|[\s"'`:/\\;,)])/;
const INTERNAL_WORKSPACE_RE = /(?:^|[\s"'`=:/\\])(?:\.omp-rails\/worktrees|\.omp\/rails-workspaces)(?:$|[\s"'`:/\\;,)])/;
const NON_FS_TOOLS = new Set(["ask", "web_search", "todo", "todo_write", "wait"]);
const PATH_INSPECT_TOOLS = new Set(["read", "grep", "glob", "find", "ls", "view_file", "list_dir", "lsp", "ast_grep"]);
const PATH_FIELD_KEYS = ["path", "file_path", "dir", "cwd", "directory", "root", "paths", "files"] as const;
const ACTIVE_DRIFT_STATUSES = new Set(["running", "verifying", "waiting_decision", "paused", "ready_to_apply", "apply_failed"]);
const DELIVERY_RUN_STATUSES = new Set([...ACTIVE_DRIFT_STATUSES, "failed"]);
const GIT_DRIFT_SUBCMDS = new Set(["commit", "checkout", "switch", "merge", "rebase", "cherry-pick", "stash", "reset", "revert", "pull", "am"]);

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
  return block(
    "L2",
    `本次修改已拦截，未执行。受保护文件（${[...sensitive].join(", ")}）须由主会话通过 dag_run 隔离修改，预览并经用户确认后写回，勿直接覆写。`,
  );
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
  let pushConfirm: PolicyDecision | null = null;
  let dagDeflect: PolicyDecision | null = null;
  for (const seg of parseShellCommandSegments(command)) {
    const l3 = detectCatastrophicShellReason(seg, false, input.cwd, input.repoRoot);
    if (l3) return block("L3", l3);
    const writeInfo = collectBashWriteTargets(seg);
    if (writeInfo.mutating) {
      const prot = checkProtectedPaths(writeInfo.targets, input.cwd, input.repoRoot, input.trusted);
      if (prot) return prot;
    }
    if (seg.cmd === "git") {
      const git = parseGitCommand(seg.args);
      if (git && GIT_DRIFT_SUBCMDS.has(git.subcmd) && input.run && ACTIVE_DRIFT_STATUSES.has(input.run.status)) {
        return block("L2", `主仓 Git 操作已阻止：当前存在未收口的后台任务（${input.run.runId}，状态 ${input.run.status}），请先完成、写回或放弃该任务后再执行 git ${git.subcmd}，避免工作区基线漂移。`);
      }
      if (git?.subcmd === "push" && !hasShortFlag(git.subArgs, "n", "--dry-run")) {
        pushConfirm ??= {
          action: "confirm", level: "L2", title: "确认推送到 Git 远端",
          body: `仓库：${input.repoRoot}\n命令：${seg.raw.slice(0, 240)}\n\n确认执行 git push 推送到远端吗？（推送离开本机后不可自动撤回）`,
          cancelReason: "远端推送已取消（rejected_by_user）：用户未确认并在宿主确认弹窗中取消了 git push；请立即停轮告知用户，严禁重试。",
        };
      }
    }
    if (!input.directActive && !isAllowedMainHostBashSegment(seg, input.cwd, input.repoRoot)) {
      dagDeflect ??= block(
        "L1",
        "本次命令已拦截，未执行。伴随模式默认由 dag_run 隔离执行实际工作（改文件、跑测试、跑脚本、深读排查与外部操作），"
          + "主会话 bash 仅放行无法隔离的本地 Git 与极轻环境查看；若确有充分理由不走后台，请先调用 dag_control(action=\"direct\", reason=\"...\") 经用户确认。",
      );
    }
  }
  return dagDeflect ?? pushConfirm ?? ALLOW;
}

function evaluateWorkerToolPolicy(input: PolicyEvalInput): PolicyDecision {
  const rawName = String(input.ev?.toolName ?? ""), cls = classifyToolCapability(input.pi, rawName);
  const stepMode = input.stepMode ?? "write";
  if (rawName.toLowerCase() === "bash" && typeof input.ev?.input?.command === "string") {
    for (const seg of parseShellCommandSegments(input.ev.input.command)) {
      const l3 = detectCatastrophicShellReason(seg, true, input.cwd, input.repoRoot);
      if (l3) return block("L3", l3);
      if (seg.cmd === "git" && (stepMode === "write" || stepMode === "check")) {
        const git = parseGitCommand(seg.args);
        if (git?.subcmd === "push" && !hasShortFlag(git.subArgs, "n", "--dry-run")) {
          return block("L2", `当前步骤为 mode="${stepMode}"，已阻止在隔离副本内执行 git push；远端推送须由主会话确认或显式使用 mode="action"。`);
        }
      }
    }
  }
  if (stepMode === "read" || cls === "control" || cls === "read_only") return ALLOW;
  if (cls === "local_file_mutate") {
    if (stepMode === "action" || stepMode === "check") {
      return block("L1", `当前步骤为 mode="${stepMode}"（不改本地文件），已阻止 ${rawName}；如需改本地文件请改用 mode="write"。`);
    }
    if (extractDirectWritePaths(input.ev).some((file) => resolveSafeTargetRealpath(input.cwd, file).escapesWorkspace)) {
      return block("L2", "请使用当前副本内的文件路径，交付由主会话处理。");
    }
  } else if (stepMode === "check" && cls === "external") {
    return block("L1", `当前步骤为 mode="check"（仅限本地隔离验证），已阻止外部工具 ${rawName}；如需访问外部系统请改用 mode="action"。`);
  }
  if (!input.readOnlyRepair || (stepMode === "write" && cls !== "external")) return ALLOW;
  return block("L2", `上一轮已执行过一次性外部操作，为防重复产生外部副作用，本返修轮次已锁定只读补证模式，已阻止 ${rawName}；如需人工核对或重放请调用 need_decision。`);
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
  if (harnessCall) return ALLOW;
  const low = name.toLowerCase();
  if (low === "bash") {
    if (input.actor === "main" && input.mode === "strict_coordinator") {
      return block("L1", "本次 bash 已拦截，未执行。严格总控模式下主会话只允许读取和调度。核查请用 read、grep 等原生只读工具，写入或外部操作交由 dag_run 执行。");
    }
    return evaluateMainBashPolicy(input);
  }
  if (!isHostReadOnlyTool(input.pi, name)) {
    const prot = checkProtectedPaths(extractDirectWritePaths(input.ev), input.cwd, input.repoRoot, input.trusted);
    if (prot) return prot;
  }
  if (input.actor === "recursive") return ALLOW;
  if (isMainVisibleTool(input.pi, name, input.mode)) return ALLOW;
  if (input.mode === "strict_coordinator") {
    return block("L1", `本次 ${name} 已拦截，未执行。严格总控模式下主会话只允许读取和调度。核查请用 read、grep 等原生只读工具，写入或外部操作交由 dag_run 执行。`);
  }
  if (!input.directActive) {
    return block(
      "L1",
      `本次 ${name} 已拦截，未执行。分层伴随模式下实际修改、脚本与核验请交由 dag_run 隔离执行；`
        + "若用户明确要求不用后台直接做，请调用 dag_control(action=\"direct\", reason=\"...\") 经用户确认切回原生模式。",
    );
  }
  return ALLOW;
}

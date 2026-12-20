import { spawnSync } from "node:child_process";
import path from "node:path";
import { normalizeRelPath, resolveSafeTargetRealpath, safeRealpath } from "../core/paths.ts";
import { ensureWorktreeExcluded, inspectGitRepo } from "./worktree.ts";

export const REPO_GIT_OPS = ["commit", "branch", "tag", "stash", "uncommit", "push"] as const;
export type RepoGitOp = (typeof REPO_GIT_OPS)[number];

export interface GitPushPlan {
  repoRoot: string; remote: string; remoteUrl: string; ref: string; commits: string[]; isTag: boolean;
}

const INTERNAL_GIT_PATH_RE = /(?:^|\/)(?:\.git|\.omp-rails)(?:\/|$)/i;

function runUserGit(cwd: string, args: readonly string[]): { ok: boolean; stdout: string; stderr: string; code: number } {
  const res = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: process.env,
  });
  return {
    ok: res.status === 0 && !res.error,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : (res.error?.message ?? ""),
    code: typeof res.status === "number" ? res.status : 1,
  };
}

function runGitOrFail(root: string, args: readonly string[], action: string): string {
  const res = runUserGit(root, args);
  if (!res.ok) throw new Error(`${action}失败：${(res.stderr || res.stdout).trim() || "未知 Git 错误"}`);
  return res.stdout;
}

const hasGitRef = (root: string, ref: string): boolean =>
  runUserGit(root, ["show-ref", "--verify", "--quiet", ref]).ok;

const gitTrim = (root: string, args: readonly string[]): string =>
  runUserGit(root, args).stdout.trim();

function requireGitRoot(cwd: string): string {
  const info = inspectGitRepo(cwd);
  if (!info.isGit) throw new Error("当前目录不是 Git 仓库，无法执行主仓 Git 操作。");
  ensureWorktreeExcluded(info.root);
  return info.root;
}

function isWorkingTreeDirty(root: string): boolean {
  const out = runGitOrFail(root, ["status", "--porcelain=v1", "-z"], "检查工作区状态");
  return out.split("\0").some((entry) => {
    const rel = entry.slice(3);
    return Boolean(entry && rel && !INTERNAL_GIT_PATH_RE.test(rel));
  });
}

function listStagedFiles(root: string): string[] {
  const res = runUserGit(root, ["diff", "--cached", "--name-only", "-z"]);
  return res.ok ? res.stdout.split("\0").filter(Boolean) : [];
}

function unstageRailsInternal(root: string): void {
  const hasHead = runUserGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).ok;
  const args = hasHead ? ["reset", "-q", "HEAD", "--", ".omp-rails"] : ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ".omp-rails"];
  runUserGit(root, args);
}

function validateGitPaths(cwd: string, root: string, rawPaths: readonly string[]): string[] {
  const rootReal = safeRealpath(root), cwdReal = safeRealpath(cwd);
  const out: string[] = [];
  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("-")) throw new Error(`无效 Git 路径 "${raw}"。`);
    const resolved = resolveSafeTargetRealpath(rootReal, path.resolve(cwdReal, trimmed), rootReal);
    const norm = normalizeRelPath(resolved.relPath);
    if (resolved.escapesWorkspace || !norm || norm === "." || norm.startsWith("..") || INTERNAL_GIT_PATH_RE.test(norm)) {
      throw new Error(`路径 "${raw}" 越界或指向受保护内部目录（.git/.omp-rails），已拒绝。`);
    }
    out.push(norm);
  }
  return [...new Set(out)];
}

function validateSafeRefToken(raw: string, label: string): string {
  const val = raw.trim();
  if (!val || val.startsWith("-") || val.startsWith("+") || /[\s:~^?*[\\]|\.\./.test(val)) {
    throw new Error(`无效${label} "${raw}"。`);
  }
  return val;
}

export function commitMainRepo(cwd: string, input: { message?: string; paths?: readonly string[]; all?: boolean }): string {
  const message = input.message?.trim() ?? "";
  if (!message) throw new Error("提交失败：请提供非空的 commit message。");
  const root = requireGitRoot(cwd);
  const explicit = input.paths?.length ? validateGitPaths(cwd, root, input.paths) : undefined;
  if (explicit) {
    runGitOrFail(root, ["add", "-A", "--", ...explicit], "暂存指定文件");
    unstageRailsInternal(root);
    runGitOrFail(root, ["commit", "-m", message, "--", ...explicit], "提交");
  } else {
    if (input.all === true || listStagedFiles(root).length === 0) {
      runGitOrFail(root, ["add", "-A"], "暂存改动");
      unstageRailsInternal(root);
    }
    if (listStagedFiles(root).length === 0) throw new Error("没有可提交的改动（工作区与暂存区均无变更）。");
    runGitOrFail(root, ["commit", "-m", message], "提交");
  }
  const branch = gitTrim(root, ["symbolic-ref", "--short", "-q", "HEAD"]) || "HEAD";
  const sha = gitTrim(root, ["rev-parse", "--short", "HEAD"]);
  const subject = gitTrim(root, ["log", "-1", "--pretty=%s"]);
  const count = gitTrim(root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", "HEAD"]).split(/\r?\n/).filter(Boolean).length;
  return `已提交到本地仓库：\`${branch}\` \`${sha}\` — ${subject}（${count} 个文件，本地可逆，随时可用 uncommit 软撤回）。`;
}

export function branchMainRepo(cwd: string, input: { name?: string; checkout?: boolean }): string {
  const name = validateSafeRefToken(input.name ?? "", "分支名");
  const root = requireGitRoot(cwd);
  if (!runUserGit(root, ["check-ref-format", "--branch", name]).ok) throw new Error(`无效分支名 "${name}"。`);
  const checkout = input.checkout !== false;
  if (hasGitRef(root, `refs/heads/${name}`)) {
    if (!checkout) throw new Error(`分支 "${name}" 已存在。`);
    if (isWorkingTreeDirty(root)) throw new Error(`切换已有分支 "${name}" 已阻止：工作区存在未提交改动，请先 commit 或 stash。`);
    runGitOrFail(root, ["checkout", name], "切换分支");
    return `已切换到本地分支 \`${name}\`。`;
  }
  runGitOrFail(root, checkout ? ["checkout", "-b", name] : ["branch", name], checkout ? "创建并切换分支" : "创建分支");
  return checkout ? `已基于当前 HEAD 创建并切换到本地分支 \`${name}\`（未提交改动已无损保留）。` : `已基于当前 HEAD 创建本地分支 \`${name}\`。`;
}

export function tagMainRepo(cwd: string, input: { name?: string; message?: string }): string {
  const name = validateSafeRefToken(input.name ?? "", "标签名");
  const root = requireGitRoot(cwd);
  if (!runUserGit(root, ["check-ref-format", `refs/tags/${name}`]).ok) throw new Error(`无效标签名 "${name}"。`);
  if (hasGitRef(root, `refs/tags/${name}`)) throw new Error(`标签 "${name}" 已存在，禁止静默覆盖。`);
  const msg = input.message?.trim();
  runGitOrFail(root, msg ? ["tag", "-a", name, "-m", msg] : ["tag", name], "创建标签");
  return `已在当前提交 \`${gitTrim(root, ["rev-parse", "--short", "HEAD"])}\` 上创建本地标签 \`${name}\`。`;
}

export function stashMainRepo(cwd: string, input: { message?: string; pop?: boolean }): string {
  const root = requireGitRoot(cwd);
  if (input.pop === true) {
    if (isWorkingTreeDirty(root)) throw new Error("弹出 stash 已阻止：当前工作区存在未提交改动，请先 commit 或清理后再 pop。");
    runGitOrFail(root, ["stash", "pop"], "弹出 stash");
    return "已弹出最近一条 stash 并恢复到工作区。";
  }
  if (!isWorkingTreeDirty(root)) throw new Error("当前工作区无未提交改动，无需 stash。");
  const msg = input.message?.trim();
  runGitOrFail(root, msg ? ["stash", "push", "-u", "-m", msg] : ["stash", "push", "-u"], "暂存 stash");
  return `已将当前未提交改动暂存到 stash${msg ? `（${msg}）` : ""}，随时可用 stash(pop=true) 恢复。`;
}

export function uncommitMainRepo(cwd: string): string {
  const root = requireGitRoot(cwd);
  if (!runUserGit(root, ["rev-parse", "--verify", "--quiet", "HEAD~1"]).ok) throw new Error("无法撤回：当前仓库尚无上一笔父提交。");
  const hasUpstream = runUserGit(root, ["rev-parse", "--verify", "--quiet", "@{u}"]).ok;
  if (hasUpstream && runUserGit(root, ["merge-base", "--is-ancestor", "HEAD", "@{u}"]).ok) {
    throw new Error("已阻止撤回：当前 HEAD 提交已推送至远端跟踪分支，禁止静默改写已推送历史。");
  }
  const sha = gitTrim(root, ["rev-parse", "--short", "HEAD"]);
  const subject = gitTrim(root, ["log", "-1", "--pretty=%s"]);
  runGitOrFail(root, ["reset", "--soft", "HEAD~1"], "软撤回提交");
  return `已软撤回本地提交 \`${sha}\`（${subject}），所有改动已保留在暂存区与工作区。`;
}

export function inspectGitPushPlan(cwd: string, input: { remote?: string; ref?: string }): GitPushPlan {
  const root = requireGitRoot(cwd);
  const remote = validateSafeRefToken(input.remote?.trim() || "origin", "远端名");
  const remoteUrl = runGitOrFail(root, ["remote", "get-url", remote], `读取远端 "${remote}"`).trim();
  const rawRef = input.ref?.trim() || gitTrim(root, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (!rawRef) throw new Error("当前处于游离 HEAD，请显式指定要推送的分支或标签 ref。");
  const ref = validateSafeRefToken(rawRef, "推送引用");
  const isTag = hasGitRef(root, `refs/tags/${ref}`);
  if (!isTag && !hasGitRef(root, `refs/heads/${ref}`)) throw new Error(`本地不存在分支或标签 "${ref}"。`);
  const range = isTag ? ref : (hasGitRef(root, `refs/remotes/${remote}/${ref}`) ? `refs/remotes/${remote}/${ref}..refs/heads/${ref}` : `refs/heads/${ref}`);
  const logArgs = isTag ? ["log", "-1", "--oneline", range] : ["log", "--oneline", "-n", "10", range];
  const commits = gitTrim(root, logArgs).split(/\r?\n/).filter(Boolean);
  return { repoRoot: root, remote, remoteUrl, ref, commits, isTag };
}

export function pushMainRepo(plan: GitPushPlan): string {
  runGitOrFail(plan.repoRoot, ["push", "--", plan.remote, plan.ref], "推送到远端");
  return `已将${plan.isTag ? "标签" : "分支"} \`${plan.ref}\` 推送到 \`${plan.remote}\`（${plan.remoteUrl}）。`;
}

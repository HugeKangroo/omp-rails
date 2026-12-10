import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || "omp-enhance",
  GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || "omp-enhance@local",
  GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || "omp-enhance",
  GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || "omp-enhance@local",
};

const MAX_DIFF_PREVIEW_CHARS = 12_000;

function runGit(cwd: string, args: readonly string[], input?: string): { ok: boolean; stdout: string; stderr: string; code: number } {
  const res = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    input,
    maxBuffer: 16 * 1024 * 1024,
    env: GIT_ENV,
  });
  return {
    ok: res.status === 0 && !res.error,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error?.message ?? ""),
    code: typeof res.status === "number" ? res.status : 1,
  };
}

export interface GitRepoInfo {
  isGit: boolean;
  root: string;
  headSha?: string;
}

export function inspectGitRepo(cwd: string): GitRepoInfo {
  const top = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return { isGit: false, root: path.resolve(cwd) };
  const root = top.stdout.trim() || path.resolve(cwd);
  const head = runGit(root, ["rev-parse", "--verify", "HEAD"]);
  return { isGit: true, root, ...(head.ok ? { headSha: head.stdout.trim() } : {}) };
}

function ensureWorktreeExcluded(repoRoot: string): void {
  const gitCommon = runGit(repoRoot, ["rev-parse", "--git-common-dir"]);
  if (!gitCommon.ok) return;
  const excludeFile = path.resolve(repoRoot, gitCommon.stdout.trim(), "info", "exclude");
  try {
    mkdirSync(path.dirname(excludeFile), { recursive: true });
    const existing = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : "";
    if (!existing.split(/\r?\n/).some((line) => line.trim() === ".omp-enhance/")) {
      appendFileSync(excludeFile, `${existing.endsWith("\n") || !existing ? "" : "\n"}.omp-enhance/\n`, "utf8");
    }
  } catch {
    return;
  }
}

export interface WorktreeHandle {
  worktreePath: string;
  branchName: string;
  baseCommit: string;
}

export function createStepWorktree(input: {
  repoRoot: string;
  runId: string;
  stepId: string;
  baseCommit: string;
}): WorktreeHandle {
  ensureWorktreeExcluded(input.repoRoot);
  const safeStep = input.stepId.replace(/[^a-zA-Z0-9_-]/g, "-");
  const worktreePath = path.join(input.repoRoot, ".omp-enhance", "worktrees", input.runId, safeStep);
  const branchName = `omp-enhance/${input.runId}/${safeStep}`;
  mkdirSync(path.dirname(worktreePath), { recursive: true });

  if (existsSync(worktreePath)) {
    runGit(input.repoRoot, ["worktree", "remove", "--force", worktreePath]);
    rmSync(worktreePath, { recursive: true, force: true });
  }
  runGit(input.repoRoot, ["branch", "-D", branchName]);

  const add = runGit(input.repoRoot, ["worktree", "add", "-b", branchName, worktreePath, input.baseCommit]);
  if (!add.ok) {
    throw new Error(`Failed to create git worktree for step "${input.stepId}": ${add.stderr.trim()}`);
  }
  return { worktreePath, branchName, baseCommit: input.baseCommit };
}

export interface MergeResult {
  ok: boolean;
  headSha?: string;
  conflictFiles: string[];
  error?: string;
}

export function mergeCommitsIntoWorktree(worktreePath: string, commits: readonly string[]): MergeResult {
  for (const sha of commits) {
    const res = runGit(worktreePath, ["merge", "--no-edit", "--no-ff", sha]);
    if (!res.ok) {
      const conflicts = runGit(worktreePath, ["diff", "--name-only", "--diff-filter=U"]);
      const conflictFiles = conflicts.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).sort();
      runGit(worktreePath, ["merge", "--abort"]);
      return {
        ok: false,
        conflictFiles,
        error: conflictFiles.length > 0
          ? `Merge conflict on ${conflictFiles.join(", ")}`
          : (res.stderr.trim() || `git merge failed for ${sha}`),
      };
    }
  }
  const head = runGit(worktreePath, ["rev-parse", "HEAD"]);
  return { ok: true, headSha: head.stdout.trim(), conflictFiles: [] };
}

export interface CommitStepResult {
  commitSha?: string;
  changedFiles: string[];
}

export function commitStepChanges(worktreePath: string, stepId: string, title: string): CommitStepResult {
  runGit(worktreePath, ["add", "-A"]);
  const staged = runGit(worktreePath, ["diff", "--cached", "--name-only"]);
  const changedFiles = staged.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).sort();
  if (changedFiles.length === 0) return { changedFiles: [] };
  const commit = runGit(worktreePath, ["commit", "-m", `omp-enhance(${stepId}): ${title}`]);
  if (!commit.ok) {
    throw new Error(`Failed to commit step "${stepId}" changes: ${commit.stderr.trim()}`);
  }
  const head = runGit(worktreePath, ["rev-parse", "HEAD"]);
  return { commitSha: head.stdout.trim(), changedFiles };
}

export interface CandidatePreview {
  changedFiles: string[];
  diffStat: string;
  diffPatch: string;
  truncated: boolean;
}

export function buildCandidatePreview(repoRoot: string, baseCommit: string, candidateCommit: string): CandidatePreview {
  const names = runGit(repoRoot, ["diff", "--name-only", baseCommit, candidateCommit]);
  const changedFiles = names.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).sort();
  const stat = runGit(repoRoot, ["diff", "--stat", baseCommit, candidateCommit]).stdout.trim();
  const rawPatch = runGit(repoRoot, ["diff", baseCommit, candidateCommit]).stdout;
  const truncated = rawPatch.length > MAX_DIFF_PREVIEW_CHARS;
  const diffPatch = truncated ? `${rawPatch.slice(0, MAX_DIFF_PREVIEW_CHARS)}\n… (diff truncated)` : rawPatch;
  return { changedFiles, diffStat: stat, diffPatch, truncated };
}

export interface ApplyResult {
  ok: boolean;
  appliedFiles: string[];
  error?: string;
}

export function applyCandidateToWorkspace(repoRoot: string, baseCommit: string, candidateCommit: string): ApplyResult {
  const names = runGit(repoRoot, ["diff", "--name-only", baseCommit, candidateCommit]);
  const appliedFiles = names.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).sort();
  if (appliedFiles.length === 0) return { ok: true, appliedFiles: [] };

  const dirty = runGit(repoRoot, ["status", "--porcelain"]);
  const dirtyPaths = new Set(
    dirty.stdout.split(/\r?\n/).map((l) => l.slice(3).trim()).filter(Boolean),
  );
  const overlapping = appliedFiles.filter((f) => dirtyPaths.has(f));
  if (overlapping.length > 0) {
    return {
      ok: false,
      appliedFiles: [],
      error: `当前工作区存在未提交改动并与候选结果重叠（${overlapping.join(", ")}），请先处理后再应用。`,
    };
  }

  const patch = runGit(repoRoot, ["diff", "--binary", baseCommit, candidateCommit]);
  if (!patch.ok) return { ok: false, appliedFiles: [], error: patch.stderr.trim() || "Failed to generate candidate patch." };
  const check = runGit(repoRoot, ["apply", "--check", "--whitespace=nowarn"], patch.stdout);
  if (!check.ok) {
    return {
      ok: false,
      appliedFiles: [],
      error: `候选改动无法干净应用到当前工作区（可能基线已漂移）：${check.stderr.trim()}`,
    };
  }
  const apply = runGit(repoRoot, ["apply", "--whitespace=nowarn"], patch.stdout);
  if (!apply.ok) {
    return { ok: false, appliedFiles: [], error: apply.stderr.trim() || "git apply failed." };
  }
  return { ok: true, appliedFiles };
}

export function removeStepWorktree(repoRoot: string, worktreePath?: string, branchName?: string): void {
  if (worktreePath && existsSync(worktreePath)) {
    runGit(repoRoot, ["worktree", "remove", "--force", worktreePath]);
    rmSync(worktreePath, { recursive: true, force: true });
  }
  if (branchName) runGit(repoRoot, ["branch", "-D", branchName]);
}

export function cleanupRunWorktrees(repoRoot: string, runId: string, branches: readonly string[]): void {
  const runDir = path.join(repoRoot, ".omp-enhance", "worktrees", runId);
  if (existsSync(runDir)) {
    try {
      const list = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repoRoot, encoding: "utf8" });
      for (const line of list.split(/\r?\n/)) {
        if (line.startsWith("worktree ")) {
          const wt = line.slice("worktree ".length).trim();
          if (wt.startsWith(runDir)) runGit(repoRoot, ["worktree", "remove", "--force", wt]);
        }
      }
    } catch {
      runGit(repoRoot, ["worktree", "prune"]);
    }
    rmSync(runDir, { recursive: true, force: true });
  }
  for (const branch of branches) {
    if (branch.startsWith(`omp-enhance/${runId}/`)) runGit(repoRoot, ["branch", "-D", branch]);
  }
  runGit(repoRoot, ["worktree", "prune"]);
}

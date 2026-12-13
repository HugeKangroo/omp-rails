import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || "omp-rails", GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || "omp-rails@local",
  GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || "omp-rails", GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || "omp-rails@local",
};

const MAX_DIFF_PREVIEW_CHARS = 12_000;

function runGit(cwd: string, args: readonly string[], input?: string): { ok: boolean; stdout: string; stderr: string; code: number } {
  const res = spawnSync("git", ["-c", "core.quotePath=false", ...args], { cwd, encoding: "utf8", input, maxBuffer: 16 * 1024 * 1024, env: GIT_ENV });
  return { ok: res.status === 0 && !res.error, stdout: res.stdout ?? "", stderr: res.stderr ?? (res.error?.message ?? ""), code: typeof res.status === "number" ? res.status : 1 };
}

function runGitBuffer(cwd: string, args: readonly string[], input?: Buffer): { ok: boolean; stdout: Buffer; stderr: string; code: number } {
  const res = spawnSync("git", ["-c", "core.quotePath=false", ...args], { cwd, input, maxBuffer: 32 * 1024 * 1024, env: GIT_ENV });
  return {
    ok: res.status === 0 && !res.error,
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? ""),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : (res.stderr ?? res.error?.message ?? ""),
    code: typeof res.status === "number" ? res.status : 1,
  };
}

export interface GitRepoInfo { isGit: boolean; root: string; headSha?: string; }

export function inspectGitRepo(cwd: string): GitRepoInfo {
  const top = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return { isGit: false, root: path.resolve(cwd) };
  const root = top.stdout.trim() || path.resolve(cwd);
  const head = runGit(root, ["rev-parse", "--verify", "HEAD"]);
  return { isGit: true, root, ...(head.ok ? { headSha: head.stdout.trim() } : {}) };
}

export function ensureWorktreeExcluded(repoRoot: string): void {
  const gitCommon = runGit(repoRoot, ["rev-parse", "--git-common-dir"]);
  if (!gitCommon.ok) return;
  const excludeFile = path.resolve(repoRoot, gitCommon.stdout.trim(), "info", "exclude");
  try {
    mkdirSync(path.dirname(excludeFile), { recursive: true });
    const existing = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : "";
    if (!existing.split(/\r?\n/).some((line) => line.trim() === ".omp-rails/")) {
      appendFileSync(excludeFile, `${existing.endsWith("\n") || !existing ? "" : "\n"}.omp-rails/\n`, "utf8");
    }
  } catch {
    return;
  }
}

export interface WorktreeHandle { worktreePath: string; branchName: string; baseCommit: string; }

export function createStepWorktree(input: { repoRoot: string; runId: string; stepId: string; baseCommit: string }): WorktreeHandle {
  ensureWorktreeExcluded(input.repoRoot);
  const safeStep = input.stepId.replace(/[^a-zA-Z0-9_-]/g, "-");
  const worktreePath = path.join(input.repoRoot, ".omp-rails", "worktrees", input.runId, safeStep);
  const branchName = `omp-rails/${input.runId}/${safeStep}`;
  mkdirSync(path.dirname(worktreePath), { recursive: true });

  if (existsSync(worktreePath)) {
    runGit(input.repoRoot, ["worktree", "remove", "--force", worktreePath]);
    rmSync(worktreePath, { recursive: true, force: true });
  }
  runGit(input.repoRoot, ["worktree", "prune"]);
  runGit(input.repoRoot, ["branch", "-D", branchName]);

  const add = runGit(input.repoRoot, ["worktree", "add", "-b", branchName, worktreePath, input.baseCommit]);
  if (!add.ok) {
    throw new Error(`Failed to create git worktree for step "${input.stepId}": ${add.stderr.trim()}`);
  }
  return { worktreePath, branchName, baseCommit: input.baseCommit };
}

export function createInternalWorktree(input: {
  repoRoot: string; runId: string; kind: "clean" | "verify" | "integrate"; tag?: string; baseCommit: string;
}): WorktreeHandle {
  ensureWorktreeExcluded(input.repoRoot);
  const safeTag = input.tag ? `-${input.tag.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 32)}` : "";
  const leaf = `${input.kind}${safeTag}-${randomUUID().slice(0, 8)}`;
  const worktreePath = path.join(input.repoRoot, ".omp-rails", "worktrees", input.runId, "_internal", leaf);
  const branchName = `omp-rails/${input.runId}/_internal/${leaf}`;
  if (existsSync(worktreePath)) {
    throw new Error(`Internal worktree path collision at "${worktreePath}"; refusing to overwrite existing directory.`);
  }
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  runGit(input.repoRoot, ["worktree", "prune"]);
  const add = runGit(input.repoRoot, ["worktree", "add", "-b", branchName, worktreePath, input.baseCommit]);
  if (!add.ok) {
    throw new Error(`Failed to create internal ${input.kind} worktree: ${add.stderr.trim()}`);
  }
  return { worktreePath, branchName, baseCommit: input.baseCommit };
}

export interface MergeResult { ok: boolean; headSha?: string; conflictFiles: string[]; error?: string; }

export function mergeCommitsIntoWorktree(
  worktreePath: string,
  commits: readonly string[],
  options: { keepConflicts?: boolean } = {},
): MergeResult {
  for (const sha of commits) {
    const res = runGit(worktreePath, ["-c", "commit.gpgsign=false", "merge", "--no-edit", "--no-ff", sha]);
    if (!res.ok) {
      const conflictFiles = listUnmergedConflictPaths(worktreePath);
      if (!options.keepConflicts || conflictFiles.length === 0) {
        runGit(worktreePath, ["merge", "--abort"]);
      }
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

export interface CommitStepResult { commitSha?: string; changedFiles: string[]; isMergeCommit?: boolean; }

function parseNullPaths(buf: Buffer): string[] {
  return buf.toString("utf8").split("\0").filter(Boolean).sort();
}

export function gitBlobExistsAtCommit(repoRoot: string, commitSha: string, relPath: string): boolean {
  if (!commitSha || !relPath) return false;
  return runGit(repoRoot, ["cat-file", "-e", `${commitSha}:${relPath}`]).ok;
}

export function readGitBlobAtCommit(repoRoot: string, commitSha: string, relPath: string): Buffer | null {
  if (!commitSha || !relPath) return null;
  const res = runGitBuffer(repoRoot, ["show", `${commitSha}:${relPath}`]);
  return res.ok ? res.stdout : null;
}

export function listUnmergedConflictPaths(worktreePath: string): string[] {
  const unmerged = runGitBuffer(worktreePath, ["diff", "-z", "--name-only", "--diff-filter=U"]);
  return unmerged.ok ? parseNullPaths(unmerged.stdout) : [];
}

export function commitStepChanges(
  worktreePath: string,
  stepId: string,
  title: string,
  baseCommit?: string,
): CommitStepResult {
  const add = runGit(worktreePath, ["add", "-A"]);
  if (!add.ok) {
    throw new Error(`Failed to stage step "${stepId}" changes: ${add.stderr.trim()}`);
  }
  const staged = runGitBuffer(worktreePath, ["diff", "--cached", "-z", "--name-only", "--no-renames"]);
  const stagedFiles = staged.ok ? parseNullPaths(staged.stdout) : [];
  const hasMergeHead = runGit(worktreePath, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).ok;
  if (stagedFiles.length > 0 || hasMergeHead) {
    const commit = runGit(worktreePath, ["-c", "commit.gpgsign=false", "commit", "--no-verify", "-m", `omp-rails(${stepId}): ${title}`]);
    if (!commit.ok) {
      throw new Error(`Failed to commit step "${stepId}" changes: ${commit.stderr.trim()}`);
    }
  }
  const headSha = runGit(worktreePath, ["rev-parse", "HEAD"]).stdout.trim();
  const isMergeCommit = Boolean(headSha) && runGit(worktreePath, ["rev-parse", "-q", "--verify", "HEAD^2"]).ok;
  if (baseCommit && headSha && headSha !== baseCommit) {
    return { commitSha: headSha, changedFiles: listChangedFilesBetween(worktreePath, baseCommit, headSha), ...(isMergeCommit ? { isMergeCommit: true } : {}) };
  }
  if (stagedFiles.length === 0 && !hasMergeHead && !isMergeCommit) return { changedFiles: [] };
  return { commitSha: headSha || undefined, changedFiles: stagedFiles, ...(isMergeCommit ? { isMergeCommit: true } : {}) };
}

const IGNORED_CACHE_PREFIXES = ["node_modules/", ".omp-rails/", ".cache/", "__pycache__/", ".pytest_cache/"];
const PROSE_EXT_RE = /\.(?:md|mdx|rst|txt|adoc)$/i;

function resolveConflictMarkerSize(worktreePath: string, rel: string): number {
  const res = runGit(worktreePath, ["check-attr", "conflict-marker-size", "--", rel]);
  const m = /conflict-marker-size:\s*(\d+)/.exec(res.stdout);
  const n = m ? Number(m[1]) : 7;
  return Number.isInteger(n) && n >= 2 && n <= 256 ? n : 7;
}

export function findUnresolvedConflictFiles(worktreePath: string, files: readonly string[], baseCommit?: string): string[] {
  const candidates = new Set<string>([...files, ...listUnmergedConflictPaths(worktreePath)]);
  if (runGit(worktreePath, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).ok) {
    for (const rel of listDirtyWorkspacePaths(worktreePath)) candidates.add(rel);
  }
  const unresolved: string[] = [];
  for (const rel of candidates) {
    const abs = path.join(worktreePath, rel);
    if (!existsSync(abs)) continue;
    try {
      const body = readFileSync(abs, "utf8");
      const w = resolveConflictMarkerSize(worktreePath, rel);
      const strictRe = new RegExp(`^(?:<{${w}}(?:\\s|$)|>{${w}}(?:\\s|$)|\\|{${w}}(?:\\s|$))`, "m");
      const sepRe = new RegExp(`^={${w}}$`, "m");
      const baseBlob = baseCommit ? readGitBlobAtCommit(worktreePath, baseCommit, rel)?.toString("utf8") : undefined;
      if (strictRe.test(body)) {
        if (!baseBlob || !strictRe.test(baseBlob) || body !== baseBlob) unresolved.push(rel);
        continue;
      }
      if (!PROSE_EXT_RE.test(rel) && sepRe.test(body) && (!baseBlob || !sepRe.test(baseBlob))) unresolved.push(rel);
    } catch (err) { void err; }
  }
  return unresolved.sort();
}

export function isWorktreeCleanAt(worktreePath: string, expectedHeadSha?: string): boolean {
  if (expectedHeadSha) {
    const head = runGit(worktreePath, ["rev-parse", "HEAD"]);
    if (!head.ok || head.stdout.trim() !== expectedHeadSha) return false;
  }
  const st = runGit(worktreePath, ["status", "--porcelain=v1", "-uall"]);
  return st.ok && st.stdout.trim() === "";
}

export function listIgnoredUntrackedFiles(worktreePath: string): string[] {
  const res = runGitBuffer(worktreePath, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard"]);
  if (!res.ok) return [];
  return parseNullPaths(res.stdout)
    .filter((f) => !IGNORED_CACHE_PREFIXES.some((p) => f === p.slice(0, -1) || f.startsWith(p)));
}

export function commitExists(repoRoot: string, sha: string): boolean {
  return Boolean(sha) && runGit(repoRoot, ["rev-parse", "-q", "--verify", `${sha}^{commit}`]).ok;
}

export function listChangedFilesBetween(cwd: string, baseCommit: string, headCommit: string): string[] {
  const names = runGitBuffer(cwd, ["diff", "-z", "--name-only", "--no-renames", baseCommit, headCommit]);
  if (!names.ok) return [];
  return parseNullPaths(names.stdout);
}

export interface CandidatePreview { changedFiles: string[]; diffStat: string; diffPatch: string; truncated: boolean; }

export function buildCandidatePreview(repoRoot: string, baseCommit: string, candidateCommit: string): CandidatePreview {
  const changedFiles = listChangedFilesBetween(repoRoot, baseCommit, candidateCommit);
  const stat = runGit(repoRoot, ["diff", "--stat", baseCommit, candidateCommit]).stdout.trim();
  const rawPatch = runGit(repoRoot, ["diff", baseCommit, candidateCommit]).stdout;
  const truncated = rawPatch.length > MAX_DIFF_PREVIEW_CHARS;
  const diffPatch = truncated ? `${rawPatch.slice(0, MAX_DIFF_PREVIEW_CHARS)}\n… (diff truncated)` : rawPatch;
  return { changedFiles, diffStat: stat, diffPatch, truncated };
}

function listDirtyWorkspacePaths(repoRoot: string): Set<string> {
  const dirty = runGitBuffer(repoRoot, ["status", "--porcelain=v1", "-z", "-uall"]);
  const paths = new Set<string>();
  if (!dirty.ok) return paths;
  const tokens = dirty.stdout.toString("utf8").split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]!;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const p1 = entry.slice(3);
    if (p1) paths.add(p1);
    if ((xy.includes("R") || xy.includes("C")) && i + 1 < tokens.length) {
      const p2 = tokens[++i]!;
      if (p2) paths.add(p2);
    }
  }
  return paths;
}

export interface PreparedApplyCandidate { ok: boolean; appliedFiles: string[]; patch?: Buffer; error?: string; }

export function prepareApplyCandidate(repoRoot: string, baseCommit: string, candidateCommit: string): PreparedApplyCandidate {
  const headRes = runGit(repoRoot, ["rev-parse", "HEAD"]);
  const currentHead = headRes.ok ? headRes.stdout.trim() : "";
  if (!currentHead || currentHead !== baseCommit) {
    return { ok: false, appliedFiles: [], error: `当前仓库基线已变更（任务基线 ${baseCommit.slice(0, 8)}，当前 HEAD ${currentHead ? currentHead.slice(0, 8) : "未知"}），候选改动仅在旧基线上校验过，已阻止直接写回。请基于最新代码重新验证或先放弃。` };
  }
  const appliedFiles = listChangedFilesBetween(repoRoot, baseCommit, candidateCommit);
  if (appliedFiles.length === 0) return { ok: true, appliedFiles: [], patch: Buffer.alloc(0) };
  const dirtyPaths = listDirtyWorkspacePaths(repoRoot);
  const overlapping = appliedFiles.filter((f) => dirtyPaths.has(f));
  if (overlapping.length > 0) {
    return { ok: false, appliedFiles: [], error: `当前工作区存在未提交改动并与候选结果重叠（${overlapping.join(", ")}），请先处理后再应用。` };
  }
  const patch = runGitBuffer(repoRoot, ["diff", "--binary", baseCommit, candidateCommit]);
  if (!patch.ok) return { ok: false, appliedFiles: [], error: patch.stderr.trim() || "Failed to generate candidate patch." };
  const check = runGitBuffer(repoRoot, ["apply", "--check", "--whitespace=nowarn"], patch.stdout);
  if (!check.ok) return { ok: false, appliedFiles: [], error: `候选改动无法干净应用到当前工作区（可能基线已漂移）：${check.stderr.trim()}` };
  return { ok: true, appliedFiles, patch: patch.stdout };
}

export function applyPreparedPatch(repoRoot: string, patch: Buffer): { ok: boolean; error?: string } {
  if (patch.length === 0) return { ok: true };
  const apply = runGitBuffer(repoRoot, ["apply", "--whitespace=nowarn"], patch);
  return apply.ok ? { ok: true } : { ok: false, error: apply.stderr.trim() || "git apply failed." };
}

export function removeStepWorktree(repoRoot: string, worktreePath?: string, branchName?: string): void {
  if (worktreePath && existsSync(worktreePath)) {
    runGit(repoRoot, ["worktree", "remove", "--force", worktreePath]);
    rmSync(worktreePath, { recursive: true, force: true });
  }
  if (branchName) runGit(repoRoot, ["branch", "-D", branchName]);
}

function safeRealpath(p: string): string { try { return realpathSync(p); } catch { return path.resolve(p); } }

export function cleanupRunWorktrees(repoRoot: string, runId: string, branches: readonly string[]): void {
  const runDir = path.resolve(repoRoot, ".omp-rails", "worktrees", runId), runDirReal = safeRealpath(runDir);
  if (existsSync(runDir)) {
    try {
      const list = execFileSync("git", ["-c", "core.quotePath=false", "worktree", "list", "--porcelain"], { cwd: repoRoot, encoding: "utf8" });
      for (const line of list.split(/\r?\n/)) {
        if (!line.startsWith("worktree ")) continue;
        const rawWt = line.slice("worktree ".length).trim(), wtReal = safeRealpath(rawWt);
        if (wtReal === runDirReal || wtReal.startsWith(runDirReal + path.sep)) runGit(repoRoot, ["worktree", "remove", "--force", rawWt]);
      }
    } catch (err) {
      void err;
    }
    rmSync(runDir, { recursive: true, force: true });
  }
  runGit(repoRoot, ["worktree", "prune"]);
  const allBranches = new Set<string>(branches);
  const listed = runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)", `refs/heads/omp-rails/${runId}/_internal/`]);
  if (listed.ok) {
    for (const line of listed.stdout.split(/\r?\n/)) {
      const b = line.trim();
      if (b) allBranches.add(b);
    }
  }
  for (const branch of allBranches) {
    if (branch.startsWith(`omp-rails/${runId}/`)) runGit(repoRoot, ["branch", "-D", branch]);
  }
}

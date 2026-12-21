import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { hasConflictMarkers, SAFE_RUN_ID_RE, safeRealpath, safeRemoveTree } from "../core/paths.ts";
import type { CandidatePreview } from "./cow-manifest.ts";
import { bridgeIgnoredEntries, pruneOrphanCacheDirs } from "./iso-clone.ts";

export type { CandidatePreview };

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || "omp-rails", GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || "omp-rails@local",
  GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || "omp-rails", GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || "omp-rails@local",
};

export function runGit(cwd: string, args: readonly string[]) {
  const res = runGitBuffer(cwd, args);
  return { ...res, stdout: res.stdout.toString("utf8") };
}

export function runGitBuffer(cwd: string, args: readonly string[], input?: Buffer): { ok: boolean; stdout: Buffer; stderr: string; code: number } {
  const res = spawnSync("git", ["-c", "core.quotePath=false", ...args], { cwd, input, maxBuffer: 32 * 1024 * 1024, env: GIT_ENV });
  return {
    ok: res.status === 0 && !res.error,
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? ""),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : (res.stderr ?? res.error?.message ?? ""),
    code: typeof res.status === "number" ? res.status : 1,
  };
}

interface GitRepoInfo { isGit: boolean; root: string; headSha?: string; gitBaseline?: string; }

export function inspectGitRepo(cwd: string, captureRef = false): GitRepoInfo {
  const top = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return { isGit: false, root: path.resolve(cwd) };
  const root = top.stdout.trim() || path.resolve(cwd);
  const head = runGit(root, ["rev-parse", "--verify", "HEAD"]);
  const headSha = head.ok ? head.stdout.trim() : undefined;
  if (!captureRef) return { isGit: true, root, headSha };
  const ref = runGit(root, ["symbolic-ref", "-q", "HEAD"]);
  if (!ref.ok && (ref.code !== 1 || !headSha)) throw new Error("无法核实当前 Git 分支，已阻止写回。");
  return { isGit: true, root, headSha, gitBaseline: `${ref.ok ? ref.stdout.trim() : "detached"}:${headSha ?? "unborn"}` };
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
  } catch (err) { void err; }
}

export interface WorktreeHandle { worktreePath: string; branchName: string; baseCommit: string; stageRoot?: string; }

export function listGitIgnoredRoots(repoRoot: string): string[] {
  const res = runGitBuffer(repoRoot, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]);
  return res.ok ? res.stdout.toString("utf8").split("\0").filter(Boolean) : [];
}

export function createStepWorktree(input: { repoRoot: string; runId: string; stepId: string; baseCommit: string; stripSecrets?: boolean }): WorktreeHandle {
  const safeStep = input.stepId.replace(/[^a-zA-Z0-9_-]/g, "-");
  const worktreePath = path.join(input.repoRoot, ".omp-rails", "worktrees", input.runId, safeStep);
  const branchName = `omp-rails/${input.runId}/${safeStep}`;
  if (existsSync(worktreePath)) { runGit(input.repoRoot, ["worktree", "remove", "--force", worktreePath]); safeRemoveTree(worktreePath); }
  runGit(input.repoRoot, ["branch", "-D", branchName]);
  ensureWorktreeExcluded(input.repoRoot);
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  runGit(input.repoRoot, ["worktree", "prune"]);
  const add = runGit(input.repoRoot, ["worktree", "add", "-b", branchName, worktreePath, input.baseCommit]);
  if (!add.ok) throw new Error(`Failed to create git worktree for step "${input.stepId}": ${add.stderr.trim()}`);
  bridgeIgnoredEntries(input.repoRoot, worktreePath, listGitIgnoredRoots(input.repoRoot), { stripSecrets: input.stripSecrets });
  return { worktreePath, branchName, baseCommit: input.baseCommit };
}

export interface MergeResult { ok: boolean; headSha?: string; conflictFiles: string[]; error?: string; }

export function mergeCommitsIntoWorktree(worktreePath: string, commits: readonly string[], options: { keepConflicts?: boolean } = {}): MergeResult {
  for (const sha of commits) {
    const res = runGit(worktreePath, ["-c", "commit.gpgsign=false", "merge", "--no-edit", "--no-ff", sha]);
    if (!res.ok) {
      const conflictFiles = listUnmergedConflictPaths(worktreePath);
      if (!options.keepConflicts || conflictFiles.length === 0) runGit(worktreePath, ["merge", "--abort"]);
      return { ok: false, conflictFiles, error: conflictFiles.length > 0 ? `Merge conflict on ${conflictFiles.join(", ")}` : (res.stderr.trim() || `git merge failed for ${sha}`) };
    }
  }
  return { ok: true, headSha: runGit(worktreePath, ["rev-parse", "HEAD"]).stdout.trim(), conflictFiles: [] };
}

export interface CommitStepResult { commitSha?: string; changedFiles: string[]; isMergeCommit?: boolean; }
function listGitPaths(cwd: string, command: "diff" | "ls-files" | "status", ...args: string[]): string[] {
  const result = runGitBuffer(cwd, [command, "-z", ...args]);
  if (!result.ok) throw new Error(`git ${command} 无法核验文件清单：${result.stderr.trim()}`);
  return result.stdout.toString("utf8").split("\0").filter(Boolean).sort();
}

export function readGitBlobAtCommit(repoOrGitDir: string, commitSha: string, relPath: string): Buffer | null {
  if (!commitSha || !relPath) return null;
  const res = runGitBuffer(repoOrGitDir, ["cat-file", "blob", `${commitSha}:${relPath}`]);
  return res.ok ? res.stdout : null;
}
export function gitPathAbsentAtCommit(repoOrGitDir: string, ref: string, rel: string): boolean {
  const tree = runGitBuffer(repoOrGitDir, ["--literal-pathspecs", "ls-tree", "-z", ref, "--", rel]);
  return tree.ok && tree.stdout.length === 0;
}

export const listUnmergedConflictPaths = (worktreePath: string): string[] =>
  listGitPaths(worktreePath, "diff", "--name-only", "--diff-filter=U");

export function commitStepChanges(worktreePath: string, stepId: string, title: string, baseCommit?: string): CommitStepResult {
  const add = runGit(worktreePath, ["add", "-A"]);
  if (!add.ok) throw new Error(`Failed to stage step "${stepId}" changes: ${add.stderr.trim()}`);
  const stagedFiles = listGitPaths(worktreePath, "diff", "--cached", "--name-only", "--no-renames");
  const hasMergeHead = runGit(worktreePath, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).ok;
  if (stagedFiles.length > 0 || hasMergeHead) {
    const commit = runGit(worktreePath, ["-c", "commit.gpgsign=false", "commit", "--no-verify", "-m", `omp-rails(${stepId}): ${title}`]);
    if (!commit.ok) throw new Error(`Failed to commit step "${stepId}" changes: ${commit.stderr.trim()}`);
  }
  const headSha = runGit(worktreePath, ["rev-parse", "HEAD"]).stdout.trim();
  const isMergeCommit = Boolean(headSha) && runGit(worktreePath, ["rev-parse", "-q", "--verify", "HEAD^2"]).ok;
  if (baseCommit && headSha && headSha !== baseCommit) {
    return { commitSha: headSha, changedFiles: listChangedFilesBetween(worktreePath, baseCommit, headSha), ...(isMergeCommit ? { isMergeCommit: true } : {}) };
  }
  if (stagedFiles.length === 0 && !hasMergeHead && !isMergeCommit) return { changedFiles: [] };
  return { commitSha: headSha || undefined, changedFiles: stagedFiles, ...(isMergeCommit ? { isMergeCommit: true } : {}) };
}

function resolveConflictMarkerSize(worktreePath: string, rel: string): number {
  const m = /conflict-marker-size:\s*(\d+)/.exec(runGit(worktreePath, ["check-attr", "conflict-marker-size", "--", rel]).stdout);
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
      const baseBlob = baseCommit ? readGitBlobAtCommit(worktreePath, baseCommit, rel)?.toString("utf8") : undefined;
      if (hasConflictMarkers(rel, body, baseBlob, resolveConflictMarkerSize(worktreePath, rel))) unresolved.push(rel);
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

const IGNORED_CACHE_PREFIXES = ["node_modules/", ".omp-rails/", ".cache/", "__pycache__/", ".pytest_cache/"];

export function listIgnoredUntrackedFiles(worktreePath: string): string[] {
  return listGitPaths(worktreePath, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory")
    .filter((f) => !IGNORED_CACHE_PREFIXES.some((p) => f === p || f === p.slice(0, -1) || f.startsWith(p)));
}

export function commitExists(repoOrGitDir: string, sha: string): boolean {
  return Boolean(sha) && runGit(repoOrGitDir, ["rev-parse", "-q", "--verify", `${sha}^{commit}`]).ok;
}

export const listChangedFilesBetween = (repoOrGitDir: string, baseCommit: string, headCommit: string): string[] =>
  listGitPaths(repoOrGitDir, "diff", "--name-only", "--no-renames", baseCommit, headCommit);

export function buildCandidatePreview(repoOrGitDir: string, baseCommit: string, candidateCommit: string, inputEdits?: readonly string[]): CandidatePreview {
  const changedFiles = listChangedFilesBetween(repoOrGitDir, baseCommit, candidateCommit);
  const editSet = new Set(inputEdits ?? []);
  const overlapped = changedFiles.filter((file) => editSet.has(file));
  const rawStat = runGit(repoOrGitDir, ["diff", "--stat", baseCommit, candidateCommit]).stdout.trim();
  const stat = overlapped.length ? [`叠加到未提交的文件，需确认：${overlapped.join(", ")}`, rawStat].filter(Boolean).join("\n") : rawStat;
  const patchRes = runGit(repoOrGitDir, ["diff", baseCommit, candidateCommit]);
  return { changedFiles, ...(overlapped.length ? { inputEdits: overlapped } : {}), diffStat: stat, diffPatch: patchRes.stdout, truncated: !patchRes.ok };
}

export function listDirtyWorkspacePaths(repoRoot: string, trackedOnly = false): Set<string> {
  const entries = listGitPaths(repoRoot, "status", "--porcelain=v1", "--no-renames", trackedOnly ? "-uno" : "-uall", "--", ".");
  return new Set(entries.map(entry => entry.slice(3)));
}

export function pendingGitInputs(target: string, canUseWorktree: boolean, scopeRel?: string) {
  const tracked = listDirtyWorkspacePaths(target, true);
  const others = listGitPaths(target, "ls-files", "--others", "--exclude-standard");
  if (canUseWorktree && !tracked.size && !others.length) return;
  const prefix = scopeRel ? scopeRel + "/" : "";
  const edits = [...tracked].filter(file => file.startsWith(prefix)).map(file => file.slice(prefix.length));
  const gitFiles = [...listGitPaths(target, "ls-files", "--cached"), ...others];
  return { gitFiles, edits: [...edits, ...others] };
}

export interface PreparedApplyCandidate { ok: boolean; appliedFiles: string[]; patch?: Buffer; error?: string; }

export function prepareApplyCandidate(
  repoRoot: string, baseCommit: string, candidateCommit: string,
  options?: { gitStoreDir?: string; hostBaseCommit?: string; driftedFiles?: readonly string[] },
): PreparedApplyCandidate {
  const store = options?.gitStoreDir ?? repoRoot;
  const hasDirtyBase = Boolean(options?.gitStoreDir && !options.hostBaseCommit);
  if (!hasDirtyBase) {
    const headRes = runGit(repoRoot, ["rev-parse", "HEAD"]);
    const currentHead = headRes.ok ? headRes.stdout.trim() : "";
    const expectedHead = options?.hostBaseCommit ?? baseCommit;
    if (!currentHead || currentHead !== expectedHead) {
      return { ok: false, appliedFiles: [], error: `当前仓库基线已变更（任务基线 ${expectedHead.slice(0, 8)}，当前 HEAD ${currentHead ? currentHead.slice(0, 8) : "未知"}），候选改动仅在旧基线上校验过，已阻止直接写回。请基于最新代码重新验证或先放弃。` };
    }
  }
  const appliedFiles = listChangedFilesBetween(store, baseCommit, candidateCommit);
  if (appliedFiles.length === 0) return { ok: true, appliedFiles: [], patch: Buffer.alloc(0) };
  if (options?.driftedFiles?.length) {
    return { ok: false, appliedFiles: [], error: `任务输入或原件已变化（${options.driftedFiles.join(", ")}），已阻止直接写回。请核对或基于最新文件重跑。` };
  }
  if (!hasDirtyBase) {
    const dirtyPaths = listDirtyWorkspacePaths(repoRoot);
    const overlapping = appliedFiles.filter((f) => dirtyPaths.has(f));
    if (overlapping.length > 0) {
      return { ok: false, appliedFiles: [], error: `当前工作区存在未提交改动并与候选结果重叠（${overlapping.join(", ")}），请先处理后再应用。` };
    }
  }
  const patch = runGitBuffer(store, ["diff", "--binary", baseCommit, candidateCommit]);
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
  const wtRoot = safeRealpath(path.resolve(repoRoot, ".omp-rails", "worktrees"));
  if (worktreePath && existsSync(worktreePath) && safeRealpath(worktreePath).startsWith(wtRoot + path.sep)) {
    runGit(repoRoot, ["worktree", "remove", "--force", worktreePath]);
    safeRemoveTree(worktreePath);
  }
  if (branchName && branchName.startsWith("omp-rails/")) runGit(repoRoot, ["branch", "-D", branchName]);
}

function listRegisteredWorktrees(repoRoot: string): Array<{ rawPath: string; realPath: string; branch?: string }> {
  const list = runGit(repoRoot, ["worktree", "list", "--porcelain"]);
  if (!list.ok) return [];
  const entries: Array<{ rawPath: string; realPath: string; branch?: string }> = [];
  for (const line of list.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      const rawPath = line.slice("worktree ".length).trim();
      entries.push({ rawPath, realPath: safeRealpath(rawPath) });
    } else if (entries.length && line.startsWith("branch refs/heads/")) {
      entries[entries.length - 1]!.branch = line.slice("branch refs/heads/".length).trim();
    }
  }
  return entries;
}

export function cleanupRunWorktrees(repoRoot: string, runId: string, branches: readonly string[]): void {
  const runDir = path.resolve(repoRoot, ".omp-rails", "worktrees", runId), runDirReal = safeRealpath(runDir);
  if (existsSync(runDir)) {
    for (const wt of listRegisteredWorktrees(repoRoot)) {
      if (wt.realPath === runDirReal || wt.realPath.startsWith(runDirReal + path.sep)) runGit(repoRoot, ["worktree", "remove", "--force", wt.rawPath]);
    }
    safeRemoveTree(runDir);
  }
  runGit(repoRoot, ["worktree", "prune"]);
  const allBranches = new Set<string>(branches);
  const listed = runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)", `refs/heads/omp-rails/${runId}/_internal/`]);
  if (listed.ok) for (const line of listed.stdout.split(/\r?\n/)) if (line.trim()) allBranches.add(line.trim());
  for (const branch of allBranches) if (branch.startsWith(`omp-rails/${runId}/`)) runGit(repoRoot, ["branch", "-D", branch]);
}

export function pruneOrphanWorktrees(repoRoot: string, keepRunIds: ReadonlySet<string>): number {
  const orphanBranches = new Map<string, string[]>();
  const wtRoot = path.resolve(repoRoot, ".omp-rails", "worktrees"), wtRootReal = safeRealpath(wtRoot);
  if (existsSync(wtRoot)) {
    try { for (const name of readdirSync(wtRoot)) if (SAFE_RUN_ID_RE.test(name) && !keepRunIds.has(name)) orphanBranches.set(name, []); }
    catch (err) { void err; }
  }
  for (const wt of listRegisteredWorktrees(repoRoot)) {
    const rel = wt.realPath.startsWith(wtRootReal + path.sep) ? wt.realPath.slice(wtRootReal.length + 1).split(path.sep)[0] : undefined;
    if (!rel || !SAFE_RUN_ID_RE.test(rel) || keepRunIds.has(rel)) continue;
    if (!orphanBranches.has(rel)) orphanBranches.set(rel, []);
    if (wt.branch) orphanBranches.get(rel)!.push(wt.branch);
  }
  for (const [id, branches] of orphanBranches) cleanupRunWorktrees(repoRoot, id, branches);
  if (orphanBranches.size > 0) runGit(repoRoot, ["worktree", "prune"]);
  return orphanBranches.size + pruneOrphanCacheDirs(repoRoot, keepRunIds);
}

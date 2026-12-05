import { captureConflict, verifyResolution } from "./merge-checkout.ts";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { WorktreeManagerLike } from "./executor.ts";
import { applyCheckedPatch, git, inspectCommitDiff, mismatchedPaths, resolveGitLayout, runGit, withBinaryPatch } from "./git-delivery.ts";

export function isGitRepo(cwd: string): boolean { const res = runGit(cwd, ["rev-parse", "--is-inside-work-tree"]); return res.ok && res.stdout === "true"; }
export function hasGitHead(cwd: string): boolean { return isGitRepo(cwd) && runGit(cwd, ["rev-parse", "--verify", "HEAD"]).ok; }
const safeToken = (s: string): string => s.replace(/[^a-zA-Z0-9._-]/g, "_");
const worktreeRoot = (gitRoot: string, flowId: string): string => path.join(gitRoot, ".omp-enhance", "worktrees", safeToken(flowId));
const flowRefPrefix = (flowId: string): string => `refs/omp-enhance/${safeToken(flowId)}`;
const undoRefPrefix = (flowId: string): string => `refs/omp-enhance-undo/${safeToken(flowId)}`;

function isolatedParent(cwd: string, flowId: string, checkout: string): string {
  const project = resolveGitLayout(cwd).gitRoot;
  const parent = resolveGitLayout(checkout).gitRoot;
  const root = worktreeRoot(project, flowId);
  const detached = runGit(parent, ["symbolic-ref", "-q", "HEAD"]);
  const common = (dir: string) => git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
  if (parent === project || path.dirname(parent) !== root || detached.status !== 1 || common(parent) !== common(project)) {
    throw new Error("Swarm continuation requires a detached checkout owned by this Flow.");
  }
  return parent;
}

function recordFlowUndoSnapshot(gitRoot: string, flowId: string, beforeSha: string, afterSha: string): void {
  const prefix = undoRefPrefix(flowId);
  const recorded = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "update-ref", "--stdin"], {
    cwd: gitRoot, encoding: "utf8", timeout: 30_000,
    input: `update ${prefix}/before ${beforeSha}\nupdate ${prefix}/after ${afterSha}\n`,
  });
  if (recorded.status !== 0) throw recorded.error ?? new Error(recorded.stderr);
  const allRefs = runGit(gitRoot, ["for-each-ref", "--sort=-creatordate", "--format=%(refname)", "refs/omp-enhance-undo/"]);
  if (!allRefs.ok || !allRefs.stdout) return;
  const seenFlows = new Set<string>();
  for (const ref of allRefs.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
    const parts = ref.split("/");
    const fTok = parts[2];
    if (!fTok) continue;
    seenFlows.add(fTok);
    if (seenFlows.size > 20) runGit(gitRoot, ["update-ref", "-d", ref]);
  }
}

function resolveUndoFlowToken(gitRoot: string, requestedFlowId?: string): string | null {
  if (requestedFlowId?.trim()) {
    const tok = safeToken(requestedFlowId.trim());
    return runGit(gitRoot, ["rev-parse", "--verify", `refs/omp-enhance-undo/${tok}/after`]).ok ? tok : null;
  }
  const latest = runGit(gitRoot, ["for-each-ref", "--sort=-creatordate", "--format=%(refname)", "refs/omp-enhance-undo/"]);
  if (!latest.ok || !latest.stdout) return null;
  for (const ref of latest.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
    const parts = ref.split("/");
    if (parts[2] && parts[3] === "after") return parts[2];
  }
  return null;
}

export function inspectFlowDiff(cwd: string, flowId?: string): { ok: boolean; flowId?: string; stat?: string; diff?: string; error?: string } {
  if (!isGitRepo(cwd)) return { ok: false, error: `目录 ${cwd} 不是 Git 仓库，无法查看 Git Diff。` };
  const { gitRoot } = resolveGitLayout(cwd);
  const tok = resolveUndoFlowToken(gitRoot, flowId);
  if (!tok) return { ok: false, error: flowId ? `未找到 Flow "${flowId}" 的已落地变更快照。` : "当前项目暂无可查看的最近 Flow 变更快照。" };
  const before = runGit(gitRoot, ["rev-parse", "--verify", `refs/omp-enhance-undo/${tok}/before`]).stdout;
  const after = runGit(gitRoot, ["rev-parse", "--verify", `refs/omp-enhance-undo/${tok}/after`]).stdout;
  if (!before || !after) return { ok: false, error: `Flow "${tok}" 的快照引用不完整。` };
  const stat = runGit(gitRoot, ["diff", "--no-renames", "--stat", before, after]).stdout;
  const diff = runGit(gitRoot, ["diff", "--no-renames", before, after]).stdout;
  return { ok: true, flowId: tok, stat, diff: diff.length > 12_000 ? `${diff.slice(0, 12_000)}\n... (已截断)` : diff };
}

export function undoFlowChanges(cwd: string, flowId?: string): { ok: boolean; flowId?: string; restoredFiles?: string[]; error?: string } {
  if (!isGitRepo(cwd)) return { ok: false, error: `目录 ${cwd} 不是 Git 仓库，不支持 /flow undo。` };
  const { gitRoot } = resolveGitLayout(cwd);
  const tok = resolveUndoFlowToken(gitRoot, flowId);
  if (!tok) return { ok: false, error: flowId ? `未找到 Flow "${flowId}" 的可撤回快照（或已撤回）。` : "当前项目暂无可撤回的 Flow 落地记录。" };
  const beforeRef = `refs/omp-enhance-undo/${tok}/before`, afterRef = `refs/omp-enhance-undo/${tok}/after`;
  const before = runGit(gitRoot, ["rev-parse", "--verify", beforeRef]).stdout;
  const after = runGit(gitRoot, ["rev-parse", "--verify", afterRef]).stdout;
  if (!before || !after) return { ok: false, error: `Flow "${tok}" 的撤回快照不完整。` };
  const touched = git(gitRoot, ["diff", "--no-renames", "--name-only", "-z", before, after]).split("\0").filter(Boolean);
  try {
    const changes = inspectCommitDiff({ cwd: gitRoot, baseRef: before, commitSha: after });
    if (mismatchedPaths(gitRoot, changes, "after").length) throw new Error("工作区已偏离原交付版本");
    withBinaryPatch(gitRoot, after, before, (file) => {
      if (!file) return;
      git(gitRoot, ["apply", "--check", "--whitespace=nowarn", file]);
      git(gitRoot, ["apply", "--whitespace=nowarn", file]);
      if (mismatchedPaths(gitRoot, changes, "before").length) throw new Error("已执行反向补丁，但结果与原始版本不符，请保留快照核查");
    });
  } catch (error) {
    return { ok: false, flowId: tok, error: `主工作区文件在 Flow "${tok}" 落地后已被进一步修改或撤回失败: ${String(error)}` };
  }
  runGit(gitRoot, ["update-ref", "-d", beforeRef]);
  runGit(gitRoot, ["update-ref", "-d", afterRef]);
  return { ok: true, flowId: tok, restoredFiles: touched };
}
const isEnhanceInternalPath = (rel: string): boolean => rel === ".omp-enhance" || rel.startsWith(".omp-enhance/") || rel.includes("/.omp-enhance/");

function stageAllExcludingEnhance(gitRoot: string, extraEnv?: Record<string, string>): { ok: boolean; stderr: string } {
  return runGit(gitRoot, ["add", "-A", "--", ".", ":(exclude,glob)**/.omp-enhance/**"], extraEnv);
}

function publishPreview(gitRoot: string, flowId: string, commitSha: string): { ok: true; branch: string } | { ok: false; error: string } {
  const slug = flowId.replace(/[^a-zA-Z0-9._-]/g, "-");
  const candidates = [`omp-enhance/${slug}`, `omp-enhance-${slug}`];
  let lastErr = "";
  for (const branch of [...new Set(candidates)]) {
    // Never force-move a user's branch. Reuse an identical tip or create a fresh branch.
    const res = runGit(gitRoot, ["branch", branch, commitSha]);
    const verified = runGit(gitRoot, ["rev-parse", "--verify", `refs/heads/${branch}`]);
    if (verified.ok && verified.stdout === commitSha) return { ok: true, branch };
    lastErr = res.stderr || `git branch "${branch}" verification failed`;
  }
  return { ok: false, error: `Failed to create preview branch for ${flowId}: ${lastErr}` };
}
function captureOrGetBaseRef(gitRoot: string, flowId: string): string {
  const baseRef = `${flowRefPrefix(flowId)}/base`, baseIndexRef = `${flowRefPrefix(flowId)}/base-index`;
  const existing = runGit(gitRoot, ["rev-parse", "--verify", baseRef]);
  if (existing.ok && existing.stdout) return existing.stdout;
  const head = runGit(gitRoot, ["rev-parse", "HEAD"]);
  if (!head.ok || !head.stdout) throw new Error(`Git repository at ${gitRoot} has no HEAD commit (make an initial commit before using worktrees).`);
  const headSha = head.stdout, idxTree = runGit(gitRoot, ["write-tree"]);
  if (!idxTree.ok) throw new Error(idxTree.stderr);
  git(gitRoot, ["update-ref", baseIndexRef, idxTree.stdout]);
  const status = runGit(gitRoot, ["status", "--porcelain"]);
  if (!status.ok) throw new Error(status.stderr);
  if (!status.stdout) { git(gitRoot, ["update-ref", baseRef, headSha]); return headSha; }
  const root = worktreeRoot(gitRoot, flowId); mkdirSync(root, { recursive: true });
  const tmpIndex = path.join(root, `.tmp-index-${process.pid}-${Date.now().toString(36)}`), env = { GIT_INDEX_FILE: tmpIndex };
  try {
    const rt = runGit(gitRoot, ["read-tree", headSha], env); if (!rt.ok) throw new Error(`git read-tree failed: ${rt.stderr}`);
    const staged = stageAllExcludingEnhance(gitRoot, env); if (!staged.ok) throw new Error(`git snapshot stage failed: ${staged.stderr}`);
    const wt = runGit(gitRoot, ["write-tree"], env); if (!wt.ok || !wt.stdout) throw new Error(`git write-tree failed: ${wt.stderr}`);
    const ct = runGit(gitRoot, ["commit-tree", wt.stdout, "-p", headSha, "-m", `omp-enhance base snapshot (${flowId})`], { GIT_AUTHOR_NAME: "omp-enhance", GIT_AUTHOR_EMAIL: "omp-enhance@local", GIT_COMMITTER_NAME: "omp-enhance", GIT_COMMITTER_EMAIL: "omp-enhance@local" });
    if (!ct.ok || !ct.stdout) throw new Error(`git commit-tree failed: ${ct.stderr}`);
    git(gitRoot, ["update-ref", baseRef, ct.stdout]);
    return ct.stdout;
  } finally { try { rmSync(tmpIndex, { force: true }); } catch {} }
}
function removeWorktreeSafe(gitRoot: string, wtPath: string): void {
  if (!existsSync(wtPath)) return;
  runGit(gitRoot, ["worktree", "remove", "--force", wtPath]);
  try { rmSync(wtPath, { recursive: true, force: true }); } catch {}
}

export function createGitWorktreeManager(): WorktreeManagerLike {
  const mergeLocks = new Map<string, Promise<void>>();
  const prepareLocks = new Map<string, Promise<void>>();
  const withKeyLock = async <T>(locks: Map<string, Promise<void>>, key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => { release = r; }), tail = prev.then(() => next);
    locks.set(key, tail); await prev;
    try { return await fn(); } finally { release(); if (locks.get(key) === tail) locks.delete(key); }
  };
  const withRepoMergeLock = <T>(repoKey: string, fn: () => Promise<T>): Promise<T> => withKeyLock(mergeLocks, repoKey, fn);
  return {
    isGitRepo,
    hasGitHead,
    async prepareFlowSandbox({ cwd, flowId }) {
      const { gitRoot, relSubdir } = resolveGitLayout(cwd);
      const wtPath = path.join(worktreeRoot(gitRoot, flowId), "_flow");
      const baseExisting = runGit(gitRoot, ["rev-parse", "--verify", `${flowRefPrefix(flowId)}/base`]);
      if (existsSync(wtPath) && baseExisting.ok && baseExisting.stdout) {
        const scopedPath = relSubdir ? path.join(wtPath, relSubdir) : wtPath;
        if (relSubdir && !existsSync(scopedPath)) mkdirSync(scopedPath, { recursive: true });
        return { sandboxCwd: scopedPath, baseRef: baseExisting.stdout };
      }
      const { worktreePath, baseRef } = await this.prepareNodeWorktree({ cwd, flowId, nodeId: "_flow" });
      return { sandboxCwd: worktreePath, baseRef };
    },
    listSandboxChanges({ sandboxCwd, baseRef }) {
      const { gitRoot, relSubdir } = resolveGitLayout(sandboxCwd);
      const changed = new Set<string>();
      const addPath = (name: string) => {
        if (name && !isEnhanceInternalPath(name)) changed.add(path.relative(relSubdir || ".", name));
      };
      const diff = git(gitRoot, ["diff", "--no-renames", "--name-status", "-z", baseRef, "--"]).split("\0");
      for (let i = 1; i < diff.length; i += 2) addPath(diff[i]!);
      for (const name of git(gitRoot, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0")) addPath(name);
      return [...changed].sort();
    },
    async prepareNodeWorktree({ cwd, flowId, nodeId, baseCommitSha, resumePath }) {
      const { gitRoot, relSubdir } = resolveGitLayout(cwd);
      const lockKey = `${gitRoot}::${safeToken(flowId)}::${safeToken(nodeId)}`;
      return await withKeyLock(prepareLocks, lockKey, async () => {
        if (resumePath) {
          isolatedParent(cwd, flowId, resumePath);
          const baseRef = git(gitRoot, ["rev-parse", "--verify", `${flowRefPrefix(flowId)}/base`]).trim();
          return { worktreePath: resumePath, baseRef };
        }
        // Read-only migration support for a pre-Wave-1 checkpoint that already landed a wave.
        const legacy = runGit(gitRoot, ["rev-parse", "--verify", `${flowRefPrefix(flowId)}/landed`]);
        const baseRef = baseCommitSha ?? (legacy.ok ? legacy.stdout : captureOrGetBaseRef(gitRoot, flowId));
        const root = worktreeRoot(gitRoot, flowId); mkdirSync(root, { recursive: true });
        // Resume uses the path persisted on the node. A new allocation must
        // never adopt an invalidated checkout, even when HEAD still matches.
        const name = safeToken(nodeId);
        const token = existsSync(path.join(root, name)) ? `${name}-${randomUUID()}` : name;
        const wtPath = path.join(root, token);
        git(gitRoot, ["update-ref", `refs/omp-enhance-bases/${safeToken(flowId)}/${token}`, baseRef]);
        runGit(gitRoot, ["worktree", "prune"]);
        const added = runGit(gitRoot, ["worktree", "add", "--detach", wtPath, baseRef]);
        if (!added.ok) throw new Error(`git worktree add failed for "${nodeId}": ${added.stderr}`);
        const scopedPath = relSubdir ? path.join(wtPath, relSubdir) : wtPath;
        if (relSubdir && !existsSync(scopedPath)) mkdirSync(scopedPath, { recursive: true });
        return { worktreePath: scopedPath, baseRef };
      });
    },
    verifyConflictCheckout(cwd, flowId, conflict) {
      const root = isolatedParent(cwd, flowId, conflict.worktreePath);
      const { relSubdir } = resolveGitLayout(cwd);
      if (path.resolve(root, relSubdir) !== path.resolve(conflict.worktreePath)
          || git(root, ["rev-parse", "HEAD"]).trim() !== conflict.head
          || git(root, ["rev-parse", "MERGE_HEAD"]).trim() !== conflict.other) {
        throw new Error("Conflict checkout changed before dispatch.");
      }
    },
    async prepareCandidateCommit({ worktreePath, flowId, nodeId, summary, resolution }) {
      const { gitRoot, relSubdir } = resolveGitLayout(worktreePath);
      const staged = stageAllExcludingEnhance(gitRoot);
      if (!staged.ok) throw new Error(`git stage failed in worktree "${nodeId}": ${staged.stderr}`);
      if (resolution) verifyResolution(gitRoot, relSubdir, resolution);
      const diff = runGit(gitRoot, ["diff", "--no-renames", "--cached", "--quiet"]);
      if ((diff.status === 1 && !diff.stderr) || (resolution && diff.ok)) {
        git(gitRoot, [
          "-c", "user.name=omp-enhance", "-c", "user.email=omp-enhance@local",
          "commit", "--no-verify", "--no-gpg-sign", "-m", `[${nodeId}] ${summary.slice(0, 120)}`,
        ]);
      } else if (!diff.ok) throw new Error(diff.stderr || "Could not inspect staged candidate");
      const candidateCommitSha = git(gitRoot, ["rev-parse", "--verify", "HEAD"]).trim();
      const commitRef = `${flowRefPrefix(flowId)}/nodes/${safeToken(nodeId)}-${candidateCommitSha}`;
      git(gitRoot, ["update-ref", commitRef, candidateCommitSha]);
      return { candidateCommitSha, commitRef };
    },
    async commitNodeWorktree(input) {
      const { gitRoot } = resolveGitLayout(input.worktreePath);
      const baseName = `refs/omp-enhance-bases/${safeToken(input.flowId)}/${path.basename(gitRoot)}`;
      const base = input.baseRef ?? git(gitRoot, ["rev-parse", "--verify", baseName]).trim();
      const candidate = await this.prepareCandidateCommit(input);
      return candidate.candidateCommitSha === base ? null : candidate.commitRef;
    },
    inspectCommitDiff,
    publishPreview({ cwd, flowId, commitSha }) {
      return publishPreview(resolveGitLayout(cwd).gitRoot, flowId, commitSha);
    },
    applyVerifiedCommitToMain({ cwd, flowId, landingBaseRef, commitSha, checkUnchanged }) {
      try {
        const { gitRoot } = resolveGitLayout(cwd);
        return applyCheckedPatch({
          cwd, baseRef: landingBaseRef, commitSha, checkUnchanged, baseIndexRef: `${flowRefPrefix(flowId)}/base-index`,
          onApplied: () => recordFlowUndoSnapshot(gitRoot, flowId, landingBaseRef, commitSha),
        });
      } catch (error) {
        return { ok: false, mainWorkspaceModified: false, error: String(error) };
      }
    },
    async snapshotParkedParent({ cwd, flowId, worktreePath }) {
      isolatedParent(cwd, flowId, worktreePath);
      const parent = await this.prepareCandidateCommit({ worktreePath, flowId, nodeId: "_parked", summary: "Swarm fork base" });
      return parent.candidateCommitSha;
    },
    advanceParkedParent({ cwd, flowId, worktreePath, commitSha }) {
      const parent = isolatedParent(cwd, flowId, worktreePath);
      git(parent, ["merge", "--ff-only", "--no-overwrite-ignore", "--no-autostash", commitSha]);
      if (git(parent, ["rev-parse", "HEAD"]).trim() !== commitSha) throw new Error("Swarm parent advanced concurrently");
    },
    async prepareMergeCandidate({ cwd, flowId, nodeId, sourceRefs, baseCommitSha, retainConflict }) {
      const entries = Object.entries(sourceRefs).filter(([, ref]) => Boolean(ref));
      const { gitRoot, relSubdir } = resolveGitLayout(cwd);
      return await withRepoMergeLock(gitRoot, async () => {
        const baseRef = captureOrGetBaseRef(gitRoot, flowId), mergeCheckoutRef = baseCommitSha ?? baseRef;
        const root = worktreeRoot(gitRoot, flowId); mkdirSync(root, { recursive: true });
        let retained = false;
        const mergeWt = path.join(root, `_merge-${safeToken(nodeId)}-${randomUUID()}`);
        runGit(gitRoot, ["worktree", "prune"]);
        const addWt = runGit(gitRoot, ["worktree", "add", "--detach", mergeWt, mergeCheckoutRef]);
        if (!addWt.ok) return { ok: false, summary: `Failed to create merge worktree: ${addWt.stderr}` };
        try {
          for (const [srcNode, ref] of entries) {
            const m = runGit(mergeWt, ["-c", "user.name=omp-enhance", "-c", "user.email=omp-enhance@local", "merge", "--no-verify", "--no-gpg-sign", "--no-ff", "--no-edit", ref]);
            if (!m.ok) {
              const { conflicts, checkout } = captureConflict(mergeWt, relSubdir);
              retained = Boolean(retainConflict && checkout);
              return {
                ok: false, conflicts, ...(retained ? { checkout } : {}),
                summary: `Merge conflict while integrating "${srcNode}" (${conflicts.join(", ") || m.stderr || "conflict"}).`,
              };
            }
          }
          const candidateCommitSha = git(mergeWt, ["rev-parse", "--verify", "HEAD"]).trim();
          const commitRef = `${flowRefPrefix(flowId)}/candidates/${safeToken(nodeId)}`;
          git(gitRoot, ["update-ref", commitRef, candidateCommitSha]);
          return { ok: true, baseRef, commitRef, candidateCommitSha, summary: `Prepared candidate ${candidateCommitSha} (not landed).` };
        } finally { if (!retained) removeWorktreeSafe(gitRoot, mergeWt); }
      });
    },
    async withCommitWorktree<T>({ cwd, flowId, nodeId, commitRef }: { cwd: string; flowId: string; nodeId: string; commitRef: string }, fn: (ctx: { worktreePath: string; commitSha: string }) => Promise<T>): Promise<T> {
      const { gitRoot, relSubdir } = resolveGitLayout(cwd), rev = runGit(gitRoot, ["rev-parse", "--verify", commitRef]);
      if (!rev.ok || !rev.stdout) throw new Error(`Cannot resolve commit ref "${commitRef}" for node "${nodeId}": ${rev.stderr}`);
      const commitSha = rev.stdout, root = worktreeRoot(gitRoot, flowId); mkdirSync(root, { recursive: true });
      const wtPath = path.join(root, `_eval-${safeToken(nodeId)}-${Date.now().toString(36)}`);
      if (existsSync(wtPath)) removeWorktreeSafe(gitRoot, wtPath);
      runGit(gitRoot, ["worktree", "prune"]);
      const added = runGit(gitRoot, ["worktree", "add", "--detach", wtPath, commitSha]);
      if (!added.ok) throw new Error(`git worktree add failed for "${nodeId}" at "${commitRef}": ${added.stderr}`);
      try { return await fn({ worktreePath: relSubdir ? path.join(wtPath, relSubdir) : wtPath, commitSha }); } finally { removeWorktreeSafe(gitRoot, wtPath); }
    },
    async cleanupFlowWorktrees(cwd, flowId) {
      if (!isGitRepo(cwd)) return;
      const { gitRoot } = resolveGitLayout(cwd), root = worktreeRoot(gitRoot, flowId), list = runGit(gitRoot, ["worktree", "list", "--porcelain"]);
      if (list.ok && list.stdout) {
        const resolvedRoot = path.resolve(root);
        for (const line of list.stdout.split("\n")) {
          if (!line.startsWith("worktree ")) continue;
          const wtPath = path.resolve(line.slice("worktree ".length).trim());
          if (wtPath === resolvedRoot || wtPath.startsWith(`${resolvedRoot}${path.sep}`)) removeWorktreeSafe(gitRoot, wtPath);
        }
      }
      try { rmSync(root, { recursive: true, force: true }); } catch {}
      runGit(gitRoot, ["worktree", "prune"]);
      const refs = runGit(gitRoot, ["for-each-ref", "--format=%(refname)", flowRefPrefix(flowId), `refs/omp-enhance-bases/${safeToken(flowId)}`]);
      if (refs.ok && refs.stdout) for (const r of refs.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) runGit(gitRoot, ["update-ref", "-d", r]);
    },
  };
}

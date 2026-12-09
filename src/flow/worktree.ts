import { MergeInputDrift, pinnedNodeCommit } from "./node-receipt.ts";
import { missingRecoveryInputs } from "./recovery.ts";
import { captureConflict, publishResolution, verifyResolution } from "./merge-checkout.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  directRef, flowRefPrefix, pinPreview, previewBranches, readUndo, safeToken, sameUndo, type UndoPair,
} from "./change-refs.ts";
import { runWithDiagnostic } from "../core/diagnostics.ts";
import { DEFAULT_SKIP_DIRS } from "../core/git-files.ts";
import { snapshotSinglePathSync } from "../core/fs.ts";
import type { ArtifactRecord, PersistedFlowCheckpoint } from "../core/types.ts";
import { existsSync, mkdirSync, lstatSync, rmSync } from "node:fs";
import path from "node:path";
import type { WorktreeManagerLike } from "./executor.ts";
import { publishChanges } from "./publication.ts";
import { describeCommitDiff, git, inspectCommitDiff, resolveGitLayout, runGit } from "./git-delivery.ts";

export function isGitRepo(cwd: string): boolean { const res = runGit(cwd, ["rev-parse", "--is-inside-work-tree"]); return res.ok && res.stdout === "true"; }
export function hasGitHead(cwd: string): boolean { return isGitRepo(cwd) && runGit(cwd, ["rev-parse", "--verify", "HEAD"]).ok; }
const worktreeRoot = (gitRoot: string, flowId: string): string => path.join(gitRoot, ".omp-enhance", "worktrees", safeToken(flowId));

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

export function inspectFlowDiff(cwd: string, flowId?: string): { ok: boolean; flowId?: string; stat?: string; diff?: string; error?: string } {
  try {
    const pair = readUndo(cwd, flowId);
    if (!pair) throw new Error("未找到已落地变更快照。");
    const { before, after } = pair;
    const args = ["diff", "--no-renames", "--no-ext-diff", "--no-textconv"];
    const stat = git(cwd, [...args, "--stat", before, after, "--", "."]).trim();
    const diff = git(cwd, [...args, before, after, "--", "."]).trim();
    return { ok: true, flowId: pair.flowId, stat, diff: diff.length > 12_000 ? `${diff.slice(0, 12_000)}\n... (已截断)` : diff };
  } catch (error) { return { ok: false, error: String(error) }; }
}

export function undoFlowChanges(cwd: string, flowId?: string, confirmed?: UndoPair): {
  ok: boolean; flowId?: string; restoredFiles?: string[]; error?: string;
} {
  try {
    const pair = readUndo(cwd, flowId);
    if (!pair) throw new Error("未找到可撤回快照（或已撤回）。");
    if (confirmed && !sameUndo(pair, confirmed)) throw new Error("撤回快照已变化，请重新确认");
    const { before, after } = pair;
    const restoredFiles = describeCommitDiff({ cwd, baseRef: before, commitSha: after }).map(change => change.path);
    const result = publishChanges({
      cwd, flowId: pair.flowId, baseRef: after, commitSha: before, undo: pair,
      baseIndexRef: pair.index,
    });
    if (!result.ok) throw new Error(`${result.mainWorkspaceModified ? "工作区可能已修改，请核对。" : ""}${result.error}`);
    return { ok: true, flowId: pair.flowId, restoredFiles };
  } catch (error) {
    return { ok: false, flowId, error: `主工作区文件在落地后已被进一步修改或撤回失败: ${String(error)}` };
  }
}
const isEnhanceInternalPath = (rel: string): boolean => rel === ".omp-enhance" || rel.startsWith(".omp-enhance/") || rel.includes("/.omp-enhance/");

const isSkippedUntrackedPath = (rel: string): boolean =>
  rel.split("/").slice(0, -1).some((dir, i) => DEFAULT_SKIP_DIRS.has(dir) && !(i === 0 && rel.startsWith(".omp/skills/")));

function stageAllExcludingEnhance(gitRoot: string, extraEnv?: Record<string, string>): { ok: boolean; stderr: string } {
  return runGit(gitRoot, ["add", "-A", "--", ".", ":(exclude,glob)**/.omp-enhance/**"], extraEnv);
}

function listUntrackedScopePaths(gitRoot: string, relSubdir: string, filterSkipped: boolean): { ok: true; paths: string[] } | { ok: false; stderr: string } {
  const scope = relSubdir || ".", skillsScope = relSubdir ? path.posix.join(relSubdir.replaceAll("\\", "/"), ".omp/skills") : ".omp/skills";
  const others = runGit(gitRoot, ["ls-files", "--others", "--exclude-standard", "-z", "--", scope]);
  if (!others.ok) return { ok: false, stderr: others.stderr };
  const skillsOthers = runGit(gitRoot, ["ls-files", "--others", "-z", "--", skillsScope]);
  const out = new Set<string>();
  for (const rawOutput of [others.raw, skillsOthers.ok ? skillsOthers.raw : ""]) {
    for (const raw of rawOutput.split("\0")) {
      if (!raw || isEnhanceInternalPath(raw)) continue;
      const rel = relSubdir ? path.relative(relSubdir, raw).replaceAll("\\", "/") : raw;
      if (!rel || rel === ".." || rel.startsWith("../") || (filterSkipped && isSkippedUntrackedPath(rel))) continue;
      out.add(raw);
    }
  }
  return { ok: true, paths: [...out] };
}

// Stage candidate changes strictly within relSubdir using the same untracked-dir ignore policy as snapshotWorkspace.
function stageCandidateScope(gitRoot: string, relSubdir: string): { ok: boolean; stderr: string } {
  const trackedList = runGit(gitRoot, ["ls-files", "-z", "--", relSubdir || "."]);
  if (!trackedList.ok) return trackedList;
  const trackedFiles = trackedList.raw.split("\0").filter((raw) => raw && !isEnhanceInternalPath(raw));
  for (let i = 0; i < trackedFiles.length; i += 200) {
    const updated = runGit(gitRoot, ["--literal-pathspecs", "add", "-u", "--", ...trackedFiles.slice(i, i + 200)]);
    if (!updated.ok) return updated;
  }
  const untracked = listUntrackedScopePaths(gitRoot, relSubdir, true);
  if (!untracked.ok) return untracked;
  for (let i = 0; i < untracked.paths.length; i += 200) {
    const added = runGit(gitRoot, ["--literal-pathspecs", "add", "-f", "--", ...untracked.paths.slice(i, i + 200)]);
    if (!added.ok) return added;
  }
  return { ok: true, stderr: "" };
}

function collectAutoMergedArtifacts(mergeWt: string, relSubdir: string, baseRef: string, sourceShas: readonly string[]): { mergedArtifacts: ArtifactRecord[]; mergedDeletedFiles: string[] } {
  if (sourceShas.length < 2) return { mergedArtifacts: [], mergedDeletedFiles: [] };
  const touchCounts = new Map<string, number>();
  for (const sha of sourceShas) {
    const res = runGit(mergeWt, ["diff", "--no-renames", "--name-only", "-z", baseRef, sha, "--", relSubdir || "."]);
    if (!res.ok) continue;
    const seen = new Set<string>();
    for (const raw of res.raw.split("\0")) {
      if (!raw || isEnhanceInternalPath(raw) || seen.has(raw)) continue;
      seen.add(raw); touchCounts.set(raw, (touchCounts.get(raw) ?? 0) + 1);
    }
  }
  const mergedArtifacts: ArtifactRecord[] = [], mergedDeletedFiles: string[] = [];
  for (const [gitPath, count] of touchCounts) {
    if (count < 2) continue;
    const rel = (relSubdir ? path.relative(relSubdir, gitPath) : gitPath).replaceAll("\\", "/");
    if (!rel || rel.startsWith("../")) continue;
    const abs = path.join(mergeWt, gitPath);
    if (lstatSync(abs, { throwIfNoEntry: false })) {
      const snap = snapshotSinglePathSync(abs);
      if (snap) mergedArtifacts.push({ path: rel, sha256: snap.sha256, byteSize: snap.byteSize, role: "changed", ...(snap.digestKind ? { digestKind: snap.digestKind } : {}) });
    } else mergedDeletedFiles.push(rel);
  }
  return { mergedArtifacts, mergedDeletedFiles };
}

function publishPreview(gitRoot: string, flowId: string, commitSha: string): { ok: true; branch: string } | { ok: false; error: string } {
  const candidates = previewBranches(flowId);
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
  } finally { runWithDiagnostic("worktree:cleanup", `Remove tmp index ${tmpIndex}`, () => rmSync(tmpIndex, { force: true }), gitRoot); }
}
function removeWorktreeSafe(gitRoot: string, wtPath: string): void {
  if (!existsSync(wtPath)) return;
  runGit(gitRoot, ["worktree", "remove", "--force", wtPath]);
  runWithDiagnostic("worktree:cleanup", `Remove worktree dir ${wtPath}`, () => rmSync(wtPath, { recursive: true, force: true }), gitRoot);
}

export function createGitWorktreeManager(): WorktreeManagerLike {
  const mergeLocks = new Map<string, Promise<void>>();
  const prepareLocks = new Map<string, Promise<void>>();
  const worktreeOpLocks = new Map<string, Promise<void>>();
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
    listSandboxChanges({ sandboxCwd, baseRef, flowId }) {
      const { gitRoot, relSubdir } = resolveGitLayout(sandboxCwd);
      let ref = baseRef;
      if (!ref && flowId) {
        const nodeBase = runGit(gitRoot, ["rev-parse", "--verify", `refs/omp-enhance-bases/${safeToken(flowId)}/${path.basename(gitRoot)}`]);
        const flowBase = nodeBase.ok && nodeBase.stdout ? nodeBase : runGit(gitRoot, ["rev-parse", "--verify", `${flowRefPrefix(flowId)}/base`]);
        if (flowBase.ok && flowBase.stdout) ref = flowBase.stdout;
      }
      if (!ref) return [];
      const changed = new Set<string>();
      const addPath = (name: string) => {
        if (name && !isEnhanceInternalPath(name)) changed.add(path.relative(relSubdir || ".", name));
      };
      const diffRes = runGit(gitRoot, ["diff", "--no-renames", "--name-status", "-z", ref, "--"]);
      if (!diffRes.ok) throw new Error(diffRes.stderr || "git diff failed");
      const diff = diffRes.raw.split("\0");
      for (let i = 1; i < diff.length; i += 2) addPath(diff[i]!);
      const untracked = listUntrackedScopePaths(gitRoot, relSubdir, false);
      if (untracked.ok) for (const name of untracked.paths) addPath(name);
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
        const added = await withKeyLock(worktreeOpLocks, gitRoot, async () => {
          runGit(gitRoot, ["worktree", "prune"]);
          return runGit(gitRoot, ["worktree", "add", "--detach", wtPath, baseRef]);
        });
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
    missingRecoveryInputs,
    stageResolution(conflict, handoff, reviewedTree) {
      const { gitRoot: root, relSubdir } = resolveGitLayout(conflict.worktreePath);
      if (reviewedTree && git(root, ["write-tree"]).trim() !== reviewedTree) throw new Error("Reviewed index changed before publication");
      if (conflict.conflicts.length > 0) {
        const toAdd: string[] = [];
        const toRm: string[] = [];
        for (const rel of conflict.conflicts) {
          const file = relSubdir ? path.posix.join(relSubdir.replaceAll("\\", "/"), rel) : rel;
          if (existsSync(path.join(root, file))) toAdd.push(file);
          else toRm.push(file);
        }
        if (toAdd.length > 0) {
          const added = runGit(root, ["add", "--", ...toAdd]);
          if (!added.ok) throw new Error("Could not stage merge resolution: " + added.stderr);
        }
        if (toRm.length > 0) {
          const removed = runGit(root, ["rm", "-f", "--ignore-unmatch", "--", ...toRm]);
          if (!removed.ok) throw new Error("Could not stage merge resolution: " + removed.stderr);
        }
      } else {
        const staged = stageAllExcludingEnhance(root);
        if (!staged.ok) throw new Error("Could not stage merge resolution: " + staged.stderr);
      }
      return verifyResolution(conflict, handoff);
    },
    publishResolution,
    async prepareCandidateCommit({ worktreePath, flowId, nodeId, summary }) {
      const { gitRoot, relSubdir } = resolveGitLayout(worktreePath);
      const staged = stageCandidateScope(gitRoot, relSubdir);
      if (!staged.ok) throw new Error(`git stage failed in worktree "${nodeId}": ${staged.stderr}`);
      const diff = runGit(gitRoot, ["diff", "--no-renames", "--cached", "--quiet"]);
      if (diff.status === 1 && !diff.stderr) {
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
    publishPreview({ cwd, flowId, commitSha, baseRef, authorization }) {
      const { gitRoot } = resolveGitLayout(cwd);
      const previewBase = baseRef ? pinPreview(cwd, flowId, baseRef, commitSha, authorization) : undefined;
      const result = publishPreview(gitRoot, flowId, commitSha);
      return result.ok && previewBase ? { ...result, previewBase } : result;
    },
    applyVerifiedCommitToMain({ cwd, flowId, landingBaseRef, commitSha, baseIndexSha, ...authority }) {
      try {
        const { gitRoot } = resolveGitLayout(cwd);
        const index = baseIndexSha ?? directRef(gitRoot, `${flowRefPrefix(flowId)}/base-index`, "tree");
        if (!index) throw new Error("缺少原始暂存区基线");
        return publishChanges({
          cwd, flowId, baseRef: landingBaseRef, commitSha, baseIndexRef: index, ...authority,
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
        const addWt = await withKeyLock(worktreeOpLocks, gitRoot, async () => {
          runGit(gitRoot, ["worktree", "prune"]);
          return runGit(gitRoot, ["worktree", "add", "--detach", mergeWt, mergeCheckoutRef]);
        });
        if (!addWt.ok) return { ok: false, summary: `Failed to create merge worktree: ${addWt.stderr}` };
        try {
          const mergedSourceShas: string[] = [];
          for (const [srcNode, ref] of entries) {
            // Keep the named receipt visible through the merge boundary, but
            // never let an update between verification and merge change the input.
            const pinned = pinnedNodeCommit(flowId, srcNode, ref);
            if (pinned && directRef(gitRoot, ref) !== pinned) throw new MergeInputDrift("content_drifted: restore the original candidate ref " + ref);
            const targetRef = pinned ?? ref;
            mergedSourceShas.push(targetRef);
            const m = runGit(mergeWt, ["-c", "user.name=omp-enhance", "-c", "user.email=omp-enhance@local",
              "merge", "--no-verify", "--no-gpg-sign", "--no-ff", "--no-edit", targetRef]);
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
          const { mergedArtifacts, mergedDeletedFiles } = collectAutoMergedArtifacts(mergeWt, relSubdir, mergeCheckoutRef, mergedSourceShas);
          const commitRef = `${flowRefPrefix(flowId)}/candidates/${safeToken(nodeId)}`;
          git(gitRoot, ["update-ref", commitRef, candidateCommitSha]);
          return {
            ok: true, baseRef, commitRef, candidateCommitSha,
            ...(mergedArtifacts.length ? { mergedArtifacts } : {}),
            ...(mergedDeletedFiles.length ? { mergedDeletedFiles } : {}),
            summary: `Prepared candidate ${candidateCommitSha} (not landed).`,
          };
        } finally { if (!retained) removeWorktreeSafe(gitRoot, mergeWt); }
      });
    },
    async withCommitWorktree<T>({ cwd, flowId, nodeId, commitRef }: { cwd: string; flowId: string; nodeId: string; commitRef: string }, fn: (ctx: { worktreePath: string; commitSha: string }) => Promise<T>): Promise<T> {
      const { gitRoot, relSubdir } = resolveGitLayout(cwd), rev = runGit(gitRoot, ["rev-parse", "--verify", commitRef]);
      if (!rev.ok || !rev.stdout) throw new Error(`Cannot resolve commit ref "${commitRef}" for node "${nodeId}": ${rev.stderr}`);
      const commitSha = rev.stdout, root = worktreeRoot(gitRoot, flowId); mkdirSync(root, { recursive: true });
      const wtPath = path.join(root, `_eval-${safeToken(nodeId)}-${randomUUID()}`);
      const added = await withKeyLock(worktreeOpLocks, gitRoot, async () => {
        runGit(gitRoot, ["worktree", "prune"]);
        return runGit(gitRoot, ["worktree", "add", "--detach", wtPath, commitSha]);
      });
      if (!added.ok) throw new Error(`git worktree add failed for "${nodeId}" at "${commitRef}": ${added.stderr}`);
      try { return await fn({ worktreePath: relSubdir ? path.join(wtPath, relSubdir) : wtPath, commitSha }); } finally { removeWorktreeSafe(gitRoot, wtPath); }
    },
    async cleanupFlowWorktrees(cwd, flowId) {
      cleanupOwnedWorktrees(cwd, flowId);
    },
  };
}

export function cleanupCancelledFlow(cwd: string, cp: PersistedFlowCheckpoint) {
  if (!cp.machineStateJson) return;
  const machine = JSON.parse(cp.machineStateJson);
  if (machine.flowId !== cp.flowId || machine.cwd !== cwd || cp.cwd !== cwd) throw new Error("Unverified checkout owner");
  if (machine.pendingLanding || machine.mergedCommitSha) throw new Error("Retaining delivery recovery data");
  cleanupOwnedWorktrees(cwd, cp.flowId);
}

function cleanupOwnedWorktrees(cwd: string, flowId: string) {
  if (!isGitRepo(cwd)) return;
  const { gitRoot } = resolveGitLayout(cwd), root = worktreeRoot(gitRoot, flowId), list = runGit(gitRoot, ["worktree", "list", "--porcelain"]);
  if (!flowId || safeToken(flowId) !== flowId || flowId === "." || flowId === "..") throw new Error("Ambiguous Flow cleanup namespace");
  for (let dir = root; dir !== gitRoot; dir = path.dirname(dir)) {
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Refusing symlinked Flow cleanup");
  }
  if (list.ok && list.stdout) {
    const resolvedRoot = path.resolve(root);
    for (const line of list.stdout.split("\n")) {
      if (!line.startsWith("worktree ")) continue;
      const wtPath = path.resolve(line.slice("worktree ".length).trim());
      if (wtPath === resolvedRoot || wtPath.startsWith(`${resolvedRoot}${path.sep}`)) removeWorktreeSafe(gitRoot, wtPath);
    }
  }
  rmSync(root, { recursive: true, force: true });
  runGit(gitRoot, ["worktree", "prune"]);
  const refs = runGit(gitRoot, ["for-each-ref", "--format=%(refname)", flowRefPrefix(flowId), `refs/omp-enhance-bases/${safeToken(flowId)}`]);
  if (!refs.ok || refs.stderr) throw new Error(refs.stderr || "Could not enumerate Flow refs");
  for (const ref of refs.stdout.split("\n").filter(Boolean)) git(gitRoot, ["update-ref", "--no-deref", "-d", ref]);
}

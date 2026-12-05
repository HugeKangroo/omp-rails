import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import type { WorktreeManagerLike } from "./executor.ts";

function runGit(cwd: string, args: readonly string[], extraEnv?: Record<string, string>): { ok: boolean; stdout: string; stderr: string; status: number } {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30_000, env: extraEnv ? { ...process.env, ...extraEnv } : process.env });
  return { ok: res.status === 0, stdout: (res.stdout ?? "").trim(), stderr: (res.stderr ?? "").trim(), status: res.status ?? 1 };
}
function runGitBuf(cwd: string, args: readonly string[]): { ok: boolean; stdout: Buffer; stderr: string; status: number } {
  const res = spawnSync("git", args, { cwd, maxBuffer: 64 * 1024 * 1024, timeout: 30_000 });
  return { ok: res.status === 0, stdout: res.stdout ?? Buffer.alloc(0), stderr: String(res.stderr ?? "").trim(), status: res.status ?? 1 };
}
export function isGitRepo(cwd: string): boolean { const res = runGit(cwd, ["rev-parse", "--is-inside-work-tree"]); return res.ok && res.stdout === "true"; }
export function hasGitHead(cwd: string): boolean { return isGitRepo(cwd) && runGit(cwd, ["rev-parse", "--verify", "HEAD"]).ok; }
function resolveGitLayout(cwd: string): { gitRoot: string; relSubdir: string } {
  const top = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.stdout) throw new Error(`Target directory is not a Git repository: ${cwd}`);
  const gitRoot = realpathSync(top.stdout), relSubdir = path.relative(gitRoot, realpathSync(cwd));
  return { gitRoot, relSubdir: relSubdir && relSubdir !== "." && !relSubdir.startsWith("..") ? relSubdir : "" };
}
const safeToken = (s: string): string => s.replace(/[^a-zA-Z0-9._-]/g, "_");
const worktreeRoot = (gitRoot: string, flowId: string): string => path.join(gitRoot, ".omp-enhance", "worktrees", safeToken(flowId));
const flowRefPrefix = (flowId: string): string => `refs/omp-enhance/${safeToken(flowId)}`;
const undoRefPrefix = (flowId: string): string => `refs/omp-enhance-undo/${safeToken(flowId)}`;

function recordFlowUndoSnapshot(gitRoot: string, flowId: string, beforeSha: string, afterSha: string): void {
  const prefix = undoRefPrefix(flowId);
  runGit(gitRoot, ["update-ref", `${prefix}/before`, beforeSha]);
  runGit(gitRoot, ["update-ref", `${prefix}/after`, afterSha]);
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
  const stat = runGit(gitRoot, ["diff", "--stat", before, after]).stdout;
  const diff = runGit(gitRoot, ["diff", before, after]).stdout;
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
  const filesRes = runGit(gitRoot, ["diff", "--name-only", before, after]);
  const touched = filesRes.ok && filesRes.stdout ? filesRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
  const revPatch = runGitBuf(gitRoot, ["diff", "--binary", after, before]);
  if (!revPatch.ok) return { ok: false, flowId: tok, error: `无法计算反向补丁: ${revPatch.stderr}` };
  if (revPatch.stdout.length > 0) {
    const check = spawnSync("git", ["apply", "--check", "--whitespace=nowarn"], { cwd: gitRoot, input: revPatch.stdout });
    if (check.status !== 0) {
      return {
        ok: false,
        flowId: tok,
        error: `主工作区文件在 Flow "${tok}" 落地后已被进一步修改，拒绝强行覆盖撤回: ${String(check.stderr ?? "").trim()}`,
      };
    }
    const applied = spawnSync("git", ["apply", "--whitespace=nowarn"], { cwd: gitRoot, input: revPatch.stdout });
    if (applied.status !== 0) {
      return { ok: false, flowId: tok, error: `执行撤回补丁失败: ${String(applied.stderr ?? "").trim()}` };
    }
  }
  runGit(gitRoot, ["update-ref", "-d", beforeRef]);
  runGit(gitRoot, ["update-ref", "-d", afterRef]);
  return { ok: true, flowId: tok, restoredFiles: touched };
}
const isEnhanceInternalPath = (rel: string): boolean => rel === ".omp-enhance" || rel.startsWith(".omp-enhance/") || rel.includes("/.omp-enhance/");

function stageAllExcludingEnhance(gitRoot: string, extraEnv?: Record<string, string>): { ok: boolean; stderr: string } {
  const upd = runGit(gitRoot, ["add", "-u"], extraEnv);
  if (!upd.ok) return { ok: false, stderr: upd.stderr };
  const env = extraEnv ? { ...process.env, ...extraEnv } : process.env;
  const others = spawnSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], { cwd: gitRoot, encoding: "utf8", timeout: 30_000, env });
  if (others.status !== 0) return { ok: false, stderr: (others.stderr ?? "").trim() };
  const files = (others.stdout ?? "").split("\0").filter((p) => p.length > 0 && !isEnhanceInternalPath(p));
  if (files.length === 0) return { ok: true, stderr: "" };
  const idx = spawnSync("git", ["update-index", "--add", "-z", "--stdin"], { cwd: gitRoot, input: `${files.join("\0")}\0`, encoding: "utf8", timeout: 30_000, env });
  return { ok: idx.status === 0, stderr: (idx.stderr ?? "").trim() };
}
function createOrUpdatePreviewBranch(gitRoot: string, flowId: string, commitSha: string, preferredBranch?: string): { ok: true; branch: string } | { ok: false; error: string } {
  const slug = flowId.replace(/[^a-zA-Z0-9._-]/g, "-");
  const candidates = preferredBranch ? [preferredBranch, `omp-enhance/${slug}`, `omp-enhance-${slug}`] : [`omp-enhance/${slug}`, `omp-enhance-${slug}`];
  let lastErr = "";
  for (const branch of [...new Set(candidates)]) {
    const res = runGit(gitRoot, ["branch", "-f", branch, commitSha]);
    if (res.ok) { const verified = runGit(gitRoot, ["rev-parse", "--verify", `refs/heads/${branch}`]); if (verified.ok && verified.stdout === commitSha) return { ok: true, branch }; }
    lastErr = res.stderr || `git branch -f "${branch}" failed`;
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
  if (idxTree.ok && idxTree.stdout) runGit(gitRoot, ["update-ref", baseIndexRef, idxTree.stdout]);
  const status = runGit(gitRoot, ["status", "--porcelain"]);
  if (!status.ok || !status.stdout) { runGit(gitRoot, ["update-ref", baseRef, headSha]); return headSha; }
  const root = worktreeRoot(gitRoot, flowId); mkdirSync(root, { recursive: true });
  const tmpIndex = path.join(root, `.tmp-index-${process.pid}-${Date.now().toString(36)}`), env = { GIT_INDEX_FILE: tmpIndex };
  try {
    const rt = runGit(gitRoot, ["read-tree", headSha], env); if (!rt.ok) throw new Error(`git read-tree failed: ${rt.stderr}`);
    const staged = stageAllExcludingEnhance(gitRoot, env); if (!staged.ok) throw new Error(`git snapshot stage failed: ${staged.stderr}`);
    const wt = runGit(gitRoot, ["write-tree"], env); if (!wt.ok || !wt.stdout) throw new Error(`git write-tree failed: ${wt.stderr}`);
    const ct = runGit(gitRoot, ["commit-tree", wt.stdout, "-p", headSha, "-m", `omp-enhance base snapshot (${flowId})`], { GIT_AUTHOR_NAME: "omp-enhance", GIT_AUTHOR_EMAIL: "omp-enhance@local", GIT_COMMITTER_NAME: "omp-enhance", GIT_COMMITTER_EMAIL: "omp-enhance@local" });
    if (!ct.ok || !ct.stdout) throw new Error(`git commit-tree failed: ${ct.stderr}`);
    runGit(gitRoot, ["update-ref", baseRef, ct.stdout]);
    return ct.stdout;
  } finally { try { rmSync(tmpIndex, { force: true }); } catch {} }
}
const sha256Buf = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");
function checkTouchedFilesDrift(gitRoot: string, flowId: string, baseRef: string, touchedFiles: readonly string[]): string[] {
  const reasons: string[] = [];
  for (const rel of touchedFiles) {
    const absPath = path.join(gitRoot, rel), inBase = runGit(gitRoot, ["cat-file", "-e", `${baseRef}:${rel}`]).ok, onDisk = existsSync(absPath);
    if (inBase) {
      if (!onDisk) { reasons.push(`file "${rel}" removed locally`); continue; }
      const baseBlob = runGitBuf(gitRoot, ["show", `${baseRef}:${rel}`]);
      if (!baseBlob.ok || sha256Buf(baseBlob.stdout) !== sha256Buf(readFileSync(absPath))) reasons.push(`working tree modified "${rel}"`);
    } else if (onDisk) reasons.push(`untracked file "${rel}" added locally`);
  }
  const curIdxTree = runGit(gitRoot, ["write-tree"]), baseIdxRef = runGit(gitRoot, ["rev-parse", "--verify", `${flowRefPrefix(flowId)}/base-index`]);
  if (!curIdxTree.ok) reasons.push("staging index has unmerged entries");
  else if (baseIdxRef.ok && baseIdxRef.stdout && touchedFiles.length > 0 && !runGit(gitRoot, ["diff-tree", "--quiet", baseIdxRef.stdout, curIdxTree.stdout, "--", ...touchedFiles]).ok) reasons.push("staging index modified");
  return reasons;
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
      const addPath = (raw: string) => {
        const clean = raw.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
        if (!clean || isEnhanceInternalPath(clean)) return;
        if (relSubdir) {
          const prefix = `${relSubdir.replaceAll("\\", "/")}/`;
          changed.add(clean.startsWith(prefix) ? clean.slice(prefix.length) : clean);
        } else {
          changed.add(clean);
        }
      };
      const diffRes = spawnSync("git", ["diff", "--name-only", "-z", baseRef], { cwd: gitRoot, encoding: "utf8", timeout: 30_000 });
      if (diffRes.status === 0 && diffRes.stdout) {
        for (const p of diffRes.stdout.split("\0")) if (p) addPath(p);
      }
      const others = spawnSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], { cwd: gitRoot, encoding: "utf8", timeout: 30_000 });
      if (others.status === 0 && others.stdout) {
        for (const p of others.stdout.split("\0")) if (p) addPath(p);
      }
      return [...changed].sort();
    },
    async landFlowSandbox({ cwd, sandboxCwd, flowId, summary }) {
      const refName = await this.commitNodeWorktree({ worktreePath: sandboxCwd, flowId, nodeId: "_flow", summary });
      if (!refName) {
        return { ok: true, noChanges: true, mergedRef: null, mergedCommitSha: null, summary: "No file modifications in Flow sandbox." };
      }
      const m = await this.mergeWorktrees({ cwd, flowId, nodeId: "_flow_land", sourceRefs: { _flow: refName }, landingMode: "apply" });
      return m;
    },
    async prepareNodeWorktree({ cwd, flowId, nodeId, baseCommitSha }) {
      const { gitRoot, relSubdir } = resolveGitLayout(cwd);
      const lockKey = `${gitRoot}::${safeToken(flowId)}::${safeToken(nodeId)}`;
      return await withKeyLock(prepareLocks, lockKey, async () => {
        const landed = !baseCommitSha ? runGit(gitRoot, ["rev-parse", "--verify", `${flowRefPrefix(flowId)}/landed`]) : null;
        const baseRef = baseCommitSha ?? (landed?.ok && landed.stdout ? landed.stdout : undefined) ?? captureOrGetBaseRef(gitRoot, flowId);
        const root = worktreeRoot(gitRoot, flowId); mkdirSync(root, { recursive: true });
        const wtPath = path.join(root, safeToken(nodeId));
        if (existsSync(wtPath)) {
          const curHead = runGit(wtPath, ["rev-parse", "--verify", "HEAD"]);
          if (curHead.ok && curHead.stdout === baseRef) {
            const scopedPath = relSubdir ? path.join(wtPath, relSubdir) : wtPath;
            if (relSubdir && !existsSync(scopedPath)) mkdirSync(scopedPath, { recursive: true });
            return { worktreePath: scopedPath, baseRef };
          }
          removeWorktreeSafe(gitRoot, wtPath);
        }
        runGit(gitRoot, ["worktree", "prune"]);
        const added = runGit(gitRoot, ["worktree", "add", "--detach", wtPath, baseRef]);
        if (!added.ok) throw new Error(`git worktree add failed for "${nodeId}": ${added.stderr}`);
        const scopedPath = relSubdir ? path.join(wtPath, relSubdir) : wtPath;
        if (relSubdir && !existsSync(scopedPath)) mkdirSync(scopedPath, { recursive: true });
        return { worktreePath: scopedPath, baseRef };
      });
    },
    async commitNodeWorktree({ worktreePath, flowId, nodeId, summary }) {
      const { gitRoot } = resolveGitLayout(worktreePath), staged = stageAllExcludingEnhance(gitRoot);
      if (!staged.ok) throw new Error(`git stage failed in worktree "${nodeId}": ${staged.stderr}`);
      if (runGit(gitRoot, ["diff", "--cached", "--quiet"]).ok) return null;
      const commit = runGit(gitRoot, ["-c", "user.name=omp-enhance", "-c", "user.email=omp-enhance@local", "commit", "-m", `[${nodeId}] ${summary.slice(0, 120)}`]);
      if (!commit.ok) throw new Error(`git commit failed in worktree "${nodeId}": ${commit.stderr}`);
      const sha = runGit(gitRoot, ["rev-parse", "HEAD"]);
      if (!sha.ok || !sha.stdout) throw new Error(`git rev-parse HEAD failed in worktree "${nodeId}"`);
      const refName = `${flowRefPrefix(flowId)}/${safeToken(nodeId)}`;
      runGit(gitRoot, ["update-ref", refName, sha.stdout]);
      return refName;
    },
    async commitAndUpdatePreviewRef({ cwd, worktreePath, flowId, nodeId, targetRef, expectedParentSha, summary }) {
      const { gitRoot: mainRoot } = resolveGitLayout(cwd), { gitRoot: wtRoot } = resolveGitLayout(worktreePath);
      const staged = stageAllExcludingEnhance(wtRoot);
      if (!staged.ok) throw new Error(`git stage failed in preview worktree "${nodeId}": ${staged.stderr}`);
      if (runGit(wtRoot, ["diff", "--cached", "--quiet"]).ok) return null;
      const commit = runGit(wtRoot, ["-c", "user.name=omp-enhance", "-c", "user.email=omp-enhance@local", "commit", "-m", `[${nodeId}] ${summary.slice(0, 120)}`]);
      if (!commit.ok) throw new Error(`git commit failed in preview worktree "${nodeId}": ${commit.stderr}`);
      const sha = runGit(wtRoot, ["rev-parse", "HEAD"]);
      if (!sha.ok || !sha.stdout) throw new Error(`git rev-parse HEAD failed in preview worktree "${nodeId}"`);
      const preferred = targetRef.startsWith("omp-enhance") ? targetRef : undefined;
      if (preferred && expectedParentSha) {
        const curTip = runGit(mainRoot, ["rev-parse", "--verify", `refs/heads/${preferred}`]);
        if (curTip.ok && curTip.stdout && curTip.stdout !== expectedParentSha) throw new Error(`Concurrent update detected on preview branch "${preferred}" (expected ${expectedParentSha.slice(0, 12)}, found ${curTip.stdout.slice(0, 12)}); refusing to overwrite.`);
      }
      const br = createOrUpdatePreviewBranch(mainRoot, flowId, sha.stdout, preferred);
      if (!br.ok) throw new Error(br.error);
      return { commitRef: br.branch, commitSha: sha.stdout };
    },
    async mergeWorktrees({ cwd, flowId, nodeId, sourceRefs, landingMode, baseCommitSha }) {
      const entries = Object.entries(sourceRefs).filter(([, ref]) => Boolean(ref));
      if (entries.length === 0 && !baseCommitSha) return { ok: true, mergedRef: null, mergedCommitSha: null, summary: "No changes to merge across parallel worktrees." };
      const { gitRoot } = resolveGitLayout(cwd);
      return await withRepoMergeLock(gitRoot, async () => {
        const workspaceBaseRef = captureOrGetBaseRef(gitRoot, flowId), mergeCheckoutRef = baseCommitSha ?? workspaceBaseRef;
        const landedRefName = `${flowRefPrefix(flowId)}/landed`, landedExisting = runGit(gitRoot, ["rev-parse", "--verify", landedRefName]);
        const landedSha = landedExisting.ok && landedExisting.stdout ? landedExisting.stdout : null, landingBaseRef = landedSha ?? workspaceBaseRef;
        const root = worktreeRoot(gitRoot, flowId); mkdirSync(root, { recursive: true });
        const mergeWt = path.join(root, `_merge-${safeToken(nodeId)}`);
        if (existsSync(mergeWt)) removeWorktreeSafe(gitRoot, mergeWt);
        runGit(gitRoot, ["worktree", "prune"]);
        const addWt = runGit(gitRoot, ["worktree", "add", "--detach", mergeWt, mergeCheckoutRef]);
        if (!addWt.ok) return { ok: false, summary: `Failed to create merge worktree: ${addWt.stderr}` };
        try {
          for (const [srcNode, ref] of entries) {
            const m = runGit(mergeWt, ["-c", "user.name=omp-enhance", "-c", "user.email=omp-enhance@local", "merge", "--no-ff", "--no-edit", ref]);
            if (!m.ok) {
              const conf = runGit(mergeWt, ["diff", "--name-only", "--diff-filter=U"]), conflicts = conf.stdout ? conf.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
              runGit(mergeWt, ["merge", "--abort"]);
              return { ok: false, conflicts, summary: `Merge conflict while integrating "${srcNode}" (${conflicts.join(", ") || m.stderr || "conflict"}).` };
            }
          }
          if (landingMode === "apply" && landedSha && !runGit(mergeWt, ["merge-base", "--is-ancestor", landedSha, "HEAD"]).ok) {
            const m = runGit(mergeWt, ["-c", "user.name=omp-enhance", "-c", "user.email=omp-enhance@local", "merge", "--no-ff", "--no-edit", landedSha]);
            if (!m.ok) {
              const conf = runGit(mergeWt, ["diff", "--name-only", "--diff-filter=U"]), conflicts = conf.stdout ? conf.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
              runGit(mergeWt, ["merge", "--abort"]);
              return { ok: false, conflicts, summary: `Merge conflict while integrating already-landed Flow changes (${conflicts.join(", ") || m.stderr || "conflict"}).` };
            }
          }
          const mergedSha = runGit(mergeWt, ["rev-parse", "HEAD"]).stdout, stat = runGit(gitRoot, ["diff", "--stat", landingBaseRef, mergedSha]).stdout;
          if (landingMode === "branch_preview") {
            const br = createOrUpdatePreviewBranch(gitRoot, flowId, mergedSha);
            if (!br.ok) return { ok: false, mergedCommitSha: mergedSha, summary: br.error };
            return { ok: true, mergedRef: br.branch, mergedCommitSha: mergedSha, summary: entries.length > 0 ? `Merged ${entries.length} branch(es) into preview branch "${br.branch}" (${mergedSha.slice(0, 12)}).${stat ? `\n${stat}` : ""}` : `Preserved verified candidate on preview branch "${br.branch}" (${mergedSha.slice(0, 12)}).` };
          }
          const touchedRes = runGit(gitRoot, ["diff", "--name-only", landingBaseRef, mergedSha]);
          const touchedFiles = touchedRes.ok && touchedRes.stdout ? touchedRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
          const patchRes = runGitBuf(gitRoot, ["diff", "--binary", landingBaseRef, mergedSha]);
          if (!patchRes.ok) return { ok: false, summary: `Failed to compute merged diff: ${patchRes.stderr}` };
          const patchBuf = patchRes.stdout;
          if (patchBuf.length > 0) {
            const driftReasons = checkTouchedFilesDrift(gitRoot, flowId, landingBaseRef, touchedFiles);
            const dryRun = driftReasons.length === 0 ? spawnSync("git", ["apply", "--check", "--whitespace=nowarn"], { cwd: gitRoot, input: patchBuf }) : { status: 1, stderr: "" };
            if (driftReasons.length > 0 || dryRun.status !== 0) {
              const br = createOrUpdatePreviewBranch(gitRoot, flowId, mergedSha), detail = driftReasons.length > 0 ? driftReasons.join("; ") : String(dryRun.stderr ?? "").trim();
              return { ok: false, ...(br.ok ? { mergedRef: br.branch } : {}), mergedCommitSha: mergedSha, conflicts: ["working-tree-drift"], summary: br.ok ? `Merged ref "${br.branch}" (${mergedSha.slice(0, 12)}) created, but main workspace/index drifted (${detail}); left your working tree and staging index untouched.` : `Main workspace/index drifted (${detail}) and preview branch failed (${br.error}); left your files untouched.` };
            }
            const apply = spawnSync("git", ["apply", "--whitespace=nowarn"], { cwd: gitRoot, input: patchBuf });
            if (apply.status !== 0) {
              const br = createOrUpdatePreviewBranch(gitRoot, flowId, mergedSha);
              return { ok: false, ...(br.ok ? { mergedRef: br.branch } : {}), mergedCommitSha: mergedSha, conflicts: ["working-tree-drift"], summary: `Applying merged patch to main workspace failed: ${String(apply.stderr ?? "").trim()}${br.ok ? ` (preview branch "${br.branch}" preserved)` : ""}` };
            }
          }
          runGit(gitRoot, ["update-ref", landedRefName, mergedSha]);
          if (patchBuf.length > 0) recordFlowUndoSnapshot(gitRoot, flowId, landingBaseRef, mergedSha);
          return { ok: true, mergedRef: null, mergedCommitSha: mergedSha, summary: entries.length > 0 ? `Merged and applied ${entries.length} parallel worktree(s) cleanly to main workspace.${stat ? ` (${stat.split("\n").at(-1)?.trim() ?? ""})` : ""}` : `Applied verified candidate (${mergedSha.slice(0, 12)}) cleanly to main workspace.${stat ? ` (${stat.split("\n").at(-1)?.trim() ?? ""})` : ""}` };
        } finally { removeWorktreeSafe(gitRoot, mergeWt); }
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
      const refs = runGit(gitRoot, ["for-each-ref", "--format=%(refname)", flowRefPrefix(flowId)]);
      if (refs.ok && refs.stdout) for (const r of refs.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) runGit(gitRoot, ["update-ref", "-d", r]);
    },
  };
}

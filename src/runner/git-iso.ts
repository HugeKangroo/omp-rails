import { randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { hasSymlinkAncestor, matchesGlobList, normalizeRelPath, SAFE_RUN_ID_RE, safeLstat, safeRealpath, safeRemoveTree, writeFileAtomic } from "../core/paths.ts";
import { readJsonRecord } from "../core/settings.ts";
import {
  assertAllowedCowCacheDir, bridgeIgnoredEntries, cloneWorkspaceTreeCow, detectCowSupport,
  isAllowedCowCacheDir, loadCowIgnoreGlobs, normalizeInRootSymlink, removeCacheRunDir, resolveCowProjectCacheBase,
} from "./iso-clone.ts";
import { listGitIgnoredRoots, readGitBlobAtCommit, runGit, runGitBuffer, type WorktreeHandle } from "./worktree.ts";

export interface GitRunMeta {
  targetRoot: string; isCowVolume: boolean; isProjectTrusted: boolean; inputEdits: string[]; hostBaseCommit?: string;
}
export const gitStorePath = (cacheDir: string): string => path.join(cacheDir, "repo.git");
const gitMetaPath = (cacheDir: string): string => path.join(cacheDir, "meta.json");
export const hasGitRunStore = (cacheDir?: string): boolean => Boolean(cacheDir && existsSync(gitStorePath(cacheDir)));
export const resolveGitStoreDir = (repoRoot: string, cacheDir?: string): string =>
  hasGitRunStore(cacheDir) ? gitStorePath(cacheDir!) : repoRoot;

export function readGitRunMeta(cacheDir?: string): GitRunMeta {
  const rec = cacheDir ? readJsonRecord(gitMetaPath(cacheDir)) as Partial<GitRunMeta> | null : null;
  return rec && typeof rec.targetRoot === "string"
    ? {
        targetRoot: rec.targetRoot, isCowVolume: rec.isCowVolume === true, isProjectTrusted: rec.isProjectTrusted !== false,
        inputEdits: Array.isArray(rec.inputEdits) ? rec.inputEdits.filter((x): x is string => typeof x === "string") : [],
        ...(typeof rec.hostBaseCommit === "string" ? { hostBaseCommit: rec.hostBaseCommit } : {}),
      }
    : { targetRoot: "", isCowVolume: false, isProjectTrusted: false, inputEdits: [] };
}

function wireDetachedWorktreeMeta(store: string, leaf: string, workDir: string, headRef: string): string {
  const wtMeta = path.join(store, "worktrees", leaf);
  safeRemoveTree(wtMeta);
  mkdirSync(wtMeta, { recursive: true });
  writeFileSync(path.join(wtMeta, "commondir"), "../..\n", "utf8");
  writeFileSync(path.join(wtMeta, "gitdir"), `${path.join(workDir, ".git")}\n`, "utf8");
  writeFileSync(path.join(wtMeta, "HEAD"), `${headRef}\n`, "utf8");
  writeFileSync(path.join(workDir, ".git"), `gitdir: ${wtMeta}\n`, "utf8");
  return wtMeta;
}

function copyNonCowGitFiles(repoRoot: string, dstRoot: string, files: readonly string[]): void {
  const ompGlobs = loadCowIgnoreGlobs(repoRoot, [".ompignore"]);
  mkdirSync(dstRoot, { recursive: true });
  for (const raw of files) {
    const rel = normalizeRelPath(raw);
    if (!rel || ompGlobs.length && matchesGlobList(rel, ompGlobs) || hasSymlinkAncestor(repoRoot, rel)) continue;
    const src = path.join(repoRoot, rel), dst = path.join(dstRoot, rel), st = safeLstat(src);
    if (!st) continue;
    mkdirSync(path.dirname(dst), { recursive: true });
    if (st.isSymbolicLink()) symlinkSync(normalizeInRootSymlink(repoRoot, rel, readlinkSync(src)), dst);
    else if (st.isFile()) copyFileSync(src, dst, constants.COPYFILE_FICLONE);
  }
}

function sealDirtyGitBaseline(
  repoRoot: string, cacheDir: string, store: string, isCowVolume: boolean, headSha: string | undefined, gitFiles: readonly string[],
): string {
  const stageDir = path.join(cacheDir, "_internal", "base-stage");
  safeRemoveTree(stageDir);
  if (!isCowVolume || !cloneWorkspaceTreeCow(repoRoot, stageDir, { stripSecrets: false })) copyNonCowGitFiles(repoRoot, stageDir, gitFiles);
  const wtMeta = wireDetachedWorktreeMeta(store, "base-stage", stageDir, headSha ?? "ref: refs/heads/base");
  try {
    const idxPath = runGit(repoRoot, ["rev-parse", "--git-path", "index"]);
    const hostIdx = idxPath.ok ? path.resolve(repoRoot, idxPath.stdout.trim()) : "";
    if (hostIdx && safeLstat(hostIdx)?.isFile()) copyFileSync(hostIdx, path.join(wtMeta, "index"));
    const add = runGit(stageDir, ["add", "-A"]);
    if (!add.ok) throw new Error(`建立脏仓基线失败：${add.stderr.trim()}`);
    const commit = runGit(stageDir, ["-c", "commit.gpgsign=false", "commit", "--no-verify", "--allow-empty", "-m", "omp-rails(base): snapshot"]);
    if (!commit.ok) throw new Error(`封存脏仓基线失败：${commit.stderr.trim()}`);
    return runGit(stageDir, ["rev-parse", "HEAD"]).stdout.trim();
  } finally { safeRemoveTree(stageDir); safeRemoveTree(wtMeta); }
}

export function initGitRunStore(input: {
  repoRoot: string; runId: string; headSha?: string; isProjectTrusted: boolean;
  dirtyInputs?: { gitFiles: string[]; edits: string[] };
}): { baseCommit: string; cacheDir: string; isCowVolume: boolean } {
  if (!SAFE_RUN_ID_RE.test(input.runId)) throw new Error(`非法的任务标识 "${input.runId}"，无法建立隔离工作区。`);
  const cacheBase = resolveCowProjectCacheBase(input.repoRoot);
  const support = detectCowSupport(input.repoRoot, cacheBase);
  if (!support.writable) throw new Error(`隔离缓存目录不可写（${cacheBase}），请检查权限或设置 OMP_RAILS_WORKSPACE_CACHE_DIR。`);
  const cacheDir = path.join(cacheBase, input.runId);
  assertAllowedCowCacheDir(cacheDir);
  if (existsSync(cacheDir)) safeRemoveTree(cacheDir);
  const store = gitStorePath(cacheDir);
  mkdirSync(store, { recursive: true });
  const init = runGit(cacheDir, ["init", "--bare", store]);
  if (!init.ok) throw new Error(`初始化隔离 Git 存储失败：${init.stderr.trim()}`);
  const commonRes = runGit(input.repoRoot, ["rev-parse", "--git-common-dir"]);
  const commonDir = commonRes.ok ? path.resolve(input.repoRoot, commonRes.stdout.trim()) : path.join(input.repoRoot, ".git");
  const hostObjects = path.join(commonDir, "objects");
  if (existsSync(hostObjects)) {
    mkdirSync(path.join(store, "objects", "info"), { recursive: true });
    writeFileSync(path.join(store, "objects", "info", "alternates"), `${hostObjects}\n`, "utf8");
  }
  const hostExclude = path.join(commonDir, "info", "exclude");
  const excludeBody = existsSync(hostExclude) ? readFileSync(hostExclude, "utf8") : "";
  mkdirSync(path.join(store, "info"), { recursive: true });
  const sep = excludeBody && !excludeBody.endsWith("\n") ? "\n" : "";
  writeFileSync(path.join(store, "info", "exclude"), `${excludeBody}${excludeBody.includes(".omp-rails/") ? "" : `${sep}.omp-rails/\n`}`, "utf8");
  const isDirty = Boolean(input.dirtyInputs) || !input.headSha;
  const baseCommit = isDirty
    ? sealDirtyGitBaseline(input.repoRoot, cacheDir, store, support.isCowVolume, input.headSha, input.dirtyInputs?.gitFiles ?? [])
    : input.headSha!;
  const ompGlobs = loadCowIgnoreGlobs(input.repoRoot, [".ompignore"]);
  const inputEdits = (input.dirtyInputs?.edits ?? []).filter((f) => !ompGlobs.length || !matchesGlobList(f, ompGlobs));
  const meta: GitRunMeta = {
    targetRoot: safeRealpath(input.repoRoot), isCowVolume: support.isCowVolume, isProjectTrusted: input.isProjectTrusted,
    inputEdits, ...(!isDirty ? { hostBaseCommit: baseCommit } : {}),
  };
  writeFileAtomic(gitMetaPath(cacheDir), JSON.stringify(meta));
  return { baseCommit, cacheDir, isCowVolume: support.isCowVolume };
}

export function attachGitIsoWorkspace(input: {
  cacheDir: string; kind: "step" | "clean" | "verify" | "integrate"; id: string; baseCommit: string; skipFullClone?: boolean;
}): WorktreeHandle {
  assertAllowedCowCacheDir(input.cacheDir);
  const store = gitStorePath(input.cacheDir), meta = readGitRunMeta(input.cacheDir);
  const safeId = input.id.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 48);
  const leaf = input.kind === "step" ? `step-${safeId}` : `${input.kind}-${safeId}-${randomUUID().slice(0, 8)}`;
  const worktreePath = input.kind === "step"
    ? path.join(input.cacheDir, "steps", safeId, "work")
    : path.join(input.cacheDir, "_internal", leaf);
  safeRemoveTree(worktreePath);
  safeRemoveTree(path.join(store, "worktrees", leaf));
  const needsFull = input.kind !== "integrate" && !input.skipFullClone;
  const stripSecrets = !meta.isProjectTrusted;
  if (needsFull && meta.isCowVolume && meta.targetRoot && cloneWorkspaceTreeCow(meta.targetRoot, worktreePath, { stripSecrets })) {
    wireDetachedWorktreeMeta(store, leaf, worktreePath, input.baseCommit);
    const reset = runGit(worktreePath, ["reset", "--hard", input.baseCommit]);
    if (!reset.ok) throw new Error(`同步隔离副本代码基线失败：${reset.stderr.trim()}`);
    const clean = runGit(worktreePath, ["clean", "-fd"]);
    if (!clean.ok) throw new Error(`清理隔离副本未受管差异失败：${clean.stderr.trim()}`);
  } else {
    mkdirSync(path.dirname(worktreePath), { recursive: true });
    const add = runGit(store, ["worktree", "add", "--detach", "--force", worktreePath, input.baseCommit]);
    if (!add.ok) throw new Error(`Failed to create isolated ${input.kind} worktree: ${add.stderr.trim()}`);
    if (needsFull && meta.targetRoot) bridgeIgnoredEntries(meta.targetRoot, worktreePath, listGitIgnoredRoots(meta.targetRoot), { stripSecrets });
  }
  return { worktreePath, branchName: input.kind === "step" ? "" : `/_internal/${input.kind}/${leaf}`, baseCommit: input.baseCommit };
}

export function removeGitIsoWorkspace(cacheDir: string, worktreePath?: string): void {
  if (!cacheDir || !worktreePath || !isAllowedCowCacheDir(cacheDir) || !safeLstat(worktreePath)) return;
  const realWork = safeRealpath(worktreePath);
  if (!realWork.startsWith(safeRealpath(cacheDir) + path.sep)) return;
  const dotGit = path.join(realWork, ".git");
  if (safeLstat(dotGit)?.isFile()) {
    try {
      const target = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
      if (target) {
        const metaAbs = path.resolve(realWork, target), wtRoot = safeRealpath(path.join(gitStorePath(cacheDir), "worktrees"));
        if (safeRealpath(metaAbs).startsWith(wtRoot + path.sep)) safeRemoveTree(metaAbs);
      }
    } catch (err) { void err; }
  }
  safeRemoveTree(realWork);
}

export const cleanupGitIsoRun = (cacheDir?: string): void => removeCacheRunDir(cacheDir);

function isDiskEntryMatchingGitBase(repoRoot: string, store: string, baseCommit: string, rel: string): boolean {
  if (hasSymlinkAncestor(repoRoot, rel)) return false;
  const tree = runGitBuffer(store, ["--literal-pathspecs", "ls-tree", "-z", baseCommit, "--", rel]);
  if (!tree.ok) return false;
  const raw = tree.stdout.toString("utf8").replace(/\0$/, "");
  const liveAbs = path.join(repoRoot, rel), st = safeLstat(liveAbs);
  if (!raw) return !st;
  if (!st) return false;
  const mode = raw.slice(0, 6);
  if (mode === "120000") {
    if (!st.isSymbolicLink()) return false;
    const blob = readGitBlobAtCommit(store, baseCommit, rel);
    try {
      const target = blob?.toString("utf8"), rawLink = readlinkSync(liveAbs);
      return Boolean(target !== undefined && (rawLink === target || normalizeInRootSymlink(repoRoot, rel, rawLink) === target));
    } catch { return false; }
  }
  if (!st.isFile()) return false;
  const blob = readGitBlobAtCommit(store, baseCommit, rel);
  return Boolean(blob && blob.equals(readFileSync(liveAbs)));
}

export function checkGitIsoBaselineDrift(repoRoot: string, cacheDir: string, baseCommit: string, files: readonly string[]): string[] {
  const meta = readGitRunMeta(cacheDir), store = gitStorePath(cacheDir);
  if (!existsSync(store)) return [...files];
  return [...new Set([...files, ...meta.inputEdits])]
    .filter((rel) => !isDiskEntryMatchingGitBase(repoRoot, store, baseCommit, rel))
    .sort();
}

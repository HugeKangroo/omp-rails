import { randomUUID } from "node:crypto";
import {
  chmodSync, constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync,
  renameSync, rmdirSync, rmSync, symlinkSync,
} from "node:fs";
import path from "node:path";
import {
  hasSymlinkAncestor, isProtectedRepoRelPath, normalizeRelPath, parentEscapesWorkspace,
  pruneEmptyParents, readSortedDirEntries, SAFE_RUN_ID_RE, safeLstat, safeRealpath, safeRemoveTree, writeFileAtomic,
} from "../core/paths.ts";
import { readJsonRecord } from "../core/settings.ts";
import {
  captureCowManifest, COPY_MAX_BYTES, COPY_MAX_FILES, COW_MAX_FILES, cowCheckBaselineDrift,
  cowSnapshotExists, cowSnapshotManifestPath, cowSnapshotTreePath,
  diffCowManifests, ensureManifestEntryHash, hashFileStreaming,
  MAX_SCOPED_ANCESTOR_FILES, MAX_VERIFIED_HASH_BYTES, readCowSnapshotManifest, resolveCowTargetRoot, scopedAncestorFiles, SMALL_EAGER_HASH_BYTES,
  unmergedPath, type CowLimits, type CowManifest, type CowManifestDiff, type CowManifestEntry,
} from "./cow-manifest.ts";
import {
  assertAllowedCowCacheDir, bridgeIgnoredEntries, cloneWorkspaceTreeCow, collectIgnoredRootEntries,
  detectCowSupport, isAllowedCowCacheDir, isIgnoredCowPath, loadCowIgnoreGlobs, removeCacheRunDir, resolveCowProjectCacheBase,
} from "./iso-clone.ts";
import type { CommitStepResult, WorktreeHandle } from "./worktree.ts";

export interface CowRunMeta { targetRoot: string; ignoreGlobs: string[]; isCowVolume: boolean; isProjectTrusted?: boolean; }
export interface CowPreparedApply { cacheDir: string; candidateRef: string; diff: CowManifestDiff; }
const metaPath = (cacheDir: string): string => path.join(cacheDir, "meta.json");
const initStatsPath = (workDir: string): string => path.join(path.dirname(workDir), "init-stats.json");
interface BigFileStat { ino: string; ctimeNs: string; mtimeMs: number; size: number; }
interface StepInitStats { createdAt: number; baseRef: string; files: Record<string, BigFileStat>; }

export function probeCowWorkspace(cwd: string, scopeDir?: string): {
  ok: true; root: string; scopeRel?: string; cacheBase: string; isCowVolume: boolean; limits: CowLimits;
} | { ok: false; error: string } {
  const resolved = resolveCowTargetRoot(cwd, scopeDir);
  if (!resolved.ok) return resolved;
  const cacheBase = resolveCowProjectCacheBase(resolved.root);
  const support = detectCowSupport(resolved.root, cacheBase);
  if (!support.writable) return { ok: false, error: `隔离缓存目录不可写（${cacheBase}），无法启用本地隔离写；请检查权限或设置 OMP_RAILS_WORKSPACE_CACHE_DIR。` };
  const limits: CowLimits = support.isCowVolume ? { maxFiles: COW_MAX_FILES } : { maxFiles: COPY_MAX_FILES, maxBytes: COPY_MAX_BYTES };
  return { ok: true, root: resolved.root, ...(resolved.scopeRel ? { scopeRel: resolved.scopeRel } : {}), cacheBase, isCowVolume: support.isCowVolume, limits };
}
const CLONE_TREE = { recursive: true, mode: constants.COPYFILE_FICLONE, preserveTimestamps: true, verbatimSymlinks: true };
function saveSnapshot(cacheDir: string, ref: string, { directories, ...manifest }: ReturnType<typeof captureCowManifest>): void {
  const root = cowSnapshotTreePath(cacheDir, ref);
  cpSync(manifest.root, root, {
    ...CLONE_TREE,
    filter: (src, dst) => {
      if (src === manifest.root) return true;
      const rel = normalizeRelPath(path.relative(manifest.root, src)), entry = manifest.entries[rel];
      if (entry?.kind === "symlink") { symlinkSync(entry.symlinkTarget!, dst); return false; }
      const st = lstatSync(src);
      return st.isDirectory() ? directories.has(rel) : st.isFile() && entry?.kind === "file";
    },
  });
  writeJsonAtomic(cowSnapshotManifestPath(cacheDir, ref), { ...manifest, root });
}
export function readRunMeta(cacheDir: string): CowRunMeta {
  const rec = readJsonRecord(metaPath(cacheDir)) as Partial<CowRunMeta> | null;
  return rec && typeof rec.targetRoot === "string" && Array.isArray(rec.ignoreGlobs)
    ? { targetRoot: rec.targetRoot, ignoreGlobs: rec.ignoreGlobs, isCowVolume: rec.isCowVolume === true, isProjectTrusted: rec.isProjectTrusted !== false }
    : { targetRoot: "", ignoreGlobs: [], isCowVolume: false, isProjectTrusted: false };
}
const writeJsonAtomic = (dest: string, data: unknown): void => writeFileAtomic(dest, JSON.stringify(data));
export function cowCaptureBaseline(
  targetRoot: string, runId: string, options?: { limits?: CowLimits; gitFiles?: string[]; edits?: string[]; isProjectTrusted?: boolean },
): { baseCommit: string; cacheDir: string; isCowVolume: boolean } {
  if (!SAFE_RUN_ID_RE.test(runId)) throw new Error(`非法的任务标识 "${runId}"，无法建立本地隔离快照。`);
  const support = probeCowWorkspace(targetRoot);
  if (!support.ok) throw new Error(support.error);
  const ignoreGlobs = loadCowIgnoreGlobs(targetRoot);
  const manifest = captureCowManifest(targetRoot, {
    limits: options?.limits ?? support.limits, gitFiles: options?.gitFiles,
    ignoreGlobs: options?.gitFiles ? loadCowIgnoreGlobs(targetRoot, [".ompignore"]) : ignoreGlobs,
  });
  const cacheDir = path.join(support.cacheBase, runId);
  assertAllowedCowCacheDir(cacheDir);
  if (existsSync(cacheDir)) safeRemoveTree(cacheDir);
  const inputEdits = options?.edits?.filter(file => manifest.entries[file] || !safeLstat(path.join(targetRoot, file)));
  saveSnapshot(cacheDir, "cow-base", { ...manifest, inputEdits });
  writeJsonAtomic(metaPath(cacheDir), {
    targetRoot, ignoreGlobs, isCowVolume: support.isCowVolume, isProjectTrusted: options?.isProjectTrusted !== false,
  } satisfies CowRunMeta);
  return { baseCommit: "cow-base", cacheDir, isCowVolume: support.isCowVolume };
}
function statBigFile(absPath: string): BigFileStat | null {
  try {
    const st = lstatSync(absPath, { bigint: true });
    if (!st.isFile()) return null;
    return { ino: String(st.ino), ctimeNs: String(st.ctimeNs), mtimeMs: Number(st.mtimeMs), size: Number(st.size) };
  } catch (err) { void err; return null; }
}
function captureStepBigFileStats(workDir: string, baseRef: string, manifest: CowManifest): void {
  const files: Record<string, BigFileStat> = {};
  for (const [rel, ent] of Object.entries(manifest.entries)) {
    if (ent.kind === "file" && (ent.size ?? 0) > SMALL_EAGER_HASH_BYTES) {
      const st = statBigFile(path.join(workDir, rel));
      if (st) files[rel] = st;
    }
  }
  if (Object.keys(files).length > 0) writeJsonAtomic(initStatsPath(workDir), { createdAt: Date.now(), baseRef, files } satisfies StepInitStats);
  else rmSync(initStatsPath(workDir), { force: true });
}
function collectMutatedBigFiles(workDir: string, workManifest: CowManifest, baseRef: string, isMerge: boolean): Set<string> {
  const out = new Set<string>();
  const init = !isMerge ? (readJsonRecord(initStatsPath(workDir)) as unknown as StepInitStats | null) : null;
  const forceAll = isMerge || !init || init.baseRef !== baseRef || Date.now() - init.createdAt < 25;
  for (const [rel, ent] of Object.entries(workManifest.entries)) {
    if (ent.kind !== "file" || (ent.size ?? 0) <= SMALL_EAGER_HASH_BYTES) continue;
    if (forceAll) { out.add(rel); continue; }
    const prev = init!.files[rel], cur = statBigFile(path.join(workDir, rel));
    if (!prev || !cur || prev.ino !== cur.ino || prev.ctimeNs !== cur.ctimeNs || prev.mtimeMs !== cur.mtimeMs || prev.size !== cur.size) out.add(rel);
  }
  return out;
}
function stageAncestorRegularFiles(
  repoRoot: string, stageRoot: string, scopeRel: string, ignoreGlobs: readonly string[], explicitFiles?: readonly string[],
): void {
  const copyFileSafe = (rel: string, maxBytes?: number): boolean => {
    if (hasSymlinkAncestor(repoRoot, rel)) return false;
    const src = path.join(repoRoot, rel), dst = path.join(stageRoot, rel), st = safeLstat(src);
    if (!st || !st.isFile() || st.isSymbolicLink() || (maxBytes !== undefined && st.size > maxBytes) || safeLstat(dst)) return false;
    mkdirSync(path.dirname(dst), { recursive: true });
    try { copyFileSync(src, dst, constants.COPYFILE_FICLONE); return true; } catch (err) { void err; return false; }
  };
  if (explicitFiles) { for (const rel of explicitFiles) copyFileSafe(rel); return; }
  let count = 0;
  for (const rel of scopedAncestorFiles(repoRoot, scopeRel, ignoreGlobs)) {
    if (copyFileSafe(rel, SMALL_EAGER_HASH_BYTES)) count += 1;
    if (count >= MAX_SCOPED_ANCESTOR_FILES) break;
  }
}
function collectTrackedDirs(manifest: CowManifest): Set<string> {
  const dirs = new Set<string>();
  for (const rel of Object.keys(manifest.entries)) {
    let cur = path.posix.dirname(rel);
    while (cur && cur !== ".") { dirs.add(cur); cur = path.posix.dirname(cur); }
  }
  return dirs;
}
function syncClonedManagedTree(workDir: string, srcTree: string, baseManifest: CowManifest, ignoreGlobs: readonly string[]): void {
  const walk = (absDir: string, relDir: string): void => {
    for (const ent of readSortedDirEntries(absDir)) {
      const rel = normalizeRelPath(relDir ? `${relDir}/${ent.name}` : ent.name), abs = path.join(absDir, ent.name);
      const isDir = ent.isDirectory();
      if (isIgnoredCowPath(rel, ent.name, isDir, ignoreGlobs)) continue;
      if (isDir) {
        walk(abs, rel);
        if (!safeLstat(path.join(srcTree, rel))?.isDirectory()) {
          try { if (safeLstat(abs)?.isDirectory() && readSortedDirEntries(abs).length === 0) rmdirSync(abs); } catch (err) { void err; }
        }
        continue;
      }
      if (!baseManifest.entries[rel]) rmSync(abs, { force: true });
    }
  };
  walk(workDir, "");
  for (const [rel, ent] of Object.entries(baseManifest.entries)) copyEntryInto(srcTree, workDir, rel, ent);
}
export function cowCreateWorkspace(input: {
  cacheDir: string; kind: "step" | "clean" | "verify" | "integrate"; id: string; baseRef: string;
  scopeRel?: string; repoRoot?: string;
}): WorktreeHandle {
  assertAllowedCowCacheDir(input.cacheDir);
  const srcTree = cowSnapshotTreePath(input.cacheDir, input.baseRef);
  if (!existsSync(srcTree)) throw new Error(`CoW 快照 "${input.baseRef}" 缺失，无法创建隔离工作区。`);
  const safeId = input.id.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 48);
  const rawBase = input.kind === "step"
    ? path.join(input.cacheDir, "steps", safeId, "work")
    : path.join(input.cacheDir, "_internal", `${input.kind}-${safeId}-${randomUUID().slice(0, 8)}`);
  const scopedStage = (input.kind === "clean" || input.kind === "verify") && Boolean(input.scopeRel) && !isProtectedRepoRelPath(input.scopeRel!);
  const worktreePath = scopedStage ? path.join(rawBase, input.scopeRel!) : rawBase;
  if (input.kind === "step" && safeLstat(worktreePath)) { safeRemoveTree(worktreePath); rmSync(unmergedPath(worktreePath), { force: true }); }
  const meta = readRunMeta(input.cacheDir), stripSecrets = meta.isProjectTrusted === false;
  const baseManifest = readCowSnapshotManifest(input.cacheDir, input.baseRef);
  if (scopedStage && input.repoRoot) {
    const rootIgnore = loadCowIgnoreGlobs(input.repoRoot);
    stageAncestorRegularFiles(input.repoRoot, rawBase, input.scopeRel!, rootIgnore);
    bridgeIgnoredEntries(input.repoRoot, rawBase, collectIgnoredRootEntries(input.repoRoot, rootIgnore), { stripSecrets });
  }
  const clonedFull = input.kind !== "integrate" && meta.isCowVolume && Boolean(meta.targetRoot) && existsSync(meta.targetRoot)
    && cloneWorkspaceTreeCow(meta.targetRoot, worktreePath, { stripSecrets });
  if (clonedFull) syncClonedManagedTree(worktreePath, srcTree, baseManifest, meta.ignoreGlobs);
  else {
    cpSync(srcTree, worktreePath, CLONE_TREE);
    if (meta.targetRoot && existsSync(meta.targetRoot) && input.kind !== "integrate") {
      const ignoredRels = collectIgnoredRootEntries(meta.targetRoot, meta.ignoreGlobs, collectTrackedDirs(baseManifest));
      bridgeIgnoredEntries(meta.targetRoot, worktreePath, ignoredRels, { stripSecrets });
    }
  }
  if (input.kind === "step") captureStepBigFileStats(worktreePath, input.baseRef, baseManifest);
  return {
    worktreePath, ...(scopedStage ? { stageRoot: rawBase } : {}),
    branchName: input.kind === "step" ? "" : `/_internal/${input.kind}/${safeId}`, baseCommit: input.baseRef,
  };
}
export function cowListIgnoredInWorkspace(cacheDir: string, workDir: string, maxFiles = 2048): string[] {
  if (!cacheDir || !isAllowedCowCacheDir(cacheDir)) return [];
  const ignoreGlobs = readRunMeta(cacheDir).ignoreGlobs, out: string[] = [];
  const walk = (absDir: string, relDir: string, underIgnored: boolean): void => {
    if (out.length >= maxFiles) return;
    for (const ent of readSortedDirEntries(absDir)) {
      if (out.length >= maxFiles) break;
      const low = ent.name.toLowerCase();
      if (!underIgnored && (low === ".git" || low === ".omp-rails" || low === "node_modules")) continue;
      const rel = normalizeRelPath(relDir ? `${relDir}/${ent.name}` : ent.name);
      const ignored = underIgnored || isIgnoredCowPath(rel, ent.name, ent.isDirectory(), ignoreGlobs);
      if (ent.isDirectory()) walk(path.join(absDir, ent.name), rel, ignored);
      else if (ignored) out.push(rel);
    }
  };
  if (existsSync(workDir)) walk(workDir, "", false);
  return out;
}
export function cowSealStepChanges(cacheDir: string, workDir: string, baseRef: string, isMerge = false): CommitStepResult {
  assertAllowedCowCacheDir(cacheDir);
  const meta = readRunMeta(cacheDir);
  const baseManifest = readCowSnapshotManifest(cacheDir, baseRef);
  const workManifest = captureCowManifest(workDir, { ignoreGlobs: meta.ignoreGlobs, base: baseManifest });
  const forceHash = collectMutatedBigFiles(workDir, workManifest, baseRef, isMerge);
  const diff = diffCowManifests(cowSnapshotTreePath(cacheDir, baseRef), baseManifest, workDir, workManifest, forceHash);
  if (diff.changedFiles.length === 0 && !isMerge) return { changedFiles: [] };
  for (const [rel, ent] of Object.entries(workManifest.entries)) {
    const bEnt = baseManifest.entries[rel];
    if (ent.kind === "file" && bEnt?.dirty && !ent.sha256) ent.dirty = true;
  }
  for (const rel of [...diff.added, ...diff.modified]) {
    const ent = workManifest.entries[rel];
    if (ent && !ensureManifestEntryHash(workDir, rel, ent, MAX_VERIFIED_HASH_BYTES) && ent.kind === "file") ent.dirty = true;
  }
  const snapId = `cow-${randomUUID().slice(0, 8)}`;
  saveSnapshot(cacheDir, snapId, workManifest);
  rmSync(unmergedPath(workDir), { force: true });
  return { commitSha: snapId, changedFiles: diff.changedFiles, ...(isMerge ? { isMergeCommit: true } : {}) };
}
function assertSafeTargetPath(dstRoot: string, rel: string): void {
  if (hasSymlinkAncestor(dstRoot, rel)) throw new Error(`拒绝通过符号链接祖先路径写删：${rel}`);
  if (parentEscapesWorkspace(dstRoot, normalizeRelPath(rel))) throw new Error(`目标路径越界工作区：${rel}`);
}
export function copyEntryInto(
  srcRoot: string, dstRoot: string, rel: string, entry: CowManifestEntry | undefined,
  apply?: { beforeWrite: (rel: string) => void; touched: Set<string> },
): void {
  assertSafeTargetPath(dstRoot, rel);
  const dst = path.join(dstRoot, rel);
  if (!entry) {
    apply?.beforeWrite(rel);
    rmSync(dst, { recursive: !apply, force: !apply });
    apply?.touched.add(rel);
    return;
  }
  mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  try {
    if (entry.kind === "symlink" && typeof entry.symlinkTarget === "string") symlinkSync(entry.symlinkTarget, tmp);
    else {
      copyFileSync(path.join(srcRoot, rel), tmp, constants.COPYFILE_FICLONE);
      if (typeof entry.mode === "number") chmodSync(tmp, entry.mode);
    }
    apply?.beforeWrite(rel);
    if (lstatSync(dst, { throwIfNoEntry: false })?.isDirectory()) {
      if (apply) rmdirSync(dst);
      else rmSync(dst, { recursive: true });
      apply?.touched.add(rel);
    }
    renameSync(tmp, dst);
    apply?.touched.add(rel);
  } catch (err) { rmSync(tmp, { force: true }); throw err; }
}
export function cowIsWorkspaceCleanAt(cacheDir: string, verifyDir: string, expectedRef?: string): boolean {
  if (!expectedRef || !cowSnapshotExists(cacheDir, expectedRef)) return false;
  const base = readCowSnapshotManifest(cacheDir, expectedRef);
  const cur = captureCowManifest(verifyDir, { ignoreGlobs: readRunMeta(cacheDir).ignoreGlobs, base });
  return diffCowManifests(cowSnapshotTreePath(cacheDir, expectedRef), base, verifyDir, cur).changedFiles.length === 0;
}
function findTamperedCandidateError(candTree: string, candManifest: CowManifest, diff: CowManifestDiff): string | undefined {
  const bad: string[] = [];
  for (const rel of [...diff.added, ...diff.modified]) {
    const ent = candManifest.entries[rel];
    if (!ent || ent.kind !== "file") continue;
    const abs = path.join(candTree, rel), st = safeLstat(abs);
    if (!st || !st.isFile() || st.size !== ent.size || (ent.sha256 && hashFileStreaming(abs, MAX_VERIFIED_HASH_BYTES) !== ent.sha256)) bad.push(rel);
  }
  return bad.length > 0 ? `候选快照内容在校验后发生变化（${bad.join(", ")}），已阻止写回，请重新复验。` : undefined;
}
export function cowPrepareApply(
  targetRoot: string, cacheDir: string, baseRef: string, candidateRef: string,
): { ok: boolean; appliedFiles: string[]; cowApply?: CowPreparedApply; error?: string } {
  if (!cowSnapshotExists(cacheDir, baseRef) || !cowSnapshotExists(cacheDir, candidateRef)) {
    return { ok: false, appliedFiles: [], error: "候选隔离快照已缺失，无法安全写回主目录。" };
  }
  const bTree = cowSnapshotTreePath(cacheDir, baseRef), cTree = cowSnapshotTreePath(cacheDir, candidateRef);
  const candManifest = readCowSnapshotManifest(cacheDir, candidateRef);
  const diff = diffCowManifests(bTree, readCowSnapshotManifest(cacheDir, baseRef), cTree, candManifest);
  if (diff.changedFiles.length === 0) return { ok: true, appliedFiles: [], cowApply: { cacheDir, candidateRef, diff } };
  const tamperedError = findTamperedCandidateError(cTree, candManifest, diff);
  if (tamperedError) return { ok: false, appliedFiles: [], error: tamperedError };
  const drifted = cowCheckBaselineDrift(targetRoot, cacheDir, baseRef, diff.changedFiles);
  if (drifted.length > 0) return { ok: false, appliedFiles: [], error: `任务输入或原件已变化（${drifted.join(", ")}），已阻止直接写回。请核对或基于最新文件重跑。` };
  return { ok: true, appliedFiles: diff.changedFiles, cowApply: { cacheDir, candidateRef, diff } };
}
export function cowApplyPrepared(targetRoot: string, prepared: CowPreparedApply, beforeWrite: (rel: string) => void) {
  const touched = new Set<string>();
  try {
    const candTree = cowSnapshotTreePath(prepared.cacheDir, prepared.candidateRef), candManifest = readCowSnapshotManifest(prepared.cacheDir, prepared.candidateRef);
    const tamperedError = findTamperedCandidateError(candTree, candManifest, prepared.diff);
    if (tamperedError) return { ok: false, touched, error: tamperedError };
    for (const rel of [...prepared.diff.deleted].sort((a, b) => b.length - a.length)) {
      copyEntryInto(candTree, targetRoot, rel, undefined, { beforeWrite, touched });
      pruneEmptyParents(targetRoot, rel);
    }
    for (const rel of [...prepared.diff.added, ...prepared.diff.modified].sort()) {
      copyEntryInto(candTree, targetRoot, rel, candManifest.entries[rel], { beforeWrite, touched });
    }
    return { ok: true, touched };
  } catch (err) { return { ok: false, touched, error: err instanceof Error ? err.message : String(err) }; }
}
export function cowRemoveWorkspace(cacheDir: string, workDir?: string): void {
  if (!cacheDir || !workDir || !isAllowedCowCacheDir(cacheDir) || !safeLstat(workDir)) return;
  const realWork = safeRealpath(workDir);
  if (realWork.startsWith(safeRealpath(cacheDir) + path.sep)) safeRemoveTree(realWork);
}
export const cowCleanupRun = (cacheDir?: string): void => removeCacheRunDir(cacheDir);

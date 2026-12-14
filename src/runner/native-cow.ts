import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync,
  readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  hasSymlinkAncestor, isProtectedRepoRelPath, normalizeRelPath,
  pruneEmptyParents, resolveSafeTargetRealpath, SAFE_RUN_ID_RE, safeLstat, safeRealpath, writeFileAtomic,
} from "../core/paths.ts";
import {
  captureCowManifest, COPY_MAX_BYTES, COPY_MAX_FILES, COW_MAX_FILES, cowCheckBaselineDrift,
  cowListIgnoredFiles, cowSnapshotExists, cowSnapshotManifestPath, cowSnapshotTreePath,
  diffCowManifests, ensureManifestEntryHash, hashFileStreaming, isIgnoredCowPath, loadCowIgnoreGlobs,
  MAX_VERIFIED_HASH_BYTES, normalizeInRootSymlink, readCowSnapshotManifest, resolveCowTargetRoot, SMALL_EAGER_HASH_BYTES,
  type CowLimits, type CowManifest, type CowManifestDiff, type CowManifestEntry,
} from "./cow-manifest.ts";
import { cowListPendingConflictMarkers, runCowMergeSnapshots, unmergedPath } from "./cow-merge.ts";
import type { CommitStepResult, MergeResult, WorktreeHandle } from "./worktree.ts";

export {
  cowBuildPreview, cowCheckBaselineDrift, cowFindUnresolvedConflicts,
  cowListChangedFilesBetween, cowSnapshotExists, cowSnapshotTreePath,
} from "./cow-manifest.ts";
export { cowListPendingConflictMarkers } from "./cow-merge.ts";
export interface CowRunMeta { targetRoot: string; ignoreGlobs: string[]; isCowVolume: boolean; }
export interface CowPreparedApply { cacheDir: string; candidateRef: string; diff: CowManifestDiff; }
const metaPath = (cacheDir: string): string => path.join(cacheDir, "meta.json");
const initStatsPath = (workDir: string): string => path.join(path.dirname(workDir), "init-stats.json");
interface BigFileStat { ino: string; ctimeNs: string; mtimeMs: number; size: number; }
interface StepInitStats { createdAt: number; baseRef: string; files: Record<string, BigFileStat>; }
export function resolveCowProjectCacheBase(targetRoot: string): string {
  const realTarget = safeRealpath(targetRoot);
  const hash = new Bun.CryptoHasher("sha256").update(realTarget).digest("hex").slice(0, 12);
  const override = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR?.trim();
  if (override) return path.join(safeRealpath(path.resolve(override)), hash);
  if (process.platform === "win32") {
    const tRoot = path.parse(realTarget).root.toLowerCase();
    if (tRoot && tRoot !== path.parse(homedir()).root.toLowerCase()) return path.join(path.parse(realTarget).root, ".omp-rails-cache", hash);
  }
  return path.join(safeRealpath(path.join(homedir(), ".omp", "rails-workspaces")), hash);
}
export function isAllowedCowCacheDir(cacheDir: string): boolean {
  if (!cacheDir || !path.isAbsolute(cacheDir)) return false;
  const roots = [safeRealpath(path.join(homedir(), ".omp", "rails-workspaces"))];
  const override = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR?.trim();
  if (override) roots.push(safeRealpath(path.resolve(override)));
  for (const root of new Set(roots)) {
    const safe = resolveSafeTargetRealpath(root, cacheDir, root);
    if (safe.escapesWorkspace || !safe.relPath) continue;
    const parts = safe.relPath.split("/").filter(Boolean);
    if (parts.length === 2 && /^[a-f0-9]{12}$/.test(parts[0]!) && SAFE_RUN_ID_RE.test(parts[1]!)) return true;
  }
  const realDir = safeRealpath(cacheDir);
  return process.platform === "win32" && /^[a-zA-Z]:\\\.omp-rails-cache\\[a-f0-9]{12}\\[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(realDir);
}
function assertAllowedCowCacheDir(cacheDir: string): void {
  if (!isAllowedCowCacheDir(cacheDir)) throw new Error(`拒绝访问越界隔离缓存目录：${cacheDir}`);
}
function detectCowSupport(targetRoot: string, cacheBase: string): { writable: boolean; isCowVolume: boolean } {
  const probeA = path.join(cacheBase, `.cow-probe-${process.pid}-${Date.now()}-${randomUUID().slice(0, 4)}`);
  const probeB = `${probeA}-b`;
  try { mkdirSync(cacheBase, { recursive: true }); writeFileSync(probeA, "x", "utf8"); }
  catch (err) { void err; return { writable: false, isCowVolume: false }; }
  try {
    if (process.env.OMP_RAILS_FORCE_NON_COW === "1") return { writable: true, isCowVolume: false };
    const sameVol = process.platform === "win32"
      ? path.parse(safeRealpath(targetRoot)).root.toLowerCase() === path.parse(safeRealpath(cacheBase)).root.toLowerCase()
      : statSync(targetRoot).dev === statSync(cacheBase).dev;
    if (!sameVol) return { writable: true, isCowVolume: false };
    copyFileSync(probeA, probeB, constants.COPYFILE_FICLONE_FORCE);
    return { writable: true, isCowVolume: true };
  } catch (err) { void err; return { writable: true, isCowVolume: false }; }
  finally { rmSync(probeA, { force: true }); rmSync(probeB, { force: true }); }
}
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
function cloneTreeFiltered(srcDir: string, dstDir: string, ignoreGlobs: readonly string[], isCowVolume: boolean, prefiltered: boolean): void {
  mkdirSync(dstDir, { recursive: true });
  if (prefiltered && isCowVolume && ignoreGlobs.length === 0 && (process.platform === "darwin" || process.platform === "linux")) {
    const args = process.platform === "darwin" ? ["-cRp", `${srcDir}/.`, dstDir] : ["-a", "--reflink=auto", `${srcDir}/.`, dstDir];
    const res = spawnSync("cp", args, { encoding: "utf8" });
    if (res.status === 0 && !res.error) return;
  }
  const walk = (curSrc: string, curDst: string, relDir: string): void => {
    for (const ent of readdirSync(curSrc, { withFileTypes: true })) {
      const rel = normalizeRelPath(relDir ? `${relDir}/${ent.name}` : ent.name);
      if (!prefiltered && isIgnoredCowPath(rel, ent.name, ent.isDirectory(), ignoreGlobs)) continue;
      const sPath = path.join(curSrc, ent.name), dPath = path.join(curDst, ent.name);
      if (ent.isDirectory()) { mkdirSync(dPath, { recursive: true }); walk(sPath, dPath, rel); }
      else if (ent.isSymbolicLink()) {
        const raw = readlinkSync(sPath);
        symlinkSync(prefiltered ? raw : normalizeInRootSymlink(srcDir, rel, raw), dPath);
      } else if (ent.isFile()) {
        const st = lstatSync(sPath);
        copyFileSync(sPath, dPath, constants.COPYFILE_FICLONE);
        try { chmodSync(dPath, st.mode & 0o777); } catch (err) { void err; }
        try { utimesSync(dPath, st.atime, st.mtime); } catch (err) { void err; }
      }
    }
  };
  if (existsSync(srcDir)) walk(srcDir, dstDir, "");
}
function readRunMeta(cacheDir: string): CowRunMeta {
  try { return JSON.parse(readFileSync(metaPath(cacheDir), "utf8")) as CowRunMeta; }
  catch (err) { void err; return { targetRoot: "", ignoreGlobs: [], isCowVolume: false }; }
}
const writeJsonAtomic = (dest: string, data: unknown): void => writeFileAtomic(dest, JSON.stringify(data));
export function cowCaptureBaseline(
  targetRoot: string, runId: string, options?: { limits?: CowLimits },
): { baseCommit: string; cacheDir: string; isCowVolume: boolean } {
  if (!SAFE_RUN_ID_RE.test(runId)) throw new Error(`非法的任务标识 "${runId}"，无法建立本地隔离快照。`);
  const cacheBase = resolveCowProjectCacheBase(targetRoot);
  const support = detectCowSupport(targetRoot, cacheBase);
  if (!support.writable) throw new Error(`隔离缓存目录不可写（${cacheBase}），无法建立本地隔离快照。`);
  const limits = options?.limits ?? (support.isCowVolume ? { maxFiles: COW_MAX_FILES } : { maxFiles: COPY_MAX_FILES, maxBytes: COPY_MAX_BYTES });
  const ignoreGlobs = loadCowIgnoreGlobs(targetRoot);
  const manifest = captureCowManifest(targetRoot, { limits, ignoreGlobs });
  const cacheDir = path.join(cacheBase, runId);
  assertAllowedCowCacheDir(cacheDir);
  if (existsSync(cacheDir)) rmSync(cacheDir, { recursive: true, force: true });
  const baseTree = cowSnapshotTreePath(cacheDir, "cow-base");
  cloneTreeFiltered(targetRoot, baseTree, ignoreGlobs, support.isCowVolume, false);
  writeJsonAtomic(cowSnapshotManifestPath(cacheDir, "cow-base"), { ...manifest, root: baseTree });
  writeJsonAtomic(metaPath(cacheDir), { targetRoot, ignoreGlobs, isCowVolume: support.isCowVolume } satisfies CowRunMeta);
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
  let init: StepInitStats | null = null;
  if (!isMerge && existsSync(initStatsPath(workDir))) {
    try { init = JSON.parse(readFileSync(initStatsPath(workDir), "utf8")) as StepInitStats; } catch (err) { void err; }
  }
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
  const parts = normalizeRelPath(scopeRel).split("/").filter(Boolean);
  const dirs = [...parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/")).reverse(), ""];
  let count = 0;
  for (const relDir of dirs) {
    let ents;
    try { ents = readdirSync(relDir ? path.join(repoRoot, relDir) : repoRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
    catch (err) { void err; continue; }
    for (const ent of ents) {
      if (count >= 128 || !ent.isFile() || ent.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (!isIgnoredCowPath(rel, ent.name, false, ignoreGlobs) && copyFileSafe(rel, SMALL_EAGER_HASH_BYTES)) count += 1;
    }
  }
}
export function cowCreateWorkspace(input: {
  cacheDir: string; kind: "step" | "clean" | "verify" | "integrate"; id: string; baseRef: string;
  scopeRel?: string; repoRoot?: string; stageFiles?: readonly string[];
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
  if (input.kind === "step" && safeLstat(worktreePath)) { rmSync(worktreePath, { recursive: true, force: true }); rmSync(unmergedPath(worktreePath), { force: true }); }
  const meta = readRunMeta(input.cacheDir);
  if (scopedStage && input.repoRoot) stageAncestorRegularFiles(input.repoRoot, rawBase, input.scopeRel!, meta.ignoreGlobs, input.stageFiles);
  cloneTreeFiltered(srcTree, worktreePath, [], meta.isCowVolume, true);
  if (input.kind === "step") captureStepBigFileStats(worktreePath, input.baseRef, readCowSnapshotManifest(input.cacheDir, input.baseRef));
  return {
    worktreePath, ...(scopedStage ? { stageRoot: rawBase } : {}),
    branchName: input.kind === "step" ? "" : `/_internal/${input.kind}/${safeId}`, baseCommit: input.baseRef,
  };
}
export function cowListIgnoredInWorkspace(cacheDir: string, workDir: string): string[] {
  if (!cacheDir || !isAllowedCowCacheDir(cacheDir)) return [];
  return cowListIgnoredFiles(workDir, readRunMeta(cacheDir).ignoreGlobs);
}
export function cowSealStepChanges(cacheDir: string, workDir: string, baseRef: string, isMerge = false): CommitStepResult {
  assertAllowedCowCacheDir(cacheDir);
  const meta = readRunMeta(cacheDir);
  const baseManifest = readCowSnapshotManifest(cacheDir, baseRef);
  const workManifest = captureCowManifest(workDir, { ignoreGlobs: meta.ignoreGlobs });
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
  const snapId = `cow-${randomUUID().slice(0, 8)}`, snapTree = cowSnapshotTreePath(cacheDir, snapId);
  cloneTreeFiltered(workDir, snapTree, meta.ignoreGlobs, meta.isCowVolume, false);
  writeJsonAtomic(cowSnapshotManifestPath(cacheDir, snapId), { ...workManifest, root: snapTree });
  rmSync(unmergedPath(workDir), { force: true });
  return { commitSha: snapId, changedFiles: diff.changedFiles, ...(isMerge ? { isMergeCommit: true } : {}) };
}
function assertSafeTargetPath(dstRoot: string, rel: string): void {
  if (hasSymlinkAncestor(dstRoot, rel)) throw new Error(`拒绝通过符号链接祖先路径写删：${rel}`);
  const parent = path.posix.dirname(normalizeRelPath(rel));
  if (parent !== "." && resolveSafeTargetRealpath(dstRoot, parent).escapesWorkspace) throw new Error(`目标路径越界工作区：${rel}`);
}
function removeTargetEntry(dst: string, isDir: boolean, onTouch?: () => void): void {
  try {
    rmSync(dst, { force: true, recursive: isDir });
    onTouch?.();
  } catch (err) {
    if (isDir) onTouch?.();
    throw err;
  }
}
function copyEntryInto(srcRoot: string, dstRoot: string, rel: string, entry: CowManifestEntry | undefined, onTouch?: () => void): void {
  assertSafeTargetPath(dstRoot, rel);
  const dst = path.join(dstRoot, rel), cur = lstatSync(dst, { throwIfNoEntry: false });
  if (!entry) { if (cur) removeTargetEntry(dst, cur.isDirectory(), onTouch); return; }
  if (cur && (cur.isDirectory() || cur.isSymbolicLink() || entry.kind === "symlink")) removeTargetEntry(dst, cur.isDirectory(), onTouch);
  mkdirSync(path.dirname(dst), { recursive: true });
  if (entry.kind === "symlink" && typeof entry.symlinkTarget === "string") { symlinkSync(entry.symlinkTarget, dst); onTouch?.(); return; }
  const tmp = `${dst}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  try {
    copyFileSync(path.join(srcRoot, rel), tmp, constants.COPYFILE_FICLONE);
    if (typeof entry.mode === "number") { try { chmodSync(tmp, entry.mode); } catch (err) { void err; } }
    renameSync(tmp, dst);
    onTouch?.();
  } catch (err) { rmSync(tmp, { force: true }); throw err; }
}
export function cowMergeSnapshots(
  cacheDir: string, targetWorkDir: string, commonBaseRef: string, parentRefs: readonly string[], options: { keepConflicts?: boolean } = {},
): MergeResult {
  return runCowMergeSnapshots(
    {
      assertCache: assertAllowedCowCacheDir, readIgnoreGlobs: (dir) => readRunMeta(dir).ignoreGlobs,
      copyEntry: copyEntryInto, sealStep: cowSealStepChanges,
    },
    cacheDir, targetWorkDir, commonBaseRef, parentRefs, options,
  );
}
export function cowIsWorkspaceCleanAt(cacheDir: string, verifyDir: string, expectedRef?: string): boolean {
  if (!expectedRef || !cowSnapshotExists(cacheDir, expectedRef)) return false;
  const cur = captureCowManifest(verifyDir, { ignoreGlobs: readRunMeta(cacheDir).ignoreGlobs });
  return diffCowManifests(cowSnapshotTreePath(cacheDir, expectedRef), readCowSnapshotManifest(cacheDir, expectedRef), verifyDir, cur).changedFiles.length === 0;
}
function findTamperedCandidateFiles(candTree: string, candManifest: CowManifest, rels: readonly string[]): string[] {
  const bad: string[] = [];
  for (const rel of rels) {
    const ent = candManifest.entries[rel];
    if (!ent || ent.kind !== "file") continue;
    const abs = path.join(candTree, rel), st = safeLstat(abs);
    if (!st || !st.isFile() || st.size !== ent.size || (ent.sha256 && hashFileStreaming(abs, MAX_VERIFIED_HASH_BYTES) !== ent.sha256)) bad.push(rel);
  }
  return bad;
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
  const tampered = findTamperedCandidateFiles(cTree, candManifest, [...diff.added, ...diff.modified]);
  if (tampered.length > 0) return { ok: false, appliedFiles: [], error: `候选快照内容在校验后发生变化（${tampered.join(", ")}），已阻止写回，请重新复验。` };
  const drifted = cowCheckBaselineDrift(targetRoot, cacheDir, baseRef, diff.changedFiles);
  if (drifted.length > 0) {
    return { ok: false, appliedFiles: [], error: `目标目录在任务运行期间已有后续改动并与候选结果重叠（${drifted.join(", ")}），已阻止直接写回。请核对或基于最新文件重跑。` };
  }
  return { ok: true, appliedFiles: diff.changedFiles, cowApply: { cacheDir, candidateRef, diff } };
}
export function cowApplyPrepared(targetRoot: string, prepared: CowPreparedApply): { ok: boolean; touchedAny: boolean; error?: string } {
  let touchedAny = false;
  try {
    const candTree = cowSnapshotTreePath(prepared.cacheDir, prepared.candidateRef), candManifest = readCowSnapshotManifest(prepared.cacheDir, prepared.candidateRef);
    const tampered = findTamperedCandidateFiles(candTree, candManifest, [...prepared.diff.added, ...prepared.diff.modified]);
    if (tampered.length > 0) return { ok: false, touchedAny: false, error: `候选快照内容在校验后发生变化（${tampered.join(", ")}），已阻止写回，请重新复验。` };
    for (const rel of [...prepared.diff.deleted].sort((a, b) => b.length - a.length)) {
      assertSafeTargetPath(targetRoot, rel);
      const dst = path.join(targetRoot, rel), cur = lstatSync(dst, { throwIfNoEntry: false });
      if (cur) removeTargetEntry(dst, cur.isDirectory(), () => { touchedAny = true; });
      pruneEmptyParents(targetRoot, rel);
    }
    for (const rel of [...prepared.diff.added, ...prepared.diff.modified].sort()) {
      assertSafeTargetPath(targetRoot, rel);
      copyEntryInto(candTree, targetRoot, rel, candManifest.entries[rel], () => { touchedAny = true; });
    }
    return { ok: true, touchedAny };
  } catch (err) { return { ok: false, touchedAny, error: err instanceof Error ? err.message : String(err) }; }
}
export function cowRemoveWorkspace(cacheDir: string, workDir?: string): void {
  if (!cacheDir || !workDir || !isAllowedCowCacheDir(cacheDir) || !safeLstat(workDir)) return;
  const realWork = safeRealpath(workDir);
  if (realWork.startsWith(safeRealpath(cacheDir) + path.sep)) rmSync(realWork, { recursive: true, force: true });
}
export function cowCleanupRun(cacheDir?: string): void {
  if (cacheDir && existsSync(cacheDir) && isAllowedCowCacheDir(cacheDir)) rmSync(cacheDir, { recursive: true, force: true });
}

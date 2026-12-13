import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync,
  readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  findBlockingNonDirAncestor, hasSymlinkAncestor, isProtectedRepoRelPath, normalizeRelPath,
  pruneEmptyParents, resolveSafeTargetRealpath, SAFE_RUN_ID_RE, safeLstat, safeRealpath,
} from "../core/paths.ts";
import {
  captureCowManifest, COPY_MAX_BYTES, COPY_MAX_FILES, COW_MAX_FILES, cowCheckBaselineDrift,
  cowEntriesEqual, cowSnapshotExists, cowSnapshotManifestPath, cowSnapshotTreePath,
  diffCowManifests, isBinaryFile, isIgnoredCowPath, loadCowIgnoreGlobs, readCowSnapshotManifest,
  resolveCowTargetRoot, type CowLimits, type CowManifest, type CowManifestDiff, type CowManifestEntry,
} from "./cow-manifest.ts";
import type { CommitStepResult, MergeResult, WorktreeHandle } from "./worktree.ts";

export {
  cowBuildPreview, cowCheckBaselineDrift, cowFindUnresolvedConflicts,
  cowListChangedFilesBetween, cowSnapshotExists, cowSnapshotTreePath,
} from "./cow-manifest.ts";

export interface CowRunMeta { targetRoot: string; ignoreGlobs: string[]; isCowVolume: boolean; }
export interface CowPreparedApply { cacheDir: string; candidateRef: string; diff: CowManifestDiff; }
const CONFLICT_THEIRS_SUFFIX = ".omp-conflict-theirs";
const CONFLICT_DELETED_SUFFIX = ".omp-conflict-theirs-deleted";
const metaPath = (cacheDir: string): string => path.join(cacheDir, "meta.json");
const unmergedPath = (workDir: string): string => path.join(path.dirname(workDir), "unmerged.json");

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
  if (!cacheDir) return false;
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
      else if (ent.isSymbolicLink()) symlinkSync(readlinkSync(sPath), dPath);
      else if (ent.isFile()) {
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

function writeJsonAtomic(dest: string, data: unknown): void {
  mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data), "utf8");
  renameSync(tmp, dest);
}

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

export function cowCreateWorkspace(input: {
  cacheDir: string; kind: "step" | "clean" | "verify" | "integrate"; id: string; baseRef: string;
}): WorktreeHandle {
  assertAllowedCowCacheDir(input.cacheDir);
  const srcTree = cowSnapshotTreePath(input.cacheDir, input.baseRef);
  if (!existsSync(srcTree)) throw new Error(`CoW 快照 "${input.baseRef}" 缺失，无法创建隔离工作区。`);
  const safeId = input.id.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 48);
  const worktreePath = input.kind === "step"
    ? path.join(input.cacheDir, "steps", safeId, "work")
    : path.join(input.cacheDir, "_internal", `${input.kind}-${safeId}-${randomUUID().slice(0, 8)}`);
  if (input.kind === "step" && safeLstat(worktreePath)) { rmSync(worktreePath, { recursive: true, force: true }); rmSync(unmergedPath(worktreePath), { force: true }); }
  cloneTreeFiltered(srcTree, worktreePath, [], readRunMeta(input.cacheDir).isCowVolume, true);
  return { worktreePath, branchName: input.kind === "step" ? "" : `/_internal/${input.kind}/${safeId}`, baseCommit: input.baseRef };
}

export function cowListPendingConflictMarkers(workDir: string): string[] {
  const file = unmergedPath(workDir);
  if (!existsSync(file)) return [];
  try {
    const rec = JSON.parse(readFileSync(file, "utf8")) as { markers?: Array<{ rel: string; marker: string }> };
    return (rec.markers ?? [])
      .filter((m) => typeof m.marker === "string" && !isProtectedRepoRelPath(m.marker)
        && (hasSymlinkAncestor(workDir, m.marker) || Boolean(safeLstat(path.join(workDir, m.marker)))))
      .map((m) => m.rel).sort();
  } catch (err) { void err; return []; }
}

export function cowSealStepChanges(cacheDir: string, workDir: string, baseRef: string, isMerge = false): CommitStepResult {
  assertAllowedCowCacheDir(cacheDir);
  const meta = readRunMeta(cacheDir);
  const workManifest = captureCowManifest(workDir, { ignoreGlobs: meta.ignoreGlobs });
  const diff = diffCowManifests(cowSnapshotTreePath(cacheDir, baseRef), readCowSnapshotManifest(cacheDir, baseRef), workDir, workManifest);
  if (diff.changedFiles.length === 0 && !isMerge) return { changedFiles: [] };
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

function copyEntryInto(srcRoot: string, dstRoot: string, rel: string, entry: CowManifestEntry | undefined): void {
  assertSafeTargetPath(dstRoot, rel);
  const dst = path.join(dstRoot, rel), cur = lstatSync(dst, { throwIfNoEntry: false });
  if (!entry) { if (cur) rmSync(dst, { force: true, recursive: cur.isDirectory() }); return; }
  if (cur && (cur.isDirectory() || cur.isSymbolicLink() || entry.kind === "symlink")) rmSync(dst, { force: true, recursive: cur.isDirectory() });
  mkdirSync(path.dirname(dst), { recursive: true });
  if (entry.kind === "symlink" && typeof entry.symlinkTarget === "string") { symlinkSync(entry.symlinkTarget, dst); return; }
  const tmp = `${dst}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  copyFileSync(path.join(srcRoot, rel), tmp, constants.COPYFILE_FICLONE);
  if (typeof entry.mode === "number") { try { chmodSync(tmp, entry.mode); } catch (err) { void err; } }
  renameSync(tmp, dst);
}

function collectDirPrefixes(entries: Record<string, CowManifestEntry>): Set<string> {
  const prefixes = new Set<string>();
  for (const rel of Object.keys(entries)) {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i += 1) prefixes.add(parts.slice(0, i).join("/"));
  }
  return prefixes;
}

function hasPrefixCollision(rel: string, otherEntries: Record<string, CowManifestEntry>, otherPrefixes: ReadonlySet<string>): boolean {
  if (otherPrefixes.has(rel)) return true;
  const parts = rel.split("/");
  for (let i = 1; i < parts.length; i += 1) if (otherEntries[parts.slice(0, i).join("/")]) return true;
  return false;
}

function runThreeWayTextMerge(oursAbs: string, baseAbs: string | null, theirsAbs: string, cacheDir: string): { ok: boolean; content?: Buffer } {
  const emptyBase = baseAbs ? null : path.join(cacheDir, `.empty-base-${process.pid}-${randomUUID().slice(0, 6)}`);
  if (emptyBase) writeFileSync(emptyBase, "", "utf8");
  try {
    const res = spawnSync("git", ["merge-file", "-p", "-L", "ours", "-L", "base", "-L", "theirs", oursAbs, baseAbs ?? emptyBase!, theirsAbs], { maxBuffer: 32 * 1024 * 1024 });
    if (res.error) return { ok: false };
    const out = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? "");
    return res.status === 0 ? { ok: true, content: out } : (typeof res.status === "number" && res.status > 0 ? { ok: false, content: out } : { ok: false });
  } finally { if (emptyBase) rmSync(emptyBase, { force: true }); }
}

function pickSafeConflictMarkerRel(targetWorkDir: string, preferred: string, idx: number): string {
  const canUse = (rel: string): boolean => !hasSymlinkAncestor(targetWorkDir, rel)
    && !findBlockingNonDirAncestor(targetWorkDir, rel)
    && !safeLstat(path.join(targetWorkDir, rel))?.isDirectory();
  if (canUse(preferred)) return preferred;
  const flat = preferred.replaceAll("/", "__");
  const inDir = `.omp-conflicts/${flat}`;
  return canUse(inDir) ? inDir : `.omp-conflict-${idx}-${flat}`;
}

function stageNonTextConflictMarker(
  targetWorkDir: string, theirsTree: string, rel: string, theirsEnt: CowManifestEntry | undefined, markers: Array<{ rel: string; marker: string }>,
): void {
  const preferred = theirsEnt ? `${rel}${CONFLICT_THEIRS_SUFFIX}` : `${rel}${CONFLICT_DELETED_SUFFIX}`;
  const marker = pickSafeConflictMarkerRel(targetWorkDir, preferred, markers.length);
  const dst = path.join(targetWorkDir, marker), cur = safeLstat(dst);
  mkdirSync(path.dirname(dst), { recursive: true });
  if (cur) rmSync(dst, { force: true, recursive: cur.isDirectory() });
  if (theirsEnt?.kind === "symlink" && typeof theirsEnt.symlinkTarget === "string") symlinkSync(theirsEnt.symlinkTarget, dst);
  else if (theirsEnt?.kind === "file") copyFileSync(path.join(theirsTree, rel), dst, constants.COPYFILE_FICLONE);
  else writeFileSync(dst, `Other branch deleted "${rel}". Remove this marker after deciding.\n`, "utf8");
  markers.push({ rel, marker });
}

interface MergeStepCtx {
  cacheDir: string; targetWorkDir: string; baseTree: string; theirsTree: string; keepConflicts: boolean;
  baseManifest: CowManifest; oursManifest: CowManifest; theirsManifest: CowManifest;
  oursPrefixes: Set<string>; oursChanged: ReadonlySet<string>;
  conflictSet: Set<string>; nonTextMarkers: Array<{ rel: string; marker: string }>;
}

function mergeSingleRelPath(ctx: MergeStepCtx, rel: string): void {
  const oursEnt = ctx.oursManifest.entries[rel], theirsEnt = ctx.theirsManifest.entries[rel], baseEnt = ctx.baseManifest.entries[rel];
  const markNonText = (): void => {
    ctx.conflictSet.add(rel);
    if (ctx.keepConflicts) stageNonTextConflictMarker(ctx.targetWorkDir, ctx.theirsTree, rel, theirsEnt, ctx.nonTextMarkers);
  };
  if (hasSymlinkAncestor(ctx.targetWorkDir, rel)
    || (theirsEnt && hasPrefixCollision(rel, ctx.oursManifest.entries, ctx.oursPrefixes))) { markNonText(); return; }
  if (!ctx.oursChanged.has(rel)) {
    copyEntryInto(ctx.theirsTree, ctx.targetWorkDir, rel, theirsEnt);
    if (!theirsEnt) {
      pruneEmptyParents(ctx.targetWorkDir, rel);
      delete ctx.oursManifest.entries[rel];
      ctx.oursPrefixes = collectDirPrefixes(ctx.oursManifest.entries);
    }
    return;
  }
  if ((!oursEnt && !theirsEnt) || (oursEnt && theirsEnt && cowEntriesEqual(ctx.targetWorkDir, oursEnt, ctx.theirsTree, theirsEnt, rel))) return;
  if (!oursEnt || !theirsEnt || oursEnt.kind !== "file" || theirsEnt.kind !== "file") { markNonText(); return; }
  const oursAbs = path.join(ctx.targetWorkDir, rel), theirsAbs = path.join(ctx.theirsTree, rel);
  const baseAbs = baseEnt?.kind === "file" ? path.join(ctx.baseTree, rel) : null;
  if (isBinaryFile(oursAbs) || isBinaryFile(theirsAbs) || (baseAbs && isBinaryFile(baseAbs))) { markNonText(); return; }
  const merged = runThreeWayTextMerge(oursAbs, baseAbs, theirsAbs, ctx.cacheDir);
  if (merged.ok && merged.content) { writeFileSync(oursAbs, merged.content); return; }
  if (!merged.content) { markNonText(); return; }
  ctx.conflictSet.add(rel);
  if (ctx.keepConflicts) writeFileSync(oursAbs, merged.content);
}

export function cowMergeSnapshots(
  cacheDir: string, targetWorkDir: string, commonBaseRef: string, parentRefs: readonly string[], options: { keepConflicts?: boolean } = {},
): MergeResult {
  assertAllowedCowCacheDir(cacheDir);
  const meta = readRunMeta(cacheDir), baseManifest = readCowSnapshotManifest(cacheDir, commonBaseRef), baseTree = cowSnapshotTreePath(cacheDir, commonBaseRef);
  const conflictSet = new Set<string>(), nonTextMarkers: Array<{ rel: string; marker: string }> = [];
  for (const theirsRef of parentRefs) {
    const theirsManifest = readCowSnapshotManifest(cacheDir, theirsRef), theirsTree = cowSnapshotTreePath(cacheDir, theirsRef);
    const oursManifest = captureCowManifest(targetWorkDir, { ignoreGlobs: meta.ignoreGlobs });
    const ctx: MergeStepCtx = {
      cacheDir, targetWorkDir, baseTree, theirsTree, keepConflicts: options.keepConflicts === true,
      baseManifest, oursManifest, theirsManifest,
      oursPrefixes: collectDirPrefixes(oursManifest.entries),
      oursChanged: new Set(diffCowManifests(baseTree, baseManifest, targetWorkDir, oursManifest).changedFiles),
      conflictSet, nonTextMarkers,
    };
    const theirsDiff = diffCowManifests(baseTree, baseManifest, theirsTree, theirsManifest);
    for (const rel of [...theirsDiff.deleted].sort((a, b) => b.length - a.length)) mergeSingleRelPath(ctx, rel);
    for (const rel of [...theirsDiff.added, ...theirsDiff.modified].sort()) mergeSingleRelPath(ctx, rel);
  }
  const conflictFiles = [...conflictSet].sort();
  if (conflictFiles.length > 0) {
    if (options.keepConflicts && nonTextMarkers.length > 0) writeJsonAtomic(unmergedPath(targetWorkDir), { markers: nonTextMarkers });
    return { ok: false, conflictFiles, error: `Merge conflict on ${conflictFiles.join(", ")}` };
  }
  const sealed = cowSealStepChanges(cacheDir, targetWorkDir, commonBaseRef, true);
  return { ok: true, headSha: sealed.commitSha, conflictFiles: [] };
}

export function cowIsWorkspaceCleanAt(cacheDir: string, verifyDir: string, expectedRef?: string): boolean {
  if (!expectedRef || !cowSnapshotExists(cacheDir, expectedRef)) return false;
  const cur = captureCowManifest(verifyDir, { ignoreGlobs: readRunMeta(cacheDir).ignoreGlobs });
  return diffCowManifests(cowSnapshotTreePath(cacheDir, expectedRef), readCowSnapshotManifest(cacheDir, expectedRef), verifyDir, cur).changedFiles.length === 0;
}

export function cowPrepareApply(
  targetRoot: string, cacheDir: string, baseRef: string, candidateRef: string,
): { ok: boolean; appliedFiles: string[]; cowApply?: CowPreparedApply; error?: string } {
  if (!cowSnapshotExists(cacheDir, baseRef) || !cowSnapshotExists(cacheDir, candidateRef)) {
    return { ok: false, appliedFiles: [], error: "候选隔离快照已缺失，无法安全写回主目录。" };
  }
  const bTree = cowSnapshotTreePath(cacheDir, baseRef), cTree = cowSnapshotTreePath(cacheDir, candidateRef);
  const diff = diffCowManifests(bTree, readCowSnapshotManifest(cacheDir, baseRef), cTree, readCowSnapshotManifest(cacheDir, candidateRef));
  if (diff.changedFiles.length === 0) return { ok: true, appliedFiles: [], cowApply: { cacheDir, candidateRef, diff } };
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
    for (const rel of [...prepared.diff.deleted].sort((a, b) => b.length - a.length)) {
      assertSafeTargetPath(targetRoot, rel);
      const dst = path.join(targetRoot, rel), cur = lstatSync(dst, { throwIfNoEntry: false });
      if (cur) { touchedAny = true; rmSync(dst, { force: true, recursive: cur.isDirectory() }); }
      pruneEmptyParents(targetRoot, rel);
    }
    for (const rel of [...prepared.diff.added, ...prepared.diff.modified].sort()) {
      assertSafeTargetPath(targetRoot, rel);
      touchedAny = true;
      copyEntryInto(candTree, targetRoot, rel, candManifest.entries[rel]);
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

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync,
  readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { normalizeRelPath } from "../core/paths.ts";
import {
  captureCowManifest, COPY_MAX_BYTES, COPY_MAX_FILES, COW_MAX_FILES, cowCheckBaselineDrift,
  cowEntriesEqual, cowSnapshotExists, cowSnapshotManifestPath, cowSnapshotTreePath,
  diffCowManifests, isBinaryFile, isIgnoredCowPath, loadCowIgnoreGlobs, readCowSnapshotManifest,
  resolveCowTargetRoot, type CowLimits, type CowManifestDiff, type CowManifestEntry,
} from "./cow-manifest.ts";
import type { CommitStepResult, MergeResult, WorktreeHandle } from "./worktree.ts";

export {
  cowBuildPreview, cowCheckBaselineDrift, cowFindUnresolvedConflicts,
  cowListChangedFilesBetween, cowSnapshotExists, cowSnapshotTreePath,
} from "./cow-manifest.ts";

export interface CowRunMeta { targetRoot: string; ignoreGlobs: string[]; isCowVolume: boolean; }
export interface CowPreparedApply { cacheDir: string; candidateRef: string; diff: CowManifestDiff; }

function safeRealpath(p: string): string {
  try { return realpathSync(p); }
  catch (err) { void err; return path.resolve(p); }
}

export function resolveCowProjectCacheBase(targetRoot: string): string {
  const realTarget = safeRealpath(targetRoot);
  const hash = new Bun.CryptoHasher("sha256").update(realTarget).digest("hex").slice(0, 12);
  const override = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR?.trim();
  if (override) return path.join(path.resolve(override), hash);
  if (process.platform === "win32") {
    const tRoot = path.parse(realTarget).root.toLowerCase();
    const hRoot = path.parse(homedir()).root.toLowerCase();
    if (tRoot && tRoot !== hRoot) return path.join(path.parse(realTarget).root, ".omp-rails-cache", hash);
  }
  return path.join(homedir(), ".omp", "rails-workspaces", hash);
}

export function detectCowSupport(targetRoot: string, cacheBase: string): boolean {
  if (process.env.OMP_RAILS_FORCE_NON_COW === "1") return false;
  try {
    mkdirSync(cacheBase, { recursive: true });
    if (process.platform === "win32") {
      if (path.parse(safeRealpath(targetRoot)).root.toLowerCase() !== path.parse(safeRealpath(cacheBase)).root.toLowerCase()) return false;
    } else if (statSync(targetRoot).dev !== statSync(cacheBase).dev) {
      return false;
    }
    const probeA = path.join(cacheBase, `.cow-probe-${process.pid}-${Date.now()}-a`);
    const probeB = `${probeA}-b`;
    try {
      writeFileSync(probeA, "x", "utf8");
      copyFileSync(probeA, probeB, constants.COPYFILE_FICLONE_FORCE);
      return true;
    } catch (err) {
      void err;
      return false;
    } finally {
      rmSync(probeA, { force: true });
      rmSync(probeB, { force: true });
    }
  } catch (err) {
    void err;
    return false;
  }
}

export function probeCowWorkspace(cwd: string, scopeDir?: string): {
  ok: true; root: string; scopeRel?: string; cacheBase: string; isCowVolume: boolean; limits: CowLimits;
} | { ok: false; error: string } {
  const resolved = resolveCowTargetRoot(cwd, scopeDir);
  if (!resolved.ok) return resolved;
  const cacheBase = resolveCowProjectCacheBase(resolved.root);
  const isCowVolume = detectCowSupport(resolved.root, cacheBase);
  const limits: CowLimits = isCowVolume ? { maxFiles: COW_MAX_FILES } : { maxFiles: COPY_MAX_FILES, maxBytes: COPY_MAX_BYTES };
  return { ok: true, root: resolved.root, ...(resolved.scopeRel ? { scopeRel: resolved.scopeRel } : {}), cacheBase, isCowVolume, limits };
}

function cloneTreeFiltered(srcDir: string, dstDir: string, ignoreGlobs: readonly string[], isCowVolume: boolean, prefiltered: boolean): void {
  mkdirSync(dstDir, { recursive: true });
  if (prefiltered && isCowVolume && ignoreGlobs.length === 0) {
    if (process.platform === "darwin") {
      const res = spawnSync("cp", ["-cRp", `${srcDir}/.`, dstDir], { encoding: "utf8" });
      if (res.status === 0 && !res.error) return;
    } else if (process.platform === "linux") {
      const res = spawnSync("cp", ["-a", "--reflink=auto", `${srcDir}/.`, dstDir], { encoding: "utf8" });
      if (res.status === 0 && !res.error) return;
    }
  }
  const walk = (curSrc: string, curDst: string, relDir: string): void => {
    for (const ent of readdirSync(curSrc, { withFileTypes: true })) {
      const rel = normalizeRelPath(relDir ? `${relDir}/${ent.name}` : ent.name);
      if (!prefiltered && isIgnoredCowPath(rel, ent.name, ent.isDirectory(), ignoreGlobs)) continue;
      const sPath = path.join(curSrc, ent.name);
      const dPath = path.join(curDst, ent.name);
      if (ent.isDirectory()) {
        mkdirSync(dPath, { recursive: true });
        walk(sPath, dPath, rel);
      } else if (ent.isSymbolicLink()) {
        symlinkSync(readlinkSync(sPath), dPath);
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

const metaPath = (cacheDir: string): string => path.join(cacheDir, "meta.json");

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
  targetRoot: string,
  runId: string,
  options?: { limits?: CowLimits },
): { baseCommit: string; cacheDir: string; isCowVolume: boolean } {
  const cacheBase = resolveCowProjectCacheBase(targetRoot);
  const isCowVolume = detectCowSupport(targetRoot, cacheBase);
  const limits = options?.limits ?? (isCowVolume ? { maxFiles: COW_MAX_FILES } : { maxFiles: COPY_MAX_FILES, maxBytes: COPY_MAX_BYTES });
  const ignoreGlobs = loadCowIgnoreGlobs(targetRoot);
  const manifest = captureCowManifest(targetRoot, { limits, ignoreGlobs });
  const cacheDir = path.join(cacheBase, runId);
  if (existsSync(cacheDir)) rmSync(cacheDir, { recursive: true, force: true });
  const baseTree = cowSnapshotTreePath(cacheDir, "cow-base");
  cloneTreeFiltered(targetRoot, baseTree, ignoreGlobs, isCowVolume, false);
  writeJsonAtomic(cowSnapshotManifestPath(cacheDir, "cow-base"), { ...manifest, root: baseTree });
  writeJsonAtomic(metaPath(cacheDir), { targetRoot, ignoreGlobs, isCowVolume } satisfies CowRunMeta);
  return { baseCommit: "cow-base", cacheDir, isCowVolume };
}

export function cowCreateWorkspace(input: {
  cacheDir: string; kind: "step" | "clean" | "verify" | "integrate"; id: string; baseRef: string;
}): WorktreeHandle {
  const srcTree = cowSnapshotTreePath(input.cacheDir, input.baseRef);
  if (!existsSync(srcTree)) throw new Error(`CoW 快照 "${input.baseRef}" 缺失，无法创建隔离工作区。`);
  const safeId = input.id.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 48);
  const worktreePath = input.kind === "step"
    ? path.join(input.cacheDir, "steps", safeId, "work")
    : path.join(input.cacheDir, "_internal", `${input.kind}-${safeId}-${randomUUID().slice(0, 8)}`);
  if (input.kind === "step" && existsSync(worktreePath)) rmSync(worktreePath, { recursive: true, force: true });
  const meta = readRunMeta(input.cacheDir);
  cloneTreeFiltered(srcTree, worktreePath, [], meta.isCowVolume, true);
  return { worktreePath, branchName: input.kind === "step" ? "" : `/_internal/${input.kind}/${safeId}`, baseCommit: input.baseRef };
}

export function cowSealStepChanges(cacheDir: string, workDir: string, baseRef: string, isMerge = false): CommitStepResult {
  const meta = readRunMeta(cacheDir);
  const baseManifest = readCowSnapshotManifest(cacheDir, baseRef);
  const baseTree = cowSnapshotTreePath(cacheDir, baseRef);
  const workManifest = captureCowManifest(workDir, { ignoreGlobs: meta.ignoreGlobs });
  const diff = diffCowManifests(baseTree, baseManifest, workDir, workManifest);
  if (diff.changedFiles.length === 0 && !isMerge) return { changedFiles: [] };
  const snapId = `cow-${randomUUID().slice(0, 8)}`;
  const snapTree = cowSnapshotTreePath(cacheDir, snapId);
  cloneTreeFiltered(workDir, snapTree, meta.ignoreGlobs, meta.isCowVolume, false);
  writeJsonAtomic(cowSnapshotManifestPath(cacheDir, snapId), { ...workManifest, root: snapTree });
  return { commitSha: snapId, changedFiles: diff.changedFiles, ...(isMerge ? { isMergeCommit: true } : {}) };
}

function copyEntryInto(srcRoot: string, dstRoot: string, rel: string, entry: CowManifestEntry | undefined): void {
  const dst = path.join(dstRoot, rel);
  const cur = lstatSync(dst, { throwIfNoEntry: false });
  if (!entry) {
    if (cur) rmSync(dst, { force: true, recursive: cur.isDirectory() });
    return;
  }
  if (cur && (cur.isDirectory() || cur.isSymbolicLink() || entry.kind === "symlink")) {
    rmSync(dst, { force: true, recursive: cur.isDirectory() });
  }
  mkdirSync(path.dirname(dst), { recursive: true });
  if (entry.kind === "symlink" && typeof entry.symlinkTarget === "string") {
    symlinkSync(entry.symlinkTarget, dst);
    return;
  }
  const src = path.join(srcRoot, rel);
  const tmp = `${dst}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  copyFileSync(src, tmp, constants.COPYFILE_FICLONE);
  if (typeof entry.mode === "number") { try { chmodSync(tmp, entry.mode); } catch (err) { void err; } }
  renameSync(tmp, dst);
}

function runThreeWayTextMerge(oursAbs: string, baseAbs: string | null, theirsAbs: string, cacheDir: string): { ok: boolean; conflict: boolean; content?: Buffer } {
  const emptyBase = baseAbs ? null : path.join(cacheDir, `.empty-base-${process.pid}-${randomUUID().slice(0, 6)}`);
  if (emptyBase) writeFileSync(emptyBase, "", "utf8");
  try {
    const args = ["merge-file", "-p", "-L", "ours", "-L", "base", "-L", "theirs", oursAbs, baseAbs ?? emptyBase!, theirsAbs];
    const res = spawnSync("git", args, { maxBuffer: 32 * 1024 * 1024 });
    if (res.error) return { ok: false, conflict: true };
    const out = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? "");
    if (res.status === 0) return { ok: true, conflict: false, content: out };
    if (typeof res.status === "number" && res.status > 0) return { ok: false, conflict: true, content: out };
    return { ok: false, conflict: true };
  } finally {
    if (emptyBase) rmSync(emptyBase, { force: true });
  }
}

export function cowMergeSnapshots(
  cacheDir: string,
  targetWorkDir: string,
  commonBaseRef: string,
  parentRefs: readonly string[],
  options: { keepConflicts?: boolean } = {},
): MergeResult {
  const meta = readRunMeta(cacheDir);
  const baseManifest = readCowSnapshotManifest(cacheDir, commonBaseRef);
  const baseTree = cowSnapshotTreePath(cacheDir, commonBaseRef);
  const conflictSet = new Set<string>();

  for (const theirsRef of parentRefs) {
    const theirsManifest = readCowSnapshotManifest(cacheDir, theirsRef);
    const theirsTree = cowSnapshotTreePath(cacheDir, theirsRef);
    const oursManifest = captureCowManifest(targetWorkDir, { ignoreGlobs: meta.ignoreGlobs });
    const oursChanged = new Set(diffCowManifests(baseTree, baseManifest, targetWorkDir, oursManifest).changedFiles);
    const theirsChanged = new Set(diffCowManifests(baseTree, baseManifest, theirsTree, theirsManifest).changedFiles);

    for (const rel of new Set([...oursChanged, ...theirsChanged])) {
      if (!theirsChanged.has(rel)) continue;
      const oursEnt = oursManifest.entries[rel];
      const theirsEnt = theirsManifest.entries[rel];
      const baseEnt = baseManifest.entries[rel];
      if (!oursChanged.has(rel)) { copyEntryInto(theirsTree, targetWorkDir, rel, theirsEnt); continue; }
      if (!oursEnt && !theirsEnt) continue;
      if (oursEnt && theirsEnt && cowEntriesEqual(targetWorkDir, oursEnt, theirsTree, theirsEnt, rel)) continue;
      if (!oursEnt || !theirsEnt || oursEnt.kind !== "file" || theirsEnt.kind !== "file") { conflictSet.add(rel); continue; }
      const oursAbs = path.join(targetWorkDir, rel);
      const theirsAbs = path.join(theirsTree, rel);
      const baseAbs = baseEnt?.kind === "file" ? path.join(baseTree, rel) : null;
      if (isBinaryFile(oursAbs) || isBinaryFile(theirsAbs) || (baseAbs && isBinaryFile(baseAbs))) { conflictSet.add(rel); continue; }
      const merged = runThreeWayTextMerge(oursAbs, baseAbs, theirsAbs, cacheDir);
      if (merged.ok && merged.content) { writeFileSync(oursAbs, merged.content); continue; }
      conflictSet.add(rel);
      if (options.keepConflicts && merged.content) writeFileSync(oursAbs, merged.content);
    }
  }

  const conflictFiles = [...conflictSet].sort();
  if (conflictFiles.length > 0) return { ok: false, conflictFiles, error: `Merge conflict on ${conflictFiles.join(", ")}` };
  const sealed = cowSealStepChanges(cacheDir, targetWorkDir, commonBaseRef, true);
  return { ok: true, headSha: sealed.commitSha, conflictFiles: [] };
}

export function cowIsWorkspaceCleanAt(cacheDir: string, verifyDir: string, expectedRef?: string): boolean {
  if (!expectedRef || !cowSnapshotExists(cacheDir, expectedRef)) return false;
  const meta = readRunMeta(cacheDir);
  const expectedManifest = readCowSnapshotManifest(cacheDir, expectedRef);
  const expectedTree = cowSnapshotTreePath(cacheDir, expectedRef);
  const curManifest = captureCowManifest(verifyDir, { ignoreGlobs: meta.ignoreGlobs });
  return diffCowManifests(expectedTree, expectedManifest, verifyDir, curManifest).changedFiles.length === 0;
}

export function cowPrepareApply(
  targetRoot: string, cacheDir: string, baseRef: string, candidateRef: string,
): { ok: boolean; appliedFiles: string[]; cowApply?: CowPreparedApply; error?: string } {
  if (!cowSnapshotExists(cacheDir, baseRef) || !cowSnapshotExists(cacheDir, candidateRef)) {
    return { ok: false, appliedFiles: [], error: "候选隔离快照已缺失，无法安全写回主目录。" };
  }
  const baseTree = cowSnapshotTreePath(cacheDir, baseRef);
  const candTree = cowSnapshotTreePath(cacheDir, candidateRef);
  const diff = diffCowManifests(baseTree, readCowSnapshotManifest(cacheDir, baseRef), candTree, readCowSnapshotManifest(cacheDir, candidateRef));
  if (diff.changedFiles.length === 0) return { ok: true, appliedFiles: [], cowApply: { cacheDir, candidateRef, diff } };
  const drifted = cowCheckBaselineDrift(targetRoot, cacheDir, baseRef, diff.changedFiles);
  if (drifted.length > 0) {
    return { ok: false, appliedFiles: [], error: `目标目录在任务运行期间已有后续改动并与候选结果重叠（${drifted.join(", ")}），已阻止直接写回。请核对或基于最新文件重跑。` };
  }
  return { ok: true, appliedFiles: diff.changedFiles, cowApply: { cacheDir, candidateRef, diff } };
}

function pruneEmptyParents(rootDir: string, rel: string): void {
  let cur = path.posix.dirname(rel);
  while (cur && cur !== "." && cur !== "/") {
    const abs = path.join(rootDir, cur);
    try { if (readdirSync(abs).length > 0) break; rmSync(abs, { recursive: true, force: true }); }
    catch (err) { void err; break; }
    cur = path.posix.dirname(cur);
  }
}

export function cowApplyPrepared(targetRoot: string, prepared: CowPreparedApply): { ok: boolean; error?: string } {
  try {
    const candTree = cowSnapshotTreePath(prepared.cacheDir, prepared.candidateRef);
    const candManifest = readCowSnapshotManifest(prepared.cacheDir, prepared.candidateRef);
    for (const rel of [...prepared.diff.deleted].sort((a, b) => b.length - a.length)) {
      const dst = path.join(targetRoot, rel);
      const cur = lstatSync(dst, { throwIfNoEntry: false });
      if (cur) rmSync(dst, { force: true, recursive: cur.isDirectory() });
      pruneEmptyParents(targetRoot, rel);
    }
    for (const rel of [...prepared.diff.added, ...prepared.diff.modified].sort()) {
      copyEntryInto(candTree, targetRoot, rel, candManifest.entries[rel]);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function cowRemoveWorkspace(cacheDir: string, workDir?: string): void {
  if (!cacheDir || !workDir || !existsSync(workDir)) return;
  const realCache = safeRealpath(cacheDir);
  const realWork = safeRealpath(workDir);
  if (realWork.startsWith(realCache + path.sep)) rmSync(realWork, { recursive: true, force: true });
}

export function cowCleanupRun(cacheDir?: string): void {
  if (!cacheDir || !existsSync(cacheDir)) return;
  const base = path.basename(path.dirname(path.dirname(cacheDir)));
  if (base === "rails-workspaces" || base === ".omp-rails-cache" || Boolean(process.env.OMP_RAILS_WORKSPACE_CACHE_DIR)) {
    rmSync(cacheDir, { recursive: true, force: true });
  }
}

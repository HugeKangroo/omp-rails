import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  findBlockingNonDirAncestor, hasSymlinkAncestor, isProtectedRepoRelPath, pruneEmptyParents, safeLstat, writeFileAtomic,
} from "../core/paths.ts";
import {
  captureCowManifest, cowEntriesEqual, cowSnapshotTreePath, diffCowManifests, isBinaryFile,
  readCowSnapshotManifest, SMALL_EAGER_HASH_BYTES, type CowManifest, type CowManifestEntry,
} from "./cow-manifest.ts";
import type { CommitStepResult, MergeResult } from "./worktree.ts";

const CONFLICT_THEIRS_SUFFIX = ".omp-conflict-theirs";
const CONFLICT_DELETED_SUFFIX = ".omp-conflict-theirs-deleted";
export const unmergedPath = (workDir: string): string => path.join(path.dirname(workDir), "unmerged.json");

export interface CowMergeCallbacks {
  assertCache: (cacheDir: string) => void;
  readIgnoreGlobs: (cacheDir: string) => string[];
  copyEntry: (srcRoot: string, dstRoot: string, rel: string, entry: CowManifestEntry | undefined) => void;
  sealStep: (cacheDir: string, workDir: string, baseRef: string, isMerge: boolean) => CommitStepResult;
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
    if (res.status === 0) return { ok: true, content: out };
    return typeof res.status === "number" && res.status > 0 && res.status <= 127 && out.length > 0 ? { ok: false, content: out } : { ok: false };
  } finally { if (emptyBase) rmSync(emptyBase, { force: true }); }
}

function pickSafeConflictMarkerRel(targetWorkDir: string, preferred: string, idx: number): string {
  const canUse = (rel: string): boolean => !hasSymlinkAncestor(targetWorkDir, rel)
    && !findBlockingNonDirAncestor(targetWorkDir, rel)
    && !safeLstat(path.join(targetWorkDir, rel))?.isDirectory();
  if (canUse(preferred)) return preferred;
  const flat = preferred.replaceAll("/", "__"), inDir = `.omp-conflicts/${flat}`;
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
  copyEntry: CowMergeCallbacks["copyEntry"];
}

function mergeTextAndMode(
  ctx: MergeStepCtx, rel: string, oursEnt: CowManifestEntry, theirsEnt: CowManifestEntry, baseEnt: CowManifestEntry | undefined, markNonText: () => void,
): void {
  const oursAbs = path.join(ctx.targetWorkDir, rel), theirsAbs = path.join(ctx.theirsTree, rel);
  const baseAbs = baseEnt?.kind === "file" ? path.join(ctx.baseTree, rel) : null;
  if (isBinaryFile(oursAbs) || isBinaryFile(theirsAbs) || (baseAbs && isBinaryFile(baseAbs))) { markNonText(); return; }
  const merged = runThreeWayTextMerge(oursAbs, baseAbs, theirsAbs, ctx.cacheDir);
  if (merged.ok && merged.content) {
    const baseMode = baseEnt?.kind === "file" ? baseEnt.mode : undefined;
    const oModeChg = oursEnt.mode !== baseMode, tModeChg = theirsEnt.mode !== baseMode;
    if (oModeChg && tModeChg && oursEnt.mode !== theirsEnt.mode) { markNonText(); return; }
    writeFileSync(oursAbs, merged.content);
    if (tModeChg && typeof theirsEnt.mode === "number") { try { chmodSync(oursAbs, theirsEnt.mode); } catch (err) { void err; } }
    return;
  }
  if (!merged.content) { markNonText(); return; }
  ctx.conflictSet.add(rel);
  if (ctx.keepConflicts) writeFileSync(oursAbs, merged.content);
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
    ctx.copyEntry(ctx.theirsTree, ctx.targetWorkDir, rel, theirsEnt);
    if (!theirsEnt) {
      pruneEmptyParents(ctx.targetWorkDir, rel);
      delete ctx.oursManifest.entries[rel];
      ctx.oursPrefixes = collectDirPrefixes(ctx.oursManifest.entries);
    }
    return;
  }
  if ((!oursEnt && !theirsEnt) || (oursEnt && theirsEnt && cowEntriesEqual(ctx.targetWorkDir, oursEnt, ctx.theirsTree, theirsEnt, rel, true))) return;
  if (!oursEnt || !theirsEnt || oursEnt.kind !== "file" || theirsEnt.kind !== "file") { markNonText(); return; }
  mergeTextAndMode(ctx, rel, oursEnt, theirsEnt, baseEnt, markNonText);
}

export function runCowMergeSnapshots(
  cb: CowMergeCallbacks, cacheDir: string, targetWorkDir: string, commonBaseRef: string,
  parentRefs: readonly string[], options: { keepConflicts?: boolean } = {},
): MergeResult {
  cb.assertCache(cacheDir);
  const ignoreGlobs = cb.readIgnoreGlobs(cacheDir);
  const baseManifest = readCowSnapshotManifest(cacheDir, commonBaseRef), baseTree = cowSnapshotTreePath(cacheDir, commonBaseRef);
  const conflictSet = new Set<string>(), nonTextMarkers: Array<{ rel: string; marker: string }> = [];
  for (const theirsRef of parentRefs) {
    const theirsManifest = readCowSnapshotManifest(cacheDir, theirsRef), theirsTree = cowSnapshotTreePath(cacheDir, theirsRef);
    const oursManifest = captureCowManifest(targetWorkDir, { ignoreGlobs, base: baseManifest });
    const oursForce = new Set(Object.entries(oursManifest.entries).filter(([, e]) => e.kind === "file" && (e.size ?? 0) > SMALL_EAGER_HASH_BYTES).map(([k]) => k));
    const ctx: MergeStepCtx = {
      cacheDir, targetWorkDir, baseTree, theirsTree, keepConflicts: options.keepConflicts === true,
      baseManifest, oursManifest, theirsManifest, oursPrefixes: collectDirPrefixes(oursManifest.entries),
      oursChanged: new Set(diffCowManifests(baseTree, baseManifest, targetWorkDir, oursManifest, oursForce).changedFiles),
      conflictSet, nonTextMarkers, copyEntry: cb.copyEntry,
    };
    const theirsDiff = diffCowManifests(baseTree, baseManifest, theirsTree, theirsManifest);
    for (const rel of [...theirsDiff.deleted].sort((a, b) => b.length - a.length)) mergeSingleRelPath(ctx, rel);
    for (const rel of [...theirsDiff.added, ...theirsDiff.modified].sort()) mergeSingleRelPath(ctx, rel);
  }
  const conflictFiles = [...conflictSet].sort();
  if (conflictFiles.length > 0) {
    if (options.keepConflicts && nonTextMarkers.length > 0) writeFileAtomic(unmergedPath(targetWorkDir), JSON.stringify({ markers: nonTextMarkers }));
    return { ok: false, conflictFiles, error: `Merge conflict on ${conflictFiles.join(", ")}` };
  }
  const sealed = cb.sealStep(cacheDir, targetWorkDir, commonBaseRef, true);
  return { ok: true, headSha: sealed.commitSha, conflictFiles: [] };
}

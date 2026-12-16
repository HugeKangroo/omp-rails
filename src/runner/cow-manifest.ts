import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  everyDescendant, findBlockingNonDirAncestor, hasConflictMarkers, hasSymlinkAncestor, matchesGlobList,
  normalizeRelPath, resolveSafeTargetRealpath, safeLstat, safeRealpath,
} from "../core/paths.ts";
import type { CandidatePreview } from "./worktree.ts";

export const COW_MAX_FILES = 50_000;
export const COPY_MAX_FILES = 10_000;
export const COPY_MAX_BYTES = 512 * 1024 * 1024;
export const MAX_STREAM_HASH_BYTES = 512 * 1024 * 1024;
export const MAX_VERIFIED_HASH_BYTES = 2 * 1024 * 1024 * 1024;
export const SMALL_EAGER_HASH_BYTES = 2 * 1024 * 1024;
export const MAX_SCOPED_ANCESTOR_FILES = 128;
const VALID_COW_SNAP_RE = /^cow-[a-f0-9]{8}$/;
export const isValidCowSnapRef = (ref?: string): boolean => Boolean(ref && (ref === "cow-base" || VALID_COW_SNAP_RE.test(ref)));
const MAX_DIFF_PREVIEW_CHARS = 12_000;
const DEFAULT_COW_IGNORED_DIRS = new Set([
  ".git", ".omp-rails", "node_modules", "__pycache__", ".pytest_cache", ".venv", ".cache",
  "Library", "Intermediate", "Saved", "DerivedData", "target", "dist", "build",
]);
const BINARY_EXT_SET = new Set((
  "pdf png jpg jpeg webp gif bmp ico tif tiff avif heic mp4 mov mkv avi webm mp3 wav flac aac ogg "
  + "zip tar gz bz2 xz 7z rar blend fbx glb gltf obj stl usd usdz psd ai sketch fig doc docx xls xlsx "
  + "ppt pptx sqlite sqlite3 db wasm exe dll dylib so ttf otf woff woff2"
).split(" ").map((e) => `.${e}`));
export interface CowManifestEntry { kind: "file" | "symlink"; size?: number; mtimeMs?: number; mode?: number; sha256?: string; dirty?: boolean; symlinkTarget?: string; }
export interface CowManifest { root: string; createdAt: number; fileCount: number; totalBytes: number; entries: Record<string, CowManifestEntry>; inputEdits?: string[]; }
export interface CowLimits { maxFiles: number; maxBytes?: number; }
export interface CowManifestDiff { added: string[]; modified: string[]; deleted: string[]; changedFiles: string[]; }
export function resolveCowTargetRoot(cwd: string, scopeDir?: string): { ok: true; root: string; scopeRel?: string } | { ok: false; error: string } {
  const absCwd = path.resolve(cwd);
  if (!existsSync(absCwd)) return { ok: false, error: `工作目录不存在：${absCwd}` };
  let target = absCwd, scopeRel: string | undefined;
  if (typeof scopeDir === "string" && scopeDir.trim()) {
    const resolved = resolveSafeTargetRealpath(absCwd, scopeDir.trim());
    if (resolved.escapesWorkspace || !resolved.relPath || resolved.relPath === ".") {
      return { ok: false, error: `scopeDir "${scopeDir}" 越界或无效，必须指向当前目录内部的真实子目录。` };
    }
    const st = lstatSync(resolved.resolvedPath, { throwIfNoEntry: false });
    if (!st || !st.isDirectory()) return { ok: false, error: `scopeDir "${scopeDir}" 不存在或不是目录。` };
    target = resolved.resolvedPath; scopeRel = resolved.relPath;
  }
  const realTarget = safeRealpath(target), realHome = safeRealpath(homedir());
  if (path.dirname(realTarget) === realTarget) {
    return { ok: false, error: `为防止误扫整块磁盘，禁止直接在系统根目录 (${realTarget}) 启用本地隔离写；请切入具体任务目录或传入 scopeDir。` };
  }
  if (realTarget === realHome || realHome.startsWith(realTarget + path.sep)) {
    return { ok: false, error: `为防止误克隆整个用户家目录 (${realTarget})，禁止直接在家目录或其上级启用本地隔离写；请切入具体任务子目录或传入 scopeDir。` };
  }
  return { ok: true, root: realTarget, ...(scopeRel ? { scopeRel } : {}) };
}
export function loadCowIgnoreGlobs(rootDir: string, files = [".ompignore", ".gitignore"]): string[] {
  const globs: string[] = [];
  for (const name of files) {
    const file = path.join(rootDir, name);
    if (!existsSync(file)) continue;
    try {
      for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) continue;
        const anchored = trimmed.startsWith("/");
        const clean = trimmed.replace(/^\/+/, ""), core = clean.replace(/\/+$/, "");
        if (!core) continue;
        globs.push(clean);
        if (!anchored && !core.includes("/")) globs.push(`**/${clean}`);
      }
    } catch (err) { void err; }
  }
  return [...new Set(globs)];
}
export function isIgnoredCowPath(relPath: string, name: string, isDir: boolean, ignoreGlobs: readonly string[], gitSelected = false): boolean {
  const low = name.toLowerCase();
  if (low === ".git" || low === ".omp-rails" || (isDir && !gitSelected && DEFAULT_COW_IGNORED_DIRS.has(name))) return true;
  if (!ignoreGlobs.length) return false;
  return matchesGlobList(relPath, ignoreGlobs) || (isDir && matchesGlobList(`${relPath}/`, ignoreGlobs));
}
export function* scopedAncestorFiles(repoRoot: string, scopeRel: string, ignoreGlobs: readonly string[]): Generator<string> {
  const parts = normalizeRelPath(scopeRel).split("/").filter(Boolean);
  do {
    parts.pop();
    const dir = parts.join("/");
    let entries;
    try { entries = readdirSync(path.join(repoRoot, dir), { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (!isIgnoredCowPath(rel, entry.name, false, ignoreGlobs)) yield rel;
    }
  } while (parts.length);
}
export function hashFileStreaming(absPath: string, maxBytes = MAX_STREAM_HASH_BYTES): string | undefined {
  const st = safeLstat(absPath);
  if (!st || !st.isFile() || st.size > maxBytes) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(absPath, "r");
    const hasher = new Bun.CryptoHasher("sha256"), buf = Buffer.allocUnsafe(262_144);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hasher.update(n === buf.length ? buf : buf.subarray(0, n));
    }
    return hasher.digest("hex");
  } catch (err) { void err; return undefined; }
  finally { if (fd !== undefined) { try { closeSync(fd); } catch (err) { void err; } } }
}
export function filesByteEqualStreaming(absA: string, absB: string): boolean {
  const stA = safeLstat(absA), stB = safeLstat(absB);
  if (!stA || !stB || !stA.isFile() || !stB.isFile() || stA.size !== stB.size) return false;
  let fdA: number | undefined, fdB: number | undefined;
  try {
    fdA = openSync(absA, "r"); fdB = openSync(absB, "r");
    const bufA = Buffer.allocUnsafe(262_144), bufB = Buffer.allocUnsafe(262_144);
    for (;;) {
      const nA = readSync(fdA, bufA, 0, bufA.length, null), nB = readSync(fdB, bufB, 0, bufB.length, null);
      if (nA !== nB) return false;
      if (nA <= 0) return true;
      if (Buffer.compare(bufA.subarray(0, nA), bufB.subarray(0, nB)) !== 0) return false;
    }
  } catch (err) { void err; return false; }
  finally {
    if (fdA !== undefined) { try { closeSync(fdA); } catch (err) { void err; } }
    if (fdB !== undefined) { try { closeSync(fdB); } catch (err) { void err; } }
  }
}
export function isBinaryFile(absPath: string): boolean {
  if (BINARY_EXT_SET.has(path.extname(absPath).toLowerCase())) return true;
  const st = lstatSync(absPath, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.size === 0) return false;
  let fd: number | undefined;
  try {
    fd = openSync(absPath, "r");
    const buf = Buffer.allocUnsafe(Math.min(8_192, st.size));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  } catch (err) { void err; return false; }
  finally { if (fd !== undefined) { try { closeSync(fd); } catch (err) { void err; } } }
}
export function normalizeInRootSymlink(rootDir: string, rel: string, rawTarget: string): string {
  if (!path.isAbsolute(rawTarget)) return rawTarget;
  const realRoot = safeRealpath(rootDir);
  const safe = resolveSafeTargetRealpath(realRoot, rawTarget, realRoot);
  if (safe.escapesWorkspace) return rawTarget;
  return normalizeRelPath(path.relative(path.dirname(path.join(realRoot, rel)), safe.resolvedPath)) || ".";
}
export function captureCowManifest(
  rootDir: string, options: { limits?: CowLimits; ignoreGlobs?: readonly string[]; gitFiles?: string[]; base?: CowManifest } = {},
): CowManifest & { directories: Set<string> } {
  const known = new Set(options.gitFiles ?? Object.keys(options.base?.entries ?? {}));
  for (const file of known) {
    const parent = path.posix.dirname(file);
    if (parent !== ".") known.add(parent + "/");
  }
  const directories = new Set<string>();
  const ignoreGlobs = options.ignoreGlobs ?? [], limits = options.limits, entries: Record<string, CowManifestEntry> = {};
  let fileCount = 0, totalBytes = 0;
  const walk = (absDir: string, relDir: string, ignoredParent = false): void => {
    directories.add(relDir);
    for (const ent of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = normalizeRelPath(relDir ? `${relDir}/${ent.name}` : ent.name), abs = path.join(absDir, ent.name);
      const selected = known.has(ent.isDirectory() ? rel + "/" : rel);
      if (options.gitFiles && !selected) continue;
      const ignored = ignoredParent || isIgnoredCowPath(rel, ent.name, ent.isDirectory(), ignoreGlobs, !!options.gitFiles);
      if (ignored && !(options.base && selected)) continue;
      if (ent.isDirectory()) { walk(abs, rel, ignored); continue; }
      fileCount += 1;
      if (limits && fileCount > limits.maxFiles) {
        throw new Error(`目录受管文件数已超过隔离上限（>${limits.maxFiles} 个文件），请在目标子目录运行或通过 dag_run(scopeDir=...) 缩小隔离范围。`);
      }
      if (ent.isSymbolicLink()) { try { entries[rel] = { kind: "symlink", symlinkTarget: normalizeInRootSymlink(rootDir, rel, readlinkSync(abs)) }; } catch (err) { void err; } continue; }
      if (!ent.isFile()) continue;
      const st = lstatSync(abs, { throwIfNoEntry: false });
      if (!st) continue;
      totalBytes += st.size;
      if (limits?.maxBytes !== undefined && totalBytes > limits.maxBytes) {
        const mb = Math.round(limits.maxBytes / (1024 * 1024));
        throw new Error(`当前磁盘卷不支持零拷贝 CoW，目录总复制体积已超过安全上限（>${mb} MB）；请迁至 CoW 卷或通过 scopeDir 缩小范围。`);
      }
      entries[rel] = { kind: "file", size: st.size, mtimeMs: st.mtimeMs, mode: st.mode & 0o777 };
    }
  };
  if (existsSync(rootDir)) walk(rootDir, "");
  return { root: path.resolve(rootDir), createdAt: Date.now(), fileCount, totalBytes, entries, directories };
}
export function ensureManifestEntryHash(rootDir: string, relPath: string, entry: CowManifestEntry, maxBytes = MAX_STREAM_HASH_BYTES): string | undefined {
  if (entry.kind !== "file") return undefined;
  if (!entry.sha256) entry.sha256 = hashFileStreaming(path.join(rootDir, relPath), maxBytes);
  return entry.sha256;
}
export function cowEntriesEqual(
  baseRoot: string, base: CowManifestEntry, headRoot: string, head: CowManifestEntry, relPath: string, strictHash = false,
): boolean {
  if (base.kind !== head.kind) return false;
  if (base.kind === "symlink") return base.symlinkTarget === head.symlinkTarget;
  if (base.size !== head.size || base.mode !== head.mode) return false;
  const staleMtime = typeof head.mtimeMs === "number" && Date.now() - head.mtimeMs >= 1_500;
  if (!strictHash && staleMtime && (base.size ?? 0) > SMALL_EAGER_HASH_BYTES && base.mtimeMs === head.mtimeMs && !base.sha256 && !head.sha256 && !base.dirty && !head.dirty) return true;
  const hashCap = (strictHash || base.sha256 || head.sha256 || base.dirty || head.dirty) ? MAX_VERIFIED_HASH_BYTES : MAX_STREAM_HASH_BYTES;
  const bh = ensureManifestEntryHash(baseRoot, relPath, base, hashCap), hh = ensureManifestEntryHash(headRoot, relPath, head, hashCap);
  if (bh && hh) return bh === hh;
  return (base.size ?? 0) > hashCap && filesByteEqualStreaming(path.join(baseRoot, relPath), path.join(headRoot, relPath));
}
export function diffCowManifests(
  baseRoot: string, base: CowManifest, headRoot: string, head: CowManifest, forceHashSet?: ReadonlySet<string>,
): CowManifestDiff {
  const added: string[] = [], modified: string[] = [], deleted: string[] = [];
  for (const [rel, hEntry] of Object.entries(head.entries)) {
    const bEntry = base.entries[rel];
    if (!bEntry) added.push(rel);
    else if (!cowEntriesEqual(baseRoot, bEntry, headRoot, hEntry, rel, forceHashSet?.has(rel) === true)) modified.push(rel);
  }
  for (const rel of Object.keys(base.entries)) if (!head.entries[rel]) deleted.push(rel);
  added.sort(); modified.sort(); deleted.sort();
  return { added, modified, deleted, changedFiles: [...added, ...modified, ...deleted].sort() };
}
const cowSnapshotDir = (cacheDir: string, snapRef: string): string => {
  if (!isValidCowSnapRef(snapRef)) throw new Error(`非法 CoW 快照标识：${snapRef}`);
  return snapRef === "cow-base" ? path.join(cacheDir, "baseline") : path.join(cacheDir, "snapshots", snapRef);
};
export const cowSnapshotTreePath = (cacheDir: string, snapRef: string): string => path.join(cowSnapshotDir(cacheDir, snapRef), "tree");
export const cowSnapshotManifestPath = (cacheDir: string, snapRef: string): string => path.join(cowSnapshotDir(cacheDir, snapRef), "manifest.json");
export const readCowSnapshotManifest = (cacheDir: string, snapRef: string): CowManifest =>
  JSON.parse(readFileSync(cowSnapshotManifestPath(cacheDir, snapRef), "utf8")) as CowManifest;
export const cowSnapshotExists = (cacheDir: string, snapRef: string): boolean =>
  Boolean(cacheDir && isValidCowSnapRef(snapRef) && existsSync(cowSnapshotManifestPath(cacheDir, snapRef)) && existsSync(cowSnapshotTreePath(cacheDir, snapRef)));
export function cowListChangedFilesBetween(cacheDir: string, baseRef: string, headRef: string): string[] {
  if (!cowSnapshotExists(cacheDir, baseRef) || !cowSnapshotExists(cacheDir, headRef)) return [];
  const bTree = cowSnapshotTreePath(cacheDir, baseRef), hTree = cowSnapshotTreePath(cacheDir, headRef);
  return diffCowManifests(bTree, readCowSnapshotManifest(cacheDir, baseRef), hTree, readCowSnapshotManifest(cacheDir, headRef)).changedFiles;
}
export function cowFindUnresolvedConflicts(cacheDir: string, workDir: string, files: readonly string[], baseRef?: string): string[] {
  const baseTree = baseRef ? cowSnapshotTreePath(cacheDir, baseRef) : undefined, unresolved: string[] = [];
  for (const rel of new Set(files)) {
    if (hasSymlinkAncestor(workDir, rel)) continue;
    const abs = path.join(workDir, rel), st = safeLstat(abs);
    if (!st || !st.isFile() || isBinaryFile(abs)) continue;
    try {
      const body = readFileSync(abs, "utf8");
      const baseAbs = baseTree && !hasSymlinkAncestor(baseTree, rel) ? path.join(baseTree, rel) : undefined;
      const baseText = baseAbs && safeLstat(baseAbs)?.isFile() && !isBinaryFile(baseAbs) ? readFileSync(baseAbs, "utf8") : undefined;
      if (hasConflictMarkers(rel, body, baseText)) unresolved.push(rel);
    } catch (err) { void err; }
  }
  return unresolved.sort();
}
function diffSingleTextFile(baseAbs: string | null, candAbs: string | null, rel: string, cacheDir: string): string {
  const empty = (!baseAbs || !candAbs) ? path.join(cacheDir, `.empty-diff-${process.pid}-${randomUUID().slice(0, 6)}`) : null;
  if (empty) writeFileSync(empty, "", "utf8");
  try {
    const left = baseAbs ?? empty!, right = candAbs ?? empty!;
    const args = ["diff", "--no-index", "--no-color", "--no-ext-diff", "--text", "--", left, right];
    const res = spawnSync("git", args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
    if (res.error || !res.stdout) return `diff --cow a/${rel} b/${rel}\n(${baseAbs ? (candAbs ? "modified" : "deleted") : "added"})`;
    const label = (name: string) => /[\s"\\]/.test(name) ? JSON.stringify(name) : name;
    const a = label(`a/${rel}`), b = label(`b/${rel}`);
    return res.stdout.replace(/^diff --git .*/, () => `diff --git ${a} ${b}`)
      .replace(/^--- .*\n\+\+\+ .*/m, () => `--- ${a}\n+++ ${b}`)
      .replace(/\n$/, "");
  } finally { if (empty) rmSync(empty, { force: true }); }
}
export function cowBuildPreview(cacheDir: string, baseRef: string, candidateRef: string): CandidatePreview {
  const baseTree = cowSnapshotTreePath(cacheDir, baseRef), candTree = cowSnapshotTreePath(cacheDir, candidateRef);
  const baseManifest = readCowSnapshotManifest(cacheDir, baseRef), candManifest = readCowSnapshotManifest(cacheDir, candidateRef);
  const diff = diffCowManifests(baseTree, baseManifest, candTree, candManifest);
  const edits = new Set(baseManifest.inputEdits);
  const inputEdits = diff.changedFiles.filter(file => edits.has(file));
  const statLines: string[] = [], patchChunks: string[] = [];
  if (inputEdits.length) statLines.push(`叠加到未提交的文件，需确认：${inputEdits.join(", ")}`);
  let patchLen = 0;
  for (const rel of diff.changedFiles) {
    const bEnt = baseManifest.entries[rel], cEnt = candManifest.entries[rel];
    const bAbs = bEnt?.kind === "file" ? path.join(baseTree, rel) : null, cAbs = cEnt?.kind === "file" ? path.join(candTree, rel) : null;
    const tag = !bEnt ? "added" : (!cEnt ? "deleted" : "modified");
    const isBin = Boolean((bAbs && isBinaryFile(bAbs)) || (cAbs && isBinaryFile(cAbs)));
    statLines.push(` ${rel} | ${isBin ? `binary (${tag}, ${bEnt?.size ?? 0}B -> ${cEnt?.size ?? 0}B)` : tag}`);
    if (patchLen <= MAX_DIFF_PREVIEW_CHARS) {
      const chunk = isBin ? `diff --cow a/${rel} b/${rel}\nBinary file ${tag} (${bEnt?.size ?? 0}B -> ${cEnt?.size ?? 0}B)`
        : (bEnt?.kind === "symlink" || cEnt?.kind === "symlink"
            ? `diff --cow a/${rel} b/${rel}\nsymlink ${bEnt?.symlinkTarget ?? "(none)"} -> ${cEnt?.symlinkTarget ?? "(none)"}`
            : diffSingleTextFile(bAbs, cAbs, rel, cacheDir));
      patchChunks.push(chunk); patchLen += chunk.length + 2;
    }
  }
  const rawPatch = patchChunks.join("\n\n"), truncated = rawPatch.length > MAX_DIFF_PREVIEW_CHARS;
  const diffPatch = truncated ? `${rawPatch.slice(0, MAX_DIFF_PREVIEW_CHARS)}\n… (diff truncated)` : rawPatch;
  return { changedFiles: diff.changedFiles, inputEdits, diffStat: statLines.join("\n"), diffPatch, truncated };
}
function isBaselineDirSafeToReplace(targetRoot: string, dirRel: string, baseEntries: Record<string, CowManifestEntry>, plannedFiles: ReadonlySet<string>): boolean {
  if (!Object.keys(baseEntries).some((k) => k.startsWith(`${dirRel}/`))) return false;
  return everyDescendant(targetRoot, dirRel, (rel, entry) =>
    !isIgnoredCowPath(rel, entry.name, entry.isDirectory(), []) && (entry.isDirectory() || Boolean(baseEntries[rel] && plannedFiles.has(rel))));
}
export function cowListIgnoredFiles(workDir: string, ignoreGlobs: readonly string[], maxFiles = 64): string[] {
  const out: string[] = [];
  const walk = (absDir: string, relDir: string, underIgnored: boolean): void => {
    if (out.length >= maxFiles) return;
    let ents;
    try { ents = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; }
    for (const ent of ents) {
      if (out.length >= maxFiles) return;
      const low = ent.name.toLowerCase();
      if (!underIgnored && (low === ".git" || low === ".omp-rails" || low === "node_modules")) continue;
      const rel = normalizeRelPath(relDir ? `${relDir}/${ent.name}` : ent.name), abs = path.join(absDir, ent.name);
      const ignored = underIgnored || isIgnoredCowPath(rel, ent.name, ent.isDirectory(), ignoreGlobs);
      if (ent.isDirectory()) walk(abs, rel, ignored);
      else if (ignored) out.push(rel);
    }
  };
  if (existsSync(workDir)) walk(workDir, "", false);
  return out.sort();
}
export function cowCheckBaselineDrift(targetRoot: string, cacheDir: string, baseRef: string, files: readonly string[]): string[] {
  if (!cowSnapshotExists(cacheDir, baseRef)) return [...files];
  const baseTree = cowSnapshotTreePath(cacheDir, baseRef), baseManifest = readCowSnapshotManifest(cacheDir, baseRef);
  const planned = new Set(files), drifted: string[] = [];
  for (const rel of new Set([...planned, ...(baseManifest.inputEdits ?? [])])) {
    if (hasSymlinkAncestor(targetRoot, rel)) { drifted.push(rel); continue; }
    const blocker = findBlockingNonDirAncestor(targetRoot, rel);
    if (blocker && !(baseManifest.entries[blocker] && planned.has(blocker))) { drifted.push(rel); continue; }
    const bEnt = baseManifest.entries[rel], liveAbs = path.join(targetRoot, rel), st = safeLstat(liveAbs);
    if (!bEnt) { if (st && !(st.isDirectory() && isBaselineDirSafeToReplace(targetRoot, rel, baseManifest.entries, planned))) drifted.push(rel); continue; }
    if (!st) { drifted.push(rel); continue; }
    if (st.isSymbolicLink()) {
      const target = (() => { try { return normalizeInRootSymlink(targetRoot, rel, readlinkSync(liveAbs)); } catch (err) { void err; return undefined; } })();
      if (bEnt.kind !== "symlink" || bEnt.symlinkTarget !== target) drifted.push(rel);
      continue;
    }
    if (!st.isFile() || bEnt.kind !== "file") { drifted.push(rel); continue; }
    const liveEnt: CowManifestEntry = { kind: "file", size: st.size, mtimeMs: st.mtimeMs, mode: st.mode & 0o777 };
    if (!cowEntriesEqual(baseTree, bEnt, targetRoot, liveEnt, rel, true)) drifted.push(rel);
  }
  return drifted.sort();
}

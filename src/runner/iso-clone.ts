import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  constants, copyFileSync, existsSync, mkdirSync, readdirSync, readlinkSync,
  rmdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  hasSymlinkAncestor, matchesGlobList, normalizeRelPath, readOptionalText,
  readSortedDirEntries, resolveSafeTargetRealpath, SAFE_RUN_ID_RE, safeLstat, safeRealpath, safeRemoveTree,
} from "../core/paths.ts";

export const DEFAULT_COW_IGNORED_DIRS = new Set([
  ".git", ".omp-rails", "node_modules", "__pycache__", ".pytest_cache", ".venv", ".cache",
  "Library", "Intermediate", "Saved", "DerivedData", "target", "dist", "build",
]);
const SKIP_BRIDGE_NAMES = new Set([
  ".git", ".omp-rails", ".omp-enhance", "__pycache__", ".pytest_cache",
  ".mypy_cache", ".ruff_cache", ".turbo", ".parcel-cache", "coverage",
]);
const HEAVY_SKIP_SCAN_DIRS = new Set(["node_modules", ".venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"]);
const NON_COW_SMALL_FILE_BYTES = 16 * 1024 * 1024;
const MAX_BRIDGE_ENTRIES = 4_096;
const MAX_BRIDGE_DIR_CHILDREN = 2_048;
const MAX_IGNORED_SCAN_DEPTH = 16;
export const SECRET_BRIDGE_RE = /(?:^|\/)\.env(?:\..+)?$|\.(?:env|pem|key)$/i;

export interface WorkspaceBridgeOptions { stripSecrets?: boolean; }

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
export function assertAllowedCowCacheDir(cacheDir: string): void {
  if (!isAllowedCowCacheDir(cacheDir)) throw new Error(`拒绝访问越界隔离缓存目录：${cacheDir}`);
}
export function detectCowSupport(targetRoot: string, cacheBase: string): { writable: boolean; isCowVolume: boolean } {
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
export function loadCowIgnoreGlobs(rootDir: string, files = [".ompignore", ".gitignore"]): string[] {
  const globs: string[] = [];
  for (const name of files) {
    const raw = readOptionalText(path.join(rootDir, name));
    if (!raw) continue;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) continue;
      const anchored = trimmed.startsWith("/"), clean = trimmed.replace(/^\/+/, ""), core = clean.replace(/\/+$/, "");
      if (!core) continue;
      globs.push(clean);
      if (!anchored && !core.includes("/")) globs.push(`**/${clean}`);
    }
  }
  return [...new Set(globs)];
}
export function isIgnoredCowPath(relPath: string, name: string, isDir: boolean, ignoreGlobs: readonly string[], gitSelected = false): boolean {
  const low = name.toLowerCase();
  if (low === ".git" || low === ".omp-rails" || (isDir && !gitSelected && DEFAULT_COW_IGNORED_DIRS.has(name))) return true;
  if (!ignoreGlobs.length) return false;
  return matchesGlobList(relPath, ignoreGlobs) || (isDir && matchesGlobList(`${relPath}/`, ignoreGlobs));
}
export function normalizeInRootSymlink(rootDir: string, rel: string, rawTarget: string): string {
  if (!path.isAbsolute(rawTarget)) return rawTarget;
  const realRoot = safeRealpath(rootDir);
  const safe = resolveSafeTargetRealpath(realRoot, rawTarget, realRoot);
  if (safe.escapesWorkspace) return rawTarget;
  return normalizeRelPath(path.relative(path.dirname(path.join(realRoot, rel)), safe.resolvedPath)) || ".";
}
export function tryClonePathCow(srcAbs: string, dstAbs: string): boolean {
  if (process.env.OMP_RAILS_FORCE_NON_COW === "1") return false;
  const args = process.platform === "darwin" ? ["-cRP", srcAbs, dstAbs] : (process.platform === "linux" ? ["-a", "--reflink=always", srcAbs, dstAbs] : null);
  if (!args) return false;
  const res = spawnSync("cp", args);
  return res.status === 0 && !res.error;
}
function matchesOmpExclude(rel: string, isDir: boolean, ompGlobs: readonly string[]): boolean {
  return ompGlobs.length > 0 && (matchesGlobList(rel, ompGlobs) || (isDir && matchesGlobList(`${rel}/`, ompGlobs)));
}
function shouldSkipHeavyScan(dirName: string, ompGlobs: readonly string[]): boolean {
  return HEAVY_SKIP_SCAN_DIRS.has(dirName) && !ompGlobs.some((g) => g.includes(dirName));
}
export function stripExcludedEntries(dstRoot: string, ompGlobs: readonly string[], stripSecrets: boolean): void {
  if (!ompGlobs.length && !stripSecrets) return;
  const walk = (absDir: string, relDir: string, depth: number): void => {
    if (depth > MAX_IGNORED_SCAN_DEPTH) return;
    for (const ent of readSortedDirEntries(absDir)) {
      const low = ent.name.toLowerCase();
      if (low === ".git" || low === ".omp-rails") continue;
      const rel = normalizeRelPath(relDir ? `${relDir}/${ent.name}` : ent.name), abs = path.join(absDir, ent.name);
      const isDir = ent.isDirectory();
      if (matchesOmpExclude(rel, isDir, ompGlobs) || (stripSecrets && !isDir && SECRET_BRIDGE_RE.test(rel))) {
        safeRemoveTree(abs);
        continue;
      }
      if (isDir && !ent.isSymbolicLink() && !shouldSkipHeavyScan(ent.name, ompGlobs)) walk(abs, rel, depth + 1);
    }
  };
  if (existsSync(dstRoot)) walk(dstRoot, "", 0);
}
export function cloneWorkspaceTreeCow(srcRoot: string, dstRoot: string, options?: WorkspaceBridgeOptions): boolean {
  if (process.env.OMP_RAILS_FORCE_NON_COW === "1" || (process.platform !== "darwin" && process.platform !== "linux")) return false;
  const ompGlobs = loadCowIgnoreGlobs(srcRoot, [".ompignore"]), stripSecrets = options?.stripSecrets === true;
  mkdirSync(dstRoot, { recursive: true });
  for (const ent of readSortedDirEntries(srcRoot)) {
    const low = ent.name.toLowerCase();
    if (low === ".git" || low === ".omp-rails") continue;
    const isDir = ent.isDirectory();
    if (matchesOmpExclude(ent.name, isDir, ompGlobs) || (stripSecrets && !isDir && SECRET_BRIDGE_RE.test(ent.name))) continue;
    if (!tryClonePathCow(path.join(srcRoot, ent.name), path.join(dstRoot, ent.name))) {
      safeRemoveTree(dstRoot);
      return false;
    }
  }
  stripExcludedEntries(dstRoot, ompGlobs, stripSecrets);
  return true;
}
export function bridgeIgnoredEntries(srcRoot: string, dstRoot: string, rawRels: Iterable<string>, options?: WorkspaceBridgeOptions): void {
  const ompGlobs = loadCowIgnoreGlobs(srcRoot, [".ompignore"]), stripSecrets = options?.stripSecrets === true;
  let count = 0;
  for (const raw of rawRels) {
    if (count >= MAX_BRIDGE_ENTRIES) break;
    const rel = normalizeRelPath(raw.replace(/\/+$/, ""));
    if (!rel || rel.split("/").some((p) => SKIP_BRIDGE_NAMES.has(p))) continue;
    if (stripSecrets && SECRET_BRIDGE_RE.test(rel)) continue;
    if (matchesOmpExclude(rel, true, ompGlobs)) continue;
    if (hasSymlinkAncestor(srcRoot, rel) || hasSymlinkAncestor(dstRoot, rel)) continue;
    const srcAbs = path.join(srcRoot, rel), dstAbs = path.join(dstRoot, rel), st = safeLstat(srcAbs);
    if (!st || safeLstat(dstAbs)) continue;
    count += 1;
    try {
      mkdirSync(path.dirname(dstAbs), { recursive: true });
      if (tryClonePathCow(srcAbs, dstAbs)) continue;
      if (st.isSymbolicLink()) symlinkSync(normalizeInRootSymlink(srcRoot, rel, readlinkSync(srcAbs)), dstAbs);
      else if (st.isFile()) {
        if (st.size <= NON_COW_SMALL_FILE_BYTES) copyFileSync(srcAbs, dstAbs, constants.COPYFILE_FICLONE);
        else symlinkSync(srcAbs, dstAbs);
      } else if (st.isDirectory()) {
        mkdirSync(dstAbs, { recursive: true });
        for (const child of readSortedDirEntries(srcAbs).slice(0, MAX_BRIDGE_DIR_CHILDREN)) {
          if (SKIP_BRIDGE_NAMES.has(child.name)) continue;
          const childRel = `${rel}/${child.name}`;
          if ((stripSecrets && SECRET_BRIDGE_RE.test(childRel)) || matchesOmpExclude(childRel, child.isDirectory(), ompGlobs)) continue;
          const childDst = path.join(dstAbs, child.name);
          if (!safeLstat(childDst)) symlinkSync(path.join(srcAbs, child.name), childDst);
        }
      }
    } catch (err) { void err; }
  }
}
export function collectIgnoredRootEntries(
  rootDir: string, ignoreGlobs: readonly string[], trackedDirs?: ReadonlySet<string>, maxEntries = MAX_BRIDGE_ENTRIES,
): string[] {
  const out: string[] = [];
  const walk = (absDir: string, relDir: string, depth: number): void => {
    if (out.length >= maxEntries || depth > MAX_IGNORED_SCAN_DEPTH) return;
    for (const ent of readSortedDirEntries(absDir)) {
      if (out.length >= maxEntries) break;
      if (SKIP_BRIDGE_NAMES.has(ent.name)) continue;
      const rel = normalizeRelPath(relDir ? `${relDir}/${ent.name}` : ent.name), isDir = ent.isDirectory();
      if (isIgnoredCowPath(rel, ent.name, isDir, ignoreGlobs)) {
        if (isDir && trackedDirs?.has(rel)) walk(path.join(absDir, ent.name), rel, depth + 1);
        else out.push(isDir ? `${rel}/` : rel);
      } else if (isDir && !ent.isSymbolicLink()) walk(path.join(absDir, ent.name), rel, depth + 1);
    }
  };
  if (existsSync(rootDir)) walk(rootDir, "", 0);
  return out;
}
export function removeCacheRunDir(cacheDir?: string): void {
  if (!cacheDir || !isAllowedCowCacheDir(cacheDir)) return;
  const parent = path.dirname(safeRealpath(cacheDir));
  safeRemoveTree(cacheDir);
  try {
    if (existsSync(parent) && readdirSync(parent).length === 0) rmdirSync(parent);
  } catch (err) { void err; }
}
export function pruneOrphanCacheDirs(targetRoot: string, keepRunIds: ReadonlySet<string>): number {
  const base = resolveCowProjectCacheBase(targetRoot);
  if (!existsSync(base)) return 0;
  let removed = 0;
  try {
    for (const name of readdirSync(base)) {
      if (name === "undo-blobs" || !SAFE_RUN_ID_RE.test(name) || keepRunIds.has(name)) continue;
      const dir = path.join(base, name);
      if (isAllowedCowCacheDir(dir) && safeLstat(dir)?.isDirectory()) { safeRemoveTree(dir); removed += 1; }
    }
    if (readdirSync(base).length === 0) rmdirSync(base);
  } catch (err) { void err; }
  return removed;
}

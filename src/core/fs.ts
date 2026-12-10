export { DEFAULT_SKIP_DIRS } from "./git-files.ts";
import { DEFAULT_SKIP_DIRS, type GitFiles, hasWorkspaceParents, listGitFilesSync, shouldTrackInWorkspaceSnapshot } from "./git-files.ts";
export { getGitHeadShaSync, listGitDirtyPathsSync, resolveGitRootSync } from "./git-files.ts";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, rmSync, statSync, writeFileSync, type Stats } from "node:fs";
import path from "node:path";
import { recordDiagnostic } from "./diagnostics.ts";
import { verifyReadRange, type ReadRangeMeta } from "./read-coverage.ts";
import type { ArtifactDigestKind, ReadDigest, RolePermissions } from "./types.ts";

export type SnapshotDigestKind = ArtifactDigestKind;
export interface SnapshotEntry { sha256: string; byteSize: number; digestKind?: SnapshotDigestKind }
export interface SnapshotWorkspaceOptions {
  includeGlobs?: readonly string[]; respectGitignore?: boolean; extraSkipDirs?: readonly string[];
  maxStreamHashBytes?: number; maxFullHashBytes?: number;
}
export const MAX_STREAM_HASH_BYTES = 512 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024, sharedChunkBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
const RACILY_CLEAN_WINDOW_MS = 2_000, MAX_HASH_CACHE_SIZE = 100_000, MAX_GLOB_CACHE_SIZE = 2_048, MAX_GITIGNORE_CACHE_SIZE = 1_024;

interface CachedFileHash { dev: number; ino: number; mtimeMs: number; ctimeMs: number; size: number; sha256: string; slot: number; tick: number }
interface ParsedGitignoreRule { isNeg: boolean; globs: string[]; dirGlobs: string[] }
interface ParsedGitignore { mtimeMs: number; size: number; rules: ParsedGitignoreRule[] }
interface GitignoreLayer { baseRel: string; parsed: ParsedGitignore }

const fileHashCache = new Map<string, CachedFileHash>(), compiledGlobCache = new Map<string, Bun.Glob | null>(), gitignoreCache = new Map<string, ParsedGitignore>();
const hashCacheKeys: string[] = [];
let hashCacheTick = 0;

function evictOneHashCacheEntry(): void {
  const len = hashCacheKeys.length;
  if (len === 0) return;
  const i1 = Math.floor(Math.random() * len);
  const i2 = Math.floor(Math.random() * len);
  const e1 = fileHashCache.get(hashCacheKeys[i1]!);
  const e2 = fileHashCache.get(hashCacheKeys[i2]!);
  const cold1 = e1 ? hashCacheTick - e1.tick > MAX_HASH_CACHE_SIZE : true;
  const cold2 = e2 ? hashCacheTick - e2.tick > MAX_HASH_CACHE_SIZE : true;
  const victimIdx = cold2 && !cold1 ? i2 : i1;
  const victimKey = hashCacheKeys[victimIdx]!;
  const lastKey = hashCacheKeys.pop()!;
  if (victimIdx < hashCacheKeys.length) {
    hashCacheKeys[victimIdx] = lastKey;
    const moved = fileHashCache.get(lastKey);
    if (moved) moved.slot = victimIdx;
  }
  fileHashCache.delete(victimKey);
}

export const normalizeRelPath = (value: string): string => value.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");

export function splitBraceSafeGlobs(raw: string): string[] {
  const results: string[] = []; let cur = "", depth = 0;
  for (const ch of raw) {
    if (ch === "{") { depth += 1; cur += ch; } else if (ch === "}") { depth = Math.max(0, depth - 1); cur += ch; }
    else if (ch === "," && depth === 0) { const t = cur.trim(); if (t) results.push(t); cur = ""; } else cur += ch;
  }
  const tail = cur.trim(); if (tail) results.push(tail);
  return results;
}
function getCompiledGlob(pattern: string): Bun.Glob | null {
  const existing = compiledGlobCache.get(pattern);
  if (existing !== undefined) return existing;
  if (compiledGlobCache.size >= MAX_GLOB_CACHE_SIZE) { const old = compiledGlobCache.keys().next().value; if (old !== undefined) compiledGlobCache.delete(old); }
  try { const c = new Bun.Glob(pattern); compiledGlobCache.set(pattern, c); return c; } catch { compiledGlobCache.set(pattern, null); return null; }
}
const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
export function matchesGlobList(relPath: string, globs: readonly string[]): boolean {
  if (!globs.length) return false;
  const norm = CASE_INSENSITIVE_FS ? normalizeRelPath(relPath).toLowerCase() : normalizeRelPath(relPath);
  return globs.some((p) => {
    const raw = p.endsWith("/") && p !== "/" ? `${p.replace(/\/+$/, "")}/**` : p;
    return Boolean(getCompiledGlob(CASE_INSENSITIVE_FS ? raw.toLowerCase() : raw)?.match(norm));
  });
}
function expandGitignoreRule(rawRule: string): { globs: string[]; dirGlobs: string[] } {
  let rule = rawRule; const dirOnly = rule.endsWith("/"); if (dirOnly) rule = rule.replace(/\/+$/, "");
  const anchored = rule.startsWith("/"); if (anchored) rule = rule.replace(/^\/+/, "");
  if (!rule) return { globs: [], dirGlobs: [] };
  const bases = anchored || rule.includes("/") ? [rule] : [rule, `**/${rule}`], globs: string[] = [], dirGlobs: string[] = [];
  for (const base of bases) { if (dirOnly) { dirGlobs.push(base); globs.push(`${base}/**`); } else globs.push(base, `${base}/**`); }
  return { globs, dirGlobs };
}
function parseGitignoreFile(filePath: string): ParsedGitignore | null {
  if (!existsSync(filePath)) return null;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    const cached = gitignoreCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached;
    const rules: ParsedGitignoreRule[] = [];
    for (const rawLine of readFileSync(filePath, "utf8").replace(/\r\n/g, "\n").split("\n")) {
      const trimmed = rawLine.trim(); if (!trimmed || trimmed.startsWith("#")) continue;
      const isNeg = trimmed.startsWith("!"), body = isNeg ? trimmed.slice(1).trim() : trimmed; if (!body) continue;
      const exp = expandGitignoreRule(body);
      if (exp.globs.length === 0 && exp.dirGlobs.length === 0) continue;
      rules.push({ isNeg, globs: exp.globs, dirGlobs: exp.dirGlobs });
    }
    const parsed: ParsedGitignore = { mtimeMs: st.mtimeMs, size: st.size, rules };
    if (!gitignoreCache.has(filePath) && gitignoreCache.size >= MAX_GITIGNORE_CACHE_SIZE) {
      const oldest = gitignoreCache.keys().next().value;
      if (oldest !== undefined) gitignoreCache.delete(oldest);
    }
    gitignoreCache.set(filePath, parsed);
    return parsed;
  } catch { return null; }
}
function loadRootGitignoreLayers(cwd: string): GitignoreLayer[] {
  const layers: GitignoreLayer[] = [];
  const root = parseGitignoreFile(path.join(cwd, ".gitignore"));
  if (root) layers.push({ baseRel: "", parsed: root });
  return layers;
}
function isIgnoredByGitignoreLayers(relPath: string, isDir: boolean, layers: readonly GitignoreLayer[]): boolean {
  if (layers.length === 0) return false;
  let ignored = false;
  for (const layer of layers) {
    let localRel = relPath;
    if (layer.baseRel) {
      if (!relPath.startsWith(`${layer.baseRel}/`)) continue;
      localRel = relPath.slice(layer.baseRel.length + 1);
    }
    for (const rule of layer.parsed.rules) {
      if (matchesGlobList(localRel, rule.globs) || (isDir && matchesGlobList(localRel, rule.dirGlobs))) {
        ignored = !rule.isNeg;
      }
    }
  }
  return ignored;
}

export function hashFileSync(fullPath: string, maxStreamHashBytes = MAX_STREAM_HASH_BYTES, nowMs = Date.now(), preStat?: Stats): SnapshotEntry | null {
  let st = preStat;
  if (!st) { try { st = statSync(fullPath); } catch { return null; } }
  if (!st.isFile()) return null;
  if (st.size > maxStreamHashBytes) return { sha256: `stat:${st.size}:${Math.trunc(st.mtimeMs)}`, byteSize: st.size, digestKind: "stat_fingerprint" };
  const cached = fileHashCache.get(fullPath), safe = nowMs - st.mtimeMs >= RACILY_CLEAN_WINDOW_MS && nowMs - st.ctimeMs >= RACILY_CLEAN_WINDOW_MS;
  if (safe && cached && cached.dev === st.dev && cached.ino === st.ino && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs && cached.size === st.size) {
    cached.tick = ++hashCacheTick;
    return { sha256: cached.sha256, byteSize: st.size, digestKind: "sha256" };
  }
  let fd: number | null = null;
  try {
    fd = openSync(fullPath, "r"); const hasher = new Bun.CryptoHasher("sha256"); let totalRead = 0;
    while (true) {
      const n = readSync(fd, sharedChunkBuf, 0, STREAM_CHUNK_BYTES, totalRead); if (n <= 0) break;
      hasher.update(sharedChunkBuf.subarray(0, n)); totalRead += n;
      if (totalRead > maxStreamHashBytes) return null; // Changed while reading, no comparable digest.
    }
    const end = statSync(fullPath);
    if (end.dev !== st.dev || end.ino !== st.ino || end.ctimeMs !== st.ctimeMs || end.mtimeMs !== st.mtimeMs || totalRead !== end.size) {
      throw new Error("File changed while hashing");
    }
    const sha256 = hasher.digest("hex");
    if (cached) {
      cached.dev = st.dev; cached.ino = st.ino; cached.mtimeMs = st.mtimeMs; cached.ctimeMs = st.ctimeMs;
      cached.size = totalRead; cached.sha256 = sha256; cached.tick = ++hashCacheTick;
    } else {
      if (fileHashCache.size >= MAX_HASH_CACHE_SIZE) evictOneHashCacheEntry();
      const slot = hashCacheKeys.length;
      hashCacheKeys.push(fullPath);
      fileHashCache.set(fullPath, { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: totalRead, sha256, slot, tick: ++hashCacheTick });
    }
    return { sha256, byteSize: totalRead, digestKind: "sha256" };
  } catch { return null; }
  finally { if (fd !== null) { try { closeSync(fd); } catch (err) { recordDiagnostic("fs:close", `Failed to close fd for "${fullPath}"`, { error: err }); } } }
}

function recordFile(snapshot: Map<string, SnapshotEntry>, cwd: string, rel: string, limit: number, now: number) {
  const file = path.join(cwd, rel);
  const entry = snapshotSinglePathSync(file, limit, now);
  if (entry) snapshot.set(rel, entry);
  else {
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (st?.isFile() || st?.isSymbolicLink()) throw new Error(`Cannot snapshot ${rel}`);
  }
}

export function snapshotGitFilesSync(
  cwd: string, files: GitFiles, includeGlobs?: readonly string[], extraSkips?: ReadonlySet<string> | null, limit = MAX_STREAM_HASH_BYTES,
) {
  const checked = new Map<string, boolean>(), snapshot = new Map<string, SnapshotEntry>(), now = Date.now();
  for (const group of [files.tracked, files.others]) {
    for (const rel of group) {
      if (includeGlobs && !matchesGlobList(rel, includeGlobs)) continue;
      if (!shouldTrackInWorkspaceSnapshot(rel, files, extraSkips)) continue;
      if (hasWorkspaceParents(cwd, rel, checked)) recordFile(snapshot, cwd, rel, limit, now);
    }
  }
  return snapshot;
}

export function snapshotWorkspace(cwd: string, includeOrOptions?: readonly string[] | SnapshotWorkspaceOptions): Map<string, SnapshotEntry> {
  const opts: SnapshotWorkspaceOptions = Array.isArray(includeOrOptions) ? { includeGlobs: includeOrOptions } : ((includeOrOptions as SnapshotWorkspaceOptions | undefined) ?? {});
  const includeGlobs = opts.includeGlobs, maxBytes = opts.maxStreamHashBytes ?? opts.maxFullHashBytes ?? MAX_STREAM_HASH_BYTES;
  const extraSkips = opts.extraSkipDirs?.length ? new Set(opts.extraSkipDirs) : null;
  const respectGi = opts.respectGitignore !== false;
  const gitFiles = listGitFilesSync(cwd, respectGi);
  const rootLayers = !gitFiles && respectGi ? loadRootGitignoreLayers(cwd) : [];
  const exclude = !gitFiles && respectGi ? parseGitignoreFile(path.join(cwd, ".git/info/exclude")) : null;
  const nowMs = Date.now(), snapshot = new Map<string, SnapshotEntry>();
  if (gitFiles) return snapshotGitFilesSync(cwd, gitFiles, includeGlobs, extraSkips, maxBytes);
  const walk = (dir: string, relDir: string, layers: readonly GitignoreLayer[]): void => {
    let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    let curLayers = layers;
    if (respectGi && relDir && entries.some((e) => e.name === ".gitignore" && e.isFile())) {
      const nested = parseGitignoreFile(path.join(dir, ".gitignore"));
      if (nested) curLayers = [...layers, { baseRel: relDir, parsed: nested }];
    }
    const rules = exclude ? [...curLayers, { baseRel: "", parsed: exclude }] : curLayers;
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        const rel = normalizeRelPath(path.relative(cwd, full));
        if (isIgnoredByGitignoreLayers(rel, false, rules) || (includeGlobs && !matchesGlobList(rel, includeGlobs))) continue;
        recordFile(snapshot, cwd, rel, maxBytes, nowMs);
      } else if (e.isDirectory()) {
        if (DEFAULT_SKIP_DIRS.has(e.name) || extraSkips?.has(e.name)) continue;
        const rel = normalizeRelPath(path.relative(cwd, full));
        if (isIgnoredByGitignoreLayers(rel, true, rules)) continue;
        walk(full, rel, curLayers);
      } else if (e.isFile()) {
        const rel = normalizeRelPath(path.relative(cwd, full));
        if (isIgnoredByGitignoreLayers(rel, false, rules) || (includeGlobs && !matchesGlobList(rel, includeGlobs))) continue;
        recordFile(snapshot, cwd, rel, maxBytes, nowMs);
      }
    }
  };
  walk(cwd, "", rootLayers);
  const projectSkillsDir = path.join(cwd, ".omp", "skills");
  if (!extraSkips?.has(".omp") && existsSync(projectSkillsDir)) walk(projectSkillsDir, ".omp/skills", rootLayers);
  return snapshot;
}

export function shouldIncludeInWorkspaceSnapshot(cwd: string, relPath: string, options?: SnapshotWorkspaceOptions): boolean {
  const norm = normalizeRelPath(relPath);
  if (!norm || norm === ".") return false;
  const extraSkips = options?.extraSkipDirs?.length ? new Set(options.extraSkipDirs) : null;
  const parts = norm.split("/");
  if (parts.includes("..") || path.isAbsolute(norm) || (options?.includeGlobs && !matchesGlobList(norm, options.includeGlobs))) return false;
  const files = listGitFilesSync(cwd, options?.respectGitignore !== false);
  if (files && !hasWorkspaceParents(cwd, norm, new Map())) return false;
  if (files) return shouldTrackInWorkspaceSnapshot(norm, files, extraSkips);
  if (parts.slice(0, -1).some(d => extraSkips?.has(d))) return false;
  const layers = options?.respectGitignore === false ? [] : loadRootGitignoreLayers(cwd);
  const exclude = options?.respectGitignore === false ? null : parseGitignoreFile(path.join(cwd, ".git/info/exclude"));
  for (let i = 0; i < parts.length; i++) {
    const dir = i < parts.length - 1, prefix = parts.slice(0, i + 1).join("/");
    if (dir && DEFAULT_SKIP_DIRS.has(parts[i]!) && !(i === 0 && norm.startsWith(".omp/skills/"))) return false;
    if (isIgnoredByGitignoreLayers(prefix, dir, exclude ? [...layers, { baseRel: "", parsed: exclude }] : layers)) return false;
    if (dir && options?.respectGitignore !== false) {
      const nested = parseGitignoreFile(path.join(cwd, prefix, ".gitignore"));
      if (nested) layers.push({ baseRel: prefix, parsed: nested });
    }
  }
  return true;
}

export function snapshotSinglePathSync(fullPath: string, limit = MAX_STREAM_HASH_BYTES, now = Date.now()): SnapshotEntry | null {
  try {
    const st = lstatSync(fullPath);
    if (st.isSymbolicLink()) {
      const t = readlinkSync(fullPath);
      return { sha256: `symlink:${t}`, byteSize: Buffer.byteLength(t), digestKind: "symlink" };
    }
    return st.isFile() ? hashFileSync(fullPath, limit, now, st) : null;
  } catch { return null; }
}

export interface DigestVerifyResult {
  ok: boolean;
  actualDigest?: string;
  actualKind?: SnapshotDigestKind;
  byteSize?: number;
  reason?: "missing" | "unreadable" | "content_drifted" | "metadata_changed" | "strong_hash_required";
}

export function verifyArtifactDigest(
  fullPath: string, expected: Pick<SnapshotEntry, "sha256" | "digestKind">, options: { requireStrongHash?: boolean } = {},
): DigestVerifyResult {
  const metadata = expected.digestKind === "stat_fingerprint" || expected.sha256.startsWith("stat:");
  const kind = metadata ? "stat_fingerprint" : expected.digestKind ?? (expected.sha256.startsWith("symlink:") ? "symlink" : "sha256");
  const live = snapshotSinglePathSync(fullPath, metadata ? -1 : Infinity);
  if (!live) {
    try { if (!lstatIfPresent(fullPath)) return { ok: false, reason: "missing" }; }
    catch (err) { recordDiagnostic("fs:verify_digest", `Failed to lstat "${fullPath}"`, { error: err }); }
    return { ok: false, reason: "unreadable" };
  }
  const actual = { actualDigest: live.sha256, actualKind: live.digestKind, byteSize: live.byteSize };
  if (metadata && options.requireStrongHash) return { ...actual, ok: false, reason: "strong_hash_required" };
  if (live.digestKind === "stat_fingerprint" && !metadata) return { ...actual, ok: false, reason: "unreadable" };
  if (kind !== live.digestKind || expected.sha256 !== live.sha256) {
    return { ...actual, ok: false, reason: metadata ? "metadata_changed" : "content_drifted" };
  }
  return { ...actual, ok: true };
}

export function computeSnapshotFingerprint(snapshot: ReadonlyMap<string, SnapshotEntry>): string {
  const hasher = new Bun.CryptoHasher("sha256");
  for (const relPath of [...snapshot.keys()].sort()) hasher.update(`${relPath}\0${snapshot.get(relPath)!.sha256}\n`);
  return hasher.digest("hex");
}
export const computeWorkspaceFingerprint = (cwd: string, options?: SnapshotWorkspaceOptions): string => computeSnapshotFingerprint(snapshotWorkspace(cwd, options));
export const hashFileExactSync = (fullPath: string): SnapshotEntry | null => hashFileSync(fullPath, Number.POSITIVE_INFINITY);

export function isConfigIntegrityPath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath).replace(/^\/+/, "").toLowerCase();
  return norm === ".omp/plugin-overrides.json"
    || norm === ".omp/enhance.yaml"
    || norm === ".omp/enhance.yml"
    || norm === ".omp/roles"
    || norm.startsWith(".omp/roles/");
}
export function isProjectSkillPath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath).replace(/^\/+/, "").toLowerCase();
  return norm === ".omp/skills" || norm.startsWith(".omp/skills/");
}
export function hasExplicitSkillWriteGrant(permissions: Pick<RolePermissions, "grantedPaths" | "writable">, relPath: string): boolean {
  const norm = normalizeRelPath(relPath);
  if (permissions.grantedPaths?.some((p) => normalizeRelPath(p) === norm)) return true;
  return Boolean(permissions.writable?.some((g) => {
    const lead = normalizeRelPath(g).replace(/\/\*.*$/, "");
    return isProjectSkillPath(lead) && matchesGlobList(norm, [g]);
  }));
}
export function snapshotConfigIntegrity(cwd: string): Map<string, SnapshotEntry> {
  const integrity = new Map<string, SnapshotEntry>(), nowMs = Date.now();
  for (const relFile of [".omp/plugin-overrides.json", ".omp/enhance.yaml", ".omp/enhance.yml"]) {
    const h = snapshotSinglePathSync(path.join(cwd, relFile), MAX_STREAM_HASH_BYTES, nowMs);
    if (h) integrity.set(relFile, h);
  }
  const walkRoles = (dir: string): void => {
    let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory() && !e.isSymbolicLink()) { walkRoles(full); continue; }
      if (e.isFile() || e.isSymbolicLink()) {
        const h = snapshotSinglePathSync(full, MAX_STREAM_HASH_BYTES, nowMs);
        if (h) integrity.set(normalizeRelPath(path.relative(cwd, full)), h);
      }
    }
  };
  const rolesDir = path.join(cwd, ".omp", "roles"); if (existsSync(rolesDir)) walkRoles(rolesDir);
  return integrity;
}
export function diffSnapshots(before: ReadonlyMap<string, SnapshotEntry>, after: ReadonlyMap<string, SnapshotEntry>): { added: string[]; modified: string[]; deleted: string[] } {
  const added: string[] = [], modified: string[] = [], deleted: string[] = [];
  for (const [p, e] of after) { const prev = before.get(p); if (!prev) added.push(p); else if (prev.sha256 !== e.sha256) modified.push(p); }
  for (const p of before.keys()) if (!after.has(p)) deleted.push(p);
  return { added: added.sort(), modified: modified.sort(), deleted: deleted.sort() };
}
const tryRealpath = (target: string): string => { try { return realpathSync(target); } catch { return path.resolve(target); } };
export const resolveWorkspaceRealpath = (cwd: string): string => tryRealpath(path.resolve(cwd));
const MAX_SYMLINK_HOPS = 40;
export function resolveSafeTargetRealpath(cwd: string, targetPath: string, preRealCwd?: string): { resolvedPath: string; relPath: string; escapesWorkspace: boolean } {
  const realCwd = preRealCwd ?? tryRealpath(path.resolve(cwd)), missing: string[] = [];
  let probe = path.resolve(realCwd, targetPath), hops = 0;
  for (;;) {
    let st: Stats | null = null;
    try { st = lstatSync(probe); } catch (err: any) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") return { resolvedPath: probe, relPath: "", escapesWorkspace: true };
    }
    if (st?.isSymbolicLink()) {
      if (++hops > MAX_SYMLINK_HOPS) return { resolvedPath: probe, relPath: "", escapesWorkspace: true };
      try {
        const target = path.resolve(tryRealpath(path.dirname(probe)), readlinkSync(probe));
        probe = missing.length ? path.join(target, ...missing) : target;
        missing.length = 0;
      } catch { return { resolvedPath: probe, relPath: "", escapesWorkspace: true }; }
      continue;
    }
    if (st) break;
    const parent = path.dirname(probe);
    if (parent === probe) break;
    missing.unshift(path.basename(probe));
    probe = parent;
  }
  const anchor = existsSync(probe) ? tryRealpath(probe) : probe, resolvedPath = missing.length ? path.join(anchor, ...missing) : anchor;
  const rawRel = path.relative(realCwd, resolvedPath).replaceAll("\\", "/");
  return { resolvedPath, relPath: normalizeRelPath(rawRel), escapesWorkspace: rawRel === ".." || rawRel.startsWith("../") || path.isAbsolute(rawRel) };
}
export interface FindBoundaryViolationsInput { cwd: string; before: ReadonlyMap<string, SnapshotEntry>; after?: ReadonlyMap<string, SnapshotEntry>; permissions: RolePermissions; beforeIntegrity?: ReadonlyMap<string, SnapshotEntry> | null; afterIntegrity?: ReadonlyMap<string, SnapshotEntry> | null; }
export function findBoundaryViolations(input: FindBoundaryViolationsInput): string[] {
  const violations = new Set<string>();
  if (input.beforeIntegrity) { const d = diffSnapshots(input.beforeIntegrity, input.afterIntegrity ?? snapshotConfigIntegrity(input.cwd)); for (const p of [...d.added, ...d.modified, ...d.deleted]) violations.add(p); }
  const prot = input.permissions.protected ?? [], writ = input.permissions.writable;
  const granted = input.permissions.grantedPaths?.length ? new Set(input.permissions.grantedPaths.map(normalizeRelPath)) : null;
  const diff = diffSnapshots(input.before, input.after ?? snapshotWorkspace(input.cwd));
  for (const rel of [...diff.added, ...diff.modified, ...diff.deleted]) {
    if (granted?.has(normalizeRelPath(rel))) continue;
    if (isProjectSkillPath(rel)) {
      if (!hasExplicitSkillWriteGrant(input.permissions, rel)) violations.add(rel);
      continue;
    }
    if (prot.length && matchesGlobList(rel, prot)) { violations.add(rel); continue; }
    if (writ !== undefined && (writ.length === 0 || !matchesGlobList(rel, writ))) violations.add(rel);
  }
  return [...violations].sort();
}
export function findProtectedViolations(
  cwd: string,
  before: ReadonlyMap<string, SnapshotEntry>,
  protectedGlobs: readonly string[],
  after?: ReadonlyMap<string, SnapshotEntry>,
  grantedPaths?: readonly string[],
): string[] {
  if (!protectedGlobs.length) return [];
  const granted = grantedPaths?.length ? new Set(grantedPaths.map(normalizeRelPath)) : null;
  const d = diffSnapshots(before, after ?? snapshotWorkspace(cwd));
  return [...d.added, ...d.modified, ...d.deleted]
    .filter((rel) => !granted?.has(normalizeRelPath(rel)) && matchesGlobList(rel, protectedGlobs))
    .sort();
}
const MAX_PROTECTED_BACKUP_FILE_BYTES = 2 * 1024 * 1024, MAX_PROTECTED_BACKUP_TOTAL_BYTES = 32 * 1024 * 1024;
export function snapshotProtectedFiles(cwd: string, before: ReadonlyMap<string, SnapshotEntry>, protectedGlobs: readonly string[]): Map<string, Buffer> {
  const backup = new Map<string, Buffer>(); if (!protectedGlobs.length || protectedGlobs.includes("**")) return backup;
  let total = 0;
  for (const [rel, e] of before) {
    if (e.digestKind === "symlink" || e.byteSize > MAX_PROTECTED_BACKUP_FILE_BYTES || !matchesGlobList(rel, protectedGlobs)) continue;
    if (total + e.byteSize > MAX_PROTECTED_BACKUP_TOTAL_BYTES) break;
    try { const buf = readFileSync(path.join(cwd, rel)); backup.set(rel, buf); total += buf.byteLength; }
    catch (err) { recordDiagnostic("fs:protected_backup", `Failed to back up protected file "${rel}"`, { cwd, error: err }); }
  }
  return backup;
}
export function restoreProtectedFiles(
  cwd: string,
  before: ReadonlyMap<string, SnapshotEntry>,
  after: ReadonlyMap<string, SnapshotEntry>,
  protectedGlobs: readonly string[],
  backup: ReadonlyMap<string, Buffer>,
  attributableDigests?: ReadonlyMap<string, string | null>,
  grantedPaths?: readonly string[],
): string[] {
  if (!protectedGlobs.length || protectedGlobs.includes("**")) return [];
  const granted = grantedPaths?.length ? new Set(grantedPaths.map(normalizeRelPath)) : null;
  const canRb = (rel: string): boolean => !granted?.has(normalizeRelPath(rel))
    && (!attributableDigests || (attributableDigests.has(rel) && (after.get(rel)?.sha256 ?? null) === attributableDigests.get(rel)));
  const restored: string[] = [], diff = diffSnapshots(before, after);
  for (const rel of diff.added) {
    if (matchesGlobList(rel, protectedGlobs) && canRb(rel)) {
      try { rmSync(path.join(cwd, rel), { force: true }); restored.push(rel); }
      catch (err) { recordDiagnostic("fs:protected_restore", `Failed to remove added protected file "${rel}"`, { cwd, error: err }); }
    }
  }
  for (const rel of [...diff.modified, ...diff.deleted]) {
    if (!matchesGlobList(rel, protectedGlobs) || !canRb(rel)) continue;
    const orig = backup.get(rel); if (!orig) continue;
    try { const full = path.join(cwd, rel); mkdirSync(path.dirname(full), { recursive: true }); writeFileSync(full, orig); restored.push(rel); }
    catch (err) { recordDiagnostic("fs:protected_restore", `Failed to restore protected file "${rel}"`, { cwd, error: err }); }
  }
  return restored.sort();
}
export function isExplicitBashWriteTarget(command: string, relPath: string): boolean {
  const esc = normalizeRelPath(relPath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), p = `["']?(?:\\.\\/)?${esc}(?:["'\\s;|&)]|$)`;
  return new RegExp(`(?:^|[\\s;|&(])(?:[12&]?>|>>|<>)\\s*${p}|\\b(?:tee|rm|touch|truncate|unlink)\\b[^|;&\\n]*${p}|\\bsed\\b[^|;&\\n]*\\s-i\\b[^|;&\\n]*${p}|\\b(?:cp|mv|install)\\b[^|;&\\n]+\\s+${p}|\\bdd\\b[^|;&\\n]*\\bof=${p}|(?:writeFile|appendFile|unlink|rm)(?:Sync)?\\s*\\([^)\\n]*["'](?:\\.\\/)?${esc}["']|open\\s*\\([^)\\n]*["'](?:\\.\\/)?${esc}["'][^)\\n]*["'][wa+]|["'](?:\\.\\/)?${esc}["']\\)\\.(?:write_text|write_bytes|unlink)\\s*\\(`, "i").test(command);
}
export function captureReadToolDigests(
  cwd: string, toolName: string, touchedPaths: readonly string[], rawText: string | undefined,
  preShas?: ReadonlyMap<string, string>, baseline?: ReadonlyMap<string, SnapshotEntry> | null, meta: ReadRangeMeta = {},
): Record<string, ReadDigest> {
  const out: Record<string, ReadDigest> = {};
  if (toolName !== "read" && toolName !== "grep" && toolName !== "glob" && toolName !== "find") return out;
  for (const rel of touchedPaths) {
    const entry = snapshotSinglePathSync(path.resolve(cwd, rel));
    const live = entry?.sha256, pre = preShas?.get(rel);
    if (toolName === "read" && touchedPaths.length === 1 && rawText !== undefined) {
      const rawSha = new Bun.CryptoHasher("sha256").update(rawText).digest("hex");
      if (rawSha === live || rawSha === pre || rawSha === baseline?.get(rel)?.sha256) { out[rel] = rawSha; continue; }
    }
    const dig = pre ?? live;
    if (!dig) continue;
    const range = toolName === "read" && touchedPaths.length === 1 && (!pre || pre === live) && entry?.digestKind === "sha256" && rawText !== undefined
      ? verifyReadRange(path.resolve(cwd, rel), dig, entry.byteSize, rawText, meta) : undefined;
    out[rel] = range ? { snapshot: dig, coverage: range } : { snapshot: dig };
  }
  return out;
}

// When an ancestor becomes a file, all its former children cease to exist.
export function lstatIfPresent(file: string): Stats | undefined {
  try { return lstatSync(file); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw error;
  }
}

export function hasNestedFile(rel: string, files: Iterable<string>) {
  for (const file of files) if (file.startsWith(rel + "/")) return true;
  return false;
}

export function deletedFileIsAbsent(cwd: string, rel: string, liveFiles: Iterable<string>) {
  const entry = lstatIfPresent(path.join(cwd, rel));
  return !entry || (entry.isDirectory() && hasNestedFile(rel, liveFiles));
}

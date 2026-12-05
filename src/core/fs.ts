import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { RolePermissions } from "./types.ts";

export type SnapshotDigestKind = "sha256" | "stat_fingerprint" | "symlink";
export interface SnapshotEntry { sha256: string; byteSize: number; digestKind?: SnapshotDigestKind }
export interface SnapshotWorkspaceOptions {
  includeGlobs?: readonly string[]; respectGitignore?: boolean; extraSkipDirs?: readonly string[];
  maxStreamHashBytes?: number; maxFullHashBytes?: number;
}
export const DEFAULT_SKIP_DIRS: ReadonlySet<string> = new Set([
  ".git", "node_modules", ".omp-enhance", ".omp", ".venv", "venv",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "target", "dist", "build", ".next", ".turbo",
]);
export const MAX_STREAM_HASH_BYTES = 512 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024, sharedChunkBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
const RACILY_CLEAN_WINDOW_MS = 2_000, MAX_HASH_CACHE_SIZE = 100_000, MAX_GLOB_CACHE_SIZE = 2_048;

interface CachedFileHash { dev: number; ino: number; mtimeMs: number; ctimeMs: number; size: number; sha256: string; slot: number; tick: number }
interface ParsedGitignoreRule { isNeg: boolean; globs: string[]; dirGlobs: string[] }
interface ParsedGitignore { mtimeMs: number; size: number; rules: ParsedGitignoreRule[]; hasNegate: boolean }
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
export function matchesGlobList(relPath: string, globs: readonly string[]): boolean {
  if (!globs.length) return false;
  const norm = normalizeRelPath(relPath);
  return globs.some((p) => Boolean(getCompiledGlob(p.endsWith("/") && p !== "/" ? `${p.replace(/\/+$/, "")}/**` : p)?.match(norm)));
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
    let hasNegate = false;
    for (const rawLine of readFileSync(filePath, "utf8").replace(/\r\n/g, "\n").split("\n")) {
      const trimmed = rawLine.trim(); if (!trimmed || trimmed.startsWith("#")) continue;
      const isNeg = trimmed.startsWith("!"), body = isNeg ? trimmed.slice(1).trim() : trimmed; if (!body) continue;
      const exp = expandGitignoreRule(body);
      if (exp.globs.length === 0 && exp.dirGlobs.length === 0) continue;
      if (isNeg) hasNegate = true;
      rules.push({ isNeg, globs: exp.globs, dirGlobs: exp.dirGlobs });
    }
    const parsed: ParsedGitignore = { mtimeMs: st.mtimeMs, size: st.size, rules, hasNegate };
    gitignoreCache.set(filePath, parsed);
    return parsed;
  } catch { return null; }
}
function resolveGitInfoExcludePath(cwd: string): string | null {
  const dotGit = path.join(cwd, ".git");
  if (!existsSync(dotGit)) return null;
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) return path.join(dotGit, "info", "exclude");
    if (st.isFile()) {
      const m = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/im);
      if (!m) return null;
      const gitDir = path.resolve(cwd, m[1]!.trim());
      const commonFile = path.join(gitDir, "commondir");
      const commonDir = existsSync(commonFile)
        ? path.resolve(gitDir, readFileSync(commonFile, "utf8").trim())
        : gitDir;
      return path.join(commonDir, "info", "exclude");
    }
  } catch {}
  return null;
}
function loadRootGitignoreLayers(cwd: string): GitignoreLayer[] {
  const layers: GitignoreLayer[] = [];
  const excludePath = resolveGitInfoExcludePath(cwd);
  const excl = excludePath ? parseGitignoreFile(excludePath) : null;
  if (excl) layers.push({ baseRel: "", parsed: excl });
  const rootGi = parseGitignoreFile(path.join(cwd, ".gitignore"));
  if (rootGi) layers.push({ baseRel: "", parsed: rootGi });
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

export function hashFileSync(fullPath: string, maxStreamHashBytes = MAX_STREAM_HASH_BYTES, nowMs = Date.now()): SnapshotEntry | null {
  let st; try { st = statSync(fullPath); } catch { return null; }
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
      if (totalRead > maxStreamHashBytes) return { sha256: `stat:${totalRead}:${Math.trunc(st.mtimeMs)}`, byteSize: totalRead, digestKind: "stat_fingerprint" };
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
  } catch { return existsSync(fullPath) ? { sha256: `stat:${st.size}:${Math.trunc(st.mtimeMs)}`, byteSize: st.size, digestKind: "stat_fingerprint" } : null; }
  finally { if (fd !== null) { try { closeSync(fd); } catch {} } }
}

export function snapshotWorkspace(cwd: string, includeOrOptions?: readonly string[] | SnapshotWorkspaceOptions): Map<string, SnapshotEntry> {
  const opts: SnapshotWorkspaceOptions = Array.isArray(includeOrOptions) ? { includeGlobs: includeOrOptions } : ((includeOrOptions as SnapshotWorkspaceOptions | undefined) ?? {});
  const includeGlobs = opts.includeGlobs, maxBytes = opts.maxStreamHashBytes ?? opts.maxFullHashBytes ?? MAX_STREAM_HASH_BYTES;
  const extraSkips = opts.extraSkipDirs?.length ? new Set(opts.extraSkipDirs) : null;
  const respectGi = opts.respectGitignore !== false;
  const rootLayers = respectGi ? loadRootGitignoreLayers(cwd) : [];
  const nowMs = Date.now(), snapshot = new Map<string, SnapshotEntry>();
  const walk = (dir: string, relDir: string, layers: readonly GitignoreLayer[]): void => {
    let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    let curLayers = layers;
    if (respectGi && relDir && entries.some((e) => e.name === ".gitignore" && e.isFile())) {
      const nested = parseGitignoreFile(path.join(dir, ".gitignore"));
      if (nested) curLayers = [...layers, { baseRel: relDir, parsed: nested }];
    }
    const hasNeg = curLayers.some((l) => l.parsed.hasNegate);
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        const rel = normalizeRelPath(path.relative(cwd, full));
        if (isIgnoredByGitignoreLayers(rel, false, curLayers) || (includeGlobs && !matchesGlobList(rel, includeGlobs))) continue;
        try { const t = readlinkSync(full); snapshot.set(rel, { sha256: `symlink:${t}`, byteSize: Buffer.byteLength(t), digestKind: "symlink" }); } catch {}
      } else if (e.isDirectory()) {
        if (DEFAULT_SKIP_DIRS.has(e.name) || extraSkips?.has(e.name)) continue;
        const rel = normalizeRelPath(path.relative(cwd, full));
        if (curLayers.length > 0 && !hasNeg && isIgnoredByGitignoreLayers(rel, true, curLayers)) continue;
        walk(full, rel, curLayers);
      } else if (e.isFile()) {
        const rel = normalizeRelPath(path.relative(cwd, full));
        if (isIgnoredByGitignoreLayers(rel, false, curLayers) || (includeGlobs && !matchesGlobList(rel, includeGlobs))) continue;
        const h = hashFileSync(full, maxBytes, nowMs); if (h) snapshot.set(rel, h);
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
  const isProjectSkill = !extraSkips?.has(".omp") && (norm === ".omp/skills" || norm.startsWith(".omp/skills/"));
  if (!isProjectSkill) {
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!;
      if (DEFAULT_SKIP_DIRS.has(seg) || extraSkips?.has(seg)) return false;
    }
  }
  if (options?.respectGitignore !== false) {
    const layers = loadRootGitignoreLayers(cwd);
    let prefix = "";
    for (let i = 0; i < parts.length - 1; i++) {
      prefix = prefix ? `${prefix}/${parts[i]!}` : parts[i]!;
      const nested = parseGitignoreFile(path.join(cwd, prefix, ".gitignore"));
      if (nested) layers.push({ baseRel: prefix, parsed: nested });
    }
    if (layers.length > 0) {
      if (isIgnoredByGitignoreLayers(norm, false, layers)) return false;
      if (!layers.some((l) => l.parsed.hasNegate)) {
        let dirPrefix = "";
        for (let i = 0; i < parts.length - 1; i++) {
          dirPrefix = dirPrefix ? `${dirPrefix}/${parts[i]!}` : parts[i]!;
          if (isIgnoredByGitignoreLayers(dirPrefix, true, layers)) return false;
        }
      }
    }
  }
  if (options?.includeGlobs && !matchesGlobList(norm, options.includeGlobs)) return false;
  return true;
}

export function snapshotSinglePathSync(fullPath: string): SnapshotEntry | null {
  try {
    const t = readlinkSync(fullPath);
    return { sha256: `symlink:${t}`, byteSize: Buffer.byteLength(t), digestKind: "symlink" };
  } catch {}
  return hashFileExactSync(fullPath);
}

export function computeSnapshotFingerprint(snapshot: ReadonlyMap<string, SnapshotEntry>): string {
  const hasher = new Bun.CryptoHasher("sha256");
  for (const relPath of [...snapshot.keys()].sort()) hasher.update(`${relPath}\0${snapshot.get(relPath)!.sha256}\n`);
  return hasher.digest("hex");
}
export const computeWorkspaceFingerprint = (cwd: string, options?: SnapshotWorkspaceOptions): string => computeSnapshotFingerprint(snapshotWorkspace(cwd, options));
export const hashFileExactSync = (fullPath: string): SnapshotEntry | null => hashFileSync(fullPath, Number.POSITIVE_INFINITY);

/**
 * Fast O(delta) dirty-path discovery in Git workspaces via `git status --porcelain=v1 -z -uall`.
 * Returns `null` when `cwd` is not a Git repository or `git` is unavailable.
 */
export function getGitHeadShaSync(cwd: string): string | null {
  if (!existsSync(path.join(cwd, ".git"))) return null;
  try {
    const res = spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: 2_000,
    });
    return res.status === 0 && typeof res.stdout === "string" ? res.stdout.trim() || null : null;
  } catch {
    return null;
  }
}

export function listGitDirtyPathsSync(cwd: string): string[] | null {
  if (!existsSync(path.join(cwd, ".git"))) return null;
  try {
    const res = spawnSync("git", ["status", "--porcelain=v1", "-z", "-uall"], {
      cwd,
      encoding: "utf8",
      timeout: 3_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (res.status !== 0 || typeof res.stdout !== "string") return null;
    const raw = res.stdout;
    if (!raw) return [];
    const tokens = raw.split("\0");
    const dirty = new Set<string>();
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const rel = normalizeRelPath(entry.slice(3));
      if (rel) dirty.add(rel);
      if ((xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") && i + 1 < tokens.length) {
        const orig = normalizeRelPath(tokens[++i] ?? "");
        if (orig) dirty.add(orig);
      }
    }
    return [...dirty];
  } catch {
    return null;
  }
}

export function snapshotConfigIntegrity(cwd: string): Map<string, SnapshotEntry> {
  const integrity = new Map<string, SnapshotEntry>(), nowMs = Date.now();
  for (const relFile of [".omp/plugin-overrides.json", ".omp/enhance.yaml", ".omp/enhance.yml"]) {
    const full = path.join(cwd, relFile); if (!existsSync(full)) continue;
    try { const t = readlinkSync(full); integrity.set(relFile, { sha256: `symlink:${t}`, byteSize: Buffer.byteLength(t), digestKind: "symlink" }); continue; } catch {}
    const h = hashFileSync(full, MAX_STREAM_HASH_BYTES, nowMs); if (h) integrity.set(relFile, h);
  }
  const walkRoles = (dir: string): void => {
    let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name), rel = normalizeRelPath(path.relative(cwd, full));
      if (e.isSymbolicLink()) { try { const t = readlinkSync(full); integrity.set(rel, { sha256: `symlink:${t}`, byteSize: Buffer.byteLength(t), digestKind: "symlink" }); } catch {} }
      else if (e.isDirectory()) walkRoles(full);
      else if (e.isFile()) { const h = hashFileSync(full, MAX_STREAM_HASH_BYTES, nowMs); if (h) integrity.set(rel, h); }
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
export function resolveSafeTargetRealpath(cwd: string, targetPath: string): { resolvedPath: string; relPath: string; escapesWorkspace: boolean } {
  const realCwd = tryRealpath(path.resolve(cwd)), missing: string[] = []; let probe = path.resolve(realCwd, targetPath);
  while (!existsSync(probe)) { const parent = path.dirname(probe); if (parent === probe) break; missing.unshift(path.basename(probe)); probe = parent; }
  const anchor = existsSync(probe) ? tryRealpath(probe) : probe, resolvedPath = missing.length ? path.join(anchor, ...missing) : anchor;
  const rawRel = path.relative(realCwd, resolvedPath).replaceAll("\\", "/");
  return { resolvedPath, relPath: normalizeRelPath(rawRel), escapesWorkspace: rawRel === ".." || rawRel.startsWith("../") || path.isAbsolute(rawRel) };
}
export interface FindBoundaryViolationsInput { cwd: string; before: ReadonlyMap<string, SnapshotEntry>; after?: ReadonlyMap<string, SnapshotEntry>; permissions: RolePermissions; beforeIntegrity?: ReadonlyMap<string, SnapshotEntry> | null; afterIntegrity?: ReadonlyMap<string, SnapshotEntry> | null; }
export function findBoundaryViolations(input: FindBoundaryViolationsInput): string[] {
  const violations = new Set<string>();
  if (input.beforeIntegrity) { const d = diffSnapshots(input.beforeIntegrity, input.afterIntegrity ?? snapshotConfigIntegrity(input.cwd)); for (const p of [...d.added, ...d.modified, ...d.deleted]) violations.add(p); }
  const prot = input.permissions.protected ?? [], writ = input.permissions.writable;
  if (!prot.length && writ === undefined) return [...violations].sort();
  const diff = diffSnapshots(input.before, input.after ?? snapshotWorkspace(input.cwd));
  for (const rel of [...diff.added, ...diff.modified, ...diff.deleted]) {
    if (prot.length && matchesGlobList(rel, prot)) { violations.add(rel); continue; }
    if (writ !== undefined && (writ.length === 0 || !matchesGlobList(rel, writ))) violations.add(rel);
  }
  return [...violations].sort();
}
export function findProtectedViolations(cwd: string, before: ReadonlyMap<string, SnapshotEntry>, protectedGlobs: readonly string[], after?: ReadonlyMap<string, SnapshotEntry>): string[] {
  if (!protectedGlobs.length) return [];
  const d = diffSnapshots(before, after ?? snapshotWorkspace(cwd));
  return [...d.added, ...d.modified, ...d.deleted].filter((rel) => matchesGlobList(rel, protectedGlobs)).sort();
}
const MAX_PROTECTED_BACKUP_FILE_BYTES = 2 * 1024 * 1024, MAX_PROTECTED_BACKUP_TOTAL_BYTES = 32 * 1024 * 1024;
export function snapshotProtectedFiles(cwd: string, before: ReadonlyMap<string, SnapshotEntry>, protectedGlobs: readonly string[]): Map<string, Buffer> {
  const backup = new Map<string, Buffer>(); if (!protectedGlobs.length || protectedGlobs.includes("**")) return backup;
  let total = 0;
  for (const [rel, e] of before) {
    if (e.digestKind === "symlink" || e.byteSize > MAX_PROTECTED_BACKUP_FILE_BYTES || !matchesGlobList(rel, protectedGlobs)) continue;
    if (total + e.byteSize > MAX_PROTECTED_BACKUP_TOTAL_BYTES) break;
    try { const buf = readFileSync(path.join(cwd, rel)); backup.set(rel, buf); total += buf.byteLength; } catch {}
  }
  return backup;
}
export function restoreProtectedFiles(cwd: string, before: ReadonlyMap<string, SnapshotEntry>, after: ReadonlyMap<string, SnapshotEntry>, protectedGlobs: readonly string[], backup: ReadonlyMap<string, Buffer>, attributableDigests?: ReadonlyMap<string, string | null>): string[] {
  if (!protectedGlobs.length || protectedGlobs.includes("**")) return [];
  const canRb = (rel: string): boolean => !attributableDigests || (attributableDigests.has(rel) && (after.get(rel)?.sha256 ?? null) === attributableDigests.get(rel));
  const restored: string[] = [], diff = diffSnapshots(before, after);
  for (const rel of diff.added) { if (matchesGlobList(rel, protectedGlobs) && canRb(rel)) { try { rmSync(path.join(cwd, rel), { force: true }); restored.push(rel); } catch {} } }
  for (const rel of [...diff.modified, ...diff.deleted]) {
    if (!matchesGlobList(rel, protectedGlobs) || !canRb(rel)) continue;
    const orig = backup.get(rel); if (!orig) continue;
    try { const full = path.join(cwd, rel); mkdirSync(path.dirname(full), { recursive: true }); writeFileSync(full, orig); restored.push(rel); } catch {}
  }
  return restored.sort();
}
export function isExplicitBashWriteTarget(command: string, relPath: string): boolean {
  const esc = normalizeRelPath(relPath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), p = `["']?(?:\\.\\/)?${esc}(?:["'\\s;|&)]|$)`;
  return new RegExp(`(?:^|[\\s;|&(])(?:[12&]?>|>>|<>)\\s*${p}|\\b(?:tee|rm|touch|truncate|unlink)\\b[^|;&\\n]*${p}|\\bsed\\b[^|;&\\n]*\\s-i\\b[^|;&\\n]*${p}|\\b(?:cp|mv|install)\\b[^|;&\\n]+\\s+${p}|\\bdd\\b[^|;&\\n]*\\bof=${p}|(?:writeFile|appendFile|unlink|rm)(?:Sync)?\\s*\\([^)\\n]*["'](?:\\.\\/)?${esc}["']|open\\s*\\([^)\\n]*["'](?:\\.\\/)?${esc}["'][^)\\n]*["'][wa+]|["'](?:\\.\\/)?${esc}["']\\)\\.(?:write_text|write_bytes|unlink)\\s*\\(`, "i").test(command);
}
export function captureReadToolDigests(cwd: string, toolName: string, touchedPaths: readonly string[], rawText: string, preShas?: ReadonlyMap<string, string>, baseline?: ReadonlyMap<string, SnapshotEntry> | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (toolName !== "read" && toolName !== "grep" && toolName !== "glob" && toolName !== "find") return out;
  for (const rel of touchedPaths) {
    const live = hashFileExactSync(path.resolve(cwd, rel))?.sha256, pre = preShas?.get(rel);
    if (toolName === "read" && touchedPaths.length === 1 && rawText.length > 0) {
      const rawSha = new Bun.CryptoHasher("sha256").update(rawText).digest("hex");
      if (rawSha === live || rawSha === pre || rawSha === baseline?.get(rel)?.sha256) { out[rel] = rawSha; continue; }
    }
    const dig = pre ?? live; if (dig) out[rel] = dig;
  }
  return out;
}

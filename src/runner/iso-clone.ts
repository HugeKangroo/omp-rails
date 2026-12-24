import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync,
  renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  hasSymlinkAncestor, matchesGlobList, normalizeRelPath, parentEscapesWorkspace, pruneEmptyParents,
  readOptionalText, readSortedDirEntries, resolveSafeTargetRealpath, SAFE_RUN_ID_RE, safeLstat, safeRealpath, safeRemoveTree,
} from "../core/paths.ts";
import { readJsonRecord } from "../core/settings.ts";

const SKIP_BRIDGE_NAMES = new Set([
  ".git", ".omp-rails", ".omp-enhance", "__pycache__", ".pytest_cache",
  ".mypy_cache", ".ruff_cache", ".turbo", ".parcel-cache", "coverage",
]);
const SMALL_BRIDGE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_BRIDGE_ENTRIES = 4_096;
const MAX_BRIDGE_DIR_CHILDREN = 2_048;
export const SECRET_BRIDGE_RE = /(?:^|\/)\.env(?:\..+)?$|\.(?:env|pem|key)$/i;

export interface WorkspaceBridgeOptions { stripSecrets?: boolean; }
export interface OvnfsReadiness {
  configuredBackend: string; configuredPath?: string; resolvedBin?: string; viaFallbackPath: boolean;
  brokenBin?: string; brokenReason?: string;
}
const OVNFS_OK_CACHE = new Set<string>();
function readOmpSetting(ompSettings: any, key: string): string | undefined {
  try {
    const direct = typeof ompSettings?.get === "function" ? ompSettings.get(key) : undefined;
    if (typeof direct === "string" && direct.trim()) return direct.trim();
    let cur: any = typeof ompSettings?.getGlobalSettings === "function" ? ompSettings.getGlobalSettings() : undefined;
    for (const part of key.split(".")) cur = cur && typeof cur === "object" ? cur[part] : undefined;
    return typeof cur === "string" && cur.trim() ? cur.trim() : undefined;
  } catch { return undefined; }
}
function probeOvnfsBin(bin: string): { ok: true } | { ok: false; reason: string } {
  if (OVNFS_OK_CACHE.has(bin)) return { ok: true };
  const res = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 4_000 });
  const out = `${res.stdout ?? ""}${res.stderr ?? ""}`.trim();
  if (res.status === 0 && !res.error && /ovnfs/i.test(out)) { OVNFS_OK_CACHE.add(bin); return { ok: true }; }
  return { ok: false, reason: (res.error?.message || out || `exit ${res.status}`).slice(0, 140) };
}
export function inspectOvnfsReadiness(ompSettings?: any): OvnfsReadiness {
  const configuredBackend = readOmpSetting(ompSettings, "isolation.backend") ?? "auto";
  const configuredPath = readOmpSetting(ompSettings, "ovnfs.path");
  const base = { configuredBackend, configuredPath, viaFallbackPath: false };
  if (process.env.OMP_RAILS_DISABLE_OVNFS === "1") return base;
  const fallback = process.platform === "win32"
    ? (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "ovnfs", "ovnfs.exe") : "")
    : path.join(homedir(), ".local", "bin", "ovnfs");
  const onPath = configuredPath ? null : Bun.which("ovnfs");
  const candidates: Array<{ bin: string; viaFallback: boolean }> = configuredPath
    ? [{ bin: configuredPath, viaFallback: false }]
    : [
        ...(onPath ? [{ bin: onPath, viaFallback: false }] : []),
        ...(fallback && existsSync(fallback) && fallback !== onPath ? [{ bin: fallback, viaFallback: true }] : []),
      ];
  let broken: { bin: string; reason: string } | undefined;
  for (const c of candidates) {
    const p = probeOvnfsBin(c.bin);
    if (p.ok) return { ...base, resolvedBin: c.bin, viaFallbackPath: c.viaFallback };
    broken ??= { bin: c.bin, reason: p.reason };
  }
  return broken ? { ...base, brokenBin: broken.bin, brokenReason: broken.reason } : base;
}
export function resolveOvnfsCommand(ompSettings?: any): string | undefined {
  const info = inspectOvnfsReadiness(ompSettings);
  return info.configuredBackend === "auto" ? info.resolvedBin : undefined;
}
export function copyEntryAtomic(
  srcRoot: string, dstRoot: string, rel: string, status: string,
  apply?: { beforeWrite: (rel: string) => void; touched: Set<string> },
): void {
  if (hasSymlinkAncestor(dstRoot, rel) || parentEscapesWorkspace(dstRoot, normalizeRelPath(rel))) {
    throw new Error(`拒绝通过符号链接祖先或越界路径写删：${rel}`);
  }
  const src = path.join(srcRoot, rel), dst = path.join(dstRoot, rel);
  if (status === "D" || !safeLstat(src)) {
    apply?.beforeWrite(rel);
    rmSync(dst, { recursive: !apply, force: !apply });
    pruneEmptyParents(dstRoot, rel);
    apply?.touched.add(rel);
    return;
  }
  const st = lstatSync(src);
  mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  try {
    if (st.isSymbolicLink()) symlinkSync(normalizeInRootSymlink(srcRoot, rel, readlinkSync(src)), tmp);
    else {
      copyFileSync(src, tmp, constants.COPYFILE_FICLONE);
      chmodSync(tmp, st.mode & 0o777);
    }
    apply?.beforeWrite(rel);
    if (lstatSync(dst, { throwIfNoEntry: false })?.isDirectory()) {
      if (apply) rmdirSync(dst); else rmSync(dst, { recursive: true });
      apply?.touched.add(rel);
    }
    renameSync(tmp, dst);
    apply?.touched.add(rel);
  } catch (err) { rmSync(tmp, { force: true }); throw err; }
}

export function resolveWorkspaceTargetRoot(cwd: string, scopeDir?: string): { ok: true; root: string; scopeRel?: string } | { ok: false; error: string } {
  const absCwd = path.resolve(cwd);
  if (!existsSync(absCwd)) return { ok: false, error: `工作目录不存在：${absCwd}` };
  let target = absCwd, scopeRel: string | undefined;
  if (typeof scopeDir === "string" && scopeDir.trim()) {
    const resolved = resolveSafeTargetRealpath(absCwd, scopeDir.trim());
    if (resolved.escapesWorkspace || !resolved.relPath || resolved.relPath === ".") {
      return { ok: false, error: `scopeDir "${scopeDir}" 越界或无效，必须指向当前目录内部的真实子目录。` };
    }
    if (!lstatSync(resolved.resolvedPath, { throwIfNoEntry: false })?.isDirectory()) return { ok: false, error: `scopeDir "${scopeDir}" 不存在或不是目录。` };
    target = resolved.resolvedPath; scopeRel = resolved.relPath;
  }
  const realTarget = safeRealpath(target), realHome = safeRealpath(homedir());
  if (path.dirname(realTarget) === realTarget) return { ok: false, error: `为防止误扫整块磁盘，禁止直接在系统根目录 (${realTarget}) 启用隔离写；请切入具体任务目录或传入 scopeDir。` };
  if (realTarget === realHome || realHome.startsWith(realTarget + path.sep)) return { ok: false, error: `为防止误挂载整个用户家目录 (${realTarget})，禁止直接在家目录或其上级启用隔离写；请切入具体任务子目录或传入 scopeDir。` };
  return { ok: true, root: realTarget, ...(scopeRel ? { scopeRel } : {}) };
}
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
export function prepareRunCacheDir(targetRoot: string, runId: string, requireWritable = false): string {
  if (!SAFE_RUN_ID_RE.test(runId)) throw new Error(`非法的任务标识 "${runId}"，无法建立隔离工作区。`);
  const cacheBase = resolveCowProjectCacheBase(targetRoot);
  if (requireWritable && !isCacheBaseWritable(cacheBase)) {
    throw new Error(`隔离缓存目录不可写（${cacheBase}），请检查权限或设置 OMP_RAILS_WORKSPACE_CACHE_DIR。`);
  }
  const cacheDir = path.join(cacheBase, runId);
  assertAllowedCowCacheDir(cacheDir);
  return cacheDir;
}
export function parseBaseRunMeta(filePath?: string): {
  raw: Record<string, unknown>; targetRoot: string; isProjectTrusted: boolean; inputEdits: string[]; hostBaseCommit?: string;
} | null {
  const rec = filePath ? readJsonRecord(filePath) : null;
  if (!rec) return null;
  const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  return {
    raw: rec, targetRoot: typeof rec.targetRoot === "string" ? rec.targetRoot : "",
    isProjectTrusted: rec.isProjectTrusted !== false, inputEdits: strings(rec.inputEdits),
    ...(typeof rec.hostBaseCommit === "string" ? { hostBaseCommit: rec.hostBaseCommit } : {}),
  };
}
export function isCacheBaseWritable(cacheBase: string): boolean {
  const probe = path.join(cacheBase, `.probe-${process.pid}-${Date.now()}-${randomUUID().slice(0, 4)}`);
  try { mkdirSync(cacheBase, { recursive: true }); writeFileSync(probe, "x", "utf8"); return true; }
  catch (err) { void err; return false; }
  finally { try { rmSync(probe, { force: true }); } catch (err) { void err; } }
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
export function filterOmpIgnoredPaths(rootDir: string, paths?: readonly string[]): string[] {
  if (!paths?.length) return [];
  const ompGlobs = loadCowIgnoreGlobs(rootDir, [".ompignore"]);
  return ompGlobs.length ? paths.filter((f) => !matchesGlobList(f, ompGlobs)) : [...paths];
}
export function normalizeInRootSymlink(rootDir: string, rel: string, rawTarget: string): string {
  if (!path.isAbsolute(rawTarget)) return rawTarget;
  const realRoot = safeRealpath(rootDir);
  const safe = resolveSafeTargetRealpath(realRoot, rawTarget, realRoot);
  if (safe.escapesWorkspace) return rawTarget;
  return normalizeRelPath(path.relative(path.dirname(path.join(realRoot, rel)), safe.resolvedPath)) || ".";
}
function matchesOmpExclude(rel: string, isDir: boolean, ompGlobs: readonly string[]): boolean {
  return ompGlobs.length > 0 && (matchesGlobList(rel, ompGlobs) || (isDir && matchesGlobList(`${rel}/`, ompGlobs)));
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
      if (st.isSymbolicLink()) symlinkSync(normalizeInRootSymlink(srcRoot, rel, readlinkSync(srcAbs)), dstAbs);
      else if (st.isFile()) {
        if (st.size <= SMALL_BRIDGE_FILE_BYTES) copyFileSync(srcAbs, dstAbs, constants.COPYFILE_FICLONE);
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

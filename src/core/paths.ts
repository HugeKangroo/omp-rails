import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type Dirent, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
const MAX_GLOB_CACHE_SIZE = 1_024, MAX_SYMLINK_HOPS = 40;
const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
const compiledGlobCache = new Map<string, Bun.Glob | null>();
export const shortHash = (text: string, len = 16): string => Bun.SHA256.hash(text, "hex").slice(0, len);
export const SAFE_RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
export const normalizeSessionId = (sessionId?: string): string | undefined => {
  const trimmed = sessionId?.trim();
  return trimmed && SAFE_SESSION_ID_RE.test(trimmed) ? trimmed : undefined;
};
export const asRecord = (raw: unknown): Record<string, unknown> | null =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
export const cleanStringList = (raw: unknown): string[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean);
  return out.length > 0 ? out : undefined;
};
export const parseWorkflowzList = (primary: unknown, legacy?: unknown): string[] | undefined =>
  cleanStringList(primary ?? legacy)?.filter((w) => !/(?:^|\/)\.\.(?:\/|$)/.test(w));
type WfCarrier = { workflowz?: readonly string[]; workflows?: readonly string[] } | null;
export const mergedWorkflowz = (a?: WfCarrier, b?: WfCarrier): string[] =>
  [...new Set([...(a?.workflowz ?? a?.workflows ?? []), ...(b?.workflowz ?? b?.workflows ?? [])])];
export const TOOLCHAIN_CACHE_DIRS = ["node_modules", ".cache", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
  ".next", ".nuxt", ".turbo", ".gradle", ".parcel-cache", "coverage"] as const;
export function parseYamlFrontmatter(text: string): { frontmatter: Record<string, unknown>; body: string } | null {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n?([\s\S]*))?$/.exec(text);
  if (!m) return null;
  const frontmatter = asRecord(Bun.YAML.parse(m[1]!));
  return frontmatter ? { frontmatter, body: (m[2] ?? "").trim() } : null;
}
export function parseNamedFrontmatter(text: string): { name: string; description: string } | null {
  try {
    const fm = parseYamlFrontmatter(text)?.frontmatter;
    if (!fm) return null;
    const low = Object.fromEntries(Object.entries(fm).map(([k, v]) => [k.toLowerCase(), v]));
    const name = typeof low.name === "string" ? low.name.trim() : "", description = typeof low.description === "string" ? low.description.trim() : "";
    return name && description ? { name, description } : null;
  } catch (err) { void err; return null; }
}
export const normalizeRelPath = (value: string): string => value.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
export const cleanDiskRelPath = (raw: string): string =>
  process.platform === "win32" ? normalizeRelPath(raw) : raw.replace(/^\.\//, "").replace(/\/+/g, "/");
export const LOCAL_URI_PREFIX = "local://";
export const isLocalUri = (raw?: string): boolean => typeof raw === "string" && raw.startsWith(LOCAL_URI_PREFIX);
export const stripUriSelectors = (raw: string): string =>
  raw.trim().replace(/\?.*$/, "").replace(/:(?:\d+(?:-\d+)?|raw)$/i, "");
export const toLocalRailUri = (runId: string, rel: string): string =>
  `${LOCAL_URI_PREFIX}rails/${runId}/${normalizeRelPath(rel).replace(/^\/+/, "")}`;
export function resolveHostLocalRoot(hostCtx?: any, cwd?: string, sessionId?: string): string {
  const sm = hostCtx?.sessionManager;
  try {
    const artDir = sm?.getArtifactsDir?.(), amDir = sm?.getArtifactManager?.()?.dir;
    if (typeof artDir === "string" && artDir.trim()) return path.join(artDir, "local");
    if (typeof amDir === "string" && amDir.trim()) return amDir;
  } catch (err) { void err; }
  const cwdHash = shortHash(path.resolve(cwd ?? process.cwd()), 10);
  return path.join(tmpdir(), "omp-rails-local", `${cwdHash}-${normalizeSessionId(sessionId) ?? "default"}`, "local");
}
export function resolveLocalUriPath(localRoot: string | undefined, uriOrPath?: string): string | undefined {
  if (!uriOrPath) return undefined;
  const clean = stripUriSelectors(uriOrPath);
  if (!isLocalUri(clean)) return clean;
  if (!localRoot) return undefined;
  const rel = normalizeRelPath(clean.slice(LOCAL_URI_PREFIX.length)).replace(/^\/+/, "");
  if (!rel || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel) || rel.includes("\0")) return undefined;
  const abs = path.resolve(localRoot, rel), root = path.resolve(localRoot);
  return abs === root || abs.startsWith(root + path.sep) ? abs : undefined;
}
export function readOptionalText(filePath?: string, localRoot?: string): string | undefined {
  const resolved = resolveLocalUriPath(localRoot, filePath);
  if (!resolved || !existsSync(resolved)) return undefined;
  try { return readFileSync(resolved, "utf8").trim() || undefined; } catch { return undefined; }
}
export function readSortedDirEntries(dir: string): Dirent[] {
  try { return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
  catch { return []; }
}
function getCompiledGlob(pattern: string): Bun.Glob | null {
  const existing = compiledGlobCache.get(pattern);
  if (existing !== undefined) return existing;
  if (compiledGlobCache.size >= MAX_GLOB_CACHE_SIZE) {
    const oldest = compiledGlobCache.keys().next().value;
    if (oldest !== undefined) compiledGlobCache.delete(oldest);
  }
  try { const compiled = new Bun.Glob(pattern); compiledGlobCache.set(pattern, compiled); return compiled; }
  catch { compiledGlobCache.set(pattern, null); return null; }
}
export function matchesGlobList(relPath: string, globs: readonly string[]): boolean {
  if (!globs.length) return false;
  const norm = CASE_INSENSITIVE_FS ? normalizeRelPath(relPath).toLowerCase() : normalizeRelPath(relPath);
  return globs.some((p) => {
    const raw = p.endsWith("/") && p !== "/" ? `${p.replace(/\/+$/, "")}/**` : p;
    return Boolean(getCompiledGlob(CASE_INSENSITIVE_FS ? raw.toLowerCase() : raw)?.match(norm));
  });
}
export function staticPrefixOfGlob(pattern: string): string {
  const prefix: string[] = [];
  for (const seg of normalizeRelPath(pattern).split("/")) {
    if (!seg || /[*?[\]{}!]/.test(seg)) break;
    prefix.push(seg);
  }
  return prefix.join("/");
}
export function isSafeExistingFile(cwd: string, relOrPath: string): boolean {
  const safe = resolveSafeTargetRealpath(cwd, path.resolve(cwd, relOrPath));
  return !safe.escapesWorkspace && existsSync(safe.resolvedPath);
}
export const safeRealpath = (target: string): string => {
  try { return realpathSync(target); } catch (err) { void err; return path.resolve(target); }
};
export function safeLstat(absPath: string, follow = false): Stats | undefined {
  try { return (follow ? statSync : lstatSync)(absPath, { throwIfNoEntry: false }); }
  catch (err: any) { if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return undefined; if (follow) return undefined; throw err; }
}
export function normalizeSafeGlobPattern(raw: unknown, cwd: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = normalizeRelPath(raw.trim());
  if (!trimmed || /[\x00-\x1f]/.test(trimmed) || trimmed.startsWith("/") || /^[a-z]:\//i.test(trimmed) || /(?:^|\/)\.\.(?:\/|$)/.test(trimmed)) return null;
  const prefix = staticPrefixOfGlob(trimmed);
  if (prefix && resolveSafeTargetRealpath(cwd, prefix).escapesWorkspace) return null;
  const normalized = path.posix.normalize(trimmed);
  return normalized === "." || normalized === "./" ? null : normalized;
}
export function isProtectedRepoRelPath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath);
  if (!norm || norm.startsWith("/") || /^[a-zA-Z]:\//.test(norm) || norm.includes("\0")) return true;
  const parts = norm.split("/"), head = parts[0]?.toLowerCase();
  return parts.some((s) => s === "" || s === "." || s === "..") || head === ".git" || head === ".omp-rails";
}
export function hasSymlinkAncestor(rootDir: string, relPath: string): boolean {
  try {
    const parts = normalizeRelPath(relPath).split("/").filter(Boolean);
    let cur = rootDir;
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = path.join(cur, parts[i]!);
      const st = safeLstat(cur);
      if (!st) return false;
      if (!st.isDirectory()) return st.isSymbolicLink();
    }
    return false;
  } catch { return true; }
}
export function everyDescendant(root: string, dir: string, accept: (rel: string, entry: Dirent) => boolean): boolean {
  try {
    return readdirSync(path.join(root, dir), { withFileTypes: true }).every((entry) => {
      const rel = `${dir}/${entry.name}`;
      return accept(rel, entry) && (!entry.isDirectory() || everyDescendant(root, rel, accept));
    });
  } catch { return false; }
}
export function pruneEmptyParents(rootDir: string, relPath: string, stopAtRel?: string): void {
  const stop = stopAtRel ? normalizeRelPath(stopAtRel).replace(/\/+$/, "") : "";
  let cur = path.posix.dirname(normalizeRelPath(relPath));
  while (cur && cur !== "." && cur !== "/" && cur !== stop) {
    const abs = path.join(rootDir, cur);
    try { if (readdirSync(abs).length > 0) break; rmSync(abs, { recursive: true, force: true }); }
    catch (err) { void err; break; }
    cur = path.posix.dirname(cur);
  }
}
export interface SafeRealpathResult { resolvedPath: string; relPath: string; escapesWorkspace: boolean; }
export function resolveSafeTargetRealpath(cwd: string, targetPath: string, preRealCwd?: string): SafeRealpathResult {
  const realCwd = preRealCwd ?? safeRealpath(path.resolve(cwd));
  const missing: string[] = [];
  let probe = path.resolve(realCwd, targetPath), hops = 0;
  for (;;) {
    let st: Stats | undefined;
    try { st = safeLstat(probe); }
    catch { return { resolvedPath: probe, relPath: "", escapesWorkspace: true }; }
    if (st?.isSymbolicLink()) {
      if (++hops > MAX_SYMLINK_HOPS) return { resolvedPath: probe, relPath: "", escapesWorkspace: true };
      try {
        const target = path.resolve(safeRealpath(path.dirname(probe)), readlinkSync(probe));
        probe = missing.length ? path.join(target, ...missing) : target;
        missing.length = 0;
      } catch { return { resolvedPath: probe, relPath: "", escapesWorkspace: true }; }
      continue;
    }
    if (st) break;
    const parent = path.dirname(probe);
    if (parent === probe) break;
    missing.unshift(path.basename(probe)); probe = parent;
  }
  const anchor = existsSync(probe) ? safeRealpath(probe) : probe;
  const resolvedPath = missing.length ? path.join(anchor, ...missing) : anchor;
  const rawRel = path.relative(realCwd, resolvedPath).replaceAll("\\", "/");
  const escapesWorkspace = rawRel === ".." || rawRel.startsWith("../") || path.isAbsolute(rawRel);
  return { resolvedPath, relPath: normalizeRelPath(rawRel), escapesWorkspace };
}
export function parentEscapesWorkspace(cwd: string, relPath: string): boolean {
  const raw = cleanDiskRelPath(relPath);
  if (isProtectedRepoRelPath(raw)) return true;
  const parent = path.posix.dirname(raw);
  return parent !== "." && resolveSafeTargetRealpath(cwd, parent).escapesWorkspace;
}
export function resolveSafeScopeDir(cwd: string, scopeDir: string): string | null {
  const norm = normalizeRelPath(scopeDir).replace(/\/+$/, "");
  if (!norm || isProtectedRepoRelPath(norm) || hasSymlinkAncestor(cwd, norm)) return null;
  const abs = path.join(cwd, norm), st = safeLstat(abs);
  if (!st || !st.isDirectory() || st.isSymbolicLink()) return null;
  const safe = resolveSafeTargetRealpath(cwd, norm);
  return safe.escapesWorkspace || !safe.relPath || isProtectedRepoRelPath(safe.relPath) ? null : abs;
}
export function writeFileAtomic(dest: string, content: string): void {
  mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, "utf8"); renameSync(tmp, dest);
}
export function hasConflictMarkers(_rel: string, body: string, baseBody?: string, width = 7): boolean {
  const strictRe = new RegExp(`^(?:<{${width}}(?:\\s|$)|>{${width}}(?:\\s|$)|\\|{${width}}(?:\\s|$))`, "m");
  return strictRe.test(body) && (!baseBody || !strictRe.test(baseBody) || body !== baseBody);
}
function unlockTreePermissions(dir: string, depth = 0): void {
  if (depth > 32) return;
  const st = safeLstat(dir);
  if (!st || st.isSymbolicLink()) return;
  if (!st.isDirectory()) { try { chmodSync(dir, 0o600); } catch (err) { void err; } return; }
  try { chmodSync(dir, 0o700); } catch (err) { void err; }
  let entries: Dirent[];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch (err) { void err; return; }
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    const child = path.join(dir, ent.name);
    if (ent.isDirectory()) unlockTreePermissions(child, depth + 1);
    else { try { chmodSync(child, 0o600); } catch (err) { void err; } }
  }
}
export function safeRemoveTree(targetDir: string): boolean {
  if (!targetDir || !safeLstat(targetDir)) return true;
  try { rmSync(targetDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }); return true; } catch (err) { void err; }
  unlockTreePermissions(targetDir);
  try { rmSync(targetDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 }); return true; } catch (err) { void err; return false; }
}

import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type Dirent, type Stats } from "node:fs";
import path from "node:path";

const MAX_GLOB_CACHE_SIZE = 1_024, MAX_SYMLINK_HOPS = 40;
const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
const compiledGlobCache = new Map<string, Bun.Glob | null>();
export const SAFE_RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
export const normalizeSessionId = (sessionId?: string): string | undefined => {
  const trimmed = sessionId?.trim();
  return trimmed && SAFE_SESSION_ID_RE.test(trimmed) ? trimmed : undefined;
};
export const normalizeRelPath = (value: string): string => value.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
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
export const safeRealpath = (target: string): string => {
  try { return realpathSync(target); } catch (err) { void err; return path.resolve(target); }
};
const EXECUTION_FIELDS = /^(?:command|code|cells|program|expression|args|(?:file_?)?paths?|files?|destination)$/i;
const LEADING_CD = /^\s*cd\s+(?:--\s+)?(?:'([^']+)'|"([^"$`]+)"|([^\s;&|'"$`]+))\s*(?:&&|[;\n])/;
export function referencesOriginalWorkspace(repoRoot: string, workDir: string, input: unknown): boolean {
  const root = safeRealpath(repoRoot), work = safeRealpath(workDir);
  const insideOriginal = (cwd: string, file: string) => {
    const target = resolveSafeTargetRealpath(root, path.resolve(cwd, file), root);
    if (target.escapesWorkspace || target.resolvedPath === work || target.resolvedPath.startsWith(work + path.sep)) return false;
    return !/^\.omp-rails\/worktrees(?:\/|$)/.test(target.relPath);
  };
  const references = (value: unknown, base: string): boolean => {
    if (Array.isArray(value)) return value.some(item => references(item, base));
    if (value && typeof value === "object") {
      const { cwd, ...args } = value as Record<string, unknown>;
      if (typeof cwd === "string" && insideOriginal(base, cwd)) return true;
      const dir = typeof cwd === "string" ? path.resolve(base, cwd) : base;
      return Object.entries(args).some(([key, arg]) => EXECUTION_FIELDS.test(key) && references(arg, dir));
    }
    if (typeof value !== "string") return false;
    const cd = LEADING_CD.exec(value);
    const dir = cd ? path.resolve(base, cd[1] ?? cd[2] ?? cd[3]!) : base;
    if (cd && insideOriginal(base, dir)) return true;
    const local = value.slice(cd?.[0].length ?? 0).replace(/https?:\/\/[^\s"'`<>]+/gi, "");
    if (path.isAbsolute(local) && insideOriginal(dir, local)) return true;
    for (const token of local.matchAll(/(?:^|[\s"'`<>=(,;:])((?:\.{0,2}\/|\.\.)[^\s"'`<>|;,)\]]*)/g)) {
      if (insideOriginal(dir, token[1]!)) return true;
    }
    for (const quoted of local.matchAll(/(["'])((?:\.{0,2}\/|\.\.)[^\r\n]+?)\1/g)) if (insideOriginal(dir, quoted[2]!)) return true;
    return false;
  };
  return root !== work && references(input, work);
}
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
function firstNonDirAncestor(rootDir: string, relPath: string): { rel: string; symlink: boolean } | null {
  const parts = normalizeRelPath(relPath).split("/").filter(Boolean);
  let cur = rootDir;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = path.join(cur, parts[i]!);
    const st = safeLstat(cur);
    if (!st) return null;
    if (!st.isDirectory()) return { rel: parts.slice(0, i + 1).join("/"), symlink: st.isSymbolicLink() };
  }
  return null;
}
export function hasSymlinkAncestor(rootDir: string, relPath: string): boolean {
  try { return firstNonDirAncestor(rootDir, relPath)?.symlink ?? false; }
  catch { return true; }
}
export const findBlockingNonDirAncestor = (rootDir: string, relPath: string): string | null =>
  firstNonDirAncestor(rootDir, relPath)?.rel ?? null;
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
const PROSE_CONFLICT_EXT_RE = /\.(?:md|mdx|rst|txt|adoc)$/i;
export function hasConflictMarkers(rel: string, body: string, baseBody?: string, width = 7): boolean {
  const strictRe = new RegExp(`^(?:<{${width}}(?:\\s|$)|>{${width}}(?:\\s|$)|\\|{${width}}(?:\\s|$))`, "m");
  if (strictRe.test(body)) return !baseBody || !strictRe.test(baseBody) || body !== baseBody;
  const sepRe = new RegExp(`^={${width}}$`, "m");
  return !PROSE_CONFLICT_EXT_RE.test(rel) && sepRe.test(body) && (!baseBody || !sepRe.test(baseBody));
}

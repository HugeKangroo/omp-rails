import { existsSync, lstatSync, readlinkSync, realpathSync, type Stats } from "node:fs";
import path from "node:path";

const MAX_GLOB_CACHE_SIZE = 1_024;
const MAX_SYMLINK_HOPS = 40;
const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
const compiledGlobCache = new Map<string, Bun.Glob | null>();

export const normalizeRelPath = (value: string): string =>
  value.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");

function getCompiledGlob(pattern: string): Bun.Glob | null {
  const existing = compiledGlobCache.get(pattern);
  if (existing !== undefined) return existing;
  if (compiledGlobCache.size >= MAX_GLOB_CACHE_SIZE) {
    const oldest = compiledGlobCache.keys().next().value;
    if (oldest !== undefined) compiledGlobCache.delete(oldest);
  }
  try {
    const compiled = new Bun.Glob(pattern);
    compiledGlobCache.set(pattern, compiled);
    return compiled;
  } catch {
    compiledGlobCache.set(pattern, null);
    return null;
  }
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
  const norm = normalizeRelPath(pattern);
  const parts = norm.split("/");
  const prefix: string[] = [];
  for (const seg of parts) {
    if (!seg || /[*?[\]{}!]/.test(seg)) break;
    prefix.push(seg);
  }
  return prefix.join("/");
}

const tryRealpath = (target: string): string => {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
};

export interface SafeRealpathResult {
  resolvedPath: string;
  relPath: string;
  escapesWorkspace: boolean;
}

export function resolveSafeTargetRealpath(
  cwd: string,
  targetPath: string,
  preRealCwd?: string,
): SafeRealpathResult {
  const realCwd = preRealCwd ?? tryRealpath(path.resolve(cwd));
  const missing: string[] = [];
  let probe = path.resolve(realCwd, targetPath);
  let hops = 0;

  for (;;) {
    let st: Stats | null = null;
    try {
      st = lstatSync(probe);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return { resolvedPath: probe, relPath: "", escapesWorkspace: true };
      }
    }
    if (st?.isSymbolicLink()) {
      if (++hops > MAX_SYMLINK_HOPS) {
        return { resolvedPath: probe, relPath: "", escapesWorkspace: true };
      }
      try {
        const target = path.resolve(tryRealpath(path.dirname(probe)), readlinkSync(probe));
        probe = missing.length ? path.join(target, ...missing) : target;
        missing.length = 0;
      } catch {
        return { resolvedPath: probe, relPath: "", escapesWorkspace: true };
      }
      continue;
    }
    if (st) break;
    const parent = path.dirname(probe);
    if (parent === probe) break;
    missing.unshift(path.basename(probe));
    probe = parent;
  }

  const anchor = existsSync(probe) ? tryRealpath(probe) : probe;
  const resolvedPath = missing.length ? path.join(anchor, ...missing) : anchor;
  const rawRel = path.relative(realCwd, resolvedPath).replaceAll("\\", "/");
  const escapesWorkspace = rawRel === ".." || rawRel.startsWith("../") || path.isAbsolute(rawRel);
  return { resolvedPath, relPath: normalizeRelPath(rawRel), escapesWorkspace };
}

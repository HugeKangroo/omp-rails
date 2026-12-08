import { matchesGlobList, normalizeRelPath } from "./fs.ts";

const GLOB_META = /[*?[\]{}]/;
const ROOT_EXT_GLOB_RE = /^(?:\*\*\/)?\*(\.[a-zA-Z0-9_-]+)$/;

export function normalizeScopeGlob(raw: string): string {
  const t = normalizeRelPath(raw.trim());
  if (!t || t === "." || t === "/") return "";
  return /\/+$/.test(t) ? `${t.replace(/\/+$/, "")}/**` : t;
}

export function staticPrefixOfGlob(raw: string): string {
  const norm = normalizeScopeGlob(raw);
  if (!norm) return "";
  const segs: string[] = [];
  for (const seg of norm.split("/")) {
    if (GLOB_META.test(seg)) break;
    segs.push(seg);
  }
  return segs.join("/");
}

function isDisjointRootExtension(a: string, b: string): boolean {
  const ma = ROOT_EXT_GLOB_RE.exec(a);
  const mb = ROOT_EXT_GLOB_RE.exec(b);
  return Boolean(ma && mb && ma[1]!.toLowerCase() !== mb[1]!.toLowerCase());
}

export function singleGlobsMayOverlap(rawA: string, rawB: string): boolean {
  const a = normalizeScopeGlob(rawA);
  const b = normalizeScopeGlob(rawB);
  if (!a || !b || a === b) return true;
  if (!GLOB_META.test(a) && !GLOB_META.test(b)) return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  if (!GLOB_META.test(a)) return matchesGlobList(a, [b]) || matchesGlobList(`${a}/__probe__`, [b]);
  if (!GLOB_META.test(b)) return matchesGlobList(b, [a]) || matchesGlobList(`${b}/__probe__`, [a]);
  const preA = staticPrefixOfGlob(a);
  const preB = staticPrefixOfGlob(b);
  if (preA && preB && preA !== preB && !preA.startsWith(`${preB}/`) && !preB.startsWith(`${preA}/`)) return false;
  return !(!preA && !preB && isDisjointRootExtension(a, b));
}

export function globScopesMayOverlap(
  globsA: readonly string[] | undefined,
  globsB: readonly string[] | undefined,
): boolean {
  if ((globsA !== undefined && globsA.length === 0) || (globsB !== undefined && globsB.length === 0)) return false;
  if (globsA === undefined || globsB === undefined) return true;
  for (const a of globsA) {
    for (const b of globsB) {
      if (singleGlobsMayOverlap(a, b)) return true;
    }
  }
  return false;
}

function hasBalancedDelimiters(pattern: string): boolean {
  let braceDepth = 0;
  let inBracket = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\" && i + 1 < pattern.length) { i += 1; continue; }
    if (inBracket) {
      if (ch === "]") inBracket = false;
      continue;
    }
    if (ch === "[") { inBracket = true; continue; }
    if (ch === "{") braceDepth += 1;
    else if (ch === "}") {
      braceDepth -= 1;
      if (braceDepth < 0) return false;
    }
  }
  return braceDepth === 0 && !inBracket;
}

export function validateScopePattern(raw: string): string | null {
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (!trimmed) return "Writable scope pattern must be non-empty.";
  if (trimmed.startsWith("/") || /^[a-zA-Z]:\//.test(trimmed)) {
    return `Writable scope "${raw}" must be a workspace-relative path/glob.`;
  }
  const clean = trimmed.startsWith("!") ? trimmed.slice(1) : trimmed;
  if (!clean) return `Writable scope "${raw}" cannot be bare negation.`;
  if (normalizeRelPath(clean).split("/").includes("..")) {
    return `Writable scope "${raw}" cannot escape workspace via "..".`;
  }
  if (!hasBalancedDelimiters(clean)) {
    return `Writable scope "${raw}" has unbalanced glob braces or character classes.`;
  }
  try {
    new Bun.Glob(clean);
  } catch (err) {
    return `Writable scope "${raw}" is not a valid glob (${err instanceof Error ? err.message : String(err)}).`;
  }
  return null;
}

export function validatePermissionGlob(
  raw: string,
  fieldName: "permissions.writable" | "permissions.protected" = "permissions.writable",
): string | null {
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (!trimmed) return `${fieldName} pattern must be non-empty.`;
  if (trimmed.startsWith("/") || /^[a-zA-Z]:\//.test(trimmed)) {
    return `${fieldName} "${raw}" must be a workspace-relative path/glob.`;
  }
  const clean = trimmed.startsWith("!") ? trimmed.slice(1) : trimmed;
  if (!clean) return `${fieldName} "${raw}" cannot be bare negation.`;
  if (normalizeRelPath(clean).split("/").includes("..")) {
    return `${fieldName} "${raw}" cannot escape workspace via "..".`;
  }
  if (!hasBalancedDelimiters(clean)) {
    return `${fieldName} "${raw}" has unbalanced glob braces or character classes.`;
  }
  try {
    // Compile eagerly so invalid patterns fail at load time instead of silently failing open at runtime.
    new Bun.Glob(clean);
  } catch (err) {
    return `${fieldName} "${raw}" is not a valid glob (${err instanceof Error ? err.message : String(err)}).`;
  }
  return null;
}

// Prove inclusion for equality, concrete paths and literal recursive subtrees.
// Sample matches cannot establish that every alternative of a glob is safe.
export function isGlobContainedIn(narrowGlob: string, parentGlobs: readonly string[]): boolean {
  const child = normalizeScopeGlob(narrowGlob);
  // The runtime passes raw role patterns to Bun.Glob (including escapes).
  // Only a trailing directory slash has the same expansion at enforcement.
  const runtime = narrowGlob.endsWith("/") ? narrowGlob.replace(/\/+$/, "") + "/**" : narrowGlob;
  if (runtime !== child || !child || validateScopePattern(child) || child.startsWith("!")) return false;
  return parentGlobs.some((raw) => {
    const parent = raw.endsWith("/") ? raw.replace(/\/+$/, "") + "/**" : raw;
    if (parent.startsWith("!") || parent.includes("\\")) return false;
    if (parent === "**" || parent === child) return true;
    if (!GLOB_META.test(child)) return matchesGlobList(child, [raw]);
    if (!parent.endsWith("/**")) return false;
    const prefix = parent.slice(0, -3);
    return !GLOB_META.test(prefix) && child.startsWith(prefix + "/");
  });
}

export function isGlobScopeSubsetOf(child: readonly string[], parent: readonly string[]): boolean {
  return child.every((pattern) => isGlobContainedIn(pattern, parent));
}

export function expandBraceAlternatives(pattern: string, maxBranches = 32): string[] | null {
  if (!hasBalancedDelimiters(pattern)) return null;
  const openIdx = pattern.indexOf("{");
  if (openIdx === -1) return [pattern];
  let depth = 0;
  let closeIdx = -1;
  const parts: string[] = [];
  let segStart = openIdx + 1;
  for (let i = openIdx; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\" && i + 1 < pattern.length) { i += 1; continue; }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        parts.push(pattern.slice(segStart, i));
        closeIdx = i;
        break;
      }
    } else if (ch === "," && depth === 1) {
      parts.push(pattern.slice(segStart, i));
      segStart = i + 1;
    }
  }
  if (closeIdx === -1) return null;
  const prefix = pattern.slice(0, openIdx);
  const suffix = pattern.slice(closeIdx + 1);
  const results: string[] = [];
  for (const part of parts) {
    const expanded = expandBraceAlternatives(`${prefix}${part}${suffix}`, maxBranches);
    if (!expanded) return null;
    for (const item of expanded) {
      results.push(item);
      if (results.length > maxBranches) return null;
    }
  }
  return results;
}

export function isWriteTargetPatternContainedIn(
  rawGlobTarget: string,
  parentGlobs: readonly string[],
): boolean {
  const childBranches = expandBraceAlternatives(rawGlobTarget);
  if (!childBranches || childBranches.length === 0) return false;
  const expandedParents: string[] = [];
  for (const p of parentGlobs) {
    const branches = expandBraceAlternatives(p);
    if (!branches) continue;
    expandedParents.push(...branches);
  }
  if (expandedParents.length === 0) return false;
  return childBranches.every((branch) => {
    if (!GLOB_META.test(branch)) return matchesGlobList(branch, parentGlobs);
    return isGlobContainedIn(branch, expandedParents);
  });
}

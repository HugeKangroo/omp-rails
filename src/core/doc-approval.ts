import { lstatSync, opendirSync, realpathSync } from "node:fs";
import path from "node:path";
import { matchesGlobList, resolveSafeTargetRealpath } from "./fs.ts";
import { normalizeScopeGlob, singleGlobsMayOverlap, staticPrefixOfGlob } from "./scope.ts";

export const instructionNames = ["AGENTS.md", "CLAUDE.md"];
const instructionNamesLower = instructionNames.map(name => name.toLowerCase());
const hasMeta = (s: string) => /[*?[\]{}]/.test(s);

export function isInstructionBasename(filePath: string): boolean {
  return instructionNamesLower.includes(path.posix.basename(filePath).toLowerCase());
}

// Expand innermost alternatives first. Keep unfamiliar or expansive syntax proposal-only.
export function docPatternAlternatives(pattern: string): string[] | null {
  const pending = [pattern], result = new Set<string>();
  let expansions = 0;
  while (pending.length) {
    const current = pending.pop()!;
    if (!/[{}]/.test(current)) { result.add(current); continue; }
    if (current.includes("[") || ++expansions > 128) return null;
    const brace = /\{([^{}]*)\}/.exec(current);
    if (!brace) return null;
    const choices = brace[1]!.split(",");
    if (result.size + pending.length + choices.length > 128) return null;
    for (const item of choices) pending.push(current.slice(0, brace.index) + item + current.slice(brace.index + brace[0].length));
  }
  return [...result];
}

function isProjectSkillPattern(pattern: string): boolean {
  const norm = normalizeScopeGlob(pattern).toLowerCase();
  return /(?:^|\/)\.omp\/skills(?:\/|$)/.test(norm)
    || singleGlobsMayOverlap(norm, ".omp/skills/**");
}

function isInstructionPattern(pattern: string): boolean {
  if (isProjectSkillPattern(pattern)) return true;
  const base = path.posix.basename(pattern), lower = base.toLowerCase();
  return instructionNames.some(name => matchesGlobList(name, [base]))
    || instructionNamesLower.some(name => matchesGlobList(name, [base]) || matchesGlobList(name, [lower]));
}

interface Target {
  path: string;
  identities: Set<string>;
  approval: boolean;
}

function documentTarget(cwd: string, display: string, approval: boolean): Target {
  const pattern = normalizeScopeGlob(display), identities = new Set([pattern]);
  approval ||= isInstructionPattern(pattern) || pattern.startsWith("!");
  const prefix = staticPrefixOfGlob(pattern);
  const parts = pattern.slice(prefix.length).split("/").filter(Boolean);
  const visited = new Set<string>();
  let remaining = 512;
  function inspect(rel: string, index: number): void {
    const physical = resolveSafeTargetRealpath(cwd, rel);
    if (physical.escapesWorkspace) { approval = true; return; }
    const real = physical.relPath;
    const suffix = parts.slice(index).join("/");
    const identity = path.posix.join(real, suffix);
    if (identity !== pattern && real !== rel) identities.add(identity);
    if (isInstructionPattern(identity)) approval = true;
    const key = JSON.stringify([real, index]);
    if (visited.has(key)) return;
    visited.add(key);
    const abs = path.join(cwd, rel);
    const stat = lstatSync(abs, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) realpathSync(abs); // A dangling link has no proven ordinary target.
    if (!suffix || !stat) return;
    const segment = parts[index]!;
    if (!hasMeta(segment)) { inspect(path.posix.join(real, segment), index + 1); return; }
    if (segment === "**") inspect(real, index + 1);
    if (!lstatSync(physical.resolvedPath).isDirectory()) return;
    const dir = opendirSync(physical.resolvedPath);
    try {
      let entry;
      while ((entry = dir.readSync())) {
        if (--remaining < 0) { approval = true; break; }
        if (!matchesGlobList(entry.name, [segment])) continue;
        const child = path.posix.join(real, entry.name);
        if (segment !== "**") inspect(child, index + 1);
        else if (entry.isDirectory() || entry.isSymbolicLink()) inspect(child, index);
      }
    } finally { dir.closeSync(); }
  }
  try { inspect(prefix, 0); } catch { approval = true; }
  return { path: display, identities, approval };
}

function patternsOverlap(a: string, b: string): boolean {
  if (a.startsWith("!") || b.startsWith("!")) return true;
  const aName = path.posix.basename(a), bName = path.posix.basename(b);
  if (!hasMeta(aName) && !matchesGlobList(aName, [bName])) return false;
  if (!hasMeta(bName) && !matchesGlobList(bName, [aName])) return false;
  return singleGlobsMayOverlap(a, b);
}

export function classifyDocumentTargets(cwd: string, declarations: ReadonlyMap<string, boolean>) {
  const targets = new Map<string, Target>();
  for (const [pattern, required] of declarations) {
    const choices = docPatternAlternatives(pattern);
    for (const choice of choices ?? [pattern]) {
      const existing = targets.get(choice);
      if (existing) existing.approval ||= required || !choices;
      else targets.set(choice, documentTarget(cwd, choice, required || !choices));
    }
  }
  const denied = [...targets.values()].filter(t => t.approval);
  for (const required of denied) {
    for (const other of targets.values()) {
      if (other.approval) continue;
      if ([...other.identities].some(a => [...required.identities].some(b => patternsOverlap(a, b)))) {
        other.approval = true;
        denied.push(other);
      }
    }
  }
  const suggestedDocs: string[] = [], approvalRequiredDocs: string[] = [];
  for (const target of targets.values()) (target.approval ? approvalRequiredDocs : suggestedDocs).push(target.path);
  return { suggestedDocs: suggestedDocs.sort(), approvalRequiredDocs: approvalRequiredDocs.sort() };
}

import path from "node:path";
import { matchesGlobList, normalizeRelPath, normalizeSafeGlobPattern, readSortedDirEntries, resolveSafeTargetRealpath, safeLstat } from "./paths.ts";
import { forEachProjectOverride, readPluginOverrideSettings } from "./settings.ts";

const INSTRUCTION_BASENAMES = ["agents.md", "claude.md"] as const;

interface DocSyncRule { when: readonly string[]; docs: readonly string[]; label?: string; requireApproval?: boolean; }

export interface GovernanceHighlight {
  sensitiveFiles: string[]; sensitiveLinks?: string[]; docDriftSummary?: string; specHint?: string; suggestedDocs: string[];
}
interface GovernanceSymlinkEntry { linkRel: string; targetRel: string; isDir: boolean; }

const SPEC_CANDIDATES = ["SPEC.md", "docs/SPEC.md", "spec.md", "docs/spec.md"] as const;
const PROTECTED_SYMLINK_CANDIDATES: readonly { rel: string; isDir: boolean }[] = [
  { rel: ".omp/skills", isDir: true }, { rel: ".omp/agents", isDir: true },
  { rel: ".omp/model-instructions", isDir: true }, { rel: ".omp/plugin-overrides.json", isDir: false },
  { rel: "AGENTS.md", isDir: false }, { rel: "CLAUDE.md", isDir: false }, { rel: "SPEC.md", isDir: false },
  { rel: "docs/SPEC.md", isDir: false }, { rel: "docs/spec", isDir: true }, { rel: "spec.md", isDir: false }, { rel: "docs/spec.md", isDir: false },
];
const SKIP_SCAN_DIRS = new Set([".git", "node_modules", ".omp-rails", "dist", "build", "coverage", ".next", "target", ".venv", "venv", "data", "__pycache__"]);

const DEFAULT_CONTRACT_ENTRIES = ["package.json", "skills/**", ".omp/agents/**", "**/*schema*.ts", "**/*tools*.ts", "**/*cli*.ts"];
const ORDINARY_DOCS = ["README.md", "docs/**"];
const NON_TRIGGERS = [...ORDINARY_DOCS, "test/**", "tests/**", "**/*.test.*", "**/*.spec.*"];

function isInstructionBasename(relPath: string): boolean {
  const base = path.posix.basename(normalizeRelPath(relPath)).toLowerCase();
  return INSTRUCTION_BASENAMES.includes(base as (typeof INSTRUCTION_BASENAMES)[number]);
}

export function isSpecDocPath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath).replace(/^\/+/, "").toLowerCase();
  return norm === "spec.md" || norm === "docs/spec.md" || norm === "docs/spec" || norm.startsWith("docs/spec/");
}

export function findProjectSpecPath(cwd: string): string | null {
  for (const rel of SPEC_CANDIDATES) {
    const abs = path.join(cwd, rel);
    if (!safeLstat(abs, true)?.isFile()) continue;
    const safe = resolveSafeTargetRealpath(cwd, abs);
    if (!safe.escapesWorkspace && safe.relPath) return safe.relPath;
  }
  return null;
}

export function isGovernanceSensitivePath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath).replace(/^\/+/, "").toLowerCase();
  if (!norm) return false;
  return isInstructionBasename(norm) || isSpecDocPath(norm)
    || /(?:^|\/)\.omp\/(?:skills|agents|model-instructions)(?:\/|$)/.test(norm)
    || /(?:^|\/)\.omp\/plugin-overrides\.json$/.test(norm);
}
function parseRule(raw: unknown, cwd: string): DocSyncRule | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.when) || !Array.isArray(rec.docs)) return null;
  const when = [...new Set(rec.when.map((x) => normalizeSafeGlobPattern(x, cwd)).filter((x): x is string => x !== null))];
  const docs = [...new Set(rec.docs.map((x) => normalizeSafeGlobPattern(x, cwd)).filter((x): x is string => x !== null))];
  if (!when.length || !docs.length) return null;
  return {
    when, docs,
    ...(typeof rec.label === "string" && rec.label.trim() ? { label: rec.label.trim() } : {}),
    ...(typeof rec.requireApproval === "boolean" ? { requireApproval: rec.requireApproval } : {}),
  };
}

export function loadProjectImmutablePaths(cwd: string, isProjectTrusted: boolean, onWarning?: (msg: string) => void): string[] {
  let patterns: string[] = [];
  forEachProjectOverride(cwd, isProjectTrusted, "immutablePaths", onWarning, (file, root) => {
    const raw = readPluginOverrideSettings(file, onWarning).section?.immutablePaths;
    if (raw === undefined) return;
    if (!Array.isArray(raw)) { onWarning?.(`Ignored immutablePaths in ${file}: expected an array.`); return; }
    patterns = [...new Set(raw.map((x) => normalizeSafeGlobPattern(x, root)).filter((x): x is string => x !== null))];
  });
  return patterns;
}
export function normalizeImmutablePatterns(cwd: string, raw?: readonly string[]): string[] {
  if (!raw?.length) return [];
  return [...new Set(raw.map((x) => normalizeSafeGlobPattern(x, cwd)).filter((x): x is string => x !== null))];
}
export function resolveEffectiveImmutablePaths(cwd: string, isProjectTrusted: boolean, runPatterns?: readonly string[]): string[] {
  const fromProject = loadProjectImmutablePaths(cwd, isProjectTrusted);
  const fromRun = normalizeImmutablePatterns(cwd, runPatterns);
  return [...new Set([...fromProject, ...fromRun])];
}
export function findImmutableViolations(changedFiles: readonly string[], patterns: readonly string[], scopeDir?: string): string[] {
  if (!patterns.length || !changedFiles.length) return [];
  const pfx = scopeDir ? `${normalizeRelPath(scopeDir).replace(/\/+$/, "")}/` : "";
  const hits: string[] = [];
  for (const file of changedFiles) {
    const norm = normalizeRelPath(file);
    if (!norm) continue;
    const stripped = pfx && norm.startsWith(pfx) ? norm.slice(pfx.length) : norm;
    if (matchesGlobList(norm, patterns) || (stripped !== norm && matchesGlobList(stripped, patterns))) hits.push(norm);
  }
  return [...new Set(hits)].sort();
}

export function loadProjectDocSyncRules(cwd: string, isProjectTrusted: boolean, onWarning?: (msg: string) => void): DocSyncRule[] | undefined {
  let rules: DocSyncRule[] | undefined;
  forEachProjectOverride(cwd, isProjectTrusted, "docSyncRules", onWarning, (file, root) => {
    const raw = readPluginOverrideSettings(file, onWarning).section?.docSyncRules;
    if (raw === undefined) return;
    if (!Array.isArray(raw)) { onWarning?.(`Ignored docSyncRules in ${file}: expected an array.`); return; }
    rules = raw.map((item) => parseRule(item, root)).filter((r): r is DocSyncRule => r !== null);
  });
  return rules;
}

function buildSpecSyncHint(specPath: string | null, changed: readonly string[], codeChanges: readonly string[]): string | undefined {
  if (!specPath || codeChanges.length === 0 || changed.some(isSpecDocPath)) return undefined;
  return `项目存在需求真源 ${specPath} 且本次未同步更新；若涉及新功能或对外行为变化，请顺口提醒用户核对是否需起草最小 diff 更新该文档。`;
}

function scanNestedProtectedSymlinks(inspectDir: string, custom: boolean): { rel: string; isDir: boolean }[] {
  const found: { rel: string; isDir: boolean }[] = [];
  let visited = 0;
  const walk = (absDir: string, relDir: string, depth: number): void => {
    if (depth > 12 || visited >= 600) return;
    for (const ent of readSortedDirEntries(absDir)) {
      if (++visited > 600) return;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) {
        if (custom || isGovernanceSensitivePath(rel)) found.push({ rel, isDir: Boolean(safeLstat(path.join(absDir, ent.name), true)?.isDirectory()) });
      } else if (ent.isDirectory() && !SKIP_SCAN_DIRS.has(ent.name)) {
        walk(path.join(absDir, ent.name), rel, depth + 1);
      }
    }
  };
  walk(inspectDir, "", 0);
  return found;
}

function collectGovernanceSymlinkLinks(inspectDir: string, custom: boolean): GovernanceSymlinkEntry[] {
  const entries: GovernanceSymlinkEntry[] = [], seen = new Set<string>();
  const candidates = [...PROTECTED_SYMLINK_CANDIDATES, ...scanNestedProtectedSymlinks(inspectDir, custom)];
  for (const item of candidates) {
    const abs = path.join(inspectDir, item.rel);
    const safe = resolveSafeTargetRealpath(inspectDir, abs);
    if (safe.escapesWorkspace || !safe.relPath) continue;
    const targetRel = safe.relPath.replace(/\/+$/, "");
    const isDirectLink = Boolean(safeLstat(abs)?.isSymbolicLink());
    const isIntermediateLink = targetRel.toLowerCase() !== item.rel.toLowerCase();
    if (!isDirectLink && !isIntermediateLink) continue;
    const key = `${item.rel.toLowerCase()}->${targetRel.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ linkRel: item.rel, targetRel, isDir: item.isDir });
  }
  return entries;
}

function mappedLink(link: GovernanceSymlinkEntry, rel: string, prefix: string, docs: string[]): string | undefined {
  const { linkRel, targetRel, isDir } = link;
  const target = targetRel.toLowerCase(), name = linkRel.toLowerCase(), lower = rel.toLowerCase();
  const viaLink = lower === name || (isDir && lower.startsWith(`${name}/`));
  const viaTarget = lower === target || (isDir && lower.startsWith(`${target}/`));
  if (!viaLink && !viaTarget && !name.startsWith(`${lower}/`)) return;
  const suffix = viaTarget ? rel.slice(target.length) : rel.slice(name.length);
  if (!isGovernanceSensitivePath(linkRel) && !matchesGlobList(prefix + linkRel + suffix, docs)) return;
  return `${prefix}${linkRel} -> ${prefix}${targetRel}${suffix}`;
}

export function collectSensitiveGovernance(
  inspectDir: string, cwd: string, changed: readonly string[], scopeDir?: string, rules?: readonly DocSyncRule[] | null,
): { sensitive: Set<string>; sensitiveLinks: string[] } {
  const docs = rules?.flatMap((rule) => rule.requireApproval ? rule.docs : []) ?? [];
  const sensitive = new Set<string>(), linkHits = new Set<string>();
  const inspect = (dir: string, prefix: string): void => {
    const links = collectGovernanceSymlinkLinks(dir, docs.length > 0);
    const protectedPath = (rel: string) => isGovernanceSensitivePath(rel) || isGovernanceSensitivePath(prefix + rel) || matchesGlobList(prefix + rel, docs);
    for (const file of changed) {
      if (!file.startsWith(prefix)) continue;
      const rel = file.slice(prefix.length);
      const { escapesWorkspace, relPath } = resolveSafeTargetRealpath(dir, rel);
      const mappings = new Set<string>();
      for (const link of links) {
        const hit = mappedLink(link, rel, prefix, docs) ?? mappedLink(link, relPath, prefix, docs);
        if (hit) mappings.add(hit);
      }
      if (!escapesWorkspace && !protectedPath(rel) && !protectedPath(relPath) && !mappings.size) continue;
      sensitive.add(file);
      if (relPath !== rel) mappings.add(`${file} -> ${prefix}${relPath}`);
      for (const mapping of mappings) {
        if (!linkHits.has(mapping)) linkHits.add(dir === cwd ? mapping : `${mapping}（候选）`);
      }
    }
  };
  inspect(cwd, "");
  if (inspectDir !== cwd) inspect(inspectDir, scopeDir ? normalizeRelPath(scopeDir).replace(/\/+$/, "") + "/" : "");
  return { sensitive, sensitiveLinks: [...linkHits].sort() };
}

export function inspectChangedGovernance(input: {
  cwd: string; configCwd?: string; inspectRoot?: string; scopeDir?: string; changedFiles: readonly string[]; isProjectTrusted: boolean; rules?: readonly DocSyncRule[] | null;
}): GovernanceHighlight {
  const changed = [...new Set(input.changedFiles.map(normalizeRelPath).filter(Boolean))].sort();
  const inspectDir = input.inspectRoot ?? input.cwd;
  const projectDir = input.scopeDir && inspectDir !== input.cwd ? input.cwd : inspectDir;
  const rules = input.rules !== undefined ? input.rules : loadProjectDocSyncRules(input.configCwd ?? input.cwd, input.isProjectTrusted);
  const { sensitive, sensitiveLinks } = collectSensitiveGovernance(inspectDir, input.cwd, changed, input.scopeDir, rules);
  const defaultCandidates = changed.filter((f) => !matchesGlobList(f, NON_TRIGGERS) && !isInstructionBasename(f) && !isSpecDocPath(f));
  const triggers = new Set<string>();
  const suggested = new Set<string>();
  const labels = new Set<string>();

  if (changed.length > 0) {
    if (!rules) {
      for (const file of defaultCandidates) if (matchesGlobList(file, DEFAULT_CONTRACT_ENTRIES)) triggers.add(file);
      const docsTouched = changed.some((f) => matchesGlobList(f, ORDINARY_DOCS) && !isInstructionBasename(f));
      if (triggers.size > 0 && !docsTouched) {
        if (safeLstat(path.join(projectDir, "README.md"))?.isFile()) suggested.add("README.md");
        if (safeLstat(path.join(projectDir, "docs"))?.isDirectory()) suggested.add("docs/");
      }
    } else {
      for (const rule of rules) {
        const hits = changed.filter((f) => matchesGlobList(f, rule.when));
        if (!hits.length) continue;
        if (changed.some((f) => matchesGlobList(f, rule.docs))) continue;
        for (const h of hits) triggers.add(h);
        for (const d of rule.docs) suggested.add(d);
        if (rule.label) labels.add(rule.label);
      }
    }
  }

  const suggestedDocs = [...suggested].sort(), triggerList = [...triggers].sort();
  const labelNote = labels.size > 0 ? ` (${[...labels].sort().join(", ")})` : "";
  const docDriftSummary = suggestedDocs.length > 0
    ? `本次修改了 ${triggerList.slice(0, 3).join(", ")}${labelNote}，建议顺便检查文档：${suggestedDocs.join(", ")}`
    : undefined;
  const specHint = buildSpecSyncHint(findProjectSpecPath(projectDir) ?? findProjectSpecPath(input.cwd), changed, defaultCandidates);
  return {
    sensitiveFiles: [...sensitive].sort(),
    ...(sensitiveLinks.length > 0 ? { sensitiveLinks } : {}),
    suggestedDocs, ...(docDriftSummary ? { docDriftSummary } : {}), ...(specHint ? { specHint } : {}),
  };
}

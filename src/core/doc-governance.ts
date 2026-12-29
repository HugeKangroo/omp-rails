import path from "node:path";
import { matchesGlobList, normalizeRelPath, normalizeSafeGlobPattern, readSortedDirEntries, resolveSafeTargetRealpath, safeLstat } from "./paths.ts";
import { forEachProjectOverride, readPluginOverrideSettings } from "./settings.ts";
import type { CapabilityGrantOverride } from "./types.ts";
const INSTRUCTION_BASENAMES = ["agents.md", "claude.md"] as const;
interface DocSyncRule { when: readonly string[]; docs: readonly string[]; label?: string; requireApproval?: boolean; }
export interface GovernanceHighlight {
  sensitiveFiles: string[]; sensitiveLinks?: string[]; hardApprovalFiles?: string[];
  docDriftSummary?: string; specHint?: string; suggestedDocs: string[];
}
interface GovernanceSymlinkEntry { linkRel: string; targetRel: string; isDir: boolean; }
const SPEC_CANDIDATES = ["SPEC.md", "docs/SPEC.md", "spec.md", "docs/spec.md"] as const;
const PROTECTED_SYMLINK_CANDIDATES: readonly { rel: string; isDir: boolean }[] = [
  { rel: ".omp/skills", isDir: true }, { rel: ".omp/agents", isDir: true },
  { rel: ".omp/flows", isDir: true }, { rel: ".omp/workflowz", isDir: true }, { rel: ".omp/workflows", isDir: true },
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
export function isRuleOrSpecDocPath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath).replace(/^\/+/, "").toLowerCase();
  return Boolean(norm) && (isInstructionBasename(norm) || isSpecDocPath(norm));
}
export function isHardApprovalGovernancePath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath).replace(/^\/+/, "").toLowerCase();
  return /(?:^|\/)\.omp\/model-instructions(?:\/|$)/.test(norm) || /(?:^|\/)\.omp\/plugin-overrides\.json$/.test(norm);
}
export function isGovernanceSensitivePath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath).replace(/^\/+/, "").toLowerCase();
  return Boolean(norm) && (isRuleOrSpecDocPath(norm) || isHardApprovalGovernancePath(norm) || /(?:^|\/)\.omp\/(?:skills|agents|flows|workflowz|workflows)(?:\/|$)/.test(norm));
}
function mentionsPlannedRuleOrSpec(text: string, normPath: string): boolean {
  if (!text) return false;
  if (isInstructionBasename(normPath)) {
    const isClaude = path.posix.basename(normalizeRelPath(normPath)).toLowerCase() === "claude.md";
    return isClaude ? /\bclaude\.md\b/i.test(text) : /\bagents\.md\b/i.test(text);
  }
  if (!isSpecDocPath(normPath)) return false;
  return /(?:^|[^.\w/-])spec\.md\b|docs\/spec(?:\/|\b)/i.test(text)
    || /(?:^|[\s「『"'(（`])SPEC(?:$|[\s」』"')）`、，。:：;；§/])/.test(text);
}
export function collectAutoApplyApprovalHolds(input: {
  cwd: string; configCwd?: string; inspectRoot?: string; scopeDir?: string; changedFiles: readonly string[]; isProjectTrusted: boolean;
  governance?: GovernanceHighlight; planTexts?: readonly string[]; writeStepTexts?: readonly string[];
  authorizedProtectedPaths?: readonly string[]; rules?: readonly DocSyncRule[] | null;
}): string[] {
  const gov = input.governance ?? inspectChangedGovernance(input);
  const holds = new Set<string>([...(gov.sensitiveLinks ?? []), ...(gov.hardApprovalFiles ?? [])]);
  const authGlobs = normalizeImmutablePatterns(input.configCwd ?? input.cwd, input.authorizedProtectedPaths);
  for (const file of gov.sensitiveFiles) {
    if (holds.has(file) || !isRuleOrSpecDocPath(file)) continue;
    if (authGlobs.length && matchesGlobList(file, authGlobs)) continue;
    const inRun = (input.planTexts ?? []).some((t) => mentionsPlannedRuleOrSpec(t, file));
    const inStep = (input.writeStepTexts ?? []).some((t) => mentionsPlannedRuleOrSpec(t, file));
    if (!(inRun && inStep)) holds.add(file);
  }
  return [...holds].sort();
}
export function normalizeImmutablePatterns(cwd: string, raw?: readonly unknown[]): string[] {
  if (!raw?.length) return [];
  return [...new Set(raw.map((x) => normalizeSafeGlobPattern(x, cwd)).filter((x): x is string => x !== null))];
}
function parseRule(raw: unknown, cwd: string): DocSyncRule | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.when) || !Array.isArray(rec.docs)) return null;
  const when = normalizeImmutablePatterns(cwd, rec.when), docs = normalizeImmutablePatterns(cwd, rec.docs);
  if (!when.length || !docs.length) return null;
  return {
    when, docs,
    ...(typeof rec.label === "string" && rec.label.trim() ? { label: rec.label.trim() } : {}),
    ...(typeof rec.requireApproval === "boolean" ? { requireApproval: rec.requireApproval } : {}),
  };
}
function loadProjectOverrideArray<T>(
  cwd: string, isProjectTrusted: boolean, key: "immutablePaths" | "docSyncRules",
  onWarning: ((msg: string) => void) | undefined, parse: (raw: unknown[], root: string) => T,
): T | undefined {
  let result: T | undefined;
  forEachProjectOverride(cwd, isProjectTrusted, key, onWarning, (file, root) => {
    const raw = readPluginOverrideSettings(file, onWarning).section?.[key];
    if (raw === undefined) return;
    if (!Array.isArray(raw)) { onWarning?.(`Ignored ${key} in ${file}: expected an array.`); return; }
    result = parse(raw, root);
  });
  return result;
}
export function loadProjectImmutablePaths(cwd: string, isProjectTrusted: boolean, onWarning?: (msg: string) => void): string[] {
  return loadProjectOverrideArray(cwd, isProjectTrusted, "immutablePaths", onWarning, (raw, root) => normalizeImmutablePatterns(root, raw)) ?? [];
}
export function resolveEffectiveImmutablePaths(cwd: string, isProjectTrusted: boolean, runPatterns?: readonly string[]): string[] {
  return [...new Set([...loadProjectImmutablePaths(cwd, isProjectTrusted), ...normalizeImmutablePatterns(cwd, runPatterns)])];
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
export function collectRunImmutableViolations(
  configCwd: string, isProjectTrusted: boolean, runPatterns: readonly string[] | undefined,
  projectRelFiles: readonly string[], scopeDir?: string,
): string[] {
  return findImmutableViolations(projectRelFiles, resolveEffectiveImmutablePaths(configCwd, isProjectTrusted, runPatterns), scopeDir);
}
export function findWritablePathViolations(changedFiles: readonly string[], writablePatterns: readonly string[] | undefined, scopeDir?: string): string[] {
  if (writablePatterns === undefined || !changedFiles.length) return [];
  const pfx = scopeDir ? `${normalizeRelPath(scopeDir).replace(/\/+$/, "")}/` : "";
  const hits: string[] = [];
  for (const file of changedFiles) {
    const norm = normalizeRelPath(file);
    if (!norm) continue;
    const stripped = pfx && norm.startsWith(pfx) ? norm.slice(pfx.length) : norm;
    const ok = writablePatterns.length > 0 && (matchesGlobList(norm, writablePatterns) || (stripped !== norm && matchesGlobList(stripped, writablePatterns)));
    if (!ok) hits.push(norm);
  }
  return [...new Set(hits)].sort();
}
export function collectStepPathViolations(input: {
  configCwd: string; isProjectTrusted: boolean; runImmutablePaths?: readonly string[];
  stepGrant?: CapabilityGrantOverride; runGrant?: CapabilityGrantOverride;
  projectRelFiles: readonly string[]; scopeDir?: string;
}): { immutable: string[]; outOfWritable: string[] } {
  const immPatterns = [...new Set([
    ...resolveEffectiveImmutablePaths(input.configCwd, input.isProjectTrusted, input.runImmutablePaths),
    ...normalizeImmutablePatterns(input.configCwd, input.runGrant?.immutablePaths),
    ...normalizeImmutablePatterns(input.configCwd, input.stepGrant?.immutablePaths),
  ])];
  const immutable = findImmutableViolations(input.projectRelFiles, immPatterns, input.scopeDir);
  const wp = input.stepGrant?.writablePaths ?? input.runGrant?.writablePaths;
  const outOfWritable = wp === undefined ? [] : findWritablePathViolations(input.projectRelFiles, normalizeImmutablePatterns(input.configCwd, wp), input.scopeDir);
  if (wp !== undefined && wp.length === 0) return { immutable, outOfWritable: findWritablePathViolations(input.projectRelFiles, [], input.scopeDir) };
  return { immutable, outOfWritable };
}
export function loadProjectDocSyncRules(cwd: string, isProjectTrusted: boolean, onWarning?: (msg: string) => void): DocSyncRule[] | undefined {
  return loadProjectOverrideArray(cwd, isProjectTrusted, "docSyncRules", onWarning, (raw, root) => raw.map((item) => parseRule(item, root)).filter((r): r is DocSyncRule => r !== null));
}
function buildSpecSyncHint(specPath: string | null, changed: readonly string[], codeChanges: readonly string[]): string | undefined {
  if (!specPath || codeChanges.length === 0 || changed.some(isSpecDocPath)) return undefined;
  return `项目存在需求真源 ${specPath} 且本次未同步更新；若涉及新功能或对外行为变化，请顺口向用户确认是否需要同步更新该文档。`;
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
): { sensitive: Set<string>; hardApproval: Set<string>; sensitiveLinks: string[] } {
  const docs = rules?.flatMap((rule) => rule.requireApproval ? rule.docs : []) ?? [];
  const sensitive = new Set<string>(), hardApproval = new Set<string>(), linkHits = new Set<string>();
  const inspect = (dir: string, prefix: string): void => {
    const links = collectGovernanceSymlinkLinks(dir, docs.length > 0);
    const protectedPath = (rel: string) => isGovernanceSensitivePath(rel) || isGovernanceSensitivePath(prefix + rel) || matchesGlobList(prefix + rel, docs);
    const hardPath = (r: string) => isHardApprovalGovernancePath(r) || isHardApprovalGovernancePath(prefix + r) || matchesGlobList(prefix + r, docs);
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
      if (escapesWorkspace || hardPath(rel) || hardPath(relPath) || mappings.size) hardApproval.add(file);
      if (relPath !== rel) mappings.add(`${file} -> ${prefix}${relPath}`);
      for (const mapping of mappings) {
        if (!linkHits.has(mapping)) linkHits.add(dir === cwd ? mapping : `${mapping}（候选）`);
      }
    }
  };
  inspect(cwd, "");
  if (inspectDir !== cwd) inspect(inspectDir, scopeDir ? normalizeRelPath(scopeDir).replace(/\/+$/, "") + "/" : "");
  return { sensitive, hardApproval, sensitiveLinks: [...linkHits].sort() };
}
function collectDocDriftSuggestions(
  projectDir: string, changed: readonly string[], defaultCandidates: readonly string[], rules?: readonly DocSyncRule[] | null,
): { suggestedDocs: string[]; docDriftSummary?: string } {
  if (!changed.length) return { suggestedDocs: [] };
  const triggers = new Set<string>(), suggested = new Set<string>(), labels = new Set<string>();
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
      if (!hits.length || changed.some((f) => matchesGlobList(f, rule.docs))) continue;
      for (const h of hits) triggers.add(h);
      for (const d of rule.docs) suggested.add(d);
      if (rule.label) labels.add(rule.label);
    }
  }
  const suggestedDocs = [...suggested].sort();
  if (!suggestedDocs.length) return { suggestedDocs };
  const labelNote = labels.size > 0 ? ` (${[...labels].sort().join(", ")})` : "";
  return {
    suggestedDocs,
    docDriftSummary: `本次修改了 ${[...triggers].sort().slice(0, 3).join(", ")}${labelNote}，建议顺便检查文档：${suggestedDocs.join(", ")}`,
  };
}
export function inspectChangedGovernance(input: {
  cwd: string; configCwd?: string; inspectRoot?: string; scopeDir?: string; changedFiles: readonly string[]; isProjectTrusted: boolean; rules?: readonly DocSyncRule[] | null;
}): GovernanceHighlight {
  const changed = [...new Set(input.changedFiles.map(normalizeRelPath).filter(Boolean))].sort();
  const inspectDir = input.inspectRoot ?? input.cwd;
  const projectDir = input.scopeDir && inspectDir !== input.cwd ? input.cwd : inspectDir;
  const rules = input.rules !== undefined ? input.rules : loadProjectDocSyncRules(input.configCwd ?? input.cwd, input.isProjectTrusted);
  const { sensitive, hardApproval, sensitiveLinks } = collectSensitiveGovernance(inspectDir, input.cwd, changed, input.scopeDir, rules);
  const defaultCandidates = changed.filter((f) => !matchesGlobList(f, NON_TRIGGERS) && !isInstructionBasename(f) && !isSpecDocPath(f));
  const { suggestedDocs, docDriftSummary } = collectDocDriftSuggestions(projectDir, changed, defaultCandidates, rules);
  const specHint = buildSpecSyncHint(findProjectSpecPath(projectDir) ?? findProjectSpecPath(input.cwd), changed, defaultCandidates);
  return {
    sensitiveFiles: [...sensitive].sort(),
    ...(sensitiveLinks.length > 0 ? { sensitiveLinks } : {}),
    ...(hardApproval.size > 0 ? { hardApprovalFiles: [...hardApproval].sort() } : {}),
    suggestedDocs, ...(docDriftSummary ? { docDriftSummary } : {}), ...(specHint ? { specHint } : {}),
  };
}

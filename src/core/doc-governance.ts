import { readFileSync } from "node:fs";
import path from "node:path";
import { asRecord, matchesGlobList, normalizeRelPath, normalizeSafeGlobPattern, readSortedDirEntries, resolveSafeTargetRealpath, safeLstat, TOOLCHAIN_CACHE_DIRS } from "./paths.ts";
import { forEachProjectOverride, readPluginOverrideSettings } from "./settings.ts";
import type { CapabilityGrantOverride } from "./types.ts";
interface DocSyncRule { when: readonly string[]; docs: readonly string[]; label?: string; requireApproval?: boolean; }
export interface GovernanceHighlight {
  sensitiveFiles: string[]; sensitiveLinks?: string[]; hardApprovalFiles?: string[];
  docDriftSummary?: string; specHint?: string; suggestedDocs: string[];
}
interface GovernanceSymlinkEntry { linkRel: string; targetRel: string; isDir: boolean; }
const SPEC_CANDIDATES = ["SPEC.md", "docs/SPEC.md", "spec.md", "docs/spec.md"] as const;
const PROTECTED_SYMLINK_RELS = [
  ".omp/skills", ".omp/agents", ".omp/flows", ".omp/workflowz", ".omp/workflows",
  ".omp/model-instructions", ".omp/plugin-overrides.json", "AGENTS.md", "CLAUDE.md", "docs/spec", ...SPEC_CANDIDATES,
] as const;
const PROTECTED_SYMLINK_CANDIDATES = PROTECTED_SYMLINK_RELS.map((rel) => ({ rel, isDir: !/\.(?:md|json)$/.test(rel) }));
const SKIP_SCAN_DIRS = new Set([".git", ".omp-rails", "dist", "build", "target", ".venv", "venv", "data", ...TOOLCHAIN_CACHE_DIRS]);
const DEFAULT_CONTRACT_ENTRIES = ["package.json", "skills/**", ".omp/agents/**", "**/*schema*.ts", "**/*tools*.ts", "**/*cli*.ts"];
const ORDINARY_DOCS = ["README.md", "docs/**"];
const NON_TRIGGERS = [...ORDINARY_DOCS, "test/**", "tests/**", "**/*.test.*", "**/*.spec.*"];
const isInstructionBasename = (relPath: string): boolean => /^(?:agents|claude)\.md$/i.test(path.posix.basename(normalizeRelPath(relPath)));
const normGovPath = (relPath: string): string => normalizeRelPath(relPath).replace(/^\/+/, "").toLowerCase();
export const isSpecDocPath = (relPath: string): boolean =>
  /^(?:(?:docs\/)?spec\.md$|docs\/spec(?:\/|$))/.test(normGovPath(relPath));
export function findProjectSpecPath(cwd: string): string | null {
  for (const rel of SPEC_CANDIDATES) {
    const abs = path.join(cwd, rel);
    if (!safeLstat(abs, true)?.isFile()) continue;
    const safe = resolveSafeTargetRealpath(cwd, abs);
    if (!safe.escapesWorkspace && safe.relPath) return safe.relPath;
  }
  return null;
}
export const isRuleOrSpecDocPath = (relPath: string): boolean =>
  isInstructionBasename(normGovPath(relPath)) || isSpecDocPath(relPath);
export const isHardApprovalGovernancePath = (relPath: string): boolean =>
  /(?:^|\/)\.omp\/(?:model-instructions(?:\/|$)|plugin-overrides\.json$)/.test(normGovPath(relPath));
export const isGovernanceSensitivePath = (relPath: string): boolean => {
  const n = normGovPath(relPath);
  return isRuleOrSpecDocPath(n) || isHardApprovalGovernancePath(n)
    || /(?:^|\/)\.omp\/(?:skills|agents|flows|workflowz|workflows)(?:\/|$)/.test(n);
};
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
interface GovernanceAuthInput {
  cwd: string; configCwd?: string; inspectRoot?: string; scopeDir?: string; changedFiles: readonly string[]; isProjectTrusted: boolean;
  governance?: GovernanceHighlight; planTexts?: readonly string[]; writeStepTexts?: readonly string[];
  authorizedProtectedPaths?: readonly string[]; rules?: readonly DocSyncRule[] | null;
}
const isAuthorizedRuleOrSpec = (file: string, planTexts: readonly string[], stepTexts: readonly string[]): boolean =>
  planTexts.some((t) => mentionsPlannedRuleOrSpec(t, file)) && stepTexts.some((t) => mentionsPlannedRuleOrSpec(t, file));
export function isHardOrRuleLinkMapping(mapping: string, hardPath?: (rel: string) => boolean): boolean {
  const [lhs = "", rhs = ""] = mapping.replace(/（候选）$/, "").split(" -> ");
  const isHard = hardPath ?? isHardApprovalGovernancePath;
  return isHard(lhs) || isHard(rhs) || isRuleOrSpecDocPath(lhs) || isRuleOrSpecDocPath(rhs);
}
export function collectUnauthorizedGovernanceEdits(input: GovernanceAuthInput): string[] {
  const gov = input.governance ?? inspectChangedGovernance(input);
  const authGlobs = normalizeImmutablePatterns(input.configCwd ?? input.cwd, input.authorizedProtectedPaths);
  const planTexts = input.planTexts ?? [], stepTexts = input.writeStepTexts ?? [], all = [...planTexts, ...stepTexts];
  const unauthorized = new Set<string>();
  for (const file of gov.sensitiveFiles) {
    if (authGlobs.length && matchesGlobList(file, authGlobs)) continue;
    if (isHardApprovalGovernancePath(file)) {
      const kw = file.toLowerCase().includes("plugin-overrides.json") ? "plugin-overrides.json" : "model-instructions";
      if (!all.some((t) => t.toLowerCase().includes(kw))) unauthorized.add(file);
    } else if (isRuleOrSpecDocPath(file)) {
      if (!isAuthorizedRuleOrSpec(file, planTexts, stepTexts)) unauthorized.add(file);
    } else if (gov.hardApprovalFiles?.includes(file)) {
      const hit = (gov.sensitiveLinks ?? []).find((m) => m.includes(file));
      const src = hit ? hit.replace(/（候选）$/, "").split(" -> ")[0] || file : file;
      const planned = (authGlobs.length && matchesGlobList(src, authGlobs))
        || (planTexts.some((t) => mentionsPlannedRuleOrSpec(t, src))
          && stepTexts.some((t) => mentionsPlannedRuleOrSpec(t, src) || t.toLowerCase().includes(file.toLowerCase())));
      if (hit && isHardOrRuleLinkMapping(hit, () => false) && !planned) unauthorized.add(file);
    }
  }
  return [...unauthorized].sort();
}
export function collectAutoApplyApprovalHolds(input: GovernanceAuthInput): string[] {
  const gov = input.governance ?? inspectChangedGovernance(input);
  const links = (gov.sensitiveLinks ?? []).filter((m) => isHardOrRuleLinkMapping(m));
  return [...new Set([...links, ...(gov.hardApprovalFiles ?? []), ...collectUnauthorizedGovernanceEdits({ ...input, governance: gov })])].sort();
}
export function normalizeImmutablePatterns(cwd: string, raw?: readonly unknown[]): string[] {
  if (!raw?.length) return [];
  return [...new Set(raw.map((x) => normalizeSafeGlobPattern(x, cwd)).filter((x): x is string => x !== null))];
}
function parseRule(raw: unknown, cwd: string): DocSyncRule | null {
  const rec = asRecord(raw);
  if (!rec || !Array.isArray(rec.when) || !Array.isArray(rec.docs)) return null;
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
export function extractDeterministicApprovalFacts(rootDir: string, holdFiles: readonly string[], unrestorableFiles: readonly string[]): string[] {
  const lines: string[] = [];
  for (const rel of holdFiles) {
    const abs = path.join(rootDir, rel);
    if (rel.toLowerCase().endsWith(".omp/plugin-overrides.json")) {
      const s = readPluginOverrideSettings(abs).section;
      if (!s) continue;
      const keys = Object.keys(s);
      if (keys.length) lines.push(`配置键：${keys.join(", ")}`);
      for (const c of (Array.isArray(s.fastVerifyCommands) ? s.fastVerifyCommands : []).slice(0, 6)) {
        if (c && typeof c === "object" && "command" in c) lines.push(`校验命令 ${(c as { id?: string }).id ?? "?"} → ${(c as { command: string }).command}`);
      }
      const rules = Array.isArray(s.docSyncRules) ? s.docSyncRules.filter((r: any) => r?.requireApproval) : [];
      if (rules.length) lines.push(`需确认规则：${rules.map((r: any) => (r.docs ?? []).join("/")).join(", ")}`);
      if (Array.isArray(s.immutablePaths) && s.immutablePaths.length) lines.push(`冻结只读：${s.immutablePaths.join(", ")}`);
    } else if (safeLstat(abs, true)?.isFile()) {
      try { lines.push(`${rel}：${readFileSync(abs, "utf8").split(/\r?\n/).length} 行`); } catch { lines.push(`${rel}：已变更`); }
    }
  }
  for (const rel of unrestorableFiles) {
    const st = safeLstat(path.join(rootDir, rel), true);
    if (st) lines.push(`${rel}：${(st.size / 1024 ** 2).toFixed(1)} MB（无法自动撤回）`);
  }
  return lines;
}
function filterScopedGlobMatches(changedFiles: readonly string[], patterns: readonly string[], scopeDir: string | undefined, keepMatching: boolean): string[] {
  if (!changedFiles.length) return [];
  const pfx = scopeDir ? `${normalizeRelPath(scopeDir).replace(/\/+$/, "")}/` : "";
  const hits: string[] = [];
  for (const file of changedFiles) {
    const norm = normalizeRelPath(file);
    if (!norm) continue;
    const stripped = pfx && norm.startsWith(pfx) ? norm.slice(pfx.length) : norm;
    const matched = patterns.length > 0 && (matchesGlobList(norm, patterns) || (stripped !== norm && matchesGlobList(stripped, patterns)));
    if (matched === keepMatching) hits.push(norm);
  }
  return [...new Set(hits)].sort();
}
export const findImmutableViolations = (changedFiles: readonly string[], patterns: readonly string[], scopeDir?: string): string[] =>
  patterns.length ? filterScopedGlobMatches(changedFiles, patterns, scopeDir, true) : [];
export const collectRunImmutableViolations = (
  configCwd: string, isProjectTrusted: boolean, runPatterns: readonly string[] | undefined, projectRelFiles: readonly string[], scopeDir?: string,
): string[] => findImmutableViolations(projectRelFiles, resolveEffectiveImmutablePaths(configCwd, isProjectTrusted, runPatterns), scopeDir);
export const findWritablePathViolations = (changedFiles: readonly string[], writablePatterns: readonly string[] | undefined, scopeDir?: string): string[] =>
  writablePatterns === undefined ? [] : filterScopedGlobMatches(changedFiles, writablePatterns, scopeDir, false);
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
      const hardAlias = [...mappings].some((m) => isHardOrRuleLinkMapping(m, hardPath));
      if (escapesWorkspace || hardPath(rel) || hardPath(relPath) || hardAlias) hardApproval.add(file);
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

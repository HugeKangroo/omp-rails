import { lstatSync, readdirSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import { matchesGlobList, normalizeRelPath, resolveSafeTargetRealpath, staticPrefixOfGlob } from "./paths.ts";
import { collectProjectOverrideFiles, PLUGIN_NAME, readJsonRecord } from "./settings.ts";

export const INSTRUCTION_BASENAMES = ["agents.md", "claude.md"] as const;

export interface DocSyncRule {
  when: readonly string[];
  docs: readonly string[];
  label?: string;
  requireApproval?: boolean;
}

export interface GovernanceHighlight {
  sensitiveFiles: string[]; sensitiveLinks?: string[]; docDriftSummary?: string; specHint?: string; suggestedDocs: string[];
}
export interface GovernanceSymlinkEntry { linkRel: string; targetRel: string; isDir: boolean; }

const SPEC_CANDIDATES = ["SPEC.md", "docs/SPEC.md", "spec.md", "docs/spec.md"] as const;
const PROTECTED_SYMLINK_CANDIDATES: readonly { rel: string; isDir: boolean }[] = [
  { rel: ".omp/skills", isDir: true }, { rel: ".omp/agents", isDir: true }, { rel: ".omp/plugin-overrides.json", isDir: false },
  { rel: "AGENTS.md", isDir: false }, { rel: "CLAUDE.md", isDir: false }, { rel: "SPEC.md", isDir: false },
  { rel: "docs/SPEC.md", isDir: false }, { rel: "docs/spec", isDir: true }, { rel: "spec.md", isDir: false }, { rel: "docs/spec.md", isDir: false },
];
const SKIP_SCAN_DIRS = new Set([".git", "node_modules", ".omp-rails", "dist", "build", "coverage", ".next", "target", ".venv", "venv"]);

const DEFAULT_CONTRACT_ENTRIES = ["package.json", "skills/**", ".omp/agents/**", "**/*schema*.ts", "**/*tools*.ts", "**/*cli*.ts"];
const ORDINARY_DOCS = ["README.md", "docs/**"];
const NON_TRIGGERS = [...ORDINARY_DOCS, "test/**", "tests/**", "**/*.test.*", "**/*.spec.*"];

export function isInstructionBasename(relPath: string): boolean {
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
    if (!pathStat(abs, true)?.isFile()) continue;
    const safe = resolveSafeTargetRealpath(cwd, abs);
    if (!safe.escapesWorkspace && safe.relPath) return safe.relPath;
  }
  return null;
}

export function isGovernanceSensitivePath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath).replace(/^\/+/, "").toLowerCase();
  if (!norm) return false;
  return isInstructionBasename(norm) || isSpecDocPath(norm)
    || /(?:^|\/)\.omp\/(?:skills|agents)(?:\/|$)/.test(norm)
    || /(?:^|\/)\.omp\/plugin-overrides\.json$/.test(norm);
}

function pathStat(file: string, follow = false): Stats | undefined {
  try { return (follow ? statSync : lstatSync)(file, { throwIfNoEntry: false }); } catch { return undefined; }
}

function normalizeRulePattern(raw: unknown, cwd: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = normalizeRelPath(raw.trim());
  if (!trimmed || /[\x00-\x1f]/.test(trimmed) || trimmed.startsWith("/") || /^[a-z]:\//i.test(trimmed)) return null;
  if (/(?:^|\/)\.\.(?:\/|$)/.test(trimmed)) return null;
  const prefix = staticPrefixOfGlob(trimmed);
  if (prefix && resolveSafeTargetRealpath(cwd, prefix).escapesWorkspace) return null;
  const normalized = path.posix.normalize(trimmed);
  return normalized === "." || normalized === "./" ? null : normalized;
}

function parseRule(raw: unknown, cwd: string): DocSyncRule | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.when) || !Array.isArray(rec.docs)) return null;
  const when = [...new Set(rec.when.map((x) => normalizeRulePattern(x, cwd)).filter((x): x is string => x !== null))];
  const docs = [...new Set(rec.docs.map((x) => normalizeRulePattern(x, cwd)).filter((x): x is string => x !== null))];
  if (!when.length || !docs.length) return null;
  return {
    when,
    docs,
    ...(typeof rec.label === "string" && rec.label.trim() ? { label: rec.label.trim() } : {}),
    ...(typeof rec.requireApproval === "boolean" ? { requireApproval: rec.requireApproval } : {}),
  };
}

export function loadProjectDocSyncRules(cwd: string, isProjectTrusted: boolean, onWarning?: (msg: string) => void): DocSyncRule[] | undefined {
  if (!isProjectTrusted) return undefined;
  let rules: DocSyncRule[] | undefined;
  for (const file of collectProjectOverrideFiles(cwd)) {
    if (!pathStat(file)) continue;
    const root = path.dirname(path.dirname(file));
    if (resolveSafeTargetRealpath(root, file).escapesWorkspace || !pathStat(file, true)?.isFile()) {
      onWarning?.(`Ignored invalid docSyncRules file ${file}.`);
      continue;
    }
    const json = readJsonRecord(file, onWarning);
    const settings = json?.settings as Record<string, { docSyncRules?: unknown } | undefined> | undefined;
    const raw = settings?.[PLUGIN_NAME]?.docSyncRules;
    if (raw === undefined) continue;
    if (!Array.isArray(raw)) {
      onWarning?.(`Ignored docSyncRules in ${file}: expected an array.`);
      continue;
    }
    rules = raw.map((item) => parseRule(item, root)).filter((r): r is DocSyncRule => r !== null);
  }
  return rules;
}

const CODE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|kt|scala|c|cc|cpp|h|hpp|cs|rb|php|swift|lua|gd|glsl|hlsl|wgsl|sh|bash|zsh|sql|vue|svelte|astro)$/i;

function buildSpecSyncHint(inspectDir: string, changed: readonly string[], codeChanges: readonly string[]): string | undefined {
  if (codeChanges.length === 0) return undefined;
  const specPath = findProjectSpecPath(inspectDir);
  if (specPath) {
    return changed.some(isSpecDocPath)
      ? undefined
      : `项目存在需求真源 ${specPath} 且本次未同步更新；若涉及新功能或对外行为变化，请顺口提醒用户核对是否需起草最小 diff 更新该文档。`;
  }
  const sourceCodeCount = codeChanges.filter((f) => CODE_EXT_RE.test(f)).length;
  return sourceCodeCount >= 3
    ? "本项目尚无 SPEC.md / docs/SPEC.md；若方向已渐成型，写回后可顺口问用户是否沉淀半页需求真源（仅记目标/不做/功能验收，由用户确认落盘）。"
    : undefined;
}

function scanNestedProtectedSymlinks(inspectDir: string): { rel: string; isDir: boolean }[] {
  const found: { rel: string; isDir: boolean }[] = [];
  let visited = 0;
  const walk = (absDir: string, relDir: string, depth: number): void => {
    if (depth > 16 || visited >= 3_000) return;
    let ents;
    try { ents = readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (++visited > 3_000) return;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) {
        if (isGovernanceSensitivePath(rel)) {
          const targetSt = pathStat(path.join(absDir, ent.name), true);
          found.push({ rel, isDir: Boolean(targetSt?.isDirectory()) });
        }
      } else if (ent.isDirectory() && !SKIP_SCAN_DIRS.has(ent.name)) {
        walk(path.join(absDir, ent.name), rel, depth + 1);
      }
    }
  };
  walk(inspectDir, "", 0);
  return found;
}

export function collectGovernanceSymlinkLinks(inspectDir: string): GovernanceSymlinkEntry[] {
  const entries: GovernanceSymlinkEntry[] = [], seen = new Set<string>();
  const candidates = [...PROTECTED_SYMLINK_CANDIDATES, ...scanNestedProtectedSymlinks(inspectDir)];
  for (const item of candidates) {
    const abs = path.join(inspectDir, item.rel);
    const safe = resolveSafeTargetRealpath(inspectDir, abs);
    if (safe.escapesWorkspace || !safe.relPath) continue;
    const targetRel = safe.relPath.replace(/\/+$/, "");
    const isDirectLink = Boolean(pathStat(abs)?.isSymbolicLink());
    const isIntermediateLink = targetRel.toLowerCase() !== item.rel.toLowerCase();
    if (!isDirectLink && !isIntermediateLink) continue;
    const key = `${item.rel.toLowerCase()}->${targetRel.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ linkRel: item.rel, targetRel, isDir: item.isDir });
  }
  return entries;
}

export function collectGovernanceSymlinkRoots(inspectDir: string): string[] {
  return collectGovernanceSymlinkLinks(inspectDir).filter((e) => !isGovernanceSensitivePath(e.targetRel)).map((e) => e.targetRel.toLowerCase());
}

const matchGovernanceLink = (normPath: string, e: GovernanceSymlinkEntry): boolean => {
  const t = e.targetRel.toLowerCase(), l = e.linkRel.toLowerCase();
  if (l.startsWith(`${normPath}/`)) return true;
  return e.isDir
    ? (normPath === t || normPath.startsWith(`${t}/`) || normPath === l || normPath.startsWith(`${l}/`))
    : (normPath === t || normPath === l);
};

export function isPathSensitiveInDir(inspectDir: string, rel: string, symlinkRoots?: readonly string[]): boolean {
  if (isGovernanceSensitivePath(rel)) return true;
  const physical = resolveSafeTargetRealpath(inspectDir, rel);
  if (physical.escapesWorkspace || isGovernanceSensitivePath(physical.relPath)) return true;
  const normRel = normalizeRelPath(rel).replace(/^\/+/, "").toLowerCase();
  const normPhys = normalizeRelPath(physical.relPath).replace(/^\/+/, "").toLowerCase();
  if (symlinkRoots) return symlinkRoots.some((r) => normRel === r || normRel.startsWith(`${r}/`) || normPhys === r || normPhys.startsWith(`${r}/`));
  return collectGovernanceSymlinkLinks(inspectDir).some((e) => matchGovernanceLink(normRel, e) || matchGovernanceLink(normPhys, e));
}

function isScopedPathSensitiveInWorkDir(inspectDir: string, normScope: string, rel: string, roots: readonly string[]): boolean {
  const pfx = `${normScope}/`;
  if (!rel.startsWith(pfx)) return false;
  const phys = resolveSafeTargetRealpath(inspectDir, rel.slice(pfx.length));
  if (phys.escapesWorkspace || isGovernanceSensitivePath(phys.relPath)) return true;
  const scopedPhys = `${normScope}/${normalizeRelPath(phys.relPath).replace(/^\/+/, "")}`;
  if (isGovernanceSensitivePath(scopedPhys)) return true;
  const low = scopedPhys.toLowerCase();
  return roots.some((r) => low === r || low.startsWith(`${r}/`));
}

export function collectSensitiveGovernance(inspectDir: string, cwd: string, changed: readonly string[], scopeDir?: string): { sensitive: Set<string>; sensitiveLinks: string[] } {
  const normScope = scopeDir ? normalizeRelPath(scopeDir).replace(/\/+$/, "") : "";
  const scopedWork = Boolean(normScope && inspectDir !== cwd);
  const localLinks = collectGovernanceSymlinkLinks(inspectDir).map((e) => scopedWork
    ? { ...e, linkRel: `${normScope}/${e.linkRel}`, targetRel: `${normScope}/${e.targetRel}` } : e);
  const links = [...localLinks, ...(inspectDir !== cwd ? collectGovernanceSymlinkLinks(cwd) : [])];
  const roots = [...new Set(links.filter((e) => !isGovernanceSensitivePath(e.targetRel)).map((e) => e.targetRel.toLowerCase()))];
  const resolveDir = scopedWork ? cwd : inspectDir;
  const sensitive = new Set<string>(changed.filter((rel) =>
    isPathSensitiveInDir(resolveDir, rel, roots) || (scopedWork && isScopedPathSensitiveInWorkDir(inspectDir, normScope, rel, roots))));
  const linkHits = new Set<string>();
  for (const rel of changed) {
    const normRel = rel.replace(/^\/+/, "").toLowerCase();
    for (const e of links) if (matchGovernanceLink(normRel, e)) { sensitive.add(rel); linkHits.add(`${e.linkRel} -> ${rel}`); }
  }
  return { sensitive, sensitiveLinks: [...linkHits].sort() };
}

export function inspectChangedGovernance(input: {
  cwd: string; configCwd?: string; inspectRoot?: string; scopeDir?: string; changedFiles: readonly string[]; isProjectTrusted: boolean; rules?: readonly DocSyncRule[] | null;
}): GovernanceHighlight {
  const changed = [...new Set(input.changedFiles.map(normalizeRelPath).filter(Boolean))].sort();
  const inspectDir = input.inspectRoot ?? input.cwd;
  const projectDir = input.scopeDir && inspectDir !== input.cwd ? input.cwd : inspectDir;
  const { sensitive, sensitiveLinks } = collectSensitiveGovernance(inspectDir, input.cwd, changed, input.scopeDir);

  const rules = input.rules !== undefined ? input.rules : loadProjectDocSyncRules(input.configCwd ?? input.cwd, input.isProjectTrusted);
  const defaultCandidates = changed.filter((f) => !matchesGlobList(f, NON_TRIGGERS) && !isInstructionBasename(f) && !isSpecDocPath(f));
  const triggers = new Set<string>();
  const suggested = new Set<string>();
  const labels = new Set<string>();

  if (changed.length > 0) {
    if (!rules) {
      for (const file of defaultCandidates) if (matchesGlobList(file, DEFAULT_CONTRACT_ENTRIES)) triggers.add(file);
      const docsTouched = changed.some((f) => matchesGlobList(f, ORDINARY_DOCS) && !isInstructionBasename(f));
      if (triggers.size > 0 && !docsTouched) {
        if (pathStat(path.join(projectDir, "README.md"))?.isFile()) suggested.add("README.md");
        if (pathStat(path.join(projectDir, "docs"))?.isDirectory()) suggested.add("docs/");
      }
    } else {
      for (const rule of rules) {
        if (rule.requireApproval) {
          for (const touched of changed) {
            const phys = resolveSafeTargetRealpath(projectDir, touched);
            if (matchesGlobList(touched, rule.docs) || (!phys.escapesWorkspace && matchesGlobList(phys.relPath, rule.docs))) {
              sensitive.add(touched);
            }
          }
        }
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
  const specHint = buildSpecSyncHint(projectDir, changed, defaultCandidates);
  return {
    sensitiveFiles: [...sensitive].sort(),
    ...(sensitiveLinks.length > 0 ? { sensitiveLinks } : {}),
    suggestedDocs, ...(docDriftSummary ? { docDriftSummary } : {}), ...(specHint ? { specHint } : {}),
  };
}

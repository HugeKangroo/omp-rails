import { lstatSync, statSync, type Stats } from "node:fs";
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
  sensitiveFiles: string[];
  docDriftSummary?: string;
  specHint?: string;
  suggestedDocs: string[];
}

const SPEC_CANDIDATES = ["SPEC.md", "docs/SPEC.md", "spec.md", "docs/spec.md"] as const;

const DEFAULT_CONTRACT_ENTRIES = ["package.json", "skills/**", ".omp/agents/**", "**/*schema*.ts", "**/*tools*.ts", "**/*cli*.ts"];
const ORDINARY_DOCS = ["README.md", "docs/**"];
const NON_TRIGGERS = [...ORDINARY_DOCS, "test/**", "tests/**", "**/*.test.*", "**/*.spec.*"];

export function isInstructionBasename(relPath: string): boolean {
  const base = path.posix.basename(normalizeRelPath(relPath)).toLowerCase();
  return INSTRUCTION_BASENAMES.includes(base as (typeof INSTRUCTION_BASENAMES)[number]);
}

export function isSpecDocPath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath).replace(/^\/+/, "").toLowerCase();
  return norm === "spec.md" || norm === "docs/spec.md" || norm.startsWith("docs/spec/");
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

function buildSpecSyncHint(inspectDir: string, changed: readonly string[], codeChanges: readonly string[]): string | undefined {
  if (codeChanges.length === 0) return undefined;
  const specPath = findProjectSpecPath(inspectDir);
  if (specPath) {
    return changed.some(isSpecDocPath)
      ? undefined
      : `项目存在需求真源 ${specPath} 且本次未同步更新；若涉及新功能或对外行为变化，请顺口提醒用户核对是否需起草最小 diff 更新该文档。`;
  }
  return codeChanges.length >= 3
    ? "本项目尚无 SPEC.md / docs/SPEC.md；若方向已渐成型，写回后可顺口问用户是否沉淀半页需求真源（仅记目标/不做/功能验收，由用户确认落盘）。"
    : undefined;
}

export function collectGovernanceSymlinkRoots(inspectDir: string): string[] {
  const roots: string[] = [];
  for (const sub of [".omp/skills", ".omp/agents"]) {
    const abs = path.join(inspectDir, sub);
    if (!pathStat(abs)?.isSymbolicLink()) continue;
    const safe = resolveSafeTargetRealpath(inspectDir, abs);
    if (!safe.escapesWorkspace && safe.relPath && !isGovernanceSensitivePath(safe.relPath)) {
      roots.push(safe.relPath.toLowerCase().replace(/\/+$/, ""));
    }
  }
  return roots;
}

export function isPathSensitiveInDir(inspectDir: string, rel: string, symlinkRoots?: readonly string[]): boolean {
  if (isGovernanceSensitivePath(rel)) return true;
  const physical = resolveSafeTargetRealpath(inspectDir, rel);
  if (physical.escapesWorkspace || isGovernanceSensitivePath(physical.relPath)) return true;
  const roots = symlinkRoots ?? collectGovernanceSymlinkRoots(inspectDir);
  if (roots.length === 0) return false;
  const normRel = normalizeRelPath(rel).replace(/^\/+/, "").toLowerCase();
  const normPhys = normalizeRelPath(physical.relPath).replace(/^\/+/, "").toLowerCase();
  return roots.some((r) => normRel === r || normRel.startsWith(`${r}/`) || normPhys === r || normPhys.startsWith(`${r}/`));
}

export function inspectChangedGovernance(input: {
  cwd: string;
  inspectRoot?: string;
  changedFiles: readonly string[];
  isProjectTrusted: boolean;
  rules?: readonly DocSyncRule[] | null;
}): GovernanceHighlight {
  const changed = [...new Set(input.changedFiles.map(normalizeRelPath).filter(Boolean))].sort();
  const inspectDir = input.inspectRoot ?? input.cwd;
  const symlinkRoots = collectGovernanceSymlinkRoots(inspectDir);
  const sensitive = new Set<string>(changed.filter((rel) => isPathSensitiveInDir(inspectDir, rel, symlinkRoots)));

  const rules = input.rules !== undefined ? input.rules : loadProjectDocSyncRules(input.cwd, input.isProjectTrusted);
  const defaultCandidates = changed.filter((f) => !matchesGlobList(f, NON_TRIGGERS) && !isInstructionBasename(f) && !isSpecDocPath(f));
  const triggers = new Set<string>();
  const suggested = new Set<string>();
  const labels = new Set<string>();

  if (changed.length > 0) {
    if (!rules) {
      for (const file of defaultCandidates) if (matchesGlobList(file, DEFAULT_CONTRACT_ENTRIES)) triggers.add(file);
      const docsTouched = changed.some((f) => matchesGlobList(f, ORDINARY_DOCS) && !isInstructionBasename(f));
      if (triggers.size > 0 && !docsTouched) {
        if (pathStat(path.join(inspectDir, "README.md"))?.isFile()) suggested.add("README.md");
        if (pathStat(path.join(inspectDir, "docs"))?.isDirectory()) suggested.add("docs/");
      }
    } else {
      for (const rule of rules) {
        if (rule.requireApproval) {
          for (const touched of changed) {
            const phys = resolveSafeTargetRealpath(inspectDir, touched);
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
  const specHint = buildSpecSyncHint(inspectDir, changed, defaultCandidates);
  return {
    sensitiveFiles: [...sensitive].sort(), suggestedDocs,
    ...(docDriftSummary ? { docDriftSummary } : {}), ...(specHint ? { specHint } : {}),
  };
}

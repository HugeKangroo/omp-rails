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
  suggestedDocs: string[];
}

const DEFAULT_CONTRACT_ENTRIES = [
  "package.json",
  "skills/**",
  ".omp/agents/**",
  "**/*schema*.ts",
  "**/*tools*.ts",
  "**/*cli*.ts",
];
const ORDINARY_DOCS = ["README.md", "docs/**"];
const NON_TRIGGERS = [...ORDINARY_DOCS, "test/**", "tests/**", "**/*.test.*", "**/*.spec.*"];

export function isInstructionBasename(relPath: string): boolean {
  const base = path.posix.basename(normalizeRelPath(relPath)).toLowerCase();
  return INSTRUCTION_BASENAMES.includes(base as (typeof INSTRUCTION_BASENAMES)[number]);
}

export function isGovernanceSensitivePath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath).replace(/^\/+/, "").toLowerCase();
  if (!norm) return false;
  if (isInstructionBasename(norm)) return true;
  if (norm === ".omp/skills" || norm.startsWith(".omp/skills/")) return true;
  if (norm === ".omp/agents" || norm.startsWith(".omp/agents/")) return true;
  if (norm === ".omp/plugin-overrides.json") return true;
  return false;
}

function pathStat(file: string, follow = false): Stats | undefined {
  try {
    return (follow ? statSync : lstatSync)(file, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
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

export function loadProjectDocSyncRules(
  cwd: string,
  isProjectTrusted: boolean,
  onWarning?: (msg: string) => void,
): DocSyncRule[] | undefined {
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
    rules = raw.map((item) => parseRule(item, cwd)).filter((r): r is DocSyncRule => r !== null);
  }
  return rules;
}

export function inspectChangedGovernance(input: {
  cwd: string;
  changedFiles: readonly string[];
  isProjectTrusted: boolean;
  rules?: readonly DocSyncRule[] | null;
}): GovernanceHighlight {
  const changed = [...new Set(input.changedFiles.map(normalizeRelPath).filter(Boolean))].sort();
  const sensitive = new Set<string>();
  for (const rel of changed) {
    if (isGovernanceSensitivePath(rel)) {
      sensitive.add(rel);
      continue;
    }
    const physical = resolveSafeTargetRealpath(input.cwd, rel);
    if (physical.escapesWorkspace || isGovernanceSensitivePath(physical.relPath)) {
      sensitive.add(rel);
    }
  }

  const rules = input.rules !== undefined
    ? input.rules
    : loadProjectDocSyncRules(input.cwd, input.isProjectTrusted);
  const candidates = changed.filter((f) => !matchesGlobList(f, NON_TRIGGERS) && !isInstructionBasename(f));
  const triggers = new Set<string>();
  const suggested = new Set<string>();

  if (candidates.length > 0) {
    if (!rules) {
      for (const file of candidates) {
        if (matchesGlobList(file, DEFAULT_CONTRACT_ENTRIES)) triggers.add(file);
      }
      const docsTouched = changed.some((f) => matchesGlobList(f, ORDINARY_DOCS) && !isInstructionBasename(f));
      if (triggers.size > 0 && !docsTouched) {
        if (pathStat(path.join(input.cwd, "README.md"))?.isFile()) suggested.add("README.md");
        if (pathStat(path.join(input.cwd, "docs"))?.isDirectory()) suggested.add("docs/");
      }
    } else {
      for (const rule of rules) {
        const hits = candidates.filter((f) => matchesGlobList(f, rule.when));
        if (!hits.length || changed.some((f) => matchesGlobList(f, rule.docs))) continue;
        for (const h of hits) triggers.add(h);
        for (const d of rule.docs) suggested.add(d);
      }
    }
  }

  const suggestedDocs = [...suggested].sort();
  const triggerList = [...triggers].sort();
  const docDriftSummary = suggestedDocs.length > 0
    ? `本次修改了 ${triggerList.slice(0, 3).join(", ")}，建议顺便检查文档：${suggestedDocs.join(", ")}`
    : undefined;

  return {
    sensitiveFiles: [...sensitive].sort(),
    suggestedDocs,
    ...(docDriftSummary ? { docDriftSummary } : {}),
  };
}

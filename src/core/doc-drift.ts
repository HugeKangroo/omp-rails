import { lstatSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import { classifyDocumentTargets, docPatternAlternatives, isInstructionBasename } from "./doc-approval.ts";
import { matchesGlobList, normalizeRelPath, resolveSafeTargetRealpath } from "./fs.ts";
import { staticPrefixOfGlob, validateScopePattern } from "./scope.ts";
import { collectProjectOverrideFiles, PLUGIN_NAME, readJsonRecord } from "./settings.ts";

export interface DocSyncRule {
  when: readonly string[];
  docs: readonly string[];
  label?: string;
  requireApproval?: boolean;
}
export interface DocDriftSummary {
  triggers: string[];
  suggestedDocs: string[];
  approvalRequiredDocs: string[];
  summary: string;
}

const contractEntries = ["package.json", "roles/**", "skills/**", "**/*schema*.ts", "**/*command*.ts", "**/*cli*.ts", "bin/**"];
const ordinaryDocs = ["README.md", "docs/**"];
const nonTriggers = [...ordinaryDocs, "test/**", "tests/**", "**/*.test.*", "**/*.spec.*"];

function relativePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = normalizeRelPath(raw);
  if (validateScopePattern(value) || path.win32.parse(value).root || /[\x00-\x1f]/.test(value)) return null;
  const normalized = path.posix.normalize(value);
  return normalized === "." || normalized === "./" ? null : normalized;
}

function rulePaths(raw: unknown, cwd: string): string[] | null {
  if (!Array.isArray(raw) || !raw.length) return null;
  const result = new Set<string>();
  for (const item of raw) {
    const pattern = typeof item === "string" ? relativePath(item.trim()) : null;
    if (!pattern || /(?:^|[/{,])\.\.(?=$|[/},])|[{,](?:\/|[a-z]:\/)/i.test(pattern)) return null;
    for (const branch of docPatternAlternatives(pattern) ?? [pattern]) {
      if (!relativePath(branch)) return null;
      const prefix = staticPrefixOfGlob(branch);
      if (prefix && resolveSafeTargetRealpath(cwd, prefix).escapesWorkspace) return null;
    }
    result.add(pattern);
  }
  return [...result];
}

function parseRule(raw: unknown, cwd: string): DocSyncRule | null {
  if (!raw || typeof raw !== "object") return null;
  const rule = raw as Record<string, unknown>;
  const when = rulePaths(rule.when, cwd), docs = rulePaths(rule.docs, cwd);
  if (!when || !docs || (rule.label !== undefined && typeof rule.label !== "string")
      || (rule.requireApproval !== undefined && typeof rule.requireApproval !== "boolean")) return null;
  return { when, docs, ...(rule.label ? { label: rule.label.trim().replace(/\s+/g, " ") } : {}),
    ...(rule.requireApproval !== undefined ? { requireApproval: rule.requireApproval } : {}) };
}

function pathStat(file: string, follow = false): Stats | undefined {
  try { return (follow ? statSync : lstatSync)(file, { throwIfNoEntry: false }); } catch { return undefined; }
}

export function loadProjectDocSyncRules(cwd: string, isProjectTrusted: boolean, onWarning?: (message: string) => void): DocSyncRule[] | undefined {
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
    if (!Array.isArray(raw)) { onWarning?.(`Ignored docSyncRules in ${file}: expected an array.`); continue; }
    const valid: DocSyncRule[] = [];
    for (const [i, item] of raw.entries()) {
      const rule = parseRule(item, cwd);
      if (rule) valid.push(rule);
      else onWarning?.(`Ignored invalid docSyncRules[${i}] in ${file}.`);
    }
    if (valid.length || !raw.length) rules = valid;
  }
  return rules;
}

export function detectDocDrift(input: {
  cwd: string; changedFiles: readonly string[]; isProjectTrusted?: boolean; rules?: readonly DocSyncRule[] | null;
  verifyChangedFile?: (path: string) => boolean;
  defaultDocs?: () => readonly string[];
}): DocDriftSummary | null {
  const changed = [...new Set(input.changedFiles.map(relativePath).filter((p): p is string => p !== null))];
  const candidates = changed.filter(file => !matchesGlobList(file, nonTriggers) && !isInstructionBasename(file));
  if (!candidates.length) return null;
  const rules = input.rules !== undefined
    ? input.rules?.map(rule => parseRule(rule, input.cwd)).filter((r): r is DocSyncRule => r !== null)
    : loadProjectDocSyncRules(input.cwd, input.isProjectTrusted === true);
  const triggers = new Set<string>(), labels = new Set<string>();
  let suggestedDocs: string[] = [], approvalRequiredDocs: string[] = [];
  const verified = (file: string) => input.verifyChangedFile?.(file) ?? true;
  if (rules === undefined) {
    for (const file of candidates) if (matchesGlobList(file, contractEntries) && verified(file)) triggers.add(file);
    if (!triggers.size || changed.some(file => matchesGlobList(file, ordinaryDocs) && !isInstructionBasename(file) && verified(file))) return null;
    if (input.defaultDocs) suggestedDocs = [...input.defaultDocs()];
    else {
      if (pathStat(path.join(input.cwd, "README.md"))?.isFile()) suggestedDocs.push("README.md");
      if (pathStat(path.join(input.cwd, "docs"))?.isDirectory()) suggestedDocs.push("docs/");
    }
  } else {
    const declarations = new Map<string, boolean>();
    for (const rule of rules) {
      const hits = candidates.filter(file => matchesGlobList(file, rule.when) && verified(file));
      if (!hits.length || changed.some(file => matchesGlobList(file, rule.docs) && verified(file))) continue;
      for (const hit of hits) triggers.add(hit);
      for (const doc of rule.docs) declarations.set(doc, declarations.get(doc) === true || rule.requireApproval === true);
      if (rule.label) labels.add(rule.label);
    }
    ({ suggestedDocs, approvalRequiredDocs } = classifyDocumentTargets(input.cwd, declarations));
  }
  if (!suggestedDocs.length && !approvalRequiredDocs.length) return null;
  const sortedTriggers = [...triggers].sort();
  const brief = (items: string[]) => items.slice(0, 3).join(", ") + (items.length > 3 ? ` (+${items.length - 3})` : "");
  const actions = [];
  if (suggestedDocs.length) actions.push(`review ${brief(suggestedDocs)}`);
  if (approvalRequiredDocs.length) actions.push(`propose changes to ${brief(approvalRequiredDocs)} for user approval`);
  const label = labels.size ? ` (${brief([...labels].sort())})` : "";
  return { triggers: sortedTriggers, suggestedDocs, approvalRequiredDocs, summary: `After changes to ${brief(sortedTriggers)}${label}, ${actions.join(" and ")}.` };
}

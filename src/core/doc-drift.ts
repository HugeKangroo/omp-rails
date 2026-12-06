import { lstatSync, statSync, type Stats } from "node:fs";
import path from "node:path";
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
const instructions = ["AGENTS.md", "CLAUDE.md"];
const nonTriggers = [...ordinaryDocs, ...instructions.map(name => `**/${name}`), "test/**", "tests/**", "**/*.test.*", "**/*.spec.*"];

function relativePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = normalizeRelPath(raw.trim());
  if (validateScopePattern(value) || path.win32.parse(value).root || /[\x00-\x1f]/.test(value)) return null;
  const normalized = path.posix.normalize(value);
  return normalized === "." || normalized === "./" ? null : normalized;
}

function rulePaths(raw: unknown, cwd: string): string[] | null {
  if (!Array.isArray(raw) || !raw.length) return null;
  const result = new Set<string>();
  for (const item of raw) {
    const pattern = relativePath(item);
    if (!pattern || /(?:^|[/{,])\.\.(?=$|[/},])|[{,](?:\/|[a-z]:\/)/i.test(pattern)) return null;
    const prefix = staticPrefixOfGlob(pattern);
    if (prefix && resolveSafeTargetRealpath(cwd, prefix).escapesWorkspace) return null;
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

export function loadProjectDocSyncRules(cwd: string, isProjectTrusted: boolean, onWarning?: (message: string) => void): DocSyncRule[] {
  if (!isProjectTrusted) return [];
  let rules: DocSyncRule[] = [];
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

function needsApproval(cwd: string, target: string): boolean {
  const name = path.posix.basename(target.endsWith("/") ? target + "**" : target);
  // A target spanning an instruction basename cannot be offered as an ordinary write scope.
  if (instructions.some(file => matchesGlobList(file, [target, name]))) return true;
  const parent = path.posix.dirname(target);
  if (parent.split("{").length > parent.split("}").length) return true; // A brace alternative spans the last slash.
  return instructions.includes(path.posix.basename(resolveSafeTargetRealpath(cwd, target).relPath));
}

export function detectDocDrift(input: {
  cwd: string; changedFiles: readonly string[]; isProjectTrusted?: boolean; rules?: readonly DocSyncRule[];
}): DocDriftSummary | null {
  const changed = [...new Set(input.changedFiles.map(relativePath).filter((p): p is string => p !== null))];
  const candidates = changed.filter(file => !matchesGlobList(file, nonTriggers));
  if (!candidates.length) return null;
  const rules = input.rules
    ? input.rules.map(rule => parseRule(rule, input.cwd)).filter((r): r is DocSyncRule => r !== null)
    : loadProjectDocSyncRules(input.cwd, input.isProjectTrusted === true);
  const triggers = new Set<string>(), suggested = new Set<string>(), approval = new Set<string>(), labels = new Set<string>();
  if (!rules.length) {
    if (changed.some(file => matchesGlobList(file, ordinaryDocs) && !instructions.includes(path.posix.basename(file)))) return null;
    for (const file of candidates) if (matchesGlobList(file, contractEntries)) triggers.add(file);
    if (!triggers.size) return null;
    if (pathStat(path.join(input.cwd, "README.md"))?.isFile()) suggested.add("README.md");
    if (pathStat(path.join(input.cwd, "docs"))?.isDirectory()) suggested.add("docs/");
  } else {
    for (const rule of rules) {
      if (changed.some(file => matchesGlobList(file, rule.docs))) continue;
      const hits = candidates.filter(file => matchesGlobList(file, rule.when));
      if (!hits.length) continue;
      for (const hit of hits) triggers.add(hit);
      for (const doc of rule.docs) (rule.requireApproval || needsApproval(input.cwd, doc) ? approval : suggested).add(doc);
      if (rule.label) labels.add(rule.label);
    }
  }
  for (const doc of approval) suggested.delete(doc);
  if (!suggested.size && !approval.size) return null;
  const suggestedDocs = [...suggested].sort(), approvalRequiredDocs = [...approval].sort();
  const sortedTriggers = [...triggers].sort();
  const brief = (items: string[]) => items.slice(0, 3).join(", ") + (items.length > 3 ? ` (+${items.length - 3})` : "");
  const actions = [];
  if (suggestedDocs.length) actions.push(`review ${brief(suggestedDocs)}`);
  if (approvalRequiredDocs.length) actions.push(`propose changes to ${brief(approvalRequiredDocs)} for user approval`);
  const label = labels.size ? ` (${brief([...labels].sort())})` : "";
  return { triggers: sortedTriggers, suggestedDocs, approvalRequiredDocs, summary: `After changes to ${brief(sortedTriggers)}${label}, ${actions.join(" and ")}.` };
}

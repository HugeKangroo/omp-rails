import { existsSync, lstatSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import path from "node:path";
import { normalizeRelPath, resolveSafeTargetRealpath } from "./paths.ts";

export type KnowledgeAuditSeverity = "error" | "warn" | "info";
export type KnowledgeAuditCode =
  | "missing_agents_md" | "agents_md_bloated" | "broken_doc_link" | "root_doc_sprawl" | "doc_oversized"
  | "skill_missing_frontmatter" | "skill_oversized" | "duplicate_skill_overlap"
  | "agent_missing_frontmatter" | "agent_oversized" | "duplicate_agent_overlap";

export interface KnowledgeAuditFinding { severity: KnowledgeAuditSeverity; code: KnowledgeAuditCode; path: string; message: string; suggestion?: string }
export interface ExternalSkillSummary { name: string; description: string; source?: string }
export interface KnowledgeAuditOptions { maxAgentsLines?: number; maxAgentsChars?: number; maxSpecLines?: number; maxEntryDocLines?: number; maxDocLines?: number; maxSkillLines?: number; maxAgentDefLines?: number; maxRootExtraDocs?: number; compareSkills?: readonly ExternalSkillSummary[] }
export interface KnowledgeAuditReport { cwd: string; checkedDocs: number; checkedSkills: number; checkedAgents: number; findings: KnowledgeAuditFinding[] }

const STANDARD_ROOT_DOCS = new Set([
  "readme.md", "agents.md", "claude.md", "spec.md", "changelog.md", "changes.md",
  "history.md", "license.md", "contributing.md", "code_of_conduct.md",
  "security.md", "todo.md",
]);
const ENGINEERING_MARKERS = new Set([
  ".git", "agents.md", "claude.md", "spec.md", "docs", "package.json", "pyproject.toml",
  "requirements.txt", "cargo.toml", "go.mod", "makefile", "cmakelists.txt", "pom.xml",
  "build.gradle", "composer.json", "gemfile",
]);
const SKIP_DOC_DIRS = new Set(["archive", "adr", "adrs", "evidence", "node_modules", ".git", ".omp-rails", "dist", "build"]);
const STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "into", "that", "this", "when", "use", "using",
  "used", "your", "our", "all", "any", "not", "can", "will", "should", "must", "only",
  "skill", "skills", "project", "guide", "workflow", "tool", "tools", "file", "files",
]);
const MAX_DOC_BYTES = 256 * 1024, MAX_DOCS_SCAN = 60, MAX_SKILLS_SCAN = 50, MAX_LINK_FINDINGS = 40;

function readFileCapped(filePath: string, maxBytes = MAX_DOC_BYTES): { text?: string; byteSize: number } | null {
  try {
    const st = statSync(filePath);
    return !st.isFile() ? null : (st.size > maxBytes ? { byteSize: st.size } : { text: readFileSync(filePath, "utf8"), byteSize: st.size });
  } catch { return null; }
}

const isArchivedSnapshotDoc = (lower: string): boolean =>
  !lower.startsWith("docs/spec/")
  && (/(?:^|\/)(?:archive|adr|adrs|changelog|history)(?:\/|\.md$)/.test(lower) || /(?:^|[-_/])\d{4}-\d{2}-\d{2}(?:[-_.]|\.md$)/.test(lower));

const stripMarkdownCode = (md: string): string => md.replace(/```[\s\S]*?```/g, "").replace(/~~~[\s\S]*?~~~/g, "").replace(/`[^`\n]+`/g, "code");
const tryDecodeUriComponent = (raw: string): string => { try { return decodeURIComponent(raw); } catch { return raw; } };

function extractRelativeTargets(md: string): Map<string, string> {
  const targets = new Map<string, string>();
  for (const m of stripMarkdownCode(md).matchAll(/(?<!!)\[[^\]]+\]\((<[^>]+>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+["'][^)]*["'])?\)/g)) {
    const raw = m[1]!.replace(/^<|>$/g, "");
    if (!raw || raw.startsWith("#") || /^(?:https?:|mailto:|data:|file:|tel:|javascript:)/i.test(raw) || /[<>{}]/.test(raw)) continue;
    const clean = tryDecodeUriComponent(raw.split("#")[0]!.split("?")[0]!);
    if (clean && !targets.has(clean)) targets.set(clean, raw);
  }
  return targets;
}

function auditEntries(dir: string): Dirent[] {
  try { return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
  catch { return []; }
}

function collectMarkdownFiles(cwd: string) {
  const all = new Set<string>(), rootSeeds: string[] = [];
  const addIfNew = (abs: string, skipArchived: boolean, queue?: string[]): void => {
    if (all.size >= MAX_DOCS_SCAN) return;
    const safe = resolveSafeTargetRealpath(cwd, abs);
    if (safe.escapesWorkspace || !safe.relPath || all.has(safe.relPath)) return;
    if (skipArchived && isArchivedSnapshotDoc(safe.relPath.toLowerCase())) return;
    all.add(safe.relPath);
    queue?.push(safe.relPath);
  };
  for (const rootName of ["AGENTS.md", "CLAUDE.md", "SPEC.md", "spec.md", "README.md"]) {
    const abs = path.join(cwd, rootName);
    if (existsSync(abs)) addIfNew(abs, false, rootSeeds);
  }
  const docsDir = path.join(cwd, "docs");
  if (existsSync(docsDir) && !resolveSafeTargetRealpath(cwd, docsDir).escapesWorkspace) {
    const walk = (dir: string, depth: number): void => {
      if (depth > 2 || all.size >= MAX_DOCS_SCAN) return;
      const subdirs: string[] = [];
      for (const e of auditEntries(dir)) {
        if (e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        if (e.isFile() && e.name.toLowerCase().endsWith(".md")) addIfNew(full, true);
        else if (e.isDirectory() && !SKIP_DOC_DIRS.has(e.name.toLowerCase())) subdirs.push(full);
      }
      for (const sub of subdirs) walk(sub, depth + 1);
    };
    walk(docsDir, 0);
  }
  const living = new Set(all);
  const enqueueLinked = (sources: readonly string[]): string[] => {
    const added: string[] = [];
    for (const relSrc of sources) {
      const text = readFileCapped(path.join(cwd, relSrc))?.text;
      if (text === undefined) continue;
      const srcDir = path.dirname(path.join(cwd, relSrc));
      for (const clean of extractRelativeTargets(text).keys()) {
        if (!clean.toLowerCase().endsWith(".md")) continue;
        const abs = path.resolve(srcDir, clean);
        if (existsSync(abs)) addIfNew(abs, true, added);
      }
    }
    return added;
  };
  enqueueLinked(enqueueLinked(rootSeeds));
  return { living, all };
}

function parseSkillFrontmatter(text: string): { name: string; description: string } | null {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return null;
  try {
    const entries = Object.entries(Bun.YAML.parse(match[1]!) ?? {});
    const { name, description } = Object.fromEntries(entries.map(([key, value]) => [key.toLowerCase(), value]));
    if (typeof name !== "string" || typeof description !== "string") return null;
    return name.trim() && description.trim() ? { name, description } : null;
  } catch { return null; }
}

function tokenizeSkill(name: string, description: string): Set<string> {
  const raw = `${name} ${description}`.toLowerCase(), tokens = new Set<string>();
  for (const m of raw.matchAll(/[a-z0-9]{3,}/g)) if (!STOPWORDS.has(m[0]!)) tokens.add(m[0]!);
  for (const seq of raw.match(/[\u4e00-\u9fff]{2,}/g) ?? []) for (let i = 0; i < seq.length - 1; i += 1) tokens.add(seq.slice(i, i + 2));
  return tokens;
}

type PushFindingFn = (severity: KnowledgeAuditSeverity, code: KnowledgeAuditCode, relPath: string, message: string, suggestion?: string) => void;

function checkDefOverlap(a: { name: string; tokens: Set<string> }, b: { name: string; tokens: Set<string> }): string | null {
  if (a.name.toLowerCase() === b.name.toLowerCase()) return "duplicate name";
  let shared = 0;
  for (const token of a.tokens) if (b.tokens.has(token)) shared++;
  if (shared < 3) return null;
  const score = shared / (a.tokens.size + b.tokens.size - shared);
  return score >= 0.55 ? `${Math.round(score * 100)}% token overlap` : null;
}

const DEFINITIONS = {
  skill: {
    missing: "Add concise name and trigger-focused description, or replace with a deterministic script/doc.",
    oversized: "Extract repeatable logic into scripts/ and bulky details into REFERENCE.md.",
    overlap: "Merge overlapping skills or replace deterministic steps with a single script.",
    file: (e: Dirent) => e.isDirectory() ? path.join(e.name, "SKILL.md") : null,
  },
  agent: {
    missing: "Add concise name and description in frontmatter.",
    oversized: "Keep custom agent definitions focused on stance and key boundaries.",
    overlap: "Merge overlapping project agents or use ad-hoc step instructions for one-off tasks.",
    file: (e: Dirent) => e.isFile() && e.name.toLowerCase().endsWith(".md") ? e.name : null,
  },
};

function auditProjectDefinitions(
  cwd: string, kind: keyof typeof DEFINITIONS, maxLines: number, push: PushFindingFn,
  compareExternal?: readonly ExternalSkillSummary[], onFile?: (rel: string, filePath: string, text: string) => void,
): number {
  const rootDir = path.join(cwd, ".omp", `${kind}s`), label = `Project ${kind}`, spec = DEFINITIONS[kind];
  const parsed: Array<{ relPath: string; name: string; tokens: Set<string> }> = [];
  let scanned = 0;
  for (const e of auditEntries(rootDir)) {
    if (scanned >= MAX_SKILLS_SCAN) break;
    const child = spec.file(e);
    if (!child) continue;
    const file = path.join(rootDir, child);
    try { if (lstatSync(file).isSymbolicLink()) continue; } catch { continue; }
    const rel = normalizeRelPath(path.relative(cwd, file)), text = readFileCapped(file)?.text;
    if (text === undefined) continue;
    scanned += 1;
    onFile?.(rel, file, text);
    const fm = parseSkillFrontmatter(text);
    if (!fm) push("warn", `${kind}_missing_frontmatter`, rel, `${label} ${rel} is missing valid YAML frontmatter (name + description).`, spec.missing);
    else parsed.push({ relPath: rel, name: fm.name, tokens: tokenizeSkill(fm.name, fm.description) });
    const lines = text.split(/\r?\n/).length;
    if (lines > maxLines) push("warn", `${kind}_oversized`, rel, `${label} ${rel} has ${lines} lines (limit ${maxLines}).`, spec.oversized);
  }
  for (let i = 0; i < parsed.length; i += 1) {
    for (let j = i + 1; j < parsed.length; j += 1) {
      const hit = checkDefOverlap(parsed[i]!, parsed[j]!);
      if (hit) push("warn", `duplicate_${kind}_overlap`, parsed[j]!.relPath, `${label} "${parsed[j]!.name}" overlaps heavily with "${parsed[i]!.name}" (${hit}).`, spec.overlap);
    }
  }
  const external = compareExternal?.map(s => ({ ...s, tokens: tokenizeSkill(s.name, s.description) })) ?? [];
  for (const proj of parsed) {
    for (const ext of external) {
      const hit = checkDefOverlap(proj, ext);
      if (!hit) continue;
      push("warn", `duplicate_${kind}_overlap`, proj.relPath, `${label} "${proj.name}" overlaps with ${ext.source ?? "external"} skill "${ext.name}" (${hit}).`,
        "Consolidate or remove duplicate global/project skill to prevent ambiguous triggering.");
      break;
    }
  }
  return scanned;
}

function checkLivingDocSize(relDoc: string, doc: { text?: string; byteSize: number }, limits: { spec: number; entry: number; doc: number }, push: PushFindingFn): void {
  const lower = relDoc.toLowerCase();
  if (lower === "agents.md" || lower === "claude.md") return;
  const isSpecRoot = lower === "spec.md" || lower === "docs/spec.md";
  const isEntryOrSubspec = lower === "readme.md" || lower.startsWith("docs/spec/");
  const limit = isSpecRoot ? limits.spec : (isEntryOrSubspec ? limits.entry : (isArchivedSnapshotDoc(lower) ? 0 : limits.doc));
  if (!limit) return;
  const hint = isSpecRoot
    ? "Keep top-level SPEC as a lean goals/invariants index and split module details into docs/spec/<domain>.md."
    : "Use 2-layer progressive docs (lean Layer-1 index + focused Layer-2 topic docs, max 2 layers, current truth only).";
  if (doc.text === undefined) {
    push("warn", "doc_oversized", relDoc, `${relDoc} is ${Math.round(doc.byteSize / 1024)} KB (exceeds ${Math.round(MAX_DOC_BYTES / 1024)} KB cap; lean 2-layer budget ${limit} lines).`, hint);
    return;
  }
  const lines = doc.text.split(/\r?\n/).length;
  if (lines > limit) push("warn", "doc_oversized", relDoc, `${relDoc} has ${lines} lines (lean 2-layer budget ${limit}).`, hint);
}

function auditMarkdownLinksInText(cwd: string, relDoc: string, text: string, push: PushFindingFn, counter: { count: number }): void {
  const docDir = path.dirname(path.join(cwd, relDoc));
  for (const [cleanTarget, raw] of extractRelativeTargets(text)) {
    if (counter.count >= MAX_LINK_FINDINGS) break;
    const absTarget = path.resolve(docDir, cleanTarget);
    if (resolveSafeTargetRealpath(cwd, absTarget).escapesWorkspace || !existsSync(absTarget)) {
      counter.count += 1;
      push("error", "broken_doc_link", relDoc, `Broken or out-of-workspace link "${raw}" in ${relDoc}.`, "Update or remove the stale reference so agents do not chase missing paths.");
    }
  }
}

function auditMarkdownDocs(cwd: string, docFiles: ReturnType<typeof collectMarkdownFiles>, limits: { spec: number; entry: number; doc: number }, push: PushFindingFn, linkCounter: { count: number }): void {
  for (const relDoc of docFiles.all) {
    const doc = readFileCapped(path.join(cwd, relDoc));
    if (!doc) continue;
    if (docFiles.living.has(relDoc)) checkLivingDocSize(relDoc, doc, limits, push);
    if (doc.text !== undefined) auditMarkdownLinksInText(cwd, relDoc, doc.text, push, linkCounter);
  }
}

export function auditProjectKnowledge(cwd: string, options: KnowledgeAuditOptions = {}): KnowledgeAuditReport {
  const maxAgentsLines = options.maxAgentsLines ?? 180, maxAgentsChars = options.maxAgentsChars ?? 14_000;
  const maxSkillLines = options.maxSkillLines ?? 350, maxAgentDefLines = options.maxAgentDefLines ?? 250;
  const maxRootExtraDocs = options.maxRootExtraDocs ?? 4;
  const findings: KnowledgeAuditFinding[] = [];
  const push: PushFindingFn = (severity, code, relPath, message, suggestion) => { findings.push({ severity, code, path: relPath, message, ...(suggestion ? { suggestion } : {}) }); };

  let hasInstructions = false;
  for (const label of ["AGENTS.md", "CLAUDE.md"]) {
    const text = readFileCapped(path.join(cwd, label), 1024 * 1024)?.text;
    if (text === undefined) continue;
    hasInstructions = true;
    const lineCount = text.split(/\r?\n/).length, charCount = text.length;
    if (lineCount > maxAgentsLines || charCount > maxAgentsChars) {
      push("warn", "agents_md_bloated", label, `${label} is ${lineCount} lines (${charCount} chars), exceeding lean budget (${maxAgentsLines} lines / ${maxAgentsChars} chars).`, "Trim prose that fails the No-Op Test and move details into single-source docs/ or scripts/.");
    }
  }
  if (!hasInstructions) {
    push("info", "missing_agents_md", "AGENTS.md", "No root AGENTS.md found.", "Align project structure and propose a lean AGENTS.md routing map for user approval.");
  }

  const rootEntries = auditEntries(cwd);
  const isEngineeringWorkspace = rootEntries.some((e) => ENGINEERING_MARKERS.has(e.name.toLowerCase()));
  const extraRootDocs = rootEntries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".md") && !STANDARD_ROOT_DOCS.has(e.name.toLowerCase())).map((e) => e.name).sort();
  if (isEngineeringWorkspace && extraRootDocs.length >= maxRootExtraDocs) {
    push("warn", "root_doc_sprawl", ".", `${extraRootDocs.length} ad-hoc markdown files at workspace root (${extraRootDocs.slice(0, 6).join(", ")}${extraRootDocs.length > 6 ? ", …" : ""}).`, "Consolidate durable documentation into single-source files under docs/ and delete one-off notes.");
  }

  const docLimits = { spec: options.maxSpecLines ?? 300, entry: options.maxEntryDocLines ?? 400, doc: options.maxDocLines ?? 500 };
  const docFiles = collectMarkdownFiles(cwd);
  const linkCounter = { count: 0 };
  auditMarkdownDocs(cwd, docFiles, docLimits, push, linkCounter);
  const checkedSkills = auditProjectDefinitions(cwd, "skill", maxSkillLines, push, options.compareSkills, (rel, file, text) => {
    if (docFiles.all.has(rel) || docFiles.all.has(resolveSafeTargetRealpath(cwd, file).relPath)) return;
    auditMarkdownLinksInText(cwd, rel, text, push, linkCounter);
  });
  const checkedAgents = auditProjectDefinitions(cwd, "agent", maxAgentDefLines, push);
  return { cwd: path.resolve(cwd), checkedDocs: docFiles.all.size, checkedSkills, checkedAgents, findings };
}

export function formatKnowledgeAuditReport(report: KnowledgeAuditReport): string {
  const errs = report.findings.filter((f) => f.severity === "error").length;
  const warns = report.findings.filter((f) => f.severity === "warn").length;
  const infos = report.findings.filter((f) => f.severity === "info").length;
  const lines = [
    `项目知识库只读体检 (${report.cwd})`,
    `• 扫描范围: 文档 ${report.checkedDocs} 份 · 项目 Skill ${report.checkedSkills} 个 · 自定义 Agent ${report.checkedAgents} 个 · 错误 ${errs} · 警告 ${warns} · 提示 ${infos}`,
  ];
  if (report.findings.length === 0) return [...lines, "✓ 未发现文档膨胀、死链、根目录文档散落或重复 Skill/Agent 堆积。"].join("\n");
  const icon = (s: KnowledgeAuditSeverity) => (s === "error" ? "✕" : s === "warn" ? "⚠" : "ℹ");
  for (const f of report.findings.slice(0, 20)) lines.push(`  ${icon(f.severity)} [${f.code}] ${f.path}: ${f.message}${f.suggestion ? ` → ${f.suggestion}` : ""}`);
  if (report.findings.length > 20) lines.push(`  … 其余 ${report.findings.length - 20} 条发现已省略`);
  lines.push("提示: 可按需发起带真人确认的最小 diff 文档治理（优先脚本与单一真源文档，不自动生成 Skill 或 Agent）。");
  return lines.join("\n");
}

const knowledgeAuditCache = new Map<string, { atMs: number; report: KnowledgeAuditReport }>();

export function auditProjectKnowledgeCached(cwd: string, ttlMs = 30_000): KnowledgeAuditReport {
  const key = path.resolve(cwd), now = Date.now(), hit = knowledgeAuditCache.get(key);
  if (hit && now - hit.atMs < ttlMs) return hit.report;
  const report = auditProjectKnowledge(key);
  if (knowledgeAuditCache.size >= 32) knowledgeAuditCache.clear();
  knowledgeAuditCache.set(key, { atMs: now, report });
  return report;
}

export function invalidateKnowledgeAuditCache(cwd?: string): void {
  if (!cwd) knowledgeAuditCache.clear(); else knowledgeAuditCache.delete(path.resolve(cwd));
}

export function summarizeKnowledgeMaintenanceHint(report: KnowledgeAuditReport, opts: { includeMissingAgents?: boolean } = {}): string | null {
  const actionable = report.findings.filter((f) => f.severity === "error" || f.severity === "warn" || (opts.includeMissingAgents === true && f.code === "missing_agents_md" && report.checkedDocs >= 2));
  if (actionable.length === 0) return null;
  const counts = new Map<KnowledgeAuditCode, number>();
  for (const f of actionable) counts.set(f.code, (counts.get(f.code) ?? 0) + 1);
  const sample = actionable[0]!;
  return `${[...counts.entries()].map(([code, n]) => `${code}(${n})`).join(", ")} [e.g. ${`${sample.path}: ${sample.message}`.slice(0, 140)}]`;
}

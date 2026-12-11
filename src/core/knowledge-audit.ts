import { existsSync, lstatSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import path from "node:path";
import { normalizeRelPath, resolveSafeTargetRealpath } from "./paths.ts";

export type KnowledgeAuditSeverity = "error" | "warn" | "info";
export type KnowledgeAuditCode =
  | "missing_agents_md" | "agents_md_bloated" | "broken_doc_link" | "root_doc_sprawl"
  | "skill_missing_frontmatter" | "skill_oversized" | "duplicate_skill_overlap"
  | "agent_missing_frontmatter" | "agent_oversized" | "duplicate_agent_overlap";

export interface KnowledgeAuditFinding { severity: KnowledgeAuditSeverity; code: KnowledgeAuditCode; path: string; message: string; suggestion?: string }
export interface ExternalSkillSummary { name: string; description: string; source?: string }
export interface KnowledgeAuditOptions { maxAgentsLines?: number; maxAgentsChars?: number; maxSkillLines?: number; maxAgentDefLines?: number; maxRootExtraDocs?: number; compareSkills?: readonly ExternalSkillSummary[] }
export interface KnowledgeAuditReport { cwd: string; checkedDocs: number; checkedSkills: number; checkedAgents: number; findings: KnowledgeAuditFinding[] }

const STANDARD_ROOT_DOCS = new Set([
  "readme.md", "agents.md", "claude.md", "changelog.md", "changes.md",
  "history.md", "license.md", "contributing.md", "code_of_conduct.md",
  "security.md", "todo.md",
]);
const SKIP_DOC_DIRS = new Set(["evidence", "node_modules", ".git", ".omp-rails", "dist", "build"]);
const STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "into", "that", "this", "when", "use", "using",
  "used", "your", "our", "all", "any", "not", "can", "will", "should", "must", "only",
  "skill", "skills", "project", "guide", "workflow", "tool", "tools", "file", "files",
]);
const MAX_DOC_BYTES = 256 * 1024;
const MAX_DOCS_SCAN = 60;
const MAX_SKILLS_SCAN = 50;
const MAX_LINK_FINDINGS = 40;

function safeReadUtf8(filePath: string, maxBytes = MAX_DOC_BYTES): { text: string; byteSize: number } | null {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return { text: readFileSync(filePath, "utf8"), byteSize: st.size };
  } catch {
    return null;
  }
}

function stripMarkdownCode(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, "")
    .replace(/~~~[\s\S]*?~~~/g, "")
    .replace(/`[^`\n]+`/g, "code");
}

function collectMarkdownFiles(cwd: string): string[] {
  const out: string[] = [];
  const seenPhys = new Set<string>();
  for (const rootName of ["AGENTS.md", "CLAUDE.md", "README.md"]) {
    const abs = path.join(cwd, rootName);
    if (!existsSync(abs)) continue;
    const safe = resolveSafeTargetRealpath(cwd, abs);
    if (safe.escapesWorkspace || seenPhys.has(safe.relPath)) continue;
    seenPhys.add(safe.relPath);
    out.push(rootName);
  }
  const docsDir = path.join(cwd, "docs");
  if (!existsSync(docsDir) || resolveSafeTargetRealpath(cwd, docsDir).escapesWorkspace) return out;
  const walk = (dir: string, depth: number): void => {
    if (depth > 2 || out.length >= MAX_DOCS_SCAN) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= MAX_DOCS_SCAN) break;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (!SKIP_DOC_DIRS.has(e.name.toLowerCase())) walk(full, depth + 1);
      } else if (e.isFile() && e.name.toLowerCase().endsWith(".md")) {
        out.push(normalizeRelPath(path.relative(cwd, full)));
      }
    }
  };
  walk(docsDir, 0);
  return [...new Set(out)];
}

function parseSkillFrontmatter(text: string): { name: string; description: string } | null {
  const cleaned = text.replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(cleaned);
  if (!match) return null;
  let name = "";
  let description = "";
  const lines = match[1]!.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(rawLine.trim());
    if (!kv || /^\s/.test(rawLine)) continue;
    const key = kv[1]!.toLowerCase();
    const rawVal = kv[2]!.trim();
    const isBlockScalar = /^[|>][0-9]*[-+]?(?:\s+#.*)?$/.test(rawVal) || rawVal === "";
    if (key === "description" && isBlockScalar) {
      const parts: string[] = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]!) || lines[i + 1]!.trim() === "")) {
        i += 1;
        const t = lines[i]!.trim();
        if (t) parts.push(t);
      }
      description = parts.join(" ");
      continue;
    }
    const stripped = /^["']/.test(rawVal) ? rawVal.replace(/^["'](.*)["'](?:\s+#.*)?$/, "$1") : rawVal.replace(/\s+#.*$/, "").trim();
    if (key === "name") name = stripped;
    else if (key === "description") description = stripped;
  }
  return name && description ? { name, description } : null;
}

function tryDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function tokenizeSkill(name: string, description: string): Set<string> {
  const raw = `${name} ${description}`.toLowerCase();
  const tokens = new Set<string>();
  for (const m of raw.matchAll(/[a-z0-9]{3,}/g)) {
    if (!STOPWORDS.has(m[0]!)) tokens.add(m[0]!);
  }
  const cjk = raw.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const seq of cjk) {
    for (let i = 0; i < seq.length - 1; i += 1) tokens.add(seq.slice(i, i + 2));
  }
  return tokens;
}

function jaccardOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): { score: number; shared: number } {
  if (a.size === 0 || b.size === 0) return { score: 0, shared: 0 };
  let shared = 0;
  for (const t of a) if (b.has(t)) shared += 1;
  const union = a.size + b.size - shared;
  return { score: union > 0 ? shared / union : 0, shared };
}

type PushFindingFn = (severity: KnowledgeAuditSeverity, code: KnowledgeAuditCode, relPath: string, message: string, suggestion?: string) => void;

function auditProjectSkills(cwd: string, maxSkillLines: number, compareSkills: readonly ExternalSkillSummary[] | undefined, push: PushFindingFn): number {
  const skillsRoot = path.join(cwd, ".omp", "skills");
  const parsed: Array<{ relPath: string; name: string; tokens: Set<string> }> = [];
  if (!existsSync(skillsRoot)) return 0;
  let entries: Dirent[] = [];
  try { entries = readdirSync(skillsRoot, { withFileTypes: true }); } catch { entries = []; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  let scanned = 0;
  for (const e of entries) {
    if (scanned >= MAX_SKILLS_SCAN) break;
    const skillFile = e.isDirectory() ? path.join(skillsRoot, e.name, "SKILL.md") : null;
    if (!skillFile || !existsSync(skillFile)) continue;
    try { if (lstatSync(skillFile).isSymbolicLink()) continue; } catch { continue; }
    const rel = normalizeRelPath(path.relative(cwd, skillFile)), data = safeReadUtf8(skillFile);
    if (!data) continue;
    scanned += 1;
    const fm = parseSkillFrontmatter(data.text);
    if (!fm) push("warn", "skill_missing_frontmatter", rel, `Project skill ${rel} is missing valid YAML frontmatter (name + description).`, "Add concise name and trigger-focused description, or replace with a deterministic script/doc.");
    else parsed.push({ relPath: rel, name: fm.name, tokens: tokenizeSkill(fm.name, fm.description) });
    const lines = data.text.split(/\r?\n/).length;
    if (lines > maxSkillLines) push("warn", "skill_oversized", rel, `Project skill ${rel} has ${lines} lines (limit ${maxSkillLines}).`, "Extract repeatable logic into scripts/ and bulky details into REFERENCE.md.");
  }
  const checkOverlap = (a: { name: string; tokens: Set<string> }, b: { name: string; tokens: Set<string> }): string | null => {
    const sameName = a.name.toLowerCase() === b.name.toLowerCase();
    const { score, shared } = jaccardOverlap(a.tokens, b.tokens);
    return sameName ? "duplicate name" : (shared >= 3 && score >= 0.55 ? `${Math.round(score * 100)}% token overlap` : null);
  };
  for (let i = 0; i < parsed.length; i += 1) {
    for (let j = i + 1; j < parsed.length; j += 1) {
      const hit = checkOverlap(parsed[i]!, parsed[j]!);
      if (hit) push("warn", "duplicate_skill_overlap", parsed[j]!.relPath, `Project skill "${parsed[j]!.name}" overlaps heavily with "${parsed[i]!.name}" (${hit}).`, "Merge overlapping skills or replace deterministic steps with a single script.");
    }
  }
  if (compareSkills?.length) {
    const extParsed = compareSkills.map((s) => ({ ...s, tokens: tokenizeSkill(s.name, s.description) }));
    for (const proj of parsed) {
      for (const ext of extParsed) {
        const hit = checkOverlap(proj, ext);
        if (hit) { push("warn", "duplicate_skill_overlap", proj.relPath, `Project skill "${proj.name}" overlaps with ${ext.source ?? "external"} skill "${ext.name}" (${hit}).`, "Consolidate or remove duplicate global/project skill to prevent ambiguous triggering."); break; }
      }
    }
  }
  return scanned;
}

function auditProjectAgents(cwd: string, maxAgentDefLines: number, push: PushFindingFn): number {
  const agentsRoot = path.join(cwd, ".omp", "agents");
  const parsed: Array<{ relPath: string; name: string; tokens: Set<string> }> = [];
  if (!existsSync(agentsRoot)) return 0;
  let entries: Dirent[] = [];
  try { entries = readdirSync(agentsRoot, { withFileTypes: true }); } catch { entries = []; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  let scanned = 0;
  for (const e of entries) {
    if (scanned >= MAX_SKILLS_SCAN) break;
    if (!e.isFile() || !e.name.toLowerCase().endsWith(".md")) continue;
    const agentFile = path.join(agentsRoot, e.name);
    try { if (lstatSync(agentFile).isSymbolicLink()) continue; } catch { continue; }
    const rel = normalizeRelPath(path.relative(cwd, agentFile));
    const data = safeReadUtf8(agentFile);
    if (!data) continue;
    scanned += 1;
    const fm = parseSkillFrontmatter(data.text);
    if (!fm) {
      push("warn", "agent_missing_frontmatter", rel, `Project agent ${rel} is missing valid YAML frontmatter (name + description).`, "Add concise name and description in frontmatter.");
    } else {
      parsed.push({ relPath: rel, name: fm.name, tokens: tokenizeSkill(fm.name, fm.description) });
    }
    const lines = data.text.split(/\r?\n/).length;
    if (lines > maxAgentDefLines) {
      push("warn", "agent_oversized", rel, `Project agent ${rel} has ${lines} lines (limit ${maxAgentDefLines}).`, "Keep custom agent definitions focused on stance and key boundaries.");
    }
  }
  for (let i = 0; i < parsed.length; i += 1) {
    for (let j = i + 1; j < parsed.length; j += 1) {
      const sameName = parsed[i]!.name.toLowerCase() === parsed[j]!.name.toLowerCase();
      const { score, shared } = jaccardOverlap(parsed[i]!.tokens, parsed[j]!.tokens);
      const hit = sameName ? "duplicate name" : (shared >= 3 && score >= 0.55 ? `${Math.round(score * 100)}% token overlap` : null);
      if (hit) {
        push("warn", "duplicate_agent_overlap", parsed[j]!.relPath, `Project agent "${parsed[j]!.name}" overlaps heavily with "${parsed[i]!.name}" (${hit}).`, "Merge overlapping project agents or use ad-hoc step instructions for one-off tasks.");
      }
    }
  }
  return scanned;
}

function auditMarkdownLinks(cwd: string, docFiles: readonly string[], push: PushFindingFn): void {
  let linkFindingCount = 0;
  for (const relDoc of docFiles) {
    const read = safeReadUtf8(path.join(cwd, relDoc));
    if (!read) continue;
    const stripped = stripMarkdownCode(read.text);
    const seenTargets = new Set<string>();
    const docDir = path.dirname(path.join(cwd, relDoc));
    for (const m of stripped.matchAll(/(?<!!)\[[^\]]+\]\((<[^>]+>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+["'][^)]*["'])?\)/g)) {
      if (linkFindingCount >= MAX_LINK_FINDINGS) break;
      const raw = m[1]!.replace(/^<|>$/g, "");
      if (!raw || raw.startsWith("#") || /^(?:https?:|mailto:|data:|file:|tel:|javascript:)/i.test(raw) || /[<>{}]/.test(raw)) continue;
      const cleanTarget = tryDecodeUriComponent(raw.split("#")[0]!.split("?")[0]!);
      if (!cleanTarget || seenTargets.has(cleanTarget)) continue;
      seenTargets.add(cleanTarget);
      const absTarget = path.resolve(docDir, cleanTarget);
      if (resolveSafeTargetRealpath(cwd, absTarget).escapesWorkspace || !existsSync(absTarget)) {
        linkFindingCount += 1;
        push("error", "broken_doc_link", relDoc, `Broken or out-of-workspace link "${raw}" in ${relDoc}.`, "Update or remove the stale reference so agents do not chase missing paths.");
      }
    }
  }
}

export function auditProjectKnowledge(cwd: string, options: KnowledgeAuditOptions = {}): KnowledgeAuditReport {
  const maxAgentsLines = options.maxAgentsLines ?? 180, maxAgentsChars = options.maxAgentsChars ?? 14_000;
  const maxSkillLines = options.maxSkillLines ?? 350, maxAgentDefLines = options.maxAgentDefLines ?? 250;
  const maxRootExtraDocs = options.maxRootExtraDocs ?? 4;
  const findings: KnowledgeAuditFinding[] = [];
  const push: PushFindingFn = (severity, code, relPath, message, suggestion) => { findings.push({ severity, code, path: relPath, message, ...(suggestion ? { suggestion } : {}) }); };

  const rootInstructions = (["AGENTS.md", "CLAUDE.md"] as const)
    .map((label) => ({ label, data: existsSync(path.join(cwd, label)) ? safeReadUtf8(path.join(cwd, label), 1024 * 1024) : null }))
    .filter((entry): entry is { label: "AGENTS.md" | "CLAUDE.md"; data: { text: string; byteSize: number } } => Boolean(entry.data));
  if (rootInstructions.length === 0) {
    push("info", "missing_agents_md", "AGENTS.md", "No root AGENTS.md found.", "Align project structure and propose a lean AGENTS.md routing map for user approval.");
  } else {
    for (const { label, data } of rootInstructions) {
      const lineCount = data.text.split(/\r?\n/).length, charCount = data.text.length;
      if (lineCount > maxAgentsLines || charCount > maxAgentsChars) {
        push("warn", "agents_md_bloated", label, `${label} is ${lineCount} lines (${charCount} chars), exceeding lean budget (${maxAgentsLines} lines / ${maxAgentsChars} chars).`, "Trim prose that fails the No-Op Test and move details into single-source docs/ or scripts/.");
      }
    }
  }

  let rootEntries: Dirent[] = [];
  try { rootEntries = readdirSync(cwd, { withFileTypes: true }); } catch { rootEntries = []; }
  const extraRootDocs = rootEntries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".md") && !STANDARD_ROOT_DOCS.has(e.name.toLowerCase())).map((e) => e.name).sort();
  if (extraRootDocs.length >= maxRootExtraDocs) {
    push("warn", "root_doc_sprawl", ".", `${extraRootDocs.length} ad-hoc markdown files at workspace root (${extraRootDocs.slice(0, 6).join(", ")}${extraRootDocs.length > 6 ? ", …" : ""}).`, "Consolidate durable documentation into single-source files under docs/ and delete one-off notes.");
  }

  const docFiles = collectMarkdownFiles(cwd);
  auditMarkdownLinks(cwd, docFiles, push);
  const checkedSkills = auditProjectSkills(cwd, maxSkillLines, options.compareSkills, push);
  const checkedAgents = auditProjectAgents(cwd, maxAgentDefLines, push);
  return { cwd: path.resolve(cwd), checkedDocs: docFiles.length, checkedSkills, checkedAgents, findings };
}

export function formatKnowledgeAuditReport(report: KnowledgeAuditReport): string {
  const errs = report.findings.filter((f) => f.severity === "error");
  const warns = report.findings.filter((f) => f.severity === "warn");
  const infos = report.findings.filter((f) => f.severity === "info");
  const lines = [
    `项目知识库只读体检 (${report.cwd})`,
    `• 扫描范围: 文档 ${report.checkedDocs} 份 · 项目 Skill ${report.checkedSkills} 个 · 自定义 Agent ${report.checkedAgents} 个 · 错误 ${errs.length} · 警告 ${warns.length} · 提示 ${infos.length}`,
  ];
  if (report.findings.length === 0) {
    lines.push("✓ 未发现 AGENTS.md 膨胀、文档死链、根目录文档散落或重复 Skill/Agent 堆积。");
    return lines.join("\n");
  }
  const icon = (s: KnowledgeAuditSeverity) => (s === "error" ? "✕" : s === "warn" ? "⚠" : "ℹ");
  for (const f of report.findings.slice(0, 20)) {
    lines.push(`  ${icon(f.severity)} [${f.code}] ${f.path}: ${f.message}${f.suggestion ? ` → ${f.suggestion}` : ""}`);
  }
  if (report.findings.length > 20) {
    lines.push(`  … 其余 ${report.findings.length - 20} 条发现已省略`);
  }
  lines.push("提示: 可按需发起带真人确认的最小 diff 文档治理（优先脚本与单一真源文档，不自动生成 Skill 或 Agent）。");
  return lines.join("\n");
}

const knowledgeAuditCache = new Map<string, { atMs: number; report: KnowledgeAuditReport }>();
const DEFAULT_AUDIT_CACHE_TTL_MS = 30_000;

export function auditProjectKnowledgeCached(cwd: string, ttlMs = DEFAULT_AUDIT_CACHE_TTL_MS): KnowledgeAuditReport {
  const key = path.resolve(cwd);
  const now = Date.now();
  const hit = knowledgeAuditCache.get(key);
  if (hit && now - hit.atMs < ttlMs) return hit.report;
  const report = auditProjectKnowledge(key);
  if (knowledgeAuditCache.size >= 32) knowledgeAuditCache.clear();
  knowledgeAuditCache.set(key, { atMs: now, report });
  return report;
}

export function invalidateKnowledgeAuditCache(cwd?: string): void {
  if (!cwd) { knowledgeAuditCache.clear(); return; }
  knowledgeAuditCache.delete(path.resolve(cwd));
}

export function summarizeKnowledgeMaintenanceHint(
  report: KnowledgeAuditReport,
  opts: { includeMissingAgents?: boolean } = {},
): string | null {
  const actionable = report.findings.filter((f) => {
    if (f.severity === "error" || f.severity === "warn") return true;
    return opts.includeMissingAgents === true && f.code === "missing_agents_md" && report.checkedDocs >= 2;
  });
  if (actionable.length === 0) return null;
  const counts = new Map<KnowledgeAuditCode, number>();
  for (const f of actionable) counts.set(f.code, (counts.get(f.code) ?? 0) + 1);
  const summary = [...counts.entries()].map(([code, n]) => `${code}(${n})`).join(", ");
  const sample = actionable[0]!;
  const detail = `${sample.path}: ${sample.message}`.slice(0, 140);
  return `${summary} [e.g. ${detail}]`;
}

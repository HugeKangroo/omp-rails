import { existsSync, lstatSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import path from "node:path";
import { normalizeRelPath, resolveSafeTargetRealpath } from "./fs.ts";

export type KnowledgeAuditSeverity = "error" | "warn" | "info";
export type KnowledgeAuditCode =
  | "missing_agents_md"
  | "agents_md_bloated"
  | "broken_doc_link"
  | "root_doc_sprawl"
  | "skill_missing_frontmatter"
  | "skill_oversized"
  | "duplicate_skill_overlap";

export interface KnowledgeAuditFinding {
  severity: KnowledgeAuditSeverity;
  code: KnowledgeAuditCode;
  path: string;
  message: string;
  suggestion?: string;
}

export interface ExternalSkillSummary {
  name: string;
  description: string;
  source?: string;
}

export interface KnowledgeAuditOptions {
  maxAgentsLines?: number;
  maxAgentsChars?: number;
  maxSkillLines?: number;
  maxRootExtraDocs?: number;
  compareSkills?: readonly ExternalSkillSummary[];
}

export interface KnowledgeAuditReport {
  cwd: string;
  checkedDocs: number;
  checkedSkills: number;
  findings: KnowledgeAuditFinding[];
}

const STANDARD_ROOT_DOCS = new Set([
  "readme.md", "agents.md", "claude.md", "changelog.md", "changes.md",
  "history.md", "license.md", "contributing.md", "code_of_conduct.md",
  "security.md", "todo.md",
]);
const SKIP_DOC_DIRS = new Set(["evidence", "node_modules", ".git", ".omp-enhance", "dist", "build"]);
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
    .replace(/`[^`\n]+`/g, "");
}

function collectMarkdownFiles(cwd: string): string[] {
  const out: string[] = [];
  for (const rootName of ["AGENTS.md", "CLAUDE.md", "README.md"]) {
    const abs = path.join(cwd, rootName);
    if (existsSync(abs)) out.push(rootName);
  }
  const docsDir = path.join(cwd, "docs");
  if (!existsSync(docsDir)) return out;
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
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return null;
  let name = "", description = "";
  for (const line of match[1]!.split(/\r?\n/)) {
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const val = kv[2]!.trim().replace(/^["']|["']$/g, "");
    if (key === "name") name = val;
    else if (key === "description") description = val;
  }
  return name && description ? { name, description } : null;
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

/**
 * Zero-LLM-cost deterministic knowledge health audit for any project workspace.
 * Checks AGENTS.md size, broken relative markdown links, root markdown sprawl,
 * and defensive read-only hygiene of any existing .omp/skills/ directory.
 */
export function auditProjectKnowledge(cwd: string, options: KnowledgeAuditOptions = {}): KnowledgeAuditReport {
  const maxAgentsLines = options.maxAgentsLines ?? 180;
  const maxAgentsChars = options.maxAgentsChars ?? 14_000;
  const maxSkillLines = options.maxSkillLines ?? 350;
  const maxRootExtraDocs = options.maxRootExtraDocs ?? 4;
  const findings: KnowledgeAuditFinding[] = [];

  // 1. Check AGENTS.md / CLAUDE.md existence and bloat
  const agentsAbs = path.join(cwd, "AGENTS.md");
  const claudeAbs = path.join(cwd, "CLAUDE.md");
  const agentsData = existsSync(agentsAbs) ? safeReadUtf8(agentsAbs, 1024 * 1024) : null;
  const claudeData = !agentsData && existsSync(claudeAbs) ? safeReadUtf8(claudeAbs, 1024 * 1024) : null;
  if (!agentsData && !claudeData) {
    findings.push({
      severity: "info",
      code: "missing_agents_md",
      path: "AGENTS.md",
      message: "No root AGENTS.md found.",
      suggestion: "Run /coord skill doc-sync to align project structure and propose a lean AGENTS.md map.",
    });
  } else {
    const label = agentsData ? "AGENTS.md" : "CLAUDE.md";
    const data = (agentsData ?? claudeData)!;
    const lineCount = data.text.split(/\r?\n/).length;
    const charCount = data.text.length;
    if (lineCount > maxAgentsLines || charCount > maxAgentsChars) {
      findings.push({
        severity: "warn",
        code: "agents_md_bloated",
        path: label,
        message: `${label} is ${lineCount} lines (${charCount} chars), exceeding lean budget (${maxAgentsLines} lines / ${maxAgentsChars} chars).`,
        suggestion: "Trim prose that fails the No-Op Test and move details into single-source docs/ or scripts/.",
      });
    }
  }

  // 2. Check root-level markdown sprawl
  try {
    const extraRootDocs = readdirSync(cwd, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".md") && !STANDARD_ROOT_DOCS.has(e.name.toLowerCase()))
      .map((e) => e.name)
      .sort();
    if (extraRootDocs.length >= maxRootExtraDocs) {
      findings.push({
        severity: "warn",
        code: "root_doc_sprawl",
        path: ".",
        message: `${extraRootDocs.length} ad-hoc markdown files at workspace root (${extraRootDocs.slice(0, 6).join(", ")}${extraRootDocs.length > 6 ? ", …" : ""}).`,
        suggestion: "Consolidate durable documentation into single-source files under docs/ and delete one-off notes.",
      });
    }
  } catch { /* unreadable root handled cleanly */ }

  // 3. Check broken relative markdown links in root & docs/
  const docFiles = collectMarkdownFiles(cwd);
  let linkFindingCount = 0;
  for (const relDoc of docFiles) {
    const read = safeReadUtf8(path.join(cwd, relDoc));
    if (!read) continue;
    const stripped = stripMarkdownCode(read.text);
    const seenTargets = new Set<string>();
    const docDir = path.dirname(path.join(cwd, relDoc));
    for (const m of stripped.matchAll(/(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+["'][^)]*["'])?\)/g)) {
      if (linkFindingCount >= MAX_LINK_FINDINGS) break;
      const raw = m[1]!.replace(/^<|>$/g, "");
      if (!raw || raw.startsWith("#") || /^(?:https?:|mailto:|data:|file:|tel:|javascript:)/i.test(raw) || /[<>{}]/.test(raw)) {
        continue;
      }
      const cleanTarget = decodeURIComponent(raw.split("#")[0]!.split("?")[0]!);
      if (!cleanTarget || seenTargets.has(cleanTarget)) continue;
      seenTargets.add(cleanTarget);
      const absTarget = path.resolve(docDir, cleanTarget);
      const safe = resolveSafeTargetRealpath(cwd, absTarget);
      if (safe.escapesWorkspace || !existsSync(absTarget)) {
        linkFindingCount += 1;
        findings.push({
          severity: "error",
          code: "broken_doc_link",
          path: relDoc,
          message: `Broken or out-of-workspace link "${raw}" in ${relDoc}.`,
          suggestion: "Update or remove the stale reference so agents do not chase missing paths.",
        });
      }
    }
  }

  // 4. Defensive read-only audit of any existing project .omp/skills/ directory
  const skillsRoot = path.join(cwd, ".omp", "skills");
  const parsedSkills: Array<{ relPath: string; name: string; description: string; tokens: Set<string> }> = [];
  if (existsSync(skillsRoot)) {
    let entries: Dirent[] = [];
    try { entries = readdirSync(skillsRoot, { withFileTypes: true }); } catch { entries = []; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (parsedSkills.length >= MAX_SKILLS_SCAN) break;
      const skillFile = e.isDirectory() ? path.join(skillsRoot, e.name, "SKILL.md") : null;
      if (!skillFile || !existsSync(skillFile)) continue;
      try { if (lstatSync(skillFile).isSymbolicLink()) continue; } catch { continue; }
      const rel = normalizeRelPath(path.relative(cwd, skillFile));
      const data = safeReadUtf8(skillFile);
      if (!data) continue;
      const fm = parseSkillFrontmatter(data.text);
      if (!fm) {
        findings.push({
          severity: "warn",
          code: "skill_missing_frontmatter",
          path: rel,
          message: `Project skill ${rel} is missing valid YAML frontmatter (name + description).`,
          suggestion: "Add concise name and trigger-focused description, or replace with a deterministic script/doc.",
        });
      } else {
        parsedSkills.push({ relPath: rel, name: fm.name, description: fm.description, tokens: tokenizeSkill(fm.name, fm.description) });
      }
      const lines = data.text.split(/\r?\n/).length;
      if (lines > maxSkillLines) {
        findings.push({
          severity: "warn",
          code: "skill_oversized",
          path: rel,
          message: `Project skill ${rel} has ${lines} lines (limit ${maxSkillLines}).`,
          suggestion: "Extract repeatable logic into scripts/ and bulky details into REFERENCE.md.",
        });
      }
    }

    // Pairwise overlap among project skills
    for (let i = 0; i < parsedSkills.length; i += 1) {
      for (let j = i + 1; j < parsedSkills.length; j += 1) {
        const a = parsedSkills[i]!, b = parsedSkills[j]!;
        const sameName = a.name.toLowerCase() === b.name.toLowerCase();
        const { score, shared } = jaccardOverlap(a.tokens, b.tokens);
        if (sameName || (shared >= 3 && score >= 0.55)) {
          findings.push({
            severity: "warn",
            code: "duplicate_skill_overlap",
            path: b.relPath,
            message: `Project skill "${b.name}" overlaps heavily with "${a.name}" (${sameName ? "duplicate name" : `${Math.round(score * 100)}% token overlap`}).`,
            suggestion: "Merge overlapping skills or replace deterministic steps with a single script.",
          });
        }
      }
    }

    // Optional overlap check against external/global managed skills
    if (options.compareSkills?.length) {
      const extParsed = options.compareSkills.map((s) => ({
        ...s,
        tokens: tokenizeSkill(s.name, s.description),
      }));
      for (const proj of parsedSkills) {
        for (const ext of extParsed) {
          const sameName = proj.name.toLowerCase() === ext.name.toLowerCase();
          const { score, shared } = jaccardOverlap(proj.tokens, ext.tokens);
          if (sameName || (shared >= 3 && score >= 0.55)) {
            findings.push({
              severity: "warn",
              code: "duplicate_skill_overlap",
              path: proj.relPath,
              message: `Project skill "${proj.name}" overlaps with ${ext.source ?? "external"} skill "${ext.name}" (${sameName ? "duplicate name" : `${Math.round(score * 100)}% token overlap`}).`,
              suggestion: "Consolidate or remove duplicate global/project skill to prevent ambiguous triggering.",
            });
            break;
          }
        }
      }
    }
  }

  return {
    cwd: path.resolve(cwd),
    checkedDocs: docFiles.length,
    checkedSkills: parsedSkills.length,
    findings,
  };
}

export function formatKnowledgeAuditReport(report: KnowledgeAuditReport): string {
  const errs = report.findings.filter((f) => f.severity === "error");
  const warns = report.findings.filter((f) => f.severity === "warn");
  const infos = report.findings.filter((f) => f.severity === "info");
  const lines = [
    `项目知识库只读体检 (${report.cwd})`,
    `• 扫描范围: 文档 ${report.checkedDocs} 份 · 项目 Skill ${report.checkedSkills} 个 · 错误 ${errs.length} · 警告 ${warns.length} · 提示 ${infos.length}`,
  ];
  if (report.findings.length === 0) {
    lines.push("✓ 未发现 AGENTS.md 膨胀、文档死链、根目录文档散落或重复 Skill 堆积。");
    return lines.join("\n");
  }
  const icon = (s: KnowledgeAuditSeverity) => (s === "error" ? "✕" : s === "warn" ? "⚠" : "ℹ");
  for (const f of report.findings.slice(0, 20)) {
    lines.push(`  ${icon(f.severity)} [${f.code}] ${f.path}: ${f.message}${f.suggestion ? ` → ${f.suggestion}` : ""}`);
  }
  if (report.findings.length > 20) {
    lines.push(`  … 其余 ${report.findings.length - 20} 条发现已省略`);
  }
  lines.push("提示: 可按需运行 /coord skill doc-sync 发起带真人审批的最小 diff 治理提案（优先脚本与单一真源文档，不自动生成 Skill）。");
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

/**
 * Produces a concise 1-line maintenance signal for the coordinator when actionable
 * knowledge rot exists. Intentionally stays silent on early evolving projects that
 * simply do not have an AGENTS.md yet (unless multiple docs have already accumulated
 * and `includeMissingAgents` is enabled on task delivery).
 */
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

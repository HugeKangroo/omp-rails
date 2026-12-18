#!/usr/bin/env bun
/**
 * Deterministic helper for the `skill-distill` skill.
 *
 * Subcommands:
 *   --scan                    Scan ~/.omp/agent/managed-skills, print token/line stats,
 *                             near-duplicate clusters, and project-affinity hints.
 *   --backup [label]          Copy all managed-skills into an immutable timestamped backup
 *                             under ~/.omp/agent/managed-skills-archive/<label>.
 *   --verify                  Validate every SKILL.md in ~/.omp/agent/managed-skills
 *                             (valid YAML frontmatter, name/description, line count <= 120).
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

function resolveAgentDir(): string {
  const explicit = process.env.OMP_CODING_AGENT_DIR?.trim() || process.env.PI_CODING_AGENT_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  const profile = process.env.OMP_PROFILE?.trim() || process.env.PI_PROFILE?.trim();
  const base = profile ? path.join(homedir(), ".omp", "profiles", profile) : path.join(homedir(), ".omp");
  return path.join(base, "agent");
}

const AGENT_DIR = resolveAgentDir();
const MANAGED_DIR = path.join(AGENT_DIR, "managed-skills");
const ARCHIVE_ROOT = path.join(AGENT_DIR, "managed-skills-archive");

const STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "into", "that", "this", "when", "use", "using",
  "your", "our", "all", "any", "not", "can", "will", "should", "must", "only", "after",
  "before", "without", "about", "where", "what", "how", "skill", "skills", "guide",
  "workflow", "diagnose", "verify", "check", "fix", "build", "configure", "design",
  "使用", "时使用", "以及", "通过", "避免", "验证", "排查", "配置", "分析", "处理",
]);

interface SkillMeta {
  dir: string;
  name: string;
  description: string;
  lines: number;
  mtime: string;
  tokens: Set<string>;
  hasFrontmatter: boolean;
}

function tokenize(text: string): Set<string> {
  const out = new Set<string>();
  const normalized = text.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ");
  for (const raw of normalized.split(/\s+/)) {
    if (raw.length < 2 || STOPWORDS.has(raw)) continue;
    out.add(raw);
    if (/[\u4e00-\u9fff]/.test(raw) && raw.length >= 3) {
      for (let i = 0; i <= raw.length - 2; i += 1) out.add(raw.slice(i, i + 2));
    }
  }
  return out;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

function parseSkill(dirName: string): SkillMeta {
  const file = path.join(MANAGED_DIR, dirName, "SKILL.md");
  if (!existsSync(file)) {
    return { dir: dirName, name: "", description: "", lines: 0, mtime: "?", tokens: tokenize(dirName), hasFrontmatter: false };
  }
  const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const mtime = statSync(file).mtime.toISOString().slice(0, 10);
  const lines = raw ? raw.replace(/\r?\n$/, "").split(/\r?\n/).length : 0;
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  let name = "";
  let description = "";
  if (fmMatch) {
    const fmLines = fmMatch[1]!.split(/\r?\n/);
    for (let i = 0; i < fmLines.length; i += 1) {
      const ln = fmLines[i]!;
      if (/^\s/.test(ln)) continue;
      const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(ln.trim());
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      const val = kv[2]!.trim();
      if (key === "description" && (val === "" || /^[|>][0-9]*[-+]?(?:\s+#.*)?$/.test(val))) {
        const block: string[] = [];
        while (i + 1 < fmLines.length && (/^\s+\S/.test(fmLines[i + 1]!) || fmLines[i + 1]!.trim() === "")) {
          i += 1;
          const t = fmLines[i]!.trim();
          if (t) block.push(t);
        }
        description = block.join(" ");
      } else {
        const cleaned = /^["']/.test(val) ? val.replace(/^["'](.*)["'](?:\s+#.*)?$/, "$1") : val.replace(/\s+#.*$/, "").trim();
        if (key === "name") name = cleaned;
        else if (key === "description") description = cleaned;
      }
    }
  }
  return {
    dir: dirName,
    name,
    description,
    lines,
    mtime,
    tokens: tokenize(`${dirName.replace(/-/g, " ")} ${description}`),
    hasFrontmatter: Boolean(fmMatch && name && description),
  };
}

function loadAllSkills(): SkillMeta[] {
  if (!existsSync(MANAGED_DIR)) return [];
  return readdirSync(MANAGED_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => parseSkill(d.name))
    .sort((a, b) => a.dir.localeCompare(b.dir));
}

function clusterSimilar(skills: readonly SkillMeta[], threshold = 0.24): SkillMeta[][] {
  const parent = skills.map((_, i) => i);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x]!)));
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };
  for (let i = 0; i < skills.length; i += 1) {
    for (let j = i + 1; j < skills.length; j += 1) {
      if (jaccard(skills[i]!.tokens, skills[j]!.tokens) >= threshold) union(i, j);
    }
  }
  const groups = new Map<number, SkillMeta[]>();
  for (let i = 0; i < skills.length; i += 1) {
    const r = find(i);
    const list = groups.get(r) ?? [];
    list.push(skills[i]!);
    groups.set(r, list);
  }
  return [...groups.values()].filter((g) => g.length >= 2).sort((a, b) => b.length - a.length);
}

function runBackup(labelArg?: string): void {
  if (!existsSync(MANAGED_DIR)) {
    console.error(`Managed skills dir not found: ${MANAGED_DIR}`);
    process.exit(1);
  }
  const rawStamp = labelArg?.trim() || new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
  const stamp = rawStamp.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/^\.+/, "") || "snapshot";
  const dest = path.resolve(ARCHIVE_ROOT, `backup-${stamp}`);
  if (path.dirname(dest) !== path.resolve(ARCHIVE_ROOT)) {
    console.error(`Invalid backup label: ${labelArg}`);
    process.exit(1);
  }
  if (existsSync(dest)) {
    console.log(`BACKUP_EXISTS: ${dest}`);
    return;
  }
  mkdirSync(ARCHIVE_ROOT, { recursive: true });
  cpSync(MANAGED_DIR, dest, { recursive: true });
  const count = readdirSync(dest, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
  console.log(`BACKUP_OK: ${dest} (${count} skills)`);
}

function runScan(): void {
  const skills = loadAllSkills();
  const totalDescChars = skills.reduce((acc, s) => acc + s.description.length, 0);
  const estTokensPerTurn = Math.round((totalDescChars + skills.length * 40) / 3.5);
  const oversized = skills.filter((s) => s.lines > 120);
  const missingFm = skills.filter((s) => !s.hasFrontmatter);
  const clusters = clusterSimilar(skills, 0.24);

  console.log(`=== Managed Skills Scan (${MANAGED_DIR}) ===`);
  console.log(`Total skills: ${skills.length}`);
  console.log(`Description chars: ${totalDescChars} (~${estTokensPerTurn} tokens/turn constant routing load)`);
  console.log(`Oversized (>120 lines): ${oversized.length}${oversized.length ? ` [${oversized.map((s) => `${s.dir}:${s.lines}L`).join(", ")}]` : ""}`);
  console.log(`Missing frontmatter/description: ${missingFm.length}`);
  console.log(`Near-duplicate clusters (>=2 skills): ${clusters.length}`);
  clusters.forEach((group, idx) => {
    console.log(`\n[Cluster ${idx + 1}] (${group.length} skills)`);
    for (const s of group) console.log(`  - ${s.dir} (${s.lines}L, ${s.mtime}): ${s.description.slice(0, 110)}`);
  });

  const inCluster = new Set(clusters.flat().map((s) => s.dir));
  const singletons = skills.filter((s) => !inCluster.has(s.dir));
  console.log(`\n=== Singletons (${singletons.length} skills) ===`);
  for (const s of singletons) {
    console.log(`  - ${s.dir} (${s.lines}L, ${s.mtime}): ${s.description.slice(0, 110)}`);
  }
}

function runVerify(): void {
  const skills = loadAllSkills();
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const s of skills) {
    if (!s.hasFrontmatter) errors.push(`${s.dir}: missing YAML frontmatter or description`);
    else if (s.name !== s.dir) errors.push(`${s.dir}: frontmatter name "${s.name}" != directory name`);
    if (s.lines > 120) warnings.push(`${s.dir}: ${s.lines} lines exceeds 120-line target budget`);
  }
  const clusters = clusterSimilar(skills, 0.35);
  for (const g of clusters) {
    warnings.push(`high-overlap cluster: [${g.map((x) => x.dir).join(", ")}]`);
  }
  const totalDescChars = skills.reduce((acc, s) => acc + s.description.length, 0);
  const estTokens = Math.round((totalDescChars + skills.length * 40) / 3.5);
  console.log(`VERIFY: ${skills.length} skills, ~${totalDescChars} desc chars (~${estTokens} tokens/turn), ${errors.length} error(s), ${warnings.length} warning(s)`);
  for (const e of errors) console.log(`  ERROR: ${e}`);
  for (const w of warnings) console.log(`  WARN:  ${w}`);
  if (errors.length > 0) process.exit(1);
}

const args = process.argv.slice(2);
if (args.includes("--backup")) {
  const idx = args.indexOf("--backup");
  const next = args[idx + 1];
  runBackup(next && !next.startsWith("--") ? next : undefined);
}
if (args.includes("--scan")) runScan();
if (args.includes("--verify")) runVerify();
if (!args.includes("--backup") && !args.includes("--scan") && !args.includes("--verify")) {
  console.log("Usage: bun scan-and-archive.ts [--backup [label]] [--scan] [--verify]");
}

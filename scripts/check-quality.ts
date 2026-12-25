import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

interface FunctionMetric {
  file: string;
  name: string;
  line: number;
  lines: number;
  branches: number;
}

const srcDir = path.resolve(import.meta.dir, "..", "src");
const skillsDir = path.resolve(import.meta.dir, "..", "skills");

// Phase 2 allows room for clean domain separation while keeping per-file/fn weight tight and preventing micro-file fragmentation.
const REVIEW_TOTAL_SRC_LINES = 10_500;
const MAX_TOTAL_SRC_LINES = 10_900;
const WARN_HEAVY_FILE_LINES = 380;
const MAX_HIGH_PRESSURE_FILES = 0;   // files >= 420 lines
const MIN_COHESIVE_FILE_LINES = 40;
const MAX_MICRO_FILES = 3;           // files < 40 lines (guard against over-fragmentation)
const MAX_GIANT_FUNCTIONS = 0;       // functions > 100 lines
const MAX_HIGH_BRANCH_FUNCTIONS = 3; // functions > 25 branches
const MAX_EMPTY_CATCHES = 0;         // zero silent catch {} blocks
const MAX_SRC_COMMENTS = 0;          // zero comments in src/ (encode WHY in names, types, tests)
const MAX_BUNDLED_SKILLS = 8;        // keep bundled skills lean (no 35-skill bloat)
const MAX_AUTO_SKILLS = 4;           // cap always-advertised auto-invocable skills
const MAX_SKILL_LINES = 80;          // prevent monster SKILL.md files
const MAX_AUTO_SKILL_DESC_CHARS = 220;

function collectTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (cur: string): void => {
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith(".ts")) {
        out.push(path.relative(srcDir, full).replaceAll(path.sep, "/"));
      }
    }
  };
  walk(dir);
  return out.sort();
}

function functionName(node: ts.Node): string {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) {
    return node.name.getText();
  }
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && node.parent) {
    if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
      return node.parent.name.text;
    }
    if (ts.isPropertyAssignment(node.parent) && node.parent.name) {
      return node.parent.name.getText();
    }
  }
  return "<anon>";
}

function countOwnBranches(fnNode: ts.Node): number {
  let branches = 1;
  const visit = (n: ts.Node): void => {
    if (n !== fnNode && ts.isFunctionLike(n)) return;
    if (
      ts.isIfStatement(n)
      || ts.isConditionalExpression(n)
      || ts.isForStatement(n)
      || ts.isForInStatement(n)
      || ts.isForOfStatement(n)
      || ts.isWhileStatement(n)
      || ts.isDoStatement(n)
      || ts.isCaseClause(n)
      || ts.isCatchClause(n)
    ) {
      branches += 1;
    } else if (ts.isBinaryExpression(n)) {
      const k = n.operatorToken.kind;
      if (
        k === ts.SyntaxKind.AmpersandAmpersandToken
        || k === ts.SyntaxKind.BarBarToken
        || k === ts.SyntaxKind.QuestionQuestionToken
      ) {
        branches += 1;
      }
    }
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(fnNode, visit);
  return branches;
}

interface CommentViolation {
  file: string;
  line: number;
  preview: string;
}

function collectSourceComments(sf: ts.SourceFile, rel: string, text: string): CommentViolation[] {
  const seen = new Set<number>();
  const out: CommentViolation[] = [];
  const record = (ranges: ts.CommentRange[] | undefined): void => {
    for (const r of ranges ?? []) {
      if (seen.has(r.pos)) continue;
      seen.add(r.pos);
      const line = sf.getLineAndCharacterOfPosition(r.pos).line + 1;
      out.push({ file: rel, line, preview: text.slice(r.pos, r.end).replace(/\s+/g, " ").slice(0, 72) });
    }
  };
  const walk = (n: ts.Node): void => {
    record(ts.getLeadingCommentRanges(text, n.pos));
    record(ts.getTrailingCommentRanges(text, n.end));
    for (const ch of n.getChildren(sf)) walk(ch);
  };
  walk(sf);
  return out;
}

interface SkillAuditMetric {
  name: string;
  lines: number;
  autoInvocable: boolean;
  descriptionChars: number;
}

function auditBundledSkills(dir: string): SkillAuditMetric[] {
  if (!existsSync(dir)) return [];
  const out: SkillAuditMetric[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
    const skillPath = path.join(dir, ent.name, "SKILL.md");
    if (!existsSync(skillPath)) continue;
    const text = readFileSync(skillPath, "utf8").replace(/^\uFEFF/, "");
    const lines = text ? text.replace(/\r?\n$/, "").split(/\r?\n/).length : 0;
    const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const fmLines = (fmMatch?.[1] ?? "").split(/\r?\n/);
    let disabled = false;
    let desc = "";
    for (let i = 0; i < fmLines.length; i += 1) {
      const rawLine = fmLines[i]!;
      if (/^\s/.test(rawLine)) continue;
      const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(rawLine.trim());
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      const val = kv[2]!.trim();
      if (key === "disable-model-invocation" && /^true(?:\s+#.*)?$/i.test(val)) disabled = true;
      if (key === "description") {
        if (val === "" || /^[|>][0-9]*[-+]?(?:\s+#.*)?$/.test(val)) {
          const parts: string[] = [];
          while (i + 1 < fmLines.length && (/^\s+\S/.test(fmLines[i + 1]!) || fmLines[i + 1]!.trim() === "")) {
            i += 1;
            const t = fmLines[i]!.trim();
            if (t) parts.push(t);
          }
          desc = parts.join(" ");
        } else {
          desc = /^["']/.test(val) ? val.replace(/^["'](.*)["'](?:\s+#.*)?$/, "$1") : val.replace(/\s+#.*$/, "").trim();
        }
      }
    }
    out.push({ name: ent.name, lines, autoInvocable: !disabled, descriptionChars: desc.length });
  }
  return out;
}

const files = collectTsFiles(srcDir);
let totalLines = 0;
let emptyCatches = 0;
const highPressureFiles: Array<{ file: string; lines: number }> = [];
const heavyWarnFiles: Array<{ file: string; lines: number }> = [];
const microFiles: Array<{ file: string; lines: number }> = [];
const allFunctions: FunctionMetric[] = [];
const emptyCatchByFile = new Map<string, number>();
const commentViolations: CommentViolation[] = [];

for (const rel of files) {
  const full = path.join(srcDir, rel);
  const text = readFileSync(full, "utf8");
  const lines = text ? text.replace(/\r?\n$/, "").split(/\r?\n/).length : 0;
  totalLines += lines;
  if (lines >= 420) highPressureFiles.push({ file: rel, lines });
  else if (lines >= WARN_HEAVY_FILE_LINES) heavyWarnFiles.push({ file: rel, lines });
  if (lines < MIN_COHESIVE_FILE_LINES) microFiles.push({ file: rel, lines });

  const sf = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  commentViolations.push(...collectSourceComments(sf, rel, text));
  const visit = (node: ts.Node): void => {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      emptyCatches += 1;
      emptyCatchByFile.set(rel, (emptyCatchByFile.get(rel) ?? 0) + 1);
    }
    if (ts.isFunctionLike(node) && "body" in node && node.body) {
      const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
      const span = endLine - startLine + 1;
      const branches = countOwnBranches(node);
      if (span >= 40 || branches >= 15) {
        allFunctions.push({ file: rel, name: functionName(node), line: startLine, lines: span, branches });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

const giantFunctions = allFunctions.filter((f) => f.lines > 100).sort((a, b) => b.lines - a.lines);
const highBranchFunctions = allFunctions.filter((f) => f.branches > 25).sort((a, b) => b.branches - a.branches);
const bundledSkills = auditBundledSkills(skillsDir);
const autoSkills = bundledSkills.filter((s) => s.autoInvocable);
const oversizedSkills = bundledSkills.filter((s) => s.lines > MAX_SKILL_LINES);
const overlongAutoDesc = autoSkills.filter((s) => s.descriptionChars === 0 || s.descriptionChars > MAX_AUTO_SKILL_DESC_CHARS);

console.log("=== v2 Code Quality & Taste Scorecard ===");
console.log(`Total src/ LOC:              ${totalLines} / ${MAX_TOTAL_SRC_LINES} (${files.length} files)`);
if (totalLines >= REVIEW_TOTAL_SRC_LINES) {
  console.warn(`第二阶段 src/ 已达 ${REVIEW_TOTAL_SRC_LINES} 行复审线。请说明新增价值、净增量与已删重复项。上限 ${MAX_TOTAL_SRC_LINES} 行。`);
}
console.log(`High-pressure files (>=420): ${highPressureFiles.length} / ${MAX_HIGH_PRESSURE_FILES} (warn >=${WARN_HEAVY_FILE_LINES}: ${heavyWarnFiles.length})`);
console.log(`Micro-files (<${MIN_COHESIVE_FILE_LINES} LOC):      ${microFiles.length} / ${MAX_MICRO_FILES}`);
console.log(`Giant functions (>100 LOC):  ${giantFunctions.length} / ${MAX_GIANT_FUNCTIONS}`);
console.log(`High-branch fns (>25 br):    ${highBranchFunctions.length} / ${MAX_HIGH_BRANCH_FUNCTIONS}`);
console.log(`Empty catch {} blocks:       ${emptyCatches} / ${MAX_EMPTY_CATCHES}`);
console.log(`Comments in src/:            ${commentViolations.length} / ${MAX_SRC_COMMENTS}`);
console.log(`Bundled skills:              ${bundledSkills.length} / ${MAX_BUNDLED_SKILLS} (auto: ${autoSkills.length} / ${MAX_AUTO_SKILLS})`);

if (heavyWarnFiles.length > 0) {
  for (const f of heavyWarnFiles) console.log(`  heavy-warn: ${f.file} (${f.lines} LOC)`);
}
if (microFiles.length > 0) {
  for (const f of microFiles) console.log(`  micro-file: ${f.file} (${f.lines} LOC)`);
}
if (giantFunctions.length > 0) {
  for (const f of giantFunctions) console.log(`  giant: ${f.file}:${f.line} ${f.name} (${f.lines} LOC)`);
}
if (highBranchFunctions.length > 0) {
  for (const f of highBranchFunctions) console.log(`  branches: ${f.file}:${f.line} ${f.name} (${f.branches} br)`);
}
if (emptyCatches > 0) {
  for (const [f, count] of emptyCatchByFile) console.log(`  empty catch: ${f} (${count})`);
}
if (commentViolations.length > 0) {
  for (const c of commentViolations.slice(0, 20)) console.log(`  comment: ${c.file}:${c.line} ${c.preview}`);
  if (commentViolations.length > 20) console.log(`  ... and ${commentViolations.length - 20} more comments`);
}
for (const s of oversizedSkills) console.log(`  oversized skill: skills/${s.name}/SKILL.md (${s.lines} > ${MAX_SKILL_LINES} lines)`);
for (const s of overlongAutoDesc) console.log(`  auto skill desc: skills/${s.name}/SKILL.md (${s.descriptionChars} chars; allowed 1..${MAX_AUTO_SKILL_DESC_CHARS})`);

const failures: string[] = [];
if (totalLines > MAX_TOTAL_SRC_LINES) failures.push(`Total src/ LOC ${totalLines} exceeds ${MAX_TOTAL_SRC_LINES}`);
if (highPressureFiles.length > MAX_HIGH_PRESSURE_FILES) failures.push(`High-pressure files ${highPressureFiles.length} exceeds ${MAX_HIGH_PRESSURE_FILES}`);
if (microFiles.length > MAX_MICRO_FILES) failures.push(`Micro-files (<${MIN_COHESIVE_FILE_LINES} LOC) ${microFiles.length} exceeds ${MAX_MICRO_FILES}`);
if (giantFunctions.length > MAX_GIANT_FUNCTIONS) failures.push(`Giant functions ${giantFunctions.length} exceeds ${MAX_GIANT_FUNCTIONS}`);
if (highBranchFunctions.length > MAX_HIGH_BRANCH_FUNCTIONS) failures.push(`High-branch functions ${highBranchFunctions.length} exceeds ${MAX_HIGH_BRANCH_FUNCTIONS}`);
if (emptyCatches > MAX_EMPTY_CATCHES) failures.push(`Empty catch {} blocks ${emptyCatches} exceeds ${MAX_EMPTY_CATCHES}`);
if (commentViolations.length > MAX_SRC_COMMENTS) failures.push(`Comments in src/ (${commentViolations.length}) exceed ${MAX_SRC_COMMENTS}`);
if (bundledSkills.length > MAX_BUNDLED_SKILLS) failures.push(`Bundled skills (${bundledSkills.length}) exceed ${MAX_BUNDLED_SKILLS}`);
if (autoSkills.length > MAX_AUTO_SKILLS) failures.push(`Auto-invocable bundled skills (${autoSkills.length}) exceed ${MAX_AUTO_SKILLS}`);
if (oversizedSkills.length > 0) failures.push(`Bundled skills exceed ${MAX_SKILL_LINES} lines: ${oversizedSkills.map((s) => s.name).join(", ")}`);
if (overlongAutoDesc.length > 0) failures.push(`Auto-invocable skill descriptions invalid (> ${MAX_AUTO_SKILL_DESC_CHARS} chars or empty): ${overlongAutoDesc.map((s) => s.name).join(", ")}`);

if (failures.length > 0) {
  for (const f of failures) console.error(`ERROR: ${f}`);
  process.exit(1);
}
console.log("Quality & Taste gate PASSED.");

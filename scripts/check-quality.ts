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

interface ClassMetric {
  file: string;
  name: string;
  fields: number;
  methods: number;
}

const srcDir = path.resolve(import.meta.dir, "..", "src");

// Ratchet ceilings captured and tightened during S1/S2 (2026-12-09). May only decrease, never increase!
const MAX_TOTAL_SRC_LINES = 40_880;    // down from 40,900 (actual: 40,875)
const MAX_HIGH_PRESSURE_FILES = 9;     // files >= 550 lines (down from 15 -> 9)
const MAX_GIANT_FUNCTIONS = 34;        // functions > 120 lines (down from 40 -> 34)
const MAX_HIGH_BRANCH_FUNCTIONS = 152; // functions > 25 branches (down from 160 -> 152)
const MAX_EMPTY_CATCHES = 26;          // empty catch {} blocks (slashed 138 -> 113 -> 25!)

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
    if (n !== fnNode && ts.isFunctionLike(n)) return; // do not double-count nested functions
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

const files = collectTsFiles(srcDir);
let totalLines = 0;
let emptyCatches = 0;
let moduleMutableContainers = 0;
const highPressureFiles: Array<{ file: string; lines: number }> = [];
const allFunctions: FunctionMetric[] = [];
const fatClasses: ClassMetric[] = [];
const emptyCatchByFile = new Map<string, number>();

for (const rel of files) {
  const full = path.join(srcDir, rel);
  const text = readFileSync(full, "utf8");
  const lines = text.split("\n").length;
  totalLines += lines;
  if (lines >= 550) highPressureFiles.push({ file: rel, lines });

  const sf = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      const isLet = (stmt.declarationList.flags & ts.NodeFlags.Let) !== 0;
      for (const decl of stmt.declarationList.declarations) {
        const initText = decl.initializer?.getText(sf) ?? "";
        if (isLet || /^new\s+(?:Map|Set)\b/.test(initText)) moduleMutableContainers += 1;
      }
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      emptyCatches += 1;
      emptyCatchByFile.set(rel, (emptyCatchByFile.get(rel) ?? 0) + 1);
    }
    if (ts.isClassDeclaration(node)) {
      let fields = 0;
      let methods = 0;
      for (const m of node.members) {
        if (ts.isPropertyDeclaration(m)) fields += 1;
        else if (ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m)) methods += 1;
      }
      if (fields >= 10) {
        fatClasses.push({ file: rel, name: node.name?.text ?? "<anon>", fields, methods });
      }
    }
    if (ts.isFunctionLike(node) && "body" in node && node.body && ts.isBlock(node.body)) {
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

const giantFunctions = allFunctions.filter((f) => f.lines > 120).sort((a, b) => b.lines - a.lines);
const highBranchFunctions = allFunctions.filter((f) => f.branches > 25).sort((a, b) => b.branches - a.branches);
const topEmptyCatchFiles = [...emptyCatchByFile.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
highPressureFiles.sort((a, b) => b.lines - a.lines);
fatClasses.sort((a, b) => b.fields - a.fields);

console.log("=== Code Quality & Taste Scorecard ===");
console.log(`Total src/ LOC:              ${totalLines} / ${MAX_TOTAL_SRC_LINES} (${files.length} files)`);
console.log(`High-pressure files (>=550): ${highPressureFiles.length} / ${MAX_HIGH_PRESSURE_FILES}`);
console.log(`Giant functions (>120 LOC):  ${giantFunctions.length} / ${MAX_GIANT_FUNCTIONS}`);
console.log(`High-branch fns (>25 br):    ${highBranchFunctions.length} / ${MAX_HIGH_BRANCH_FUNCTIONS}`);
console.log(`Empty catch {} blocks:       ${emptyCatches} / ${MAX_EMPTY_CATCHES}`);
console.log(`Fat classes (>=10 fields):   ${fatClasses.length} (${fatClasses.map((c) => `${c.name}=${c.fields}f`).join(", ") || "none"})`);
console.log(`Top-level mutable state:     ${moduleMutableContainers}`);

if (giantFunctions.length > 0) {
  console.log("\nTop giant functions (>120 LOC):");
  for (const f of giantFunctions.slice(0, 8)) {
    console.log(`  - ${f.file}:${f.line} ${f.name} (${f.lines} LOC, ${f.branches} branches)`);
  }
}
if (highBranchFunctions.length > 0) {
  console.log("\nTop branch-heavy functions (>25 branches):");
  for (const f of highBranchFunctions.slice(0, 8)) {
    console.log(`  - ${f.file}:${f.line} ${f.name} (${f.branches} branches, ${f.lines} LOC)`);
  }
}
if (topEmptyCatchFiles.length > 0) {
  console.log("\nTop empty catch {} files:");
  for (const [f, count] of topEmptyCatchFiles) {
    console.log(`  - ${f}: ${count}`);
  }
}

const failures: string[] = [];
if (totalLines > MAX_TOTAL_SRC_LINES) failures.push(`Total src/ LOC ${totalLines} exceeds ratchet ${MAX_TOTAL_SRC_LINES}`);
if (highPressureFiles.length > MAX_HIGH_PRESSURE_FILES) failures.push(`High-pressure files ${highPressureFiles.length} exceeds ratchet ${MAX_HIGH_PRESSURE_FILES}`);
if (giantFunctions.length > MAX_GIANT_FUNCTIONS) failures.push(`Giant functions ${giantFunctions.length} exceeds ratchet ${MAX_GIANT_FUNCTIONS}`);
if (highBranchFunctions.length > MAX_HIGH_BRANCH_FUNCTIONS) failures.push(`High-branch functions ${highBranchFunctions.length} exceeds ratchet ${MAX_HIGH_BRANCH_FUNCTIONS}`);
if (emptyCatches > MAX_EMPTY_CATCHES) failures.push(`Empty catch {} blocks ${emptyCatches} exceeds ratchet ${MAX_EMPTY_CATCHES}`);

if (failures.length > 0) {
  console.error("\nQuality & Taste gate FAILED:");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("\nQuality & Taste gate PASSED.");

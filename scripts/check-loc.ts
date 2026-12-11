import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const MAX_FILE_LINES = 450;
const WARN_LINE_LENGTH = 200;
const MAX_LONG_LINES_RATCHET = 40;
const STALE_V1_TOOL_RE = /\benhance_(?:flow_(?:start|status|steer|control)|handoff|mandate|job|role)\b/;
const PRIVATE_OMP_SUBPATH_RE = /^@oh-my-pi\/[^/]+\/.+/;

const ALLOWED_LAYERS: Record<string, ReadonlySet<string>> = {
  core: new Set(["core"]),
  runner: new Set(["core", "runner"]),
  host: new Set(["core", "runner", "host"]),
};

const repoRoot = path.resolve(import.meta.dir, "..");
const srcDir = path.join(repoRoot, "src");

function countFileLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r?\n$/, "").split(/\r?\n/);
}

function collectAstSpecifiers(sf: ts.SourceFile): { all: string[]; runtime: string[] } {
  const all = new Set<string>();
  const runtime = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      all.add(spec);
      const c = node.importClause;
      if (!c) runtime.add(spec);
      else if (!c.isTypeOnly) {
        const nb = c.namedBindings;
        const hasVal = nb ? (ts.isNamespaceImport(nb) || nb.elements.some((el) => !el.isTypeOnly)) : false;
        if (c.name || hasVal) runtime.add(spec);
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      all.add(spec);
      if (!node.isTypeOnly) {
        const ec = node.exportClause;
        if (!ec || ts.isNamespaceExport(ec) || ec.elements.some((el) => !el.isTypeOnly)) runtime.add(spec);
      }
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0]!)) {
      const isDyn = node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === "require");
      if (isDyn) {
        all.add(node.arguments[0]!.text);
        runtime.add(node.arguments[0]!.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { all: [...all], runtime: [...runtime] };
}

function resolveSrcTarget(fromFull: string, spec: string): string {
  const abs = path.resolve(path.dirname(fromFull), spec);
  let rel = path.relative(srcDir, abs).replaceAll(path.sep, "/");
  if (!rel.endsWith(".ts") && existsSync(`${abs}.ts`)) rel = `${rel}.ts`;
  return rel;
}

function collectExtFiles(dir: string, ext: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (cur: string): void => {
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith(ext)) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

const files = collectExtFiles(srcDir, ".ts").map((f) => path.relative(srcDir, f).replaceAll(path.sep, "/"));
let totalLines = 0;
let longLines = 0;
const layerLines: Record<string, number> = {};
const violations: string[] = [];
const runtimeEdges = new Map<string, string[]>();

for (const relFile of files) {
  const fullPath = path.join(srcDir, relFile);
  const text = readFileSync(fullPath, "utf8");
  const rawLines = countFileLines(text);
  const lines = rawLines.length;
  totalLines += lines;
  for (const line of rawLines) {
    if (line.length > WARN_LINE_LENGTH) longLines += 1;
  }

  const isRootFile = !relFile.includes("/");
  const bucket = isRootFile ? "entry" : relFile.split("/", 1)[0]!;
  layerLines[bucket] = (layerLines[bucket] ?? 0) + lines;

  const sf = ts.createSourceFile(fullPath, text, ts.ScriptTarget.Latest, false);
  const { all: specs, runtime: runtimeSpecs } = collectAstSpecifiers(sf);

  if (STALE_V1_TOOL_RE.test(text)) {
    violations.push(`${relFile}: references removed v1 enhance_* tool identifier`);
  }
  if (lines > MAX_FILE_LINES) {
    violations.push(`${relFile}: ${lines} lines exceeds per-file limit (${MAX_FILE_LINES})`);
  }

  for (const spec of specs) {
    if (PRIVATE_OMP_SUBPATH_RE.test(spec)) {
      violations.push(`${relFile}: contains forbidden private @oh-my-pi/* subpath import (${spec})`);
    } else if (!spec.startsWith(".") && !spec.startsWith("node:")) {
      violations.push(`${relFile}: forbidden external runtime dependency "${spec}" (only node:* allowed in src/)`);
    } else if (spec.startsWith(".")) {
      const targetRel = resolveSrcTarget(fullPath, spec);
      if (targetRel.startsWith("..")) {
        violations.push(`${relFile}: relative import escapes src/ (${spec})`);
      }
    }
  }

  if (isRootFile) {
    if (relFile !== "entry.ts") {
      violations.push(`${relFile}: stray root file in src/ (only src/entry.ts is allowed)`);
    }
  } else {
    const allowedTargets = ALLOWED_LAYERS[bucket];
    if (!allowedTargets) {
      violations.push(`${relFile}: unknown v2 architecture layer "${bucket}" (expected core|runner|host)`);
    } else {
      for (const spec of specs) {
        if (!spec.startsWith(".")) continue;
        const targetRel = resolveSrcTarget(fullPath, spec);
        if (targetRel.startsWith("..")) continue;
        if (!targetRel.includes("/")) {
          violations.push(`${relFile}: layer "${bucket}" cannot import root file "${targetRel}"`);
          continue;
        }
        const targetLayer = targetRel.split("/", 1)[0]!;
        if (!allowedTargets.has(targetLayer)) {
          violations.push(`${relFile}: forbidden layer import "${bucket}" -> "${targetLayer}" (${spec})`);
        }
      }
    }
  }

  const deps = new Set<string>();
  for (const spec of runtimeSpecs) {
    if (!spec.startsWith(".")) continue;
    const targetRel = resolveSrcTarget(fullPath, spec);
    if (targetRel.endsWith(".ts") && !targetRel.startsWith("..")) deps.add(targetRel);
  }
  runtimeEdges.set(relFile, [...deps]);
  console.log(`  ${relFile.padEnd(30)} ${String(lines).padStart(4)} lines`);
}

const layerSummary = Object.entries(layerLines)
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([k, v]) => `${k}=${v}`)
  .join(" · ");
console.log(`By layer: ${layerSummary}`);
console.log(
  `Total src/ lines: ${totalLines} (max per file: ${MAX_FILE_LINES}, lines >${WARN_LINE_LENGTH} chars: ${longLines}/${MAX_LONG_LINES_RATCHET})`,
);

if (longLines > MAX_LONG_LINES_RATCHET) {
  violations.push(
    `Lines exceeding ${WARN_LINE_LENGTH} chars (${longLines}) exceed ratchet (${MAX_LONG_LINES_RATCHET}).`,
  );
}

// Enforce acyclic runtime module graph across src/ (including self-import cycles).
{
  let idx = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const sccs: string[][] = [];
  const strongConnect = (v: string): void => {
    index.set(v, idx);
    low.set(v, idx);
    idx += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of runtimeEdges.get(v) ?? []) {
      if (!index.has(w)) {
        strongConnect(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, index.get(w)!));
      }
    }
    if (low.get(v) === index.get(v)) {
      const comp: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1 || (comp.length === 1 && (runtimeEdges.get(comp[0]!) ?? []).includes(comp[0]!))) {
        sccs.push(comp.sort());
      }
    }
  };
  for (const v of runtimeEdges.keys()) if (!index.has(v)) strongConnect(v);
  console.log(`Runtime import cycles (SCCs > 1): ${sccs.length}`);
  for (const scc of sccs) {
    violations.push(`Runtime import cycle (${scc.length} files): ${scc.join(" <-> ")}`);
  }
}

for (const skillFile of collectExtFiles(path.join(repoRoot, "skills"), ".md")) {
  const rel = path.relative(repoRoot, skillFile).replaceAll(path.sep, "/");
  if (STALE_V1_TOOL_RE.test(readFileSync(skillFile, "utf8"))) {
    violations.push(`${rel}: references removed v1 enhance_* tool identifier`);
  }
}

if (violations.length > 0) {
  for (const v of violations) console.error(`ERROR: ${v}`);
  process.exit(1);
}

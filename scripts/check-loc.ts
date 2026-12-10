import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const MAX_FILE_LINES = 450;
const WARN_LINE_LENGTH = 200;
const MAX_LONG_LINES_RATCHET = 40;
const STALE_V1_TOOL_RE = /\benhance_(?:flow_(?:start|status|steer|control)|handoff|mandate|job|role)\b/;
const PRIVATE_OMP_IMPORT =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']@oh-my-pi\/[^"']+\/[^"']+["']/;
const RELATIVE_SPECIFIER =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](\.[^"']+)["']/g;

const ALLOWED_LAYERS: Record<string, ReadonlySet<string>> = {
  core: new Set(["core"]),
  runner: new Set(["core", "runner"]),
  host: new Set(["core", "runner", "host"]),
};

const repoRoot = path.resolve(import.meta.dir, "..");
const srcDir = path.join(repoRoot, "src");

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

for (const relFile of files) {
  const fullPath = path.join(srcDir, relFile);
  const text = readFileSync(fullPath, "utf8");
  const rawLines = text.split("\n");
  const lines = rawLines.length;
  totalLines += lines;
  for (const line of rawLines) {
    if (line.length > WARN_LINE_LENGTH) longLines += 1;
  }

  const isRootFile = !relFile.includes("/");
  const bucket = isRootFile ? "entry" : relFile.split("/", 1)[0]!;
  layerLines[bucket] = (layerLines[bucket] ?? 0) + lines;

  if (PRIVATE_OMP_IMPORT.test(text)) {
    violations.push(`${relFile}: contains forbidden private @oh-my-pi/* subpath import`);
  }
  if (STALE_V1_TOOL_RE.test(text)) {
    violations.push(`${relFile}: references removed v1 enhance_* tool identifier`);
  }
  if (lines > MAX_FILE_LINES) {
    violations.push(`${relFile}: ${lines} lines exceeds per-file limit (${MAX_FILE_LINES})`);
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
      for (const match of text.matchAll(RELATIVE_SPECIFIER)) {
        const spec = match[1]!;
        const targetRel = path.relative(srcDir, path.resolve(path.dirname(fullPath), spec)).replaceAll(path.sep, "/");
        if (targetRel.startsWith("..")) {
          violations.push(`${relFile}: relative import escapes src/ (${spec})`);
          continue;
        }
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

// Enforce acyclic runtime module graph across src/ (excluding type-only imports/re-exports).
{
  const runtimeEdges = new Map<string, string[]>();
  for (const relFile of files) {
    const fullPath = path.join(srcDir, relFile);
    const sf = ts.createSourceFile(fullPath, readFileSync(fullPath, "utf8"), ts.ScriptTarget.Latest, false);
    const deps = new Set<string>();
    const addSpec = (spec: string): void => {
      if (!spec.startsWith(".")) return;
      const targetRel = path.relative(srcDir, path.resolve(path.dirname(fullPath), spec)).replaceAll(path.sep, "/");
      if (targetRel.endsWith(".ts") && !targetRel.startsWith("..")) deps.add(targetRel);
    };
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const clause = stmt.importClause;
        if (!clause) { addSpec(stmt.moduleSpecifier.text); continue; }
        if (clause.isTypeOnly) continue;
        const nb = clause.namedBindings;
        const hasValueNamed = nb
          ? (ts.isNamespaceImport(nb) ? true : nb.elements.some((el) => !el.isTypeOnly))
          : false;
        if (clause.name || hasValueNamed) addSpec(stmt.moduleSpecifier.text);
      } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        if (stmt.isTypeOnly) continue;
        const ec = stmt.exportClause;
        if (!ec || ts.isNamespaceExport(ec) || ec.elements.some((el) => !el.isTypeOnly)) {
          addSpec(stmt.moduleSpecifier.text);
        }
      }
    }
    runtimeEdges.set(relFile, [...deps]);
  }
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
      if (comp.length > 1) sccs.push(comp.sort());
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

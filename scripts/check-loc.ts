import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { checkRoleExitSatisfiability } from "../src/core/authority.ts";
import { parseRoleYaml } from "../src/roles/loader.ts";

const MAX_FILE_LINES = 600;
const WARN_LINE_LENGTH = 200;
const MAX_LONG_LINES_RATCHET = 480; // Ratcheted after Wave 3; may only decrease, never increase
const STALE_FLOW_CWD_PROMPT_RE = /enhance_flow_(?:start|status|steer|control)\([^)\n]*\bcwd=/;
const LEGACY_DELEGATED_ROLE_RE = /\bresolveDelegatedRole\b/;
const DOMAIN_VERIFIER_CORE_FILES = new Set([
  "entry.ts",
  "flow/handoff.ts",
  "flow/handoff-coverage.ts",
  "flow/stage-runner.ts",
  "flow/orchestrator.ts",
  "omp/tools.ts",
]);
const DOMAIN_VERIFIER_IMPL_FILES = new Set([
  "flow/algo-evidence.ts",
  "flow/ppm-verifier.ts",
  "flow/media-check.ts",
]);
const PRIVATE_OMP_IMPORT =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']@oh-my-pi\/[^"']+\/[^"']+["']/;
const RELATIVE_SPECIFIER =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](\.[^"']+)["']/g;
const DIRECT_PERMISSIONS_FIELD_RE =
  /\bpermissions\.(?:tools|capabilities|denyTools|writable|protected|dispatch|mcp|transcriptScope)\b/;
const AUTHORITY_PERMISSION_ALLOWLIST = new Set([
  "core/authority.ts",
  "core/capabilities.ts",
  "core/fs.ts",
  "core/glob-scope.ts",
  "core/policy.ts",
  "core/scope.ts",
  "roles/loader.ts",
  "roles/serializer.ts",
  "ui/role-draft.ts",
  "ui/role-permissions.ts",
  "ui/role-studio.ts",
]);

const ALLOWED_LAYERS: Record<string, ReadonlySet<string>> = {
  core: new Set(["core"]),
  roles: new Set(["core", "roles"]),
  jobs: new Set(["core", "jobs"]),
  flow: new Set(["core", "roles", "jobs", "flow"]),
  ui: new Set(["core", "roles", "flow", "ui"]),
  omp: new Set(["core", "roles", "jobs", "flow", "ui", "omp"]),
};

const srcDir = path.resolve(import.meta.dir, "..", "src");
const allowLegacyFlat = process.env.ALLOW_LEGACY_FLAT === "1";

function collectTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        results.push(path.relative(srcDir, fullPath).replaceAll(path.sep, "/"));
      }
    }
  };
  walk(dir);
  return results.sort();
}

const files = collectTsFiles(srcDir);
let totalLines = 0;
let longLines = 0;
const layerLines: Record<string, number> = {};
const violations: string[] = [];

for (const relFile of files) {
  const fullPath = path.join(srcDir, relFile);
  const text = readFileSync(fullPath, "utf8");
  const rawLines = text.split("\n");
  const lines = rawLines.length;
  for (const l of rawLines) {
    if (l.length > WARN_LINE_LENGTH) longLines += 1;
  }
  const isRootFile = !relFile.includes("/");
  const isLegacyFlat = isRootFile && relFile !== "entry.ts";

  if (!allowLegacyFlat || !isLegacyFlat) {
    totalLines += lines;
    const bucket = isRootFile ? "entry" : relFile.split("/", 1)[0]!;
    layerLines[bucket] = (layerLines[bucket] ?? 0) + lines;
  }

  if (PRIVATE_OMP_IMPORT.test(text)) {
    violations.push(`${relFile}: contains forbidden private @oh-my-pi/* subpath import`);
  }
  if (!AUTHORITY_PERMISSION_ALLOWLIST.has(relFile) && DIRECT_PERMISSIONS_FIELD_RE.test(text)) {
    violations.push(`${relFile}: reads role.permissions.* directly; use src/core/authority.ts instead`);
  }
  if ((relFile.startsWith("omp/") || relFile.startsWith("roles/")) && STALE_FLOW_CWD_PROMPT_RE.test(text)) {
    violations.push(`${relFile}: references removed cwd= parameter on enhance_flow_* tool instruction`);
  }
  if (!relFile.startsWith("core/") && LEGACY_DELEGATED_ROLE_RE.test(text)) {
    violations.push(`${relFile}: calls legacy resolveDelegatedRole directly; use compileDelegatedAuthority from src/core/authority.ts instead`);
  }

  if (isRootFile) {
    if (relFile !== "entry.ts") {
      if (!allowLegacyFlat) {
        violations.push(`${relFile}: stray root file in src/ (only src/entry.ts is allowed)`);
      }
    } else {
      if (!allowLegacyFlat && lines > MAX_FILE_LINES) {
        violations.push(`${relFile}: ${lines} lines exceeds per-file limit (${MAX_FILE_LINES})`);
      }
      for (const match of text.matchAll(RELATIVE_SPECIFIER)) {
        const spec = match[1]!;
        const targetRel = path.relative(srcDir, path.resolve(path.dirname(fullPath), spec)).replaceAll(path.sep, "/");
        if ((DOMAIN_VERIFIER_CORE_FILES.has(relFile) || relFile.startsWith("omp/")) && DOMAIN_VERIFIER_IMPL_FILES.has(targetRel)) {
          violations.push(
            `${relFile}: imports domain verifier "${targetRel}" directly; route through src/flow/domain-verifiers.ts instead`,
          );
        }
      }
    }
  } else {
    const layer = relFile.split("/", 1)[0]!;
    const allowedTargets = ALLOWED_LAYERS[layer];
    if (!allowedTargets) {
      violations.push(`${relFile}: unknown architecture layer "${layer}"`);
    } else {
      if (lines > MAX_FILE_LINES) {
        violations.push(`${relFile}: ${lines} lines exceeds per-file limit (${MAX_FILE_LINES})`);
      }
      for (const match of text.matchAll(RELATIVE_SPECIFIER)) {
        const spec = match[1]!;
        const resolved = path.resolve(path.dirname(fullPath), spec);
        const targetRel = path.relative(srcDir, resolved).replaceAll(path.sep, "/");
        if (targetRel.startsWith("..")) {
          violations.push(`${relFile}: relative import escapes src/ (${spec})`);
          continue;
        }
        if (!targetRel.includes("/")) {
          violations.push(`${relFile}: layer "${layer}" cannot import root file "${targetRel}"`);
          continue;
        }
        const targetLayer = targetRel.split("/", 1)[0]!;
        if (!allowedTargets.has(targetLayer)) {
          violations.push(`${relFile}: forbidden layer import "${layer}" -> "${targetLayer}" (${spec})`);
        }
        if ((DOMAIN_VERIFIER_CORE_FILES.has(relFile) || relFile.startsWith("omp/")) && DOMAIN_VERIFIER_IMPL_FILES.has(targetRel)) {
          violations.push(
            `${relFile}: imports domain verifier "${targetRel}" directly; route through src/flow/domain-verifiers.ts instead`,
          );
        }
      }
    }
  }

  console.log(`  ${relFile.padEnd(32)} ${String(lines).padStart(4)} lines`);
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
    `Lines exceeding ${WARN_LINE_LENGTH} chars (${longLines}) regressed above ratchet (${MAX_LONG_LINES_RATCHET}); format readable multi-line code instead of cramming single lines.`,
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

// Validate all built-in role YAML specs parse cleanly and satisfy exit/permission contracts.
const repoRoot = path.resolve(import.meta.dir, "..");
const rolesDir = path.join(repoRoot, "roles");
const collectExtFiles = (dir: string, ext: string): string[] => {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (cur: string): void => {
    for (const e of readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.endsWith(ext)) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
};
for (const roleFile of collectExtFiles(rolesDir, ".yaml")) {
  const rel = path.relative(repoRoot, roleFile).replaceAll(path.sep, "/");
  try {
    const role = parseRoleYaml(readFileSync(roleFile, "utf8"), "builtin", roleFile);
    const sat = checkRoleExitSatisfiability(role);
    if (!sat.ok) violations.push(`${rel}: unsatisfiable role contract: ${sat.reasons.join("; ")}`);
  } catch (err) {
    violations.push(`${rel}: failed to parse built-in role YAML: ${err instanceof Error ? err.message : String(err)}`);
  }
}
for (const skillFile of collectExtFiles(path.join(repoRoot, "skills"), ".md")) {
  const rel = path.relative(repoRoot, skillFile).replaceAll(path.sep, "/");
  if (STALE_FLOW_CWD_PROMPT_RE.test(readFileSync(skillFile, "utf8"))) {
    violations.push(`${rel}: references removed cwd= parameter on enhance_flow_* tool instruction`);
  }
}

if (violations.length > 0) {
  for (const v of violations) console.error(`ERROR: ${v}`);
  process.exit(1);
}

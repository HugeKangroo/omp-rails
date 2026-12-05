import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { canRoleDispatch, DEFAULT_READONLY_TOOLS, isInternalRole } from "../core/policy.ts";
import { resolveDefaultGlobalRolesDir } from "../core/settings.ts";
import type { RoleLoadDiagnostic, RoleSource, RoleSpec } from "../core/types.ts";
import { formatYamlScalar, parseRoleYaml, ROLE_ID_PATTERN, ROLE_THINKING_LEVELS, serializeRoleYaml } from "./serializer.ts";

export { canRoleDispatch, formatYamlScalar, isInternalRole, parseRoleYaml, ROLE_ID_PATTERN, ROLE_THINKING_LEVELS, serializeRoleYaml };

const DEFAULT_BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "..", "..", "roles");

export interface DiscoverRolesOptions {
  cwd: string; globalRolesDir?: string; builtinRolesDir?: string;
  profile?: string; isProjectTrusted?: boolean; strict?: boolean;
}

function safeStatIsFile(filePath: string): boolean {
  try { return statSync(filePath).isFile(); } catch { return false; }
}

function listYamlEntries(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => /\.ya?ml$/i.test(entry.name) && (entry.isFile() || (entry.isSymbolicLink() && safeStatIsFile(path.join(dir, entry.name)))))
      .map((entry) => entry.name);
  } catch { return []; }
}

function findExactRoleFiles(dir: string, id: string): string[] {
  return listYamlEntries(dir).filter((name) => name === `${id}.yaml` || name === `${id}.yml`).map((name) => path.join(dir, name));
}

function findCaseCollidingFiles(dir: string, id: string): string[] {
  const lowerYaml = `${id.toLowerCase()}.yaml`, lowerYml = `${id.toLowerCase()}.yml`;
  return listYamlEntries(dir)
    .filter((name) => { const low = name.toLowerCase(); return (low === lowerYaml || low === lowerYml) && name !== `${id}.yaml` && name !== `${id}.yml`; })
    .map((name) => path.join(dir, name));
}

function sortRoleFilesYamlPreferred(files: readonly string[]): string[] {
  return [...files].sort((left, right) => {
    const ls = left.replace(/\.ya?ml$/i, ""), rs = right.replace(/\.ya?ml$/i, "");
    return ls !== rs ? ls.localeCompare(rs) : (/\.yaml$/i.test(left) ? 1 : 0) - (/\.yaml$/i.test(right) ? 1 : 0);
  });
}

function writeAtomicUtf8(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}`;
  writeFileSync(tmpPath, content, "utf8"); renameSync(tmpPath, filePath);
}

export function inferRoleSource(targetDir: string, globalRolesDir?: string): RoleSource {
  const resolvedTarget = path.resolve(targetDir);
  if (globalRolesDir && resolvedTarget === path.resolve(globalRolesDir)) return "global";
  return resolvedTarget.replaceAll(path.sep, "/").endsWith("/.omp/roles") ? "project" : "global";
}

function listPackDirs(baseDir: string): Array<{ pack: string; dir: string }> {
  const packsRoot = path.join(baseDir, "packs");
  if (!existsSync(packsRoot)) return [];
  try {
    return readdirSync(packsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && ROLE_ID_PATTERN.test(e.name))
      .map((e) => ({ pack: e.name.toLowerCase(), dir: path.join(packsRoot, e.name) }))
      .sort((a, b) => a.pack.localeCompare(b.pack));
  } catch { return []; }
}

export function discoverRolesWithDiagnostics(options: DiscoverRolesOptions): { roles: Map<string, RoleSpec>; diagnostics: RoleLoadDiagnostic[] } {
  const builtinDir = options.builtinRolesDir ?? DEFAULT_BUILTIN_ROLES_DIR;
  const globalDir = options.globalRolesDir ?? resolveDefaultGlobalRolesDir(options.profile);
  const projectDir = path.join(options.cwd, ".omp", "roles");
  const roles = new Map<string, RoleSpec>(), diagnostics: RoleLoadDiagnostic[] = [];
  const tiers: Array<[string, RoleSource, string | undefined]> = [
    [builtinDir, "builtin", undefined],
    ...listPackDirs(builtinDir).map(({ pack, dir }): [string, RoleSource, string] => [dir, "builtin", pack]),
    [globalDir, "global", undefined],
    ...listPackDirs(globalDir).map(({ pack, dir }): [string, RoleSource, string] => [dir, "global", pack]),
  ];
  if (options.isProjectTrusted === false) {
    const untrustedFiles = [...listYamlEntries(projectDir), ...listPackDirs(projectDir).flatMap(({ dir }) => listYamlEntries(dir))];
    if (untrustedFiles.length > 0) diagnostics.push({ filePath: projectDir, source: "project", error: `Skipped ${untrustedFiles.length} project role file(s) in ${projectDir} because workspace is not trusted.` });
  } else {
    tiers.push([projectDir, "project", undefined], ...listPackDirs(projectDir).map(({ pack, dir }): [string, RoleSource, string] => [dir, "project", pack]));
  }

  for (const [dir, source, inferredPack] of tiers) {
    const seenStems = new Set<string>();
    for (const file of sortRoleFilesYamlPreferred(listYamlEntries(dir))) {
      const filePath = path.join(dir, file), stem = file.replace(/\.ya?ml$/i, "");
      if (seenStems.has(stem)) diagnostics.push({ filePath, source, error: `Duplicate role definition for "${stem}" (.yaml and .yml both exist in ${dir}); ".yaml" takes precedence.` });
      seenStems.add(stem);
      try {
        const parsed = parseRoleYaml(readFileSync(filePath, "utf8"), source, filePath);
        const role = inferredPack && !parsed.pack ? { ...parsed, pack: inferredPack } : parsed;
        roles.set(role.id, role);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (options.strict || source === "builtin") throw new Error(`Failed to load role ${filePath}: ${detail}`);
        diagnostics.push({ roleId: stem, filePath, source, error: detail });
      }
    }
  }
  return { roles, diagnostics };
}
export const discoverRoles = (options: DiscoverRolesOptions): Map<string, RoleSpec> => discoverRolesWithDiagnostics(options).roles;
export function listUserVisibleRoles(roles: ReadonlyMap<string, RoleSpec>): RoleSpec[] {
  const rank = (r: RoleSpec): number => (canRoleDispatch(r) ? 0 : !r.pack ? (r.source === "builtin" ? 1 : 2) : 3);
  return [...roles.values()].filter((role) => !isInternalRole(role)).sort((left, right) => {
    const diff = rank(left) - rank(right);
    if (diff !== 0) return diff;
    if (left.pack !== right.pack) return (left.pack ?? "").localeCompare(right.pack ?? "");
    return left.id.localeCompare(right.id);
  });
}
export function listDefaultActiveRoles(roles: ReadonlyMap<string, RoleSpec>, enabledPacks?: readonly string[]): RoleSpec[] {
  const enabled = new Set((enabledPacks ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean));
  return listUserVisibleRoles(roles).filter((r) => !r.pack || enabled.has(r.pack.toLowerCase()));
}
export function listAvailableBuiltinPacks(roles: ReadonlyMap<string, RoleSpec>): Array<{ pack: string; roles: RoleSpec[] }> {
  const byPack = new Map<string, RoleSpec[]>();
  for (const r of listUserVisibleRoles(roles)) {
    if (!r.pack) continue;
    byPack.set(r.pack, [...(byPack.get(r.pack) ?? []), r]);
  }
  return [...byPack.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([pack, list]) => ({ pack, roles: list }));
}
export function saveRoleSpec(role: Omit<RoleSpec, "source" | "filePath" | "contentSha256">, targetDir: string, options?: { globalRolesDir?: string }): RoleSpec {
  const filePath = path.join(targetDir, `${role.id}.yaml`), source = inferRoleSource(targetDir, options?.globalRolesDir);
  const yamlText = serializeRoleYaml(role), validated = parseRoleYaml(yamlText, source, filePath);
  mkdirSync(targetDir, { recursive: true });
  for (const colliding of findCaseCollidingFiles(targetDir, role.id)) rmSync(colliding, { force: true });
  const siblingYml = path.join(targetDir, `${role.id}.yml`);
  for (const exact of findExactRoleFiles(targetDir, role.id)) if (exact === siblingYml) rmSync(exact, { force: true });
  writeAtomicUtf8(filePath, yamlText);
  return validated;
}
export function hasBuiltinRole(id: string, builtinRolesDir?: string): boolean {
  const dir = builtinRolesDir ?? DEFAULT_BUILTIN_ROLES_DIR;
  if (findExactRoleFiles(dir, id).length > 0) return true;
  return listPackDirs(dir).some((p) => findExactRoleFiles(p.dir, id).length > 0);
}
export function resetRoleOverride(input: { id: string; targetDir: string }): boolean {
  let removed = false;
  for (const candidate of findExactRoleFiles(input.targetDir, input.id)) { rmSync(candidate, { force: true }); removed = true; }
  return removed;
}
export function cloneRoleSpec(input: {
  sourceRole: RoleSpec; newId: string; description?: string; targetDir: string; globalRolesDir?: string; overwrite?: boolean;
}): { filePath: string; role: RoleSpec; source: RoleSource } {
  if (!ROLE_ID_PATTERN.test(input.newId)) throw new Error(`Invalid role id "${input.newId}"`);
  const existingExact = findExactRoleFiles(input.targetDir, input.newId), existingCase = findCaseCollidingFiles(input.targetDir, input.newId);
  if ((existingExact.length > 0 || existingCase.length > 0) && !input.overwrite) {
    throw new Error(`Role file already exists: ${existingExact[0] ?? existingCase[0] ?? path.join(input.targetDir, `${input.newId}.yaml`)}`);
  }
  const s = input.sourceRole, trimmedDesc = input.description?.trim() ?? "", desc = trimmedDesc || s.description;
  const saved = saveRoleSpec({
    id: input.newId, name: trimmedDesc || `${s.name} (copy)`, description: desc,
    ...(s.model !== undefined ? { model: s.model } : {}), ...(s.thinking !== undefined ? { thinking: s.thinking } : {}),
    ...(s.tier !== undefined ? { tier: s.tier } : {}),
    ...(s.independentVerification !== undefined ? { independentVerification: s.independentVerification } : {}),
    stance: s.stance, method: [...s.method],
    permissions: {
      ...(s.permissions.capabilities ? { capabilities: [...s.permissions.capabilities] } : {}),
      ...(s.permissions.tools ? { tools: [...s.permissions.tools] } : {}),
      ...(s.permissions.denyTools ? { denyTools: [...s.permissions.denyTools] } : {}),
      ...(s.permissions.writable ? { writable: [...s.permissions.writable] } : {}),
      ...(s.permissions.protected ? { protected: [...s.permissions.protected] } : {}),
      ...(s.permissions.dispatch !== undefined ? { dispatch: s.permissions.dispatch } : {}),
      ...(s.permissions.mcp !== undefined ? { mcp: s.permissions.mcp } : {}),
    },
    exit: {
      requireToolEvidence: s.exit.requireToolEvidence,
      ...(s.exit.requiredTools ? { requiredTools: [...s.exit.requiredTools] } : {}),
      ...(s.exit.requiredArtifacts ? { requiredArtifacts: [...s.exit.requiredArtifacts] } : {}),
      ...(s.exit.requiredChecks ? { requiredChecks: [...s.exit.requiredChecks] } : {}),
      ...(s.exit.expectedCoverage ? { expectedCoverage: structuredClone(s.exit.expectedCoverage) } : {}),
      ...(s.exit.evidenceContracts ? { evidenceContracts: structuredClone(s.exit.evidenceContracts) } : {}),
      ...(s.exit.checkAssertions ? { checkAssertions: structuredClone(s.exit.checkAssertions) } : {}),
      ...(s.exit.requireTestExecution !== undefined ? { requireTestExecution: s.exit.requireTestExecution } : {}),
      ...(s.exit.requireCommandVerification !== undefined ? { requireCommandVerification: s.exit.requireCommandVerification } : {}),
      ...(s.exit.requireAlgoDeliverables !== undefined ? { requireAlgoDeliverables: s.exit.requireAlgoDeliverables } : {}),
      criteria: [...s.exit.criteria],
    },
    ...(s.workflow ? { workflow: structuredClone(s.workflow) } : {}),
  }, input.targetDir, { globalRolesDir: input.globalRolesDir });
  return { filePath: saved.filePath, role: saved, source: saved.source };
}
export function deleteCustomRole(input: { id: string; cwd: string; globalRolesDir?: string; builtinRolesDir?: string; profile?: string; scope?: "project" | "global" }): string[] {
  if (hasBuiltinRole(input.id, input.builtinRolesDir)) throw new Error(`Built-in role "${input.id}" cannot be deleted.`);
  const globalDir = input.globalRolesDir ?? resolveDefaultGlobalRolesDir(input.profile), projectDir = path.join(input.cwd, ".omp", "roles");
  const dirs = input.scope === "project" ? [projectDir] : input.scope === "global" ? [globalDir] : [projectDir, globalDir];
  const deleted: string[] = [];
  for (const dir of dirs) {
    for (const candidate of findExactRoleFiles(dir, input.id)) { rmSync(candidate, { force: true }); deleted.push(candidate); }
    if (!input.scope && deleted.length > 0) break;
  }
  if (deleted.length === 0) throw new Error(`Custom role "${input.id}" not found${input.scope ? ` in ${input.scope} scope` : ""}.`);
  return deleted;
}
export function scaffoldRoleFile(input: {
  id: string; description: string; targetDir: string; globalRolesDir?: string; readOnly?: boolean; overwrite?: boolean; model?: string;
}): { filePath: string; role: RoleSpec; source: RoleSource } {
  if (!ROLE_ID_PATTERN.test(input.id)) throw new Error(`Invalid role id "${input.id}"`);
  const filePath = path.join(input.targetDir, `${input.id}.yaml`);
  const existingExact = findExactRoleFiles(input.targetDir, input.id), existingCase = findCaseCollidingFiles(input.targetDir, input.id);
  if ((existingExact.length > 0 || existingCase.length > 0) && !input.overwrite) {
    throw new Error(`Role file already exists: ${existingExact[0] ?? existingCase[0] ?? filePath} (pass overwrite: true to replace it)`);
  }
  const purpose = input.description.trim().replace(/\s+/g, " ") || input.id, trimmedModel = input.model?.trim();
  const lines = [
    "# Generated by omp-enhance. Refine stance, method, permissions and exit criteria.",
    `id: ${formatYamlScalar(input.id)}`, `name: ${JSON.stringify(purpose)}`, `description: ${JSON.stringify(purpose)}`,
    ...(trimmedModel && trimmedModel !== "inherit" ? [`model: ${JSON.stringify(trimmedModel)}`] : []),
    "stance: |2",
    "  以真实证据与最小可验证变更为先：先核对真实上下文与输入，再实施最小变更；",
    "  不把“已编写”等同于“已验证”，不擅自放宽原始验收标准。",
    "method:", "  - 对齐目标、硬约束与验收标准", "  - 阅读真实代码与数据，实施最小且可验证的变更", "  - 运行对应验证命令并如实汇总产物与未测边界",
    ...(input.readOnly ? ["permissions:", `  tools: [${DEFAULT_READONLY_TOOLS.map((t) => JSON.stringify(t)).join(", ")}]`, "  writable: []", '  protected: ["**"]'] : []),
    "# exit:", "#   require_tool_evidence: true",
    "#   check_assertions:", "#     - { id: score, file_path: metrics.json, field: eval.score, op: gte, value: 0.9 }",
    "#   criteria:", "#     - 核心验收条件均有真实执行记录支撑",
  ];
  const yamlText = `${lines.join("\n")}\n`, source = inferRoleSource(input.targetDir, input.globalRolesDir);
  const validated = parseRoleYaml(yamlText, source, filePath);
  mkdirSync(input.targetDir, { recursive: true });
  for (const colliding of existingCase) rmSync(colliding, { force: true });
  for (const exact of existingExact) if (exact !== filePath) rmSync(exact, { force: true });
  writeAtomicUtf8(filePath, yamlText);
  return { filePath, role: validated, source };
}

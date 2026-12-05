import { readFileSync } from "node:fs";
import { roleDefinitions, roleDirectories, listYamlEntries, sortRoleFilesYamlPreferred } from "./role-files.ts";
import { removeRole, writeRole, type RoleGuard } from "./role-write.ts";
export { inferRoleSource } from "./role-files.ts";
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

export function discoverRolesWithDiagnostics(options: DiscoverRolesOptions): { roles: Map<string, RoleSpec>; diagnostics: RoleLoadDiagnostic[] } {
  const builtinDir = options.builtinRolesDir ?? DEFAULT_BUILTIN_ROLES_DIR;
  const globalDir = options.globalRolesDir ?? resolveDefaultGlobalRolesDir(options.profile);
  const projectDir = path.join(options.cwd, ".omp", "roles");
  const roles = new Map<string, RoleSpec>(), diagnostics: RoleLoadDiagnostic[] = [];
  const tier = (base: string, source: RoleSource) => roleDirectories(base).map(({ dir, pack }) => ({ dir, source, pack }));
  const tiers = [...tier(builtinDir, "builtin"), ...tier(globalDir, "global")];
  if (options.isProjectTrusted === false) {
    const untrustedFiles = roleDirectories(projectDir).flatMap(({ dir }) => listYamlEntries(dir));
    if (untrustedFiles.length > 0) diagnostics.push({ filePath: projectDir, source: "project", error: `Skipped ${untrustedFiles.length} project role file(s) in ${projectDir} because workspace is not trusted.` });
  } else {
    tiers.push(...tier(projectDir, "project"));
  }

  for (const { dir, source, pack: inferredPack } of tiers) {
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
export function saveRoleSpec(
  role: Omit<RoleSpec, "source" | "filePath" | "contentSha256">, targetDir: string,
  options?: { globalRolesDir?: string; guard?: RoleGuard; overwrite?: boolean },
): RoleSpec {
  return writeRole(role.id, targetDir, serializeRoleYaml(role), options);
}
export function hasBuiltinRole(id: string, builtinRolesDir?: string): boolean {
  return roleDefinitions(builtinRolesDir ?? DEFAULT_BUILTIN_ROLES_DIR, id).length > 0;
}
export function resetRoleOverride(input: { id: string; targetDir: string; guard?: RoleGuard }): boolean {
  return Boolean(removeRole(input.id, input.targetDir, input.guard));
}
export function cloneRoleSpec(input: {
  sourceRole: RoleSpec; newId: string; description?: string; targetDir: string; globalRolesDir?: string; overwrite?: boolean; guard?: RoleGuard;
}): { filePath: string; role: RoleSpec; source: RoleSource } {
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
  }, input.targetDir, { ...input, overwrite: input.overwrite ?? false });
  return { filePath: saved.filePath, role: saved, source: saved.source };
}
export function deleteCustomRole(input: { id: string; cwd: string; globalRolesDir?: string; builtinRolesDir?: string; profile?: string; scope?: "project" | "global"; guard?: RoleGuard }): string[] {
  if (hasBuiltinRole(input.id, input.builtinRolesDir)) throw new Error(`Built-in role "${input.id}" cannot be deleted.`);
  const globalDir = input.globalRolesDir ?? resolveDefaultGlobalRolesDir(input.profile), projectDir = path.join(input.cwd, ".omp", "roles");
  const dirs = input.scope === "project" ? [projectDir] : input.scope === "global" ? [globalDir] : [projectDir, globalDir];
  const deleted: string[] = [];
  for (const dir of dirs) {
    const removed = removeRole(input.id, dir, input.guard);
    if (removed) deleted.push(removed);
    if (!input.scope && deleted.length > 0) break;
  }
  if (deleted.length === 0) throw new Error(`Custom role "${input.id}" not found${input.scope ? ` in ${input.scope} scope` : ""}.`);
  return deleted;
}
export function scaffoldRoleFile(input: {
  id: string; description: string; targetDir: string; globalRolesDir?: string; readOnly?: boolean; overwrite?: boolean; model?: string; guard?: RoleGuard;
}): { filePath: string; role: RoleSpec; source: RoleSource } {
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
  const role = writeRole(input.id, input.targetDir, lines.join("\n") + "\n", { ...input, overwrite: input.overwrite ?? false });
  return { filePath: role.filePath, role, source: role.source };
}

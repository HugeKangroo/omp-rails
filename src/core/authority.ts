import { isHostToolPermitted, roleAllowsMcp } from "./capabilities.ts";
import { findBoundaryViolations, isConfigIntegrityPath, matchesGlobList, normalizeRelPath, type FindBoundaryViolationsInput } from "./fs.ts";
import type { AuthorizationGrant } from "./graph-types.ts";
import {
  canRoleDelegateTo,
  canRoleDispatch,
  canRoleUseCompanionTool,
  DEFAULT_READONLY_TOOLS,
  hasWriteBoundary,
  isCompanionTool,
  isRoleReadOnly,
  READONLY_SUBAGENTS,
  resolveRoleActiveTools,
  roleAllowsBash,
  WRITE_TOOLS,
} from "./policy.ts";
import {
  expandBraceAlternatives,
  isWriteTargetPatternContainedIn,
  normalizeScopeGlob,
  resolveDelegatedScope,
  resolveEffectiveWritableScope,
  resolveNodeEffectiveRole,
  validatePermissionGlob,
} from "./scope.ts";
import type { HostToolMeta, RoleCapability, RolePermissions, RoleSpec } from "./types.ts";

export {
  expandBraceAlternatives,
  isWriteTargetPatternContainedIn,
  validatePermissionGlob,
};

const GLOB_META = /[*?[\]{}]/;
const RO_CAP_SET = new Set<RoleCapability>(["fs_read", "web_read", "ui_interact"]);

export function getRoleProtectedGlobs(role: RoleSpec | null | undefined): readonly string[] {
  return role?.permissions.protected ?? [];
}

export function getRoleWritableGlobs(role: RoleSpec | null | undefined): readonly string[] | undefined {
  return role?.permissions.writable;
}

export function isRoleDeniedTool(role: RoleSpec | null | undefined, toolName: string): boolean {
  return Boolean(role?.permissions.denyTools?.includes(toolName));
}

export function getRoleToolsSummary(role: RoleSpec): { writableLabel: string; toolsLabel: string } {
  const writableLabel = role.permissions.writable
    ? (role.permissions.writable.join(", ") || "read-only")
    : "unrestricted";
  const toolsLabel = role.permissions.tools?.join(", ")
    || (role.permissions.capabilities ? `caps:${role.permissions.capabilities.join(",")}` : "unrestricted");
  return { writableLabel, toolsLabel };
}

export function formatRolePermissionHint(role: RoleSpec, availableTools?: readonly string[]): string {
  const permissions = role.permissions;
  const canUse = (name: string) => !availableTools || availableTools.includes(name);
  return [
    ...(!availableTools && permissions.capabilities ? ["capabilities=" + permissions.capabilities.join(", ")] : []),
    "tools=" + (availableTools?.join(", ") || (availableTools ? "(none)"
      : permissions.tools?.join(", ") || (permissions.tools ? "(none)" : permissions.capabilities ? "(by-capability)" : "(unrestricted)"))),
    ...(permissions.denyTools?.length ? ["deny=" + permissions.denyTools.join(", ")] : []),
    "writable=" + (permissions.writable?.join(", ") || (permissions.writable ? "(none)" : "(unrestricted)")),
    "protected=" + (permissions.protected?.join(", ") || "(none)"),
    ...(permissions.dispatch && canUse("enhance_flow_start") ? ["dispatch=true"] : []),
    ...(roleAllowsMcp(role) && (!availableTools || availableTools.some((t) => t.startsWith("mcp_"))) ? ["mcp=true"] : []),
  ].join("; ");
}

export function formatTaskSubagentHint(
  role: RoleSpec,
  mode: "foreground" | "stage",
  availableTools?: readonly string[],
): string | null {
  if (availableTools && !availableTools.includes("task")) return null;
  if (mode !== "stage" && !hasWriteBoundary(role)) return null;
  return `Native task subagent allowlist: ONLY [${READONLY_SUBAGENTS.join(", ")}] are permitted${mode === "stage" ? " (use enhance_spawn_subagents for managed subagent work)" : ""}.`;
}

export function findRoleBoundaryViolations(
  input: Omit<FindBoundaryViolationsInput, "permissions"> & { role: RoleSpec },
): string[] {
  const { role, ...rest } = input;
  return findBoundaryViolations({ ...rest, permissions: role.permissions });
}

export function clampRolePermissionsReadOnly(role: RoleSpec, mutatingTools: ReadonlySet<string>): RolePermissions {
  const p = role.permissions;
  return {
    ...(p.capabilities ? { capabilities: p.capabilities.filter((c) => RO_CAP_SET.has(c)) } : {}),
    ...(p.tools ? { tools: p.tools.filter((t) => !mutatingTools.has(t)) } : {}),
    ...(p.denyTools ? { denyTools: [...p.denyTools] } : {}),
    writable: [],
    protected: ["**"],
  };
}

export interface ExitSatisfiabilityResult {
  ok: boolean;
  reasons: string[];
}

// Prove before starting a stage or advertising a delegated target that the role's
// declared exit contract is actually satisfiable under its compiled permissions.
export function checkRoleExitSatisfiability(
  role: RoleSpec,
  mode: "foreground" | "stage" = "stage",
): ExitSatisfiabilityResult {
  const reasons: string[] = [];
  const readOnly = isRoleReadOnly(role);
  const dispatch = canRoleDispatch(role);
  const allowsBash = roleAllowsBash(role);

  for (const toolName of role.exit.requiredTools ?? []) {
    const allowed = isCompanionTool(toolName)
      ? canRoleUseCompanionTool(role, toolName).allowed
      : isHostToolPermitted(role, toolName, mode, readOnly, dispatch);
    if (!allowed) {
      reasons.push(`exit.required_tools requires "${toolName}", which is not permitted for role "${role.id}"`);
    }
  }

  if ((role.exit.requireCommandVerification || role.exit.requireTestExecution) && !allowsBash) {
    reasons.push(`role "${role.id}" requires command/test verification but lacks bash permission`);
  }

  if (role.workflow?.phases.some((p) => p.exitGate) && !allowsBash) {
    reasons.push(`role "${role.id}" workflow defines exit_gate command(s) but lacks bash permission`);
  }

  const protectedGlobs = getRoleProtectedGlobs(role);
  const writableGlobs = resolveEffectiveWritableScope(role);
  const canWriteConcretePath = (relPath: string): boolean => {
    const norm = normalizeScopeGlob(relPath);
    if (!norm) return true;
    if (protectedGlobs.length > 0 && matchesGlobList(norm, protectedGlobs)) return false;
    if (writableGlobs !== undefined) {
      if (writableGlobs.length === 0) return false;
      if (!matchesGlobList(norm, writableGlobs)) return false;
    }
    return true;
  };

  if (role.exit.requireAlgoDeliverables && !canWriteConcretePath("algo_work/REPORT.md")) {
    reasons.push(`role "${role.id}" requires algo deliverables (algo_work/REPORT.md) outside its writable scope`);
  }

  // Only validate concrete requiredArtifacts when the role is writable; read-only roles
  // may declare pre-existing artifacts they inspect rather than create.
  if (!readOnly) {
    for (const art of role.exit.requiredArtifacts ?? []) {
      const norm = normalizeScopeGlob(art);
      if (!norm || GLOB_META.test(norm)) continue;
      if (!canWriteConcretePath(norm)) {
        reasons.push(`exit.required_artifacts "${art}" is outside effective writable/protected bounds for role "${role.id}"`);
      }
    }
  }

  return { ok: reasons.length === 0, reasons };
}

export type DelegatedAuthorityResult =
  | {
      ok: true;
      effectiveRole: RoleSpec;
      writableScope?: string[];
      lockedProtected: string[];
      delegatedPermissions: RolePermissions;
    }
  | { ok: false; reason: string };

export function compileDelegatedAuthority(
  parent: RoleSpec,
  target: RoleSpec | null | undefined,
  opts?: { allowSameRoleFork?: boolean; requestedWritableScope?: readonly string[] },
): DelegatedAuthorityResult {
  const cleanParent = stripTemporaryAuthorizationGrants(parent);
  const adm = canRoleDelegateTo(cleanParent, target, { allowSameRoleFork: opts?.allowSameRoleFork });
  if (!adm.allowed || !target) return { ok: false, reason: adm.reason ?? "Delegation target not allowed." };

  const scoped = resolveDelegatedScope(cleanParent, target, opts?.requestedWritableScope);
  if (!scoped.ok) return scoped;

  const materialized = resolveNodeEffectiveRole(target, {
    id: target.id,
    role: target.id,
    kind: "role",
    dependsOn: [],
    writableScope: scoped.writableScope,
    lockedProtected: scoped.lockedProtected,
    delegatedPermissions: scoped.delegatedPermissions,
  });
  if (!materialized.ok) return materialized;

  const sat = checkRoleExitSatisfiability(materialized.role, "stage");
  if (!sat.ok) {
    return {
      ok: false,
      reason: `Cannot delegate "${cleanParent.id}" -> "${target.id}": intersected permissions cannot satisfy target exit contract (${sat.reasons.join("; ")}).`,
    };
  }

  return {
    ok: true,
    effectiveRole: materialized.role,
    ...(scoped.writableScope !== undefined ? { writableScope: scoped.writableScope } : {}),
    lockedProtected: scoped.lockedProtected,
    delegatedPermissions: scoped.delegatedPermissions,
  };
}

export interface CompiledRoleAuthority {
  role: RoleSpec;
  mode: "foreground" | "stage";
  readOnly: boolean;
  dispatch: boolean;
  allowsBash: boolean;
  allowsMcp: boolean;
  allowedTools: string[];
  protectedGlobs: readonly string[];
  writableGlobs: readonly string[] | undefined;
  taskSubagentAllowlist: readonly string[] | null;
  exitSatisfiability: ExitSatisfiabilityResult;
}

export function compileRoleAuthority(
  role: RoleSpec,
  allAvailableTools: readonly (string | HostToolMeta)[],
  mode: "foreground" | "stage",
  opts?: { allowLocalSwarm?: boolean },
): CompiledRoleAuthority {
  const baseTools = resolveRoleActiveTools(role, allAvailableTools, mode);
  const allowedTools = opts?.allowLocalSwarm
    && mode === "stage"
    && !baseTools.includes("enhance_spawn_subagents")
    && !isRoleDeniedTool(role, "enhance_spawn_subagents")
    ? [...baseTools, "enhance_spawn_subagents"]
    : baseTools;
  const restrictsTask = mode === "stage" || hasWriteBoundary(role);
  return {
    role,
    mode,
    readOnly: isRoleReadOnly(role),
    dispatch: canRoleDispatch(role),
    allowsBash: roleAllowsBash(role),
    allowsMcp: roleAllowsMcp(role),
    allowedTools,
    protectedGlobs: getRoleProtectedGlobs(role),
    writableGlobs: getRoleWritableGlobs(role),
    taskSubagentAllowlist: restrictsTask && allowedTools.includes("task") ? READONLY_SUBAGENTS : null,
    exitSatisfiability: checkRoleExitSatisfiability(role, mode),
  };
}

export { isConfigIntegrityPath };

/**
 * Compile explicit user-approved breakpoint authorization grants onto a node's effective role.
 * Grants are strictly scoped to exact concrete workspace-relative paths (never wildcards, never
 * workspace escapes, and never host config integrity paths under .omp/roles or plugin-overrides).
 * Read-only roles receiving path/tool grants freeze their baseline tool list to DEFAULT_READONLY_TOOLS
 * plus the explicitly granted tool so adding a writable path never silently unlocks bash/eval/python.
 */
const PRE_GRANT_ROLE = new WeakMap<RoleSpec, RoleSpec>();

export function stripTemporaryAuthorizationGrants(role: RoleSpec): RoleSpec {
  const base = PRE_GRANT_ROLE.get(role);
  if (base) return base;
  if (!role.permissions.grantedPaths?.length) return role;
  const gp = new Set(role.permissions.grantedPaths.map(normalizeRelPath));
  const writable = role.permissions.writable?.filter((w) => !gp.has(normalizeRelPath(w)));
  return { ...role, permissions: { ...role.permissions, grantedPaths: undefined, ...(writable !== undefined ? { writable } : {}) } };
}

export function applyAuthorizationGrants(role: RoleSpec, grants: readonly AuthorizationGrant[] | undefined): RoleSpec {
  if (!grants?.length) return role;
  const p = role.permissions;
  const wasReadOnly = isRoleReadOnly(role);
  const grantedPaths = new Set((p.grantedPaths ?? []).map(normalizeRelPath));
  let writable = p.writable ? [...p.writable] : undefined;
  let tools = p.tools ? [...p.tools] : undefined;
  let denyTools = p.denyTools ? [...p.denyTools] : undefined;
  let capabilities = p.capabilities ? [...p.capabilities] : undefined;
  let changed = false;

  const ensureReadOnlyBaselineFrozen = (): void => {
    if (wasReadOnly && !tools && !capabilities) {
      tools = [...DEFAULT_READONLY_TOOLS];
      changed = true;
    }
  };
  const permitGrantedTool = (rawTool: string | undefined, removeDeny: boolean): void => {
    const t = rawTool?.trim();
    if (!t) return;
    if (removeDeny && denyTools?.includes(t)) {
      denyTools = denyTools.filter((d) => d !== t);
      changed = true;
    }
    ensureReadOnlyBaselineFrozen();
    if (tools) {
      if (!tools.includes(t)) { tools.push(t); changed = true; }
    } else if (capabilities) {
      tools = [t]; changed = true;
    }
  };

  for (const g of grants) {
    let addedPath = false;
    for (const raw of g.paths ?? []) {
      const norm = normalizeRelPath(raw);
      if (!norm || norm === "." || norm.startsWith("../") || norm.startsWith("/") || GLOB_META.test(norm) || isConfigIntegrityPath(norm)) continue;
      if (!grantedPaths.has(norm)) { grantedPaths.add(norm); changed = true; }
      if (writable === undefined && (p.protected ?? []).includes("**")) { writable = [norm]; changed = true; addedPath = true; }
      else if (writable && !writable.includes(norm)) { writable.push(norm); changed = true; addedPath = true; }
      else if (wasReadOnly) { addedPath = true; }
    }
    if (addedPath && wasReadOnly) {
      ensureReadOnlyBaselineFrozen();
      if (g.toolName && WRITE_TOOLS[g.toolName.trim()]) permitGrantedTool(g.toolName, false);
    }
    if (g.category === "tool_elevation" && g.toolName) {
      permitGrantedTool(g.toolName, true);
    }
  }
  if (!changed) return role;
  const nextPerms: RolePermissions = {
    ...p,
    ...(grantedPaths.size > 0 ? { grantedPaths: [...grantedPaths].sort() } : {}),
    ...(writable !== undefined ? { writable } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(denyTools !== undefined ? { denyTools } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
  };
  const elevated: RoleSpec = { ...role, permissions: nextPerms };
  PRE_GRANT_ROLE.set(elevated, PRE_GRANT_ROLE.get(role) ?? role);
  return elevated;
}

import { intersectStageTools, restrictToNamedTools } from "./capabilities.ts";
import { matchesGlobList, normalizeRelPath } from "./fs.ts";
import type { FlowNodeSpec, RoleWorkflowPhaseSpec, RoleWorkflowSpec } from "./graph-types.ts";
import { canRoleDispatch, isHostToolPermitted, isRoleReadOnly } from "./policy.ts";
import type { RoleSpec } from "./types.ts";

const GLOB_META = /[*?[\]{}]/;
const ROOT_EXT_GLOB_RE = /^(?:\*\*\/)?\*(\.[a-zA-Z0-9_-]+)$/;

export function normalizeScopeGlob(raw: string): string {
  const t = normalizeRelPath(raw.trim());
  if (!t || t === "." || t === "/") return "";
  return /\/+$/.test(t) ? `${t.replace(/\/+$/, "")}/**` : t;
}
export function staticPrefixOfGlob(raw: string): string {
  const norm = normalizeScopeGlob(raw);
  if (!norm) return "";
  const segs: string[] = [];
  for (const seg of norm.split("/")) { if (GLOB_META.test(seg)) break; segs.push(seg); }
  return segs.join("/");
}
function isDisjointRootExtension(a: string, b: string): boolean {
  const ma = ROOT_EXT_GLOB_RE.exec(a), mb = ROOT_EXT_GLOB_RE.exec(b);
  return Boolean(ma && mb && ma[1]!.toLowerCase() !== mb[1]!.toLowerCase());
}
export function singleGlobsMayOverlap(rawA: string, rawB: string): boolean {
  const a = normalizeScopeGlob(rawA), b = normalizeScopeGlob(rawB);
  if (!a || !b || a === b) return true;
  if (!GLOB_META.test(a) && !GLOB_META.test(b)) return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  if (!GLOB_META.test(a)) return matchesGlobList(a, [b]) || matchesGlobList(`${a}/__probe__`, [b]);
  if (!GLOB_META.test(b)) return matchesGlobList(b, [a]) || matchesGlobList(`${b}/__probe__`, [a]);
  const preA = staticPrefixOfGlob(a), preB = staticPrefixOfGlob(b);
  if (preA && preB && preA !== preB && !preA.startsWith(`${preB}/`) && !preB.startsWith(`${preA}/`)) return false;
  return !(!preA && !preB && isDisjointRootExtension(a, b));
}
export function globScopesMayOverlap(globsA: readonly string[] | undefined, globsB: readonly string[] | undefined): boolean {
  if ((globsA !== undefined && globsA.length === 0) || (globsB !== undefined && globsB.length === 0)) return false;
  if (globsA === undefined || globsB === undefined) return true;
  for (const a of globsA) for (const b of globsB) if (singleGlobsMayOverlap(a, b)) return true;
  return false;
}
// Prove inclusion for equality, concrete paths and literal recursive subtrees.
// Sample matches cannot establish that every alternative of a glob is safe.
export function isGlobContainedIn(narrowGlob: string, parentGlobs: readonly string[]): boolean {
  const child = normalizeScopeGlob(narrowGlob);
  // The runtime passes raw role patterns to Bun.Glob (including escapes).
  // Only a trailing directory slash has the same expansion at enforcement.
  const runtime = narrowGlob.endsWith("/") ? narrowGlob.replace(/\/+$/, "") + "/**" : narrowGlob;
  if (runtime !== child || !child || validateScopePattern(child) || child.startsWith("!")) return false;
  return parentGlobs.some(raw => {
    const parent = raw.endsWith("/") ? raw.replace(/\/+$/, "") + "/**" : raw;
    if (parent.startsWith("!") || parent.includes("\\")) return false;
    if (parent === "**" || parent === child) return true;
    if (!GLOB_META.test(child)) return matchesGlobList(child, [raw]);
    if (!parent.endsWith("/**")) return false;
    const prefix = parent.slice(0, -3);
    return !GLOB_META.test(prefix) && child.startsWith(prefix + "/");
  });
}

export function isGlobScopeSubsetOf(child: readonly string[], parent: readonly string[]): boolean {
  return child.every(pattern => isGlobContainedIn(pattern, parent));
}

// Persist inherited denies on the node, never on the shared role definition.
// Resolve the same contract at tool admission and again against the graph's
// pinned requester before scheduling. An explicit [] is a read-only request.
export function resolveDelegatedScope(parent: RoleSpec, target: RoleSpec, requested?: readonly string[]):
  | { ok: true; writableScope?: string[]; lockedProtected: string[]; delegatedPermissions: RoleSpec["permissions"] }
  | { ok: false; reason: string } {
  if (target.workflow?.phases.some(p => p.exitGate) &&
      (isRoleReadOnly(parent) || !isHostToolPermitted(parent, "bash", "stage", false, canRoleDispatch(parent)))) {
    return { ok: false, reason: "Delegated workflow commands require parent shell permissions." };
  }
  const ceiling = resolveEffectiveWritableScope(parent);
  const own = resolveEffectiveWritableScope(target);
  let scope = requested;
  if (!scope && ceiling && (!own || !isGlobScopeSubsetOf(own, ceiling))) scope = ceiling;
  if (scope && ceiling && !isGlobScopeSubsetOf(scope, ceiling)) {
    return { ok: false, reason: `Child writableScope exceeds effective parent permissions [${ceiling.join(", ")}].` };
  }
  const narrowed = narrowRolePermissions(target, scope);
  if (!narrowed.ok) return narrowed;
  return {
    ok: true, ...(scope ? { writableScope: scope.map(normalizeScopeGlob) } : {}),
    lockedProtected: [...new Set(parent.permissions.protected ?? [])],
    delegatedPermissions: structuredClone(parent.permissions),
  };
}

export function resolveDelegatedRole(parent: RoleSpec, target: RoleSpec) {
  const scope = resolveDelegatedScope(parent, target);
  if (!scope.ok) return scope;
  return resolveNodeEffectiveRole(target, {
    id: target.id, role: target.id, kind: "role", dependsOn: [],
    writableScope: scope.writableScope, lockedProtected: scope.lockedProtected, delegatedPermissions: scope.delegatedPermissions,
  });
}

export function validateScopePattern(raw: string): string | null {
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (!trimmed) return "Writable scope pattern must be non-empty.";
  if (trimmed.startsWith("/") || /^[a-zA-Z]:\//.test(trimmed)) return `Writable scope "${raw}" must be a workspace-relative path/glob.`;
  const clean = trimmed.startsWith("!") ? trimmed.slice(1) : trimmed;
  if (!clean) return `Writable scope "${raw}" cannot be bare negation.`;
  if (normalizeRelPath(clean).split("/").includes("..")) return `Writable scope "${raw}" cannot escape workspace via "..".`;
  if (!hasBalancedDelimiters(clean)) return `Writable scope "${raw}" has unbalanced glob braces or character classes.`;
  try { new Bun.Glob(clean); }
  catch (err) { return `Writable scope "${raw}" is not a valid glob (${err instanceof Error ? err.message : String(err)}).`; }
  return null;
}

function hasBalancedDelimiters(pattern: string): boolean {
  let braceDepth = 0;
  let inBracket = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\" && i + 1 < pattern.length) { i += 1; continue; }
    if (inBracket) {
      if (ch === "]") inBracket = false;
      continue;
    }
    if (ch === "[") { inBracket = true; continue; }
    if (ch === "{") braceDepth += 1;
    else if (ch === "}") {
      braceDepth -= 1;
      if (braceDepth < 0) return false;
    }
  }
  return braceDepth === 0 && !inBracket;
}

export function validatePermissionGlob(
  raw: string,
  fieldName: "permissions.writable" | "permissions.protected" = "permissions.writable",
): string | null {
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (!trimmed) return `${fieldName} pattern must be non-empty.`;
  if (trimmed.startsWith("/") || /^[a-zA-Z]:\//.test(trimmed)) {
    return `${fieldName} "${raw}" must be a workspace-relative path/glob.`;
  }
  const clean = trimmed.startsWith("!") ? trimmed.slice(1) : trimmed;
  if (!clean) return `${fieldName} "${raw}" cannot be bare negation.`;
  if (normalizeRelPath(clean).split("/").includes("..")) {
    return `${fieldName} "${raw}" cannot escape workspace via "..".`;
  }
  if (!hasBalancedDelimiters(clean)) {
    return `${fieldName} "${raw}" has unbalanced glob braces or character classes.`;
  }
  try {
    // Compile eagerly so invalid patterns fail at load time instead of silently failing open at runtime.
    new Bun.Glob(clean);
  } catch (err) {
    return `${fieldName} "${raw}" is not a valid glob (${err instanceof Error ? err.message : String(err)}).`;
  }
  return null;
}

export function expandBraceAlternatives(pattern: string, maxBranches = 32): string[] | null {
  if (!hasBalancedDelimiters(pattern)) return null;
  const openIdx = pattern.indexOf("{");
  if (openIdx === -1) return [pattern];
  let depth = 0;
  let closeIdx = -1;
  const parts: string[] = [];
  let segStart = openIdx + 1;
  for (let i = openIdx; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\" && i + 1 < pattern.length) { i += 1; continue; }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        parts.push(pattern.slice(segStart, i));
        closeIdx = i;
        break;
      }
    } else if (ch === "," && depth === 1) {
      parts.push(pattern.slice(segStart, i));
      segStart = i + 1;
    }
  }
  if (closeIdx === -1) return null;
  const prefix = pattern.slice(0, openIdx);
  const suffix = pattern.slice(closeIdx + 1);
  const results: string[] = [];
  for (const part of parts) {
    const expanded = expandBraceAlternatives(`${prefix}${part}${suffix}`, maxBranches);
    if (!expanded) return null;
    for (const item of expanded) {
      results.push(item);
      if (results.length > maxBranches) return null;
    }
  }
  return results;
}

export function isWriteTargetPatternContainedIn(
  rawGlobTarget: string,
  parentGlobs: readonly string[],
): boolean {
  const childBranches = expandBraceAlternatives(rawGlobTarget);
  if (!childBranches || childBranches.length === 0) return false;
  const expandedParents: string[] = [];
  for (const p of parentGlobs) {
    const branches = expandBraceAlternatives(p);
    if (!branches) continue;
    expandedParents.push(...branches);
  }
  if (expandedParents.length === 0) return false;
  return childBranches.every((branch) => {
    if (!GLOB_META.test(branch)) return matchesGlobList(branch, parentGlobs);
    return isGlobContainedIn(branch, expandedParents);
  });
}
export function narrowRolePermissions(role: RoleSpec, writableScope?: readonly string[]): { ok: true; role: RoleSpec } | { ok: false; reason: string } {
  if (writableScope === undefined) return { ok: true, role };
  if (writableScope.length === 0) return { ok: true, role: { ...role, permissions: { ...role.permissions, writable: [] } } };
  if (isRoleReadOnly(role)) return { ok: false, reason: `Cannot attach writableScope [${writableScope.join(", ")}] to read-only role "${role.id}".` };
  const normalized: string[] = [], protectedGlobs = role.permissions.protected ?? [], baseWritable = role.permissions.writable;
  for (const raw of writableScope) {
    const err = validateScopePattern(raw);
    if (err) return { ok: false, reason: err };
    const norm = normalizeScopeGlob(raw);
    for (const pGlob of protectedGlobs) if (singleGlobsMayOverlap(norm, pGlob)) return { ok: false, reason: `Writable scope "${norm}" overlaps protected path "${pGlob}" on role "${role.id}".` };
    if (baseWritable !== undefined && !isGlobContainedIn(norm, baseWritable)) return { ok: false, reason: `Writable scope "${norm}" exceeds base writable permissions [${baseWritable.join(", ")}] of role "${role.id}".` };
    normalized.push(norm);
  }
  return { ok: true, role: { ...role, permissions: { ...role.permissions, writable: normalized } } };
}
export function resolveEffectiveWritableScope(role: RoleSpec, writableScope?: readonly string[]): readonly string[] | undefined {
  if (isRoleReadOnly(role)) return [];
  return writableScope !== undefined ? writableScope.map((g) => normalizeScopeGlob(g)) : role.permissions.writable;
}

type ExitContracts = Pick<FlowNodeSpec, "expectedCoverage" | "evidenceContracts" | "checkAssertions">;

export function mergeExitContracts(...parts: ExitContracts[]): ExitContracts {
  const combine = <T>(lists: Array<T[] | undefined>): T[] => {
    const byValue = new Map<string, T>();
    for (const list of lists) for (const item of list ?? []) byValue.set(JSON.stringify(item), item);
    return structuredClone([...byValue.values()]);
  };
  const coverage = combine(parts.map(p => p.expectedCoverage));
  const contracts = combine(parts.map(p => p.evidenceContracts));
  const assertions = combine(parts.map(p => p.checkAssertions));
  return {
    ...(coverage.length ? { expectedCoverage: coverage } : {}),
    ...(contracts.length ? { evidenceContracts: contracts } : {}),
    ...(assertions.length ? { checkAssertions: assertions } : {}),
  };
}

export function applyPhasePermissions(
  baseRole: RoleSpec, phase: RoleWorkflowPhaseSpec, cumulativeProtected: readonly string[] = [], isFinalPhase = false,
): { ok: true; role: RoleSpec; nextCumulativeProtected: string[] } | { ok: false; reason: string } {
  let phasePermissions = baseRole.permissions;
  if (phase.tools !== undefined) {
    const ro = isRoleReadOnly(baseRole), disp = canRoleDispatch(baseRole);
    const illegal = phase.tools.find((t) => !isHostToolPermitted(baseRole, t, "stage", ro, disp));
    if (illegal) return { ok: false, reason: `Phase "${phase.id}" requests tool "${illegal}" outside base role "${baseRole.id}" permissions.` };
    phasePermissions = restrictToNamedTools(baseRole.permissions, phase.tools);
  }

  const nextLocks: string[] = [...cumulativeProtected];
  for (const rawLock of phase.lockProtected ?? []) {
    const err = validateScopePattern(rawLock);
    if (err) return { ok: false, reason: `Phase "${phase.id}" lock_protected: ${err}` };
    const norm = normalizeScopeGlob(rawLock);
    if (!nextLocks.includes(norm)) nextLocks.push(norm);
  }

  let nextWritable = baseRole.permissions.writable ? [...baseRole.permissions.writable] : undefined;
  if (phase.writable !== undefined) {
    if (phase.writable.length === 0) nextWritable = [];
    else {
      const narrowed = narrowRolePermissions(baseRole, phase.writable);
      if (!narrowed.ok) return { ok: false, reason: `Phase "${phase.id}": ${narrowed.reason}` };
      nextWritable = [...(narrowed.role.permissions.writable ?? [])];
    }
  }

  const mergedProtected = [...new Set([...(baseRole.permissions.protected ?? []), ...nextLocks])];
  const phaseArtifacts = phase.exitArtifacts?.length ? [...phase.exitArtifacts] : [];
  const mergedArtifacts = isFinalPhase ? [...new Set([...(baseRole.exit.requiredArtifacts ?? []), ...phaseArtifacts])] : phaseArtifacts;
  const phaseChecks = phase.requiredChecks?.length ? [...phase.requiredChecks] : [];
  const mergedChecks = isFinalPhase ? [...new Set([...(baseRole.exit.requiredChecks ?? []), ...phaseChecks])] : phaseChecks;
  const perms: RoleSpec["permissions"] = {
    ...phasePermissions,
    ...(nextWritable !== undefined ? { writable: nextWritable } : {}),
    ...(mergedProtected.length > 0 ? { protected: mergedProtected } : {}),
  };
  const phaseRole: RoleSpec = {
    ...baseRole, workflow: undefined, permissions: perms,
    exit: {
      requireToolEvidence: baseRole.exit.requireToolEvidence,
      ...(isFinalPhase && baseRole.exit.requiredTools ? { requiredTools: [...baseRole.exit.requiredTools] } : {}),
      ...(mergedArtifacts.length > 0 ? { requiredArtifacts: mergedArtifacts } : {}),
      ...(mergedChecks.length > 0 ? { requiredChecks: mergedChecks } : {}),
      ...mergeExitContracts(isFinalPhase ? baseRole.exit : {}, phase),
      ...(isFinalPhase && baseRole.exit.requireTestExecution ? { requireTestExecution: true } : {}),
      ...(isFinalPhase && baseRole.exit.requireCommandVerification ? { requireCommandVerification: true } : {}),
      ...(isFinalPhase && baseRole.exit.requireAlgoDeliverables ? { requireAlgoDeliverables: true } : {}),
      criteria: phase.brief ? [phase.brief, ...baseRole.exit.criteria] : [...baseRole.exit.criteria],
    },
  };
  return { ok: true, role: phaseRole, nextCumulativeProtected: nextLocks };
}

export function narrowRoleTools(
  baseRole: RoleSpec, tools?: readonly string[],
): { ok: true; role: RoleSpec } | { ok: false; reason: string } {
  if (tools === undefined) return { ok: true, role: baseRole };
  const ro = isRoleReadOnly(baseRole), disp = canRoleDispatch(baseRole);
  const illegal = tools.find((t) => !isHostToolPermitted(baseRole, t, "stage", ro, disp));
  if (illegal) return { ok: false, reason: `Tool "${illegal}" exceeds base permissions of role "${baseRole.id}".` };
  const nextPerms = restrictToNamedTools(baseRole.permissions, tools);
  return { ok: true, role: { ...baseRole, permissions: nextPerms } };
}

export function resolveNodeEffectiveRole(baseRole: RoleSpec, nodeSpec: FlowNodeSpec): { ok: true; role: RoleSpec } | { ok: false; reason: string } {
  const resolved = resolveOwnRole(baseRole, nodeSpec);
  if (!resolved.ok || !nodeSpec.delegatedPermissions) return resolved;
  const parent = { ...baseRole, permissions: nodeSpec.delegatedPermissions };
  return { ok: true, role: intersectStageTools(parent, resolved.role, isRoleReadOnly(parent), isRoleReadOnly(resolved.role)) };
}

function resolveOwnRole(baseRole: RoleSpec, nodeSpec: FlowNodeSpec): { ok: true; role: RoleSpec } | { ok: false; reason: string } {
  const tooled = narrowRoleTools(baseRole, nodeSpec.tools);
  if (!tooled.ok) return tooled;
  const attachNodeChecks = (role: RoleSpec): RoleSpec => {
    const contracts = mergeExitContracts(role.exit, nodeSpec);
    const checks = [...new Set([...(role.exit.requiredChecks ?? []), ...(nodeSpec.requiredChecks ?? [])])];
    return { ...role, exit: { ...role.exit, ...contracts, ...(checks.length ? { requiredChecks: checks } : {}) } };
  };
  if (!nodeSpec.isWorkflowPhase) {
    const narrowed = narrowRolePermissions(tooled.role, nodeSpec.writableScope);
    if (!narrowed.ok) return narrowed;
    const role = attachNodeChecks(narrowed.role);
    if (!nodeSpec.lockedProtected?.length) return { ok: true, role };
    const denied = [...new Set([...(role.permissions.protected ?? []), ...nodeSpec.lockedProtected])];
    return { ok: true, role: { ...role, permissions: { ...role.permissions, protected: denied } } };
  }
  const res = applyPhasePermissions(tooled.role, {
    id: nodeSpec.id, ...(nodeSpec.phaseTools ? { tools: nodeSpec.phaseTools } : {}),
    ...(nodeSpec.writableScope ? { writable: nodeSpec.writableScope } : {}),
    ...(nodeSpec.requiredArtifacts ? { exitArtifacts: nodeSpec.requiredArtifacts } : {}), ...(nodeSpec.requiredChecks ? { requiredChecks: nodeSpec.requiredChecks } : {}),
    ...mergeExitContracts(nodeSpec),
    ...(typeof nodeSpec.brief === "string" ? { brief: nodeSpec.brief } : {}),
  }, nodeSpec.lockedProtected, Boolean(nodeSpec.isFinalWorkflowPhase));
  return res.ok ? { ok: true, role: res.role } : res;
}
export interface ResolvedWorkflowTopology {
  ordered: RoleWorkflowPhaseSpec[]; depsById: Map<string, string[]>; referencedByInner: Set<string>; terminalRolePhaseIds: Set<string>;
}
export function resolveTopologicalWorkflowPhases(phases: readonly RoleWorkflowPhaseSpec[]): ResolvedWorkflowTopology {
  const byId = new Map(phases.map((p, idx) => [p.id, { phase: p, idx }]));
  const depsById = new Map<string, string[]>(), dependents = new Map<string, string[]>(), inDegree = new Map<string, number>(), referencedByInner = new Set<string>();
  for (let i = 0; i < phases.length; i++) {
    const ph = phases[i]!, rawDeps = ph.dependsOn !== undefined ? [...ph.dependsOn] : (i === 0 ? [] : [phases[i - 1]!.id]);
    const validDeps = [...new Set(rawDeps.filter((d) => byId.has(d) && d !== ph.id))];
    depsById.set(ph.id, validDeps); inDegree.set(ph.id, validDeps.length);
    for (const d of validDeps) { referencedByInner.add(d); const list = dependents.get(d); if (list) list.push(ph.id); else dependents.set(d, [ph.id]); }
  }
  const ready = phases.filter((p) => (inDegree.get(p.id) ?? 0) === 0).map((p) => p.id), ordered: RoleWorkflowPhaseSpec[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => byId.get(a)!.idx - byId.get(b)!.idx);
    const id = ready.shift()!; ordered.push(byId.get(id)!.phase);
    for (const nextId of dependents.get(id) ?? []) { const rem = (inDegree.get(nextId) ?? 1) - 1; inDegree.set(nextId, rem); if (rem === 0) ready.push(nextId); }
  }
  if (ordered.length < phases.length) { const seen = new Set(ordered.map((p) => p.id)); for (const p of phases) if (!seen.has(p.id)) ordered.push(p); }
  const hasDownstreamRole = (startId: string): boolean => {
    const stack = [...(dependents.get(startId) ?? [])], visited = new Set<string>();
    while (stack.length > 0) {
      const cur = stack.pop()!; if (visited.has(cur)) continue; visited.add(cur);
      const ph = byId.get(cur)?.phase; if (ph && (ph.kind ?? "role") === "role") return true;
      for (const nxt of dependents.get(cur) ?? []) stack.push(nxt);
    }
    return false;
  };
  const terminalRolePhaseIds = new Set(ordered.filter((p) => (p.kind ?? "role") === "role" && !hasDownstreamRole(p.id)).map((p) => p.id));
  if (terminalRolePhaseIds.size === 0) { const lastRole = ordered.filter((p) => (p.kind ?? "role") === "role").at(-1); if (lastRole) terminalRolePhaseIds.add(lastRole.id); }
  return { ordered, depsById, referencedByInner, terminalRolePhaseIds };
}
export function hasHardExitContract(
  roleExit: RoleSpec["exit"], outerNode?: ExitContracts & Pick<FlowNodeSpec, "requiredArtifacts" | "requiredChecks">,
): boolean {
  return Boolean(
    roleExit.requiredTools?.length || roleExit.requireTestExecution || roleExit.requireCommandVerification || roleExit.requireAlgoDeliverables
    || [roleExit, outerNode].some(e => e?.requiredArtifacts?.length || e?.requiredChecks?.length
      || e?.expectedCoverage?.length || e?.evidenceContracts?.length || e?.checkAssertions?.length),
  );
}
export function resolveWorkflowDeliveryPhaseIds(wf: Pick<RoleWorkflowSpec, "phases" | "deliveryPhase">, topo: ResolvedWorkflowTopology, hasExitContract: boolean): { ok: true; deliveryPhaseIds: Set<string> } | { ok: false; reason: string } {
  if (wf.deliveryPhase) {
    const target = wf.phases.find((p) => p.id === wf.deliveryPhase);
    return !target || (target.kind ?? "role") !== "role" ? { ok: false, reason: `workflow.delivery_phase "${wf.deliveryPhase}" must reference a role phase in workflow.phases.` } : { ok: true, deliveryPhaseIds: new Set([target.id]) };
  }
  if (topo.terminalRolePhaseIds.size <= 1) return { ok: true, deliveryPhaseIds: new Set(topo.terminalRolePhaseIds) };
  if (hasExitContract) return { ok: false, reason: `Workflow has multiple terminal role phases (${[...topo.terminalRolePhaseIds].sort().join(", ")}) while role/flow exit contracts require a single delivery owner; add a terminal join phase or set workflow.delivery_phase.` };
  return { ok: true, deliveryPhaseIds: new Set<string>() };
}
export function resolveGateRepairTargetPhase(phase: Pick<RoleWorkflowPhaseSpec, "id" | "repairTarget">, topo: ResolvedWorkflowTopology, phaseKindById: ReadonlyMap<string, string>): { ok: true; targetPhaseId?: string } | { ok: false; reason: string } {
  const ancestorsOf = (startId: string): Set<string> => {
    const out = new Set<string>(), stack = [...(topo.depsById.get(startId) ?? [])];
    while (stack.length > 0) { const cur = stack.pop()!; if (out.has(cur) || cur === startId) continue; out.add(cur); for (const d of topo.depsById.get(cur) ?? []) stack.push(d); }
    return out;
  };
  const ancestorRoles = [...ancestorsOf(phase.id)].filter((id) => phaseKindById.get(id) === "role");
  if (phase.repairTarget) return ancestorRoles.includes(phase.repairTarget) ? { ok: true, targetPhaseId: phase.repairTarget } : { ok: false, reason: `Gate phase "${phase.id}" repair_target "${phase.repairTarget}" must be an upstream role ancestor (found: ${ancestorRoles.sort().join(", ") || "none"}).` };
  const frontier = ancestorRoles.filter((r) => !ancestorRoles.some((other) => other !== r && ancestorsOf(other).has(r)));
  if (frontier.length === 0) return { ok: true };
  if (frontier.length === 1) return { ok: true, targetPhaseId: frontier[0] };
  return { ok: false, reason: `Gate phase "${phase.id}" has multiple independent upstream role branches (${frontier.sort().join(", ")}); specify repair_target explicitly or add a join phase.` };
}

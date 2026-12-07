import { createHash } from "node:crypto";
import path from "node:path";
import {
  ROLE_CAPABILITIES, ROLE_THINKING_LEVELS, type RoleCapability, type RoleExitSpec, type RolePermissions,
  type RoleSource, type RoleSpec, type RoleThinkingLevel, type RoleTier, type RoleWorkflowSpec,
} from "../core/types.ts";
import { validatePermissionGlob } from "../core/authority.ts";
import { parseExitContractsYaml, parseRoleWorkflowYaml, serializeExitContractsYaml, serializeRoleWorkflowYaml } from "./workflow-yaml.ts";

export { ROLE_THINKING_LEVELS };
export const ROLE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const TOP_KEYS: Record<string, true> = {
  id: true, name: true, description: true, model: true, thinking: true, internal: true, pack: true,
  tier: true, independent_verification: true, stance: true, method: true, permissions: true, exit: true, workflow: true,
};
const PERMISSION_KEYS: Record<string, true> = { capabilities: true, tools: true, deny_tools: true, writable: true, protected: true, dispatch: true, mcp: true };
const EXIT_KEYS: Record<string, true> = {
  require_tool_evidence: true, required_tools: true, required_artifacts: true, required_checks: true,
  expected_coverage: true, evidence_contracts: true, check_assertions: true, require_test_execution: true, require_command_verification: true,
  require_algo_deliverables: true, criteria: true,
};

function assertKeys(value: Record<string, unknown>, allowed: Record<string, true>, scope: string, filePath: string): void {
  for (const key of Object.keys(value)) if (!allowed[key]) throw new Error(`Unknown ${scope} field "${key}" in ${filePath}`);
}
function stringValue(value: unknown, field: string, filePath: string, allowEmpty = false): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string in ${filePath}`);
  if (!allowEmpty && !value.trim()) throw new Error(`${field} must be a non-empty string in ${filePath}`);
  return value;
}
function stringList(value: unknown, field: string, filePath: string, allowEmpty = true): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) throw new Error(`${field} must be an array of non-empty strings in ${filePath}`);
  if (!allowEmpty && value.length === 0) throw new Error(`${field} must not be empty in ${filePath}`);
  return value as string[];
}
function capabilityList(value: unknown, filePath: string): RoleCapability[] {
  const items = stringList(value, "permissions.capabilities", filePath);
  for (const cap of items) if (!(ROLE_CAPABILITIES as readonly string[]).includes(cap)) throw new Error(`permissions.capabilities contains unknown capability "${cap}" (expected ${ROLE_CAPABILITIES.join(", ")}) in ${filePath}`);
  return items as RoleCapability[];
}

/** Quote a scalar only when bare YAML parsing would coerce or alter its string value. */
export function formatYamlScalar(value: string): string {
  if (!value || /[\r\n:#{}[\],&*?|<>=!%@`"'\\]/.test(value) || value.trim() !== value) return JSON.stringify(value);
  try {
    const probe = Bun.YAML.parse(`k: ${value}`) as { k?: unknown } | null;
    if (probe && typeof probe === "object" && probe.k === value) return value;
  } catch {}
  return JSON.stringify(value);
}

export function computeRoleContentSha256(role: Omit<RoleSpec, "source" | "filePath" | "contentSha256">): string {
  const p = role.permissions, e = role.exit;
  const canonical = {
    id: role.id, name: role.name, description: role.description, model: role.model ?? null, thinking: role.thinking ?? null, internal: role.internal ?? false,
    ...(role.pack ? { pack: role.pack } : {}), ...(role.tier ? { tier: role.tier } : {}),
    ...(role.independentVerification ? { independentVerification: true } : {}), stance: role.stance, method: role.method,
    permissions: {
      ...(p.capabilities ? { capabilities: p.capabilities } : {}), tools: p.tools,
      ...(p.denyTools ? { denyTools: p.denyTools } : {}), writable: p.writable,
      protected: p.protected, dispatch: p.dispatch ?? false, ...(p.mcp !== undefined ? { mcp: p.mcp } : {}),
    },
    exit: {
      requireToolEvidence: e.requireToolEvidence, requiredTools: e.requiredTools ?? null, requiredArtifacts: e.requiredArtifacts ?? null,
      ...(e.requiredChecks ? { requiredChecks: e.requiredChecks } : {}), ...(e.expectedCoverage ? { expectedCoverage: e.expectedCoverage } : {}),
      ...(e.checkAssertions ? { checkAssertions: e.checkAssertions } : {}),
      ...(e.evidenceContracts ? { evidenceContracts: e.evidenceContracts } : {}), requireTestExecution: e.requireTestExecution ?? false,
      ...(e.requireCommandVerification ? { requireCommandVerification: true } : {}),
      requireAlgoDeliverables: e.requireAlgoDeliverables ?? false, criteria: e.criteria,
    },
    ...(role.workflow ? { workflow: role.workflow } : {}),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function parseRoleYaml(yamlText: string, source: RoleSource, filePath: string): RoleSpec {
  let raw: unknown;
  try { raw = Bun.YAML.parse(yamlText); } catch (error) { throw new Error(`Failed to parse YAML role ${filePath}: ${error instanceof Error ? error.message : String(error)}`); }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`Role YAML in ${filePath} must be a plain object`);
  const roleYaml = raw as Record<string, unknown>;
  assertKeys(roleYaml, TOP_KEYS, "role", filePath);
  const id = stringValue(roleYaml.id, "id", filePath);
  if (!ROLE_ID_PATTERN.test(id)) throw new Error(`Invalid role id "${id}" in ${filePath}`);
  const stem = path.basename(filePath).replace(/\.ya?ml$/i, "");
  if (/\.ya?ml$/i.test(filePath) && stem !== id) throw new Error(`Role id "${id}" does not match filename "${stem}" in ${filePath}`);
  const name = roleYaml.name === undefined ? id : stringValue(roleYaml.name, "name", filePath);
  const description = roleYaml.description === undefined ? "" : stringValue(roleYaml.description, "description", filePath, true);
  const model = roleYaml.model === undefined ? undefined : stringValue(roleYaml.model, "model", filePath).trim();
  let thinking: RoleThinkingLevel | undefined;
  if (roleYaml.thinking !== undefined) {
    const rawThinking = stringValue(roleYaml.thinking, "thinking", filePath).trim();
    if (!ROLE_THINKING_LEVELS.includes(rawThinking as RoleThinkingLevel)) throw new Error(`thinking must be one of ${ROLE_THINKING_LEVELS.join(", ")} in ${filePath}`);
    thinking = rawThinking as RoleThinkingLevel;
  }
  let internal: boolean | undefined;
  if (roleYaml.internal !== undefined) { if (typeof roleYaml.internal !== "boolean") throw new Error(`internal must be a boolean in ${filePath}`); internal = roleYaml.internal; }
  const pack = roleYaml.pack === undefined ? undefined : stringValue(roleYaml.pack, "pack", filePath).trim().toLowerCase();
  if (pack !== undefined && !ROLE_ID_PATTERN.test(pack)) throw new Error(`Invalid pack "${pack}" in ${filePath}`);
  let tier: RoleTier | undefined;
  if (roleYaml.tier !== undefined) {
    const rawTier = stringValue(roleYaml.tier, "tier", filePath).trim().toLowerCase();
    if (rawTier !== "brain" && rawTier !== "worker") throw new Error(`tier must be "brain" or "worker" in ${filePath}`);
    tier = rawTier;
  }
  let independentVerification: boolean | undefined;
  if (roleYaml.independent_verification !== undefined) {
    if (typeof roleYaml.independent_verification !== "boolean") throw new Error(`independent_verification must be a boolean in ${filePath}`);
    independentVerification = roleYaml.independent_verification;
  }
  const stance = stringValue(roleYaml.stance, "stance", filePath).replace(/\r\n/g, "\n"), method = stringList(roleYaml.method, "method", filePath, false);
  let permissions: RolePermissions = {};
  if (roleYaml.permissions !== undefined) {
    if (typeof roleYaml.permissions !== "object" || roleYaml.permissions === null || Array.isArray(roleYaml.permissions)) throw new Error(`permissions must be an object in ${filePath}`);
    const py = roleYaml.permissions as Record<string, unknown>;
    assertKeys(py, PERMISSION_KEYS, "permissions", filePath);
    if (py.dispatch !== undefined && typeof py.dispatch !== "boolean") throw new Error(`permissions.dispatch must be a boolean in ${filePath}`);
    if (py.mcp !== undefined && typeof py.mcp !== "boolean") throw new Error(`permissions.mcp must be a boolean in ${filePath}`);
    const writable = py.writable === undefined ? undefined : stringList(py.writable, "permissions.writable", filePath);
    const protectedList = py.protected === undefined ? undefined : stringList(py.protected, "permissions.protected", filePath);
    for (const pat of writable ?? []) {
      const err = validatePermissionGlob(pat, "permissions.writable");
      if (err) throw new Error(`${err} (in ${filePath})`);
    }
    for (const pat of protectedList ?? []) {
      const err = validatePermissionGlob(pat, "permissions.protected");
      if (err) throw new Error(`${err} (in ${filePath})`);
    }
    permissions = {
      ...(py.capabilities === undefined ? {} : { capabilities: capabilityList(py.capabilities, filePath) }), ...(py.tools === undefined ? {} : { tools: stringList(py.tools, "permissions.tools", filePath) }),
      ...(py.deny_tools === undefined ? {} : { denyTools: stringList(py.deny_tools, "permissions.deny_tools", filePath) }), ...(writable === undefined ? {} : { writable }),
      ...(protectedList === undefined ? {} : { protected: protectedList }), ...(py.dispatch === undefined ? {} : { dispatch: py.dispatch }), ...(py.mcp === undefined ? {} : { mcp: py.mcp }),
    };
  }
  let exitSpec: RoleExitSpec = { requireToolEvidence: false, criteria: [] };
  if (roleYaml.exit !== undefined) {
    if (typeof roleYaml.exit !== "object" || roleYaml.exit === null || Array.isArray(roleYaml.exit)) throw new Error(`exit must be an object in ${filePath}`);
    const ey = roleYaml.exit as Record<string, unknown>;
    assertKeys(ey, EXIT_KEYS, "exit", filePath);
    const requireToolEvidence = ey.require_tool_evidence === undefined ? false : ey.require_tool_evidence;
    if (typeof requireToolEvidence !== "boolean") throw new Error(`exit.require_tool_evidence must be a boolean in ${filePath}`);
    const requiredTools = ey.required_tools === undefined ? undefined : stringList(ey.required_tools, "exit.required_tools", filePath);
    const requiredArtifacts = ey.required_artifacts === undefined ? undefined : stringList(ey.required_artifacts, "exit.required_artifacts", filePath);
    const requiredChecks = ey.required_checks === undefined ? undefined : stringList(ey.required_checks, "exit.required_checks", filePath);
    if (ey.require_test_execution !== undefined && typeof ey.require_test_execution !== "boolean") throw new Error(`exit.require_test_execution must be a boolean in ${filePath}`);
    if (ey.require_command_verification !== undefined && typeof ey.require_command_verification !== "boolean") throw new Error(`exit.require_command_verification must be a boolean in ${filePath}`);
    if (ey.require_algo_deliverables !== undefined && typeof ey.require_algo_deliverables !== "boolean") throw new Error(`exit.require_algo_deliverables must be a boolean in ${filePath}`);
    exitSpec = {
      requireToolEvidence, ...(requiredTools !== undefined ? { requiredTools } : {}), ...(requiredArtifacts !== undefined ? { requiredArtifacts } : {}),
      ...(requiredChecks !== undefined ? { requiredChecks } : {}), ...parseExitContractsYaml(ey, "exit", filePath),
      ...(ey.require_test_execution !== undefined ? { requireTestExecution: ey.require_test_execution } : {}), ...(ey.require_command_verification !== undefined ? { requireCommandVerification: ey.require_command_verification } : {}),
      ...(ey.require_algo_deliverables !== undefined ? { requireAlgoDeliverables: ey.require_algo_deliverables } : {}), criteria: ey.criteria === undefined ? [] : stringList(ey.criteria, "exit.criteria", filePath),
    };
  }
  const baseDraft = { id, name, description, ...(model !== undefined ? { model } : {}), ...(thinking !== undefined ? { thinking } : {}), ...(internal !== undefined ? { internal } : {}), ...(pack !== undefined ? { pack } : {}), ...(tier !== undefined ? { tier } : {}), ...(independentVerification !== undefined ? { independentVerification } : {}), stance, method, permissions, exit: exitSpec };
  const workflow: RoleWorkflowSpec | undefined = roleYaml.workflow !== undefined ? parseRoleWorkflowYaml(roleYaml.workflow, { ...baseDraft, source, filePath, contentSha256: "" }, filePath) : undefined;
  const draft = { ...baseDraft, ...(workflow ? { workflow } : {}) };
  return { ...draft, source, filePath, contentSha256: computeRoleContentSha256(draft) };
}

export function serializeRoleYaml(role: Omit<RoleSpec, "source" | "filePath" | "contentSha256">): string {
  const norm = role.stance.replace(/\r\n/g, "\n");
  const stanceHeader = !norm.endsWith("\n") ? "stance: |2-" : norm.endsWith("\n\n") ? "stance: |2+" : "stance: |2";
  const stanceLines = (norm.endsWith("\n") ? norm.slice(0, -1) : norm).split("\n").map((l) => (l ? `  ${l}` : ""));
  const lines = [
    `id: ${formatYamlScalar(role.id)}`, `name: ${JSON.stringify(role.name)}`, `description: ${JSON.stringify(role.description)}`,
    ...(role.model !== undefined ? [`model: ${JSON.stringify(role.model)}`] : []),
    ...(role.thinking !== undefined ? [`thinking: ${formatYamlScalar(role.thinking)}`] : []),
    ...(role.internal !== undefined ? [`internal: ${role.internal}`] : []),
    ...(role.pack !== undefined ? [`pack: ${formatYamlScalar(role.pack)}`] : []),
    ...(role.tier !== undefined ? [`tier: ${formatYamlScalar(role.tier)}`] : []),
    ...(role.independentVerification !== undefined ? [`independent_verification: ${role.independentVerification}`] : []),
    stanceHeader, ...stanceLines, "method:", ...role.method.map((step) => `  - ${JSON.stringify(step)}`),
  ];
  const arr = (k: string, v: readonly string[]) => `  ${k}: [${v.map((i) => JSON.stringify(i)).join(", ")}]`;
  const { capabilities, tools, denyTools, writable, protected: prot, dispatch, mcp } = role.permissions;
  if (capabilities !== undefined || tools !== undefined || denyTools !== undefined || writable !== undefined || prot !== undefined || dispatch !== undefined || mcp !== undefined) {
    lines.push("permissions:");
    if (capabilities !== undefined) lines.push(arr("capabilities", capabilities));
    if (tools !== undefined) lines.push(arr("tools", tools));
    if (denyTools !== undefined) lines.push(arr("deny_tools", denyTools));
    if (writable !== undefined) lines.push(arr("writable", writable));
    if (prot !== undefined) lines.push(arr("protected", prot));
    if (dispatch !== undefined) lines.push(`  dispatch: ${dispatch}`);
    if (mcp !== undefined) lines.push(`  mcp: ${mcp}`);
  }
  const { requireToolEvidence, requiredTools, requiredArtifacts, requiredChecks, requireTestExecution, requireCommandVerification, requireAlgoDeliverables, criteria } = role.exit;
  if (requireToolEvidence || requiredTools !== undefined || requiredArtifacts !== undefined || requiredChecks !== undefined
    || role.exit.expectedCoverage || role.exit.evidenceContracts || role.exit.checkAssertions || requireTestExecution !== undefined
    || requireCommandVerification !== undefined || requireAlgoDeliverables !== undefined || criteria.length > 0) {
    lines.push("exit:", `  require_tool_evidence: ${requireToolEvidence}`);
    if (requiredTools !== undefined) lines.push(arr("required_tools", requiredTools));
    if (requiredArtifacts !== undefined) lines.push(arr("required_artifacts", requiredArtifacts));
    if (requiredChecks !== undefined) lines.push(arr("required_checks", requiredChecks));
    lines.push(...serializeExitContractsYaml(role.exit));
    if (requireTestExecution !== undefined) lines.push(`  require_test_execution: ${requireTestExecution}`);
    if (requireCommandVerification !== undefined) lines.push(`  require_command_verification: ${requireCommandVerification}`);
    if (requireAlgoDeliverables !== undefined) lines.push(`  require_algo_deliverables: ${requireAlgoDeliverables}`);
    if (criteria.length > 0) lines.push("  criteria:", ...criteria.map((i) => `    - ${JSON.stringify(i)}`));
  }
  if (role.workflow) lines.push(...serializeRoleWorkflowYaml(role.workflow));
  return `${lines.join("\n")}\n`;
}

import { reviewPolicyDefaults } from "./flow-runtime-policy.ts";
import type {
  FlowGraphPatch, FlowGraphSpec, FlowNodeSpec, FlowPolicies, GateNodeConfig, GraphValidationResult,
} from "../core/graph-types.ts";
import { isInternalRole } from "../core/policy.ts";
import { mergeExitContracts } from "../core/scope.ts";
import type { RoleSpec } from "../core/types.ts";
import { classifyDispatchTierHint, type DispatchTierHint } from "../flow/execution-tier.ts";
import {
  compileContractParallelVerify, compileExperimentLoop, compileFanOutJoin, compileInterrogateGraph, compileLinearChain,
  normalizePolicies, validateFlowGraph, type FanOutShardInput,
} from "../flow/graph.ts";
import { resolveGraphContractTargetNodeId } from "../flow/board.ts";
import { parseCheckAssertionsInput } from "../flow/check-assertions.ts";
import { isGitRepo } from "../flow/worktree.ts";
import { parsePatchEvidenceContracts, parsePatchExpectedCoverage } from "./flow-scope-sync.ts";

function asStr(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}
function asStrArr(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
  return out.length > 0 ? out : undefined;
}
function asStrArrKeepEmpty(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
}

const parseExpectedCoverage = (raw: unknown) => {
  const p = parsePatchExpectedCoverage(raw);
  return p && p.length > 0 ? p : undefined;
};
const parseEvidenceContracts = (raw: unknown) => {
  const p = parsePatchEvidenceContracts(raw);
  return p && p.length > 0 ? p : undefined;
};

const ALLOWED_GATE_KEYS = new Set(["id", "command", "cwd", "timeoutSec", "expectExitCode", "parseJsonMetricsPath", "repairTargetNodeId", "assertions", "optional"]);

export function normalizeGateConfig(raw: unknown, label: string): GateNodeConfig & { id?: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Gate "${label}" must be an object.`);
  const r = raw as Record<string, unknown>;
  const unknown = Object.keys(r).filter((k) => !ALLOWED_GATE_KEYS.has(k));
  if (unknown.length > 0) throw new Error(`Gate "${label}" has unsupported field(s): [${unknown.join(", ")}].`);
  const command = asStr(r.command);
  if (!command) throw new Error(`Gate "${label}" requires a non-empty string command.`);
  const checkStr = (k: string): string | undefined => {
    if (r[k] === undefined) return undefined;
    const s = asStr(r[k]);
    if (!s) throw new Error(`Gate "${label}" field "${k}" must be a non-empty string.`);
    return s;
  };
  const id = checkStr("id"), cwd = checkStr("cwd"), parseJsonMetricsPath = checkStr("parseJsonMetricsPath"), repairTargetNodeId = checkStr("repairTargetNodeId");
  let timeoutSec: number | undefined;
  if (r.timeoutSec !== undefined) {
    if (typeof r.timeoutSec !== "number" || !Number.isFinite(r.timeoutSec) || r.timeoutSec <= 0) throw new Error(`Gate "${label}" field "timeoutSec" must be a positive number.`);
    timeoutSec = r.timeoutSec;
  }
  let expectExitCode: number | undefined;
  if (r.expectExitCode !== undefined) {
    if (typeof r.expectExitCode !== "number" || !Number.isInteger(r.expectExitCode)) throw new Error(`Gate "${label}" field "expectExitCode" must be an integer.`);
    expectExitCode = r.expectExitCode;
  }
  if (r.optional !== undefined && typeof r.optional !== "boolean") throw new Error(`Gate "${label}" field "optional" must be a boolean.`);
  if (r.assertions !== undefined && !Array.isArray(r.assertions)) throw new Error(`Gate "${label}" field "assertions" must be an array.`);
  const assertions = r.assertions !== undefined ? parseCheckAssertionsInput(r.assertions) : undefined;
  return {
    command, ...(id ? { id } : {}), ...(cwd ? { cwd } : {}), ...(timeoutSec !== undefined ? { timeoutSec } : {}),
    ...(expectExitCode !== undefined ? { expectExitCode } : {}), ...(parseJsonMetricsPath ? { parseJsonMetricsPath } : {}),
    ...(repairTargetNodeId ? { repairTargetNodeId } : {}), ...(assertions?.length ? { assertions } : {}),
    ...(r.optional === true ? { optional: true } : {}),
  };
}

export function parseNodeSpecs(rawNodes: unknown): FlowNodeSpec[] {
  if (!Array.isArray(rawNodes) || rawNodes.length === 0) throw new Error("nodes must be a non-empty array.");
  return rawNodes.map((raw, idx) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Invalid node at index ${idx}.`);
    const r = raw as Record<string, unknown>;
    const id = asStr(r.id);
    if (!id) throw new Error(`Node at index ${idx} requires a string id.`);
    const kind = (asStr(r.kind) ?? "role") as FlowNodeSpec["kind"];
    const dependsOn = Array.isArray(r.dependsOn) ? r.dependsOn.filter((d): d is string => typeof d === "string" && Boolean(d.trim())).map((d) => d.trim()) : [];
    const tools = asStrArrKeepEmpty(r.tools), writableScope = asStrArrKeepEmpty(r.writableScope), requiredChecks = asStrArr(r.requiredChecks);
    const expectedCoverage = parseExpectedCoverage(r.expectedCoverage), evidenceContracts = parseEvidenceContracts(r.evidenceContracts);
    const checkAssertions = parseCheckAssertionsInput(r.checkAssertions), fallbackModels = asStrArr(r.fallbackModels);
    const gate = r.gate !== undefined ? (() => { const { id: _ignored, ...cfg } = normalizeGateConfig(r.gate, id); return cfg; })() : undefined;
    return {
      id, ...(asStr(r.title) ? { title: asStr(r.title) } : {}), kind, ...(asStr(r.role) ? { role: asStr(r.role) } : {}), dependsOn,
      ...(r.join === "any" || r.join === "all" ? { join: r.join } : {}), ...(r.brief !== undefined ? { brief: r.brief as FlowNodeSpec["brief"] } : {}),
      ...(tools !== undefined ? { tools } : {}), ...(writableScope !== undefined ? { writableScope } : {}), ...(requiredChecks ? { requiredChecks } : {}),
      ...(expectedCoverage ? { expectedCoverage } : {}), ...(evidenceContracts ? { evidenceContracts } : {}), ...(checkAssertions?.length ? { checkAssertions } : {}),
      ...(r.workspace === "inherit" || r.workspace === "worktree" ? { workspace: r.workspace } : {}),
      ...(r.sessionMode === "fresh" || r.sessionMode === "reuse" ? { sessionMode: r.sessionMode } : {}),
      ...(asStr(r.sessionGroup) ? { sessionGroup: asStr(r.sessionGroup) } : {}), ...(fallbackModels ? { fallbackModels } : {}),
      ...(asStr(r.repairTargetNodeId) ? { repairTargetNodeId: asStr(r.repairTargetNodeId) } : {}),
      ...(typeof r.maxAttempts === "number" ? { maxAttempts: r.maxAttempts } : {}), ...(typeof r.stallTimeoutSec === "number" ? { stallTimeoutSec: r.stallTimeoutSec } : {}),
      ...(r.skipOnUpstreamFail === true ? { skipOnUpstreamFail: true } : {}), ...(gate ? { gate } : {}),
      ...(r.merge && typeof r.merge === "object" ? { merge: r.merge as FlowNodeSpec["merge"] } : {}),
      ...(r.human && typeof r.human === "object" ? { human: r.human as FlowNodeSpec["human"] } : {}),
    };
  });
}

const hasNonEmptyParam = (v: unknown): boolean =>
  Array.isArray(v) ? v.length > 0 : (typeof v === "string" ? v.trim().length > 0 : Boolean(v && typeof v === "object" && Object.keys(v as object).length > 0));

function assertNoIgnoredDispatchFields(params: Record<string, unknown>, modeLabel: string, forbidden: readonly string[], hint: string): void {
  const present = forbidden.filter((k) => hasNonEmptyParam(params[k]));
  if (present.length > 0) {
    throw new Error(`Conflicting enhance_flow_start parameters: ${modeLabel} ignores [${present.join(", ")}]. ${hint}`);
  }
}

export function buildAndValidateStartGraph(input: {
  params: Record<string, unknown>;
  goal: string;
  cwd: string;
  rolesMap: ReadonlyMap<string, RoleSpec>;
  defaultMaxRepairRounds: number;
  defaultMaxCostUsd?: number;
  defaultMaxWallClockSec?: number;
  defaultSoloBlindCritiqueMode?: FlowPolicies["soloBlindCritiqueMode"];
  escalationBrainModel?: string;
  escalateAfterFailures?: number;
}): { spec: FlowGraphSpec; validation: GraphValidationResult; roles: RoleSpec[]; isGraphMode: boolean } {
  const {
    params, goal, cwd, rolesMap, defaultMaxRepairRounds, defaultMaxCostUsd, defaultMaxWallClockSec,
    defaultSoloBlindCritiqueMode, escalationBrainModel, escalateAfterFailures,
  } = input;
  const userPolicies = (params.policies && typeof params.policies === "object" && !Array.isArray(params.policies)
    ? params.policies : {}) as Partial<FlowPolicies>;
  const rawPolicies: Partial<FlowPolicies> = {
    ...reviewPolicyDefaults({
      brainModel: escalationBrainModel, escalateToBrainAfterFailures: escalateAfterFailures, soloBlindCritiqueMode: defaultSoloBlindCritiqueMode,
    }),
    ...(defaultMaxCostUsd && defaultMaxCostUsd > 0 ? { maxCostUsd: defaultMaxCostUsd } : {}),
    ...(defaultMaxWallClockSec && defaultMaxWallClockSec > 0 ? { maxWallClockSec: defaultMaxWallClockSec } : {}),
    ...userPolicies,
  };
  const maxRepairRounds = typeof params.maxRepairRounds === "number" ? params.maxRepairRounds : (rawPolicies.maxRepairRounds ?? defaultMaxRepairRounds);
  const git = isGitRepo(cwd);

  let spec: FlowGraphSpec;
  let isGraphMode = false;
  const deliveryNodeId = asStr(params.deliveryNodeId);
  if (Array.isArray(params.nodes) && params.nodes.length > 0) {
    assertNoIgnoredDispatchFields(params, 'explicit "nodes"', ["roles", "workers", "shards", "adversaries", "scorerCommand", "workerBrief"], 'Put all assignments inside "nodes" or switch to the matching preset.');
    isGraphMode = true;
    spec = { version: 1, goal, preset: (asStr(params.preset) as FlowGraphSpec["preset"]) ?? "custom", ...(deliveryNodeId ? { deliveryNodeId } : {}), nodes: parseNodeSpecs(params.nodes), policies: normalizePolicies({ ...rawPolicies, maxRepairRounds }) };
  } else if (asStr(params.preset) && asStr(params.preset) !== "linear") {
    isGraphMode = true;
    const preset = asStr(params.preset);
    if (preset === "fan_out_join" && Array.isArray(params.shards)) {
      assertNoIgnoredDispatchFields(params, 'preset "fan_out_join"', ["roles", "workers", "scorerCommand", "workerBrief"], 'Pass worker definitions in "shards" only.');
      const normGate = params.gate !== undefined ? normalizeGateConfig(params.gate, "fan_out_join.gate") : undefined;
      spec = compileFanOutJoin({
        goal, shards: params.shards as FanOutShardInput[],
        ...(params.merge && typeof params.merge === "object" ? { merge: params.merge as any } : {}),
        ...(normGate ? { gate: normGate } : {}),
        ...(params.joinRole && typeof params.joinRole === "object" ? { joinRole: params.joinRole as any } : {}),
        ...(deliveryNodeId ? { deliveryNodeId } : {}),
        policies: { ...rawPolicies, maxRepairRounds },
      });
    } else if (preset === "contract_parallel_verify" && Array.isArray(params.workers)) {
      assertNoIgnoredDispatchFields(params, 'preset "contract_parallel_verify"', ["roles", "shards", "merge", "scorerCommand", "workerBrief"], 'Pass worker definitions in "workers" only.');
      spec = compileContractParallelVerify({
        goal,
        contract: (params.contract && typeof params.contract === "object" ? params.contract : { brief: goal }) as any,
        workers: params.workers as FanOutShardInput[],
        ...(asStr(params.gateCommand) ? { gateCommand: asStr(params.gateCommand) } : {}),
        ...(asStr(params.reviewerRole) ? { reviewerRole: asStr(params.reviewerRole) } : {}),
        ...(params.landingMode === "apply" || params.landingMode === "branch_preview" ? { landingMode: params.landingMode } : {}),
        policies: { ...rawPolicies, maxRepairRounds },
      });
    } else if (preset === "experiment_loop" && asStr(params.scorerCommand)) {
      assertNoIgnoredDispatchFields(params, 'preset "experiment_loop"', ["roles", "workers", "shards", "merge", "joinRole"], 'Pass workerRole/workerBrief/scorerCommand only.');
      const defaultExpWorker = rolesMap.has("worker") ? "worker" : (rolesMap.has("algo") ? "algo" : "dev");
      spec = compileExperimentLoop({
        goal,
        workerRole: asStr(params.workerRole) ?? defaultExpWorker,
        workerBrief: (params.workerBrief as any) ?? goal,
        scorerCommand: asStr(params.scorerCommand)!,
        ...(asStr(params.metricsPath) ? { metricsPath: asStr(params.metricsPath) } : {}),
        maxRounds: maxRepairRounds,
        policies: rawPolicies,
      });
    } else if (preset === "interrogate") {
      assertNoIgnoredDispatchFields(params, 'preset "interrogate"', ["roles", "workers", "shards", "scorerCommand", "workerBrief", "merge", "landingMode"], 'Pass "goal" with optional "adversaries" and "verifierRole" only.');
      const defaultAdvRole = rolesMap.has("verifier") ? "verifier" : (rolesMap.has("qa") ? "qa" : (rolesMap.has("reviewer") ? "reviewer" : "verifier"));
      spec = compileInterrogateGraph({
        goal,
        ...(Array.isArray(params.adversaries) && params.adversaries.length > 0 ? { adversaries: params.adversaries as FanOutShardInput[] } : {}),
        ...(asStr(params.verifierRole) ? { verifierRole: asStr(params.verifierRole) } : {}),
        defaultRole: defaultAdvRole,
        rolesMap,
        policies: { ...rawPolicies, ...(typeof params.maxRepairRounds === "number" ? { maxRepairRounds } : {}) },
      });
    } else {
      throw new Error(`Preset "${preset}" requires matching parameters (shards / workers / scorerCommand) or explicit nodes.`);
    }
  } else {
    assertNoIgnoredDispatchFields(
      params,
      'linear "roles" chain',
      ["workers", "shards", "adversaries", "verifierRole", "scorerCommand", "workerBrief", "merge", "gate", "joinRole", "contract"],
      'Use explicit "nodes" with per-node brief/dependsOn, or set preset="contract_parallel_verify" / "fan_out_join" / "experiment_loop" / "interrogate" so task briefs are not silently dropped.',
    );
    const roleIds = asStrArr(params.roles);
    if (!roleIds) throw new Error("enhance_flow_start requires a non-empty roles array or nodes graph.");
    const roleSpecs = roleIds.map((id) => {
      const r = rolesMap.get(id);
      if (id === "supervisor" || (r && isInternalRole(r))) throw new Error(`Role "${id}" is an internal monitor and cannot run as a Flow stage.`);
      if (!r) throw new Error(`Unknown role "${id}".`);
      return r;
    });
    spec = compileLinearChain(roleSpecs, goal, { ...rawPolicies, maxRepairRounds });
    isGraphMode = true;
  }

  if (deliveryNodeId && !spec.deliveryNodeId) spec = { ...spec, deliveryNodeId };
  const topCoverage = parseExpectedCoverage(params.expectedCoverage);
  const topContracts = parseEvidenceContracts(params.evidenceContracts);
  const topAssertions = parseCheckAssertionsInput(params.checkAssertions);
  if (topCoverage || topContracts || topAssertions?.length) {
    const owner = resolveGraphContractTargetNodeId(spec.nodes, id => rolesMap.get(id));
    const target = spec.nodes.find(n => n.id === owner) ?? [...spec.nodes].reverse().find(n => n.kind === "gate");
    if (!target || (target.kind === "gate" && (topCoverage || topContracts))) throw new Error("No delivery node can enforce the requested contracts.");
    if (topAssertions?.length) {
      const localIds = new Set(target.checkAssertions?.map(a => a.id));
      target.mandateAssertionIds = topAssertions.map(a => a.id).filter(id => !localIds.has(id));
    }
    Object.assign(target, mergeExitContracts(target, { expectedCoverage: topCoverage, evidenceContracts: topContracts, checkAssertions: topAssertions }));
  }
  const validation = validateFlowGraph({ spec, roles: rolesMap, isGitRepo: git });
  const roles = spec.nodes
    .filter((n) => n.kind === "role" && n.role && rolesMap.has(n.role))
    .map((n) => {
      const base = rolesMap.get(n.role!)!;
      return { ...base, exit: { ...base.exit, ...mergeExitContracts(base.exit, n) } };
    });
  return { spec: validation.normalizedSpec ?? spec, validation, roles, isGraphMode };
}

export function formatGraphWavesSummary(spec: FlowGraphSpec, validation: GraphValidationResult): string {
  const byId = new Map(spec.nodes.map((n) => [n.id, n]));
  return validation.waves
    .map((wave, i) => `W${i}[${wave.map((id) => {
      const n = byId.get(id);
      const wt = validation.effectiveWorkspaceByNode[id] === "worktree" ? ":wt" : "";
      return n?.kind === "role" ? `${id}(${n.role}${wt})` : `${id}(${n?.kind ?? "?"})`;
    }).join(" | ")}]`)
    .join(" → ");
}

export function buildCompiledDispatchSummary(
  spec: FlowGraphSpec,
  validation: GraphValidationResult,
  opts?: { roles?: readonly RoleSpec[]; hasExplicitVerificationContract?: boolean },
): {
  preset: string; waves: string[][]; executionTierHint?: DispatchTierHint;
  nodes: Array<{ id: string; kind: string; role?: string; dependsOn: string[]; writableScope?: string[]; brief?: string }>;
} {
  const executionTierHint = opts?.roles
    ? classifyDispatchTierHint({
        spec,
        roles: opts.roles,
        hasExplicitVerificationContract: opts.hasExplicitVerificationContract,
      })
    : undefined;
  return {
    preset: spec.preset ?? "custom",
    waves: validation.waves.map((w) => [...w]),
    ...(executionTierHint ? { executionTierHint } : {}),
    nodes: spec.nodes.map((n) => {
      const rawBrief = typeof n.brief === "string" ? n.brief.trim() : (n.brief?.owns?.trim() ?? "");
      return {
        id: n.id, kind: n.kind, ...(n.role ? { role: n.role } : {}), dependsOn: [...n.dependsOn],
        ...(n.writableScope?.length ? { writableScope: [...n.writableScope] } : {}),
        ...(rawBrief ? { brief: rawBrief.length > 160 ? `${rawBrief.slice(0, 159)}…` : rawBrief } : {}),
      };
    }),
  };
}

export function parsePatchObject(rawPatch: unknown): FlowGraphPatch {
  if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
    throw new Error("enhance_flow_control patch requires a patch object with addNodes, skipNodeIds, or rewireDeps.");
  }
  const r = rawPatch as Record<string, unknown>;
  let rewireDeps: FlowGraphPatch["rewireDeps"];
  if (r.rewireDeps !== undefined) {
    if (!Array.isArray(r.rewireDeps)) throw new Error("patch.rewireDeps must be an array of { nodeId, dependsOn }.");
    rewireDeps = r.rewireDeps.map((item, i) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`patch.rewireDeps[${i}] must be an object.`);
      const row = item as Record<string, unknown>, nodeId = typeof row.nodeId === "string" ? row.nodeId.trim() : "";
      const deps = Array.isArray(row.dependsOn) && row.dependsOn.every((d) => typeof d === "string" && d.trim())
        ? row.dependsOn.map((d) => (d as string).trim()) : null;
      if (!nodeId || !deps) throw new Error(`patch.rewireDeps[${i}] requires non-empty nodeId and string[] dependsOn.`);
      return { nodeId, dependsOn: deps };
    });
  }
  return {
    ...(Array.isArray(r.addNodes) && r.addNodes.length > 0 ? { addNodes: parseNodeSpecs(r.addNodes) } : {}),
    ...(asStrArr(r.skipNodeIds) ? { skipNodeIds: asStrArr(r.skipNodeIds) } : {}),
    ...(rewireDeps?.length ? { rewireDeps } : {}),
  };
}

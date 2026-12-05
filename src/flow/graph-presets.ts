import {
  DEFAULT_FLOW_POLICIES, type FlowGraphSpec, type FlowNodeSpec, type FlowPolicies, type GateNodeConfig, type MergeNodeConfig, type NodeBrief, type WorkspaceMode,
} from "../core/graph-types.ts";
import { isRoleReadOnly, roleAllowsBash } from "../core/policy.ts";
import type { RoleSpec } from "../core/types.ts";

export function normalizePolicies(raw?: Partial<FlowPolicies>): FlowPolicies {
  const brain = raw?.escalationBrainModel?.trim();
  const escAfter = typeof raw?.escalateAfterFailures === "number" && Number.isFinite(raw.escalateAfterFailures)
    ? Math.max(0, Math.min(6, Math.floor(raw.escalateAfterFailures))) : undefined;
  const maxCostUsd = typeof raw?.maxCostUsd === "number" && Number.isFinite(raw.maxCostUsd) && raw.maxCostUsd > 0
    ? Math.min(1_000, raw.maxCostUsd) : undefined;
  const maxWallClockSec = typeof raw?.maxWallClockSec === "number" && Number.isFinite(raw.maxWallClockSec) && raw.maxWallClockSec > 0
    ? Math.min(86_400, Math.floor(raw.maxWallClockSec)) : undefined;
  const critiqueMode = raw?.soloBlindCritiqueMode === "auto" || raw?.soloBlindCritiqueMode === "always" || raw?.soloBlindCritiqueMode === "off"
    ? raw.soloBlindCritiqueMode : undefined;
  return {
    maxConcurrency: Math.max(1, Math.min(8, Math.floor(raw?.maxConcurrency ?? DEFAULT_FLOW_POLICIES.maxConcurrency))),
    maxRepairRounds: Math.max(0, Math.min(10, Math.floor(raw?.maxRepairRounds ?? DEFAULT_FLOW_POLICIES.maxRepairRounds))),
    workspaceStrategy: raw?.workspaceStrategy ?? DEFAULT_FLOW_POLICIES.workspaceStrategy,
    pauseOnWaitingInput: raw?.pauseOnWaitingInput ?? DEFAULT_FLOW_POLICIES.pauseOnWaitingInput,
    enableSessionReuse: raw?.enableSessionReuse ?? DEFAULT_FLOW_POLICIES.enableSessionReuse,
    ...(brain ? { escalationBrainModel: brain } : {}),
    ...(escAfter !== undefined ? { escalateAfterFailures: escAfter } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(maxWallClockSec !== undefined ? { maxWallClockSec } : {}),
    ...(critiqueMode ? { soloBlindCritiqueMode: critiqueMode } : {}),
  };
}

export function compileLinearChain(roles: readonly RoleSpec[], goal: string, policies?: Partial<FlowPolicies>): FlowGraphSpec {
  const counts = new Map<string, number>(), seen = new Map<string, number>();
  for (const r of roles) counts.set(r.id, (counts.get(r.id) ?? 0) + 1);
  const firstWritableIdx = roles.findIndex((r) => !isRoleReadOnly(r));
  const nodeIds = roles.map((r) => {
    const n = (seen.get(r.id) ?? 0) + 1;
    seen.set(r.id, n);
    return (counts.get(r.id) ?? 0) > 1 ? `${r.id}-${n}` : r.id;
  });
  const firstWritableId = firstWritableIdx >= 0 ? nodeIds[firstWritableIdx] : undefined;
  const nodes: FlowNodeSpec[] = roles.map((role, idx) => ({
    id: nodeIds[idx]!, title: role.name, kind: "role", role: role.id,
    dependsOn: idx === 0 ? [] : [nodeIds[idx - 1]!], workspace: "inherit",
    sessionMode: idx === firstWritableIdx ? "reuse" : "fresh",
    ...(firstWritableIdx >= 0 && idx > firstWritableIdx && firstWritableId ? { repairTargetNodeId: firstWritableId } : {}),
  }));
  return {
    version: 1, goal, preset: "linear", nodes,
    policies: normalizePolicies({ maxConcurrency: 1, workspaceStrategy: "auto_worktree", pauseOnWaitingInput: "whole_flow", ...policies }),
  };
}

export interface FanOutShardInput {
  id?: string; title?: string; role: string; brief: NodeBrief | string;
  tools?: string[]; writableScope?: string[]; workspace?: WorkspaceMode; fallbackModels?: string[];
}

export function compileFanOutJoin(input: {
  goal: string; baseName?: string; shards: readonly FanOutShardInput[];
  merge?: Omit<MergeNodeConfig, "sourceNodeIds"> & { id?: string };
  gate?: GateNodeConfig & { id?: string };
  joinRole?: { id?: string; role: string; title?: string; brief?: NodeBrief | string };
  deliveryNodeId?: string; policies?: Partial<FlowPolicies>;
}): FlowGraphSpec {
  const base = (input.baseName ?? "shard").replace(/[^a-z0-9_-]/gi, "-").toLowerCase() || "shard";
  const shardNodes: FlowNodeSpec[] = input.shards.map((s, idx) => ({ id: s.id ?? `${base}-${idx + 1}`, ...(s.title ? { title: s.title } : {}), kind: "role", role: s.role, dependsOn: [], brief: s.brief, ...(s.tools ? { tools: [...s.tools] } : {}), ...(s.writableScope ? { writableScope: [...s.writableScope] } : {}), ...(s.workspace ? { workspace: s.workspace } : {}), ...(s.fallbackModels ? { fallbackModels: [...s.fallbackModels] } : {}) }));
  const nodes: FlowNodeSpec[] = [...shardNodes];
  let tailDeps = shardNodes.map((n) => n.id);
  if (input.merge) {
    const { id = "merge", landingMode = "apply", conflictPolicy = "spawn_resolver", resolverRoleId } = input.merge;
    nodes.push({
      id, title: "Merge parallel branches", kind: "merge", dependsOn: [...tailDeps],
      merge: { sourceNodeIds: [...tailDeps], landingMode, conflictPolicy, ...(resolverRoleId !== undefined ? { resolverRoleId } : {}) },
    });
    tailDeps = [id];
  }
  if (input.gate) {
    const { id: rawGateId, ...gateRest } = input.gate;
    const gateId = rawGateId ?? "verify-gate";
    nodes.push({ id: gateId, title: `Gate: ${gateRest.command}`, kind: "gate", dependsOn: [...tailDeps], ...(gateRest.repairTargetNodeId ? { repairTargetNodeId: gateRest.repairTargetNodeId } : {}), gate: { ...gateRest } });
    tailDeps = [gateId];
  }
  if (input.joinRole) nodes.push({ id: input.joinRole.id ?? input.joinRole.role, ...(input.joinRole.title ? { title: input.joinRole.title } : {}), kind: "role", role: input.joinRole.role, dependsOn: [...tailDeps], ...(input.joinRole.brief ? { brief: input.joinRole.brief } : {}), sessionMode: "fresh" });
  return { version: 1, goal: input.goal, preset: "fan_out_join", ...(input.deliveryNodeId ? { deliveryNodeId: input.deliveryNodeId } : {}), nodes, policies: normalizePolicies(input.policies) };
}

export function compileContractParallelVerify(input: { goal: string; contract: { id?: string; role?: string; brief: NodeBrief | string; writableScope?: string[] }; workers: readonly FanOutShardInput[]; gateCommand?: string; reviewerRole?: string; landingMode?: "apply" | "branch_preview"; policies?: Partial<FlowPolicies> }): FlowGraphSpec {
  const contractId = input.contract.id ?? "contract", workerIds: string[] = [];
  const nodes: FlowNodeSpec[] = [{ id: contractId, title: "Contract & Architecture", kind: "role", role: input.contract.role ?? "planner", dependsOn: [], brief: input.contract.brief, ...(input.contract.writableScope ? { writableScope: [...input.contract.writableScope] } : {}), workspace: "inherit" }];
  input.workers.forEach((w, idx) => {
    const id = w.id ?? `worker-${idx + 1}`; workerIds.push(id);
    nodes.push({ id, ...(w.title ? { title: w.title } : {}), kind: "role", role: w.role, dependsOn: [contractId], brief: w.brief, ...(w.tools ? { tools: [...w.tools] } : {}), ...(w.writableScope ? { writableScope: [...w.writableScope] } : {}), workspace: w.workspace ?? (input.workers.length > 1 ? "worktree" : "inherit"), ...(w.fallbackModels ? { fallbackModels: [...w.fallbackModels] } : {}) });
  });
  let tailDeps = [...workerIds];
  if (input.workers.length > 1) { nodes.push({ id: "merge", title: "Merge Worktrees", kind: "merge", dependsOn: [...workerIds], merge: { sourceNodeIds: [...workerIds], landingMode: input.landingMode ?? "apply", conflictPolicy: "spawn_resolver" } }); tailDeps = ["merge"]; }
  if (input.gateCommand) { nodes.push({ id: "gate", title: `Gate: ${input.gateCommand}`, kind: "gate", dependsOn: [...tailDeps], gate: { command: input.gateCommand } }); tailDeps = ["gate"]; }
  if (input.reviewerRole !== undefined ? Boolean(input.reviewerRole) : true) { const revId = input.reviewerRole || "reviewer"; nodes.push({ id: revId, title: "Independent Review", kind: "role", role: revId, dependsOn: [...tailDeps], workspace: "inherit", sessionMode: "fresh" }); }
  return { version: 1, goal: input.goal, preset: "contract_parallel_verify", nodes, policies: normalizePolicies(input.policies) };
}

export function compileExperimentLoop(input: { goal: string; workerRole?: string; workerBrief: NodeBrief | string; scorerCommand: string; metricsPath?: string; maxRounds?: number; policies?: Partial<FlowPolicies> }): FlowGraphSpec {
  const workerId = input.workerRole ?? "worker";
  return { version: 1, goal: input.goal, preset: "experiment_loop", nodes: [{ id: workerId, title: "Experiment Candidate", kind: "role", role: workerId, dependsOn: [], brief: input.workerBrief, workspace: "inherit", sessionMode: "reuse" }, { id: "scorer-gate", title: `Scorer: ${input.scorerCommand}`, kind: "gate", dependsOn: [workerId], repairTargetNodeId: workerId, gate: { command: input.scorerCommand, repairTargetNodeId: workerId, ...(input.metricsPath ? { parseJsonMetricsPath: input.metricsPath } : {}) } }], policies: normalizePolicies({ maxConcurrency: 1, maxRepairRounds: input.maxRounds ?? 3, workspaceStrategy: "inherit_only", ...input.policies }) };
}

const INTERROGATE_READ_BASH_TOOLS = ["read", "grep", "glob", "find", "lsp", "bash"];

export function compileInterrogateGraph(input: {
  goal: string; adversaries?: readonly FanOutShardInput[]; verifierRole?: string; defaultRole?: string;
  rolesMap?: ReadonlyMap<string, RoleSpec>; policies?: Partial<FlowPolicies>;
}): FlowGraphSpec {
  const defaultRole = input.defaultRole ?? "verifier", verifierRole = input.verifierRole ?? defaultRole;
  const needsBashReadNarrow = (roleId: string): boolean => {
    if (input.rolesMap?.has(roleId)) return roleAllowsBash(input.rolesMap.get(roleId));
    return roleId === "verifier" || roleId === "qa";
  };
  const rawAdvs: readonly FanOutShardInput[] = input.adversaries?.length ? input.adversaries : [
    {
      id: "adversary-1", title: "Adversary 1 · Behavior & Edge Cases", role: defaultRole,
      brief: {
        owns: `Adversarially interrogate "${input.goal}" for functional bugs, boundary/edge-case failures, contract mismatches, and false-positive checks.`,
        nonGoals: ["Do NOT edit, patch, or fix repository files", "Do NOT report speculative opinions or unexecuted lint/style complaints"],
        acceptance: ["Try to break the target via executed commands, targeted probes, or minimal inline repros", "Report ONLY findings proven by an executed command with exact command, exit code, and actual vs expected output", "Zero workspace file mutations"],
      },
    },
    {
      id: "adversary-2", title: "Adversary 2 · Failure Modes & Invariants", role: defaultRole,
      brief: {
        owns: `Independently interrogate "${input.goal}" for error-path failures, state/concurrency/security invariants, data loss, and silent regressions.`,
        nonGoals: ["Do NOT edit, patch, or fix repository files", "Do NOT report unverified hypotheses as findings"],
        acceptance: ["Independently probe error paths, malformed inputs, and invariant boundaries with executed commands", "Report ONLY findings proven by an executed repro command and observed failure output", "Zero workspace file mutations"],
      },
    },
  ];
  const advNodes: FlowNodeSpec[] = rawAdvs.map((a, idx) => {
    const role = a.role || defaultRole, tools = a.tools ? [...a.tools] : (needsBashReadNarrow(role) ? [...INTERROGATE_READ_BASH_TOOLS] : undefined);
    return {
      id: a.id ?? `adversary-${idx + 1}`, ...(a.title ? { title: a.title } : {}), kind: "role", role, dependsOn: [],
      brief: a.brief, writableScope: [], ...(tools ? { tools } : {}), workspace: "inherit", sessionMode: "fresh",
      ...(a.fallbackModels ? { fallbackModels: [...a.fallbackModels] } : {}),
    };
  });
  const verifierNode: FlowNodeSpec = {
    id: "verifier", title: "Empirical Verifier", kind: "role", role: verifierRole, dependsOn: advNodes.map((n) => n.id),
    writableScope: [], ...(needsBashReadNarrow(verifierRole) ? { tools: [...INTERROGATE_READ_BASH_TOOLS] } : {}), workspace: "inherit", sessionMode: "fresh",
    brief: {
      owns: `Independently verify all upstream adversarial findings for "${input.goal}" by re-executing every reported repro command.`,
      nonGoals: ["Do NOT modify repository files or apply fixes", "Do NOT keep any finding that fails to reproduce on re-run"],
      acceptance: [
        "Re-run every claimed repro command independently and compare actual vs claimed output",
        "Drop every unverified or non-reproducible claim and count dropped findings with brief reasons",
        "Merge findings sharing the same root cause into one canonical finding",
        "Structure summary into: Intent, Verified Findings (severity, location, repro command, observed output), and Dropped",
      ],
    },
  };
  return {
    version: 1, goal: input.goal, preset: "interrogate", nodes: [...advNodes, verifierNode],
    policies: normalizePolicies({ maxConcurrency: Math.max(2, advNodes.length), maxRepairRounds: 0, workspaceStrategy: "inherit_only", ...input.policies }),
  };
}

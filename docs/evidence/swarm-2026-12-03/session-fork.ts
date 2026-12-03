// Offline observation. Exit 0 means the probe ran. Inspect sharedSlotsInBatch.
// From the repository root, run bun docs/evidence/swarm-2026-12-03/session-fork.ts.
// Exercise the real role parser, graph normalization and state transitions.
// No executor, live OMP session, model call, file write or session pool is used.
import assert from "node:assert/strict";
import type { FlowGraphSpec } from "../../../src/core/graph-types.ts";
import { normalizePolicies, validateFlowGraph } from "../../../src/flow/graph.ts";
import { createInitialFlowState, transitionFlow } from "../../../src/flow/machine.ts";
import { parseRoleYaml } from "../../../src/roles/loader.ts";

function inspect(session: "reuse" | "fresh", maxConcurrency: number) {
  const role = parseRoleYaml(`id: probe
name: Probe
description: Compare two independent readings
stance: Inspect
method: [Check]
permissions:
  tools: [read]
  writable: []
  protected: ["**"]
exit:
  require_tool_evidence: false
  criteria: [Check]
workflow:
  session: ${session}
  phases:
    - id: prep
      brief: Prepare
    - id: a
      brief: Check A
      depends_on: [prep]
    - id: b
      brief: Check B
      depends_on: [prep]
    - id: finish
      brief: Combine both results
      depends_on: [a, b]
`, "project", "probe.yaml");
  const spec: FlowGraphSpec = {
    version: 1, goal: "Compare two independent readings",
    nodes: [{ id: "one", kind: "role", role: role.id, dependsOn: [] }],
    policies: normalizePolicies({ maxConcurrency, enableSessionReuse: true }),
  };
  const validation = validateFlowGraph({ spec, roles: new Map([[role.id, role]]), isGitRepo: false });
  // A future compiler may reject concurrent reuse explicitly. Preserve its reason.
  if (!validation.ok) return { session, maxConcurrency, accepted: false, issues: validation.issues };
  const now = "2026-12-03T00:00:00.000Z";
  const state = createInitialFlowState({
    flowId: "fixture", mandateId: "m", cwd: ".", spec, validation, nowIso: now,
  });
  const start = transitionFlow(state, { type: "FLOW_START" }, now);
  const first = start.commands.find(c => c.type === "DISPATCH_ROLE_NODE");
  assert(first && first.nodeId.endsWith("__prep"), "Expected the preparation phase to run first");
  const afterPrep = transitionFlow(start.state, {
    type: "NODE_SUCCEEDED", nodeId: first.nodeId, sessionWarm: session === "reuse",
    handoff: {
      id: "h", mandateId: "m", mandateRev: 1, parentHandoffId: null, nodeId: first.nodeId,
      fromRole: role.id, toTarget: "user", verdict: "ready", summary: "Prepared",
      artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null,
      observedUsage: null, createdAt: now,
    },
  }, now);
  const dispatches = afterPrep.commands.flatMap(c => c.type === "DISPATCH_ROLE_NODE"
    ? [{ node: c.nodeId, slot: c.sessionGroup ?? c.nodeId, reuseSession: c.reuseSession }]
    : []);
  assert(dispatches.length > 0, "No branch dispatched after successful preparation");
  const slots = dispatches.map(c => c.slot);
  const sharedSlotsInBatch = [...new Set(slots.filter((slot, i) => slots.indexOf(slot) !== i))];
  return { session, maxConcurrency, accepted: true, waves: validation.waves, dispatches, sharedSlotsInBatch };
}

console.log(JSON.stringify({
  boundary: "Synthetic prep success, warm only in reuse mode. Reports dispatch commands in a single transition. A shared slot is a scheduling risk. Actual host concurrency, cross-talk and result corruption are untested.",
  cases: [inspect("reuse", 3), inspect("fresh", 3), inspect("reuse", 1)],
}, null, 2));

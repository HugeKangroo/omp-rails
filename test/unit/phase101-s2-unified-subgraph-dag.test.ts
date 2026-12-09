import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_FLOW_POLICIES, type FlowGraphSpec, type FlowNodeSpec } from "../../src/core/graph-types.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, RoleSpec } from "../../src/core/types.ts";
import { applyLivePatchOnState } from "../../src/flow/executor-gate.ts";
import { validateFlowGraph } from "../../src/flow/graph.ts";
import { createInitialFlowState, transitionFlow } from "../../src/flow/machine.ts";
import { collectIgnorableJoinLosers } from "../../src/flow/swarm-selection.ts";
import {
  applySubgraphPatchDraft, createWorkPackageCoordinator, syncWorkPackagesOnState,
} from "../../src/flow/work-packages.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const tempDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function fakeEnvelope(overrides: Partial<HandoffEnvelope> & { id: string; fromRole: string }): HandoffEnvelope {
  return {
    mandateId: "m-1",
    mandateRev: 1,
    parentHandoffId: null,
    toTarget: "user",
    verdict: "ready",
    summary: `Done by ${overrides.fromRole}`,
    artifacts: [],
    verifiedFacts: [],
    openRisks: [],
    feedbackForUpstream: null,
    observedUsage: null,
    createdAt: "2026-12-09T00:00:00.000Z",
    ...overrides,
  };
}

describe("phase101 S2: unified SubgraphPatch admission, join='any' loser semantics, and live DAG patch/revision", () => {
  test("T1: single work_package and local swarm batch share unified SubgraphPatch admission, tagging, parking, quota, and depth=1 guard", async () => {
    const cwd = makeTmp("omp-p101-sub-");
    const globalDir = makeTmp("omp-p101-global-");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const worker = roles.get("worker")!;
    const reviewer = roles.get("reviewer")!;

    try {
      const spec: FlowGraphSpec = {
        version: 1,
        goal: "Test unified SubgraphPatch coordinator",
        nodes: [{ id: "lead", kind: "role", role: "worker", dependsOn: [], writableScope: ["src/**"] }],
        policies: { ...DEFAULT_FLOW_POLICIES, workspaceStrategy: "inherit_only" },
      };
      const val = validateFlowGraph({ spec, roles, isGitRepo: false });
      expect(val.ok).toBe(true);
      let state = createInitialFlowState({
        flowId: "flw-p101-1", mandateId: "m-1", cwd, spec, validation: val,
        roleSnapshots: { worker, reviewer }, initialMandateRev: 1, nowIso: "2026-12-09T00:00:00.000Z",
      });
      state = transitionFlow(state, { type: "FLOW_START" }, "2026-12-09T00:00:01.000Z").state;

      const abortedIds: string[] = [];
      const coord = createWorkPackageCoordinator({
        flowId: state.flowId,
        store,
        getState: () => state,
        isLoopEnded: () => false,
        isGitRepo: () => false,
        abortNode: (nid) => abortedIds.push(nid),
        enqueuePatch: async (req) => {
          const applied = applyLivePatchOnState({
            state, flowId: state.flowId, cwd, patch: req.patch, patchRoles: req.patchRoles, baseRoles: roles,
            isGitRepo: false, isRoleReadOnly: (id) => id === "reviewer", nowIso: "2026-12-09T00:00:02.000Z",
            parkedNodeIds: req.parkedNodeIds, onValidatedDraft: req.onValidatedDraft,
          });
          if (applied.nextState) state = applied.nextState;
          return applied.result;
        },
      });

      const upHo = fakeEnvelope({ id: "ho-lead", fromRole: "worker", nodeId: "lead" });

      // 1) Admit a 1-node work_package through unified SubgraphPatch pipeline
      const wpPromise = coord.delegate({
        requesterNodeId: "lead", targetRole: reviewer, brief: "Inspect src/a.ts",
        acceptance: ["src/a.ts inspected"], upstreamHandoff: upHo, requestKey: "rk-single-1",
      });

      await Bun.sleep(10);
      const wpIds = Object.keys(state.workPackages ?? {});
      expect(wpIds.length).toBe(1);
      const singleId = wpIds[0]!;
      expect(state.nodes.lead!.parkedForWorkPackage).toBe(true);
      expect(state.nodes.lead!.parkedWorkPackageIds).toContain(singleId);
      const addedSpec = state.spec.nodes.find((n) => n.id === singleId)!;
      expect(addedSpec.workPackageId).toBe(singleId);
      expect(addedSpec.spawnedByNodeId).toBe("lead");

      // 2) Grandchild delegation from spawned node is blocked by unified depth=1 guard
      const grandRes = await coord.delegate({
        requesterNodeId: singleId, targetRole: reviewer, brief: "Nested grandchild",
        upstreamHandoff: upHo,
      });
      expect(grandRes.ok).toBe(false);
      expect(grandRes.status).toBe("depth_exceeded");

      // 3) Complete the single work_package
      const singleStageId = state.nodes[singleId]!.activeStageId!;
      state = transitionFlow(state, {
        type: "NODE_SUCCEEDED", nodeId: singleId, stageId: singleStageId,
        handoff: fakeEnvelope({ id: "ho-single", fromRole: "reviewer", nodeId: singleId }),
      }, "2026-12-09T00:00:03.000Z").state;
      coord.settle();
      const wpRes = await wpPromise;
      expect(wpRes.ok).toBe(true);
      expect(wpRes.workPackageId).toBe(singleId);
      expect(state.nodes.lead!.parkedForWorkPackage).toBe(false);

      // 4) Shared stage quota: 1 already used by single work_package -> requesting 3 in batch exceeds fanout=3!
      const overQuota = await coord.delegateBatch({
        requesterNodeId: "lead", join: "any", upstreamHandoff: upHo, requestKey: "rk-over",
        tasks: [
          { role: reviewer, brief: "Check 1" },
          { role: reviewer, brief: "Check 2" },
          { role: reviewer, brief: "Check 3" },
        ],
      });
      expect(overQuota.ok).toBe(false);
      expect(overQuota.status).toBe("fanout_exceeded");

      // 5) Requesting 2 in join="any" batch succeeds (1 + 2 = 3 <= maxFanout), winning 1 retires the running sibling!
      const batchPromise = coord.delegateBatch({
        requesterNodeId: "lead", join: "any", upstreamHandoff: upHo, requestKey: "rk-any-2",
        tasks: [
          { role: reviewer, brief: "Fast check" },
          { role: reviewer, brief: "Slow check" },
        ],
      });
      await Bun.sleep(10);
      const batchPkg = Object.values(state.workPackages ?? {}).find((p) => p.joinPolicy === "any")!;
      expect(batchPkg).toBeDefined();
      expect(batchPkg.nodeIds.length).toBe(2);
      const [fastId, slowId] = batchPkg.nodeIds as [string, string];
      expect(state.nodes[fastId]!.status).toBe("running");
      expect(state.nodes[slowId]!.status).toBe("running");

      state = transitionFlow(state, {
        type: "NODE_SUCCEEDED", nodeId: fastId, stageId: state.nodes[fastId]!.activeStageId!,
        handoff: fakeEnvelope({ id: "ho-fast", fromRole: "reviewer", nodeId: fastId }),
      }, "2026-12-09T00:00:04.000Z").state;
      coord.settle();
      const batchRes = await batchPromise;
      expect(batchRes.ok).toBe(true);
      expect(state.nodes[slowId]!.status).toBe("skipped");
      expect(state.nodes[slowId]!.activeStageId).toBeNull();
      expect(abortedIds).toContain(slowId);

      // Verify applySubgraphPatchDraft directly tags both draft & nextSpec
      const draftCopy = structuredClone(state);
      const extraNode: FlowNodeSpec = { id: "wp-99-custom", kind: "role", role: "reviewer", dependsOn: [] };
      draftCopy.spec.nodes.push(extraNode);
      const nextSpecCopy = structuredClone(draftCopy.spec);
      applySubgraphPatchDraft({
        packageId: "wp-99-custom", seq: 99, requesterNodeId: "lead",
        addNodes: [extraNode], patchRoles: new Map([["reviewer", reviewer]]),
        record: { targetRoleId: "reviewer", brief: "direct check", initialHandoffId: upHo.id, initialHandoff: upHo },
      }, draftCopy, ["wp-99-custom"], nextSpecCopy);
      expect(draftCopy.spec.nodes.find((n) => n.id === "wp-99-custom")?.workPackageId).toBe("wp-99-custom");
      expect(nextSpecCopy.nodes.find((n) => n.id === "wp-99-custom")?.spawnedByNodeId).toBe("lead");
      expect(draftCopy.nextWorkPackageSeq).toBe(99);
    } finally {
      store.close();
    }
  });

  test("T2: collectIgnorableJoinLosers unifies top-level join='any' (including expanded workflow losing group) while keeping unreplaced blocked wp-* and judge failures fatal", () => {
    const cwd = makeTmp("omp-p101-losers-");
    const globalDir = makeTmp("omp-p101-global2-");
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const worker = roles.get("worker")!;
    const reviewer = roles.get("reviewer")!;

    // 1) Top-level join='any' with expanded multi-phase losing branch (wf-ro expands branchA -> branchA__p1, branchA__p2)
    const wfRole: RoleSpec = {
      ...reviewer,
      id: "wf-ro",
      workflow: {
        phases: [
          { id: "p1", title: "Phase 1", brief: "Check 1" },
          { id: "p2", title: "Phase 2", brief: "Check 2", dependsOn: ["p1"] },
        ],
      },
    };
    const extRoles = new Map(roles);
    extRoles.set("wf-ro", wfRole);
    const spec: FlowGraphSpec = {
      version: 1,
      goal: "Race two branches into any-join sink",
      nodes: [
        { id: "branch-a", kind: "role", role: "wf-ro", dependsOn: [] },
        { id: "branch-b", kind: "role", role: "reviewer", dependsOn: [] },
        { id: "sink", kind: "role", role: "reviewer", dependsOn: ["branch-a", "branch-b"], join: "any" },
      ],
      policies: { ...DEFAULT_FLOW_POLICIES, maxConcurrency: 3 },
    };
    const val = validateFlowGraph({ spec, roles: extRoles, isGitRepo: false });
    expect(val.ok).toBe(true);
    let state = createInitialFlowState({
      flowId: "flw-p101-any", mandateId: "m-any", cwd, spec, validation: val,
      roleSnapshots: { worker, reviewer, "wf-ro": wfRole }, nowIso: "2026-12-09T00:00:00.000Z",
    });
    // Mark branch-a__p2 skipOnUpstreamFail so failing p1 cascades to p2 cleanly
    state.spec.nodes.find((n) => n.id === "branch-a__p2")!.skipOnUpstreamFail = true;
    state = transitionFlow(state, { type: "FLOW_START" }, "2026-12-09T00:00:01.000Z").state;
    // branch-a__p1 fails (non-retryable), branch-b succeeds, then sink succeeds
    state = transitionFlow(state, {
      type: "NODE_HOST_ERROR", nodeId: "branch-a__p1", stageId: state.nodes["branch-a__p1"]!.activeStageId!,
      error: "boom in losing branch phase 1", retryable: false,
    }, "2026-12-09T00:00:02.000Z").state;
    expect(state.nodes["branch-a__p2"]!.status).toBe("skipped");

    state = transitionFlow(state, {
      type: "NODE_SUCCEEDED", nodeId: "branch-b", stageId: state.nodes["branch-b"]!.activeStageId!,
      handoff: fakeEnvelope({ id: "ho-b", fromRole: "reviewer", nodeId: "branch-b" }),
    }, "2026-12-09T00:00:03.000Z").state;
    expect(state.nodes.sink!.status).toBe("running");

    state = transitionFlow(state, {
      type: "NODE_SUCCEEDED", nodeId: "sink", stageId: state.nodes.sink!.activeStageId!,
      handoff: fakeEnvelope({ id: "ho-sink", fromRole: "reviewer", nodeId: "sink" }),
    }, "2026-12-09T00:00:04.000Z").state;

    const ignored = collectIgnorableJoinLosers(state);
    expect(ignored.has("branch-a__p2")).toBe(true);
    expect(ignored.has("branch-a__p1")).toBe(true);
    expect(state.status).toBe("completed");

    // 2) Guardrail: unreplaced blocked single wp-* and blocked judge batch are NEVER in collectIgnorableJoinLosers
    const guardSpec: FlowGraphSpec = {
      version: 1,
      goal: "Guardrail against swallowing blocked work_package or judge",
      nodes: [
        { id: "lead", kind: "role", role: "worker", dependsOn: [] },
        { id: "wp-1-reviewer", kind: "role", role: "reviewer", dependsOn: [], workPackageId: "wp-1-reviewer", spawnedByNodeId: "lead" },
        { id: "wp-2-batch-judge", kind: "role", role: "reviewer", dependsOn: [], workPackageId: "wp-2-batch", spawnedByNodeId: "lead" },
      ],
      policies: { ...DEFAULT_FLOW_POLICIES },
    };
    const gVal = validateFlowGraph({ spec: guardSpec, roles, isGitRepo: false });
    const gState = createInitialFlowState({
      flowId: "flw-p101-guard", mandateId: "m-g", cwd, spec: guardSpec, validation: gVal,
      roleSnapshots: { worker, reviewer }, nowIso: "2026-12-09T00:00:00.000Z",
    });
    gState.nodes.lead!.status = "succeeded";
    gState.nodes["wp-1-reviewer"]!.status = "blocked";
    gState.nodes["wp-2-batch-judge"]!.status = "blocked";
    gState.workPackages = {
      "wp-1-reviewer": {
        id: "wp-1-reviewer", requesterNodeId: "lead", targetRoleId: "reviewer", brief: "single",
        nodeIds: ["wp-1-reviewer"], terminalNodeIds: ["wp-1-reviewer"], status: "blocked", createdAt: "2026-12-09T00:00:00.000Z",
      },
      "wp-2-batch": {
        id: "wp-2-batch", requesterNodeId: "lead", targetRoleId: "reviewer", joinPolicy: "judge", brief: "judge batch",
        nodeIds: ["wp-2-batch-judge"], terminalNodeIds: ["wp-2-batch-judge"], status: "blocked", createdAt: "2026-12-09T00:00:00.000Z",
      },
    };
    syncWorkPackagesOnState(gState, "2026-12-09T00:00:01.000Z");
    const guardIgnored = collectIgnorableJoinLosers(gState);
    expect(guardIgnored.has("wp-1-reviewer")).toBe(false);
    expect(guardIgnored.has("wp-2-batch-judge")).toBe(false);
  });

  test("T3: live GRAPH_PATCH mid-flight expansion + parallel join='all' + partial MANDATE_REVISED reuses verified upstream node", () => {
    const cwd = makeTmp("omp-p101-patch-");
    const globalDir = makeTmp("omp-p101-global3-");
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const worker = roles.get("worker")!;
    const reviewer = roles.get("reviewer")!;

    const spec: FlowGraphSpec = {
      version: 1,
      goal: "Deliver A then review",
      nodes: [
        { id: "stage-a", kind: "role", role: "worker", dependsOn: [], writableScope: ["a.txt"] },
        { id: "review", kind: "role", role: "reviewer", dependsOn: ["stage-a"] },
      ],
      policies: { ...DEFAULT_FLOW_POLICIES, maxConcurrency: 3, workspaceStrategy: "inherit_only" },
    };
    const val = validateFlowGraph({ spec, roles, isGitRepo: false });
    expect(val.ok).toBe(true);
    let state = createInitialFlowState({
      flowId: "flw-p101-live", mandateId: "m-live", cwd, spec, validation: val,
      roleSnapshots: { worker, reviewer }, initialMandateRev: 1, nowIso: "2026-12-09T00:00:00.000Z",
    });
    state = transitionFlow(state, { type: "FLOW_START" }, "2026-12-09T00:00:01.000Z").state;
    expect(state.nodes["stage-a"]!.status).toBe("running");

    // 1) Live GRAPH_PATCH adds parallel stage-b and rewires review to wait for BOTH stage-a & stage-b
    const patched = applyLivePatchOnState({
      state, flowId: state.flowId, cwd,
      patch: {
        addNodes: [{ id: "stage-b", kind: "role", role: "worker", dependsOn: [], writableScope: ["b.txt"] }],
        rewireDeps: [{ nodeId: "review", dependsOn: ["stage-a", "stage-b"] }],
      },
      baseRoles: roles, isGitRepo: false, isRoleReadOnly: (id) => id === "reviewer", nowIso: "2026-12-09T00:00:02.000Z",
    });
    expect(patched.result.patched).toBe(true);
    state = patched.nextState!;
    expect(state.nodes["stage-b"]!.status).toBe("running");

    // 2) stage-a completes, but review MUST wait for stage-b (join='all')
    state = transitionFlow(state, {
      type: "NODE_SUCCEEDED", nodeId: "stage-a", stageId: state.nodes["stage-a"]!.activeStageId!,
      handoff: fakeEnvelope({ id: "ho-a1", fromRole: "worker", nodeId: "stage-a", mandateRev: 1 }),
    }, "2026-12-09T00:00:03.000Z").state;
    expect(state.nodes.review!.status).toBe("pending");

    // 3) Partial MANDATE_REVISED targeting ONLY stage-b (reusing stage-a with reuseAttestation!)
    const revRes = transitionFlow(state, {
      type: "MANDATE_REVISED",
      mandateRev: 2,
      goal: "Deliver A (unchanged) + B v2, then review",
      targetNodeIds: ["stage-b"],
      feedback: "Update B to v2; reuse A",
      reuseAttestations: [{ nodeId: "stage-a", fromRev: 1, toRev: 2, reason: "A unaffected", artifactShas: {} }],
    }, "2026-12-09T00:00:04.000Z");
    state = revRes.state;
    // stage-a stays succeeded (NOT invalidated!), stage-b is aborted & re-dispatched, review stays pending
    expect(state.nodes["stage-a"]!.status).toBe("succeeded");
    expect(state.nodes["stage-a"]!.lastHandoffId).toBe("ho-a1");
    expect(state.nodes["stage-b"]!.status).toBe("running");
    expect(revRes.commands.some((c) => c.type === "ABORT_NODE" && c.nodeId === "stage-b")).toBe(true);
    expect(state.reuseAttestations?.some((a) => a.nodeId === "stage-a" && a.toRev === 2)).toBe(true);

    // 4) stage-b completes -> review dispatches -> review completes -> Flow completes!
    state = transitionFlow(state, {
      type: "NODE_SUCCEEDED", nodeId: "stage-b", stageId: state.nodes["stage-b"]!.activeStageId!,
      handoff: fakeEnvelope({ id: "ho-b2", fromRole: "worker", nodeId: "stage-b", mandateRev: 2 }),
    }, "2026-12-09T00:00:05.000Z").state;
    expect(state.nodes.review!.status).toBe("running");

    state = transitionFlow(state, {
      type: "NODE_SUCCEEDED", nodeId: "review", stageId: state.nodes.review!.activeStageId!,
      handoff: fakeEnvelope({ id: "ho-rev2", fromRole: "reviewer", nodeId: "review", mandateRev: 2 }),
    }, "2026-12-09T00:00:06.000Z").state;
    expect(state.status).toBe("completed");
    expect(state.nodes["stage-a"]!.attempt).toBe(1); // Reused without re-running!
  });
});

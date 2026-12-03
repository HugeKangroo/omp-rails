import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_FLOW_POLICIES, type FlowGraphSpec, type FlowMachineState } from "../../src/core/graph-types.ts";
import { DEFAULT_ENHANCE_SETTINGS } from "../../src/core/settings.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { ConsultationRecord, RoleSpec } from "../../src/core/types.ts";
import { executeFlowGraph, type LivePatchHandler } from "../../src/flow/executor.ts";
import { normalizePolicies, validateFlowGraph, validateGraphPatch } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { createInitialFlowState, transitionFlow } from "../../src/flow/machine.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import { buildAndValidateStartGraph, parsePatchObject } from "../../src/omp/graph-dispatch.ts";
import { FlowSessionPool } from "../../src/omp/session-pool.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { parseRoleYaml } from "../../src/roles/loader.ts";

function mkTempFixture() {
  const cwd = mkdtempSync(path.join(tmpdir(), "p39-swarm-"));
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
  return { cwd, store, cleanup: () => { store.close(); rmSync(cwd, { recursive: true, force: true }); } };
}

function mkReadRole(id: string, workflowYaml = ""): RoleSpec {
  return parseRoleYaml(`id: ${id}
name: ${id}
description: ${id}
stance: Inspect accurately
method: [Inspect]
permissions:
  tools: [read]
  writable: []
  protected: ["**"]
exit:
  require_tool_evidence: false
  criteria: [Done]
${workflowYaml}`, "project", `${id}.yaml`);
}

function mkWriteRole(id: string): RoleSpec {
  return {
    id, name: id, description: id, stance: "Implement", method: ["Edit"],
    permissions: { tools: ["read", "write", "edit", "bash"] },
    exit: { requireToolEvidence: false, criteria: ["Done"] },
    source: "builtin", filePath: "<builtin>", contentSha256: `sha-${id}`,
  };
}

describe("Phase 39: Swarm Work-Package Identity, Graph Safety, Recovery & Reuse-Slot Serialization", () => {
  test("T1: durable work-package identity — unrelated same-role success never erases A; explicit replacesPackageId supports cross-role replacement only with covering acceptance; consultation clearing tightened", async () => {
    const f = mkTempFixture();
    try {
      const owner = mkReadRole("owner"), check = mkReadRole("check"), verifier = mkReadRole("verifier");
      const roles = new Map([["owner", owner], ["check", check], ["verifier", verifier]]);
      const spec: FlowGraphSpec = { version: 1, goal: "Check A and B", preset: "custom", nodes: [{ id: "owner", kind: "role", role: "owner", dependsOn: [] }], policies: normalizePolicies({ maxConcurrency: 1 }) };
      const validation = validateFlowGraph({ spec, roles, isGitRepo: false });

      // T1a: unrelated same-role success MUST NOT erase blocked A
      const m1 = f.store.upsertMandate({ goal: "Check A and B", flowId: "p39-t1a" });
      const resA = await executeFlowGraph({
        cwd: f.cwd, store: f.store, flowId: "p39-t1a", mandate: m1, spec, validation, roles,
        runner: { async runRoleTurn(c) {
          const mk = (verdict: "ready" | "blocked", summary: string) => ({
            observedCalls: [], assistantText: summary, usage: null,
            envelope: createAndVerifyHandoff({ cwd: f.cwd, store: f.store, mandate: m1, role: c.role, stageId: c.stageId, verdict, summary }),
          });
          if (c.nodeId === "owner") {
            const r1 = await c.delegateWorkPackage!({ requesterNodeId: "owner", targetRole: check, brief: "check goods.csv", acceptance: ["verify goods.csv"], upstreamHandoff: mk("ready", "seed A").envelope });
            const r2 = await c.delegateWorkPackage!({ requesterNodeId: "owner", targetRole: check, brief: "check carriers.csv", acceptance: ["verify carriers.csv"], upstreamHandoff: mk("ready", "seed B").envelope });
            expect(r1.ok).toBe(false);
            expect(r1.workPackageId).toBe("wp-1-check");
            expect(r2.ok).toBe(true);
            expect(r2.workPackageId).toBe("wp-2-check");
            expect(r2.receiptId).toMatch(/^rcpt-wp-2-check-/);
            // Invalid replacesPackageId (points to already-succeeded package) must fail cleanly
            const badRepl = await c.delegateWorkPackage!({ requesterNodeId: "owner", targetRole: verifier, brief: "bad replace", replacesPackageId: "wp-2-check", upstreamHandoff: mk("ready", "seed bad").envelope });
            expect(badRepl.ok).toBe(false);
            expect(badRepl.status).toBe("invalid_replacement");
            return mk("ready", "owner done");
          }
          if (c.nodeId === "wp-1-check") return mk("blocked", "goods missing");
          return mk("ready", "carriers verified");
        } },
      });
      expect(resA.status).toBe("blocked");
      expect(resA.finalState.nodes["wp-1-check"]?.status).toBe("blocked");
      expect(resA.finalState.nodes["wp-2-check"]?.status).toBe("succeeded");

      // T1b: cross-role explicit replacesPackageId with covering acceptance clears A -> Flow completes
      writeFileSync(path.join(f.cwd, "goods.csv"), "sku,qty\nA,8\n");
      writeFileSync(path.join(f.cwd, "carriers.csv"), "id,slots\nC1,4\n");
      const m2 = f.store.upsertMandate({ goal: "Cross-role replace A", flowId: "p39-t1b" });
      let statusAfterUnrel: string | undefined;
      const resB = await executeFlowGraph({
        cwd: f.cwd, store: f.store, flowId: "p39-t1b", mandate: m2, spec, validation, roles,
        onStateChange: (s) => { if (s.nodes["wp-2-verifier"]?.status === "succeeded" && !s.nodes["wp-3-verifier"]) statusAfterUnrel = s.nodes["wp-1-check"]?.status; },
        runner: { async runRoleTurn(c) {
          const mk = (verdict: "ready" | "blocked", summary: string) => ({
            observedCalls: [], assistantText: summary, usage: null,
            envelope: createAndVerifyHandoff({ cwd: f.cwd, store: f.store, mandate: m2, role: c.role, stageId: c.stageId, verdict, summary }),
          });
          if (c.nodeId === "owner") {
            const r1 = await c.delegateWorkPackage!({ requesterNodeId: "owner", targetRole: check, brief: "check goods.csv", acceptance: ["verify goods.csv"], upstreamHandoff: mk("ready", "seed A").envelope });
            expect(r1.ok).toBe(false);
            // Unrelated acceptance with replacesPackageId MUST NOT clear A
            const rUnrel = await c.delegateWorkPackage!({ requesterNodeId: "owner", targetRole: verifier, brief: "check carriers.csv", acceptance: ["verify carriers.csv"], replacesPackageId: r1.workPackageId, upstreamHandoff: mk("ready", "seed unrel").envelope });
            expect(rUnrel.ok).toBe(true);
            // Covering cross-role replacement MUST clear A
            const rCover = await c.delegateWorkPackage!({ requesterNodeId: "owner", targetRole: verifier, brief: "verify goods.csv completely", acceptance: ["verify goods.csv"], replacesPackageId: r1.workPackageId, upstreamHandoff: mk("ready", "seed cover").envelope });
            expect(rCover.ok).toBe(true);
            return mk("ready", "owner done");
          }
          if (c.nodeId === "wp-1-check") return mk("blocked", "check blocked on goods.csv");
          if (c.nodeId === "wp-2-verifier") return mk("ready", "carriers.csv checked only");
          return mk("ready", "goods.csv verified independently");
        } },
      });
      expect(statusAfterUnrel).toBe("blocked");
      expect(resB.status).toBe("completed");
      expect(resB.finalState.workPackages?.["wp-1-check"]?.replacedByPackageId).toBe("wp-3-verifier");
      expect(resB.finalState.nodes["wp-1-check"]?.status).toBe("skipped");

      // T1e: consultation failure clearing in handoff.ts
      const now = new Date().toISOString();
      const failedWpConsult: ConsultationRecord = { targetRole: "check", workPackageId: "wp-1-check", verdict: "rejected", inspectedPaths: [], returnedAt: now };
      const unrelatedReadyWp: ConsultationRecord = { targetRole: "check", workPackageId: "wp-2-check", verdict: "ready", inspectedPaths: [], returnedAt: now };
      const replacingReadyWp: ConsultationRecord = { targetRole: "verifier", workPackageId: "wp-3-verifier", replacesPackageId: "wp-1-check", verdict: "ready", inspectedPaths: [], returnedAt: now };
      expect(() => createAndVerifyHandoff({ store: f.store, cwd: f.cwd, role: owner, mandate: m2, verdict: "ready", summary: "done", consultations: [failedWpConsult, unrelatedReadyWp] })).toThrow(/unresolved failure/i);
      expect(() => createAndVerifyHandoff({ store: f.store, cwd: f.cwd, role: owner, mandate: m2, verdict: "ready", summary: "done", consultations: [failedWpConsult, replacingReadyWp] })).not.toThrow();
      const emptyAdvFail: ConsultationRecord = { targetRole: "check", verdict: "rejected", inspectedPaths: [], returnedAt: now };
      const emptyAdvPass: ConsultationRecord = { targetRole: "check", verdict: "ready", inspectedPaths: [], returnedAt: now };
      expect(() => createAndVerifyHandoff({ store: f.store, cwd: f.cwd, role: owner, mandate: m2, verdict: "ready", summary: "done", consultations: [emptyAdvFail, emptyAdvPass] })).toThrow(/unresolved failure/i);
    } finally { f.cleanup(); }
  });

  test("T2: unified normalizeGateConfig preserves all GateNodeConfig fields across explicit/fan_out_join/patch and rejects unsupported fields", () => {
    const f = mkTempFixture();
    try {
      const roles = new Map([["a", mkReadRole("a")], ["b", mkReadRole("b")], ["summary", mkReadRole("summary")]]);
      const fullGate = { id: "g1", command: "true", cwd: ".", timeoutSec: 30, expectExitCode: 0, parseJsonMetricsPath: "metrics.json", optional: true, assertions: [{ id: "ok", op: "eq", value: 0, command: "true" }] };
      const builtPreset = buildAndValidateStartGraph({
        params: { preset: "fan_out_join", shards: [{ id: "a", role: "a", brief: "A" }, { id: "b", role: "b", brief: "B" }], gate: fullGate, joinRole: { id: "summary", role: "summary" } },
        goal: "Test gate parity", cwd: f.cwd, rolesMap: roles, defaultMaxRepairRounds: 0,
      });
      expect(builtPreset.validation.ok).toBe(true);
      const compiledGate = builtPreset.spec.nodes.find((n) => n.id === "g1")?.gate;
      expect(compiledGate?.parseJsonMetricsPath).toBe("metrics.json");
      expect(compiledGate?.cwd).toBe(".");
      expect(compiledGate?.timeoutSec).toBe(30);
      expect(compiledGate?.expectExitCode).toBe(0);
      expect(compiledGate?.optional).toBe(true);
      expect(compiledGate?.assertions?.length).toBe(1);

      const patchParsed = parsePatchObject({ addNodes: [{ id: "g2", kind: "gate", dependsOn: ["a"], gate: fullGate }] });
      expect(patchParsed.addNodes?.[0]?.gate?.parseJsonMetricsPath).toBe("metrics.json");
      expect(patchParsed.addNodes?.[0]?.gate?.optional).toBe(true);

      expect(() => buildAndValidateStartGraph({
        params: { preset: "fan_out_join", shards: [{ id: "a", role: "a", brief: "A" }], gate: { command: "true", unknownMetricKey: "bad.json" } },
        goal: "Reject unknown", cwd: f.cwd, rolesMap: roles, defaultMaxRepairRounds: 0,
      })).toThrow(/unsupported field\(s\): \[unknownMetricKey\]/i);

      expect(() => buildAndValidateStartGraph({
        params: { nodes: [{ id: "g", kind: "gate", dependsOn: [], gate: { command: "true", timeoutSec: -1 } }] },
        goal: "Reject negative timeout", cwd: f.cwd, rolesMap: roles, defaultMaxRepairRounds: 0,
      })).toThrow(/timeoutSec.*positive number/i);
    } finally { f.cleanup(); }
  });

  test("T3: rejected work-package patch does zero mutation; idempotent requestKey reuses settled package; JSON round-trip resume restores seed + delivers pendingReplyText once", async () => {
    const f = mkTempFixture();
    try {
      const owner = mkReadRole("owner"), writer = mkWriteRole("writer");
      const check = mkReadRole("check", `workflow:\n  phases:\n    - id: goods\n      brief: Check goods\n    - id: carriers\n      brief: Check carriers\n      depends_on: [goods]\n`);
      const roles = new Map([["owner", owner], ["check", check], ["writer", writer]]);
      const spec: FlowGraphSpec = { version: 1, goal: "Atomic & idempotent WP", preset: "custom", nodes: [{ id: "owner", kind: "role", role: "owner", dependsOn: [] }], policies: normalizePolicies({ maxConcurrency: 1, pauseOnWaitingInput: "whole_flow" }) };
      const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
      const mandate = f.store.upsertMandate({ goal: spec.goal, flowId: "p39-t3" });

      // T3a + T3b: idempotent requestKey + rejected unknown-role patch leaves seq untouched
      const seenCheckCalls: string[] = [];
      let resumed = false, replyHits = 0;
      const reply = "West dock";
      const runner: RoleSessionRunner = { async runRoleTurn(c) {
        const mk = (verdict: "ready" | "needs_input", summary: string) => ({
          observedCalls: [], assistantText: summary, usage: null,
          envelope: createAndVerifyHandoff({ cwd: f.cwd, store: f.store, mandate, role: c.role, stageId: c.stageId, verdict, summary, questionsForUser: verdict === "needs_input" ? ["Which dock?"] : [] }),
        });
        if (c.nodeId === "owner") {
          if (!resumed) {
            const r1 = await c.delegateWorkPackage!({ requesterNodeId: "owner", targetRole: check, brief: "check A", requestKey: "req-A", upstreamHandoff: mk("ready", "seed A").envelope });
            return mk("ready", `first-${r1.status}`);
          }
          // Rejected patch (unknown role not in map with internal flag) MUST NOT increment nextWorkPackageSeq
          const internalBad = { ...writer, id: "supervisor", internal: true };
          const rej = await c.delegateWorkPackage!({ requesterNodeId: "owner", targetRole: internalBad, brief: "bad", upstreamHandoff: mk("ready", "seed bad").envelope });
          expect(rej.ok).toBe(false);
          expect(rej.status).toBe("patch_rejected");
          // Idempotent requestKey "req-A" returns already-completed wp-1-check without spawning wp-2!
          const dup = await c.delegateWorkPackage!({ requesterNodeId: "owner", targetRole: check, brief: "check A again", requestKey: "req-A", upstreamHandoff: mk("ready", "seed A dup").envelope });
          expect(dup.ok).toBe(true);
          expect(dup.workPackageId).toBe("wp-1-check");
          // Now spawn a new package B -> MUST be wp-2-check (not wp-3 because rejected patch didn't bump seq!)
          const r2 = await c.delegateWorkPackage!({ requesterNodeId: "owner", targetRole: check, brief: "check B", requestKey: "req-B", upstreamHandoff: mk("ready", "seed B").envelope });
          expect(r2.ok).toBe(true);
          expect(r2.workPackageId).toBe("wp-2-check");
          return mk("ready", "owner finished");
        }
        seenCheckCalls.push(c.nodeId!);
        if (c.nodeId === "wp-1-check__goods") {
          if (!resumed) return mk("needs_input", "Need dock");
          expect(c.upstreamHandoff?.summary).toBe("seed A");
          expect(c.replyText).toBe(reply);
          replyHits += 1;
        }
        return mk("ready", `ok-${c.nodeId}`);
      } };
      const r1 = await executeFlowGraph({ cwd: f.cwd, store: f.store, flowId: "p39-t3", mandate, spec, validation, roles, runner });
      expect(r1.status).toBe("waiting_input");
      expect(r1.finalState.nextWorkPackageSeq).toBe(1);
      resumed = true;
      const r2 = await executeFlowGraph({
        cwd: f.cwd, store: f.store, flowId: "p39-t3", mandate, spec, validation, roles, runner,
        initialState: JSON.parse(JSON.stringify(r1.finalState)) as FlowMachineState, resumeReplyText: reply,
      });
      expect(r2.status).toBe("completed");
      expect(replyHits).toBe(1);
      expect(r2.finalState.nextWorkPackageSeq).toBe(2);
      expect(seenCheckCalls).toEqual(["wp-1-check__goods", "wp-1-check__goods", "wp-1-check__carriers", "wp-2-check__goods", "wp-2-check__carriers"]);
    } finally { f.cleanup(); }
  });

  test("T4: patch(skipNodeIds) blocks skipping required gate unless replaced + rewired, and preserves predecessor deps on optional skip", () => {
    const roles = new Map([["a", mkReadRole("a")], ["b", mkReadRole("b")], ["summary", mkReadRole("summary")]]);
    const spec: FlowGraphSpec = {
      version: 1, goal: "Safe skip", preset: "custom", policies: DEFAULT_FLOW_POLICIES,
      nodes: [
        { id: "a", kind: "role", role: "a", dependsOn: [] },
        { id: "b", kind: "role", role: "b", dependsOn: [] },
        { id: "gate", kind: "gate", dependsOn: ["a", "b"], gate: { command: "false" } },
        { id: "summary", kind: "role", role: "summary", dependsOn: ["gate"] },
      ],
    };
    const statuses = { a: "running", b: "running", gate: "pending", summary: "pending" };
    // T4a: skipping required gate alone -> rejected
    const bad = validateGraphPatch({ currentSpec: spec, nodeStatuses: statuses, patch: { skipNodeIds: ["gate"] }, roles, isGitRepo: false });
    expect(bad.ok).toBe(false);
    expect(bad.issues.some((i) => i.message.includes("Cannot skip required gate"))).toBe(true);

    // T4b: skipping required gate WITH replacement gate covering [a, b] + rewiring summary -> allowed
    const replaced = validateGraphPatch({
      currentSpec: spec, nodeStatuses: statuses,
      patch: {
        skipNodeIds: ["gate"],
        addNodes: [{ id: "gate-v2", kind: "gate", dependsOn: ["a", "b"], gate: { command: "true" } }],
        rewireDeps: [{ nodeId: "summary", dependsOn: ["gate-v2"] }],
      },
      roles, isGitRepo: false,
    });
    expect(replaced.ok).toBe(true);
    expect(replaced.normalizedSpec?.nodes.find((n) => n.id === "summary")?.dependsOn).toEqual(["gate-v2"]);

    // T4c: skipping optional gate while a & b are running inherits [a, b] onto summary so summary cannot launch prematurely!
    const optSpec: FlowGraphSpec = { ...spec, nodes: spec.nodes.map((n) => (n.id === "gate" ? { ...n, gate: { command: "true", optional: true } } : n)) };
    const optSkip = validateGraphPatch({ currentSpec: optSpec, nodeStatuses: statuses, patch: { skipNodeIds: ["gate"] }, roles, isGitRepo: false });
    expect(optSkip.ok).toBe(true);
    expect(optSkip.normalizedSpec?.nodes.find((n) => n.id === "summary")?.dependsOn).toEqual(["a", "b"]);
  });

  test("T5: sibling branch continues under branch_only while delegated work package waits for user input, then settles cleanly without deadlock", async () => {
    const f = mkTempFixture();
    try {
      const owner = mkReadRole("owner"), sibling = mkReadRole("sibling");
      const check = mkReadRole("check", `workflow:\n  phases:\n    - id: p1\n      brief: P1\n    - id: p2\n      brief: P2\n      depends_on: [p1]\n`);
      const roles = new Map([["owner", owner], ["sibling", sibling], ["check", check]]);
      const spec: FlowGraphSpec = {
        version: 1, goal: "Sibling concurrency", preset: "custom",
        nodes: [
          { id: "owner", kind: "role", role: "owner", dependsOn: [] },
          { id: "sibling", kind: "role", role: "sibling", dependsOn: [] },
        ],
        policies: normalizePolicies({ maxConcurrency: 2, pauseOnWaitingInput: "branch_only" }),
      };
      const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
      const mandate = f.store.upsertMandate({ goal: spec.goal, flowId: "p39-t5" });
      let releaseSibling!: () => void;
      const siblingGate = new Promise<void>((r) => { releaseSibling = r; });
      const events: string[] = [];
      const res = await executeFlowGraph({
        cwd: f.cwd, store: f.store, flowId: "p39-t5", mandate, spec, validation, roles,
        onStateChange: (s) => { if (s.nodes["wp-1-check__p1"]?.status === "waiting_input") releaseSibling(); },
        runner: { async runRoleTurn(c) {
          events.push(`start:${c.nodeId}`);
          const mk = (verdict: "ready" | "needs_input", summary: string) => ({
            observedCalls: [], assistantText: summary, usage: null,
            envelope: createAndVerifyHandoff({ cwd: f.cwd, store: f.store, mandate, role: c.role, stageId: c.stageId, verdict, summary, questionsForUser: verdict === "needs_input" ? ["Need info?"] : [] }),
          });
          if (c.nodeId === "owner") {
            await c.delegateWorkPackage!({ requesterNodeId: "owner", targetRole: check, brief: "do check", upstreamHandoff: mk("ready", "seed").envelope });
            return mk("ready", "owner done");
          }
          if (c.nodeId === "wp-1-check__p1") return mk("needs_input", "waiting");
          if (c.nodeId === "sibling") {
            await siblingGate;
            events.push("end:sibling");
            return mk("ready", "sibling succeeded");
          }
          return mk("ready", "ok");
        } },
      });
      expect(res.status).toBe("waiting_input");
      expect(res.finalState.nodes["sibling"]?.status).toBe("succeeded");
      expect(res.finalState.nodes["wp-1-check__p1"]?.status).toBe("waiting_input");
      expect(events).toContain("end:sibling");
    } finally { f.cleanup(); }
  });

  test("T6: control-node pass-through preserves blind isolation & deterministic deliveryNodeId owns finalEnvelope regardless of join=any order", async () => {
    const f = mkTempFixture();
    try {
      const roles = new Map([["a", mkReadRole("a")], ["b", mkReadRole("b")], ["summary", mkReadRole("summary")]]);
      // Unknown deliveryNodeId rejected at validation
      const badDeliv = validateFlowGraph({ spec: { version: 1, goal: "bad", deliveryNodeId: "nope", nodes: [{ id: "a", kind: "role", role: "a", dependsOn: [] }], policies: DEFAULT_FLOW_POLICIES }, roles, isGitRepo: false });
      expect(badDeliv.ok).toBe(false);

      // Explicit deliveryNodeId on join=any graph where b finishes AFTER summary
      const spec: FlowGraphSpec = {
        version: 1, goal: "Delivery owner", preset: "custom", deliveryNodeId: "summary",
        nodes: [
          { id: "a", kind: "role", role: "a", dependsOn: [] },
          { id: "b", kind: "role", role: "b", dependsOn: [] },
          { id: "summary", kind: "role", role: "summary", dependsOn: ["a", "b"], join: "any" },
        ],
        policies: normalizePolicies({ maxConcurrency: 3, maxRepairRounds: 0 }),
      };
      const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
      const mandate = f.store.upsertMandate({ goal: spec.goal, flowId: "p39-t6" });
      let releaseB!: () => void;
      const waitSum = new Promise<void>((r) => { releaseB = r; });
      const res = await executeFlowGraph({
        cwd: f.cwd, store: f.store, flowId: "p39-t6", mandate, spec, validation, roles,
        onStateChange: (s) => { if (s.nodes["summary"]?.status === "succeeded") releaseB(); },
        runner: { async runRoleTurn(c) {
          if (c.nodeId === "b") {
            expect(c.upstreamHandoffs?.length ?? 0).toBe(0); // blind isolation: b never sees a
            await waitSum;
          }
          const summary = c.nodeId === "summary" ? "authoritative-summary" : `branch-${c.nodeId}`;
          const env = createAndVerifyHandoff({ cwd: f.cwd, store: f.store, mandate, role: c.role, stageId: c.stageId, verdict: "ready", summary });
          return { envelope: env, observedCalls: [], assistantText: summary, usage: null };
        } },
      });
      expect(res.status).toBe("completed");
      expect(res.finalEnvelope?.summary).toBe("authoritative-summary");
      expect(res.finalState.deliveryNodeId).toBe("summary");
      expect(res.finalState.lastHandoffId).toBe(res.finalEnvelope?.id ?? null);
    } finally { f.cleanup(); }
  });

  test("T7: parallel reuse-slot serialization + FlowSessionPool checkout guard + work-package local scope, host receipts & resume freshness", async () => {
    const f = mkTempFixture();
    try {
      // T7a: parallel reuse-slot serialization & FlowSessionPool concurrent checkout guard
      const reuseRole = mkReadRole("probe", `workflow:\n  session: reuse\n  phases:\n    - id: prep\n      brief: Prep\n    - id: a\n      brief: A\n      depends_on: [prep]\n    - id: b\n      brief: B\n      depends_on: [prep]\n`);
      const spec: FlowGraphSpec = { version: 1, goal: "Reuse slot", nodes: [{ id: "one", kind: "role", role: "probe", dependsOn: [] }], policies: normalizePolicies({ maxConcurrency: 3, enableSessionReuse: true }) };
      const val = validateFlowGraph({ spec, roles: new Map([["probe", reuseRole]]), isGitRepo: false });
      expect(val.ok).toBe(true);
      const now = "2026-12-03T00:00:00.000Z";
      const s0 = createInitialFlowState({ flowId: "slot-f", mandateId: "m", cwd: f.cwd, spec, validation: val, nowIso: now });
      const t1 = transitionFlow(s0, { type: "FLOW_START" }, now);
      const t2 = transitionFlow(t1.state, {
        type: "NODE_SUCCEEDED", nodeId: "one__prep", sessionWarm: true,
        handoff: { id: "h1", mandateId: "m", mandateRev: 1, parentHandoffId: null, fromRole: "probe", toTarget: "user", verdict: "ready", summary: "prep", artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: now },
      }, now);
      const dispatches = t2.commands.filter((c) => c.type === "DISPATCH_ROLE_NODE");
      expect(dispatches.length).toBe(1);
      expect(dispatches[0]!.nodeId).toBe("one__a");

      const pool = new FlowSessionPool();
      const fakeHandle = { key: "f1::one", flowId: "f1", nodeId: "one", roleId: "probe", cwd: f.cwd, session: {}, modelLabel: "m", visionCapable: null, turnRef: { current: {} as any }, disposed: false };
      pool.putWarm(fakeHandle);
      expect(pool.checkoutWarm("f1", "one", f.cwd)).toBe(fakeHandle);
      expect(pool.checkoutWarm("f1", "one", f.cwd)).toBeNull(); // double checkout blocked!
      expect(pool.hasWarm("f1", "one")).toBe(false);
      pool.releaseWarm("f1", "one");
      expect(pool.checkoutWarm("f1", "one", f.cwd)).toBe(fakeHandle);

      // T7b: work-package local scope separation + host receipt on flow_board_events + freshness notice on disk drift
      writeFileSync(path.join(f.cwd, "data.txt"), "v1\n");
      const dev = mkWriteRole("dev"), verifier = mkReadRole("verifier");
      const roles = new Map([["dev", dev], ["verifier", verifier]]);
      const wpSpec: FlowGraphSpec = { version: 1, goal: "Produce final handoff.md after verifying data.txt", preset: "custom", nodes: [{ id: "dev", kind: "role", role: "dev", dependsOn: [] }], policies: normalizePolicies({ maxConcurrency: 1 }) };
      const wpVal = validateFlowGraph({ spec: wpSpec, roles, isGitRepo: false });
      const mandate = f.store.upsertMandate({ goal: wpSpec.goal, acceptance: ["Create handoff.md with final table"], flowId: "p39-t7b" });
      f.store.saveFlowCheckpoint({
        flowId: "p39-t7b", mandateId: mandate.id, goal: wpSpec.goal, cwd: f.cwd, roleChain: ["dev"], status: "running",
        currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1, snapshotJson: "{}", updatedAt: now,
      });
      let verifierCond = "", verifierPrompt = "", receiptFromPayload = "";
      const fakePi = {
        getAllTools: () => [{ name: "read" }, { name: "write" }],
        pi: { createAgentSession: async (cfg: any) => {
          const tool = cfg.customTools.find((t: any) => t.name === "enhance_handoff");
          return { session: {
            messages: [], getLastAssistantText: () => "ok", dispose: async () => {},
            prompt: async (text: string) => {
              if (text.startsWith("Role: dev ")) {
                const delRes = await tool.execute("d1", { toTarget: "verifier", delegateNow: true, delegationMode: "work_package", verdict: "ready", summary: "Verify data.txt locally", artifactPaths: ["data.txt"], workPackageAcceptance: ["Confirm data.txt content"] });
                const parsed = JSON.parse(delRes.content[0].text);
                receiptFromPayload = parsed.receiptId ?? "";
                writeFileSync(path.join(f.cwd, "handoff.md"), "final\n");
                await tool.execute("d2", { verdict: "ready", summary: "Created handoff.md", artifactPaths: ["handoff.md"] });
              } else {
                verifierCond = cfg.customSystemPrompt;
                verifierPrompt = text;
                await tool.execute("v1", { verdict: "ready", summary: "Verified data.txt", artifactPaths: ["data.txt"] });
              }
            },
          } };
        } },
      };
      // Mutate data.txt right after wp node is added so freshnessNotice fires when verifier starts!
      let mutated = false;
      const runner = createOmpRoleSessionRunner(fakePi, { cwd: f.cwd }, DEFAULT_ENHANCE_SETTINGS, roles);
      const res = await executeFlowGraph({
        cwd: f.cwd, store: f.store, flowId: "p39-t7b", mandate, spec: wpSpec, validation: wpVal, roles, runner,
        onStateChange: (s) => { if (!mutated && s.nodes["wp-1-verifier"]) { mutated = true; writeFileSync(path.join(f.cwd, "data.txt"), "v2-drifted\n"); } },
      });
      expect(res.status).toBe("completed");
      expect(verifierCond).toContain("## Work Package Scope");
      expect(verifierCond).toContain("## Parent Flow Context");
      expect(verifierCond).not.toContain("## Original Mandate");
      expect(verifierPrompt).toContain("Work-package freshness notice");
      expect(receiptFromPayload).toMatch(/^rcpt-wp-1-verifier-/);
      const boardRows = f.store.listFlowBoardEvents("p39-t7b");
      expect(boardRows.some((e) => e.speaker === "host" && e.text.includes(`[Host WorkPackage Receipt ${receiptFromPayload}]`))).toBe(true);
    } finally { f.cleanup(); }
  });
});

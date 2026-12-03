import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, RoleSpec } from "../../src/core/types.ts";
import { evaluateHumanReply } from "../../src/flow/human-policy.ts";
import { FlowRoomManager } from "../../src/flow/state.ts";
import { createManagedWorkspace } from "../../src/omp/workspace.ts";
import { parseRoleYaml } from "../../src/roles/serializer.ts";

function makeDummyRole(id: string): RoleSpec {
  return parseRoleYaml(
    [
      `id: ${id}`,
      `name: ${id}`,
      `description: Test role`,
      `independent_verification: ${id === "custom_auditor"}`,
      `stance: Direct`,
      `method:`,
      `  - Do work`,
      `permissions:`,
      `  tools: [read, write, edit, bash]`,
      `  writable: ["**"]`,
      `exit:`,
      `  require_tool_evidence: false`,
      `  criteria:`,
      `    - Done`,
    ].join("\n"),
    "project",
    `/tmp/${id}.yaml`,
  );
}

describe("Phase 43 — Single-graph convergence, parallel steer routing & human-policy cleanup", () => {
  test("1. Parallel graph steer routing delivers [@shard-a] to shard-a even when shard-b is top of controlStack", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-p43-steer-"));
    try {
      const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
      const mandate = store.upsertMandate({ goal: "Parallel shards", flowId: "flow-par-steer" });
      const room = new FlowRoomManager(undefined, store, cwd);
      room.beginFlow({ flowId: "flow-par-steer", mandateId: mandate.id, goal: "Parallel shards", roleChain: ["shard-a", "shard-b"] });
      const obs = room.createObserver();
      const workerRole = makeDummyRole("worker");

      const receivedA: string[] = [];
      const receivedB: string[] = [];

      obs.onStageStart?.({ stageId: "st-a", nodeId: "shard-a", role: workerRole, round: 0, toTarget: "user", modelLabel: "m" });
      obs.bindControls?.({ steer: async (msg) => { receivedA.push(msg); }, abort: async () => {} }, "st-a");

      obs.onStageStart?.({ stageId: "st-b", nodeId: "shard-b", role: workerRole, round: 0, toTarget: "user", modelLabel: "m" });
      obs.bindControls?.({ steer: async (msg) => { receivedB.push(msg); }, abort: async () => {} }, "st-b");

      const res = await room.postUserSteer("[@shard-a] switch port to 9090");
      expect(res.delivered).toBe(true);
      expect(res.activeStageId).toBe("st-a");
      expect(receivedA).toEqual(["switch port to 9090"]);
      expect(receivedB).toEqual([]);

      room.dispose();
      store.close();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("2. evaluateHumanReply no longer false-blocks 'update threshold to 0.5' or 'later items'", () => {
    const upd = evaluateHumanReply({ prompt: "Provide threshold override", mode: "input" }, "update threshold to 0.5");
    expect(upd.decision).toBe("proceed");

    const laterItems = evaluateHumanReply({ prompt: "Which items should be processed?", mode: "input" }, "process the later items first");
    expect(laterItems.decision).toBe("proceed");

    const pureStatus = evaluateHumanReply({ prompt: "Approve deployment?", mode: "approval" }, "status?");
    expect(pureStatus.decision).toBe("invalid");

    const pureHold = evaluateHumanReply({ prompt: "Approve deployment?", mode: "approval" }, "hold");
    expect(pureHold.decision).toBe("hold");
  });

  test("3. Shorthand ManagedWorkspace.startManagedFlow without explicit graphSpec runs on unified executeFlowGraph and supports live graph patch", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-p43-ws-"));
    try {
      let releaseWorker!: () => void;
      const workerGate = new Promise<void>((r) => { releaseWorker = r; });
      const executedNodes: string[] = [];

      const ws = createManagedWorkspace(
        { getAllTools: () => [{ name: "read" }, { name: "write" }] },
        cwd,
        true,
        {
          runnerFactory: () => ({
            runRoleTurn: async (stepCtx) => {
              executedNodes.push(stepCtx.nodeId ?? stepCtx.role.id);
              if (stepCtx.nodeId === "worker") {
                await workerGate;
                writeFileSync(path.join(stepCtx.cwd, "worker.txt"), "ok\n", "utf8");
              }
              const env: HandoffEnvelope = {
                id: `ho-${stepCtx.nodeId}`,
                mandateId: stepCtx.mandate.id,
                mandateRev: stepCtx.mandate.rev,
                parentHandoffId: stepCtx.upstreamHandoff?.id ?? null,
                fromRole: stepCtx.role.id,
                nodeId: stepCtx.nodeId,
                toTarget: "user",
                verdict: "ready",
                summary: `Completed ${stepCtx.nodeId}`,
                artifacts: [],
                verifiedFacts: [],
                openRisks: [],
                feedbackForUpstream: null,
                observedUsage: null,
                createdAt: new Date().toISOString(),
              };
              stepCtx.store.saveHandoff(env);
              return { envelope: env, observedCalls: [], assistantText: env.summary, usage: null };
            },
          }),
        },
      );

      const mandate = ws.store.upsertMandate({ goal: "Build and dynamically append verifier", flowId: "flow-unified" });
      const workerRole = ws.roles.get("worker")!;
      const verifierRole = ws.roles.get("verifier")!;

      const started = await ws.startManagedFlow({
        ctx: { cwd, hasUI: true },
        flowId: "flow-unified",
        roles: [workerRole],
        mandate,
        initialHandoff: null,
        maxRepairRounds: 1,
        background: true,
      });
      expect((started as any).started).toBe(true);

      for (let i = 0; i < 30 && executedNodes.length === 0; i += 1) await Bun.sleep(20);
      const patchRes = await ws.patchActiveFlow!(
        "flow-unified",
        { addNodes: [{ id: "audit-tail", kind: "role", role: "verifier", dependsOn: ["worker"] }] },
        new Map([["worker", workerRole], ["verifier", verifierRole]]),
      );
      expect(patchRes.patched).toBe(true);

      releaseWorker();
      for (let i = 0; i < 50 && ws.room.isRunning(); i += 1) await Bun.sleep(20);

      expect(ws.room.getSnapshot().status).toBe("completed");
      expect(executedNodes).toEqual(["worker", "audit-tail"]);
      expect(ws.room.getPersistedMachineState()?.status).toBe("completed");

      await ws.shutdown();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

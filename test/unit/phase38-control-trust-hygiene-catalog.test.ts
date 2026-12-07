import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeSnapshotFingerprint, hashFileExactSync, snapshotWorkspace } from "../../src/core/fs.ts";
import { checkToolCallAllowed } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, ObservedToolCall } from "../../src/core/types.ts";
import ompEnhance from "../../src/entry.ts";
import { evaluateCheckAssertions } from "../../src/flow/check-assertions.ts";
import { verifyCommandExecutionEvidence } from "../../src/flow/evidence.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { evaluateGateExecutionResult, runDeterministicGate } from "../../src/flow/executor-gate.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import { FlowRoomManager } from "../../src/flow/state.ts";
import { deliverClaimedOutboxRecords } from "../../src/omp/flow-delivery.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { cleanupStageTempDir, createStageTempDir, extractAllowedExternalReadPaths } from "../../src/omp/session-delegation.ts";
import { createManagedWorkspace } from "../../src/omp/workspace.ts";
import { renderConditioningBlock } from "../../src/roles/conditioning.ts";
import { discoverRolesWithDiagnostics, listDefaultActiveRoles } from "../../src/roles/loader.ts";
import { openFlowRoomOverlay, type FlowMonitorTarget } from "../../src/ui/flow-room.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "..", "..", "roles");
const tempDirs: string[] = [];
const tempFiles: string[] = [];

function makeTempDir(prefix = "omp-p38-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function createMockPi(cwd: string, sessionId = "sess-a") {
  const commands = new Map<string, any>(), tools = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const sentMessages: any[] = [], notifications: any[] = [];
  let branch: any[] = [];
  const ctx: any = {
    cwd, hasUI: false, isIdle: () => true,
    ui: { notify: (msg: string, level?: string) => notifications.push({ msg, level }), setStatus: () => {}, setWidget: () => {}, setFooter: () => {}, custom: async () => undefined },
    sessionManager: { getSessionId: () => sessionId, getBranch: () => branch, getEntries: () => branch },
    modelRegistry: { getAvailable: () => [], getAll: () => [] },
    isProjectTrusted: () => true,
  };
  const pi: any = {
    registerCommand: (name: string, def: any) => commands.set(name, def),
    registerTool: (def: any) => tools.set(def.name, def),
    on: (ev: string, fn: any) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
    sendMessage: (msg: any) => sentMessages.push(msg),
    getAllTools: () => ["read", "write", "edit", "grep", "glob", "find", "bash", "web_search", "fetch"],
    getActiveTools: () => ["read", "write", "edit", "grep", "glob", "find", "bash"],
    setActiveTools: async () => {},
    appendEntry: () => {},
    setModel: async () => {},
    setThinkingLevel: () => {},
    pi: {},
  };
  return { pi, ctx, commands, tools, handlers, sentMessages, notifications, setBranch: (next: any[]) => { branch = next; } };
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  while (tempFiles.length > 0) rmSync(tempFiles.pop()!, { force: true });
});

describe("Phase 38: Control Trust, Cross-Flow Lineage, Check Assertions, Stage Hygiene & Unified Packs", () => {
  test("T1 (P1-1 & P1-2): /flow cancel binds target identity + CAS guard, and steerSource='user' requires host-verified user input", async () => {
    const cwd = makeTempDir("p38-t1-"), globalDir = makeTempDir("p38-t1-g-");
    const lockPath = path.join(cwd, "omp-plugins.lock.json");
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { flowRoutingMode: "auto" } } }));

    // 1a. Dual-SQLite /flow cancel target binding & CAS guard
    const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");
    const storeA = new EnhanceStore(dbPath), storeB = new EnhanceStore(dbPath);
    try {
      const m1 = storeA.upsertMandate({ goal: "Task 1", flowId: "flow-int-1" });
      const m2 = storeA.upsertMandate({ goal: "Task 2", flowId: "flow-int-2" });
      const mkCp = (flowId: string, mandateId: string, goal: string, updatedAt: string) => ({
        flowId, mandateId, goal, cwd, roleChain: ["worker"], status: "interrupted",
        currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
        snapshotJson: JSON.stringify({ flowId, mandateId, goal, cwd, roleChain: ["worker"], status: "interrupted", currentIndex: 0, repairRound: 0, startedAt: updatedAt, endedAt: updatedAt, activeStageId: null, entries: [], stages: [], updatedAt }),
        ownerPid: null, ownerStartToken: null, leaseToken: null, stateVersion: 1, nextStageSeq: 0, lastRejectionSig: null, updatedAt,
      });
      storeA.saveFlowCheckpoint(mkCp("flow-int-1", m1.id, "Task 1", "2026-12-03T10:00:00.000Z"));
      storeA.saveFlowCheckpoint(mkCp("flow-int-2", m2.id, "Task 2", "2026-12-03T10:01:00.000Z"));

      // CAS guard rejects stale expectedUpdatedAt
      expect(storeA.cancelFlowCheckpoint("flow-int-1", undefined, { expectedStatus: "interrupted", expectedUpdatedAt: "2020-01-01T00:00:00.000Z" }).cancelled).toBe(false);
      expect(storeA.getFlowCheckpoint("flow-int-1")?.status).toBe("interrupted");

      // UI confirm race: select flow-int-2, open confirm ('x'), peer cancels flow-int-2, then press 'y' -> flow-int-1 stays interrupted!
      const readSnapshots = () => storeA.listFlowCheckpoints(10).map((cp) => ({ ...JSON.parse(cp.snapshotJson), status: cp.status, updatedAt: cp.updatedAt }));
      const room = new FlowRoomManager(undefined, storeA, cwd);
      const target: FlowMonitorTarget = {
        cwd,
        room,
        getSnapshot: () => readSnapshots()[0]!,
        listSnapshots: readSnapshots,
        cancelFlowById: (fid, guard) => storeA.cancelFlowCheckpoint(fid, undefined, guard),
      };
      let overlay: any = null;
      const fakeCtx: any = {
        hasUI: true,
        ui: {
          custom: async (factory: any) => {
            overlay = factory({ requestRender: () => {} }, { fg: (_c: string, s: string) => s, bold: (s: string) => s }, {}, () => {});
            overlay.render(100);
            overlay.handleInput("\x18"); // Ctrl+X binds pendingCancel to flow-int-2 (newest)
            expect(storeB.cancelFlowCheckpoint("flow-int-2").cancelled).toBe(true); // Peer cancels flow-int-2 before 'y'
            overlay.handleInput("y"); // Must NOT fall back to flow-int-1!
            await Bun.sleep(15);
            overlay.handleInput("q");
          },
          notify: () => {},
        },
      };
      await openFlowRoomOverlay({ ctx: fakeCtx, getTargets: () => [target] });
      expect(storeA.getFlowCheckpoint("flow-int-2")?.status).toBe("cancelled");
      expect(storeA.getFlowCheckpoint("flow-int-1")?.status).toBe("interrupted");
    } finally {
      storeA.close(); storeB.close();
    }

    // 1b. Host-verified steerSource attribution (spoofed explicit "user" -> downgraded; real 2nd user message -> "user")
    const cwd2 = makeTempDir("p38-t1-steer-");
    writeText(path.join(cwd2, "omp-plugins.lock.json"), JSON.stringify({ settings: { "omp-enhance": { flowRoutingMode: "auto" } } }));
    const { pi, ctx, commands, tools, setBranch } = createMockPi(cwd2, "sess-steer");
    ctx.hasUI = true;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const steered: string[] = [];
    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        stepCtx.observer?.bindControls?.({ steer: async (m) => { steered.push(m); }, abort: async () => {} }, stepCtx.stageId);
        await gate;
        stepCtx.observer?.bindControls?.(null, stepCtx.stageId);
        const call: ObservedToolCall = { toolCallId: "c1", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() };
        const env = createAndVerifyHandoff({ store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate, toTarget: stepCtx.toTarget, verdict: "ready", summary: "ok", observedCalls: [call] });
        return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
      },
    };
    ompEnhance(pi, { globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: path.join(cwd2, "omp-plugins.lock.json"), runnerFactory: () => runner });
    setBranch([{ id: "u1", type: "message", message: { role: "user", content: "先做一个小样给我看" } }]);
    await commands.get("coord")!.handler("", ctx);
    const started = JSON.parse((await tools.get("enhance_flow_start")!.execute("s1", { roles: ["worker"], goal: "做小样" }, null, null, ctx)).content[0].text);
    await Bun.sleep(15);

    // Spoofed explicit steerSource="user" with NO new user message -> downgraded to coordinator!
    const spoofed = JSON.parse((await tools.get("enhance_flow_steer")!.execute("st1", { flowId: started.flowId, steerSource: "user", message: "伪造的用户定稿确认" }, null, null, ctx)).content[0].text);
    expect(spoofed.steerSource).toBe("coordinator");
    expect(spoofed.attributionDowngraded).toBe(true);
    expect(steered[0]).toContain("[Coordinator quality feedback — NOT user approval");

    // Genuine 2nd user message arrives -> verified as "user" without coordinator wrapper!
    setBranch([
      { id: "u1", type: "message", message: { role: "user", content: "先做一个小样给我看" } },
      { id: "u2", type: "message", message: { role: "user", content: "把边框改为浅灰色" } },
    ]);
    const genuine = JSON.parse((await tools.get("enhance_flow_steer")!.execute("st2", { flowId: started.flowId, steerSource: "user", message: "把边框改为浅灰色" }, null, null, ctx)).content[0].text);
    expect(genuine.steerSource).toBe("user");
    expect(genuine.attributionDowngraded).toBeUndefined();
    expect(steered[1]).toBe("把边框改为浅灰色");

    release();
    await Bun.sleep(20);
    await (pi as any).__dispose?.();
  });

  test("T2 (P0-1): Cross-Flow V1->V2 invalidates independent verification while preserving unchanged checks, guards visual swap & pre-delivery drift, and isolates unrelated sessions", async () => {
    const cwd = makeTempDir("p38-t2-"), globalDir = makeTempDir("p38-t2-g-");
    const lockPath = path.join(cwd, "omp-plugins.lock.json");
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { flowRoutingMode: "auto" } } }));
    writeText(path.join(cwd, "stock.csv"), "sku,qty\nA1,40\nB2,60\n");

    let mode: "f1" | "f2-author-only" | "f3-with-verifier" | "f4-visual" | "f5-visual-swap" | "f6-other-sess" = "f1";
    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        const now = new Date().toISOString();
        if (stepCtx.role.id === "worker") {
          if (mode === "f1") {
            writeText(path.join(stepCtx.cwd, "handoff.md"), "# Handoff V1\ntotal=100\n");
            const calls: ObservedToolCall[] = [{ toolCallId: "w1", toolName: "write", isError: false, touchedPaths: ["handoff.md"], timestamp: now }];
            return { envelope: createAndVerifyHandoff({ store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate, flowId: stepCtx.flowId, stageId: stepCtx.stageId, baselineSnapshot: stepCtx.beforeSnapshot, observedCalls: calls, verdict: "ready", summary: "Wrote handoff V1", artifactPaths: ["handoff.md"] }), observedCalls: calls, assistantText: "v1", usage: null };
          }
          if (mode === "f2-author-only") {
            writeText(path.join(stepCtx.cwd, "handoff.md"), "# Handoff V2\ntotal=100 (author edited note)\n");
            const calls: ObservedToolCall[] = [{ toolCallId: "w2", toolName: "write", isError: false, touchedPaths: ["handoff.md"], timestamp: now }];
            // Even if author tries to self-certify independent_verify=passed, host MUST keep verifier's check pending!
            return { envelope: createAndVerifyHandoff({ store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate, flowId: stepCtx.flowId, stageId: stepCtx.stageId, baselineSnapshot: stepCtx.beforeSnapshot, observedCalls: calls, verdict: "ready", summary: "Edited handoff V2", artifactPaths: ["handoff.md"], verificationScope: { checked: ["independent_verify"], checks: [{ id: "independent_verify", status: "passed", artifactPath: "handoff.md", evidenceRef: "w2" }] } }), observedCalls: calls, assistantText: "v2", usage: null };
          }
          if (mode === "f3-with-verifier") {
            writeText(path.join(stepCtx.cwd, "handoff.md"), "# Handoff V3\ntotal=100 (re-verified)\n");
            const calls: ObservedToolCall[] = [{ toolCallId: "w3", toolName: "write", isError: false, touchedPaths: ["handoff.md"], timestamp: now }];
            return { envelope: createAndVerifyHandoff({ store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate, flowId: stepCtx.flowId, stageId: stepCtx.stageId, baselineSnapshot: stepCtx.beforeSnapshot, observedCalls: calls, verdict: "ready", summary: "Edited handoff V3", artifactPaths: ["handoff.md"] }), observedCalls: calls, assistantText: "v3", usage: null };
          }
          if (mode === "f4-visual") {
            writeText(path.join(stepCtx.cwd, "poster.png"), "PNG-V1-BYTES");
            const sha = hashFileExactSync(path.join(stepCtx.cwd, "poster.png"))!.sha256;
            const calls: ObservedToolCall[] = [{ toolCallId: "w4", toolName: "write", isError: false, touchedPaths: ["poster.png"], timestamp: now }];
            return { envelope: createAndVerifyHandoff({ store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate, flowId: stepCtx.flowId, stageId: stepCtx.stageId, baselineSnapshot: stepCtx.beforeSnapshot, observedCalls: calls, verdict: "ready", summary: "Generated poster V1", artifactPaths: ["poster.png"], consultations: [{ targetRole: "vision", verdict: "ready", inspectedPaths: ["poster.png"], sourceArtifacts: [{ path: "poster.png", sha256: sha }], returnedAt: now }] }), observedCalls: calls, assistantText: "p1", usage: null };
          }
          if (mode === "f5-visual-swap") {
            writeText(path.join(stepCtx.cwd, "poster.png"), "PNG-V2-UNREVIEWED");
            const calls: ObservedToolCall[] = [{ toolCallId: "w5", toolName: "write", isError: false, touchedPaths: ["poster.png"], timestamp: now }];
            return { envelope: createAndVerifyHandoff({ store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate, flowId: stepCtx.flowId, stageId: stepCtx.stageId, baselineSnapshot: stepCtx.beforeSnapshot, observedCalls: calls, verdict: "ready", summary: "Replaced poster V2", artifactPaths: ["poster.png"] }), observedCalls: calls, assistantText: "p2", usage: null };
          }
          writeText(path.join(stepCtx.cwd, "handoff.md"), "# Unrelated Session B note\n");
          const calls: ObservedToolCall[] = [{ toolCallId: "w6", toolName: "write", isError: false, touchedPaths: ["handoff.md"], timestamp: now }];
          return { envelope: createAndVerifyHandoff({ store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate, flowId: stepCtx.flowId, stageId: stepCtx.stageId, baselineSnapshot: stepCtx.beforeSnapshot, observedCalls: calls, verdict: "ready", summary: "Session B wrote its own handoff.md", artifactPaths: ["handoff.md"] }), observedCalls: calls, assistantText: "b", usage: null };
        }
        // verifier stage
        const fp = computeSnapshotFingerprint(snapshotWorkspace(stepCtx.cwd));
        const calls: ObservedToolCall[] = [
          { toolCallId: "v-read", toolName: "read", isError: false, touchedPaths: ["handoff.md", "stock.csv"], timestamp: now },
          { toolCallId: "v-cmd", toolName: "bash", command: "python3 -c \"print('ok')\"", exitCode: 0, outputSnippet: "ok\n", isError: false, touchedPaths: [], stageId: stepCtx.stageId, testedTreeFingerprint: fp, timestamp: now },
        ];
        return {
          envelope: createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate, flowId: stepCtx.flowId, stageId: stepCtx.stageId,
            baselineSnapshot: stepCtx.beforeSnapshot, observedCalls: calls, verdict: "ready", summary: "Independently verified handoff.md & stock.csv",
            artifactPaths: ["handoff.md", "stock.csv"],
            verificationScope: { checked: ["stock_check"], checks: [{ id: "stock_check", status: "passed", artifactPath: "stock.csv", evidenceRef: "v-cmd" }] },
          }),
          observedCalls: calls, assistantText: "verified", usage: null,
        };
      },
    };

    const { pi, ctx, commands, tools } = createMockPi(cwd, "sess-A");
    ompEnhance(pi, { globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: lockPath, runnerFactory: () => runner });
    await commands.get("coord")!.handler("", ctx);
    const callFlow = async (params: Record<string, unknown>, c = ctx) => JSON.parse((await tools.get("enhance_flow_start")!.execute(`t-${Math.random()}`, params, null, null, c)).content[0].text);

    // Flow 1: worker -> verifier verifies handoff.md@V1 + stock.csv@S1
    mode = "f1";
    const f1 = await callFlow({ action: "start", roles: ["worker", "verifier"], goal: "生成并核验 handoff.md", wait: true });
    expect(f1.status).toBe("completed");
    expect(f1.deliveryState).toBeUndefined();

    // Independent task in the SAME session without supersedesFlowId -> NO implicit cross-task snowballing!
    mode = "f2-author-only";
    const f2Independent = await callFlow({ action: "start", roles: ["worker"], goal: "同会话独立新任务写 handoff.md", wait: true });
    expect(f2Independent.status).toBe("completed");
    expect(f2Independent.deliveryState).toBeUndefined();

    // Flow 2 (explicit supersedesFlowId): author-only worker edits handoff.md (V1 -> V2) without verifier -> MUST flag pending_verification on handoff.md while keeping stock_check passed!
    mode = "f2-author-only";
    const f2 = await callFlow({ action: "start", roles: ["worker"], supersedesFlowId: f1.flowId, goal: "修改 handoff.md 备注", wait: true });
    expect(f2.status).toBe("completed");
    expect(f2.deliveryState).toBe("pending_verification");
    expect(f2.pendingVerification.some((p: string) => p.includes("handoff.md"))).toBe(true);
    expect(f2.pendingVerification.some((p: string) => p.includes("stock_check"))).toBe(false);
    expect(f2.checkedVerification.some((c: string) => c.includes("stock_check"))).toBe(true);

    // Flow 3 (explicit supersedesFlowId): worker -> verifier updates handoff.md (V2 -> V3) AND independently verifies V3 -> clears pending_verification!
    mode = "f3-with-verifier";
    const f3 = await callFlow({ action: "start", roles: ["worker", "verifier"], supersedesFlowId: f1.flowId, goal: "修订并重新独立核验 handoff.md", wait: true });
    expect(f3.status).toBe("completed");
    expect(f3.deliveryState).toBeUndefined();

    // Visual Flow 4 -> Flow 5 (explicit supersedesFlowId): poster.png verified by vision consultation, then swapped to V2 without vision -> pending_verification!
    mode = "f4-visual";
    const f4 = await callFlow({ action: "start", roles: ["worker"], goal: "生成并视觉审查 poster.png", wait: true });
    expect(f4.status).toBe("completed");
    expect(f4.deliveryState).toBeUndefined();

    mode = "f5-visual-swap";
    const f5 = await callFlow({ action: "start", roles: ["worker"], supersedesFlowId: f4.flowId, goal: "替换 poster.png", wait: true });
    expect(f5.status).toBe("completed");
    expect(f5.deliveryState).toBe("pending_verification");
    expect(f5.pendingVerification.some((p: string) => p.includes("poster.png"))).toBe(true);

    // Negative control: unrelated session B editing handoff.md without supersedesFlowId -> NO false cross-task inheritance!
    mode = "f6-other-sess";
    const ctxB = { ...ctx, sessionManager: { getSessionId: () => "sess-B", getBranch: () => [], getEntries: () => [] } };
    const f6 = await callFlow({ action: "start", roles: ["worker"], goal: "独立新任务写 handoff.md", wait: true }, ctxB);
    expect(f6.status).toBe("completed");
    expect(f6.deliveryState).toBeUndefined();

    // Explicit supersedesFlowId works even from session B!
    const f7 = await callFlow({ action: "start", roles: ["worker"], supersedesFlowId: f3.flowId, goal: "显式承接修改 handoff.md", wait: true }, ctxB);
    expect(f7.status).toBe("completed");
    expect(f7.deliveryState).toBe("pending_verification");

    // Pre-delivery outbox drift detection: modify handoff.md on disk after f3 settled -> outbox report gets drift banner!
    const ws = createManagedWorkspace(pi, cwd, true, { globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: lockPath });
    try {
      writeText(path.join(cwd, "handoff.md"), "# Externally mutated on disk after settlement!\n");
      const emitted: string[] = [];
      deliverClaimedOutboxRecords({
        claimedGroups: [{ ws, records: [{ flowId: f3.flowId, settlementKey: ws.store.getFlowCheckpoint(f3.flowId)!.settledEventKey!, recipientSessionId: "sess-A", flowStatus: "completed", report: `[Flow Event · completed] flowId=${f3.flowId}\nSummary: verified`, status: "claimed", createdAt: new Date().toISOString() }] }],
        fgWs: ws, ctx, curSid: "sess-A", claimerId: "c1",
        emit: (content) => { emitted.push(content); return true; },
        onDelivered: () => {}, awaitReceipt: () => {},
      });
      expect(emitted[0]).toContain("[⚠ pending_verification · artifact_drift]");
      expect(emitted[0]).toContain("handoff.md");
    } finally {
      ws.store.close();
    }
    await (pi as any).__dispose?.();
  });

  test("T3 (P0-2): Host-evaluated structured check assertions separate diagnostic vs threshold, block self-reported pass, and power deterministic gates", async () => {
    const cwd = makeTempDir("p38-t3-");
    writeText(path.join(cwd, "stock.csv"), "sku,qty\nA1,40\nB2,55\n");
    writeText(path.join(cwd, "verify_stock.py"), "import csv\nwith open('stock.csv') as f:\n    total=sum(int(r['qty']) for r in csv.DictReader(f))\nprint(f'total={total}')\n");
    const { roles } = discoverRolesWithDiagnostics({ cwd, isProjectTrusted: true, globalRolesDir: makeTempDir("p38-t3-g-"), builtinRolesDir: BUILTIN_ROLES_DIR });
    const verifier = roles.get("verifier")!;
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const runPy = () => {
        const p = spawnSync("python3", ["verify_stock.py"], { cwd, encoding: "utf8" });
        const fp = computeSnapshotFingerprint(snapshotWorkspace(cwd));
        return {
          call: { toolCallId: "py-1", toolName: "bash", command: "python3 verify_stock.py", exitCode: p.status ?? 1, outputSnippet: p.stdout + p.stderr, isError: p.status !== 0, touchedPaths: [], stageId: "st-1", testedTreeFingerprint: fp, timestamp: new Date().toISOString() } as ObservedToolCall,
          stdout: p.stdout.trim(),
        };
      };

      // 3a. Diagnostic acceptance ("查明是否等于 100") with total=95 -> completed cleanly!
      const diagMandate = store.upsertMandate({ goal: "核对 stock.csv 总库存", acceptance: ["运行 python3 verify_stock.py 查明总库存是否等于 100 并如实报告 total"] });
      const diagRun = runPy();
      expect(diagRun.stdout).toBe("total=95");
      const diagEnv = createAndVerifyHandoff({ store, cwd, mandate: diagMandate, role: verifier, stageId: "st-1", observedCalls: [diagRun.call], isFinalContractStage: true, verdict: "ready", summary: "Reported total=95" });
      expect(diagEnv.verdict).toBe("ready");

      // 3b. Threshold acceptance ("运行 python3 verify_stock.py 返回 0 且 total=100") with total=95 -> MUST fail even if model self-reports passed!
      const threshMandate = store.upsertMandate({ goal: "核对总库存", acceptance: ["运行 python3 verify_stock.py 返回 0 且 total=100"] });
      expect(() => createAndVerifyHandoff({
        store, cwd, mandate: threshMandate, role: verifier, stageId: "st-1", observedCalls: [diagRun.call], isFinalContractStage: true,
        verdict: "ready", summary: "Claimed ok",
        verificationScope: { checked: ["assert:total:eq:100"], checks: [{ id: "assert:total:eq:100", status: "passed", evidenceRef: "py-1" }] },
      })).toThrow(/expected total eq 100, observed 95/);

      // Honest verdict="rejected" records measured failed check on envelope!
      const rejEnv = createAndVerifyHandoff({
        store, cwd, mandate: threshMandate, role: verifier, stageId: "st-1", observedCalls: [diagRun.call], isFinalContractStage: true,
        verdict: "rejected", summary: "Inventory short: 95", feedbackForUpstream: "stock.csv sums to 95 instead of 100",
      });
      const failedItem = rejEnv.verificationScope?.checks?.find((c) => c.id === "assert:total:eq:100");
      expect(failedItem).toMatchObject({ status: "failed", judge: "measured", observedValue: 95, expectedRule: "total eq 100" });

      // 3c. Explicit mandate checkAssertions persisted in SQLite v30: missing -> pending, mismatch -> failed, fix to 100 -> passed!
      const expMandate = store.upsertMandate({
        goal: "Structured assertion test",
        checkAssertions: [{ id: "stock_total", label: "总库存=100", command: "python3 verify_stock.py", field: "total", op: "eq", value: 100 }],
      });
      expect(store.getMandate(expMandate.id)?.checkAssertions).toHaveLength(1);
      // Missing observation -> pending blocks ready
      const missingRes = evaluateCheckAssertions({ cwd, assertions: expMandate.checkAssertions!, observedCalls: [] });
      expect(missingRes.checks[0]?.status).toBe("pending");
      expect(missingRes.pending.length).toBe(1);
      // Fix stock.csv to 100 -> passes with judge="measured"
      writeText(path.join(cwd, "stock.csv"), "sku,qty\nA1,40\nB2,60\n");
      const okRun = runPy();
      expect(okRun.stdout).toBe("total=100");
      const okEnv = createAndVerifyHandoff({ store, cwd, mandate: expMandate, role: verifier, stageId: "st-1", observedCalls: [okRun.call], isFinalContractStage: true, verdict: "ready", summary: "Inventory exact 100" });
      expect(okEnv.verificationScope?.checks?.find((c) => c.id === "stock_total")).toMatchObject({ status: "passed", judge: "measured", observedValue: 100, expectedRule: "total eq 100" });

      // 3d. Deterministic gate shares exact same assertion evaluator!
      const badGate = evaluateGateExecutionResult({
        cwd, config: { command: "python3 verify_stock.py", assertions: [{ id: "g-total", field: "total", op: "eq", value: 100 }] },
        exitCode: 0, stdout: "total=95\n", stderr: "", timedOut: false, timeoutMs: 5000, stageId: "gate-1",
      });
      expect(badGate.passed).toBe(false);
      expect(badGate.feedback).toContain("expected total eq 100, observed 95");
      expect(badGate.checks?.[0]).toMatchObject({ id: "g-total", status: "failed", judge: "measured", observedValue: 95 });

      const goodGate = await runDeterministicGate({
        cwd, flowId: "fl-gate", mandate: expMandate, store, nodeId: "gate-stock", stageId: "gate-2",
        config: { command: "python3 verify_stock.py", assertions: [{ id: "g-total", field: "total", op: "eq", value: 100 }] },
      });
      expect(goodGate.passed).toBe(true);
      expect(goodGate.handoff.verificationScope?.checks?.[0]).toMatchObject({ id: "g-total", status: "passed", judge: "measured", observedValue: 100 });
    } finally {
      store.close();
    }
  });

  test("T4 (P1-3 & P1-4): Exploratory pipes never poison verifier evidence, StageTempDir cleans cleanly, and host blocks shared /tmp wildcard delete & unprompted parent reads", async () => {
    const root = makeTempDir("p38-t4-");
    const cwd = path.join(root, "ws"), outsideFile = path.join(root, "secret-parent.txt"), explicitExt = path.join(root, "referenced-sample.png");
    writeText(path.join(cwd, "stock.csv"), "sku,qty\nA1,100\n");
    writeText(outsideFile, "TOP SECRET");
    writeText(explicitExt, "ALLOWED SAMPLE");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const after = snapshotWorkspace(cwd), fp = computeSnapshotFingerprint(after), ts = new Date().toISOString();
      const mkCall = (id: string, command: string, exitCode = 0, isError = false): ObservedToolCall => ({
        toolCallId: id, toolName: "bash", command, exitCode, isError, outputSnippet: exitCode === 0 ? "ok" : "", touchedPaths: [], stageId: "st-v", testedTreeFingerprint: fp, timestamp: ts,
      });

      // 4a. Exploratory pipes (ls | head, find | sort, grep miss exit 1) before clean python3 check -> PASSES on 1st attempt!
      const okEvidence = verifyCommandExecutionEvidence("verifier", [
        mkCall("c1", "ls -la | head -n 20", 0, false),
        mkCall("c2", "find . -maxdepth 2 | sort", 0, false),
        mkCall("c3", "grep -n MISSING stock.csv", 1, true),
        mkCall("c4", "python3 verify_stock.py", 0, false),
      ], after, store, "st-v");
      expect(okEvidence.map((e) => e.command)).toEqual(["python3 verify_stock.py"]);

      // 4b. Exploratory commands ONLY -> still rejected!
      expect(() => verifyCommandExecutionEvidence("verifier", [mkCall("c1", "ls -la | head -n 20", 0, false)], after, store, "st-v")).toThrow(/without a completed zero-exit verification command/);

      // 4c. Masked / failing real verification commands -> STILL blocked, with passed hint!
      expect(() => verifyCommandExecutionEvidence("verifier", [
        mkCall("c0", "python3 check_a.py", 0, false),
        mkCall("c1", "python3 verify_stock.py | tail -n 5", 0, false),
      ], after, store, "st-v")).toThrow(/already passed cleanly: python3 check_a\.py/);
      expect(() => verifyCommandExecutionEvidence("verifier", [mkCall("c1", "python3 verify_stock.py || true", 0, false)], after, store, "st-v")).toThrow(/masked or unverifiable/);
      expect(() => verifyCommandExecutionEvidence("verifier", [mkCall("c1", "python3 verify_stock.py", 1, true)], after, store, "st-v")).toThrow(/exit=1/);

      // 4d. StageTempDir isolation & auto-cleanup (sibling same-prefix file preserved!)
      const stageTempDir = createStageTempDir("flow-p38", "stage-1");
      const siblingMarker = `${stageTempDir}-sibling-keep.txt`;
      tempFiles.push(siblingMarker);
      writeText(path.join(stageTempDir, "probe.txt"), "scratch");
      writeText(siblingMarker, "KEEP ME");
      expect(existsSync(stageTempDir)).toBe(true);
      cleanupStageTempDir(stageTempDir);
      expect(existsSync(stageTempDir)).toBe(false);
      expect(readFileSync(siblingMarker, "utf8")).toBe("KEEP ME");

      // 4e. Policy guards in stage mode: block shared /tmp/* wildcard rm & unprompted ../ read, allow StageTempDir & explicitly referenced external path!
      const { roles } = discoverRolesWithDiagnostics({ cwd, isProjectTrusted: true, globalRolesDir: makeTempDir("p38-t4-g-"), builtinRolesDir: BUILTIN_ROLES_DIR });
      const worker = roles.get("worker")!;
      const activeTmp = createStageTempDir("flow-p38", "stage-2");
      tempDirs.push(activeTmp);
      const allowedExt = extractAllowedExternalReadPaths({
        cwd, mandate: { goal: `Verify ${explicitExt}`, constraints: [], acceptance: [] },
      });
      const guard = { stageTempDir: activeTmp, allowedExternalPaths: allowedExt };

      expect(checkToolCallAllowed(cwd, worker, { toolName: "bash", input: { command: "rm -f /tmp/phase37*" } }, roles, "stage", guard).block).toBe(true);
      expect(checkToolCallAllowed(cwd, worker, { toolName: "bash", input: { command: "find /tmp -name 'probe*' -delete" } }, roles, "stage", guard).block).toBe(true);
      expect(checkToolCallAllowed(cwd, worker, { toolName: "bash", input: { command: `rm -f "${activeTmp}/*.tmp"` } }, roles, "stage", guard).block).toBe(false);

      expect(checkToolCallAllowed(cwd, worker, { toolName: "read", input: { path: "../secret-parent.txt" } }, roles, "stage", guard).block).toBe(true);
      expect(checkToolCallAllowed(cwd, worker, { toolName: "grep", input: { pattern: "SECRET", path: outsideFile } }, roles, "stage", guard).block).toBe(true);
      expect(checkToolCallAllowed(cwd, worker, { toolName: "read", input: { path: "stock.csv" } }, roles, "stage", guard).block).toBe(false);
      expect(checkToolCallAllowed(cwd, worker, { toolName: "read", input: { path: path.join(activeTmp, "probe.txt") } }, roles, "stage", guard).block).toBe(false);
      expect(checkToolCallAllowed(cwd, worker, { toolName: "read", input: { path: explicitExt } }, roles, "stage", guard).block).toBe(false);

      // 4f. createOmpRoleSessionRunner injects StageTempDir into child sysPrompt & cleans it up automatically on exit!
      let capturedSysPrompt = "", capturedTmpDir = "";
      const fakePi: any = {
        getAllTools: () => ["read", "bash"],
        pi: {
          BUILTIN_TOOLS: { read: true, bash: true },
          createAgentSession: async (opts: any) => {
            capturedSysPrompt = opts.customSystemPrompt;
            const m = /StageTempDir:\s*(\S+)/.exec(capturedSysPrompt);
            capturedTmpDir = m?.[1] ?? "";
            expect(capturedTmpDir && existsSync(capturedTmpDir)).toBe(true);
            return { session: { messages: [], prompt: async () => {}, getLastAssistantText: () => "", dispose: async () => {} } };
          },
        },
      };
      const sessionRunner = createOmpRoleSessionRunner(fakePi, { modelRegistry: {} }, undefined, roles, 0, true);
      const mandate = store.upsertMandate({ goal: "temp dir smoke" });
      await sessionRunner.runRoleTurn({
        cwd, store, role: worker, mandate, epistemicItems: [], upstreamHandoff: null, toTarget: "user",
        flowId: "flow-tmp", stageId: "st-tmp", conditioningPrompt: "Name: worker\nStance:\nbe accurate\n", taskPrompt: "do it",
      });
      expect(capturedTmpDir).toContain("omp-enhance-stage");
      expect(existsSync(capturedTmpDir)).toBe(false);
    } finally {
      store.close();
    }
  });

  test("T5 (P2): Unified enabledPacks filtering across parent/child prompts, nested packs/* discovery, untrusted diagnostics, compact collapse, and advisory vs work_package guidance", () => {
    const root = makeTempDir("p38-t5-"), cwd = path.join(root, "ws"), globalDir = path.join(root, "global-roles");
    const addRole = (dir: string, id: string, packLine?: string) => writeText(path.join(dir, `${id}.yaml`), [
      `id: ${id}`, ...(packLine ? [packLine] : []), `name: 角色 ${id}`, `description: 专员 ${id}`, "stance: 证据优先", "method:", "  - 核查证据",
    ].join("\n"));

    addRole(path.join(globalDir, "packs", "finance"), "fin-auditor"); // Pack inferred from global packs/finance/
    addRole(path.join(cwd, ".omp", "roles"), "inventory-clerk"); // Non-pack custom project role -> stays active!
    addRole(path.join(cwd, ".omp", "roles", "packs", "education"), "nested-tutor"); // Pack inferred from project packs/education/
    for (let i = 0; i < 24; i++) addRole(path.join(cwd, ".omp", "roles"), `tutor${i}`, "pack: education");

    // Untrusted workspace skips nested project packs & emits diagnostic!
    const untrusted = discoverRolesWithDiagnostics({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: false });
    expect(untrusted.roles.has("nested-tutor")).toBe(false);
    expect(untrusted.roles.has("fin-auditor")).toBe(true);
    expect(untrusted.roles.get("fin-auditor")?.pack).toBe("finance");
    expect(untrusted.diagnostics.some((d) => d.error.includes("Skipped 26 project role file(s)"))).toBe(true);

    // Trusted workspace discovers nested packs/education/nested-tutor AND collapses all 25 education roles cleanly!
    const trusted = discoverRolesWithDiagnostics({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true });
    expect(trusted.diagnostics).toHaveLength(0);
    expect(trusted.roles.get("nested-tutor")?.pack).toBe("education");

    const activeDefault = listDefaultActiveRoles(trusted.roles, []);
    expect(activeDefault.map((r) => r.id)).toContain("inventory-clerk");
    expect(activeDefault.some((r) => r.pack === "education" || r.pack === "finance" || r.pack === "software")).toBe(false);

    const allRoles = [...trusted.roles.values()];
    const coordOff = renderConditioningBlock({ role: trusted.roles.get("coordinator")!, availableRoles: allRoles, enabledPacks: [] });
    const workerOff = renderConditioningBlock({ role: trusted.roles.get("worker")!, availableRoles: allRoles, enabledPacks: [] });
    const rowIds = (txt: string) => new Set([...txt.matchAll(/^- ([\w-]+)(?: \[pack:[^\]]+\])? \(/gm)].map((m) => m[1]!));

    expect(rowIds(coordOff).has("inventory-clerk")).toBe(true);
    expect(rowIds(workerOff).has("inventory-clerk")).toBe(true);
    for (const hidden of ["nested-tutor", "tutor0", "tutor23", "fin-auditor", "dev", "qa", "algo", "optimizer"]) {
      expect(rowIds(coordOff).has(hidden)).toBe(false);
      expect(rowIds(workerOff).has(hidden)).toBe(false);
    }
    // Compact collapse for >6 roles in education pack!
    expect(coordOff).toContain("education (25 roles:");
    expect(workerOff).toContain("education (25 roles:");
    // Child prompt documents BOTH advisory and work_package delegation modes!
    expect(workerOff).toContain('delegationMode="advisory"');
    expect(workerOff).toContain('delegationMode="work_package"');

    // Enabling enabledPacks=["education"] expands education in BOTH parent & child while keeping software/finance collapsed!
    const coordEdu = renderConditioningBlock({ role: trusted.roles.get("coordinator")!, availableRoles: allRoles, enabledPacks: ["education"] });
    const workerEdu = renderConditioningBlock({ role: trusted.roles.get("worker")!, availableRoles: allRoles, enabledPacks: ["education"] });
    expect(rowIds(coordEdu).has("nested-tutor")).toBe(true);
    expect(rowIds(workerEdu).has("nested-tutor")).toBe(true);
    expect(rowIds(workerEdu).has("dev")).toBe(false);
    expect(rowIds(workerEdu).has("fin-auditor")).toBe(false);
  });
});

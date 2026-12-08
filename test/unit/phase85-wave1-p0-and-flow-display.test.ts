import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyAuthorizationGrants } from "../../src/core/authority.ts";
import { checkStageHygieneGuard } from "../../src/core/capabilities.ts";
import { clearDiagnosticsForTest, getRecentDiagnostics } from "../../src/core/diagnostics.ts";
import { findProtectedViolations, restoreProtectedFiles, snapshotProtectedFiles, snapshotWorkspace } from "../../src/core/fs.ts";
import type { FlowMachineState } from "../../src/core/graph-types.ts";
import { checkToolCallAllowed, isHostToolPermitted, isRoleReadOnly } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { RoleSpec } from "../../src/core/types.ts";
import { applyNodeTemporaryGrants } from "../../src/flow/auth-pause.ts";
import { buildStaleMandateNodeEvent } from "../../src/flow/board.ts";
import { invalidateNodeDeliveries } from "../../src/flow/delivery-invalidation.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { buildFlowGraphSnapshot, createInitialFlowState, transitionFlow } from "../../src/flow/machine.ts";
import { projectFlowVerification } from "../../src/flow/outcome-projection.ts";
import type { FlowRoomSnapshot } from "../../src/flow/state.ts";
import { checkStageSubagentQuota } from "../../src/flow/swarm-batch.ts";
import { attachHostRetryShortcut } from "../../src/omp/host-shortcuts.ts";
import { formatFlowEventReport } from "../../src/omp/hub-helpers.ts";
import { resolveForwardedHostTools } from "../../src/omp/session-delegation.ts";
import { rebindWarmSession } from "../../src/omp/session-pool.ts";
import { projectWaitingContext, waitingReceiptText } from "../../src/omp/settlement-context.ts";
import { settlementEventId } from "../../src/omp/settlement-receipts.ts";
import { renderActivityDetailLines, type FlowActivityItem } from "../../src/ui/flow-activity.ts";
import { buildTechnicalDetailsLines } from "../../src/ui/flow-cards.ts";
import { createUiPen } from "../../src/ui/flow-formatters.ts";
import { renderGraphNodeInspectorSection, type FlowTaskEntry } from "../../src/ui/flow-graph-view.ts";
import { buildTaskPreviewLines } from "../../src/ui/flow-preview.ts";
import { stripAnsi } from "../../src/ui/kit.ts";

const makeTmp = (prefix: string) => mkdtempSync(path.join(tmpdir(), prefix));

const makeRole = (id: string, permissions: RoleSpec["permissions"] = {}): RoleSpec => ({
  id, name: id, description: id, stance: id, method: [], permissions,
  exit: { requireToolEvidence: true, criteria: [] }, source: "builtin", filePath: `${id}.yaml`, contentSha256: "sha",
});

describe("Phase 85 — Wave 1 P0 Fixes & /flow Un-Truncated Detail Views", () => {
  test("P0-1: formatFlowEventReport omits removed cwd= from enhance_flow_control instruction", () => {
    const cwd = makeTmp("p85-p01-");
    try {
      const role = makeRole("reviewer", { writable: [] });
      const spec = compileLinearChain([role], "Review spec");
      const val = validateFlowGraph({ spec, roles: new Map([[role.id, role]]), isGitRepo: false });
      const m = createInitialFlowState({ flowId: "flow-p01", mandateId: "m1", cwd, spec, validation: val, nowIso: "2026-12-07T00:00:00Z" });
      m.status = "waiting_input";
      const nodeId = m.nodeOrder[0]!;
      m.nodes[nodeId]!.status = "waiting_input";
      m.nodes[nodeId]!.questionsForUser = ["Pick A or B?"];
      m.nodes[nodeId]!.escalationTarget = "coordinator";
      const ws: any = {
        cwd,
        room: { getSnapshot: () => ({ status: "waiting_input", stages: [], graphSnapshot: buildFlowGraphSnapshot(m) }), getPersistedMachineState: () => m },
        store: { isClosed: () => true },
      };
      const report = formatFlowEventReport({
        targetWs: ws, originWs: ws, ctx: {}, flowId: "flow-p01",
        mandate: { id: "m1", rev: 1, goal: "Review spec", constraints: [], acceptance: [], status: "active", createdAt: "", updatedAt: "" },
        roleChain: ["reviewer"],
        result: { status: "waiting_input", cwd, steps: [], finalEnvelope: null },
      }, undefined, "wq:key-1");
      expect(report).toContain('enhance_flow_control(action="resume", flowId="flow-p01", questionKey="wq:key-1"');
      expect(report).not.toMatch(/enhance_flow_control\([^)\n]*\bcwd=/);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  test("P0-2: projectWaitingContext keeps active waiting receipt expanded after trailing user reply", () => {
    const cwd = makeTmp("p85-p02-");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const sid = "sess-main", flowId = "flow-p02", settlementKey = "sk-1";
      const mandate = store.upsertMandate({ flowId, goal: "Pick layout" });
      store.saveFlowCheckpoint({
        flowId, mandateId: mandate.id, goal: mandate.goal, roleChain: ["reviewer"], status: "waiting_input",
        currentIndex: 0, repairRound: 0, maxRepairRounds: 1, lastHandoffId: null, originSessionId: sid,
        snapshotJson: JSON.stringify({ status: "waiting_input" }), updatedAt: new Date().toISOString(),
      }, {
        settlementOutbox: {
          settlementKey, reportText: "[Flow Event · waiting_input] Which column layout?",
          recipientSessionIds: [sid], waitingQuestionKey: "wq:p02",
        },
      });
      const ws: any = { cwd, store };
      const eventId = settlementEventId(ws, sid, flowId, settlementKey);
      const messages = [
        { role: "custom", customType: "omp-enhance-flow-event", content: waitingReceiptText(eventId), details: { eventIds: [eventId] } },
        { role: "assistant", content: "Reviewer asks: Which column layout?" },
        { role: "user", content: "Use split-column layout" },
      ];
      const expanded = projectWaitingContext(messages, () => [ws], () => sid);
      expect(expanded?.messages[0]?.content).toContain("Which column layout?");
      // Once cancelled, the same receipt projects to compact history rather than stale waiting instructions.
      expect(store.cancelFlowCheckpoint(flowId).cancelled).toBe(true);
      const afterCancel = projectWaitingContext(messages, () => [ws], () => sid);
      expect(afterCancel?.messages[0]?.content).toContain("[Flow history]");
      expect(afterCancel?.messages[0]?.content).not.toContain("Which column layout?");
    } finally { store.close(); rmSync(cwd, { recursive: true, force: true }); }
  });

  test("P0-3: main-session F5 ignores cancelled Flows and never resurrects old failed Flow behind newer completed Flow", () => {
    const cwd = makeTmp("p85-p03-");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const m1 = store.upsertMandate({ flowId: "flow-old-fail", goal: "Old failed task" });
      store.saveFlowCheckpoint({
        flowId: "flow-old-fail", mandateId: m1.id, goal: m1.goal, roleChain: ["worker"], status: "failed",
        currentIndex: 0, repairRound: 0, maxRepairRounds: 1, lastHandoffId: null,
        snapshotJson: JSON.stringify({ status: "failed" }), updatedAt: "2026-12-07T01:00:00Z",
      });
      const m2 = store.upsertMandate({ flowId: "flow-new-done", goal: "Newer completed task" });
      store.saveFlowCheckpoint({
        flowId: "flow-new-done", mandateId: m2.id, goal: m2.goal, roleChain: ["worker"], status: "completed",
        currentIndex: 1, repairRound: 0, maxRepairRounds: 1, lastHandoffId: null,
        snapshotJson: JSON.stringify({ status: "completed" }), updatedAt: "2026-12-07T02:00:00Z",
      });
      let keyHandler: ((k: any) => boolean) | undefined;
      const notices: string[] = [];
      const ctx: any = {
        cwd, isIdle: () => true,
        ui: {
          notify: (msg: string) => notices.push(msg),
          composer: { addKeyHandler: (fn: (k: any) => boolean) => { keyHandler = fn; return () => {}; } },
        },
      };
      const ws: any = { cwd, store, room: { hasActiveLeaseOwnership: () => false, getSnapshot: () => ({ status: "completed" }) } };
      const hub: any = { getWorkspace: () => ws };
      attachHostRetryShortcut(hub, ctx);
      // Latest Flow is completed -> F5 must NOT hijack or resurrect flow-old-fail.
      expect(keyHandler!({ id: "f5", kind: "press" })).toBe(false);
      // Now latest Flow is cancelled -> F5 must NOT resurrect it either.
      const m3 = store.upsertMandate({ flowId: "flow-cancelled", goal: "Cancelled task" });
      store.saveFlowCheckpoint({
        flowId: "flow-cancelled", mandateId: m3.id, goal: m3.goal, roleChain: ["worker"], status: "cancelled",
        currentIndex: 0, repairRound: 0, maxRepairRounds: 1, lastHandoffId: null,
        snapshotJson: JSON.stringify({ status: "cancelled" }), updatedAt: "2026-12-07T03:00:00Z",
      });
      expect(keyHandler!({ id: "f5", kind: "press" })).toBe(false);
      expect(notices).toEqual([]);
    } finally { store.close(); rmSync(cwd, { recursive: true, force: true }); }
  });

  test("P0-4 & P0-5: unbounded writable role blocks workspace escapes & .omp config writes; stage hygiene blocks symlink escape reads", () => {
    const root = makeTmp("p85-p04-");
    const cwd = path.join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const outsideSecret = path.join(root, "secret.txt");
    writeFileSync(outsideSecret, "top-secret\n", "utf8");
    symlinkSync(outsideSecret, path.join(cwd, "innocent-link.txt"));
    try {
      const worker = makeRole("worker", {});
      expect(checkToolCallAllowed(cwd, worker, { toolName: "write", input: { path: "../escape.txt", content: "x" } }, undefined, "stage").block).toBe(true);
      expect(checkToolCallAllowed(cwd, worker, { toolName: "write", input: { path: ".omp/plugin-overrides.json", content: "{}" } }, undefined, "stage").block).toBe(true);
      expect(checkToolCallAllowed(cwd, worker, { toolName: "write", input: { path: ".omp/roles/evil.yaml", content: "id: evil" } }, undefined, "stage").block).toBe(true);
      expect(checkToolCallAllowed(cwd, worker, { toolName: "write", input: { path: ".omp/**", content: "x" } }, undefined, "stage").block).toBe(true);
      expect(checkToolCallAllowed(cwd, worker, { toolName: "write", input: { path: "src/ok.ts", content: "export {};" } }, undefined, "stage").block).toBe(false);
      // P0-5: symlink inside cwd pointing to external file must be blocked by stage hygiene guard.
      const readRes = checkStageHygieneGuard(cwd, "read", { path: "innocent-link.txt" });
      expect(readRes.block).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("P0-6: read-only path grant freezes tools (blocks bash/eval/python), allows tool_elevation, and skips rollback on grantedPaths", () => {
    const cwd = makeTmp("p85-p06-");
    try {
      const ro = makeRole("reviewer", { writable: [], protected: ["docs/**"] });
      const granted = applyAuthorizationGrants(ro, [{
        nodeId: "n1", roleId: "reviewer", category: "protected_path", toolName: "edit", paths: ["docs/approved.md"], grantedAt: "2026-12-07T00:00:00Z",
      }]);
      expect(isRoleReadOnly(granted)).toBe(false);
      expect(isHostToolPermitted(granted, "edit", "stage", false, false)).toBe(true);
      expect(isHostToolPermitted(granted, "bash", "stage", false, false)).toBe(false);
      expect(isHostToolPermitted(granted, "eval", "stage", false, false)).toBe(false);
      expect(isHostToolPermitted(granted, "python", "stage", false, false)).toBe(false);
      expect(checkToolCallAllowed(cwd, granted, { toolName: "edit", input: { path: "docs/approved.md" } }, undefined, "stage").block).toBe(false);
      expect(checkToolCallAllowed(cwd, granted, { toolName: "edit", input: { path: "docs/other.md" } }, undefined, "stage").block).toBe(true);

      // Rollback respects grantedPaths while still restoring unapproved protected edits.
      mkdirSync(path.join(cwd, "docs"), { recursive: true });
      writeFileSync(path.join(cwd, "docs/approved.md"), "v1\n", "utf8");
      writeFileSync(path.join(cwd, "docs/forbidden.md"), "orig\n", "utf8");
      const before = snapshotWorkspace(cwd);
      const backup = snapshotProtectedFiles(cwd, before, ["docs/**"]);
      writeFileSync(path.join(cwd, "docs/approved.md"), "v2-approved\n", "utf8");
      writeFileSync(path.join(cwd, "docs/forbidden.md"), "tampered\n", "utf8");
      const after = snapshotWorkspace(cwd);
      expect(findProtectedViolations(cwd, before, ["docs/**"], after, ["docs/approved.md"])).toEqual(["docs/forbidden.md"]);
      const restored = restoreProtectedFiles(cwd, before, after, ["docs/**"], backup, undefined, ["docs/approved.md"]);
      expect(restored).toEqual(["docs/forbidden.md"]);
      expect(readFileSync(path.join(cwd, "docs/approved.md"), "utf8")).toBe("v2-approved\n");
      expect(readFileSync(path.join(cwd, "docs/forbidden.md"), "utf8")).toBe("orig\n");
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  test("P0-7: temporaryGrants are consumed on NODE_SUCCEEDED and MANDATE_REVISED while retaining audit history", () => {
    const cwd = makeTmp("p85-p07-");
    try {
      const worker = makeRole("worker", { writable: ["src/**"], protected: ["README.md"] });
      const spec = compileLinearChain([worker], "Goal v1");
      const val = validateFlowGraph({ spec, roles: new Map([[worker.id, worker]]), isGitRepo: false });
      const s0 = createInitialFlowState({ flowId: "f-p07", mandateId: "m1", cwd, spec, validation: val, nowIso: "2026-12-07T00:00:00Z" });
      const nodeId = s0.nodeOrder[0]!;
      const s1 = transitionFlow(s0, { type: "FLOW_START" }, "2026-12-07T00:00:01Z").state;
      s1.temporaryGrants = [{ nodeId, roleId: "worker", category: "protected_path", toolName: "edit", paths: ["README.md"], grantedAt: "2026-12-07T00:00:02Z" }];
      expect(applyNodeTemporaryGrants(worker, s1, nodeId).permissions.grantedPaths).toEqual(["README.md"]);
      const ho: any = { id: "h1", mandateId: "m1", mandateRev: 1, fromRole: "worker", toTarget: "user", verdict: "ready", summary: "ok", artifacts: [], verifiedFacts: [], openRisks: [], createdAt: "2026-12-07T00:00:03Z" };
      const s2 = transitionFlow(s1, { type: "NODE_SUCCEEDED", nodeId, handoff: ho }, "2026-12-07T00:00:03Z").state;
      expect(s2.temporaryGrants).toHaveLength(1);
      expect(s2.temporaryGrants![0]!.consumedAt).toBe("2026-12-07T00:00:03Z");
      expect(applyNodeTemporaryGrants(worker, s2, nodeId).permissions.grantedPaths).toBeUndefined();

      // Also consumed across MANDATE_REVISED
      s1.temporaryGrants = [{ nodeId, roleId: "worker", category: "protected_path", toolName: "edit", paths: ["README.md"], grantedAt: "2026-12-07T00:00:02Z" }];
      const s3 = transitionFlow(s1, { type: "MANDATE_REVISED", mandateRev: 2, goal: "Goal v2", targetNodeIds: [nodeId], feedback: "revised", fromNodeId: nodeId }, "2026-12-07T00:00:04Z").state;
      expect(s3.temporaryGrants![0]!.consumedAt).toBe("2026-12-07T00:00:04Z");
      expect(applyNodeTemporaryGrants(worker, s3, nodeId).permissions.grantedPaths).toBeUndefined();
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  test("P0-8: resolveForwardedHostTools blocks mutating hostCtx.invokeTool wrappers inside isolated worktrees", async () => {
    const pi: any = {
      pi: { BUILTIN_TOOLS: { read: {} } },
      getAllTools: () => [
        { name: "ext_mutate", sourceInfo: { source: "extension" }, description: "writes files in host cwd" },
        { name: "ext_lookup", sourceInfo: { source: "extension" }, readOnlyHint: true, description: "read-only lookup" },
      ],
    };
    const hostCtx = { cwd: "/repo/main", invokeTool: async () => ({ content: [] }) };
    const isolated = await resolveForwardedHostTools({
      pi, hostCtx, execCwd: "/repo/.worktrees/wt-1", allowedTools: ["ext_mutate", "ext_lookup"], providedNames: new Set(),
    });
    expect(isolated.tools.map((t) => t.name)).toEqual(["ext_lookup"]);
    expect(isolated.unavailableExpected).toEqual(["ext_mutate"]);

    const inherited = await resolveForwardedHostTools({
      pi, hostCtx, execCwd: "/repo/main", allowedTools: ["ext_mutate", "ext_lookup"], providedNames: new Set(),
    });
    expect(inherited.tools.map((t) => t.name).sort()).toEqual(["ext_lookup", "ext_mutate"]);
    expect(inherited.unavailableExpected).toEqual([]);
  });

  test("P0-9 & P0-10: independent revision quota, standalone work_package invalidation & per-round fanout quota", () => {
    const cwd = makeTmp("p85-p09-");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const worker = makeRole("worker", {});
      const spec = compileLinearChain([worker], "Goal v1", { maxRepairRounds: 1 });
      const val = validateFlowGraph({ spec, roles: new Map([[worker.id, worker]]), isGitRepo: false });
      const state = createInitialFlowState({ flowId: "f-p09", mandateId: "m1", cwd, spec, validation: val, nowIso: "2026-12-07T00:00:00Z" });
      const m1 = store.upsertMandate({ id: "m1", flowId: "f-p09", goal: "Goal v1" });
      store.reviseMandate({ mandateId: m1.id, goal: "Goal v2" });
      state.repairRound = 1; // repairRound already at maxRepairRounds=1, yet user revision is independent!
      const ev = buildStaleMandateNodeEvent({
        state, nodeId: state.nodeOrder[0]!, readOnly: false, store, mandateId: m1.id,
        env: { id: "h1", mandateId: m1.id, mandateRev: 1, parentHandoffId: null, fromRole: "worker", toTarget: "user", verdict: "ready", summary: "s", artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: "" },
      });
      expect(ev?.type).toBe("MANDATE_REVISED");

      // P0-10: standalone work_package retired on parent invalidation + requesterRound isolates quota across rounds.
      const wpState: FlowMachineState = {
        ...state,
        nodes: {
          ...state.nodes,
          "wp-1": { ...state.nodes[state.nodeOrder[0]!]!, nodeId: "wp-1", status: "running", activeStageId: "st-wp1" },
        },
        workPackages: {
          "wp-1": {
            id: "wp-1", requesterNodeId: state.nodeOrder[0]!, targetRoleId: "reviewer", requesterRound: 0,
            brief: "check", nodeIds: ["wp-1"], terminalNodeIds: ["wp-1"],
            initialHandoff: { id: "ih1", mandateId: "m1", mandateRev: 1, parentHandoffId: null, fromRole: "worker", toTarget: "reviewer", verdict: "ready", summary: "s", artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: "" },
            status: "active", createdAt: "2026-12-07T00:00:00Z",
          },
        },
      };
      // Round 0 sees 1 slot used; round 1 starts fresh at 0 used!
      expect(checkStageSubagentQuota({ state: wpState, requesterNodeId: state.nodeOrder[0]!, additionalTasks: 3, maxFanout: 3, currentRev: 1, currentRound: 0 }).ok).toBe(false);
      expect(checkStageSubagentQuota({ state: wpState, requesterNodeId: state.nodeOrder[0]!, additionalTasks: 3, maxFanout: 3, currentRev: 1, currentRound: 1 }).ok).toBe(true);
      const cmds: any[] = [];
      invalidateNodeDeliveries(wpState, new Set([state.nodeOrder[0]!]), cmds);
      expect(wpState.workPackages!["wp-1"]!.status).toBe("cancelled");
      expect(wpState.nodes["wp-1"]!.status).toBe("skipped");
      expect(cmds.some((c) => c.type === "ABORT_NODE" && c.nodeId === "wp-1")).toBe(true);
    } finally { store.close(); rmSync(cwd, { recursive: true, force: true }); }
  });

  test("P0-11: cancelFlowCheckpoint syncs dead machine_state_json and reviseMandate fails closed on corrupt snapshot_json", () => {
    const cwd = makeTmp("p85-p11-");
    const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");
    const store = new EnhanceStore(dbPath);
    try {
      const m = store.upsertMandate({ flowId: "flow-p11", goal: "Initial goal" });
      const worker = makeRole("worker", {});
      const spec = compileLinearChain([worker], m.goal);
      const val = validateFlowGraph({ spec, roles: new Map([[worker.id, worker]]), isGitRepo: false });
      const machine = transitionFlow(
        createInitialFlowState({ flowId: "flow-p11", mandateId: m.id, cwd, spec, validation: val, nowIso: "2026-12-07T00:00:00Z" }),
        { type: "FLOW_START" }, "2026-12-07T00:00:01Z",
      ).state;
      store.saveFlowCheckpoint({
        flowId: "flow-p11", mandateId: m.id, goal: m.goal, roleChain: ["worker"], status: "running",
        ownerPid: 999_999_999, currentIndex: 0, repairRound: 0, maxRepairRounds: 1, lastHandoffId: null,
        snapshotJson: JSON.stringify({ status: "running", graphSnapshot: { nodes: [{ nodeId: machine.nodeOrder[0], status: "running" }] } }),
        machineStateJson: JSON.stringify(machine), updatedAt: new Date().toISOString(),
      });
      const cancelled = store.cancelFlowCheckpoint("flow-p11");
      expect(cancelled.cancelled).toBe(true);
      const nextMachine = JSON.parse(cancelled.checkpoint!.machineStateJson!);
      expect(nextMachine.status).toBe("cancelled");
      expect(nextMachine.nodes[machine.nodeOrder[0]!].status).toBe("cancelled");
      const nextSnap = JSON.parse(cancelled.checkpoint!.snapshotJson);
      expect(nextSnap.graphSnapshot.nodes[0].status).toBe("cancelled");

      // Corrupt snapshot_json must throw fail-closed during reviseMandate instead of silently clobbering to { goal }.
      const rawDb = new Database(dbPath);
      rawDb.query("UPDATE flow_runs SET snapshot_json = '{corrupt' WHERE flow_id = 'flow-p11'").run();
      rawDb.close();
      expect(() => store.reviseMandate({ mandateId: m.id, goal: "Updated goal" })).toThrow(/Corrupt flow snapshot_json/);
    } finally { store.close(); rmSync(cwd, { recursive: true, force: true }); }
  });

  test("P0-12: warm session rebind fails closed on error; projectFlowVerification short-circuits while running", async () => {
    clearDiagnosticsForTest();
    let disposed = false;
    const fakeHandle: any = {
      session: { setActiveTools: async () => { throw new Error("tool rebind exploded"); } },
      modelLabel: "old-model", visionCapable: false, escalatedToBrain: false,
    };
    const res = await rebindWarmSession({
      warmHandle: fakeHandle, allowedTools: ["read"], model: null, shouldHotSwitch: false,
      fallbackLabel: "default", isBrainEscalation: false, cwd: "/tmp/proj", disposeWarm: async () => { disposed = true; },
    });
    expect(res.ok).toBe(false);
    expect(disposed).toBe(true);
    expect(getRecentDiagnostics({ cwd: "/tmp/proj" }).some((d) => d.scope === "session:warm_rebind")).toBe(true);

    // Running status short-circuits verification projection without touching non-existent cwd/checks.
    const proj = projectFlowVerification({
      status: "running", envelopes: [], cwd: "/nonexistent/path/should/not/be/hashed",
      inheritedChecks: [{ id: "chk-1", status: "pending", artifactPath: "missing.bin", artifactSha256: "deadbeef" }],
    });
    expect(proj.pending).toEqual([]);
    expect(proj.ledger.openChecks).toEqual([]);
  });

  test("/flow detail, preview, activity, and technical views wrap full long text without premature ellipses", () => {
    const longGoal = "重构完整权限内核并验证多阶段交付链路：第一段确认所有只读角色的临时授权不会意外放开终端执行，第二段确保大文件与长路径在全屏任务台中完整折行显示而绝不被省略号截断，第三段核对端到端烟测全部通过。";
    const longQuestion = "请在以下两个发布策略之间拍板：选项一是先开启单项目严格隔离模式并保留历史归档分页只读查看，选项二是在迁移窗口同时支持自动导入旧任务快照并在摘要页展示完整审计依据？";
    const longSummary = "已完成全部 12 项核心缺陷修复，覆盖权限逃逸拦截、符号链接真实路径校验、隔离工作树扩展工具过滤、临时授权单次核销、以及全屏任务台长文本无省略号折行渲染，所有自动化回归与真实 OMP RPC 烟测均已通过。";
    const longPath = "packages/sub-module-alpha/src/internal/very/deeply/nested/directory/structure/verification-evidence-report-2026-12-08.json";
    const snap: FlowRoomSnapshot = {
      flowId: "flow-ui-1", mandateId: "m-ui", goal: longGoal, roleChain: ["worker"], status: "waiting_input",
      currentIndex: 0, repairRound: 0, activeStageId: "st-1",
      startedAt: "2026-12-08T01:00:00Z", updatedAt: "2026-12-08T01:05:00Z", endedAt: null,
      entries: [{ id: "e1", side: "left", speaker: "worker", text: longSummary, timestamp: "2026-12-08T01:04:00Z" }],
      stages: [{
        stageId: "st-1", nodeId: "worker", roleId: "worker", roleName: "执行专员", modelLabel: "primary",
        round: 0, status: "needs_input", startedAt: "2026-12-08T01:00:00Z", endedAt: "2026-12-08T01:04:00Z",
        activeTool: null, assistantText: "", notes: [], calls: [{ toolCallId: "c1", toolName: "bash", command: `bun test ${longPath}`, summary: longSummary, isError: false, touchedPaths: [longPath], timestamp: "2026-12-08T01:03:00Z" }],
        envelope: {
          id: "h-ui", mandateId: "m-ui", mandateRev: 1, parentHandoffId: null, fromRole: "worker", toTarget: "user", verdict: "needs_input",
          summary: longSummary, questionsForUser: [longQuestion],
          artifacts: [{ path: longPath, role: "report", sha256: "abcdef1234567890", byteSize: 42 }],
          verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: "2026-12-08T01:04:00Z",
        },
        transcriptPath: `/tmp/long-workspace/${longPath}.jsonl`,
      }],
      graphSnapshot: {
        preset: "linear", waves: [["worker"]], mergedRef: null,
        nodes: [{
          nodeId: "worker", title: "worker", kind: "role", role: "worker", dependsOn: [], status: "waiting_input",
          waveIndex: 0, workspace: "inherit", worktreePath: null, sessionResidency: "warm", attempt: 1, repairRound: 0,
          activeStageId: "st-1", currentModel: "primary", triedModels: ["primary"], questionsForUser: [longQuestion],
          writableScope: [longPath, "src/**"],
        }],
      },
    };
    const taskItem: FlowTaskEntry = { key: "t1", kind: "task", cwd: "/tmp/proj", projectLabel: "proj", isCurrentProject: true, snap, pendingItems: [] };
    const specItem: FlowTaskEntry = { key: "s1", kind: "specialist", cwd: "/tmp/proj", projectLabel: "proj", isCurrentProject: true, snap, stage: snap.stages[0], node: snap.graphSnapshot!.nodes[0], pendingItems: [] };

    const previewText = stripAnsi(buildTaskPreviewLines(taskItem, 48, { inDetail: false }).join(""));
    expect(previewText).toContain("第三段核对端到端烟测全部通过。");
    expect(previewText).toContain("展示完整审计依据？");
    expect(previewText).toContain("verification-evidence-report-2026-12-08.json");
    expect(previewText).not.toContain("…");

    const detailText = stripAnsi(buildTaskPreviewLines(specItem, 48, { inDetail: true }).join(""));
    expect(detailText).toContain("所有自动化回归与真实 OMP RPC 烟测均已通过。");
    expect(detailText).toContain("verification-evidence-report-2026-12-08.json");
    expect(detailText).not.toContain("…");

    const pen = createUiPen(undefined);
    const actItem: FlowActivityItem = {
      id: "act-1", taskKey: "t1", flowId: "flow-ui-1", cwd: "/tmp/proj", projectLabel: "proj", taskGoal: longGoal,
      snap, stage: snap.stages[0], call: snap.stages[0]!.calls[0],
      timestamp: "2026-12-08T01:03:00Z", tsMs: Date.parse("2026-12-08T01:03:00Z"), clock: "01:03:00", speaker: "执行专员",
      glyph: "✓", tone: "success", summary: longSummary, isLive: false,
    };
    const actDetail = stripAnsi(renderActivityDetailLines(actItem, 48, pen).join(""));
    expect(actDetail).toContain("第三段核对端到端烟测全部通过。");
    expect(actDetail).toContain("verification-evidence-report-2026-12-08.json");
    expect(actDetail).toContain("所有自动化回归与真实 OMP RPC 烟测均已通过。");
    expect(actDetail).not.toContain("…");

    const techText = stripAnsi(buildTechnicalDetailsLines(specItem, 48).join(""));
    expect(techText).toContain("verification-evidence-report-2026-12-08.json");
    expect(techText).not.toContain("…");

    const graphText = stripAnsi(renderGraphNodeInspectorSection(snap.graphSnapshot!, 48).join(""));
    expect(graphText).toContain("verification-evidence-report-2026-12-08.json");
    expect(graphText).not.toContain("…");
  });
});

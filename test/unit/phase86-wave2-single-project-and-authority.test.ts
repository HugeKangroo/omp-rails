import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ACTIVE_FLOW_STATUSES, DIRECT_RESUME_STATUSES, isActiveFlowStatus, isDirectResumableStatus, isPreviewResumableStatus,
} from "../../src/core/flow-recovery.ts";
import { validateScopePattern } from "../../src/core/scope.ts";
import { DEFAULT_ENHANCE_SETTINGS, listHostModels, resolveModelSpec } from "../../src/core/settings.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { readRegisteredTranscript } from "../../src/core/transcript-storage.ts";
import type { RoleSpec } from "../../src/core/types.ts";
import { applyPhasePermissions } from "../../src/core/scope.ts";
import { renderConditioningBlock } from "../../src/roles/conditioning.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import { cancelStoredFlowCheckpoint } from "../../src/omp/flow-control.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { collectNonTerminalFlowCandidates } from "../../src/omp/hub-helpers.ts";
import { buildStageCompanionTools, registerEnhanceTools } from "../../src/omp/tools.ts";
import { buildTaskPreviewLines } from "../../src/ui/flow-preview.ts";
import type { FlowTaskEntry } from "../../src/ui/flow-graph-view.ts";
import { stripAnsi } from "../../src/ui/kit.ts";

const makeTmp = (prefix: string) => mkdtempSync(path.join(tmpdir(), prefix));

const makeRole = (id: string, permissions: RoleSpec["permissions"] = {}, exit?: Partial<RoleSpec["exit"]>): RoleSpec => ({
  id, name: id, description: id, stance: id, method: [], permissions,
  exit: { requireToolEvidence: true, criteria: [], ...exit },
  source: "builtin", filePath: `${id}.yaml`, contentSha256: "sha",
});

describe("Phase 86 — Wave 2 Single-Project Convergence, Unified Status Truth & Authority Hardening", () => {
  test("W2-1: unified Flow status truth table and collectNonTerminalFlowCandidates avoids false ambiguity from historical failed Flows", () => {
    expect([...ACTIVE_FLOW_STATUSES].sort()).toEqual(["interrupted", "running", "waiting_input"]);
    expect([...DIRECT_RESUME_STATUSES].sort()).toEqual(["blocked", "failed", "interrupted"]);
    expect(isActiveFlowStatus("running")).toBe(true);
    expect(isActiveFlowStatus("failed")).toBe(false);
    expect(isDirectResumableStatus("blocked")).toBe(true);
    expect(isDirectResumableStatus("cancelled")).toBe(false);
    expect(isDirectResumableStatus("waiting_input")).toBe(false);
    expect(isPreviewResumableStatus("blocked")).toBe(true);
    expect(isPreviewResumableStatus("waiting_input")).toBe(true);
    expect(isPreviewResumableStatus("cancelled")).toBe(false);

    const cwd = makeTmp("p86-w21-");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mOld = store.upsertMandate({ flowId: "flow-old-fail", goal: "Old failure" });
      store.saveFlowCheckpoint({
        flowId: "flow-old-fail", mandateId: mOld.id, goal: mOld.goal, roleChain: ["worker"], status: "failed",
        currentIndex: 0, repairRound: 0, maxRepairRounds: 1, lastHandoffId: null,
        snapshotJson: JSON.stringify({ status: "failed" }), updatedAt: "2026-12-08T01:00:00Z",
      });
      const ws: any = {
        cwd, store,
        room: { getSnapshot: () => ({ flowId: null, status: "idle" }), hasActiveLeaseOwnership: () => false, syncFromCheckpoint: () => {} },
      };
      // When no active Flow exists, failed fallback is still discoverable.
      expect(collectNonTerminalFlowCandidates([ws]).map((c) => c.flowId)).toEqual(["flow-old-fail"]);

      // Once an active Flow exists, historical failed Flows must NOT cause false ambiguity!
      const mLive = store.upsertMandate({ flowId: "flow-live", goal: "Live task" });
      store.saveFlowCheckpoint({
        flowId: "flow-live", mandateId: mLive.id, goal: mLive.goal, roleChain: ["worker"], status: "waiting_input",
        currentIndex: 0, repairRound: 0, maxRepairRounds: 1, lastHandoffId: null,
        snapshotJson: JSON.stringify({ status: "waiting_input" }), updatedAt: "2026-12-08T02:00:00Z",
      });
      expect(collectNonTerminalFlowCandidates([ws]).map((c) => c.flowId)).toEqual(["flow-live"]);

      // /flow preview treats blocked as resumable cleanly.
      const blockedItem: FlowTaskEntry = {
        key: "b1", kind: "task", cwd, projectLabel: "proj", isCurrentProject: true, pendingItems: [],
        snap: {
          flowId: "flow-blk", mandateId: "m-blk", goal: "Blocked task", roleChain: ["worker"], status: "blocked",
          currentIndex: 0, repairRound: 0, activeStageId: null, startedAt: "2026-12-08T01:00:00Z",
          updatedAt: "2026-12-08T01:01:00Z", endedAt: "2026-12-08T01:01:00Z", entries: [], stages: [],
        },
      };
      const lines = stripAnsi(buildTaskPreviewLines(blockedItem, 60, { inDetail: false }).join("\n"));
      expect(lines).toContain("Blocked task");
    } finally { store.close(); rmSync(cwd, { recursive: true, force: true }); }
  });

  test("W2-2: single-project Hub isolates active workloads, status bar, active widget targets, and enhance_job list; unified cancel path", async () => {
    const cwdA = makeTmp("p86-projA-"), cwdB = makeTmp("p86-projB-");
    const globalDir = makeTmp("p86-global-");
    const lockPath = path.join(globalDir, "lock.json");
    writeFileSync(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "off" } } }), "utf8");
    const tools = new Map<string, any>();
    const pi: any = {
      cwd: cwdA,
      registerTool: (t: any) => tools.set(t.name, t),
      sendMessage: () => {},
      pi: { Type: null },
    };
    const hub = createWorkspaceHub(pi, { globalRolesDir: globalDir, pluginLockPath: lockPath });
    registerEnhanceTools(pi, hub);
    try {
      const ctxA = { cwd: cwdA, hasUI: false, sessionManager: { getSessionId: () => "sess-A" } };
      const ctxB = { cwd: cwdB, hasUI: false, sessionManager: { getSessionId: () => "sess-B" } };
      const wsA = hub.getWorkspace(ctxA);
      const wsB = hub.getWorkspace(ctxB);

      const mA = wsA.store.upsertMandate({ flowId: "flow-A", goal: "Project A work" });
      wsA.store.saveFlowCheckpoint({
        flowId: "flow-A", mandateId: mA.id, goal: mA.goal, roleChain: ["worker"], status: "waiting_input",
        currentIndex: 0, repairRound: 0, maxRepairRounds: 1, lastHandoffId: null,
        snapshotJson: JSON.stringify({ status: "waiting_input", goal: mA.goal }), updatedAt: "2026-12-08T01:00:00Z",
      });
      const mB = wsB.store.upsertMandate({ flowId: "flow-B", goal: "Project B work" });
      wsB.store.saveFlowCheckpoint({
        flowId: "flow-B", mandateId: mB.id, goal: mB.goal, roleChain: ["worker"], status: "waiting_input",
        currentIndex: 0, repairRound: 0, maxRepairRounds: 1, lastHandoffId: null,
        snapshotJson: JSON.stringify({ status: "waiting_input", goal: mB.goal }), updatedAt: "2026-12-08T01:00:00Z",
      });
      wsB.store.saveJob({
        jobId: "job-B", mandateId: mB.id, hypothesisId: null, cwd: cwdB, command: "sleep 1", status: "running",
        pid: 999_999, pgid: 999_999, logPath: path.join(cwdB, "job.log"), exitFilePath: path.join(cwdB, "job.exit"),
        exitCode: null, startedAt: "2026-12-08T01:00:00Z", endedAt: null,
      });

      // Workloads for wsA MUST NOT leak Project B flows or jobs!
      const wlA = hub.collectActiveWorkloads(wsA).join("\n");
      expect(wlA).toContain("flow-A");
      expect(wlA).not.toContain("flow-B");
      expect(wlA).not.toContain("job-B");

      // enhance_job(list) in cwdA MUST NOT leak Project B jobs!
      const jobListRes = JSON.parse((await tools.get("enhance_job")!.execute("j1", { action: "list" }, null, null, ctxA)).content[0].text);
      expect(jobListRes.jobs.some((j: any) => j.jobId === "job-B")).toBe(false);

      // Unified cancelStoredFlowCheckpoint cancels waiting checkpoint + resolves pending inputs.
      wsA.store.recordPendingFlowInput({ inputId: "in-1", flowId: "flow-A", sessionId: "sess-A", text: "stop", classification: "pending" });
      const cancelRes = cancelStoredFlowCheckpoint(wsA, "flow-A", undefined, { resolveAllPendingInputs: true });
      expect(cancelRes.cancelled).toBe(true);
      expect(wsA.store.listOpenPendingFlowInputs("flow-A")).toEqual([]);
    } finally {
      hub.disposeAll();
      rmSync(cwdA, { recursive: true, force: true });
      rmSync(cwdB, { recursive: true, force: true });
      rmSync(globalDir, { recursive: true, force: true });
    }
  });

  test("W2-3: listHostModels & resolveModelSpec discover models from real OMP ctx.modelRegistry", () => {
    const hostCtx = {
      model: { provider: "openai", id: "default-m" },
      modelRegistry: {
        getAvailable: () => [
          { provider: "anthropic", id: "claude-sonnet-4", input: ["text", "image"] },
          { provider: "zhipu", id: "glm-5.3", input: ["text"] },
        ],
      },
    };
    const models = listHostModels(hostCtx);
    expect(models.map((m) => `${m.provider}/${m.id}`)).toEqual(["anthropic/claude-sonnet-4", "zhipu/glm-5.3"]);
    expect((resolveModelSpec("zhipu/glm-5.3", hostCtx) as any)?.id).toBe("glm-5.3");
    expect((resolveModelSpec("@vision", hostCtx) as any)?.id).toBe("claude-sonnet-4");
  });

  test("W2-4: blind reviewer stage schema hides read_transcript; coordinator conditioning preserves prohibitions and async worker guidance", () => {
    const cwd = makeTmp("p86-w24-");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const m = store.upsertMandate({ goal: "Audit" });
      const blindReviewer = makeRole("reviewer", { writable: [], transcriptScope: "none" });
      const normalWorker = makeRole("worker", {});
      const blindTools = buildStageCompanionTools({}, { cwd, store, role: blindReviewer, mandate: m, toTarget: "user" } as any, DEFAULT_ENHANCE_SETTINGS);
      const normalTools = buildStageCompanionTools({}, { cwd, store, role: normalWorker, mandate: m, toTarget: "user" } as any, DEFAULT_ENHANCE_SETTINGS);
      const blindMandate = blindTools.find((t) => t.name === "enhance_mandate");
      const normalMandate = normalTools.find((t) => t.name === "enhance_mandate");
      expect(blindMandate.parameters.properties.action.enum).not.toContain("read_transcript");
      expect(blindMandate.parameters.properties.stageId).toBeUndefined();
      expect(normalMandate.parameters.properties.action.enum).toContain("read_transcript");
      expect(normalMandate.parameters.properties.stageId).toBeDefined();

      // Coordinator conditioning must NOT corrupt its own prohibition "绝不直接调用 ... enhance_handoff".
      const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "missing") });
      const coord = roles.get("coordinator")!;
      const block = renderConditioningBlock({
        role: coord, mode: "foreground", availableRoles: [...roles.values()],
        availableTools: ["read", "grep", "enhance_mandate", "enhance_flow_start", "enhance_flow_status", "enhance_flow_steer", "enhance_flow_control", "enhance_job"],
      });
      expect(block).toContain("`enhance_handoff`");
      expect(block).not.toContain("[operation unavailable this turn]");
      expect(block).toContain("async by default in interactive chat");
      expect(roles.get("planner")!.description).not.toContain("跨项目");
    } finally { store.close(); rmSync(cwd, { recursive: true, force: true }); }
  });

  test("W2-5: validateScopePattern rejects malformed lock_protected globs and readRegisteredTranscript fails cleanly without transcript_files table", async () => {
    expect(validateScopePattern("src/{a,b")).toMatch(/unbalanced/i);
    expect(validateScopePattern("src/[abc")).toMatch(/unbalanced/i);
    expect(validateScopePattern("src/**")).toBeNull();
    const baseRole = makeRole("worker", {});
    const badPhase = applyPhasePermissions(baseRole, { id: "p1", lockProtected: ["eval/{broken"] });
    expect(badPhase.ok).toBe(false);

    // state.sqlite exists without transcript_files table -> clean domain error, not raw SQLiteError.
    const cwd = makeTmp("p86-w25-");
    mkdirSync(path.join(cwd, ".omp-enhance", "transcripts"), { recursive: true });
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    store.upsertMandate({ goal: "Initialize DB" });
    store.close();
    try {
      await expect(readRegisteredTranscript(cwd, "flow-x", "stage-1", async () => "ok"))
        .rejects.toThrow("Stage transcript is not registered for this Flow");
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
});

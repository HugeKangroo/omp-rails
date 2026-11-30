import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hashFileExactSync, snapshotWorkspace } from "../../src/core/fs.ts";
import { EnhanceStore, MandateRevisionConflictError } from "../../src/core/store.ts";
import type { FlowGraphSpec, ObservedToolCall, SupervisorPulse } from "../../src/core/types.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { backupProtectedMediaBaselines } from "../../src/flow/media-check.ts";
import { executeRoleFlow, executeRoleStep, type RoleSupervisorConfig } from "../../src/flow/orchestrator.ts";
import { FlowRoomManager } from "../../src/flow/state.ts";
import { enrichAuthoritativeFlowPayload, SessionDispatchGuard } from "../../src/omp/flow-delivery.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { buildStageCompanionTools, registerEnhanceTools } from "../../src/omp/tools.ts";
import type { ManagedWorkspace } from "../../src/omp/workspace.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const tempDirs: string[] = [];
const stores: EnhanceStore[] = [];

function makeTempDir(prefix = "omp-p29-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStore(cwd: string): EnhanceStore {
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
  stores.push(store);
  return store;
}

function writePpm(filePath: string, rgb: [number, number, number]): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const [r, g, b] = rgb;
  writeFileSync(filePath, `P3\n2 2\n255\n${`${r} ${g} ${b} `.repeat(4).trim()}\n`, "utf8");
}

afterEach(() => {
  while (stores.length > 0) { try { stores.pop()!.close(); } catch {} }
  while (tempDirs.length > 0) { try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch {} }
});

function createMockOmpHarness(
  cwd: string,
  opts: {
    model: { provider: string; id: string; input: string[] };
    visionModel?: { provider: string; id: string; input: string[] };
    onSessionPrompt: (ctx: {
      roleHint: string; promptText: string; session: any; tools: Map<string, any>;
      emit: (event: string, payload: any) => Promise<void>;
      emitStream: (ev?: any) => void;
      isAborted: () => boolean;
    }) => Promise<void>;
    onSessionAbort?: (roleHint: string) => void;
  },
) {
  const hostCtx = {
    cwd,
    model: opts.model,
    models: {
      list: () => [opts.model, ...(opts.visionModel ? [opts.visionModel] : [])],
      resolve: (spec: string) => (spec === "@vision" ? (opts.visionModel ?? opts.model) : opts.model),
    },
  };
  const pi = {
    getAllTools: () => ["read", "write", "edit", "grep", "bash"],
    pi: {
      createAgentSession: async (cfg: any) => {
        const handlers = new Map<string, Array<(ev: any) => any>>();
        const childPi = {
          on: (event: string, fn: (ev: any) => any) => {
            const list = handlers.get(event) ?? [];
            list.push(fn);
            handlers.set(event, list);
          },
        };
        for (const ext of cfg.preloadedPreparedExtensions ?? []) ext.factory(childPi);
        const tools = new Map<string, any>();
        for (const t of cfg.customTools ?? []) tools.set(t.name, t);
        const roleMatch = /## Active Role:\s*([a-zA-Z0-9_-]+)/.exec(cfg.customSystemPrompt ?? "");
        const roleHint = roleMatch?.[1] ?? "unknown";
        let aborted = false;
        const subscribers = new Set<(ev?: any) => void>();
        const emitStream = (ev?: any) => { for (const s of subscribers) s(ev); };
        const emit = async (event: string, payload: any) => {
          for (const fn of handlers.get(event) ?? []) await fn(payload);
          emitStream({ type: event });
        };
        const session: any = {
          messages: [] as any[],
          subscribe: (fn: (ev?: any) => void) => { subscribers.add(fn); return () => subscribers.delete(fn); },
          getLastAssistantText: () => "ok",
          getLastAssistantMessage: () => null,
          abort: async () => { aborted = true; opts.onSessionAbort?.(roleHint); },
          steer: async (msg: string) => { emitStream({ type: "message_update", message: { content: msg } }); },
          dispose: async () => {},
          prompt: async (promptText: string) => {
            await opts.onSessionPrompt({ roleHint, promptText, session, tools, emit, emitStream, isAborted: () => aborted });
          },
        };
        return { session };
      },
    },
  };
  return { pi, hostCtx };
}

describe("Phase 29 — Mandate Ownership, Visual SHA-256 Binding, Original Protection & Heartbeat Accuracy", () => {
  test("P1-1: sub-consultation vision setting a 5-item checklist stays consultation-local without self-preemption; real user revision still preempts", async () => {
    const cwd = makeTempDir();
    writePpm(path.join(cwd, "frames/cut_01.ppm"), [255, 0, 0]);
    const store = makeStore(cwd);
    const roles = discoverRoles({ cwd });
    const devRole = roles.get("dev")!;
    const mandate = store.upsertMandate({ goal: "第二个问题是，呃，整个视频的节奏和镜头衔接也不太自然。", acceptance: [] });
    const room = new FlowRoomManager(undefined, store, cwd);
    const flowId = room.beginFlow({ mandateId: mandate.id, goal: mandate.goal, roleChain: ["dev"] });

    let visionChecklistRes: any = null;
    const { pi, hostCtx } = createMockOmpHarness(cwd, {
      model: { provider: "openrouter", id: "deepseek-v4-text", input: ["text"] },
      visionModel: { provider: "openrouter", id: "gpt-vision", input: ["text", "image"] },
      async onSessionPrompt({ roleHint, tools, emit }) {
        const mTool = tools.get("enhance_mandate")!;
        const handoff = tools.get("enhance_handoff")!;
        if (roleHint === "dev") {
          const del = await handoff.execute("tc-del", {
            verdict: "ready", toTarget: "vision", delegateNow: true,
            summary: "Check frames/cut_01.ppm cut transitions", artifactPaths: ["frames/cut_01.ppm"],
          });
          expect(del.isError).not.toBe(true);
          writeFileSync(path.join(cwd, "diagnosis.md"), "# Cut Diagnosis\nCut 1 inspected.\n");
          await emit("tool_execution_start", { toolCallId: "tc-w", toolName: "write", input: { path: "diagnosis.md" } });
          await emit("tool_execution_end", { toolCallId: "tc-w", toolName: "write", input: { path: "diagnosis.md" }, isError: false });
          const fin = await handoff.execute("tc-fin", {
            verdict: "ready", summary: "Delivered diagnosis.md after vision consultation.",
            artifactPaths: ["diagnosis.md"], verifiedFacts: [{ claim: "wrote diagnosis", evidenceRef: "diagnosis.md" }],
          });
          expect(fin.isError).not.toBe(true);
        } else if (roleHint === "vision") {
          // Vision writes its own 5-item checklist via enhance_mandate(set)
          visionChecklistRes = await mTool.execute("tc-v-set", {
            action: "set",
            acceptance: ["check cut 1", "check cut 2", "check cut 3", "check cut 4", "check cut 5"],
          });
          await Bun.sleep(220); // Exceeds FlowRoomManager 150ms steer poll — must NOT self-preempt!
          await emit("tool_execution_start", { toolCallId: "call_v1|fc_v1", toolName: "read", input: { path: "frames/cut_01.ppm" } });
          await emit("tool_execution_end", { toolCallId: "call_v1|fc_v1", toolName: "read", input: { path: "frames/cut_01.ppm" }, isError: false });
          const vFin = await handoff.execute("tc-v-fin", {
            verdict: "ready", summary: "Cut 1 hard jump confirmed.", artifactPaths: ["frames/cut_01.ppm"],
            verifiedFacts: [{ claim: "cut 1 inspected", evidenceRef: "call_v1" }],
          });
          expect(vFin.isError).not.toBe(true);
        }
      },
    });

    const runner = createOmpRoleSessionRunner(pi, hostCtx, undefined, roles, 0, true);
    const res = await executeRoleFlow({ cwd, store, roles: [devRole], mandate, flowId, runner, observer: room.createObserver() });
    room.finishFlow(res);

    expect(res.status).toBe("completed");
    expect(visionChecklistRes.isError).not.toBe(true);
    expect(JSON.parse(visionChecklistRes.content[0].text).scope).toBe("consultation_local");
    const liveMandate = store.getMandate(mandate.id)!;
    expect(liveMandate.rev).toBe(1); // Global Mandate rev NEVER bumped by vision consultation!
    expect(liveMandate.acceptance).toEqual([]);
    expect(res.finalEnvelope?.mandateRev).toBe(1);
    expect(res.finalEnvelope?.consultations?.[0]?.inspectedFiles?.[0]?.path).toBe("frames/cut_01.ppm");

    // Second half: real second-window user revision WHILE vision is active MUST preempt both vision and dev
    const cwd2 = makeTempDir("omp-p29-user-rev-");
    const store2 = makeStore(cwd2);
    const m2 = store2.upsertMandate({ goal: "剪辑视频" });
    const room2 = new FlowRoomManager(undefined, store2, cwd2);
    const flowId2 = room2.beginFlow({ mandateId: m2.id, goal: m2.goal, roleChain: ["dev"] });
    let visionAbortedByUserRev = false;
    let devRuns = 0;

    const h2 = createMockOmpHarness(cwd2, {
      model: { provider: "openrouter", id: "deepseek-v4-text", input: ["text"] },
      visionModel: { provider: "openrouter", id: "gpt-vision", input: ["text", "image"] },
      onSessionAbort: (r) => { if (r === "vision") visionAbortedByUserRev = true; },
      async onSessionPrompt({ roleHint, tools, emit, isAborted }) {
        const handoff = tools.get("enhance_handoff")!;
        if (roleHint === "dev") {
          devRuns += 1;
          if (devRuns === 1) {
            await handoff.execute("tc-del-2", { verdict: "ready", toTarget: "vision", delegateNow: true, summary: "Check video" });
            return;
          }
          writeFileSync(path.join(cwd2, "diag_only.md"), "Timecoded diagnosis only.\n");
          await emit("tool_execution_start", { toolCallId: "tc-w2", toolName: "write", input: { path: "diag_only.md" } });
          await emit("tool_execution_end", { toolCallId: "tc-w2", toolName: "write", input: { path: "diag_only.md" }, isError: false });
          await handoff.execute("tc-fin-2", { verdict: "ready", summary: "Delivered diag_only.md", artifactPaths: ["diag_only.md"] });
        } else if (roleHint === "vision") {
          // Simulate Window 2 revising the Mandate while vision is executing!
          const storeWin2 = makeStore(cwd2);
          storeWin2.reviseMandate({ mandateId: m2.id, goal: "先别重剪了，只给我一份带时间点的诊断", acceptance: ["diag_only.md exists"], sourceSessionId: "window-2" });
          for (let i = 0; i < 40; i++) { if (isAborted()) return; await Bun.sleep(20); }
        }
      },
    });
    const res2 = await executeRoleFlow({
      cwd: cwd2, store: store2, roles: [devRole], mandate: m2, flowId: flowId2,
      runner: createOmpRoleSessionRunner(h2.pi, h2.hostCtx, undefined, roles, 0, true), observer: room2.createObserver(),
    });
    room2.finishFlow(res2);
    expect(visionAbortedByUserRev).toBe(true);
    expect(res2.status).toBe("completed");
    expect(res2.finalEnvelope?.mandateRev).toBe(2);
    expect(store2.getMandate(m2.id)?.goal).toContain("只给我一份带时间点的诊断");
  });

  test("P1-2: two real SQLite connections — late stage draft at baseRev=1 cannot overwrite Window-2 red rev=2, while parallel drafts at same rev merge cleanly", async () => {
    const cwd = makeTempDir();
    const store1 = makeStore(cwd);
    const store2 = makeStore(cwd);
    const roles = discoverRoles({ cwd });
    const devRole = roles.get("dev")!;
    const blueRev1 = store1.upsertMandate({ goal: "蓝版目标", acceptance: ["blue.txt"], constraints: ["keep blue"] });

    // Build stage companion tool pinned to cached blueRev1 (simulating active dev stage before external revision)
    const stageTools = buildStageCompanionTools({}, {
      cwd, store: store1, role: devRole, mandate: blueRev1, epistemicItems: [], upstreamHandoff: null,
      toTarget: "user", conditioningPrompt: "", taskPrompt: "",
    }, undefined as any);
    const mTool = stageTools.find((t) => t.name === "enhance_mandate")!;

    // Window 2 commits red rev 2 on a second real SQLite connection
    const redRes = store2.reviseMandate({
      mandateId: blueRev1.id, goal: "红版目标", acceptance: ["red.txt"], constraints: ["only red"], sourceSessionId: "win-2",
    });
    expect(redRes.mandate.rev).toBe(2);

    // Late dev stage submits draft based on stale blueRev1 -> MUST fail with conflict and leave red rev 2 untouched!
    const draftRes = await mTool.execute("tc-late-draft", { action: "set", acceptance: ["blue-check.txt"] });
    expect(draftRes.isError).toBe(true);
    const parsed = JSON.parse(draftRes.content[0].text);
    expect(parsed.conflict).toBe(true);
    expect(parsed.baseRev).toBe(1);
    expect(parsed.currentRev).toBe(2);

    const afterMandate = store2.getMandate(blueRev1.id)!;
    expect(afterMandate.rev).toBe(2);
    expect(afterMandate.goal).toBe("红版目标");
    expect(afterMandate.acceptance).toEqual(["red.txt"]);
    expect(afterMandate.constraints).toEqual(["only red"]);
    expect(afterMandate.stageDraft).toBeUndefined();

    // Direct store API also enforces atomic conflict
    expect(() => store1.saveMandateStageDraft({ mandateId: blueRev1.id, baseRev: 1, authorRole: "dev", acceptance: ["stale"] })).toThrow(MandateRevisionConflictError);

    // Parallel specialists at the SAME current rev=2 merge non-destructively without bumping rev
    store1.saveMandateStageDraft({ mandateId: blueRev1.id, baseRev: 2, authorRole: "dev", nodeId: "node-a", acceptance: ["a.txt"] });
    store2.saveMandateStageDraft({ mandateId: blueRev1.id, baseRev: 2, authorRole: "dev", nodeId: "node-b", acceptance: ["b.txt"] });
    const merged = store1.getMandate(blueRev1.id)!;
    expect(merged.rev).toBe(2);
    expect(merged.acceptance).toEqual(["red.txt"]);
    expect(merged.stageDraft?.acceptance).toEqual(["a.txt", "b.txt"]);
  });

  test("P1-3: stage draft cannot drop user acceptance/constraints, cannot override DAG node 2 acceptance, and does not block same-turn follow-up dispatch", async () => {
    const cwd = makeTempDir();
    const store = makeStore(cwd);
    const roles = discoverRoles({ cwd });
    const devRole = roles.get("dev")!;
    const mandate = store.upsertMandate({
      goal: "Deliver release/proof.md and keep v1",
      acceptance: ["Deliver release/proof.md"],
      constraints: ["Keep v1 intact"],
    });

    // 3a: dev writes only notes.txt and calls stage enhance_mandate(set) attempting to replace acceptance & clear constraints
    const stageTools = buildStageCompanionTools({}, {
      cwd, store, role: devRole, mandate, epistemicItems: [], upstreamHandoff: null,
      toTarget: "user", conditioningPrompt: "", taskPrompt: "",
    }, undefined as any);
    const mTool = stageTools.find((t) => t.name === "enhance_mandate")!;
    const draftOut = await mTool.execute("tc-draft", { action: "set", acceptance: ["notes.txt exists"], constraints: [] });
    expect(draftOut.isError).not.toBe(true);
    const updatedMandate = store.getMandate(mandate.id)!;
    expect(updatedMandate.rev).toBe(1);
    expect(updatedMandate.acceptance).toEqual(["Deliver release/proof.md"]);
    expect(updatedMandate.constraints).toEqual(["Keep v1 intact"]);

    const before = snapshotWorkspace(cwd);
    writeFileSync(path.join(cwd, "notes.txt"), "only notes\n");
    expect(() => createAndVerifyHandoff({
      store, role: devRole, cwd, mandate: updatedMandate, verdict: "ready", summary: "Wrote notes.txt",
      baselineSnapshot: before,
      observedCalls: [{ toolCallId: "tc-n", toolName: "write", isError: false, touchedPaths: ["notes.txt"], timestamp: new Date().toISOString() }],
    })).toThrow(/Missing required deliverable "release\/proof\.md"/);

    // 3b: Two-node DAG — node1 saves draft for notes.txt; node2 MUST still deliver its own final/preview.txt!
    const dagCwd = makeTempDir("omp-p29-dag-");
    const dagStore = makeStore(dagCwd);
    const dagMandate = dagStore.upsertMandate({ goal: "Prepare notes and final preview", acceptance: [] });
    const spec: FlowGraphSpec = {
      version: 1, goal: dagMandate.goal,
      nodes: [
        { id: "n1", kind: "role", role: "dev", dependsOn: [], brief: { owns: "Write notes.txt", acceptance: ["notes.txt exists"] } },
        { id: "n2", kind: "role", role: "dev", dependsOn: ["n1"], brief: { owns: "Create final/preview.txt", acceptance: ["final/preview.txt exists"] } },
      ],
      policies: { maxConcurrency: 1, maxRepairRounds: 1, workspaceStrategy: "inherit_only", pauseOnWaitingInput: "branch_only", enableSessionReuse: false },
    };
    const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
    let node2BlockedWithoutPreview = false;
    let node2ReceivedPreviewAcceptance = false;
    const dagRes = await executeFlowGraph({
      cwd: dagCwd, store: dagStore, flowId: "flow-p29-dag", mandate: dagMandate, spec, validation, roles,
      runner: {
        async runRoleTurn(stepCtx) {
          if (stepCtx.nodeId === "n1") {
            dagStore.saveMandateStageDraft({ mandateId: dagMandate.id, baseRev: stepCtx.mandate.rev, authorRole: "dev", nodeId: "n1", acceptance: ["notes.txt exists"] });
            const b = snapshotWorkspace(stepCtx.cwd);
            writeFileSync(path.join(stepCtx.cwd, "notes.txt"), "draft notes\n");
            const call: ObservedToolCall = { toolCallId: "tc-n1", toolName: "write", isError: false, touchedPaths: ["notes.txt"], timestamp: new Date().toISOString() };
            const env = createAndVerifyHandoff({
              store: dagStore, role: stepCtx.role, cwd: stepCtx.cwd, mandate: dagStore.getMandate(dagMandate.id)!,
              nodeId: stepCtx.nodeId, nodeAcceptance: stepCtx.nodeAcceptance, toTarget: stepCtx.toTarget,
              verdict: "ready", summary: "n1 wrote notes.txt", baselineSnapshot: b, observedCalls: [call],
            });
            return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
          }
          node2ReceivedPreviewAcceptance = Boolean(stepCtx.taskPrompt.includes("final/preview.txt") && stepCtx.nodeAcceptance?.includes("final/preview.txt exists"));
          const b2 = snapshotWorkspace(stepCtx.cwd);
          const readCall: ObservedToolCall = { toolCallId: "tc-n2-r", toolName: "read", isError: false, touchedPaths: ["notes.txt"], timestamp: new Date().toISOString() };
          try {
            createAndVerifyHandoff({
              store: dagStore, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              nodeId: stepCtx.nodeId, nodeAcceptance: stepCtx.nodeAcceptance, toTarget: stepCtx.toTarget,
              verdict: "ready", summary: "n2 skipped preview", baselineSnapshot: b2, observedCalls: [readCall],
            });
          } catch (err) {
            if (err instanceof Error && err.message.includes("final/preview.txt")) node2BlockedWithoutPreview = true;
          }
          mkdirSync(path.join(stepCtx.cwd, "final"), { recursive: true });
          writeFileSync(path.join(stepCtx.cwd, "final/preview.txt"), "PREVIEW OK\n");
          const wCall: ObservedToolCall = { toolCallId: "tc-n2-w", toolName: "write", isError: false, touchedPaths: ["final/preview.txt"], timestamp: new Date().toISOString() };
          const env2 = createAndVerifyHandoff({
            store: dagStore, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            nodeId: stepCtx.nodeId, nodeAcceptance: stepCtx.nodeAcceptance, toTarget: stepCtx.toTarget,
            verdict: "ready", summary: "n2 created final/preview.txt", baselineSnapshot: b2, observedCalls: [readCall, wCall],
          });
          return { envelope: env2, observedCalls: [readCall, wCall], assistantText: "ok", usage: null };
        },
      },
    });
    expect(node2ReceivedPreviewAcceptance).toBe(true);
    expect(node2BlockedWithoutPreview).toBe(true);
    expect(dagRes.status).toBe("completed");

    // 3c: Same-turn independent verification dispatch is ALLOWED after stage draft (no false staleRedispatchBlocked!)
    const guard = new SessionDispatchGuard();
    const room = new FlowRoomManager(undefined, store, cwd);
    const fakeWs = { cwd, store, room } as unknown as ManagedWorkspace;
    guard.recordDispatch({ sessionId: "s1", userTurnKey: "u:1:abc", cwd, flowId: "flow-draft-1", mandateId: mandate.id, initialMandateRev: 1, initialGoal: mandate.goal, createdAt: new Date().toISOString() });
    const check = guard.checkStartAllowed({ ws: fakeWs, sessionId: "s1", userTurnKey: "u:1:abc" });
    expect(check.allowed).toBe(true);
  });

  test("P1-4: visual gate binds to exact content SHA-256 (red ref vs blue candidate, swap, video re-render) identically in background and foreground", async () => {
    const cwd = makeTempDir();
    writePpm(path.join(cwd, "reference.ppm"), [255, 0, 0]);
    const refSha = hashFileExactSync(path.join(cwd, "reference.ppm"))!.sha256;

    const store = makeStore(cwd);
    const roles = discoverRoles({ cwd });
    const devRole = roles.get("dev")!;
    const mandate = store.upsertMandate({ goal: "Generate blue candidate image" });

    const before = snapshotWorkspace(cwd);
    writePpm(path.join(cwd, "candidate.ppm"), [0, 0, 255]);
    const blueSha = hashFileExactSync(path.join(cwd, "candidate.ppm"))!.sha256;
    const wCall: ObservedToolCall = { toolCallId: "tc-blue", toolName: "write", isError: false, touchedPaths: ["candidate.ppm"], timestamp: new Date().toISOString() };

    // Vision ONLY inspected red reference.ppm -> delivering blue candidate.ppm MUST BE BLOCKED!
    expect(() => createAndVerifyHandoff({
      store, role: devRole, cwd, mandate, verdict: "ready", summary: "Delivered candidate.ppm",
      baselineSnapshot: before, observedCalls: [wCall],
      visionCapable: false, hasVisionConsultant: true,
      consultations: [{
        targetRole: "vision", handoffId: "h-ref", verdict: "ready",
        inspectedPaths: ["reference.ppm"], inspectedFiles: [{ path: "reference.ppm", sha256: refSha }], returnedAt: new Date().toISOString(),
      }],
    })).toThrow(/bound to their current content SHA-256.*candidate\.ppm/);

    // Vision inspects blue candidate.ppm -> ALLOWED
    const okEnv = createAndVerifyHandoff({
      store, role: devRole, cwd, mandate, verdict: "ready", summary: "Verified blue candidate.ppm",
      baselineSnapshot: before, observedCalls: [wCall],
      visionCapable: false, hasVisionConsultant: true,
      consultations: [{
        targetRole: "vision", handoffId: "h-blue", verdict: "ready",
        inspectedPaths: ["candidate.ppm"], inspectedFiles: [{ path: "candidate.ppm", sha256: blueSha }], returnedAt: new Date().toISOString(),
      }],
    });
    expect(okEnv.verdict).toBe("ready");

    // Byte-identical renamed copy reuses verified SHA-256 -> ALLOWED
    copyFileSync(path.join(cwd, "candidate.ppm"), path.join(cwd, "candidate_final.ppm"));
    const copyEnv = createAndVerifyHandoff({
      store, role: devRole, cwd, mandate, verdict: "ready", summary: "Renamed verified candidate",
      baselineSnapshot: before, observedCalls: [wCall],
      visionCapable: false, hasVisionConsultant: true,
      consultations: [{
        targetRole: "vision", handoffId: "h-blue", verdict: "ready",
        inspectedPaths: ["candidate.ppm"], inspectedFiles: [{ path: "candidate.ppm", sha256: blueSha }], returnedAt: new Date().toISOString(),
      }],
    });
    expect(copyEnv.verdict).toBe("ready");

    // Swap candidate.ppm content to GREEN after vision saw BLUE -> BLOCKED!
    writePpm(path.join(cwd, "candidate.ppm"), [0, 255, 0]);
    expect(() => createAndVerifyHandoff({
      store, role: devRole, cwd, mandate, verdict: "ready", summary: "Swapped to green",
      baselineSnapshot: before, observedCalls: [wCall],
      visionCapable: false, hasVisionConsultant: true,
      consultations: [{
        targetRole: "vision", handoffId: "h-blue", verdict: "ready",
        inspectedPaths: ["candidate.ppm"], inspectedFiles: [{ path: "candidate.ppm", sha256: blueSha }], returnedAt: new Date().toISOString(),
      }],
    })).toThrow(/bound to their current content SHA-256.*candidate\.ppm/);

    // Video case: frames bound to video V2 SHA pass, re-rendering video to V3 without re-consulting vision blocks!
    const vidCwd = makeTempDir("omp-p29-vid-");
    const vidStore = makeStore(vidCwd);
    const vidMandate = vidStore.upsertMandate({ goal: "Render cut v2" });
    const bVid = snapshotWorkspace(vidCwd);
    writeFileSync(path.join(vidCwd, "cut-v2.mp4"), "VIDEO-BYTES-V2");
    writePpm(path.join(vidCwd, "frame_01.ppm"), [10, 20, 30]);
    const v2Sha = hashFileExactSync(path.join(vidCwd, "cut-v2.mp4"))!.sha256;
    const f1Sha = hashFileExactSync(path.join(vidCwd, "frame_01.ppm"))!.sha256;
    const vCall: ObservedToolCall = { toolCallId: "tc-v2", toolName: "bash", command: "ffmpeg ...", exitCode: 0, isError: false, touchedPaths: ["cut-v2.mp4"], timestamp: new Date().toISOString() };
    const vidOk = createAndVerifyHandoff({
      store: vidStore, role: devRole, cwd: vidCwd, mandate: vidMandate, verdict: "ready", summary: "Checked v2 frames",
      baselineSnapshot: bVid, observedCalls: [vCall], visionCapable: false, hasVisionConsultant: true,
      consultations: [{
        targetRole: "vision", handoffId: "h-vid-v2", verdict: "ready",
        inspectedPaths: ["frame_01.ppm"], inspectedFiles: [{ path: "frame_01.ppm", sha256: f1Sha }],
        sourceArtifacts: [{ path: "cut-v2.mp4", sha256: v2Sha }], returnedAt: new Date().toISOString(),
      }],
    });
    expect(vidOk.verdict).toBe("ready");
    writeFileSync(path.join(vidCwd, "cut-v2.mp4"), "VIDEO-BYTES-V3-CHANGED");
    expect(() => createAndVerifyHandoff({
      store: vidStore, role: devRole, cwd: vidCwd, mandate: vidMandate, verdict: "ready", summary: "Stale vision after v3 overwrite",
      baselineSnapshot: bVid, observedCalls: [vCall], visionCapable: false, hasVisionConsultant: true,
      consultations: [{
        targetRole: "vision", handoffId: "h-vid-v2", verdict: "ready",
        inspectedPaths: ["frame_01.ppm"], inspectedFiles: [{ path: "frame_01.ppm", sha256: f1Sha }],
        sourceArtifacts: [{ path: "cut-v2.mp4", sha256: v2Sha }], returnedAt: new Date().toISOString(),
      }],
    })).toThrow(/bound to their current content SHA-256.*cut-v2\.mp4/);

    // Foreground /role dev --foreground parity via real registerEnhanceTools
    const fgCwd = makeTempDir("omp-p29-fg-");
    writePpm(path.join(fgCwd, "fg_ref.ppm"), [255, 0, 0]);
    const registered = new Map<string, any>();
    const fgPi: any = {
      registerTool: (t: any) => registered.set(t.name, t),
      getAllTools: () => ["read", "write", "edit", "bash"],
    };
    const hub = createWorkspaceHub(fgPi, { globalRolesDir: makeTempDir("omp-p29-fg-g-") });
    const fgCtx: any = {
      cwd: fgCwd, hasUI: false, model: { provider: "openrouter", id: "deepseek-text", input: ["text"] },
      sessionManager: { getSessionId: () => "fg-s1", getEntries: () => [] }, isProjectTrusted: () => true,
    };
    registerEnhanceTools(fgPi, hub);
    const ws = hub.getWorkspace(fgCtx);
    await ws.applyActiveRole("dev", fgCtx, true);
    ws.trackers.get("fg-s1").beginTurn(fgCwd, false);
    writePpm(path.join(fgCwd, "fg_blue.ppm"), [0, 0, 255]);
    const fgHandoffTool = registered.get("enhance_handoff")!;
    // Zero consultation in foreground -> BLOCKED!
    const fgRes1 = await fgHandoffTool.execute("tc-fg-1", { verdict: "ready", summary: "Fg ready without vision" }, undefined, undefined, fgCtx);
    expect(fgRes1.isError).toBe(true);
    expect(fgRes1.content[0].text).toContain("visionCapable=false");
    // Record consultation ONLY on fg_ref.ppm -> fg_blue.ppm STILL BLOCKED!
    ws.trackers.get("fg-s1").recordConsultation({
      targetRole: "vision", handoffId: "h-fg-ref", verdict: "ready",
      inspectedPaths: ["fg_ref.ppm"], inspectedFiles: [{ path: "fg_ref.ppm", sha256: hashFileExactSync(path.join(fgCwd, "fg_ref.ppm"))!.sha256 }],
      returnedAt: new Date().toISOString(),
    });
    const fgRes2 = await fgHandoffTool.execute("tc-fg-2", { verdict: "ready", summary: "Fg ready after only ref" }, undefined, undefined, fgCtx);
    expect(fgRes2.isError).toBe(true);
    expect(fgRes2.content[0].text).toContain("fg_blue.ppm");
    // Record consultation on fg_blue.ppm -> PASSES!
    ws.trackers.get("fg-s1").recordConsultation({
      targetRole: "vision", handoffId: "h-fg-blue", verdict: "ready",
      inspectedPaths: ["fg_blue.ppm"], inspectedFiles: [{ path: "fg_blue.ppm", sha256: hashFileExactSync(path.join(fgCwd, "fg_blue.ppm"))!.sha256 }],
      returnedAt: new Date().toISOString(),
    });
    const fgRes3 = await fgHandoffTool.execute("tc-fg-3", { verdict: "ready", summary: "Fg verified blue" }, undefined, undefined, fgCtx);
    expect(fgRes3.isError).not.toBe(true);
    hub.disposeAll();
  });

  test("P1-5: '不要覆盖' blocks overwrite & delete with immutable baseline backup, finale.mp4 never mispairs with final.mp4, deleted candidate excluded", () => {
    const cwd = makeTempDir();
    mkdirSync(path.join(cwd, "out"), { recursive: true });
    writeFileSync(path.join(cwd, "out/final.mp4"), "ORIG-FINAL-BYTES");
    writeFileSync(path.join(cwd, "out/finale.mp4"), "UNRELATED-FINALE-BYTES");
    const origSha = hashFileExactSync(path.join(cwd, "out/final.mp4"))!.sha256;

    const store = makeStore(cwd);
    const roles = discoverRoles({ cwd });
    const devRole = roles.get("dev")!;
    const room = new FlowRoomManager(undefined, store, cwd);
    const m = store.upsertMandate({ goal: "调亮成片，但不要覆盖原文件 final.mp4。" });

    const before = snapshotWorkspace(cwd);
    backupProtectedMediaBaselines(cwd, m.goal, before);
    const backupFile = path.join(cwd, ".omp-enhance", "baselines", `${origSha}.mp4`);
    expect(existsSync(backupFile)).toBe(true);
    expect(hashFileExactSync(backupFile)!.sha256).toBe(origSha);

    // 5a: Overwriting final.mp4 under "不要覆盖原文件 final.mp4" MUST be HARD BLOCKED!
    writeFileSync(path.join(cwd, "out/final.mp4"), "CORRUPTED-OVERWRITE");
    expect(() => createAndVerifyHandoff({
      store, role: devRole, cwd, mandate: m, verdict: "ready", summary: "Overwrote final.mp4",
      baselineSnapshot: before,
      observedCalls: [{ toolCallId: "tc-ow", toolName: "bash", command: "ffmpeg -y out/final.mp4", exitCode: 0, isError: false, touchedPaths: ["out/final.mp4"], timestamp: new Date().toISOString() }],
    })).toThrow(/Protected original media file\(s\) cannot be modified or deleted.*out\/final\.mp4/);

    // 5b: Deleting original final.mp4 and creating candidate MUST ALSO be HARD BLOCKED!
    unlinkSync(path.join(cwd, "out/final.mp4"));
    writeFileSync(path.join(cwd, "out/final-candidate-v2.mp4"), "CANDIDATE-V2-BYTES");
    expect(() => createAndVerifyHandoff({
      store, role: devRole, cwd, mandate: m, verdict: "ready", summary: "Deleted original",
      baselineSnapshot: before,
      observedCalls: [{ toolCallId: "tc-del-orig", toolName: "bash", command: "rm out/final.mp4", exitCode: 0, isError: false, touchedPaths: ["out/final-candidate-v2.mp4"], timestamp: new Date().toISOString() }],
    })).toThrow(/Protected original media file\(s\) cannot be modified or deleted.*deleted/);

    // 5c: Restore original from immutable baseline & deliver candidate -> ONLY final.mp4 paired (NEVER finale.mp4!)
    copyFileSync(backupFile, path.join(cwd, "out/final.mp4"));
    const candSha = hashFileExactSync(path.join(cwd, "out/final-candidate-v2.mp4"))!.sha256;
    const okEnv = createAndVerifyHandoff({
      store, role: devRole, cwd, mandate: m, verdict: "ready", summary: "Preserved original and created candidate",
      baselineSnapshot: before,
      observedCalls: [{ toolCallId: "tc-cand-ok", toolName: "bash", command: "ffmpeg ...", exitCode: 0, isError: false, touchedPaths: ["out/final-candidate-v2.mp4"], timestamp: new Date().toISOString() }],
    });
    const fakeWs = { cwd, store, room } as unknown as ManagedWorkspace;
    const enriched = enrichAuthoritativeFlowPayload(fakeWs, { status: "completed", finalEnvelope: okEnv }, { mandateId: m.id });
    const comp = enriched.candidateComparison as { preservedOriginals: Array<{ path: string; sha256: string }>; candidates: Array<{ path: string; sha256: string }> };
    expect(comp.preservedOriginals).toEqual([expect.objectContaining({ path: "out/final.mp4", sha256: origSha })]);
    expect(comp.preservedOriginals.some((x) => x.path.includes("finale.mp4"))).toBe(false);
    expect(comp.candidates).toEqual([expect.objectContaining({ path: "out/final-candidate-v2.mp4", sha256: candSha })]);

    // 5d: If candidate is deleted before delivery, it must NOT be listed in candidateComparison!
    unlinkSync(path.join(cwd, "out/final-candidate-v2.mp4"));
    const enrichedMissing = enrichAuthoritativeFlowPayload(fakeWs, { status: "completed", finalEnvelope: okEnv }, { mandateId: m.id });
    expect(enrichedMissing.candidateComparison).toBeUndefined();
  });

  test("P2-1: single-line report.md rejects :999 and reversed :9-2 while accepting :1 and compound short toolCallIds", () => {
    const cwd = makeTempDir();
    writeFileSync(path.join(cwd, "report.md"), "Only one line.\n", "utf8");
    const store = makeStore(cwd);
    const roles = discoverRoles({ cwd });
    const devRole = roles.get("dev")!;
    const mandate = store.upsertMandate({ goal: "Verify line range validation" });
    const call: ObservedToolCall = {
      toolCallId: "call_4dbda653e47f457ab27811aa|fc_0897ed54a83b410085d8064151e353f3",
      toolName: "read", isError: false, touchedPaths: ["report.md"], timestamp: new Date().toISOString(),
    };

    // Out-of-bounds line 999 on 1-line file -> REJECTED!
    expect(() => createAndVerifyHandoff({
      store, role: devRole, cwd, mandate, verdict: "ready", summary: "bad line",
      artifactPaths: ["report.md"], observedCalls: [call],
      verifiedFacts: [{ claim: "line 999", evidenceRef: "report.md:999" }],
    })).toThrow(/Out-of-bounds verifiedFacts line citation/);

    // Reversed range 9-2 -> REJECTED!
    expect(() => createAndVerifyHandoff({
      store, role: devRole, cwd, mandate, verdict: "ready", summary: "reversed range",
      artifactPaths: ["report.md"], observedCalls: [call],
      verifiedFacts: [{ claim: "bad range", evidenceRef: "report.md:9-2" }],
    })).toThrow(/Invalid verifiedFacts line range/);

    // Reversed range / OOB in verificationScope.checks -> REJECTED!
    expect(() => createAndVerifyHandoff({
      store, role: devRole, cwd, mandate, verdict: "ready", summary: "bad check range",
      artifactPaths: ["report.md"], observedCalls: [call],
      verificationScope: { checked: ["c"], checks: [{ id: "c1", status: "passed", evidenceRef: "report.md:999" }] },
    })).toThrow(/Unverified verificationScope\.checks evidenceRef/);

    // Valid line 1 + short compound call IDs -> ACCEPTED!
    const env = createAndVerifyHandoff({
      store, role: devRole, cwd, mandate, verdict: "ready", summary: "valid citations",
      artifactPaths: ["report.md"], observedCalls: [call],
      verifiedFacts: [
        { claim: "line 1", evidenceRef: "report.md:1" },
        { claim: "short left id", evidenceRef: "call_4dbda653e47f457ab27811aa" },
        { claim: "short right id", evidenceRef: "fc_0897ed54a83b410085d8064151e353f3" },
      ],
    });
    expect(env.verdict).toBe("ready");
  });

  test("P2-2: child streaming events refresh parent supervisor heartbeat, while supervisor self-steers do NOT extend a silent child", async () => {
    // 7a: Continuous child streaming (15 events every 15ms, 0 tool calls) -> parent supervisor sees low childIdleSec and does NOT abort
    const cwdA = makeTempDir("omp-p29-stream-");
    writePpm(path.join(cwdA, "sample.ppm"), [255, 0, 0]);
    const storeA = makeStore(cwdA);
    const rolesA = discoverRoles({ cwd: cwdA });
    const mandateA = storeA.upsertMandate({ goal: "Stream long visual analysis" });
    const pulsesA: SupervisorPulse[] = [];
    const supA: RoleSupervisorConfig = {
      role: rolesA.get("supervisor")!, initialDelayMs: 40, minIntervalMs: 40, maxIntervalMs: 50,
      inspector: {
        async evaluatePulse(pulse) {
          pulsesA.push(pulse);
          if (pulse.roleId === "dev" && pulse.idleSec >= 0.14) {
            return { action: "abort", reason: `stalled idleSec=${pulse.idleSec}`, nextCheckSec: 5 };
          }
          return { action: "continue", reason: "streaming active", nextCheckSec: 5 };
        },
      },
    };
    const hA = createMockOmpHarness(cwdA, {
      model: { provider: "openrouter", id: "text", input: ["text"] },
      visionModel: { provider: "openrouter", id: "vis", input: ["text", "image"] },
      async onSessionPrompt({ roleHint, tools, emit, emitStream }) {
        const handoff = tools.get("enhance_handoff")!;
        if (roleHint === "dev") {
          const del = await handoff.execute("tc-d", { verdict: "ready", toTarget: "vision", delegateNow: true, summary: "Analyze" });
          expect(del.isError).not.toBe(true);
          await handoff.execute("tc-f", { verdict: "ready", summary: "Done after streaming" });
        } else if (roleHint === "vision") {
          for (let i = 0; i < 16; i++) { emitStream({ type: "text_delta" }); await Bun.sleep(15); }
          await emit("tool_execution_start", { toolCallId: "call_s1", toolName: "read", input: { path: "sample.ppm" } });
          await emit("tool_execution_end", { toolCallId: "call_s1", toolName: "read", input: { path: "sample.ppm" }, isError: false });
          await handoff.execute("tc-vf", { verdict: "ready", summary: "Streamed analysis complete" });
        }
      },
    });
    const resA = await executeRoleStep({
      cwd: cwdA, store: storeA, role: rolesA.get("dev")!, mandate: mandateA, upstreamHandoff: null,
      toTarget: "user", flowId: "flow-p29-stream", runner: createOmpRoleSessionRunner(hA.pi, hA.hostCtx, undefined, rolesA, 0, true), supervisor: supA,
    });
    expect(resA.ok).toBe(true);
    const streamPulse = pulsesA.find((p) => p.roleId === "dev" && p.activeConsultation?.targetRole === "vision");
    expect(streamPulse).toBeDefined();
    expect((streamPulse!.activeConsultation!.childEvents ?? 0) > 0).toBe(true);
    expect(streamPulse!.idleSec).toBeLessThan(0.14);

    // 7b: Truly silent child + supervisor issuing steer notes MUST NOT extend childIdleSec; parent aborts cleanly!
    const cwdB = makeTempDir("omp-p29-silent-");
    const storeB = makeStore(cwdB);
    const rolesB = discoverRoles({ cwd: cwdB });
    const mandateB = storeB.upsertMandate({ goal: "Detect truly silent child despite supervisor steers" });
    let childSteerCount = 0;
    const devIdles: number[] = [];
    const supB: RoleSupervisorConfig = {
      role: rolesB.get("supervisor")!, initialDelayMs: 30, minIntervalMs: 30, maxIntervalMs: 40,
      inspector: {
        async evaluatePulse(pulse) {
          if (pulse.roleId === "vision") {
            childSteerCount += 1;
            return { action: "steer", reason: "nudge silent vision", steerMessage: "Please respond", nextCheckSec: 5 };
          }
          if (pulse.roleId === "dev" && pulse.activeConsultation?.targetRole === "vision") {
            devIdles.push(pulse.idleSec);
            if (pulse.idleSec >= 0.12) return { action: "abort", reason: "vision truly silent", nextCheckSec: 5 };
          }
          return { action: "continue", reason: "waiting", nextCheckSec: 5 };
        },
      },
    };
    const hB = createMockOmpHarness(cwdB, {
      model: { provider: "openrouter", id: "text", input: ["text"] },
      visionModel: { provider: "openrouter", id: "vis", input: ["text", "image"] },
      async onSessionPrompt({ roleHint, tools, isAborted }) {
        const handoff = tools.get("enhance_handoff")!;
        if (roleHint === "dev") {
          await handoff.execute("tc-d", { verdict: "ready", toTarget: "vision", delegateNow: true, summary: "Silent child" });
          return;
        }
        if (roleHint === "vision") {
          for (let i = 0; i < 60; i++) { if (isAborted()) return; await Bun.sleep(15); }
        }
      },
    });
    const resB = await executeRoleStep({
      cwd: cwdB, store: storeB, role: rolesB.get("dev")!, mandate: mandateB, upstreamHandoff: null,
      toTarget: "user", flowId: "flow-p29-silent", runner: createOmpRoleSessionRunner(hB.pi, hB.hostCtx, undefined, rolesB, 0, true), supervisor: supB,
    });
    expect(resB.ok).toBe(false);
    if (!resB.ok) expect(resB.status).toBe("aborted_by_supervisor");
    expect(childSteerCount).toBeGreaterThan(0);
    expect(devIdles.some((sec) => sec >= 0.12)).toBe(true);
  });
});

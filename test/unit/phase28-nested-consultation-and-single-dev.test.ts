import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hashFileSync, snapshotWorkspace } from "../../src/core/fs.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { ObservedToolCall, RoleSpec, SupervisorPulse } from "../../src/core/types.ts";
import { verifyQaTestExecution } from "../../src/flow/evidence.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { executeRoleFlow, executeRoleStep, type RoleSupervisorConfig } from "../../src/flow/orchestrator.ts";
import { FlowRoomManager } from "../../src/flow/state.ts";
import { enrichAuthoritativeFlowPayload } from "../../src/omp/flow-delivery.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import type { ManagedWorkspace } from "../../src/omp/workspace.ts";
import { renderConditioningBlock } from "../../src/roles/conditioning.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const tempDirs: string[] = [];
const stores: EnhanceStore[] = [];

function makeTempDir(prefix = "omp-p28-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStore(cwd: string): EnhanceStore {
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.db"));
  stores.push(store);
  return store;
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
      emit: (event: string, payload: any) => Promise<void>; isAborted: () => boolean;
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
        const subscribers = new Set<() => void>();
        const emit = async (event: string, payload: any) => {
          for (const fn of handlers.get(event) ?? []) await fn(payload);
          for (const s of subscribers) s();
        };
        const session: any = {
          messages: [] as any[],
          subscribe: (fn: () => void) => { subscribers.add(fn); return () => subscribers.delete(fn); },
          getLastAssistantText: () => "ok",
          getLastAssistantMessage: () => null,
          abort: async () => { aborted = true; opts.onSessionAbort?.(roleHint); },
          steer: async () => {},
          dispose: async () => {},
          prompt: async (promptText: string) => {
            await opts.onSessionPrompt({ roleHint, promptText, session, tools, emit, isAborted: () => aborted });
          },
        };
        return { session };
      },
    },
  };
  return { pi, hostCtx };
}

describe("Phase 28 — Nested Consultation Supervision, Compound EvidenceRef & Single-Dev Hardening", () => {
  test("1a. active nested vision consultation propagates child progress to parent supervisor & persists consultations", async () => {
    const cwd = makeTempDir();
    mkdirSync(path.join(cwd, "frames"), { recursive: true });
    writeFileSync(path.join(cwd, "frames/frame_01.png"), "PNG-1");
    writeFileSync(path.join(cwd, "frames/frame_02.png"), "PNG-2");
    writeFileSync(path.join(cwd, "frames/frame_03.png"), "PNG-3");

    const store = makeStore(cwd);
    const roles = discoverRoles({ cwd });
    const devRole = roles.get("dev")!;
    const supRole = roles.get("supervisor")!;
    const mandate = store.upsertMandate({ goal: "Inspect frames via vision and write result.md" });

    const seenPulses: SupervisorPulse[] = [];
    const supervisor: RoleSupervisorConfig = {
      role: supRole,
      initialDelayMs: 35,
      minIntervalMs: 35,
      maxIntervalMs: 60,
      inspector: {
        async evaluatePulse(pulse) {
          seenPulses.push(pulse);
          // Strict supervisor: aborts if parent is genuinely idle with no active tool and no progressing child consultation
          if (!pulse.activeTool && !pulse.activeConsultation && pulse.idleSec >= 0.08) {
            return { action: "abort", reason: "parent stalled with no active tool/consultation", nextCheckSec: 5 };
          }
          if (pulse.activeConsultation && pulse.activeConsultation.childIdleSec >= 0.25) {
            return { action: "abort", reason: "nested consultation stalled", nextCheckSec: 5 };
          }
          return { action: "continue", reason: "active consultation progressing", nextCheckSec: 5 };
        },
      },
    };

    const { pi, hostCtx } = createMockOmpHarness(cwd, {
      model: { provider: "openrouter", id: "gpt-text-only", input: ["text"] },
      visionModel: { provider: "openrouter", id: "gpt-vision", input: ["text", "image"] },
      async onSessionPrompt({ roleHint, tools, emit }) {
        const handoff = tools.get("enhance_handoff")!;
        if (roleHint === "dev") {
          const delRes = await handoff.execute("tc-del", {
            verdict: "ready",
            toTarget: "vision",
            delegateNow: true,
            summary: "Please inspect frames/frame_01..03.png",
            artifactPaths: ["frames/frame_01.png", "frames/frame_02.png", "frames/frame_03.png"],
          });
          expect(delRes.isError).not.toBe(true);
          writeFileSync(path.join(cwd, "result.md"), "# Visual Audit\nAll 3 frames verified.\n");
          await emit("tool_execution_start", { toolCallId: "tc-write", toolName: "write", input: { path: "result.md" } });
          await emit("tool_execution_end", { toolCallId: "tc-write", toolName: "write", input: { path: "result.md" }, isError: false });
          const fin = await handoff.execute("tc-fin", {
            verdict: "ready",
            summary: "Completed visual check via vision and wrote result.md",
            artifactPaths: ["result.md"],
            verifiedFacts: [{ claim: "result.md written", evidenceRef: "result.md" }],
          });
          expect(fin.isError).not.toBe(true);
          return;
        }
        if (roleHint === "vision") {
          // Simulate slow multi-frame inspection taking ~180ms total across 3 reads (> parent supervisor 35ms delay)
          for (let i = 1; i <= 3; i++) {
            const p = `frames/frame_0${i}.png`;
            const id = `call_vis_${i}|fc_vis_sub_${i}`;
            await emit("tool_execution_start", { toolCallId: id, toolName: "read", input: { path: p } });
            await Bun.sleep(55);
            await emit("tool_execution_end", { toolCallId: id, toolName: "read", input: { path: p }, isError: false });
          }
          const vRes = await handoff.execute("tc-v-fin", {
            verdict: "ready",
            summary: "Inspected 3 frames; composition clean.",
            artifactPaths: ["frames/frame_01.png", "frames/frame_02.png", "frames/frame_03.png"],
            verifiedFacts: [{ claim: "Frame 1 checked", evidenceRef: "call_vis_1" }],
          });
          expect(vRes.isError).not.toBe(true);
        }
      },
    });

    const runner = createOmpRoleSessionRunner(pi, hostCtx, undefined, roles, 0, true);
    const step = await executeRoleStep({
      cwd, store, role: devRole, mandate, upstreamHandoff: null, toTarget: "user",
      flowId: "flow-p28-1a", runner, supervisor,
    });

    expect(step.ok).toBe(true);
    if (!step.ok) return;
    expect(step.envelope.verdict).toBe("ready");
    expect(seenPulses.some((p) => p.activeConsultation?.targetRole === "vision")).toBe(true);
    const consultPulse = seenPulses.find((p) => p.activeConsultation?.targetRole === "vision")!;
    expect(consultPulse.deltaSummary).toContain("waiting on nested consultation @vision");
    expect(step.envelope.consultations?.length).toBe(1);
    expect(step.envelope.consultations![0]!.targetRole).toBe("vision");
    expect(step.envelope.consultations![0]!.verdict).toBe("ready");
    expect(step.envelope.consultations![0]!.inspectedPaths).toEqual(["frames/frame_01.png", "frames/frame_02.png", "frames/frame_03.png"]);
    // Persisted in SQLite handoffs table across reload
    const reloaded = store.getHandoff(step.envelope.id);
    expect(reloaded?.consultations?.length).toBe(1);
    expect(reloaded?.consultations![0]!.handoffId).toBe(step.envelope.consultations![0]!.handoffId);
  });

  test("1b. genuinely stalled nested vision consultation exposes rising childIdleSec and propagates abort into child", async () => {
    const cwd = makeTempDir();
    const store = makeStore(cwd);
    const roles = discoverRoles({ cwd });
    const devRole = roles.get("dev")!;
    const supRole = roles.get("supervisor")!;
    const mandate = store.upsertMandate({ goal: "Detect stalled vision consultation" });

    let childAborted = false;
    let childLoopExited = false;
    const seenChildIdles: number[] = [];
    const supervisor: RoleSupervisorConfig = {
      role: supRole,
      initialDelayMs: 30,
      minIntervalMs: 30,
      maxIntervalMs: 50,
      inspector: {
        async evaluatePulse(pulse) {
          if (pulse.roleId === "dev" && pulse.activeConsultation?.targetRole === "vision") {
            seenChildIdles.push(pulse.activeConsultation.childIdleSec);
            if (pulse.idleSec >= 0.08 && pulse.activeConsultation.childCalls === 0) {
              return { action: "abort", reason: "vision consultation stalled with 0 child calls", nextCheckSec: 5 };
            }
          }
          return { action: "continue", reason: "waiting", nextCheckSec: 5 };
        },
      },
    };

    const { pi, hostCtx } = createMockOmpHarness(cwd, {
      model: { provider: "openrouter", id: "gpt-text-only", input: ["text"] },
      visionModel: { provider: "openrouter", id: "gpt-vision", input: ["text", "image"] },
      onSessionAbort: (roleHint) => { if (roleHint === "vision") childAborted = true; },
      async onSessionPrompt({ roleHint, tools, isAborted }) {
        const handoff = tools.get("enhance_handoff")!;
        if (roleHint === "dev") {
          await handoff.execute("tc-del", {
            verdict: "ready", toTarget: "vision", delegateNow: true, summary: "Consult stalled vision",
          });
          return;
        }
        if (roleHint === "vision") {
          // Hang silently until aborted
          for (let i = 0; i < 40; i++) {
            if (isAborted()) { childLoopExited = true; return; }
            await Bun.sleep(15);
          }
        }
      },
    });

    const runner = createOmpRoleSessionRunner(pi, hostCtx, undefined, roles, 0, true);
    const step = await executeRoleStep({
      cwd, store, role: devRole, mandate, upstreamHandoff: null, toTarget: "user",
      flowId: "flow-p28-1b", runner, supervisor,
    });
    await Bun.sleep(30);

    expect(step.ok).toBe(false);
    if (step.ok) return;
    expect(step.status).toBe("aborted_by_supervisor");
    expect(seenChildIdles.some((sec) => sec >= 0.08)).toBe(true);
    expect(childAborted).toBe(true);
    expect(childLoopExited).toBe(true);
  });

  test("2. compound toolCallId (call_...|fc_...) & prefix normalization + read touchedPaths without breaking QA mutation check", () => {
    const cwd = makeTempDir();
    mkdirSync(path.join(cwd, "frames"), { recursive: true });
    writeFileSync(path.join(cwd, "frames/f1.png"), "PNG");
    const store = makeStore(cwd);
    const roles = discoverRoles({ cwd });
    const visionRole = roles.get("vision")!;
    const mandate = store.upsertMandate({ goal: "Verify compound call IDs" });

    // TurnTracker captures read path in touchedPaths
    const tracker = new TurnTracker();
    tracker.beginTurn(cwd, false);
    const readCall = tracker.recordToolExecutionEnd(cwd, {
      toolCallId: "call_4dbda653e47f457ab27811aa|fc_0897ed54a83b410085d8064151e353f3",
      toolName: "read",
      input: { path: "frames/f1.png" },
      isError: false,
    });
    expect(readCall.touchedPaths).toEqual(["frames/f1.png"]);

    // verifyQaTestExecution must NOT mistake a trailing read call for a workspace mutation
    const qaCalls: ObservedToolCall[] = [
      { toolCallId: "tc-test", toolName: "bash", command: "bun test", exitCode: 0, isError: false, touchedPaths: [], timestamp: new Date().toISOString() },
      readCall,
    ];
    expect(() => verifyQaTestExecution("qa", qaCalls, snapshotWorkspace(cwd), store)).not.toThrow();

    // Compound ID, left half, right half, prefixed, and annotated forms all verify cleanly
    const env = createAndVerifyHandoff({
      store, role: visionRole, cwd, mandate, verdict: "ready",
      summary: "Inspected frame",
      observedCalls: [readCall],
      verifiedFacts: [
        { claim: "full compound", evidenceRef: "call_4dbda653e47f457ab27811aa|fc_0897ed54a83b410085d8064151e353f3" },
        { claim: "left half", evidenceRef: "call_4dbda653e47f457ab27811aa" },
        { claim: "right half", evidenceRef: "fc_0897ed54a83b410085d8064151e353f3" },
        { claim: "prefixed", evidenceRef: "call_id:call_4dbda653e47f457ab27811aa" },
        { claim: "annotated", evidenceRef: "toolCallId=fc_0897ed54a83b410085d8064151e353f3 (read frames/f1.png)" },
      ],
      verificationScope: {
        checked: ["frame check"],
        checks: [
          { id: "frame_1", status: "passed", artifactPath: "frames/f1.png", evidenceRef: "call_4dbda653e47f457ab27811aa" },
          { id: "frame_2", status: "passed", artifactPath: "frames/f1.png", evidenceRef: "fc_0897ed54a83b410085d8064151e353f3" },
        ],
      },
    });
    expect(env.verdict).toBe("ready");

    // Nonexistent IDs and nonexistent paths are STILL strictly rejected
    expect(() => createAndVerifyHandoff({
      store, role: visionRole, cwd, mandate, verdict: "ready", summary: "bad",
      observedCalls: [readCall],
      verifiedFacts: [{ claim: "fabricated", evidenceRef: "call_nonexistent_999999" }],
    })).toThrow(/Unverified verifiedFacts evidenceRef/);

    expect(() => createAndVerifyHandoff({
      store, role: visionRole, cwd, mandate, verdict: "ready", summary: "bad check",
      observedCalls: [readCall],
      verificationScope: { checked: ["c"], checks: [{ id: "c1", status: "passed", evidenceRef: "fc_fake_id_123456" }] },
    })).toThrow(/Unverified verificationScope\.checks evidenceRef/);
  });

  test("3. single-dev pre-edit acceptance draft persists to Mandate without self-preemption and is enforced on final disk", async () => {
    const cwd = makeTempDir();
    const store = makeStore(cwd);
    const roles = discoverRoles({ cwd });
    const devRole = roles.get("dev")!;
    const mandate = store.upsertMandate({ goal: "Generate concise report", acceptance: [] });

    // Conditioning prompt includes Acceptance-Draft rule only when acceptance is empty
    const condEmpty = renderConditioningBlock({ role: devRole, mandate });
    expect(condEmpty).toContain("Acceptance-Draft rule");
    const condFilled = renderConditioningBlock({ role: devRole, mandate: { ...mandate, acceptance: ["out/report.md exists"] } });
    expect(condFilled).not.toContain("Acceptance-Draft rule");

    const room = new FlowRoomManager(undefined, store, cwd);
    const flowId = room.beginFlow({ mandateId: mandate.id, goal: mandate.goal, roleChain: ["dev"] });
    let goalChangeBlocked = false;
    let missingAcceptanceBlocked = false;

    const { pi, hostCtx } = createMockOmpHarness(cwd, {
      model: { provider: "openrouter", id: "gpt-5", input: ["text", "image"] },
      async onSessionPrompt({ tools, emit }) {
        const mTool = tools.get("enhance_mandate")!;
        const handoff = tools.get("enhance_handoff")!;
        // Specialist cannot hijack Mandate goal
        const badGoal = await mTool.execute("tc-bad-goal", { action: "set", goal: "Different hijacked goal", acceptance: ["out/report.md"] });
        if (badGoal.isError) goalChangeBlocked = true;

        // Valid pre-edit acceptance draft
        const okDraft = await mTool.execute("tc-draft", {
          action: "set",
          acceptance: ["out/report.md exists", "out/report.md contains summary"],
          constraints: ["keep output concise"],
        });
        expect(okDraft.isError).not.toBe(true);

        // Wait past FlowRoomManager's 150ms steer poll interval to prove NO self-preemption occurs!
        await Bun.sleep(240);

        // Attempting ready before creating drafted out/report.md must fail machine verification
        const premature = await handoff.execute("tc-premature", { verdict: "ready", summary: "Done early" });
        if (premature.isError) missingAcceptanceBlocked = true;

        mkdirSync(path.join(cwd, "out"), { recursive: true });
        writeFileSync(path.join(cwd, "out/report.md"), "# Summary\nAll metrics verified.\n");
        await emit("tool_execution_start", { toolCallId: "tc-w", toolName: "write", input: { path: "out/report.md" } });
        await emit("tool_execution_end", { toolCallId: "tc-w", toolName: "write", input: { path: "out/report.md" }, isError: false });

        const fin = await handoff.execute("tc-fin", {
          verdict: "ready",
          summary: "Delivered out/report.md satisfying drafted acceptance criteria.",
          artifactPaths: ["out/report.md"],
          verifiedFacts: [{ claim: "out/report.md created", evidenceRef: "out/report.md" }],
        });
        expect(fin.isError).not.toBe(true);
      },
    });

    const runner = createOmpRoleSessionRunner(pi, hostCtx, undefined, roles, 0, true);
    const res = await executeRoleFlow({
      cwd, store, roles: [devRole], mandate, flowId, runner, observer: room.createObserver(),
    });
    room.finishFlow(res);

    expect(goalChangeBlocked).toBe(true);
    expect(missingAcceptanceBlocked).toBe(true);
    expect(res.status).toBe("completed");
    expect(res.finalEnvelope?.mandateRev).toBe(1);
    const savedMandate = store.getMandate(mandate.id)!;
    expect(savedMandate.rev).toBe(1);
    expect(savedMandate.acceptance).toEqual([]);
    expect(savedMandate.stageDraft?.acceptance).toEqual(["out/report.md exists", "out/report.md contains summary"]);
    expect(savedMandate.stageDraft?.constraints).toEqual(["keep output concise"]);

    const fakeWs = { cwd, store, room } as unknown as ManagedWorkspace;
    const enriched = enrichAuthoritativeFlowPayload(fakeWs, res, { flowId, mandateId: mandate.id, initialMandateRev: 1 });
    expect(enriched.acceptance).toEqual(["out/report.md exists", "out/report.md contains summary"]);
    expect(enriched.revisedInFlight).toBeUndefined();
    expect(enriched.revisionNotice).toBeUndefined();
  });

  test("4. text-only visual consultation gate blocks uninspected visual ready, allows vision-consulted & multimodal & code-only", async () => {
    const cwd = makeTempDir();
    mkdirSync(path.join(cwd, "out"), { recursive: true });
    const store = makeStore(cwd);
    const roles = discoverRoles({ cwd });
    const devRole = roles.get("dev")!;
    const mandate = store.upsertMandate({ goal: "Render poster image" });

    const before = snapshotWorkspace(cwd);
    writeFileSync(path.join(cwd, "out/poster.png"), "PNG-IMAGE-DATA");
    const after = snapshotWorkspace(cwd);
    const writeCall: ObservedToolCall = {
      toolCallId: "tc-w-png", toolName: "write", isError: false, touchedPaths: ["out/poster.png"], timestamp: new Date().toISOString(),
    };

    // Text-only with vision consultant available -> BLOCKED from ready without vision consultation
    expect(() => createAndVerifyHandoff({
      store, role: devRole, cwd, mandate, verdict: "ready", summary: "Rendered poster",
      baselineSnapshot: before, afterSnapshot: after, observedCalls: [writeCall],
      visionCapable: false, hasVisionConsultant: true, consultations: [],
    })).toThrow(/text-only model \(visionCapable=false\).*(?:without|lack) a completed "vision" consultation/);

    // Text-only submitting verdict="blocked" -> ALLOWED
    const blockedEnv = createAndVerifyHandoff({
      store, role: devRole, cwd, mandate, verdict: "blocked", summary: "Cannot verify visual output without vision",
      baselineSnapshot: before, afterSnapshot: after, observedCalls: [writeCall],
      visionCapable: false, hasVisionConsultant: true, consultations: [],
    });
    expect(blockedEnv.verdict).toBe("blocked");

    // Text-only after completed vision consultation -> ALLOWED & consultations recorded
    const posterSha = hashFileSync(path.join(cwd, "out/poster.png"))!.sha256;
    const consultedEnv = createAndVerifyHandoff({
      store, role: devRole, cwd, mandate, verdict: "ready", summary: "Poster verified by vision",
      baselineSnapshot: before, afterSnapshot: after, observedCalls: [writeCall],
      visionCapable: false, hasVisionConsultant: true,
      consultations: [{ targetRole: "vision", handoffId: "h-vis-1", verdict: "ready", inspectedPaths: ["out/poster.png"], inspectedFiles: [{ path: "out/poster.png", sha256: posterSha }], returnedAt: "2026-11-30T10:00:00Z" }],
    });
    expect(consultedEnv.verdict).toBe("ready");
    expect(consultedEnv.consultations?.[0]?.handoffId).toBe("h-vis-1");

    // Multimodal (visionCapable: true) -> ALLOWED directly without vision consultation
    const multiEnv = createAndVerifyHandoff({
      store, role: devRole, cwd, mandate, verdict: "ready", summary: "Direct visual check",
      baselineSnapshot: before, afterSnapshot: after, observedCalls: [writeCall],
      visionCapable: true, hasVisionConsultant: true, consultations: [],
    });
    expect(multiEnv.verdict).toBe("ready");

    // Text-only producing pure code file (non-visual) -> ALLOWED without vision consultation
    const beforeCode = snapshotWorkspace(cwd);
    mkdirSync(path.join(cwd, "src"), { recursive: true });
    writeFileSync(path.join(cwd, "src/util.ts"), "export const x = 1;\n");
    const codeEnv = createAndVerifyHandoff({
      store, role: devRole, cwd, mandate, verdict: "ready", summary: "Added src/util.ts",
      baselineSnapshot: beforeCode, observedCalls: [{ toolCallId: "tc-code", toolName: "write", isError: false, touchedPaths: ["src/util.ts"], timestamp: new Date().toISOString() }],
      visionCapable: false, hasVisionConsultant: true, consultations: [],
    });
    expect(codeEnv.verdict).toBe("ready");

    // End-to-end via createOmpRoleSessionRunner: text-only dev blocked until live vision consultation succeeds
    const e2eCwd = makeTempDir("omp-p28-vis-e2e-");
    const e2eStore = makeStore(e2eCwd);
    const e2eRoles = discoverRoles({ cwd: e2eCwd });
    const e2eMandate = e2eStore.upsertMandate({ goal: "Generate visual frame and verify" });
    let blockedBeforeConsult = false;
    const { pi, hostCtx } = createMockOmpHarness(e2eCwd, {
      model: { provider: "openrouter", id: "gpt-text-only", input: ["text"] },
      visionModel: { provider: "openrouter", id: "gpt-vision", input: ["text", "image"] },
      async onSessionPrompt({ roleHint, tools, emit }) {
        const handoff = tools.get("enhance_handoff")!;
        if (roleHint === "dev") {
          mkdirSync(path.join(e2eCwd, "out"), { recursive: true });
          writeFileSync(path.join(e2eCwd, "out/frame.png"), "PNG-E2E");
          await emit("tool_execution_start", { toolCallId: "tc-w-e2e", toolName: "write", input: { path: "out/frame.png" } });
          await emit("tool_execution_end", { toolCallId: "tc-w-e2e", toolName: "write", input: { path: "out/frame.png" }, isError: false });
          const attempt1 = await handoff.execute("tc-try1", { verdict: "ready", summary: "Rendered frame", artifactPaths: ["out/frame.png"] });
          if (attempt1.isError && String(attempt1.content?.[0]?.text ?? "").includes("visionCapable=false")) blockedBeforeConsult = true;
          const del = await handoff.execute("tc-consult", { verdict: "ready", toTarget: "vision", delegateNow: true, summary: "Check out/frame.png", artifactPaths: ["out/frame.png"] });
          expect(del.isError).not.toBe(true);
          const attempt2 = await handoff.execute("tc-try2", { verdict: "ready", summary: "Verified via vision", artifactPaths: ["out/frame.png"] });
          expect(attempt2.isError).not.toBe(true);
        } else if (roleHint === "vision") {
          await emit("tool_execution_start", { toolCallId: "call_v_e2e|fc_v_e2e", toolName: "read", input: { path: "out/frame.png" } });
          await emit("tool_execution_end", { toolCallId: "call_v_e2e|fc_v_e2e", toolName: "read", input: { path: "out/frame.png" }, isError: false });
          await handoff.execute("tc-v-ok", { verdict: "ready", summary: "Looks sharp", artifactPaths: ["out/frame.png"], verifiedFacts: [{ claim: "checked", evidenceRef: "fc_v_e2e" }] });
        }
      },
    });
    const e2eStep = await executeRoleStep({
      cwd: e2eCwd, store: e2eStore, role: e2eRoles.get("dev")!, mandate: e2eMandate,
      upstreamHandoff: null, toTarget: "user", flowId: "flow-p28-vis",
      runner: createOmpRoleSessionRunner(pi, hostCtx, undefined, e2eRoles, 0, true),
    });
    expect(blockedBeforeConsult).toBe(true);
    expect(e2eStep.ok).toBe(true);
    if (!e2eStep.ok) return;
    const e2eRoom = new FlowRoomManager(undefined, e2eStore, e2eCwd);
    const enrichedVis = enrichAuthoritativeFlowPayload({ cwd: e2eCwd, store: e2eStore, room: e2eRoom } as unknown as ManagedWorkspace, { status: "completed", finalEnvelope: e2eStep.envelope }, { mandateId: e2eMandate.id });
    expect((enrichedVis.consultations as Array<{ targetRole: string; inspectedPaths: string[] }>)?.[0]?.targetRole).toBe("vision");
    expect((enrichedVis.consultations as Array<{ targetRole: string; inspectedPaths: string[] }>)?.[0]?.inspectedPaths).toEqual(["out/frame.png"]);
  });

  test("5. creative candidate preservation surfaces candidateComparison and warns with baselineSha256 on in-place overwrite", () => {
    const cwd = makeTempDir();
    mkdirSync(path.join(cwd, "out"), { recursive: true });
    writeFileSync(path.join(cwd, "out/final.mp4"), "ORIGINAL-MP4-BYTES-V1");
    const origSha = hashFileSync(path.join(cwd, "out/final.mp4"))!.sha256;

    const store = makeStore(cwd);
    const roles = discoverRoles({ cwd });
    const devRole = roles.get("dev")!;
    const room = new FlowRoomManager(undefined, store, cwd);

    // Case A: Preserve original final.mp4 & render candidate final-candidate-v2.mp4
    const mA = store.upsertMandate({ goal: "画面太暗，调亮一点给候选版本对比" });
    const beforeA = snapshotWorkspace(cwd);
    writeFileSync(path.join(cwd, "out/final-candidate-v2.mp4"), "BRIGHTER-MP4-BYTES-V2");
    const candSha = hashFileSync(path.join(cwd, "out/final-candidate-v2.mp4"))!.sha256;
    const envA = createAndVerifyHandoff({
      store, role: devRole, cwd, mandate: mA, verdict: "ready",
      summary: "Preserved out/final.mp4 and generated out/final-candidate-v2.mp4",
      baselineSnapshot: beforeA,
      observedCalls: [{ toolCallId: "tc-cand", toolName: "bash", command: "ffmpeg ...", exitCode: 0, isError: false, touchedPaths: ["out/final-candidate-v2.mp4"], timestamp: new Date().toISOString() }],
    });
    expect(envA.openRisks.some((r) => r.includes("overwritten in place"))).toBe(false);
    const fakeWs = { cwd, store, room } as unknown as ManagedWorkspace;
    const enrichedA = enrichAuthoritativeFlowPayload(fakeWs, { status: "completed", finalEnvelope: envA }, { mandateId: mA.id });
    const comp = enrichedA.candidateComparison as { preservedOriginals: Array<{ path: string; sha256: string }>; candidates: Array<{ path: string; sha256: string }> } | undefined;
    expect(comp).toBeDefined();
    expect(comp!.preservedOriginals).toEqual([expect.objectContaining({ path: "out/final.mp4", sha256: origSha })]);
    expect(comp!.candidates).toEqual([expect.objectContaining({ path: "out/final-candidate-v2.mp4", sha256: candSha })]);

    // Case B: Overwrite out/final.mp4 in place without explicit replace-in-place instruction -> openRisks warning with original baselineSha256
    const beforeB = snapshotWorkspace(cwd);
    writeFileSync(path.join(cwd, "out/final.mp4"), "OVERWRITTEN-MP4-BYTES");
    const envB = createAndVerifyHandoff({
      store, role: devRole, cwd, mandate: mA, verdict: "ready",
      summary: "Updated final.mp4",
      baselineSnapshot: beforeB,
      observedCalls: [{ toolCallId: "tc-ow", toolName: "bash", command: "ffmpeg ...", exitCode: 0, isError: false, touchedPaths: ["out/final.mp4"], timestamp: new Date().toISOString() }],
    });
    expect(envB.openRisks.some((r) => r.includes('out/final.mp4') && r.includes(`baselineSha256=${origSha}`))).toBe(true);

    // Case C: Explicit replace-in-place mandate -> NO overwrite warning
    const mC = store.upsertMandate({ goal: "直接覆写原文件 out/final.mp4" });
    const beforeC = snapshotWorkspace(cwd);
    writeFileSync(path.join(cwd, "out/final.mp4"), "EXPLICIT-REPLACE-MP4-BYTES");
    const envC = createAndVerifyHandoff({
      store, role: devRole, cwd, mandate: mC, verdict: "ready",
      summary: "Explicitly replaced final.mp4 in place",
      baselineSnapshot: beforeC,
      observedCalls: [{ toolCallId: "tc-ow2", toolName: "bash", command: "ffmpeg ...", exitCode: 0, isError: false, touchedPaths: ["out/final.mp4"], timestamp: new Date().toISOString() }],
    });
    expect(envC.openRisks.some((r) => r.includes("overwritten in place"))).toBe(false);
  });
});

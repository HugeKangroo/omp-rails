import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hashFileExactSync, snapshotWorkspace } from "../../src/core/fs.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { FlowGraphSpec, ObservedToolCall, RoleSpec } from "../../src/core/types.ts";
import { verifyFinalFlowContracts } from "../../src/flow/board.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { backupProtectedMediaBaselines, hasOriginalMediaProtectionIntent } from "../../src/flow/media-check.ts";
import { executeRoleFlow } from "../../src/flow/orchestrator.ts";
import { FlowRoomManager } from "../../src/flow/state.ts";
import { enrichAuthoritativeFlowPayload } from "../../src/omp/flow-delivery.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { buildStageCompanionTools, registerEnhanceTools } from "../../src/omp/tools.ts";
import type { ManagedWorkspace } from "../../src/omp/workspace.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const tempDirs: string[] = [];
const stores: EnhanceStore[] = [];
const hubs: Array<{ disposeAll(): void }> = [];

function makeTmp(prefix = "omp-p30-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStore(cwd: string): EnhanceStore {
  const s = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
  stores.push(s);
  return s;
}

function writePpm(filePath: string, rgb: [number, number, number]): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const [r, g, b] = rgb;
  writeFileSync(filePath, `P3\n2 2\n255\n${`${r} ${g} ${b} `.repeat(4).trim()}\n`, "utf8");
}

function ffmpegAvailable(): boolean {
  return spawnSync("ffmpeg", ["-version"], { encoding: "utf8" }).status === 0;
}

function makeSolidMp4(outPath: string, color: "blue" | "red" | "green"): void {
  const r = spawnSync("ffmpeg", [
    "-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=64x48:d=0.5:r=10`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", outPath,
  ], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg failed creating ${color} mp4: ${r.stderr}`);
}

function makeSolidPng(outPath: string, color: "blue" | "red" | "green"): void {
  const r = spawnSync("ffmpeg", [
    "-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=64x48:d=0.1:r=1`,
    "-frames:v", "1", outPath,
  ], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg failed creating ${color} png: ${r.stderr}`);
}

function extractFramePng(videoPath: string, outPath: string): void {
  const r = spawnSync("ffmpeg", [
    "-v", "error", "-y", "-i", videoPath, "-frames:v", "1", outPath,
  ], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg failed extracting frame: ${r.stderr}`);
}

function createMockOmpHarness(
  cwd: string,
  opts: {
    model: { provider: string; id: string; input: string[] };
    visionModel?: { provider: string; id: string; input: string[] };
    onSessionPrompt: (ctx: {
      roleHint: string; tools: Map<string, any>;
      emit: (event: string, payload: any) => Promise<void>;
    }) => Promise<void>;
  },
) {
  const hostCtx = {
    cwd, model: opts.model,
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
        const emit = async (event: string, payload: any) => {
          for (const fn of handlers.get(event) ?? []) await fn(payload);
        };
        const session: any = {
          messages: [] as any[],
          getLastAssistantText: () => "ok",
          getLastAssistantMessage: () => null,
          abort: async () => {},
          steer: async () => {},
          dispose: async () => {},
          prompt: async () => { await opts.onSessionPrompt({ roleHint, tools, emit }); },
        };
        return { session };
      },
    },
  };
  return { pi, hostCtx };
}

afterEach(() => {
  while (hubs.length > 0) { try { hubs.pop()!.disposeAll(); } catch {} }
  while (stores.length > 0) { try { stores.pop()!.close(); } catch {} }
  while (tempDirs.length > 0) { try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch {} }
});

describe("Phase 30 (review-0d5a6d3) — Unified Mandate Ownership, Online Window-B Settlement, Linear Parity, Video Pixel Provenance & Protection", () => {
  test("P1-1: Window-B remote steer(wait=true) exceeding wait timeout stays subscribed online (even hasUI=false), wakes once on rev-2 settlement, and reopen sends 0 duplicates", async () => {
    const cwd = makeTmp("omp-p30-p1-1-");
    const globalDir = makeTmp("omp-p30-p1-1-g-");
    const lockPath = path.join(makeTmp("omp-p30-p1-1-l-"), "lock.json");
    writeFileSync(lockPath, JSON.stringify({ settings: { "omp-enhance": { flowRoutingMode: "auto", supervisorEnabled: false } } }));

    let stageStarted!: () => void;
    const stageStartedP = new Promise<void>((r) => { stageStarted = r; });
    let releaseRev2!: () => void;
    const releaseRev2P = new Promise<void>((r) => { releaseRev2 = r; });
    let runs = 0;

    const makeWin = (remoteWaitTimeoutMs?: number) => {
      const tools = new Map<string, any>();
      const sent: Array<{ msg: any; opts: any }> = [];
      const pi: any = {
        cwd,
        registerTool: (t: any) => tools.set(t.name, t),
        getAllTools: () => [{ name: "read" }, { name: "write" }, { name: "bash" }],
        sendMessage: (msg: any, opts: any) => { sent.push({ msg, opts }); return true; },
      };
      const hub = createWorkspaceHub(pi, {
        globalRolesDir: globalDir, pluginLockPath: lockPath,
        ...(remoteWaitTimeoutMs ? { remoteWaitTimeoutMs } : {}),
        runnerFactory: () => ({
          async runRoleTurn(stepCtx) {
            runs += 1;
            if (runs === 1) {
              stageStarted();
              for (let i = 0; i < 60; i++) {
                if (stepCtx.store.getMandate(stepCtx.mandate.id)!.rev > stepCtx.mandate.rev) {
                  return { envelope: null, observedCalls: [], assistantText: "", usage: null, preemptedForRevision: true };
                }
                await Bun.sleep(15);
              }
            }
            await releaseRev2P;
            const b = snapshotWorkspace(stepCtx.cwd);
            writeFileSync(path.join(stepCtx.cwd, "diag.md"), "Timecoded diagnosis.\n");
            const call: ObservedToolCall = { toolCallId: "tc-d", toolName: "write", isError: false, touchedPaths: ["diag.md"], timestamp: new Date().toISOString() };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "ready", summary: "Delivered rev-2 diag.md",
              baselineSnapshot: b, observedCalls: [call], artifactPaths: ["diag.md"],
            });
            return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
          },
        }),
      });
      hubs.push(hub);
      registerEnhanceTools(pi, hub);
      return { hub, tools, sent };
    };

    const winA = makeWin();
    const winB = makeWin(80); // 80ms sync wait timeout to deterministically cross deadline!
    const ctxA = { cwd, hasUI: false, sessionManager: { getSessionId: () => "sess-win-A", getEntries: () => [] }, isProjectTrusted: () => true };
    const ctxB = { cwd, hasUI: false, sessionManager: {
      getSessionId: () => "sess-win-B", getEntries: () => winB.sent.map(({ msg }) => ({ type: "custom_message", ...msg })),
      getSessionFile: () => path.join(cwd, "win-b.jsonl"),
      flush: () => writeFileSync(path.join(cwd, "win-b.jsonl"), winB.sent.map(({ msg }) => JSON.stringify({ type: "custom_message", ...msg })).join("\n") + "\n"),
    }, isProjectTrusted: () => true };
    await winA.hub.getWorkspace(ctxA).applyActiveRole("coordinator", ctxA, true);
    await winB.hub.getWorkspace(ctxB).applyActiveRole("coordinator", ctxB, true);

    const startP = winA.tools.get("enhance_flow_start")!.execute("start-a", { roles: ["dev"], goal: "Blue cut", wait: true }, undefined, undefined, ctxA);
    await stageStartedP;

    // Window B steers with wait=true and hits the 80ms sync timeout while Window A is still executing rev 2!
    winB.hub.inputSync.observeHostTurnEvent("sess-win-B", "message_end", { message: { role: "user", content: "Switch to diag only" } }, ctxB);
    const steerOut = JSON.parse((await winB.tools.get("enhance_flow_steer")!.execute("steer-b", {
      steerMode: "revise", message: "Switch to diag only", goal: "Red diagnosis", acceptance: ["diag.md exists"], wait: true,
    }, undefined, undefined, ctxB)).content[0].text);
    expect(steerOut.waitTimedOut).toBe(true);
    expect(steerOut.deliveryState).toBe("watching_remote_settlement");
    expect(steerOut.mandateRev).toBe(2);

    // Release Window A's rev-2 completion AFTER Window B timed out, while Window B stays online (hasUI=false RPC mode)!
    await Bun.sleep(60);
    releaseRev2();
    const startRes = JSON.parse((await startP).content[0].text);
    expect(startRes.status).toBe("completed");
    expect(startRes.mandateRev).toBe(2);

    // Window B MUST receive the online rev-2 settlement event with triggerTurn=true automatically!
    for (let i = 0; i < 30 && !winB.sent.some((e) => e.msg?.customType === "omp-enhance-flow-event"); i++) await Bun.sleep(40);
    const bEvent = winB.sent.find((e) => e.msg?.customType === "omp-enhance-flow-event");
    expect(bEvent).toBeDefined();
    expect(bEvent!.opts?.triggerTurn).toBe(true);
    expect(bEvent!.msg.content).toContain("rev=2");
    expect(bEvent!.msg.content).toContain("Red diagnosis");

    // Reopening Window B's session MUST NOT emit a duplicate event (outbox already confirmed delivered)!
    const winBReopen = makeWin(80);
    await winBReopen.hub.getWorkspace(ctxB).applyActiveRole("coordinator", ctxB, true);
    expect(winBReopen.hub.replayUndeliveredSettlements(ctxB)).toBe(0);
    expect(winBReopen.sent.filter((e) => e.msg?.customType === "omp-enhance-flow-event")).toHaveLength(0);
  });

  test("P1-2 & P1-3: unified mandate ownership blocks stale dispatch-role stage, foreground specialist overwrite, and foreground consultation leak; multi-criterion per-path acceptance & checklist handback work", async () => {
    // 2a: Custom dispatch=true role (coordinator) pinned to blue rev 1 CANNOT overwrite Window-2 red rev 2!
    const cwdA = makeTmp("omp-p30-own-a-");
    const store1 = makeStore(cwdA), store2 = makeStore(cwdA);
    const rolesA = discoverRoles({ cwd: cwdA });
    const coordRole = rolesA.get("coordinator")!;
    expect(coordRole.permissions.dispatch).toBe(true);
    const blue = store1.upsertMandate({ goal: "blue", acceptance: ["blue.md"], constraints: ["keep blue"] });
    const coordStageTools = buildStageCompanionTools({}, {
      cwd: cwdA, store: store1, role: coordRole, mandate: blue, epistemicItems: [], upstreamHandoff: null,
      toTarget: "user", conditioningPrompt: "", taskPrompt: "",
    }, undefined as any);
    const coordMandateTool = coordStageTools.find((t) => t.name === "enhance_mandate")!;
    store2.reviseMandate({ mandateId: blue.id, goal: "red", acceptance: ["red.md"], constraints: ["only red"], sourceSessionId: "win-2" });

    const lateCoord = await coordMandateTool.execute("tc-late-coord", { action: "set", acceptance: ["blue-check.md"] });
    expect(lateCoord.isError).toBe(true);
    expect(JSON.parse(lateCoord.content[0].text).conflict).toBe(true);
    const afterRed = store2.getMandate(blue.id)!;
    expect(afterRed.rev).toBe(2);
    expect(afterRed.goal).toBe("red");
    expect(afterRed.acceptance).toEqual(["red.md"]);

    // 2b + 2c + 2d: Foreground /role dev --foreground: cannot wipe user constraints/acceptance, catches late write, and foreground vision consultation stays consultation_local with get + handback!
    const cwdFg = makeTmp("omp-p30-own-fg-");
    writePpm(path.join(cwdFg, "ref.ppm"), [255, 0, 0]);
    const registered = new Map<string, any>();
    let visionGetRes: any = null;
    const mockH = createMockOmpHarness(cwdFg, {
      model: { provider: "openrouter", id: "deepseek-text", input: ["text"] },
      visionModel: { provider: "openrouter", id: "qwen-vl", input: ["text", "image"] },
      async onSessionPrompt({ roleHint, tools, emit }) {
        if (roleHint === "vision") {
          const m = tools.get("enhance_mandate")!, h = tools.get("enhance_handoff")!;
          const setOut = await m.execute("v-set", { action: "set", acceptance: ["inspect incoming reference"] });
          expect(JSON.parse(setOut.content[0].text).scope).toBe("consultation_local");
          visionGetRes = JSON.parse((await m.execute("v-get", { action: "get" })).content[0].text);
          await emit("tool_execution_start", { toolCallId: "v-r1", toolName: "read", input: { path: "ref.ppm" } });
          await emit("tool_execution_end", { toolCallId: "v-r1", toolName: "read", input: { path: "ref.ppm" }, isError: false });
          await h.execute("v-h", { verdict: "ready", summary: "Reference is pure red", artifactPaths: ["ref.ppm"], openRisks: ["only 1 frame sampled"] });
        }
      },
    });
    const fgPi: any = {
      ...mockH.pi,
      registerTool: (t: any) => registered.set(t.name, t),
    };
    const hub = createWorkspaceHub(fgPi, { globalRolesDir: makeTmp("omp-p30-own-fg-g-") });
    hubs.push(hub);
    registerEnhanceTools(fgPi, hub);
    const fgCtx: any = {
      ...mockH.hostCtx, hasUI: false,
      sessionManager: { getSessionId: () => "fg-s1", getEntries: () => [] }, isProjectTrusted: () => true,
    };
    const ws = hub.getWorkspace(fgCtx);
    const fgMandate = ws.store.upsertMandate({
      goal: "Deliver release/proof.md", acceptance: ["Deliver release/proof.md"], constraints: ["Keep v1 intact"], sessionId: "fg-s1",
    });
    await ws.applyActiveRole("dev", fgCtx, true);
    ws.trackers.get("fg-s1").beginTurn(cwdFg, false);

    // Foreground dev attempts to overwrite acceptance with notes.txt and clear constraints -> saved ONLY as stage_draft; user constraints/acceptance untouched!
    const fgSet = JSON.parse((await registered.get("enhance_mandate")!.execute("fg-m1", {
      action: "set", acceptance: ["notes.txt"], constraints: [], reason: "add scratch note check",
    }, undefined, undefined, fgCtx)).content[0].text);
    expect(fgSet.scope).toBe("stage_draft");
    expect(fgSet.mandate.rev).toBe(1);
    expect(fgSet.mandate.acceptance).toEqual(["Deliver release/proof.md"]);
    expect(fgSet.mandate.constraints).toEqual(["Keep v1 intact"]);
    expect(fgSet.stageDraft.reason).toBe("add scratch note check");

    writeFileSync(path.join(cwdFg, "notes.txt"), "only notes\n");
    const badReady = await registered.get("enhance_handoff")!.execute("fg-h1", { verdict: "ready", summary: "Done with notes.txt" }, undefined, undefined, fgCtx);
    expect(badReady.isError).toBe(true);
    expect(badReady.content[0].text).toContain("release/proof.md");

    // Foreground delegated vision stays consultation_local, returns localChecklist in get & handback, and does NOT mutate stageDraft!
    const fgDel = JSON.parse((await registered.get("enhance_handoff")!.execute("fg-del", {
      verdict: "ready", toTarget: "vision", delegateNow: true, summary: "Check ref.ppm", artifactPaths: ["ref.ppm"],
    }, undefined, undefined, fgCtx)).content[0].text);
    expect(visionGetRes.scope).toBe("consultation_local");
    expect(visionGetRes.localChecklist.acceptance).toEqual(["inspect incoming reference"]);
    expect(fgDel.consultation.localChecklist.acceptance).toEqual(["inspect incoming reference"]);
    expect(fgDel.consultation.observations.some((o: string) => o.includes("Reference is pure red"))).toBe(true);
    expect(fgDel.consultation.uncoveredItems).toContain("only 1 frame sampled");
    expect(ws.store.getMandate(fgMandate.id)!.stageDraft?.acceptance).toEqual(["notes.txt"]); // NOT polluted by vision!

    // Late write from foreground dev after Window-2 SQLite connection revises mandate to rev 2 -> CONFLICT!
    const extStore = makeStore(cwdFg);
    extStore.reviseMandate({ mandateId: fgMandate.id, goal: "Red rev 2", acceptance: ["red.txt"], sourceSessionId: "win-2" });
    const fgLate = await registered.get("enhance_mandate")!.execute("fg-late", { action: "set", acceptance: ["stale.txt"] }, undefined, undefined, fgCtx);
    expect(fgLate.isError).toBe(true);
    expect(JSON.parse(fgLate.content[0].text).conflict).toBe(true);
    expect(extStore.getMandate(fgMandate.id)!.rev).toBe(2);

    // 3: Multi-criterion per-path acceptance — user "Deliver swatch.ppm" + dev draft "Deliver swatch.ppm with four pure red pixels."
    const cwdC = makeTmp("omp-p30-multi-");
    const storeC = makeStore(cwdC), devRole = discoverRoles({ cwd: cwdC }).get("dev")!;
    const mC = storeC.upsertMandate({ goal: "Deliver swatch", acceptance: ["Deliver swatch.ppm"] });
    storeC.saveMandateStageDraft({ mandateId: mC.id, baseRev: 1, authorRole: "dev", acceptance: ["Deliver swatch.ppm with four pure red pixels."], reason: "enforce exact RGB" });
    const mUpdated = storeC.getMandate(mC.id)!;
    const snapC = snapshotWorkspace(cwdC);
    writePpm(path.join(cwdC, "swatch.ppm"), [0, 0, 255]); // BLUE swatch!
    const wCall: ObservedToolCall = { toolCallId: "tc-sw", toolName: "write", isError: false, touchedPaths: ["swatch.ppm"], timestamp: new Date().toISOString() };
    expect(() => createAndVerifyHandoff({
      store: storeC, role: devRole, cwd: cwdC, mandate: mUpdated, verdict: "ready", summary: "Wrote swatch.ppm",
      baselineSnapshot: snapC, observedCalls: [wCall],
    })).toThrow(/failed PPM pixel color check.*pure red/);
    expect(verifyFinalFlowContracts({ cwd: cwdC, mandate: mUpdated, roles: [devRole], finalEnvelope: null })).toMatch(/pure red/);

    // Narrowing draft records droppedAcceptance in stageDraft.history!
    const narrowed = storeC.saveMandateStageDraft({ mandateId: mC.id, baseRev: 1, authorRole: "dev", acceptance: ["Deliver swatch.ppm"] });
    expect(narrowed.draft.history?.length).toBe(2);
    expect(narrowed.draft.history?.[1]?.droppedAcceptance).toEqual(["Deliver swatch.ppm with four pure red pixels."]);

    // Restoring red criterion + writing RED swatch passes both handoff & final disk check!
    storeC.saveMandateStageDraft({ mandateId: mC.id, baseRev: 1, authorRole: "dev", acceptance: ["Deliver swatch.ppm with four pure red pixels."], reason: "re-verify red" });
    writePpm(path.join(cwdC, "swatch.ppm"), [255, 0, 0]);
    const okEnv = createAndVerifyHandoff({
      store: storeC, role: devRole, cwd: cwdC, mandate: storeC.getMandate(mC.id)!, verdict: "ready", summary: "Red swatch verified",
      baselineSnapshot: snapC, observedCalls: [wCall],
    });
    expect(okEnv.verdict).toBe("ready");
    expect(verifyFinalFlowContracts({ cwd: cwdC, mandate: storeC.getMandate(mC.id)!, roles: [devRole], finalEnvelope: okEnv })).toBeNull();
  });

  test("P1-4: linear author -> finisher chain matches DAG parity without requiring final.md during author intermediate handoff", async () => {
    const makePair = (cwd: string): [RoleSpec, RoleSpec] => {
      const base = discoverRoles({ cwd }).get("dev")!;
      return [
        { ...base, id: "author", name: "Author", description: "Writes draft.md" },
        { ...base, id: "finisher", name: "Finisher", description: "Writes final.md" },
      ];
    };
    const runRunner = (skipFinal = false) => ({
      async runRoleTurn(stepCtx: any) {
        const b = snapshotWorkspace(stepCtx.cwd);
        const rel = stepCtx.role.id === "author" ? "draft.md" : "final.md";
        const calls: ObservedToolCall[] = [];
        if (!(skipFinal && rel === "final.md")) {
          writeFileSync(path.join(stepCtx.cwd, rel), `content from ${stepCtx.role.id}\n`);
          calls.push({ toolCallId: `tc-${stepCtx.role.id}`, toolName: "write", isError: false, touchedPaths: [rel], timestamp: new Date().toISOString() });
        } else {
          calls.push({ toolCallId: `tc-r-${stepCtx.role.id}`, toolName: "read", isError: false, touchedPaths: ["draft.md"], timestamp: new Date().toISOString() });
        }
        const env = createAndVerifyHandoff({
          store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
          toTarget: stepCtx.toTarget, nodeId: stepCtx.nodeId, nodeAcceptance: stepCtx.nodeAcceptance,
          isFinalContractStage: stepCtx.isFinalContractStage,
          verdict: "ready", summary: `Finished ${rel}`, baselineSnapshot: b, observedCalls: calls,
        });
        return { envelope: env, observedCalls: calls, assistantText: "ok", usage: null };
      },
    });

    // Linear chain succeeds!
    const cwdLin = makeTmp("omp-p30-lin-");
    const storeLin = makeStore(cwdLin);
    const [authorL, finisherL] = makePair(cwdLin);
    const mLin = storeLin.upsertMandate({ goal: "Draft then finalize", acceptance: ["final.md exists"] });
    const linRes = await executeRoleFlow({ cwd: cwdLin, store: storeLin, roles: [authorL, finisherL], mandate: mLin, runner: runRunner(false) });
    expect(linRes.status).toBe("completed");
    expect(linRes.steps.map((s) => s.roleId)).toEqual(["author", "finisher"]);

    // DAG with identical roles & mandate succeeds identically!
    const cwdDag = makeTmp("omp-p30-dag-");
    const storeDag = makeStore(cwdDag);
    const [authorD, finisherD] = makePair(cwdDag);
    const rolesMap = new Map<string, RoleSpec>([[authorD.id, authorD], [finisherD.id, finisherD]]);
    const mDag = storeDag.upsertMandate({ goal: "Draft then finalize", acceptance: ["final.md exists"] });
    const spec: FlowGraphSpec = {
      version: 1, goal: mDag.goal,
      nodes: [
        { id: "author", kind: "role", role: "author", dependsOn: [], brief: { owns: "Write draft.md", acceptance: ["draft.md exists"] } },
        { id: "finisher", kind: "role", role: "finisher", dependsOn: ["author"], brief: { owns: "Write final.md", acceptance: ["final.md exists"] } },
      ],
      policies: { maxConcurrency: 1, maxRepairRounds: 0, workspaceStrategy: "inherit_only", pauseOnWaitingInput: "branch_only", enableSessionReuse: false },
    };
    const dagRes = await executeFlowGraph({
      cwd: cwdDag, store: storeDag, flowId: "flow-p30-dag", mandate: mDag, spec,
      validation: validateFlowGraph({ spec, roles: rolesMap, isGitRepo: false }), roles: rolesMap, runner: runRunner(false),
    });
    expect(dagRes.status).toBe("completed");

    // Negative control: finisher skipping final.md MUST fail in linear chain!
    const cwdNeg = makeTmp("omp-p30-lin-neg-");
    const storeNeg = makeStore(cwdNeg);
    const [authorN, finisherN] = makePair(cwdNeg);
    const mNeg = storeNeg.upsertMandate({ goal: "Draft then finalize", acceptance: ["final.md exists"] });
    await expect(executeRoleFlow({ cwd: cwdNeg, store: storeNeg, roles: [authorN, finisherN], mandate: mNeg, runner: runRunner(true) }))
      .rejects.toThrow(/Missing required deliverable "final\.md"/);
  });

  test("P1-5: real blue MP4 rejects unrelated red PNG, accepts pixel-matched blue sample (including /tmp persisted sample), rejects post-review swap, and aligns gate to claims vs tech metadata", async () => {
    if (!ffmpegAvailable()) return;
    const cwd = makeTmp("omp-p30-vid-");
    const extTmp = makeTmp("omp-p30-ext-");
    makeSolidMp4(path.join(cwd, "candidate.mp4"), "blue");
    makeSolidPng(path.join(cwd, "reference.png"), "red");
    extractFramePng(path.join(cwd, "candidate.mp4"), path.join(cwd, "sample.png"));
    extractFramePng(path.join(cwd, "candidate.mp4"), path.join(extTmp, "ext_blue.png"));

    const roles = discoverRoles({ cwd });
    const devRole = roles.get("dev")!;
    const runCase = async (mode: "red-ref" | "blue-sample" | "ext-tmp-sample" | "swap-green") => {
      const cDir = makeTmp(`omp-p30-v-${mode}-`);
      const s = makeStore(cDir);
      const m = s.upsertMandate({ goal: "Render blue candidate.mp4" });
      makeSolidPng(path.join(cDir, "reference.png"), "red");
      const extCopy = path.join(makeTmp("omp-p30-ext2-"), "ext_frame.png");
      if (mode === "ext-tmp-sample") extractFramePng(path.join(cwd, "candidate.mp4"), extCopy);
      let finalHandoffRes: any = null;
      const h = createMockOmpHarness(cDir, {
        model: { provider: "openrouter", id: "deepseek-text", input: ["text"] },
        visionModel: { provider: "openrouter", id: "qwen-vl", input: ["text", "image"] },
        async onSessionPrompt({ roleHint, tools, emit }) {
          const handoff = tools.get("enhance_handoff")!;
          if (roleHint === "dev") {
            makeSolidMp4(path.join(cDir, "candidate.mp4"), "blue");
            if (mode === "blue-sample" || mode === "swap-green") extractFramePng(path.join(cDir, "candidate.mp4"), path.join(cDir, "sample.png"));
            await emit("tool_execution_start", { toolCallId: "tc-ff", toolName: "bash", input: { command: "ffmpeg render candidate.mp4" } });
            await emit("tool_execution_end", { toolCallId: "tc-ff", toolName: "bash", input: { command: "ffmpeg render candidate.mp4" }, isError: false });
            await handoff.execute("tc-del", {
              verdict: "ready", toTarget: "vision", delegateNow: true,
              summary: "Inspect candidate.mp4", artifactPaths: ["candidate.mp4"],
            });
            if (mode === "ext-tmp-sample") unlinkSync(extCopy); // Delete /tmp file AFTER vision read it — storedPath in .omp-enhance/consult-samples must still verify!
            if (mode === "swap-green") makeSolidMp4(path.join(cDir, "candidate.mp4"), "green");
            finalHandoffRes = await handoff.execute("tc-fin", { verdict: "ready", summary: "Delivered candidate.mp4", artifactPaths: ["candidate.mp4"] });
          } else if (roleHint === "vision") {
            const readTarget = mode === "red-ref" ? "reference.png" : (mode === "ext-tmp-sample" ? extCopy : "sample.png");
            await emit("tool_execution_start", { toolCallId: "v-r", toolName: "read", input: { path: readTarget } });
            await emit("tool_execution_end", { toolCallId: "v-r", toolName: "read", input: { path: readTarget }, isError: false });
            await handoff.execute("v-fin", { verdict: "ready", summary: `Inspected ${readTarget}` });
          }
        },
      });
      const res = await executeRoleFlow({ cwd: cDir, store: s, roles: [devRole], mandate: m, runner: createOmpRoleSessionRunner(h.pi, h.hostCtx, undefined, roles, 0, true) });
      return { res, finalHandoffRes };
    };

    // 5a: Red PNG for Blue MP4 -> REJECTED!
    const redOut = await runCase("red-ref");
    expect(redOut.finalHandoffRes.isError).toBe(true);
    expect(redOut.finalHandoffRes.content[0].text).toContain("candidate.mp4");

    // 5b: Pixel-matched Blue sample -> PASSED with sampleProvenance!
    const blueOut = await runCase("blue-sample");
    expect(blueOut.finalHandoffRes.isError).not.toBe(true);
    expect(blueOut.res.status).toBe("completed");
    expect(blueOut.res.finalEnvelope?.consultations?.[0]?.sampleProvenance?.[0]?.method).toBe("pixel_match");

    // 5c: /tmp external sample deleted before final handoff -> persisted in .omp-enhance/consult-samples & PASSED!
    const extOut = await runCase("ext-tmp-sample");
    expect(extOut.finalHandoffRes.isError).not.toBe(true);
    expect(extOut.res.status).toBe("completed");
    expect(extOut.res.finalEnvelope?.consultations?.[0]?.inspectedFiles?.[0]?.storedPath).toMatch(/^\.omp-enhance\/consult-samples\//);

    // 5d: Post-review swap to Green MP4 -> REJECTED!
    const greenOut = await runCase("swap-green");
    expect(greenOut.finalHandoffRes.isError).toBe(true);
    expect(greenOut.finalHandoffRes.content[0].text).toContain("candidate.mp4");

    // 5d-fg: Foreground /role dev --foreground parity — blue MP4 rejects red PNG, accepts blue sample, rejects green swap!
    const fgVidDir = makeTmp("omp-p30-fg-vid-");
    makeSolidPng(path.join(fgVidDir, "reference.png"), "red");
    const fgReg = new Map<string, any>();
    let fgVisionTarget = "reference.png";
    const fgMock = createMockOmpHarness(fgVidDir, {
      model: { provider: "openrouter", id: "deepseek-text", input: ["text"] },
      visionModel: { provider: "openrouter", id: "qwen-vl", input: ["text", "image"] },
      async onSessionPrompt({ roleHint, tools, emit }) {
        if (roleHint === "vision") {
          await emit("tool_execution_start", { toolCallId: "fg-vr", toolName: "read", input: { path: fgVisionTarget } });
          await emit("tool_execution_end", { toolCallId: "fg-vr", toolName: "read", input: { path: fgVisionTarget }, isError: false });
          await tools.get("enhance_handoff")!.execute("fg-vh", { verdict: "ready", summary: `Saw ${fgVisionTarget}` });
        }
      },
    });
    const fgVidPi: any = { ...fgMock.pi, registerTool: (t: any) => fgReg.set(t.name, t) };
    const fgVidHub = createWorkspaceHub(fgVidPi, { globalRolesDir: makeTmp("omp-p30-fg-vid-g-") });
    hubs.push(fgVidHub);
    registerEnhanceTools(fgVidPi, fgVidHub);
    const fgVidCtx: any = { ...fgMock.hostCtx, hasUI: false, sessionManager: { getSessionId: () => "fg-v1", getEntries: () => [] }, isProjectTrusted: () => true };
    const fgVidWs = fgVidHub.getWorkspace(fgVidCtx);
    fgVidWs.store.upsertMandate({ goal: "Render blue candidate.mp4", sessionId: "fg-v1" });
    await fgVidWs.applyActiveRole("dev", fgVidCtx, true);
    fgVidWs.trackers.get("fg-v1").beginTurn(fgVidDir, false);
    makeSolidMp4(path.join(fgVidDir, "candidate.mp4"), "blue");
    extractFramePng(path.join(fgVidDir, "candidate.mp4"), path.join(fgVidDir, "sample.png"));
    await fgReg.get("enhance_handoff")!.execute("fg-del-red", { verdict: "ready", toTarget: "vision", delegateNow: true, summary: "Check video", artifactPaths: ["candidate.mp4"] }, undefined, undefined, fgVidCtx);
    const fgRedTry = await fgReg.get("enhance_handoff")!.execute("fg-try-red", { verdict: "ready", summary: "Ready after red PNG", artifactPaths: ["candidate.mp4"] }, undefined, undefined, fgVidCtx);
    expect(fgRedTry.isError).toBe(true);
    expect(fgRedTry.content[0].text).toContain("candidate.mp4");
    fgVisionTarget = "sample.png";
    await fgReg.get("enhance_handoff")!.execute("fg-del-blue", { verdict: "ready", toTarget: "vision", delegateNow: true, summary: "Check blue sample", artifactPaths: ["candidate.mp4"] }, undefined, undefined, fgVidCtx);
    const fgBlueTry = await fgReg.get("enhance_handoff")!.execute("fg-try-blue", { verdict: "ready", summary: "Ready after blue sample", artifactPaths: ["candidate.mp4"] }, undefined, undefined, fgVidCtx);
    expect(fgBlueTry.isError).not.toBe(true);
    makeSolidMp4(path.join(fgVidDir, "candidate.mp4"), "green");
    const fgSwapTry = await fgReg.get("enhance_handoff")!.execute("fg-try-green", { verdict: "ready", summary: "Ready after green swap", artifactPaths: ["candidate.mp4"] }, undefined, undefined, fgVidCtx);
    expect(fgSwapTry.isError).toBe(true);

    // 5e: Claim-aligned visual gate — diagnostic color claim without vision is BLOCKED; tech metadata report with stray working.png PASSES!
    const diagDir = makeTmp("omp-p30-claim-");
    makeSolidMp4(path.join(diagDir, "final.mp4"), "red");
    const diagStore = makeStore(diagDir);
    const diagM = diagStore.upsertMandate({ goal: "帮我判断原片第一个镜头的颜色并给我一份说明。" });
    const diagSnap = snapshotWorkspace(diagDir);
    const metaCall: ObservedToolCall = { toolCallId: "read-meta", toolName: "bash", command: "ffprobe final.mp4", exitCode: 0, outputSnippet: "64,48", isError: false, touchedPaths: [], timestamp: new Date().toISOString() };
    expect(() => createAndVerifyHandoff({
      store: diagStore, role: devRole, cwd: diagDir, mandate: diagM, verdict: "ready",
      summary: "已完成颜色诊断。", baselineSnapshot: diagSnap, observedCalls: [metaCall],
      verifiedFacts: [{ claim: "片头为蓝色，已核实。", evidenceRef: "read-meta" }],
      visionCapable: false, hasVisionConsultant: true, consultations: [],
    })).toThrow(/visual appearance claim\(s\) without a completed "vision" consultation/);

    const techDir = makeTmp("omp-p30-tech-");
    makeSolidMp4(path.join(techDir, "final.mp4"), "red");
    const techStore = makeStore(techDir);
    const techM = techStore.upsertMandate({ goal: "给我一份成片的技术参数报告。" });
    const techSnap = snapshotWorkspace(techDir);
    makeSolidPng(path.join(techDir, "working.png"), "red"); // Stray scratch image, NOT declared as deliverable!
    const techEnv = createAndVerifyHandoff({
      store: techStore, role: devRole, cwd: techDir, mandate: techM, verdict: "ready",
      summary: "技术规格：64x48, 10fps, 0.5s。", baselineSnapshot: techSnap, observedCalls: [metaCall],
      verifiedFacts: [{ claim: "已核对宽高 64x48。", evidenceRef: "read-meta" }],
      visionCapable: false, hasVisionConsultant: true, consultations: [],
    });
    expect(techEnv.verdict).toBe("ready");
  });

  test("P1-6: everyday preservation phrases block overwrite, foreground backup happens pre-edit with exact original bytes, and final inventory excludes modified/deleted candidates", async () => {
    // 6a: Everyday preservation phrases B & C trigger protection + backup + hard block!
    for (const phrase of [
      "按你的判断做一个可比较的候选版，保留现在这版。",
      "先别重剪了，只给我一份带时间点的诊断，现有成片要保留。",
    ]) {
      expect(hasOriginalMediaProtectionIntent(phrase)).toBe(true);
      const cwd = makeTmp("omp-p30-prot-");
      writeFileSync(path.join(cwd, "final.mp4"), "ORIGINAL-FINAL-BYTES");
      const origSha = hashFileExactSync(path.join(cwd, "final.mp4"))!.sha256;
      const s = makeStore(cwd), devRole = discoverRoles({ cwd }).get("dev")!;
      const m = s.upsertMandate({ goal: phrase });
      const snap = snapshotWorkspace(cwd);
      backupProtectedMediaBaselines(cwd, m.goal, snap);
      writeFileSync(path.join(cwd, "final.mp4"), "OVERWRITTEN-BYTES");
      expect(() => createAndVerifyHandoff({
        store: s, role: devRole, cwd, mandate: m, verdict: "ready", summary: "Overwrote final.mp4",
        baselineSnapshot: snap,
        observedCalls: [{ toolCallId: "tc-ow", toolName: "bash", command: "ffmpeg -y final.mp4", exitCode: 0, isError: false, touchedPaths: ["final.mp4"], timestamp: new Date().toISOString() }],
      })).toThrow(/Protected original media file\(s\) cannot be modified or deleted/);
      const bakPath = path.join(cwd, ".omp-enhance", "baselines", `${origSha}.mp4`);
      expect(existsSync(bakPath)).toBe(true);
      expect(hashFileExactSync(bakPath)!.sha256).toBe(origSha);
    }

    // 6b: Foreground pre-edit backup preserves ORIGINAL bytes (never overwritten bytes under old SHA name!)
    const fgDir = makeTmp("omp-p30-fg-bak-");
    writeFileSync(path.join(fgDir, "final.mp4"), "TRUE-ORIG-FG-VIDEO");
    const fgOrigSha = hashFileExactSync(path.join(fgDir, "final.mp4"))!.sha256;
    const registered = new Map<string, any>();
    const fgPi: any = { registerTool: (t: any) => registered.set(t.name, t), getAllTools: () => ["read", "write", "bash"] };
    const hub = createWorkspaceHub(fgPi, { globalRolesDir: makeTmp("omp-p30-fg-bak-g-") });
    hubs.push(hub);
    registerEnhanceTools(fgPi, hub);
    const fgCtx: any = { cwd: fgDir, hasUI: false, sessionManager: { getSessionId: () => "fg-bak-1", getEntries: () => [] }, isProjectTrusted: () => true };
    const ws = hub.getWorkspace(fgCtx);
    ws.store.upsertMandate({ goal: "不要覆盖原文件 final.mp4。", sessionId: "fg-bak-1" });
    await ws.applyActiveRole("dev", fgCtx, true); // Backs up BEFORE any edit!
    ws.trackers.get("fg-bak-1").beginTurn(fgDir, false);
    writeFileSync(path.join(fgDir, "final.mp4"), "CORRUPTED-NEW-FG-VIDEO");
    const fgOw = await registered.get("enhance_handoff")!.execute("fg-ow", { verdict: "ready", summary: "Overwrote in foreground" }, undefined, undefined, fgCtx);
    expect(fgOw.isError).toBe(true);
    expect(fgOw.content[0].text).toContain("Protected original media file(s)");
    const fgBakPath = path.join(fgDir, ".omp-enhance", "baselines", `${fgOrigSha}.mp4`);
    expect(existsSync(fgBakPath)).toBe(true);
    expect(hashFileExactSync(fgBakPath)!.sha256).toBe(fgOrigSha); // Exact original bytes, NOT corrupted new bytes!

    // 6c: Unified final delivery inventory — live / replaced / deleted stay 100% consistent across deliveredArtifacts, candidateComparison, and deliveryState!
    const invDir = makeTmp("omp-p30-inv-");
    writeFileSync(path.join(invDir, "final.mp4"), "ORIG-BYTES");
    const sInv = makeStore(invDir), devInv = discoverRoles({ cwd: invDir }).get("dev")!;
    const roomInv = new FlowRoomManager(undefined, sInv, invDir);
    const mInv = sInv.upsertMandate({ goal: "做一个候选版，保留现在这版。" });
    const bInv = snapshotWorkspace(invDir);
    writeFileSync(path.join(invDir, "final-candidate.mp4"), "CANDIDATE-V2-BYTES");
    const envInv = createAndVerifyHandoff({
      store: sInv, role: devInv, cwd: invDir, mandate: mInv, verdict: "ready", summary: "Created final-candidate.mp4",
      baselineSnapshot: bInv,
      observedCalls: [{ toolCallId: "tc-c", toolName: "bash", command: "ffmpeg final-candidate.mp4", exitCode: 0, isError: false, touchedPaths: ["final-candidate.mp4"], timestamp: new Date().toISOString() }],
    });
    const fakeWs = { cwd: invDir, store: sInv, room: roomInv } as unknown as ManagedWorkspace;

    const liveOut = enrichAuthoritativeFlowPayload(fakeWs, { status: "completed", finalEnvelope: envInv }, { mandateId: mInv.id });
    expect(liveOut.deliveredArtifacts).toEqual(["final-candidate.mp4"]);
    expect((liveOut.candidateComparison as any)?.candidates?.[0]?.path).toBe("final-candidate.mp4");
    expect(liveOut.deliveryState).toBeUndefined();

    // Post-handoff replace candidate with different bytes -> excluded from BOTH deliveredArtifacts & candidateComparison!
    writeFileSync(path.join(invDir, "final-candidate.mp4"), "SWAPPED-DIFFERENT-BYTES");
    const repOut = enrichAuthoritativeFlowPayload(fakeWs, { status: "completed", finalEnvelope: envInv }, { mandateId: mInv.id });
    expect(repOut.deliveredArtifacts).toBeUndefined();
    expect(repOut.candidateComparison).toBeUndefined();
    expect(repOut.deliveryState).toBe("artifact_drift");
    expect((repOut.driftedArtifacts as any)?.[0]).toMatchObject({ path: "final-candidate.mp4", status: "modified" });

    // Post-handoff delete candidate -> excluded from BOTH deliveredArtifacts & candidateComparison!
    unlinkSync(path.join(invDir, "final-candidate.mp4"));
    const delOut = enrichAuthoritativeFlowPayload(fakeWs, { status: "completed", finalEnvelope: envInv }, { mandateId: mInv.id });
    expect(delOut.deliveredArtifacts).toBeUndefined();
    expect(delOut.candidateComparison).toBeUndefined();
    expect(delOut.deliveryState).toBe("artifact_drift");
    expect((delOut.driftedArtifacts as any)?.[0]).toMatchObject({ path: "final-candidate.mp4", status: "missing" });
  });
});

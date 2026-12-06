import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  captureProcessStartToken,
  EnhanceStore,
  JobIdempotencyConflictError,
} from "../../src/core/store.ts";
import type { HandoffEnvelope, RoleSpec } from "../../src/core/types.ts";
import ompEnhance from "../../src/entry.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { validateFlowGraph } from "../../src/flow/graph.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import { FlowRoomManager } from "../../src/flow/state.ts";
import { compileRoleWorkflow } from "../../src/flow/workflow.ts";
import { reconcileJobs, startBackgroundJob } from "../../src/jobs/runner.ts";
import { parseRoleYaml, serializeRoleYaml } from "../../src/roles/serializer.ts";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch {}
  }
});

function makeHarness(opts: {
  cwd: string;
  globalDir: string;
  lockPath: string;
  runner?: RoleSessionRunner;
  onSendMessage?: (msg: any, sendOpts: any) => boolean | void;
}) {
  const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const events: Array<{ msg: any; opts: any }> = [];
  const cards: Array<{ msg: any; opts: any }> = [];

  const pi: any = {
    cwd: opts.cwd,
    on(name: string, fn: any) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
    registerTool(t: any) { tools.set(t.name, t); },
    registerCommand(name: string, cmd: any) { commands.set(name, cmd); },
    registerMessageRenderer() {},
    sendMessage(msg: any, sendOpts: any) {
      if (msg?.customType === "omp-enhance-flow-event") {
        const res = opts.onSendMessage?.(msg, sendOpts);
        if (res === false) return false;
        events.push({ msg, opts: sendOpts });
        return true;
      }
      if (msg?.customType === "omp-enhance-flow-card") cards.push({ msg, opts: sendOpts });
      return true;
    },
    getActiveTools: () => ["read", "grep", "bash", "edit", "write"],
    getAllTools: () => ["read", "grep", "bash", "edit", "write", "enhance_mandate", "enhance_handoff", "enhance_flow_start", "enhance_flow_status", "enhance_flow_steer", "enhance_flow_control", "enhance_job"].map((name) => ({ name })),
    async setActiveTools() {},
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
    pi: { settings: {} },
  };

  ompEnhance(pi, {
    globalRolesDir: opts.globalDir,
    builtinRolesDir: path.resolve(import.meta.dir, "../../roles"),
    pluginLockPath: opts.lockPath,
    ...(opts.runner ? { runnerFactory: () => opts.runner! } : {}),
  });

  const emitHook = async (name: string, ev: any, ctx: any) => {
    let out: any;
    for (const fn of handlers.get(name) ?? []) {
      const r = await fn(ev, ctx);
      if (r !== undefined) out = r;
    }
    return out;
  };
  const callTool = async (name: string, params: Record<string, unknown>, ctx: any) => {
    const raw = await tools.get(name)!.execute(`tc-${Date.now()}-${Math.random()}`, params, undefined, undefined, ctx);
    return JSON.parse(String(raw.content?.[0]?.text ?? "{}"));
  };
  return { pi, handlers, tools, commands, events, cards, emitHook, callTool };
}

function makeCtx(cwd: string, getSid: () => string, entries: any[], opts: { hasUI?: boolean; isIdle?: () => boolean } = {}) {
  return {
    cwd,
    hasUI: opts.hasUI ?? true,
    isProjectTrusted: true,
    isIdle: opts.isIdle ?? (() => true),
    ui: { notify() {}, setStatus() {}, setWidget() {} },
    sessionManager: {
      getSessionId: getSid,
      getBranch: () => entries,
      getEntries: () => entries,
    },
  };
}

function makeReadyHandoff(stepCtx: any, summary: string, extra?: Partial<HandoffEnvelope>): HandoffEnvelope {
  return {
    id: `ho-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    mandateId: stepCtx.mandate.id,
    mandateRev: stepCtx.mandate.rev,
    parentHandoffId: stepCtx.upstreamHandoff?.id ?? null,
    fromRole: stepCtx.role.id,
    toTarget: stepCtx.toTarget ?? "user",
    verdict: "ready",
    summary,
    artifacts: [],
    verifiedFacts: [{ claim: summary, evidenceRef: "test-ref" }],
    openRisks: [],
    feedbackForUpstream: null,
    observedUsage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
    createdAt: new Date().toISOString(),
    ...extra,
  };
}

describe("Phase 23C + 23D: Outbox Isolation, Waiting/Cancel Guards, Job Idempotency, Unified Gates & Multi-Exit Ownership", () => {
  test("1. Outbox query isolation (poll_list/poll_status), live session switch isolation (live_switch), and A/B per-recipient delivery", async () => {
    const root = makeTempDir("omp-p23cd-outbox-");
    const cwd = path.join(root, "proj");
    const globalDir = path.join(root, "global-roles");
    const lockPath = path.join(root, "plugins.lock.json");
    mkdirSync(cwd, { recursive: true });

    let releaseWorker!: () => void;
    const workerGate = new Promise<void>((r) => { releaseWorker = r; });
    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        await workerGate;
        const env = makeReadyHandoff(stepCtx, "Checked the requested item");
        stepCtx.store.saveHandoff(env);
        return { envelope: env, observedCalls: [], assistantText: "Checked", usage: null };
      },
    };

    const h1 = makeHarness({ cwd, globalDir, lockPath, runner });
    let activeSid = "original-session-001";
    let idle = false;
    const entriesA = [{ id: "u-a1", type: "message", message: { role: "user", content: "review item" } }];
    const ctxLive = makeCtx(cwd, () => activeSid, entriesA, { hasUI: true, isIdle: () => idle });
    await h1.commands.get("coord")!.handler("", ctxLive);
    await h1.emitHook("before_agent_start", { systemPrompt: [] }, ctxLive);

    const started = await h1.callTool("enhance_flow_start", { roles: ["dev"], goal: "Review item" }, ctxLive);
    expect(started.started).toBe(true);
    const flowId = started.flowId as string;

    // Session B revises the running Flow so BOTH A (origin) and B (reviser) become settlement recipients!
    const ctxB = makeCtx(cwd, () => "reviser-session-B", [{ id: "u-b1", type: "message", message: { role: "user", content: "revise to v2" } }], { hasUI: true });
    await h1.commands.get("coord")!.handler("", ctxB);
    const steered = await h1.callTool("enhance_flow_steer", {
      flowId, message: "Review item v2", goal: "Review item v2",
    }, ctxB);
    expect(steered.ok).toBe(true);

    // Let background Flow settle while foreground is still streaming (held in pendingWakeups).
    releaseWorker();
    const waitDone = Date.now() + 3_000;
    while (Date.now() < waitDone) {
      const st = await h1.callTool("enhance_flow_status", { flowId }, ctxLive);
      if (st.status === "completed") break;
      await Bun.sleep(15);
    }
    expect(h1.events).toHaveLength(0);

    // Unrelated Session C polls BOTH list and status -> ZERO delivery side effects!
    const ctxC = makeCtx(cwd, () => "unrelated-session-C", [], { hasUI: true });
    await h1.commands.get("coord")!.handler("", ctxC);
    const listC = await h1.callTool("enhance_flow_status", { list: true }, ctxC);
    expect(listC.flows.some((f: any) => f.flowId === flowId && f.status === "completed")).toBe(true);
    const statusC = await h1.callTool("enhance_flow_status", { flowId }, ctxC);
    expect(statusC.status).toBe("completed");
    // Even Session A calling list/status has ZERO delivery side effects!
    await h1.callTool("enhance_flow_status", { list: true }, ctxLive);
    await h1.callTool("enhance_flow_status", { flowId }, ctxLive);

    // Live switch: host switches from original-session-001 -> unrelated-session-C BEFORE agent_end flushes!
    activeSid = "unrelated-session-C";
    idle = true;
    await h1.emitHook("agent_end", { messages: [] }, ctxLive);
    expect(h1.events).toHaveLength(0); // NEVER misdelivered to Session C!
    await h1.emitHook("session_shutdown", {}, ctxLive);

    // Reopen Session C -> gets 0 events!
    const hC = makeHarness({ cwd, globalDir, lockPath });
    const ctxC2 = makeCtx(cwd, () => "unrelated-session-C", [], { hasUI: true });
    await hC.commands.get("coord")!.handler("", ctxC2);
    await hC.emitHook("session_start", {}, ctxC2);
    expect(hC.events).toHaveLength(0);
    await hC.emitHook("session_shutdown", {}, ctxC2);

    // Reopen Session A -> receives settlement ONCE, while Session B's outbox row stays pending!
    const hA = makeHarness({ cwd, globalDir, lockPath });
    const ctxA2 = makeCtx(cwd, () => "original-session-001", entriesA, { hasUI: true });
    await hA.commands.get("coord")!.handler("", ctxA2);
    await hA.emitHook("session_start", {}, ctxA2);
    expect(hA.events).toHaveLength(1);
    expect(hA.events[0]!.msg.content).toContain(flowId);
    expect(hA.events[0]!.msg.content).toContain("Review item v2");
    // Second reopen of Session A -> 0 duplicates!
    await hA.emitHook("session_start", {}, ctxA2);
    expect(hA.events).toHaveLength(1);
    await hA.emitHook("session_shutdown", {}, ctxA2);

    // Reopen Session B (reviser) -> STILL receives its own settlement ONCE!
    const hB = makeHarness({ cwd, globalDir, lockPath });
    const ctxB2 = makeCtx(cwd, () => "reviser-session-B", [], { hasUI: true });
    await hB.commands.get("coord")!.handler("", ctxB2);
    await hB.emitHook("session_start", {}, ctxB2);
    expect(hB.events).toHaveLength(1);
    expect(hB.events[0]!.msg.content).toContain(flowId);
    await hB.emitHook("session_start", {}, ctxB2);
    expect(hB.events).toHaveLength(1);
    await hB.emitHook("session_shutdown", {}, ctxB2);
  });

  test("2. Atomic terminal+outbox commit (crash_after_terminal), send failure rollback (retry_after_send_failure), dead-claimer recovery & 2-process parallel_receiver", async () => {
    const root = makeTempDir("omp-p23cd-crash-");
    const cwd = path.join(root, "proj");
    const globalDir = path.join(root, "global-roles");
    const lockPath = path.join(root, "plugins.lock.json");
    mkdirSync(cwd, { recursive: true });
    const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");

    // 2a) crash_after_terminal: call room.finishFlow directly (NO onBackgroundFlowSettled!), then close store immediately.
    const store1 = new EnhanceStore(dbPath);
    const mandate = store1.upsertMandate({ goal: "Crash atomic test", sessionId: "sess-crash" });
    const room = new FlowRoomManager(undefined, store1, cwd);
    const flowId = room.beginFlow({
      mandateId: mandate.id, goal: mandate.goal, roleChain: ["reviewer"],
      maxRepairRounds: 1, originSessionId: "sess-crash",
    });
    room.finishFlow({ status: "completed", cwd, steps: [], finalEnvelope: null, reason: "Checked" });
    store1.close();

    // Reopen fresh store -> outbox row ALREADY exists atomically!
    const storeCheck = new EnhanceStore(dbPath);
    expect(storeCheck.listUndeliveredSettlements("sess-crash")).toHaveLength(1);
    storeCheck.close();

    // 2b) retry_after_send_failure: first sendMessage returns false -> claim released -> next reopen delivers once!
    let allowSend = false;
    const hFail = makeHarness({
      cwd, globalDir, lockPath,
      onSendMessage: () => allowSend,
    });
    const ctxFail = makeCtx(cwd, () => "sess-crash", [], { hasUI: true });
    await hFail.commands.get("coord")!.handler("", ctxFail);
    await hFail.emitHook("session_start", {}, ctxFail);
    expect(hFail.events).toHaveLength(0);
    allowSend = true;
    await hFail.emitHook("session_start", {}, ctxFail);
    expect(hFail.events).toHaveLength(1);
    expect(hFail.events[0]!.msg.content).toContain(flowId);
    // Reopen after confirmed delivery -> 0 events!
    await hFail.emitHook("session_start", {}, ctxFail);
    expect(hFail.events).toHaveLength(1);
    await hFail.emitHook("session_shutdown", {}, ctxFail);

    // 2c) parallel_receiver: 2 real OS processes concurrently replay the SAME undelivered session outbox!
    const store2 = new EnhanceStore(dbPath);
    const m2 = store2.upsertMandate({ goal: "Parallel replay test", sessionId: "parallel-sess" });
    const room2 = new FlowRoomManager(undefined, store2, cwd);
    const flow2 = room2.beginFlow({
      mandateId: m2.id, goal: m2.goal, roleChain: ["reviewer"],
      maxRepairRounds: 1, originSessionId: "parallel-sess",
    });
    room2.finishFlow({ status: "completed", cwd, steps: [], finalEnvelope: null, reason: "Ready" });
    store2.close();

    const readyA = path.join(root, "ready-a"), readyB = path.join(root, "ready-b"), goFile = path.join(root, "go");
    const repoRoot = path.resolve(import.meta.dir, "../..");
    const workerScript = `
      import { existsSync, writeFileSync } from "node:fs";
      import { EnhanceStore } from ${JSON.stringify(path.join(repoRoot, "src/core/store.ts"))};
      const dbPath = process.argv[2], readyPath = process.argv[3], goPath = process.argv[4], claimer = process.argv[5];
      const store = new EnhanceStore(dbPath);
      writeFileSync(readyPath, "1");
      while (!existsSync(goPath)) await Bun.sleep(5);
      const claimed = store.claimUndeliveredOutbox("parallel-sess", claimer);
      if (claimed.length > 0) {
        await Bun.sleep(40);
        store.confirmOutboxDelivered(claimer, claimed);
      }
      store.close();
      console.log(JSON.stringify({ claimed: claimed.length, flowIds: claimed.map((c) => c.flowId) }));
    `;
    const scriptPath = path.join(root, "parallel-receiver.ts");
    writeFileSync(scriptPath, workerScript, "utf8");
    const pA = Bun.spawn(["bun", scriptPath, dbPath, readyA, goFile, "proc-A"], { stdout: "pipe", stderr: "pipe" });
    const pB = Bun.spawn(["bun", scriptPath, dbPath, readyB, goFile, "proc-B"], { stdout: "pipe", stderr: "pipe" });
    while (!existsSync(readyA) || !existsSync(readyB)) await Bun.sleep(10);
    writeFileSync(goFile, "GO");
    const [outA, outB, codeA, codeB] = await Promise.all([
      new Response(pA.stdout).text(),
      new Response(pB.stdout).text(),
      pA.exited,
      pB.exited,
    ]);
    expect([codeA, codeB]).toEqual([0, 0]);
    const resA = JSON.parse(outA.trim());
    const resB = JSON.parse(outB.trim());
    expect(resA.claimed + resB.claimed).toBe(1);
    expect([...resA.flowIds, ...resB.flowIds]).toEqual([flow2]);
  });

  test("3. Persistent waiting_input reply guard survives restart (same_transcript_after_restart), cancel_while_waiting consistency, stale questionKey & 55-completion non-eviction", async () => {
    const root = makeTempDir("omp-p23cd-wait-");
    const cwd = path.join(root, "proj");
    const globalDir = path.join(root, "global-roles");
    const lockPath = path.join(root, "plugins.lock.json");
    mkdirSync(cwd, { recursive: true });

    let workerCalls = 0;
    const seenSteers: string[] = [];
    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        workerCalls += 1;
        const steers = (stepCtx.userSteers ?? []).map((s) => s.text);
        if (steers.length === 0) {
          const env = makeReadyHandoff(stepCtx, "Need target color", {
            verdict: "needs_input",
            questionsForUser: ["Which color do you want?"],
          });
          stepCtx.store.saveHandoff(env);
          return { envelope: env, observedCalls: [], assistantText: "Question?", usage: null };
        }
        seenSteers.push(...steers);
        const env = makeReadyHandoff(stepCtx, `Built with ${steers.join(",")}`);
        stepCtx.store.saveHandoff(env);
        return { envelope: env, observedCalls: [], assistantText: "Done", usage: null };
      },
    };

    const transcript = [{ id: "u-1", type: "message", message: { role: "user", content: "Please build sample" } }];
    const h1 = makeHarness({ cwd, globalDir, lockPath, runner });
    const ctx1 = makeCtx(cwd, () => "wait-sess-1", transcript, { hasUI: true });
    await h1.commands.get("coord")!.handler("", ctx1);
    const s1 = await h1.callTool("enhance_flow_start", { roles: ["dev"], goal: "Build sample", wait: true }, ctx1);
    expect(s1.status).toBe("waiting_input");
    const flowId = s1.flowId as string;
    expect(workerCalls).toBe(1);

    // Before restart: model tries to guess-resume on same transcript -> BLOCKED!
    const guessBefore = await h1.callTool("enhance_flow_control", { action: "resume", flowId, message: "guess blue", wait: true }, ctx1);
    expect(guessBefore.awaitingUserReply).toBe(true);
    expect(workerCalls).toBe(1);
    await h1.emitHook("session_shutdown", {}, ctx1);

    // 3a) Restart with EXACT SAME transcript -> STILL BLOCKED!
    const h2 = makeHarness({ cwd, globalDir, lockPath, runner });
    const ctx2 = makeCtx(cwd, () => "wait-sess-1", [...transcript], { hasUI: true });
    await h2.commands.get("coord")!.handler("", ctx2);
    const guessAfterRestart = await h2.callTool("enhance_flow_control", { action: "resume", flowId, message: "guess after restart", wait: true }, ctx2);
    expect(guessAfterRestart.awaitingUserReply).toBe(true);
    expect(workerCalls).toBe(1);

    // Stale questionKey rejected!
    const staleQ = await h2.callTool("enhance_flow_control", { action: "resume", flowId, questionKey: "wq:outdated", message: "red", wait: true }, ctx2);
    expect(staleQ.staleQuestion).toBe(true);

    // 3b) cancel_while_waiting consistency: cancel the waiting Flow!
    const cancelled = await h2.callTool("enhance_flow_control", { action: "cancel", flowId }, ctx2);
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.status).toBe("cancelled");

    // Standalone steer on cancelled Flow is still rejected!
    const steerCancelled = await h2.callTool("enhance_flow_steer", { flowId, message: "late steer" }, ctx2);
    expect(String(steerCancelled.error ?? "")).toContain("cancelled");

    // Empty resume on waiting-cancelled Flow is BLOCKED (requiresReply, NEVER skips to completed)!
    const emptyResume = await h2.callTool("enhance_flow_control", { action: "resume", flowId, wait: true }, ctx2);
    expect(emptyResume.resumed).toBe(false);
    expect(emptyResume.awaitingUserReply === true || emptyResume.requiresReply === true).toBe(true);
    expect(workerCalls).toBe(1);

    // Even AFTER a genuine new user reply arrives, empty resume MUST STILL be blocked (requiresReply)!
    const transcriptWithReply = [
      ...transcript,
      { id: "u-2", type: "message", message: { role: "user", content: "Use crimson red", timestamp: Date.now() } },
    ];
    const ctx2WithReply = makeCtx(cwd, () => "wait-sess-1", transcriptWithReply, { hasUI: true });
    const emptyEvenAfterReply = await h2.callTool("enhance_flow_control", { action: "resume", flowId, wait: true }, ctx2WithReply);
    expect(emptyEvenAfterReply.requiresReply).toBe(true);
    expect(workerCalls).toBe(1);

    // Genuine user reply via resume(message=...) SUCCEEDS and forwards the real answer!
    const resumedOk = await h2.callTool("enhance_flow_control", { action: "resume", flowId, message: "Use crimson red", wait: true }, ctx2WithReply);
    expect(resumedOk.status).toBe("completed");
    expect(seenSteers).toContain("Use crimson red");

    // 3c) 55 newer completed flows must NOT evict an open waiting_input flow!
    const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");
    const store = new EnhanceStore(dbPath);
    const mw = store.upsertMandate({ goal: "Survives 55 completions" });
    const rw = new FlowRoomManager(undefined, store, cwd);
    const waitFlowId = rw.beginFlow({ mandateId: mw.id, goal: mw.goal, roleChain: ["dev"], maxRepairRounds: 1, originSessionId: "s-55" });
    rw.finishFlow({ status: "waiting_input", cwd, steps: [], finalEnvelope: null, reason: "Need confirm" });
    for (let i = 0; i < 55; i++) {
      const mc = store.upsertMandate({ goal: `Done ${i}` });
      const rc = new FlowRoomManager(undefined, store, cwd);
      const fid = rc.beginFlow({ mandateId: mc.id, goal: mc.goal, roleChain: ["reviewer"], maxRepairRounds: 1, originSessionId: "s-55" });
      rc.finishFlow({ status: "completed", cwd, steps: [], finalEnvelope: null });
      const recs = store.claimUndeliveredOutbox("s-55", `drain-${i}`);
      const doneRecs = recs.filter((r) => r.flowId === fid);
      if (doneRecs.length > 0) store.confirmOutboxDelivered(`drain-${i}`, doneRecs);
      const otherRecs = recs.filter((r) => r.flowId !== fid);
      if (otherRecs.length > 0) store.releaseOutboxClaim(`drain-${i}`, otherRecs);
    }
    expect(store.getFlowCheckpoint(waitFlowId)?.status).toBe("waiting_input");
    store.close();
    await h2.emitHook("session_shutdown", {}, ctx2WithReply);
  });

  test("4. Transactional background job idempotency (concurrent_job_registration, job_input_changes & live pid=0 reservation protection)", async () => {
    const root = makeTempDir("omp-p23cd-jobs-");
    const cwd = path.join(root, "proj");
    const globalDir = path.join(root, "global-roles");
    const lockPath = path.join(root, "plugins.lock.json");
    mkdirSync(cwd, { recursive: true });
    const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");

    // 4a) concurrent_job_registration: 2 real OS processes race on the SAME idempotencyKey + command -> 1 spawn, 1 line!
    const outFile = path.join(cwd, "render.log");
    const readyA = path.join(root, "j-ready-a"), readyB = path.join(root, "j-ready-b"), goFile = path.join(root, "j-go");
    const repoRoot = path.resolve(import.meta.dir, "../..");
    const raceScript = `
      import { existsSync, writeFileSync } from "node:fs";
      import { EnhanceStore } from ${JSON.stringify(path.join(repoRoot, "src/core/store.ts"))};
      import { startBackgroundJob } from ${JSON.stringify(path.join(repoRoot, "src/jobs/runner.ts"))};
      const dbPath = process.argv[2], cwd = process.argv[3], outFile = process.argv[4];
      const readyPath = process.argv[5], goPath = process.argv[6];
      const store = new EnhanceStore(dbPath);
      writeFileSync(readyPath, "1");
      while (!existsSync(goPath)) await Bun.sleep(5);
      const job = startBackgroundJob({
        store, cwd, idempotencyKey: "render-once",
        command: \`printf "render\\n" >> "\${outFile}"\`,
      });
      console.log(JSON.stringify({ jobId: job.jobId, reused: Boolean(job.reused), exitFilePath: job.exitFilePath }));
      store.close();
    `;
    const raceScriptPath = path.join(root, "job-race.ts");
    writeFileSync(raceScriptPath, raceScript, "utf8");
    const p1 = Bun.spawn(["bun", raceScriptPath, dbPath, cwd, outFile, readyA, goFile], { stdout: "pipe", stderr: "pipe" });
    const p2 = Bun.spawn(["bun", raceScriptPath, dbPath, cwd, outFile, readyB, goFile], { stdout: "pipe", stderr: "pipe" });
    while (!existsSync(readyA) || !existsSync(readyB)) await Bun.sleep(10);
    writeFileSync(goFile, "GO");
    const [o1, o2, c1, c2] = await Promise.all([
      new Response(p1.stdout).text(),
      new Response(p2.stdout).text(),
      p1.exited,
      p2.exited,
    ]);
    expect([c1, c2]).toEqual([0, 0]);
    const j1 = JSON.parse(o1.trim());
    const j2 = JSON.parse(o2.trim());
    expect(j1.jobId).toBe(j2.jobId);
    expect([j1.reused, j2.reused].sort()).toEqual([false, true]);
    const deadline = Date.now() + 5_000;
    while (!existsSync(j1.exitFilePath) && Date.now() < deadline) await Bun.sleep(20);
    await Bun.sleep(40);
    const lines = readFileSync(outFile, "utf8").trim().split("\n").filter(Boolean);
    expect(lines).toEqual(["render"]);

    // 4b) job_input_changes: same key + same command reuses; same key + DIFFERENT command throws conflict; new key executes!
    const h = makeHarness({ cwd, globalDir, lockPath });
    const ctx = makeCtx(cwd, () => "job-sess", [], { hasUI: false });
    await h.commands.get("role")!.handler("dev --foreground", ctx);
    const blueRes = await h.callTool("enhance_job", {
      action: "start", idempotencyKey: "proof-render", command: 'printf "blue" > preview.txt',
    }, ctx);
    expect(blueRes.job?.jobId).toBeTruthy();
    while (!existsSync(blueRes.job.exitFilePath)) await Bun.sleep(15);
    expect(readFileSync(path.join(cwd, "preview.txt"), "utf8")).toBe("blue");

    // Same key + same command -> reuses!
    const sameReuse = await h.callTool("enhance_job", {
      action: "start", idempotencyKey: "proof-render", command: 'printf "blue" > preview.txt',
    }, ctx);
    expect(sameReuse.reused).toBe(true);
    expect(sameReuse.job?.jobId).toBe(blueRes.job.jobId);

    // Same key + DIFFERENT command -> structured conflict error (NEVER returns blue job for red command)!
    const conflict = await h.callTool("enhance_job", {
      action: "start", idempotencyKey: "proof-render", command: 'printf "red" > preview.txt',
    }, ctx);
    expect(conflict.ok).toBe(false);
    expect(conflict.conflict).toBe(true);
    expect(conflict.idempotencyKey).toBe("proof-render");
    expect(conflict.existingJobId).toBe(blueRes.job.jobId);
    expect(readFileSync(path.join(cwd, "preview.txt"), "utf8")).toBe("blue");

    // Direct runner API throws JobIdempotencyConflictError
    const storeDirect = new EnhanceStore(dbPath);
    expect(() =>
      startBackgroundJob({ store: storeDirect, cwd, idempotencyKey: "proof-render", command: 'printf "red" > preview.txt' }),
    ).toThrow(JobIdempotencyConflictError);

    // Distinct key executes red command cleanly!
    const redRes = await h.callTool("enhance_job", {
      action: "start", idempotencyKey: "proof-render-v2", command: 'printf "red" > preview.txt',
    }, ctx);
    expect(redRes.reused).toBeFalsy();
    while (!existsSync(redRes.job.exitFilePath)) await Bun.sleep(15);
    expect(readFileSync(path.join(cwd, "preview.txt"), "utf8")).toBe("red");

    // 4c) Live pid=0 reservation is preserved by reconcileJobs; dead-owner pid=0 reservation is reclaimed!
    const liveResId = "job-live-res";
    storeDirect.saveJob({
      jobId: liveResId, mandateId: null, hypothesisId: null, idempotencyKey: "live-res-key",
      command: "echo hi", cwd, pid: 0, pgid: 0, ownerPid: process.pid,
      ownerStartToken: captureProcessStartToken(process.pid), processStartToken: null,
      logPath: path.join(cwd, "live.log"), exitFilePath: path.join(cwd, "live.exit"),
      status: "running", exitCode: null, startedAt: new Date().toISOString(), endedAt: null,
    });
    const deadResId = "job-dead-res";
    storeDirect.saveJob({
      jobId: deadResId, mandateId: null, hypothesisId: null, idempotencyKey: "dead-res-key",
      command: "echo dead", cwd, pid: 0, pgid: 0, ownerPid: 999999, ownerStartToken: "ps:dead",
      processStartToken: null, logPath: path.join(cwd, "dead.log"), exitFilePath: path.join(cwd, "dead.exit"),
      status: "running", exitCode: null, startedAt: new Date().toISOString(), endedAt: null,
    });
    reconcileJobs(storeDirect);
    expect(storeDirect.getJob(liveResId)?.status).toBe("running");
    expect(storeDirect.getJob(deadResId)?.status).toBe("unknown");
    storeDirect.close();
    await h.emitHook("session_shutdown", {}, ctx);
  });

  test("5. Foreground & managed workflow gates share identical parse_json_metrics_path verdicts (missing/malformed/valid) and consult flags workflowGatesBypassed", async () => {
    const cases: Array<{ mode: "missing" | "malformed" | "valid"; expectPass: boolean; expectedSnippet: string }> = [
      { mode: "missing", expectPass: false, expectedSnippet: "Missing metrics file metric.json" },
      { mode: "malformed", expectPass: false, expectedSnippet: "Invalid JSON in metric.json" },
      { mode: "valid", expectPass: true, expectedSnippet: "Parsed metrics metric.json" },
    ];

    const roleYaml = [
      "id: measurer",
      "name: Measurer",
      "description: Measures metrics with deterministic JSON gate",
      "stance: Measure and ship.",
      "method:",
      "  - Measure metrics then ship",
      "permissions:",
      "  tools: [read, write, bash]",
      "  writable: ['**']",
      "exit:",
      "  require_tool_evidence: false",
      "workflow:",
      "  max_repair_rounds: 0",
      "  phases:",
      "    - id: measure",
      "      brief: Produce metric.json",
      "      exit_gate:",
      "        command: 'true'",
      "        parse_json_metrics_path: metric.json",
      "    - id: ship",
      "      brief: Finalize report",
    ].join("\n");

    for (const c of cases) {
      const root = makeTempDir(`omp-p23cd-gate-${c.mode}-`);
      const cwd = path.join(root, "proj");
      const globalDir = path.join(root, "global-roles");
      const lockPath = path.join(root, "plugins.lock.json");
      mkdirSync(cwd, { recursive: true });
      mkdirSync(globalDir, { recursive: true });
      writeFileSync(path.join(globalDir, "measurer.yaml"), roleYaml, "utf8");

      const writeCaseFile = () => {
        if (c.mode === "malformed") writeFileSync(path.join(cwd, "metric.json"), "{broken json", "utf8");
        else if (c.mode === "valid") writeFileSync(path.join(cwd, "metric.json"), '{"score": 0.99}', "utf8");
      };

      // 5a) Managed background/sync flow
      const managedPhases: string[] = [];
      const runner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          managedPhases.push(stepCtx.role.id);
          writeCaseFile();
          const env = makeReadyHandoff(stepCtx, `Ran ${stepCtx.role.id}`);
          stepCtx.store.saveHandoff(env);
          return { envelope: env, observedCalls: [], assistantText: "ok", usage: null };
        },
      };
      const hManaged = makeHarness({ cwd, globalDir, lockPath, runner });
      const ctxM = makeCtx(cwd, () => `m-${c.mode}`, [], { hasUI: false });
      await hManaged.commands.get("coord")!.handler("", ctxM);
      const mRes = await hManaged.callTool("enhance_flow_start", {
        roles: ["measurer"], goal: `Test ${c.mode}`, maxRepairRounds: 0, wait: true,
      }, ctxM);
      if (c.expectPass) {
        expect(mRes.status).toBe("completed");
        expect(managedPhases).toEqual(["measurer__measure", "measurer__ship"]);
      } else {
        expect(mRes.status).toBe("rejected_max_rounds");
        expect(managedPhases).toEqual(["measurer__measure"]);
      }
      await hManaged.emitHook("session_shutdown", {}, ctxM);

      // 5b) Foreground /role workflow — MUST produce the EXACT same verdict & error message!
      const fgCwd = path.join(root, "proj-fg");
      mkdirSync(fgCwd, { recursive: true });
      const hFg = makeHarness({ cwd: fgCwd, globalDir, lockPath });
      const ctxFg = makeCtx(fgCwd, () => `fg-${c.mode}`, [], { hasUI: false });
      await hFg.commands.get("role")!.handler("measurer --foreground", ctxFg);
      await hFg.emitHook("before_agent_start", { systemPrompt: [], prompt: `Run ${c.mode}` }, ctxFg);
      if (c.mode === "malformed") writeFileSync(path.join(fgCwd, "metric.json"), "{broken json", "utf8");
      else if (c.mode === "valid") writeFileSync(path.join(fgCwd, "metric.json"), '{"score": 0.99}', "utf8");

      const fgFirst = await hFg.callTool("enhance_handoff", { verdict: "ready", summary: "Finished measure" }, ctxFg);
      if (c.expectPass) {
        expect(fgFirst.workflowProgress?.advanced).toBe(true);
        expect(fgFirst.workflowProgress?.nextPhaseId).toBe("ship");
        await hFg.emitHook("before_agent_start", { systemPrompt: [] }, ctxFg);
        const fgSecond = await hFg.callTool("enhance_handoff", { verdict: "ready", summary: "Shipped" }, ctxFg);
        expect(fgSecond.workflowProgress?.completed).toBe(true);
      } else {
        expect(fgFirst.phaseAdvanced).toBe(false);
        expect(String(fgFirst.error ?? "")).toContain(c.expectedSnippet);
        expect(String(fgFirst.gateEvidence?.outputSnippet ?? "")).toContain(c.expectedSnippet);
      }
      await hFg.emitHook("session_shutdown", {}, ctxFg);

      // 5c) Lightweight consult (delegateNow: true) explicitly marks consultationOnly & workflowGatesBypassed!
      const cCwd = path.join(root, "proj-consult");
      mkdirSync(cCwd, { recursive: true });
      const hConsult = makeHarness({
        cwd: cCwd, globalDir, lockPath,
        runner: {
          async runRoleTurn(stepCtx) {
            const env = makeReadyHandoff(stepCtx, "Quick advice");
            stepCtx.store.saveHandoff(env);
            return { envelope: env, observedCalls: [], assistantText: "Advice", usage: null };
          },
        },
      });
      const ctxC = makeCtx(cCwd, () => `consult-${c.mode}`, [], { hasUI: false });
      await hConsult.commands.get("role")!.handler("dev --foreground", ctxC);
      const consultRes = await hConsult.callTool("enhance_handoff", {
        verdict: "ready", toTarget: "measurer", summary: "Please advise", delegateNow: true,
      }, ctxC);
      expect(consultRes.consultationOnly).toBe(true);
      expect(consultRes.deliveryScope).toBe("advisory_consultation");
      expect(consultRes.workflowGatesBypassed).toBe(true);
      expect(consultRes.delegated?.workflowGatesBypassed).toBe(true);
      expect(String(consultRes.advisoryNotice ?? "")).toContain("bypassed");
      await hConsult.emitHook("session_shutdown", {}, ctxC);
    }
  });

  test("6. Multi-exit workflow delivery ownership & ancestor-only gate repair are 100% independent of phase declaration order", async () => {
    // 6a) Ancestor-only gate repair: repair-owner-first vs repair-sibling-first
    const makeBaseRole = (phases: NonNullable<RoleSpec["workflow"]>["phases"], extra?: Partial<RoleSpec>): RoleSpec => ({
      id: "artist",
      name: "Artist",
      description: "Pose and cover artist",
      source: "project",
      filePath: "/tmp/artist.yaml",
      contentSha256: "test-sha-artist",
      permissions: { tools: ["read", "write", "bash"], writable: ["**"], protected: [] },
      exit: { requireToolEvidence: false, criteria: [] },
      stance: "Create pose and cover.",
      method: ["Create pose and cover"],
      workflow: { maxRepairRounds: 2, phases },
      ...extra,
    });

    const phaseMake = { id: "make", kind: "role" as const, dependsOn: [] as string[], writable: ["pose.txt"], brief: "Write pose.txt" };
    const phasePrecheck = { id: "precheck", kind: "gate" as const, dependsOn: ["make"], exitGate: { command: "test -f pose.txt" } };
    const phaseQuality = { id: "quality", kind: "gate" as const, dependsOn: ["precheck"], exitGate: { command: "grep -qx good pose.txt" } };
    const phaseCover = { id: "cover", kind: "role" as const, dependsOn: [] as string[], writable: ["cover.txt"], brief: "Write cover.txt" };
    const phaseShip = { id: "ship", kind: "role" as const, dependsOn: ["quality", "cover"], writable: ["ship.txt"], brief: "Ship final" };

    for (const [label, phases] of [
      ["repair-owner-first", [phaseMake, phasePrecheck, phaseQuality, phaseCover, phaseShip]],
      ["repair-sibling-first", [phaseCover, phaseMake, phasePrecheck, phaseQuality, phaseShip]],
    ] as const) {
      const root = makeTempDir(`omp-p23cd-${label}-`);
      const cwd = path.join(root, "proj");
      mkdirSync(cwd, { recursive: true });
      const role = makeBaseRole([...phases]);
      const compiled = compileRoleWorkflow({ role, outerGoal: "Deliver good pose + cover" });
      const rolesMap = new Map<string, RoleSpec>([["artist", role], ...compiled.phaseRoles.entries()]);
      const validation = validateFlowGraph({ spec: compiled.spec, roles: rolesMap, isGitRepo: false });
      expect(validation.ok).toBe(true);
      // Verify quality gate repair target is ALWAYS artist__make (NEVER artist__cover)!
      const qNode = compiled.spec.nodes.find((n) => n.id === "artist__quality")!;
      expect(qNode.repairTargetNodeId).toBe("artist__make");

      const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
      const mandate = store.upsertMandate({ goal: "Deliver good pose + cover" });
      const calls: Array<{ phase: string; repair: boolean }> = [];
      let makeCount = 0;
      let coverCount = 0;
      const runner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          const shortPhase = stepCtx.role.id.split("__").pop()!;
          const isRepair = Boolean(stepCtx.upstreamHandoff?.verdict === "rejected" || stepCtx.repairFeedback);
          calls.push({ phase: shortPhase, repair: isRepair });
          if (shortPhase === "make") {
            makeCount += 1;
            writeFileSync(path.join(cwd, "pose.txt"), makeCount === 1 ? "bad\n" : "good\n", "utf8");
          } else if (shortPhase === "cover") {
            coverCount += 1;
            writeFileSync(path.join(cwd, "cover.txt"), `cover-${coverCount}\n`, "utf8");
          } else if (shortPhase === "ship") {
            writeFileSync(path.join(cwd, "ship.txt"), "done\n", "utf8");
          }
          const env = makeReadyHandoff(stepCtx, `Done ${shortPhase}`);
          stepCtx.store.saveHandoff(env);
          return { envelope: env, observedCalls: [], assistantText: shortPhase, usage: null };
        },
      };
      const res = await executeFlowGraph({
        cwd, store, flowId: `flow-${label}`, mandate, spec: compiled.spec, validation, roles: rolesMap, runner,
      });
      expect(res.status).toBe("completed");
      expect(readFileSync(path.join(cwd, "pose.txt"), "utf8").trim()).toBe("good");
      expect(readFileSync(path.join(cwd, "cover.txt"), "utf8").trim()).toBe("cover-1");
      expect(readFileSync(path.join(cwd, "ship.txt"), "utf8").trim()).toBe("done");
      expect(coverCount).toBe(1);
      expect(makeCount).toBe(2);
      store.close();
    }

    // 6b) Ambiguous gate depending on two independent branches MUST reject without repair_target, and accept with repair_target!
    const ambigGateRole = makeBaseRole([
      { id: "a", kind: "role", dependsOn: [] },
      { id: "b", kind: "role", dependsOn: [] },
      { id: "g", kind: "gate", dependsOn: ["a", "b"], exitGate: { command: "true" } },
    ]);
    expect(() => compileRoleWorkflow({ role: ambigGateRole, outerGoal: "ambig" })).toThrow(/repair_target/i);

    const explicitRepairRole = makeBaseRole([
      { id: "a", kind: "role", dependsOn: [] },
      { id: "b", kind: "role", dependsOn: [] },
      { id: "g", kind: "gate", dependsOn: ["a", "b"], repairTarget: "a", exitGate: { command: "true" } },
    ]);
    const compiledExplicit = compileRoleWorkflow({ role: explicitRepairRole, outerGoal: "explicit" });
    expect(compiledExplicit.spec.nodes.find((n) => n.id === "artist__g")?.repairTargetNodeId).toBe("artist__a");

    // 6c) Multi-exit delivery ownership: two independent terminal branches + role exit contract!
    const alphaPhase = { id: "alpha", kind: "role" as const, dependsOn: [] as string[], writable: ["log.txt"], brief: "Write log.txt" };
    const betaPhase = { id: "beta", kind: "role" as const, dependsOn: [] as string[], writable: ["report.txt"], brief: "Write report.txt" };

    // Without delivery_phase and without join -> rejected in BOTH declaration orders!
    for (const order of [[alphaPhase, betaPhase], [betaPhase, alphaPhase]]) {
      const noOwner = makeBaseRole(order, {
        exit: { requireToolEvidence: false, criteria: [], requiredArtifacts: ["report.txt"] },
      });
      expect(() => compileRoleWorkflow({ role: noOwner, outerGoal: "multi" })).toThrow(/delivery_phase/i);
    }

    // With workflow.delivery_phase: beta -> YAML round-trips cleanly AND passes in BOTH declaration orders!
    const yamlText = [
      "id: reporter",
      "name: Reporter",
      "description: Multi-exit role with explicit delivery_phase",
      "stance: Report.",
      "method:",
      "  - Produce log and report",
      "permissions:",
      "  tools: [read, write]",
      "  writable: ['**']",
      "exit:",
      "  require_tool_evidence: false",
      "  required_artifacts: [report.txt]",
      "workflow:",
      "  delivery_phase: beta",
      "  phases:",
      "    - id: alpha",
      "      depends_on: []",
      "      brief: Write log.txt",
      "    - id: beta",
      "      depends_on: []",
      "      brief: Write report.txt",
    ].join("\n");
    const parsedRole = parseRoleYaml(yamlText, "project", "/tmp/reporter.yaml");
    expect(parsedRole.workflow?.deliveryPhase).toBe("beta");
    const roundTripped = parseRoleYaml(serializeRoleYaml(parsedRole), "project", "/tmp/reporter.yaml");
    expect(roundTripped.workflow?.deliveryPhase).toBe("beta");

    for (const [label, order] of [["alpha-first", [alphaPhase, betaPhase]], ["beta-first", [betaPhase, alphaPhase]]] as const) {
      const root = makeTempDir(`omp-p23cd-multi-${label}-`);
      const cwd = path.join(root, "proj");
      mkdirSync(cwd, { recursive: true });
      const roleWithOwner = makeBaseRole([...order], {
        id: "reporter",
        exit: { requireToolEvidence: false, criteria: [], requiredArtifacts: ["report.txt"] },
        workflow: { deliveryPhase: "beta", maxRepairRounds: 0, phases: [...order] },
      });
      const comp = compileRoleWorkflow({ role: roleWithOwner, outerGoal: "Produce report" });
      expect(Boolean(comp.spec.nodes.find((n) => n.id === "reporter__alpha")?.isFinalWorkflowPhase)).toBe(false);
      expect(comp.spec.nodes.find((n) => n.id === "reporter__beta")?.isFinalWorkflowPhase).toBe(true);
      expect(comp.phaseRoles.get("reporter__alpha")?.exit.requiredArtifacts ?? []).toEqual([]);
      expect(comp.phaseRoles.get("reporter__beta")?.exit.requiredArtifacts).toEqual(["report.txt"]);

      const rolesMap = new Map<string, RoleSpec>([["reporter", roleWithOwner], ...comp.phaseRoles.entries()]);
      const val = validateFlowGraph({ spec: comp.spec, roles: rolesMap, isGitRepo: false });
      const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
      const mandate = store.upsertMandate({ goal: "Produce report" });
      const res = await executeFlowGraph({
        cwd, store, flowId: `multi-${label}`, mandate, spec: comp.spec, validation: val, roles: rolesMap,
        runner: {
          async runRoleTurn(stepCtx) {
            const p = stepCtx.role.id.split("__").pop()!;
            if (p === "alpha") writeFileSync(path.join(cwd, "log.txt"), "ok\n", "utf8");
            if (p === "beta") writeFileSync(path.join(cwd, "report.txt"), "final\n", "utf8");
            const env = makeReadyHandoff(stepCtx, `Done ${p}`);
            stepCtx.store.saveHandoff(env);
            return { envelope: env, observedCalls: [], assistantText: p, usage: null };
          },
        },
      });
      expect(res.status).toBe("completed");
      store.close();
    }

    // With explicit join phase -> single terminal role phase -> passes in BOTH [alpha, beta, join] and [beta, alpha, join]!
    const joinPhase = { id: "join", kind: "role" as const, dependsOn: ["alpha", "beta"], brief: "Deliver report" };
    for (const order of [[alphaPhase, betaPhase, joinPhase], [betaPhase, alphaPhase, joinPhase]]) {
      const roleJoin = makeBaseRole(order, {
        id: "reporter",
        exit: { requireToolEvidence: false, criteria: [], requiredArtifacts: ["report.txt"] },
      });
      const comp = compileRoleWorkflow({ role: roleJoin, outerGoal: "Join report" });
      expect(comp.spec.nodes.find((n) => n.id === "reporter__join")?.isFinalWorkflowPhase).toBe(true);
      expect(Boolean(comp.spec.nodes.find((n) => n.id === "reporter__alpha")?.isFinalWorkflowPhase)).toBe(false);
      expect(Boolean(comp.spec.nodes.find((n) => n.id === "reporter__beta")?.isFinalWorkflowPhase)).toBe(false);
    }
  });

  test("7. defaultRole='on' activates on top-level & forked sessions while NEVER hijacking native OMP task or __advisor subagent sessions", async () => {
    const root = makeTempDir("omp-p23cd-subagent-");
    const cwd = path.join(root, "proj");
    const globalDir = path.join(root, "global-roles");
    const lockPath = path.join(root, "plugins.lock.json");
    const sessDir = path.join(root, "sessions", "-proj");
    const mainStem = path.join(sessDir, "2026-11-29T06-36-56_main");
    const mainFile = `${mainStem}.jsonl`;
    const forkFile = path.join(sessDir, "2026-11-29T07-00-00_fork.jsonl");
    const taskSubFile = path.join(mainStem, "PawnshopAssembly.jsonl");
    const advisorSubFile = path.join(mainStem, "__advisor.jsonl");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(mainStem, { recursive: true });
    writeFileSync(mainFile, '{"type":"session","id":"main-1"}\n', "utf8");
    writeFileSync(lockPath, JSON.stringify({
      plugins: { "omp-enhance": { enabled: true, version: "0.1.0" } },
      settings: { "omp-enhance": { defaultRole: "on" } },
    }), "utf8");

    const makeSessionProbe = (sessionId: string, sessionFile: string, parentSession?: string, hasUI = false) => {
      let activeTools = ["read", "grep", "bash", "edit", "write", "enhance_mandate", "enhance_handoff", "enhance_flow_start", "enhance_flow_status", "enhance_flow_steer", "enhance_flow_control", "enhance_job"];
      const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
      const events: any[] = [];
      const pi: any = {
        cwd,
        on(name: string, fn: any) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
        registerTool() {},
        registerCommand() {},
        registerMessageRenderer() {},
        sendMessage(msg: any) { events.push(msg); return true; },
        getActiveTools: () => [...activeTools],
        getAllTools: () => ["read", "grep", "bash", "edit", "write", "enhance_mandate", "enhance_handoff", "enhance_flow_start", "enhance_flow_status", "enhance_flow_steer", "enhance_flow_control", "enhance_job"].map((name) => ({ name })),
        async setActiveTools(next: string[]) { activeTools = [...next]; },
        getThinkingLevel: () => "medium",
        setThinkingLevel() {},
        pi: { settings: {} },
      };
      ompEnhance(pi, {
        globalRolesDir: globalDir,
        builtinRolesDir: path.resolve(import.meta.dir, "../../roles"),
        pluginLockPath: lockPath,
      });
      const ctx = {
        cwd,
        hasUI,
        isProjectTrusted: true,
        ui: { notify() {}, setStatus() {}, setWidget() {} },
        sessionManager: {
          getSessionId: () => sessionId,
          getSessionFile: () => sessionFile,
          getHeader: () => ({ type: "session", id: sessionId, ...(parentSession ? { parentSession } : {}) }),
          getBranch: () => [],
          getEntries: () => [],
        },
      };
      const emit = async (name: string, ev: any = {}) => {
        let out: any;
        for (const fn of handlers.get(name) ?? []) {
          const r = await fn(ev, ctx);
          if (r !== undefined) out = r;
        }
        return out;
      };
      return { emit, activeTools: () => activeTools, events };
    };

    // 7a) Top-level main session -> activates coordinator (has enhance_flow_start, hides write/edit/bash)
    const pMain = makeSessionProbe("main-1", mainFile, undefined, true);
    await pMain.emit("session_start");
    const mainPrompt = await pMain.emit("before_agent_start", { systemPrompt: ["BASE"] });
    expect(pMain.activeTools()).toContain("enhance_flow_start");
    expect(pMain.activeTools()).not.toContain("write");
    expect(mainPrompt?.systemPrompt?.length).toBeGreaterThan(1);
    await pMain.emit("session_shutdown");

    // 7b) Top-level forked sibling session (parentSession is sibling .jsonl, NOT enclosing dir) -> STILL activates coordinator!
    const pFork = makeSessionProbe("fork-1", forkFile, mainFile, true);
    await pFork.emit("session_start");
    const forkPrompt = await pFork.emit("before_agent_start", { systemPrompt: ["BASE"] });
    expect(pFork.activeTools()).toContain("enhance_flow_start");
    expect(pFork.activeTools()).not.toContain("write");
    expect(forkPrompt?.systemPrompt?.length).toBeGreaterThan(1);
    await pFork.emit("session_shutdown");

    // 7c) Native OMP task subagent (nested inside parent stem + parentSession header) -> BYPASSES defaultRole='on', keeps write/edit/bash!
    const pTask = makeSessionProbe("sub-asm-1", taskSubFile, mainFile, false);
    await pTask.emit("session_start");
    const taskPrompt = await pTask.emit("before_agent_start", { systemPrompt: ["BASE"] });
    expect(pTask.activeTools()).toEqual(["read", "grep", "bash", "edit", "write"]);
    expect(taskPrompt).toBeUndefined();
    await pTask.emit("session_shutdown");

    // 7d) Built-in OMP __advisor sub-session (nested inside parent stem without parentSession header) -> ALSO bypasses defaultRole='on'!
    const pAdv = makeSessionProbe("sub-adv-1", advisorSubFile, undefined, false);
    await pAdv.emit("session_start");
    const advPrompt = await pAdv.emit("before_agent_start", { systemPrompt: ["BASE"] });
    expect(pAdv.activeTools()).toEqual(["read", "grep", "bash", "edit", "write"]);
    expect(advPrompt).toBeUndefined();
    await pAdv.emit("session_shutdown");
  });
});

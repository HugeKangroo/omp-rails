import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import type { EvidenceContractSpec, ExpectedCoverageSpec, ObservedToolCall } from "../../src/core/types.ts";
import createEnhanceExtension from "../../src/entry.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner, RoleStepContext, RoleTurnOutcome } from "../../src/flow/orchestrator.ts";
import { buildAndValidateStartGraph } from "../../src/omp/graph-dispatch.ts";
import { discoverRoles, parseRoleYaml } from "../../src/roles/loader.ts";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omp-enhance-${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeHarness(options: {
  cwd: string;
  globalDir: string;
  lockPath: string;
  runner?: RoleSessionRunner;
  maxRepairRounds?: number;
  shouldSendThrow?: () => boolean;
}) {
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const messages: Array<{ content: string; customType?: string; details?: any; opts?: any }> = [];
  const pi: any = {
    cwd: options.cwd,
    typebox: {
      String: () => ({ type: "string" }),
      Number: () => ({ type: "number" }),
      Boolean: () => ({ type: "boolean" }),
      Array: (item: unknown) => ({ type: "array", items: item }),
      Optional: (item: unknown) => item,
      Union: (items: unknown[]) => ({ anyOf: items }),
      Literal: (value: unknown) => ({ const: value }),
      Record: (_k: unknown, v: unknown) => ({ type: "object", additionalProperties: v }),
      Object: (props: Record<string, unknown>) => ({ type: "object", properties: props }),
    },
    getAllTools: () => [
      { name: "read" }, { name: "write" }, { name: "edit" }, { name: "grep" }, { name: "glob" }, { name: "find" }, { name: "bash" },
    ],
    getActiveTools: () => ["read", "write", "edit", "grep", "glob", "find", "bash"],
    setActiveTools: async () => {},
    registerCommand: (name: string, def: any) => commands.set(name, def),
    registerTool: (def: any) => tools.set(def.name, def),
    registerMessageRenderer: () => {},
    on: (ev: string, fn: (...args: any[]) => any) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
    appendEntry: () => {},
    sendMessage: (msg: any, opts?: any) => {
      if (msg?.customType === "omp-enhance-flow-event" && options.shouldSendThrow?.()) {
        throw new Error("Simulated host sendMessage failure");
      }
      messages.push({ ...msg, opts });
    },
  };

  writeText(
    options.lockPath,
    JSON.stringify({
      settings: {
        "omp-enhance": {
          defaultRole: "coordinator",
          flowRoutingMode: "auto",
          supervisorEnabled: false,
          ...(options.maxRepairRounds !== undefined ? { flowMaxRepairRounds: options.maxRepairRounds } : {}),
        },
      },
    }),
  );
  createEnhanceExtension(pi, {
    globalRolesDir: options.globalDir,
    pluginLockPath: options.lockPath,
    ...(options.runner ? { runnerFactory: () => options.runner! } : {}),
  });
  return { commands, tools, handlers, messages };
}

function makeHandoff(
  stepCtx: RoleStepContext,
  summary: string,
  opts?: { verdict?: "ready" | "needs_input"; artifactPaths?: string[]; questionsForUser?: string[] },
): RoleTurnOutcome {
  const calls: ObservedToolCall[] = [
    { toolCallId: `tc-${stepCtx.stageId}`, toolName: "write", isError: false, touchedPaths: opts?.artifactPaths ?? [], timestamp: new Date().toISOString() },
  ];
  const env = createAndVerifyHandoff({
    store: stepCtx.store,
    role: stepCtx.role,
    cwd: stepCtx.cwd,
    mandate: stepCtx.mandate,
    stageId: stepCtx.stageId,
    toTarget: stepCtx.toTarget,
    verdict: opts?.verdict ?? "ready",
    summary,
    artifactPaths: opts?.artifactPaths,
    questionsForUser: opts?.questionsForUser,
    baselineSnapshot: stepCtx.beforeSnapshot,
    observedCalls: calls,
  });
  return { envelope: env, observedCalls: calls, assistantText: summary, usage: null };
}

describe("Phase 22 (review-2026-11-29 Phase 21 follow-up): Pre-Completion Mandate Rev Guard, Durable Outbox & Open-Item Query, Order-Independent Workflow Compiler", () => {
  test("1. Linear single dev: mid-flight blue->red change rejects stale rev-1 completion, re-runs on rev-2 to deliver red.txt, and blocks when maxRepairRounds=0", async () => {
    // 1a) With repair round available -> auto-reconciles rev-1 blue.txt to rev-2 red.txt!
    const cwd = makeTmpDir("p22-lin-ok");
    const globalDir = makeTmpDir("p22-lin-ok-g");
    const lockPath = path.join(makeTmpDir("p22-lin-ok-l"), "lock.json");

    let firstTurnEntered!: () => void;
    const firstTurnEnteredP = new Promise<void>((r) => { firstTurnEntered = r; });
    let releaseFirstTurn!: () => void;
    const releaseFirstTurnP = new Promise<void>((r) => { releaseFirstTurn = r; });

    const seenRevs: number[] = [];
    let secondTurnUpstreamArtifacts: string[] = [];
    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        seenRevs.push(stepCtx.mandate.rev);
        if (stepCtx.mandate.rev === 1) {
          firstTurnEntered();
          await releaseFirstTurnP;
          writeText(path.join(stepCtx.cwd, "blue.txt"), "blue v1\n");
          return makeHandoff(stepCtx, "Delivered blue.txt (rev 1)", { artifactPaths: ["blue.txt"] });
        }
        secondTurnUpstreamArtifacts = (stepCtx.upstreamHandoff?.artifacts ?? []).map((a) => a.path);
        writeText(path.join(stepCtx.cwd, "red.txt"), "red v2\n");
        return makeHandoff(stepCtx, "Delivered red.txt (rev 2)", { artifactPaths: ["red.txt"] });
      },
    };

    const h = makeHarness({ cwd, globalDir, lockPath, runner, maxRepairRounds: 1 });
    const ctx = { cwd, hasUI: false };

    const runP = h.tools.get("enhance_flow_start")!.execute("lin-start", {
      roles: ["dev"], goal: "交付蓝版 blue.txt", acceptance: ["生成 blue.txt"], wait: true,
    }, null, null, ctx);

    await firstTurnEnteredP;
    const activeId = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("lin-st", {}, null, null, ctx)).content[0].text).flowId as string;
    for (const fn of h.handlers.get("message_end") ?? []) await fn({ message: { role: "user", content: "改交红版 red.txt" } }, ctx);
    await h.tools.get("enhance_flow_steer")!.execute("lin-steer", {
      flowId: activeId, message: "改交红版 red.txt", goal: "交付红版 red.txt", acceptance: ["生成 red.txt"], nonGoals: ["不再以 blue.txt 结项"],
    }, null, null, ctx);
    releaseFirstTurn();

    const finalOut = JSON.parse((await runP).content[0].text);
    expect(finalOut.status).toBe("completed");
    expect(seenRevs).toEqual([1, 2]);
    expect(secondTurnUpstreamArtifacts).toContain("blue.txt");
    expect(existsSync(path.join(cwd, "red.txt"))).toBe(true);
    expect(finalOut.finalEnvelope.mandateRev).toBe(2);
    expect(finalOut.finalEnvelope.summary).toContain("red.txt");

    // Reloaded status points to red!
    const hReload = makeHarness({ cwd, globalDir, lockPath });
    const reloaded = JSON.parse((await hReload.tools.get("enhance_flow_status")!.execute("lin-re", { flowId: activeId }, null, null, ctx)).content[0].text);
    expect(reloaded.status).toBe("completed");
    expect(reloaded.goal).toBe("交付红版 red.txt");

    // 1b) With maxRepairRounds=0 (only blue.txt produced) -> MUST block completion, keep mandate active, and show red pending on reload!
    const cwdBlk = makeTmpDir("p22-lin-blk");
    let blkEntered!: () => void;
    const blkEnteredP = new Promise<void>((r) => { blkEntered = r; });
    let releaseBlk!: () => void;
    const releaseBlkP = new Promise<void>((r) => { releaseBlk = r; });
    const blkRunner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        blkEntered();
        await releaseBlkP;
        writeText(path.join(stepCtx.cwd, "blue.txt"), "blue only\n");
        return makeHandoff(stepCtx, "Delivered blue.txt", { artifactPaths: ["blue.txt"] });
      },
    };
    const hBlk = makeHarness({ cwd: cwdBlk, globalDir, lockPath: path.join(makeTmpDir("p22-blk-l"), "lock.json"), runner: blkRunner, maxRepairRounds: 0 });
    const blkCtx = { cwd: cwdBlk, hasUI: false };
    const blkP = hBlk.tools.get("enhance_flow_start")!.execute("blk-start", {
      roles: ["dev"], goal: "交付蓝版 blue.txt", acceptance: ["生成 blue.txt"], maxRepairRounds: 0, wait: true,
    }, null, null, blkCtx);
    await blkEnteredP;
    const blkId = JSON.parse((await hBlk.tools.get("enhance_flow_status")!.execute("blk-st", {}, null, null, blkCtx)).content[0].text).flowId as string;
    for (const fn of hBlk.handlers.get("message_end") ?? []) await fn({ message: { role: "user", content: "改交红版 red.txt" } }, blkCtx);
    await hBlk.tools.get("enhance_flow_steer")!.execute("blk-steer", {
      flowId: blkId, message: "改交红版 red.txt", goal: "交付红版 red.txt", acceptance: ["生成 red.txt"],
    }, null, null, blkCtx);
    releaseBlk();

    const blkOut = JSON.parse((await blkP).content[0].text);
    expect(blkOut.status).toBe("blocked");
    expect(blkOut.reason).toContain("rev 1 -> rev 2");
    expect(existsSync(path.join(cwdBlk, "red.txt"))).toBe(false);

    const store = new EnhanceStore(path.join(cwdBlk, ".omp-enhance", "state.sqlite"));
    try {
      const cp = store.getFlowCheckpoint(blkId)!;
      expect(cp.status).toBe("blocked");
      expect(cp.goal).toBe("交付红版 red.txt");
      const mandate = store.getMandate(cp.mandateId)!;
      expect(mandate.status).toBe("active");
      expect(mandate.rev).toBe(2);
      // Optimistic concurrency fence: completeMandate with stale expectedRev=1 MUST refuse!
      expect(store.completeMandate(mandate.id, 1)).toBeNull();
      expect(store.getMandate(mandate.id)!.status).toBe("active");
    } finally {
      store.close();
    }
  });

  test("2. Single-node DAG dev: mid-flight blue->red change rejects stale rev-1 completion, self-reopens on rev-2 to deliver red.txt, and blocks when maxRepairRounds=0", async () => {
    const cwd = makeTmpDir("p22-dag-ok");
    const globalDir = makeTmpDir("p22-dag-ok-g");
    const lockPath = path.join(makeTmpDir("p22-dag-ok-l"), "lock.json");

    let entered!: () => void;
    const enteredP = new Promise<void>((r) => { entered = r; });
    let release!: () => void;
    const releaseP = new Promise<void>((r) => { release = r; });

    const seenRevs: number[] = [];
    let secondUpstreamArtifacts: string[] = [];
    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        seenRevs.push(stepCtx.mandate.rev);
        if (stepCtx.mandate.rev === 1) {
          entered();
          await releaseP;
          writeText(path.join(stepCtx.cwd, "blue.txt"), "blue dag\n");
          return makeHandoff(stepCtx, "DAG blue.txt", { artifactPaths: ["blue.txt"] });
        }
        secondUpstreamArtifacts = (stepCtx.upstreamHandoff?.artifacts ?? []).map((a) => a.path);
        writeText(path.join(stepCtx.cwd, "red.txt"), "red dag\n");
        return makeHandoff(stepCtx, "DAG red.txt", { artifactPaths: ["red.txt"] });
      },
    };

    const h = makeHarness({ cwd, globalDir, lockPath, runner, maxRepairRounds: 1 });
    const ctx = { cwd, hasUI: false };

    const runP = h.tools.get("enhance_flow_start")!.execute("dag-start", {
      goal: "交付蓝版 blue.txt",
      nodes: [{ id: "worker", kind: "role", role: "dev", dependsOn: [], brief: { owns: "生成蓝版", acceptance: ["生成 blue.txt"] } }],
      wait: true,
    }, null, null, ctx);

    await enteredP;
    const flowId = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("dag-st", {}, null, null, ctx)).content[0].text).flowId as string;
    for (const fn of h.handlers.get("message_end") ?? []) await fn({ message: { role: "user", content: "改交红版 red.txt" } }, ctx);
    await h.tools.get("enhance_flow_steer")!.execute("dag-steer", {
      flowId, message: "改交红版 red.txt", goal: "交付红版 red.txt", acceptance: ["生成 red.txt"],
    }, null, null, ctx);
    release();

    const out = JSON.parse((await runP).content[0].text);
    expect(out.status).toBe("completed");
    expect(seenRevs).toEqual([1, 2]);
    expect(secondUpstreamArtifacts).toContain("blue.txt");
    expect(existsSync(path.join(cwd, "red.txt"))).toBe(true);
    expect(out.finalEnvelope.mandateRev).toBe(2);

    // 2b) Single-node DAG with maxRepairRounds=0 -> blocked, NOT completed!
    const cwdBlk = makeTmpDir("p22-dag-blk");
    let bEnt!: () => void;
    const bEntP = new Promise<void>((r) => { bEnt = r; });
    let bRel!: () => void;
    const bRelP = new Promise<void>((r) => { bRel = r; });
    const hBlk = makeHarness({
      cwd: cwdBlk, globalDir, lockPath: path.join(makeTmpDir("p22-dag-blk-l"), "lock.json"), maxRepairRounds: 0,
      runner: {
        async runRoleTurn(stepCtx) {
          bEnt(); await bRelP;
          writeText(path.join(stepCtx.cwd, "blue.txt"), "blue only\n");
          return makeHandoff(stepCtx, "DAG blue only", { artifactPaths: ["blue.txt"] });
        },
      },
    });
    const bCtx = { cwd: cwdBlk, hasUI: false };
    const bP = hBlk.tools.get("enhance_flow_start")!.execute("dag-b-start", {
      goal: "交付蓝版 blue.txt",
      nodes: [{ id: "worker", kind: "role", role: "dev", dependsOn: [], brief: { owns: "生成蓝版", acceptance: ["生成 blue.txt"] } }],
      policies: { maxRepairRounds: 0 },
      wait: true,
    }, null, null, bCtx);
    await bEntP;
    const bId = JSON.parse((await hBlk.tools.get("enhance_flow_status")!.execute("dag-b-st", {}, null, null, bCtx)).content[0].text).flowId as string;
    for (const fn of hBlk.handlers.get("message_end") ?? []) await fn({ message: { role: "user", content: "改交红版 red.txt" } }, bCtx);
    await hBlk.tools.get("enhance_flow_steer")!.execute("dag-b-steer", {
      flowId: bId, message: "改交红版 red.txt", goal: "交付红版 red.txt", acceptance: ["生成 red.txt"],
    }, null, null, bCtx);
    bRel();
    const bOut = JSON.parse((await bP).content[0].text);
    expect(bOut.status).toBe("blocked");
    expect(existsSync(path.join(cwdBlk, "red.txt"))).toBe(false);
  });

  test("3. Durable notification outbox: retries after host sendMessage failure AND replays once on session restart when process closes before flush", async () => {
    // 3a) First sendMessage throws -> retry succeeds once without being dropped by lastReportedKeys!
    const cwd1 = makeTmpDir("p22-outbox-retry");
    const globalDir = makeTmpDir("p22-outbox-g");
    const lockPath1 = path.join(makeTmpDir("p22-outbox-l1"), "lock.json");

    let failSend = true;
    const fastRunner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) { return makeHandoff(stepCtx, "Finished background report"); },
    };
    const h1 = makeHarness({ cwd: cwd1, globalDir, lockPath: lockPath1, runner: fastRunner, shouldSendThrow: () => failSend });
    const ctx1 = { cwd: cwd1, sessionId: "sess-alpha", hasUI: true, isIdle: () => true, ui: { setWidget() {}, setStatus() {}, notify() {} } };

    const s1 = JSON.parse((await h1.tools.get("enhance_flow_start")!.execute("o1", {
      roles: ["reviewer"], goal: "Audit report retry",
    }, null, null, ctx1)).content[0].text);
    expect(s1.started).toBe(true);

    // Wait past 60ms coalesce timer -> first send attempt throws!
    await Bun.sleep(140);
    const events1 = () => h1.messages.filter((m) => m.customType === "omp-enhance-flow-event");
    expect(events1()).toHaveLength(0);

    // Host recovers -> flushing delivers the buffered settlement cleanly ONCE!
    failSend = false;
    for (const fn of h1.handlers.get("agent_end") ?? []) await fn({ messages: [] }, ctx1);
    expect(events1()).toHaveLength(1);
    expect(events1()[0]!.content).toContain(s1.flowId);

    // Subsequent agent_end does NOT duplicate!
    for (const fn of h1.handlers.get("agent_end") ?? []) await fn({ messages: [] }, ctx1);
    expect(events1()).toHaveLength(1);

    // 3b) Process exits BEFORE sending (foreground busy turn active while flow completes, then session_shutdown) -> restart replays ONCE!
    const cwd2 = makeTmpDir("p22-outbox-restart");
    const lockPath2 = path.join(makeTmpDir("p22-outbox-l2"), "lock.json");
    const h2 = makeHarness({ cwd: cwd2, globalDir, lockPath: lockPath2, runner: fastRunner });
    const busyCtx = { cwd: cwd2, sessionId: "sess-beta", hasUI: true, isIdle: () => false, ui: { setWidget() {}, setStatus() {}, notify() {} } };
    for (const fn of h2.handlers.get("before_agent_start") ?? []) await fn({ systemPrompt: [] }, busyCtx);
    const s2 = JSON.parse((await h2.tools.get("enhance_flow_start")!.execute("o2", {
      roles: ["reviewer"], goal: "Audit before crash",
    }, null, null, busyCtx)).content[0].text);
    await Bun.sleep(60);
    expect(h2.messages.filter((m) => m.customType === "omp-enhance-flow-event")).toHaveLength(0);

    // Process exits before agent_end ever runs!
    for (const fn of h2.handlers.get("session_shutdown") ?? []) await fn({}, busyCtx);

    // Fresh restarted harness opens the original session -> session_start replays ONCE!
    const h2Restart = makeHarness({ cwd: cwd2, globalDir, lockPath: lockPath2, runner: fastRunner });
    const reopenCtx = { cwd: cwd2, sessionId: "sess-beta", hasUI: true, isIdle: () => true, ui: { setWidget() {}, setStatus() {}, notify() {} } };
    for (const fn of h2Restart.handlers.get("session_start") ?? []) await fn({}, reopenCtx);
    const replayed = h2Restart.messages.filter((m) => m.customType === "omp-enhance-flow-event");
    expect(replayed).toHaveLength(1);
    expect(replayed[0]!.content).toContain(s2.flowId);
    expect(replayed[0]!.content).toContain("Audit before crash");

    // Second restart emits ZERO duplicates because delivered_event_key was persisted!
    const h2Restart2 = makeHarness({ cwd: cwd2, globalDir, lockPath: lockPath2, runner: fastRunner });
    for (const fn of h2Restart2.handlers.get("session_start") ?? []) await fn({}, reopenCtx);
    expect(h2Restart2.messages.filter((m) => m.customType === "omp-enhance-flow-event")).toHaveLength(0);
  });

  test("4. Unbounded waiting_input discovery & ID-less resume survive 55 newer completed tasks", async () => {
    const cwd = makeTmpDir("p22-wait-55");
    const globalDir = makeTmpDir("p22-wait-55-g");
    const lockPath = path.join(makeTmpDir("p22-wait-55-l"), "lock.json");

    let phase: "ask" | "finish" = "ask";
    let receivedReply = "";
    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        if (phase === "ask") {
          return makeHandoff(stepCtx, "Need user decision on color palette", {
            verdict: "needs_input",
            questionsForUser: ["请问选深色还是浅色主题？"],
          });
        }
        receivedReply = stepCtx.taskPrompt;
        writeText(path.join(stepCtx.cwd, "theme.txt"), "dark\n");
        return makeHandoff(stepCtx, "Applied dark theme", { artifactPaths: ["theme.txt"] });
      },
    };

    const h1 = makeHarness({ cwd, globalDir, lockPath, runner });
    const ctx = { cwd, hasUI: false };
    const waitStart = JSON.parse((await h1.tools.get("enhance_flow_start")!.execute("w1", {
      roles: ["dev"], goal: "配置主题色", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(waitStart.status).toBe("waiting_input");
    const waitFlowId = JSON.parse((await h1.tools.get("enhance_flow_status")!.execute("wst", {}, null, null, ctx)).content[0].text).flowId as string;

    // Insert 55 newer completed normal Flows (exceeding both 20-row summary & 50-row archive/resume caps!)
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      for (let i = 1; i <= 55; i++) {
        const fid = `flow-done-${String(i).padStart(3, "0")}`;
        const m = store.upsertMandate({ goal: `Routine task #${i}`, flowId: fid });
        const ts = new Date(Date.now() + i * 1000).toISOString();
        store.saveFlowCheckpoint({
          flowId: fid, mandateId: m.id, goal: m.goal, cwd, roleChain: ["dev"], status: "completed",
          currentIndex: 1, repairRound: 0, lastHandoffId: null, maxRepairRounds: 2,
          snapshotJson: JSON.stringify({ flowId: fid, mandateId: m.id, goal: m.goal, cwd, roleChain: ["dev"], status: "completed", currentIndex: 1, repairRound: 0, startedAt: ts, endedAt: ts, activeStageId: null, entries: [], stages: [] }),
          hasPendingVerification: false, updatedAt: ts,
        });
      }
      expect(store.getFlowCheckpoint(waitFlowId)).not.toBeNull();
    } finally {
      store.close();
    }

    // Fresh restarted harness finds waiting_input in status, /flow status, activeWorkloads, AND ID-less resume!
    phase = "finish";
    const h2 = makeHarness({ cwd, globalDir, lockPath, runner });
    const st = JSON.parse((await h2.tools.get("enhance_flow_status")!.execute("st-55", {}, null, null, ctx)).content[0].text);
    expect((st.flows as any[]).some((f) => f.flowId === waitFlowId && f.status === "waiting_input")).toBe(true);

    await h2.commands.get("flow")!.handler("status", ctx);
    expect(h2.messages.at(-1)?.content ?? "").toContain("请问选深色还是浅色主题？");

    let sysPrompt: string[] = [];
    for (const fn of h2.handlers.get("before_agent_start") ?? []) {
      const res = await fn({ systemPrompt: sysPrompt }, ctx);
      if (Array.isArray(res?.systemPrompt)) sysPrompt = res.systemPrompt;
    }
    expect(sysPrompt.join("\n")).toContain(waitFlowId);
    expect(sysPrompt.join("\n")).toContain("status=waiting_input");

    // An empty host start has no authority to answer the waiting question.
    const unknown = JSON.parse((await h2.tools.get("enhance_flow_control")!.execute("unknown", {
      action: "resume", message: "选深色主题", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(unknown).toMatchObject({ blockedByAuthorityGuard: true, turnOrigin: "unknown" });
    for (const fn of h2.handlers.get("message_end") ?? []) await fn({ message: { role: "user", content: "选深色主题" } }, ctx);

    // ID-less resume (NO flowId passed!) MUST locate waitFlowId and finish!
    const resumed = JSON.parse((await h2.tools.get("enhance_flow_control")!.execute("res-idless", {
      action: "resume", message: "选深色主题", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(resumed.status).toBe("completed");
    expect(receivedReply).toContain("选深色主题");
    expect(existsSync(path.join(cwd, "theme.txt"))).toBe(true);
  });

  test("5. Internal workflow compiler is declaration-order independent: swapping draft & deliver preserves gate-before-deliver waves, ancestor locks, and outer contracts on deliver", () => {
    const cwd = makeTmpDir("p22-wf-order");
    const coverage: ExpectedCoverageSpec = {
      filePath: "results/out.json", arrayPath: "items", keyField: "id", requiredKeys: ["a", "b"],
    };
    const contract: EvidenceContractSpec = {
      filePath: "results/audit.json", expectedCountField: "expected", actualCountField: "actual",
    };

    const makeRoleYaml = (reversed: boolean) => {
      const draftBlock = [
        "    - id: draft",
        '      title: "Draft"',
        "      depends_on: []",
        '      lock_protected: ["spec.json"]',
        "      exit_gate:",
        '        command: "python3 check.py"',
      ];
      const deliverBlock = [
        "    - id: deliver",
        '      title: "Deliver"',
        '      depends_on: ["draft"]',
      ];
      return [
        "id: custom-method",
        'name: "Custom Method"',
        'description: "Two-phase method with gate"',
        "stance: |",
        "  Draft then deliver.",
        "method:",
        '  - "Follow phases"',
        "workflow:",
        "  phases:",
        ...(reversed ? [...deliverBlock, ...draftBlock] : [...draftBlock, ...deliverBlock]),
        "",
      ].join("\n");
    };

    const roleForward = parseRoleYaml(makeRoleYaml(false), "project", path.join(cwd, ".omp/roles/custom-method.yaml"));
    const roleReversed = parseRoleYaml(makeRoleYaml(true), "project", path.join(cwd, ".omp/roles/custom-method.yaml"));

    const buildFor = (roleSpec: typeof roleForward) => {
      const map = discoverRoles({ cwd, isProjectTrusted: true });
      map.set(roleSpec.id, roleSpec);
      return buildAndValidateStartGraph({
        params: { roles: [roleSpec.id], expectedCoverage: [coverage], evidenceContracts: [contract] },
        goal: "Execute custom method",
        cwd,
        rolesMap: map,
        defaultMaxRepairRounds: 2,
      });
    };

    const builtFwd = buildFor(roleForward);
    const builtRev = buildFor(roleReversed);
    expect(builtFwd.validation.ok).toBe(true);
    expect(builtRev.validation.ok).toBe(true);

    // Exact same waves in BOTH declaration orders: draft (W0) -> draft__gate (W1) -> deliver (W2)!
    expect(builtFwd.validation.waves).toEqual([["custom-method__draft"], ["custom-method__draft__gate"], ["custom-method__deliver"]]);
    expect(builtRev.validation.waves).toEqual(builtFwd.validation.waves);

    const deliverFwd = builtFwd.spec.nodes.find((n) => n.id === "custom-method__deliver")!;
    const deliverRev = builtRev.spec.nodes.find((n) => n.id === "custom-method__deliver")!;
    const draftRev = builtRev.spec.nodes.find((n) => n.id === "custom-method__draft")!;

    // deliver depends on draft__gate (NOT draft!), holds isFinalWorkflowPhase, lockedProtected, AND outer contracts!
    expect(deliverFwd.dependsOn).toEqual(["custom-method__draft__gate"]);
    expect(deliverRev.dependsOn).toEqual(["custom-method__draft__gate"]);
    expect(deliverRev.isFinalWorkflowPhase).toBe(true);
    expect(deliverRev.expectedCoverage).toEqual([coverage]);
    expect(deliverRev.evidenceContracts).toEqual([contract]);
    expect(deliverRev.lockedProtected).toContain("spec.json");

    // draft MUST NOT steal isFinalWorkflowPhase or outer contracts even when declared last!
    expect(draftRev.isFinalWorkflowPhase).toBeUndefined();
    expect(draftRev.expectedCoverage).toBeUndefined();
    expect(draftRev.evidenceContracts).toBeUndefined();

    // Omitted depends_on serial workflow (`algo`) keeps exact original order!
    const algoMap = discoverRoles({ cwd, isProjectTrusted: true });
    const builtAlgo = buildAndValidateStartGraph({
      params: { roles: ["algo"], expectedCoverage: [coverage] },
      goal: "Run algo",
      cwd,
      rolesMap: algoMap,
      defaultMaxRepairRounds: 2,
    });
    expect(builtAlgo.validation.ok).toBe(true);
    expect(builtAlgo.validation.waves).toEqual([
      ["algo__audit"], ["algo__align_metric"], ["algo__baseline"], ["algo__iterate"], ["algo__deliver"],
    ]);
    expect(builtAlgo.spec.nodes.find((n) => n.id === "algo__deliver")?.expectedCoverage).toEqual([coverage]);
  });
});

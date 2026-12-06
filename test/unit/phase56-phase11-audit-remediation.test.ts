import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { computeSnapshotFingerprint, snapshotWorkspace } from "../../src/core/fs.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import ompEnhance from "../../src/entry.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { classifyBudgetPauseReply } from "../../src/flow/settle-handoff.ts";
import { FlowRoomManager } from "../../src/flow/state.ts";
import { createGitWorktreeManager } from "../../src/flow/worktree.ts";
import { runWithSessionSupervisor } from "../../src/jobs/supervisor.ts";
import { isHostAutoRetryTail } from "../../src/omp/flow-input-sync.ts";
import { collectWorkspaceFlowSnapshots } from "../../src/omp/hub-helpers.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { createManagedWorkspace } from "../../src/omp/workspace.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import { openFlowRoomOverlay } from "../../src/ui/flow-room.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omp-enhance-p56-${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function git(cwd: string, args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

function initGitRepo(cwd: string): void {
  git(cwd, ["init"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test"]);
  writeText(path.join(cwd, "README.md"), "# fixture\n");
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", "init"]);
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("Phase 56 (Phase 11 Audit Remediation): Origin, Final Delivery Gate, Budget/Cancel, Outbox, QA, Supervisor & /flow UI", () => {
  test("T1: Advisor aftermath clears on next human turn (idle & queued), thinking-retry resolves query, and smart continuation preserves human authority", async () => {
    const cwd = makeTempDir("origin");
    const handlers = new Map<string, Array<(ev: any, ctx: any) => Promise<any> | any>>();
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    const pi: any = {
      cwd,
      on(ev: string, fn: any) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); },
      registerTool(spec: any) { tools.set(spec.name, spec); },
      registerCommand(name: string, spec: any) { commands.set(name, spec); },
      registerMessageRenderer() {},
      sendMessage() {},
      getAllTools: () => [{ name: "read" }],
      getActiveTools: () => ["read"],
      async setActiveTools() {},
    };
    ompEnhance(pi, { builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "none") });

    const branchEntries: any[] = [{ type: "message", message: { role: "user", content: "Initial human prompt" } }];
    const ctx: any = {
      cwd, hasUI: false,
      sessionManager: { getSessionId: () => "sess-p56-origin", getBranch: () => branchEntries },
    };
    await commands.get("coord").handler("", ctx);

    // 1. Advisor turn runs and ends, leaving branch ending at Advisor custom message.
    branchEntries.push({ type: "custom_message", customType: "advisor", content: "Advisor note" });
    for (const fn of handlers.get("message_end") ?? []) await fn({ message: { role: "custom", customType: "advisor", content: "Advisor note" } }, ctx);
    for (const fn of handlers.get("agent_start") ?? []) await fn({}, ctx);
    const advisorBlocked = await tools.get("enhance_flow_control").execute("tc-adv", { action: "cancel", flowId: "absent" }, undefined, undefined, ctx);
    expect(String(advisorBlocked.content?.[0]?.text ?? "")).toContain("non-human-triggered (advisor)");
    for (const fn of handlers.get("agent_end") ?? []) await fn({ messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] }, ctx);

    // 2. Human sends next prompt (idle path): input fires while branch STILL ends at Advisor!
    for (const fn of handlers.get("input") ?? []) await fn({ text: "Cancel absent now" }, ctx);
    for (const fn of handlers.get("before_agent_start") ?? []) await fn({ systemPrompt: "BASE", messages: [] }, ctx);
    for (const fn of handlers.get("agent_start") ?? []) await fn({}, ctx);
    branchEntries.push({ type: "message", message: { role: "user", content: "Cancel absent now" } });
    for (const fn of handlers.get("message_end") ?? []) await fn({ message: { role: "user", content: "Cancel absent now" } }, ctx);
    const afterAdvisorIdle = await tools.get("enhance_flow_control").execute("tc-idle", { action: "cancel", flowId: "absent" }, undefined, undefined, ctx);
    expect(JSON.parse(String(afterAdvisorIdle.content?.[0]?.text ?? "{}")).error).toContain('Unknown flowId "absent"');
    for (const fn of handlers.get("agent_end") ?? []) await fn({ messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }] }, ctx);

    // 3. Queued/programmatic human prompt after Advisor (no input hook, message_end(user) increments user count).
    branchEntries.push({ type: "custom_message", customType: "advisor", content: "Second advisor note" });
    for (const fn of handlers.get("message_end") ?? []) await fn({ message: { role: "custom", customType: "advisor", content: "Second advisor note" } }, ctx);
    for (const fn of handlers.get("agent_start") ?? []) await fn({}, ctx);
    for (const fn of handlers.get("agent_end") ?? []) await fn({ messages: [{ role: "assistant", content: [{ type: "text", text: "adv2" }] }] }, ctx);

    branchEntries.push({ type: "message", message: { role: "user", content: "Queued human prompt" } });
    for (const fn of handlers.get("message_end") ?? []) await fn({ message: { role: "user", content: "Queued human prompt" } }, ctx);
    for (const fn of handlers.get("agent_start") ?? []) await fn({}, ctx);
    const afterAdvisorQueued = await tools.get("enhance_flow_control").execute("tc-queued", { action: "cancel", flowId: "absent" }, undefined, undefined, ctx);
    expect(JSON.parse(String(afterAdvisorQueued.content?.[0]?.text ?? "{}")).error).toContain('Unknown flowId "absent"');

    // 4. Smart unexpected-stop continuation (visible text assistant w/o tool calls + plain developer prompt) preserves human authority.
    const smartBranch = [
      { type: "message", message: { role: "user", content: "Fix bug" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "I will check next." }], stopReason: "stop" } },
      { type: "message", message: { role: "developer", content: "Continue your response." } },
    ];
    expect(isHostAutoRetryTail(undefined, { sessionManager: { getBranch: () => smartBranch } })).toBe(true);
    const advisorSmartBranch = [
      ...smartBranch,
      { type: "custom_message", customType: "advisor", content: "Advisor hijack" },
    ];
    expect(isHostAutoRetryTail(undefined, { sessionManager: { getBranch: () => advisorSmartBranch } })).toBe(false);
  });

  test("T2: final pre-landing delivery gate blocks upstream artifact drift/deletion & undeclared sandbox files while allowing gitignored build artifacts", async () => {
    const cwd = makeTempDir("delivery-gate");
    initGitRepo(cwd);
    writeText(path.join(cwd, ".gitignore"), "ignored_out/\n");
    git(cwd, ["add", ".gitignore"]);
    git(cwd, ["commit", "-m", "add gitignore"]);

    const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "none"), builtinRolesDir: BUILTIN_ROLES_DIR });
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const worktreeManager = createGitWorktreeManager();
    const mandate = store.upsertMandate({ goal: "Draft plan then write app", flowId: "flw-p56-drift" });
    const worker = roles.get("worker")!;
    const dev = roles.get("dev")!;
    const spec = compileLinearChain([worker, dev], mandate.goal, { soloBlindCritiqueMode: "off", maxRepairRounds: 1 });
    const val = validateFlowGraph({ spec, roles, isGitRepo: true });
    expect(val.ok).toBe(true);

    // Scenario A: worker creates plan.md, dev pauses; during pause plan.md drifts and undeclared extra.txt is written.
    let devCalls = 0;
    let sandboxDirSeen = "";
    const driftRunner = {
      async runRoleTurn(c: any) {
        sandboxDirSeen = c.cwd;
        if (c.role.id === "worker") {
          writeText(path.join(c.cwd, "plan.md"), "APPROVED PLAN v1\n");
          const call = { toolCallId: "p1", toolName: "write", isError: false, touchedPaths: ["plan.md"], timestamp: new Date().toISOString() };
          return {
            envelope: createAndVerifyHandoff({
              store: c.store, role: c.role, cwd: c.cwd, mandate: c.mandate, toTarget: c.toTarget,
              verdict: "ready", summary: "Plan written", artifactPaths: ["plan.md"], observedCalls: [call], nodeId: c.nodeId,
            }),
            observedCalls: [call], assistantText: "plan",
          };
        }
        devCalls += 1;
        if (devCalls === 1) {
          const call = { toolCallId: "d1", toolName: "read", isError: false, touchedPaths: ["plan.md"], timestamp: new Date().toISOString() };
          return {
            envelope: createAndVerifyHandoff({
              store: c.store, role: c.role, cwd: c.cwd, mandate: c.mandate, toTarget: c.toTarget,
              verdict: "needs_input", questionsForUser: ["Proceed?"], summary: "Paused", artifactPaths: [], observedCalls: [call], nodeId: c.nodeId,
            }),
            observedCalls: [call], assistantText: "pause",
          };
        }
        writeText(path.join(c.cwd, "app.ts"), "export const x = 1;\n");
        const call = { toolCallId: "d2", toolName: "write", isError: false, touchedPaths: ["app.ts"], timestamp: new Date().toISOString() };
        return {
          envelope: createAndVerifyHandoff({
            store: c.store, role: c.role, cwd: c.cwd, mandate: c.mandate, toTarget: c.toTarget,
            verdict: "ready", summary: "App written", artifactPaths: ["app.ts"], observedCalls: [call], nodeId: c.nodeId,
          }),
          observedCalls: [call], assistantText: "done",
        };
      },
    };
    const paused = await executeFlowGraph({
      cwd, flowId: "flw-p56-drift", mandate, roles, spec, validation: val, runner: driftRunner as any, store, worktreeManager,
    });
    expect(paused.status).toBe("waiting_input");
    expect(sandboxDirSeen).toBeTruthy();

    // Tamper with upstream planner artifact and drop an undeclared file in sandbox during pause
    writeText(path.join(sandboxDirSeen, "plan.md"), "TAMPERED PLAN\n");
    writeText(path.join(sandboxDirSeen, "extra.txt"), "undeclared\n");

    const blocked = await executeFlowGraph({
      cwd, flowId: "flw-p56-drift", mandate, roles, spec, validation: val, runner: driftRunner as any, store, worktreeManager,
      initialState: paused.finalState, resumeReplyText: "Go ahead",
    });
    expect(blocked.status).toBe("blocked");
    expect(blocked.reason ?? "").toMatch(/drifted|unverified|undeclared/i);
    expect(existsSync(path.join(cwd, "plan.md"))).toBe(false);
    expect(existsSync(path.join(cwd, "extra.txt"))).toBe(false);
    expect(existsSync(sandboxDirSeen)).toBe(true); // Sandbox preserved for inspection

    // Scenario B: ignored_out/cache.txt (gitignored) does NOT block landing
    const m2 = store.upsertMandate({ goal: "Write app with ignored output", flowId: "flw-p56-ign" });
    const spec2 = compileLinearChain([dev], m2.goal, { soloBlindCritiqueMode: "off", maxRepairRounds: 1 });
    const val2 = validateFlowGraph({ spec: spec2, roles, isGitRepo: true });
    const ignRunner = {
      async runRoleTurn(c: any) {
        writeText(path.join(c.cwd, "ok.ts"), "export const ok = true;\n");
        writeText(path.join(c.cwd, "ignored_out", "cache.txt"), "ignored\n");
        const call = { toolCallId: "i1", toolName: "write", isError: false, touchedPaths: ["ok.ts"], timestamp: new Date().toISOString() };
        return {
          envelope: createAndVerifyHandoff({
            store: c.store, role: c.role, cwd: c.cwd, mandate: c.mandate, toTarget: c.toTarget,
            verdict: "ready", summary: "Wrote ok.ts", artifactPaths: ["ok.ts"], observedCalls: [call], nodeId: c.nodeId,
          }),
          observedCalls: [call], assistantText: "ok",
        };
      },
    };
    const res2 = await executeFlowGraph({
      cwd, flowId: "flw-p56-ign", mandate: m2, roles, spec: spec2, validation: val2, runner: ignRunner as any, store, worktreeManager,
    });
    expect(res2.status).toBe("completed");
    expect(readFileSync(path.join(cwd, "ok.ts"), "utf8")).toContain("ok = true");
    expect(existsSync(path.join(cwd, "ignored_out", "cache.txt"))).toBe(false);
    store.close();
  });

  test("T3: natural-language budget pause replies classify accurately & cancel checkpoint preserves full usage without double-counting", async () => {
    expect(classifyBudgetPauseReply("好的，请继续")).toBe("approve");
    expect(classifyBudgetPauseReply("同意继续盲评")).toBe("approve");
    expect(classifyBudgetPauseReply("Yes, please continue.")).toBe("approve");
    expect(classifyBudgetPauseReply("算了取消")).toBe("cancel");
    expect(classifyBudgetPauseReply("No, stop.")).toBe("cancel");
    expect(classifyBudgetPauseReply("改成蓝色方案再继续")).toBe("revise");
    expect(classifyBudgetPauseReply("大概还要多少钱？")).toBe("unclear");
    expect(classifyBudgetPauseReply("等等")).toBe("unclear");

    const cwd = makeTempDir("budget-cancel");
    const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "none"), builtinRolesDir: BUILTIN_ROLES_DIR });
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const mandate = store.upsertMandate({ goal: "Draft output.txt", flowId: "flw-p56-budget" });
    const worker = roles.get("worker")!;
    const spec = compileLinearChain([worker], mandate.goal, { soloBlindCritiqueMode: "always", maxRepairRounds: 1 });
    spec.policies.maxCostUsd = 5;

    let authorRuns = 0;
    let criticRuns = 0;
    const runner = {
      async runRoleTurn(c: any) {
        if (c.role.id === "reviewer") {
          criticRuns += 1;
          const call = { toolCallId: "r1", toolName: "read", isError: false, touchedPaths: ["output.txt"], timestamp: new Date().toISOString() };
          return {
            envelope: createAndVerifyHandoff({
              store: c.store, role: c.role, cwd: c.cwd, mandate: c.mandate, toTarget: c.toTarget,
              verdict: "ready", summary: "Approved", artifactPaths: [], observedCalls: [call], nodeId: c.nodeId,
              observedUsage: { inputTokens: 100, outputTokens: 20, costUsd: 1 },
            }),
            observedCalls: [call], assistantText: "approved",
          };
        }
        authorRuns += 1;
        writeText(path.join(c.cwd, "output.txt"), "hello\n");
        const call = { toolCallId: "w1", toolName: "write", isError: false, touchedPaths: ["output.txt"], timestamp: new Date().toISOString() };
        return {
          envelope: createAndVerifyHandoff({
            store: c.store, role: c.role, cwd: c.cwd, mandate: c.mandate, toTarget: c.toTarget,
            verdict: "ready", summary: "Drafted", artifactPaths: ["output.txt"], observedCalls: [call], nodeId: c.nodeId,
            observedUsage: { inputTokens: 1000, outputTokens: 200, costUsd: 10 },
          }),
          observedCalls: [call], assistantText: "draft",
        };
      },
    };

    const valBudget = validateFlowGraph({ spec, roles, isGitRepo: false });
    const paused = await executeFlowGraph({ cwd, flowId: "flw-p56-budget", mandate, roles, spec, validation: valBudget, runner: runner as any, store });
    expect(paused.status).toBe("waiting_input");
    expect(authorRuns).toBe(1);
    expect(criticRuns).toBe(0);

    const pausedCloneForCancel = structuredClone(paused.finalState);

    // Cancel at budget pause preserves author usage (10)
    const cancelled = await executeFlowGraph({
      cwd, flowId: "flw-p56-budget", mandate, roles, spec, validation: valBudget, runner: runner as any, store,
      initialState: pausedCloneForCancel, resumeReplyText: "算了取消",
    });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.finalState.totalUsage?.costUsd).toBe(10);

    // Unclear reply stays paused with 0 new calls
    const unclear = await executeFlowGraph({
      cwd, flowId: "flw-p56-budget", mandate, roles, spec, validation: valBudget, runner: runner as any, store,
      initialState: structuredClone(paused.finalState), resumeReplyText: "等等",
    });
    expect(unclear.status).toBe("waiting_input");
    expect(authorRuns).toBe(1);
    expect(criticRuns).toBe(0);

    // Natural-language Chinese approval advances directly to blind critique with 0 author re-runs
    const approved = await executeFlowGraph({
      cwd, flowId: "flw-p56-budget", mandate, roles, spec, validation: valBudget, runner: runner as any, store,
      initialState: structuredClone(unclear.finalState), resumeReplyText: "好的，请继续",
    });
    expect(approved.status).toBe("completed");
    expect(authorRuns).toBe(1);
    expect(criticRuns).toBe(1);
    expect(approved.finalState.totalUsage?.costUsd).toBe(11);
    store.close();
  });

  test("T4: outbox non-blocking confirm retries cleanly after writer lock & branch eventIds prevent duplicate delivery on reopen", async () => {
    const cwd = makeTempDir("outbox-lock");
    const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");
    const sent: Array<{ content: string; eventIds?: string[] }> = [];
    const branchEntries: any[] = [];
    const pi: any = {
      cwd,
      sendMessage(msg: any) {
        if (msg?.customType === "omp-enhance-flow-event") {
          sent.push({ content: String(msg.content ?? ""), eventIds: msg.details?.eventIds });
          branchEntries.push({ type: "custom_message", customType: "omp-enhance-flow-event", content: msg.content, details: msg.details });
        }
      },
      sendUserMessage() {},
      registerMessageRenderer() {},
    };
    const hub = createWorkspaceHub(pi, { builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "none") });
    const ctx: any = {
      cwd, hasUI: false, isIdle: () => true,
      sessionManager: { getSessionId: () => "sess-lock", getSessionFile: () => path.join(cwd, "session.jsonl"), getBranch: () => branchEntries,
        flush: () => writeFileSync(path.join(cwd, "session.jsonl"), branchEntries.map(e => JSON.stringify(e)).join("\n") + "\n"),
      },
    };
    const ws = hub.getWorkspace(cwd, ctx);
    const m = ws.store.upsertMandate({ goal: "Outbox lock test", flowId: "flw-lock" });
    ws.store.saveFlowCheckpoint({
      flowId: "flw-lock", mandateId: m.id, goal: m.goal, cwd, roleChain: ["worker"],
      status: "completed", currentIndex: 1, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
      snapshotJson: JSON.stringify({ flowId: "flw-lock", status: "completed", goal: m.goal, roleChain: ["worker"], entries: [] }),
      updatedAt: new Date().toISOString(),
    });
    ws.store.recordFlowSettlementOutbox("flw-lock", "key-lock-1", "[Flow Event · completed] flowId=flw-lock", "sess-lock");

    // Hold a write lock from an external SQLite connection while triggering replay
    const locker = new Database(dbPath);
    locker.exec("BEGIN IMMEDIATE");
    const t0 = performance.now();
    expect(() => hub.replayUndeliveredSettlements(ctx, ws)).not.toThrow();
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(500); // Non-blocking: does not stall 5000ms busy_timeout
    expect(sent.length).toBe(0);

    // Release lock -> scheduled fallback delivers once with details.eventIds and confirms delivered
    locker.exec("ROLLBACK");
    locker.close();
    await Bun.sleep(450);
    expect(sent.length).toBe(1);
    expect(sent[0]!.eventIds?.length).toBeGreaterThanOrEqual(1);

    // Reopen fresh hub with same branch containing details.eventIds -> zero duplicate sends even if outbox row were re-queued
    hub.disposeAll();
    const sent2: string[] = [];
    const hub2 = createWorkspaceHub(
      { cwd, sendMessage: (msg: any) => { sent2.push(String(msg?.content ?? "")); }, sendUserMessage() {}, registerMessageRenderer() {} } as any,
      { builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "none") },
    );
    const ws2 = hub2.getWorkspace(cwd, ctx);
    expect(hub2.replayUndeliveredSettlements(ctx, ws2)).toBe(0);
    expect(sent2.length).toBe(0);
    hub2.disposeAll();
  });

  test("T5: nested .gitignore & .git/info/exclude keep QA workspace fingerprint stable while TurnTracker catches nested .gitignore edits", () => {
    const cwd = makeTempDir("nested-gitignore");
    initGitRepo(cwd);
    writeText(path.join(cwd, "sub", ".gitignore"), "generated/\n");
    writeText(path.join(cwd, "sub", "src.ts"), "export const v = 1;\n");
    writeText(path.join(cwd, ".git", "info", "exclude"), "local-cache/\n");
    git(cwd, ["add", "sub/.gitignore", "sub/src.ts"]);
    git(cwd, ["commit", "-m", "add nested gitignore"]);

    const before = snapshotWorkspace(cwd);
    const fpBefore = computeSnapshotFingerprint(before);

    // Writing to subdir-ignored and info/exclude-ignored paths does not alter snapshot or fingerprint
    writeText(path.join(cwd, "sub", "generated", "artifact.tmp"), "build output\n");
    writeText(path.join(cwd, "local-cache", "temp.log"), "cache\n");
    const after = snapshotWorkspace(cwd);
    expect(after.has("sub/generated/artifact.tmp")).toBe(false);
    expect(after.has("local-cache/temp.log")).toBe(false);
    expect(computeSnapshotFingerprint(after)).toBe(fpBefore);

    // TurnTracker incremental bash snapshot honors nested .gitignore & .git/info/exclude AND detects nested .gitignore edits
    const tracker = new TurnTracker();
    tracker.beginTurn(cwd);
    const c1 = tracker.recordToolExecutionEnd(cwd, { toolCallId: "b1", toolName: "bash", input: { command: "echo ok" }, exitCode: 0 });
    expect(c1.testedTreeFingerprint).toBe(fpBefore);
    writeText(path.join(cwd, "sub", ".gitignore"), "generated/\nsrc.ts\n");
    const c2 = tracker.recordToolExecutionEnd(cwd, { toolCallId: "b2", toolName: "bash", input: { command: "echo ok" }, exitCode: 0 });
    expect(c2.testedTreeFingerprint).toBe(computeSnapshotFingerprint(snapshotWorkspace(cwd)));
    expect(c2.testedTreeFingerprint).not.toBe(fpBefore);
  });

  test("T6: supervisor downgrades abort when active tool already superseded a prior trailing error, but still aborts with no active tool", async () => {
    const roles = discoverRoles({ cwd: process.cwd(), globalRolesDir: path.join(makeTempDir("sup"), "none"), builtinRolesDir: BUILTIN_ROLES_DIR });
    const supRole = roles.get("reviewer")!;

    // Active grep tool supersedes prior completed trailing error
    let abortsActive = 0;
    const resActive = await runWithSessionSupervisor({
      supervisorRole: supRole, goal: "Search files", initialDelayMs: 10, minIntervalMs: 10, maxIntervalMs: 50,
      getPulse: () => ({
        calls: 2, summary: "read:ok; bash:error",
        lastCompletedError: { toolCallId: "failed", name: "bash", endedMs: 10, summary: "failed command" },
        activeTool: { toolCallId: "search", name: "grep", startedMs: 11, elapsedSec: 1, lastActivitySecAgo: 1, summary: "grep foo" },
      }),
      inspector: { evaluatePulse: async () => ({ action: "abort", reason: "saw prior error", nextCheckSec: 5 }) },
      onSteer: async () => {},
      onAbort: async () => { abortsActive += 1; },
      run: async () => { await Bun.sleep(60); return "done"; },
    });
    expect(resActive.result).toBe("done");
    expect(abortsActive).toBe(0);
    expect(resActive.decisions[0]?.action).toBe("continue");

    // Without an active tool, trailing error still allows genuine abort
    let abortsIdle = 0;
    const resIdle = await runWithSessionSupervisor({
      supervisorRole: supRole, goal: "Stuck after error", initialDelayMs: 10, minIntervalMs: 10, maxIntervalMs: 50,
      getPulse: () => ({
        calls: 2, summary: "read:ok; bash:error",
        lastCompletedError: { toolCallId: "failed", name: "bash", endedMs: 10, summary: "failed command" },
        activeTool: null,
      }),
      inspector: { evaluatePulse: async () => ({ action: "abort", reason: "stuck after error", nextCheckSec: 5 }) },
      onSteer: async () => {},
      onAbort: async () => { abortsIdle += 1; },
      run: async () => { await Bun.sleep(80); return "done"; },
    });
    expect(abortsIdle).toBe(1);
    expect(resIdle.decisions[0]?.action).toBe("abort");
  });

  test("T7: /flow UI handles cancelled unanswered stage, mixed escalation, pending-to-live timeline, 201+ search cache, and unbound keys", async () => {
    const cwd = makeTempDir("flow-ui");
    const db = path.join(cwd, ".omp-enhance", "state.sqlite");
    const ctx: any = { cwd, hasUI: false, sessionManager: { getSessionId: () => "s-ui", getBranch: () => [], getEntries: () => [] } };

    // 7a. Cancelled unanswered stage + mixed escalation
    let round = 0;
    const runner = {
      async runRoleTurn(c: any) {
        round += 1;
        writeText(path.join(c.cwd, "out.txt"), `r${round}`);
        const call = { toolCallId: `t${round}`, toolName: "write", isError: false, touchedPaths: ["out.txt"], timestamp: new Date().toISOString() };
        const envelope = createAndVerifyHandoff({
          store: c.store, role: c.role, cwd: c.cwd, mandate: c.mandate, toTarget: c.toTarget,
          verdict: "needs_input",
          questionsForUser: [round === 1 ? "WHICH COLOR?" : "WHICH FONT?"],
          escalationTarget: round === 1 ? "user" : "coordinator",
          summary: "Need decision", artifactPaths: ["out.txt"], observedCalls: [call], nodeId: c.nodeId,
        });
        return { envelope, observedCalls: [call], assistantText: "ask" };
      },
    };
    const ws = createManagedWorkspace(
      { getAllTools: () => [], sendMessage() {} } as any, cwd, true,
      { globalRolesDir: path.join(cwd, "none"), builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: path.join(cwd, "none.json"), runnerFactory: () => runner as any },
    );
    try {
      const m = ws.store.upsertMandate({ goal: "Color then font", flowId: "F-MIX" });
      const roles = [ws.roles.get("worker")!];
      const spec = compileLinearChain(roles, m.goal, { soloBlindCritiqueMode: "off", maxRepairRounds: 2 });
      const val = validateFlowGraph({ spec, roles: ws.roles, isGitRepo: false });
      await ws.startManagedFlow({ ctx, flowId: "F-MIX", roles, mandate: m, initialHandoff: null, maxRepairRounds: 2, background: false, graphSpec: spec, graphValidation: val });
      await ws.resumeManagedFlow(ctx, false, undefined, undefined, "F-MIX", { replyText: "Blue" });

      // Mixed escalation: Round 1 stays user-answered, Round 2 is coordinator waiting
      let mixedSpecText = "";
      await openFlowRoomOverlay({
        targets: [{ cwd, room: ws.room, listSnapshots: () => collectWorkspaceFlowSnapshots(ws) }],
        ctx: {
          cwd,
          ui: {
            custom: async (f: any) => {
              const c = f({ requestRender() {} }, {}, null, () => {});
              try { c.render(120); c.handleInput("j"); mixedSpecText = c.render(120).join("\n"); } finally { c.dispose(); }
            },
          },
        },
      });
      expect(mixedSpecText).toContain("历史确认问题（已答复）:");
      expect(mixedSpecText).not.toContain("历史向总秘书确认的问题（已答复）:");
      expect(mixedSpecText).toContain("主控确认");

      // Cancel while Round 2 is unanswered -> Round 2 shows 已中止 / 中止前未答复的问题 (never 已答复 / 需要你拍板)
      ws.store.cancelFlowCheckpoint("F-MIX");
      let cancelledTaskText = "";
      let cancelledRound2Text = "";
      await openFlowRoomOverlay({
        targets: [{ cwd, room: ws.room, listSnapshots: () => collectWorkspaceFlowSnapshots(ws) }],
        ctx: {
          cwd,
          ui: {
            custom: async (f: any) => {
              const c = f({ requestRender() {} }, {}, null, () => {});
              try {
                cancelledTaskText = c.render(120).join("\n");
                c.handleInput("j"); c.handleInput("j");
                cancelledRound2Text = c.render(120).join("\n");
              } finally { c.dispose(); }
            },
          },
        },
      });
      expect(cancelledTaskText).not.toContain("需要你拍板");
      expect(cancelledRound2Text).toContain("已中止");
      expect(cancelledRound2Text).toContain("中止前未答复的问题:");
      expect(cancelledRound2Text).toContain("无需操作（任务已取消）");
    } finally {
      await ws.shutdown();
    }

    // 7b. 201+ archive search, search caching, pending->live timeline jump, and unbound Esc/Enter hints
    const store = new EnhanceStore(db);
    const room = new FlowRoomManager(undefined, store, cwd);
    for (let i = 0; i < 201; i++) {
      const id = `ARCH-${String(i).padStart(3, "0")}`;
      const m = store.upsertMandate({ goal: id, flowId: id });
      const ts = new Date().toISOString();
      store.saveFlowCheckpoint({
        flowId: id, mandateId: m.id, goal: id, cwd, roleChain: ["dev"], status: "completed",
        currentIndex: 1, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
        snapshotJson: JSON.stringify({ flowId: id, mandateId: m.id, goal: id, cwd, roleChain: ["dev"], status: "completed", startedAt: ts, endedAt: ts, updatedAt: ts, activeStageId: null, entries: [], stages: [] }),
        updatedAt: ts,
      });
    }
    const target = { cwd, room, listSnapshots: () => collectWorkspaceFlowSnapshots({ cwd, room, store } as any) };
    let searchReads = 0;
    const origSearch = room.searchPersistedSnapshots.bind(room);
    room.searchPersistedSnapshots = (q: string, lim?: number) => { searchReads += 1; return origSearch(q, lim); };

    const unboundKb = { keysFor: () => [], matchesId: () => false };
    let foundOldest = "";
    let unboundHeader = "";
    let unboundCancelFooter = "";
    await openFlowRoomOverlay({
      targets: [target],
      ctx: {
        cwd,
        ui: {
          custom: async (f: any) => {
            const c = f({ requestRender() {} }, {}, unboundKb, () => {});
            try {
              c.render(112);
              for (const ch of "/ARCH-000\r") c.handleInput(ch);
              // The host explicitly unbound Enter. Keep editing until the advertised fallback.
              expect(c.render(112).at(-1)).toContain("Ctrl+G 保留筛选");
              c.handleInput("\x07");
              foundOldest = c.render(112).slice(0, 4).join("\n");
              const readsAfterFirst = searchReads;
              // 6 navigation cycles on unchanged filter must hit cache (0 additional SQLite searches)
              for (let i = 0; i < 6; i++) { c.handleInput(i % 2 ? "k" : "j"); c.render(112); }
              expect(searchReads).toBe(readsAfterFirst);
              // Enter detail with '1' (Enter unbound) and verify no phantom Esc/Enter hints
              c.handleInput("1");
              const detailLines = c.render(112);
              unboundHeader = detailLines[0] ?? "";
              expect(unboundHeader).toContain("关闭(q)");
              expect(unboundHeader).not.toContain("Esc");
              // Switch to a cancellable flow to test confirm banner hints
            } finally { c.dispose(); }
          },
        },
      },
    });
    expect(foundOldest).toContain("ARCH-000");

    // Test unbound confirm banner & pending->live timeline jump
    const ts = new Date().toISOString();
    const baseSnap: any = {
      flowId: "LIVE-1", mandateId: "m-live", goal: "LIVE-1", cwd, roleChain: ["A", "dev"], status: "running",
      startedAt: ts, endedAt: null, updatedAt: ts, activeStageId: null,
      stages: [{ stageId: "A", nodeId: "A", roleId: "A", roleName: "A", round: 0, status: "ready", startedAt: ts, notes: [], calls: [] }],
      entries: [{ id: "eA", side: "left", tone: "info", speaker: "A", text: "A", stageId: "A", timestamp: ts }],
      graphSnapshot: { preset: "custom", nodes: [{ nodeId: "A", kind: "role", role: "A", status: "succeeded" }, { nodeId: "B", kind: "role", role: "dev", status: "pending" }] },
    };
    let liveSnap = baseSnap;
    let timelineAfterStart = "";
    await openFlowRoomOverlay({
      targets: [{ cwd, room, listSnapshots: () => [liveSnap] }],
      ctx: {
        cwd,
        ui: {
          custom: async (f: any) => {
            const c = f({ requestRender() {} }, {}, unboundKb, () => {});
            try {
              c.render(112);
              c.handleInput("j"); c.handleInput("j"); c.handleInput("1");
              c.render(112);
              // Confirm cancel banner with unbound Enter & Esc
              c.handleInput("\x18");
              unboundCancelFooter = c.render(112).at(-1) ?? "";
              c.handleInput("n");
              // Specialist B starts live while user is on summary tab
              liveSnap = {
                ...baseSnap, activeStageId: "sB",
                stages: [...baseSnap.stages, { stageId: "sB", nodeId: "B", roleId: "dev", roleName: "B", round: 0, status: "running", startedAt: ts, notes: [], calls: [] }],
                entries: [...baseSnap.entries, { id: "eB", side: "left", tone: "info", speaker: "B", text: "B-msg", stageId: "sB", timestamp: ts }],
                graphSnapshot: { preset: "custom", nodes: [baseSnap.graphSnapshot.nodes[0], { nodeId: "B", kind: "role", role: "dev", status: "running", activeStageId: "sB" }] },
              };
              await Bun.sleep(480);
              c.handleInput("2");
              timelineAfterStart = c.render(112).slice(0, 8).join("\n");
            } finally { c.dispose(); }
          },
        },
      },
    });
    expect(unboundCancelFooter).toContain("按 n 放弃");
    expect(unboundCancelFooter).not.toContain("Esc");
    expect(unboundCancelFooter).not.toContain("Enter");
    expect(timelineAfterStart).toContain("▸ ▶ [B]");
    expect(timelineAfterStart).toContain("专员: B");

    store.close();
  });
});

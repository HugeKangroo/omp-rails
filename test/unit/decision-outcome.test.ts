import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDagSteps } from "../../src/core/dag-graph.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import type { RunState } from "../../src/core/types.ts";
import { DagScheduler, runStateFilePath } from "../../src/runner/dag-scheduler.ts";
import { externalIssue, requiresReconciliation } from "../../src/runner/run-store.ts";
import type { SchedulerRuntime } from "../../src/runner/step-verify.ts";

const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
const done = { outcome: "done", assistantText: "ok", usage } as const;
const settings = { ...DEFAULT_SETTINGS, rigor: "balanced" as const };
const after = { id: "after", title: "notify", goal: "notify", mode: "read" as const, review: false, dependsOn: ["first"] };
const oldCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
const roots: string[] = [];
function project() {
  const root = mkdtempSync(join(tmpdir(), "rails-outcome-"));
  roots.push(root);
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
  const cwd = join(root, "project");
  mkdirSync(cwd);
  return cwd;
}
afterEach(() => {
  if (oldCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = oldCache;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("legacy omitted retry policy and explicit retryable=false respect pending confirmation on restart", async () => {
  for (const scenario of ["legacy", "approved", "decision-only"]) {
    const policy = scenario === "decision-only" ? true : undefined;
    const cwd = project(), file = runStateFilePath(cwd), trace: string[] = [];
    const runtime: SchedulerRuntime = {
      settings, isProjectTrusted: true,
      async executeTurn({ step, readOnlyRepair, onExternalSideEffect }) {
        if (step.id === "after") trace.push("notify");
        else if (!readOnlyRepair) {
          trace.push("register");
          onExternalSideEffect?.({ phase: "start", toolName: "register", callId: "1" });
          onExternalSideEffect?.({ phase: "result", toolName: "register", callId: "1", isError: trace.length === 1 });
        }
        return done;
      },
    };
    const initial = new DagScheduler();
    initial.startRun({ cwd, goal: "register once", runtime, steps: [
      { id: "first", title: "first", goal: "register", mode: "action", retryable: false }, after,
    ] });
    await initial.waitForIdle();
    const old: RunState = JSON.parse(readFileSync(file, "utf8"));
    expect(old.steps[0]!.decision?.kind).toBe("unconfirmed_action");
    old.steps[0]!.retryable = policy;
    if (scenario === "decision-only") {
      delete old.steps[0]!.lastExternalFailed;
      delete old.steps[0]!.actionLedger;
    }
    writeFileSync(file, JSON.stringify(old));
    const next = new DagScheduler();
    next.hydrate(cwd);
    expect(next.getRun()!.steps[0]!.retryable).toBe(policy === true);
    await next.answerDecision("first", "2", runtime);
    await next.waitForIdle();
    expect(next.getRun()!.status).toBe("waiting_decision");
    expect(trace).toEqual(["register"]);
    const approve = scenario === "approved";
    await next.answerDecision("first", approve ? "允许重新登记" : "1", runtime, {
      allowActionRetry: approve,
      reconciliationDecision: approve ? "retry" : "confirmed",
    });
    await next.waitForIdle();
    expect(trace).toEqual(approve ? ["register", "register", "notify"] : ["register", "notify"]);
  }
});

test("externalIssue and requiresReconciliation apply strictly to non-retryable action steps", () => {
  const retryableStep = buildDagSteps([{ id: "query", title: "query", goal: "check", mode: "action", retryable: true }])[0]!;
  retryableStep.lastExternalFailed = true;
  retryableStep.actionLedger = { inFlight: [], failedCalls: ["query:1"], succeededCalls: 0, seq: 1 };
  expect(externalIssue(retryableStep)).toBeUndefined();
  expect(requiresReconciliation(retryableStep)).toBe(false);

  const oneShot = buildDagSteps([{ id: "submit", title: "submit", goal: "post", mode: "action", retryable: false }])[0]!;
  oneShot.lastExternalFailed = true;
  oneShot.actionLedger = { inFlight: [], failedCalls: ["submit:1"], succeededCalls: 0, seq: 1 };
  expect(externalIssue(oneShot)).toBe("hold");
  expect(requiresReconciliation(oneShot)).toBe(true);
});

test("ordinary questions accept natural language answers, reject out-of-range indices and counter-questions, and honor explicit cancel commands", async () => {
  const answerUrl = "https://example.invalid/catalog?query=two";
  for (const reply of ["取消", "停止", "stop", "cancel", "请先查一下第 2 页", answerUrl]) {
    const cwd = project(), s = new DagScheduler(), trace: string[] = [];
    const runtime: SchedulerRuntime = {
      settings, isProjectTrusted: true,
      async executeTurn({ step }) {
        trace.push(step.id);
        return step.id === "first" && step.attempt === 1
          ? { ...done, outcome: "needs_decision", decision: { question: "下一步？", options: ["方案 A", "取消本次任务"], askedAt: Date.now() } }
          : done;
      },
    };
    s.startRun({ cwd, goal: "wait", runtime, steps: [{ id: "first", title: "first", goal: "ask", mode: "read" }, after] });
    await s.waitForIdle();
    for (const nonAnswer of ["9", "能否取消本次任务？", "cancel?"]) {
      await s.answerDecision("first", nonAnswer, runtime);
      expect(s.getRun()!.status).toBe("waiting_decision");
    }
    await s.answerDecision("first", reply, runtime);
    await s.waitForIdle();
    const isCancel = ["取消", "停止", "stop", "cancel"].includes(reply);
    expect(s.getRun()!.status).toBe(isCancel ? "cancelled" : "completed");
    expect(trace).toEqual(isCancel ? ["first"] : ["first", "first", "after"]);
  }
});

test("one-shot action errors or missing receipts pause for reconciliation while write steps never freeze on local commands", async () => {
  for (const [result, expectedHold] of [["error", true], ["missing", true], ["ok", false]] as const) {
    const cwd = project(), s = new DagScheduler(), trace: string[] = [];
    const runtime: SchedulerRuntime = {
      settings, isProjectTrusted: true,
      async executeTurn({ step, readOnlyRepair, onExternalSideEffect }) {
        if (step.id === "after") trace.push("notify");
        else if (!readOnlyRepair) {
          trace.push("register");
          onExternalSideEffect?.({ phase: "start", toolName: "register", callId: "1" });
          if (result !== "missing") onExternalSideEffect?.({ phase: "result", toolName: "register", callId: "1", isError: result === "error" });
        }
        return done;
      },
      async reviewStep() { return { result: { passed: true, verdict: "PASS", issues: [] }, usage }; },
    };
    s.startRun({ cwd, goal: "notify only after registration", runtime, steps: [
      { id: "first", title: "first", goal: "register", mode: "action", verify: ["test -d ."], retryable: false },
      after,
    ] });
    await s.waitForIdle();
    if (expectedHold) {
      expect(trace).toEqual(["register"]);
      expect(s.getRun()!.steps[0]!.decision?.kind).toBe("unconfirmed_action");
      await s.answerDecision("first", "2", runtime);
      expect(s.getRun()!.status).toBe("waiting_decision");
      await s.answerDecision("first", "已人工核实完成", runtime, { reconciliationDecision: "confirmed" });
      await s.waitForIdle();
    }
    expect(trace).toEqual(["register", "notify"]);
    expect(s.getRun()!.status).toBe("completed");
  }
});

test("one-shot action repairs its report without repeating a successful submission after a blind review failure", async () => {
  const cwd = project(), s = new DagScheduler(), trace: string[] = [];
  const runtime: SchedulerRuntime = {
    settings, isProjectTrusted: true,
    async executeTurn({ step, readOnlyRepair, onExternalSideEffect }) {
      if (step.id === "after") trace.push("notify");
      else if (readOnlyRepair) trace.push("repair");
      else {
        trace.push("submit");
        onExternalSideEffect?.({ phase: "start", toolName: "submit", callId: "once" });
        onExternalSideEffect?.({ phase: "result", toolName: "submit", callId: "once", receipt: "OK" });
      }
      return done;
    },
    async reviewStep() {
      const passed = trace.includes("repair");
      return { result: { passed, verdict: passed ? "PASS" : "FAIL", issues: passed ? [] : ["fix the report"] }, usage };
    },
  };
  s.startRun({ cwd, goal: "prepare and review", runtime, steps: [
    { id: "first", title: "first", goal: "submit once", mode: "action", retryable: false, review: true }, after,
  ] });
  await s.waitForIdle();
  expect(s.getRun()!.status).toBe("completed");
  expect(trace).toEqual(["submit", "repair", "notify"]);
});

for (const repeatHold of [false, true]) {
  test("raising a budget never releases an interrupted export, repeated hold=" + repeatHold, async () => {
    const cwd = project();
    const file = runStateFilePath(cwd);
    const trace: string[] = [];
    const began = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const budget = Promise.withResolvers<void>();
    const runtime: SchedulerRuntime = {
      settings: { ...settings, rigor: "fast", maxCostUsd: 0.05 }, isProjectTrusted: true,
      onStateChange(run) { if (run.budgetPaused) budget.resolve(); },
      async executeTurn({ step, userBrief }) {
        trace.push(step.id);
        if (step.id === "prepare") {
          await began.promise;
          return { ...done, usage: { ...usage, costUsd: 0.06 } };
        }
        if (step.id === "export") {
          began.resolve();
          await release.promise;
        }
        if (step.id === "local") expect(userBrief).toContain("只在本机处理");
        return done;
      },
    };
    const first = new DagScheduler();
    first.startRun({
      cwd, goal: "process", runtime,
      steps: [
        { id: "prepare", title: "prepare", goal: "prepare", mode: "read" },
        { id: "local", title: "local", goal: "local", mode: "read", dependsOn: ["prepare"] },
        { id: "export", title: "export", goal: "export", mode: "action", retryable: false },
      ],
    });
    await budget.promise;
    const snapshot = readFileSync(file);
    release.resolve();
    await first.waitForIdle();
    writeFileSync(file, snapshot);
    trace.length = 0;
    const cold = new DagScheduler();
    expect(cold.hydrate(cwd)?.steps[2]?.status).toBe("paused");
    if (repeatHold) {
      cold.pauseRun("export");
      cold.pauseRun("export");
    }
    await cold.answerDecision("", "预算加到2美元", runtime, {
      budgetDecision: "continue", newMaxCostUsd: 2, humanPrompts: ["预算加到2美元，只在本机处理"],
    });
    await cold.waitForIdle();
    expect(trace).toEqual(["local"]);
    expect(cold.getRun()?.steps[2]?.status).toBe("paused");
    expect(cold.getRun()?.steps[1]?.status).toBe("passed");
    await expect(cold.resumeRun(runtime, true, "local")).rejects.toThrow(/不可恢复/);
    expect(trace).toEqual(["local"]);
  });
}

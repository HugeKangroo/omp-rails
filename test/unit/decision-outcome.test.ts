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

test("old v4 omitted retry policy and explicit retryable still respect pending confirmation on restart", async () => {
  for (const scenario of ["legacy", "retryable", "ordinary", "approved", "decision-only"]) {
    const policy = scenario === "legacy" || scenario === "approved" ? undefined : scenario === "retryable" || scenario === "decision-only";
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
    expect(old.steps[0]!.retryable).toBe(false);
    old.steps[0]!.retryable = policy;
    if (policy !== false) delete old.steps[0]!.hadExternalSideEffect;
    if (scenario === "decision-only") {
      delete old.steps[0]!.lastExternalFailed;
      delete old.steps[0]!.actionLedger;
    }
    writeFileSync(file, JSON.stringify(old));
    const next = new DagScheduler();
    next.hydrate(cwd);
    expect(next.getRun()!.steps[0]!.retryable).toBe(policy === true);
    await next.answerDecision("first", "2", runtime, { allowActionRetry: true });
    await next.waitForIdle();
    expect(next.getRun()!.status).toBe("waiting_decision");
    if (scenario !== "decision-only") expect(next.getRun()!.steps[0]!.actionLedger?.failedCalls).toEqual(["register:1"]);
    expect(trace).toEqual(["register"]);
    const approve = scenario === "approved";
    await next.answerDecision("first", approve ? "允许重新登记" : "1", runtime, { allowActionRetry: approve || scenario === "retryable" });
    await next.waitForIdle();
    expect(trace).toEqual(approve ? ["register", "register", "notify"] : ["register", "notify"]);
  }
});

test("a failure flag alone cannot authorize a retry without a matched failure receipt", () => {
  const step = buildDagSteps([{ id: "query", title: "query", goal: "check", mode: "action", retryable: true }])[0]!;
  step.lastExternalFailed = true;
  step.actionLedger = { inFlight: [], failedCalls: [], succeededCalls: 0, seq: 1 };
  expect(externalIssue(step)).toBe("hold");
  expect(requiresReconciliation(step)).toBe(true);
  step.actionLedger.failedCalls.push("query:1");
  expect(externalIssue(step)).toBe("retry");
  expect(requiresReconciliation(step)).toBe(false);
});

test("ordinary questions distinguish stopping from pausing, asking, and choosing a pause option", async () => {
  const answerUrl = "https://example.invalid/catalog?query=two";
  for (const reply of ["取消", "停止", "stop", "cancel", answerUrl]) {
    const cwd = project(), s = new DagScheduler(), trace: string[] = [];
    const runtime: SchedulerRuntime = {
      settings, isProjectTrusted: true,
      async executeTurn({ step }) {
        trace.push(step.id);
        return step.id === "first" && step.attempt === 1
          ? { ...done, outcome: "needs_decision", decision: { question: "下一步？", options: ["稍后再查", "取消本次任务"], askedAt: Date.now() } }
          : done;
      },
    };
    s.startRun({ cwd, goal: "wait", runtime, steps: [{ id: "first", title: "first", goal: "ask", mode: "read" }, after] });
    await s.waitForIdle();
    for (const ask of ["1", "暂停，等我回来", "请先暂停", "能否取消本次任务？", "能否取消本次任务", "cancel?"]) {
      await s.answerDecision("first", ask, runtime);
      await s.waitForIdle();
      expect(s.getRun()!.status).toBe("waiting_decision");
      expect(trace).toEqual(["first"]);
    }
    await s.answerDecision("first", reply, runtime);
    await s.waitForIdle();
    const proceed = reply === answerUrl;
    expect(s.getRun()!.status).toBe(proceed ? "completed" : "cancelled");
    expect(trace).toEqual(proceed ? ["first", "first", "after"] : ["first"]);
  }
});

test("a one-time action error, external write error or missing receipt blocks delivery despite a passing file check", async () => {
  for (const mode of ["write", "action"] as const) {
    for (const [result, retryable] of [
      ["error", false], ["missing", undefined], ["missing", true], ["ok", undefined],
      ...(mode === "write" ? [["error", true] as const] : []),
    ] as const) {
      const cwd = project(), s = new DagScheduler(), trace: string[] = [];
      const runtime: SchedulerRuntime = {
        settings, isProjectTrusted: true,
        async executeTurn({ step, workDir, readOnlyRepair, onExternalSideEffect }) {
          if (step.id === "after") trace.push("notify");
          else if (!readOnlyRepair) {
            if (mode === "write") writeFileSync(join(workDir, "draft.txt"), "ready");
            trace.push("register");
            onExternalSideEffect?.({ phase: "start", toolName: "register", callId: "1" });
            if (result !== "missing") onExternalSideEffect?.({ phase: "result", toolName: "register", callId: "1", isError: result === "error" });
          }
          return done;
        },
        async reviewStep() { return { result: { passed: true, verdict: "PASS", issues: [] }, usage }; },
      };
      s.startRun({ cwd, goal: "notify only after registration", runtime, steps: [
        { id: "first", title: "first", goal: "register", mode, verify: ["test -d ."], retryable },
        after,
      ] });
      await s.waitForIdle();
      expect(s.getRun()!.steps[0]!.retryable).toBe(retryable ?? (mode === "action"));
      if (result !== "ok") {
        expect(trace).toEqual(["register"]);
        expect(s.getRun()!.steps[0]!.decision?.kind).toBe("unconfirmed_action");
        await s.answerDecision("first", "2", runtime);
        expect(s.getRun()!.status).toBe("waiting_decision");
        await s.answerDecision("first", "已人工核实完成", runtime);
        await s.waitForIdle();
      }
      expect(trace).toEqual(["register", "notify"]);
      expect(s.getRun()!.status).toBe(mode === "write" ? "ready_to_apply" : "completed");
    }
  }
});

test("a generic successful command cannot resolve an external failure without reviewed evidence", async () => {
  for (const outcome of ["corrected", "twice", "orphan", "wrongTool", "log", "empty"]) {
    const s = new DagScheduler(), trace: string[] = [];
    const runtime: SchedulerRuntime = {
      settings, isProjectTrusted: true,
      async executeTurn({ step, onExternalSideEffect: emit }) {
        if (step.id === "after") { trace.push("notify"); return done; }
        const call = (toolName: string, isError = false) => {
          const callId = toolName + step.attempt;
          trace.push(toolName);
          emit?.({ phase: "start", toolName, callId });
          emit?.({ phase: "result", toolName, callId, isError, receipt: toolName + (isError ? " failed" : " completed") });
        };
        if (step.attempt === 1) call("query", true);
        else if (outcome === "twice") call("query", step.attempt === 2);
        else if (outcome === "wrongTool") {
          emit?.({ phase: "start", toolName: "log", callId: "same" });
          emit?.({ phase: "result", toolName: "query", callId: "same" });
        } else if (outcome === "orphan") emit?.({ phase: "result", toolName: "query", callId: "orphan" });
        else if (outcome !== "empty") call(outcome === "corrected" ? "query" : "log");
        return done;
      },
      async reviewStep({ step }) {
        const passed = step.id === "after" || !!step.priorReceipt?.includes("query completed");
        return { result: { passed, verdict: passed ? "PASS" : "FAIL", issues: passed ? [] : ["No evidence for query"] }, usage };
      },
    };
    s.startRun({ cwd: project(), goal: "run diagnostics", runtime, steps: [
      { id: "first", title: "first", goal: "query", mode: "action", retryable: true, verify: ["test -d ."] }, after,
    ] });
    await s.waitForIdle();
    if (outcome === "corrected") expect(trace).toEqual(["query", "query", "notify"]);
    else if (outcome === "twice") expect(trace).toEqual(["query", "query", "query", "notify"]);
    else {
      expect(trace).not.toContain("notify");
      expect(s.getRun()!.steps[0]!.actionLedger?.failedCalls).toContain("query:query1");
    }
  }
});

test("default action repairs its report without repeating a successful submission after a blind review failure", async () => {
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
    { id: "first", title: "first", goal: "submit once", mode: "action", review: true }, after,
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

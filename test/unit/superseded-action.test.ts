import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncHostStatusUi } from "../../src/host/status-ui.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import type { StepInput } from "../../src/core/types.ts";
import { DagScheduler, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import { collectRunUnverifiedNotes, externalIssue } from "../../src/runner/run-store.ts";

let root: string, cwd: string, previousCache: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rails-action-race-"));
  cwd = join(root, "project");
  mkdirSync(cwd);
  previousCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
});
afterEach(() => {
  if (previousCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = previousCache;
  rmSync(root, { recursive: true, force: true });
});

const step = (id: string, mode: StepInput["mode"], dependsOn: string[] = []): StepInput =>
  ({ id, title: id, goal: id, mode, dependsOn, review: mode === "write" });
const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
const done = { outcome: "done" as const, assistantText: "ok", usage };
const settings = { ...DEFAULT_SETTINGS, rigor: "fast" as const, maxCostUsd: 0 };

for (const first of ["b", "c"]) for (const failure of [true, false]) {
  test(`reconcile both submissions before resuming dependents, first=${first}, failure=${failure}`, async () => {
    const waiting = Promise.withResolvers<void>();
    const calls: string[] = [];
    const runtime: SchedulerRuntime = {
      settings, isProjectTrusted: true,
      onStateChange(run) {
        if (run.steps.filter(s => s.status === "waiting_decision").length === 2) waiting.resolve();
      },
      async executeTurn({ step, onExternalSideEffect }) {
        calls.push(step.id);
        if (step.id === "a") await waiting.promise;
        if (step.id === "b" || step.id === "c") {
          onExternalSideEffect!({ phase: "start", toolName: "submit", callId: step.id });
        }
        return done;
      },
    };
    const scheduler = new DagScheduler();
    scheduler.startRun({
      cwd, goal: "check both submissions", runtime,
      steps: [
        step("a", "read"), { ...step("b", "action"), retryable: false }, { ...step("c", "action"), retryable: false },
        { ...step("pick", "read", ["a", "b", "c"]), join: "first_pass" },
        step("publish", "action", ["pick"]), step("report", "read", ["publish"]),
      ],
    });
    await scheduler.waitForIdle();
    const resolution = (id: string) => id === "c" && failure ? "已确认未成功" : "已人工核实完成";
    await scheduler.answerDecision(first, resolution(first), runtime);
    await scheduler.waitForIdle();
    expect(calls).toEqual(["a", "b", "c", "pick"]);
    const second = first === "b" ? "c" : "b";
    const cold = new DagScheduler();
    cold.hydrate(cwd);
    await cold.answerDecision(second, resolution(second), runtime);
    await cold.waitForIdle();
    expect(cold.getRun()?.status).toBe(failure ? "failed" : "completed");
    expect(calls).toEqual(failure ? ["a", "b", "c", "pick"] : ["a", "b", "c", "pick", "publish", "report"]);
  });
}

test("a shared submission awaiting confirmation blocks publication until verified without replay", async () => {
  const waiting = Promise.withResolvers<void>();
  const calls: string[] = [];
  const scheduler = new DagScheduler();
  const runtime: SchedulerRuntime = {
    settings, isProjectTrusted: true,
    onStateChange(run) {
      if (run.steps[1]?.status === "waiting_decision") waiting.resolve();
    },
    async executeTurn({ step, readOnlyRepair, onExternalSideEffect }) {
      if (step.id === "submit" && readOnlyRepair) return done;
      calls.push(step.id);
      if (step.id === "backup") await waiting.promise;
      if (step.id === "submit") onExternalSideEffect!({ phase: "start", toolName: "submit", callId: "original" });
      return done;
    },
  };
  scheduler.startRun({
    cwd, goal: "verify a shared submission", runtime,
    steps: [
      step("backup", "read"), { ...step("submit", "action"), retryable: false },
      { ...step("pick", "read", ["backup", "submit"]), join: "first_pass" },
      step("publish", "action", ["pick"]), step("consumer", "read", ["submit"]),
    ],
  });
  await scheduler.waitForIdle();
  expect(scheduler.getRun()?.steps[1]).toMatchObject({ status: "waiting_decision", decision: { kind: "unconfirmed_action" } });
  expect(calls).toEqual(["backup", "submit", "pick"]);
  await scheduler.answerDecision("submit", "已人工核实完成", runtime);
  await scheduler.waitForIdle();
  expect(scheduler.getRun()?.status).toBe("completed");
  expect(calls.sort()).toEqual(["backup", "consumer", "pick", "publish", "submit"]);
});

for (const extra of [false, true]) {
  test("a cancelled submission still requires reconciliation, skipped consumer=" + extra, async () => {
    const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const calls: string[] = [];
    const scheduler = new DagScheduler();
    const runtime: SchedulerRuntime = {
      settings, isProjectTrusted: true,
      onStateChange(run) {
        if (run.steps[1]?.status === "waiting_decision") waiting.resolve();
      },
      async executeTurn({ step, onExternalSideEffect }) {
        calls.push(step.id);
        if (step.id === "a") await release.promise;
        if (step.id === "b") onExternalSideEffect!({ phase: "start", toolName: "submit", callId: "b" });
        return done;
      },
    };
    scheduler.startRun({
      cwd, goal: "confirm cancelled submission", runtime,
      steps: [
        step("a", "read"), { ...step("b", "action"), retryable: false },
        { ...step("pick", "read", ["a", "b"]), join: "first_pass" }, step("publish", "action", ["pick"]),
        ...(extra ? [step("consumer", "read", ["b"])] : []),
      ],
    });
    await waiting.promise;
    await scheduler.cancelRun("b");
    release.resolve();
    await scheduler.waitForIdle();
    expect(calls).toEqual(["a", "b", "pick"]);
    expect(scheduler.getRun()?.steps[1]).toMatchObject({ status: "cancelled", decision: { kind: "unconfirmed_action" } });
    await scheduler.answerDecision("b", "已人工核实完成", runtime);
    await scheduler.waitForIdle();
    expect(calls).toEqual(["a", "b", "pick", "publish"]);
  });
}

for (const shared of [false, true]) {
  test("indirect cancellation removes demand from a skipped consumer, shared=" + shared, async () => {
    const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const calls: string[] = [];
    const scheduler = new DagScheduler();
    scheduler.startRun({
      cwd, goal: "retire unused work",
      steps: [
        step("a", "read"), step("x", "read"), step("submit", "action", ["a"]),
        { ...step("pick", "read", ["a", "submit"]), join: "first_pass" },
        step("consumer", "read", ["submit", "x"]),
        ...(shared ? [step("needed", "read", ["submit"])] : []),
      ],
      runtime: {
        settings, isProjectTrusted: true,
        onStateChange(run) {
          if (run.steps[1]?.status === "waiting_decision") waiting.resolve();
        },
        async executeTurn({ step }) {
          calls.push(step.id);
          if (step.id === "a") await release.promise;
          if (step.id === "x") return { ...done, outcome: "needs_decision", decision: { question: "Proceed?", askedAt: Date.now() } };
          return done;
        },
      },
    });
    await waiting.promise;
    await scheduler.cancelRun("x");
    release.resolve();
    await scheduler.waitForIdle();
    expect(calls.sort()).toEqual(shared ? ["a", "needed", "pick", "submit", "x"] : ["a", "pick", "x"]);
  });
}

const scenarios = [
  { receipts: ["missing"], issue: "unknown", retryable: false },
  { receipts: ["mismatched"], issue: "unknown", retryable: false },
  { receipts: ["timeout"], issue: "hold", retryable: false },
  { receipts: ["success", "timeout"], issue: "hold", retryable: true },
  { receipts: ["timeout", "success"], issue: "review", retryable: true },
  { receipts: ["success"], issue: undefined, retryable: false },
] as const;

for (const { receipts, issue, retryable } of scenarios) {
  for (const mode of ["write", "action"] as const) {
    test(`first_pass with ${receipts.join(" then ")} on the losing branch gates ${mode}`, async () => {
      const waiting = Promise.withResolvers<void>();
      const calls: string[] = [];
      const scheduler = new DagScheduler();
      scheduler.startRun({
        cwd, goal: "report submission", applyMode: "auto",
        steps: [
          { ...step("submit", "action"), retryable },
          step("backup", "read"),
          { ...step("pick", "read", ["submit", "backup"]), join: "first_pass" },
          step("report", mode, ["pick"]),
          step("independent", "action", ["backup"]),
        ],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true, canAutoApply: () => true,
          onStateChange(run) {
            if (run.steps[0]?.status === "waiting_decision") waiting.resolve();
          },
          async executeTurn({ step, workDir, onExternalSideEffect }) {
            calls.push(step.id);
            if (step.id === "backup") await waiting.promise;
            if (step.mode === "write") writeFileSync(join(workDir, "report.txt"), "ok");
            if (step.id !== "submit") return done;
            for (const [index, receipt] of receipts.entries()) {
              const call = { toolName: "submit", callId: String(index) };
              onExternalSideEffect!({ ...call, phase: "start" });
              if (receipt === "missing") continue;
              const callId = receipt === "mismatched" ? "other" : call.callId;
              onExternalSideEffect!({ ...call, phase: "result", callId, receipt, isError: receipt === "timeout" });
            }
            // A known success waits on an ordinary question so the same backup wins in every case.
            if (!issue) return { ...done, outcome: "needs_decision", decision: { question: "Which format?", askedAt: Date.now() } };
            return done;
          },
          reviewStep: async () => ({ result: { passed: true, verdict: "PASS", issues: [] }, usage }),
        },
      });
      await scheduler.waitForIdle();
      const run = scheduler.getRun()!;
      expect(run.steps[0]).toMatchObject({ status: "skipped", supersededByFirstPass: true });
      expect(externalIssue(run.steps[0]!)).toBe(issue);
      expect(calls.filter(id => id === "submit")).toHaveLength(1);
      expect(calls.filter(id => id === "independent")).toHaveLength(1);
      if (mode === "write") {
        expect(calls).toContain("report");
        expect(existsSync(join(cwd, "report.txt"))).toBe(!issue);
        expect(run.status).toBe(issue ? "ready_to_apply" : "applied");
      } else {
        expect(calls.includes("report")).toBe(!issue);
        expect(run.status).toBe(issue ? "failed" : "completed");
      }
      expect(collectRunUnverifiedNotes(run)).toHaveLength(issue ? 1 : 0);
      if (issue) expect(run.summary).toContain("外部操作结果尚未核实");
    });
  }
}

for (const [resolution, threw] of [["已人工核实完成", false], ["已人工核实完成", true], ["已确认未成功", false]] as const) {
  const retired = threw ? "failed" : "skipped";
  test("a retired external call can be reconciled without replay after restart: " + retired + resolution, async () => {
    const receiptPending = Promise.withResolvers<void>();
    const calls: string[] = [];
    const scheduler = new DagScheduler();
    const runtime: SchedulerRuntime = {
      settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
      onStateChange(run) {
        if (run.steps[0]?.status === (threw ? "failed" : "waiting_decision")) receiptPending.resolve();
      },
      async executeTurn({ step, onExternalSideEffect }) {
        calls.push(step.id);
        if (step.id === "once") {
          onExternalSideEffect!({ phase: "start", toolName: "submit", callId: "original" });
          if (threw) throw new Error("worker stopped before receipt");
        }
        if (step.id === "backup") await receiptPending.promise;
        return done;
      },
    };
    scheduler.startRun({
      cwd, goal: "check first submission, never replay", runtime,
      steps: [
        { ...step("once", "action"), retryable: false }, step("backup", "read"),
        { ...step("pick", "read", ["once", "backup"]), join: "first_pass" },
        step("downstream", "action", ["pick"]), step("finish", "read", ["downstream"]),
      ],
    });
    await scheduler.waitForIdle();
    const cold = new DagScheduler();
    const before = cold.hydrate(cwd)!;
    expect(before.steps[0]).toMatchObject({ status: retired, decision: { kind: "unconfirmed_action" } });
    const notices: string[] = [];
    syncHostStatusUi({ ui: { notify: (text: string) => notices.push(text) } }, "assist", before, { liveTransition: true });
    expect(notices[0]).toContain("核实");
    expect(notices[0]).not.toContain("重试");
    expect(before.steps[3]?.blockedByReceipt).toBe("once");
    expect(before.steps[4]?.status).toBe("skipped");
    expect(calls).toEqual(["once", "backup", "pick"]);
    for (const reply of ["不确定", "允许重新登记"]) {
      await cold.answerDecision("once", reply, runtime, { allowActionRetry: reply.startsWith("允许") });
      await cold.waitForIdle();
      expect(cold.getRun()?.steps[0]?.decisionHistory).toBeUndefined();
      expect(calls).toEqual(["once", "backup", "pick"]);
    }
    await cold.answerDecision("once", resolution, runtime);
    await cold.waitForIdle();
    const final = new DagScheduler().hydrate(cwd)!;
    const confirmed = resolution === "已人工核实完成";
    expect(final.steps[0]?.status).toBe(retired);
    expect(final.steps[0]?.decisionHistory?.map(d => d.answer)).toEqual([resolution]);
    expect(final.steps[0]?.actionLedger?.inFlight).toEqual(before.steps[0]?.actionLedger?.inFlight);
    expect(final.steps[0]?.receiptResolution).toBe(confirmed ? "completed" : "failed");
    expect(final.steps[0]?.decision).toBeUndefined();
    expect(final.status).toBe(confirmed ? "completed" : "failed");
    expect(calls).toEqual(confirmed ? ["once", "backup", "pick", "downstream", "finish"] : ["once", "backup", "pick"]);
    expect(collectRunUnverifiedNotes(final)).toEqual([]);
  });
}

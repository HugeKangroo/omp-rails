import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import type { StepInput } from "../../src/core/types.ts";
import { DagScheduler, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import { collectRunUnverifiedNotes, formatDeliveryReport, hasUnfinishedWork, normalizeHydratedRun, saveActiveRun } from "../../src/runner/run-store.ts";

const settings = { ...DEFAULT_SETTINGS, rigor: "fast" as const };
const done = (costUsd = 0) => ({ outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd } });
const step = (id: string, dependsOn: string[] = [], extra: Partial<StepInput> = {}): StepInput =>
  ({ id, title: id, goal: id, dependsOn, mode: "read", review: false, ...extra });

let root: string, cwd: string, previousCache: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rails-settlement-"));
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

for (const order of ["pick-first", "other-first", "shared", "all", "resume"]) {
  test("resolve ready races before launching new work: " + order, async () => {
    const calls: string[] = [], launches: string[] = [];
    const pick = step("pick", ["a", "b"], { join: order === "all" ? "all" : "first_pass" });
    const other = step("b", ["a"], { mode: "action" });
    const steps = [step("a"), ...(order === "pick-first" ? [pick, other] : [other, pick])];
    if (order === "shared") steps.push(step("also-needed", ["b"]));
    const runtime: SchedulerRuntime = {
      settings: { ...settings, maxCostUsd: order === "resume" ? 0.05 : 0 },
      isProjectTrusted: true,
      launcher: {
        async launch({ label }, work) {
          launches.push(label);
          const done = work({ signal: new AbortController().signal, setActivity() {}, appendMessage() {} });
          return { id: label, done: done.then(() => undefined) };
        },
      },
      async executeTurn({ step }) {
        calls.push(step.id);
        return done(0.06);
      },
    };
    let scheduler = new DagScheduler();
    scheduler.startRun({ cwd, goal: "pick an answer", steps, runtime });
    await scheduler.waitForIdle();
    if (order === "resume") {
      scheduler = new DagScheduler();
      expect(scheduler.hydrate(cwd)?.budgetPaused).toBe(true);
      await scheduler.answerDecision("", "继续", runtime, { budgetDecision: "continue", newMaxCostUsd: 1 });
      await scheduler.waitForIdle();
    }
    const run = scheduler.getRun()!;
    const expected = order === "shared" ? ["a", "also-needed", "b", "pick"] : order === "all" ? ["a", "b", "pick"] : ["a", "pick"];
    expect(launches.sort()).toEqual(expected);
    expect(calls.sort()).toEqual(expected);
    expect(run.spentUsd).toBeCloseTo(expected.length * 0.06);
    const b = run.steps.find(s => s.id === "b")!;
    if (expected.includes("b")) expect(b.status).toBe("passed");
    else expect(b).toMatchObject({ status: "skipped", attempt: 0, supersededByFirstPass: true });
    expect(hasUnfinishedWork(run)).toBe(false);
    expect(run.status).toBe("completed");
  });
}

for (const timing of ["before-pick", "after-action", "after-direct-action"] as const) {
  test("a shared branch can receive its reply independently of the winning path: " + timing, async () => {
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const direct = timing === "after-direct-action";
    const calls: string[] = [];
    const scheduler = new DagScheduler();
    const steps = [
      step("a"), step("b", [], { mode: "action", retryable: false }),
      step("pick", ["a", "b"], { mode: direct ? "action" : "read", join: "first_pass" }),
      step("consumer", ["b"]),
    ];
    if (!direct) steps.push(step("publish", ["pick"], { mode: "action" }));
    scheduler.startRun({
      cwd, goal: "use a and finish the independent request", steps,
      runtime: {
        settings, isProjectTrusted: true,
        onStateChange(run) {
          const target = run.steps.find(s => s.id === (direct ? "pick" : "publish"))!;
          if (target.status === "failed" || target.status === "passed") release.resolve();
        },
        async executeTurn({ step, onExternalSideEffect }) {
          calls.push(step.id);
          if (step.id === "a") await started.promise;
          if (step.id === "b") {
            const call = { toolName: "submit", callId: "b" };
            onExternalSideEffect!({ ...call, phase: "start" });
            started.resolve();
            await release.promise;
            onExternalSideEffect!({ ...call, phase: "result", receipt: "OK" });
          }
          if (timing === "before-pick" && step.id === "pick") release.resolve();
          return done();
        },
      },
    });
    await scheduler.waitForIdle();
    const run = scheduler.getRun()!;
    expect(run.steps[2]?.winnerStepId).toBe("a");
    expect(calls.sort()).toEqual(steps.map(s => s.id).sort());
    expect(run.steps.every(s => s.status === "passed")).toBe(true);
    expect(run.status).toBe("completed");
  });
}

for (const receipt of ["success", "missing", "mismatched"]) {
  test("an abandoned submission settles before the dependent action is evaluated: " + receipt, async () => {
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const calls: string[] = [], statusesBeforeReply: string[] = [];
    let settled = false;
    const scheduler = new DagScheduler();
    scheduler.startRun({
      cwd, goal: "settle prior submissions",
      steps: [
        step("a"), step("submit", [], { mode: "action", retryable: false }),
        step("pick", ["a", "submit"], { join: "first_pass" }),
        step("publish", ["pick"], { mode: "action" }), step("read", ["pick"]),
      ],
      runtime: {
        settings, isProjectTrusted: true,
        onStateChange(run) {
          if (!settled) statusesBeforeReply.push(run.steps[3]!.status);
          if (run.steps[4]?.status === "passed") release.resolve();
        },
        async executeTurn({ step, onExternalSideEffect }) {
          calls.push(step.id);
          if (step.id === "a") await started.promise;
          if (step.id === "submit") {
            const call = { toolName: "submit", callId: "1" };
            onExternalSideEffect!({ ...call, phase: "start" });
            started.resolve();
            await release.promise;
            settled = true;
            if (receipt !== "missing") onExternalSideEffect!({ ...call, phase: "result", callId: receipt === "success" ? "1" : "other", receipt: "OK" });
          }
          return done();
        },
      },
    });
    await scheduler.waitForIdle();
    const run = scheduler.getRun()!;
    expect(run.steps[1]).toMatchObject({ supersededByFirstPass: true, status: "skipped", attempt: 1 });
    expect(calls.filter(id => id === "submit")).toHaveLength(1);
    expect(calls.filter(id => id === "publish")).toHaveLength(receipt === "success" ? 1 : 0);
    expect(calls).toContain("read");
    expect(run.steps[3]?.blockedByReceipt).toBe(receipt === "success" ? undefined : "submit");
    expect([...new Set(statusesBeforeReply)]).toEqual(["pending"]);
    expect(run.status).toBe(receipt === "success" ? "completed" : "failed");
  });
}

for (const shared of [false, true]) {
  test("an action used by two losing paths needs a remaining consumer, shared=" + shared, async () => {
    const calls: string[] = [];
    const steps = [
      step("a"), step("submit", ["a"], { mode: "action", retryable: false }),
      step("left", ["submit"]), step("right", ["submit"]),
      step("pick1", ["a", "left"], { join: "first_pass" }),
      step("pick2", ["a", "right"], { join: "first_pass" }),
    ];
    if (shared) steps.push(step("remaining", ["submit"]));
    const scheduler = new DagScheduler();
    scheduler.startRun({
      cwd, goal: "use the first available result", steps,
      runtime: {
        settings, isProjectTrusted: true,
        async executeTurn({ step }) {
          calls.push(step.id);
          return done();
        },
      },
    });
    await scheduler.waitForIdle();
    expect(calls.sort()).toEqual(shared ? ["a", "pick1", "pick2", "remaining", "submit"] : ["a", "pick1", "pick2"]);
    expect(scheduler.getRun()?.status).toBe("completed");
  });

  test("a paused join can retire branches while waiting to run, shared=" + shared, async () => {
    const gate = Promise.withResolvers<void>();
    const calls: string[] = [];
    const scheduler = new DagScheduler();
    const steps = [
      step("a"), step("b", ["a"], { mode: "action", retryable: false }),
      step("pick", ["a", "b"], { join: "first_pass" }),
    ];
    if (shared) steps.push(step("consumer", ["b"]));
    const runtime: SchedulerRuntime = {
      settings, isProjectTrusted: true,
      async executeTurn({ step }) {
        calls.push(step.id);
        if (step.id === "a") await gate.promise;
        return done();
      },
    };
    scheduler.startRun({ cwd, goal: "pause pick", steps, runtime });
    scheduler.pauseRun("pick");
    gate.resolve();
    await scheduler.waitForIdle();
    expect(calls).toEqual(shared ? ["a", "b", "consumer"] : ["a"]);
    expect(scheduler.getRun()?.steps[2]).toMatchObject({ status: "paused", winnerStepId: "a" });
    const cold = new DagScheduler();
    expect(cold.hydrate(cwd)?.steps[1]?.status).toBe(shared ? "passed" : "skipped");
    await cold.resumeRun(runtime);
    await cold.waitForIdle();
    expect(calls).toEqual(shared ? ["a", "b", "consumer", "pick"] : ["a", "pick"]);
    expect(cold.getRun()?.status).toBe("completed");
  });

  test("cancelling a consumer after a winner was chosen updates demand, shared=" + shared, async () => {
    const picked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const calls: string[] = [];
    const scheduler = new DagScheduler();
    const steps = [
      step("a"), step("lookup"), step("b", ["lookup"], { mode: "action", retryable: false }),
      step("pick", ["a", "b"], { join: "first_pass" }), step("consumer", ["b"]),
    ];
    if (shared) steps.push(step("remaining", ["b"]));
    scheduler.startRun({
      cwd, goal: "cancel a consumer", steps,
      runtime: {
        settings, isProjectTrusted: true,
        onStateChange(run) {
          if (run.steps[3]?.status === "passed") picked.resolve();
        },
        async executeTurn({ step }) {
          calls.push(step.id);
          if (step.id === "lookup") await release.promise;
          return done();
        },
      },
    });
    await picked.promise;
    await scheduler.cancelRun("consumer");
    release.resolve();
    await scheduler.waitForIdle();
    const run = scheduler.getRun()!;
    expect(run.steps[3]?.winnerStepId).toBe("a");
    expect(run.steps[4]?.status).toBe("cancelled");
    expect(calls.sort()).toEqual(shared ? ["a", "b", "lookup", "pick", "remaining"] : ["a", "lookup", "pick"]);
    expect(run.steps[2]?.attempt).toBe(shared ? 1 : 0);
    expect(Boolean(run.steps[1]?.supersededByFirstPass)).toBe(!shared);
  });
}

test("a superseded question no longer waits for input or reappears in the final report", async () => {
  const waiting = Promise.withResolvers<void>();
  const scheduler = new DagScheduler();
  scheduler.startRun({
    cwd, goal: "pick an answer", steps: [step("ask"), step("win"), step("pick", ["ask", "win"], { join: "first_pass" })],
    runtime: {
      settings, isProjectTrusted: true,
      onStateChange(run) {
        if (run.steps[0]?.status === "waiting_decision") waiting.resolve();
      },
      async executeTurn({ step }) {
        if (step.id === "ask") return { ...done(), outcome: "needs_decision", decision: { question: "Which file?", askedAt: Date.now() } };
        if (step.id === "win") await waiting.promise;
        return done();
      },
    },
  });
  await scheduler.waitForIdle();
  const run = scheduler.getRun()!;
  expect(run.status).toBe("completed");
  expect(run.steps[0]).toMatchObject({ status: "skipped", supersededByFirstPass: true });
  expect(run.steps[0]?.decision).toBeUndefined();
  expect(run.summary).not.toContain("待拍板");
  await expect(scheduler.answerDecision("ask", "A")).rejects.toThrow(/终态/);
});

for (const shared of [false, true]) {
  test("nested first_pass races only retain dependencies of the winning path, shared=" + shared, async () => {
    const scheduler = new DagScheduler();
    const steps = [step("a"), step("b"), step("pick1", ["a", "b"], { join: "first_pass" }), step("pick2", ["pick1", "b"], { join: "first_pass" })];
    if (shared) steps.push(step("required", ["b"]));
    const failed = Promise.withResolvers<void>();
    scheduler.startRun({
      cwd, goal: "nested races", steps,
      runtime: {
        settings, isProjectTrusted: true,
        onStateChange(run) {
          if (run.steps[1]?.status === "failed") failed.resolve();
        },
        async executeTurn({ step }) {
          if (step.id === "b") return { ...done(), outcome: "error", error: "failed" };
          if (step.id === "a") await failed.promise;
          return done();
        },
      },
    });
    await scheduler.waitForIdle();
    const run = scheduler.getRun()!;
    expect(run.steps[2]).toMatchObject({ status: "passed", winnerStepId: "a" });
    expect(run.steps[3]).toMatchObject({ status: "passed", winnerStepId: "pick1" });
    expect(Boolean(run.steps[1]?.supersededByFirstPass)).toBe(!shared);
    expect(hasUnfinishedWork(run)).toBe(shared);
    expect(run.status).toBe(shared ? "failed" : "completed");
  });
}

for (const status of ["paused", "pending", "waiting_decision"] as const) {
  test("cold resume retires a superseded " + status + " step from an older run without replaying it", async () => {
    const calls: string[] = [];
    const scheduler = new DagScheduler();
    const runtime: SchedulerRuntime = {
      settings: { ...settings, maxCostUsd: 0.05 }, isProjectTrusted: true,
      async executeTurn({ step }) {
        calls.push(step.id);
        return done(0.06);
      },
    };
    const steps = [step("a"), step("pick", ["a", "b"], { join: "first_pass" }), step("b", ["a"], { review: true })];
    scheduler.startRun({ cwd, goal: "resume old run", steps, runtime });
    await scheduler.waitForIdle();
    const snapshot = scheduler.getRun()!;
    const b = snapshot.steps[2]!;
    expect(b.supersededByFirstPass).toBe(true);
    b.status = status;
    b.attempt = 1;
    b.spentUsd = 0.06;
    snapshot.spentUsd += b.spentUsd;
    if (status === "paused") b.pausedByBudget = true;
    if (status === "waiting_decision") b.decision = { question: "obsolete", askedAt: Date.now() };
    const closed = structuredClone(snapshot);
    closed.status = "cancelled";
    closed.budgetPaused = false;
    expect(normalizeHydratedRun(closed).status).toBe("cancelled");
    saveActiveRun(snapshot);
    const cold = new DagScheduler();
    const recovered = cold.hydrate(cwd)!;
    expect(recovered.steps[2]).toMatchObject({ status: "skipped", attempt: 1, spentUsd: 0.06 });
    expect(recovered.steps[2]?.decision).toBeUndefined();
    expect(recovered.steps[2]?.pausedByBudget).toBeUndefined();
    expect(recovered.budgetPaused).toBe(true);
    await cold.answerDecision("", "继续", runtime, { budgetDecision: "continue", newMaxCostUsd: 1 });
    await cold.waitForIdle();
    expect(calls).toEqual(["a", "pick"]);
    expect(cold.getRun()?.status).toBe("completed");
    expect(cold.getRun()?.spentUsd).toBeCloseTo(0.18);
  });
}

test("a superseded external submission without a result remains visible for reconciliation", async () => {
  const waiting = Promise.withResolvers<void>();
  const scheduler = new DagScheduler();
  const steps = [step("once", [], { mode: "action", retryable: false }), step("backup"), step("pick", ["once", "backup"], { join: "first_pass" })];
  scheduler.startRun({
    cwd, goal: "one-time submission", steps,
    runtime: {
      settings, isProjectTrusted: true,
      onStateChange(run) {
        if (run.steps[0]?.decision?.kind === "unconfirmed_action") waiting.resolve();
      },
      async executeTurn({ step, onExternalSideEffect }) {
        if (step.id === "once") onExternalSideEffect!({ phase: "start", toolName: "submit", callId: "1" });
        if (step.id === "backup") await waiting.promise;
        return done();
      },
    },
  });
  await scheduler.waitForIdle();
  const run = new DagScheduler().hydrate(cwd)!;
  expect(run.steps[0]).toMatchObject({ status: "skipped", supersededByFirstPass: true, externalOutcomeUnconfirmed: true, attempt: 1 });
  expect(run.steps[0]?.actionLedger?.inFlight).toHaveLength(1);
  expect(collectRunUnverifiedNotes(run).join(" ")).toContain("外部操作结果尚未核实");
  expect(formatDeliveryReport(run)).toContain("外部操作结果尚未核实");
  expect(run.summary).not.toContain("待拍板");
});

for (const kind of ["read", "zero-diff", "write", "waiting", "write-and-waiting"]) {
  test("stopping at the budget limit never reports a partial result as complete: " + kind, async () => {
    const calls: string[] = [];
    const writes = kind.startsWith("write"), waiting = kind.endsWith("waiting");
    const steps = [step("data", [], { mode: writes || kind === "zero-diff" ? "write" : "read" }), step("report", ["data"])];
    if (waiting) steps.push(step("input", [], { mode: "action", retryable: false }));
    const runtime: SchedulerRuntime = {
      settings: { ...settings, maxCostUsd: 0.05 },
      isProjectTrusted: true,
      async executeTurn({ step, workDir }) {
        calls.push(step.id);
        if (step.id === "input") return { ...done(), outcome: "needs_decision", decision: { question: "Format?", askedAt: Date.now() } };
        if (writes) writeFileSync(join(workDir, "data.txt"), "data");
        return done(0.06);
      },
    };
    const scheduler = new DagScheduler();
    scheduler.startRun({ cwd, goal: "data and report", steps, runtime });
    await scheduler.waitForIdle();
    expect(scheduler.getRun()?.budgetPaused).toBe(true);
    await scheduler.answerDecision("", "停止并保留已完成结果", runtime, { budgetDecision: "stop" });
    await scheduler.waitForIdle();
    const cold = new DagScheduler();
    const stopped = cold.hydrate(cwd)!;
    expect(stopped.status).toBe(writes ? "failed" : "cancelled");
    expect(stopped.steps[0]).toMatchObject({ status: "passed", summary: "ok" });
    expect(stopped.steps[1]?.status).toBe("skipped");
    expect(stopped.steps.some(s => s.status === "waiting_decision")).toBe(false);
    expect(hasUnfinishedWork(stopped)).toBe(true);
    expect(formatDeliveryReport(stopped)).toContain("未完成");
    expect(stopped.summary).not.toContain("待拍板");
    expect(stopped.candidateCommit).toBeUndefined();
    expect(existsSync(join(cwd, "data.txt"))).toBe(false);
    expect(calls).not.toContain("report");
    if (waiting) expect(stopped.steps[2]?.status).toBe("cancelled");
    if (writes) {
      expect(stopped.steps[0]?.commitSha).toBeTruthy();
      expect(cold.previewApply(true).preview).toBeFalsy();
      if (waiting) {
        await cold.resumeRun(runtime);
        await cold.waitForIdle();
        await cold.answerDecision("", "继续", runtime, { budgetDecision: "continue", newMaxCostUsd: 1 });
        await cold.waitForIdle();
        expect(calls.filter(id => id === "input")).toHaveLength(1);
        expect(cold.getRun()?.status).toBe("failed");
        expect(cold.previewApply(true).preview).toBeFalsy();
      }
    } else {
      expect(normalizeHydratedRun({ ...stopped, status: "completed" }).status).toBe("cancelled");
      await expect(cold.resumeRun(runtime)).rejects.toThrow(/终态/);
    }
  });
}

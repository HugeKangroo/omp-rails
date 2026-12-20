import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncHostStatusUi } from "../../src/host/status-ui.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import type { StepInput } from "../../src/core/types.ts";
import { externalIssue } from "../../src/core/receipts.ts";
import { DagScheduler, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import { collectRunUnverifiedNotes } from "../../src/runner/run-store.ts";

let root: string, cwd: string, previousCache: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rails-action-oneshot-"));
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
  ({ id, title: id, goal: id, mode, dependsOn, review: false });
const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
const done = { outcome: "done" as const, assistantText: "ok", usage };
const settings = { ...DEFAULT_SETTINGS, rigor: "fast" as const, maxCostUsd: 0 };

test("two parallel one-shot submissions must both be reconciled before downstream action runs", async () => {
  const calls: string[] = [];
  const runtime: SchedulerRuntime = {
    settings, isProjectTrusted: true,
    async executeTurn({ step: s, readOnlyRepair, onExternalSideEffect }) {
      if (readOnlyRepair) return done;
      calls.push(s.id);
      if (s.id === "b" || s.id === "c") {
        onExternalSideEffect!({ phase: "start", toolName: "submit", callId: s.id });
      }
      return done;
    },
  };
  const scheduler = new DagScheduler();
  scheduler.startRun({
    cwd, goal: "check both submissions", runtime,
    steps: [
      step("a", "read"), { ...step("b", "action"), retryable: false }, { ...step("c", "action"), retryable: false },
      step("pick", "read", ["a", "b", "c"]),
      step("publish", "action", ["pick"]), step("report", "read", ["publish"]),
    ],
  });
  await scheduler.waitForIdle();
  expect(calls.sort()).toEqual(["a", "b", "c"]);
  await scheduler.answerDecision("b", "已人工核实完成", runtime);
  await scheduler.waitForIdle();
  expect(calls).not.toContain("pick");
  const cold = new DagScheduler();
  cold.hydrate(cwd);
  await cold.answerDecision("c", "已人工核实完成", runtime);
  await cold.waitForIdle();
  expect(cold.getRun()?.status).toBe("completed");
  expect(calls).toContain("publish");
  expect(calls).toContain("report");
  expect(calls.filter((x) => x === "b")).toHaveLength(1);
  expect(calls.filter((x) => x === "c")).toHaveLength(1);
});

test("one-shot action with missing receipt pauses for human reconciliation and notifies without suggesting auto-retry", async () => {
  const scheduler = new DagScheduler();
  const runtime: SchedulerRuntime = {
    settings, isProjectTrusted: true,
    async executeTurn({ step: s, readOnlyRepair, onExternalSideEffect }) {
      if (readOnlyRepair) return done;
      if (s.id === "once") onExternalSideEffect!({ phase: "start", toolName: "submit", callId: "original" });
      return done;
    },
  };
  scheduler.startRun({
    cwd, goal: "check first submission, never replay", runtime,
    steps: [
      { ...step("once", "action"), retryable: false },
      step("downstream", "action", ["once"]),
    ],
  });
  await scheduler.waitForIdle();
  const before = new DagScheduler().hydrate(cwd)!;
  expect(before.steps[0]).toMatchObject({ status: "waiting_decision", decision: { kind: "unconfirmed_action" } });
  expect(externalIssue(before.steps[0]!)).toBe("unknown");
  const notices: string[] = [];
  syncHostStatusUi({ ui: { notify: (text: string) => notices.push(text) } }, "assist", before, { liveTransition: true });
  expect(notices[0]).toContain("核实");
  expect(notices[0]).not.toContain("重试");

  const cold = new DagScheduler();
  cold.hydrate(cwd);
  await cold.answerDecision("once", "已人工核实完成", runtime, { reconciliationDecision: "confirmed" });
  await cold.waitForIdle();
  const final = cold.getRun()!;
  expect(final.status).toBe("completed");
  expect(collectRunUnverifiedNotes(final)).toEqual([]);
});

test("retryable action steps do not report externalIssue even after transient error + retry", async () => {
  const scheduler = new DagScheduler();
  let calls = 0;
  scheduler.startRun({
    cwd, goal: "transient ssh retry",
    steps: [{ ...step("ssh", "action"), retryable: true }, step("next", "read", ["ssh"])],
    runtime: {
      settings, isProjectTrusted: true,
      async executeTurn({ step, onExternalSideEffect }) {
        if (step.id !== "ssh") return done;
        calls++;
        onExternalSideEffect?.({ phase: "start", toolName: "bash", callId: "c1" });
        onExternalSideEffect?.({ phase: "result", toolName: "bash", callId: "c1", isError: true, receipt: "connection reset" });
        onExternalSideEffect?.({ phase: "start", toolName: "bash", callId: "c2" });
        onExternalSideEffect?.({ phase: "result", toolName: "bash", callId: "c2", isError: false, receipt: "ok" });
        return done;
      },
    },
  });
  await scheduler.waitForIdle();
  const run = scheduler.getRun()!;
  expect(run.status).toBe("completed");
  expect(calls).toBe(1);
  expect(externalIssue(run.steps[0]!)).toBeUndefined();
});

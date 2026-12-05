import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TurnTracker } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { SupervisorDecision, SupervisorPulse } from "../../src/core/types.ts";
import { executeRoleStep } from "../../src/flow/orchestrator.ts";
import { runWithSessionSupervisor } from "../../src/jobs/supervisor.ts";
import { collectStageCalls } from "../../src/omp/session-evidence.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const builtinRolesDir = path.resolve(import.meta.dir, "../../roles");
const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
function setup() {
  const cwd = mkdtempSync(path.join(tmpdir(), "phase58-supervisor-"));
  cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
  const roles = discoverRoles({ cwd, builtinRolesDir, globalRolesDir: path.join(cwd, "none") });
  let now = 1000;
  const tracker = new TurnTracker(() => now);
  tracker.beginTurn(cwd, false, { skipWorkspaceSnapshot: true });
  const start = (id: string, name = "read") => tracker.recordToolExecutionStart(name, { path: id + ".txt" }, id);
  const end = (id: string, isError = false, toolName = "read") =>
    tracker.recordToolExecutionEnd(cwd, { toolCallId: id, toolName, isError });
  return { cwd, roles, tracker, start, end, tick: (ms: number) => now += ms };
}

const abort = (evidence?: string): SupervisorDecision => ({ action: "abort", reason: "too slow", nextCheckSec: 1, evidence });

// End the worker on the next inspection after the requested observations.
// This avoids races between wall timers and the supervisor writing its decision.
async function inspect(f: ReturnType<typeof setup>, steps: Array<(pulse: SupervisorPulse) => SupervisorDecision>, onSteer?: () => void) {
  const done = Promise.withResolvers<void>(), seen: SupervisorPulse[] = [];
  let aborted = 0;
  const out = await runWithSessionSupervisor({
    supervisorRole: f.roles.get("supervisor")!, goal: "Inspect files", initialDelayMs: 0, minIntervalMs: 1, maxIntervalMs: 1,
    getPulse: () => ({
      calls: f.tracker.getObservedCalls().length, summary: "read:error",
      activeTool: f.tracker.getActiveTool(), lastCompletedError: f.tracker.getLastCompletedError(), toolRevision: f.tracker.getToolRevision(),
    }),
    inspector: { async evaluatePulse(pulse) {
      const step = steps[seen.length];
      if (!step) { done.resolve(); return { action: "continue", reason: "done", nextCheckSec: 1 }; }
      seen.push(pulse);
      return step(pulse);
    } },
    onSteer, onAbort: () => { aborted++; done.resolve(); }, run: () => done.promise,
  });
  return { seen, aborted, actions: out.decisions.slice(0, steps.length).map(d => d.action) };
}

describe("Wave 2.2 instance-level session supervision", () => {
  for (const elapsedSec of [59, 60, 90, 120]) {
    test(`a new grep running for ${elapsedSec}s supersedes the completed read error even at equal timestamps`, async () => {
      const f = setup();
      f.start("old"); f.end("old", true);
      f.start("new", "grep");
      f.tick(elapsedSec * 1000);
      const result = await inspect(f, [() => abort(), () => abort()]);
      expect(result.aborted).toBe(0);
      expect(result.actions).toEqual(["continue", "continue"]);
      expect(result.seen[0]?.activeTool).toEqual({
        toolCallId: "new", name: "grep", startedMs: 1000, elapsedSec, lastActivitySecAgo: elapsedSec, summary: "grep new.txt",
      });
      expect(result.seen[0]?.lastCompletedError).toEqual({ toolCallId: "old", name: "read", endedMs: 1000, summary: "read old.txt" });
    });
  }

  test("out-of-order concurrent same-name calls retain their own inputs and activity, including duplicate and detached events", () => {
    const f = setup();
    f.start("a"); f.tick(100); f.start("b");
    f.tick(300); expect(f.tracker.recordToolExecutionUpdate("a")).toBe(true);
    expect(f.start("b")).toBe(false);
    expect(f.tracker.getActiveTool()).toMatchObject({ toolCallId: "b", startedMs: 1100, lastActivitySecAgo: 0.3 });
    expect(f.end("b").touchedPaths).toEqual(["b.txt"]);
    f.tick(100);
    expect(f.tracker.getActiveTool()).toMatchObject({ toolCallId: "a", startedMs: 1000, elapsedSec: 0.5, lastActivitySecAgo: 0.1 });
    expect(f.tracker.recordToolExecutionUpdate("b")).toBe(false);
    expect(f.start("b")).toBe(false);
    f.end("b", true);
    expect(f.tracker.getLastCompletedError()).toBeUndefined();
    expect(f.end("a").touchedPaths).toEqual(["a.txt"]);
    expect(f.tracker.getObservedCalls()).toHaveLength(2);
    expect(f.tracker.getActiveTool()).toBeNull();
  });

  test("legacy unkeyed events retain a single invocation identity without borrowing concurrent inputs", () => {
    const { tracker, cwd, start } = setup();
    tracker.recordToolExecutionStart("read", { path: "one.txt" });
    const id = tracker.getActiveTool()?.toolCallId;
    expect(id).toBeTruthy();
    expect(tracker.recordToolExecutionEnd(cwd, { toolName: "read" })).toMatchObject({ toolCallId: id, touchedPaths: ["one.txt"] });
    start("a"); start("b");
    expect(tracker.recordToolExecutionEnd(cwd, { toolName: "read" }).touchedPaths).toEqual([]);
    expect(tracker.getActiveTool()?.toolCallId).toBe("b");
  });

  test("ending the older sibling leaves a newer tool intact, a tied failure protects it but a later recurrent failure permits abort", async () => {
    const f = setup();
    f.start("old"); f.start("new");
    f.end("old", true);
    expect(f.tracker.getActiveTool()?.toolCallId).toBe("new");
    const result = await inspect(f, [() => abort(), () => {
      f.tick(1);
      f.start("retry");
      f.tracker.recordToolExecutionEnd(f.cwd, { toolCallId: "retry", toolName: "read", exitCode: 2 });
      return abort();
    }]);
    expect(result.actions).toEqual(["continue", "abort"]);
    expect(result.aborted).toBe(1);
  });

  test("idle failure allows immediate intervention, subsequent success clears it even with the same timestamp and stale error text", async () => {
    const f = setup();
    f.start("bad"); f.end("bad", true);
    expect((await inspect(f, [() => abort()])).aborted).toBe(1);
    f.start("ok"); f.end("ok");
    expect(f.tracker.getLastCompletedError()).toBeUndefined();
    expect((await inspect(f, [() => abort()])).actions).toEqual(["continue"]);
  });

  test("quoted process failures in a successful read do not authorize abort", async () => {
    const f = setup();
    f.start("log");
    const call = f.tracker.recordToolExecutionEnd(f.cwd, {
      toolCallId: "log", toolName: "read", isError: false, output: "Previous command failed. Exit code: 1",
    });
    expect(call.executionOutcome).toBe("ok");
    expect(f.tracker.getLastCompletedError()).toBeUndefined();
    expect((await inspect(f, [() => abort()])).aborted).toBe(0);
    const shell = f.tracker.recordToolExecutionEnd(f.cwd, { toolCallId: "cmd", toolName: "bash", output: "Exit code: 1" });
    expect(shell.executionOutcome).toBe("error");
    expect(f.tracker.getLastCompletedError()?.toolCallId).toBe("cmd");
  });

  test("a skipped newer sibling cannot revive a superseded error, and restarting clears old activity", async () => {
    const f = setup();
    f.start("older"); f.tick(10); f.end("bad", true);
    f.tick(10); f.start("skipped");
    f.tracker.recordToolExecutionEnd(f.cwd, { toolCallId: "skipped", toolName: "read", details: { executed: false }, isError: true });
    expect(f.tracker.getActiveTool()?.toolCallId).toBe("older");
    expect((await inspect(f, [() => abort()])).aborted).toBe(0);
    f.end("other", true);
    f.tracker.resetTurn(f.cwd);
    expect(f.tracker.getActiveTool()).toBeNull();
    expect(f.tracker.getLastCompletedError()).toBeUndefined();
  });

  test("a new start or same-millisecond update during inspection invalidates its abort, even when evidence was supplied", async () => {
    const f = setup();
    f.end("bad", true);
    const result = await inspect(f, [
      () => { f.start("fresh"); return abort("old failure"); },
      () => { f.tracker.recordToolExecutionUpdate("fresh"); return abort("no activity"); },
    ]);
    expect(result.actions).toEqual(["continue", "continue"]);
    expect(result.aborted).toBe(0);
  });

  test("only consecutive evidence for unchanged work confirms a healthy abort", async () => {
    const f = setup();
    f.start("first");
    const result = await inspect(f, [
      () => abort("first warning"),
      () => abort(),
      () => abort("renewed warning"),
      () => abort("confirmed"),
    ]);
    expect(result.actions).toEqual(["steer", "continue", "steer", "abort"]);
    expect(result.aborted).toBe(1);
  });

  test("evidence for one tool does not count as a first warning against its replacement", async () => {
    const f = setup();
    f.start("first");
    let replaced = false;
    const result = await inspect(f, [() => abort("one"), () => abort("two"), () => abort("three")], () => {
      if (!replaced) { replaced = true; f.end("first"); f.start("second"); }
    });
    expect(result.actions).toEqual(["steer", "steer", "abort"]);
    expect(result.aborted).toBe(1);
  });

  test("replayed toolResult timestamps cannot promote an old or undated error above a successful live call", async () => {
    const f = setup();
    f.start("old"); f.start("ok"); f.end("ok");
    f.start("new"); f.tick(90_000);
    const current = { stepCtx: { cwd: f.cwd }, childTracker: f.tracker, turnStartMessageIndex: 0, stageId: "s" } as Parameters<typeof collectStageCalls>[0];
    const history = [
      { role: "toolResult", toolCallId: "old", toolName: "read", isError: true, timestamp: 900 },
      { role: "toolResult", toolCallId: "missing-time", toolName: "read", isError: true },
    ];
    expect(collectStageCalls(current, history)).toHaveLength(3);
    expect(collectStageCalls(current, history)).toHaveLength(3);
    expect(f.tracker.getLastCompletedError()).toBeUndefined();
    expect((await inspect(f, [() => abort()])).aborted).toBe(0);
    collectStageCalls(current, [...history, { role: "toolResult", toolCallId: "new", toolName: "read", isError: true, timestamp: 91_000 }]);
    expect(f.tracker.getActiveTool()).toBeNull();
    expect((await inspect(f, [() => abort()])).aborted).toBe(1);
  });
});

for (const channel of ["extension", "subscribe"] as const) {
  test(`managed SDK session carries ${channel} progress and correlated errors to the inspector`, async () => {
    const { cwd, roles } = setup();
    const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
    cleanup.push(() => store.close());
    type Event = { type: string; toolCallId: string; toolName: string; args?: object; isError?: boolean; partialResult?: object };
    type Handler = (event: Event) => unknown;
    const handlers = new Map<string, Handler>();
    let notify: Handler = () => undefined;
    const emit = (event: Event) => channel === "extension" ? handlers.get(event.type)?.(event) : notify(event);
    const gate = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
    const error = { toolName: "read", toolCallId: "old" }, active = { toolName: "grep", toolCallId: "current" };
    let started = false, aborted = false;
    let checked: SupervisorPulse | undefined;
    const session = {
      messages: [],
      subscribe(handler: Handler) { notify = handler; return () => {}; },
      async prompt() {
        if (started) return;
        started = true;
        emit({ type: "tool_execution_start", ...error, args: { path: "old.txt" } });
        emit({ type: "tool_execution_end", ...error, isError: true });
        emit({ type: "tool_execution_start", ...active, args: { pattern: "needle" } });
        await gate.promise;
        emit({ type: "tool_execution_end", ...active });
      },
      abort() { aborted = true; gate.resolve(); },
      dispose() {}, steer() {}, getLastAssistantText: () => "", getLastAssistantMessage: () => null,
    };
    const pi = {
      getAllTools: () => [{ name: "read" }, { name: "grep" }, { name: "bash" }],
      pi: {
        settings: {},
        async createAgentSession(cfg: { preloadedPreparedExtensions: Array<{ factory: (host: unknown) => void }> }) {
          for (const ext of cfg.preloadedPreparedExtensions) ext.factory({ on: (key: string, fn: Handler) => handlers.set(key, fn) });
          return { session };
        },
      },
    };
    const worker = executeRoleStep({
      cwd, store, role: roles.get("dev")!, mandate: store.upsertMandate({ goal: "Search files" }), upstreamHandoff: null, toTarget: "user",
      runner: createOmpRoleSessionRunner(pi, { cwd, modelRegistry: {} }),
      supervisor: {
        role: roles.get("supervisor")!, initialDelayMs: 1, minIntervalMs: 1, maxIntervalMs: 1,
        inspector: { async evaluatePulse(pulse) {
          if (pulse.checkNumber === 1) {
            await Bun.sleep(150);
            emit({ type: "tool_execution_update", ...active, partialResult: { content: [] } });
            emit({ type: "tool_execution_update", ...error, partialResult: { content: [] } });
            return abort();
          }
          checked = pulse;
          done.resolve();
          return { action: "continue", reason: "observed", nextCheckSec: 1 };
        } },
      },
    });
    try {
      await Promise.race([done.promise, worker]);
    } finally {
      gate.resolve();
      await worker;
    }
    expect(aborted).toBe(false);
    expect(checked?.lastCompletedError).toMatchObject({ toolCallId: "old", name: "read", summary: "read old.txt" });
    expect(checked?.activeTool).toMatchObject({ toolCallId: "current", name: "grep", summary: "grep needle" });
    expect(checked!.activeTool!.lastActivitySecAgo).toBeLessThan(checked!.activeTool!.elapsedSec);
    expect(checked?.priorDecisions?.[0]).toMatchObject({ action: "continue" });
  });
}

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildDagSteps } from "../../src/core/dag-graph.ts";
import { computeInnerSubagentQuota } from "../../src/core/resource-pool.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import railsExtension from "../../src/entry.ts";
import { compactMessageForHub, createSubagentBridge } from "../../src/host/subagent-bridge.ts";
import { registerHarnessTools } from "../../src/host/tools.ts";
import { shouldTriggerBlindReview } from "../../src/runner/blind-review.ts";
import { DagScheduler } from "../../src/runner/dag-scheduler.ts";
import { LIVE_RUN_OWNERS, loadSessionRuns } from "../../src/runner/run-lock.ts";
import { changesSince, planContext } from "../../src/runner/reports.ts";
import { formatStepLaneDelivery } from "../../src/runner/run-store.ts";
import { buildIsolatedChildSettings, executeStepTurn } from "../../src/runner/step-executor.ts";
import type { LaneIncomingMessage, SchedulerRuntime } from "../../src/runner/step-verify.ts";

const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
const roots: string[] = [];
const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;

function makeProject(): string {
  const root = mkdtempSync(path.join(tmpdir(), "rails-steer-res-"));
  roots.push(root);
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = path.join(root, "cache");
  const cwd = path.join(root, "proj");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(path.join(cwd, "a.ts"), "export const a = 1;\n");
  writeFileSync(path.join(cwd, "b.ts"), "export const b = 1;\n");
  writeFileSync(path.join(cwd, "c.ts"), "export const c = 1;\n");
  writeFileSync(path.join(cwd, "d.ts"), "export const d = 1;\n");
  return cwd;
}

afterEach(() => {
  if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("live steer/followUp, parallel memory controls & balanced multi-write review deferral", () => {
  test("startAgent.onMessage and dag_control(action='steer') deliver live steer/followUp to worker sessions, update blind review brief, and reject non-running targets", async () => {
    const cwd = makeProject();
    const scheduler = new DagScheduler();
    const steeredCalls: Array<{ mode: string; text: string }> = [];
    const seenReviewBriefs: string[] = [];
    const registeredOnMessages: Array<(msg: LaneIncomingMessage) => Promise<void> | void> = [];
    const startedWorker = Promise.withResolvers<void>();
    const releaseWorker = Promise.withResolvers<void>();

    const hostCtx = {
      cwd, hasUI: true,
      startAgent: async (spec: any, runFn: any) => {
        if (spec.onMessage) registeredOnMessages.push(spec.onMessage);
        const ctrl = new AbortController();
        const done = Promise.resolve(runFn({ id: "agent-s1", signal: ctrl.signal, setActivity: () => undefined, append: () => undefined })).then(() => undefined);
        return { id: "agent-s1", done, close: async () => ctrl.abort() };
      },
    };
    const fakePi = {
      getAllTools: () => [],
      pi: {
        createAgentSession: async (opts: any) => {
          const isReview = opts.noContextFiles === true;
          const messages: any[] = [];
          return {
            session: {
              messages,
              steer: async (text: string) => {
                if (isReview) throw new Error("blind review must never be steered");
                steeredCalls.push({ mode: "steer", text });
              },
              followUp: async (text: string) => {
                if (isReview) throw new Error("blind review must never be steered");
                steeredCalls.push({ mode: "followUp", text });
              },
              prompt: async (promptText: string) => {
                if (isReview) {
                  seenReviewBriefs.push(promptText);
                  messages.push({ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "Verified updated constraint." } } });
                  messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Yielded." }], usage });
                  return;
                }
                startedWorker.resolve();
                await releaseWorker.promise;
                messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "## Summary\nApplied live steer." }], usage });
              },
              dispose: async () => undefined,
            },
          };
        },
      },
    };

    const tools = new Map<string, any>();
    registerHarnessTools({
      pi: { ...fakePi, registerTool: (t: any) => tools.set(t.name, t) },
      getScheduler: () => scheduler,
      resolveRepoRoot: () => cwd,
      resolveTrust: () => true,
      loadSettings: () => ({ ...DEFAULT_SETTINGS, rigor: "balanced" }),
    });

    scheduler.startRun({
      cwd, goal: "Inspect code",
      steps: [{ id: "s1", title: "Inspect", goal: "inspect", mode: "read", review: true }],
      runtime: { pi: fakePi, hostCtx, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, launcher: createSubagentBridge(hostCtx) },
    });
    await startedWorker.promise;

    expect(registeredOnMessages).toHaveLength(1);
    await registeredOnMessages[0]!({ from: "user", text: "also check error codes", operator: true });

    const controlRes = await tools.get("dag_control")!.execute(
      "st1", { action: "steer", stepId: "s1", message: "focus on edge cases", deliverAs: "followUp" }, undefined, undefined, hostCtx,
    );
    expect(controlRes.content[0].text).toContain("已排队投递至运行中子会话（s1）");
    const nullParamRes = await tools.get("dag_control")!.execute(
      "st2", { action: "steer", stepId: null, deliverAs: null, message: "keep assertions clear" }, undefined, undefined, hostCtx,
    );
    expect(nullParamRes.content[0].text).toContain("已实时投递至运行中子会话（s1）");
    expect(steeredCalls).toHaveLength(3);
    expect(steeredCalls[0]!.mode).toBe("steer");
    expect(steeredCalls[0]!.text).toContain("also check error codes");
    expect(steeredCalls[1]!.mode).toBe("followUp");
    expect(steeredCalls[1]!.text).toContain("focus on edge cases");
    expect(steeredCalls[2]!.mode).toBe("steer");
    expect(steeredCalls[2]!.text).toContain("keep assertions clear");

    releaseWorker.resolve();
    await scheduler.waitForIdle();

    expect(scheduler.getRun()!.status).toBe("completed");
    expect(seenReviewBriefs).toHaveLength(1);
    expect(seenReviewBriefs[0]).toContain("also check error codes");
    expect(seenReviewBriefs[0]).toContain("focus on edge cases");

    // Broadcast on completed lane is ignored cleanly; direct steer after completion is rejected:
    await expect(registeredOnMessages[0]!({ from: "main", text: "ping", broadcast: true })).resolves.toBeUndefined();
    const late = await tools.get("dag_control")!.execute("st2", { action: "steer", stepId: "s1", message: "too late" }, undefined, undefined, hostCtx);
    expect(late.content[0].text).toContain("操作失败");
  });

  test("steer arriving during blind review queues safely without steering the reviewer and forces a follow-up repair turn", async () => {
    const cwd = makeProject();
    const scheduler = new DagScheduler();
    const inReview = Promise.withResolvers<void>();
    const releaseReview = Promise.withResolvers<void>();
    let workerTurns = 0;
    const repairFeedbacks: string[] = [];

    const runtime: SchedulerRuntime = {
      settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
      isProjectTrusted: true,
      executeTurn: async ({ repairFeedback }) => {
        workerTurns += 1;
        if (repairFeedback) repairFeedbacks.push(repairFeedback);
        return { outcome: "done", assistantText: `## Summary\nTurn ${workerTurns}`, usage };
      },
      reviewStep: async () => {
        if (workerTurns === 1) {
          inReview.resolve();
          await releaseReview.promise;
        }
        return { result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage };
      },
    };

    scheduler.startRun({
      cwd, goal: "Review-window steer",
      steps: [{ id: "s1", title: "Analyze", goal: "analyze", mode: "read", review: true }],
      runtime,
    });
    await inReview.promise;
    const queued = await scheduler.steerStep("s1", "include latency breakdown");
    expect(queued.live).toEqual([]);
    expect(queued.queued).toEqual(["s1"]);
    releaseReview.resolve();
    await scheduler.waitForIdle();

    expect(scheduler.getRun()!.status).toBe("completed");
    expect(workerTurns).toBe(2);
    expect(repairFeedbacks[0]).toContain("include latency breakdown");
  });

  test("child sessions respect subagentLspWritethroughSettings, gate LSP/MCP by mode & mounted servers, skip templates/commands, and cap Hub mirror toolResults", async () => {
    const cwd = makeProject();
    let capturedOverrides: Record<string, unknown> | undefined;
    buildIsolatedChildSettings({
      pi: {
        settings: { kind: "base" },
        MEMORY_OFF_SETTINGS: { "memory.backend": "off", "autolearn.enabled": false },
        subagentLspWritethroughSettings: () => ({ "lsp.formatOnWrite": false, "lsp.diagnosticsOnWrite": false, "lsp.diagnosticsOnEdit": false }),
        createSubagentSettings: (_b: unknown, ov: Record<string, unknown>) => { capturedOverrides = ov; return ov; },
      },
    }, undefined, undefined, true);
    expect(capturedOverrides).toEqual({
      "memory.backend": "off",
      "autolearn.enabled": false,
      "lsp.formatOnWrite": false,
      "lsp.diagnosticsOnWrite": false,
      "lsp.diagnosticsOnEdit": false,
      "advisor.enabled": false,
      "todo.reminders": false,
      "launch.persist": false,
      "launch.ownerNotifications": false,
      "workspace.additionalDirectories": [],
    });

    const seenOpts: any[] = [];
    const makePi = (allTools: any[]) => ({
      getAllTools: () => allTools,
      pi: {
        createAgentSession: async (opts: any) => {
          seenOpts.push(opts);
          return { session: { prompt: async () => undefined, messages: [{ role: "assistant", content: "ok", usage }], dispose: async () => undefined } };
        },
      },
    });
    const baseInput = { hostCtx: {}, settings: DEFAULT_SETTINGS, workDir: cwd, repoRoot: cwd, isProjectTrusted: true, upstreamSummaries: [] };

    // mode=read skips both LSP and MCP even when host has MCP servers mounted:
    await executeStepTurn({
      ...baseInput, pi: makePi([{ name: "mcp_demo", mcpServerName: "demo" }]),
      step: buildDagSteps([{ id: "r", title: "R", goal: "read", mode: "read" }])[0]!,
    });
    expect(seenOpts.at(-1).enableLsp).toBe(false);
    expect(seenOpts.at(-1).enableMCP).toBe(false);
    expect(seenOpts.at(-1).promptTemplates).toEqual([]);
    expect(seenOpts.at(-1).slashCommands).toEqual([]);

    // mode=write with 0 mounted MCP servers skips MCP discovery while keeping on-demand LSP:
    await executeStepTurn({
      ...baseInput, pi: makePi([{ name: "read" }, { name: "write" }]),
      step: buildDagSteps([{ id: "w", title: "W", goal: "write", mode: "write" }])[0]!,
    });
    expect(seenOpts.at(-1).enableLsp).toBe(true);
    expect(seenOpts.at(-1).enableMCP).toBe(false);

    // mode=action without lsp skips LSP and inherits MCP when host has mounted MCP servers:
    await executeStepTurn({
      ...baseInput, pi: makePi([{ name: "mcp_demo", mcpServerName: "demo" }]),
      step: buildDagSteps([{ id: "a", title: "A", goal: "act", mode: "action" }])[0]!,
    });
    expect(seenOpts.at(-1).enableLsp).toBe(false);
    expect(seenOpts.at(-1).enableMCP).toBe(true);

    // compactMessageForHub trims oversized toolResult text without mutating original message:
    const huge = { role: "toolResult", toolName: "read", content: [{ type: "text", text: "A".repeat(20_000) }] };
    const compacted = compactMessageForHub(huge) as any;
    expect(huge.content[0]!.text.length).toBe(20_000);
    expect(compacted.content[0].text.length).toBeLessThanOrEqual(12_050);
    expect(compacted.content[0].text).toContain("已截断");
  });

  test("balanced multi-write steps with acceptance defer per-step blind review to one integrated review while preserving handoff, protected, strict, and parallel guidance", async () => {
    const cwd = makeProject();
    const wStep = buildDagSteps([{ id: "w1", title: "W1", goal: "g", mode: "write", acceptance: ["a.ts fixed"] }])[0]!;
    const handoffStep = buildDagSteps([{ id: "w2", title: "W2", goal: "g", mode: "write", handoff: { acceptance: ["draft ready"] } }])[0]!;

    expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, step: wStep, changedFiles: ["a.ts", "b.ts", "c.ts"], deferToIntegratedReview: true })).toBe(false);
    expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, step: wStep, changedFiles: ["AGENTS.md"], deferToIntegratedReview: true })).toBe(true);
    expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, step: handoffStep, changedFiles: ["a.ts"], deferToIntegratedReview: true })).toBe(true);
    expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, step: wStep, changedFiles: ["a.ts"], deferToIntegratedReview: true })).toBe(true);
    expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "strict" }, step: wStep, changedFiles: ["a.ts"], deferToIntegratedReview: true })).toBe(true);

    // Full 4-way parallel write run in balanced mode executes ONLY 1 integrated blind review carrying all 4 acceptance criteria:
    const reviewedSteps: Array<{ id: string; acceptance?: string[] }> = [];
    const scheduler = new DagScheduler();
    scheduler.startRun({
      cwd, goal: "4-way parallel",
      steps: ["a", "b", "c", "d"].map((k) => ({ id: `fix-${k}`, title: `Fix ${k}`, goal: `fix ${k}`, mode: "write", acceptance: [`${k}.ts updated`] })),
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
        isProjectTrusted: true,
        executeTurn: async ({ step, workDir }) => {
          const k = step.id.slice(-1);
          writeFileSync(path.join(workDir, `${k}.ts`), `export const ${k} = 2;\n`);
          return { outcome: "done", assistantText: `updated ${k}`, usage };
        },
        reviewStep: async ({ step }) => {
          reviewedSteps.push({ id: step.id, acceptance: step.acceptance });
          return { result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage };
        },
      },
    });
    await scheduler.waitForIdle();
    expect(scheduler.getRun()!.status).toBe("ready_to_apply");
    expect(reviewedSteps).toHaveLength(1);
    expect(reviewedSteps[0]!.id).toBe("_integrate");
    expect(reviewedSteps[0]!.acceptance).toEqual(["a.ts updated", "b.ts updated", "c.ts updated", "d.ts updated"]);

    const midRun = {
      ...scheduler.getRun()!, status: "running" as const,
      steps: scheduler.getRun()!.steps.map((s, i) => ({ ...s, status: i === 0 ? "passed" as const : "running" as const })),
    };
    const laneMsg = formatStepLaneDelivery(midRun, midRun.steps[0]!);
    expect(laneMsg).toContain("无需调用 dag_control(status)");
    expect(laneMsg).not.toContain("wait");
  });

  test("child worker & blind-review createAgentSession propagate parentAgentId, rootSessionId, displayName, and unique retry agentId for OMP Agent Hub tree view", async () => {
    const cwd = makeProject();
    const seenCreates: any[] = [];
    let attemptSeen = 0;
    const fakePi = {
      getAllTools: () => [],
      pi: {
        SessionManager: { inMemory: () => ({ id: "mem" }) },
        createAgentSession: async (opts: any) => {
          seenCreates.push(opts);
          const isReview = String(opts.agentId).includes("-review");
          return {
            session: {
              messages: isReview
                ? [{ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "All good." } } }, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Yielded." }], usage }]
                : [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }], usage }],
              getActiveToolNames: () => ["read", "edit"],
              setActiveToolsByName: async () => undefined,
              subscribe: () => () => undefined,
              prompt: async () => {
                if (!isReview) {
                  attemptSeen += 1;
                  const target = opts.agentId === "rails-v2-w1" ? "a.ts" : "b.ts";
                  writeFileSync(path.join(opts.cwd, target), `export const v = ${attemptSeen + 1};\n`);
                }
              },
              dispose: async () => undefined,
            },
          };
        },
      },
    };
    const hostCtx = {
      agent: { kind: "main", id: "Main", name: "main", depth: 0 },
      sessionManager: { getSessionId: () => "root-sess-abc" },
      startAgent: async (spec: any, runFn: any) => {
        const id = `hub-${spec.name}`;
        const done = Promise.resolve().then(() => runFn({ id, signal: new AbortController().signal, setActivity: () => undefined, append: () => undefined }));
        return { id, done, close: () => undefined };
      },
    };

    const scheduler = new DagScheduler("root-sess-abc");
    scheduler.startRun({
      cwd, goal: "Hierarchy check",
      steps: [
        { id: "w1", title: "Step W1", goal: "edit a", mode: "write", review: true },
        { id: "w2", title: "Step W2", goal: "edit b", mode: "write", review: false },
      ],
      runtime: {
        pi: fakePi, hostCtx, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, isProjectTrusted: true,
        launcher: createSubagentBridge(hostCtx),
      },
    });
    await scheduler.waitForIdle();
    expect(scheduler.getRun()!.status).toBe("ready_to_apply");

    const w1Worker = seenCreates.find((o) => o.agentId === "rails-v2-w1");
    const w1Review = seenCreates.find((o) => o.agentId === "rails-v2-w1-review");
    const w2Worker = seenCreates.find((o) => o.agentId === "rails-v2-w2");
    const integratedReview = seenCreates.find((o) => o.agentId === "rails-v2-_integrate-review");
    expect(w1Worker?.parentAgentId).toBe("hub-w1");
    expect(w1Worker?.rootSessionId).toBe("root-sess-abc");
    expect(w1Worker?.agentDisplayName).toBe("Step W1");
    expect(w1Review?.parentAgentId).toBe("hub-w1");
    expect(w1Review?.rootSessionId).toBe("root-sess-abc");
    expect(w1Review?.agentDisplayName).toBe("Step W1 独立复核");
    expect(w2Worker?.parentAgentId).toBe("hub-w2");
    expect(w2Worker?.rootSessionId).toBe("root-sess-abc");
    expect(integratedReview?.parentAgentId).toBe("Main");
    expect(integratedReview?.rootSessionId).toBe("root-sess-abc");

    seenCreates.length = 0;
    const retryStep = buildDagSteps([{ id: "retry-step", title: "Retry Step", goal: "g", mode: "read" }])[0]!;
    retryStep.attempt = 2;
    await executeStepTurn({
      pi: fakePi, hostCtx, settings: DEFAULT_SETTINGS, step: retryStep, workDir: cwd, repoRoot: cwd,
      parentAgentId: "hub-retry", rootSessionId: "root-sess-abc", isProjectTrusted: true, upstreamSummaries: [],
    });
    expect(seenCreates[0]?.agentId).toBe("rails-v2-retry-step-a2");
    expect(seenCreates[0]?.parentAgentId).toBe("hub-retry");
    expect(seenCreates[0]?.rootSessionId).toBe("root-sess-abc");
  });

  test("focused child worker waits for waitForIdle() before dispose (surviving interrupt-and-send) and syncs direct human steers into blind review without duplicating managed/synthetic prompts", async () => {
    const cwd = makeProject();
    const scheduler = new DagScheduler();
    const events: string[] = [];
    const seenReviewBriefs: string[] = [];
    const idleGate = Promise.withResolvers<void>();
    let emitWorkerEvent: ((ev: any) => void) | undefined;
    let workerMessages: any[] = [];
    let workerPromptText = "";
    let disposed = false;

    const fakePi = {
      getAllTools: () => [],
      pi: {
        createAgentSession: async (opts: any) => {
          const isReview = opts.noContextFiles === true;
          const messages: any[] = [];
          const listeners: Array<(ev: any) => void> = [];
          const emit = (ev: any) => { for (const fn of listeners) fn(ev); };
          if (!isReview) {
            workerMessages = messages;
            emitWorkerEvent = emit;
          }
          return {
            session: {
              messages,
              subscribe: (fn: (ev: any) => void) => {
                listeners.push(fn);
                return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); };
              },
              prompt: async (promptText: string) => {
                if (isReview) {
                  seenReviewBriefs.push(promptText);
                  emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "accidental reviewer user msg" }] } });
                  messages.push({ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "Checked direct steer." } } });
                  messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Yielded." }], usage });
                  return;
                }
                workerPromptText = promptText;
                events.push("prompt_start");
                emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text: promptText }] } });
                emit({ type: "message_end", message: { role: "user", synthetic: true, content: [{ type: "text", text: "synthetic continuation" }] } });
                emit({ type: "message_end", message: { role: "user", attribution: "agent", content: [{ type: "text", text: "agent reminder" }] } });
                emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "[Mid-run guidance from user (steer)]\nalready recorded\nApply this updated requirement to the current step while preserving verified work." }] } });
                // Simulate interrupt-and-send: initial prompt unwinds aborted while queued steer drains during waitForIdle().
                messages.push({ role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "partial before interrupt" }], usage });
                events.push("prompt_end");
              },
              waitForIdle: async () => {
                if (isReview) return;
                events.push("waitForIdle_start");
                await idleGate.promise;
                events.push("waitForIdle_end");
              },
              dispose: async () => {
                if (!isReview) {
                  disposed = true;
                  events.push("dispose");
                }
              },
            },
          };
        },
      },
    };

    const hostCtx = { cwd, hasUI: true };
    scheduler.startRun({
      cwd, goal: "Direct Agent Hub steer",
      steps: [{ id: "s1", title: "Inspect", goal: "inspect module", mode: "read", review: true }],
      runtime: { pi: fakePi, hostCtx, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" } },
    });

    while (!events.includes("waitForIdle_start")) await Bun.sleep(5);
    expect(disposed).toBe(false);
    expect(workerPromptText).toContain("inspect module");

    emitWorkerEvent?.({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "keep public exports untouched" }] } });
    workerMessages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "## Summary\nKept public exports untouched." }], usage });
    idleGate.resolve();

    await scheduler.waitForIdle();
    const run = scheduler.getRun()!;
    expect(run.status).toBe("completed");
    expect(events).toEqual(["prompt_start", "prompt_end", "waitForIdle_start", "waitForIdle_end", "dispose"]);
    const s1Notes = run.steps.find((s) => s.id === "s1")?.steerNotes?.join("\n") ?? "";
    expect(s1Notes).toContain("[运行中纠偏 · 用户 → s1] keep public exports untouched");
    expect(s1Notes).not.toContain("synthetic continuation");
    expect(s1Notes).not.toContain("agent reminder");
    expect(s1Notes).not.toContain("already recorded");
    expect(s1Notes).not.toContain("accidental reviewer user msg");
    expect(s1Notes).not.toContain("Task goal:");
    expect(seenReviewBriefs).toHaveLength(1);
    expect(seenReviewBriefs[0]).toContain("keep public exports untouched");
  });

  test("executeStepTurn aborts waitForIdle promptly on external cancel and skips waitForIdle after need_decision", async () => {
    const cwd = makeProject();
    const ctrl = new AbortController();
    let waitStarted = false;
    let waitCalledAfterDecision = false;
    const step = buildDagSteps([{ id: "s-abort", title: "Abortable", goal: "work", mode: "read" }])[0]!;

    const abortPi = {
      getAllTools: () => [],
      pi: {
        createAgentSession: async () => ({
          session: {
            messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "mid" }], usage }],
            prompt: async () => undefined,
            waitForIdle: () => {
              waitStarted = true;
              return new Promise<void>(() => undefined);
            },
            abort: async () => undefined,
            dispose: async () => undefined,
          },
        }),
      },
    };
    const abortTurn = executeStepTurn({
      pi: abortPi, hostCtx: {}, settings: DEFAULT_SETTINGS, step, workDir: cwd, repoRoot: cwd,
      isProjectTrusted: true, upstreamSummaries: [], signal: ctrl.signal,
    });
    while (!waitStarted) await Bun.sleep(5);
    ctrl.abort();
    expect((await abortTurn).outcome).toBe("aborted");

    const decisionPi = {
      getAllTools: () => [],
      pi: {
        createAgentSession: async (opts: any) => ({
          session: {
            messages: [{ role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "asking" }], usage }],
            prompt: async () => {
              const needDecision = opts.customTools.find((t: any) => t.name === "need_decision");
              await needDecision.execute("c1", { question: "Pick A or B", timing: "now" });
            },
            waitForIdle: async () => { waitCalledAfterDecision = true; },
            abort: async () => undefined,
            dispose: async () => undefined,
          },
        }),
      },
    };
    const decRes = await executeStepTurn({
      pi: decisionPi, hostCtx: {}, settings: DEFAULT_SETTINGS, step, workDir: cwd, repoRoot: cwd,
      isProjectTrusted: true, upstreamSummaries: [],
    });
    expect(decRes.outcome).toBe("needs_decision");
    expect(waitCalledAfterDecision).toBe(false);
  });

  test("same-turn multi-plan userBrief sharing, DAG-scoped steerNotes, and active inner lease quota math", async () => {
    expect(computeInnerSubagentQuota({ totalSubagentPool: 24 }, 2, 10)).toBe(6);

    const cwd = makeProject();
    const hooks = new Map<string, (...a: any[]) => any>();
    const tools = new Map<string, any>();
    railsExtension({
      registerTool: (t: any) => tools.set(t.name, t),
      registerCommand: () => undefined,
      on: (ev: string, fn: any) => hooks.set(ev, fn),
    });
    const ctx = {
      cwd, isProjectTrusted: true, hasUI: true,
      sessionManager: { getSessionFile: () => "/tmp/s-brief.jsonl", getSessionId: () => "sess-multi-brief" },
      startAgent: () => ({ id: "bg", done: new Promise(() => undefined) }),
    };
    hooks.get("input")!({ source: "rpc", text: "Shared multi-plan constraint X" }, ctx);
    await hooks.get("before_agent_start")!({ reason: "prompt", prompt: "Shared multi-plan constraint X", systemPrompt: "base" }, ctx);
    await tools.get("dag_run")!.execute("r1", { goal: "Plan A", steps: [{ id: "pa", title: "PA", goal: "edit a.ts", mode: "read" }] }, undefined, undefined, ctx);
    await tools.get("dag_run")!.execute("r2", { goal: "Plan B", steps: [{ id: "pb", title: "PB", goal: "read b", mode: "read" }] }, undefined, undefined, ctx);
    const { loadSessionRuns } = await import("../../src/runner/run-lock.ts");
    const runs = loadSessionRuns(cwd, "sess-multi-brief");
    expect(runs).toHaveLength(2);
    expect(runs[0]!.userBrief).toBe("Shared multi-plan constraint X");
    expect(runs[1]!.userBrief).toBe("Shared multi-plan constraint X");
    await tools.get("dag_control")!.execute("c1", { action: "cancel", runId: runs[0]!.runId }, undefined, undefined, ctx);
    await tools.get("dag_control")!.execute("c2", { action: "cancel", runId: runs[1]!.runId }, undefined, undefined, ctx);

    const s = new DagScheduler();
    const aStarted = Promise.withResolvers<void>(), bStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    s.startRun({
      cwd, goal: "Scoped steer",
      steps: [
        { id: "a", title: "A", goal: "read a", mode: "read", review: false },
        { id: "b", title: "B", goal: "read b", mode: "read", review: false },
        { id: "down", title: "Down", goal: "combine a", mode: "read", dependsOn: ["a"], review: false },
      ],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
        executeTurn: async ({ step }) => {
          if (step.id === "a") { aStarted.resolve(); await release.promise; }
          if (step.id === "b") { bStarted.resolve(); await release.promise; }
          return { outcome: "done", assistantText: "ok", usage };
        },
      },
    });
    await Promise.all([aStarted.promise, bStarted.promise]);
    await s.steerStep("a", "only for branch a");
    const run = s.getRun()!;
    const stepA = run.steps.find((x) => x.id === "a")!;
    const stepB = run.steps.find((x) => x.id === "b")!;
    const stepDown = run.steps.find((x) => x.id === "down")!;
    expect(planContext(run, stepA).userBrief).toContain("only for branch a");
    expect(planContext(run, stepDown).userBrief).toContain("only for branch a");
    expect(planContext(run, stepB).userBrief ?? "").not.toContain("only for branch a");
    expect(changesSince(run, stepB)).toEqual([]);
    expect(changesSince(run, stepA)).not.toEqual([]);
    release.resolve();
    await s.waitForIdle();
  });

  test("pre-start AgentRegistry Alt+A kill settles lanes without handle.done and external step abort cleans up step worktrees", async () => {
    const cwd = makeProject();
    const listeners = new Set<() => void>();
    const entries = new Map<string, { id: string; status: string }>();
    const fakePi = {
      pi: {
        AgentRegistry: {
          global: () => ({
            get: (id: string) => entries.get(id),
            onChange: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
          }),
        },
      },
    };
    const queuedHostCtx = {
      cwd, hasUI: true,
      startAgent: async () => {
        entries.set("hub-queued", { id: "hub-queued", status: "running" });
        return { id: "hub-queued", jobId: "j-1", close: () => undefined };
      },
    };
    const sQueued = new DagScheduler();
    sQueued.startRun({
      cwd, goal: "Queued lane killed in Hub",
      steps: [{ id: "q1", title: "Queued", goal: "read a", mode: "read", review: false }],
      runtime: {
        pi: fakePi, hostCtx: queuedHostCtx, isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
        launcher: createSubagentBridge(queuedHostCtx, fakePi),
      },
    });
    const queuedRun = sQueued.getRun()!;
    await Bun.sleep(20);
    entries.set("hub-queued", { id: "hub-queued", status: "aborted" });
    for (const fn of listeners) fn();
    await sQueued.waitForIdle();
    expect(queuedRun.steps[0]!.status).toBe("cancelled");
    expect(queuedRun.status).toBe("cancelled");
    expect(LIVE_RUN_OWNERS.has(queuedRun.runId)).toBe(false);

    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };
    Bun.spawnSync(["git", "init"], { cwd, env: gitEnv });
    Bun.spawnSync(["git", "add", "."], { cwd, env: gitEnv });
    Bun.spawnSync(["git", "commit", "-m", "init"], { cwd, env: gitEnv });
    const ctrls = new Map<string, AbortController>();
    const w1Started = Promise.withResolvers<void>();
    const w2Release = Promise.withResolvers<void>();
    const wtHostCtx = {
      cwd, hasUI: true,
      startAgent: async (spec: any, runFn: any) => {
        const ctrl = new AbortController();
        ctrls.set(spec.name, ctrl);
        const done = Promise.resolve().then(() => runFn({ id: `hub-${spec.name}`, signal: ctrl.signal, setActivity: () => undefined, append: () => undefined })).then(() => undefined);
        return { id: `hub-${spec.name}`, done, close: () => ctrl.abort() };
      },
    };
    const sWt = new DagScheduler();
    sWt.startRun({
      cwd, goal: "External step abort cleans worktree",
      steps: [
        { id: "w1", title: "W1", goal: "edit a", mode: "write", review: false },
        { id: "w2", title: "W2", goal: "edit b", mode: "write", review: false },
      ],
      runtime: {
        hostCtx: wtHostCtx, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
        launcher: createSubagentBridge(wtHostCtx),
        executeTurn: async ({ step, workDir, signal }) => {
          if (step.id === "w1") {
            w1Started.resolve();
            await new Promise<void>((res) => signal?.addEventListener("abort", () => res(), { once: true }));
            return { outcome: "aborted", assistantText: "", usage };
          }
          await w2Release.promise;
          writeFileSync(path.join(workDir, "b.ts"), "export const b = 2;\n");
          return { outcome: "done", assistantText: "updated b", usage };
        },
      },
    });
    await w1Started.promise;
    const w1WtPath = sWt.getRun()!.steps.find((s) => s.id === "w1")!.worktreePath!;
    expect(existsSync(w1WtPath)).toBe(true);
    ctrls.get("w1")!.abort();
    await Bun.sleep(30);
    w2Release.resolve();
    await sWt.waitForIdle();
    const w1After = sWt.getRun()!.steps.find((s) => s.id === "w1")!;
    expect(w1After.status).toBe("cancelled");
    expect(w1After.worktreePath).toBeUndefined();
    expect(existsSync(w1WtPath)).toBe(false);
  });

  test("single-step cancelRun('b') racing pending launcher.launch closes b immediately while a keeps running", async () => {
    const cwd = makeProject();
    const aStarted = Promise.withResolvers<void>();
    const aRelease = Promise.withResolvers<void>();
    const bLaunchGate = Promise.withResolvers<void>();
    const bEnteredLaunch = Promise.withResolvers<void>();
    let bClosed = false;
    const bDone = Promise.withResolvers<void>();
    const s = new DagScheduler();
    s.startRun({
      cwd, goal: "Race single-step cancel vs launch",
      steps: [
        { id: "a", title: "A", goal: "read a", mode: "read", review: false },
        { id: "b", title: "B", goal: "read b", mode: "read", review: false },
      ],
      runtime: {
        isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
        launcher: {
          launch: async (opts, work) => {
            if (opts.label === "b") {
              bEnteredLaunch.resolve();
              await bLaunchGate.promise;
              return { id: "hub-b", done: bDone.promise, cancel: () => { bClosed = true; bDone.resolve(); } };
            }
            const ctrl = new AbortController();
            const done = work({ signal: ctrl.signal, setActivity: () => undefined, appendMessage: () => undefined }).then(() => undefined);
            return { id: "hub-a", done, cancel: () => ctrl.abort() };
          },
        },
        executeTurn: async ({ step }) => {
          if (step.id === "a") { aStarted.resolve(); await aRelease.promise; }
          return { outcome: "done", assistantText: "ok", usage };
        },
      },
    });
    await Promise.all([aStarted.promise, bEnteredLaunch.promise]);
    const cancelPromise = s.cancelRun("b");
    await Bun.sleep(10);
    bLaunchGate.resolve();
    await cancelPromise;
    expect(bClosed).toBe(true);
    expect(s.getRun()!.status).toBe("running");
    expect(s.getRun()!.steps.find((x) => x.id === "b")!.status).toBe("cancelled");
    aRelease.resolve();
    await s.waitForIdle();
    expect(s.getRun()!.steps.find((x) => x.id === "a")!.status).toBe("passed");
    expect(s.getRun()!.status).toBe("cancelled");
  });

  test("lane.signal abort during integrated blind review pauses the run non-destructively preserving candidateCommit", async () => {
    const cwd = makeProject();
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };
    Bun.spawnSync(["git", "init"], { cwd, env: gitEnv });
    Bun.spawnSync(["git", "add", "."], { cwd, env: gitEnv });
    Bun.spawnSync(["git", "commit", "-m", "init"], { cwd, env: gitEnv });
    let laneCtrl!: AbortController;
    let sawIntegrateReview = false;
    const hostCtx = {
      cwd, hasUI: true,
      startAgent: async (spec: any, runFn: any) => {
        laneCtrl = new AbortController();
        const done = Promise.resolve().then(() => runFn({ id: `hub-${spec.name}`, signal: laneCtrl.signal, setActivity: () => undefined, append: () => undefined })).then(() => undefined);
        return { id: `hub-${spec.name}`, done, close: () => laneCtrl.abort() };
      },
    };
    const s = new DagScheduler();
    s.startRun({
      cwd, goal: "Abort integrated review via Alt+A",
      steps: [
        { id: "w1", title: "W1", goal: "edit a", mode: "write" },
        { id: "w2", title: "W2", goal: "edit b", mode: "write", dependsOn: ["w1"] },
      ],
      runtime: {
        hostCtx, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
        launcher: createSubagentBridge(hostCtx),
        executeTurn: async ({ step, workDir }) => {
          const target = step.id === "w1" ? "a.ts" : "b.ts";
          writeFileSync(path.join(workDir, target), `export const v = "${step.id}";\n`);
          return { outcome: "done", assistantText: `done ${step.id}`, usage };
        },
        reviewStep: async ({ step, signal }) => {
          if (step.id === "_integrate") {
            sawIntegrateReview = true;
            laneCtrl.abort();
            if (!signal?.aborted) await new Promise<void>((res) => signal?.addEventListener("abort", () => res(), { once: true }));
            return { result: { passed: false, verdict: "aborted", issues: [] }, usage };
          }
          return { result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage };
        },
      },
    });
    await s.waitForIdle();
    const run = s.getRun()!;
    expect(sawIntegrateReview).toBe(true);
    expect(run.status).toBe("paused");
    expect(run.interrupted).toBe(true);
    expect(run.candidateCommit).toBeTruthy();
  });

  test("session_switch pauses active SessionPlanPool belonging to the inactive session", async () => {
    const cwd = makeProject();
    const hooks = new Map<string, (...a: any[]) => any>();
    const tools = new Map<string, any>();
    railsExtension({
      registerTool: (t: any) => tools.set(t.name, t),
      registerCommand: () => undefined,
      on: (ev: string, fn: any) => hooks.set(ev, fn),
      getActiveTools: () => ["read"],
      setActiveTools: async () => undefined,
      pi: {
        createAgentSession: async () => {
          let resolvePrompt!: () => void;
          return {
            session: {
              messages: [{ role: "assistant", stopReason: "aborted", content: "", usage }],
              abort: async () => { resolvePrompt?.(); },
              prompt: async () => { await new Promise<void>((res) => { resolvePrompt = res; }); },
              dispose: async () => undefined,
            },
          };
        },
      },
    });
    let sessionASignal!: AbortSignal;
    let sessionAStarted!: () => void;
    const startedPromise = new Promise<void>((res) => { sessionAStarted = res; });
    const ctxA = {
      cwd, isProjectTrusted: true, hasUI: true,
      sessionManager: { getSessionFile: () => "/tmp/a.jsonl", getSessionId: () => "sess-switch-a" },
      startAgent: async (spec: any, runFn: any) => {
        const ctrl = new AbortController();
        sessionASignal = ctrl.signal;
        const done = Promise.resolve().then(() => runFn({ id: `hub-${spec.name}`, signal: ctrl.signal, setActivity: () => undefined, append: () => undefined })).then(() => undefined);
        sessionAStarted();
        return { id: `hub-${spec.name}`, done, close: () => ctrl.abort() };
      },
    };
    const ctxB = {
      cwd, isProjectTrusted: true, hasUI: true,
      sessionManager: { getSessionFile: () => "/tmp/b.jsonl", getSessionId: () => "sess-switch-b" },
    };
    await tools.get("dag_run")!.execute("r-a", { goal: "Session A active work", steps: [{ id: "sa", title: "SA", goal: "read a", mode: "read", review: false }] }, undefined, undefined, ctxA);
    await startedPromise;
    await Bun.sleep(20);
    await hooks.get("session_switch")!({}, ctxB);
    expect(sessionASignal.aborted).toBe(true);
    await Bun.sleep(20);
    const savedA = loadSessionRuns(cwd, "sess-switch-a")[0];
    expect(savedA?.status).toBe("paused");
    expect(savedA?.interrupted).toBe(true);
  });
});

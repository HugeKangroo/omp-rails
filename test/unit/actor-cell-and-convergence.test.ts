import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildDagSteps } from "../../src/core/dag-graph.ts";
import { evaluateToolPolicy } from "../../src/core/policy.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { normalizeCustomPlanSteps } from "../../src/core/templates.ts";
import { isToolAllowedInMode, shouldObserveToolSideEffect } from "../../src/core/tool-observation.ts";
import railsExtension from "../../src/entry.ts";
import { resolveLocalUriPath } from "../../src/core/paths.ts";
import { assembleBlindReviewVerdict } from "../../src/runner/blind-review.ts";
import { DagScheduler } from "../../src/runner/dag-scheduler.ts";
import { collectDescendantAgentEntries, disposeSessionSlot, isRunHoldingJob, reapChildExecutionTree, settleChildSession, type StepSessionSlot } from "../../src/runner/child-scope.ts";
import { runFastVerifyChecks } from "../../src/runner/fast-verify.ts";
import { applyChildToolScope, executeStepTurn } from "../../src/runner/step-executor.ts";
import { buildStepSystemPrompt, reconcileChildSystemPrompt } from "../../src/runner/step-prompt.ts";

const roots: string[] = [];
const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;

function makeGitOrDirProject(withGit = false): string {
  const root = mkdtempSync(path.join(tmpdir(), "rails-actor-cell-"));
  roots.push(root);
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = path.join(root, "cache");
  const cwd = path.join(root, "proj");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(path.join(cwd, "app.ts"), "export const keepAwake = false;\n");
  if (withGit) {
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };
    Bun.spawnSync(["git", "init"], { cwd, env });
    Bun.spawnSync(["git", "add", "."], { cwd, env });
    Bun.spawnSync(["git", "commit", "-m", "init"], { cwd, env });
  }
  return cwd;
}

afterEach(() => {
  if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("ActorCell tri-state convergence, phase-aware steer/followUp, and check contracts", () => {
  test("assembleBlindReviewVerdict recognizes pass, revise, and fail payloads and rejects invalid verdicts", () => {
    const en = assembleBlindReviewVerdict({
      verdict: "revise",
      summary: "Scope wording too broad",
      findings: [{ title: "README.md:12", detail: "Scope claim says full repo instead of sparse checkout" }],
    })!;
    expect(en.passed).toBe(false);
    expect(en.revise).toBe(true);
    expect(en.issues).toEqual(["README.md:12: Scope claim says full repo instead of sparse checkout"]);

    const fail = assembleBlindReviewVerdict({
      verdict: "fail",
      summary: "Contradiction",
      findings: [{ title: "app.ts:1", detail: "Wrong value" }],
    })!;
    expect(fail.passed).toBe(false);
    expect(fail.revise).toBeUndefined();

    expect(assembleBlindReviewVerdict({ verdict: "pass_and_revise", summary: "bad" })).toBeNull();
  });

  test("VERDICT: REVISE keeps Worker and Reviewer sessions warm across delta revision without double-billing usage", async () => {
    const cwd = makeGitOrDirProject();
    const scheduler = new DagScheduler();
    let workerSessions = 0, reviewerSessions = 0, workerDisposes = 0, reviewerDisposes = 0;
    const workerPrompts: string[] = [], reviewerPrompts: string[] = [];
    const turnUsage = { inputTokens: 100, outputTokens: 50, costUsd: 0.01 };

    const fakePi = {
      getAllTools: () => [],
      pi: {
        createAgentSession: async (opts: any) => {
          const isReview = opts.noContextFiles === true;
          if (isReview) reviewerSessions += 1; else workerSessions += 1;
          const messages: any[] = [];
          return {
            session: {
              messages,
              getActiveToolNames: () => ["read"],
              getAllToolNames: () => ["read", "need_decision"],
              setActiveToolsByName: async () => undefined,
              prompt: async (promptText: string) => {
                if (isReview) {
                  reviewerPrompts.push(promptText);
                  const data = reviewerPrompts.length === 1
                    ? { verdict: "revise", summary: "Scope wording too broad", findings: [{ title: "app.ts:1", detail: "Qualify scope to app.ts:1 instead of claiming whole OS." }] }
                    : { verdict: "pass", summary: "Scope qualification verified." };
                  messages.push({ role: "toolResult", toolName: "yield", details: { status: "success", data } });
                  messages.push({ role: "assistant", stopReason: "stop", content: "Yielded.", usage: turnUsage });
                  return;
                }
                workerPrompts.push(promptText);
                const text = workerPrompts.length === 1
                  ? `## Summary\nInitial finding (${"detail ".repeat(200)}).`
                  : `## Summary\nScoped finding for app.ts:1 (${"detail ".repeat(200)}).`;
                messages.push({ role: "assistant", stopReason: "stop", content: text, usage: turnUsage });
              },
              dispose: async () => { if (isReview) reviewerDisposes += 1; else workerDisposes += 1; },
            },
          };
        },
      },
    };

    scheduler.startRun({
      cwd, goal: "Check keepAwake",
      steps: [{ id: "audit", title: "Audit", goal: "Check keepAwake in app.ts", mode: "read", review: true }],
      runtime: { pi: fakePi, hostCtx: { cwd }, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" } },
    });
    await scheduler.waitForIdle();

    const run = scheduler.getRun()!;
    expect(run.status).toBe("completed");
    expect(workerSessions).toBe(1);
    expect(reviewerSessions).toBe(1);
    expect(workerPrompts).toHaveLength(2);
    expect(reviewerPrompts).toHaveLength(2);
    expect(workerPrompts[1]).toContain("Independent review confirmed your core work holds");
    expect(reviewerPrompts[1]).toContain("address your previous `revise` findings");
    expect(workerDisposes).toBe(1);
    expect(reviewerDisposes).toBe(1);
    expect(run.steps[0]!.spentUsd).toBeCloseTo(0.04, 6);

    const reportPath = resolveLocalUriPath(run.localArtifactsDir, run.steps[0]!.reportPath!)!;
    expect(existsSync(reportPath)).toBe(true);
    const reportDir = path.dirname(reportPath);
    const reportFiles = readdirSync(reportDir).filter((f) => f.startsWith("audit") && !f.endsWith(".receipts.jsonl"));
    expect(reportFiles).toEqual(["audit.md"]);
  });

  test("VERDICT: FAIL or repeated-issue REVISE stagnation cold-restarts both Worker and Reviewer sessions", async () => {
    const cwd = makeGitOrDirProject();
    let failWorkerSessions = 0, failReviewerSessions = 0;
    const failPi = {
      getAllTools: () => [],
      pi: {
        createAgentSession: async (opts: any) => {
          const isReview = opts.noContextFiles === true;
          const idx = isReview ? ++failReviewerSessions : ++failWorkerSessions;
          const messages: any[] = [];
          return {
            session: {
              messages,
              getActiveToolNames: () => ["read"],
              getAllToolNames: () => ["read"],
              setActiveToolsByName: async () => undefined,
              prompt: async () => {
                if (isReview) {
                  const data = idx === 1
                    ? { verdict: "fail", summary: "Contradicts source", findings: [{ title: "app.ts:1", detail: "Core conclusion contradicts app.ts:1" }] }
                    : { verdict: "pass", summary: "Fixed." };
                  messages.push({ role: "toolResult", toolName: "yield", details: { status: "success", data } });
                }
                messages.push({ role: "assistant", stopReason: "stop", content: isReview ? "Yielded." : `## Summary\nWorker session ${idx}`, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } });
              },
              dispose: async () => undefined,
            },
          };
        },
      },
    };
    const sFail = new DagScheduler();
    sFail.startRun({
      cwd, goal: "Cold restart on FAIL",
      steps: [{ id: "s1", title: "S1", goal: "Check", mode: "read", review: true }],
      runtime: { pi: failPi, hostCtx: { cwd }, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" } },
    });
    await sFail.waitForIdle();
    expect(sFail.getRun()!.status).toBe("completed");
    expect(failWorkerSessions).toBe(2);
    expect(failReviewerSessions).toBe(2);

    let stallWorkerSessions = 0, stallReviewerSessions = 0, reviewCount = 0;
    const stallPi = {
      getAllTools: () => [],
      pi: {
        createAgentSession: async (opts: any) => {
          const isReview = opts.noContextFiles === true;
          if (isReview) stallReviewerSessions += 1; else stallWorkerSessions += 1;
          const messages: any[] = [];
          return {
            session: {
              messages,
              getActiveToolNames: () => ["read"],
              getAllToolNames: () => ["read"],
              setActiveToolsByName: async () => undefined,
              prompt: async () => {
                if (isReview) {
                  reviewCount += 1;
                  const data = reviewCount <= 2
                    ? { verdict: "revise", summary: "Missing citation", findings: [{ title: "app.ts:1", detail: "Missing exact citation for app.ts:1" }] }
                    : { verdict: "pass", summary: "Resolved after cold restart." };
                  messages.push({ role: "toolResult", toolName: "yield", details: { status: "success", data } });
                  messages.push({ role: "assistant", stopReason: "stop", content: "Yielded.", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } });
                  return;
                }
                messages.push({ role: "assistant", stopReason: "stop", content: `## Summary\nAttempt ${reviewCount + 1}`, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } });
              },
              dispose: async () => undefined,
            },
          };
        },
      },
    };
    const sStall = new DagScheduler();
    sStall.startRun({
      cwd, goal: "Cold restart on repeated REVISE issue",
      steps: [{ id: "s2", title: "S2", goal: "Check", mode: "read", review: true }],
      runtime: { pi: stallPi, hostCtx: { cwd }, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "strict" } },
    });
    await sStall.waitForIdle();
    expect(sStall.getRun()!.status).toBe("completed");
    expect(stallWorkerSessions).toBe(2);
    expect(stallReviewerSessions).toBe(2);

    const cwdGit = makeGitOrDirProject(true);
    let escWorkerSessions = 0;
    const escPi = {
      getAllTools: () => [],
      pi: {
        createAgentSession: async (opts: any) => {
          const isReview = opts.noContextFiles === true;
          if (!isReview) escWorkerSessions += 1;
          const messages: any[] = [];
          return {
            session: {
              messages,
              getActiveToolNames: () => ["read"],
              getAllToolNames: () => ["read"],
              setActiveToolsByName: async () => undefined,
              prompt: async () => {
                if (isReview) {
                  const data = escWorkerSessions === 1
                    ? { verdict: "revise", summary: "Add edge probe", findings: [{ title: "probe", detail: "Add edge probe" }] }
                    : { verdict: "pass", summary: "OK." };
                  messages.push({ role: "toolResult", toolName: "yield", details: { status: "success", data } });
                }
                messages.push({ role: "assistant", stopReason: "stop", content: isReview ? "Yielded." : `## Summary\nCheck session ${escWorkerSessions}`, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } });
              },
              dispose: async () => undefined,
            },
          };
        },
      },
    };
    const sEsc = new DagScheduler();
    sEsc.startRun({
      cwd: cwdGit, goal: "Escalate distinct worker->brain model",
      steps: [{ id: "s3", title: "S3", goal: "Check", mode: "check", review: true }],
      runtime: {
        pi: escPi, hostCtx: { cwd: cwdGit }, isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "strict", workerModel: "m/worker", brainModel: "m/brain" },
      },
    });
    await sEsc.waitForIdle();
    expect(sEsc.getRun()!.status).toBe("completed");
    expect(escWorkerSessions).toBe(2);
  });

  test("steer during blind review aborts stale review immediately and wakes warm Worker, whereas followUp lets active review finish", async () => {
    const cwd = makeGitOrDirProject();
    let workerSessions = 0, reviewerSessions = 0, firstReviewAborted = false;
    const reviewStarted = Promise.withResolvers<void>();
    const steerPi = {
      getAllTools: () => [],
      pi: {
        createAgentSession: async (opts: any) => {
          const isReview = opts.noContextFiles === true;
          const rIdx = isReview ? ++reviewerSessions : ++workerSessions;
          const messages: any[] = [];
          let abortWait: (() => void) | undefined;
          return {
            session: {
              messages,
              getActiveToolNames: () => ["read"],
              getAllToolNames: () => ["read"],
              setActiveToolsByName: async () => undefined,
              abort: async () => {
                if (isReview && rIdx === 1) firstReviewAborted = true;
                abortWait?.();
              },
              prompt: async (promptText: string) => {
                if (isReview && rIdx === 1) {
                  reviewStarted.resolve();
                  await new Promise<void>((resolve) => { abortWait = resolve; });
                  messages.push({ role: "assistant", stopReason: "aborted", content: "" });
                  return;
                }
                if (isReview) {
                  expect(promptText).toContain("include macOS caffeinate check");
                  messages.push({ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "Updated requirement checked." } } });
                  messages.push({ role: "assistant", stopReason: "stop", content: "Yielded." });
                  return;
                }
                messages.push({ role: "assistant", stopReason: "stop", content: `## Summary\nReply (${promptText.slice(0, 40)})` });
              },
              dispose: async () => undefined,
            },
          };
        },
      },
    };
    const sSteer = new DagScheduler();
    sSteer.startRun({
      cwd, goal: "Steer mid-review",
      steps: [{ id: "s1", title: "S1", goal: "Check sleep", mode: "read", review: true }],
      runtime: { pi: steerPi, hostCtx: { cwd }, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" } },
    });
    await reviewStarted.promise;
    await sSteer.steerStep("s1", "include macOS caffeinate check", { deliverAs: "steer" });
    await sSteer.waitForIdle();
    expect(firstReviewAborted).toBe(true);
    expect(workerSessions).toBe(1);
    expect(reviewerSessions).toBe(2);
    expect(sSteer.getRun()!.status).toBe("completed");
    expect(sSteer.getRun()!.steps[0]!.attempt).toBe(1);

    let followReviewAborted = false, followWorkerSessions = 0;
    const followReviewStarted = Promise.withResolvers<void>();
    const releaseFollowReview = Promise.withResolvers<void>();
    const followPi = {
      getAllTools: () => [],
      pi: {
        createAgentSession: async (opts: any) => {
          const isReview = opts.noContextFiles === true;
          if (!isReview) followWorkerSessions += 1;
          const messages: any[] = [];
          let seenFirst = false;
          return {
            session: {
              messages,
              getActiveToolNames: () => ["read"],
              getAllToolNames: () => ["read"],
              setActiveToolsByName: async () => undefined,
              abort: async () => { if (isReview) followReviewAborted = true; },
              prompt: async () => {
                if (isReview && !seenFirst) {
                  seenFirst = true;
                  followReviewStarted.resolve();
                  await releaseFollowReview.promise;
                }
                if (isReview) messages.push({ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "OK." } } });
                messages.push({ role: "assistant", stopReason: "stop", content: isReview ? "Yielded." : "## Summary\nDone." });
              },
              dispose: async () => undefined,
            },
          };
        },
      },
    };
    const sFollow = new DagScheduler();
    sFollow.startRun({
      cwd, goal: "FollowUp mid-review",
      steps: [{ id: "s2", title: "S2", goal: "Check", mode: "read", review: true }],
      runtime: { pi: followPi, hostCtx: { cwd }, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" } },
    });
    await followReviewStarted.promise;
    await sFollow.steerStep("s2", "append version note after review", { deliverAs: "followUp" });
    expect(followReviewAborted).toBe(false);
    releaseFollowReview.resolve();
    await sFollow.waitForIdle();
    expect(followReviewAborted).toBe(false);
    expect(followWorkerSessions).toBe(1);
    expect(sFollow.getRun()!.status).toBe("completed");
  });

  test("mode='check' blocks stranded workspace-only files before blind review and captures deterministic compute receipts without action locks", async () => {
    const cwd = makeGitOrDirProject(true);
    let workerTurn = 0, reviewPrompt = "";
    const checkPi = {
      getAllTools: () => [{ name: "bash" }, { name: "read" }],
      pi: {
        createAgentSession: async (opts: any) => {
          const isReview = opts.noContextFiles === true;
          const handlers: Record<string, any> = {};
          for (const ext of opts.preloadedPreparedExtensions ?? []) ext.factory({ on: (ev: string, fn: any) => { handlers[ev] = fn; } });
          let sub: ((ev: any) => void) | undefined;
          const messages: any[] = [];
          return {
            session: {
              messages,
              subscribe: (fn: (ev: any) => void) => { sub = fn; return () => { sub = undefined; }; },
              getActiveToolNames: () => ["read", "bash"],
              getAllToolNames: () => ["read", "bash"],
              setActiveToolsByName: async () => undefined,
              prompt: async (promptText: string) => {
                if (isReview) {
                  reviewPrompt = promptText;
                  messages.push({ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "Verified via deterministic receipt." } } });
                  messages.push({ role: "assistant", stopReason: "stop", content: "Yielded." });
                  return;
                }
                workerTurn += 1;
                if (workerTurn === 1) {
                  writeFileSync(path.join(opts.cwd, "stranded-report.md"), "hidden findings");
                  messages.push({ role: "assistant", stopReason: "stop", content: "## Summary\nSee stranded-report.md for details." });
                  return;
                }
                sub?.({ type: "tool_execution_start", toolName: "bash", toolCallId: "c1", input: { command: "grep -n keepAwake app.ts" } });
                handlers.tool_result?.({
                  toolName: "bash", toolCallId: "c1", input: { command: "grep -n keepAwake app.ts" },
                  content: "1:export const keepAwake = false;", details: { exitCode: 0 }, isError: false,
                });
                sub?.({ type: "tool_execution_end", toolName: "bash", toolCallId: "c1", isError: false });
                messages.push({ role: "assistant", stopReason: "stop", content: "## Summary\nVerified `keepAwake = false` at app.ts:1 (exit 0)." });
              },
              dispose: async () => undefined,
            },
          };
        },
      },
    };

    const scheduler = new DagScheduler();
    scheduler.startRun({
      cwd, goal: "Verify keepAwake locally",
      steps: [{ id: "chk", title: "Check", goal: "Probe keepAwake", mode: "check", review: true }],
      runtime: { pi: checkPi, hostCtx: { cwd }, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" } },
    });
    await scheduler.waitForIdle();

    const run = scheduler.getRun()!;
    const step = run.steps[0]!;
    expect(run.status).toBe("completed");
    expect(workerTurn).toBe(2);
    expect(step.hadExternalSideEffect).toBeUndefined();
    expect(step.actionLedger).toBeUndefined();
    expect(step.receiptPath).toBeTruthy();
    expect(existsSync(resolveLocalUriPath(run.localArtifactsDir, step.receiptPath!)!)).toBe(true);
    expect(reviewPrompt).toContain("Captured deterministic command execution receipts");
    expect(reviewPrompt).toContain("grep -n keepAwake app.ts");
  });

  test("Layer-2 workflowz capability closure unlocks depth=2 & eval tools only on trusted check/action/write nodes and scopes spawns by step mode", async () => {
    const cwd = makeGitOrDirProject();
    const seenSessions: any[] = [];
    const makePi = () => ({
      getAllTools: () => [{ name: "read" }, { name: "bash" }, { name: "eval" }],
      pi: {
        settings: {},
        discoverAgents: async () => ({
          agents: [
            { name: "scout", source: "bundled", tools: ["read", "grep", "glob"] },
            { name: "task", source: "bundled", tools: ["read", "bash", "edit", "write"] },
          ],
        }),
        isReadOnlyAgent: (a: any) => Array.isArray(a?.tools) && a.tools.every((t: string) => ["read", "grep", "glob"].includes(t)),
        createSubagentSettings: (_base: unknown, ov: Record<string, unknown>) => ov,
        createAgentSession: async (opts: any) => {
          seenSessions.push(opts);
          return {
            session: {
              messages: [{ role: "assistant", stopReason: "stop", content: "## Summary\nOK." }],
              getActiveToolNames: () => ["read", "bash", "eval"],
              getAllToolNames: () => ["read", "bash", "eval", "need_decision"],
              setActiveToolsByName: async () => undefined,
              prompt: async () => undefined,
              dispose: async () => undefined,
            },
          };
        },
      },
    });

    const pi = makePi();
    for (const mode of ["check", "action", "write", "read"] as const) {
      const [step] = buildDagSteps([{ id: `m-${mode}`, title: mode, goal: "test", mode }]);
      await executeStepTurn({
        pi, hostCtx: { cwd }, settings: DEFAULT_SETTINGS, isProjectTrusted: true,
        step: step!, workDir: cwd, repoRoot: cwd, upstreamSummaries: [],
      });
    }
    const [untrustedStep] = buildDagSteps([{ id: "u-chk", title: "u", goal: "test", mode: "check" }]);
    await executeStepTurn({
      pi, hostCtx: { cwd }, settings: DEFAULT_SETTINGS, isProjectTrusted: false,
      step: untrustedStep!, workDir: cwd, repoRoot: cwd, upstreamSummaries: [],
    });
    const [reviewLikeStep] = buildDagSteps([{ id: "rev-chk", title: "r", goal: "test", mode: "check" }]);
    await executeStepTurn({
      pi, hostCtx: { cwd }, settings: DEFAULT_SETTINGS, isProjectTrusted: true, noContextFiles: true,
      step: reviewLikeStep!, workDir: cwd, repoRoot: cwd, upstreamSummaries: [],
    });

    const [chkOpts, actOpts, wrtOpts, rdOpts, untrustedOpts, blindRevOpts] = seenSessions;
    expect(chkOpts.settings["task.maxRecursionDepth"]).toBe(2);
    expect(chkOpts.settings["eval.tools.enabled"]).toBe(true);
    expect(chkOpts.settings["task.isolation.enabled"]).toBe(false);
    expect(chkOpts.spawns).toBe("scout");

    expect(actOpts.settings["task.maxRecursionDepth"]).toBe(2);
    expect(actOpts.settings["eval.tools.enabled"]).toBe(true);
    expect(actOpts.spawns).toBe("scout");

    expect(wrtOpts.settings["task.maxRecursionDepth"]).toBe(2);
    expect(wrtOpts.settings["eval.tools.enabled"]).toBe(true);
    expect(wrtOpts.spawns).toBeUndefined();

    expect(rdOpts.settings["task.maxRecursionDepth"]).toBe(2);
    expect(rdOpts.settings["eval.tools.enabled"]).toBeUndefined();
    expect(rdOpts.spawns).toBe("scout");

    expect(untrustedOpts.settings["task.maxRecursionDepth"]).toBeUndefined();
    expect(untrustedOpts.spawns).toBe("");

    expect(blindRevOpts.settings["task.maxRecursionDepth"]).toBeUndefined();
    expect(blindRevOpts.spawns).toBe("");

    const checkPrompt = await buildStepSystemPrompt({
      pi, hostCtx: { cwd }, settings: DEFAULT_SETTINGS, isProjectTrusted: true,
      step: buildDagSteps([{ id: "c", title: "c", goal: "g", mode: "check" }])[0]!,
      workDir: cwd, repoRoot: cwd, upstreamSummaries: [],
    }, null);
    expect(checkPrompt).toContain("workpool");
    expect(checkPrompt).toContain("Stopping & pre-handoff self-check");
    const reviewPrompt = await buildStepSystemPrompt({
      pi, hostCtx: { cwd }, settings: DEFAULT_SETTINGS, isProjectTrusted: true, noContextFiles: true,
      step: buildDagSteps([{ id: "r", title: "r", goal: "g", mode: "check" }])[0]!,
      workDir: cwd, repoRoot: cwd, upstreamSummaries: [],
    }, null);
    expect(reviewPrompt).not.toContain("workpool");
    expect(reviewPrompt).not.toContain("Stopping & pre-handoff self-check");
  });

  test("rejects main-session harness tool names in verify[] and requiredTools[] while guiding native_prompt async task wakeup", () => {
    expect(() => buildDagSteps([
      { id: "a", title: "Audit", goal: "Audit docs", mode: "check", verify: ["project_audit"] },
    ])).toThrow(/invokes main-session OMP tool "project_audit"/);
    expect(() => buildDagSteps([
      { id: "b", title: "Fix", goal: "Fix bug", mode: "write", verify: ["bun test && dag_apply"] },
    ])).toThrow(/invokes main-session OMP tool "dag_apply"/);
    expect(() => buildDagSteps([
      { id: "c", title: "Check", goal: "Check", mode: "check", requiredTools: ["project_audit"] },
    ])).toThrow(/lists main-session OMP tool "project_audit" in requiredTools/);
    expect(() => normalizeCustomPlanSteps(
      [{ id: "w1", title: "W1", goal: "g", mode: "write" }, { id: "w2", title: "W2", goal: "g", mode: "write" }],
      undefined,
      ["project_audit"],
    )).toThrow(/Top-level plan verify command "project_audit" invokes main-session OMP tool "project_audit"/);
    const valid = buildDagSteps([
      { id: "ok", title: "OK", goal: "Fix", mode: "write", verify: ["bun test"], requiredTools: ["bash", "edit"] },
    ]);
    expect(valid[0]!.verify).toEqual(["bun test"]);

    const cwd = makeGitOrDirProject();
    mkdirSync(path.join(cwd, ".omp"), { recursive: true });
    writeFileSync(path.join(cwd, ".omp/plugin-overrides.json"), JSON.stringify({
      settings: { "omp-rails": { mode: "native_prompt" } },
    }));
    const handlers = new Map<string, (...args: any[]) => any>();
    railsExtension({
      on: (ev: string, fn: (...args: any[]) => any) => handlers.set(ev, fn),
      registerTool: () => undefined,
      registerCommand: () => undefined,
      getActiveTools: () => ["read", "task"],
      setActiveTools: async () => undefined,
    });
    const toolResult = handlers.get("tool_result")!;
    const asyncOut = toolResult(
      { toolName: "task", isError: false, details: { async: true }, content: [{ type: "text", text: "Started background job agent://scout-1" }] },
      { cwd, isProjectTrusted: true },
    );
    expect(asyncOut?.content).toHaveLength(2);
    expect(asyncOut.content[1].text).toContain("请勿轮询状态");
    const syncOut = toolResult(
      { toolName: "task", isError: false, content: [{ type: "text", text: "Completed scout summary: 3 files." }] },
      { cwd, isProjectTrusted: true },
    );
    expect(syncOut).toBeUndefined();
  });

  test("reconciles child system prompts by mode, unlocks Layer-2 task/wait with side-effect exemption, enforces worker task closure, and drains async child jobs", async () => {
    const sampleBase = [
      [
        "# Separate checkouts\nMUST use ovnfs new --name x",
        "# Delegation\nFan genuine slices in one `tasks[]` batch.",
        "# 2. Hand-off\n- NEVER run builds, tests, linters, formatters or smoke runs unless your assignment says to; the main agent verifies once all subagents land.",
        "# 3. Cleanup\nDelete throwaway scripts.",
        "When committing, use the eval `commit` namespace (d = await commit.draft()).\n",
        "- NEVER re-audit applied edits or run git to validate them.",
      ].join("\n\n"),
      "<critical>\n- Each response MUST advance the task; completion only stopping condition.\n- Changes complete → yield; verification is main agent's job. NEVER run it yourself unless your assignment explicitly instructs it.\n</critical>",
    ];
    const offOut = reconcileChildSystemPrompt(sampleBase, "off", "write", "STEP_BLOCK", false) as string[];
    expect(offOut[0]).toBe(sampleBase[0]);
    expect(offOut[1]).toBe(sampleBase[1]);
    expect(offOut[2]).toBe("STEP_BLOCK");

    const nativeOut = reconcileChildSystemPrompt(sampleBase, "native_prompt", "write", "STEP_BLOCK", false) as string[];
    expect(nativeOut[0]).toContain("# Delegation");
    expect(nativeOut[0]).toContain("Already inside a dedicated isolated checkout");
    expect(nativeOut[0]).not.toContain("ovnfs new");
    expect(nativeOut[0]).toContain("Leave edits uncommitted");
    expect(nativeOut[0]).not.toContain("NEVER run builds, tests");
    expect(nativeOut[0]).not.toContain("NEVER re-audit applied edits or run git to validate them.");
    expect(nativeOut[2]).toBe("STEP_BLOCK");

    const writeOut = reconcileChildSystemPrompt(sampleBase, "rails", "write", "STEP_BLOCK", false) as string[];
    expect(writeOut[0]).toContain("# Delegation");
    expect(writeOut[0]).toContain("Already inside a dedicated isolated checkout");
    expect(writeOut[0]).not.toContain("ovnfs new");
    expect(writeOut[0]).toContain("Leave edits uncommitted");
    expect(writeOut[0]).toContain("# 2. Verify & Hand-off");
    expect(writeOut[0]).not.toContain("NEVER run builds, tests");
    expect(writeOut[0]).not.toContain("NEVER re-audit applied edits or run git to validate them.");
    expect(writeOut[1]).toContain("run a fast targeted check");

    const checkOut = reconcileChildSystemPrompt(sampleBase, "rails", "check", "STEP_BLOCK", false) as string[];
    expect(checkOut[0]).toContain("Do NOT create commits in this step.");
    expect(checkOut[0]).toContain("without modifying deliverable files");
    expect(checkOut[1]).toContain("Yield cleanly once this step's goal and evidence are complete.");

    const reviewOut = reconcileChildSystemPrompt(sampleBase, "rails", "check", "STEP_BLOCK", true) as string[];
    expect(reviewOut[0]).toContain("# 2. Independent Verification");
    expect(reviewOut[0]).toContain("`yield`");

    const pi = {
      getAllTools: () => [
        { name: "read", sourceInfo: { source: "builtin" } },
        { name: "bash", sourceInfo: { source: "builtin" } },
        { name: "eval", sourceInfo: { source: "builtin" } },
        { name: "task", sourceInfo: { source: "builtin" } },
        { name: "wait", sourceInfo: { source: "builtin" } },
        { name: "write", sourceInfo: { source: "builtin" } },
      ],
      pi: {
        isReadOnlyAgent: (a: any) => Array.isArray(a?.tools) && a.tools.every((t: string) => ["read", "wait"].includes(t)),
        READ_ONLY_TOOL_NAMES: new Set(["read", "wait"]),
      },
    };
    expect(isToolAllowedInMode(pi, "check", "task", false, false)).toBe(false);
    expect(isToolAllowedInMode(pi, "check", "task", false, true)).toBe(true);
    expect(isToolAllowedInMode(pi, "check", "wait", false, true)).toBe(true);
    expect(isToolAllowedInMode(pi, "action", "task", false, true)).toBe(true);
    expect(isToolAllowedInMode(pi, "write", "task", false, true)).toBe(true);
    expect(isToolAllowedInMode(pi, "read", "task", false, true)).toBe(true);
    expect(isToolAllowedInMode(pi, "read", "task", false, false)).toBe(false);
    expect(isToolAllowedInMode(pi, "read", "eval", false, true)).toBe(false);
    expect(isToolAllowedInMode(pi, "write", "task", true, true)).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "action", "task")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "write", "task")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "action", "wait")).toBe(false);

    let applied: string[] = [];
    const sess = {
      getActiveToolNames: () => ["read", "bash", "eval", "task", "wait", "write"],
      getAllToolNames: () => ["read", "bash", "eval", "task", "wait", "write", "need_decision"],
      setActiveToolsByName: async (names: string[]) => { applied = names; },
    };
    await applyChildToolScope(sess, pi, "check", null, true, false, undefined, false, true);
    expect(applied).toContain("task");
    expect(applied).toContain("wait");
    expect(applied).not.toContain("write");
    await applyChildToolScope(sess, pi, "check", null, false, false, undefined, false, false);
    expect(applied).not.toContain("task");
    expect(applied).not.toContain("wait");

    const cwd = makeGitOrDirProject();
    const roAgents = new Set(["scout"]);
    expect(evaluateToolPolicy({
      actor: "worker", pi, ev: { toolName: "task", input: { tasks: [{ agent: "scout", task: "scan" }] } },
      cwd, repoRoot: cwd, trusted: true, mode: "rails", directActive: true, stepMode: "check", readOnlyAgents: roAgents,
    }).action).toBe("allow");
    expect(evaluateToolPolicy({
      actor: "worker", pi, ev: { toolName: "task", input: { tasks: [{ task: "missing agent" }] } },
      cwd, repoRoot: cwd, trusted: true, mode: "rails", directActive: true, stepMode: "check", readOnlyAgents: roAgents,
    }).action).toBe("block");
    expect(evaluateToolPolicy({
      actor: "worker", pi, ev: { toolName: "task", input: { tasks: [{ agent: "task", task: "write" }] } },
      cwd, repoRoot: cwd, trusted: true, mode: "rails", directActive: true, stepMode: "action", readOnlyAgents: roAgents,
    }).action).toBe("block");
    expect(evaluateToolPolicy({
      actor: "worker", pi, ev: { toolName: "task", input: { tasks: [{ agent: "scout", task: "iso", isolated: true }] } },
      cwd, repoRoot: cwd, trusted: true, mode: "rails", directActive: true, stepMode: "write",
    }).action).toBe("block");
    expect(evaluateToolPolicy({
      actor: "worker", pi, ev: { toolName: "task", input: { tasks: [{ agent: "task", task: "slice" }] } },
      cwd, repoRoot: cwd, trusted: true, mode: "rails", directActive: true, stepMode: "write",
    }).action).toBe("allow");

    let idleCalls = 0, running = true, waitCalls = 0, drainCalls = 0;
    await settleChildSession({
      getAgentId: () => "rails-v2-c1",
      waitForIdle: async () => { idleCalls += 1; },
      asyncJobManager: {
        getRunningJobs: () => (running ? [{ id: "j1" }] : []),
        waitForOwnerJobs: async () => { waitCalls += 1; running = false; },
      },
      drainAsyncJobDeliveriesForAcp: async () => { drainCalls += 1; return drainCalls === 1; },
    });
    expect(waitCalls).toBe(1);
    expect(drainCalls).toBe(2);
    expect(idleCalls).toBe(3);

    const checkPrompt = await buildStepSystemPrompt({
      pi, hostCtx: { cwd }, settings: DEFAULT_SETTINGS, isProjectTrusted: true,
      step: buildDagSteps([{ id: "c", title: "c", goal: "g", mode: "check" }])[0]!,
      workDir: cwd, repoRoot: cwd, upstreamSummaries: [],
    }, null);
    expect(checkPrompt).toContain("# Intra-Step Parallelism & Workflowz");
    expect(checkPrompt).toContain("ONE `task` batch");
    expect(checkPrompt).toContain("help://eval/agents");
    expect(checkPrompt).toContain("judgeBatch");

    const revPrompt = await buildStepSystemPrompt({
      pi, hostCtx: { cwd }, settings: DEFAULT_SETTINGS, isProjectTrusted: true, noContextFiles: true,
      grant: { fs: "read", exec: "probe_or_verify", external: "read_only", uris: { local: "read_shared" }, delegate: { maxDepth: 1, allowedAgents: "read_only" } },
      step: buildDagSteps([{ id: "act-review", title: "Audit", goal: "g", mode: "check" }])[0]!,
      workDir: cwd, repoRoot: cwd, upstreamSummaries: [],
    }, { name: "reviewer", output: undefined });
    expect(revPrompt).toContain("# Blind Review Contract");
    expect(revPrompt).toContain("authorized read-only external/MCP/SSH checks");
    expect(revPrompt).toContain('read-only `task(agent="scout")` delegation');
    expect(revPrompt).not.toContain("no file edits or external/MCP tools");
    expect(revPrompt).not.toContain("incremental section yields");

    const replanPrompt = await buildStepSystemPrompt({
      pi, hostCtx: { cwd }, settings: DEFAULT_SETTINGS, isProjectTrusted: true,
      step: buildDagSteps([{ id: "bp", title: "Plan", goal: "g", kind: "replan", mode: "read" }])[0]!,
      workDir: cwd, repoRoot: cwd, upstreamSummaries: [],
    }, { name: "planner", output: { properties: { summary: { type: "string" } } } });
    expect(replanPrompt).toContain("# Dynamic Replanning Contract");
    expect(replanPrompt).not.toContain("Your final assistant reply IS the sole deliverable");
    expect(replanPrompt).not.toContain("# Blocker & anti-spin research");
    expect(replanPrompt).not.toContain("incremental section yields");

    const pureReadPrompt = await buildStepSystemPrompt({
      pi, hostCtx: { cwd }, settings: DEFAULT_SETTINGS, isProjectTrusted: true,
      grant: { fs: "read", exec: "none", external: "none", uris: { local: "read_shared" } },
      step: buildDagSteps([{ id: "r", title: "Read", goal: "g", mode: "read" }])[0]!,
      workDir: cwd, repoRoot: cwd, upstreamSummaries: [],
    }, null);
    expect(pureReadPrompt).not.toContain("Fix clear local syntax");
    expect(pureReadPrompt).not.toContain("run a <5s minimal");

    mkdirSync(path.join(cwd, ".omp"), { recursive: true });
    writeFileSync(path.join(cwd, ".omp/plugin-overrides.json"), JSON.stringify({
      settings: { "omp-rails": { immutablePaths: ["frozen/**"] } },
    }));
    const grandchildHandlers = new Map<string, (...args: any[]) => any>();
    railsExtension({
      ...pi,
      taskDepth: 2,
      on: (ev: string, fn: (...args: any[]) => any) => grandchildHandlers.set(ev, fn),
      registerTool: () => undefined,
      registerCommand: () => undefined,
    });
    const onGrandchildCall = grandchildHandlers.get("tool_call")!;
    const grandchildCtx = { cwd, isProjectTrusted: true, agent: { kind: "sub", id: "rails-v2-w1.SubA", parentId: "rails-v2-w1" } };
    expect(onGrandchildCall({ toolName: "edit", input: { path: "AGENTS.md" } }, grandchildCtx)).toBeUndefined();
    expect(onGrandchildCall({ toolName: "edit", input: { path: "app.ts" } }, grandchildCtx)).toBeUndefined();
    expect(onGrandchildCall({ toolName: "dag_run", input: {} }, grandchildCtx)?.block).toBe(true);
    expect(onGrandchildCall({ toolName: "bash", input: { command: "git push origin main" } }, grandchildCtx)?.block).toBe(true);
    expect(onGrandchildCall({ toolName: "write", input: { path: path.join(cwd, "..", "escape.txt") } }, grandchildCtx)?.block).toBe(true);
    expect(onGrandchildCall({ toolName: "edit", input: { path: "frozen/bench.ts" } }, grandchildCtx)?.block).toBe(true);
  });

  test("isRunHoldingJob and settleChildSession follow host holdsRun/suppressed predicates and guard against zero-progress loops", async () => {
    const suppressedIds = new Set(["sup"]);
    const baseAjm = { isDeliverySuppressed: (id: string) => suppressedIds.has(id) };
    expect(isRunHoldingJob(baseAjm, { id: "nohup", status: "running", holdsRun: false })).toBe(false);
    expect(isRunHoldingJob(baseAjm, { id: "sup", status: "running", holdsRun: true })).toBe(false);
    expect(isRunHoldingJob(baseAjm, { id: "done", status: "completed", holdsRun: true })).toBe(false);
    expect(isRunHoldingJob(baseAjm, { id: "sub", status: "running" })).toBe(true);

    let subDone = false, drainCount = 0;
    const waitCalls: Array<{ ownerId: string; opts?: unknown }> = [];
    await settleChildSession({
      getAgentId: () => "rails-v2-w1",
      waitForIdle: async () => undefined,
      asyncJobManager: {
        isDeliverySuppressed: (id: string) => suppressedIds.has(id),
        getRunningJobs: () => [
          { id: "nohup-web", status: "running", holdsRun: false, generation: 1 },
          ...(subDone ? [] : [{ id: "sub-1", status: "running", generation: 1 }]),
        ],
        waitForOwnerJobs: async (ownerId: string, opts?: unknown) => {
          waitCalls.push({ ownerId, opts });
          subDone = true;
        },
      },
      drainAsyncJobDeliveriesForAcp: async () => { drainCount += 1; return drainCount === 1; },
    });
    expect(waitCalls).toEqual([{ ownerId: "rails-v2-w1", opts: { excludeSuppressed: true } }]);
    expect(drainCount).toBe(2);

    let stuckWaitCalls = 0;
    await settleChildSession({
      getAgentId: () => "rails-v2-stuck",
      waitForIdle: async () => undefined,
      asyncJobManager: {
        getRunningJobs: () => [{ id: "j-stuck", status: "running", generation: 3 }],
        waitForOwnerJobs: async () => { stuckWaitCalls += 1; },
      },
    });
    expect(stuckWaitCalls).toBe(1);
  });

  test("reapChildExecutionTree reaps jobs with finite deadlineAt across descendants and cascade-disposes AgentRegistry on slot disposal", async () => {
    const events: string[] = [];
    const reapCalls: Array<{ id: string; deadlineAt: number }> = [];
    const unregistered: string[] = [];
    let completionWaited = false;
    const entries = [
      { id: "rails-v2-w1.SubA", parentId: "rails-v2-w1", session: { dispose: async () => { events.push("dispose:SubA"); } } },
      { id: "custom-leaf", parentId: "rails-v2-w1.SubA", session: { dispose: async () => { events.push("dispose:leaf"); } } },
      { id: "rails-v2-w2.Peer", parentId: "rails-v2-w2", session: { dispose: async () => { events.push("dispose:Peer"); } } },
    ];
    const reg = {
      list: () => entries,
      unregister: (id: string) => { unregistered.push(id); },
    };
    const ajm = {
      cancelAndReapOwnerJobs: async (id: string, deadlineAt: number) => {
        reapCalls.push({ id, deadlineAt });
        if (id === "custom-leaf") {
          return {
            settled: false,
            completion: (async () => { await Bun.sleep(15); completionWaited = true; })(),
          };
        }
        return { settled: true };
      },
    };
    expect(collectDescendantAgentEntries(reg, "rails-v2-w1").map((e) => e.id)).toEqual(["rails-v2-w1.SubA", "custom-leaf"]);
    const before = Date.now();
    await reapChildExecutionTree({ getAgentId: () => "rails-v2-w1", agentRegistry: reg, asyncJobManager: ajm }, undefined, true);
    expect(reapCalls.map((c) => c.id).sort()).toEqual(["custom-leaf", "rails-v2-w1", "rails-v2-w1.SubA"]);
    for (const c of reapCalls) {
      expect(Number.isFinite(c.deadlineAt)).toBe(true);
      expect(c.deadlineAt).toBeGreaterThan(before);
    }
    expect(completionWaited).toBe(true);
    expect(events).toEqual(["dispose:leaf", "dispose:SubA"]);
    expect(unregistered).toEqual(["custom-leaf", "rails-v2-w1.SubA"]);

    const cwd = makeGitOrDirProject();
    const warmReaps: Array<{ id: string; deadlineAt: number }> = [];
    const warmUnreg: string[] = [];
    let descDisposed = 0;
    const warmEntries = [{ id: "rails-v2-warm.Sub1", parentId: "rails-v2-warm", session: { dispose: async () => { descDisposed += 1; } } }];
    const warmReg = { list: () => warmEntries, unregister: (id: string) => { warmUnreg.push(id); } };
    const warmAjm = {
      getRunningJobs: () => [],
      cancelAndReapOwnerJobs: async (id: string, deadlineAt: number) => { warmReaps.push({ id, deadlineAt }); return { settled: true }; },
    };
    const warmPi = {
      getAllTools: () => [],
      pi: {
        AgentRegistry: { global: () => warmReg },
        createAgentSession: async () => ({
          session: {
            getAgentId: () => "rails-v2-warm",
            agentRegistry: warmReg,
            asyncJobManager: warmAjm,
            messages: [{ role: "assistant", stopReason: "stop", content: "## Summary\nOK", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }],
            prompt: async () => undefined,
            dispose: async () => undefined,
          },
        }),
      },
    };
    const slot: StepSessionSlot = {};
    const [step] = buildDagSteps([{ id: "warm", title: "Warm", goal: "test", mode: "read" }]);
    const res = await executeStepTurn({
      pi: warmPi, hostCtx: { cwd }, settings: DEFAULT_SETTINGS, isProjectTrusted: true,
      step: step!, workDir: cwd, repoRoot: cwd, upstreamSummaries: [],
    }, slot);
    expect(res.outcome).toBe("done");
    expect(slot.handle).toBeDefined();
    expect(warmReaps.map((c) => c.id)).toEqual(["rails-v2-warm", "rails-v2-warm.Sub1"]);
    expect(descDisposed).toBe(0);
    expect(warmUnreg).toEqual([]);
    await disposeSessionSlot(slot);
    expect(descDisposed).toBe(1);
    expect(warmUnreg).toEqual(["rails-v2-warm.Sub1"]);
  });

  test("runFastVerifyChecks reaps fd-inheriting background child processes without waiting for timeoutSec", async () => {
    const cwd = makeGitOrDirProject();
    const pidFile = path.join(cwd, "bg.pid");
    let bgPid = 0;
    try {
      const t0 = Date.now();
      const res = await runFastVerifyChecks({
        cwd, isProjectTrusted: true, changedFiles: ["app.ts"],
        extraCommands: [`(sleep 30 & echo $! > "${pidFile}") && echo verify-ok`],
      });
      const elapsed = Date.now() - t0;
      bgPid = existsSync(pidFile) ? Number((await Bun.file(pidFile).text()).trim()) : 0;
      expect(res.ok).toBe(true);
      expect(elapsed).toBeLessThan(2_000);
      expect(res.ran[0]?.outputTail).toContain("verify-ok");
      expect(bgPid).toBeGreaterThan(0);
      let alive = true;
      for (let i = 0; i < 40; i += 1) {
        try { process.kill(bgPid, 0); await Bun.sleep(20); }
        catch (err: any) { if (err?.code === "ESRCH") { alive = false; break; } }
      }
      expect(alive).toBe(false);
    } finally {
      if (bgPid > 0) { try { process.kill(bgPid, "SIGKILL"); } catch (err) { void err; } }
    }
  });

  test("mid-run linear extend spawns a dedicated Agent Hub lane with working onMessage steer and kill recovery", async () => {
    const cwd = makeGitOrDirProject();
    const hubs = new Map<string, { onMessage?: (m: any) => Promise<void>; ctrl: AbortController; kill: () => void }>();
    const steeredNotes: string[] = [];
    let releaseS1!: () => void;
    const s1Gate = new Promise<void>((r) => { releaseS1 = r; });
    let s2Started!: () => void;
    const s2Gate = new Promise<void>((r) => { s2Started = r; });

    const scheduler = new DagScheduler();
    const runtime = {
      settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
      isProjectTrusted: true,
      launcher: {
        launch: async (opts: any, work: any) => {
          const ctrl = new AbortController();
          const id = `hub-${opts.label}`;
          let resolveDone!: () => void;
          const done = new Promise<void>((r) => { resolveDone = r; });
          hubs.set(opts.label, {
            onMessage: opts.onMessage, ctrl,
            kill: () => { ctrl.abort(); resolveDone(); },
          });
          void work({ agentHubId: id, signal: ctrl.signal, setActivity: () => undefined, appendMessage: () => undefined })
            .finally(resolveDone);
          return { id, done, cancel: () => { ctrl.abort(); resolveDone(); } };
        },
      },
      executeTurn: async (req: any) => {
        if (req.step.id === "s1") {
          await s1Gate;
          return { outcome: "done" as const, assistantText: "## Summary\ns1 ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        }
        req.onRegisterSteer?.((text: string) => { steeredNotes.push(`${req.step.id}:${text}`); });
        s2Started();
        await new Promise<void>((resolve) => req.signal?.addEventListener("abort", () => resolve(), { once: true }));
        return { outcome: "aborted" as const, assistantText: "", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
      },
    };

    const run = scheduler.startRun({
      cwd, goal: "Linear plan extended mid-flight",
      steps: [{ id: "s1", title: "Step 1", goal: "Inspect", mode: "read", review: false }],
      runtime,
    });
    await Bun.sleep(30);
    expect(hubs.has(run.runId)).toBe(true);

    scheduler.extendRun([{ id: "s2", title: "Step 2", goal: "Follow-up", mode: "read", dependsOn: ["s1"], review: false }], runtime);
    releaseS1();
    await s2Gate;

    const s2Hub = hubs.get("s2");
    expect(s2Hub).toBeDefined();
    expect(scheduler.getRun()!.steps[1]!.agentHubId).toBe("hub-s2");

    await s2Hub!.onMessage?.({ from: "user", text: "focus on auth edge case", operator: true });
    expect(steeredNotes.some((n) => n.startsWith("s2:") && n.includes("focus on auth edge case"))).toBe(true);

    s2Hub!.kill();
    await scheduler.waitForIdle();
    const settled = scheduler.getRun()!;
    expect(settled.steps[0]!.status).toBe("passed");
    expect(settled.steps[1]!.status).toBe("cancelled");
    expect(settled.status).toBe("cancelled");
  });

  test("Option A balanced review scope, reviewer thinking cap, and 1-step maxConcurrency=1 unlock work end-to-end", async () => {
    const cwd = makeGitOrDirProject();
    const { shouldTriggerBlindReview } = await import("../../src/runner/blind-review.ts");
    const { resolveChildModelAndThinking } = await import("../../src/runner/step-prompt.ts");
    const { parseDagRunOptions, resolveDagLaunchPlan } = await import("../../src/host/tool-apply.ts");

    const [rStep, cStep, aRetry, aOneShot, wStep] = buildDagSteps([
      { id: "r", title: "R", goal: "R", mode: "read" },
      { id: "c", title: "C", goal: "C", mode: "check" },
      { id: "ar", title: "AR", goal: "AR", mode: "action", retryable: true },
      { id: "ao", title: "AO", goal: "AO", mode: "action", retryable: false },
      { id: "w", title: "W", goal: "W", mode: "write" },
    ]);
    const bal = { ...DEFAULT_SETTINGS, rigor: "balanced" as const };
    expect(shouldTriggerBlindReview({ settings: bal, step: rStep!, changedFiles: [], isTerminalStep: true })).toBe(false);
    expect(shouldTriggerBlindReview({ settings: bal, step: cStep!, changedFiles: [], isTerminalStep: true })).toBe(false);
    expect(shouldTriggerBlindReview({ settings: bal, step: aRetry!, changedFiles: [], isTerminalStep: true })).toBe(false);
    expect(shouldTriggerBlindReview({ settings: bal, step: aOneShot!, changedFiles: [], isTerminalStep: true })).toBe(true);
    expect(shouldTriggerBlindReview({ settings: bal, step: { ...wStep!, review: false }, changedFiles: ["a.ts"], isTerminalStep: false })).toBe(true);

    const norm = buildDagSteps(normalizeCustomPlanSteps([
      { id: "p1", title: "P1", goal: "Write a", mode: "write" },
      { id: "p2", title: "P2", goal: "Write b", mode: "write" },
      { id: "sum", title: "Sum", goal: "Summarize", mode: "read", dependsOn: ["p1", "p2"] },
    ]));
    expect(shouldTriggerBlindReview({ settings: bal, step: norm[2]!, changedFiles: [], isTerminalStep: true })).toBe(false);

    const baseInput: any = {
      pi: { getThinkingLevel: () => "xhigh", pi: { settings: {} } },
      hostCtx: { model: { provider: "openrouter", id: "minimax/minimax-m4" } },
      settings: DEFAULT_SETTINGS, step: rStep!, workDir: cwd, repoRoot: cwd, isProjectTrusted: true, upstreamSummaries: [],
    };
    expect(resolveChildModelAndThinking(baseInput, null).thinkingLevel).toBe("xhigh");
    expect(resolveChildModelAndThinking({ ...baseInput, noContextFiles: true }, null).thinkingLevel).toBe("medium");

    const deps: any = {
      pi: { pi: { settings: {} } }, getScheduler: () => new DagScheduler(),
      resolveRepoRoot: () => cwd, resolveTrust: () => true, loadSettings: () => DEFAULT_SETTINGS,
    };
    const singlePlan = resolveDagLaunchPlan(deps, parseDagRunOptions({ goal: "Single probe", maxConcurrency: 1 }, cwd), cwd, DEFAULT_SETTINGS, { cwd });
    expect(singlePlan.opt.maxConcurrency).toBeUndefined();
    const multiPlan = resolveDagLaunchPlan(deps, parseDagRunOptions({
      goal: "Heavy build", maxConcurrency: 1,
      steps: [{ id: "a", title: "A", goal: "A", mode: "read" }, { id: "b", title: "B", goal: "B", mode: "read" }],
    }, cwd), cwd, DEFAULT_SETTINGS, { cwd });
    expect(multiPlan.opt.maxConcurrency).toBe(1);
  });
});

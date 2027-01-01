import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { BLIND_REVIEW_OUTPUT_SCHEMA, assembleBlindReviewVerdict, runBlindReview } from "../../src/runner/blind-review.ts";
import { DagScheduler } from "../../src/runner/dag-scheduler.ts";
import { createSharedChildSessionManager } from "../../src/runner/step-executor.ts";

describe("blind review structured YieldTool verdicts", () => {
  test("assembles pass, revise, and fail verdicts with structured findings and trimmed unverified notes", () => {
    expect(BLIND_REVIEW_OUTPUT_SCHEMA.properties.verdict.enum).toEqual(["pass", "revise", "fail"]);
    expect(assembleBlindReviewVerdict({ verdict: "pass", summary: "  13 pass / 0 fail verified.  " })).toEqual({
      passed: true,
      verdict: "13 pass / 0 fail verified.",
      issues: [],
    });
    expect(assembleBlindReviewVerdict({
      verdict: "pass",
      summary: "Verified",
      unverified: ["  Visual layout requires human check  ", "", "   ", 42],
    })).toEqual({
      passed: true,
      verdict: "Verified",
      issues: [],
      unverified: ["Visual layout requires human check"],
    });
    expect(assembleBlindReviewVerdict({
      verdict: "revise",
      summary: "Scope wording too broad",
      findings: [{ title: "README.md:12", detail: "Qualify sparse checkout" }, { title: "Missing line ref" }],
    })).toEqual({
      passed: false,
      revise: true,
      verdict: "REVISE: Scope wording too broad",
      issues: ["README.md:12: Qualify sparse checkout", "Missing line ref"],
    });
    expect(assembleBlindReviewVerdict({
      verdict: "fail",
      summary: "Contradicts source",
      findings: [{ title: "Core bug", detail: "Expected 31, got 29" }],
    })).toEqual({
      passed: false,
      verdict: "FAIL: Contradicts source",
      issues: ["Core bug: Expected 31, got 29"],
    });
  });

  test("rejects missing, unknown, or malformed payloads as null", () => {
    for (const bad of [null, undefined, "VERDICT: PASS", [], {}, { verdict: "maybe", summary: "x" }, { verdict: "PASS", summary: "x" }]) {
      expect(assembleBlindReviewVerdict(bad)).toBeNull();
    }
  });

  test("runBlindReview accepts structured yield toolResult and rejects prose-only output without yield", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "rails-yield-review-"));
    try {
      const makePi = (yieldData?: Record<string, unknown>) => ({
        getAllTools: () => [],
        pi: {
          createAgentSession: async () => {
            const messages: any[] = [];
            return {
              session: {
                messages,
                getActiveToolNames: () => ["read", "yield"],
                getAllToolNames: () => ["read", "yield"],
                setActiveToolsByName: async () => undefined,
                prompt: async () => {
                  if (yieldData) {
                    messages.push({ role: "toolResult", toolName: "yield", details: { status: "success", data: yieldData } });
                  }
                  messages.push({ role: "assistant", stopReason: "stop", content: "VERDICT: PASS\nProse without yield.", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } });
                },
                dispose: async () => undefined,
              },
            };
          },
        },
      });
      const step = { id: "s1", title: "S1", goal: "Check", mode: "read" as const, dependsOn: [], join: "all" as const, status: "running" as const, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 };
      const passRes = await runBlindReview({
        pi: makePi({ verdict: "pass", summary: "All verified via yield." }),
        hostCtx: { cwd }, isProjectTrusted: true, settings: DEFAULT_SETTINGS,
        step, workDir: cwd, repoRoot: cwd, verifyRuns: [], diffStat: "", diffPatch: "",
      });
      expect(passRes.result).toEqual({ passed: true, verdict: "All verified via yield.", issues: [] });

      const missingYield = await runBlindReview({
        pi: makePi(undefined),
        hostCtx: { cwd }, isProjectTrusted: true, settings: DEFAULT_SETTINGS,
        step, workDir: cwd, repoRoot: cwd, verifyRuns: [], diffStat: "", diffPatch: "",
      });
      expect(missingYield.result.passed).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("an unverified note is preserved and disclosed on automatic write-back", () => {
  const scenarios = [
    { note: "Integration tests were not run.", hasUnverified: true },
    { note: "The reference should not override the requirement. Integration tests were not run.", hasUnverified: true },
    { note: "Visual layout requires human confirmation.", hasUnverified: true },
    { note: undefined, hasUnverified: false },
  ];
  for (const { note, hasUnverified } of scenarios) {
    test(note ?? "no unverified notes", async () => {
      const root = mkdtempSync(join(tmpdir(), "rails-review-"));
      const previousCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      try {
        const cwd = join(root, "project");
        mkdirSync(cwd);
        process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
        writeFileSync(join(cwd, "demo.txt"), "original");
        const scheduler = new DagScheduler();
        const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
        scheduler.startRun({
          cwd, goal: "update demo", applyMode: "auto",
          steps: [{ id: "edit", title: "Edit", goal: "update demo", mode: "write", review: true }],
          runtime: {
            settings: DEFAULT_SETTINGS, isProjectTrusted: true, canAutoApply: () => true,
            async executeTurn({ workDir }) {
              writeFileSync(join(workDir, "demo.txt"), "candidate");
              return { outcome: "done", assistantText: "ready", usage };
            },
            async reviewStep() {
              return {
                result: assembleBlindReviewVerdict({ verdict: "pass", summary: "PASS", ...(note ? { unverified: [note] } : {}) })!,
                usage,
              };
            },
          },
        });
        await scheduler.waitForIdle();
        const run = scheduler.getRun()!;
        expect(run.status).toBe("applied");
        expect(run.autoApplied).toBe(true);
        expect(readFileSync(join(cwd, "demo.txt"), "utf8")).toBe("candidate");
        if (hasUnverified) {
          expect(run.steps[0]!.reviewResult?.unverified).toEqual([note!]);
          expect(run.summary).toContain("待目检项");
          expect(run.summary).toContain(note!);
        } else {
          expect(run.steps[0]!.reviewResult?.unverified ?? []).toEqual([]);
          expect(run.summary).not.toContain("含待目检项");
        }
        expect(scheduler.undoLastApply(cwd).ok).toBe(true);
        expect(readFileSync(join(cwd, "demo.txt"), "utf8")).toBe("original");
      } finally {
        if (previousCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
        else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = previousCache;
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

for (const integrated of [false, true]) {
  test(`review service errors checkpoint-pause instead of destroying completed work or becoming negative verdicts (integrated=${integrated})`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "review-outage-"));
    const scheduler = new DagScheduler();
    const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0.01 };
    let workerCalls = 0, failReview = true;
    const runtime = {
      settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const }, isProjectTrusted: true, canAutoApply: () => true,
      async executeTurn({ workDir, step }: any) {
        workerCalls += 1;
        if (integrated) writeFileSync(join(workDir, step.id), "candidate");
        return { outcome: "done" as const, assistantText: "ready", usage };
      },
      async reviewStep() {
        if (failReview) return { infraError: true, result: { passed: false, verdict: "独立复核未完成", issues: ["HTTP 503"] }, usage };
        return { result: assembleBlindReviewVerdict({ verdict: "pass", summary: "PASS" })!, usage };
      },
    };
    try {
      scheduler.startRun({
        cwd, goal: "Assess result", applyMode: "auto",
        steps: (integrated ? ["first", "second"] : ["only"]).map(id => ({
          id, title: id, goal: id, mode: integrated ? "write" as const : "read" as const,
          ...(integrated ? {} : { review: true }),
        })),
        runtime,
      });
      await scheduler.waitForIdle();
      const run = scheduler.getRun()!;
      expect(run.status).toBe("paused");
      expect(run.summary).toContain("503");
      expect(run.summary).toContain("未完成");
      expect(run.summary).not.toContain("发现问题");
      expect(run.integratedReview).toBeUndefined();
      expect(run.steps.some(step => step.reviewResult)).toBeFalse();
      expect(run.spentUsd).toBeCloseTo(integrated ? 0.03 : 0.02);
      const workersBeforeResume = workerCalls;
      failReview = false;
      await scheduler.resumeRun(runtime);
      await scheduler.waitForIdle();
      expect(workerCalls).toBe(workersBeforeResume);
      expect(scheduler.getRun()!.status).toBe(integrated ? "applied" : "completed");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

describe("blind review idle watchdog and cold retry", () => {
  test("aborts hung attempt 1 on idle timeout and succeeds via cold retry on attempt 2, or returns infraError when both hang", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "rails-review-idle-"));
    try {
      const makeHangingPi = (hangCount: number) => {
        let calls = 0;
        return {
          getAllTools: () => [],
          pi: {
            createAgentSession: async () => {
              calls += 1;
              const attempt = calls;
              const messages: any[] = [];
              let abortFn: (() => void) | undefined;
              return {
                session: {
                  messages,
                  getActiveToolNames: () => ["read", "yield"],
                  getAllToolNames: () => ["read", "yield"],
                  setActiveToolsByName: async () => undefined,
                  abort: () => { abortFn?.(); },
                  prompt: async () => {
                    if (attempt <= hangCount) {
                      await new Promise<void>((resolve) => { abortFn = resolve; });
                      messages.push({ role: "assistant", stopReason: "aborted", content: "", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } });
                      return;
                    }
                    messages.push({ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "Recovered on retry." } } });
                    messages.push({ role: "assistant", stopReason: "stop", content: "OK.", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } });
                  },
                  dispose: async () => undefined,
                },
              };
            },
          },
        };
      };
      const step = { id: "s1", title: "S1", goal: "Check", mode: "read" as const, dependsOn: [], join: "all" as const, status: "running" as const, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 };

      const recovered = await runBlindReview({
        pi: makeHangingPi(1), hostCtx: { cwd }, isProjectTrusted: true, settings: DEFAULT_SETTINGS,
        step, workDir: cwd, repoRoot: cwd, verifyRuns: [], diffStat: "", diffPatch: "", idleTimeoutMs: 40,
      });
      expect(recovered.result.passed).toBe(true);
      expect(recovered.attemptsUsed).toBe(2);
      expect(recovered.result.verdict).toBe("Recovered on retry.");

      const bothHung = await runBlindReview({
        pi: makeHangingPi(2), hostCtx: { cwd }, isProjectTrusted: true, settings: DEFAULT_SETTINGS,
        step, workDir: cwd, repoRoot: cwd, verifyRuns: [], diffStat: "", diffPatch: "", idleTimeoutMs: 40,
      });
      expect(bothHung.infraError).toBe(true);
      expect(bothHung.attemptsUsed).toBe(2);
      expect(bothHung.result.issues[0]).toContain("无响应已中止");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("createSharedChildSessionManager keeps continuesSession aligned with overridden getSessionId", () => {
  test("continuesSession accepts both overridden parent sessionId and original child UUID (OMP 19.9.1+)", () => {
    const makeMockPi = () => ({
      pi: {
        SessionManager: {
          inMemory: () => {
            const mgr: any = {
              adoptArtifactManager: () => undefined,
              getSessionId: () => "child-uuid",
              continuesSession: (id: string) => id === "child-uuid",
            };
            return mgr;
          },
        },
      },
    });
    const m1 = createSharedChildSessionManager(makeMockPi(), {}, "/tmp/wt", "/tmp/omp-local/parent-uuid");
    expect(m1.getSessionId()).toBe("parent-uuid");
    expect(m1.continuesSession("parent-uuid")).toBe(true);
    expect(m1.continuesSession("child-uuid")).toBe(true);
    expect(m1.continuesSession("other-uuid")).toBe(false);

    const hostCtx = {
      sessionManager: {
        getArtifactManager: () => ({ dir: "/tmp/shared" }),
        getArtifactsDir: () => null,
        getSessionId: () => "parent-uuid",
      },
    };
    const m2 = createSharedChildSessionManager(makeMockPi(), hostCtx, "/tmp/wt");
    expect(m2.getSessionId()).toBe("parent-uuid");
    expect(m2.continuesSession("parent-uuid")).toBe(true);
    expect(m2.continuesSession("child-uuid")).toBe(true);
    expect(m2.continuesSession("other-uuid")).toBe(false);
  });
});

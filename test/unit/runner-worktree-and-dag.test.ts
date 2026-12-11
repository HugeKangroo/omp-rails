import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS, isHostReadOnlyTool } from "../../src/core/settings.ts";
import { buildBlindReviewGoal, parseBlindReviewVerdict, shouldTriggerBlindReview } from "../../src/runner/blind-review.ts";
import { DagScheduler, loadActiveRun, runStateFilePath } from "../../src/runner/dag-scheduler.ts";
import { formatFastVerifyFailure, runFastVerifyChecks } from "../../src/runner/fast-verify.ts";
import { appendStepSystemPrompt, applyChildToolScope, buildIsolatedChildSettings, buildStepUserPrompt, classifyTurnOutcome, executeStepTurn, pickModelSpec, resolveNativeAgentSpec } from "../../src/runner/step-executor.ts";

function initTempGitRepo(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@local",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@local",
  };
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, env });
  writeFileSync(path.join(dir, "README.md"), "# Demo\n");
  writeFileSync(path.join(dir, "shared.txt"), "line1\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, env });
  return dir;
}

describe("runner/dag-scheduler & real git worktrees", () => {
  test("runs parallel DAG write branches in isolated worktrees, merges cleanly, highlights AGENTS.md, and applies", async () => {
    const repo = initTempGitRepo("rails-v2-par-");
    try {
      const scheduler = new DagScheduler();
      const reviewedSteps: string[] = [];
      scheduler.startRun({
        cwd: repo,
        goal: "Parallel module edits",
        steps: [
          { id: "mod-a", title: "Module A", goal: "Create a.ts", mode: "write", review: false },
          { id: "mod-b", title: "Module B", goal: "Create b.ts and AGENTS.md", mode: "write", review: false },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            expect(path.resolve(workDir)).not.toBe(path.resolve(repo));
            if (step.id === "mod-a") writeFileSync(path.join(workDir, "a.ts"), "export const a = 1;\n");
            else {
              writeFileSync(path.join(workDir, "b.ts"), "export const b = 2;\n");
              writeFileSync(path.join(workDir, "AGENTS.md"), "# Rules\n");
            }
            return { outcome: "done", assistantText: `Done ${step.id}`, usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 } };
          },
          reviewStep: async ({ step }) => {
            reviewedSteps.push(step.id);
            return { result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage: { inputTokens: 4, outputTokens: 2, costUsd: 0 } };
          },
        },
      });
      await scheduler.waitForIdle();
      expect(reviewedSteps).toEqual(["mod-b"]);

      const run = scheduler.getRun()!;
      expect(run.status).toBe("ready_to_apply");
      expect(existsSync(path.join(repo, "a.ts"))).toBe(false); // Main workspace untouched before apply!
      expect(loadActiveRun(repo)?.runId).toBe(run.runId);

      const preview = scheduler.previewApply();
      expect(preview.preview?.changedFiles).toEqual(["AGENTS.md", "a.ts", "b.ts"]);
      expect(preview.governance.sensitiveFiles).toEqual(["AGENTS.md"]);

      const applied = scheduler.applyChanges();
      expect(applied.ok).toBe(true);
      expect(readFileSync(path.join(repo, "a.ts"), "utf8")).toContain("a = 1");
      expect(readFileSync(path.join(repo, "b.ts"), "utf8")).toContain("b = 2");
      expect(existsSync(path.join(repo, ".omp-rails", "worktrees", run.runId))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("detects real git merge conflict between parallel branches instead of silently overwriting", async () => {
    const repo = initTempGitRepo("rails-v2-conflict-");
    try {
      const scheduler = new DagScheduler();
      scheduler.startRun({
        cwd: repo,
        goal: "Conflicting edits",
        steps: [
          { id: "left", title: "Left", goal: "Edit shared.txt", mode: "write", review: false },
          { id: "right", title: "Right", goal: "Edit shared.txt", mode: "write", review: false },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            writeFileSync(path.join(workDir, "shared.txt"), `${step.id} change\n`);
            return { outcome: "done", assistantText: step.id, usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.005 } };
          },
        },
      });
      await scheduler.waitForIdle();
      const run = scheduler.getRun()!;
      expect(run.status).toBe("failed");
      expect(run.error).toContain("shared.txt");
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("line1\n");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("runs fastVerify repair loop + blind review and supports need_decision -> answer in preserved worktree", async () => {
    const repo = initTempGitRepo("rails-v2-repair-");
    try {
      const scheduler = new DagScheduler();
      let calls = 0;
      let reviewCalls = 0;
      const runtime = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
        executeTurn: async ({ step, workDir, repairFeedback }: any) => {
          calls += 1;
          if (calls === 1) {
            writeFileSync(path.join(workDir, "draft.txt"), "step1\n");
            return {
              outcome: "needs_decision" as const,
              assistantText: "Need choice",
              decision: { question: "Use JSON or YAML?", options: ["JSON", "YAML"], askedAt: Date.now() },
              usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 },
            };
          }
          expect(readFileSync(path.join(workDir, "draft.txt"), "utf8")).toBe("step1\n"); // Worktree preserved!
          expect(step.answer).toBe("Use JSON");
          if (!repairFeedback) {
            writeFileSync(path.join(workDir, "check.txt"), "bad\n");
          } else {
            writeFileSync(path.join(workDir, "check.txt"), "ok\n");
          }
          return { outcome: "done" as const, assistantText: "Updated", usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 } };
        },
        reviewStep: async () => {
          reviewCalls += 1;
          return { result: parseBlindReviewVerdict("VERDICT: PASS\nLooks solid."), usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.005 } };
        },
      };

      scheduler.startRun({
        cwd: repo,
        goal: "Write validated file",
        steps: [
          {
            id: "impl",
            title: "Impl",
            goal: "Create check.txt",
            mode: "write",
            verify: ["grep -q '^ok$' check.txt"],
            review: true,
          },
        ],
        runtime,
      });
      await scheduler.waitForIdle();
      expect(scheduler.getRun()!.status).toBe("waiting_decision");
      expect(scheduler.getRun()!.steps[0]!.decision?.question).toBe("Use JSON or YAML?");

      await scheduler.answerDecision("impl", "Use JSON", runtime);
      await scheduler.waitForIdle();
      expect(scheduler.getRun()!.status).toBe("ready_to_apply");
      expect(calls).toBe(3); // 1 decision + 1 fail verify + 1 repair pass
      expect(reviewCalls).toBe(1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("supports append-only extend and Swarm join='first_pass' cancelling slower sibling", async () => {
    const repo = initTempGitRepo("rails-v2-swarm-");
    try {
      const scheduler = new DagScheduler();
      let slowAborted = false;
      const runtime = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir, signal }: any) => {
          if (step.id === "fast") {
            writeFileSync(path.join(workDir, "winner.txt"), "fast\n");
            return { outcome: "done" as const, assistantText: "Fast done", usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.01 } };
          }
          if (step.id === "slow") {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 2_000);
              signal?.addEventListener("abort", () => {
                slowAborted = true;
                clearTimeout(t);
                resolve();
              }, { once: true });
            });
            return { outcome: (signal?.aborted ? "aborted" : "done") as "aborted" | "done", assistantText: "", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          }
          return { outcome: "done" as const, assistantText: `Finished ${step.id}`, usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.01 } };
        },
      };

      scheduler.startRun({
        cwd: repo,
        goal: "Swarm race",
        steps: [
          { id: "fast", title: "Fast", goal: "Fast path", mode: "write", review: false },
          { id: "slow", title: "Slow", goal: "Slow path", mode: "write", review: false },
          { id: "pick", title: "Pick", goal: "Accept winner", mode: "read", dependsOn: ["fast", "slow"], join: "first_pass" },
        ],
        runtime,
      });
      await scheduler.waitForIdle();
      expect(slowAborted).toBe(true);
      expect(scheduler.getRun()!.steps.find((s) => s.id === "slow")?.status).toBe("skipped");
      expect(scheduler.getRun()!.status).toBe("ready_to_apply");

      // Append-only extend after settle:
      scheduler.extendRun([{ id: "followup", title: "Follow-up", goal: "Read winner", mode: "read", dependsOn: ["pick"] }], runtime);
      await scheduler.waitForIdle();
      expect(scheduler.getRun()!.steps.length).toBe(4);
      expect(scheduler.getRun()!.steps[3]!.status).toBe("passed");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("supports soft pause -> cold reload resume, and apply -> one-click undo", async () => {
    const repo = initTempGitRepo("rails-v2-pause-undo-");
    try {
      const s1 = new DagScheduler();
      let step1Started!: () => void;
      const startedP = new Promise<void>((r) => { step1Started = r; });

      const runtime = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir, signal }: any) => {
          if (step.attempt === 1 && step.id === "w1") {
            writeFileSync(path.join(workDir, "shared.txt"), "partial-work\n");
            step1Started();
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 2_000);
              signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
            });
            return { outcome: "aborted" as const, assistantText: "", usage: { inputTokens: 2, outputTokens: 1, costUsd: 0 } };
          }
          expect(readFileSync(path.join(workDir, "shared.txt"), "utf8")).toBe("partial-work\n");
          writeFileSync(path.join(workDir, "shared.txt"), "final-updated\n");
          writeFileSync(path.join(workDir, "brand_new.txt"), "hello\n");
          return { outcome: "done" as const, assistantText: "Finished after resume", usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.01 } };
        },
      };

      s1.startRun({
        cwd: repo,
        goal: "Pause and undo demo",
        steps: [{ id: "w1", title: "Write", goal: "Edit shared & add new", mode: "write", review: false }],
        runtime,
      });
      await startedP;
      s1.pauseRun();
      await s1.waitForIdle();
      expect(s1.getRun()!.status).toBe("paused");

      // Simulate terminal restart with a brand-new DagScheduler instance hydrating from disk!
      const s2 = new DagScheduler();
      expect(s2.hydrate(repo)?.status).toBe("paused");
      await s2.resumeRun(runtime);
      await s2.waitForIdle();
      expect(s2.getRun()!.status).toBe("ready_to_apply");

      const applied = s2.applyChanges();
      expect(applied.ok).toBe(true);
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("final-updated\n");
      expect(existsSync(path.join(repo, "brand_new.txt"))).toBe(true);

      // One-click undo restores modified file and removes newly added file!
      const undone = s2.undoLastApply(repo);
      expect(undone.ok).toBe(true);
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("line1\n");
      expect(existsSync(path.join(repo, "brand_new.txt"))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("detects changed files, runs fastVerify repair loop & blind review in non-Git folders", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-nongit-"));
    try {
      writeFileSync(path.join(dir, "notes.md"), "initial\n");
      const scheduler = new DagScheduler();
      let reviewSeenDiff = "";
      scheduler.startRun({
        cwd: dir,
        goal: "Update non-git notes",
        steps: [{
          id: "edit-doc",
          title: "Edit notes",
          goal: "Write validated notes.md",
          mode: "write",
          verify: ["grep -q '^verified$' notes.md"],
          review: true,
        }],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
          executeTurn: async ({ workDir, repairFeedback }) => {
            writeFileSync(path.join(workDir, "notes.md"), repairFeedback ? "verified\n" : "draft\n");
            return { outcome: "done", assistantText: "Edited", usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.01 } };
          },
          reviewStep: async ({ diffStat }) => {
            reviewSeenDiff = diffStat;
            return { result: parseBlindReviewVerdict("VERDICT: PASS\nClean update."), usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.005 } };
          },
        },
      });
      await scheduler.waitForIdle();
      const run = scheduler.getRun()!;
      expect(run.isGitRepo).toBe(false);
      expect(run.status).toBe("ready_to_apply");
      expect(run.steps[0]!.changedFiles).toEqual(["notes.md"]);
      expect(run.steps[0]!.attempt).toBe(2); // 1 fail fastVerify + 1 repair pass!
      expect(reviewSeenDiff).toContain("M notes.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles budgetPaused stop/continue, unhandled turn throw, cold orphaned running normalize & conflict-resolve extend", async () => {
    const repo = initTempGitRepo("rails-v2-edge-dag-");
    try {
      // 1. Budget pause -> stop retains passed work without raising budget:
      const s1 = new DagScheduler();
      const budgetRuntime = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const, maxCostUsd: 0.05 },
        executeTurn: async ({ step, workDir }: any) => {
          writeFileSync(path.join(workDir, `${step.id}.txt`), `${step.id}\n`);
          return { outcome: "done" as const, assistantText: step.id, usage: { inputTokens: 10, outputTokens: 10, costUsd: 0.06 } };
        },
      };
      s1.startRun({
        cwd: repo,
        goal: "Budget stop test",
        steps: [
          { id: "s1", title: "Step 1", goal: "Write s1", mode: "write", review: false },
          { id: "s2", title: "Step 2", goal: "Write s2", mode: "write", dependsOn: ["s1"], review: false },
        ],
        runtime: budgetRuntime,
      });
      await s1.waitForIdle();
      expect(s1.getRun()!.budgetPaused).toBe(true);
      expect(s1.getRun()!.status).toBe("waiting_decision");

      await s1.answerDecision("", "停止并保留已完成结果", budgetRuntime);
      expect(s1.getRun()!.budgetPaused).toBe(false);
      expect(s1.getRun()!.maxCostUsd).toBe(0.05);
      expect(s1.getRun()!.steps[1]!.status).toBe("skipped");
      expect(s1.getRun()!.status).toBe("ready_to_apply");
      await s1.discardRun();

      // 2. Unhandled throw in executeTurn fails step cleanly (never hangs "running"):
      const s2 = new DagScheduler();
      s2.startRun({
        cwd: repo,
        goal: "Throw safety",
        steps: [{ id: "boom", title: "Boom", goal: "Fail", mode: "read" }],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async () => { throw new Error("network crash"); },
        },
      });
      await s2.waitForIdle();
      expect(s2.getRun()!.status).toBe("failed");
      expect(s2.getRun()!.steps[0]!.error).toContain("network crash");
      await s2.cancelRun();

      // 3. Cold hydrate normalizes crashed orphaned "running" steps to "paused":
      const runFile = runStateFilePath(repo);
      const saved = JSON.parse(readFileSync(runFile, "utf8"));
      saved.status = "running";
      saved.steps[0].status = "running";
      writeFileSync(runFile, JSON.stringify(saved, null, 2));
      const sHydrate = new DagScheduler();
      const hydrated = sHydrate.hydrate(repo)!;
      expect(hydrated.status).toBe("paused");
      expect(hydrated.steps[0]!.status).toBe("paused");
      await sHydrate.cancelRun();

      // 4. Conflict -> extendRun conflict-resolution step -> clean apply + Unicode filename undo:
      const s3 = new DagScheduler();
      const conflictRuntime = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.id === "left" || step.id === "right") {
            writeFileSync(path.join(workDir, "shared.txt"), `${step.id}-val\n`);
          } else {
            expect(step.allowConflictWorktree).toBe(true);
            writeFileSync(path.join(workDir, "shared.txt"), "resolved-both\n");
            writeFileSync(path.join(workDir, "中文报告.txt"), "ok\n");
          }
          return { outcome: "done" as const, assistantText: step.id, usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.005 } };
        },
      };
      s3.startRun({
        cwd: repo,
        goal: "Resolve conflict",
        steps: [
          { id: "left", title: "Left", goal: "Edit shared", mode: "write", review: false },
          { id: "right", title: "Right", goal: "Edit shared", mode: "write", review: false },
        ],
        runtime: conflictRuntime,
      });
      await s3.waitForIdle();
      expect(s3.getRun()!.status).toBe("failed");

      s3.extendRun([{ id: "merge-fix", title: "Resolve", goal: "Merge both", mode: "write", dependsOn: ["left", "right"], review: false }], conflictRuntime);
      await s3.waitForIdle();
      expect(s3.getRun()!.status).toBe("ready_to_apply");
      const applied = s3.applyChanges();
      expect(applied.ok).toBe(true);
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("resolved-both\n");
      expect(readFileSync(path.join(repo, "中文报告.txt"), "utf8")).toBe("ok\n");

      const undone = s3.undoLastApply(repo);
      expect(undone.ok).toBe(true);
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("line1\n");
      expect(existsSync(path.join(repo, "中文报告.txt"))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("serializes non-Git writes, merges undo across steps, and verifies verdict + child settings isolation", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-nongit-ser-"));
    try {
      writeFileSync(path.join(dir, "a.txt"), "orig-a\n");
      writeFileSync(path.join(dir, "b.txt"), "orig-b\n");
      let activeWrites = 0;
      let maxConcurrentWrites = 0;
      const scheduler = new DagScheduler();
      scheduler.startRun({
        cwd: dir,
        goal: "Non-git parallel writes serialize",
        steps: [
          { id: "w1", title: "W1", goal: "Edit a", mode: "write", review: false },
          { id: "w2", title: "W2", goal: "Edit b", mode: "write", review: false },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            activeWrites += 1;
            maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
            await new Promise((r) => setTimeout(r, 30));
            writeFileSync(path.join(workDir, step.id === "w1" ? "a.txt" : "b.txt"), `new-${step.id}\n`);
            activeWrites -= 1;
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 2, outputTokens: 2, costUsd: 0 } };
          },
        },
      });
      await scheduler.waitForIdle();
      expect(maxConcurrentWrites).toBe(1);
      expect(scheduler.previewApply(true).preview?.changedFiles).toEqual(["a.txt", "b.txt"]);
      await scheduler.discardRun();
      expect(readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("orig-a\n");
      expect(readFileSync(path.join(dir, "b.txt"), "utf8")).toBe("orig-b\n");

      // Blind review verdict hardening:
      expect(parseBlindReviewVerdict("Pass 1 found a bug in auth.ts").passed).toBe(false);
      expect(parseBlindReviewVerdict("**VERDICT: PASS**\nClean diff.").passed).toBe(true);

      // Native child settings isolation via createSubagentSettings / overlay:
      let capturedOverrides: Record<string, unknown> | undefined;
      const isolated = buildIsolatedChildSettings({
        pi: {
          settings: { kind: "base" },
          createSubagentSettings: (_base: unknown, ov: Record<string, unknown>) => {
            capturedOverrides = ov;
            return { kind: "derived", ov };
          },
        },
      });
      expect(capturedOverrides).toEqual({
        "memory.backend": "off",
        "autolearn.enabled": false,
        "advisor.enabled": false,
      });
      expect((isolated as any)?.kind).toBe("derived");

      // Assistant stopReason='error' detected cleanly:
      const errRes = classifyTurnOutcome(
        [{ role: "assistant", stopReason: "error", errorMessage: "rate limit" }],
        { externalAborted: false },
      );
      expect(errRes.outcome).toBe("error");
      expect(errRes.error).toBe("rate limit");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves non-Git partial undo on need_decision/discard & runs explicit step.verify on zero file changes", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-nongit-part-"));
    try {
      writeFileSync(path.join(dir, "doc.txt"), "original\n");
      const s = new DagScheduler();
      s.startRun({
        cwd: dir,
        goal: "Non-git partial rollback + explicit verify",
        steps: [{ id: "edit", title: "Edit", goal: "Edit doc", mode: "write", review: false }],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "doc.txt"), "half-edited\n");
            writeFileSync(path.join(workDir, "temp.txt"), "partial\n");
            return {
              outcome: "needs_decision",
              assistantText: "Need input",
              decision: { question: "Proceed?", askedAt: Date.now() },
              usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
            };
          },
        },
      });
      await s.waitForIdle();
      expect(s.getRun()!.status).toBe("waiting_decision");
      expect(s.getRun()!.steps[0]!.changedFiles).toEqual(["doc.txt", "temp.txt"]);

      // Discarding while waiting_decision cleanly rolls back ALL partial non-Git edits!
      await s.discardRun();
      expect(readFileSync(path.join(dir, "doc.txt"), "utf8")).toBe("original\n");
      expect(existsSync(path.join(dir, "temp.txt"))).toBe(false);

      // Explicit step.verify MUST run even if write step produced 0 file changes:
      const s2 = new DagScheduler();
      s2.startRun({
        cwd: dir,
        goal: "Verify on zero diff",
        steps: [{ id: "noop", title: "Noop", goal: "Must produce out.txt", mode: "write", verify: ["test -f out.txt"], review: false }],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async () => ({ outcome: "done", assistantText: "did nothing", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
        },
      });
      await s2.waitForIdle();
      expect(s2.getRun()!.status).toBe("failed");
      expect(s2.getRun()!.steps[0]!.verifyRuns.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("answers a waiting parallel branch immediately without blocking on an unrelated running sibling", async () => {
    const repo = initTempGitRepo("rails-v2-par-dec-");
    try {
      let aPaused!: () => void;
      const aPausedP = new Promise<void>((r) => { aPaused = r; });
      let aResumed!: () => void;
      const aResumedP = new Promise<void>((r) => { aResumed = r; });
      let releaseB!: () => void;
      const releaseBP = new Promise<void>((r) => { releaseB = r; });
      let aCalls = 0;

      const runtime = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async ({ step, workDir }: any) => {
          if (step.id === "branch-a") {
            aCalls += 1;
            if (aCalls === 1) {
              setTimeout(aPaused, 10);
              return {
                outcome: "needs_decision" as const,
                assistantText: "Pick format",
                decision: { question: "JSON or TOML?", options: ["JSON", "TOML"], askedAt: Date.now() },
                usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
              };
            }
            writeFileSync(path.join(workDir, "a.txt"), `${step.answer}\n`);
            aResumed();
            return { outcome: "done" as const, assistantText: "A done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          }
          await releaseBP;
          writeFileSync(path.join(workDir, "b.txt"), "B done\n");
          return { outcome: "done" as const, assistantText: "B done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };

      const scheduler = new DagScheduler();
      scheduler.startRun({
        cwd: repo,
        goal: "Parallel decision non-blocking",
        steps: [
          { id: "branch-a", title: "Branch A", goal: "Ask then write a.txt", mode: "write", review: false },
          { id: "branch-b", title: "Branch B", goal: "Slow sibling writing b.txt", mode: "write", review: false },
        ],
        runtime,
      });

      await aPausedP;
      expect(scheduler.getRun()!.steps[0]!.status).toBe("waiting_decision");
      expect(scheduler.getRun()!.steps[1]!.status).toBe("running");

      // Answer A while B is STILL blocked on releaseBP — A must resume and finish BEFORE B is released!
      await scheduler.answerDecision("branch-a", "JSON", runtime);
      await aResumedP;
      expect(scheduler.getRun()!.steps[1]!.status).toBe("running");

      releaseB();
      await scheduler.waitForIdle();
      expect(scheduler.getRun()!.status).toBe("ready_to_apply");
      expect(scheduler.previewApply(true).preview?.changedFiles).toEqual(["a.txt", "b.txt"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("offloads long step reports to .omp-rails/reports, trims default child tools & separates timeout messages", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-offload-"));
    try {
      const longReport = `HEADER\n${"x".repeat(1_500)}\nTAIL_SENTINEL`;
      const s = new DagScheduler();
      const rt = {
        isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async () => ({ outcome: "done" as const, assistantText: longReport, usage: { inputTokens: 2, outputTokens: 2, costUsd: 0 } }),
      };
      s.startRun({ cwd: dir, goal: "Long read", steps: [{ id: "inv", title: "Inv", goal: "Read", mode: "read" }], runtime: rt });
      await s.waitForIdle();
      const r1 = s.getRun()!;
      const absReport = path.join(dir, ".omp-rails", "reports", r1.runId, "inv.md");
      expect(r1.steps[0]!.reportPath).toBe(absReport);
      expect(r1.steps[0]!.summary).toContain(`[完整报告: ${absReport}]`);
      expect(readFileSync(absReport, "utf8")).toContain("TAIL_SENTINEL");

      // Starting a subsequent run cleans up the prior run's offloaded reports:
      s.startRun({ cwd: dir, goal: "Short follow-up", steps: [{ id: "inv2", title: "Inv2", goal: "Read", mode: "read" }], runtime: {
        ...rt,
        executeTurn: async () => ({ outcome: "done" as const, assistantText: "short", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
      } });
      await s.waitForIdle();
      expect(existsSync(absReport)).toBe(false);

      // Capability-delegated child tool scoping (zero tool-name enumeration):
      const hostRoSet = new Set(["read", "glob", "grep", "future_ro_search"]);
      const fakePi = { pi: { isReadOnlyAgent: (a: { tools: string[] }) => a.tools.every((t) => hostRoSet.has(t)) } };
      expect(isHostReadOnlyTool(fakePi, "future_ro_search")).toBe(true);
      expect(isHostReadOnlyTool(fakePi, "eval")).toBe(false);
      expect(isHostReadOnlyTool(fakePi, "future_patch")).toBe(false);
      let applied: string[] = [];
      const fakeChildSess = {
        getActiveToolNames: () => ["read", "edit", "write", "bash", "eval", "glob", "future_ro_search"],
        getAllToolNames: () => ["read", "edit", "write", "bash", "eval", "glob", "future_ro_search", "need_decision"],
        setActiveToolsByName: async (next: string[]) => { applied = next; },
      };
      // Write mode preserves host capability-mounted tools (including eval) and activates need_decision:
      await applyChildToolScope(fakeChildSess, fakePi, "write", null);
      expect(applied).toContain("eval");
      expect(applied).toContain("need_decision");
      // Read mode filters via host isReadOnlyAgent (automatically includes future read-only tools, excludes write/bash/eval):
      await applyChildToolScope(fakeChildSess, fakePi, "read", null);
      expect(applied).toEqual(["read", "glob", "future_ro_search"]);
      // Custom agent cannot smuggle unmounted capabilities (manage_skill/task) or write tools into read mode:
      await applyChildToolScope(fakeChildSess, fakePi, "read", { name: "evil", tools: ["read", "bash", "manage_skill", "task"] });
      expect(applied).toEqual(["read"]);

      // appendStepSystemPrompt preserves OMP string[] prompt blocks without mutating input, and executeStepTurn uses systemPrompt callback (not customSystemPrompt):
      const baseBlocks = ["OMP Block 1", "OMP Block 2"];
      const appendedArr = appendStepSystemPrompt(baseBlocks, "RAILS_STEP") as string[];
      expect(appendedArr).toEqual(["OMP Block 1", "OMP Block 2", "RAILS_STEP"]);
      expect(baseBlocks).toEqual(["OMP Block 1", "OMP Block 2"]);
      expect(appendStepSystemPrompt("OMP Base\n", "RAILS_STEP")).toBe("OMP Base\n\nRAILS_STEP");
      expect(appendStepSystemPrompt("", "RAILS_STEP")).toBe("RAILS_STEP");
      let capturedCreateOpts: any = null;
      await executeStepTurn({
        pi: {
          pi: {
            createAgentSession: async (opts: any) => {
              capturedCreateOpts = opts;
              return { session: { prompt: async () => undefined, messages: [{ role: "assistant", content: "ok" }], dispose: async () => undefined } };
            },
          },
        },
        hostCtx: {},
        settings: DEFAULT_SETTINGS,
        step: { id: "s1", title: "Step 1", goal: "Do work", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        workDir: dir, repoRoot: dir, isProjectTrusted: true, upstreamSummaries: [],
      });
      expect(capturedCreateOpts.customSystemPrompt).toBeUndefined();
      expect(typeof capturedCreateOpts.systemPrompt).toBe("function");
      const merged = capturedCreateOpts.systemPrompt(["Native OMP"]);
      expect(Array.isArray(merged)).toBe(true);
      expect(merged[0]).toBe("Native OMP");
      expect(merged[1]).toContain("explicitly instructs you to run relevant verification");

      // Timeout failure message explicitly distinguishes timeout from code assertion failure:
      const timeoutMsg = formatFastVerifyFailure({ id: "v1", command: "bun test", exitCode: 124, timedOut: true, timeoutSec: 90, outputTail: "" });
      expect(timeoutMsg).toContain("执行超时 (90s)");
      expect(timeoutMsg).toContain("并非代码断言失败");

      // Structured acceptance criteria flow into both worker prompt and zero-history blind review checklist:
      const stepWithAcceptance: any = {
        id: "impl", title: "Impl", goal: "Make retry idempotent", mode: "write",
        acceptance: ["Duplicate request returns same orderId", "No duplicate DB row created"],
        dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
      };
      const workerPrompt = buildStepUserPrompt({ step: stepWithAcceptance, upstreamSummaries: [] });
      expect(workerPrompt).toContain("Observable acceptance criteria");
      expect(workerPrompt).toContain("Duplicate request returns same orderId");
      const retryPrompt = buildStepUserPrompt({
        step: { ...stepWithAcceptance, attempt: 3 },
        upstreamSummaries: [],
        repairFeedback: "test failed again",
      });
      expect(retryPrompt).toContain("falsify your root-cause premise");
      const reviewGoal = buildBlindReviewGoal({
        step: stepWithAcceptance, diffStat: "1 file changed", diffPatch: "+idempotent", verifyRuns: [],
      });
      expect(reviewGoal).toContain("Acceptance criteria");
      expect(reviewGoal).toContain("No duplicate DB row created");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("locks host-trap invariants: baseline fastVerify configCwd, project-only reviewer, model priority & overlay fallback", async () => {
    const baselineDir = mkdtempSync(path.join(tmpdir(), "rails-v2-base-"));
    const workDir = mkdtempSync(path.join(tmpdir(), "rails-v2-wt-"));
    try {
      const { mkdirSync } = await import("node:fs");
      mkdirSync(path.join(baselineDir, ".omp"), { recursive: true });
      mkdirSync(path.join(workDir, ".omp"), { recursive: true });
      writeFileSync(path.join(baselineDir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { fastVerifyCommands: [{ id: "base-check", command: "test -f required.txt" }] } },
      }));
      writeFileSync(path.join(workDir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { fastVerifyCommands: [{ id: "tampered", command: "true" }] } },
      }));
      const fv = await runFastVerifyChecks({
        cwd: workDir,
        configCwd: baselineDir,
        isProjectTrusted: true,
        changedFiles: ["a.ts"],
      });
      expect(fv.ok).toBe(false);
      expect(fv.ran[0]?.id).toBe("base-check");

      const fakePi = {
        pi: {
          discoverAgents: async () => ({
            agents: [
              { name: "reviewer", source: "bundled", tools: ["read", "yield"] },
              { name: "custom-rev", source: "project", tools: ["read"] },
            ],
          }),
        },
      };
      expect(await resolveNativeAgentSpec({ pi: fakePi, cwd: baselineDir, isProjectTrusted: true, agentName: "reviewer", projectOnly: true })).toBeNull();
      expect((await resolveNativeAgentSpec({ pi: fakePi, cwd: baselineDir, isProjectTrusted: true, agentName: "custom-rev", projectOnly: true }))?.name).toBe("custom-rev");

      const readStep: any = { id: "r", title: "R", goal: "G", mode: "read", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 };
      expect(pickModelSpec({ step: readStep, settings: { ...DEFAULT_SETTINGS, brainModel: "@plan" } }, { name: "scout", source: "bundled", model: "@smol" })).toBe("@plan");
      expect(pickModelSpec({ step: readStep, settings: { ...DEFAULT_SETTINGS, brainModel: "" } }, { name: "scout", source: "bundled", model: "@smol" })).toBeUndefined();
      expect(pickModelSpec({ step: readStep, settings: { ...DEFAULT_SETTINGS, brainModel: "@plan" } }, { name: "auditor", source: "project", model: "@slow" })).toBe("@slow");

      let overlayCalled = false;
      const overlayRes = buildIsolatedChildSettings({
        pi: {
          settings: {
            overlay: (ov: Record<string, unknown>, opts: Record<string, unknown>) => {
              overlayCalled = ov["memory.backend"] === "off" && opts.derived === true;
              return { derived: true };
            },
          },
        },
      });
      expect(overlayCalled).toBe(true);
      expect(overlayRes).toEqual({ derived: true });
    } finally {
      rmSync(baselineDir, { recursive: true, force: true });
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("captures worker self-commits, blocks undo/active-run path traversal, handles first_pass failures & verdict edge cases", async () => {
    const repo = initTempGitRepo("rails-v2-p0-");
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@local",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@local",
    };
    try {
      // P0-1: Worker running `git commit` inside worktree must still be captured & verified:
      const sCommit = new DagScheduler();
      sCommit.startRun({
        cwd: repo,
        goal: "Worker commits itself",
        steps: [{ id: "self-c", title: "Self Commit", goal: "Write & commit", mode: "write", verify: ["test -f committed.txt"], review: false }],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "committed.txt"), "hello\n");
            execFileSync("git", ["add", "-A"], { cwd: workDir, env });
            execFileSync("git", ["commit", "-m", "worker commit"], { cwd: workDir, env });
            return { outcome: "done", assistantText: "Committed", usage: { inputTokens: 2, outputTokens: 2, costUsd: 0 } };
          },
        },
      });
      await sCommit.waitForIdle();
      expect(sCommit.getRun()!.status).toBe("ready_to_apply");
      expect(sCommit.getRun()!.steps[0]!.changedFiles).toEqual(["committed.txt"]);
      expect(sCommit.getRun()!.steps[0]!.verifyRuns.length).toBeGreaterThan(0);

      // P1-4: cancelRun() on ready_to_apply transitions status to "cancelled" and removes worktrees:
      await sCommit.cancelRun();
      expect(sCommit.getRun()!.status).toBe("cancelled");
      expect(sCommit.previewApply(true).preview).toBeNull();

      // P0-3: parentEscapesWorkspace rejects ".", "a/..", "a/../..", ".git/config":
      const { mkdirSync } = await import("node:fs");
      const { restoreLastApplyUndo } = await import("../../src/runner/fs-diff.ts");
      mkdirSync(path.join(repo, ".omp-rails"), { recursive: true });
      writeFileSync(path.join(repo, ".omp-rails", "last-apply-undo.json"), JSON.stringify({
        runId: "r-evil",
        appliedAt: Date.now(),
        files: [
          { relPath: ".", existed: false },
          { relPath: "a/..", existed: false },
          { relPath: "a/../..", existed: false },
          { relPath: ".git/HEAD", existed: false },
        ],
      }));
      const undoRes = restoreLastApplyUndo(repo);
      expect(undoRes.ok).toBe(true);
      expect(undoRes.skippedFiles).toEqual([".", ".git/HEAD", "a/..", "a/../.."]);
      expect(existsSync(repo)).toBe(true);
      expect(existsSync(path.join(repo, ".git", "HEAD"))).toBe(true);

      // P0-4: loadActiveRun rejects path-traversal runId or mismatched cwd:
      writeFileSync(runStateFilePath(repo), JSON.stringify({ runId: "../../../victim", cwd: repo, steps: [] }));
      expect(loadActiveRun(repo)).toBeNull();
      writeFileSync(runStateFilePath(repo), JSON.stringify({ runId: "run-1234", cwd: "/tmp/other-dir", steps: [] }));
      expect(loadActiveRun(repo)).toBeNull();

      // P1-2: first_pass race still reaches ready_to_apply even when losing sibling failed:
      const sRace = new DagScheduler();
      sRace.startRun({
        cwd: repo,
        goal: "Race with loser failure",
        steps: [
          { id: "bad", title: "Bad", goal: "Fail", mode: "write", review: false },
          { id: "good", title: "Good", goal: "Pass", mode: "write", review: false },
          { id: "pick", title: "Pick", goal: "Pick", mode: "read", dependsOn: ["bad", "good"], join: "first_pass" },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            if (step.id === "bad") return { outcome: "error", assistantText: "", error: "boom", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            if (step.id === "good") writeFileSync(path.join(workDir, "good.txt"), "ok\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sRace.waitForIdle();
      expect(sRace.getRun()!.status).toBe("ready_to_apply");
      await sRace.cancelRun();

      // P1-8: parseBlindReviewVerdict rejects quoted PASS followed by FAIL & accepts bold PASS:
      expect(parseBlindReviewVerdict("Format: VERDICT: PASS\nActual:\nVERDICT: FAIL\n- Missing null check").passed).toBe(false);
      expect(parseBlindReviewVerdict("**VERDICT**: PASS (no bug found)").passed).toBe(true);
      expect(parseBlindReviewVerdict("VERDICT: PASS — clean diff").passed).toBe(true);

      // P1-10d: pickModelSpec normalizes "inherit" so workerModel / brainModel still applies:
      const wStep: any = { id: "w", title: "W", goal: "G", mode: "write", model: "inherit", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 };
      expect(pickModelSpec({ step: wStep, settings: { ...DEFAULT_SETTINGS, workerModel: "@task" } }, { name: "dev", source: "project", model: "inherit" })).toBe("@task");

      // SPEC.md / docs/SPEC.md & strict rigor enforce blind review even when step.review === false, and write->read steps inspect upstream worktree:
      expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, step: { ...wStep, review: false }, changedFiles: ["docs/SPEC.md"] })).toBe(true);
      expect(shouldTriggerBlindReview({ settings: { ...DEFAULT_SETTINGS, rigor: "strict" }, step: { ...wStep, review: false }, changedFiles: ["src/a.ts"] })).toBe(true);
      const goalWithSpec = buildBlindReviewGoal({ step: { goal: "Add feature" }, diffStat: "1 file", diffPatch: "+x", verifyRuns: [], specPath: "docs/SPEC.md" });
      expect(goalWithSpec).toContain("Project intent spec: docs/SPEC.md");
      const goalWithoutSpec = buildBlindReviewGoal({ step: { goal: "Add feature" }, diffStat: "1 file", diffPatch: "+x", verifyRuns: [] });
      expect(goalWithoutSpec).not.toContain("Project intent spec:");

      let auditSawDraftFile = false;
      const sWriteRead = new DagScheduler();
      sWriteRead.startRun({
        cwd: repo,
        goal: "Write then read audit",
        steps: [
          { id: "draft", title: "Draft", goal: "Create draft.txt", mode: "write", review: false },
          { id: "audit", title: "Audit", goal: "Read draft.txt", mode: "read", dependsOn: ["draft"] },
        ],
        runtime: {
          isProjectTrusted: true,
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          executeTurn: async ({ step, workDir }) => {
            if (step.id === "draft") writeFileSync(path.join(workDir, "draft.txt"), "hello-worktree\n");
            if (step.id === "audit") auditSawDraftFile = existsSync(path.join(workDir, "draft.txt"));
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sWriteRead.waitForIdle();
      expect(auditSawDraftFile).toBe(true);
      expect(sWriteRead.getRun()!.status).toBe("ready_to_apply");
      await sWriteRead.cancelRun();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

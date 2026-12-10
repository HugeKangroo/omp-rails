import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { parseBlindReviewVerdict } from "../../src/runner/blind-review.ts";
import { DagScheduler, loadActiveRun } from "../../src/runner/dag-scheduler.ts";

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
    const repo = initTempGitRepo("enhance-v2-par-");
    try {
      const scheduler = new DagScheduler();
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
        },
      });
      await scheduler.waitForIdle();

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
      expect(existsSync(path.join(repo, ".omp-enhance", "worktrees", run.runId))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("detects real git merge conflict between parallel branches instead of silently overwriting", async () => {
    const repo = initTempGitRepo("enhance-v2-conflict-");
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
    const repo = initTempGitRepo("enhance-v2-repair-");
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

      scheduler.answerDecision("impl", "Use JSON", runtime);
      await scheduler.waitForIdle();
      expect(scheduler.getRun()!.status).toBe("ready_to_apply");
      expect(calls).toBe(3); // 1 decision + 1 fail verify + 1 repair pass
      expect(reviewCalls).toBe(1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("supports append-only extend and Swarm join='first_pass' cancelling slower sibling", async () => {
    const repo = initTempGitRepo("enhance-v2-swarm-");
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
    const repo = initTempGitRepo("enhance-v2-pause-undo-");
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
      s2.resumeRun(runtime);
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
    const dir = mkdtempSync(path.join(tmpdir(), "enhance-v2-nongit-"));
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
});

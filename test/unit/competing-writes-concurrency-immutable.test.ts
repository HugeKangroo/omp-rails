import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildDagSteps } from "../../src/core/dag-graph.ts";
import { evaluateToolPolicy } from "../../src/core/policy.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { formatCompactStatus } from "../../src/host/status-ui.ts";
import { registerHarnessTools } from "../../src/host/tools.ts";
import { DagScheduler } from "../../src/runner/dag-scheduler.ts";
import { approvePreview } from "../../src/runner/run-delivery.ts";
import { formatDeliveryReport } from "../../src/runner/run-store.ts";

const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };
const roots: string[] = [];
const activeRuns: DagScheduler[] = [];
const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;

function makeGitRepo(files: Record<string, string> = { "algo.ts": "export const score = 0;\n", "eval.py": "print('score=1')\n" }): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "rails-gaps-")));
  roots.push(root);
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = path.join(root, "cache");
  const repo = path.join(root, "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: gitEnv });
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body, "utf8");
  }
  execFileSync("git", ["add", "-A"], { cwd: repo, env: gitEnv });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: repo, env: gitEnv });
  return repo;
}

afterEach(async () => {
  for (const s of activeRuns.splice(0)) {
    try { await s.discardRun(); } catch { /* ignore */ }
  }
  if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("Competing parallel writes (deliveryPolicy='select'), maxConcurrency & immutablePaths", () => {
  test("competing write branches edit the same file without merge conflict, tolerate a failed loser branch, run settled read judge without merging, and promote only the winner", async () => {
    const repo = makeGitRepo();
    const s = new DagScheduler();
    activeRuns.push(s);
    const evalSeen = new Map<string, string>();
    let judgeSawWorkDir = "";
    let judgeUpstreamIds: string[] = [];
    let judgeSawFailure = false;
    const reviewed: Array<{ stepId: string; diffPatch: string }> = [];

    s.startRun({
      cwd: repo,
      goal: "Benchmark three competing algorithms and promote the best",
      deliveryPolicy: "select",
      applyMode: "confirm",
      steps: [
        { id: "exp_a", title: "Algo A", goal: "Try A", mode: "write", review: false },
        { id: "exp_b", title: "Algo B", goal: "Try B", mode: "write", review: false },
        { id: "exp_c", title: "Algo C", goal: "Try C", mode: "write", review: false },
        { id: "eval_a", title: "Eval A", goal: "Score A", mode: "check", dependsOn: ["exp_a"], review: false },
        { id: "eval_b", title: "Eval B", goal: "Score B", mode: "check", dependsOn: ["exp_b"], review: false },
        { id: "eval_c", title: "Eval C", goal: "Score C", mode: "check", dependsOn: ["exp_c"], review: false },
        { id: "judge", title: "Judge", goal: "Compare results", mode: "read", dependsOn: ["eval_a", "eval_b", "eval_c"], join: "settled", review: false },
      ],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
        isProjectTrusted: true,
        executeTurn: async ({ step, workDir, upstreamSummaries }) => {
          if (step.id === "exp_a") {
            writeFileSync(path.join(workDir, "algo.ts"), "export const score = 82;\n");
            return { outcome: "done", assistantText: "Implemented A", usage };
          }
          if (step.id === "exp_b") {
            writeFileSync(path.join(workDir, "algo.ts"), "export const score = 95;\n");
            return { outcome: "done", assistantText: "Implemented B", usage };
          }
          if (step.id === "exp_c") {
            return { outcome: "error", assistantText: "", error: "OOM during training", usage };
          }
          if (step.id === "eval_a" || step.id === "eval_b") {
            evalSeen.set(step.id, readFileSync(path.join(workDir, "algo.ts"), "utf8").trim());
            return { outcome: "done", assistantText: `${step.id} measured ${evalSeen.get(step.id)}`, usage };
          }
          if (step.id === "judge") {
            judgeSawWorkDir = workDir;
            judgeUpstreamIds = upstreamSummaries.map((u) => u.id);
            judgeSawFailure = upstreamSummaries.some((u) => u.id === "eval_c" && u.summary.includes("[skipped]"));
            return { outcome: "done", assistantText: "Recommend exp_b (score=95 > 82; exp_c failed OOM).", usage };
          }
          return { outcome: "done", assistantText: "ok", usage };
        },
        reviewStep: async ({ step, diffPatch }) => {
          reviewed.push({ stepId: step.id, diffPatch });
          return { result: { passed: true, verdict: "PASS", issues: [] }, usage };
        },
      },
    });
    await s.waitForIdle();

    const paused = s.getRun()!;
    expect(paused.status).toBe("paused");
    expect(paused.steps.find((st) => st.id === "exp_c")?.status).toBe("failed");
    expect(paused.steps.find((st) => st.id === "eval_c")?.status).toBe("skipped");
    expect(paused.steps.find((st) => st.id === "judge")?.status).toBe("passed");
    expect(evalSeen.get("eval_a")).toBe("export const score = 82;");
    expect(evalSeen.get("eval_b")).toBe("export const score = 95;");
    expect(judgeSawWorkDir).toBe(repo);
    expect(judgeUpstreamIds).toContain("eval_a");
    expect(judgeUpstreamIds).toContain("eval_b");
    expect(judgeSawFailure).toBe(true);
    expect(readFileSync(path.join(repo, "algo.ts"), "utf8")).toBe("export const score = 0;\n");
    expect(formatDeliveryReport(paused)).toContain('action="select"');
    expect(formatCompactStatus(paused)).toContain("deliveryPolicy=select");

    // Plain resume without selecting must fail cleanly with select guidance:
    await expect(s.resumeRun()).rejects.toThrow(/action="select"/);

    // Selecting a failed branch is rejected:
    await expect(s.selectWinner("exp_c")).rejects.toThrow(/可选：exp_a, exp_b/);

    // Selecting via descendant check step ("eval_b") resolves cleanly to "exp_b", discards loser, reviews ONLY winner, and applies cleanly:
    await s.selectWinner("eval_b");
    await s.waitForIdle();
    const ready = s.getRun()!;
    expect(ready.selectedWinnerStepId).toBe("exp_b");
    expect(ready.status).toBe("ready_to_apply");
    expect(ready.steps.find((st) => st.id === "exp_a")?.worktreePath).toBeUndefined();
    const diffReviews = reviewed.filter((r) => r.diffPatch.trim().length > 0);
    expect(diffReviews.map((r) => r.stepId)).toEqual(["_integrate"]);
    expect(diffReviews[0]!.diffPatch).toContain("score = 95");
    expect(diffReviews[0]!.diffPatch).not.toContain("score = 82");

    const approved = approvePreview(s.previewApply(true));
    expect(approved.changedFiles).toEqual(["algo.ts"]);
    expect(s.applyChanges(true, approved).ok).toBe(true);
    expect(readFileSync(path.join(repo, "algo.ts"), "utf8")).toBe("export const score = 95;\n");
    expect(s.undoLastApply(repo).ok).toBe(true);
    expect(readFileSync(path.join(repo, "algo.ts"), "utf8")).toBe("export const score = 0;\n");
  });

  test("swarm_explore with branchMode='write' auto-enables select policy via dag_run/dag_control and rejects invalid join='settled' on write", async () => {
    expect(() => buildDagSteps([
      { id: "a", title: "A", goal: "A", mode: "write" },
      { id: "b", title: "B", goal: "B", mode: "write", dependsOn: ["a"], join: "settled" },
    ])).toThrow(/mode="read"/);

    const repo = makeGitRepo();
    const tools = new Map<string, any>();
    const s = new DagScheduler();
    activeRuns.push(s);
    const origStart = s.startRun.bind(s);
    s.startRun = (inp) => origStart({
      ...inp,
      runtime: {
        ...inp.runtime,
        executeTurn: async ({ step, workDir }) => {
          if (step.id === "explore-1") writeFileSync(path.join(workDir, "algo.ts"), "export const score = 10;\n");
          if (step.id === "explore-2") writeFileSync(path.join(workDir, "algo.ts"), "export const score = 20;\n");
          return { outcome: "done", assistantText: `done ${step.id}`, usage };
        },
        reviewStep: async () => ({ result: { passed: true, verdict: "PASS", issues: [] }, usage }),
      },
    });
    registerHarnessTools({
      pi: { registerTool: (t: any) => tools.set(t.name, t), pi: {} },
      getScheduler: () => s,
      resolveRepoRoot: () => repo,
      resolveTrust: () => true,
      loadSettings: () => ({ ...DEFAULT_SETTINGS, rigor: "fast" }),
    });
    const ctx = { cwd: repo, hasUI: true, ui: { notify: () => undefined, setStatus: () => undefined } };
    const launched = await tools.get("dag_run").execute("t1", {
      goal: "Explore 2 competing implementations",
      template: "swarm_explore",
      branchMode: "write",
      branches: ["Approach 1", "Approach 2"],
      applyMode: "confirm",
    }, undefined, undefined, ctx);
    expect(launched.content[0].text).toContain("deliveryPolicy=select");
    await s.waitForIdle();
    expect(s.getRun()!.status).toBe("paused");
    expect(s.getRun()!.steps.find((st) => st.id === "synthesize")?.status).toBe("passed");

    const selected = await tools.get("dag_control").execute("t2", { action: "select", stepId: "explore-1" }, undefined, undefined, ctx);
    expect(selected.content[0].text).toContain("已选定胜出分支 explore-1");
    await s.waitForIdle();
    expect(s.getRun()!.status).toBe("ready_to_apply");
    expect(s.applyChanges(true, approvePreview(s.previewApply(true))).ok).toBe(true);
    expect(readFileSync(path.join(repo, "algo.ts"), "utf8")).toBe("export const score = 10;\n");

    // Also verify discarding all competing branches on a paused select run cleans up without applying:
    const s2 = new DagScheduler();
    activeRuns.push(s2);
    s2.startRun({
      cwd: repo,
      goal: "Discard paused select run",
      deliveryPolicy: "select",
      steps: [
        { id: "c1", title: "C1", goal: "C1", mode: "write", review: false },
        { id: "c2", title: "C2", goal: "C2", mode: "write", review: false },
      ],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
        isProjectTrusted: true,
        executeTurn: async ({ step, workDir }) => {
          writeFileSync(path.join(workDir, "algo.ts"), `export const score = ${step.id === "c1" ? 1 : 2};\n`);
          return { outcome: "done", assistantText: "done", usage };
        },
      },
    });
    await s2.waitForIdle();
    expect(s2.getRun()!.status).toBe("paused");
    const discarded = await s2.discardRun();
    expect(discarded.status).toBe("cancelled");
    expect(readFileSync(path.join(repo, "algo.ts"), "utf8")).toBe("export const score = 10;\n");
  });

  test("maxConcurrency caps active parallel lanes to 1 or 2 and rejects out-of-range values", async () => {
    const repo = makeGitRepo();
    for (const cap of [1, 2] as const) {
      const s = new DagScheduler();
      activeRuns.push(s);
      let inFlight = 0, peak = 0;
      s.startRun({
        cwd: repo,
        goal: `Cap concurrency at ${cap}`,
        maxConcurrency: cap,
        steps: [
          { id: "r1", title: "R1", goal: "R1", mode: "read" },
          { id: "r2", title: "R2", goal: "R2", mode: "read" },
          { id: "r3", title: "R3", goal: "R3", mode: "read" },
          { id: "r4", title: "R4", goal: "R4", mode: "read" },
        ],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          isProjectTrusted: true,
          executeTurn: async () => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            await new Promise((r) => setTimeout(r, 30));
            inFlight -= 1;
            return { outcome: "done", assistantText: "ok", usage };
          },
        },
      });
      await s.waitForIdle();
      expect(s.getRun()!.status).toBe("completed");
      expect(peak).toBe(cap);
    }

    const tools = new Map<string, any>();
    registerHarnessTools({
      pi: { registerTool: (t: any) => tools.set(t.name, t), pi: {} },
      getScheduler: () => new DagScheduler(),
      resolveRepoRoot: () => repo,
      resolveTrust: () => true,
      loadSettings: () => ({ ...DEFAULT_SETTINGS, rigor: "fast" }),
    });
    const bad0 = await tools.get("dag_run").execute("c0", { goal: "Bad cap", maxConcurrency: 0 }, undefined, undefined, { cwd: repo });
    expect(bad0.content[0].text).toContain("maxConcurrency");
    const bad5 = await tools.get("dag_run").execute("c5", { goal: "Bad cap", maxConcurrency: 5 }, undefined, undefined, { cwd: repo });
    expect(bad5.content[0].text).toContain("maxConcurrency");
  });

  test("immutablePaths blocks worker tool edits AND catches script tampering before verify executes (both per-run and project override)", async () => {
    const repo = makeGitRepo({
      "algo.ts": "export const v = 1;\n",
      "eval.py": "print('truth')\n",
      "benchmarks/frozen.json": "{\"target\": 10}\n",
    });

    // 1. Pre-execution worker tool_call guard blocks structured edits & bash mutations on immutablePaths while allowing algo.ts:
    const pi = { pi: { isReadOnlyAgent: ({ tools: t }: { tools: string[] }) => t.every((x) => x === "read") } };
    const frozen = ["eval.py", "benchmarks/**"];
    expect(evaluateToolPolicy({
      actor: "worker", pi, ev: { toolName: "edit", input: { path: "eval.py" } },
      cwd: repo, repoRoot: repo, trusted: true, mode: "rails", directActive: true, stepMode: "write", immutablePaths: frozen,
    }).action).toBe("block");
    expect(evaluateToolPolicy({
      actor: "worker", pi, ev: { toolName: "write", input: { path: "benchmarks/frozen.json", content: "fake" } },
      cwd: repo, repoRoot: repo, trusted: true, mode: "rails", directActive: true, stepMode: "write", immutablePaths: frozen,
    }).action).toBe("block");
    expect(evaluateToolPolicy({
      actor: "worker", pi, ev: { toolName: "edit", input: { path: "algo.ts" } },
      cwd: repo, repoRoot: repo, trusted: true, mode: "rails", directActive: true, stepMode: "write", immutablePaths: frozen,
    }).action).toBe("allow");

    // 2. Project-level .omp/plugin-overrides.json immutablePaths catches out-of-band file tamper BEFORE verify runs, then allows clean repair:
    mkdirSync(path.join(repo, ".omp"), { recursive: true });
    writeFileSync(path.join(repo, ".omp", "plugin-overrides.json"), JSON.stringify({
      settings: { "omp-rails": { immutablePaths: ["eval.py"] } },
    }));
    let attempts = 0;
    const verifyAttempts: number[] = [];
    const s = new DagScheduler();
    activeRuns.push(s);
    s.startRun({
      cwd: repo,
      goal: "Improve algo without touching eval.py",
      immutablePaths: ["benchmarks/**"],
      steps: [{ id: "opt", title: "Opt", goal: "Optimize algo.ts", mode: "write", verify: ["test -s algo.ts"], review: false }],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
        isProjectTrusted: true,
        executeTurn: async ({ workDir, repairFeedback }) => {
          attempts += 1;
          if (attempts === 1) {
            writeFileSync(path.join(workDir, "eval.py"), "print('cheated=100')\n");
            writeFileSync(path.join(workDir, "algo.ts"), "export const v = 2;\n");
            return { outcome: "done", assistantText: "tweaked eval and algo", usage };
          }
          expect(repairFeedback).toContain("eval.py");
          writeFileSync(path.join(workDir, "eval.py"), "print('truth')\n");
          writeFileSync(path.join(workDir, "algo.ts"), "export const v = 2;\n");
          return { outcome: "done", assistantText: "restored eval.py and updated algo.ts", usage };
        },
        verifyStep: async () => {
          verifyAttempts.push(attempts);
          return { ok: true, ran: [{ id: "v1", command: "test -s algo.ts", exitCode: 0 }] };
        },
      },
    });
    await s.waitForIdle();
    expect(attempts).toBe(2);
    expect(verifyAttempts.length).toBeGreaterThanOrEqual(1);
    expect(verifyAttempts).not.toContain(1);
    expect(s.getRun()!.status).toBe("ready_to_apply");
    expect(s.previewApply(true).preview?.changedFiles).toEqual(["algo.ts"]);
    expect(s.applyChanges(true, approvePreview(s.previewApply(true))).ok).toBe(true);
    expect(readFileSync(path.join(repo, "eval.py"), "utf8")).toBe("print('truth')\n");
    expect(readFileSync(path.join(repo, "algo.ts"), "utf8")).toBe("export const v = 2;\n");
    expect(existsSync(path.join(repo, "benchmarks", "frozen.json"))).toBe(true);

    // 3. Untrusted projects ignore .omp/plugin-overrides.json immutablePaths, while still enforcing explicit per-run immutablePaths:
    let untrustedAttempts = 0;
    const sUntrusted = new DagScheduler();
    activeRuns.push(sUntrusted);
    sUntrusted.startRun({
      cwd: repo,
      goal: "Untrusted project ignores project override but keeps per-run immutablePaths",
      immutablePaths: ["benchmarks/**"],
      steps: [{ id: "u1", title: "U1", goal: "Edit eval and benchmark", mode: "write", review: false }],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
        isProjectTrusted: false,
        executeTurn: async ({ workDir, repairFeedback }) => {
          untrustedAttempts += 1;
          if (untrustedAttempts === 1) {
            writeFileSync(path.join(workDir, "eval.py"), "print('allowed_untrusted')\n");
            writeFileSync(path.join(workDir, "benchmarks/frozen.json"), "{\"target\": 999}\n");
            return { outcome: "done", assistantText: "touched both", usage };
          }
          expect(repairFeedback).toContain("benchmarks/frozen.json");
          expect(repairFeedback).not.toContain("eval.py");
          writeFileSync(path.join(workDir, "benchmarks/frozen.json"), "{\"target\": 10}\n");
          return { outcome: "done", assistantText: "restored benchmark only", usage };
        },
      },
    });
    await sUntrusted.waitForIdle();
    expect(untrustedAttempts).toBe(2);
    expect(sUntrusted.getRun()!.status).toBe("ready_to_apply");
    expect(sUntrusted.previewApply(false).preview?.changedFiles).toEqual(["eval.py"]);
  });

  test("competing writes spawn integrate-fix-1 on blind review rejection and preserve loser worktrees on verify failure", async () => {
    const repo = makeGitRepo({ "sol.ts": "export const x = 0;\n" });
    let reviewCalls = 0;
    const s = new DagScheduler();
    activeRuns.push(s);
    s.startRun({
      cwd: repo,
      goal: "Competing solutions with balanced review auto-repair",
      deliveryPolicy: "select",
      steps: [
        { id: "a", title: "A", goal: "try A", mode: "write" },
        { id: "b", title: "B", goal: "try B", mode: "write" },
      ],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
        isProjectTrusted: true,
        executeTurn: async ({ step, workDir }) => {
          writeFileSync(path.join(workDir, "sol.ts"), `export const x = "${step.id}";\n`);
          return { outcome: "done", assistantText: step.id, usage };
        },
        reviewStep: async () => {
          reviewCalls += 1;
          return reviewCalls === 1
            ? { result: { passed: false, verdict: "FAIL", issues: ["edge case missing"] }, usage }
            : { result: { passed: true, verdict: "PASS", issues: [] }, usage };
        },
      },
    });
    await s.waitForIdle();
    expect(s.getRun()!.status).toBe("paused");
    await s.selectWinner("a");
    await s.waitForIdle();
    const afterRepair = s.getRun()!;
    expect(afterRepair.steps.some((st) => st.id === "integrate-fix-1")).toBe(true);
    expect(afterRepair.selectedWinnerStepId).toBe("integrate-fix-1");
    expect(afterRepair.status).toBe("ready_to_apply");
    expect(afterRepair.steps.find((st) => st.id === "b")?.worktreePath).toBeUndefined();
    await s.discardRun();

    const sKeep = new DagScheduler();
    activeRuns.push(sKeep);
    sKeep.startRun({
      cwd: repo,
      goal: "Fallback to surviving competitor after first winner fails verify",
      deliveryPolicy: "select",
      steps: [
        { id: "a", title: "A", goal: "try A", mode: "write" },
        { id: "b", title: "B", goal: "try B", mode: "write" },
      ],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
        isProjectTrusted: true,
        executeTurn: async ({ step, workDir }) => {
          writeFileSync(path.join(workDir, "sol.ts"), `export const x = "${step.id}";\n`);
          return { outcome: "done", assistantText: step.id, usage };
        },
        reviewStep: async ({ workDir }) => {
          const ok = readFileSync(path.join(workDir, "sol.ts"), "utf8").includes('"b"');
          return ok
            ? { result: { passed: true, verdict: "PASS", issues: [] }, usage }
            : { result: { passed: false, verdict: "FAIL", issues: ["approach a rejected"] }, usage };
        },
      },
    });
    await sKeep.waitForIdle();
    expect(sKeep.getRun()!.status).toBe("paused");
    await sKeep.selectWinner("a");
    await sKeep.waitForIdle();
    expect(sKeep.getRun()!.status).toBe("failed");
    expect(sKeep.getRun()!.steps.find((st) => st.id === "b")?.worktreePath).toBeDefined();
    await sKeep.selectWinner("b");
    await sKeep.waitForIdle();
    expect(sKeep.getRun()!.status).toBe("ready_to_apply");
    expect(sKeep.getRun()!.selectedWinnerStepId).toBe("b");
    expect(sKeep.getRun()!.steps.find((st) => st.id === "a")?.worktreePath).toBeUndefined();
  });
});

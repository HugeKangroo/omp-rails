import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { registerHarnessTools } from "../../src/host/tools.ts";
import { DagScheduler, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import { loadActiveRun } from "../../src/runner/run-store.ts";

const usage = { costUsd: 0, inputTokens: 0, outputTokens: 0 };
const done = { outcome: "done" as const, assistantText: "ok", usage };
const reviewStep = async () => ({ result: { passed: true, verdict: "PASS", issues: [] }, usage });
const originalCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
let root: string, cwd: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rails-session-"));
  cwd = join(root, "project");
  mkdirSync(cwd);
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
});
afterEach(() => {
  if (originalCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = originalCache;
  rmSync(root, { recursive: true, force: true });
});

for (const scopeDir of [undefined, "scope"]) {
  for (const change of ["switch", "late-detach", "late-switch", "stable", "advance"]) {
    test(`check Git identity before writing via ${scopeDir ?? "git"} / ${change}`, async () => {
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
      git("init", "-q", "-b", "first");
      mkdirSync(join(cwd, "scope"));
      writeFileSync(join(cwd, "scope/base"), "base");
      git("add", "scope/base");
      git("commit", "-qm", "base");
      const base = git("rev-parse", "HEAD"), scheduler = new DagScheduler();
      scheduler.startRun({
        cwd, scopeDir, goal: change, applyMode: "auto",
        steps: [{ id: "w", title: "W", goal: "write", mode: "write", review: true }],
        runtime: {
          settings: DEFAULT_SETTINGS, isProjectTrusted: true, canAutoApply: () => true, reviewStep,
          async executeTurn({ workDir }) {
            writeFileSync(join(workDir, scopeDir ? "note" : "scope/note"), "candidate");
            if (change === "switch") git("switch", "-qc", "other");
            if (change === "advance") git("commit", "-qm", "another", "--allow-empty");
            return done;
          },
          onStateChange(run) {
            if (run.status !== "applying") return;
            if (change === "late-detach") git("switch", "--detach", "-q", base);
            if (change === "late-switch") git("switch", "-qc", "other");
          },
        },
      });
      await scheduler.waitForIdle();
      const run = loadActiveRun(cwd)!;
      expect(run.gitBaseline).toEqual("refs/heads/first:" + base);
      expect(run.status).toBe(change === "stable" ? "applied" : "ready_to_apply");
      expect(existsSync(join(cwd, "scope/note"))).toBe(change === "stable");
      if (change !== "stable") expect(run.candidateCommit).toBeTruthy();
    });
  }
}

for (const change of ["answer", "turn", "epoch", "registration", "untrusted", "no-ui", "cwd", "confirm", "answer-confirm"]) {
  test(`re-evaluate live host conditions on answer / ${change}`, async () => {
    const scheduler = new DagScheduler(), tools = new Map<string, any>();
    let trusted = true, calls = 0;
    const clock = { epoch: 1, turn: 1 };
    const ctx = { cwd, hasUI: true, ui: { confirm: async () => true } };
    const fake: Partial<SchedulerRuntime> = {
      launcher: undefined, reviewStep,
      async executeTurn({ workDir }) {
        if (++calls === 1) return { ...done, outcome: "needs_decision", decision: { question: "Name?", askedAt: Date.now() } };
        writeFileSync(join(workDir, "note"), "result");
        if (change === "turn") clock.turn++;
        if (change === "cwd") ctx.cwd = root;
        return done;
      },
    };
    const start = scheduler.startRun.bind(scheduler), answer = scheduler.answerDecision.bind(scheduler);
    scheduler.startRun = input => start({ ...input, runtime: { ...input.runtime, ...fake } });
    scheduler.answerDecision = (id, text, rt, opt) => answer(id, text, { ...rt!, ...fake }, opt);
    const register = () => registerHarnessTools({
      pi: { registerTool: (tool: any) => tools.set(tool.name, tool) }, getScheduler: () => scheduler,
      resolveRepoRoot: () => cwd, resolveTrust: () => trusted, loadSettings: () => DEFAULT_SETTINGS, getTurnState: () => ({ ...clock }),
    });
    register();
    const invoke = async (tool: string, args: object) => {
      await tools.get(tool).execute("trial", args, undefined, undefined, ctx);
      await scheduler.waitForIdle();
    };
    await invoke("dag_run", { goal: change, template: "implement", applyMode: change === "confirm" ? "confirm" : "auto" });
    expect(scheduler.getRun()?.status).toBe("waiting_decision");
    clock.turn++;
    if (change === "epoch") clock.epoch++;
    if (change === "registration") register();
    if (change === "no-ui") ctx.hasUI = false;
    if (change === "untrusted") trusted = false;
    await invoke("dag_control", { action: "answer", answer: "Use note", applyMode: change === "answer-confirm" ? "confirm" : undefined });
    const allowed = change === "answer" || change === "turn";
    expect(loadActiveRun(cwd)?.status).toBe(allowed ? "applied" : "ready_to_apply");
    expect(existsSync(join(cwd, "note"))).toBe(allowed);
  });
}

for (const change of ["same", "new-file", "new-goal", "confirm", "no-link", "revoked", "original-confirm"]) {
  test("extend reuses only the original write goal and approved file range / " + change, async () => {
    const scheduler = new DagScheduler();
    let valid = true, reviews = 0;
    const runtime: SchedulerRuntime = {
      settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true, canAutoApply: () => valid,
      async executeTurn({ step, workDir }) {
        writeFileSync(join(workDir, step.id === "fix" && change === "no-link" ? "other" : "note"), step.id);
        if (step.id === "fix" && change === "new-file") writeFileSync(join(workDir, "extra"), "new");
        return done;
      },
      reviewStep: async () => { reviews++; return reviewStep(); },
    };
    const goal = "finish note";
    scheduler.startRun({
      cwd, goal, applyMode: change === "original-confirm" ? "confirm" : "auto", runtime,
      steps: [{ id: "draft", mode: "write", title: "note", goal, review: false }],
    });
    await scheduler.waitForIdle();
    expect(loadActiveRun(cwd)?.status).toBe("ready_to_apply");
    expect(reviews).toBe(0);
    if (change === "revoked") valid = false;
    scheduler.extendRun([{
      id: "fix", title: "fix", mode: "write", goal: change === "new-goal" ? "replace note" : goal,
      dependsOn: change === "no-link" ? [] : ["draft"], review: true, acceptance: ["note contains the fix"],
    }], runtime, change === "confirm" ? "confirm" : undefined);
    await scheduler.waitForIdle();
    const state = loadActiveRun(cwd)!;
    const shouldAutoApply = ["same", "new-file", "new-goal", "no-link"].includes(change);
    if (shouldAutoApply) {
      expect(state.status).toBe("applied");
      expect(reviews).toBeGreaterThan(0);
    } else if (change === "revoked") {
      expect(state.status).toBe("ready_to_apply");
    } else {
      expect(state.applyMode).toBe("confirm");
      expect(state.status).toBe("ready_to_apply");
    }
    expect(existsSync(join(cwd, "note"))).toBe(shouldAutoApply);
    expect(existsSync(join(cwd, "extra"))).toBe(change === "new-file");
  });
}

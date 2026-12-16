import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { DagScheduler, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import { executeStepTurn } from "../../src/runner/step-executor.ts";
import { runFastVerifyChecks } from "../../src/runner/fast-verify.ts";
import { recordSource } from "../../src/runner/step-evidence.ts";

let base: string, cwd: string, previousCache: string | undefined;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "rails-operation-"));
  cwd = join(base, "example project");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "input"), "user");
  previousCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(base, "cache");
});
afterEach(() => {
  if (previousCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = previousCache;
  rmSync(base, { recursive: true, force: true });
});

const settings = { ...DEFAULT_SETTINGS, mode: "strict_coordinator" as const, rigor: "strict" as const };
const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
for (const kind of ["plain", "clean Git", "dirty Git"]) {
  test(`a separately dispatched action and its checks only touch a disposable copy (${kind})`, async () => {
    mkdirSync(join(cwd, "packages/a/deep"), { recursive: true });
    mkdirSync(join(cwd, "packages/b"));
    writeFileSync(join(cwd, "packages/a/deep/item"), "a");
    writeFileSync(join(cwd, "packages/b/item"), "b");
    if (kind !== "plain") {
      if (kind === "dirty Git") writeFileSync(join(cwd, "input"), "last commit");
      const run = (...args: string[]) => execFileSync("git", args, { cwd });
      run("init", "-q");
      run("add", "input", "packages");
      run("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
      if (kind === "dirty Git") writeFileSync(join(cwd, "input"), "user");
    }
    const scheduler = new DagScheduler();
    const started: string[] = [];
    scheduler.startRun({
      cwd, goal: "inspect", steps: [{
        id: "inspect", title: "inspect", goal: "check working files", mode: "action",
        verify: [
          "cd packages/a && test -s ../b/item",
          "cd 'packages/a/deep' && test -s ../../../input",
          "test \"$(cat input)\" = changed && printf temp > check.tmp",
        ],
      }],
      runtime: {
        settings, isProjectTrusted: true,
        async executeTurn({ workDir }) {
          started.push(workDir);
          expect(workDir).not.toBe(cwd);
          expect(readFileSync(join(workDir, "input"), "utf8")).toBe("user");
          writeFileSync(join(workDir, "input"), "changed");
          return { outcome: "done", assistantText: "Preview ready", usage };
        },
        async reviewStep({ workDir }) {
          expect(readFileSync(join(workDir, "check.tmp"), "utf8")).toBe("temp");
          expect(readFileSync(join(cwd, "input"), "utf8")).toBe("user");
          return { result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage };
        },
      },
    });
    await scheduler.waitForIdle();
    expect(started).toHaveLength(1);
    expect(scheduler.getRun()?.status).toBe("completed");
    expect(scheduler.getRun()?.candidateCommit).toBeUndefined();
    expect(readFileSync(join(cwd, "input"), "utf8")).toBe("user");
    expect(existsSync(join(cwd, "check.tmp"))).toBe(false);
  });
}

const isolatedDir = (layout: string) => layout === "git" ? join(cwd, ".omp-rails", "worktrees", "run", "step") : join(base, "copy");
for (const mode of ["action", "write"] as const) {
  test.each(["git", "cow"])(`${mode} checks execution paths without treating prose as a target (%s)`, async layout => {
    const workDir = isolatedDir(layout);
    const deep = join(workDir, "packages/a/deep");
    mkdirSync(deep, { recursive: true });
    symlinkSync(cwd, join(workDir, "linked"));
    let before!: (event: any) => { block?: boolean } | undefined;
    const pi = { pi: { createAgentSession: async (opts: any) => {
      opts.preloadedPreparedExtensions[0].factory({
        on(event: string, fn: any) { if (event === "tool_call") before = fn; },
      });
      return { session: { prompt: async () => undefined, messages: [{ role: "assistant", content: "ok" }] } };
    } } };
    await executeStepTurn({
      pi, hostCtx: {}, settings, workDir, repoRoot: cwd, isProjectTrusted: true, upstreamSummaries: [],
      step: { id: "act", title: "act", goal: "act", mode, dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
    });
    const denied = (toolName: string, input: unknown) => Boolean(before({ toolName, input })?.block);
    const src = join(cwd, "input");
    expect(denied("edit", { path: src })).toBe(true);
    expect(denied("bash", { command: 'printf x > "' + src + '"' })).toBe(true);
    expect(denied("bash", { command: `printf x > "${join(workDir, "linked/input")}"` })).toBe(true);
    expect(denied("bash", { command: "cp input output", cwd })).toBe(true);
    expect(denied("bash", { command: `cp input "${relative(workDir, src)}"` })).toBe(true);
    expect(denied("bash", { command: `cd packages/a/deep && cp item "${relative(deep, src)}"` })).toBe(true);
    expect(denied("bash", { command: "cd packages/a && bun test ../b/foo.test.ts" })).toBe(false);
    expect(denied("bash", { command: "cd sub && cat ../package.json" })).toBe(false);
    expect(denied("bash", { command: "git log -1 -- .." })).toBe(false);
    expect(denied("bash", { command: "cat ../../../input", cwd: deep })).toBe(false);
    expect(denied("eval", { cells: [{ code: 'import "../shared/foo.ts"' }] })).toBe(false);
    expect(denied("eval", { cells: [{ code: 'open("' + src + '", "w")' }] })).toBe(true);
    expect(denied("mcp_send", { body: `See "${src}"`, message: src, args: { body: src } })).toBe(false);
    expect(denied("mcp_write_file", { path: src })).toBe(true);
    expect(denied("read", { path: src })).toBe(false);
    expect(denied("need_decision", { question: "Missing " + src })).toBe(false);
    expect(denied("browser", { url: "https://example.invalid" + encodeURI(src) })).toBe(false);
    expect(denied("bash", { command: "bun test", cwd: workDir })).toBe(false);
    expect(denied("bash", { command: 'cat "' + join(workDir, "input") + '"' })).toBe(false);
    if (mode === "write") {
      expect(denied("edit", { path: "linked/input" })).toBe(true);
      expect(denied("write", { path: "README.md", content: "Source " + src })).toBe(false);
    }
  });
}

test.each(["git", "cow"])("both supplemental and configured checks preflight original paths before executing the batch (%s)", async layout => {
  const work = isolatedDir(layout);
  const deep = join(work, "packages/a/deep");
  mkdirSync(deep, { recursive: true });
  const original = join(cwd, "input");
  for (const configured of [true, false]) {
    const command = configured ? `cd packages/a/deep && printf changed > "${relative(deep, original)}"` : `printf changed > "${original}"`;
    const result = await runFastVerifyChecks({
      cwd: work, configCwd: cwd, isProjectTrusted: true, changedFiles: ["input"],
      extraCommands: configured ? ["touch started"] : ["touch started", command],
      rules: configured ? [{ id: "project", command, timeoutSec: 5 }] : [],
    });
    expect(result.failed?.configError).toBe(true);
    expect(result.ran).toEqual([]);
    expect(existsSync(join(work, "started"))).toBe(false);
    expect(readFileSync(join(cwd, "input"), "utf8")).toBe("user");
  }
});

for (const side of ["original", "copy"]) {
  test(`resuming review refuses a newly linked source in the ${side} without replaying the operation`, async () => {
    const scheduler = new DagScheduler();
    const calls: string[] = [];
    const runtime: SchedulerRuntime = {
      settings: { ...settings, maxCostUsd: 0.1 }, isProjectTrusted: true,
      async executeTurn({ workDir, step }) {
        calls.push("execute");
        recordSource(step, workDir, "input");
        return { outcome: "done", assistantText: "Measured", usage: { ...usage, costUsd: 0.1 } };
      },
      async reviewStep() {
        calls.push("review");
        return { result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage };
      },
    };
    scheduler.startRun({
      cwd, goal: "Check input", runtime,
      steps: [{ id: "act", title: "inspect", goal: "measure", mode: "action", verify: ["test -s input"], review: true }],
    });
    await scheduler.waitForIdle();
    const run = scheduler.getRun()!;
    expect(run.budgetPaused).toBe(true);
    const target = join(side === "original" ? cwd : run.steps[0]!.worktreePath!, "input");
    const outside = join(base, "outside");
    writeFileSync(outside, "untouched");
    rmSync(target);
    symlinkSync(outside, target);
    await scheduler.answerDecision("", "continue", runtime, { budgetDecision: "continue", newMaxCostUsd: 1 });
    await scheduler.waitForIdle();
    expect(calls).toEqual(["execute"]);
    expect(scheduler.getRun()?.steps[0]?.error).toContain("续审前无法核对");
    expect(readFileSync(outside, "utf8")).toBe("untouched");
  });
}

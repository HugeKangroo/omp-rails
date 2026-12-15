import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { registerHarnessTools } from "../../src/host/tools.ts";
import { DagScheduler, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import { computeVerifyConfigHash } from "../../src/runner/fast-verify.ts";
import { loadActiveRun } from "../../src/runner/run-store.ts";

const usage = { costUsd: 0, inputTokens: 0, outputTokens: 0 };
const command = "test ! -e draft.txt && test -s final.txt";
let root: string, cwd: string, previous: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rails-grant-"));
  previous = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
  cwd = join(root, "work");
  mkdirSync(cwd);
});
afterEach(() => {
  if (previous === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = previous;
  rmSync(root, { recursive: true, force: true });
});

function harness(decide: () => boolean, run: NonNullable<SchedulerRuntime["executeTurn"]>, maxCostUsd = 0) {
  const tools = new Map<string, any>(), scheduler = new DagScheduler();
  const context = { cwd, hasUI: true, isProjectTrusted: true, ui: { confirm: decide } };
  const clock = { epoch: 1, turn: 1 };
  const start = scheduler.startRun.bind(scheduler);
  const fakeModel: Partial<SchedulerRuntime> = {
    launcher: undefined, executeTurn: run, reviewStep: async () => ({ result: { passed: true, verdict: "PASS", issues: [] }, usage }),
  };
  scheduler.startRun = (input) => start({ ...input, runtime: { ...input.runtime, ...fakeModel } });
  registerHarnessTools({
    pi: { registerTool: (t: any) => tools.set(t.name, t) }, getScheduler: () => scheduler, resolveRepoRoot: () => cwd,
    resolveTrust: (ctx) => ctx.isProjectTrusted, loadSettings: () => ({ ...DEFAULT_SETTINGS, maxCostUsd }),
    getTurnState: () => ({ ...clock }),
  });
  const call = async (name: string, params: object) => {
    const res = await tools.get(name).execute("test", params, undefined, undefined, context);
    await scheduler.waitForIdle();
    return res.content[0].text as string;
  };
  return { call, context, clock, scheduler };
}

for (const mode of ["default", "confirm", "headless", "loseUI", "loseTrust", "newPrompt", "branch", "allow"]) {
  test("automatic delivery requires current host permission — " + mode, async () => {
    let dialogs = 0;
    const { context, clock, call } = harness(() => { dialogs++; return mode !== "confirm"; }, async ({ workDir }) => {
      writeFileSync(join(workDir, "note.txt"), "new");
      if (mode === "loseUI") context.hasUI = false;
      if (mode === "loseTrust") context.isProjectTrusted = false;
      if (mode === "newPrompt") clock.turn++;
      if (mode === "branch") clock.epoch++;
      return { outcome: "done", assistantText: "done", usage };
    });
    if (mode === "headless") context.hasUI = false;
    await call("dag_run", { goal: "Update note", template: "implement", applyMode: mode === "default" ? undefined : mode === "confirm" ? "confirm" : "auto" });
    const disk = loadActiveRun(cwd)!;
    const allowed = ["allow", "default", "newPrompt"].includes(mode);
    expect(dialogs).toBe(0);
    expect(disk.applyMode).toBe(allowed ? "auto" : "confirm");
    expect(disk.status).toBe(allowed ? "applied" : "ready_to_apply");
    expect(existsSync(join(cwd, "note.txt"))).toBe(allowed);
  });
}

for (const stop of ["none", "cancel", "budget"]) {
  test("a top-level command follows the final document, never the partial draft — " + stop, async () => {
    const { call, scheduler } = harness(() => true, async ({ step, workDir }) => {
      if (step.id === "draft") writeFileSync(join(workDir, "draft.txt"), "draft");
      else if (stop === "cancel") return {
        outcome: "needs_decision", decision: { question: "Ready?", askedAt: Date.now() }, assistantText: "wait", usage,
      };
      else renameSync(join(workDir, "draft.txt"), join(workDir, "final.txt"));
      return { outcome: "done", assistantText: "done", usage: { ...usage, costUsd: 0.06 } };
    }, stop === "budget" ? 0.05 : 0);
    await call("dag_run", { goal: "Final version only", applyMode: "auto", verify: [command], steps: [
      { id: "draft", mode: "write", title: "Draft", goal: "Prepare draft" },
      { id: "final", mode: "write", title: "Finalize", goal: "Publish final", dependsOn: ["draft"] },
    ] });
    if (stop === "cancel") await call("dag_control", { action: "cancel", stepId: "final" });
    if (stop === "budget") await call("dag_control", { action: "answer", answer: "停止并保留已完成结果" });
    const disk = loadActiveRun(cwd)!;
    expect(disk.verify).toEqual([command]);
    expect(disk.steps[0]!.verify).toBeUndefined();
    expect(disk.steps[1]!.verify).toEqual([command]);
    expect(existsSync(join(cwd, "draft.txt"))).toBe(false);
    if (stop === "none") {
      expect(disk.status).toBe("applied");
      expect(disk.integratedVerifyRuns).toMatchObject([{ command, exitCode: 0 }]);
      expect(await call("dag_control", { action: "status" })).toContain("integratedVerify=verify-1:0");
      expect(readFileSync(join(cwd, "final.txt"), "utf8")).toBe("draft");
    } else {
      expect(disk.status).toBe("failed");
      expect(disk.steps[0]!.commitSha).toBeTruthy();
      expect(scheduler.previewApply(true).preview).toBeNull();
      expect(existsSync(join(cwd, "final.txt"))).toBe(false);
      expect((await call("dag_apply", { action: "apply" }))).toContain("写回失败");
    }
  });
}

test("the verification signature preserves order, multiplicity and trust", () => {
  const a = "test -d .", b = "test -s a.txt";
  const hash = (xs: string[], trusted = true) => computeVerifyConfigHash(cwd, trusted, "balanced", xs);
  expect(new Set([hash([a, b]), hash([b, a]), hash([a, a, b]), hash([a, b], false)]).size).toBe(4);
  expect(hash([a, b])).toBe(hash([" " + a, b + " "]));
});

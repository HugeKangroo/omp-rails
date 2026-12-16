import { $ } from "bun";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import type { StepInput } from "../../src/core/types.ts";
import { DagScheduler, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import type { StepTurnRequest } from "../../src/runner/step-prompt.ts";

const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
const done = { outcome: "done", assistantText: "Complete", usage } as const;
const publish: StepInput = { id: "publish", title: "Publish", goal: "Publish release 42 once", mode: "action", retryable: false };
let root: string, cwd: string, previousCache: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rails-preconditions-"));
  cwd = join(root, "project");
  mkdirSync(cwd);
  previousCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
});
afterEach(() => {
  if (previousCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = previousCache;
  rmSync(root, { recursive: true, force: true });
});

async function run(steps: StepInput[], executeTurn: NonNullable<SchedulerRuntime["executeTurn"]>) {
  const scheduler = new DagScheduler();
  scheduler.startRun({
    cwd, goal: "Check release 42", steps,
    runtime: {
      settings: DEFAULT_SETTINGS, isProjectTrusted: true, executeTurn,
      async reviewStep() { return { result: { passed: true, verdict: "PASS", issues: [] }, usage }; },
    },
  });
  await scheduler.waitForIdle();
  return scheduler.getRun()!;
}

function acknowledgeRequest({ step, onExternalSideEffect }: StepTurnRequest) {
  const call = { toolName: step.id, callId: step.id + "-42" };
  onExternalSideEffect!({ ...call, phase: "start" });
  onExternalSideEffect!({ ...call, phase: "result", receipt: "Request accepted" });
}

for (const compatible of [false, true]) {
  test(`a separate check of both merged versions gates publication, compatible=${compatible}`, async () => {
    const check = "cmp -s client.version server.version";
    const submissions: string[][] = [];
    const result = await run([
      { id: "client", title: "Client", goal: "Set client version", mode: "write", verify: ["test -s client.version"] },
      { id: "server", title: "Server", goal: "Set server version", mode: "write", verify: ["test -s server.version"] },
      { id: "check", title: "Check", goal: "Compare versions", mode: "action", dependsOn: ["client", "server"], handoff: { verify: [check] } },
      { ...publish, dependsOn: ["check"] },
    ], async input => {
      const { step, workDir } = input;
      if (step.mode === "write") {
        writeFileSync(join(workDir, step.id + ".version"), step.id === "server" && !compatible ? "v2" : "v1");
      } else if (step.id === "publish") {
        submissions.push(["client", "server"].map(id => readFileSync(join(workDir, id + ".version"), "utf8")));
        acknowledgeRequest(input);
      }
      return done;
    });
    expect(result.steps.slice(0, 2).map(s => s.status)).toEqual(["passed", "passed"]);
    expect(result.steps[2]!.verifyRuns).toContainEqual(expect.objectContaining({ command: check, exitCode: compatible ? 0 : 1 }));
    expect(submissions).toEqual(compatible ? [["v1", "v1"]] : []);
    expect(result.steps[3]!.status).toBe(compatible ? "passed" : "skipped");
  });
}

for (const outcome of ["claim only", "request accepted", "published"]) {
  test(`notification waits for an independent release lookup, outcome=${outcome}`, async () => {
    const registry = join(root, "published");
    writeFileSync(registry, "release-41\n");
    const check = `grep -qx release-42 ${$.escape(registry)}`;
    let submissions = 0, notifications = 0;
    const result = await run([
      { ...publish, handoff: { verify: [check] } },
      { id: "notify", title: "Notify", goal: "Notify consumers", mode: "action", retryable: false, dependsOn: ["publish"] },
    ], async input => {
      if (input.step.id === "notify") {
        notifications++;
        acknowledgeRequest(input);
        return done;
      }
      if (outcome !== "claim only" && !input.readOnlyRepair) {
        submissions++;
        acknowledgeRequest(input);
        if (outcome === "published") writeFileSync(registry, "release-42\n");
      }
      return { ...done, assistantText: "Release 42 published" };
    });
    const published = outcome === "published";
    expect(result.steps[0]!.verifyRuns).toContainEqual(expect.objectContaining({ command: check, exitCode: published ? 0 : 1 }));
    expect(submissions).toBe(outcome === "claim only" ? 0 : 1);
    expect(notifications).toBe(published ? 1 : 0);
    if (published) expect(result.status).toBe("completed");
    else expect(result.steps[0]!.status).not.toBe("passed");
  });
}

test("a local version lookup can answer without a submission receipt", async () => {
  writeFileSync(join(cwd, "version"), "v1");
  const result = await run([
    { id: "lookup", title: "Lookup", goal: "Which version is installed?", mode: "action" },
  ], async ({ workDir }) => ({ ...done, assistantText: readFileSync(join(workDir, "version"), "utf8") }));
  expect(result.status).toBe("completed");
  expect(result.steps[0]!.summary).toBe("v1");
});

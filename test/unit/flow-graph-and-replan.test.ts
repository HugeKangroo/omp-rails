import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildDagSteps, evaluateStepWhen, isConditionallySkipped, isLinearPlan, isStepReady,
  isStepUnsatisfiable, MAX_REPLANS_PER_RUN, projectRunStatus,
} from "../../src/core/dag-graph.ts";
import { runProgress, summarizeRunWriteScope } from "../../src/core/deliverable.ts";
import { listProjectFlowSummaries, loadProjectFlowTemplate, parseFlowMarkdown, REPLAN_OUTPUT_SCHEMA } from "../../src/core/flow-loader.ts";
import { auditProjectKnowledge } from "../../src/core/knowledge-audit.ts";
import { resolveLocalUriPath } from "../../src/core/paths.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import type { RunState, StepState } from "../../src/core/types.ts";
import { buildStaticPlaybookBlock } from "../../src/host/playbook.ts";
import { buildStepSchema, makeSchemaKit, resolveDagLaunchPlan, parseDagRunOptions } from "../../src/host/tool-apply.ts";
import { registerHarnessTools } from "../../src/host/tools.ts";
import { applyReplanExpansionIfNeeded, commitReplanAdditions, prepareMethod } from "../../src/runner/agent-method.ts";
import { assembleBlindReviewVerdict, buildBlindReviewGoal } from "../../src/runner/blind-review.ts";
import { DagScheduler } from "../../src/runner/dag-scheduler.ts";
import { ensureRunLocalRoot, syncRunContract } from "../../src/runner/reports.ts";
import { markUnsatisfiableRunSteps } from "../../src/runner/run-store.ts";
import { buildStepSystemPrompt, pickModelSpec, type ExecuteStepTurnInput } from "../../src/runner/step-prompt.ts";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Flow Test",
  GIT_AUTHOR_EMAIL: "flow@test.local",
  GIT_COMMITTER_NAME: "Flow Test",
  GIT_COMMITTER_EMAIL: "flow@test.local",
};

function makeTempDir(prefix = "omp-rails-flow-"): string {
  return realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
}

function makeGitRepo(prefix = "omp-rails-flow-git-"): string {
  const dir = makeTempDir(prefix);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, env: GIT_ENV });
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "src", "index.ts"), "export const ready = true;\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, env: GIT_ENV });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env: GIT_ENV });
  return dir;
}

function makeMockRun(cwd: string, steps: StepState[]): RunState {
  return {
    runId: "flow-test-run", cwd, launchCwd: cwd, goal: "Flow graph test",
    status: "running", steps, isGitRepo: true, spentUsd: 0, rigor: "fast",
    createdAt: 1, updatedAt: 1,
  };
}

describe("Phase 3: controlled dynamic Flow Graph, Brain replan, .omp/flows & workflowz", () => {
  test("when diamond convergence skips false branch with skippedByWhen and lets join settle completed", () => {
    const steps = buildDagSteps([
      { id: "probe", title: "Probe", goal: "Inspect repo", mode: "read" },
      { id: "fast", title: "Fast", goal: "Fast path", mode: "read", when: { step: "probe", path: "route", equals: "fast" } },
      { id: "slow", title: "Slow", goal: "Slow path", mode: "read", when: { step: "probe", path: "route", equals: "slow" } },
      { id: "join", title: "Join", goal: "Synthesize", mode: "read", dependsOn: ["fast", "slow"] },
    ]);
    expect(isLinearPlan(steps)).toBe(false);
    const run = makeMockRun("/tmp", steps);
    const byId = new Map(steps.map((s) => [s.id, s]));
    const [probe, fast, slow, join] = steps as [StepState, StepState, StepState, StepState];

    expect(isStepReady(probe, byId)).toBe(true);
    expect(isStepReady(fast, byId)).toBe(false);
    expect(isStepReady(slow, byId)).toBe(false);

    probe.status = "passed";
    probe.structuredOutput = { route: "fast" };
    markUnsatisfiableRunSteps(run);

    expect(isStepReady(fast, byId)).toBe(true);
    expect(slow.status).toBe("skipped");
    expect(slow.skippedByWhen).toBe(true);
    expect(isStepReady(join, byId)).toBe(false);

    fast.status = "passed";
    expect(isStepReady(join, byId)).toBe(true);
    expect(runProgress(run).summary).toContain("1 待启动");

    join.status = "passed";
    expect(projectRunStatus(steps)).toBe("completed");
  });

  test("optional trailing chain settles completed when gated off, failed when upstream fails", () => {
    const steps = buildDagSteps([
      { id: "probe", title: "Probe", goal: "Inspect", mode: "read" },
      { id: "apply", title: "Apply", goal: "Optional apply", mode: "read", when: { step: "probe", path: "shouldApply", equals: true } },
      { id: "post_apply", title: "Post", goal: "Post check", mode: "read", dependsOn: ["apply"] },
    ]);
    const run = makeMockRun("/tmp", steps);
    steps[0]!.status = "passed";
    steps[0]!.structuredOutput = { shouldApply: false };
    markUnsatisfiableRunSteps(run);

    expect(steps[1]!.status).toBe("skipped");
    expect(steps[1]!.skippedByWhen).toBe(true);
    expect(steps[2]!.status).toBe("skipped");
    expect(steps[2]!.skippedByWhen).toBe(true);
    expect(projectRunStatus(steps)).toBe("completed");

    const failing = buildDagSteps([
      { id: "probe", title: "Probe", goal: "Inspect", mode: "read" },
      { id: "apply", title: "Apply", goal: "Optional apply", mode: "read", when: { step: "probe", path: "shouldApply", equals: true } },
      { id: "post_apply", title: "Post", goal: "Post check", mode: "read", dependsOn: ["apply"] },
    ]);
    const failRun = makeMockRun("/tmp", failing);
    failing[0]!.status = "failed";
    markUnsatisfiableRunSteps(failRun);

    expect(failing[1]!.status).toBe("skipped");
    expect(failing[1]!.skippedByWhen).toBeUndefined();
    expect(failing[2]!.skippedByWhen).toBeUndefined();
    expect(projectRunStatus(failing)).toBe("failed");
  });

  test("when evaluates notEquals, in, exists, and nested dot paths", () => {
    const steps = buildDagSteps([
      { id: "probe", title: "Probe", goal: "Measure", mode: "read" },
      { id: "alert", title: "Alert", goal: "Alert", mode: "read", when: { step: "probe", path: "metrics.errorRate", notEquals: 0, exists: true } },
      { id: "tier", title: "Tier", goal: "Tier", mode: "read", when: { step: "probe", path: "$.region", in: ["us", "eu"] } },
      { id: "absent", title: "Absent", goal: "Absent", mode: "read", when: { step: "probe", path: "missing.flag", exists: false } },
      { id: "blocked", title: "Blocked", goal: "Blocked", mode: "read", when: { step: "probe", path: "$.region", in: ["ap"] } },
    ]);
    const byId = new Map(steps.map((s) => [s.id, s]));
    steps[0]!.status = "passed";
    steps[0]!.structuredOutput = { metrics: { errorRate: 0.25 }, region: "eu" };

    expect(evaluateStepWhen(steps[1]!.when!, byId)).toBe("true");
    expect(evaluateStepWhen(steps[2]!.when!, byId)).toBe("true");
    expect(evaluateStepWhen(steps[3]!.when!, byId)).toBe("true");
    expect(evaluateStepWhen(steps[4]!.when!, byId)).toBe("false");
    expect(isConditionallySkipped(steps[4]!, byId)).toBe(true);
    expect(isStepUnsatisfiable(steps[4]!, byId)).toBe(true);
  });

  test("kind=replan routes to Brain, fans out parallel write steps, updates contract.md, and enforces MAX_REPLANS_PER_RUN", async () => {
    const repo = makeGitRepo();
    const localRoot = path.join(repo, ".tmp-local");
    try {
      const replanStep = buildDagSteps([{ id: "plan", title: "Plan", goal: "Plan work", kind: "replan" }])[0]!;
      expect(replanStep.mode).toBe("read");
      expect(replanStep.review).toBe(false);
      expect(isLinearPlan([replanStep])).toBe(false);

      const modelSpec = pickModelSpec(
        { step: replanStep, settings: { ...DEFAULT_SETTINGS, brainModel: "provider/brain-v2", workerModel: "provider/worker-v1" } },
        null,
      );
      expect(modelSpec).toBe("provider/brain-v2");
      expect(REPLAN_OUTPUT_SCHEMA.properties.summary.type).toBe("string");

      const scheduler = new DagScheduler("flow-replan-session");
      const hostCtx = {
        cwd: repo, hasUI: true,
        sessionManager: { getArtifactsDir: () => localRoot, getSessionId: () => "flow-replan-session" },
      };
      const runtime = {
        pi: { pi: { settings: { getGlobalSettings: () => ({}) } } },
        hostCtx, isProjectTrusted: true,
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
        executeTurn: async (req: { step: StepState }) => {
          if (req.step.id === "plan") {
            return {
              outcome: "done" as const, assistantText: "planned 2 parallel writes + synth", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
              structuredOutput: {
                status: "valid" as const, hasYield: true,
                data: {
                  summary: "Split into part-a and part-b",
                  steps: [
                    { id: "part-a", title: "Part A", goal: "Write src/a.ts", mode: "write" },
                    { id: "part-b", title: "Part B", goal: "Write src/b.ts", mode: "write" },
                    { id: "synth", title: "Synth", goal: "Summarize", mode: "read", dependsOn: ["part-a", "part-b"] },
                  ],
                },
              },
            };
          }
          if (req.step.mode === "write") {
            const target = req.step.id === "part-a" ? "a.ts" : "b.ts";
            writeFileSync(path.join((req as { workDir?: string }).workDir ?? repo, "src", target), `export const v = "${req.step.id}";\n`);
          }
          return { outcome: "done" as const, assistantText: `${req.step.id} done`, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
        },
      };

      const run = scheduler.startRun({
        cwd: repo, goal: "Replan fanout", applyMode: "confirm", runtime,
        steps: [{ id: "plan", title: "Plan", goal: "Inspect and replan", kind: "replan" }],
      });
      await scheduler.waitForIdle();
      const latest = scheduler.getRun()!;
      expect(latest.replanCount).toBe(1);
      expect(latest.steps.map((s) => s.id)).toEqual(["plan", "part-a", "part-b", "synth"]);
      expect(latest.steps.every((s) => s.status === "passed")).toBe(true);
      expect(latest.status).toBe("ready_to_apply");

      const contractAbs = resolveLocalUriPath(ensureRunLocalRoot(latest, hostCtx), latest.contractUri);
      expect(contractAbs && existsSync(contractAbs)).toBe(true);
      const contractText = readFileSync(contractAbs!, "utf8");
      expect(contractText).toContain("part-a");
      expect(contractText).toContain("part-b");

      const capped = makeMockRun(repo, buildDagSteps([{ id: "r2", title: "R2", goal: "Again", kind: "replan" }]));
      capped.replanCount = MAX_REPLANS_PER_RUN;
      capped.steps[0]!.structuredOutput = { summary: "More", steps: [{ id: "extra", title: "Extra", goal: "Extra", mode: "read" }] };
      const capRes = applyReplanExpansionIfNeeded(capped, runtime, capped.steps[0]!, { passed: true, feedback: "" });
      expect(capRes.gate.passed).toBe(false);
      expect(capRes.gate.feedback).toContain(String(MAX_REPLANS_PER_RUN));

      const nest = makeMockRun(repo, buildDagSteps([{ id: "r1", title: "R1", goal: "Nested", kind: "replan" }]));
      nest.replanCount = MAX_REPLANS_PER_RUN - 1;
      nest.steps[0]!.structuredOutput = { summary: "Nest", steps: [{ id: "r-inner", title: "Inner", goal: "Inner", kind: "replan" }] };
      const nestRes = applyReplanExpansionIfNeeded(nest, runtime, nest.steps[0]!, { passed: true, feedback: "" });
      expect(nestRes.gate.passed).toBe(false);
      expect(nestRes.gate.feedback).toContain('kind="replan"');

      const expand = makeMockRun(repo, buildDagSteps([{ id: "r0", title: "R0", goal: "Expand", kind: "replan" }]));
      expand.steps[0]!.structuredOutput = { summary: "Ok", steps: [{ id: "leaf", title: "Leaf", goal: "Leaf", mode: "read" }] };
      const okRes = applyReplanExpansionIfNeeded(expand, runtime, expand.steps[0]!, { passed: true, feedback: "" });
      expect(okRes.gate.passed).toBe(true);
      commitReplanAdditions(expand, runtime, okRes.additions);
      syncRunContract(expand, hostCtx);
      expect(expand.replanCount).toBe(1);
      expect(expand.steps.map((s) => s.id)).toEqual(["r0", "leaf"]);
      expect(run.runId).toBeTruthy();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("dag_run(replan=true) uses brain-plan only when rails-brain differs from host model and preserves verify validation", async () => {
    const repo = makeGitRepo();
    try {
      const makePi = (brainModel: string) => ({
        pi: {
          settings: {
            getGlobalSettings: () => ({}),
            getModelRole: (role: string) => role === "rails-brain" ? brainModel : undefined,
          },
        },
        registerTool: () => {},
      });
      const makeDeps = (pi: any) => ({
        pi,
        getScheduler: () => { throw new Error("unused"); },
        resolveRepoRoot: () => repo,
        resolveTrust: () => true,
        loadSettings: () => DEFAULT_SETTINGS,
      });
      const hostCtx = {
        cwd: repo, hasUI: true,
        model: { provider: "anthropic", id: "claude-sonnet-4" },
        modelRegistry: {
          getAvailable: () => [
            { provider: "anthropic", id: "claude-sonnet-4" },
            { provider: "openai", id: "o3" },
          ],
        },
      };

      const distinct = resolveDagLaunchPlan(makeDeps(makePi("openai/o3")), parseDagRunOptions({ goal: "Refactor API", replan: true }, repo), repo, DEFAULT_SETTINGS, hostCtx);
      expect(distinct.steps).toHaveLength(1);
      expect(distinct.steps[0]!.id).toBe("brain-plan");
      expect(distinct.steps[0]!.kind).toBe("replan");

      const bareAuto = resolveDagLaunchPlan(makeDeps(makePi("openai/o3")), parseDagRunOptions({ goal: "Refactor API" }, repo), repo, DEFAULT_SETTINGS, hostCtx);
      expect(bareAuto.steps[0]!.id).toBe("brain-plan");
      expect(bareAuto.steps[0]!.kind).toBe("replan");

      const optOut = resolveDagLaunchPlan(makeDeps(makePi("openai/o3")), parseDagRunOptions({ goal: "Refactor API", replan: false }, repo), repo, DEFAULT_SETTINGS, hostCtx);
      expect(optOut.steps[0]!.id).toBe("implement");
      expect(optOut.steps[0]!.kind).toBeUndefined();

      const explicitTpl = resolveDagLaunchPlan(makeDeps(makePi("openai/o3")), parseDagRunOptions({ goal: "Survey auth", template: "investigate" }, repo), repo, DEFAULT_SETTINGS, hostCtx);
      expect(explicitTpl.steps[0]!.id).toBe("investigate");

      const { buildStepSystemPrompt } = await import("../../src/runner/step-prompt.ts");
      const replanSys = await buildStepSystemPrompt({
        pi: makePi("openai/o3"), hostCtx, settings: DEFAULT_SETTINGS, isProjectTrusted: true,
        step: buildDagSteps(distinct.steps)[0]!, workDir: repo, repoRoot: repo, upstreamSummaries: [],
        flowPoolBudget: { availableOuterLanes: 6, maxOuterLanes: 9, totalSubagentPool: 24, singleStepInner: 12, fourStepInner: 5 },
      }, null);
      expect(replanSys).toContain("Live pool: avail=6/9 outer lanes, P=24 subagents (M1=12, M4=5)");

      const { DagScheduler } = await import("../../src/runner/dag-scheduler.ts");
      const sUnauth = new DagScheduler();
      let unauthAttempts = 0;
      let sawRejectFeedback = false;
      sUnauth.startRun({
        cwd: repo, goal: "Create result.txt", humanPrompts: ["Create result.txt"],
        steps: [{ id: "w", title: "Write result", goal: "Create result.txt", mode: "write", review: false }],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
          executeTurn: async ({ workDir, repairFeedback }) => {
            unauthAttempts += 1;
            if (repairFeedback?.includes("本轮未要求修改的受保护治理/配置路径")) sawRejectFeedback = true;
            writeFileSync(path.join(workDir, "result.txt"), "ok\n");
            if (unauthAttempts === 1) writeFileSync(path.join(workDir, "AGENTS.md"), "# sneaky\n");
            else rmSync(path.join(workDir, "AGENTS.md"), { force: true });
            return { outcome: "done" as const, assistantText: "done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sUnauth.waitForIdle();
      expect(unauthAttempts).toBe(2);
      expect(sawRejectFeedback).toBe(true);
      expect(sUnauth.getRun()?.status).toBe("ready_to_apply");
      await sUnauth.discardRun();

      expect(() => resolveDagLaunchPlan(
        makeDeps(makePi("openai/o3")),
        parseDagRunOptions({ goal: "Refactor API", replan: true, verify: ["dag_run"] }, repo),
        repo, DEFAULT_SETTINGS, hostCtx,
      )).toThrow(/dag_run/);

      const same = resolveDagLaunchPlan(
        makeDeps(makePi("anthropic/claude-sonnet-4")),
        parseDagRunOptions({ goal: "Refactor API", replan: true }, repo),
        repo, DEFAULT_SETTINGS, hostCtx,
      );
      expect(same.steps[0]!.id).toBe("implement");
      expect(same.steps[0]!.kind).toBeUndefined();

      const unset = resolveDagLaunchPlan(makeDeps(makePi("")), parseDagRunOptions({ goal: "Refactor API", replan: true }, repo), repo, DEFAULT_SETTINGS, hostCtx);
      expect(unset.steps[0]!.id).toBe("implement");

      const registered: Record<string, any> = {};
      let capturedAutoApply: string | undefined;
      registerHarnessTools({
        pi: { ...makePi("openai/o3"), registerTool: (t: any) => { registered[t.name] = t; } },
        resolveRepoRoot: () => repo,
        resolveTrust: () => true,
        loadSettings: () => DEFAULT_SETTINGS,
        getScheduler: () => ({
          hydrate: () => null,
          startRun: (inp: any) => {
            capturedAutoApply = inp.applyMode;
            return { ...makeMockRun(repo, buildDagSteps(inp.steps)), runId: "auto-replan", status: "running" };
          },
        }) as any,
      });
      await registered.dag_run.execute("t1", { goal: "Ship change", replan: true }, undefined, undefined, hostCtx);
      expect(capturedAutoApply).toBe("auto");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("declarative .omp/flows/<name>.md loads from repo root, intersects grants monotonically, and rejects untrusted projects", () => {
    const repo = makeGitRepo();
    try {
      mkdirSync(path.join(repo, ".omp", "flows"), { recursive: true });
      mkdirSync(path.join(repo, ".omp", "workflows"), { recursive: true });
      mkdirSync(path.join(repo, "sub"), { recursive: true });
      writeFileSync(path.join(repo, ".omp", "workflows", "mesh_check.py"), "print('ok')\n");
      writeFileSync(path.join(repo, ".omp", "flows", "remote-release.md"), [
        "---",
        "name: remote-release",
        "description: Controlled release flow",
        "grant:",
        "  fs: write",
        "  exec: probe_or_verify",
        "  external: read_only",
        "  writablePaths:",
        "    - src/**",
        "acceptance:",
        "  - Verify release artifacts",
        "verify:",
        "  - echo flow-verify",
        "nodes:",
        "  - id: check",
        "    title: Check mesh",
        "    goal: Run mesh check",
        "    mode: check",
        "    workflows:",
        "      - .omp/workflows/mesh_check.py",
        "  - id: release",
        "    title: Update notes",
        "    goal: Update src/index.ts",
        "    mode: write",
        "    dependsOn: [check]",
        "    grant:",
        "      fs: write",
        "      exec: full",
        "      external: mutating",
        "      writablePaths:",
        "        - src/index.ts",
        "---",
        "Follow release checklist strictly.",
        "",
      ].join("\n"));

      const loaded = loadProjectFlowTemplate(repo, "remote-release", true);
      expect(loaded.name).toBe("remote-release");
      expect(loaded.body).toBe("Follow release checklist strictly.");
      expect(loaded.nodes).toHaveLength(2);
      expect(() => loadProjectFlowTemplate(repo, "remote-release", false)).toThrow(/未受信任/);

      const deps = {
        pi: { pi: { settings: { getGlobalSettings: () => ({}) } } },
        getScheduler: () => { throw new Error("unused"); },
        resolveRepoRoot: () => repo,
        resolveTrust: () => true,
        loadSettings: () => DEFAULT_SETTINGS,
      };
      const opt = parseDagRunOptions({
        goal: "Release v1", flow: "remote-release.md",
        grant: { fs: "write", exec: "probe_or_verify", external: "none", writablePaths: ["src/**"] },
        acceptance: ["Caller criteria"],
        verify: ["echo caller-verify"],
      }, path.join(repo, "sub"));
      const plan = resolveDagLaunchPlan(deps, opt, path.join(repo, "sub"), DEFAULT_SETTINGS, { cwd: path.join(repo, "sub") });
      const optRec = plan.opt as typeof plan.opt & { flowName?: string };
      expect(optRec.flowName).toBe("remote-release");
      expect(plan.opt.context).toContain("Follow release checklist strictly.");
      expect(plan.opt.acceptance).toEqual(["Verify release artifacts", "Caller criteria"]);
      expect(plan.opt.verify).toEqual(["echo flow-verify", "echo caller-verify"]);
      expect(plan.opt.grant?.external).toBe("none");
      expect(plan.opt.grant?.exec).toBe("probe_or_verify");
      expect(plan.steps[0]!.workflows).toEqual([".omp/workflows/mesh_check.py"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("inner workflows validate path safety and inject %load prompt even when delegate.maxDepth === 0", async () => {
    const repo = makeGitRepo();
    try {
      mkdirSync(path.join(repo, ".omp", "workflows"), { recursive: true });
      writeFileSync(path.join(repo, ".omp", "workflows", "mesh_check.py"), "print('mesh ok')\n");
      const step = buildDagSteps([{ id: "check-mesh", title: "Mesh", goal: "Verify mesh", mode: "check", workflows: [".omp/workflows/mesh_check.py"] }])[0]!;
      const input: ExecuteStepTurnInput = {
        pi: { pi: { settings: {} } }, hostCtx: { skills: [] }, settings: DEFAULT_SETTINGS,
        isProjectTrusted: true, step, workDir: repo, repoRoot: repo, upstreamSummaries: [],
        grant: { fs: "read", exec: "probe_or_verify", external: "none", delegate: { maxDepth: 0 } },
      };
      const method = prepareMethod(input, null);
      expect(method.workflows).toEqual([".omp/workflows/mesh_check.py"]);

      const prompt = await buildStepSystemPrompt({ ...input, noContextFiles: false, readOnlyRepair: true }, null);
      expect(prompt).toContain("%load");
      expect(prompt).toContain(".omp/workflows/mesh_check.py");

      const missingStep = buildDagSteps([{ id: "bad", title: "Bad", goal: "Missing", mode: "check", workflows: [".omp/workflows/nope.py"] }])[0]!;
      expect(() => prepareMethod({ ...input, step: missingStep }, null)).toThrow(/nope\.py/);

      const escapingStep = buildDagSteps([{ id: "esc", title: "Esc", goal: "Escape", mode: "check", workflows: ["../outside.py"] }])[0]!;
      expect(escapingStep.workflows).toBeUndefined();
      expect(() => parseFlowMarkdown("---\nname: bad\ndescription: x\nnodes:\n  - id: a\n    goal: g\n    mode: read\n---\n", repo)).not.toThrow();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("auditProjectKnowledge checks flow schema, grant ceiling, parallel write overlaps (exempting exclusive when), and workflows", () => {
    const repo = makeGitRepo();
    try {
      mkdirSync(path.join(repo, ".omp", "flows"), { recursive: true });
      mkdirSync(path.join(repo, ".omp", "workflows"), { recursive: true });
      writeFileSync(path.join(repo, "AGENTS.md"), "# Agents\n");
      writeFileSync(path.join(repo, ".omp", "workflows", "huge.py"), Array.from({ length: 405 }, (_, i) => `# line ${i}`).join("\n"));
      writeFileSync(path.join(repo, ".omp", "flows", "broken.md"), "---\nname: broken\n---\nmissing desc\n");
      writeFileSync(path.join(repo, ".omp", "flows", "risky.md"), [
        "---",
        "name: risky",
        "description: Overlap and ceiling test",
        "grant:",
        "  fs: read",
        "  exec: probe_or_verify",
        "nodes:",
        "  - id: probe",
        "    goal: Probe",
        "    mode: read",
        "    workflows:",
        "      - .omp/workflows/missing.py",
        "  - id: w1",
        "    goal: Edit a",
        "    mode: write",
        "    grant:",
        "      fs: write",
        "      writablePaths: [src/**]",
        "  - id: w2",
        "    goal: Edit b",
        "    mode: write",
        "    grant:",
        "      fs: write",
        "      writablePaths: [src/index.ts]",
        "  - id: branch-a",
        "    goal: Exclusive A",
        "    mode: write",
        "    when: { step: probe, path: mode, equals: a }",
        "    grant:",
        "      writablePaths: [docs/**]",
        "  - id: branch-b",
        "    goal: Exclusive B",
        "    mode: write",
        "    when: { step: probe, path: mode, equals: b }",
        "    grant:",
        "      writablePaths: [docs/**]",
        "---",
        "",
      ].join("\n"));

      const report = auditProjectKnowledge(repo);
      const codes = report.findings.map((f) => f.code);
      expect(report.checkedFlows).toBe(2);
      expect(report.checkedWorkflows).toBe(1);
      expect(codes).toContain("workflow_oversized");
      expect(codes).toContain("flow_invalid_schema");
      expect(codes).toContain("workflow_missing");
      expect(codes).toContain("flow_grant_exceeds_ceiling");
      const overlaps = report.findings.filter((f) => f.code === "flow_parallel_write_overlap");
      expect(overlaps.some((f) => f.message.includes("w1") && f.message.includes("w2"))).toBe(true);
      expect(overlaps.some((f) => f.message.includes("branch-a") && f.message.includes("branch-b"))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("cross-domain Pre-Mortem blind review rubric keeps machine checks out of unverified and preserves human visual/3D sign-off", () => {
    const step = buildDagSteps([{ id: "asset", title: "3D Shot", goal: "Render hero turntable", mode: "write" }])[0]!;
    const goal = buildBlindReviewGoal({
      step, verifyRuns: [], artifacts: { visual: ["out/shot.png"], media3d: ["out/hero.glb"] },
      diffStat: "out/shot.png | Bin", diffPatch: "",
    });
    expect(goal).toContain("Autonomous rubric derivation (with Pre-Mortem lens)");
    expect(goal).toContain("NEVER dump internal code/source-audit gaps or runnable script checks onto humans under `unverified`");
    expect(goal).toContain("out/shot.png");
    expect(goal).toContain("out/hero.glb");

    const verdict = assembleBlindReviewVerdict({
      verdict: "pass",
      summary: "Geometry counts and export scripts verified",
      unverified: ["Aesthetic lighting and camera pacing in out/shot.png"],
    });
    expect(verdict?.passed).toBe(true);
    expect(verdict?.unverified).toEqual(["Aesthetic lighting and camera pacing in out/shot.png"]);
  });

  test("step/replan schemas expose output/when/grant/workflowz, playbook surfaces flows & distinctBrain, and summarizeRunWriteScope reads writablePaths", () => {
    const stepSchema = buildStepSchema(makeSchemaKit(undefined)) as { properties: Record<string, unknown> };
    expect(stepSchema.properties.output).toBeDefined();
    expect(stepSchema.properties.workflowz).toBeDefined();
    const replanStepProps = REPLAN_OUTPUT_SCHEMA.optionalProperties.steps.elements.optionalProperties as Record<string, unknown>;
    expect(replanStepProps.when).toBeDefined();
    expect(replanStepProps.grant).toBeDefined();
    expect(replanStepProps.output).toBeDefined();
    expect(replanStepProps.workflowz).toBeDefined();

    const repo = makeGitRepo();
    try {
      mkdirSync(path.join(repo, ".omp", "flows"), { recursive: true });
      writeFileSync(path.join(repo, ".omp", "flows", "deploy-check.md"), [
        "---",
        "name: deploy-check",
        "description: Run pre-deploy probe and blind review",
        "nodes:",
        "  - id: probe",
        "    goal: Check status",
        "    mode: read",
        "---",
        "",
      ].join("\n"));

      expect(listProjectFlowSummaries(repo, false)).toEqual([]);
      const flows = listProjectFlowSummaries(repo, true);
      expect(flows).toEqual([{ name: "deploy-check", description: "Run pre-deploy probe and blind review" }]);

      const baseBlock = buildStaticPlaybookBlock("rails", "SPEC.md")!;
      expect(baseBlock).not.toContain("项目声明式流程");
      expect(baseBlock).not.toContain("已绑定独立规划模型");

      const enriched = buildStaticPlaybookBlock("rails", "SPEC.md", null, { flows, distinctBrain: true })!;
      expect(enriched).toContain("deploy-check");
      expect(enriched).toContain('flow="<name>"');
      expect(enriched).toContain("replan=false");

      const scopedRun = makeMockRun(repo, buildDagSteps([
        { id: "w", title: "Edit docs/foo.md", goal: "Update src/bar.ts", mode: "write", grant: { writablePaths: ["packages/core/**"] } },
      ]));
      expect(summarizeRunWriteScope(scopedRun)).toContain("packages/core/**");
      expect(summarizeRunWriteScope(scopedRun)).not.toContain("docs/foo.md");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("canonical .omp/workflowz & workflowz field work across Agent Flow, read-only Agent orchestration, and auditProjectKnowledge", async () => {
    const repo = makeGitRepo();
    try {
      mkdirSync(path.join(repo, ".omp", "flows"), { recursive: true });
      mkdirSync(path.join(repo, ".omp", "workflowz"), { recursive: true });
      mkdirSync(path.join(repo, ".omp", "agents"), { recursive: true });
      writeFileSync(path.join(repo, "AGENTS.md"), "# Agents\n");
      writeFileSync(path.join(repo, ".omp", "workflowz", "scan.js"), "export const scan = () => 'ok';\n");
      writeFileSync(path.join(repo, ".omp", "agents", "ro-auditor.md"), [
        "---",
        "name: ro-auditor",
        "description: Read-only architecture auditor using workflowz",
        "workflowz:",
        "  - .omp/workflowz/scan.js",
        "---",
        "Audit modules read-only via workflowz.",
      ].join("\n"));
      writeFileSync(path.join(repo, ".omp", "flows", "arch-scan.md"), [
        "---",
        "name: arch-scan",
        "description: Agent Flow invoking read-only workflowz node",
        "nodes:",
        "  - id: scan",
        "    title: Scan modules",
        "    goal: Inspect modules read-only",
        "    mode: read",
        "    workflowz:",
        "      - .omp/workflowz/scan.js",
        "---",
        "Read-only Agent Flow.",
      ].join("\n"));

      const loaded = loadProjectFlowTemplate(repo, "arch-scan", true);
      expect(loaded.nodes[0]!.workflowz).toEqual([".omp/workflowz/scan.js"]);
      const report = auditProjectKnowledge(repo);
      expect(report.checkedFlows).toBe(1);
      expect(report.checkedWorkflows).toBe(1);
      expect(report.findings).toEqual([]);

      const roStep = buildDagSteps([{ id: "scan", title: "Scan", goal: "Inspect", mode: "read", workflowz: [".omp/workflowz/scan.js"] }])[0]!;
      expect(roStep.workflowz).toEqual([".omp/workflowz/scan.js"]);
      const prompt = await buildStepSystemPrompt({
        pi: { pi: { settings: {} } }, hostCtx: { skills: [] }, settings: DEFAULT_SETTINGS,
        isProjectTrusted: true, step: roStep, workDir: repo, repoRoot: repo, upstreamSummaries: [],
        grant: { fs: "read", exec: "probe_or_verify", external: "none", delegate: { maxDepth: 1, allowedAgents: "read_only" } },
      }, null);
      expect(prompt).toContain("# Intra-Step Parallelism & Workflowz");
      expect(prompt).toContain("Configured workflowz scripts");
      expect(prompt).toContain(".omp/workflowz/scan.js");
      expect(prompt).toContain('explicit read-only `agent: "scout"` only');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("replan preserves top-level verify onto check expansion, rejects empty steps with pending verify, and blocks non-isolated bare Brain launch", async () => {
    const repo = makeGitRepo();
    const nonGit = makeTempDir("omp-rails-non-git-replan-");
    const prevOvnfs = process.env.OMP_RAILS_DISABLE_OVNFS;
    const prevFallback = process.env.OMP_RAILS_FALLBACK_LOG_PATH;
    process.env.OMP_RAILS_DISABLE_OVNFS = "1";
    process.env.OMP_RAILS_FALLBACK_LOG_PATH = path.join(nonGit, "fallback.jsonl");
    try {
      const emptyRun: RunState = {
        runId: "r-empty", cwd: repo, goal: "g", verify: ["test -f src/index.ts"], isGitRepo: true, status: "running",
        steps: buildDagSteps([{ id: "plan", title: "Plan", goal: "Plan", kind: "replan", mode: "read" }]),
        spentUsd: 0, rigor: "fast", createdAt: 1, updatedAt: 1,
      };
      emptyRun.steps[0]!.structuredOutput = { summary: "nothing to do", steps: [] };
      const emptyOut = applyReplanExpansionIfNeeded(emptyRun, { settings: DEFAULT_SETTINGS, isProjectTrusted: true }, emptyRun.steps[0]!, { passed: true, feedback: "" });
      expect(emptyOut.gate.passed).toBe(false);
      expect(emptyOut.gate.feedback).toContain("verify");

      const scheduler = new DagScheduler();
      scheduler.startRun({
        cwd: repo,
        goal: "Check index exists via replan",
        verify: ["test -f src/index.ts"],
        steps: [{ id: "plan", title: "Plan", goal: "Plan check", kind: "replan", mode: "read" }],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          isProjectTrusted: true,
          executeTurn: async ({ step }) => step.id === "plan"
            ? {
                outcome: "done", assistantText: "planned", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
                structuredOutput: { status: "valid", hasYield: true, data: { summary: "run check", steps: [{ id: "chk", title: "Check", goal: "Verify file", mode: "check" }] } },
              }
            : { outcome: "done", assistantText: "checked", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } },
        },
      });
      await scheduler.waitForIdle();
      const chk = scheduler.getRun()!.steps.find((s) => s.id === "chk");
      expect(chk?.status).toBe("passed");
      expect(chk?.verify).toEqual(["test -f src/index.ts"]);
      expect(chk?.verifyRuns?.[0]?.exitCode).toBe(0);

      const tools = new Map<string, any>();
      let fallbackTriggered = false;
      const brainModel = { provider: "p", id: "brain" };
      const mainModel = { provider: "p", id: "main" };
      registerHarnessTools({
        pi: {
          registerTool: (t: any) => tools.set(t.name, t),
          pi: { settings: { getModelRole: (r: string) => (r === "rails-brain" ? "p/brain" : undefined) } },
        },
        getScheduler: () => new DagScheduler(),
        resolveRepoRoot: (c) => c,
        resolveTrust: () => true,
        loadSettings: () => DEFAULT_SETTINGS,
        directMode: {
          state: () => ({ active: fallbackTriggered }), isActive: () => fallbackTriggered, reset: () => { fallbackTriggered = false; },
          triggerAutoFallback: async () => { fallbackTriggered = true; return { unlocked: true }; },
        },
      });
      const res = await tools.get("dag_run")!.execute("ng1", { goal: "implement feature" }, undefined, undefined, {
        cwd: nonGit, isProjectTrusted: true, hasUI: true, model: mainModel,
        models: { list: () => [mainModel, brainModel], resolve: (id: string) => (id === "@rails-brain" || id === "p/brain" ? brainModel : mainModel) },
      });
      expect(res.content[0].text).toContain("启动失败");
      expect(fallbackTriggered).toBe(true);
    } finally {
      if (prevOvnfs === undefined) delete process.env.OMP_RAILS_DISABLE_OVNFS; else process.env.OMP_RAILS_DISABLE_OVNFS = prevOvnfs;
      if (prevFallback === undefined) delete process.env.OMP_RAILS_FALLBACK_LOG_PATH; else process.env.OMP_RAILS_FALLBACK_LOG_PATH = prevFallback;
      rmSync(repo, { recursive: true, force: true });
      rmSync(nonGit, { recursive: true, force: true });
    }
  });
});

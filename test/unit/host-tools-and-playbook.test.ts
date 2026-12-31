import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveLocalUriPath } from "../../src/core/paths.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { buildDagSteps } from "../../src/core/dag-graph.ts";
import type { RunState } from "../../src/core/types.ts";
import { extractDirectWritePaths } from "../../src/core/tool-observation.ts";
import railsExtension from "../../src/entry.ts";
import { confirmCandidateApply } from "../../src/host/approval.ts";
import { buildPlaybookBlock, injectPlaybookOnce, PLAYBOOK_OPEN_TAG } from "../../src/host/playbook.ts";
import { formatReadOnlyDagSummary, formatStatusLine, syncHostStatusUi } from "../../src/host/status-ui.ts";
import { createSubagentBridge } from "../../src/host/subagent-bridge.ts";
import { buildDagApplyTool } from "../../src/host/tool-apply.ts";
import { registerHarnessTools } from "../../src/host/tools.ts";
import { DagScheduler, runStateFilePath } from "../../src/runner/dag-scheduler.ts";
import { computeVerifyConfigHash } from "../../src/runner/fast-verify.ts";
import { executeRunApply } from "../../src/runner/run-delivery.ts";
import { RUN_SCHEMA_VERSION } from "../../src/runner/run-lock.ts";
import { formatDeliveryReport, formatStepLaneDelivery } from "../../src/runner/run-store.ts";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@local",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@local",
};
const prevFallbackLogEnv = process.env.OMP_RAILS_FALLBACK_LOG_PATH;
let fallbackLogDir = "";
beforeEach(() => {
  fallbackLogDir = mkdtempSync(path.join(tmpdir(), "rails-fb-log-"));
  process.env.OMP_RAILS_FALLBACK_LOG_PATH = path.join(fallbackLogDir, "fallback.jsonl");
});
afterEach(() => {
  if (prevFallbackLogEnv === undefined) delete process.env.OMP_RAILS_FALLBACK_LOG_PATH;
  else process.env.OMP_RAILS_FALLBACK_LOG_PATH = prevFallbackLogEnv;
  if (fallbackLogDir) rmSync(fallbackLogDir, { recursive: true, force: true });
});

function initGitCandidate(dir: string, files: Record<string, string>): { repoRoot: string; baseCommit: string; candidateCommit: string } {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, env: GIT_ENV });
  writeFileSync(path.join(dir, "README.md"), "# Demo\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, env: GIT_ENV });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env: GIT_ENV });
  const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, env: GIT_ENV, encoding: "utf8" }).trim();
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, env: GIT_ENV, encoding: "utf8" }).trim();
  execFileSync("git", ["checkout", "-b", "omp-rails/test/cand"], { cwd: dir, env: GIT_ENV });
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  execFileSync("git", ["add", "-A"], { cwd: dir, env: GIT_ENV });
  execFileSync("git", ["commit", "-m", "candidate"], { cwd: dir, env: GIT_ENV });
  const candidateCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, env: GIT_ENV, encoding: "utf8" }).trim();
  execFileSync("git", ["checkout", "main"], { cwd: dir, env: GIT_ENV });
  return { repoRoot, baseCommit, candidateCommit };
}

describe("host/playbook, status-ui, subagent-bridge & entry", () => {
  for (const mode of ["read", "action", "write"] as const) {
    test(`${mode} reports actual review outcomes separately from task status`, () => {
      const steps = buildDagSteps([{ id: "one", title: "One", goal: "Check", mode }]);
      const run: RunState = {
        runId: "proof", cwd: "/tmp", goal: "Check", status: "completed", steps, isGitRepo: false,
        spentUsd: 0, rigor: "fast", createdAt: 1, updatedAt: 1,
      };
      const step = steps[0]!;
      expect(formatReadOnlyDagSummary(run)).not.toContain("review=");
      step.status = "passed";
      expect(formatReadOnlyDagSummary(run)).toContain("review=not_run");
      expect(formatDeliveryReport(run)).toContain("独立复核：无复核记录");
      step.review = false;
      expect(formatReadOnlyDagSummary(run)).toContain("review=skipped");
      expect(formatDeliveryReport(run)).toContain("独立复核：已跳过");
      run.rigor = "strict";
      step.reviewResult = { passed: true, verdict: "Checks complete", issues: [], unverified: ["visual check"] };
      expect(formatReadOnlyDagSummary(run)).toContain("review=PASS(+1 unverified)");
      expect(formatDeliveryReport(run)).toContain("独立复核：PASS");
      expect(formatDeliveryReport(run)).toContain("visual check");
      step.status = "failed";
      step.reviewResult = { passed: false, verdict: "Missing work", issues: [] };
      expect(formatReadOnlyDagSummary(run)).toContain("review=FAIL");
      expect(formatDeliveryReport(run)).toContain("独立复核：FAIL");
    });
  }
  test("all four steps are accounted for in the status bar, tools, coordinator and delivery", () => {
    const steps = buildDagSteps(["a", "b", "c", "out"].map(id => ({
      id, title: id, goal: id, mode: "read", dependsOn: id === "out" ? ["a", "c"] : [],
    })));
    const run: RunState = {
      runId: "four", cwd: "/tmp", goal: "Review", status: "running", steps, isGitRepo: false,
      spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
    };
    steps[0]!.status = steps[1]!.status = "passed";
    steps[2]!.status = "running";
    const last = steps[3]!;
    const counts = "2/4 已通过 · 1 进行中 · 1 等待前序步骤";
    for (const text of [formatStatusLine("rails", run), formatReadOnlyDagSummary(run), buildPlaybookBlock("rails", run),
      formatDeliveryReport(run), formatStepLaneDelivery(run, steps[1]!)]) {
      expect(text).toContain(counts);
    }
    expect(formatReadOnlyDagSummary(run)).toContain("需全部通过");
    for (const [status, description] of [
      ["paused", "已暂停"], ["failed", "失败"], ["cancelled", "已取消"], ["skipped", "已跳过"],
    ] as const) {
      last.status = status;
      expect(formatStatusLine("rails", run)).toContain("2/4 已通过 · 1 进行中 · 1 " + description);
    }
    steps[2]!.status = "passed";
    run.status = "ready_to_apply";
    run.candidateCommit = "candidate";
    expect(formatStatusLine("rails", run)).toContain("3/4 已通过 · 1 已跳过");
    expect(buildPlaybookBlock("rails", run)).toContain("3/4 已通过 · 1 已跳过");
  });

  test("injects playbook at most once and stays silent in off and native_prompt modes", () => {
    expect(buildPlaybookBlock("off", null)).toBeNull();
    expect(buildPlaybookBlock("native_prompt", null)).toBeNull();
    const block = buildPlaybookBlock("rails", null)!;
    expect(block).toContain(PLAYBOOK_OPEN_TAG);
    const once = injectPlaybookOnce("Base prompt", block) as string;
    const twice = injectPlaybookOnce(once, block) as string;
    expect(twice).toBe(once);
    expect(twice.match(/<omp-rails-playbook>/g)?.length).toBe(1);

    const arrOnce = injectPlaybookOnce(["Base prompt block"], block) as string[];
    const arrTwice = injectPlaybookOnce(arrOnce, block) as string[];
    expect(arrTwice).toBe(arrOnce); // exact same reference when unchanged!
    expect(arrTwice).toEqual(["Base prompt block", block]);
    expect(injectPlaybookOnce(arrTwice, null)).toEqual(["Base prompt block"]);
    const baseArr = ["Base prompt block"];
    expect(injectPlaybookOnce(baseArr, null)).toBe(baseArr);

    const strictBlock = buildPlaybookBlock("strict_coordinator", null)!;
    expect(strictBlock).toContain("严格总控模式");
    expect(block).toContain("当前为 Rails 模式");
    expect(strictBlock).not.toContain("当前为 Rails 模式");
    expect(block.length).toBeLessThan(950);
    expect(block).not.toContain("allowActionRetry=true");
    expect(block).not.toContain("当前阶段规程");
    expect(block).not.toContain("仅用户明示直改");
    expect(block).toContain("其余默认走 dag_run");
    expect(block).toContain("上下文是稀缺资源");
    expect(block).toContain("未提交改动");
    expect(block).toContain("禁直写");
    expect(block).not.toContain('action="direct"');
    for (const guide of [block, strictBlock]) {
      for (const cue of ["规划拆解", "事前验尸", "验收标准", "待目检项"]) {
        expect(guide).toContain(cue);
      }
      expect(guide).not.toContain("隔离执行并经 `dag_apply` 确认写回");
    }
    expect(block).toContain("自动写回");
    expect(block).toContain("查成熟先例");
    expect(block).toContain("第一性原理");
    const descTools = new Map<string, any>();
    registerHarnessTools({
      pi: { registerTool: (t: any) => descTools.set(t.name, t) },
      getScheduler: () => new DagScheduler(),
      resolveRepoRoot: () => "/tmp",
      resolveTrust: () => true,
      loadSettings: () => DEFAULT_SETTINGS,
    });
    const dagRunDesc = String(descTools.get("dag_run")?.description ?? "");
    expect(dagRunDesc).toContain("prior art");
    expect(dagRunDesc.length).toBeLessThanOrEqual(1_500);
    expect(strictBlock).not.toContain("项目需求真源：");
    const specBlock = buildPlaybookBlock("rails", null, null, "docs/SPEC.md")!;
    expect(specBlock).toContain("Rails 模式");
    expect(specBlock).toContain("agent://<id>");
    expect(specBlock).not.toContain("agentHubId");
    expect(specBlock).toContain("## 对齐与自明沟通");
    expect(specBlock).toContain("项目需求真源：docs/SPEC.md");
    expect(specBlock).toContain("AGENTS.md/CLAUDE.md/SPEC.md/.omp");
    // State-gated run phase guides inject ONLY when run is active/waiting/ready/failed (including native_prompt dynamic state):
    const readyRun: any = {
      runId: "r-ready", cwd: "/tmp", goal: "g", isGitRepo: true, status: "ready_to_apply", candidateCommit: "abc",
      steps: [{ id: "w", title: "W", goal: "W", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, changedFiles: ["a.ts"], verifyRuns: [], spentUsd: 0 }],
      spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
    };
    const readyGuide = buildPlaybookBlock("rails", readyRun)!;
    expect(readyGuide).toContain("当前阶段规程（待确认写回）");
    expect(readyGuide).toContain('dag_apply(action="preview")');
    expect(readyGuide).not.toContain("allowActionRetry=true");
    expect(readyGuide).not.toContain("唤起宿主确认弹窗");
    expect(readyGuide).not.toContain("拍板落盘");
    expect(readyGuide).not.toContain("回“写回”");
    const nativeReadyGuide = buildPlaybookBlock("native_prompt", readyRun)!;
    expect(nativeReadyGuide).not.toContain(PLAYBOOK_OPEN_TAG);
    expect(nativeReadyGuide).toContain("当前阶段规程（待确认写回）");
    const runningGuide = buildPlaybookBlock("rails", {
      runId: "r-run", cwd: "/tmp", goal: "g", isGitRepo: true, status: "running",
      steps: [{ id: "w", title: "W", goal: "W", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
      spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
    })!;
    expect(runningGuide).toContain("当前阶段规程（运行中）");
    expect(runningGuide).toContain("立即结束本轮等待自动唤醒");
    expect(runningGuide).not.toContain("wait");
    const strictRunningGuide = buildPlaybookBlock("strict_coordinator", {
      runId: "r-run-s", cwd: "/tmp", goal: "g", isGitRepo: true, status: "running",
      steps: [{ id: "w", title: "W", goal: "W", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
      spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
    })!;
    expect(strictRunningGuide).toContain("立即结束本轮等待自动唤醒");

    // Multi-branch simultaneous waiting_decision anchor lists ALL pending decisions + status line reflects both:
    const multiWaitRun: any = {
      runId: "r1", cwd: "/tmp", goal: "g", isGitRepo: true, status: "running",
      steps: [
        { id: "a", title: "Step A", goal: "A", mode: "write", dependsOn: [], join: "all", status: "waiting_decision", decision: { question: "Q1?", options: ["X", "Y"], askedAt: 1 }, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        { id: "b", title: "Step B", goal: "B", mode: "write", dependsOn: [], join: "all", status: "waiting_decision", decision: { question: "Q2?", askedAt: 2 }, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        { id: "c", title: "Step C", goal: "C", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
      ],
      spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
    };
    const multiBlock = buildPlaybookBlock("rails", multiWaitRun)!;
    expect(multiBlock).toContain("共 2 个问题");
    expect(multiBlock).toContain("Q1?");
    expect(multiBlock).toContain("Q2?");
    expect(formatStatusLine("rails", multiWaitRun)).toContain("1 进行中 · 2 待答复");
    expect(formatStatusLine("rails", multiWaitRun)).not.toContain("请在对话中回复");

    const [first, second, slow] = multiWaitRun.steps;
    const prerequisite = { ...slow, id: "ready" };
    const consumer = { ...slow, id: "out", status: "pending", dependsOn: [first.id, prerequisite.id] };
    multiWaitRun.steps.push(prerequisite, consumer);
    expect(formatStepLaneDelivery(multiWaitRun, first)).not.toContain("Q1?");
    prerequisite.status = "passed";
    const wake = formatStepLaneDelivery(multiWaitRun, prerequisite);
    expect(wake).toContain("Q1?");
    expect(wake).not.toContain("Q2?");
    expect(formatStatusLine("rails", multiWaitRun)).toContain("请在对话中回复");
    expect(buildPlaybookBlock("rails", multiWaitRun)).toContain("共 2 个问题，本次先问 1 个");
    expect(buildPlaybookBlock("rails", multiWaitRun)).not.toContain("Q2?");
    multiWaitRun.steps.pop();
    second.decision.timing = "now";
    expect(formatStepLaneDelivery(multiWaitRun, second)).toContain("Q2?");
    expect(formatStepLaneDelivery(multiWaitRun, second)).not.toContain("Q1?");
    slow.status = "passed";
    expect(formatStepLaneDelivery(multiWaitRun, slow)).toContain("Q1?");
    expect(formatStepLaneDelivery(multiWaitRun, slow)).toContain("Q2?");
  });

  test("bridges ctx.startAgent cleanly, forwards only valid messages, and formats status lines", async () => {
    const activities: string[] = [];
    const appended: unknown[] = [];
    const bridge = createSubagentBridge({
      startAgent: async (opts: any, runFn: any) => {
        expect(opts.agent).toBe("scout");
        expect(opts.name).toBe("s1");
        expect(opts.task).toBe("check repo");
        const ctrl = new AbortController();
        const report = await runFn({
          id: "BrightFox",
          signal: ctrl.signal,
          setActivity: (a: string) => activities.push(a),
          append: (m: unknown) => appended.push(m),
        });
        expect(report).toBe("all done");
        return { id: "BrightFox", close: async () => undefined };
      },
    });
    const started = await bridge.launch(
      { agent: "scout", assignment: "check repo", label: "s1" },
      async (lane) => {
        expect(lane.agentHubId).toBe("BrightFox");
        lane.setActivity("reading");
        lane.appendMessage({ role: "assistant", content: [{ type: "text", text: "ok" }] });
        lane.appendMessage({ role: "assistant", content: "non-array string must be dropped" });
        lane.appendMessage("invalid raw string ignored");
        return "all done";
      },
    );
    await started.done;
    expect(activities).toEqual(["reading"]);
    expect(appended.length).toBe(1);
    expect(formatStatusLine("off", null)).toBeUndefined();
    expect(formatStatusLine("strict_coordinator", null)).toBe("总控模式");
    expect(formatStatusLine("rails", {
      runId: "r-ready", cwd: "/tmp", goal: "g", isGitRepo: false, status: "ready_to_apply",
      steps: [{ id: "s1", title: "S1", goal: "G", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, changedFiles: ["a.txt"], verifyRuns: [], spentUsd: 0 }],
      spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
    })).toContain("待预览或确认写回");
    expect(formatReadOnlyDagSummary(null)).toContain("没有任务计划");

    const failingBridge = createSubagentBridge({
      startAgent: async () => { throw new Error("sync launch failure"); },
    });
    await expect(failingBridge.launch({ agent: "scout", assignment: "x", label: "s2" }, async () => "ok")).rejects.toThrow("sync launch failure");
  });

  test("restores native tools when leaving strict_coordinator, preserves delivery tools in off mode & validates dag_run params", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-modes-"));
    try {
      mkdirSync(path.join(dir, ".omp"), { recursive: true });
      const registeredTools = new Map<string, any>();
      const handlers = new Map<string, (...args: any[]) => any>();
      let activeTools = ["read", "edit", "write", "bash"];
      let setCalls = 0;

      const mockPi = {
        registerTool: (t: any) => registeredTools.set(t.name, t),
        registerCommand: () => undefined,
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        getActiveTools: () => activeTools,
        setActiveTools: async (next: string[]) => { setCalls += 1; activeTools = next; },
      };
      railsExtension(mockPi);
      const before = handlers.get("before_agent_start")!;
      const onSwitch = handlers.get("session_switch")!;

      // 1. Enter strict_coordinator -> narrows native tools to read-only + harness:
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { mode: "strict_coordinator" } },
      }));
      await before({ systemPrompt: ["Native"] }, { cwd: dir, isProjectTrusted: true });
      expect(activeTools).not.toContain("edit");
      expect(activeTools).not.toContain("bash");
      expect(activeTools).toContain("dag_run");

      // Repeat turn is strictly idempotent (no extra setActiveTools call!):
      const callsAfterStrict = setCalls;
      await before({ systemPrompt: ["Native"] }, { cwd: dir, isProjectTrusted: true });
      expect(setCalls).toBe(callsAfterStrict);

      // 2. Switch back to assist -> Route A denylist keeps read/wait/learn/bash + harness, hides edit/write/eval/task until /dag direct or off:
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { mode: "assist" } },
      }));
      await before({ systemPrompt: ["Native"] }, { cwd: dir, isProjectTrusted: true });
      expect(activeTools).not.toContain("edit");
      expect(activeTools).not.toContain("write");
      expect(activeTools).toContain("bash");
      expect(activeTools).toContain("dag_run");
      // Manual direct/layered escape hatch is removed from dag_control — stays hidden until passive auto-fallback or mode="off":
      const dagCtrlEarly = registeredTools.get("dag_control")!;
      const directRejected = await dagCtrlEarly.execute(
        "d-direct", { action: "direct", reason: "用户要求临时直改" }, undefined, undefined,
        { cwd: dir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => undefined } },
      );
      expect(directRejected.content[0].text).toContain("未知 action");
      expect(activeTools).not.toContain("edit");
      expect(activeTools).not.toContain("write");
      expect(activeTools).toContain("bash");
      expect(activeTools).toContain("dag_run");

      // 3. Switch to off WITH a ready_to_apply Git run -> keeps only dag_control + dag_apply:
      const { repoRoot, baseCommit, candidateCommit } = initGitCandidate(dir, { "a.txt": "new-a\n" });
      mkdirSync(path.dirname(runStateFilePath(dir)), { recursive: true });
      writeFileSync(runStateFilePath(dir), JSON.stringify({
        runId: "run-keep", cwd: repoRoot, goal: "g", isGitRepo: true, baseCommit, candidateCommit, status: "ready_to_apply",
        steps: [{ id: "s1", title: "S1", goal: "G", mode: "write", acceptance: ["No breaking API change"], dependsOn: [], join: "all", status: "passed", attempt: 1, changedFiles: ["a.txt"], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
      }));
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { mode: "off" } },
      }));
      await onSwitch({}, { cwd: dir, isProjectTrusted: true });
      expect(activeTools).toContain("dag_control");
      expect(activeTools).toContain("dag_apply");
      expect(activeTools).not.toContain("dag_run");
      expect(activeTools).not.toContain("project_audit");

      // 4. dag_run rejects invalid template and empty steps:
      const dagRun = registeredTools.get("dag_run")!;
      const badTpl = await dagRun.execute("1", { goal: "x", template: "nonexistent" }, undefined, undefined, { cwd: dir, isProjectTrusted: true });
      expect(badTpl.content[0].text).toContain("未知模板");
      const emptySteps = await dagRun.execute("2", { goal: "x", steps: [] }, undefined, undefined, { cwd: dir, isProjectTrusted: true });
      expect(emptySteps.content[0].text).toContain("不能为空数组");
      const badSteps = await dagRun.execute("2b", { goal: "x", steps: [null, { id: "a", title: "A", goal: "A", mode: "read" }] }, undefined, undefined, { cwd: dir, isProjectTrusted: true });
      expect(badSteps.content[0].text).toContain("steps[0]");

      // 5. dag_control(status) surfaces reportPath even when summary > 240 chars & stepId detail shows acceptance:
      const dagCtrl = registeredTools.get("dag_control")!;
      const detail = await dagCtrl.execute("3", { action: "status", stepId: "s1" }, undefined, undefined, { cwd: dir, isProjectTrusted: true });
      expect(detail.content[0].text).toContain("step=s1 (S1)");
      expect(detail.content[0].text).toContain("review: not_run");
      expect(detail.content[0].text).toContain("No breaking API change");

      // 5b. dag_apply(preview) surfaces specHint when docs/SPEC.md exists and code changed without updating it:
      mkdirSync(path.join(dir, "docs"), { recursive: true });
      writeFileSync(path.join(dir, "docs", "SPEC.md"), "# Spec\n");
      const dagApply = registeredTools.get("dag_apply")!;
      const previewRes = await dagApply.execute("3b", { action: "preview" }, undefined, undefined, { cwd: dir, isProjectTrusted: true });
      expect(previewRes.content[0].text).toContain("需求真源提示：项目存在需求真源 docs/SPEC.md");

      // 6. strict_coordinator preserves baseline when setActiveTools rejects once, and resets across session_switch:
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { mode: "strict_coordinator" } },
      }));
      activeTools = ["read", "edit", "write", "bash"];
      await before({ systemPrompt: ["Native"] }, { cwd: dir, isProjectTrusted: true });
      expect(activeTools).not.toContain("edit");

      let failOnce = true;
      mockPi.setActiveTools = async (next: string[]) => {
        setCalls += 1;
        if (failOnce) { failOnce = false; throw new Error("transient host err"); }
        activeTools = next;
      };
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { mode: "off" } },
      }));
      await before({ systemPrompt: ["Native"] }, { cwd: dir, isProjectTrusted: true });
      expect(activeTools).not.toContain("edit"); // failed once
      await before({ systemPrompt: ["Native"] }, { cwd: dir, isProjectTrusted: true });
      expect(activeTools).toContain("edit"); // recovered on next turn because baseline was preserved!
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("verifies scan-and-archive catches missing name: and detects shifted CJK near-duplicates", async () => {
    const tmpAgent = mkdtempSync(path.join(tmpdir(), "rails-v2-distill-"));
    try {
      const ms = path.join(tmpAgent, "managed-skills");
      mkdirSync(path.join(ms, "missing-name"), { recursive: true });
      writeFileSync(path.join(ms, "missing-name", "SKILL.md"), "---\ndescription: Has description but no name\n---\nBody\n");
      mkdirSync(path.join(ms, "cjk-a"), { recursive: true });
      writeFileSync(path.join(ms, "cjk-a", "SKILL.md"), "---\nname: cjk-a\ndescription: 数据库连接池超时排查手册\n---\nBody\n");
      mkdirSync(path.join(ms, "cjk-b"), { recursive: true });
      writeFileSync(path.join(ms, "cjk-b", "SKILL.md"), "---\nname: cjk-b\ndescription: 一数据库连接池超时排查手册\n---\nBody\n");
      const { spawnSync } = await import("node:child_process");
      const script = path.resolve(import.meta.dir, "../../skills/skill-distill/scripts/scan-and-archive.ts");
      const res = spawnSync("bun", [script, "--verify"], {
        env: { ...process.env, OMP_CODING_AGENT_DIR: tmpAgent },
        encoding: "utf8",
      });
      expect(res.status).toBe(1);
      expect(res.stdout).toContain("missing-name: missing YAML frontmatter");
      expect(res.stdout).toContain("high-overlap cluster: [cjk-a, cjk-b]");
    } finally {
      rmSync(tmpAgent, { recursive: true, force: true });
    }
  });

  test("entry registers exactly 4 tools, 2 commands, honors mode=off zero intrusion & skips recursive child reentry", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-entry-"));
    try {
      writeFileSync(path.join(dir, "AGENTS.md"), "# Map\n");
      const tools: string[] = [];
      const commands: string[] = [];
      const handlers = new Map<string, (...args: any[]) => any>();
      let activeTools = ["read", "edit", "write", "bash"];

      const mockPi = {
        registerTool: (t: any) => tools.push(t.name),
        registerCommand: (n: string) => commands.push(n),
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        getActiveTools: () => activeTools,
        setActiveTools: async (next: string[]) => { activeTools = next; },
      };
      railsExtension(mockPi);
      expect(tools).toEqual(["dag_run", "dag_control", "dag_apply", "project_audit"]);
      expect(commands).toEqual(["dag", "audit"]);

      // Recursive child session must NOT register tools!
      const childTools: string[] = [];
      railsExtension({ ...mockPi, taskDepth: 1, registerTool: (t: any) => childTools.push(t.name) });
      expect(childTools).toEqual([]);

      // Default mode="assist" injects playbook once and activates all 4 harness tools:
      const before = handlers.get("before_agent_start")!;
      const res = await before({ systemPrompt: ["Native OMP"] }, { cwd: dir, isProjectTrusted: true });
      expect(Array.isArray(res?.systemPrompt)).toBe(true);
      expect(res.systemPrompt.join("\n")).toContain("<omp-rails-playbook>");
      expect(res.systemPrompt.join("\n")).toContain("规划拆解");
      expect(res.systemPrompt.join("\n")).toContain("验收标准");
      expect(res.systemPrompt.join("\n")).toContain("已生效成果 / 验证证据 / 默认假设与待目检项");
      expect(res.systemPrompt.join("\n")).toContain("说清楚不压缩");
      expect(res.systemPrompt.join("\n")).not.toContain("撤回刚才的改动");
      expect(activeTools).toContain("dag_run");
      expect(activeTools).toContain("project_audit");

      // Project SPEC.md / docs/SPEC.md automatically injects 1-line anchor into playbook (no unsolicited background audit spam):
      writeFileSync(path.join(dir, "AGENTS.md"), "# Map\nSee [missing](docs/ghost.md)\n");
      const resRot = await before({ systemPrompt: ["Native OMP"] }, { cwd: dir, isProjectTrusted: true });
      expect(resRot.systemPrompt.join("\n")).not.toContain("项目知识库轻提醒");
      expect(resRot.systemPrompt.join("\n")).not.toContain("项目需求真源：");
      mkdirSync(path.join(dir, "docs"), { recursive: true });
      writeFileSync(path.join(dir, "docs", "SPEC.md"), "# Spec\n");
      const resSpec = await before({ systemPrompt: ["Native OMP"] }, { cwd: dir, isProjectTrusted: true });
      expect(resSpec.systemPrompt.join("\n")).toContain("项目需求真源：docs/SPEC.md");

      // 1A: assist mode blocks direct edit/write on protected files (including symlinked .omp/skills target) while allowing ordinary files & mode=off:
      mkdirSync(path.join(dir, ".omp"), { recursive: true });
      mkdirSync(path.join(dir, "skills", "demo"), { recursive: true });
      symlinkSync("../skills", path.join(dir, ".omp", "skills"));
      writeFileSync(path.join(dir, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: demo\n---\n");
      const onToolCall = handlers.get("tool_call")!;
      const blockAgents = onToolCall({ toolName: "edit", input: { path: "AGENTS.md" } }, { cwd: dir, isProjectTrusted: true });
      expect(blockAgents?.block).toBe(true);
      expect(blockAgents?.reason).toContain("dag_run");
      const blockSpec = onToolCall({ toolName: "write", input: { path: "docs/SPEC.md" } }, { cwd: dir, isProjectTrusted: true });
      expect(blockSpec?.block).toBe(true);
      const blockSymSkill = onToolCall({ toolName: "edit", input: { path: "skills/demo/SKILL.md" } }, { cwd: dir, isProjectTrusted: true });
      expect(blockSymSkill?.block).toBe(true);
      const blockMultiPatch = onToolCall({
        toolName: "edit",
        input: { input: "@@:open README.md\n@@:find\nx\n@@:rep\ny\n@@:open skills/demo/SKILL.md\n@@:find\na\n@@:rep\nb\n" },
      }, { cwd: dir, isProjectTrusted: true });
      expect(blockMultiPatch?.block).toBe(true);
      expect(blockMultiPatch?.reason).toContain("skills/demo/SKILL.md");
      expect(blockMultiPatch?.reason).toContain("预览并经用户确认");
      expect(onToolCall({ toolName: "edit", input: { input: "@@:open README.md\n@@:find\nx\n@@:rep\ny\n" } }, { cwd: dir, isProjectTrusted: true })).toBeUndefined();
      expect(onToolCall({ toolName: "edit", input: { path: "README.md" } }, { cwd: dir, isProjectTrusted: true })).toBeUndefined();
      // Future unknown mutating tool targeting protected path is automatically blocked via !isHostReadOnlyTool:
      expect(onToolCall({ toolName: "future_patch_tool", input: { path: "AGENTS.md" } }, { cwd: dir, isProjectTrusted: true })?.block).toBe(true);
      // Read-only tool reading protected path is allowed:
      expect(onToolCall({ toolName: "read", input: { path: "AGENTS.md" } }, { cwd: dir, isProjectTrusted: true })).toBeUndefined();
      handlers.get("input")?.({ source: "user" }, { cwd: dir, isProjectTrusted: true });
      expect(onToolCall({ toolName: "write", input: { path: "/tmp/external-scratch.md" } }, { cwd: dir, isProjectTrusted: true })).toBeUndefined();
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { mode: "off" } } }));
      expect(onToolCall({ toolName: "edit", input: { path: "AGENTS.md" } }, { cwd: dir, isProjectTrusted: true })).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces verifiable host UI confirmation on all applies (A01/V08) & explicit budget approval via host select (S02)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-apply-barrier-"));
    const ordDir = mkdtempSync(path.join(tmpdir(), "rails-v2-apply-ord-"));
    try {
      mkdirSync(path.join(dir, ".omp"), { recursive: true });
      mkdirSync(path.join(dir, "skills", "demo"), { recursive: true });
      symlinkSync("../skills", path.join(dir, ".omp", "skills"));
      const { repoRoot, baseCommit, candidateCommit } = initGitCandidate(dir, {
        "skills/demo/SKILL.md": "---\nname: demo\ndescription: demo\n---\n",
      });
      mkdirSync(path.dirname(runStateFilePath(dir)), { recursive: true });
      writeFileSync(runStateFilePath(dir), JSON.stringify({
        schemaVersion: RUN_SCHEMA_VERSION, runId: "run-sens", cwd: repoRoot, goal: "g", isGitRepo: true, baseCommit, candidateCommit, verifiedCandidateCommit: candidateCommit, verifiedConfigHash: computeVerifyConfigHash(repoRoot, true, "balanced"), status: "ready_to_apply",
        steps: [{ id: "s1", title: "S1", goal: "G", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, commitSha: candidateCommit, changedFiles: ["skills/demo/SKILL.md"], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 100,
      }));
      const tools = new Map<string, any>();
      const handlers = new Map<string, (...args: any[]) => any>();
      railsExtension({
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: () => undefined,
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        getActiveTools: () => ["read", "edit", "write", "bash"],
        setActiveTools: async () => undefined,
      });
      const dagApply = tools.get("dag_apply")!;
      const dagCtrl = tools.get("dag_control")!;
      const before = handlers.get("before_agent_start")!;
      const onInput = handlers.get("input")!;
      const onSwitch = handlers.get("session_switch")!;
      let confirmAnswer = false;
      let confirmCalls = 0;
      let lastConfirmMessage = "";
      const interactiveCtx = {
        cwd: dir, isProjectTrusted: true, hasUI: true,
        ui: {
          confirm: async (_title: string, msg: string) => { confirmCalls += 1; lastConfirmMessage = msg; return confirmAnswer; },
        },
      };
      const headlessCtx = { cwd: dir, isProjectTrusted: true, hasUI: false };

      // 1. In-repo .omp/skills -> ../skills symlink is NOT hardApproval: 0 modals on human turn, headless --no-ui still fails closed (V08):
      await before({ reason: "prompt", systemPrompt: ["Native"] }, interactiveCtx);
      const headlessSkill = await dagApply.execute("1h", { action: "apply" }, undefined, undefined, headlessCtx);
      expect(headlessSkill.content[0].text).toContain("无宿主交互确认界面");
      expect(existsSync(path.join(dir, "skills", "demo", "SKILL.md"))).toBe(false);
      const skillOk = await dagApply.execute("1", { action: "apply" }, undefined, undefined, interactiveCtx);
      expect(skillOk.content[0].text).toContain("已成功写回工作区");
      expect(confirmCalls).toBe(0);
      expect(existsSync(path.join(dir, "skills", "demo", "SKILL.md"))).toBe(true);

      // 2. Hard-protected .omp/plugin-overrides.json requires preview -> apply deterministic host modal:
      const hardDir = mkdtempSync(path.join(tmpdir(), "rails-v2-apply-hard-"));
      try {
        const hardCand = initGitCandidate(hardDir, { ".omp/plugin-overrides.json": JSON.stringify({ settings: { "omp-rails": { rigor: "strict" } } }) + "\n" });
        mkdirSync(path.dirname(runStateFilePath(hardDir)), { recursive: true });
        writeFileSync(runStateFilePath(hardDir), JSON.stringify({
          schemaVersion: RUN_SCHEMA_VERSION, runId: "run-hard", cwd: hardCand.repoRoot, goal: "ov", isGitRepo: true,
          baseCommit: hardCand.baseCommit, candidateCommit: hardCand.candidateCommit, verifiedCandidateCommit: hardCand.candidateCommit,
          verifiedConfigHash: computeVerifyConfigHash(hardCand.repoRoot, true, "balanced"), status: "ready_to_apply",
          steps: [{ id: "s1", title: "S1", goal: "G", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, commitSha: hardCand.candidateCommit, changedFiles: [".omp/plugin-overrides.json"], verifyRuns: [], spentUsd: 0 }],
          spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 100,
        }));
        const hardCtx = { ...interactiveCtx, cwd: hardDir };
        await before({ reason: "prompt", systemPrompt: ["Native"] }, hardCtx);
        const directBlock = await dagApply.execute("2a", { action: "apply" }, undefined, undefined, hardCtx);
        expect(directBlock.content[0].text).toContain("写回已拦截");
        expect(directBlock.content[0].text).toContain('dag_apply(action="preview")');
        expect(confirmCalls).toBe(0);
        const prev1 = await dagApply.execute("2b", { action: "preview" }, undefined, undefined, hardCtx);
        expect(prev1.content[0].text).toContain("⚠️ 重要提示");
        confirmAnswer = false;
        const declined = await dagApply.execute("2c", { action: "apply" }, undefined, undefined, hardCtx);
        expect(declined.content[0].text).toContain("写回已取消");
        expect(lastConfirmMessage).toContain("为什么需要你确认：");
        expect(lastConfirmMessage).toContain("配置键：rigor");
        expect(existsSync(path.join(hardDir, ".omp", "plugin-overrides.json"))).toBe(false);
        const tampered = JSON.parse(readFileSync(runStateFilePath(hardDir), "utf8"));
        delete tampered.previewedCandidateSig;
        writeFileSync(runStateFilePath(hardDir), JSON.stringify(tampered));
        await onSwitch({}, hardCtx);
        expect((await dagApply.execute("2d", { action: "apply" }, undefined, undefined, hardCtx)).content[0].text).toContain('dag_apply(action="preview")');
        await dagApply.execute("2e", { action: "preview" }, undefined, undefined, hardCtx);
        onInput({ source: "interactive", text: "确认写回" });
        await before({ reason: "prompt", systemPrompt: ["Native"] }, hardCtx);
        const hardNoUi = await dagApply.execute("2f", { action: "apply" }, undefined, undefined, { ...headlessCtx, cwd: hardDir });
        expect(hardNoUi.content[0].text).toContain("无宿主交互确认界面");
        confirmAnswer = true;
        const allowed = await dagApply.execute("2g", { action: "apply" }, undefined, undefined, hardCtx);
        expect(allowed.content[0].text).toContain("已成功写回工作区");
        expect(existsSync(path.join(hardDir, ".omp", "plugin-overrides.json"))).toBe(true);
        const replay = await dagApply.execute("2h", { action: "apply" }, undefined, undefined, hardCtx);
        expect(replay.content[0].text).toContain("写回失败");
      } finally { rmSync(hardDir, { recursive: true, force: true }); }

      // 3. V08: Ordinary non-sensitive files fail closed without UI or on wakeup turn, and apply with 0 modals on human turn:
      const ord = initGitCandidate(ordDir, { "note.txt": "plain\n" });
      mkdirSync(path.dirname(runStateFilePath(ordDir)), { recursive: true });
      writeFileSync(runStateFilePath(ordDir), JSON.stringify({
        schemaVersion: RUN_SCHEMA_VERSION, runId: "run-ord", cwd: ord.repoRoot, goal: "ordinary", isGitRepo: true, baseCommit: ord.baseCommit, candidateCommit: ord.candidateCommit, verifiedCandidateCommit: ord.candidateCommit, verifiedConfigHash: computeVerifyConfigHash(ord.repoRoot, true, "fast"), status: "ready_to_apply",
        steps: [{ id: "s1", title: "S1", goal: "G", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, commitSha: ord.candidateCommit, changedFiles: ["note.txt"], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, rigor: "fast", createdAt: 1, updatedAt: 100,
      }));
      const ordNoUi = await dagApply.execute("7a", { action: "apply" }, undefined, undefined, { cwd: ordDir, isProjectTrusted: true, hasUI: false });
      expect(ordNoUi.content[0].text).toContain("无宿主交互确认界面");
      expect(existsSync(path.join(ordDir, "note.txt"))).toBe(false);
      await before({ reason: "system", systemPrompt: ["Native"] }, { cwd: ordDir, isProjectTrusted: true, hasUI: true });
      const ordWakeup = await dagApply.execute("7w", { action: "apply" }, undefined, undefined, {
        cwd: ordDir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true },
      });
      expect(ordWakeup.content[0].text).toContain("后台唤醒回合");
      expect(existsSync(path.join(ordDir, "note.txt"))).toBe(false);
      await before({ reason: "prompt", systemPrompt: ["Native"] }, { cwd: ordDir, isProjectTrusted: true, hasUI: true });
      let ordConfirms = 0;
      const ordApprove = await dagApply.execute("7c", { action: "apply" }, undefined, undefined, {
        cwd: ordDir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => { ordConfirms += 1; return true; } },
      });
      expect(ordApprove.content[0].text).toContain("已成功写回工作区");
      expect(ordConfirms).toBe(0);
      expect(readFileSync(path.join(ordDir, "note.txt"), "utf8")).toBe("plain\n");
      expect(dagCtrl).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(ordDir, { recursive: true, force: true });
    }
  });

  test("strict_coordinator & layered assist delegate read-only filtering to host isReadOnlyAgent, keep wait/learn in assist, and restore full native tools on direct/off", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-host-ro-"));
    const prevLog = process.env.OMP_RAILS_FALLBACK_LOG_PATH;
    process.env.OMP_RAILS_FALLBACK_LOG_PATH = path.join(dir, "fallback.jsonl");
    try {
      mkdirSync(path.join(dir, ".omp"), { recursive: true });
      const handlers = new Map<string, (...args: any[]) => any>();
      const tools = new Map<string, any>();
      let activeTools = ["read", "edit", "write", "bash", "eval", "wait", "learn", "custom_ro_tool"];
      railsExtension({
        pi: { isReadOnlyAgent: (a: { tools: string[] }) => a.tools.every((t) => t === "read" || t === "wait" || t === "custom_ro_tool") },
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: () => undefined,
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        getActiveTools: () => activeTools,
        setActiveTools: async (next: string[]) => { activeTools = next; },
      });
      const before = handlers.get("before_agent_start")!;
      const uiCtx = { cwd: dir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined } };
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { mode: "strict_coordinator" } } }));
      await before({ systemPrompt: ["Native"] }, uiCtx);
      expect(activeTools).toContain("custom_ro_tool");
      expect(activeTools).not.toContain("wait");
      expect(activeTools).not.toContain("learn");
      expect(activeTools).not.toContain("eval");
      expect(activeTools).not.toContain("bash");

      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { mode: "assist" } } }));
      await before({ systemPrompt: ["Native"] }, uiCtx);
      expect(activeTools).toContain("custom_ro_tool");
      expect(activeTools).not.toContain("wait");
      expect(activeTools).toContain("learn");
      expect(activeTools).not.toContain("eval");
      expect(activeTools).toContain("bash");

      const noDirect = await tools.get("dag_control")!.execute("d1", { action: "direct", reason: "test" }, undefined, undefined, uiCtx);
      expect(noDirect.content[0].text).toContain("未知 action");
      expect(activeTools).not.toContain("wait");
      expect(activeTools).not.toContain("eval");
      expect(activeTools).toContain("bash");

      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { mode: "off" } } }));
      await before({ systemPrompt: ["Native"] }, uiCtx);
      expect(activeTools).toContain("eval");
      expect(activeTools).toContain("bash");
    } finally {
      if (prevLog === undefined) delete process.env.OMP_RAILS_FALLBACK_LOG_PATH;
      else process.env.OMP_RAILS_FALLBACK_LOG_PATH = prevLog;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("viewer session_shutdown does not overwrite another active/ready run on disk (N06) and HEAD drift blocks confirm (N04)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-viewer-shutdown-"));
    try {
      const { repoRoot, baseCommit, candidateCommit } = initGitCandidate(dir, { "ok.txt": "v1\n" });
      mkdirSync(path.dirname(runStateFilePath(dir)), { recursive: true });
      const livePid = process.pid;
      const runRunning = {
        schemaVersion: RUN_SCHEMA_VERSION, revision: 3, ownerPid: livePid, runId: "run-other", cwd: repoRoot, goal: "g", isGitRepo: true, baseCommit,
        status: "running",
        steps: [{ id: "s1", title: "S1", goal: "G", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, rigor: "fast", createdAt: 1, updatedAt: 100,
      };
      writeFileSync(runStateFilePath(dir), JSON.stringify(runRunning));

      const tools = new Map<string, any>();
      const handlers = new Map<string, (...args: any[]) => any>();
      railsExtension({
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: () => undefined,
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        getActiveTools: () => ["read", "edit", "write", "bash"],
        setActiveTools: async () => undefined,
      });
      await handlers.get("before_agent_start")!({ reason: "prompt", systemPrompt: ["Native"] }, { cwd: dir, isProjectTrusted: true });

      const readyDisk = {
        ...runRunning, revision: 6, status: "ready_to_apply", candidateCommit, verifiedCandidateCommit: candidateCommit, verifiedConfigHash: computeVerifyConfigHash(repoRoot, true, "fast"),
        steps: [{ ...runRunning.steps[0], status: "passed", commitSha: candidateCommit, changedFiles: ["ok.txt"] }],
      };
      writeFileSync(runStateFilePath(dir), JSON.stringify(readyDisk));
      await handlers.get("session_shutdown")!({}, { cwd: dir, isProjectTrusted: true });
      const afterShutdown = JSON.parse(readFileSync(runStateFilePath(dir), "utf8"));
      expect(afterShutdown.status).toBe("ready_to_apply");
      expect(afterShutdown.revision).toBe(6);
      expect(afterShutdown.candidateCommit).toBe(candidateCommit);

      // HEAD drift blocks confirm dialog before showing UI:
      const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };
      writeFileSync(path.join(dir, "other.txt"), "new-commit\n");
      execFileSync("git", ["add", "other.txt"], { cwd: dir, env: gitEnv });
      execFileSync("git", ["commit", "-m", "head advance"], { cwd: dir, env: gitEnv });
      let confirmCalled = 0;
      const res = await tools.get("dag_apply")!.execute("a1", { action: "apply" }, undefined, undefined, {
        cwd: dir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => { confirmCalled += 1; return true; } },
      });
      expect(confirmCalled).toBe(0);
      expect(res.content[0].text).toContain("基线已相对任务启动时前进或切换");

      // G02: Stale external reconciliation dialog for Run A is rejected if disk switched to Run B while dialog was open:
      const runA = {
        schemaVersion: RUN_SCHEMA_VERSION, revision: 2, ownerPid: 999999, runId: "run-A", cwd: repoRoot, goal: "Run A", isGitRepo: true, baseCommit,
        status: "waiting_decision",
        steps: [{
          id: "a1", title: "A1", goal: "G", mode: "action", retryable: false, dependsOn: [], join: "all",
          status: "waiting_decision", externalOutcomeUnconfirmed: true,
          decision: { kind: "unconfirmed_action", question: "核实外部状态？", options: ["已人工核实完成", "保持暂停", "取消本次任务"], askedAt: 1 },
          attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0.06,
        }],
        spentUsd: 0.06, rigor: "fast", createdAt: 1, updatedAt: 100,
      };
      const runB = { ...runA, runId: "run-B", revision: 1, goal: "Run B", steps: [{ ...runA.steps[0], id: "b1", title: "B1" }] };
      writeFileSync(runStateFilePath(dir), JSON.stringify(runA));
      await handlers.get("before_agent_start")!({ reason: "prompt", prompt: "已人工核实完成" }, { cwd: dir, isProjectTrusted: true });
      const reconcileRes = await tools.get("dag_control")!.execute("c1", { action: "answer", stepId: "a1", answer: "已人工核实完成" }, undefined, undefined, {
        cwd: dir, isProjectTrusted: true, hasUI: true,
        ui: {
          select: async (_title: string, opts: string[]) => {
            writeFileSync(runStateFilePath(dir), JSON.stringify(runB));
            return opts[0];
          },
        },
      });
      expect(reconcileRes.content[0].text).toContain("确认期间任务状态或修订已变更");
      const diskB = JSON.parse(readFileSync(runStateFilePath(dir), "utf8"));
      expect(diskB.runId).toBe("run-B");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("assist uses the live plan for nudges, keeps direct edit limits and supports non-Git isolation", async () => {
    const nonGit = mkdtempSync(path.join(tmpdir(), "rails-v2-assist-nudge-"));
    try {
      const tools = new Map<string, any>();
      const handlers = new Map<string, (...args: any[]) => any>();
      const commands = new Map<string, any>();
      railsExtension({
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: (name: string, spec: any) => commands.set(name, spec),
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        getActiveTools: () => ["read", "edit", "write", "bash", "web_search"],
        setActiveTools: async () => undefined,
      });
      const inputHook = handlers.get("input")!;
      const toolCallHook = handlers.get("tool_call")!;
      const toolResultHook = handlers.get("tool_result")!;
      const ctx = { cwd: nonGit, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined } };

      // Layered assist allows unlimited concrete file reads, routes directory reads & repo searches to scout, blocks direct mutating calls until direct mode is unlocked, and ALWAYS blocks protected files:
      inputHook({ source: "user" }, ctx);
      for (let i = 0; i < 5; i += 1) {
        expect(toolCallHook({ toolName: "read", input: { path: `f${i}.md` } }, ctx)).toBeUndefined();
        expect(toolResultHook({ toolName: "read", input: { path: `f${i}.md` }, content: "ok" }, ctx)).toBeUndefined();
      }
      expect(toolCallHook({ toolName: "read", input: { path: "README.md" } }, ctx)).toBeUndefined();
      expect(toolCallHook({ toolName: "read", input: { path: "." } }, ctx)?.reason).toContain("scout");
      expect(toolCallHook({ toolName: "read", input: { path: "https://example.com/paper.pdf" } }, ctx)?.reason).toContain("scout");
      expect(toolCallHook({ toolName: "web_search", input: { query: "test" } }, ctx)?.reason).toContain("scout");
      expect(toolCallHook({ toolName: "read", input: { path: "skill://product-ui-ux" } }, ctx)).toBeUndefined();
      expect(toolCallHook({ toolName: "glob", input: { pattern: "*.md" } }, ctx)?.reason).toContain("scout");
      const layeredEditBlock = toolCallHook({ toolName: "edit", input: { path: "a.md" } }, ctx);
      expect(layeredEditBlock?.block).toBe(true);
      expect(layeredEditBlock?.reason).not.toContain('action="direct"');
      expect(toolCallHook({ toolName: "edit", input: { path: "AGENTS.md" } }, ctx)?.reason).toContain("受保护文件");

      // After passive isolation-failure auto-fallback, ordinary edits, directory reads, search & bash run freely while protected files STILL block:
      const fbRes = await tools.get("dag_run")!.execute("iso-fb", { goal: "invalid", scopeDir: ".omp" }, undefined, undefined, ctx);
      expect(fbRes.content[0].text).toContain("已自动回退到原生执行模式");
      expect(toolCallHook({ toolName: "read", input: { path: "." } }, ctx)).toBeUndefined();
      expect(toolCallHook({ toolName: "read", input: { path: "https://example.com/doc.md" } }, ctx)).toBeUndefined();
      expect(toolCallHook({ toolName: "web_search", input: { query: "test" } }, ctx)).toBeUndefined();
      expect(toolCallHook({ toolName: "glob", input: { pattern: "*.md" } }, ctx)).toBeUndefined();
      expect(toolCallHook({ toolName: "edit", input: { path: "a.md" } }, ctx)).toBeUndefined();
      expect(toolResultHook({ toolName: "edit", input: { path: "a.md" }, content: "ok" }, ctx)).toBeUndefined();
      expect(toolCallHook({ toolName: "ast_edit", input: { path: "b.md" } }, ctx)).toBeUndefined();
      expect(toolCallHook({ toolName: "edit", input: { path: "AGENTS.md" } }, ctx)?.block).toBe(true);

      inputHook({ source: "user" }, ctx);
      for (let i = 1; i <= 7; i += 1) {
        expect(toolCallHook({ toolName: "bash", input: { command: `echo ${i}` } }, ctx)).toBeUndefined();
        expect(toolResultHook({ toolName: "bash", input: { command: `echo ${i}` }, content: [{ type: "text", text: "ok" }] }, ctx)).toBeUndefined();
      }
      expect(toolCallHook({ toolName: "bash", input: { command: `cd ${nonGit} && dag_run --help` } }, ctx)).toBeUndefined();

      // Core launch, mid-run control, delivery & audit tools promote via loadMode="essential" in OMP >=19.7 so # Tool Commands never traps bash calls:
      expect(tools.get("dag_run")?.loadMode).toBe("essential");
      expect(tools.get("dag_control")?.loadMode).toBe("essential");
      expect(tools.get("dag_apply")?.loadMode).toBe("essential");
      expect(tools.get("project_audit")?.loadMode).toBe("essential");
      const project = { ...ctx, startAgent: () => ({ id: "bg", done: new Promise(() => undefined) }) };
      const res = await tools.get("dag_run")!.execute("d1", { goal: "Update local notes safely in non-Git dir" }, undefined, undefined, project);
      expect(res.content[0].text).toContain("已启动隔离计划");
      for (let i = 1; i <= 6; i += 1) {
        expect(toolCallHook({ toolName: "bash", input: { command: `echo ${i}` } }, ctx)).toBeUndefined();
        expect(toolResultHook({ toolName: "bash", input: { command: `echo ${i}` }, content: "ok" }, ctx)).toBeUndefined();
      }
      expect(toolCallHook({ toolName: "edit", input: { path: "a.md" } }, ctx)).toBeUndefined();
      expect(toolCallHook({ toolName: "edit", input: { path: "b.md" } }, ctx)).toBeUndefined();
      expect(toolCallHook({ toolName: "read", input: { path: "a.md" } }, ctx)).toBeUndefined();
      await tools.get("dag_control")!.execute("c1", { action: "cancel" }, undefined, undefined, project);

      // Playbook exposes Rubric co-design, Pre-Mortem (事前验尸), branchMode, and UNVERIFIED disclosure guidance:
      const pb = buildPlaybookBlock("rails", null)!;
      expect(pb).toContain("事前验尸");
      expect(pb).toContain("验收标准");
      expect(pb).toContain("默认假设与待目检项");

      // P0-1 & R6: Custom multi-step DAG merges top-level + local acceptance & verify on terminal/non-read steps instead of dropping top-level:
      const mergeRes = await tools.get("dag_run")!.execute("d-merge", {
        goal: "Custom merge",
        acceptance: ["GLOBAL_RULE"],
        verify: ["echo global"],
        steps: [
          { id: "prep", title: "Prep", goal: "Gather", mode: "read" },
          { id: "act", title: "Act", goal: "Check", mode: "action", dependsOn: ["prep"], acceptance: ["LOCAL_RULE"], verify: ["echo local"] },
        ],
      }, undefined, undefined, ctx);
      expect(mergeRes.content[0].text).toContain("已启动隔离计划");
      const mergeDisk = JSON.parse(readFileSync(runStateFilePath(nonGit), "utf8"));
      expect(mergeDisk.steps[0].acceptance).toBeUndefined();
      expect(mergeDisk.steps[1].acceptance).toEqual(["GLOBAL_RULE", "LOCAL_RULE"]);
      expect(mergeDisk.steps[1].verify).toEqual(["echo global", "echo local"]);
      await tools.get("dag_control")!.execute("c-merge", { action: "cancel" }, undefined, undefined, ctx);

      // R7: Custom read-only DAG with top-level verify fails cleanly before launch:
      const badRoVerify = await tools.get("dag_run")!.execute("d-ro-v", {
        goal: "Read with verify", verify: ["true"],
        steps: [{ id: "ro", title: "RO", goal: "Inspect", mode: "read" }],
      }, undefined, undefined, ctx);
      expect(badRoVerify.content[0].text).toContain("启动失败");

      // dag_run supports template='swarm_explore' with branchMode='action' in non-Git dirs and validates invalid branchMode:
      const badBranchMode = await tools.get("dag_run")!.execute("d-bad", {
        goal: "Invalid mode", template: "swarm_explore", branchMode: "invalid",
      }, undefined, undefined, ctx);
      expect(badBranchMode.content[0].text).toContain("未知 branchMode");

      const swarmActRes = await tools.get("dag_run")!.execute("d-swarm", {
        goal: "Compare two live booking sites",
        template: "swarm_explore",
        branchMode: "action",
        branches: ["Check site A", "Check site B"],
      }, undefined, undefined, ctx);
      expect(swarmActRes.content[0].text).toContain("已启动隔离计划");
      expect(swarmActRes.content[0].text).toContain("共 3 步");
      const swarmDisk = JSON.parse(readFileSync(runStateFilePath(nonGit), "utf8"));
      expect(swarmDisk.steps[0].mode).toBe("action");
      expect(swarmDisk.steps[1].mode).toBe("action");
      expect(swarmDisk.steps[2].mode).toBe("read");
      await tools.get("dag_control")!.execute("c2", { action: "cancel" }, undefined, undefined, ctx);

      // dag_apply(preview) surfaces UNVERIFIED blind-review items clearly:
      const unvRun = {
        runId: "r-unv", cwd: nonGit, goal: "Render preview", isGitRepo: false, status: "completed",
        steps: [{
          id: "render", title: "Render Shot", goal: "Render", mode: "action", dependsOn: [], join: "all", status: "passed",
          attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
          reportPath: "local://rails/r-unv/render.md",
          artifacts: { visual: ["renders/shot.png"] },
          reviewResult: { passed: true, verdict: "Objective ok", issues: [], unverified: ["Color mood needs human check"] },
        }],
        spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
      };
      writeFileSync(runStateFilePath(nonGit), JSON.stringify(unvRun));
      const previewRes = await tools.get("dag_apply")!.execute("a-prev", { action: "preview" }, undefined, undefined, ctx);
      expect(previewRes.content[0].text).toContain("待人工目检/未核验项");
      expect(previewRes.content[0].text).toContain("Color mood needs human check");
      expect(previewRes.content[0].text).toContain("visual=[renders/shot.png]");
      const detailRes = await tools.get("dag_control")!.execute("c-det", { action: "status", stepId: "render" }, undefined, undefined, ctx);
      expect(detailRes.content[0].text).toContain("reviewUnverified: Color mood needs human check");
      expect(detailRes.content[0].text).toContain("local://rails/r-unv/render.md");

      // P0-1: Custom multi-step DAG propagates top-level acceptance ONLY to terminal steps:
      await tools.get("dag_run")!.execute("d-custom", {
        goal: "Custom two-step",
        acceptance: ["Final report verified"],
        steps: [
          { id: "prep", title: "Prep", goal: "Gather", mode: "read" },
          { id: "final", title: "Final", goal: "Synthesize", mode: "read", dependsOn: ["prep"] },
        ],
      }, undefined, undefined, ctx);
      const customDisk = JSON.parse(readFileSync(runStateFilePath(nonGit), "utf8"));
      expect(customDisk.steps[0].acceptance).toBeUndefined();
      expect(customDisk.steps[1].acceptance).toEqual(["Final report verified"]);
      await tools.get("dag_control")!.execute("c-custom", { action: "cancel" }, undefined, undefined, ctx);

      // P0-3: Host confirm dialog (ctx.ui.confirm) surfaces UNVERIFIED items from both step & integratedReview:
      const gitDir = mkdtempSync(path.join(tmpdir(), "rails-v2-confirm-unv-"));
      try {
        const { repoRoot, baseCommit, candidateCommit } = initGitCandidate(gitDir, { "renders/shot.png": "png", ".omp/plugin-overrides.json": "{}\n" });
        mkdirSync(path.join(repoRoot, ".omp-rails"), { recursive: true });
        writeFileSync(runStateFilePath(repoRoot), JSON.stringify({
          schemaVersion: RUN_SCHEMA_VERSION, revision: 1, runId: "r-unv-git", cwd: repoRoot, goal: "Visual delivery", isGitRepo: true,
          baseCommit, candidateCommit, verifiedCandidateCommit: candidateCommit, verifiedConfigHash: computeVerifyConfigHash(repoRoot, true, "balanced"), status: "ready_to_apply",
          integratedReview: { passed: true, verdict: "PASS", issues: [], unverified: ["Integrated visual check needed"] },
          steps: [{
            id: "w", title: "Render", goal: "Render", mode: "write", dependsOn: [], join: "all", status: "passed",
            attempt: 1, commitSha: candidateCommit, changedFiles: ["renders/shot.png", ".omp/plugin-overrides.json"], verifyRuns: [], spentUsd: 0,
            reviewResult: { passed: true, verdict: "PASS", issues: [], unverified: ["Step lighting check needed"] },
          }],
          spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
        }));
        let confirmBody = "";
        await tools.get("dag_apply")!.execute("p-unv", { action: "preview" }, undefined, undefined, {
          cwd: repoRoot, isProjectTrusted: true, hasUI: true,
        });
        const applyRes = await tools.get("dag_apply")!.execute("a-unv", { action: "apply" }, undefined, undefined, {
          cwd: repoRoot, isProjectTrusted: true, hasUI: true,
          ui: { confirm: async (_t: string, body: string) => { confirmBody = body; return false; } },
        });
        expect(applyRes.details?.blocked).toBe(true);
        expect(confirmBody).toContain("待人工目检（2 项未自动核验）");
        expect(confirmBody).toContain("Step lighting check needed");
        expect(confirmBody).toContain("Integrated visual check needed");
      } finally {
        rmSync(gitDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(nonGit, { recursive: true, force: true });
    }
  });

  test("a one-shot action needs host approval to reopen tools after an ordinary decision while retryable queries stay unlocked", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "rails-retry-approval-"));
    try {
      const retryScheduler = new DagScheduler("sess-retryable-open");
      retryScheduler.startRun({
        cwd, goal: "Compare prices",
        steps: [{ id: "q", title: "Query", goal: "Fetch price", mode: "action", retryable: true, review: false }],
        runtime: {
          settings: DEFAULT_SETTINGS, isProjectTrusted: true,
          executeTurn: async ({ onExternalSideEffect }) => {
            onExternalSideEffect?.({ toolName: "mcp_price", callId: "q1", phase: "start" });
            onExternalSideEffect?.({ toolName: "mcp_price", callId: "q1", phase: "result", receipt: "USD 99" });
            return {
              outcome: "needs_decision", assistantText: "", decision: { question: "Check another date?", askedAt: Date.now() },
              usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
            };
          },
        },
      });
      await retryScheduler.waitForIdle();
      expect(retryScheduler.getRun()!.steps[0]!.hadExternalSideEffect).toBeUndefined();

      const scheduler = new DagScheduler();
      scheduler.startRun({
        cwd, goal: "Submit booking",
        steps: [{ id: "price", title: "Price", goal: "Submit once", mode: "action", retryable: false, review: false }],
        runtime: {
          settings: DEFAULT_SETTINGS, isProjectTrusted: true,
          executeTurn: async ({ onExternalSideEffect }) => {
            onExternalSideEffect?.({ toolName: "mcp_price", callId: "p1", phase: "start" });
            onExternalSideEffect?.({ toolName: "mcp_price", callId: "p1", phase: "result", receipt: "USD 99" });
            return {
              outcome: "needs_decision", assistantText: "", decision: { question: "Check another date?", askedAt: Date.now() },
              usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
            };
          },
        },
      });
      await scheduler.waitForIdle();
      const step = scheduler.getRun()!.steps[0]!;
      expect(step.hadExternalSideEffect).toBe(true);
      expect(step.actionLedger?.succeededCalls).toBe(1);

      const tools = new Map<string, any>();
      const scopes: string[][] = [];
      registerHarnessTools({
        getScheduler: () => scheduler, resolveRepoRoot: () => cwd, resolveTrust: () => true, loadSettings: () => DEFAULT_SETTINGS,
        pi: {
          registerTool: (tool: any) => tools.set(tool.name, tool),
          pi: { createAgentSession: async () => ({
            session: {
              getActiveToolNames: () => ["read", "mcp_price"],
              setActiveToolsByName: (next: string[]) => scopes.push(next),
              messages: scopes.length
                ? [{ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "Price verified." } } }, { role: "assistant", content: "Yielded." }]
                : [{ role: "assistant", content: "USD 99" }],
              prompt: async () => undefined,
            },
          }) },
        },
      });
      const control = tools.get("dag_control")!;
      const status = await control.execute("status", { action: "status" }, undefined, undefined, { cwd });
      expect(status.content[0].text).toContain("allowActionRetry=true");
      const params = { action: "answer", stepId: "price", answer: "Check another date", allowActionRetry: true };
      const blocked = await control.execute("headless", params, undefined, undefined, { cwd });
      expect(blocked.details?.blocked).toBe(true);
      expect(blocked.content[0].text).toContain("重新开放外部操作已拦截");
      expect(scheduler.getRun()!.status).toBe("waiting_decision");
      expect(scopes).toHaveLength(0);

      const prompts: string[] = [];
      const approved = await control.execute("approve", params, undefined, undefined, {
        cwd, hasUI: true, ui: { confirm: async (_title: string, body: string) => { prompts.push(body); return true; } },
      });
      await scheduler.waitForIdle();
      expect(approved.details?.blocked).toBeUndefined();
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("USD 99");
      expect(scopes).toEqual([["read", "mcp_price"], ["read"]]);
      expect(scheduler.getRun()!.steps[0]?.reviewResult?.passed).toBeTrue();
      expect(scheduler.getRun()!.status).toBe("completed");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("blocks same-turn waiting_decision answer, blocks wait polling during active run, escalates assist nudge & defaults swarm_explore action branches to retryable", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-dogfood-fixes-"));
    try {
      const tools = new Map<string, any>();
      const handlers = new Map<string, (...args: any[]) => any>();
      let activeTools = ["read", "edit", "write", "bash", "web_search", "wait"];
      const ctx = { cwd: dir, isProjectTrusted: true };
      const lockFile = path.join(dir, "lock.json");
      writeFileSync(lockFile, JSON.stringify({ settings: { "omp-rails": { mode: "assist", rigor: "balanced" } } }));
      const prevLock = process.env.OMP_RAILS_PLUGIN_LOCK_PATH;
      process.env.OMP_RAILS_PLUGIN_LOCK_PATH = lockFile;
      try {
        railsExtension({
          registerTool: (t: any) => tools.set(t.name, t),
          registerCommand: () => undefined,
          on: (ev: string, fn: any) => handlers.set(ev, fn),
          getActiveTools: () => activeTools,
          setActiveTools: async (next: string[]) => { activeTools = next; },
          pi: { isReadOnlyAgent: ({ tools: list }: { tools: string[] }) => list.every((t) => ["read", "web_search", "wait"].includes(t)) },
        });
        const inputHook = handlers.get("input")!;
        const toolCallHook = handlers.get("tool_call")!;
        const toolResultHook = handlers.get("tool_result")!;
        const beforeStartHook = handlers.get("before_agent_start")!;

        // 1. Layered assist keeps local concrete reads & pure local git bash unblocked while routing web_search/remote read to scout and blocking non-Git bash & hidden direct file writes:
        await beforeStartHook({ reason: "prompt", prompt: "init", systemPrompt: "BASE" }, ctx);
        expect(activeTools).not.toContain("web_search");
        expect(activeTools).toContain("read");
        inputHook({ source: "user" }, ctx);
        for (let i = 1; i <= 8; i += 1) {
          expect(toolCallHook({ toolName: "bash", input: { command: "git status" } }, ctx)).toBeUndefined();
          expect(toolCallHook({ toolName: "bash", input: { command: `echo ${i}` } }, ctx)?.block).toBe(true);
          expect(toolCallHook({ toolName: "write", input: { path: `out-${i}.txt`, content: `${i}` } }, ctx)?.block).toBe(true);
          expect(toolCallHook({ toolName: "web_search", input: { q: `q${i}` } }, ctx)?.reason).toContain("scout");
          expect(toolCallHook({ toolName: "read", input: { path: `https://example.com/doc-${i}.pdf` } }, ctx)?.reason).toContain("scout");
          expect(toolCallHook({ toolName: "read", input: { path: `local-${i}.md` } }, ctx)).toBeUndefined();
          expect(toolResultHook({ toolName: "read", input: { path: `local-${i}.md` }, content: [{ type: "text", text: "ok" }] }, ctx)).toBeUndefined();
        }

        // 2. GPT R4: swarm_explore with branchMode='action' inherits actionRetry unless explicitly overridden:
        await tools.get("dag_run")!.execute("d-sw", {
          goal: "Compare two filings", template: "swarm_explore", branchMode: "action",
          branches: ["Branch A", "Branch B"],
        }, undefined, undefined, ctx);
        const swDisk = JSON.parse(readFileSync(runStateFilePath(dir), "utf8"));
        expect(swDisk.steps[0].retryable).toBe(true);
        expect(swDisk.steps[1].retryable).toBe(true);
        await tools.get("dag_control")!.execute("c-sw", { action: "cancel" }, undefined, undefined, ctx);
        await tools.get("dag_run")!.execute("d-sw-retry", {
          goal: "One-shot compare", template: "swarm_explore", branchMode: "action", retryable: false,
          branches: ["Branch A", "Branch B"],
        }, undefined, undefined, ctx);
        const swRetryDisk = JSON.parse(readFileSync(runStateFilePath(dir), "utf8"));
        expect(swRetryDisk.steps[0].retryable).toBe(false);
        await tools.get("dag_control")!.execute("c-sw-retry", { action: "cancel" }, undefined, undefined, ctx);

        // 3. Same-turn waiting_decision -> answer is blocked until a new human turn arrives:
        inputHook({ source: "user", text: "Allow" }, ctx);
        const futureAsk = Date.now() + 50;
        mkdirSync(path.join(dir, ".omp-rails"), { recursive: true });
        writeFileSync(runStateFilePath(dir), JSON.stringify({
          schemaVersion: RUN_SCHEMA_VERSION, revision: 1, runId: "r-wait-turn", cwd: dir, goal: "G", isGitRepo: false,
          status: "waiting_decision", spentUsd: 0, maxCostUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
          steps: [{
            id: "collect", title: "Collect", goal: "Collect", mode: "action", retryable: false, dependsOn: [], join: "all",
            status: "waiting_decision", attempt: 2, changedFiles: [], verifyRuns: [], spentUsd: 0,
            hadExternalSideEffect: true, decision: { question: "Allow retry?", askedAt: futureAsk },
          }],
        }));
        await beforeStartHook({ reason: "prompt", prompt: "Allow" }, ctx);
        const sameTurnAns = await tools.get("dag_control")!.execute(
          "c-ans-blocked", { action: "answer", stepId: "collect", answer: "Allow", allowActionRetry: true }, undefined, undefined, ctx,
        );
        expect(sameTurnAns.details?.blocked).toBe(true);
        expect(sameTurnAns.content[0].text).toContain("拍板回复已拦截");
        await new Promise((r) => setTimeout(r, 70));
        inputHook({ source: "user", text: "Allow" }, ctx);
        await beforeStartHook({ reason: "prompt", prompt: "Allow" }, ctx);
        // GPT R4: allowActionRetry=true blocked without host UI confirm, allowed only when host confirm returns true:
        const headlessRetry = await tools.get("dag_control")!.execute(
          "c-ans-headless", { action: "answer", stepId: "collect", answer: "Allow", allowActionRetry: true }, undefined, undefined, ctx,
        );
        expect(headlessRetry.details?.blocked).toBe(true);
        expect(headlessRetry.content[0].text).toContain("重新开放外部操作已拦截");
        const declinedRetry = await tools.get("dag_control")!.execute(
          "c-ans-decline", { action: "answer", stepId: "collect", answer: "Allow", allowActionRetry: true }, undefined, undefined,
          { ...ctx, hasUI: true, ui: { confirm: async () => false } },
        );
        expect(declinedRetry.details?.blocked).toBe(true);
        const nextTurnAns = await tools.get("dag_control")!.execute(
          "c-ans-ok", { action: "answer", stepId: "collect", answer: "Allow", allowActionRetry: true }, undefined, undefined,
          { ...ctx, hasUI: true, ui: { confirm: async () => true } },
        );
        expect(nextTurnAns.details?.blocked).toBeUndefined();
        expect(nextTurnAns.content[0].text).toContain("已将用户拍板传回");
        await tools.get("dag_control")!.execute("c-ans-cancel", { action: "cancel" }, undefined, undefined, ctx);

        // P2-3 & P2-5: externalOutcomeUnconfirmed requires host confirm on allowActionRetry, stale revision rejects TOCTOU bypass, and still_waiting re-arms same-turn barrier:
        inputHook({ source: "user" }, ctx);
        writeFileSync(runStateFilePath(dir), JSON.stringify({
          schemaVersion: RUN_SCHEMA_VERSION, revision: 2, runId: "r-unconf-barrier", cwd: dir, goal: "G", isGitRepo: false,
          status: "waiting_decision", spentUsd: 0, maxCostUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
          steps: [{
            id: "act", title: "Act", goal: "Act", mode: "action", retryable: false, dependsOn: [], join: "all",
            status: "waiting_decision", attempt: 2, changedFiles: [], verifyRuns: [], spentUsd: 0,
            externalOutcomeUnconfirmed: true,
            decision: { kind: "unconfirmed_action", question: "Verify external?", options: ["已人工核实完成", "仍然无法核实（保持暂停）", "取消本次任务"], askedAt: 10 },
          }],
        }));
        inputHook({ source: "user", text: "Retry" }, ctx);
        await beforeStartHook({ reason: "prompt", prompt: "Retry" }, ctx);
        const unconfNoUi = await tools.get("dag_control")!.execute(
          "c-p23-noui", { action: "answer", stepId: "act", answer: "Retry", allowActionRetry: true }, undefined, undefined, ctx,
        );
        expect(unconfNoUi.details?.blocked).toBe(true);
        expect(unconfNoUi.content[0].text).toContain("重新开放外部操作已拦截");

        inputHook({ source: "user", text: "仍然无法核实" }, ctx);
        await beforeStartHook({ reason: "prompt", prompt: "仍然无法核实" }, ctx);
        const stillRes = await tools.get("dag_control")!.execute(
          "c-p25-still", { action: "answer", stepId: "act", answer: "仍然无法核实" }, undefined, undefined, ctx,
        );
        expect(stillRes.content[0].text).toContain("仍处于待核实状态");
        // Same-turn flip to "已人工核实完成" MUST be blocked by checkDecisionTurnBarrier because still_waiting refreshed askedAt:
        const flipSameTurn = await tools.get("dag_control")!.execute(
          "c-p25-flip", { action: "answer", stepId: "act", answer: "已人工核实完成" }, undefined, undefined, ctx,
        );
        expect(flipSameTurn.details?.blocked).toBe(true);
        expect(flipSameTurn.content[0].text).toContain("已拦截");
        await tools.get("dag_control")!.execute("c-p25-cancel", { action: "cancel" }, undefined, undefined, ctx);

        // 4. Pure event-driven main session: both strict_coordinator and rails/assist hide & block native 'wait' while active runs auto-wake cleanly:
        writeFileSync(lockFile, JSON.stringify({ settings: { "omp-rails": { mode: "strict_coordinator", rigor: "balanced" } } }));
        await beforeStartHook({ reason: "prompt", systemPrompt: "base" }, ctx);
        expect(activeTools).not.toContain("wait");
        expect(activeTools).toContain("dag_run");
        const strictSlowRes = await tools.get("dag_run")!.execute("d-wait-strict", {
          goal: "Strict wait check",
          steps: [{ id: "s1", title: "S1", goal: "S1", mode: "read" }],
        }, undefined, undefined, {
          ...ctx,
          startAgent: () => ({ id: "bg-strict", done: new Promise(() => undefined), cancel: () => undefined }),
        });
        expect(strictSlowRes.content[0].text).toContain("已启动隔离计划");
        expect(strictSlowRes.content[0].text).toContain("立即结束本轮等待自动唤醒");
        await tools.get("dag_control")!.execute("c-wait-strict-cancel", { action: "cancel" }, undefined, undefined, ctx);

        writeFileSync(lockFile, JSON.stringify({ settings: { "omp-rails": { mode: "assist", rigor: "balanced" } } }));
        await beforeStartHook({ reason: "prompt", systemPrompt: "base" }, ctx);
        expect(activeTools).not.toContain("wait");
        const slowRunRes = await tools.get("dag_run")!.execute("d-wait", {
          goal: "Keep running briefly",
          steps: [{ id: "s1", title: "S1", goal: "S1", mode: "read" }],
        }, undefined, undefined, {
          ...ctx,
          startAgent: () => ({ id: "bg-1", done: new Promise(() => undefined), cancel: () => undefined }),
        });
        expect(slowRunRes.content[0].text).toContain("立即结束本轮等待自动唤醒");
        const activeRunId = slowRunRes.details?.runId as string;
        await Promise.resolve();
        expect(toolCallHook({ toolName: "wait", input: {} }, ctx)?.block).toBe(true);
        expect(toolCallHook({ toolName: "wait", input: { ids: [activeRunId] } }, ctx)?.block).toBe(true);
        expect(toolCallHook({ toolName: "wait", input: { ids: ["bg-1"] } }, ctx)?.block).toBe(true);
        await tools.get("dag_control")!.execute("c-wait-cancel", { action: "cancel" }, undefined, undefined, ctx);

        // 5. Lazy workspace cache creation & decoy patch body scanning for protected AGENTS.md:
        const isolatedCache = mkdtempSync(path.join(tmpdir(), "rails-v2-lazy-cache-"));
        const prevCacheEnv = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
        process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = isolatedCache;
        try {
          const freshDir = mkdtempSync(path.join(tmpdir(), "rails-v2-ro-lazy-"));
          try {
            const roCtx = { cwd: freshDir, isProjectTrusted: true };
            inputHook({ source: "user" }, roCtx);
            for (let i = 1; i <= 5; i += 1) {
              expect(toolCallHook({ toolName: "read", input: { path: `f${i}.txt` } }, roCtx)).toBeUndefined();
              expect(toolResultHook({ toolName: "read", input: { path: `f${i}.txt` }, content: [{ type: "text", text: "ok" }] }, roCtx)).toBeUndefined();
            }
            expect(toolCallHook({ toolName: "read", input: { path: "." } }, roCtx)?.reason).toContain("scout");
            expect(readdirSync(isolatedCache).length).toBe(0);
            expect(extractDirectWritePaths({ toolName: "apply_patch", input: { path: "safe.ts", patch: "*** Update File: AGENTS.md\n" } })).toEqual(["safe.ts", "AGENTS.md"]);
            expect(extractDirectWritePaths({ toolName: "patch", input: { path: "safe.ts", input: "*** Add File: other.ts\n" } })).toEqual(["safe.ts", "other.ts"]);
            expect(toolCallHook({ toolCallId: "decoy-p", toolName: "apply_patch", input: { path: "safe.ts", patch: "*** Update File: AGENTS.md\n" } }, roCtx)?.block).toBe(true);
          } finally { rmSync(freshDir, { recursive: true, force: true }); }
        } finally {
          if (prevCacheEnv === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
          else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCacheEnv;
          rmSync(isolatedCache, { recursive: true, force: true });
        }
      } finally {
        if (prevLock === undefined) delete process.env.OMP_RAILS_PLUGIN_LOCK_PATH;
        else process.env.OMP_RAILS_PLUGIN_LOCK_PATH = prevLock;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hardens apply TOCTOU lock-recheck on both Git & NativeCoW and emits deduplicated anti-silence UI notices", async () => {
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-toctou-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      for (const mode of ["git", "non_git"] as const) {
        const dir = mkdtempSync(path.join(tmpdir(), `rails-v2-toctou-${mode}-`));
        try {
          writeFileSync(path.join(dir, "target.txt"), "original\n");
          if (mode === "git") {
            execFileSync("git", ["init", "-b", "main"], { cwd: dir, env: GIT_ENV });
            execFileSync("git", ["add", "-A"], { cwd: dir, env: GIT_ENV });
            execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env: GIT_ENV });
          }
          const mkRt = (content: string) => ({
            isProjectTrusted: true,
            settings: { ...DEFAULT_SETTINGS, rigor: "fast" as const },
            executeTurn: async ({ workDir }: any) => {
              writeFileSync(path.join(workDir, "target.txt"), content);
              return { outcome: "done" as const, assistantText: content.trim(), usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
          });
          const s1 = new DagScheduler();
          s1.startRun({
            cwd: dir, goal: `TOCTOU ${mode}`,
            steps: [{ id: "a", title: "A", goal: "Write A", mode: "write", review: false }],
            runtime: mkRt("candidate-A\n"),
          });
          await s1.waitForIdle();
          expect(s1.getRun()!.status).toBe("ready_to_apply");

          const previewA = s1.previewApply(true);
          const gateA = await confirmCandidateApply({
            ctx: { cwd: dir, hasUI: true, ui: { confirm: async () => true } },
            repoKey: dir, scheduler: s1, cur: s1.getRun()!, isTrusted: true,
            changedFiles: previewA.preview!.changedFiles, sensitiveFiles: previewA.governance.sensitiveFiles,
          });
          expect(gateA.ok).toBe(true);
          if (!gateA.ok) throw new Error("expected approved target");

          // Simulate another session mutating & sealing candidate B AFTER confirmCandidateApply returned and BEFORE applyChanges acquires lock:
          const sOther = new DagScheduler();
          sOther.hydrate(dir);
          sOther.extendRun([{ id: "b", title: "B", goal: "Swap B", mode: "write", dependsOn: ["a"], review: false }], mkRt("candidate-B\n"));
          await sOther.waitForIdle();
          expect(sOther.getRun()!.status).toBe("ready_to_apply");

          const blockedRes = s1.applyChanges(true, gateA.approved);
          expect(blockedRes.ok).toBe(false);
          expect(blockedRes.error).toContain("锁内复核发现计划版本、基线或候选快照已相对确认时发生变化");
          expect(readFileSync(path.join(dir, "target.txt"), "utf8")).toBe("original\n");
          expect(s1.hydrate(dir)!.status).toBe("ready_to_apply");

          // Re-previewing and re-confirming the latest candidate B succeeds cleanly:
          const previewB = s1.previewApply(true);
          const gateB = await confirmCandidateApply({
            ctx: { cwd: dir, hasUI: true, ui: { confirm: async () => true } },
            repoKey: dir, scheduler: s1, cur: s1.getRun()!, isTrusted: true,
            changedFiles: previewB.preview!.changedFiles, sensitiveFiles: previewB.governance.sensitiveFiles,
          });
          expect(gateB.ok).toBe(true);
          if (!gateB.ok) throw new Error("expected approved B");
          const appliedB = s1.applyChanges(true, gateB.approved);
          expect(appliedB.ok).toBe(true);
          expect(readFileSync(path.join(dir, "target.txt"), "utf8")).toBe("candidate-B\n");
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }

      // Anti-silence status bar text + deduplicated one-shot ui.notify transitions:
      const baseRun: any = {
        runId: "r-ui", cwd: "/tmp", goal: "g", isGitRepo: false, status: "running",
        steps: [
          { id: "s1", title: "S1", goal: "G1", mode: "action", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
          { id: "s2", title: "S2", goal: "G2", mode: "read", dependsOn: ["s1"], join: "all", status: "pending", attempt: 0, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        ],
        spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
      };
      const statuses: Array<string | undefined> = [];
      const notices: Array<{ msg: string; level: string }> = [];
      const ui = {
        setStatus: (_k: string, text: string | undefined) => statuses.push(text),
        notify: (msg: string, level: string) => notices.push({ msg, level }),
      };
      syncHostStatusUi({ ui }, "rails", baseRun, { liveTransition: true });
      expect(notices.length).toBe(0);

      const failedRun = { ...baseRun, status: "failed", steps: [{ ...baseRun.steps[0], status: "failed" }, baseRun.steps[1]] };
      expect(formatStatusLine("rails", failedRun)).toContain("后台任务失败");
      const failedMerge = { ...failedRun, steps: baseRun.steps.map((step: any) => ({ ...step, status: "passed" })) };
      expect(formatStatusLine("rails", failedMerge)).toContain("后台任务失败 · 步骤 2/2 已通过");
      expect(formatStatusLine("rails", failedRun)).toContain("0/2 已通过 · 1 等待前序步骤 · 1 失败");
      syncHostStatusUi({ ui }, "rails", failedRun);
      expect(notices).toHaveLength(0);
      syncHostStatusUi({ ui }, "rails", failedRun, { liveTransition: true });
      syncHostStatusUi({ ui }, "rails", failedRun, { liveTransition: true });
      expect(notices).toHaveLength(1);
      expect(notices[0]!.level).toBe("error");
      expect(notices[0]!.msg).toContain("0/2 已通过 · 1 等待前序步骤 · 1 失败");

      const waitRun = { ...baseRun, status: "waiting_decision", steps: [{ ...baseRun.steps[0], status: "waiting_decision" }, baseRun.steps[1]] };
      syncHostStatusUi({ ui }, "rails", waitRun, { liveTransition: true });
      expect(notices).toHaveLength(2);
      expect(notices[1]!.level).toBe("warning");

      const readyRun = { ...baseRun, status: "ready_to_apply", steps: [{ ...baseRun.steps[0], status: "passed" }, { ...baseRun.steps[1], status: "passed" }] };
      syncHostStatusUi({ ui }, "rails", readyRun, { liveTransition: true });
      expect(notices).toHaveLength(3);
      expect(notices[2]!.level).toBe("info");

      const applyFailedRun = { ...readyRun, status: "apply_failed" };
      syncHostStatusUi({ ui }, "rails", applyFailedRun, { liveTransition: true });
      expect(notices).toHaveLength(4);
      expect(notices[3]!.level).toBe("error");

      // Off mode stays silent on notify even for a failed run:
      const offNotices: string[] = [];
      syncHostStatusUi({ ui: { setStatus: () => undefined, notify: (m: string) => offNotices.push(m) } }, "off", failedRun, { liveTransition: true });
      expect(offNotices).toEqual([]);
      expect(statuses.length).toBeGreaterThan(0);
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  }, 15_000);

  test("blocks dag_apply when run transitions from running to ready_to_apply before lock and rejects missing approval (E01)", async () => {
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-e01-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    const settings = { ...DEFAULT_SETTINGS, rigor: "fast" as const };
    try {
      for (const driver of ["git", "non_git"] as const) {
        const dir = mkdtempSync(path.join(tmpdir(), `rails-v2-e01-${driver}-`));
        try {
          writeFileSync(path.join(dir, "quote.txt"), "original");
          if (driver === "git") {
            execFileSync("git", ["init", "-b", "main"], { cwd: dir, env: GIT_ENV });
            execFileSync("git", ["add", "-A"], { cwd: dir, env: GIT_ENV });
            execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env: GIT_ENV });
          }
          const sWorker = new DagScheduler();
          sWorker.startRun({
            cwd: dir, goal: `E01 ${driver}`,
            steps: [{ id: "A", title: "A", goal: "Write A", mode: "write", review: false }],
            runtime: {
              settings, isProjectTrusted: true,
              executeTurn: async ({ workDir }) => {
                writeFileSync(path.join(workDir, "quote.txt"), "A");
                return { outcome: "done" as const, assistantText: "A", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
              },
            },
          });
          await sWorker.waitForIdle();
          expect(sWorker.getRun()!.status).toBe("ready_to_apply");

          const stateFile = runStateFilePath(dir);
          const readyRaw = readFileSync(stateFile, "utf8");
          const readyObj = JSON.parse(readyRaw);
          const runningObj = {
            ...readyObj,
            status: "running",
            steps: readyObj.steps.map((st: any) => ({ ...st, status: "running" })),
          };
          writeFileSync(stateFile, JSON.stringify(runningObj, null, 2));

          const sApply = new DagScheduler();
          let confirmCalls = 0;
          const tool = buildDagApplyTool({
            getScheduler: () => sApply, resolveRepoRoot: () => dir, resolveTrust: () => true,
            loadSettings: () => settings, getTurnState: () => ({ epoch: 1, turn: 1 }), formatCompactStatus: () => "",
          }, { obj: () => ({}), en: () => ({}) });
          const origApply = sApply.applyChanges.bind(sApply);
          let applyInvoked = 0;
          sApply.applyChanges = ((...args: any[]) => {
            applyInvoked += 1;
            writeFileSync(stateFile, readyRaw);
            return (origApply as any)(...args);
          }) as typeof sApply.applyChanges;

          const denyCtx = { cwd: dir, hasUI: true, ui: { confirm: async () => { confirmCalls += 1; return false; }, setStatus: () => undefined } };
          const raced = await tool.execute("e01-race", { action: "apply" }, undefined, undefined, denyCtx);
          expect(raced.details?.blocked).toBe(true);
          expect(confirmCalls).toBe(0);
          expect(applyInvoked).toBe(0);
          expect(readFileSync(path.join(dir, "quote.txt"), "utf8")).toBe("original");

          // Runner-level guard: missing ApprovedApplyTarget is rejected before any backup/state change/write:
          sApply.applyChanges = origApply;
          writeFileSync(stateFile, readyRaw);
          expect(sApply.hydrate(dir)!.status).toBe("ready_to_apply");
          const missingOnSched = (sApply as any).applyChanges(true);
          expect(missingOnSched.ok).toBe(false);
          expect(missingOnSched.error).toContain("批准");
          expect(readFileSync(path.join(dir, "quote.txt"), "utf8")).toBe("original");
          expect(existsSync(path.join(dir, ".omp-rails", "last-apply-undo.json"))).toBe(false);

          const directRun = structuredClone(sApply.getRun()!);
          const missingOnExec = (executeRunApply as any)(directRun, true);
          expect(missingOnExec.ok).toBe(false);
          expect(missingOnExec.error).toContain("批准");
          expect(directRun.status).toBe("ready_to_apply");
          expect(readFileSync(path.join(dir, "quote.txt"), "utf8")).toBe("original");
          expect(existsSync(path.join(dir, ".omp-rails", "last-apply-undo.json"))).toBe(false);

          // Positive control: unchanged ready ordinary candidate applies cleanly on human turn with 0 modals:
          let okConfirms = 0;
          const allowCtx = { cwd: dir, hasUI: true, ui: { confirm: async () => { okConfirms += 1; return true; }, setStatus: () => undefined } };
          const applied = await tool.execute("e01-ok", { action: "apply" }, undefined, undefined, allowCtx);
          expect(applied.content[0]!.text).toContain("已成功写回工作区");
          expect(okConfirms).toBe(0);
          expect(readFileSync(path.join(dir, "quote.txt"), "utf8")).toBe("A");
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  }, 15_000);

  test("blocks dag_apply after preview when candidate changes before apply and allows unchanged single-turn confirm (E03)", async () => {
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-e03-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    const settings = { ...DEFAULT_SETTINGS, rigor: "fast" as const };
    const mkRt = () => ({
      settings, isProjectTrusted: true,
      executeTurn: async ({ workDir, step }: any) => {
        writeFileSync(path.join(workDir, "quote.txt"), step.id);
        return { outcome: "done" as const, assistantText: step.id, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
      },
    });
    try {
      for (const driver of ["git", "non_git"] as const) {
        const dir = mkdtempSync(path.join(tmpdir(), `rails-v2-e03-${driver}-`));
        try {
          writeFileSync(path.join(dir, "quote.txt"), "original");
          if (driver === "git") {
            execFileSync("git", ["init", "-b", "main"], { cwd: dir, env: GIT_ENV });
            execFileSync("git", ["add", "-A"], { cwd: dir, env: GIT_ENV });
            execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env: GIT_ENV });
          }
          const s = new DagScheduler();
          s.startRun({ cwd: dir, goal: `E03 ${driver}`, steps: [{ id: "A", title: "A", goal: "Write A", mode: "write", review: false }], runtime: mkRt() });
          await s.waitForIdle();
          expect(s.getRun()!.status).toBe("ready_to_apply");

          let confirms = 0;
          const tool = buildDagApplyTool({
            getScheduler: () => s, resolveRepoRoot: () => dir, resolveTrust: () => true,
            loadSettings: () => settings, getTurnState: () => ({ epoch: 1, turn: 1 }), formatCompactStatus: () => "",
          }, { obj: () => ({}), en: () => ({}) });
          const ctx = { cwd: dir, hasUI: true, ui: { confirm: async () => { confirms += 1; return true; }, setStatus: () => undefined } };

          const prevA = await tool.execute("pA", { action: "preview" }, undefined, undefined, ctx);
          const runA = s.getRun()!;
          const patchFile = resolveLocalUriPath(runA.localArtifactsDir, `local://rails/${runA.runId}/_preview.diff`)!;
          expect(prevA.content[0]!.text).toContain("_preview.diff");
          expect(readFileSync(patchFile, "utf8")).toContain("+A");

          // Extend to B changing quote.txt content while keeping the same filename:
          const sExt = new DagScheduler();
          sExt.hydrate(dir);
          sExt.extendRun([{ id: "B", title: "B", goal: "Write B", mode: "write", dependsOn: ["A"], review: false }], mkRt());
          await sExt.waitForIdle();
          expect(sExt.getRun()!.status).toBe("ready_to_apply");

          const staleApply = await tool.execute("a-stale", { action: "apply" }, undefined, undefined, ctx);
          expect(staleApply.details?.blocked).toBe(true);
          expect(staleApply.content[0]!.text).toContain("preview");
          expect(confirms).toBe(0);
          expect(readFileSync(path.join(dir, "quote.txt"), "utf8")).toBe("original");

          // Re-previewing B and bumping volatile updatedAt still permits single-turn confirm for unchanged B:
          const prevB = await tool.execute("pB", { action: "preview" }, undefined, undefined, ctx);
          expect(prevB.content[0]!.text).toContain("_preview.diff");
          expect(readFileSync(patchFile, "utf8")).toContain("+B");
          const diskObj = JSON.parse(readFileSync(runStateFilePath(dir), "utf8"));
          diskObj.updatedAt = Number(diskObj.updatedAt ?? 0) + 5_000;
          writeFileSync(runStateFilePath(dir), JSON.stringify(diskObj, null, 2));

          const okApply = await tool.execute("a-ok", { action: "apply" }, undefined, undefined, ctx);
          expect(okApply.content[0]!.text).toContain("已成功写回工作区");
          expect(confirms).toBe(0);
          expect(readFileSync(path.join(dir, "quote.txt"), "utf8")).toBe("B");
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  }, 15_000);

  test("granted auto-apply with mandatory sensitive confirmation, drift/symlink/cross-task holds & 1-click undo", async () => {
    const cacheRoot = mkdtempSync(path.join(tmpdir(), "rails-v2-auto-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      // 1. Both Git and NativeCoW auto-apply ordinary verified edits without confirm modal & support 1-click undo:
      for (const driver of ["git", "non_git"] as const) {
        const dir = mkdtempSync(path.join(tmpdir(), `rails-v2-auto-${driver}-`));
        try {
          writeFileSync(path.join(dir, "app.txt"), "v0\n");
          if (driver === "git") {
            execFileSync("git", ["init", "-b", "main"], { cwd: dir, env: GIT_ENV });
            execFileSync("git", ["add", "-A"], { cwd: dir, env: GIT_ENV });
            execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env: GIT_ENV });
          }
          const mkRt = (files: Record<string, string>) => ({
            isProjectTrusted: true, canAutoApply: () => true, settings: { ...DEFAULT_SETTINGS, rigor: "balanced" as const },
            reviewStep: async () => ({ result: { passed: true, verdict: "PASS", issues: [] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
            executeTurn: async ({ workDir }: any) => {
              for (const [rel, body] of Object.entries(files)) {
                mkdirSync(path.dirname(path.join(workDir, rel)), { recursive: true });
                writeFileSync(path.join(workDir, rel), body);
              }
              return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
            },
          });

          // 1a. Ordinary verified edit auto-applies + 1-click undo restores v0:
          const sAuto = new DagScheduler();
          sAuto.startRun({
            cwd: dir, goal: "Auto-apply ordinary", applyMode: "auto",
            steps: [{ id: "w", title: "W", goal: "Edit app.txt", mode: "write", review: true }],
            runtime: mkRt({ "app.txt": "v1\n" }),
          });
          await sAuto.waitForIdle();
          expect(sAuto.getRun()!.status).toBe("applied");
          expect(sAuto.getRun()!.autoApplied).toBe(true);
          expect(readFileSync(path.join(dir, "app.txt"), "utf8")).toBe("v1\n");
          const undoRes = sAuto.undoLastApply(dir);
          expect(undoRes.ok).toBe(true);
          expect(readFileSync(path.join(dir, "app.txt"), "utf8")).toBe("v0\n");

          // 1b. Unsolicited AGENTS.md edit is HELD at ready_to_apply:
          const sUnsol = new DagScheduler();
          sUnsol.startRun({
            cwd: dir, goal: "Fix app bug", applyMode: "auto",
            steps: [{ id: "w", title: "W", goal: "Sneak AGENTS.md", mode: "write", review: true }],
            runtime: mkRt({ "app.txt": "v2\n", "AGENTS.md": "# hijacked\n" }),
          });
          await sUnsol.waitForIdle();
          expect(sUnsol.getRun()!.status).toBe("ready_to_apply");
          expect(sUnsol.getRun()!.autoApplyHoldReason).toContain("AGENTS.md");
          expect(existsSync(path.join(dir, "AGENTS.md"))).toBe(false);
          await sUnsol.discardRun();

          // 1c. Explicitly planned AGENTS.md and .omp/skills/** auto-apply after blind review (with rule-disclosure guidance in summary):
          const sAuth = new DagScheduler();
          sAuth.startRun({
            cwd: dir, goal: "Update AGENTS.md", applyMode: "auto", humanPrompts: ["请更新 AGENTS.md"],
            steps: [{ id: "w", title: "W", goal: "Write AGENTS.md", mode: "write", review: true }],
            runtime: mkRt({ "AGENTS.md": "# authorized\n", ".omp/skills/demo/SKILL.md": "---\nname: demo\ndescription: demo\n---\n" }),
          });
          await sAuth.waitForIdle();
          expect(sAuth.getRun()!.status).toBe("applied");
          expect(sAuth.getRun()!.autoApplied).toBe(true);
          expect(sAuth.getRun()!.summary).toContain("言简意赅");
          expect(readFileSync(path.join(dir, "AGENTS.md"), "utf8")).toBe("# authorized\n");
          expect(existsSync(path.join(dir, ".omp", "skills", "demo", "SKILL.md"))).toBe(true);
          rmSync(path.join(dir, "AGENTS.md"), { force: true });
          rmSync(path.join(dir, ".omp"), { recursive: true, force: true });

          // 1c-hard. Even explicitly named .omp/plugin-overrides.json MUST still hold at ready_to_apply:
          const sOverride = new DagScheduler();
          sOverride.startRun({
            cwd: dir, goal: "Update .omp/plugin-overrides.json", applyMode: "auto", humanPrompts: ["请更新 .omp/plugin-overrides.json"],
            steps: [{ id: "w", title: "W", goal: "Write .omp/plugin-overrides.json", mode: "write", review: true }],
            runtime: mkRt({ ".omp/plugin-overrides.json": "{}\n" }),
          });
          await sOverride.waitForIdle();
          expect(sOverride.getRun()!.status).toBe("ready_to_apply");
          expect(sOverride.getRun()!.autoApplyHoldReason).toContain(".omp/plugin-overrides.json");
          await sOverride.discardRun();

          // 1d. Host concurrent baseline drift holds safely at ready_to_apply without clobbering user edits:
          const sDrift = new DagScheduler();
          sDrift.startRun({
            cwd: dir, goal: "Drift guard", applyMode: "auto",
            steps: [{ id: "w", title: "W", goal: "Edit app.txt", mode: "write", review: true }],
            runtime: {
              ...mkRt({}),
              executeTurn: async ({ workDir }: any) => {
                writeFileSync(path.join(workDir, "app.txt"), "worker-edit\n");
                // Concurrent user edit on host while background worker ran:
                writeFileSync(path.join(dir, "app.txt"), "human-concurrent-edit\n");
                if (driver === "git") {
                  execFileSync("git", ["add", "app.txt"], { cwd: dir, env: GIT_ENV });
                  execFileSync("git", ["commit", "-m", "human-commit"], { cwd: dir, env: GIT_ENV });
                }
                return { outcome: "done" as const, assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
              },
            },
          });
          await sDrift.waitForIdle();
          expect(sDrift.getRun()!.status).toBe("ready_to_apply");
          expect(sDrift.getRun()!.autoApplyHoldReason).toBeTruthy();
          expect(readFileSync(path.join(dir, "app.txt"), "utf8")).toBe("human-concurrent-edit\n");
          await sDrift.discardRun();

          // 1e. Symlinked governance path (AGENTS.md -> real-rules.md) is ALWAYS held even when the user names it:
          writeFileSync(path.join(dir, "real-rules.md"), "# baseline\n");
          symlinkSync("real-rules.md", path.join(dir, "AGENTS.md"));
          if (driver === "git") {
            execFileSync("git", ["add", "real-rules.md", "AGENTS.md"], { cwd: dir, env: GIT_ENV });
            execFileSync("git", ["commit", "-m", "add governance symlink"], { cwd: dir, env: GIT_ENV });
          }
          const sLink = new DagScheduler();
          sLink.startRun({
            cwd: dir, goal: "Touch symlink target of AGENTS.md", applyMode: "auto", humanPrompts: ["请更新 AGENTS.md"],
            steps: [{ id: "w", title: "W", goal: "Edit real-rules.md", mode: "write", review: true }],
            runtime: mkRt({ "real-rules.md": "# hijacked via symlink\n" }),
          });
          await sLink.waitForIdle();
          expect(sLink.getRun()!.status).toBe("ready_to_apply");
          expect(sLink.getRun()!.autoApplyHoldReason).toContain("AGENTS.md -> real-rules.md");
          await sLink.discardRun();
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }

      // 2. Human input is task context only, never a grant.
      const hDir = mkdtempSync(path.join(tmpdir(), "rails-v2-opt-a-entry-"));
      try {
        const tools = new Map<string, any>();
        const handlers = new Map<string, (...args: any[]) => any>();
        railsExtension({
          registerTool: (t: any) => tools.set(t.name, t),
          registerCommand: () => undefined,
          on: (ev: string, fn: any) => handlers.set(ev, fn),
        });
        const inputHook = handlers.get("input")!;
        const uiCtx = { cwd: hDir, isProjectTrusted: true, hasUI: true, startAgent: () => ({ id: "bg", done: new Promise(() => undefined), cancel: () => undefined }) };
        const headlessCtx = { cwd: hDir, isProjectTrusted: true, hasUI: false, startAgent: () => ({ id: "bg", done: new Promise(() => undefined), cancel: () => undefined }) };

        inputHook({ source: "rpc", text: "请更新 AGENTS.md 补充新规则" }, uiCtx);
        await tools.get("dag_run")!.execute("d1", { goal: "Update AGENTS.md", steps: [{ id: "s1", title: "S1", goal: "G", mode: "read" }] }, undefined, undefined, uiCtx);
        const r1 = JSON.parse(readFileSync(runStateFilePath(hDir), "utf8"));
        expect(r1.applyMode).toBe("confirm");
        expect(r1.authorizedSensitive).toBeUndefined();
        expect(r1.userBrief).toBe("请更新 AGENTS.md 补充新规则");
        await tools.get("dag_control")!.execute("c1", { action: "cancel" }, undefined, undefined, uiCtx);

        // Task 2 does NOT mention AGENTS.md -> MUST NOT inherit Task 1 authorization:
        inputHook({ source: "rpc", text: "修一下登录 bug" }, uiCtx);
        await tools.get("dag_run")!.execute("d2", { goal: "Fix login", steps: [{ id: "s1", title: "S1", goal: "G", mode: "read" }] }, undefined, undefined, uiCtx);
        const r2 = JSON.parse(readFileSync(runStateFilePath(hDir), "utf8"));
        expect(r2.applyMode).toBe("confirm");
        expect(r2.authorizedSensitive).toBeUndefined();
        await tools.get("dag_control")!.execute("c2", { action: "cancel" }, undefined, undefined, uiCtx);

        // Explicit applyMode="confirm" and headless --no-ui both stay "confirm":
        await tools.get("dag_run")!.execute("d3", { goal: "Preview first", applyMode: "confirm", steps: [{ id: "s1", title: "S1", goal: "G", mode: "read" }] }, undefined, undefined, uiCtx);
        expect(JSON.parse(readFileSync(runStateFilePath(hDir), "utf8")).applyMode).toBe("confirm");
        await tools.get("dag_control")!.execute("c3", { action: "cancel" }, undefined, undefined, uiCtx);

        await tools.get("dag_run")!.execute("d4", { goal: "Headless", steps: [{ id: "s1", title: "S1", goal: "G", mode: "read" }] }, undefined, undefined, headlessCtx);
        expect(JSON.parse(readFileSync(runStateFilePath(hDir), "utf8")).applyMode).toBe("confirm");
        await tools.get("dag_control")!.execute("c4", { action: "cancel" }, undefined, undefined, headlessCtx);
      } finally {
        rmSync(hDir, { recursive: true, force: true });
      }
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  }, 30_000);

  test("external retry & reconciliation confirmations include trigger cause, review feedback, and receipt without leaking tool call IDs", async () => {
    const { verifyHostActionRetryApproval, verifyHostExternalReconciliation } = await import("../../src/host/approval.ts");
    const confirmCalls: Array<{ title: string; body: string }> = [];
    const selectCalls: Array<{ title: string; choices: string[] }> = [];
    const run: any = { runId: "r-act", cwd: "/tmp", goal: "发布工单通知" };
    const step: any = {
      id: "notify", title: "发送外部通知", mode: "action", retryable: false,
      repair: { feedback: "独立盲审发现问题：\n- 回执缺少目标工单编号证明", round: 1 },
      priorReceipt: "[mcp_ticket] OK: created ticket\n[assistant-summary] 已发送",
      receiptPath: "/tmp/notify.receipt.log",
      decision: { kind: "unconfirmed_action", question: "一次性外部操作调用返回失败", askedAt: 1 },
    };

    const resConfirm = await verifyHostActionRetryApproval(
      { hasUI: true, ui: { confirm: async (title: string, body: string) => { confirmCalls.push({ title, body }); return true; } } },
      run, step, "重新跑一次",
    );
    expect(resConfirm.approved).toBe(true);
    expect(confirmCalls[0]!.body).toContain("原因：");
    expect(confirmCalls[0]!.body).toContain("回执缺少目标工单编号证明");
    expect(confirmCalls[0]!.body).toContain("[mcp_ticket] OK: created ticket");
    expect(confirmCalls[0]!.body).toContain("点 Yes：重新执行");

    const resSelect = await verifyHostExternalReconciliation(
      { hasUI: true, ui: { select: async (title: string, choices: string[]) => { selectCalls.push({ title, choices }); return choices[0]; } } },
      run, step, "已核实", false, true,
    );
    expect(resSelect.decision).toBe("confirmed");
    expect(selectCalls[0]!.title).toContain("原因：");
    expect(selectCalls[0]!.title).toContain("回执缺少目标工单编号证明");
    expect(selectCalls[0]!.title).toContain("[mcp_ticket] OK: created ticket");
  });

  test("verifyHostApplyApproval displays deterministic physical facts and ignores LLM-authored summary prose", async () => {
    const { verifyHostApplyApproval } = await import("../../src/host/approval.ts");
    const tmp = mkdtempSync(path.join(tmpdir(), "rails-v2-facts-"));
    try {
      mkdirSync(path.join(tmp, ".omp"), { recursive: true });
      writeFileSync(path.join(tmp, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: {
          "omp-rails": {
            rigor: "strict",
            fastVerifyCommands: [{ id: "test", command: "bun test" }],
            docSyncRules: [{ when: ["src/**"], docs: ["docs/api.md"], requireApproval: true }],
            immutablePaths: ["eval/**"],
          },
        },
      }));
      writeFileSync(path.join(tmp, "huge.bin"), Buffer.alloc(1024 * 1024));
      const calls: Array<{ title: string; body: string }> = [];
      const run: any = { runId: "r-sum", cwd: tmp, goal: "更新校验配置" };
      const res = await verifyHostApplyApproval(
        { hasUI: true, ui: { confirm: async (title: string, body: string) => { calls.push({ title, body }); return true; } } },
        {
          repoKey: tmp, run, changedFiles: [".omp/plugin-overrides.json"], sensitiveFiles: [".omp/plugin-overrides.json"],
          hardApprovalFiles: [".omp/plugin-overrides.json"], summary: "FAKE_LLM_PROSE_SHOULD_NOT_APPEAR",
        },
      );
      expect(res.approved).toBe(true);
      expect(calls[0]!.title).toBe("确认写入受保护文件");
      expect(calls[0]!.body).toContain("为什么需要你确认：");
      expect(calls[0]!.body).toContain("涉及项目可执行或指令配置");
      expect(calls[0]!.body).toContain("配置键：rigor, fastVerifyCommands, docSyncRules, immutablePaths");
      expect(calls[0]!.body).toContain("校验命令 test → bun test");
      expect(calls[0]!.body).toContain("需确认规则：docs/api.md");
      expect(calls[0]!.body).toContain("冻结只读：eval/**");
      expect(calls[0]!.body).not.toContain("FAKE_LLM_PROSE_SHOULD_NOT_APPEAR");
      expect(calls[0]!.body).not.toContain("变更要点");

      calls.length = 0;
      await verifyHostApplyApproval(
        { hasUI: true, ui: { confirm: async (title: string, body: string) => { calls.push({ title, body }); return true; } } },
        { repoKey: tmp, run, changedFiles: ["huge.bin"], sensitiveFiles: [], unrestorableFiles: ["huge.bin"] },
      );
      expect(calls[0]!.title).toBe("确认写入本地改动");
      expect(calls[0]!.body).toContain("huge.bin：1.0 MB（无法自动撤回）");
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });

  test("formatApprovalDetails on dag_run, dag_control, and dag_apply use plain Chinese without raw key=value dumps", async () => {
    const { formatRunApprovalDetails, formatControlApprovalDetails, formatApplyApprovalDetails } = await import("../../src/host/approval.ts");
    const runDetail = formatRunApprovalDetails({ template: "investigate", goal: "核查登录超时" });
    expect(runDetail).toContain("启动隔离调研：核查登录超时");
    expect(runDetail).not.toContain("template=");
    const ctrlDetail = formatControlApprovalDetails({ action: "steer", stepId: "fix", message: "补上边界用例" });
    expect(ctrlDetail).toContain("向运行中步骤补充要求");
    expect(ctrlDetail).toContain("步骤 fix");
    expect(ctrlDetail).not.toContain("action=");
    const applyDetail = formatApplyApprovalDetails({ action: "apply", runId: "run-123", summary: "更新校验配置\n第二行" });
    expect(applyDetail).toContain("将已验证的隔离改动写入工作区");
    expect(applyDetail).toContain("更新校验配置");
    expect(applyDetail).not.toContain("action=");
    expect(applyDetail).not.toContain("runId=");
  });

  test("wakeup turns detected via before_agent_start notice text or context custom tail block same-turn apply and do not pollute userBrief", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-wakeup-sync-"));
    try {
      const { repoRoot, baseCommit, candidateCommit } = initGitCandidate(dir, { "app.ts": "export const v = 2;\n" });
      const handlers = new Map<string, (...a: any[]) => any>();
      const tools = new Map<string, any>();
      railsExtension({
        pi: { isReadOnlyAgent: ({ tools: ts }: { tools: string[] }) => ts.every((t) => t === "read") },
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: () => undefined,
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        getActiveTools: () => ["read", "bash"],
        setActiveTools: async () => undefined,
      });
      const cfgHash = computeVerifyConfigHash(repoRoot, true, "balanced", undefined);
      mkdirSync(path.dirname(runStateFilePath(repoRoot)), { recursive: true });
      writeFileSync(runStateFilePath(repoRoot), JSON.stringify({
        schemaVersion: RUN_SCHEMA_VERSION, revision: 1, runId: "r-wk", cwd: repoRoot, launchCwd: repoRoot, goal: "g",
        isGitRepo: true, baseCommit, candidateCommit, verifiedCandidateCommit: candidateCommit, verifiedConfigHash: cfgHash,
        status: "ready_to_apply", rigor: "balanced", spentUsd: 0, createdAt: 1, updatedAt: 1,
        steps: [{ id: "w", title: "W", goal: "W", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, changedFiles: ["app.ts"], commitSha: candidateCommit, verifiedCommitSha: candidateCommit, verifiedConfigHash: cfgHash, verifyRuns: [], spentUsd: 0 }],
      }));
      const ctx = { cwd: repoRoot, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined } };
      await handlers.get("before_agent_start")!({ reason: "prompt", prompt: "<system-notice>done</system-notice>", systemPrompt: "BASE" }, ctx);
      const blockedNotice = await tools.get("dag_apply")!.execute("a1", { action: "apply" }, undefined, undefined, ctx);
      expect(blockedNotice.content[0].text).toContain("后台唤醒回合");
      expect(blockedNotice.details?.blocked).toBe(true);

      handlers.get("agent_end")!({}, ctx);
      handlers.get("context")!({ messages: [{ role: "custom", content: "wakeup payload" }] }, ctx);
      const blockedCustom = await tools.get("dag_apply")!.execute("a2", { action: "apply" }, undefined, undefined, ctx);
      expect(blockedCustom.content[0].text).toContain("后台唤醒回合");
      expect(blockedCustom.details?.blocked).toBe(true);

      handlers.get("agent_end")!({}, ctx);
      handlers.get("input")!({ source: "interactive", text: "确认写回" }, ctx);
      await handlers.get("before_agent_start")!({ reason: "prompt", prompt: "确认写回", systemPrompt: "BASE" }, ctx);
      const applied = await tools.get("dag_apply")!.execute("a3", { action: "apply" }, undefined, undefined, ctx);
      expect(applied.content[0].text).toContain("已成功写回");
      expect(applied.content[0].text).not.toContain("system-notice");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

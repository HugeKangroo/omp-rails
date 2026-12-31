import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDagSteps } from "../../src/core/dag-graph.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import type { RunState } from "../../src/core/types.ts";
import { externalIssue, requiresReconciliation } from "../../src/core/receipts.ts";
import { DagScheduler, runStateFilePath } from "../../src/runner/dag-scheduler.ts";
import type { SchedulerRuntime } from "../../src/runner/step-verify.ts";

const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
const done = { outcome: "done", assistantText: "ok", usage } as const;
const settings = { ...DEFAULT_SETTINGS, rigor: "balanced" as const };
const after = { id: "after", title: "notify", goal: "notify", mode: "read" as const, review: false, dependsOn: ["first"] };
const oldCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
const roots: string[] = [];
function project() {
  const root = mkdtempSync(join(tmpdir(), "rails-outcome-"));
  roots.push(root);
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
  const cwd = join(root, "project");
  mkdirSync(cwd);
  return cwd;
}
afterEach(() => {
  if (oldCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = oldCache;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("legacy omitted retry policy and explicit retryable=false respect pending confirmation on restart", async () => {
  for (const scenario of ["legacy", "approved", "decision-only"]) {
    const policy = scenario === "decision-only" ? true : undefined;
    const cwd = project(), file = runStateFilePath(cwd), trace: string[] = [];
    const runtime: SchedulerRuntime = {
      settings, isProjectTrusted: true,
      async executeTurn({ step, readOnlyRepair, onExternalSideEffect }) {
        if (step.id === "after") trace.push("notify");
        else if (!readOnlyRepair) {
          trace.push("register");
          onExternalSideEffect?.({ phase: "start", toolName: "register", callId: "1", target: "https://api.example/cam" });
          if (trace.length > 1) onExternalSideEffect?.({ phase: "result", toolName: "register", callId: "1", receipt: "ok" });
        }
        return done;
      },
    };
    const initial = new DagScheduler();
    initial.startRun({ cwd, goal: "register once", runtime, steps: [
      { id: "first", title: "first", goal: "register", mode: "action", retryable: false }, after,
    ] });
    await initial.waitForIdle();
    const old: RunState = JSON.parse(readFileSync(file, "utf8"));
    expect(old.steps[0]!.decision?.kind).toBe("unconfirmed_action");
    expect(old.steps[0]!.decision?.interruptedCall).toContain("register");
    old.steps[0]!.retryable = policy;
    if (scenario === "decision-only") {
      delete old.steps[0]!.lastExternalFailed;
      delete old.steps[0]!.actionLedger;
      delete old.steps[0]!.externalOutcomeUnconfirmed;
    }
    writeFileSync(file, JSON.stringify(old));
    const next = new DagScheduler();
    next.hydrate(cwd);
    expect(next.getRun()!.steps[0]!.retryable).toBe(policy === true);
    await next.answerDecision("first", "2", runtime);
    await next.waitForIdle();
    expect(next.getRun()!.status).toBe("waiting_decision");
    expect(trace).toEqual(["register"]);
    const approve = scenario === "approved";
    await next.answerDecision("first", approve ? "重新执行一次" : "1", runtime, {
      allowActionRetry: approve,
      decisionAction: approve ? "retry_once" : "confirmed_done",
    });
    await next.waitForIdle();
    expect(trace).toEqual(approve ? ["register", "register", "notify"] : ["register", "notify"]);
  }
});

test("externalIssue and requiresReconciliation apply strictly to lost-receipt one-shot actions and never lock write steps or returned errors", () => {
  const retryableStep = buildDagSteps([{ id: "query", title: "query", goal: "check", mode: "action", retryable: true }])[0]!;
  retryableStep.actionLedger = { inFlight: ["id:query:1"], failedCalls: [], succeededCalls: 0, seq: 1 };
  expect(externalIssue(retryableStep)).toBeUndefined();
  expect(requiresReconciliation(retryableStep)).toBe(false);

  const writeStep = buildDagSteps([{ id: "w", title: "write", goal: "edit", mode: "write" }])[0]!;
  writeStep.hadExternalSideEffect = true;
  writeStep.repair = { feedback: "fix", round: 1 };
  expect(externalIssue(writeStep)).toBeUndefined();
  expect(requiresReconciliation(writeStep)).toBe(false);

  const oneShotReturnedErr = buildDagSteps([{ id: "submit", title: "submit", goal: "post", mode: "action", retryable: false }])[0]!;
  oneShotReturnedErr.lastExternalFailed = true;
  oneShotReturnedErr.actionLedger = { inFlight: [], failedCalls: ["bash:git-ls-files"], succeededCalls: 0, seq: 1 };
  expect(externalIssue(oneShotReturnedErr)).toBeUndefined();
  expect(requiresReconciliation(oneShotReturnedErr)).toBe(false);

  const oneShotInFlight = buildDagSteps([{ id: "submit", title: "submit", goal: "post", mode: "action", retryable: false }])[0]!;
  oneShotInFlight.actionLedger = { inFlight: ["id:submit:1"], failedCalls: [], succeededCalls: 0, seq: 1 };
  expect(externalIssue(oneShotInFlight)).toBe("unknown");
  expect(requiresReconciliation(oneShotInFlight)).toBe(true);

  const oneShotMidDecision = buildDagSteps([{ id: "submit", title: "submit", goal: "post", mode: "action", retryable: false }])[0]!;
  oneShotMidDecision.hadExternalSideEffect = true;
  expect(requiresReconciliation(oneShotMidDecision)).toBe(false);
  oneShotMidDecision.repair = { feedback: "polish report", round: 1 };
  expect(requiresReconciliation(oneShotMidDecision)).toBe(true);
});

test("ordinary questions accept natural language answers, reject out-of-range indices and counter-questions, and honor explicit cancel commands", async () => {
  const answerUrl = "https://example.invalid/catalog?query=two";
  for (const reply of ["取消", "停止", "stop", "cancel", "请先查一下第 2 页", answerUrl]) {
    const cwd = project(), s = new DagScheduler(), trace: string[] = [];
    const runtime: SchedulerRuntime = {
      settings, isProjectTrusted: true,
      async executeTurn({ step }) {
        trace.push(step.id);
        return step.id === "first" && step.attempt === 1
          ? { ...done, outcome: "needs_decision", decision: { question: "下一步？", options: ["方案 A", "取消本次任务"], askedAt: Date.now() } }
          : done;
      },
    };
    s.startRun({ cwd, goal: "wait", runtime, steps: [{ id: "first", title: "first", goal: "ask", mode: "read" }, after] });
    await s.waitForIdle();
    for (const nonAnswer of ["9", "能否取消本次任务？", "cancel?"]) {
      await s.answerDecision("first", nonAnswer, runtime);
      expect(s.getRun()!.status).toBe("waiting_decision");
    }
    await s.answerDecision("first", reply, runtime);
    await s.waitForIdle();
    const isCancel = ["取消", "停止", "stop", "cancel"].includes(reply);
    expect(s.getRun()!.status).toBe(isCancel ? "cancelled" : "completed");
    expect(trace).toEqual(isCancel ? ["first"] : ["first", "first", "after"]);
  }
});

test("one-shot action returned exit errors do not freeze while missing receipts pause with concrete target and confirmed_done skips replay", async () => {
  for (const [result, expectedHold] of [["error", false], ["missing", true], ["ok", false]] as const) {
    const cwd = project(), s = new DagScheduler(), trace: string[] = [];
    const runtime: SchedulerRuntime = {
      settings, isProjectTrusted: true,
      async executeTurn({ step, readOnlyRepair, onExternalSideEffect }) {
        if (step.id === "after") trace.push("notify");
        else if (!readOnlyRepair) {
          trace.push("register");
          onExternalSideEffect?.({ phase: "start", toolName: "register", callId: "1", target: "https://api.example/cam" });
          if (result !== "missing") onExternalSideEffect?.({ phase: "result", toolName: "register", callId: "1", isError: result === "error" });
        }
        return done;
      },
      async reviewStep() { return { result: { passed: true, verdict: "PASS", issues: [] }, usage }; },
    };
    s.startRun({ cwd, goal: "notify only after registration", runtime, steps: [
      { id: "first", title: "first", goal: "register", mode: "action", verify: ["test -d ."], retryable: false },
      after,
    ] });
    await s.waitForIdle();
    if (expectedHold) {
      expect(trace).toEqual(["register"]);
      expect(s.getRun()!.steps[0]!.decision?.kind).toBe("unconfirmed_action");
      expect(s.getRun()!.steps[0]!.decision?.question).toContain("https://api.example/cam");
      await s.answerDecision("first", "2", runtime);
      expect(s.getRun()!.status).toBe("waiting_decision");
      await s.answerDecision("first", "已确认外部已生效", runtime, { decisionAction: "confirmed_done" });
      await s.waitForIdle();
      expect(s.getRun()!.steps[0]!.status).toBe("passed");
    }
    expect(trace).toEqual(["register", "notify"]);
    expect(s.getRun()!.status).toBe("completed");
  }
});

test("camera-account regression: local pre-check exit 1 inside retryable=false action never hijacks ordinary need_decision or strips tools", async () => {
  const cwd = project(), s = new DagScheduler(), readOnlyFlags: Array<boolean | undefined> = [];
  const runtime: SchedulerRuntime = {
    settings: { ...settings, rigor: "fast" }, isProjectTrusted: true,
    async executeTurn({ step, readOnlyRepair, onExternalSideEffect }) {
      readOnlyFlags.push(readOnlyRepair);
      if (step.attempt === 1) {
        onExternalSideEffect?.({ phase: "start", toolName: "bash", callId: "chk", target: "git ls-files --error-unmatch cam.yaml" });
        onExternalSideEffect?.({ phase: "result", toolName: "bash", callId: "chk", isError: true, receipt: "exit 1" });
        return { ...done, outcome: "needs_decision", decision: { question: "选哪个账号组？", options: ["测试组", "正式组"], askedAt: Date.now() } };
      }
      return done;
    },
  };
  s.startRun({ cwd, goal: "提交相机账号申请", runtime, steps: [{ id: "apply_cam", title: "提交相机账号申请", goal: "申请", mode: "action", retryable: false }] });
  await s.waitForIdle();
  expect(s.getRun()!.steps[0]!.decision?.kind).toBeUndefined();
  await s.answerDecision("apply_cam", "测试组", runtime);
  await s.waitForIdle();
  expect(s.getRun()!.status).toBe("completed");
  expect(readOnlyFlags).toEqual([undefined, undefined]);
});

test("one-shot action repairs its report without repeating a successful submission after a blind review failure", async () => {
  const cwd = project(), s = new DagScheduler(), trace: string[] = [];
  const runtime: SchedulerRuntime = {
    settings, isProjectTrusted: true,
    async executeTurn({ step, readOnlyRepair, onExternalSideEffect }) {
      if (step.id === "after") trace.push("notify");
      else if (readOnlyRepair) trace.push("repair");
      else {
        trace.push("submit");
        onExternalSideEffect?.({ phase: "start", toolName: "submit", callId: "once" });
        onExternalSideEffect?.({ phase: "result", toolName: "submit", callId: "once", receipt: "OK" });
      }
      return done;
    },
    async reviewStep() {
      const passed = trace.includes("repair");
      return { result: { passed, verdict: passed ? "PASS" : "FAIL", issues: passed ? [] : ["fix the report"] }, usage };
    },
  };
  s.startRun({ cwd, goal: "prepare and review", runtime, steps: [
    { id: "first", title: "first", goal: "submit once", mode: "action", retryable: false, review: true }, after,
  ] });
  await s.waitForIdle();
  expect(s.getRun()!.status).toBe("completed");
  expect(trace).toEqual(["submit", "repair", "notify"]);
});

test("single-step resume never releases a separately paused one-shot export step", async () => {
  const cwd = project();
  const trace: string[] = [];
  let failOnce = true;
  const runtime: SchedulerRuntime = {
    settings: { ...settings, rigor: "fast" }, isProjectTrusted: true,
    async executeTurn({ step, userBrief }) {
      trace.push(step.id);
      if (step.id === "local" && failOnce) {
        failOnce = false;
        return { outcome: "error", assistantText: "", error: "HTTP 503 service unavailable", usage };
      }
      if (step.id === "local") expect(userBrief).toContain("只在本机处理");
      return done;
    },
  };
  const cold = new DagScheduler();
  cold.startRun({
    cwd, goal: "process", runtime,
    steps: [
      { id: "prepare", title: "prepare", goal: "prepare", mode: "read" },
      { id: "local", title: "local", goal: "local", mode: "read", dependsOn: ["prepare"] },
      { id: "export", title: "export", goal: "export", mode: "action", dependsOn: ["prepare"], retryable: false },
    ],
  });
  cold.pauseRun("export");
  await cold.waitForIdle();
  expect(cold.getRun()?.steps[1]?.status).toBe("paused");
  expect(cold.getRun()?.steps[2]?.status).toBe("paused");
  trace.length = 0;
  await cold.resumeRun(runtime, true, "local", ["只在本机处理"]);
  await cold.waitForIdle();
  expect(trace).toEqual(["local"]);
  expect(cold.getRun()?.steps[2]?.status).toBe("paused");
  expect(cold.getRun()?.steps[1]?.status).toBe("passed");
  await expect(cold.resumeRun(runtime, true, "local")).rejects.toThrow(/不可恢复/);
});

test("ordinary decisions accept compound answers ending with a question while pure counter-questions and held actions stay blocked", async () => {
  const { interpretDecision } = await import("../../src/core/decisions.ts");
  const ordinary = buildDagSteps([{ id: "d", title: "d", goal: "g", mode: "read" }])[0]!;
  ordinary.decision = { question: "选哪个方案？", options: ["方案 1", "方案 2"], askedAt: Date.now() };
  expect(interpretDecision(ordinary, "选方案 2，顺便把单测也补上行吗？")?.action).toBe("accept");
  expect(interpretDecision(ordinary, "用第二个，另外需要改文档吗？")).toBeUndefined();
  expect(interpretDecision(ordinary, "请问，这个方案会影响性能吗？")).toBeUndefined();
  expect(interpretDecision(ordinary, "先等等，第一段读到了吗？")).toBeUndefined();
  const held = buildDagSteps([{ id: "a", title: "a", goal: "g", mode: "action", retryable: false }])[0]!;
  held.decision = { kind: "unconfirmed_action", question: "请核实", options: ["已人工核实完成", "保持暂停"], askedAt: Date.now() };
  expect(interpretDecision(held, "已人工核实完成，顺便问下能重试吗？")).toBeUndefined();
  expect(interpretDecision(ordinary, "用第二个，另外需要改文档吗？", false, undefined, "accept")?.action).toBe("accept");
});

test("single-model infra errors delegate retries to OMP native AgentSession.retry and pause cleanly without duplicate plugin retries", async () => {
  const cwd = project();
  const makePi = (errors: string[]) => {
    let calls = 0;
    return {
      getCalls: () => calls,
      pi: {
        createAgentSession: async () => {
          calls += 1;
          const err = errors[calls - 1];
          const messages: any[] = [];
          return {
            session: {
              messages,
              getActiveToolNames: () => ["read"],
              getAllToolNames: () => ["read"],
              setActiveToolsByName: async () => undefined,
              prompt: async () => {
                messages.push(err
                  ? { role: "assistant", stopReason: "error", errorMessage: err, content: [], usage: { inputTokens: 5, outputTokens: 0, costUsd: 0 } }
                  : { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Recovered OK" }], usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 } });
              },
              dispose: async () => undefined,
            },
          };
        },
      },
    };
  };
  const hostCtx = { model: { provider: "main", id: "flash-default", input: ["text"] } };
  const transientPi = makePi(["HTTP 429 Too Many Requests"]);
  const s1 = new DagScheduler();
  s1.startRun({
    cwd, goal: "transient infra pause",
    steps: [{ id: "r", title: "r", goal: "read", mode: "read", review: false }],
    runtime: { pi: transientPi, hostCtx, isProjectTrusted: true, settings: { ...settings, rigor: "fast" } },
  });
  await s1.waitForIdle();
  expect(s1.getRun()!.status).toBe("paused");
  expect(transientPi.getCalls()).toBe(1);

  const quotaPi = makePi(["The usage limit has been reached (code=usage_limit_reached)"]);
  const s2 = new DagScheduler();
  s2.startRun({
    cwd: project(), goal: "permanent quota pause",
    steps: [{ id: "r", title: "r", goal: "read", mode: "read", review: false }],
    runtime: { pi: quotaPi, hostCtx, isProjectTrusted: true, settings: { ...settings, rigor: "fast" } },
  });
  await s2.waitForIdle();
  expect(s2.getRun()!.status).toBe("paused");
  expect(quotaPi.getCalls()).toBe(1);
});

test("integrated review rejection auto-repairs once without rerunning passed branches, then guides extend if still failing", async () => {
  const cwd = project(), ran: string[] = [];
  writeFileSync(join(cwd, "a.txt"), "base\n");
  writeFileSync(join(cwd, "b.txt"), "base\n");
  const runtime: SchedulerRuntime = {
    settings: { ...settings, rigor: "balanced" }, isProjectTrusted: true,
    executeTurn: async ({ step, workDir }) => {
      ran.push(step.id);
      writeFileSync(join(workDir, `${step.id}.txt`), `${step.id}-changed\n`);
      return done;
    },
    reviewStep: async ({ step }) => (step.dependsOn.includes("integrate-fix-1")
      ? { result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage }
      : { result: { passed: false, verdict: "VERDICT: FAIL", issues: ["integration mismatch"] }, usage }),
  };
  const s = new DagScheduler();
  s.startRun({
    cwd, goal: "parallel writes",
    steps: [
      { id: "a", title: "a", goal: "edit a", mode: "write" },
      { id: "b", title: "b", goal: "edit b", mode: "write" },
    ],
    runtime,
  });
  await s.waitForIdle();
  expect(s.getRun()!.status).toBe("ready_to_apply");
  expect(s.getRun()!.integratedRepairRounds).toBe(1);
  expect(ran).toEqual(["a", "b", "integrate-fix-1"]);

  const cwd2 = project(), ran2: string[] = [];
  writeFileSync(join(cwd2, "a.txt"), "base\n");
  writeFileSync(join(cwd2, "b.txt"), "base\n");
  const rt2: SchedulerRuntime = {
    settings: { ...settings, rigor: "balanced" }, isProjectTrusted: true,
    executeTurn: async ({ step, workDir }) => {
      ran2.push(step.id);
      writeFileSync(join(workDir, `${step.id}.txt`), `${step.id}-changed\n`);
      return done;
    },
    reviewStep: async ({ step }) => (step.dependsOn.includes("fix")
      ? { result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage }
      : { result: { passed: false, verdict: "VERDICT: FAIL", issues: ["integration mismatch"] }, usage }),
  };
  const s2 = new DagScheduler();
  s2.startRun({
    cwd: cwd2, goal: "parallel writes fail twice",
    steps: [
      { id: "a", title: "a", goal: "edit a", mode: "write" },
      { id: "b", title: "b", goal: "edit b", mode: "write" },
    ],
    runtime: rt2,
  });
  await s2.waitForIdle();
  expect(s2.getRun()!.status).toBe("failed");
  expect(s2.getRun()!.integratedRepairRounds).toBe(1);
  expect(s2.getRun()!.error).toContain('action="extend"');
  expect(ran2).toEqual(["a", "b", "integrate-fix-1"]);
  s2.extendRun([{ id: "fix", title: "fix", goal: "reconcile a and b", mode: "write", dependsOn: ["integrate-fix-1"] }], rt2);
  await s2.waitForIdle();
  expect(s2.getRun()!.status).toBe("ready_to_apply");
  expect(ran2).toEqual(["a", "b", "integrate-fix-1", "fix"]);
});

test("2-way Git text merge conflict auto-repairs via integrate-fix-1 with single-pass review and forwarded reportPaths", async () => {
  const { execFileSync } = await import("node:child_process");
  const cwd = project();
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd });
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };
  writeFileSync(join(cwd, "shared.txt"), "base\n");
  execFileSync("git", ["add", "-A"], { cwd, env });
  execFileSync("git", ["commit", "-qm", "init"], { cwd, env });

  const reviewed: string[] = [];
  let integrateReports: readonly string[] | undefined;
  const runtime: SchedulerRuntime = {
    settings: { ...settings, rigor: "strict" }, isProjectTrusted: true,
    executeTurn: async ({ step, workDir }) => {
      if (step.id === "integrate-fix-1") {
        expect(step.allowConflictWorktree).toBe(true);
        writeFileSync(join(workDir, "shared.txt"), "alpha+beta\n");
      } else {
        writeFileSync(join(workDir, "shared.txt"), `${step.id}\n`);
      }
      return { outcome: "done", assistantText: `## Summary\n${step.id} done\n` + "detail ".repeat(200), usage };
    },
    reviewStep: async (req) => {
      reviewed.push(req.step.id);
      if (req.step.id === "_integrate") integrateReports = req.reportPaths;
      return { result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage };
    },
  };
  const s = new DagScheduler();
  s.startRun({
    cwd, goal: "resolve 2-way conflict automatically",
    steps: [
      { id: "a", title: "A", goal: "edit shared", mode: "write" },
      { id: "b", title: "B", goal: "edit shared too", mode: "write" },
    ],
    runtime,
  });
  await s.waitForIdle();
  expect(s.getRun()!.status).toBe("ready_to_apply");
  expect(s.getRun()!.integratedRepairRounds).toBe(1);
  expect(reviewed).not.toContain("integrate-fix-1");
  expect(reviewed).toContain("_integrate");
  expect((integrateReports ?? []).length).toBeGreaterThanOrEqual(2);
});

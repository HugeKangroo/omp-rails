import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLocalUriPath } from "../../src/core/paths.ts";
import railsExtension from "../../src/entry.ts";
import { syncHostStatusUi } from "../../src/host/status-ui.ts";
import { runStateFilePath } from "../../src/runner/dag-scheduler.ts";
import { RUN_SCHEMA_VERSION } from "../../src/runner/run-lock.ts";
import { buildBlindReviewGoal } from "../../src/runner/blind-review.ts";
import { buildStepUserPrompt } from "../../src/runner/step-prompt.ts";

const step = { id: "check", title: "Check", goal: "核对报价", mode: "read" };
const plan = { goal: step.goal, steps: [step] };
const hooks = new Map<string, (...args: any[]) => any>();
const tools = new Map<string, any>();
let cwd: string;
const ctx = () => ({
  cwd, isProjectTrusted: true, hasUI: true,
  startAgent: () => ({ id: "bg", done: new Promise(() => undefined) }),
});
async function prompt(text: string, expanded = text) {
  hooks.get("input")!({ source: "rpc", text }, ctx());
  await hooks.get("before_agent_start")!({ reason: "prompt", prompt: expanded, systemPrompt: "base" }, ctx());
}
async function call(name: string, args: object, host: object = ctx()) {
  const result = await tools.get(name).execute("test", args, undefined, undefined, host);
  return result.content[0].text as string;
}
const state = () => JSON.parse(readFileSync(runStateFilePath(cwd), "utf8"));
const prevFallbackLog = process.env.OMP_RAILS_FALLBACK_LOG_PATH;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "rails-brief-"));
  process.env.OMP_RAILS_FALLBACK_LOG_PATH = join(cwd, "fallback.jsonl");
  railsExtension({
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand() {},
    on: (name: string, handler: any) => hooks.set(name, handler),
  });
});
afterEach(async () => {
  if (existsSync(runStateFilePath(cwd))) await call("dag_control", { action: "cancel" });
  if (prevFallbackLog === undefined) delete process.env.OMP_RAILS_FALLBACK_LOG_PATH;
  else process.env.OMP_RAILS_FALLBACK_LOG_PATH = prevFallbackLog;
  rmSync(cwd, { recursive: true, force: true });
});

for (const narrow of [false, true]) {
  const scenario = narrow ? "explicitly selecting the last two turns excludes unrelated history" : "omitting briefTurns includes the request and clarification";
  test(scenario + " for both worker and reviewer", async () => {
    if (narrow) await prompt("解释 AGENTS.md 的用途");
    const request = "含税 USD 31，不得发送";
    const answer = "选方案 1，开工吧";
    await prompt(request, "host prefix: " + request);
    await prompt(answer);
    await call("dag_run", narrow ? { ...plan, briefTurns: 2 } : plan);
    const run = state();
    expect(run.userBrief).toBe(`[1] ${request}\n\n[2] ${answer}`);
    const input = { step: run.steps[0], userBrief: run.userBrief, verifyRuns: [], upstreamSummaries: [], workerOutput: "done", diffStat: "", diffPatch: "" };
    for (const text of [buildStepUserPrompt(input), buildBlindReviewGoal(input)]) {
      expect(text).toContain(request);
      expect(text).toContain(answer);
      expect(text).not.toContain("AGENTS.md");
    }
  });
}

test("a positive count with no pending input starts without a brief", async () => {
  expect(await call("dag_run", { ...plan, briefTurns: 1 })).toContain("已启动");
  expect(state().userBrief).toBeUndefined();
});

test("invalid explicit selections retain all pending turns up to the six-turn limit", async () => {
  for (let i = 1; i <= 7; i++) await prompt("turn " + i);
  for (const briefTurns of [null, 0, 1.5, -2, NaN, Infinity, true, "2"]) {
    expect(await call("dag_run", { ...plan, briefTurns })).toContain("briefTurns");
    expect(existsSync(runStateFilePath(cwd))).toBe(false);
  }
  await call("dag_run", { ...plan, briefTurns: 7 });
  expect(state().userBrief).toBe([2, 3, 4, 5, 6, 7].map((n) => `[${n - 1}] turn ${n}`).join("\n\n"));
});

test("failed start and extension preserve pending input until accepted, then a fresh task starts clean", async () => {
  await prompt("old question");
  await prompt("fresh task");
  await call("dag_run", { ...plan, briefTurns: 1, steps: [{ ...step, dependsOn: ["missing"] }] });
  expect(existsSync(runStateFilePath(cwd))).toBe(false);
  await call("dag_run", { ...plan, briefTurns: 1 });
  expect(state().userBrief).toBe("fresh task");
  const ext = { action: "extend", steps: [{ ...step, id: "verify", dependsOn: ["check"] }] };
  await prompt("核对配送费");
  await prompt("按每单算");
  expect(await call("dag_control", { ...ext, briefTurns: 0 })).toContain("briefTurns");
  expect(state().userBrief).toBe("fresh task");
  await call("dag_control", { ...ext, briefTurns: 3 });
  expect(state().userBrief).toEndWith("[1] 核对配送费\n\n[2] 按每单算");
  await prompt("cancel");
  await call("dag_control", { action: "cancel" });
  await prompt("unrelated");
  await call("dag_run", plan);
  expect(state().userBrief).toBe("unrelated");
});

test("same-turn retries keep only the selected originals and rebuild long briefs under the new run", async () => {
  const request = "核对这份报价：" + "甲".repeat(1300);
  const restriction = "只在本地检查，禁止发送";
  await prompt("不要交接之前的话题");
  await prompt(request);
  await prompt(restriction);
  await call("dag_run", { ...plan, briefTurns: 2 });
  const original = state();
  await control("cancel");
  expect(await call("dag_run", { ...plan, briefTurns: -1 })).toContain("briefTurns");
  expect(await call("dag_run", { ...plan, briefTurns: 6 })).toContain("已启动");
  const retry = state();
  expect(retry.runId).not.toBe(original.runId);
  expect(retry.userBriefPath).toContain(retry.runId);
  expect(existsSync(resolveLocalUriPath(original.localArtifactsDir, original.userBriefPath)!)).toBeFalse();
  expect(readFileSync(resolveLocalUriPath(retry.localArtifactsDir, retry.userBriefPath)!, "utf8")).toBe(`[1] ${request}\n\n[2] ${restriction}`);
  await control("cancel");
  await call("dag_run", { ...plan, briefTurns: 1 });
  expect(state().userBrief).toBe(restriction);
  await control("cancel");
  await call("dag_run", plan);
  expect(state().userBrief).toBe(restriction);
});

test("a failed launch in the background preserves the request across wake-up without granting reply authority", async () => {
  const request = "核对报价，不要提交";
  await prompt(request);
  const brokenHost = { ...ctx(), startAgent() { throw new Error("background unavailable"); } };
  await call("dag_run", { ...plan, briefTurns: 2 }, brokenHost);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(state().status).toBe("failed");
  await hooks.get("agent_end")!({}, ctx());
  await hooks.get("before_agent_start")!({ reason: "async", prompt: "synthetic" }, ctx());
  expect(await call("dag_run", plan)).toContain("已启动");
  const retry = state();
  expect(retry.userBrief).toBe(request);
  await control("cancel");
  retry.status = retry.steps[0].status = "waiting_decision";
  retry.steps[0].decision = { question: "是否提交？", askedAt: 1 };
  writeFileSync(runStateFilePath(cwd), JSON.stringify(retry));
  expect(await answer("check", request)).toContain("已拦截");
  expect(await control("resume")).toContain("已拦截");
  expect(state().status).toBe("waiting_decision");
});

for (const boundary of ["session_start", "session_switch", "session_branch", "cwd", "input", "discard", "completed", "applied", "undone", "replacement"]) {
  test("a consumed brief cannot cross " + boundary, async () => {
    await prompt("prior task");
    await call("dag_run", plan);
    if (boundary === "discard") {
      expect(await call("dag_apply", { action: "discard" })).toContain("已放弃");
    } else {
      await control("cancel");
      if (boundary.startsWith("session_")) await hooks.get(boundary)!({}, ctx());
      else if (boundary === "cwd") {
        const other = join(cwd, "other");
        mkdirSync(other);
        await hooks.get("before_agent_start")!({ reason: "async" }, { ...ctx(), cwd: other });
      } else if (boundary === "input") await prompt("new task");
      else {
        const previous = state();
        if (boundary === "replacement") previous.runId = "other-run";
        else if (boundary === "undone") Object.assign(previous, { status: "completed", undone: true });
        else previous.status = boundary;
        writeFileSync(runStateFilePath(cwd), JSON.stringify(previous));
      }
    }
    expect(await call("dag_run", plan)).toContain("已启动");
    expect(state().userBrief).toBe(boundary === "input" ? "new task" : undefined);
  });
}

test("answer appends all pending originals by default and an invalid selection cannot resume a step", async () => {
  await prompt("先询价");
  await call("dag_run", plan);
  const run = state();
  await call("dag_control", { action: "cancel" });
  run.status = run.steps[0].status = "waiting_decision";
  run.steps[0].decision = { question: "含税吗？", askedAt: 1 };
  writeFileSync(runStateFilePath(cwd), JSON.stringify(run));
  await prompt("USD 31");
  await prompt("含税，只发给我");
  const answer = { action: "answer", stepId: "check", answer: "含税" };
  expect(await call("dag_control", { ...answer, answer: "先不选" })).toContain("已拦截");
  expect(await call("dag_control", { ...answer, briefTurns: 0 })).toContain("briefTurns");
  expect(state().status).toBe("waiting_decision");
  await call("dag_control", { ...answer, briefTurns: 6 });
  expect(state().userBrief).toEndWith("[1] USD 31\n\n[2] 含税，只发给我");
});

for (const boundary of ["session_switch", "session_branch", "cwd", "wakeup"]) {
  test("prompt isolation on " + boundary, async () => {
    await prompt("prior task");
    if (boundary === "cwd") {
      const other = join(cwd, "other");
      mkdirSync(other);
      hooks.get("input")!({ source: "interactive", text: "other project" }, { cwd: other });
    } else if (boundary === "wakeup") {
      await hooks.get("before_agent_start")!({ reason: "async", systemPrompt: "base" }, ctx());
    } else await hooks.get(boundary)!({}, ctx());
    await prompt("new task");
    await call("dag_run", plan);
    expect(state().userBrief).toBe("new task");
  });
}

function seedRun() {
  const base = { ...step, dependsOn: [], join: "all", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 };
  const question = { ...base, status: "waiting_decision", decision: { question: "含税吗？", askedAt: 1 } };
  mkdirSync(join(cwd, ".omp-rails"), { recursive: true });
  writeFileSync(runStateFilePath(cwd), JSON.stringify({
    schemaVersion: RUN_SCHEMA_VERSION, revision: 1, runId: "run-A", cwd, goal: "报价", isGitRepo: false, status: "waiting_decision",
    spentUsd: 0.06, rigor: "fast", createdAt: 1, updatedAt: 100,
    steps: [question, { ...question, id: "file", decision: { question: "上传吗？", askedAt: 2 } }],
  }));
}

test("answers require live human turns and cannot come from a synthetic wakeup, extension input, or pause", async () => {
  seedRun();
  const answer = (stepId: string, answer: string) => call("dag_control", { action: "answer", stepId, answer });
  await prompt("含税，不允许上传。");
  expect(await answer("file", "先不选")).toContain("已拦截");
  expect(await answer("check", "含税")).toContain("runId=run-A");
  await hooks.get("before_agent_start")!({ reason: "async", prompt: "不允许上传" }, ctx());
  expect(await answer("file", "不允许上传")).toContain("已拦截");
  hooks.get("input")!({ source: "extension", text: "允许上传" }, ctx());
  await hooks.get("before_agent_start")!({ reason: "prompt", prompt: "允许上传" }, ctx());
  expect(await answer("file", "允许上传")).toContain("已拦截");
  expect(state().steps[1].status).toBe("waiting_decision");
  await prompt("不允许上传");
  await answer("file", "不允许上传");
  expect(state().steps[1].decisionHistory[0].answer).toBe("不允许上传");
});

test("status identifies an urgent question during parallel work instead of telling the coordinator to wait", async () => {
  seedRun();
  const run = state();
  run.steps[0].decision.timing = "now";
  run.steps.push({ ...run.steps[1], id: "other", status: "running", decision: undefined });
  run.status = "running";
  run.ownerPid = process.ppid;
  writeFileSync(runStateFilePath(cwd), JSON.stringify(run));
  await prompt("现在的进度怎么样？");
  const summary = await call("dag_control", { action: "status" });
  expect(summary).toContain("progress=0/3 已通过 · 1 进行中 · 2 待答复");
  expect(summary).toContain("优先转达步骤 check");
  expect(summary).not.toContain("等待自动唤醒");
});

test("strict mode guards calls even when the current tools are stale or the host rejects a refresh", async () => {
  let active = ["read", "edit", "write", "bash"];
  let reject = false;
  const warnings: string[] = [];
  const host = { ...ctx(), ui: { notify: (text: string) => warnings.push(text) } };
  railsExtension({
    registerTool() {}, registerCommand() {}, on: (name: string, handler: any) => hooks.set(name, handler),
    getActiveTools: () => active, setActiveTools: async (next: string[]) => {
      if (reject) throw new Error("host rejected the update");
      active = next;
    },
  });
  const mode = (mode: string) => writeFileSync(join(cwd, ".omp/plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { mode } } }));
  const start = () => hooks.get("before_agent_start")!({ reason: "prompt", prompt: "开始" }, host);
  const guard = (toolName: string, path: string) => hooks.get("tool_call")!({ toolName, input: { path } }, host);
  mkdirSync(join(cwd, ".omp"));
  mode("off");
  await start();
  mode("strict_coordinator");
  expect(guard("write", "AGENTS.md")?.block).toBe(true);
  expect(guard("write", "local.txt")?.block).toBe(true);
  reject = true;
  await start();
  expect(active).toContain("write");
  expect(warnings.some(s => s.includes("工具列表同步失败"))).toBe(true);
  expect(guard("write", "AGENTS.md")?.block).toBe(true);
  expect(guard("bash", "ignored")?.block).toBe(true);
  expect(guard("bash", "ignored")?.reason).toContain("严格总控模式");
  expect(guard("bash", "ignored")?.reason).toContain("read、grep");
  expect(guard("read", "local.txt")).toBeUndefined();
  reject = false;
  await start();
  expect(active).not.toContain("write");
  mode("off");
  await start();
  expect(active).toContain("write");
  mode("assist");
  await start();
  expect(active).not.toContain("write");
  expect(guard("write", "AGENTS.md")?.block).toBe(true);
});

test("cancelling one question removes it while keeping the other answer and constraints in the same turn", async () => {
  seedRun();
  const text = "取消上传，含税，报价只留在本机";
  await prompt(text);
  const summary = await call("dag_control", { action: "cancel", stepId: "file" });
  expect(summary).not.toContain("上传吗？");
  expect(state().steps[1].status).toBe("cancelled");
  await call("dag_control", { action: "answer", stepId: "check", answer: "含税" });
  expect(state().userBrief).toBe(text);
  expect(state().steps[0].decisionHistory[0].answer).toBe("含税");
});

test("a replacement question cannot inherit the same turn's reply even when the step id is reused", async () => {
  seedRun();
  await prompt("含税");
  const run = state();
  run.steps[0].decision = { question: "允许发送吗？", askedAt: 3 };
  run.revision++;
  writeFileSync(runStateFilePath(cwd), JSON.stringify(run));
  const reply = await call("dag_control", { action: "answer", stepId: "check", answer: "含税" });
  expect(reply).toContain("问题已变化");
  expect(state().steps[0].status).toBe("waiting_decision");
});

const control = (action: string, args: object = {}) => call("dag_control", { action, ...args });
const answer = (stepId: string, answer: string) => control("answer", { stepId, answer });
function seedChoices() {
  seedRun();
  const run = state();
  Object.assign(run.steps[0].decision, { question: "选哪段？", options: ["第一段", "第二段"] });
  Object.assign(run.steps[1].decision, { question: "哪种格式？", options: ["CSV", "JSON"] });
  writeFileSync(runStateFilePath(cwd), JSON.stringify(run));
  return run;
}

test("agent_end expires unused clauses before an OMP wakeup with no input or before_agent_start", async () => {
  seedRun();
  await prompt("含税，只在本机处理。");
  const first = await answer("check", "含税");
  expect(first).not.toContain("请结束本轮");
  expect(first).toContain("转交");
  for (const name of ["agent_end", "agent_start", "turn_start"]) await hooks.get(name)?.({}, ctx());
  expect(await answer("file", "只在本机处理")).toContain("已拦截");
  expect(state().steps[1].decisionHistory).toBeUndefined();
  await prompt("不允许上传");
  await answer("file", "不允许上传");
  expect(state().steps[1].decisionHistory[0].answer).toBe("不允许上传");
});

test("a tool-list refresh can repeat before_agent_start without creating a second human input", async () => {
  seedRun();
  const start = () => hooks.get("before_agent_start")!({ reason: "prompt", prompt: "含税" }, ctx());
  hooks.get("input")!({ source: "extension", text: "含税" }, ctx());
  await start();
  await start();
  expect(await answer("check", "含税")).toContain("已拦截");
  await hooks.get("agent_end")!({}, ctx());
  await prompt("含税");
  await start();
  await answer("check", "含税");
  expect(state().userBrief).toBe("含税");
});

for (const input of ["2，2", "2、1"]) {
  test("each numbered choice consumes its own position in " + input, async () => {
    seedChoices();
    await prompt(input);
    const [left, right] = input.split(/[，、]/);
    await answer("check", left!);
    await answer("file", right!);
    expect(state().steps.map((s: any) => s.answer)).toEqual(["第二段", right === "2" ? "JSON" : "CSV"]);
    expect(state().userBrief).toBe(input);
  });
}

test("out-of-range shorthand stays blocked and leaves valid multi-step choices available", async () => {
  seedChoices();
  await prompt("2、1");
  expect(await answer("check", "3")).toContain("已拦截");
  await answer("check", "2");
  await answer("file", "1");
  expect(state().steps.map((s: any) => s.answer)).toEqual(["第二段", "CSV"]);
});

test("parallel steps sharing the same option label both succeed in one turn without false duplicate lock", async () => {
  const run = seedChoices();
  Object.assign(run.steps[0].decision, { question: "步骤 1 继续吗？", options: ["继续", "跳过"] });
  Object.assign(run.steps[1].decision, { question: "步骤 2 继续吗？", options: ["继续", "跳过"] });
  writeFileSync(runStateFilePath(cwd), JSON.stringify(run));
  await prompt("两个都继续");
  await answer("check", "继续");
  await answer("file", "继续");
  expect(state().steps.map((s: any) => s.answer)).toEqual(["继续", "继续"]);
});

for (const [option, status] of [["暂停", "waiting_decision"], ["取消", "cancelled"], ["只取消这一步", "cancelled"]] as const) {
  test("explicit control keeps the meaning of " + option, async () => {
    const run = seedChoices();
    Object.assign(run.steps[0], { mode: "action", decision: { question: "发送吗？", options: ["发送", option], askedAt: 1 } });
    writeFileSync(runStateFilePath(cwd), JSON.stringify(run));
    await prompt(option);
    await answer("check", option);
    expect(state().steps[0].status).toBe(status);
    expect(state().steps[1].status).toBe(option === "取消" ? "cancelled" : "waiting_decision");
  });
}

for (const input of ["2", "用第二个", "我选第二段"]) {
  test("explicit choice keeps its own original and accepts a correction after a deferral: " + input, async () => {
    seedChoices();
    await prompt("格式稍后定，" + input);
    expect(await answer("check", "格式稍后定")).toContain("已拦截");
    await answer("check", input);
    expect(state().steps[0].decisionHistory).toHaveLength(1);
    expect(state().steps[0].answer).toBe(input === "2" ? "第二段" : input);
    expect(state().userBrief).toBe("格式稍后定，" + input);
    expect(state().steps[1].status).toBe("waiting_decision");
  });
}

for (const input of ["先不选", "第一段读到了吗？", "3", "暂停"]) {
  test("a deferral, question, or out-of-range index does not answer a structured choice: " + input, async () => {
    seedChoices();
    await prompt(input);
    await answer("check", input);
    expect(state().steps[0].status).toBe("waiting_decision");
    expect(state().steps[0].decisionHistory).toBeUndefined();
  });
}

test("a valid first choice does not turn a deferral into an answer to another question", async () => {
  seedChoices();
  await prompt("用第二段，格式稍后定，都不许上传");
  await answer("check", "用第二段");
  await answer("file", "格式稍后定");
  expect(state().steps[0].answer).toBe("用第二段");
  expect(state().steps[1].status).toBe("waiting_decision");
  expect(state().userBrief).toContain("都不许上传");
});

test("a change of options invalidates a quote even at the same timestamp", async () => {
  const run = seedChoices();
  await prompt("2");
  run.steps[0].decision.options.reverse();
  run.revision++;
  writeFileSync(runStateFilePath(cwd), JSON.stringify(run));
  expect(await answer("check", "2")).toContain("问题已变化");
  expect(state().steps[0].status).toBe("waiting_decision");
});

test("shrinking or temporarily deferring the same set of questions does not prompt again", () => {
  const run = seedChoices();
  const notices: string[] = [];
  const sync = () => syncHostStatusUi({ ui: { notify: (text: string) => notices.push(text) } }, "rails", run, { liveTransition: true });
  sync();
  run.status = "running";
  run.steps[0].status = "running";
  sync();
  run.steps[0].status = "passed";
  sync();
  expect(notices).toHaveLength(1);
  run.steps[1].decision.options.push("TSV");
  sync();
  expect(notices).toHaveLength(2);
});

function seedPaused() {
  const base = { ...step, dependsOn: [], join: "all", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0, status: "paused" };
  mkdirSync(join(cwd, ".omp-rails"), { recursive: true });
  writeFileSync(runStateFilePath(cwd), JSON.stringify({
    schemaVersion: RUN_SCHEMA_VERSION, revision: 1, runId: "run-A", cwd, goal: "报价", isGitRepo: false, status: "paused",
    spentUsd: 0.06, rigor: "fast", createdAt: 1, updatedAt: 100,
    steps: [{ ...base, id: "local" }, { ...base, id: "export", mode: "action", goal: "导出" }],
  }));
}

test("same-turn resume cannot reverse a pause even when the host refreshes the tool surface", async () => {
  seedPaused();
  const text = "先别导出，其余继续";
  await prompt(text);
  await control("pause", { stepId: "export" });
  await hooks.get("before_agent_start")!({ reason: "prompt", prompt: text }, ctx());
  expect(await control("resume")).toContain("已拦截");
  expect(await control("resume", { stepId: "export" })).toContain("已拦截");
  expect(state().steps.map((s: any) => s.status)).toEqual(["paused", "paused"]);
  await control("resume", { stepId: "local" });
  expect(state().steps.map((s: any) => s.status)).toEqual(["running", "paused"]);
  expect(state().userBrief).toBe(text);
  await prompt("现在恢复导出");
  await control("resume", { stepId: "export" });
  expect(state().steps[1].status).toBe("running");
});

test("a targeted resume forwards the new restrictions and leaves the other step paused", async () => {
  seedPaused();
  const text = "只恢复本地分析，仍然禁止导出";
  await prompt("查看进度");
  await hooks.get("agent_end")!({}, ctx());
  expect(await control("resume", { stepId: "export" })).toContain("已拦截");
  expect(state().steps.map((s: any) => s.status)).toEqual(["paused", "paused"]);
  await prompt(text);
  await control("resume", { stepId: "local", briefTurns: 1 });
  expect(state().steps.map((s: any) => s.status)).toEqual(["running", "paused"]);
  expect(state().userBrief).toBe(text);
});

test("cancelling the last question clears the closed task's pending original messages", async () => {
  const run = seedChoices();
  run.steps.pop();
  writeFileSync(runStateFilePath(cwd), JSON.stringify(run));
  await prompt("取消本项，A 仅限财务组");
  await control("cancel", { stepId: "check" });
  expect(state().status).toBe("cancelled");
  await prompt("请汇总项目 B");
  await call("dag_run", plan);
  expect(state().userBrief).toBe("请汇总项目 B");
});

test("a stale tool surface does not permit new runs in off mode and respects a fresh native list", async () => {
  let active = ["read", "edit", "write", "bash"];
  let reject = false;
  railsExtension({
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand() {}, on: (name: string, handler: any) => hooks.set(name, handler),
    getActiveTools: () => active, setActiveTools: async (next: string[]) => {
      if (reject) throw new Error("host refused");
      active = next.includes("bash") || next.includes("report_issue") ? next : [...next, "report_issue"];
    },
  });
  mkdirSync(join(cwd, ".omp"));
  const mode = (mode: string) => writeFileSync(join(cwd, ".omp/plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { mode } } }));
  mode("strict_coordinator");
  await prompt("分析 A");
  expect(active).not.toContain("edit");
  await hooks.get("session_switch")!({}, ctx());
  mode("off");
  await prompt("分析 B");
  expect(active).toContain("edit");
  mode("strict_coordinator");
  await prompt("分析 C");
  active = ["read"];
  await hooks.get("session_switch")!({}, ctx());
  mode("off");
  await prompt("分析 D");
  expect(active).not.toContain("edit");
  active = ["read", "edit"];
  mode("strict_coordinator");
  await prompt("回到旧项目");
  expect(active).not.toContain("edit");
  const other = join(cwd, "new-project");
  mkdirSync(other);
  mode("assist");
  await hooks.get("session_switch")!({}, { ...ctx(), cwd: other });
  expect(active).not.toContain("edit");
  reject = true;
  mode("off");
  await prompt("分析 E");
  expect(active).toContain("dag_run");
  expect(await call("dag_run", plan)).toContain("关闭");
  expect(existsSync(runStateFilePath(cwd))).toBe(false);
});

test("unavailable isolation rejects actions at launch and extension without consuming the brief", async () => {
  const cache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  const file = join(cwd, "cache-is-a-file");
  writeFileSync(file, "");
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = file;
  try {
    await prompt("保留这条原话");
    const action = { ...step, id: "run", mode: "action" };
    for (const opts of [{}, { template: "action" }, { steps: [step, action] }]) {
      const error = await call("dag_run", { goal: "核算", ...opts });
      expect(error).toContain("启动失败");
      expect(error).toContain("隔离缓存目录不可写");
      expect(existsSync(runStateFilePath(cwd))).toBeFalse();
    }
    expect(await call("dag_run", plan)).toContain("已启动");
    expect(state().userBrief).toContain("保留这条原话");
    const extend = { action: "extend", steps: [action] };
    expect(await call("dag_control", extend)).toContain("隔离缓存目录不可写");
    expect(state().steps).toHaveLength(1);
    delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    expect(await call("dag_control", extend)).toContain("已追加");
    expect(state().workspaceDriver).toBe("ovnfs");
  } finally {
    if (cache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cache;
  }
});

for (const empty of [null, "", "  "]) {
  test("empty optional launch values use defaults: " + JSON.stringify(empty), async () => {
    await call("dag_run", { goal: "核对", template: empty, branchMode: empty, applyMode: empty });
    expect(state().template).toBe("implement");
    expect(state().applyMode).toBe("auto");
  });
}

test("one layer of quoted launch options tolerates case and whitespace without loosening approval", async () => {
  for (const applyMode of ["preview", '"confirm" now', JSON.stringify('"auto"'), false, ["confirm"], '"auto']) {
    expect(await call("dag_run", {goal:"修改说明", applyMode})).toContain("applyMode");
    expect(existsSync(runStateFilePath(cwd))).toBeFalse();
  }
  await call("dag_run", {goal:"修改说明", template: ' "IMPLEMENT" ', applyMode: ' " Confirm " ', branchMode: " ReAd "});
  expect(state().applyMode).toBe("confirm");
  expect(state().steps[0].mode).toBe("write");
});

test("strict coordinator keeps a direct clarification and hands off the original brief only on request", async () => {
  mkdirSync(join(cwd, ".omp"));
  const settings = { "omp-rails": { mode: "strict_coordinator", rigor: "strict" } };
  writeFileSync(join(cwd, ".omp/plugin-overrides.json"), JSON.stringify({ settings }));
  const request = "先读材料，问我需要比较哪个版本";
  await prompt(request);
  hooks.get("tool_result")!({ toolName: "read", input: { path: "report.md" } }, ctx());
  expect(hooks.has("assistant_message")).toBeFalse();
  expect(existsSync(runStateFilePath(cwd))).toBeFalse();
  await prompt("比较最新两版，交给后台核查");
  await call("dag_run", { goal: "比较最新两版", template: "investigate" });
  expect(state().userBrief).toBe(`[1] ${request}\n\n[2] 比较最新两版，交给后台核查`);
  expect(state().rigor).toBe("strict");
});

test("Option B: unattended failed resume succeeds once per human turn, blocks retry #2 and same-turn dag_run bypass, and keeps safety redlines locked", async () => {
  const { checkUnattendedFailedResume, formatDeliveryReport } = await import("../../src/runner/run-store.ts");
  const seedFailed = (runId = "run-fail-b", extraRun: Record<string, unknown> = {}, step2Override: Record<string, unknown> = {}) => {
    const base = { ...step, dependsOn: [], join: "all", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 };
    mkdirSync(join(cwd, ".omp-rails"), { recursive: true });
    writeFileSync(runStateFilePath(cwd), JSON.stringify({
      schemaVersion: RUN_SCHEMA_VERSION, revision: 1, runId, cwd, goal: "模板交付", isGitRepo: false,
      status: "failed", spentUsd: 0.02, rigor: "fast", createdAt: 1, updatedAt: 100,
      steps: [
        { ...base, id: "s1", status: "passed" },
        { ...base, id: "s2", status: "failed", error: "transient error", ...step2Override },
      ],
      ...extraRun,
    }));
  };
  const closeableHost = () => {
    const c = () => {
      let doneRes!: () => void;
      return {
        cwd, isProjectTrusted: true, hasUI: true,
        startAgent: () => ({ id: "bg", done: new Promise<void>((r) => { doneRes = r; }), close: () => doneRes() }),
      };
    };
    return c;
  };
  const host = closeableHost();

  seedFailed("run-fail-1");
  await prompt("创建两份模板");
  await hooks.get("agent_end")!({}, host());
  await hooks.get("before_agent_start")!({ reason: "async", prompt: "<advisory>retry failed step</advisory>" }, host());
  const firstResume = await call("dag_control", { action: "resume", stepId: "s2" }, host());
  expect(firstResume).toContain("已从保留现场恢复");
  expect(state().autoResumedTurn).toBe(1);
  expect(state().steps.map((s: any) => s.status)).toEqual(["passed", "running"]);
  await call("dag_control", { action: "cancel" }, host());

  seedFailed("run-fail-2", { autoResumedTurn: 1 });
  expect(formatDeliveryReport(state())).toContain("已自动重试 1 次仍未通过");
  expect(await call("dag_control", { action: "resume", runId: "run-fail-2", stepId: "s2" }, host())).toContain("已自动重试过 1 次仍未通过");
  expect(await call("dag_run", plan, host())).toContain("自动重试 1 次后仍失败");

  await prompt("继续重试一次");
  const humanResume = await call("dag_control", { action: "resume", runId: "run-fail-2", stepId: "s2" }, host());
  expect(humanResume).toContain("已从保留现场恢复");
  expect(state().autoResumedTurn).toBeUndefined();
  await call("dag_control", { action: "cancel" }, host());

  await hooks.get("agent_end")!({}, host());
  await hooks.get("before_agent_start")!({ reason: "async", prompt: "<advisory>check</advisory>" }, host());
  seedFailed("run-paused", { status: "paused" }, { status: "paused" });
  expect(await call("dag_control", { action: "resume", runId: "run-paused", stepId: "s2" }, host())).toContain("已拦截");
  seedFailed("run-wait", { status: "waiting_decision" }, { status: "waiting_decision", decision: { question: "确认?", askedAt: 1 } });
  expect(await call("dag_control", { action: "resume", runId: "run-wait", stepId: "s2" }, host())).toContain("已拦截");
  seedFailed("run-ext", {}, { mode: "action", retryable: false, hadExternalSideEffect: true, actionLedger: { inFlight: [], failedCalls: ["api:1"], succeededCalls: 0, seq: 1 } });
  expect(checkUnattendedFailedResume(state(), "s2")).toBe("deny");
  expect(await call("dag_control", { action: "resume", runId: "run-ext", stepId: "s2" }, host())).toContain("已拦截");
});

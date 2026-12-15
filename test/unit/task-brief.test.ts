import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import railsExtension from "../../src/entry.ts";
import { runStateFilePath } from "../../src/runner/dag-scheduler.ts";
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
async function call(name: string, args: object) {
  const result = await tools.get(name).execute("test", args, undefined, undefined, ctx());
  return result.content[0].text as string;
}
const state = () => JSON.parse(readFileSync(runStateFilePath(cwd), "utf8"));
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "rails-brief-"));
  railsExtension({
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand() {},
    on: (name: string, handler: any) => hooks.set(name, handler),
  });
});
afterEach(async () => {
  if (existsSync(runStateFilePath(cwd))) await call("dag_control", { action: "cancel" });
  rmSync(cwd, { recursive: true, force: true });
});

test("selecting the original request and clarification keeps both verbatim while excluding unrelated prior dialogue", async () => {
  await prompt("解释 AGENTS.md 的用途");
  const request = "含税 USD 31，不得发送";
  const answer = "选方案 1，开工吧";
  await prompt(request, "host prefix: " + request);
  await prompt(answer);
  expect(await call("dag_run", plan)).toContain("briefTurns");
  expect(existsSync(runStateFilePath(cwd))).toBe(false);
  for (const briefTurns of [0, 1.5, -2, 4, "2"]) {
    expect(await call("dag_run", { ...plan, briefTurns })).toContain("briefTurns");
  }
  await call("dag_run", { ...plan, briefTurns: 2 });
  const run = state();
  expect(run.userBrief).toBe(`[1] ${request}\n\n[2] ${answer}`);
  const input = { step: run.steps[0], userBrief: run.userBrief, verifyRuns: [], upstreamSummaries: [], workerOutput: "done", diffStat: "", diffPatch: "" };
  for (const text of [buildStepUserPrompt(input), buildBlindReviewGoal(input)]) {
    expect(text).toContain(request);
    expect(text).toContain(answer);
    expect(text).not.toContain("AGENTS.md");
  }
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
  expect(await call("dag_control", ext)).toContain("briefTurns");
  expect(state().userBrief).toBe("fresh task");
  await call("dag_control", { ...ext, briefTurns: 2 });
  expect(state().userBrief).toEndWith("[1] 核对配送费\n\n[2] 按每单算");
  await prompt("cancel");
  await call("dag_control", { action: "cancel" });
  await prompt("unrelated");
  await call("dag_run", plan);
  expect(state().userBrief).toBe("unrelated");
});

test("answer appends the selected originals and ambiguity cannot resume a step", async () => {
  await prompt("先询价");
  await call("dag_run", plan);
  const run = state();
  await call("dag_control", { action: "cancel" });
  run.status = run.steps[0].status = "waiting_decision";
  run.steps[0].decision = { question: "含税吗？", askedAt: 1 };
  writeFileSync(runStateFilePath(cwd), JSON.stringify(run));
  await prompt("含税 USD 31");
  await prompt("只发给我");
  const answer = { action: "answer", stepId: "check", answer: "含税" };
  expect(await call("dag_control", answer)).toContain("briefTurns");
  expect(state().status).toBe("waiting_decision");
  await call("dag_control", { ...answer, briefTurns: 2 });
  expect(state().userBrief).toEndWith("[1] 含税 USD 31\n\n[2] 只发给我");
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

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDagSteps } from "../../src/core/dag-graph.ts";
import { resolveLocalUriPath } from "../../src/core/paths.ts";
import { DEFAULT_SETTINGS as settings } from "../../src/core/settings.ts";
import type { StepInput } from "../../src/core/types.ts";
import { buildBlindReviewGoal } from "../../src/runner/blind-review.ts";
import { DagScheduler, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";

const usage = { costUsd: 0, inputTokens: 0, outputTokens: 0 };
const done = { outcome: "done" as const, assistantText: "done", usage };
const pass = { passed: true, verdict: "PASS", issues: [] };
const step = (id: string, mode: StepInput["mode"], dependsOn: string[] = [], extra: Partial<StepInput> = {}): StepInput =>
  ({ id, title: id, goal: id, mode, dependsOn, review: false, ...extra });
const rootCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
let root: string, cwd: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rails-evidence-"));
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = join(root, "cache");
  cwd = join(root, "project");
  mkdirSync(cwd);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  if (rootCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = rootCache;
});
async function run(steps: StepInput[], runtime: Partial<SchedulerRuntime>) {
  const s = new DagScheduler();
  s.startRun({ goal: "check A", cwd, steps, runtime: { settings, isProjectTrusted: true, ...runtime } });
  await s.waitForIdle();
  return s.getRun()!;
}

for (const scenario of ["timeout", "mixed", "missing", "wrong-id", "repair", "clean"]) {
  test("a one-shot retryable=false timeout, uncertain outcome or prior success prevents replay: " + scenario, async () => {
    let submissions = 0, reviews = 0, next = 0;
    const submit = step("submit", "action", [], { retryable: false, review: true });
    const r = await run([submit, step("next", "read", ["submit"])], {
      async executeTurn({ step: s, readOnlyRepair, onExternalSideEffect: emit }) {
        if (s.id === "next") { next++; return done; }
        if (readOnlyRepair) return done;
        const id = { toolName: "submit", callId: String(++submissions) };
        emit!({ ...id, phase: "start" });
        if (scenario !== "missing") emit!({ ...id, callId: scenario === "wrong-id" ? "2" : id.callId, phase: "result", isError: scenario === "timeout", receipt: "response" });
        if (scenario === "mixed") {
          emit!({ toolName: "status", callId: "2", phase: "start" });
          emit!({ toolName: "status", callId: "2", phase: "result", isError: true });
        }
        return done;
      },
      async reviewStep() {
        const success = ++reviews > 1 || scenario !== "repair";
        return { result: { ...pass, passed: success, issues: success ? [] : ["fix the report"] }, usage };
      },
    });
    const settled = !["missing", "wrong-id"].includes(scenario);
    expect(r.status).toBe(settled ? "completed" : "waiting_decision");
    expect(next).toBe(settled ? 1 : 0);
    expect(submissions).toBe(1);
    if (!settled) {
      expect(reviews).toBe(0);
      expect(r.steps[0]!.decision?.kind).toBe("unconfirmed_action");
    }
    if (scenario === "repair") expect(reviews).toBe(2);
    if (scenario === "wrong-id") {
      expect(r.steps[0]!.priorReceipt).not.toContain("response");
      expect(r.steps[0]!.actionLedger?.succeededCalls).toBe(0);
    }
  });
}

test("an unverified dependency survives a read-only summary and blocks external execution", async () => {
  const trace: string[] = [];
  const r = await run([step("check", "read", [], { review: true }), step("summary", "read", ["check"]), step("send", "action", ["summary"], { retryable: true })], {
    async executeTurn({ step }) { trace.push(step.id); return done; },
    async reviewStep() { return { result: { ...pass, unverified: ["account unknown"] }, usage }; },
  });
  expect(trace).toEqual(["check", "summary"]);
  expect(r.status).toBe("failed");
});

test("a failed verifier without details blocks single-step delivery", async () => {
  const r = await run([step("write", "write", [], { verify: ["test -f result"] })], {
    async executeTurn({ workDir }) { writeFileSync(join(workDir, "result"), "ok"); return done; },
    async verifyStep() { return { ok: false, ran: [] }; },
  });
  expect(r.status).toBe("failed");
  expect(r.steps[0]!.error).toContain("校验失败");
});

interface HostTurn {
  attempt: number;
  call(toolName: string, input: Record<string, unknown>, outcome?: "ok" | "timeout" | "missing" | number, id?: string): void;
  ask(question: string): Promise<void>;
}

function actionHost(prompt: (turn: HostTurn) => void | Promise<void>) {
  let attempts = 0;
  const calls: string[] = [];
  const pi = { pi: {
    isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every(t => ["read", "web_search"].includes(t)),
    async createAgentSession(opts: any) {
      const hooks: Record<string, (ev: any) => any> = {};
      opts.preloadedPreparedExtensions[0].factory({ on: (key: string, fn: any) => { hooks[key] = fn; } });
      const messages: any[] = [];
      let start: (ev: any) => void;
      let active = ["read", "web_search", "bash", "browser", "mcp_query", "mcp_sql_query", "mcp_graphql_query", "memory_edit", "fetch", "submit", "need_decision"];
      return { session: {
        messages,
        getActiveToolNames: () => active,
        setActiveToolsByName: (names: string[]) => { active = names; },
        subscribe(fn: (ev: any) => void) { start = fn; return () => {}; },
        async prompt() {
          await prompt({
            attempt: ++attempts,
            call(toolName, input, outcome = "ok", toolCallId = String(calls.length + 1)) {
              const ev = { toolName, toolCallId };
              if (!active.includes(toolName) || hooks.tool_call?.({ ...ev, input })?.block) return;
              calls.push(toolName);
              start({ ...ev, type: "tool_execution_start", args: input });
              if (outcome === "missing") return;
              const statusCode = typeof outcome === "number" ? outcome : undefined;
              const content = statusCode ? "HTTP " + statusCode : outcome;
              hooks.tool_result!({ ...ev, input, content, isError: outcome !== "ok", details: { statusCode } });
            },
            ask: question => opts.customTools[0].execute("ask", { question }),
          });
          messages.push({ role: "assistant", stopReason: "stop", content: "A is healthy" });
        },
        dispose() {},
      } };
    },
  } };
  return { pi, calls };
}

for (const retryable of [true, false, undefined]) {
  test("a read-only extension can gather evidence without authorizing a later action, retryable=" + retryable, async () => {
    const { pi, calls } = actionHost(({ call, attempt }) => {
      if (attempt === 1) return call("read", { path: "source.txt" });
      call("web_search", { query: "original publication" });
      call("bash", { command: "echo unexpected" });
      call("submit", { id: "must not run" });
    });
    const observedGaps: string[] = [];
    const runtime: SchedulerRuntime = {
      settings, isProjectTrusted: true, pi, hostCtx: {},
      async reviewStep({ step, upstreamDeliverables }) {
        if (step.id === "source") return { result: { ...pass, unverified: ["source unresolved"] }, usage };
        observedGaps.push(...(upstreamDeliverables?.[0]?.unverified ?? []));
        return { result: pass, usage };
      },
    };
    const scheduler = new DagScheduler();
    scheduler.startRun({ cwd, goal: "Check publication", runtime, steps: [step("source", "read", [], { review: true })] });
    await scheduler.waitForIdle();
    scheduler.extendRun([
      step("lookup", "read", ["source"], { review: true, requiredTools: ["web_search"] }),
      step("notify", "action", ["lookup"], { retryable }),
    ], runtime);
    await scheduler.waitForIdle();
    const result = scheduler.getRun()!;
    expect(calls).toEqual(["read", "web_search"]);
    expect(observedGaps).toEqual(["source unresolved"]);
    expect(result.steps[1]!.status).toBe("passed");
    expect(result.steps[2]).toMatchObject({ status: "failed", attempt: 0 });
    expect(result.steps[2]!.worktreePath).toBeUndefined();
    expect(result.steps[2]!.error).toContain("source");
    expect(result.steps[2]!.error).toContain("只读");
    expect(result.steps[2]!.blockedByReceipt).toBeUndefined();
    expect(result.summary).toContain("source unresolved");
  });
}

test("a read-only follow-up cannot open a required external tool", async () => {
  const { pi, calls } = actionHost(({ call }) => call("submit", { id: "unchecked" }));
  const result = await run([
    step("source", "read", [], { review: true }),
    step("lookup", "read", ["source"], { requiredTools: ["submit"] }),
  ], {
    pi, hostCtx: {},
    reviewStep: async () => ({ result: { ...pass, unverified: ["source unresolved"] }, usage }),
  });
  expect(result.steps[1]!.status).toBe("failed");
  expect(result.steps[1]!.error).toContain("submit");
  expect(calls).toEqual([]);
});

for (const toolName of ["bash", "mcp_query"]) {
  test("host start and result events bind external evidence and redact secrets for " + toolName, async () => {
    let attempts = 0;
    const { pi } = actionHost(({ call }) => {
      attempts++;
      for (const id of ["A", "B"]) {
        const args = toolName === "bash" ? { command: `curl -u user:secret 'https://example.org/${id}?token=private'` } : { query: id, token: "private" };
        call(toolName, args, id === "A" ? "timeout" : "ok", id);
      }
    });
    const result = await run([step("check", "action", [], { retryable: true, review: true })], {
      pi, hostCtx: {},
      async reviewStep({ step: s }) {
        expect(s.actionLedger?.failedCalls).toEqual([toolName + ":A"]);
        return { result: { ...pass, unverified: ["A was not verified"] }, usage };
      },
    });
    const state = result.steps[0]!;
    expect(state.reviewResult?.unverified).toEqual(["A was not verified"]);
    expect(attempts).toBe(1);
    expect(result.status).toBe("completed");
    expect(state.priorReceipt).toBeUndefined();
    const log = readFileSync(resolveLocalUriPath(result.localArtifactsDir, state.receiptPath!)!, "utf8");
    expect(log).not.toContain("private");
    expect(log).not.toContain("secret");
    expect(log).toMatch(/target=.*A/);
    expect(log).toMatch(/target=.*B/);
  });
}

for (const toolName of ["bash", "mcp_query"]) {
  test("redacted target evidence distinguishes A from B even with identical responses: " + toolName, async () => {
    const { pi, calls } = actionHost(({ call }) => {
      for (const target of ["A", "A", "B"]) {
        const url = `https://user:secretPwd@example.org/status?token=privateFirst&name=${target}&access_token=privateLast`;
        if (toolName === "bash") {
          const command = `curl -u demo:privateAuth -H "Cookie: sid=privateCookie" -H "X-Client: privateClient" '${url}'`;
          call(toolName, { command });
        } else call(toolName, { query: target, api_key: "privateApiKey" });
      }
    });
    let reviewPrompt = "";
    const r = await run([step("check", "action", [], { review: true })], {
      pi, hostCtx: {},
      async reviewStep(input) {
        reviewPrompt = buildBlindReviewGoal({ ...input, verifyRuns: [] });
        return { result: pass, usage };
      },
    });
    expect(r.status).toBe("completed");
    expect(calls).toHaveLength(3);
    const log = readFileSync(resolveLocalUriPath(r.localArtifactsDir, r.steps[0]!.receiptPath!)!, "utf8");
    for (const evidence of [reviewPrompt, log]) {
      expect(evidence).not.toMatch(/privateFirst|privateLast|privateApiKey|secretPwd|privateAuth|privateCookie|privateClient/);
    }
    const rows = log.split("\n")
      .filter((l) => l.trim().startsWith("{"))
      .map((l) => JSON.parse(l))
      .filter((e) => e.phase === "result" && e.tool === toolName && e.ok)
      .map((e) => e.output);
    expect(rows).toHaveLength(3);
    expect(rows[1]).toBe(rows[0]);
    expect(rows[2]).not.toBe(rows[0]);
  });
}

for (const [tool, input] of [
  ["submit", { id: "once" }],
  ["bash", { command: "curl -X POST https://example.org/submit" }],
  ["bash", { command: "curl -d payload https://example.org/submit" }],
  ["mcp_sql_query", { query: "UPDATE example SET x=2" }],
  ["mcp_graphql_query", { query: "mutation { assign }" }],
  ["mcp_query", { query: "A" }],
  ["fetch", { method: "POST", url: "https://example.org/A" }],
  ["bash", { command: "curl https://example.org/status && submit" }],
] as const) {
  for (const policy of ["retryable=false", "hold"]) {
    const label = "command" in input ? input.command : tool;
    test(`external returned error lets live agent handle it without mechanical freeze: ${label} / ${policy}`, async () => {
      const { pi, calls } = actionHost(({ call }) => call(tool, input, "timeout"));
      const submit = step("submit", "action", [], { retryable: policy === "hold" ? undefined : false, review: true });
      const r = await run([submit], {
        pi, hostCtx: {},
        settings: policy === "hold" ? { ...settings, actionRetry: "hold" } : settings,
        reviewStep: async () => ({ result: pass, usage }),
      });
      expect(calls).toEqual([tool]);
      expect(r.status).toBe("completed");
      expect(r.steps[0]!.decision?.kind).toBeUndefined();
    });
  }
}

test("the default retryable policy allows retrying an action after a review rejection without read-only lock", async () => {
  const { pi, calls } = actionHost(({ call }) => call("submit", { id: "query" }, "ok"));
  let reviews = 0;
  const r = await run([step("submit", "action", [], { review: true })], {
    pi, hostCtx: {}, reviewStep: async () => ({ result: ++reviews > 1 ? pass : { passed: false, verdict: "FAIL", issues: ["retry"] }, usage }),
  });
  expect(calls).toEqual(["submit", "submit"]);
  expect(r.status).toBe("completed");
});

test("changing only credentials preserves target identity while typed identifiers and account scope stay distinct", async () => {
  const { pi } = actionHost(({ call }) => {
    for (const token of ["privateFirst", "privateLast"]) call("fetch", { url: "https://example.org/status?name=A&token=" + token });
    for (const query of ["order:A", "user:A"]) call("mcp_query", { query });
    for (const account of ["A", "B"]) call("mcp_query", { query: "status", account });
  });
  const r = await run([step("check", "action")], { pi, hostCtx: {} });
  const log = readFileSync(resolveLocalUriPath(r.localArtifactsDir, r.steps[0]!.receiptPath!)!, "utf8");
  const targets = log.split("\n")
    .filter((l) => l.trim().startsWith("{"))
    .map((l) => JSON.parse(l))
    .filter((e) => e.phase === "result" && e.ok)
    .map((e) => String(e.output).split("target=")[1]);
  expect(log).not.toContain("private");
  expect(targets).toHaveLength(6);
  expect(targets[0]).toBe(targets[1]);
  expect(targets[2]).not.toBe(targets[3]);
  expect(targets[4]).not.toBe(targets[5]);
});

test("manual confirmation after cold restart marks step passed immediately without replaying submission", async () => {
  const { pi, calls } = actionHost(({ attempt, call }) => {
    if (attempt === 1) call("submit", { id: "once" }, "missing");
    else {
      call("web_search", { query: "proof" }, "ok");
      call("submit", { id: "once" }, "ok");
    }
  });
  const runtime = { pi, hostCtx: {}, isProjectTrusted: true, settings, reviewStep: async () => ({ result: pass, usage }) };
  const first = await run([step("submit", "action", [], { retryable: false, review: true })], runtime);
  expect(first.steps[0]!.decision?.kind).toBe("unconfirmed_action");
  const scheduler = new DagScheduler();
  scheduler.hydrate(cwd);
  await scheduler.answerDecision("submit", "已确认外部已生效", runtime, { decisionAction: "confirmed_done" });
  await scheduler.waitForIdle();
  expect(calls).toEqual(["submit"]);
  expect(scheduler.getRun()!.steps[0]!.status).toBe("passed");
  expect(scheduler.getRun()!.status).toBe("completed");
});

for (const scenario of ["answer", "resume"]) {
  test("a one-shot submission handles ordinary need_decision and lost-receipt resume cleanly: " + scenario, async () => {
    const { pi, calls } = actionHost(async ({ attempt, call, ask }) => {
      if (attempt === 1 && scenario === "resume") call("submit", { id: "once" }, "missing");
      else if (attempt === 1) call("submit", { id: "once" });
      if (attempt > 1) return;
      if (scenario === "answer") return ask("What report format?");
      throw new Error("worker interruption");
    });
    const runtime = { pi, hostCtx: {}, isProjectTrusted: true, settings, reviewStep: async () => ({ result: pass, usage }) };
    const first = await run([step("submit", "action", [], { retryable: false, review: true })], runtime);
    expect(first.status).toBe(scenario === "answer" ? "waiting_decision" : "failed");
    const scheduler = new DagScheduler();
    scheduler.hydrate(cwd);
    if (scenario === "answer") await scheduler.answerDecision("submit", "Markdown", runtime);
    else await scheduler.resumeRun(runtime);
    await scheduler.waitForIdle();
    expect(calls.filter(name => name === "submit")).toHaveLength(1);
    expect(scheduler.getRun()!.status).toBe(scenario === "answer" ? "completed" : "waiting_decision");
  });
}

test("project actionRetry applies only when trusted, template/step choices win and extend freezes its own settings", async () => {
  const { loadRailsSettings } = await import("../../src/core/settings.ts");
  const { expandTemplateSteps } = await import("../../src/core/templates.ts");
  const { buildDagSteps } = await import("../../src/core/dag-graph.ts");
  const pluginLockPath = join(root, "global.json");
  const json = (actionRetry: string) => JSON.stringify({ settings: { "omp-rails": { actionRetry } } });
  mkdirSync(join(cwd, ".omp"));
  writeFileSync(pluginLockPath, json("hold"));
  writeFileSync(join(cwd, ".omp/plugin-overrides.json"), json("auto"));
  const hold = loadRailsSettings({ cwd, pluginLockPath, isProjectTrusted: false });
  const auto = loadRailsSettings({ cwd, pluginLockPath, isProjectTrusted: true });
  expect(hold.actionRetry).toBe("hold");
  expect(auto.actionRetry).toBe("auto");
  expect(settings.actionRetry).toBe("auto");
  writeFileSync(join(cwd, ".omp/plugin-overrides.json"), json("invalid"));
  expect(loadRailsSettings({ cwd, pluginLockPath, isProjectTrusted: true }).actionRetry).toBe("hold");
  const templated = expandTemplateSteps({ template: "action", goal: "check", rigor: "fast", retryable: false });
  expect(buildDagSteps(templated, auto.actionRetry)[0]!.retryable).toBe(false);
  expect(buildDagSteps([step("w", "write")], auto.actionRetry)[0]!.retryable).toBeUndefined();
  const scheduler = new DagScheduler();
  const runtime: SchedulerRuntime = { settings: hold, isProjectTrusted: true, executeTurn: async () =>
    ({ ...done, outcome: "needs_decision", decision: { question: "Name?", askedAt: Date.now() } }) };
  scheduler.startRun({ cwd, goal: "check", runtime, steps: [step("old", "action")] });
  await scheduler.waitForIdle();
  scheduler.extendRun([
    step("auto", "action", ["old"]), step("explicit", "action", ["old"], { retryable: false }),
  ], { ...runtime, settings: auto });
  await scheduler.waitForIdle();
  expect(new DagScheduler().hydrate(cwd)!.steps.map(s => s.retryable)).toEqual([false, true, false]);
});

for (const policy of ["auto", "hold", "override"] as const) {
  test("returned error on action step lets agent finish cleanly without exit-code freeze / " + policy, async () => {
    let calls = 0;
    const result = await run([step("query", "action", [], { review: true, retryable: policy === "override" ? true : undefined })], {
      settings: { ...settings, actionRetry: policy === "override" ? "hold" : policy },
      async executeTurn({ onExternalSideEffect: emit }) {
        const callId = String(++calls);
        emit!({ toolName: "mcp_query", callId, phase: "start" });
        emit!({ toolName: "mcp_query", callId, phase: "result", receipt: calls === 1 ? "A timeout" : "A healthy", isError: calls === 1 });
        return done;
      },
      reviewStep: async () => ({ result: pass, usage }),
    });
    expect(calls).toBe(1);
    expect(result.status).toBe("completed");
  });
}

const check = "echo verified";
const verifySource = step("make", "write", [], { verify: [check], review: true });
const inspect = step("inspect", "check", ["make"], { verify: [check], review: true });
const note = "只读复核未亲自重跑";
function receiptRuntime(): Partial<SchedulerRuntime> {
  return {
    async executeTurn({ step, workDir }) {
      if (step.mode === "write") writeFileSync(join(workDir, "asset.txt"), "candidate");
      return done;
    },
    async reviewStep({ step }) {
      return { result: step.id === "make" ? { ...pass, unverified: [note] } : pass, usage };
    },
  };
}
test("check verifier runs isolated verification even when upstream has unverified caveats, without erasing them", async () => {
  const calls: string[] = [];
  const runtime = receiptRuntime();
  const result = await run([verifySource, inspect], {
    ...runtime,
    async verifyStep({ extraCommands }) {
      calls.push(...(extraCommands ?? []));
      return { ok: true, ran: [{ id: "v", command: check, exitCode: 0 }] };
    },
    async executeTurn(input) {
      if (input.step.id === "inspect") {
        expect(input.step.mode).toBe("check");
        expect(input.upstreamSummaries[0]?.checks?.join(" ")).toContain("exit 0");
      }
      return runtime.executeTurn!(input);
    },
  });
  expect(calls).toEqual([check, check]);
  expect(result.status).toBe("ready_to_apply");
  expect(result.steps[0]!.reviewResult?.unverified).toEqual([note]);
  expect(result.steps[1]!.reviewResult?.passed).toBe(true);
});

test("check handoff verification preserves upstream review caveats in automatic delivery summary instead of erasing them", async () => {
  const scheduler = new DagScheduler();
  scheduler.startRun({
    cwd, goal: "prepare and check", applyMode: "auto",
    steps: [verifySource, { ...inspect, verify: undefined, handoff: { verify: [check] } }],
    runtime: { settings, isProjectTrusted: true, canAutoApply: () => true, ...receiptRuntime() },
  });
  await scheduler.waitForIdle();
  const result = scheduler.getRun()!;
  expect(result.steps[1]?.verifyRuns).toMatchObject([{ command: check, exitCode: 0 }]);
  expect(result.steps[1]?.reviewResult?.passed).toBe(true);
  expect(result.status).toBe("applied");
  expect(result.autoApplied).toBe(true);
  expect(result.steps[0]?.reviewResult?.unverified).toEqual([note]);
  expect(result.summary).toContain(note);
  expect(result.summary).toContain("待目检项");
});

test("check verify runs against the untouched sealed snapshot even if the check worker dirtied its disposable copy", async () => {
  const runtime = receiptRuntime();
  const result = await run([verifySource, { ...inspect, verify: ["grep -qx candidate asset.txt"] }], {
    ...runtime,
    async executeTurn(input) {
      if (input.step.id === "inspect") writeFileSync(join(input.workDir, "asset.txt"), "tampered");
      return runtime.executeTurn!(input);
    },
  });
  expect(result.steps[1]?.status).toBe("passed");
  expect(result.steps[1]?.verifyRuns[0]?.exitCode).toBe(0);
});

for (const retryable of [false, true]) {
  test("upstream unverified notes still block external action steps, retryable=" + retryable, async () => {
    const result = await run([verifySource, { ...inspect, mode: "action", retryable }], receiptRuntime());
    expect(result.steps[1]?.attempt).toBe(0);
    expect(result.steps[1]?.status).toBe("failed");
  });
}

test("read-only steps reject verify commands and direct callers to mode=check", () => {
  const other = step("reference", "read");
  for (const dependsOn of [[], [other.id], [verifySource.id]]) {
    expect(() => buildDagSteps([other, verifySource, { ...inspect, mode: "read", dependsOn }])).toThrow(/mode="check"/);
  }
});

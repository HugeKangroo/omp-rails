import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

for (const order of ["fail-first", "win-first", "shared"]) {
  test("a first-pass winner covers only the unused dependency chain: " + order, async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const steps = [
      step("bad", "read"), step("good", "write"), step("optional", "read", ["bad"]),
      step("winner", "read", ["good", "optional"], { join: "first_pass" }),
    ];
    if (order === "shared") steps.push(step("required", "read", ["optional"]));
    const r = await run(steps, {
      onStateChange: r => {
        if (r.steps[0]?.status === "failed") setImmediate(resolve);
      },
      async executeTurn({ step, workDir, signal }) {
        if (step.id === "bad") {
          if (order === "win-first") await new Promise<void>(done => signal!.addEventListener("abort", () => done(), { once: true }));
          return { ...done, outcome: "error", error: "unavailable" };
        }
        if (step.id === "good") {
          if (order !== "win-first") await promise;
          writeFileSync(join(workDir, "done.txt"), "ok");
        }
        return done;
      },
    });
    expect(r.steps[0]!.status).toBe(order === "win-first" ? "skipped" : "failed");
    expect(r.steps[2]!.status).toBe("skipped");
    expect(!!r.steps[2]!.supersededByFirstPass).toBe(order !== "shared");
    expect(r.status).toBe(order === "shared" ? "failed" : "ready_to_apply");
  });
}

for (const scenario of ["alternative", "same-turn", "wrong-target", "disabled", "uncertain", "unavailable", "unmatched"]) {
  test("review all evidence after a failed query: " + scenario, async () => {
    let calls = 0, reviews = 0, after = 0;
    const r = await run([
      step("check", "action", [], { retryable: true, review: scenario === "disabled" ? false : undefined, verify: ["test -d ."] }),
      step("next", "read", ["check"]),
    ], {
      async executeTurn({ step, onExternalSideEffect: emit, readOnlyRepair }) {
        if (step.id === "next") { after++; return done; }
        if (readOnlyRepair) return done;
        const call = (toolName: string, receipt: string, isError = false) => {
          const callId = String(++calls);
          emit!({ toolName, phase: "start", callId, readOnly: true });
          emit!({ toolName, phase: "result", receipt, isError, callId: scenario === "unmatched" ? "wrong" : callId });
        };
        if (step.attempt === 1) {
          call("query", "A failed", true);
          if (scenario !== "same-turn") return done;
        }
        if (scenario === "wrong-target") call("query", "B healthy");
        else call("monitor", "A healthy");
        return done;
      },
      reviewStep: scenario === "unavailable" ? undefined : async ({ step }) => {
        reviews++;
        const passed = !!step.priorReceipt?.includes("A healthy") && !!step.priorReceipt?.includes("A failed");
        expect(step.actionLedger?.failedCalls).toEqual(["query:1"]);
        return { result: { ...pass, passed, unverified: scenario === "uncertain" ? ["A status unknown"] : [] }, usage };
      },
    });
    const accepted = ["alternative", "same-turn"].includes(scenario);
    expect(after).toBe(accepted ? 1 : 0);
    expect(r.status === "completed").toBe(accepted);
    if (accepted) expect(reviews).toBe(1);
    if (scenario === "same-turn") expect(r.steps[0]!.attempt).toBe(1);
    if (scenario === "unmatched") expect(r.steps[0]!.actionLedger?.succeededCalls).toBe(0);
  });
}

for (const scenario of ["timeout", "mixed", "missing", "wrong-id", "repair", "clean"]) {
  test("a non-repeatable external effect occurs once even when retries are enabled: " + scenario, async () => {
    let submissions = 0, reviews = 0, next = 0;
    const r = await run([step("submit", "action", [], { retryable: true, review: true }), step("next", "read", ["submit"])], {
      async executeTurn({ step, readOnlyRepair, onExternalSideEffect: emit }) {
        if (step.id === "next") { next++; return done; }
        if (readOnlyRepair) return done;
        const id = { toolName: "submit", callId: String(++submissions) };
        emit!({ ...id, phase: "start" });
        if (scenario !== "missing") emit!({ ...id, callId: scenario === "wrong-id" ? "2" : id.callId, phase: "result", isError: scenario === "timeout", receipt: "response" });
        if (scenario === "mixed") {
          emit!({ toolName: "status", callId: "2", phase: "start", readOnly: true });
          emit!({ toolName: "status", callId: "2", phase: "result", isError: true });
        }
        return done;
      },
      async reviewStep() {
        const success = ++reviews > 1 || scenario !== "repair";
        return { result: { ...pass, passed: success, issues: success ? [] : ["fix the report"] }, usage };
      },
    });
    const settled = ["clean", "repair"].includes(scenario);
    expect(r.status).toBe(settled ? "completed" : "waiting_decision");
    expect(next).toBe(settled ? 1 : 0);
    expect(submissions).toBe(1);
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
  call(toolName: string, input: Record<string, unknown>, isError?: boolean, id?: string, statusCode?: number): void;
  ask(question: string): Promise<void>;
}

function actionHost(prompt: (turn: HostTurn) => void | Promise<void>, trustAllTools = false) {
  let attempts = 0;
  const calls: string[] = [];
  const pi = { pi: {
    isReadOnlyAgent: ({ tools }: { tools: string[] }) => trustAllTools || tools.every(t => ["read", "web_search"].includes(t)),
    async createAgentSession(opts: any) {
      const hooks: Record<string, (ev: any) => any> = {};
      opts.preloadedPreparedExtensions[0].factory({ on: (key: string, fn: any) => { hooks[key] = fn; } });
      const messages: any[] = [];
      let start: (ev: any) => void;
      let active = ["read", "web_search", "bash", "mcp_query", "mcp_sql_query", "mcp_graphql_query", "memory_edit", "fetch", "submit", "need_decision"];
      return { session: {
        messages,
        getActiveToolNames: () => active,
        setActiveToolsByName: (names: string[]) => { active = names; },
        subscribe(fn: (ev: any) => void) { start = fn; return () => {}; },
        async prompt() {
          await prompt({
            attempt: ++attempts,
            call(toolName, input, isError = false, toolCallId = String(calls.length + 1), statusCode) {
              const ev = { toolName, toolCallId };
              if (!active.includes(toolName) || hooks.tool_call?.({ ...ev, input })?.block) return;
              calls.push(toolName);
              start({ ...ev, type: "tool_execution_start", args: input });
              hooks.tool_result!({ ...ev, input, content: statusCode ? "too many requests" : isError ? "timeout" : "ok", isError, details: { statusCode } });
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

for (const toolName of ["read", "web_search", "bash", "memory_edit"]) {
  test("host start and result events bind query evidence and reject unrelated success for " + toolName, async () => {
    let attempts = 0;
    const { pi } = actionHost(({ call }) => {
      attempts++;
      for (const id of ["A", "B"]) {
        const args = toolName === "read" ? { path: "https://user:secret@example.org/" + id + "?token=private" }
          : toolName === "bash" ? { command: "cat " + id } : { query: id };
        call(toolName, args, id === "A", id);
      }
    }, true);
    const result = await run([step("check", "action", [], { retryable: true })], { pi, hostCtx: {} });
    const state = result.steps[0]!;
    expect(attempts).toBe(1);
    expect(result.status).toBe("waiting_decision");
    expect(state.actionLedger?.failedCalls).toEqual([toolName + ":A"]);
    expect(state.actionLedger?.succeededCalls).toBe(1);
    expect(state.priorReceipt).not.toContain("private");
    expect(state.priorReceipt).not.toContain("secret");
    if (toolName === "memory_edit") expect(state.hadExternalSideEffect).toBe(true);
    else {
      expect(state.hadExternalSideEffect).not.toBe(true);
      expect(state.priorReceipt).toMatch(/target=.*A .*timeout/);
      expect(state.priorReceipt).toMatch(/target=.*B .*ok/);
    }
  });
}

for (const scenario of ["curl", "mcp_query", "cross-tool", "same-tool", "declared-mcp", "curl-explicit-get", "fetch"]) {
  test("host query failures and replacement evidence both reach review: " + scenario, async () => {
    const sameTurn = scenario === "same-tool" || scenario === "cross-tool";
    const { pi, calls } = actionHost(({ attempt, call }) => {
      if (attempt === 1) {
        if (scenario === "mcp_query") call("mcp_query", { query: "A" }, true, undefined, 429);
        else if (scenario === "declared-mcp") call("mcp_query", { query: "A" }, true);
        else if (scenario === "curl-explicit-get") call("bash", { command: "curl -fsS -X GET https://example.org/A" }, true);
        else if (scenario === "fetch") call("fetch", { url: "https://example.org/A" }, true);
        else call("bash", { command: "curl https://example.org/status?name=A" }, true);
        if (!sameTurn) return;
      }
      if (scenario === "curl" || scenario === "same-tool") call("bash", { command: "curl https://example.org/v2/status?name=A" });
      else call("mcp_query", { query: "A" });
    }, scenario === "declared-mcp");
    const receipts: { text: string; failures: string[]; successes: number }[] = [];
    const check = step("check", "action", [], { review: true, retryable: scenario === "mcp_query" ? true : undefined });
    const r = await run([check], {
      pi, hostCtx: {},
      settings: scenario === "mcp_query" ? { ...settings, actionRetry: "hold" } : settings,
      async reviewStep({ step }) {
        const ledger = step.actionLedger!;
        receipts.push({ text: step.priorReceipt ?? "", failures: [...ledger.failedCalls], successes: ledger.succeededCalls });
        return { result: pass, usage };
      },
    });
    expect(r.status).toBe("completed");
    expect(r.steps[0]!.attempt).toBe(sameTurn ? 1 : 2);
    expect(calls).toHaveLength(2);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.failures).toEqual([calls[0] + ":1"]);
    expect(receipts[0]!.successes).toBe(1);
    const reason = scenario === "mcp_query" ? "too many requests" : "timeout";
    expect(receipts[0]!.text).toMatch(new RegExp("ERROR.*" + reason + ".*ok", "s"));
  });
}

for (const toolName of ["read", "bash", "mcp_query"]) {
  test("redacted target evidence distinguishes A from B even with identical responses: " + toolName, async () => {
    const { pi, calls } = actionHost(({ call }) => {
      for (const target of ["A", "A", "B"]) {
        const url = `https://user:secretPwd@example.org/status?token=privateFirst&name=${target}&access_token=privateLast`;
        if (toolName === "read") call(toolName, { path: url });
        else if (toolName === "bash") call(toolName, { command: `curl '${url}'` });
        else call(toolName, { query: target, api_key: "privateApiKey" });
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
    const log = readFileSync(r.steps[0]!.receiptPath!, "utf8");
    for (const evidence of [reviewPrompt, log]) {
      expect(evidence).not.toMatch(/privateFirst|privateLast|privateApiKey|secretPwd/);
      const rows = evidence.split("\n")
        .filter(line => line.includes(`[${toolName}] `) && line.endsWith("ok"))
        .map(line => line.split(`[${toolName}] `)[1]?.replace(/^\(\d+\): /, ""));
      expect(rows).toHaveLength(3);
      expect(rows[1]).toBe(rows[0]);
      expect(rows[2]).not.toBe(rows[0]);
    }
  });
}

for (const [tool, input] of [
  ["mcp_sql_query", { query: "UPDATE example SET x=2" }],
  ["mcp_graphql_query", { query: "mutation { assign }" }],
  ["mcp_query", { query: "A" }],
  ["fetch", { method: "POST", url: "https://example.org/A" }],
  ["bash", { command: "curl https://example.org/status && submit" }],
] as const) {
  test("a query-shaped argument does not authorize a retry after an uncertain result: " + tool, async () => {
    const { pi, calls } = actionHost(({ call }) => call(tool, input, true));
    const r = await run([step("submit", "action", [], { retryable: true })], { pi, hostCtx: {} });
    expect(calls).toEqual([tool]);
    expect(r.status).toBe("waiting_decision");
  });
}

test("changing only credentials preserves target identity while typed identifiers and account scope stay distinct", async () => {
  const { pi } = actionHost(({ call }) => {
    for (const token of ["privateFirst", "privateLast"]) call("read", { path: "https://example.org/status?name=A&token=" + token });
    for (const query of ["order:A", "user:A"]) call("mcp_query", { query });
    for (const account of ["A", "B"]) call("mcp_query", { query: "status", account });
  });
  const r = await run([step("check", "action")], { pi, hostCtx: {} });
  const log = readFileSync(r.steps[0]!.receiptPath!, "utf8");
  const targets = log.split("\n").filter(line => line.includes(" OK ")).map(line => line.split("target=")[1]);
  expect(log).not.toContain("private");
  expect(targets).toHaveLength(6);
  expect(targets[0]).toBe(targets[1]);
  expect(targets[2]).not.toBe(targets[3]);
  expect(targets[4]).not.toBe(targets[5]);
});

for (const tool of ["submit", "curl -X POST", "curl -d payload"]) {
  test("host submission timeout stops after one call: " + tool, async () => {
    const { pi, calls } = actionHost(({ call }) => {
      if (tool === "submit") call("submit", { id: "once" }, true);
      else call("bash", { command: tool + " https://example.org/submit" }, true);
    });
    const r = await run([step("submit", "action", [], { review: true })], {
      pi, hostCtx: {}, reviewStep: async () => ({ result: pass, usage }),
    });
    expect(r.status).toBe("waiting_decision");
    expect(r.steps[0]!.decision?.kind).toBe("unconfirmed_action");
    expect(calls).toHaveLength(1);
  });
}

for (const scenario of ["answer", "resume"]) {
  test("a successful submission stays locked across cold " + scenario, async () => {
    const { pi, calls } = actionHost(async ({ attempt, call, ask }) => {
      call("submit", { id: "once" });
      if (attempt > 1) return;
      if (scenario === "answer") return ask("What report format?");
      call("mcp_query", { query: "A" }, true);
      throw new Error("worker interruption");
    });
    const runtime = { pi, hostCtx: {}, isProjectTrusted: true, settings, reviewStep: async () => ({ result: pass, usage }) };
    const first = await run([step("submit", "action", [], { review: true })], runtime);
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
  expect(buildDagSteps([step("w", "write")], auto.actionRetry)[0]!.retryable).toBe(false);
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
  test("query recovery respects explicit preference / " + policy, async () => {
    let calls = 0;
    const result = await run([step("query", "action", [], { review: true, retryable: policy === "override" ? true : undefined })], {
      settings: { ...settings, actionRetry: policy === "override" ? "hold" : policy },
      async executeTurn({ onExternalSideEffect: emit }) {
        const callId = String(++calls), toolName = calls === 1 ? "web_search" : "read";
        emit!({ toolName, callId, phase: "start", readOnly: true });
        emit!({ toolName, callId, phase: "result", receipt: calls === 1 ? "A timeout" : "A healthy", isError: calls === 1 });
        return done;
      },
      reviewStep: async () => ({ result: pass, usage }),
    });
    expect(calls).toBe(policy === "hold" ? 1 : 2);
    expect(result.status).toBe(policy === "hold" ? "waiting_decision" : "completed");
  });
}

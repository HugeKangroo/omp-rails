import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDagSteps } from "../../src/core/dag-graph.ts";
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
          emit!({ toolName, phase: "start", callId });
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
        if (step.id === "next") return { result: pass, usage };
        reviews++;
        const passed = !!step.priorReceipt?.includes("A healthy") && !!step.priorReceipt?.includes("A failed");
        expect(step.actionLedger?.failedCalls).toEqual(["query:1"]);
        return { result: { ...pass, passed, unverified: scenario === "uncertain" ? ["A status unknown"] : [] }, usage };
      },
    });
    const accepted = ["alternative", "same-turn"].includes(scenario);
    expect(after).toBe(accepted ? 1 : 0);
    expect(r.status === "completed").toBe(accepted);
    if (accepted) {
      expect(reviews).toBe(1);
      expect(r.steps[1]?.reviewResult?.passed).toBe(true);
    }
    if (scenario === "same-turn") expect(r.steps[0]!.attempt).toBe(1);
    if (scenario === "unmatched") expect(r.steps[0]!.actionLedger?.succeededCalls).toBe(0);
  });
}

for (const scenario of ["timeout", "mixed", "missing", "wrong-id", "repair", "clean"]) {
  test("a one-time timeout, uncertain outcome or prior success prevents replay: " + scenario, async () => {
    let submissions = 0, reviews = 0, next = 0;
    const submit = step("submit", "action", [], { retryable: scenario !== "timeout", review: true });
    const r = await run([submit, step("next", "read", ["submit"])], {
      async executeTurn({ step, readOnlyRepair, onExternalSideEffect: emit }) {
        if (step.id === "next") { next++; return done; }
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
    const settled = ["clean", "repair"].includes(scenario);
    expect(r.status).toBe(settled ? "completed" : "waiting_decision");
    expect(next).toBe(settled ? 1 : 0);
    expect(submissions).toBe(1);
    if (!settled) {
      expect(reviews).toBe(0);
      expect(r.steps[0]!.decision?.kind).toBe("unconfirmed_action");
    }
    if (scenario === "repair") expect(reviews).toBe(3);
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

for (const toolName of ["read", "web_search", "bash", "memory_edit"]) {
  test("host start and result events bind query evidence and reject unrelated success for " + toolName, async () => {
    let attempts = 0;
    const { pi } = actionHost(({ call }) => {
      attempts++;
      for (const id of ["A", "B"]) {
        const args = toolName === "read" ? { path: "https://user:secret@example.org/" + id + "?token=private" }
          : toolName === "bash" ? { command: "cat " + id } : { query: id };
        call(toolName, args, id === "A" ? "timeout" : "ok", id);
      }
    });
    const result = await run([step("check", "action", [], { retryable: true })], {
      pi, hostCtx: {},
      async reviewStep({ step }) {
        expect(step.actionLedger?.failedCalls).toEqual([toolName + ":A"]);
        return { result: { ...pass, unverified: ["A was not verified"] }, usage };
      },
    });
    const state = result.steps[0]!;
    expect(state.reviewResult?.unverified).toEqual(["A was not verified"]);
    expect(attempts).toBe(1);
    expect(result.status).toBe("waiting_decision");
    expect(state.actionLedger?.failedCalls).toEqual([toolName + ":A"]);
    expect(state.actionLedger?.succeededCalls).toBe(1);
    expect(state.priorReceipt).not.toContain("private");
    expect(state.priorReceipt).not.toContain("secret");
    if (toolName === "bash") {
      const targets = [...state.priorReceipt!.matchAll(/target=command-ref=([a-f0-9]+) • /g)].map(match => match[1]);
      expect(targets).toHaveLength(2);
      expect(targets[0]).not.toBe(targets[1]);
      expect(state.priorReceipt).not.toMatch(/cat [AB]/);
    } else {
      expect(state.priorReceipt).toMatch(/target=.*A .*timeout/);
      expect(state.priorReceipt).toMatch(/target=.*B .*ok/);
    }
  });
}

const queryCases = [
  ["bash", { command: "curl https://example.org/status?name=A" }],
  ["bash", { command: "curl -X GET -fsS https://example.org/A" }],
  ["bash", { command: 'curl -fsS -H "Accept: application/json" https://example.org/A' }],
  ["bash", { command: "curl -fsS --max-time 10 https://example.org/A" }],
  ["bash", { command: "curl -fsS https://example.org/A | jq .ok" }],
  ["bash", { command: "gh pr list" }],
  ["bash", { command: "kubectl get pods" }],
  ["browser", { url: "https://example.org/A" }],
  ["fetch", { url: "https://example.org/A" }],
  ["mcp_query", { query: "A" }, 500],
  ["mcp_query", { query: "A" }, 429],
] as const;

for (const [tool, input, statusCode] of queryCases) {
  const label = "command" in input ? input.command : [tool, statusCode].join(" ").trim();
  for (const policy of ["auto", "explicit"] as const) {
    for (const recovery of ["retry", "same-turn", "cross-tool"] as const) {
      test(`review receives both the failed and successful receipts: ${label} / ${policy} / ${recovery}`, async () => {
        const crossTool = recovery === "cross-tool";
        const { pi, calls } = actionHost(({ attempt, call }) => {
          if (attempt === 1) {
            call(tool, input, statusCode ?? "timeout");
            if (recovery === "retry") return;
          }
          if (crossTool) call("web_search", { query: "A" });
          else call(tool, input);
        });
        const receipts: { text: string; failures: string[]; successes: number }[] = [];
        const check = step("check", "action", [], { review: true, retryable: policy === "explicit" ? true : undefined });
        const r = await run([check], {
          pi, hostCtx: {},
          settings: policy === "explicit" ? { ...settings, actionRetry: "hold" } : settings,
          async reviewStep({ step }) {
            const ledger = step.actionLedger!;
            receipts.push({ text: step.priorReceipt ?? "", failures: [...ledger.failedCalls], successes: ledger.succeededCalls });
            return { result: pass, usage };
          },
        });
        expect(r.status).toBe("completed");
        expect(r.steps[0]!.attempt).toBe(recovery === "retry" ? 2 : 1);
        expect(calls).toEqual([tool, crossTool ? "web_search" : tool]);
        expect(receipts).toHaveLength(1);
        expect(receipts[0]!.failures).toEqual([tool + ":1"]);
        expect(receipts[0]!.successes).toBe(1);
        const reason = statusCode ? "HTTP " + statusCode : "timeout";
        expect(receipts[0]!.text).toMatch(new RegExp("ERROR.*" + reason + ".*ok", "s"));
      });
    }
  }
}

for (const toolName of ["read", "bash", "mcp_query"]) {
  test("redacted target evidence distinguishes A from B even with identical responses: " + toolName, async () => {
    const { pi, calls } = actionHost(({ call }) => {
      for (const target of ["A", "A", "B"]) {
        const url = `https://user:secretPwd@example.org/status?token=privateFirst&name=${target}&access_token=privateLast`;
        if (toolName === "read") call(toolName, { path: url });
        else if (toolName === "bash") {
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
    expect(r.steps[0]!.basis?.files).toEqual([]);
    const log = readFileSync(r.steps[0]!.receiptPath!, "utf8");
    for (const evidence of [reviewPrompt, log]) {
      expect(evidence).not.toMatch(/privateFirst|privateLast|privateApiKey|secretPwd|privateAuth|privateCookie|privateClient/);
      if (toolName === "bash") expect(evidence).not.toMatch(/curl -u|Cookie:|X-Client:|example\.org/);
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
    test(`external failure stops after one call: ${label} / ${policy}`, async () => {
      const { pi, calls } = actionHost(({ call }) => call(tool, input, "timeout"));
      const submit = step("submit", "action", [], { retryable: policy === "hold" ? undefined : false, review: true });
      const r = await run([submit], {
        pi, hostCtx: {},
        settings: policy === "hold" ? { ...settings, actionRetry: "hold" } : settings,
        reviewStep: async () => ({ result: pass, usage }),
      });
      expect(calls).toEqual([tool]);
      expect(r.status).toBe("waiting_decision");
      expect(r.steps[0]!.decision?.kind).toBe("unconfirmed_action");
      expect(r.steps[0]!.hadExternalSideEffect).toBe(true);
    });
  }
}

test("the default policy can repeat a timed-out submission when retryable=false was omitted", async () => {
  const { pi, calls } = actionHost(({ attempt, call }) => call("submit", { id: "once" }, attempt === 1 ? "timeout" : "ok"));
  const r = await run([step("submit", "action", [], { review: true })], {
    pi, hostCtx: {}, reviewStep: async () => ({ result: pass, usage }),
  });
  expect(calls).toEqual(["submit", "submit"]);
  expect(r.status).toBe("completed");
});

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

test("manual confirmation after cold restart keeps a submission locked when read-only follow-up fails", async () => {
  const { pi, calls } = actionHost(({ attempt, call }) => {
    if (attempt === 1) call("submit", { id: "once" }, "missing");
    else if (attempt === 2) call("web_search", { query: "proof" }, "timeout");
    else call("submit", { id: "once" });
  });
  const runtime = { pi, hostCtx: {}, isProjectTrusted: true, settings, reviewStep: async () => ({ result: pass, usage }) };
  const first = await run([step("submit", "action", [], { review: true })], runtime);
  expect(first.steps[0]!.decision?.kind).toBe("unconfirmed_action");
  const scheduler = new DagScheduler();
  scheduler.hydrate(cwd);
  await scheduler.answerDecision("submit", "已人工核实完成", runtime);
  await scheduler.waitForIdle();
  expect(calls).toEqual(["submit", "web_search"]);
  const result = scheduler.getRun()!;
  expect(result.status).toBe("waiting_decision");
  expect(result.steps[0]!.decision?.kind).toBe("unconfirmed_action");
  expect(result.steps[0]!.actionLedger?.failedCalls).toEqual(["web_search:2"]);
});

for (const scenario of ["answer", "resume"]) {
  test("a successful submission stays locked across cold " + scenario, async () => {
    const { pi, calls } = actionHost(async ({ attempt, call, ask }) => {
      call("submit", { id: "once" });
      if (attempt > 1) return;
      if (scenario === "answer") return ask("What report format?");
      call("mcp_query", { query: "A" }, "timeout");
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
        emit!({ toolName, callId, phase: "start" });
        emit!({ toolName, callId, phase: "result", receipt: calls === 1 ? "A timeout" : "A healthy", isError: calls === 1 });
        return done;
      },
      reviewStep: async () => ({ result: pass, usage }),
    });
    expect(calls).toBe(policy === "hold" ? 1 : 2);
    expect(result.status).toBe(policy === "hold" ? "waiting_decision" : "completed");
  });
}

const check = "echo verified";
const verifySource = step("make", "write", [], { verify: [check], review: true });
const inspect = step("inspect", "read", ["make"], { verify: [check], review: true });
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
test("read verifier checks the sealed upstream receipt without rerunning it or erasing the review caveat", async () => {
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
        expect(input.step.mode).toBe("read");
        expect(input.upstreamSummaries[0]?.checks?.join(" ")).toContain("exit 0");
      }
      return runtime.executeTurn!(input);
    },
  });
  expect(calls).toEqual([check]);
  expect(result.status).toBe("ready_to_apply");
  expect(result.steps[0]!.reviewResult?.unverified).toEqual([note]);
  expect(result.steps[1]!.reviewResult?.passed).toBe(true);
});

test("handoff receipt evidence cannot silently release an otherwise automatic delivery", async () => {
  const scheduler = new DagScheduler();
  scheduler.startRun({
    cwd, goal: "prepare and check", applyMode: "auto",
    steps: [verifySource, { ...inspect, verify: undefined, handoff: { verify: [check] } }],
    runtime: { settings, isProjectTrusted: true, canAutoApply: () => true, ...receiptRuntime() },
  });
  await scheduler.waitForIdle();
  const result = scheduler.getRun()!;
  expect(result.steps[1]?.verifyRuns).toMatchObject([{ id: "upstream:make:verify-1", command: check, exitCode: 0 }]);
  expect(result.steps[1]?.reviewResult?.passed).toBe(true);
  expect(result.status).toBe("ready_to_apply");
  expect(result.autoApplyHoldReason).toContain("未核验");
});

test("read verification requires a complete seal even for a successful upstream command", async () => {
  const runtime = receiptRuntime();
  const result = await run([verifySource, inspect], {
    ...runtime,
    onStateChange(run) {
      const source = run.steps[0]!;
      if (source.status === "passed") source.omittedFiles = undefined;
    },
  });
  expect(result.steps[0]?.verifyRuns[0]?.exitCode).toBe(0);
  expect(result.steps[1]?.status).toBe("failed");
  expect(result.steps[1]?.error).toContain("封存");
  expect(result.steps[1]?.verifyRuns).toEqual([]);
});

for (const change of ["command", "missing", "failed", "modified", "config-change", "wrong-order"]) {
  test("read verification refuses incompatible evidence: " + change, async () => {
    const runtime = receiptRuntime();
    const requested = change === "command" ? ["echo other"] : [check];
    const result = await run([verifySource, { ...inspect, verify: requested }], {
      ...runtime,
      async executeTurn(input) {
        if (input.step.id === "inspect" && change === "config-change") {
          mkdirSync(join(cwd, ".omp"));
          const settings = { "omp-rails": { fastVerifyCommands: ["echo changed"] } };
          writeFileSync(join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify({ settings }));
        }
        if (input.step.id === "inspect" && change === "modified") writeFileSync(join(input.workDir, "asset.txt"), "edited");
        return runtime.executeTurn!(input);
      },
      async verifyStep() {
        const ran = change === "missing" ? [] : [{ id: "v", command: check, exitCode: change === "failed" ? 1 : 0 }];
        if (change === "wrong-order") ran.unshift({ id: "x", command: "echo other", exitCode: 0 });
        return { ok: true, ran };
      },
    });
    expect(result.steps[1]?.status).toBe("failed");
    expect(result.steps[1]?.verifyRuns).toEqual([]);
  });
}
for (const retryable of [false, true]) {
  test("a matching command cannot authorize external execution, retryable=" + retryable, async () => {
    const result = await run([verifySource, { ...inspect, mode: "action", retryable }], receiptRuntime());
    expect(result.steps[1]?.attempt).toBe(0);
    expect(result.steps[1]?.status).toBe("failed");
  });
}

test("the project and the write step can require the same command without making a receipt ambiguous", async () => {
  mkdirSync(join(cwd, ".omp"));
  const config = { settings: { "omp-rails": { fastVerifyCommands: [check] } } };
  writeFileSync(join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify(config));
  const result = await run([verifySource, inspect], receiptRuntime());
  expect(result.steps[0]?.verifyRuns.map(v => v.command)).toEqual([check, check]);
  expect(result.steps[1]?.verifyRuns.map(v => v.command)).toEqual([check]);
  expect(result.status).toBe("ready_to_apply");
});


test("invalid receipt sources are rejected before launching the worker", () => {
  const other = step("reference", "read");
  for (const dependsOn of [[], [other.id], [verifySource.id, other.id]]) {
    expect(() => buildDagSteps([other, verifySource, { ...inspect, dependsOn }])).toThrow(/one direct write/);
  }
});

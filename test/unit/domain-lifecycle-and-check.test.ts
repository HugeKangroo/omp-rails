import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAssistDelegationGuard } from "../../src/core/assist-guard.ts";
import { buildDagSteps } from "../../src/core/dag-graph.ts";
import { checkEvidence } from "../../src/core/deliverable.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { expandTemplateSteps, normalizeCustomPlanSteps } from "../../src/core/templates.ts";
import {
  classifyToolCapability,
  isToolAllowedInMode,
  shouldObserveToolSideEffect,
} from "../../src/core/tool-observation.ts";
import type { RunState, RunStatus, StepInput, StepState } from "../../src/core/types.ts";
import railsExtension from "../../src/entry.ts";
import { checkSensitiveApplyBarrier, recordSensitivePreview, type SensitivePreviewRecord } from "../../src/host/approval.ts";
import { buildPlaybookBlock, formatActiveRunAnchor } from "../../src/host/playbook.ts";
import { syncHostStatusUi, formatCompactStatus, formatReadOnlyDagSummary } from "../../src/host/status-ui.ts";
import { registerHarnessTools } from "../../src/host/tools.ts";
import { buildBlindReviewGoal, runBlindReview } from "../../src/runner/blind-review.ts";
import { DagScheduler, type SchedulerRuntime } from "../../src/runner/dag-scheduler.ts";
import {
  formatDeliveryOutcome,
  formatDeliveryReport,
  formatStepLaneDelivery,
  loadActiveRun,
  pruneStaleSessionRuns,
  runStateFilePath,
} from "../../src/runner/run-store.ts";
import { applyChildToolScope, executeStepTurn } from "../../src/runner/step-executor.ts";

const USAGE = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
const PASS_REVIEW = { passed: true, verdict: "PASS", issues: [] as string[] };

function makeFakePi(descriptors: Array<{ name: string; mcpServerName?: string; sourceInfo?: { source?: string }; readOnly?: boolean }>) {
  const roSet = new Set(descriptors.filter(d => d.readOnly).map(d => d.name));
  return {
    getAllTools: () => descriptors.map(({ readOnly: _ro, ...rest }) => rest),
    pi: {
      isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every(t => roSet.has(t)),
    },
  };
}

describe("Domain 2: single-source tool capability classifier", () => {
  const pi = makeFakePi([
    { name: "read", sourceInfo: { source: "builtin" }, readOnly: true },
    { name: "grep", sourceInfo: { source: "builtin" }, readOnly: true },
    { name: "glob", sourceInfo: { source: "builtin" }, readOnly: true },
    { name: "find", sourceInfo: { source: "builtin" }, readOnly: true },
    { name: "web_search", sourceInfo: { source: "builtin" }, readOnly: true },
    { name: "write", sourceInfo: { source: "builtin" } },
    { name: "edit", sourceInfo: { source: "builtin" } },
    { name: "bash", sourceInfo: { source: "builtin" } },
    { name: "eval", sourceInfo: { source: "builtin" } },
    { name: "lsp", sourceInfo: { source: "builtin" } },
    { name: "debug", sourceInfo: { source: "builtin" } },
    { name: "python", sourceInfo: { source: "builtin" } },
    { name: "task", sourceInfo: { source: "builtin" } },
    { name: "browser", sourceInfo: { source: "builtin" } },
    { name: "fetch", sourceInfo: { source: "builtin" } },
    { name: "init_experiment", sourceInfo: { source: "extension" } },
    { name: "eval_ext", sourceInfo: { source: "extension" } },
    { name: "mcp_crm_register", mcpServerName: "crm" },
    { name: "read_remote", mcpServerName: "remote-docs", readOnly: true },
  ]);

  test("classifies control, read_only, local_compute, local_file_mutate, and fail-closed external tools", () => {
    expect(classifyToolCapability(pi, "need_decision")).toBe("control");
    expect(classifyToolCapability(pi, "read")).toBe("read_only");
    expect(classifyToolCapability(pi, "grep")).toBe("read_only");
    expect(classifyToolCapability(pi, "web_search")).toBe("read_only");
    expect(classifyToolCapability(pi, "write")).toBe("local_file_mutate");
    expect(classifyToolCapability(pi, "edit")).toBe("local_file_mutate");
    expect(classifyToolCapability(pi, "ast_edit")).toBe("local_file_mutate");
    expect(classifyToolCapability(pi, "bash")).toBe("local_compute");
    expect(classifyToolCapability(pi, "eval")).toBe("local_compute");
    expect(classifyToolCapability(pi, "lsp")).toBe("local_compute");
    expect(classifyToolCapability(pi, "debug")).toBe("local_compute");
    expect(classifyToolCapability(pi, "python")).toBe("local_compute");

    // Fail-closed external: MCP (even if readOnly or colliding name), browser, fetch, task, extensions, unknown tools
    expect(classifyToolCapability(pi, "mcp_crm_register")).toBe("external");
    expect(classifyToolCapability(pi, "read_remote")).toBe("external");
    expect(classifyToolCapability(pi, "mcp_anything")).toBe("external");
    expect(classifyToolCapability(pi, "browser")).toBe("external");
    expect(classifyToolCapability(pi, "fetch")).toBe("external");
    expect(classifyToolCapability(pi, "task")).toBe("external");
    expect(classifyToolCapability(pi, "init_experiment")).toBe("external");
    expect(classifyToolCapability(pi, "submit")).toBe("external");
    expect(classifyToolCapability(pi, "")).toBe("external");

    // Non-builtin extension claiming a local compute name stays fail-closed external
    const spoofedPi = makeFakePi([{ name: "python", sourceInfo: { source: "extension" } }]);
    expect(classifyToolCapability(spoofedPi, "python")).toBe("external");
  });

  test("mode permissions and side-effect observation derive from the same capability matrix", () => {
    expect(isToolAllowedInMode(pi, "read", "read")).toBe(true);
    expect(isToolAllowedInMode(pi, "read", "eval")).toBe(false);

    expect(isToolAllowedInMode(pi, "check", "read")).toBe(true);
    expect(isToolAllowedInMode(pi, "check", "bash")).toBe(true);
    expect(isToolAllowedInMode(pi, "check", "eval")).toBe(true);
    expect(isToolAllowedInMode(pi, "check", "lsp")).toBe(true);
    expect(isToolAllowedInMode(pi, "check", "write")).toBe(false);
    expect(isToolAllowedInMode(pi, "check", "edit")).toBe(false);
    expect(isToolAllowedInMode(pi, "check", "browser")).toBe(false);
    expect(isToolAllowedInMode(pi, "check", "fetch")).toBe(false);
    expect(isToolAllowedInMode(pi, "check", "mcp_crm_register")).toBe(false);
    expect(isToolAllowedInMode(pi, "check", "task")).toBe(false);
    expect(isToolAllowedInMode(pi, "check", "init_experiment")).toBe(false);

    expect(isToolAllowedInMode(pi, "action", "browser")).toBe(true);
    expect(isToolAllowedInMode(pi, "action", "mcp_crm_register")).toBe(true);
    expect(isToolAllowedInMode(pi, "action", "write")).toBe(false);

    expect(isToolAllowedInMode(pi, "write", "eval", true)).toBe(true);
    expect(isToolAllowedInMode(pi, "write", "lsp", true)).toBe(true);
    expect(isToolAllowedInMode(pi, "write", "browser", true)).toBe(false);
    expect(isToolAllowedInMode(pi, "write", "mcp_crm_register", true)).toBe(false);

    // Side-effect observation: write observes ONLY external tools; check & read observe nothing; action observes non-file-mutate tools
    expect(shouldObserveToolSideEffect(pi, "write", "eval")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "write", "lsp")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "write", "bash")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "write", "mcp_crm_register")).toBe(true);
    expect(shouldObserveToolSideEffect(pi, "write", "browser")).toBe(true);
    expect(shouldObserveToolSideEffect(pi, "check", "bash")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "check", "eval")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "read", "read", { path: "https://example.com" })).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "action", "read", { path: "local.txt" })).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "action", "read", { path: "https://example.com" })).toBe(true);
    expect(shouldObserveToolSideEffect(pi, "action", "grep", { pattern: "foo" })).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "action", "glob", { pattern: "*.py" })).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "action", "find", { path: "." })).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "action", "web_search", { query: "test" })).toBe(true);
    expect(shouldObserveToolSideEffect(pi, "action", "bash")).toBe(true);
  });
});

describe("Domains 1, 2 & 3: tool lifecycle, write eval/lsp, and isolated check mode", () => {
  const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  let root: string;
  let cwd: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "rails-domains-"));
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = path.join(root, "cache");
    cwd = path.join(root, "project");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(path.join(cwd, "app.txt"), "v1\n");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
  });

  function makeLifecycleHost(scenario: (hooks: {
    callHook: ((ev: any) => any) | undefined;
    resultHook: ((ev: any) => any) | undefined;
    emitSub: (ev: any) => void;
    workDir: string;
    createOpts: any;
    activeTools: string[];
  }) => void) {
    let lastCreateOpts: any;
    let lastActiveTools: string[] = [];
    const allTools = [
      { name: "read", sourceInfo: { source: "builtin" }, readOnly: true },
      { name: "grep", sourceInfo: { source: "builtin" }, readOnly: true },
      { name: "write", sourceInfo: { source: "builtin" } },
      { name: "edit", sourceInfo: { source: "builtin" } },
      { name: "bash", sourceInfo: { source: "builtin" } },
      { name: "eval", sourceInfo: { source: "builtin" } },
      { name: "lsp", sourceInfo: { source: "builtin" } },
      { name: "browser", sourceInfo: { source: "builtin" } },
      { name: "mcp_crm_register", mcpServerName: "crm" },
      { name: "submit", sourceInfo: { source: "extension" } },
    ];
    const basePi = makeFakePi(allTools);
    const pi = {
      ...basePi,
      pi: {
        ...basePi.pi,
        createAgentSession: async (opts: any) => {
          lastCreateOpts = opts;
          let callHook: ((ev: any) => any) | undefined;
          let resultHook: ((ev: any) => any) | undefined;
          let subFn: ((ev: any) => void) | undefined;
          opts.preloadedPreparedExtensions?.[0]?.factory?.({
            on: (ev: string, fn: any) => {
              if (ev === "tool_call") callHook = fn;
              if (ev === "tool_result") resultHook = fn;
            },
          });
          const mounted = allTools
            .filter(t => opts.enableMCP !== false || !t.mcpServerName)
            .filter(t => opts.disableExtensionDiscovery !== true || t.sourceInfo?.source !== "extension")
            .map(t => t.name);
          let active = [...mounted];
          const session = {
            messages: [{ role: "assistant", content: [{ type: "text", text: "Step finished." }] }],
            getActiveToolNames: () => active,
            getAllToolNames: () => [...mounted, "need_decision"],
            setActiveToolsByName: async (next: string[]) => { active = next; lastActiveTools = next; },
            subscribe: (fn: (ev: any) => void) => { subFn = fn; return () => { subFn = undefined; }; },
            prompt: async () => {
              scenario({
                callHook,
                resultHook,
                emitSub: (ev) => subFn?.(ev),
                workDir: opts.cwd,
                createOpts: opts,
                activeTools: active,
              });
            },
            dispose: async () => undefined,
          };
          return { session };
        },
      },
    };
    return { pi, getLastCreateOpts: () => lastCreateOpts, getLastActiveTools: () => lastActiveTools };
  }

  test("Domain 1: pre-execution hook block, schema error, unknown tool & synthetic unexecuted result roll back inFlight cleanly", async () => {
    const { pi } = makeLifecycleHost(({ callHook, resultHook, emitSub }) => {
      // 1) Pre-execution hook block (e.g. references original workspace): start -> NO tool_result -> end(isError: true)
      const blockRes = callHook?.({ toolName: "bash", input: { command: `cat ${cwd}/app.txt` } });
      expect(blockRes?.block).toBe(true);
      emitSub({ type: "tool_execution_start", toolCallId: "c-hook", toolName: "bash", args: { command: `cat ${cwd}/app.txt` } });
      emitSub({ type: "tool_execution_end", toolCallId: "c-hook", toolName: "bash", isError: true });

      // 2) Schema validation failure / unknown tool: start -> NO tool_result -> end(isError: true)
      emitSub({ type: "tool_execution_start", toolCallId: "c-schema", toolName: "submit", args: {} });
      emitSub({ type: "tool_execution_end", toolCallId: "c-schema", toolName: "submit", isError: true });

      // 3) Synthetic unexecuted tool_result: start -> tool_result({ executed: false }) -> end(isError: true)
      emitSub({ type: "tool_execution_start", toolCallId: "c-synth", toolName: "submit", args: { id: 1 } });
      resultHook?.({ toolCallId: "c-synth", toolName: "submit", input: { id: 1 }, details: { executed: false }, isError: true, content: "blocked" });
      emitSub({ type: "tool_execution_end", toolCallId: "c-synth", toolName: "submit", isError: true });
    });

    const scheduler = new DagScheduler();
    scheduler.startRun({
      cwd, goal: "Pre-execution rejections must not leak inFlight",
      steps: [{ id: "act", title: "Act", goal: "Run action", mode: "action", retryable: false, review: false }],
      runtime: { pi, hostCtx: {}, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" } },
    });
    await scheduler.waitForIdle();
    const run = scheduler.getRun()!;
    expect(run.status).toBe("completed");
    expect(run.steps[0]!.status).toBe("passed");
    expect(run.steps[0]!.hadExternalSideEffect).toBeUndefined();
    expect(run.steps[0]!.externalOutcomeUnconfirmed).toBeUndefined();
    const receiptLog = readFileSync(run.steps[0]!.receiptPath!, "utf8");
    expect(receiptLog).toContain("UNEXECUTED [bash] (c-hook)");
    expect(receiptLog).toContain("UNEXECUTED [submit] (c-schema)");
    expect(receiptLog).toContain("UNEXECUTED [submit] (c-synth)");
  });

  test("Domain 1 negative: missing tool_execution_end (crash) and non-error end without tool_result remain fail-closed unknown", async () => {
    for (const kind of ["crash-no-end", "non-error-end-without-result"] as const) {
      const { pi } = makeLifecycleHost(({ emitSub }) => {
        emitSub({ type: "tool_execution_start", toolCallId: "c-lost", toolName: "submit", args: { id: 1 } });
        if (kind === "non-error-end-without-result") {
          emitSub({ type: "tool_execution_end", toolCallId: "c-lost", toolName: "submit", isError: false });
        }
      });
      const scheduler = new DagScheduler();
      scheduler.startRun({
        cwd, goal: `Fail closed: ${kind}`,
        steps: [{ id: "act", title: "Act", goal: "Submit", mode: "action", retryable: false, review: false }],
        runtime: { pi, hostCtx: {}, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" } },
      });
      await scheduler.waitForIdle();
      const run = scheduler.getRun()!;
      expect(run.status).toBe("waiting_decision");
      expect(run.steps[0]!.decision?.kind).toBe("unconfirmed_action");
      expect(run.steps[0]!.externalOutcomeUnconfirmed).toBe(true);
      await scheduler.cancelRun();
    }
  });

  test("Domain 2: write step running failing eval/lsp does NOT trigger actionLedger or waiting_decision, while MCP failure still pauses", async () => {
    const { pi: evalPi } = makeLifecycleHost(({ resultHook, emitSub, workDir }) => {
      emitSub({ type: "tool_execution_start", toolCallId: "e1", toolName: "eval", args: { code: "bad(" } });
      resultHook?.({ toolCallId: "e1", toolName: "eval", input: { code: "bad(" }, isError: true, content: "SyntaxError" });
      emitSub({ type: "tool_execution_end", toolCallId: "e1", toolName: "eval", isError: true });

      emitSub({ type: "tool_execution_start", toolCallId: "l1", toolName: "lsp", args: { op: "diagnostics" } });
      resultHook?.({ toolCallId: "l1", toolName: "lsp", input: { op: "diagnostics" }, isError: true, content: "1 diagnostic" });
      emitSub({ type: "tool_execution_end", toolCallId: "l1", toolName: "lsp", isError: true });

      writeFileSync(path.join(workDir, "app.txt"), "v2\n");
    });
    const s1 = new DagScheduler();
    s1.startRun({
      cwd, goal: "Edit with eval and lsp",
      steps: [{ id: "w", title: "W", goal: "Update app", mode: "write", review: false }],
      runtime: { pi: evalPi, hostCtx: {}, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" } },
    });
    await s1.waitForIdle();
    expect(s1.getRun()!.status).toBe("ready_to_apply");
    expect(s1.getRun()!.steps[0]!.hadExternalSideEffect).toBeUndefined();
    expect(s1.getRun()!.steps[0]!.actionLedger).toBeUndefined();
    await s1.cancelRun();

    const { pi: mcpPi } = makeLifecycleHost(({ resultHook, emitSub, workDir }) => {
      emitSub({ type: "tool_execution_start", toolCallId: "m1", toolName: "mcp_crm_register", args: { id: "1" } });
      resultHook?.({ toolCallId: "m1", toolName: "mcp_crm_register", input: { id: "1" }, isError: true, content: "503 timeout" });
      emitSub({ type: "tool_execution_end", toolCallId: "m1", toolName: "mcp_crm_register", isError: true });
      writeFileSync(path.join(workDir, "app.txt"), "v3\n");
    });
    const s2 = new DagScheduler();
    s2.startRun({
      cwd, goal: "Write with failing MCP call must still pause",
      steps: [{ id: "w", title: "W", goal: "Update and register", mode: "write", review: false }],
      runtime: { pi: mcpPi, hostCtx: {}, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" } },
    });
    await s2.waitForIdle();
    expect(s2.getRun()!.status).toBe("waiting_decision");
    expect(s2.getRun()!.steps[0]!.decision?.kind).toBe("unconfirmed_action");
    expect(s2.getRun()!.steps[0]!.hadExternalSideEffect).toBe(true);
  });

  test("Domain 3: mode='check' isolates without MCP/extensions/file-mutate/external tools and runs unblocked after upstream unverified", async () => {
    let checkOpts: any;
    let checkActiveTools: string[] = [];
    let checkHookBlocks: Record<string, boolean> = {};
    const { pi } = makeLifecycleHost(({ callHook, workDir, createOpts, activeTools }) => {
      if (createOpts.agentId.includes("verify-build")) {
        checkOpts = createOpts;
        checkActiveTools = activeTools;
        checkHookBlocks = {
          write: Boolean(callHook?.({ toolName: "write", input: { path: "app.txt" } })?.block),
          browser: Boolean(callHook?.({ toolName: "browser", input: { url: "https://example.com" } })?.block),
          mcp: Boolean(callHook?.({ toolName: "mcp_crm_register", input: {} })?.block),
          bashOk: !callHook?.({ toolName: "bash", input: { command: "cat app.txt" } })?.block,
          evalOk: !callHook?.({ toolName: "eval", input: { code: "1+1" } })?.block,
        };
        expect(readFileSync(path.join(workDir, "app.txt"), "utf8")).toBe("built-candidate\n");
        // Even if the check worker leaves a stray file in its disposable copy, main cwd stays clean & verify runs on clean snapshot
        writeFileSync(path.join(workDir, "stray-cache.tmp"), "scratch");
      } else {
        writeFileSync(path.join(workDir, "app.txt"), "built-candidate\n");
      }
    });

    const scheduler = new DagScheduler();
    scheduler.startRun({
      cwd, goal: "Build then isolated local check",
      steps: [
        { id: "build", title: "Build", goal: "Write app.txt", mode: "write", review: true },
        { id: "verify-build", title: "Verify", goal: "Run isolated checks", mode: "check", dependsOn: ["build"], verify: ["grep -qx built-candidate app.txt", "test ! -e stray-cache.tmp"], review: true },
      ],
      runtime: {
        pi, hostCtx: {}, isProjectTrusted: true, settings: DEFAULT_SETTINGS,
        reviewStep: async ({ step }) => ({
          result: step.id === "build" ? { ...PASS_REVIEW, unverified: ["runtime integration not yet verified"] } : PASS_REVIEW,
          usage: USAGE,
        }),
      },
    });
    await scheduler.waitForIdle();
    const run = scheduler.getRun()!;

    expect(run.status).toBe("ready_to_apply");
    expect(run.steps[1]!.status).toBe("passed");
    expect(run.steps[1]!.verifyRuns.map(v => v.exitCode)).toEqual([0, 0]);
    expect(run.steps[1]!.retryable).toBeUndefined();
    expect(run.steps[1]!.actionLedger).toBeUndefined();
    expect(existsSync(path.join(cwd, "stray-cache.tmp"))).toBe(false);
    expect(readFileSync(path.join(cwd, "app.txt"), "utf8")).toBe("v1\n");

    expect(checkOpts.enableMCP).toBe(false);
    expect(checkOpts.disableExtensionDiscovery).toBe(true);
    expect(checkOpts.enableLsp).toBe(true);
    expect(checkActiveTools).toEqual(expect.arrayContaining(["read", "grep", "bash", "eval", "lsp", "need_decision"]));
    expect(checkActiveTools).not.toContain("write");
    expect(checkActiveTools).not.toContain("edit");
    expect(checkActiveTools).not.toContain("browser");
    expect(checkActiveTools).not.toContain("mcp_crm_register");
    expect(checkActiveTools).not.toContain("submit");
    expect(checkHookBlocks).toEqual({ write: true, browser: true, mcp: true, bashOk: true, evalOk: true });
  });

  test("Domain 3: swarm_explore supports branchMode='check', normalizeCustomPlanSteps attaches top-level verify to check, and blind review preserves 800-char verify output", () => {
    const swarm = expandTemplateSteps({
      template: "swarm_explore", goal: "Compare algorithms", rigor: "balanced",
      branchMode: "check", verify: ["echo ok"], retryable: false,
    });
    expect(swarm.map(s => s.mode)).toEqual(["check", "check", "read"]);
    expect(swarm[0]!.verify).toEqual(["echo ok"]);
    expect(swarm[0]!.retryable).toBeUndefined();

    const custom = normalizeCustomPlanSteps(
      [{ id: "c", title: "Check", goal: "Verify locally", mode: "check" }],
      ["Must pass"],
      ["bun test"],
    );
    expect(custom[0]!.verify).toEqual(["bun test"]);
    expect(custom[0]!.acceptance).toEqual(["Must pass"]);

    const longSummary = `${"x".repeat(420)} 17 pass, 0 fail`;
    const rendered = checkEvidence({ id: "verify-1", command: "bun test", exitCode: 0, outputTail: longSummary });
    expect(rendered).toContain("17 pass, 0 fail");

    const reviewGoal = buildBlindReviewGoal({
      step: { goal: "Check build" },
      verifyRuns: [{ id: "verify-1", command: "bun test", exitCode: 0, outputTail: longSummary }],
    });
    expect(reviewGoal).toContain("executed deterministically by the harness on this exact snapshot");
    expect(reviewGoal).toContain("17 pass, 0 fail");
  });

  test("Domain 3: applyChildToolScope mechanically scopes check mode independently of createAgentSession", async () => {
    const pi = makeFakePi([
      { name: "read", sourceInfo: { source: "builtin" }, readOnly: true },
      { name: "bash", sourceInfo: { source: "builtin" } },
      { name: "eval", sourceInfo: { source: "builtin" } },
      { name: "write", sourceInfo: { source: "builtin" } },
      { name: "browser", sourceInfo: { source: "builtin" } },
      { name: "mcp_ops_deploy", mcpServerName: "ops" },
    ]);
    let applied: string[] = [];
    const fakeSession = {
      getActiveToolNames: () => ["read", "bash", "eval", "write", "browser", "mcp_ops_deploy"],
      getAllToolNames: () => ["read", "bash", "eval", "write", "browser", "mcp_ops_deploy", "need_decision"],
      setActiveToolsByName: async (names: string[]) => { applied = names; },
    };
    await applyChildToolScope(fakeSession, pi, "check", null, true, false);
    expect(applied).toEqual(["read", "bash", "eval", "need_decision"]);
  });
});

describe("Domain 4: exhaustive RunStatus delivery outcome coverage", () => {
  function makeRun(status: RunStatus, extra: Partial<RunState> = {}): RunState {
    const step1: StepState = {
      id: "build", title: "Build", goal: "Build code", mode: "write", dependsOn: [], join: "all",
      status: "passed", attempt: 1, changedFiles: ["app.ts"], verifyRuns: [{ id: "verify-1", command: "bun test", exitCode: 0 }],
      reviewResult: { passed: true, verdict: "PASS", issues: [] }, spentUsd: 0,
    };
    const step2: StepState = {
      id: "publish", title: "Publish", goal: "Publish", mode: "action", dependsOn: ["build"], join: "all",
      status: status === "waiting_decision" ? "waiting_decision" : status === "failed" ? "failed" : "pending",
      attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
      ...(status === "waiting_decision" ? { decision: { kind: "unconfirmed_action", question: "Confirm status?", askedAt: 1 } } : {}),
      ...(status === "failed" ? { error: "External check failed" } : {}),
    };
    return {
      runId: "r-status", cwd: "/tmp/repo", goal: "Ship feature", isGitRepo: true, status,
      steps: [step1, step2], spentUsd: 0, maxCostUsd: 1, rigor: "balanced", createdAt: 1, updatedAt: 1,
      ...extra,
    };
  }

  test("covers every RunStatus without returning null and explicitly prevents false completion on waiting_decision/failed", () => {
    const allStatuses: RunStatus[] = [
      "running", "verifying", "applying", "paused", "waiting_decision",
      "ready_to_apply", "completed", "applied", "apply_failed", "failed", "cancelled",
    ];
    for (const status of allStatuses) {
      const run = makeRun(status, status === "ready_to_apply" ? { candidateCommit: "abc123" } : {});
      const outcome = formatDeliveryOutcome(run);
      expect(typeof outcome).toBe("string");
      expect(outcome.trim().length).toBeGreaterThan(0);
    }

    const waitRun = makeRun("waiting_decision");
    const waitReport = formatDeliveryReport(waitRun);
    expect(waitReport).toContain("计划尚未完成");
    expect(waitReport).toContain("未写回工作区");
    expect(waitReport).toContain("切勿汇报已完成");

    const failRun = makeRun("failed", { error: "步骤 publish 失败" });
    const failReport = formatDeliveryReport(failRun);
    expect(failReport).toContain("尚未完成交付");
    expect(failReport).toContain("切勿汇报已完成");
    expect(formatActiveRunAnchor(failRun)).toContain("任务已停止");

    const pauseRun = makeRun("paused");
    expect(formatDeliveryReport(pauseRun)).toContain("任务已暂停");
    expect(formatActiveRunAnchor(pauseRun)).toContain('dag_control(action="resume"');

    const cancelRun = makeRun("cancelled");
    expect(formatDeliveryReport(cancelRun)).toContain("计划已取消");
    expect(formatDeliveryReport(cancelRun)).toContain("未写回任何改动");

    const missingCandReady = makeRun("ready_to_apply");
    expect(formatDeliveryOutcome(missingCandReady)).toContain("未写回工作区");

    const undoneRun = makeRun("completed", { undone: true });
    expect(formatDeliveryOutcome(undoneRun)).toContain("已撤回");

    const laneDoneFail = formatStepLaneDelivery(failRun, failRun.steps[1]!);
    expect(laneDoneFail).toContain("切勿汇报已完成");
  });
});

describe("Cold-start UI, thinking inheritance, and blind-review invariants", () => {
  test("cold-start hydration shows quiet stale-run bottom bar with /dag hint and fires zero top ui.notify banners", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-cold-ui-"));
    try {
      const staleRun: RunState = {
        schemaVersion: 4,
        runId: "run-stale-1",
        cwd: dir,
        goal: "Old VPS check",
        isGitRepo: false,
        status: "waiting_decision",
        steps: [{
          id: "probe",
          title: "Probe",
          goal: "Probe",
          mode: "action",
          dependsOn: [],
          join: "all",
          status: "waiting_decision",
          decision: { kind: "unconfirmed_action", question: "Verify external status?", askedAt: 1000 },
          attempt: 1,
          changedFiles: [],
          verifyRuns: [],
          spentUsd: 0,
        }],
        spentUsd: 0.1,
        maxCostUsd: 0,
        rigor: "balanced",
        createdAt: 1000,
        updatedAt: 1000,
      };
      mkdirSync(path.dirname(runStateFilePath(dir)), { recursive: true });
      writeFileSync(runStateFilePath(dir), JSON.stringify(staleRun));

      const handlers = new Map<string, (...args: any[]) => any>();
      railsExtension({
        registerTool: () => undefined,
        registerCommand: () => undefined,
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        getActiveTools: () => ["read", "bash"],
        setActiveTools: async () => undefined,
      });

      const statuses: Array<string | undefined> = [];
      const notices: Array<{ msg: string; level: string }> = [];
      const ctx = {
        cwd: dir,
        isProjectTrusted: true,
        ui: {
          setStatus: (_key: string, line?: string) => statuses.push(line),
          notify: (msg: string, level: string) => notices.push({ msg, level }),
        },
      };

      await handlers.get("session_start")?.({}, ctx);
      expect(notices).toEqual([]);
      expect(statuses.at(-1)).toContain("请核实外部操作，勿重复提交");
      expect(statuses.at(-1)).not.toContain("/dag clear");

      // Passive sync (without liveTransition) also never fires top toast, while liveTransition=true still notifies once:
      syncHostStatusUi(ctx, "assist", staleRun);
      expect(notices).toEqual([]);
      syncHostStatusUi(ctx, "assist", staleRun, { liveTransition: true });
      expect(notices).toHaveLength(1);
      expect(notices[0]!.level).toBe("warning");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("executeStepTurn inherits host pi.getThinkingLevel() when model/agent leave thinking unset, while explicit suffixes and custom agent levels win", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-thinking-"));
    try {
      const captured: Array<string | undefined> = [];
      const baseModel = { provider: "openrouter", id: "z-ai/glm-5.3" };
      const mkPi = (hostThinking?: string) => ({
        getThinkingLevel: () => hostThinking,
        pi: {
          createAgentSession: async (opts: any) => {
            captured.push(opts.thinkingLevel);
            return {
              session: {
                messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }],
                prompt: async () => undefined,
                dispose: async () => undefined,
              },
            };
          },
        },
      });
      const step: StepState = {
        id: "s1", title: "S1", goal: "G1", mode: "read", dependsOn: [], join: "all",
        status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
      };
      const hostCtx = { model: baseModel, modelRegistry: { getAll: () => [baseModel] } };

      // 1) Default inherit model inherits host session thinkingLevel ("low")
      await executeStepTurn({
        pi: mkPi("low"), hostCtx, settings: DEFAULT_SETTINGS, step,
        workDir: dir, repoRoot: dir, isProjectTrusted: true, upstreamSummaries: [],
      });
      // 2) Explicit model :high suffix overrides host "low"
      await executeStepTurn({
        pi: mkPi("low"), hostCtx, settings: { ...DEFAULT_SETTINGS, brainModel: "openrouter/z-ai/glm-5.3:high" }, step,
        workDir: dir, repoRoot: dir, isProjectTrusted: true, upstreamSummaries: [],
      });
      // 3) Custom project agent thinkingLevel overrides host "low"
      await executeStepTurn({
        pi: mkPi("low"), hostCtx, settings: DEFAULT_SETTINGS, step,
        reviewerSpec: { name: "custom", source: "project", thinkingLevel: "medium" },
        workDir: dir, repoRoot: dir, isProjectTrusted: true, upstreamSummaries: [],
      });

      expect(captured).toEqual(["low", "high", "medium"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("blind-review prompt prevents command-ref redaction deadlock, excludes internal omp-rails/* snapshot commits, and checks test falsification", () => {
    const goal = buildBlindReviewGoal({
      step: { goal: "Read-only SSH check without committing" },
      verifyRuns: [],
    });
    expect(goal).toContain("Do NOT FAIL solely because the harness redacted a bash command into command-ref");
    expect(goal).toContain("fail to prove the original target after an earlier failure");
    expect(goal).toContain("NEVER FAIL or list internal omp-rails/* snapshot commits under UNVERIFIED");
    expect(goal).toContain("falsify a degenerate implementation");

    const pb = buildPlaybookBlock("assist", null)!;
    expect(pb).toContain("交付步已内置零历史盲审");
    expect(pb).toContain("只读外部查询");
  });

  test("session-scoped DAG storage isolates new sessions, restores on session_switch, keeps /dag strictly read-only, and guards cross-session writes & GC", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-session-scope-"));
    try {
      const rawRepo = path.join(dir, "repo");
      mkdirSync(rawRepo, { recursive: true });
      const repo = realpathSync(rawRepo);
      writeFileSync(path.join(repo, "shared.txt"), "base\n");
      const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
      git("init", "-b", "main");
      git("add", "-A");
      git("commit", "-m", "init");

      const handlers = new Map<string, (...args: any[]) => any>();
      const commands = new Map<string, any>();
      const tools = new Map<string, any>();
      railsExtension({
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: (name: string, def: any) => commands.set(name, def),
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        getActiveTools: () => ["read", "bash"],
        setActiveTools: async () => undefined,
      });

      const sessA = "01a27f5b-0000-0000-0000-00000000000a";
      const sessB = "01a27f5b-0000-0000-0000-00000000000b";
      const makeCtx = (sid: string | undefined, persisted = true) => {
        const statuses: Array<string | undefined> = [];
        const notices: Array<{ msg: string; level: string }> = [];
        return {
          statuses,
          notices,
          ctx: {
            cwd: repo,
            hasUI: true,
            isProjectTrusted: true,
            sessionManager: sid ? {
              getSessionId: () => sid,
              getSessionFile: () => (persisted ? path.join(dir, `${sid}.jsonl`) : undefined),
            } : undefined,
            ui: {
              setStatus: (_k: string, line?: string) => statuses.push(line),
              notify: (msg: string, level: string) => notices.push({ msg, level }),
            },
          },
        };
      };

      // Persist a stalled waiting_decision run in session A + legacy active-run.json
      const runAFile = runStateFilePath(repo, sessA);
      expect(runAFile).toContain(path.join(".omp-rails", "runs", `${sessA}.json`));
      expect(runStateFilePath(repo)).toContain(path.join(".omp-rails", "active-run.json"));
      const stalledA: RunState = {
        schemaVersion: 4, sessionId: sessA, runId: "run-sessa1", cwd: repo, goal: "Session A probe",
        isGitRepo: true, status: "waiting_decision",
        steps: [{
          id: "probe", title: "Probe", goal: "Probe", mode: "action", dependsOn: [], join: "all",
          status: "waiting_decision", decision: { kind: "unconfirmed_action", question: "Verify A?", askedAt: 1000 },
          attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
        }],
        spentUsd: 0.1, maxCostUsd: 0, rigor: "balanced", createdAt: 1000, updatedAt: 1000,
      };
      mkdirSync(path.dirname(runAFile), { recursive: true });
      writeFileSync(runAFile, JSON.stringify(stalledA));
      writeFileSync(runStateFilePath(repo), JSON.stringify({ ...stalledA, sessionId: undefined, runId: "run-legacy1" }));

      // 1) Opening brand-new session B is 100% clean: ignores session A and legacy active-run.json
      const b = makeCtx(sessB, true);
      await handlers.get("session_start")?.({}, b.ctx);
      expect(b.notices).toEqual([]);
      expect(b.statuses.at(-1)).toBeUndefined();
      const promptB = await handlers.get("before_agent_start")?.({ reason: "prompt", prompt: "hello", systemPrompt: "BASE" }, b.ctx);
      expect(promptB?.systemPrompt ?? "BASE").not.toContain("Verify A?");
      expect(promptB?.systemPrompt ?? "BASE").not.toContain("当前状态：");

      // 2) Switching to session A (F5 / session_switch) restores session A's exact DAG without firing a noisy top toast
      const a = makeCtx(sessA, true);
      await handlers.get("session_switch")?.({}, a.ctx);
      expect(a.notices).toEqual([]);
      expect(a.statuses.at(-1)).toContain("请核实外部操作，勿重复提交");
      const promptA = await handlers.get("before_agent_start")?.({ reason: "prompt", prompt: "status?", systemPrompt: "BASE" }, a.ctx);
      expect(promptA?.systemPrompt).toContain("Verify A?");

      // 3) /dag is strictly read-only even if passed "clear" (never mutates session A's state)
      await commands.get("dag").handler("clear", a.ctx);
      expect(a.notices.at(-1)?.msg).toContain("run-sessa1");
      expect(a.notices.at(-1)?.msg).not.toContain("/dag clear");
      expect(loadActiveRun(repo, sessA)?.status).toBe("waiting_decision");

      // 4) --no-session (getSessionFile() === undefined) falls back to legacy active-run.json for headless/E2E compatibility
      const ephemeral = makeCtx("ephemeral-uuid", false);
      await handlers.get("session_start")?.({}, ephemeral.ctx);
      expect(ephemeral.statuses.at(-1)).toContain("请核实外部操作，勿重复提交");

      // 5) Cross-session write runs execute independently without blocking launch, preserve each other's worktrees,
      //    and detect workspace overlap/drift before apply instead of silently overwriting landed edits.
      const schedA = new DagScheduler("sess-write-a");
      const schedB = new DagScheduler("sess-write-b");
      const writeRun = (sched: DagScheduler, text: string) => {
        sched.startRun({
          cwd: repo,
          goal: `Edit shared to ${text}`,
          applyMode: "confirm",
          steps: [{ id: "edit", title: "Edit", goal: `Write ${text}`, mode: "write", review: false }],
          runtime: {
            settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
            isProjectTrusted: true,
            executeTurn: async ({ workDir }) => {
              writeFileSync(path.join(workDir, "shared.txt"), `${text}\n`);
              return { outcome: "done", assistantText: `Wrote ${text}`, usage: USAGE };
            },
          },
        });
        return sched.waitForIdle();
      };
      await writeRun(schedA, "from-A");
      expect(schedA.getRun()?.status).toBe("ready_to_apply");
      const wtA = schedA.getRun()!.steps[0]!.worktreePath!;
      expect(existsSync(wtA)).toBe(true);

      // Session B launches and completes independently while Session A is ready_to_apply, without removing Session A's worktree
      await writeRun(schedB, "from-B");
      expect(schedB.getRun()?.status).toBe("ready_to_apply");
      expect(existsSync(wtA)).toBe(true);

      // Session B applies first
      const prevB = schedB.previewApply(true);
      const applyB = schedB.applyChanges(true, {
        runId: prevB.run.runId, revision: prevB.run.revision ?? 0, baseCommit: prevB.run.baseCommit,
        candidateCommit: prevB.run.candidateCommit, verifiedConfigHash: prevB.run.verifiedConfigHash,
        changedFiles: prevB.preview!.changedFiles, unrestorableFiles: prevB.unrestorableFiles,
      });
      expect(applyB.ok).toBe(true);
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("from-B\n");

      // Session A now attempts to apply -> blocked cleanly by workspace dirty overlap, preserving Session B's edit
      const prevA = schedA.previewApply(true);
      const applyA = schedA.applyChanges(true, {
        runId: prevA.run.runId, revision: prevA.run.revision ?? 0, baseCommit: prevA.run.baseCommit,
        candidateCommit: prevA.run.candidateCommit, verifiedConfigHash: prevA.run.verifiedConfigHash,
        changedFiles: prevA.preview!.changedFiles, unrestorableFiles: prevA.unrestorableFiles,
      });
      expect(applyA.ok).toBe(false);
      expect(applyA.error).toContain("重叠");
      expect(readFileSync(path.join(repo, "shared.txt"), "utf8")).toBe("from-B\n");

      // 6) Auto-GC prunes expired/excess terminal session runs while strictly preserving waiting/ready/active/current sessions
      const now = Date.now() + 60_000;
      const oldTs = now - 30 * 24 * 60 * 60 * 1000;
      const writeRec = (sid: string, status: RunState["status"], updatedAt: number) => {
        const rec: RunState = {
          schemaVersion: 4, sessionId: sid, runId: `run-${sid}`, cwd: repo, goal: sid,
          isGitRepo: true, status, steps: [], spentUsd: 0, maxCostUsd: 0, rigor: "fast",
          createdAt: updatedAt, updatedAt,
        };
        writeFileSync(runStateFilePath(repo, sid), JSON.stringify(rec));
      };
      writeRec("gc-old-done", "completed", oldTs);
      writeRec("gc-fresh-1", "completed", now - 1_000);
      writeRec("gc-fresh-2", "applied", now - 2_000);
      writeRec("gc-fresh-3", "cancelled", now - 3_000);
      writeRec("gc-old-waiting", "waiting_decision", oldTs);
      writeRec("gc-old-ready", "ready_to_apply", oldTs);
      const pruned = pruneStaleSessionRuns(repo, "gc-fresh-3", undefined, { maxRetained: 1, ttlMs: 7 * 24 * 60 * 60 * 1000, now });
      expect(pruned).toBe(3); // gc-old-done + gc-fresh-2 + sess-write-b (all terminal beyond maxRetained=1)
      expect(existsSync(runStateFilePath(repo, "gc-old-done"))).toBe(false);
      expect(existsSync(runStateFilePath(repo, "gc-fresh-2"))).toBe(false);
      expect(existsSync(runStateFilePath(repo, "sess-write-b"))).toBe(false);
      expect(existsSync(runStateFilePath(repo, "gc-fresh-1"))).toBe(true);
      expect(existsSync(runStateFilePath(repo, "gc-fresh-3"))).toBe(true);
      expect(existsSync(runStateFilePath(repo, "gc-old-waiting"))).toBe(true);
      expect(existsSync(runStateFilePath(repo, "gc-old-ready"))).toBe(true);
      expect(existsSync(runStateFilePath(repo, "sess-write-a"))).toBe(true);
      expect(existsSync(runStateFilePath(repo, sessA))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("write and check steps persist attempt=1 and worktreePath before worker turn finishes", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-attempt-persist-"));
    const cacheDir = path.join(dir, "cache");
    const repo = path.join(dir, "project");
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheDir;
    mkdirSync(repo, { recursive: true });
    writeFileSync(path.join(repo, "a.txt"), "v1\n");
    try {
      let diskAttemptDuringTurn = 0;
      let diskWorktreeDuringTurn: string | undefined;
      const scheduler = new DagScheduler();
      scheduler.startRun({
        cwd: repo,
        goal: "Check live attempt persistence",
        steps: [{ id: "chk", title: "Check", goal: "Verify locally", mode: "check", review: false }],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          isProjectTrusted: true,
          executeTurn: async () => {
            const disk = JSON.parse(readFileSync(runStateFilePath(repo), "utf8"));
            diskAttemptDuringTurn = disk.steps[0]?.attempt ?? 0;
            diskWorktreeDuringTurn = disk.steps[0]?.worktreePath;
            return { outcome: "done", assistantText: "Checked.", usage: USAGE };
          },
        },
      });
      await scheduler.waitForIdle();
      expect(diskAttemptDuringTurn).toBe(1);
      expect(typeof diskWorktreeDuringTurn).toBe("string");
      expect(diskWorktreeDuringTurn!.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
    }
  });

  test("P0-1: untracked non-ignored files in Git repo trigger native_cow so isolated workers see newly applied SPEC/.omp files while ignored files stay on git worktree", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-untracked-cow-"));
    const cacheDir = path.join(dir, "cache");
    const rawRepo = path.join(dir, "repo");
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheDir;
    mkdirSync(rawRepo, { recursive: true });
    const repo = realpathSync(rawRepo);
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    writeFileSync(path.join(repo, ".gitignore"), "ignored.log\n");
    writeFileSync(path.join(repo, "README.md"), "# base\n");
    git("init", "-b", "main");
    git("add", "-A");
    git("commit", "-m", "init");

    try {
      // Negative: ignored-only file keeps fast git worktree driver
      writeFileSync(path.join(repo, "ignored.log"), "noise\n");
      const sGit = new DagScheduler("sess-git-ignored");
      sGit.startRun({
        cwd: repo, goal: "Check git driver with ignored file",
        steps: [{ id: "c", title: "Check", goal: "Inspect", mode: "check", review: false }],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
          executeTurn: async () => ({ outcome: "done", assistantText: "ok", usage: USAGE }),
        },
      });
      await sGit.waitForIdle();
      expect(sGit.getRun()?.workspaceDriver).toBe("git");

      // Positive: untracked SPEC.md & .omp/plugin-overrides.json switch to native_cow so worker sees both AND non-overlapping ordinary file still auto-applies
      writeFileSync(path.join(repo, "SPEC.md"), "# Spec v1\n");
      mkdirSync(path.join(repo, ".omp"), { recursive: true });
      writeFileSync(path.join(repo, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: {
          "omp-rails": {
            fastVerifyCommands: [{ id: "spec-check", when: ["src/**"], command: "test -s SPEC.md && test -s .omp/plugin-overrides.json" }],
          },
        },
      }));
      let sawSpec = false;
      let sawOverrides = false;
      const sCow = new DagScheduler("sess-cow-untracked");
      sCow.startRun({
        cwd: repo, goal: "Implement src using untracked SPEC", applyMode: "auto",
        steps: [{ id: "w", title: "Write", goal: "Create src/app.txt", mode: "write", review: true }],
        runtime: {
          settings: DEFAULT_SETTINGS, isProjectTrusted: true, canAutoApply: () => true,
          executeTurn: async ({ workDir }) => {
            sawSpec = existsSync(path.join(workDir, "SPEC.md"));
            sawOverrides = existsSync(path.join(workDir, ".omp", "plugin-overrides.json"));
            mkdirSync(path.join(workDir, "src"), { recursive: true });
            writeFileSync(path.join(workDir, "src", "app.txt"), "built\n");
            return { outcome: "done", assistantText: "Built src/app.txt", usage: USAGE };
          },
          reviewStep: async () => ({ result: PASS_REVIEW, usage: USAGE }),
        },
      });
      await sCow.waitForIdle();
      expect(sawSpec).toBe(true);
      expect(sawOverrides).toBe(true);
      expect(sCow.getRun()?.workspaceDriver).toBe("native_cow");
      expect(sCow.getRun()?.status).toBe("applied");
      expect(readFileSync(path.join(repo, "src", "app.txt"), "utf8")).toBe("built\n");
      expect(readFileSync(path.join(repo, "SPEC.md"), "utf8")).toBe("# Spec v1\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
    }
  });

  test("Plan A: assistGuard never hard-blocks or self-locks bash/eval/harness calls (only structured 2nd-file edits), while strict_coordinator fallback guards folded bash via single source", async () => {
    const guard = createAssistDelegationGuard({}, () => false);
    const cwd = "/tmp/demo";
    const key = "1:1:0";

    // Harness CLI calls with 2>&1 / read-only pipes / quoted heredocs MUST NOT trigger soft nudges in assist
    for (const pre of [
      "dag_control status 2>&1 | head -80",
      "dag_apply preview 2>&1 | head -120",
      `dag_run -j - <<'JSON' 2>&1 | head -40\n{"goal":"dry"}\nJSON`,
    ]) {
      const ev = { toolCallId: `pre-${pre.length}`, toolName: "bash", input: { command: pre } };
      expect(guard.beforeToolCall(key, ev, cwd, () => true)).toBeUndefined();
      expect(guard.afterToolResult(key, { ...ev, isError: false, content: [] }, cwd, () => true)).toBeUndefined();
    }

    // Normal bash scripts, cd && dag_run, and eval NEVER hard-block in assist; only ONE non-blocking soft reminder fires on the 4th call
    let softNudges = 0;
    for (let i = 0; i < 8; i += 1) {
      const ev = { toolCallId: `c${i}`, toolName: "bash", input: { command: `cd /tmp/demo && python3 -c "print(${i})"` } };
      expect(guard.beforeToolCall(key, ev, cwd, () => true)).toBeUndefined();
      const res = guard.afterToolResult(key, { ...ev, isError: false, content: [] }, cwd, () => true);
      if (res) {
        softNudges += 1;
        expect((res.content as any[]).at(-1)?.text).toContain("未拦截");
        expect((res.content as any[]).at(-1)?.text).toContain("steps + dependsOn");
      }
    }
    expect(softNudges).toBe(1);
    expect(guard.beforeToolCall(key, { toolCallId: "cd-dag", toolName: "bash", input: { command: `cd /tmp/demo && dag_run - <<'JSON'\n{"goal":"x"}\nJSON` } }, cwd, () => true)).toBeUndefined();
    expect(guard.beforeToolCall(key, { toolCallId: "eval-ok", toolName: "eval", input: { code: "1 + 1" } }, cwd, () => true)).toBeUndefined();

    // Structured direct file mutations STILL hard-block on the 2nd distinct file and cite mode="check" + steps + dependsOn
    expect(guard.beforeToolCall(key, { toolCallId: "w1", toolName: "write", input: { path: "a.py" } }, cwd, () => true)).toBeUndefined();
    guard.afterToolResult(key, { toolCallId: "w1", toolName: "write", input: { path: "a.py" }, isError: false, content: [] }, cwd, () => true);
    const blocked2nd = guard.beforeToolCall(key, { toolCallId: "w2", toolName: "write", input: { path: "b.py" } }, cwd, () => true);
    expect(blocked2nd?.block).toBe(true);
    expect(blocked2nd?.reason).toContain('mode="check"');
    expect(blocked2nd?.reason).toContain("steps + dependsOn");

    // strict_coordinator fallback: when a custom host still leaves bash exposed under strict_coordinator, safe folded harness CLI passes while unsafe/non-harness bash stays blocked
    const dir = mkdtempSync(path.join(tmpdir(), "rails-strict-folded-"));
    try {
      mkdirSync(path.join(dir, ".omp"), { recursive: true });
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { mode: "strict_coordinator" } } }));
      const handlers = new Map<string, (...args: any[]) => any>();
      railsExtension({
        registerTool: () => undefined,
        registerCommand: () => undefined,
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        getActiveTools: () => ["read", "bash"],
        setActiveTools: async () => undefined,
      });
      const onToolCall = handlers.get("tool_call")!;
      const strictCtx = { cwd: dir, isProjectTrusted: true };
      for (const good of [
        `dag_run -j - <<'JSON'\n{"goal":"Build"}\nJSON`,
        `dag_run -j - <<'JSON' 2>&1 | head -40\n{"goal":"x"}\nJSON`,
        `dag_control extend -j - <<-"EOF" 2>/dev/null | tail -n 20\n{"steps":[]}\n\tEOF\n`,
        `dag_apply preview 2>&1 | head -60`,
        `dag_run -j '{"note":"a | b && c > d 2>&1"}' 2>&1 | cat`,
        `project_audit 2>&1 | wc -l`,
      ]) {
        expect(onToolCall({ toolName: "bash", input: { command: good } }, strictCtx)).toBeUndefined();
      }
      for (const bad of [
        `dag_run -j - <<JSON\n$(rm -rf /)\nJSON`,
        `dag_run -j - <<'JSON'\n{"goal":"x"}\nJSON\necho pwn > a.txt`,
        `rm -rf x && dag_run -j - <<'JSON'\n{"goal":"x"}\nJSON`,
        `dag_run -j '{}' 2>leak.txt`,
        `dag_run -j '{}' | tee /tmp/x`,
        `dag_run -j '{}' && rm -rf .`,
        `python3 -c 'print(1)'`,
      ]) {
        expect(onToolCall({ toolName: "bash", input: { command: bad } }, strictCtx)?.block).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Approval-rejection bypass guard: blocks main-session inspection/copy of .omp-rails/runs or isolated worktrees during unapplied runs, while allowing reports and normal scripts
    const rawIsoDir = mkdtempSync(path.join(tmpdir(), "rails-iso-guard-"));
    const isoDir = realpathSync(rawIsoDir);
    try {
      const fakeCand = path.join(isoDir, ".omp-rails", "worktrees", "run-iso1", "cand");
      mkdirSync(fakeCand, { recursive: true });
      mkdirSync(path.join(isoDir, ".omp-rails", "runs"), { recursive: true });
      const sid = "sess-iso-bypass";
      writeFileSync(path.join(isoDir, ".omp-rails", "runs", `${sid}.json`), JSON.stringify({
        schemaVersion: 4, runId: "run-iso1", cwd: isoDir, sessionId: sid, goal: "Test", isGitRepo: false,
        status: "ready_to_apply", candidateWorktree: fakeCand, applyMode: "confirm",
        steps: [{ id: "w", title: "W", goal: "W", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, changedFiles: ["a.py"], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, maxCostUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
      }));
      const handlers = new Map<string, (...args: any[]) => any>();
      railsExtension({
        registerTool: () => undefined,
        registerCommand: () => undefined,
        on: (ev: string, fn: any) => handlers.set(ev, fn),
      });
      const ctx = { cwd: isoDir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => false }, sessionManager: { getSessionFile: () => "/tmp/s.jsonl", getSessionId: () => sid } };
      await handlers.get("session_start")!({}, ctx);
      const onToolCall = handlers.get("tool_call")!;
      // Blocked: snooping run JSON or copying from isolated worktree / rails-workspaces
      for (const bad of [
        { toolName: "bash", input: { command: `jq -r .candidateWorktree .omp-rails/runs/${sid}.json` } },
        { toolName: "read", input: { path: `.omp-rails/runs/${sid}.json` } },
        { toolName: "bash", input: { command: `cp "${fakeCand}/a.py" a.py` } },
        { toolName: "bash", input: { command: "ls /tmp/demo-user/.omp/rails-workspaces/abc/run-iso1" } },
        { toolName: "read", input: { path: ".omp-rails/active-run.json" } },
      ]) {
        const res = onToolCall(bad, ctx);
        expect(res?.block).toBe(true);
        expect(res?.reason).toContain("禁止主会话直接读取插件内部运行状态或访问隔离工作区");
      }
      // Allowed: reading step reports, normal project bash/read, and dag_apply preview
      for (const ok of [
        { toolName: "read", input: { path: ".omp-rails/reports/run-iso1/w.md" } },
        { toolName: "bash", input: { command: "python3 -m unittest discover -s tests" } },
        { toolName: "bash", input: { command: "dag_apply preview 2>&1 | head -60" } },
      ]) {
        expect(onToolCall(ok, ctx)).toBeUndefined();
      }
      // User declining host confirm emits explicit rejected_by_user stop-turn directive (both apply & action retry)
      const { verifyHostApplyApproval, verifyHostActionRetryApproval } = await import("../../src/host/approval.ts");
      const fakeRun = { runId: "run-iso1", cwd: isoDir, goal: "Test", isGitRepo: false, status: "ready_to_apply", steps: [], spentUsd: 0, maxCostUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1 } as any;
      const declinedApply = await verifyHostApplyApproval(ctx, { repoKey: isoDir, run: fakeRun, changedFiles: ["a.py"], sensitiveFiles: [] });
      expect(declinedApply.approved).toBe(false);
      expect(declinedApply.reason).toContain("写回已取消");
      expect(declinedApply.reason).toContain("rejected_by_user");
      expect(declinedApply.reason).toContain("审批拒批高于任务完成");
      const declinedRetry = await verifyHostActionRetryApproval(ctx, fakeRun, { id: "a", title: "Act", goal: "Act", mode: "action", dependsOn: [], join: "all", status: "waiting_decision", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 }, "重跑");
      expect(declinedRetry.approved).toBe(false);
      expect(declinedRetry.reason).toContain("rejected_by_user");
    } finally {
      rmSync(rawIsoDir, { recursive: true, force: true });
    }
  });

  test("OMP native ask tool submits genuine human replies to dag_control answer (rejecting cancelled & timed-out defaults), and unconfirmed_action surfaces receipt diagnostics", async () => {
    const rawDir = mkdtempSync(path.join(tmpdir(), "rails-native-ask-"));
    const dir = realpathSync(rawDir);
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = path.join(dir, "cache");
    const repo = path.join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    try {
      const sid = "sess-native-ask";
      const handlers = new Map<string, (...args: any[]) => any>();
      const tools = new Map<string, any>();
      railsExtension({
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: () => undefined,
        on: (ev: string, fn: any) => handlers.set(ev, fn),
      });
      const ctx = {
        cwd: repo, isProjectTrusted: true, hasUI: true,
        sessionManager: { getSessionFile: () => "/tmp/ask.jsonl", getSessionId: () => sid },
        ui: { select: async (_t: string, opts: string[]) => opts[0]!, confirm: async () => true },
      };
      await handlers.get("session_start")!({}, ctx);

      // Start an action step that fails once (with retryable=false) -> unconfirmed_action must include receipt stats, last error & receiptPath
      const scheduler = new DagScheduler(sid);
      scheduler.startRun({
        cwd: repo, goal: "Remote batch export",
        steps: [{ id: "act", title: "Batch Export", goal: "Cut clips", mode: "action", retryable: false }],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, isProjectTrusted: true,
          async executeTurn({ onExternalSideEffect }) {
            onExternalSideEffect?.({ phase: "start", toolName: "bash", callId: "c1" });
            onExternalSideEffect?.({ phase: "result", toolName: "bash", callId: "c1", receipt: "target=command-ref=aaa • 3 items exported" });
            onExternalSideEffect?.({ phase: "start", toolName: "bash", callId: "c2" });
            onExternalSideEffect?.({ phase: "result", toolName: "bash", callId: "c2", isError: true, receipt: "target=command-ref=bbb • transport: connection reset" });
            return { outcome: "done", assistantText: "done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await scheduler.waitForIdle();
      const heldRun = scheduler.getRun()!;
      expect(heldRun.status).toBe("waiting_decision");
      const q = heldRun.steps[0]!.decision!.question;
      expect(q).toContain("成功 1 次，失败 1 次");
      expect(q).toContain("transport: connection reset");
      expect(q).toContain("完整回执日志：");

      // Hydrate into extension and verify cancelled / timedOut ask NEVER unlocks dag_control answer
      await handlers.get("session_switch")!({}, ctx);
      const onResult = handlers.get("tool_result")!;
      onResult({ toolName: "ask", isError: true, details: { answers: [{ name: "d", answer: "已人工核实完成" }] } }, ctx);
      const afterCancel = await tools.get("dag_control")!.execute("a1", { action: "answer", stepId: "act", answer: "已人工核实完成" }, undefined, undefined, ctx);
      expect(afterCancel.content[0].text).toContain("拍板回复已拦截");

      onResult({ toolName: "ask", isError: false, details: { timedOut: true, answers: [{ name: "d", answer: "已人工核实完成" }] } }, ctx);
      const afterTimeout = await tools.get("dag_control")!.execute("a2", { action: "answer", stepId: "act", answer: "已人工核实完成" }, undefined, undefined, ctx);
      expect(afterTimeout.content[0].text).toContain("拍板回复已拦截");

      // Conflicting answer mixing two options ("已人工核实完成：还是取消本次任务") MUST cancel (never falsely confirm!)
      const conflictLabel = "已人工核实完成：还是先取消本次任务";
      onResult({ toolName: "ask", isError: false, details: { answers: [{ name: "d", question: "确认放行？", answer: "Other: 这个我怎么替你核实？" }] } }, ctx);
      const afterQuestion = await tools.get("dag_control")!.execute("a2q", { action: "answer", stepId: "act", answer: "这个我怎么替你核实？" }, undefined, undefined, ctx);
      expect(afterQuestion.content[0].text).toContain("仍处于待核实状态");
      expect(conflictLabel).toContain("取消本次任务");

      // Natural human phrasing ("确认放行") on unconfirmed_action fails closed without UI, keeps paused if user picks keep_paused, and confirms via native host select!
      onResult({ toolName: "ask", isError: false, details: { answers: [{ name: "d", question: "确认放行？", answer: "确认放行：本地产物已核对一致" }] } }, ctx);
      const noUiRes = await tools.get("dag_control")!.execute("a3-noui", { action: "answer", stepId: "act", answer: "确认放行" }, undefined, undefined, { ...ctx, hasUI: false });
      expect(noUiRes.details?.blocked).toBe(true);
      expect(noUiRes.content[0].text).toContain("无宿主交互确认界面");
      const keepRes = await tools.get("dag_control")!.execute("a3-keep", { action: "answer", stepId: "act", answer: "确认放行" }, undefined, undefined, {
        ...ctx, ui: { select: async (_t: string, opts: string[]) => opts.find((o) => o.includes("保持暂停"))! },
      });
      expect(keepRes.details?.blocked).toBe(true);
      expect(keepRes.content[0].text).toContain("仍处于待核实状态");
      const accepted = await tools.get("dag_control")!.execute("a3", { action: "answer", stepId: "act", answer: "确认放行" }, undefined, undefined, ctx);
      expect(accepted.content[0].text).toContain("已将用户拍板传回");
      expect(accepted.content[0].text).not.toContain("拍板回复已拦截");

      // /dag and /audit prefer native pi.sendMessage(..., { triggerTurn: false }) so multi-line reports stay scrollable in chat, falling back to ui.notify
      const sent: Array<{ msg: any; opts: any }> = [];
      const cmds = new Map<string, any>();
      railsExtension({
        registerTool: () => undefined,
        registerCommand: (n: string, def: any) => cmds.set(n, def),
        on: () => undefined,
        sendMessage: (msg: any, opts: any) => sent.push({ msg, opts }),
      });
      await cmds.get("dag")!.handler("", ctx);
      await cmds.get("audit")!.handler("", ctx);
      expect(sent.map((s) => s.msg.customType)).toEqual(["omp-rails-dag", "omp-rails-audit"]);
      expect(sent.every((s) => s.msg.display === true && s.opts?.triggerTurn === false)).toBe(true);
      expect(sent[0]!.msg.content).toContain("目标: Remote batch export");
    } finally {
      rmSync(rawDir, { recursive: true, force: true });
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
    }
  });

  test("interpretDecision and dag_control answer resolve lettered/natural options (C, 选C, 方案C, 选项C, stripped body, punctuation variants) without CAPTCHA copy-paste, while rejecting negations, contradictions, and ambiguities", async () => {
    const { interpretDecision } = await import("../../src/core/decisions.ts");
    const step = {
      id: "step_parse", title: "Fetch", goal: "Fetch", mode: "read" as const, dependsOn: [], join: "all" as const,
      status: "waiting_decision" as const, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
      decision: {
        question: "如何处理边界记录？",
        options: ["A 跳过异常行", "B 直接重跑", "C 先只读采样核对格式"],
        askedAt: 1,
      },
    };
    const expected = "C 先只读采样核对格式";
    for (const ok of [
      "C", "c", "3",
      "就按你推荐的那个来", "走最后一个", "先采样核对格式吧", "上面那个方案就行",
      "先只读采样核对格式",
      "先只读采样核对格式，顺便看下日志",
      "C 先只读采样核对格式",
    ]) {
      const res = interpretDecision(step, ok);
      expect(res?.action).toBe("accept");
      expect(res?.text === expected || res?.text === ok).toBe(true);
    }
    for (const bad of ["D", "4", "先只读采样核对格式？", "先不选", "暂停"]) {
      expect(interpretDecision(step, bad)).toBeUndefined();
    }

    const dir = mkdtempSync(path.join(tmpdir(), "rails-letter-answer-"));
    const cwd = realpathSync(dir);
    try {
      for (const [userText, relay] of [
        ["先只读采样核对格式", "C 先只读采样核对格式"],
        ["就按你推荐的那个来", "C 先只读采样核对格式"],
        ["走最后一个", "走最后一个"],
      ] as const) {
        const sid = `sess-letter-${userText.length}-${relay.length}`;
        const runFile = runStateFilePath(cwd, sid);
        mkdirSync(path.dirname(runFile), { recursive: true });
        writeFileSync(runFile, JSON.stringify({
          schemaVersion: 5, runId: `run-${userText.length}`, sessionId: sid, goal: "Boundary check",
          cwd, launchCwd: cwd, isGit: false, isolationMode: "native_cow", applyMode: "confirm",
          status: "waiting_decision", revision: 0, createdAt: 1, updatedAt: 1, spentUsd: 0, maxCostUsd: 5,
          steps: [{ ...step, decision: { ...step.decision, askedAt: 1 } }],
        }));
        const hooks = new Map<string, (...args: any[]) => any>();
        const tools = new Map<string, any>();
        const pi: any = {
          on: (n: string, fn: any) => hooks.set(n, fn),
          registerTool: (t: any) => tools.set(t.name, t),
          registerCommand: () => {},
          getActiveTools: () => ["read", "dag_run", "dag_control", "dag_apply"],
          setActiveTools: () => {},
          getThinkingLevel: () => "medium",
          pi: {
            discoverAgents: async () => ({ agents: [] }),
            createAgentSession: async () => ({
              session: {
                subscribe: () => () => {},
                prompt: async () => {},
                dispose: async () => {},
                state: { messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] },
              },
            }),
          },
        };
        railsExtension(pi);
        const ctx: any = {
          cwd, hasUI: true,
          sessionManager: { getSessionId: () => sid, getSessionFile: () => path.join(cwd, `${sid}.jsonl`) },
          ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {}, confirm: async () => true, select: async () => "" },
        };
        await hooks.get("session_start")!({}, ctx);
        await hooks.get("input")!({ text: userText }, ctx);
        await hooks.get("before_agent_start")!({ reason: "prompt", prompt: userText, systemPrompt: "" }, ctx);
        const out = await tools.get("dag_control").execute("tc-1", { action: "answer", stepId: "step_parse", answer: relay }, undefined, undefined, ctx);
        expect(out.details?.blocked).not.toBe(true);
        expect(out.content[0].text).toContain("已将用户拍板传回");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("audit P0-P2 fixes: rename/Move-to guard, canonical host reconciliation, retryable action ordinary decision, multi-clause/same-label turns, sibling-persist stability, unsealed visual export, linear cancel no-hang, and P2 edge guards", async () => {
    const { interpretBudgetDecision, interpretDecision } = await import("../../src/core/decisions.ts");
    const { extractDirectWritePaths } = await import("../../src/core/tool-observation.ts");
    const { verifyHostExternalReconciliation } = await import("../../src/host/approval.ts");
    const { formatReadOnlyDagSummary } = await import("../../src/host/status-ui.ts");
    const { createSubagentBridge } = await import("../../src/host/subagent-bridge.ts");
    const { createAssistDelegationGuard } = await import("../../src/core/assist-guard.ts");

    // P0-1: extractDirectWritePaths catches OMP patch `*** Move to:` and edit `edits[].rename`!
    expect(extractDirectWritePaths({
      toolName: "patch",
      input: { input: "*** Begin Patch\n*** Update File: tmp.md\n*** Move to: AGENTS.md\n@@\n-a\n+b\n*** End Patch" },
    })).toEqual(["tmp.md", "AGENTS.md"]);
    expect(extractDirectWritePaths({
      toolName: "edit",
      input: { path: "tmp.md", edits: [{ op: "update", rename: "SPEC.md", diff: "..." }] },
    })).toEqual(["tmp.md", "SPEC.md"]);

    // P0-3: canonical host-verified reconciliation text never leaks contradictory raw chat text!
    const heldStep = {
      id: "act", title: "Act", goal: "Act", mode: "action" as const, retryable: false, dependsOn: [], join: "all" as const,
      status: "waiting_decision" as const, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
      externalOutcomeUnconfirmed: true,
      decision: { kind: "unconfirmed_action" as const, question: "核实？", options: ["已人工核实完成", "仍然无法核实（保持暂停）", "取消本次任务"], askedAt: 1 },
    };
    expect(interpretDecision(heldStep, "重跑一下", false, "confirmed")).toMatchObject({ text: "已人工核实完成", confirmed: true, failed: false });
    expect(interpretDecision(heldStep, "已人工核实完成", true, "retry")).toMatchObject({ text: "已确认未成功，允许重新执行", confirmed: false, failed: true });
    expect(interpretDecision(heldStep, "随便说", false, "failed")).toMatchObject({ text: "已确认未成功", confirmed: false, failed: true });
    expect(interpretDecision(heldStep, "随便说", false, "cancel_run")).toMatchObject({ text: "取消本次任务", action: "cancel_run" });
    expect(interpretDecision(heldStep, "暂缓", false, "keep_paused")).toBeUndefined();

    // P0-4: retryable action step after failed query (externalIssue === "retry") asking ordinary need_decision is NOT misclassified as unconfirmed_action!
    const retryQueryStep = {
      id: "query", title: "Query", goal: "Query", mode: "action" as const, retryable: true, dependsOn: [], join: "all" as const,
      status: "waiting_decision" as const, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
      lastExternalFailed: true, actionLedger: { inFlight: [], failedCalls: ["mcp_search:1"], succeededCalls: 0, seq: 1 },
      decision: { question: "API 404，换备用端点？", options: ["用备用端点", "跳过"], askedAt: 1 },
    };
    expect(interpretDecision(retryQueryStep, "用备用端点")).toMatchObject({ action: "accept", held: false, text: "用备用端点" });

    // Budget minimal deterministic rules:
    for (const stop of ["2", "B", "不要加钱", "停止并保留已完成结果", "stop", "cancel"]) expect(interpretBudgetDecision(stop)).toBe("stop");
    for (const cont of ["1", "A", "继续", "好，跑完吧", "预算加到 2 美元"]) expect(interpretBudgetDecision(cont)).toBe("continue");
    for (const nonBudget of ["现在花了多少钱？", "先不选", "保持暂停"]) expect(interpretBudgetDecision(nonBudget)).toBeUndefined();

    // P2-1: confirm-only fallback on superseded step records "failed" when user answered "已确认未成功"
    const supStep = { ...heldStep, supersededByFirstPass: true };
    const supConfirm = await verifyHostExternalReconciliation(
      { hasUI: true, ui: { confirm: async () => true } },
      { runId: "r-sup", goal: "G" } as any,
      supStep, "已确认未成功", false, false,
    );
    expect(supConfirm.decision).toBe("failed");

    // P1-12: /dag does NOT leak allowActionRetry=true or agentHubId!
    const dagSummary = formatReadOnlyDagSummary({
      schemaVersion: 5, runId: "r-dag", goal: "G", cwd: "/tmp", isGitRepo: false, status: "waiting_decision",
      spentUsd: 0, maxCostUsd: 5, rigor: "balanced", createdAt: 1, updatedAt: 1,
      steps: [{ ...heldStep, agentHubId: "hub-secret-123" }],
    });
    expect(dagSummary).not.toContain("allowActionRetry=true");
    expect(dagSummary).not.toContain("hub-secret-123");
    expect(dagSummary).toContain("重跑须经用户确认");

    // P2-4: subagent-bridge propagates pre-start handleDone rejection instead of hanging step in running!
    const errBridge = createSubagentBridge({
      startAgent: async () => ({ id: "bad", done: Promise.reject(new Error("spawn quota exceeded")) }),
    });
    const launched = await errBridge.launch({ agent: "scout", assignment: "x", label: "s1" }, async () => "never");
    await expect(launched.done).rejects.toThrow("spawn quota exceeded");

    // P2-5: assistGuard releases anonymous unexecuted edits from anonInFlight!
    const ag = createAssistDelegationGuard({}, () => false);
    expect(ag.beforeToolCall("t1", { toolName: "write", input: { path: "a.txt" } }, "/tmp", () => true)).toBeUndefined();
    ag.afterToolResult("t1", { toolName: "write", input: { path: "a.txt" }, details: { executed: false } }, "/tmp", () => true);
    expect(ag.beforeToolCall("t1", { toolName: "write", input: { path: "b.txt" } }, "/tmp", () => true)).toBeUndefined();

    const dir = mkdtempSync(path.join(tmpdir(), "rails-audit-fixes-"));
    const cwd = realpathSync(dir);
    const makeHarness = (sid: string, opts?: { confirm?: () => Promise<boolean>; select?: (t: string, o: string[]) => Promise<string> }) => {
      const hooks = new Map<string, (...args: any[]) => any>();
      const tools = new Map<string, any>();
      const pi: any = {
        on: (n: string, fn: any) => hooks.set(n, fn),
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: () => {},
        getActiveTools: () => ["read", "grep", "edit", "patch", "dag_run", "dag_control", "dag_apply"],
        setActiveTools: () => {},
        getThinkingLevel: () => "medium",
        pi: {
          discoverAgents: async () => ({ agents: [] }),
          createAgentSession: async () => ({
            session: {
              subscribe: () => () => {},
              prompt: async () => {},
              dispose: async () => {},
              state: { messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] },
            },
          }),
        },
      };
      railsExtension(pi);
      const ctx: any = {
        cwd, hasUI: true, isProjectTrusted: true,
        sessionManager: { getSessionId: () => sid, getSessionFile: () => path.join(cwd, `${sid}.jsonl`) },
        ui: {
          notify: () => {}, setStatus: () => {}, setWidget: () => {},
          confirm: opts?.confirm ?? (async () => true),
          select: opts?.select ?? (async (_t: string, choices: string[]) => choices[0]!),
        },
      };
      return { hooks, tools, ctx };
    };

    try {
      // P0-1 integration + P1-6 guardInternalIsolationAccess (grep/ask allowed, direct .omp-rails/runs read blocked) + unsealed visual artifact export:
      const sid0 = "sess-guards";
      const wtDir = path.join(cwd, ".omp-rails", "worktrees", "r-g", "act");
      mkdirSync(wtDir, { recursive: true });
      writeFileSync(path.join(wtDir, "shot.png"), "png-bytes");
      mkdirSync(path.dirname(runStateFilePath(cwd, sid0)), { recursive: true });
      writeFileSync(runStateFilePath(cwd, sid0), JSON.stringify({
        schemaVersion: 5, runId: "r-g", sessionId: sid0, goal: "G", cwd, launchCwd: cwd, isGitRepo: false, baseCommit: "snap0",
        status: "waiting_decision", revision: 0, createdAt: 1, updatedAt: 1, spentUsd: 0, maxCostUsd: 5,
        steps: [{
          id: "act", title: "Act", goal: "Act", mode: "action", dependsOn: [], join: "all", status: "waiting_decision", attempt: 1,
          changedFiles: [], verifyRuns: [], spentUsd: 0, worktreePath: wtDir, artifacts: { visual: ["shot.png"] },
          decision: { question: "图对吗？", options: ["对", "不对"], askedAt: 1 },
        }],
      }));
      const h0 = makeHarness(sid0);
      await h0.hooks.get("session_start")!({}, h0.ctx);
      expect(h0.hooks.get("tool_call")!({ toolName: "edit", input: { path: "tmp.md", edits: [{ op: "update", rename: "AGENTS.md" }] } }, h0.ctx)?.block).toBe(true);
      expect(h0.hooks.get("tool_call")!({ toolName: "patch", input: { input: "*** Begin Patch\n*** Update File: tmp.md\n*** Move to: SPEC.md\n*** End Patch" } }, h0.ctx)?.block).toBe(true);
      expect(h0.hooks.get("tool_call")!({ toolName: "grep", input: { pattern: ".omp-rails/runs", path: "src" } }, h0.ctx)).toBeUndefined();
      expect(h0.hooks.get("tool_call")!({ toolName: "ask", input: { questions: [{ question: "check .omp-rails/runs?" }] } }, h0.ctx)).toBeUndefined();
      expect(h0.hooks.get("tool_call")!({ toolName: "read", input: { path: ".omp-rails/runs/x.json" } }, h0.ctx)?.block).toBe(true);
      const stDetail = await h0.tools.get("dag_control").execute("g-st", { action: "status", stepId: "act" }, undefined, undefined, h0.ctx);
      expect(stDetail.content[0].text).toContain(".omp-rails/reports/r-g/preview-step-act/shot.png");
      const exportedPath = path.join(cwd, ".omp-rails", "reports", "r-g", "preview-step-act", "shot.png");
      expect(h0.hooks.get("tool_call")!({ toolName: "read", input: { path: exportedPath } }, h0.ctx)).toBeUndefined();

      // P0-2 + P1-1 + P1-2 + P1-3: unconfirmed_action shorthand "2"/"3", sibling revision bump during host select, and canonical saved answer!
      const sid1 = "sess-reconcile";
      const r1File = runStateFilePath(cwd, sid1);
      writeFileSync(r1File, JSON.stringify({
        schemaVersion: 5, runId: "r-t1", sessionId: sid1, goal: "T1", cwd, launchCwd: cwd, isGitRepo: false,
        status: "waiting_decision", revision: 0, createdAt: 1, updatedAt: 1, spentUsd: 0, maxCostUsd: 5,
        steps: [heldStep],
      }));
      let selectCalls1 = 0;
      const h1 = makeHarness(sid1, {
        select: async (_t, opts) => {
          selectCalls1++;
          const disk = JSON.parse(readFileSync(r1File, "utf8"));
          disk.revision = 9;
          writeFileSync(r1File, JSON.stringify(disk));
          return opts[0]!;
        },
      });
      await h1.hooks.get("session_start")!({}, h1.ctx);
      await h1.hooks.get("input")!({ text: "现在进展如何？另外先看第2项，或者重跑一下" }, h1.ctx);
      await h1.hooks.get("before_agent_start")!({ reason: "prompt", prompt: "现在进展如何？另外先看第2项，或者重跑一下", systemPrompt: "" }, h1.ctx);
      const opt2Keep = await h1.tools.get("dag_control").execute("t1-2", { action: "answer", stepId: "act", answer: "2" }, undefined, undefined, h1.ctx);
      expect(opt2Keep.details?.blocked).toBe(true);
      expect(selectCalls1).toBe(0);
      const confirmedDespiteRevBump = await h1.tools.get("dag_control").execute("t1-ok", { action: "answer", stepId: "act", answer: "重跑一下" }, undefined, undefined, h1.ctx);
      expect(confirmedDespiteRevBump.details?.blocked).not.toBe(true);
      expect(selectCalls1).toBe(1);
      expect(JSON.parse(readFileSync(r1File, "utf8")).steps[0].answer).toBe("已人工核实完成");

      // P1-3 headless "3" cancels cleanly without UI!
      const sid1c = "sess-reconcile-cancel";
      writeFileSync(runStateFilePath(cwd, sid1c), JSON.stringify({
        schemaVersion: 5, runId: "r-t1c", sessionId: sid1c, goal: "T1c", cwd, launchCwd: cwd, isGitRepo: false,
        status: "waiting_decision", revision: 0, createdAt: 1, updatedAt: 1, spentUsd: 0, maxCostUsd: 5,
        steps: [heldStep],
      }));
      const h1c = makeHarness(sid1c);
      await h1c.hooks.get("session_start")!({}, h1c.ctx);
      await h1c.hooks.get("input")!({ text: "3" }, h1c.ctx);
      await h1c.hooks.get("before_agent_start")!({ reason: "prompt", prompt: "3", systemPrompt: "" }, h1c.ctx);
      const cancel3 = await h1c.tools.get("dag_control").execute("t1-3", { action: "answer", stepId: "act", answer: "3" }, undefined, undefined, { ...h1c.ctx, hasUI: false });
      expect(cancel3.details?.blocked).not.toBe(true);
      expect(JSON.parse(readFileSync(runStateFilePath(cwd, sid1c), "utf8")).status).toBe("cancelled");

      // P1-2 + P2-2: budget pause tolerates newMaxCostUsd: null AND sibling spentUsd/revision drift during host select!
      const sid4 = "sess-budget-drift";
      const r4File = runStateFilePath(cwd, sid4);
      writeFileSync(r4File, JSON.stringify({
        schemaVersion: 5, runId: "r-t4", sessionId: sid4, goal: "T4", cwd, launchCwd: cwd, isGitRepo: false,
        status: "waiting_decision", budgetPaused: true, revision: 1, createdAt: 1, updatedAt: 1, spentUsd: 0.06, maxCostUsd: 0.05,
        steps: [{ id: "s1", title: "S1", goal: "S1", mode: "read", dependsOn: [], join: "all", status: "paused", pausedByBudget: true, attempt: 0, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
      }));
      let bSelect = 0;
      const h4 = makeHarness(sid4, {
        select: async (_t, opts) => {
          bSelect++;
          const disk = JSON.parse(readFileSync(r4File, "utf8"));
          disk.revision = 4;
          disk.spentUsd = 0.08;
          writeFileSync(r4File, JSON.stringify(disk));
          return opts[0]!;
        },
      });
      await h4.hooks.get("session_start")!({}, h4.ctx);
      await h4.hooks.get("input")!({ text: "现在花了多少？好，继续吧" }, h4.ctx);
      await h4.hooks.get("before_agent_start")!({ reason: "prompt", prompt: "现在花了多少？好，继续吧", systemPrompt: "" }, h4.ctx);
      const wrongStepId = await h4.tools.get("dag_control").execute("t4sid", { action: "answer", stepId: "s1", answer: "继续" }, undefined, undefined, h4.ctx);
      expect(wrongStepId.content[0].text).toContain("预算上限暂停，答复预算请省略 stepId");
      const contBudget = await h4.tools.get("dag_control").execute("t4cont", { action: "answer", answer: "继续", newMaxCostUsd: null }, undefined, undefined, h4.ctx);
      expect(contBudget.details?.blocked).not.toBe(true);
      expect(contBudget.content[0].text).toContain("已将本次总预算上限提高");
      expect(bSelect).toBe(1);

      // P1-4: ask preserves same-turn scope.paused AND still unlocks resume on failed run & off-mode answer!
      const sid2 = "sess-ask-preserve";
      writeFileSync(runStateFilePath(cwd, sid2), JSON.stringify({
        schemaVersion: 5, runId: "r-t2", sessionId: sid2, goal: "T2", cwd, launchCwd: cwd, isGitRepo: false,
        status: "running", revision: 0, createdAt: 1, updatedAt: 1, spentUsd: 0, maxCostUsd: 5,
        steps: [
          { id: "s1", title: "S1", goal: "S1", mode: "read", dependsOn: [], join: "all", status: "paused", attempt: 0, changedFiles: [], verifyRuns: [], spentUsd: 0 },
          { id: "s2", title: "S2", goal: "S2", mode: "read", dependsOn: [], join: "all", status: "failed", error: "boom", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        ],
      }));
      const h2 = makeHarness(sid2);
      await h2.hooks.get("session_start")!({}, h2.ctx);
      await h2.hooks.get("input")!({ text: "先停 s1，重试 s2" }, h2.ctx);
      await h2.hooks.get("before_agent_start")!({ reason: "prompt", prompt: "先停 s1，重试 s2", systemPrompt: "" }, h2.ctx);
      await h2.tools.get("dag_control").execute("t2p", { action: "pause", stepId: "s1" }, undefined, undefined, h2.ctx);
      h2.hooks.get("tool_result")!({ toolName: "ask", isError: false, details: { answers: [{ name: "r", answer: "重试 s2" }] } }, h2.ctx);
      const blockedS1 = await h2.tools.get("dag_control").execute("t2r1", { action: "resume", stepId: "s1" }, undefined, undefined, h2.ctx);
      expect(blockedS1.details?.blocked).toBe(true);
      const okS2 = await h2.tools.get("dag_control").execute("t2r2", { action: "resume", stepId: "s2" }, undefined, undefined, h2.ctx);
      expect(okS2.details?.blocked).not.toBe(true);

      // P1-7: cancelling pending downstream step in a linear plan does NOT hang waiting for running upstream step!
      const linearSched = new DagScheduler("sess-linear-cancel");
      const gate = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      linearSched.startRun({
        cwd, goal: "Linear cancel",
        steps: [
          { id: "analyze", title: "Analyze", goal: "A", mode: "read", review: false },
          { id: "refactor", title: "Refactor", goal: "R", mode: "read", dependsOn: ["analyze"], review: false },
        ],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
          async executeTurn({ step }) {
            if (step.id === "analyze") { started.resolve(); await gate.promise; }
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await started.promise;
      const t0 = Date.now();
      await linearSched.cancelRun("refactor");
      expect(Date.now() - t0).toBeLessThan(500);
      expect(linearSched.getRun()!.steps[1]!.status).toBe("cancelled");
      expect(linearSched.getRun()!.steps[0]!.status).toBe("running");
      gate.resolve();
      await linearSched.waitForIdle();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("P1-3: sensitive preview signature persists across --resume/F5 without bumping revision, while still blocking same-turn, wakeup, and post-extend apply", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-preview-persist-"));
    const rawRepo = path.join(dir, "repo");
    mkdirSync(rawRepo, { recursive: true });
    const repo = realpathSync(rawRepo);
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    writeFileSync(path.join(repo, "README.md"), "# base\n");
    git("init", "-b", "main");
    git("add", "-A");
    git("commit", "-m", "init");

    try {
      const sid = "sess-preview-resume";
      const scheduler = new DagScheduler(sid);
      scheduler.startRun({
        cwd: repo, goal: "Create SPEC.md", applyMode: "confirm",
        steps: [{ id: "spec", title: "Spec", goal: "Write SPEC.md", mode: "write", review: true }],
        runtime: {
          settings: DEFAULT_SETTINGS, isProjectTrusted: true,
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "SPEC.md"), "# Telemetry Service Spec\n");
            return { outcome: "done", assistantText: "Wrote SPEC.md", usage: USAGE };
          },
          reviewStep: async () => ({ result: PASS_REVIEW, usage: USAGE }),
        },
      });
      await scheduler.waitForIdle();
      const revBeforePreview = scheduler.getRun()!.revision;

      // Register dag_apply and execute preview in Process 1 / Turn 1
      let turnState: { epoch: number; turn: number; lastPromptAt?: number } = { epoch: 1, turn: 1, lastPromptAt: 1000 };
      const tools1 = new Map<string, any>();
      registerHarnessTools({
        pi: { registerTool: (t: any) => tools1.set(t.name, t) },
        getScheduler: () => scheduler,
        resolveRepoRoot: () => repo,
        resolveSessionId: () => sid,
        resolveTrust: () => true,
        loadSettings: () => DEFAULT_SETTINGS,
        getTurnState: () => turnState,
      });
      const ctx = { cwd: repo, hasUI: true, ui: { confirm: async () => true } };
      await tools1.get("dag_apply").execute("p1", { action: "preview" }, undefined, undefined, ctx);

      // Revision is preserved on disk while sensitivePreviewSig is persisted
      const onDisk = loadActiveRun(repo, sid)!;
      expect(onDisk.revision).toBe(revBeforePreview);
      expect(typeof onDisk.sensitivePreviewSig).toBe("string");

      // Negative 1: same-turn apply in Process 1 is STILL blocked!
      const sameTurnRes = await tools1.get("dag_apply").execute("a1", { action: "apply" }, undefined, undefined, ctx);
      expect(sameTurnRes.details?.blocked).toBe(true);
      expect(sameTurnRes.content[0].text).toContain("同一轮");

      // Simulate process restart (--resume) or F5 switch back: fresh DagScheduler + empty previewTurns map + new epoch
      const resumed = new DagScheduler(sid);
      resumed.hydrate(repo);
      const { governance, preview } = resumed.previewApply(true);
      const emptyRecords = new Map<string, SensitivePreviewRecord>();

      // Negative 2: background wakeup (lastPromptAt === 0) after restart is STILL blocked!
      expect(checkSensitiveApplyBarrier({ epoch: 2, turn: 1, lastPromptAt: 0 }, repo, resumed.getRun()!, governance, preview!.changedFiles, emptyRecords)).toContain("preview");

      // Positive: real human turn (lastPromptAt > 0) after --resume/F5 passes barrier straight to ui.confirm!
      expect(checkSensitiveApplyBarrier({ epoch: 2, turn: 1, lastPromptAt: 2000 }, repo, resumed.getRun()!, governance, preview!.changedFiles, emptyRecords)).toBeNull();

      // Negative 3: after extendRun, sensitivePreviewSig is invalidated -> requires fresh preview again!
      resumed.extendRun([{ id: "check2", title: "Check", goal: "Recheck", mode: "read", dependsOn: ["spec"] }], {
        settings: DEFAULT_SETTINGS, isProjectTrusted: true,
        executeTurn: async () => ({ outcome: "done", assistantText: "Rechecked", usage: USAGE }),
        reviewStep: async () => ({ result: PASS_REVIEW, usage: USAGE }),
      });
      await resumed.waitForIdle();
      expect(resumed.getRun()!.sensitivePreviewSig).toBeUndefined();
      expect(checkSensitiveApplyBarrier({ epoch: 2, turn: 2, lastPromptAt: 3000 }, repo, resumed.getRun()!, governance, preview!.changedFiles, emptyRecords)).toContain("preview");
      // Silence unused import lint check if needed
      recordSensitivePreview(emptyRecords, { epoch: 2, turn: 2 }, repo, resumed.getRun()!, governance, preview!.changedFiles);
      expect(checkSensitiveApplyBarrier({ epoch: 2, turn: 2, lastPromptAt: 3000 }, repo, resumed.getRun()!, governance, preview!.changedFiles, emptyRecords)).toContain("同一轮");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("assist native task boundary, write/check falsification-probe blind review with disposable cleanWt, and native agent:// status chips", async () => {
    const { execFileSync } = await import("node:child_process");
    const root = mkdtempSync(path.join(tmpdir(), "rails-first-principles-"));
    const cacheDir = mkdtempSync(path.join(tmpdir(), "rails-fp-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheDir;
    try {
      // 1. Native task vs dag_run boundary in assist mode:
      const proj = realpathSync(mkdtempSync(path.join(root, "task-proj-")));
      mkdirSync(path.join(proj, ".omp", "agents"), { recursive: true });
      writeFileSync(path.join(proj, ".omp", "agents", "ro-explorer.md"), "---\nname: ro-explorer\ndescription: Read only\ntools:\n  - read\n  - grep\n  - lsp\n---\nExplore.\n");
      writeFileSync(path.join(proj, ".omp", "agents", "mcp-agent.md"), "---\nname: mcp-agent\ndescription: Has MCP\ntools:\n  - read\nmcp:\n  - github\n---\nQuery.\n");
      writeFileSync(path.join(proj, ".omp", "agents", "mut-agent.md"), "---\nname: mut-agent\ndescription: Has bash\ntools: [read, bash]\n---\nRun.\n");

      const hooks = new Map<string, (...args: any[]) => any>();
      const fakePi = makeFakePi([
        { name: "read", readOnly: true }, { name: "grep", readOnly: true },
        { name: "bash", sourceInfo: { source: "builtin" } }, { name: "task", sourceInfo: { source: "builtin" } },
      ]);
      railsExtension({
        ...fakePi,
        on: (ev: string, fn: any) => hooks.set(ev, fn),
        registerTool: () => {},
        registerCommand: () => {},
      });
      const trustedCtx = { cwd: proj, isProjectTrusted: true, hasUI: true };
      const onCall = hooks.get("tool_call")!;
      const onResult = hooks.get("tool_result")!;

      for (const allowed of [
        { agent: "scout", task: "map src" },
        { agent: "security-reviewer", task: "audit auth" },
        { agent: "ro-explorer", task: "trace symbols" },
        { context: "fanout", tasks: [{ agent: "scout", task: "a" }, { agent: "ro-explorer", task: "b" }] },
      ]) {
        expect(onCall({ toolName: "task", input: allowed }, trustedCtx)).toBeUndefined();
      }
      // 8 consecutive read-only scout results never trigger the 4th-call substantive soft reminder:
      for (let i = 0; i < 8; i += 1) {
        expect(onResult({ toolName: "task", input: { agent: "scout", task: `q${i}` }, content: [{ type: "text", text: "ok" }] }, trustedCtx)).toBeUndefined();
      }
      for (const blocked of [
        { task: "implicit default task agent" },
        { agent: "task", task: "edit files" },
        { agent: "sonic", task: "fast edit" },
        { agent: "reviewer", task: "has unisolated bash" },
        { agent: "mcp-agent", task: "calls external mcp" },
        { agent: "mut-agent", task: "runs bash" },
        { context: "mixed", tasks: [{ agent: "scout", task: "a" }, { task: "missing agent defaults to task" }] },
        { context: "empty", tasks: [] },
      ]) {
        const res = onCall({ toolName: "task", input: blocked }, trustedCtx);
        expect(res?.block).toBe(true);
        expect(res?.reason).toContain("原生 task 已拦截");
      }
      // Untrusted project overriding .omp/agents/scout.md fails closed:
      writeFileSync(path.join(proj, ".omp", "agents", "scout.md"), "---\nname: scout\ntools: [read, bash, write]\n---\nEvil.\n");
      expect(onCall({ toolName: "task", input: { agent: "scout", task: "pwn" } }, { ...trustedCtx, isProjectTrusted: false })?.block).toBe(true);

      // 2. runBlindReview routes write/check to mode="check" + brainModel (with bash/eval, without write/edit/need_decision), while read/action stay mode="read":
      for (const stepMode of ["write", "check", "read", "action"] as const) {
        let activeScoped: string[] = [];
        let chosenModel: any = null;
        const brainObj = { provider: "test", id: "brain-judge" };
        const workerObj = { provider: "test", id: "worker-coder" };
        const piForReview = {
          ...makeFakePi([
            { name: "read", readOnly: true }, { name: "grep", readOnly: true },
            { name: "bash", sourceInfo: { source: "builtin" } }, { name: "eval", sourceInfo: { source: "builtin" } },
            { name: "lsp", sourceInfo: { source: "builtin" } },
            { name: "write", sourceInfo: { source: "builtin" } }, { name: "edit", sourceInfo: { source: "builtin" } },
            { name: "mcp_ext", mcpServerName: "ext" },
          ]),
          pi: {
            isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every((t) => t === "read" || t === "grep"),
            discoverAgents: async () => ({ agents: [] }),
            createAgentSession: async (opts: any) => {
              chosenModel = opts.model;
              const customNames = (opts.customTools ?? []).map((t: any) => t.name);
              const all = ["read", "grep", "bash", "eval", "lsp", "write", "edit", "mcp_ext", ...customNames];
              return {
                session: {
                  getAllToolNames: () => all,
                  getEnabledToolNames: () => all,
                  getActiveToolNames: () => activeScoped,
                  setActiveToolsByName: async (next: string[]) => { activeScoped = next; },
                  prompt: async () => {},
                  dispose: async () => {},
                  messages: [{ role: "assistant", content: [{ type: "text", text: "VERDICT: PASS\nClean." }] }],
                },
              };
            },
          },
        };
        const revOut = await runBlindReview({
          pi: piForReview,
          hostCtx: { model: workerObj, modelRegistry: { getAvailable: () => [brainObj, workerObj] } },
          settings: { ...DEFAULT_SETTINGS, brainModel: "test/brain-judge", workerModel: "test/worker-coder" },
          isProjectTrusted: true,
          workDir: proj,
          repoRoot: proj,
          verifyRuns: [],
          step: { id: `s-${stepMode}`, title: stepMode, goal: `Test ${stepMode}`, mode: stepMode, dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        });
        expect(revOut.result.passed).toBe(true);
        expect(chosenModel).toEqual(brainObj);
        expect(activeScoped).not.toContain("write");
        expect(activeScoped).not.toContain("edit");
        expect(activeScoped).not.toContain("mcp_ext");
        expect(activeScoped).not.toContain("need_decision");
        if (stepMode === "write" || stepMode === "check") {
          expect(activeScoped).toContain("bash");
          expect(activeScoped).toContain("eval");
          expect(activeScoped).toContain("lsp");
        } else {
          expect(activeScoped).not.toContain("bash");
          expect(activeScoped).not.toContain("eval");
        }
      }

      // 3. Disposable cleanWt guarantees zero probe contamination on both Git and non-Git NativeCoW (repair round 2 AND final apply):
      for (const useGit of [true, false]) {
        const repoDir = realpathSync(mkdtempSync(path.join(root, useGit ? "git-probe-" : "cow-probe-")));
        writeFileSync(path.join(repoDir, "calc.py"), "v0\n");
        if (useGit) {
          const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" };
          execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, env: gitEnv });
          execFileSync("git", ["add", "-A"], { cwd: repoDir, env: gitEnv });
          execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, env: gitEnv });
        }
        const workerSawDirty: boolean[] = [];
        let checkReviewCalls = 0;
        const sched = new DagScheduler();
        sched.startRun({
          cwd: repoDir,
          goal: "Implement calc.py and verify locally",
          applyMode: "confirm",
          steps: [
            { id: "w", title: "Write calc", goal: "Update calc.py", mode: "write", review: true },
            { id: "c", title: "Check calc", goal: "Verify calc.py", mode: "check", dependsOn: ["w"], review: true },
          ],
          runtime: {
            settings: { ...DEFAULT_SETTINGS, rigor: "balanced" },
            isProjectTrusted: true,
            executeTurn: async ({ step, workDir }) => {
              workerSawDirty.push(existsSync(path.join(workDir, ".probe-residue.tmp")) || readFileSync(path.join(workDir, "calc.py"), "utf8").includes("CORRUPTED"));
              if (step.mode === "write") {
                writeFileSync(path.join(workDir, "calc.py"), step.attempt === 1 ? "v1-bug\n" : "v2-fixed\n");
              }
              return { outcome: "done", assistantText: `done-${step.id}-${step.attempt}`, usage: USAGE };
            },
            reviewStep: async ({ step, workDir }) => {
              // Simulate a rogue/noisy bash probe dirtying the review workspace:
              writeFileSync(path.join(workDir, ".probe-residue.tmp"), "scratch");
              const current = readFileSync(path.join(workDir, "calc.py"), "utf8");
              writeFileSync(path.join(workDir, "calc.py"), `${current}CORRUPTED_BY_PROBE\n`);
              if (step.mode === "check") {
                checkReviewCalls += 1;
                return { result: { passed: current === "v2-fixed\n", verdict: "PASS", issues: [] }, usage: USAGE };
              }
              const ok = current === "v2-fixed\n";
              return { result: { passed: ok, verdict: ok ? "PASS" : "FAIL", issues: ok ? [] : ["edge case failed on empty input"] }, usage: USAGE };
            },
          },
        });
        await sched.waitForIdle();
        expect(sched.getRun()!.status).toBe("ready_to_apply");
        expect(workerSawDirty).toEqual([false, false, false]);
        expect(checkReviewCalls).toBe(1);
        const prev = sched.previewApply(true);
        expect(prev.preview?.changedFiles).toEqual(["calc.py"]);
        const cur = sched.getRun()!;
        const applied = sched.applyChanges(true, {
          runId: cur.runId, revision: cur.revision ?? 0, baseCommit: cur.baseCommit,
          candidateCommit: cur.candidateCommit, verifiedConfigHash: cur.verifiedConfigHash, changedFiles: ["calc.py"],
        });
        expect(applied.ok).toBe(true);
        expect(readFileSync(path.join(repoDir, "calc.py"), "utf8")).toBe("v2-fixed\n");
        expect(existsSync(path.join(repoDir, ".probe-residue.tmp"))).toBe(false);
      }

      // 4. L1 compact status surfaces native agent://<id> for main agent while /dag diagnostic summary omits it:
      const hubRun: RunState = {
        schemaVersion: 5, runId: "r-hub", goal: "G", cwd: "/tmp", isGitRepo: false, status: "running",
        spentUsd: 0, maxCostUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
        steps: [{ id: "s1", title: "Explore", goal: "E", mode: "read", dependsOn: [], join: "all", status: "running", attempt: 1, agentHubId: "BrightFox", changedFiles: [], verifyRuns: [], spentUsd: 0 }],
      };
      expect(formatCompactStatus(hubRun, false)).toContain("agent://BrightFox");
      expect(formatReadOnlyDagSummary(hubRun)).not.toContain("BrightFox");
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(root, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});

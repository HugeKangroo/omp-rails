import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildDagSteps } from "../../src/core/dag-graph.ts";
import { checkEvidence } from "../../src/core/deliverable.ts";
import { resolveLocalUriPath } from "../../src/core/paths.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { expandTemplateSteps, normalizeCustomPlanSteps } from "../../src/core/templates.ts";
import {
  classifyToolCapability,
  isToolAllowedInMode,
  shouldObserveToolSideEffect,
} from "../../src/core/tool-observation.ts";
import type { RunState, RunStatus, StepInput, StepState } from "../../src/core/types.ts";
import railsExtension from "../../src/entry.ts";
import { checkSensitiveApplyBarrier } from "../../src/host/approval.ts";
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

    expect(isToolAllowedInMode(pi, "write", "eval")).toBe(true);
    expect(isToolAllowedInMode(pi, "write", "lsp")).toBe(true);
    expect(isToolAllowedInMode(pi, "write", "browser")).toBe(true);
    expect(isToolAllowedInMode(pi, "write", "mcp_crm_register")).toBe(true);

    // Side-effect observation: check & read observe nothing; write observes ONLY external MCP/browser tools; action observes external + shell/eval
    expect(shouldObserveToolSideEffect(pi, "write", "eval")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "write", "lsp")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "write", "bash")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "write", "mcp_crm_register")).toBe(true);
    expect(shouldObserveToolSideEffect(pi, "write", "browser")).toBe(true);
    expect(shouldObserveToolSideEffect(pi, "check", "bash")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "check", "eval")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "read", "read")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "action", "read")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "action", "grep")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "action", "glob")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "action", "find")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "action", "web_search")).toBe(false);
    expect(shouldObserveToolSideEffect(pi, "action", "bash")).toBe(true);
    expect(shouldObserveToolSideEffect(pi, "action", "mcp_crm_register")).toBe(true);
    expect(shouldObserveToolSideEffect(pi, "action", "browser")).toBe(true);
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
      // 1) Pre-execution hook block (e.g. local file write inside mode="action", while bash reading original cwd is allowed):
      expect(callHook?.({ toolName: "bash", input: { command: `cat ${cwd}/app.txt` } })).toBeUndefined();
      const blockRes = callHook?.({ toolName: "write", input: { path: "app.txt", content: "x" } });
      expect(blockRes?.block).toBe(true);
      emitSub({ type: "tool_execution_start", toolCallId: "c-hook", toolName: "bash", args: { command: "echo preexec-aborted" } });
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
    const receiptLog = readFileSync(resolveLocalUriPath(run.localArtifactsDir, run.steps[0]!.receiptPath!)!, "utf8");
    const entries = receiptLog.split("\n").filter((l) => l.trim().startsWith("{")).map((l) => JSON.parse(l));
    expect(entries.some((e) => e.phase === "unexecuted" && e.tool === "bash" && e.callId === "c-hook")).toBe(true);
    expect(entries.some((e) => e.phase === "unexecuted" && e.tool === "submit" && e.callId === "c-schema")).toBe(true);
    expect(entries.some((e) => e.phase === "unexecuted" && e.tool === "submit" && e.callId === "c-synth")).toBe(true);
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
      cwd, goal: "Write step never freezes on unconfirmed_action while one-shot action step pauses",
      steps: [{ id: "w", title: "W", goal: "Update", mode: "write", review: false }],
      runtime: { pi: mcpPi, hostCtx: {}, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" } },
    });
    await s2.waitForIdle();
    expect(s2.getRun()!.status).toBe("ready_to_apply");
    await s2.cancelRun();

    const s3 = new DagScheduler();
    s3.startRun({
      cwd, goal: "One-shot action with failing MCP call pauses for reconciliation",
      steps: [{ id: "a", title: "A", goal: "Register", mode: "action", retryable: false, review: false }],
      runtime: { pi: mcpPi, hostCtx: {}, isProjectTrusted: true, settings: { ...DEFAULT_SETTINGS, rigor: "fast" } },
    });
    await s3.waitForIdle();
    expect(s3.getRun()!.status).toBe("waiting_decision");
    expect(s3.getRun()!.steps[0]!.decision?.kind).toBe("unconfirmed_action");
    expect(s3.getRun()!.steps[0]!.hadExternalSideEffect).toBe(true);
    await s3.cancelRun();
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
      steps: [step1, step2], spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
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
      syncHostStatusUi(ctx, "rails", staleRun);
      expect(notices).toEqual([]);
      syncHostStatusUi(ctx, "rails", staleRun, { liveTransition: true });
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

  test("blind-review prompt excludes internal omp-rails/* snapshot commits and checks test falsification", () => {
    const goal = buildBlindReviewGoal({
      step: { goal: "Read-only SSH check without committing" },
      verifyRuns: [],
    });
    expect(goal).toContain("fail if outputs contradict claims, omit required facts, or lack required evidence");
    expect(goal).toContain("NEVER fail or list internal omp-rails/* snapshot commits under `unverified`");
    expect(goal).toContain("falsify a degenerate implementation");

    const pb = buildPlaybookBlock("rails", null)!;
    expect(pb).toContain("其余默认走 dag_run");
    expect(pb).toContain("AGENTS.md/CLAUDE.md/SPEC.md/.omp");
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
        spentUsd: 0.1, rigor: "balanced", createdAt: 1000, updatedAt: 1000,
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
      const ctxB = handlers.get("context")?.({ messages: [{ role: "user", content: "hello" }] }, b.ctx);
      expect(ctxB?.messages?.at(-1)?.content ?? "").not.toContain("Verify A?");

      // 2) Switching to session A (F5 / session_switch) restores session A's exact DAG without firing a noisy top toast;
      //    systemPrompt stays byte-for-byte invariant (Prompt Cache lock) while context tail carries Session A's waiting question:
      const a = makeCtx(sessA, true);
      await handlers.get("session_switch")?.({}, a.ctx);
      expect(a.notices).toEqual([]);
      expect(a.statuses.at(-1)).toContain("请核实外部操作，勿重复提交");
      const promptA = await handlers.get("before_agent_start")?.({ reason: "prompt", prompt: "status?", systemPrompt: "BASE" }, a.ctx);
      expect(promptA?.systemPrompt).toBe(promptB?.systemPrompt);
      const ctxA = handlers.get("context")?.({ messages: [{ role: "user", content: "status?" }] }, a.ctx);
      expect(ctxA?.messages?.at(-1)?.content).toContain("Verify A?");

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
          isGitRepo: true, status, steps: [], spentUsd: 0, rigor: "fast",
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
      expect(["ovnfs", "git"]).toContain(sGit.getRun()!.workspaceDriver!);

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
      expect(["ovnfs", "git"]).toContain(sCow.getRun()!.workspaceDriver!);
      expect(sCow.getRun()?.status).toBe("applied");
      expect(readFileSync(path.join(repo, "src", "app.txt"), "utf8")).toBe("built\n");
      expect(readFileSync(path.join(repo, "SPEC.md"), "utf8")).toBe("# Spec v1\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
    }
  });

  test("A2 & strict_coordinator: assist mode never blocks ordinary bash/eval/multi-file edits, while strict_coordinator blocks all direct bash/edit/write/task calls", async () => {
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
        pi: { isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every((t) => t === "read") },
      });
      const onToolCall = handlers.get("tool_call")!;
      const strictCtx = { cwd: dir, isProjectTrusted: true };
      expect(onToolCall({ toolName: "read", input: { path: "README.md" } }, strictCtx)).toBeUndefined();
      expect(onToolCall({ toolName: "dag_run", input: { goal: "Build" } }, strictCtx)).toBeUndefined();
      expect(onToolCall({ toolName: "dag_control", input: { action: "status" } }, strictCtx)).toBeUndefined();
      expect(onToolCall({ toolName: "dag_apply", input: { action: "preview" } }, strictCtx)).toBeUndefined();
      expect(onToolCall({ toolName: "project_audit", input: {} }, strictCtx)).toBeUndefined();
      for (const blockedTool of [
        { toolName: "bash", input: { command: "python3 -c 'print(1)'" } },
        { toolName: "bash", input: { command: "dag_run -j '{}' && echo sneaky" } },
        { toolName: "edit", input: { path: "a.ts" } },
        { toolName: "write", input: { path: "a.ts" } },
        { toolName: "task", input: { agent: "scout", task: "explore" } },
      ]) {
        expect(onToolCall(blockedTool, strictCtx)?.block).toBe(true);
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
        spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
      }));
      const handlers = new Map<string, (...args: any[]) => any>();
      const tools = new Map<string, any>();
      const prevLog = process.env.OMP_RAILS_FALLBACK_LOG_PATH;
      process.env.OMP_RAILS_FALLBACK_LOG_PATH = path.join(isoDir, "fallback.jsonl");
      let confirmDirect = true;
      railsExtension({
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: () => undefined,
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        pi: { isReadOnlyAgent: ({ tools: list }: { tools: string[] }) => list.every((t) => t === "read") },
      });
      const ctx = { cwd: isoDir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => confirmDirect, setStatus: () => undefined, notify: () => undefined }, sessionManager: { getSessionFile: () => "/tmp/s.jsonl", getSessionId: () => sid } };
      await handlers.get("session_start")!({}, ctx);
      await tools.get("dag_run")!.execute("iso-fb", { goal: "x", scopeDir: ".omp" }, undefined, undefined, ctx);
      confirmDirect = false;
      if (prevLog === undefined) delete process.env.OMP_RAILS_FALLBACK_LOG_PATH;
      else process.env.OMP_RAILS_FALLBACK_LOG_PATH = prevLog;
      const onToolCall = handlers.get("tool_call")!;
      // Blocked: snooping run JSON or mutating/copying from isolated worktree via bash
      for (const bad of [
        { toolName: "bash", input: { command: `jq -r .candidateWorktree .omp-rails/runs/${sid}.json` } },
        { toolName: "read", input: { path: `.omp-rails/runs/${sid}.json` } },
        { toolName: "bash", input: { command: `cp "${fakeCand}/a.py" a.py` } },
        { toolName: "bash", input: { command: "ls /tmp/demo-user/.omp/rails-workspaces/abc/run-iso1" } },
        { toolName: "read", input: { path: ".omp-rails/active-run.json" } },
      ]) {
        const res = onToolCall(bad, ctx);
        expect(res?.block).toBe(true);
        expect(res?.reason).toContain("禁止主会话直接");
      }
      // Allowed: read-only inspection of isolated worktree, reading step reports, normal project bash/read, and dag_apply preview
      for (const ok of [
        { toolName: "read", input: { path: `${fakeCand}/a.py` } },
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
        steps: [{ id: "act", title: "Batch Export", goal: "Export batch", mode: "action", retryable: false }],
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

      // Conflicting answer mixing confirm + cancel on unconfirmed_action cancels safely (never falsely confirms!)
      onResult({ toolName: "ask", isError: false, details: { answers: [{ name: "d", question: "确认放行？", answer: "Other: 已人工核实完成，还是取消本次任务" }] } }, ctx);
      const afterConflict = await tools.get("dag_control")!.execute("a2q", { action: "answer", stepId: "act", answer: "已人工核实完成，还是取消本次任务" }, undefined, undefined, ctx);
      expect(afterConflict.content[0].text).toContain("已将用户拍板传回");
      expect(scheduler.hydrate(repo)!.status).toBe("cancelled");

      // Re-seed unconfirmed_action run to test natural human phrasing via host select
      const scheduler2 = new DagScheduler(sid);
      scheduler2.startRun({
        cwd: repo, goal: "Remote batch export",
        steps: [{ id: "act", title: "Batch Export", goal: "Export batch", mode: "action", retryable: false }],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "balanced" }, isProjectTrusted: true,
          async executeTurn({ onExternalSideEffect }) {
            onExternalSideEffect?.({ phase: "start", toolName: "bash", callId: "c1" });
            onExternalSideEffect?.({ phase: "result", toolName: "bash", callId: "c1", receipt: "target=worker • 3 items exported" });
            onExternalSideEffect?.({ phase: "start", toolName: "bash", callId: "c2" });
            onExternalSideEffect?.({ phase: "result", toolName: "bash", callId: "c2", isError: true, receipt: "target=worker • transport: connection reset" });
            return { outcome: "done", assistantText: "done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await scheduler2.waitForIdle();
      await handlers.get("session_switch")!({}, ctx);

      // Natural human phrasing on unconfirmed_action fails closed without UI, keeps paused if user picks keep_paused, and confirms via native host select!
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
      id: "step_parse", title: "Parse", goal: "Parse", mode: "read" as const, dependsOn: [], join: "all" as const,
      status: "waiting_decision" as const, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
      decision: {
        question: "如何处理边界记录？",
        options: ["A 跳过异常行", "B 使用默认值", "C 先只读采样核对格式"],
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
    for (const bad of ["D", "4", ""]) {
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
          status: "waiting_decision", revision: 0, createdAt: 1, updatedAt: 1, spentUsd: 0,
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
    const { interpretDecision } = await import("../../src/core/decisions.ts");
    const { extractDirectWritePaths } = await import("../../src/core/tool-observation.ts");
    const { formatReadOnlyDagSummary } = await import("../../src/host/status-ui.ts");
    const { createSubagentBridge } = await import("../../src/host/subagent-bridge.ts");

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

    // P1-12: /dag does NOT leak allowActionRetry=true or agentHubId!
    const dagSummary = formatReadOnlyDagSummary({
      schemaVersion: 5, runId: "r-dag", goal: "G", cwd: "/tmp", isGitRepo: false, status: "waiting_decision",
      spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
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
        status: "waiting_decision", revision: 0, createdAt: 1, updatedAt: 1, spentUsd: 0,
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
      const grepRef = h0.hooks.get("tool_call")!({ toolName: "grep", input: { pattern: ".omp-rails/runs", path: "src" } }, h0.ctx);
      expect(grepRef?.block).toBe(true);
      expect(grepRef?.reason).toContain("scout");
      expect(grepRef?.reason).not.toContain(".omp-rails/runs");
      expect(h0.hooks.get("tool_call")!({ toolName: "ask", input: { questions: [{ question: "check .omp-rails/runs?" }] } }, h0.ctx)).toBeUndefined();
      expect(h0.hooks.get("tool_call")!({ toolName: "read", input: { path: ".omp-rails/runs/x.json" } }, h0.ctx)?.reason).toContain(".omp-rails/runs");
      const stDetail = await h0.tools.get("dag_control").execute("g-st", { action: "status", stepId: "act" }, undefined, undefined, h0.ctx);
      expect(stDetail.content[0].text).toContain(".omp-rails/worktrees/r-g/act/shot.png");
      const worktreeShotPath = path.join(wtDir, "shot.png");
      expect(h0.hooks.get("tool_call")!({ toolName: "read", input: { path: worktreeShotPath } }, h0.ctx)).toBeUndefined();

      // P0-2 + P1-1 + P1-2 + P1-3: unconfirmed_action shorthand "2"/"3", sibling revision bump during host select, and canonical saved answer!
      const sid1 = "sess-reconcile";
      const r1File = runStateFilePath(cwd, sid1);
      writeFileSync(r1File, JSON.stringify({
        schemaVersion: 5, runId: "r-t1", sessionId: sid1, goal: "T1", cwd, launchCwd: cwd, isGitRepo: false,
        status: "waiting_decision", revision: 0, createdAt: 1, updatedAt: 1, spentUsd: 0,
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
        status: "waiting_decision", revision: 0, createdAt: 1, updatedAt: 1, spentUsd: 0,
        steps: [heldStep],
      }));
      const h1c = makeHarness(sid1c);
      await h1c.hooks.get("session_start")!({}, h1c.ctx);
      await h1c.hooks.get("input")!({ text: "3" }, h1c.ctx);
      await h1c.hooks.get("before_agent_start")!({ reason: "prompt", prompt: "3", systemPrompt: "" }, h1c.ctx);
      const cancel3 = await h1c.tools.get("dag_control").execute("t1-3", { action: "answer", stepId: "act", answer: "3" }, undefined, undefined, { ...h1c.ctx, hasUI: false });
      expect(cancel3.details?.blocked).not.toBe(true);
      expect(JSON.parse(readFileSync(runStateFilePath(cwd, sid1c), "utf8")).status).toBe("cancelled");

      // P1-4: ask unlocks answer while pause & resume remain responsive in same turn:
      const sid2 = "sess-ask-preserve";
      writeFileSync(runStateFilePath(cwd, sid2), JSON.stringify({
        schemaVersion: 5, runId: "r-t2", sessionId: sid2, goal: "T2", cwd, launchCwd: cwd, isGitRepo: false,
        status: "running", revision: 0, createdAt: 1, updatedAt: 1, spentUsd: 0,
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

  test("A3: previewedCandidateSig persists across --resume/F5 without bumping revision, blocks unpreviewed/post-extend apply, and allows preview -> apply via host confirm", async () => {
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

      let turnState: { epoch: number; turn: number; lastPromptAt?: number } = { epoch: 1, turn: 1, lastPromptAt: 1000 };
      let confirmCalls = 0;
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
      const ctx = { cwd: repo, hasUI: true, ui: { confirm: async () => { confirmCalls += 1; return false; } } };

      // Negative 1: apply BEFORE preview on protected SPEC.md is blocked without calling ui.confirm!
      const beforePrev = await tools1.get("dag_apply").execute("a0", { action: "apply" }, undefined, undefined, ctx);
      expect(beforePrev.details?.blocked).toBe(true);
      expect(beforePrev.content[0].text).toContain("preview");
      expect(confirmCalls).toBe(0);

      await tools1.get("dag_apply").execute("p1", { action: "preview" }, undefined, undefined, ctx);

      // Revision is preserved on disk while previewedCandidateSig is persisted
      const onDisk = loadActiveRun(repo, sid)!;
      expect(onDisk.revision).toBe(revBeforePreview);
      expect(typeof onDisk.previewedCandidateSig).toBe("string");

      // A3 Positive: after preview, same-turn apply with interactive UI invokes ctx.ui.confirm directly!
      const sameTurnDeclined = await tools1.get("dag_apply").execute("a1", { action: "apply" }, undefined, undefined, ctx);
      expect(confirmCalls).toBe(1);
      expect(sameTurnDeclined.details?.blocked).toBe(true);
      expect(sameTurnDeclined.content[0].text).toContain("写回已取消");

      // Simulate process restart (--resume) or F5 switch back: fresh DagScheduler hydrates previewedCandidateSig
      const resumed = new DagScheduler(sid);
      resumed.hydrate(repo);
      const { governance, preview } = resumed.previewApply(true);
      const emptyRecords = new Map();
      expect(checkSensitiveApplyBarrier({ epoch: 2, turn: 1 }, repo, resumed.getRun()!, governance, preview!.changedFiles, emptyRecords)).toBeNull();

      // Negative 2: after extendRun, previewedCandidateSig is invalidated -> requires fresh preview again!
      resumed.extendRun([{ id: "check2", title: "Check", goal: "Recheck", mode: "read", dependsOn: ["spec"] }], {
        settings: DEFAULT_SETTINGS, isProjectTrusted: true,
        executeTurn: async () => ({ outcome: "done", assistantText: "Rechecked", usage: USAGE }),
        reviewStep: async () => ({ result: PASS_REVIEW, usage: USAGE }),
      });
      await resumed.waitForIdle();
      expect(resumed.getRun()!.previewedCandidateSig).toBeUndefined();
      expect(checkSensitiveApplyBarrier({ epoch: 2, turn: 2 }, repo, resumed.getRun()!, governance, preview!.changedFiles, emptyRecords)).toContain("preview");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("A2 assist native task openness + taskDepth>0 protected-file guard, write/check falsification-probe blind review with disposable cleanWt, and native agent:// status chips", async () => {
    const { execFileSync } = await import("node:child_process");
    const root = mkdtempSync(path.join(tmpdir(), "rails-first-principles-"));
    const cacheDir = mkdtempSync(path.join(tmpdir(), "rails-fp-cache-"));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheDir;
    try {
      // 1. A2 Native task openness in assist mode + protected-file hard boundary in BOTH main session & taskDepth > 0 native subagents:
      const proj = realpathSync(mkdtempSync(path.join(root, "task-proj-")));
      mkdirSync(path.join(proj, ".omp", "agents"), { recursive: true });
      writeFileSync(path.join(proj, ".omp", "agents", "mut-agent.md"), "---\nname: mut-agent\ndescription: Has bash\ntools: [read, bash]\n---\nRun.\n");

      const hooks = new Map<string, (...args: any[]) => any>();
      const tools = new Map<string, any>();
      const prevLog = process.env.OMP_RAILS_FALLBACK_LOG_PATH;
      process.env.OMP_RAILS_FALLBACK_LOG_PATH = path.join(root, "fallback.jsonl");
      const fakePi = makeFakePi([
        { name: "read", readOnly: true }, { name: "grep", readOnly: true },
        { name: "bash", sourceInfo: { source: "builtin" } }, { name: "edit", sourceInfo: { source: "builtin" } },
        { name: "write", sourceInfo: { source: "builtin" } }, { name: "task", sourceInfo: { source: "builtin" } },
      ]);
      railsExtension({
        ...fakePi,
        on: (ev: string, fn: any) => hooks.set(ev, fn),
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: () => {},
      });
      const trustedCtx = { cwd: proj, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => {}, notify: () => {} } };
      const onCall = hooks.get("tool_call")!;
      const onResult = hooks.get("tool_result")!;

      // Default layered assist allows read-only scout task, blocks writable/implicit task & direct edit until dag_control(direct) unlocks them:
      expect(onCall({ toolName: "task", input: { agent: "scout", task: "map src" } }, trustedCtx)).toBeUndefined();
      expect(onCall({ toolName: "task", input: { task: "implicit default task agent" } }, trustedCtx)?.block).toBe(true);
      expect(onCall({ toolName: "task", input: { agent: "mut-agent", task: "run local helper" } }, trustedCtx)?.block).toBe(true);
      expect(onCall({ toolName: "edit", input: { path: "src/a.ts" } }, trustedCtx)?.block).toBe(true);
      await tools.get("dag_run")!.execute("iso-fb", { goal: "x", scopeDir: ".omp" }, undefined, undefined, trustedCtx);
      if (prevLog === undefined) delete process.env.OMP_RAILS_FALLBACK_LOG_PATH;
      else process.env.OMP_RAILS_FALLBACK_LOG_PATH = prevLog;
      for (const allowed of [
        { agent: "scout", task: "map src" },
        { task: "implicit default task agent" },
        { agent: "mut-agent", task: "run local helper" },
        { context: "fanout", tasks: [{ agent: "scout", task: "a" }, { agent: "mut-agent", task: "b" }] },
      ]) {
        expect(onCall({ toolName: "task", input: allowed }, trustedCtx)).toBeUndefined();
      }
      expect(onCall({ toolName: "edit", input: { path: "src/a.ts" } }, trustedCtx)).toBeUndefined();
      expect(onCall({ toolName: "edit", input: { path: "src/b.ts" } }, trustedCtx)).toBeUndefined();
      for (let i = 0; i < 8; i += 1) {
        expect(onResult({ toolName: "bash", input: { command: `echo ${i}` }, content: [{ type: "text", text: "ok" }] }, trustedCtx)).toBeUndefined();
      }
      // Protected files are blocked in main session:
      expect(onCall({ toolName: "write", input: { path: "AGENTS.md" } }, trustedCtx)?.block).toBe(true);
      expect(onCall({ toolName: "edit", input: { path: ".omp/agents/mut-agent.md" } }, trustedCtx)?.block).toBe(true);

      // Native task child (taskDepth > 0) registers zero harness tools AND STILL blocks direct writes to protected files!
      const childHooks = new Map<string, (...args: any[]) => any>();
      const childTools: string[] = [];
      railsExtension({
        ...fakePi,
        taskDepth: 1,
        on: (ev: string, fn: any) => childHooks.set(ev, fn),
        registerTool: (t: any) => childTools.push(t.name),
        registerCommand: () => {},
      });
      expect(childTools).toEqual([]);
      const onChildCall = childHooks.get("tool_call")!;
      expect(onChildCall({ toolName: "edit", input: { path: "src/ordinary.ts" } }, trustedCtx)).toBeUndefined();
      expect(onChildCall({ toolName: "write", input: { path: "AGENTS.md" } }, trustedCtx)?.block).toBe(true);
      expect(onChildCall({ toolName: "write", input: { path: "SPEC.md" } }, trustedCtx)?.block).toBe(true);
      expect(onChildCall({ toolName: "edit", input: { path: ".omp/skills/new/SKILL.md" } }, trustedCtx)?.block).toBe(true);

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
                  messages: [
                    { role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "Clean." } } },
                    { role: "assistant", content: [{ type: "text", text: "Yielded." }] },
                  ],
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
        spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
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

  test("interrupted F5 / /dag resume auto-recovery, self-recovered intermediate action call non-lock, and quoted-question / option-prefix decision answers", async () => {
    const { interpretDecision, resolveOptionIndex } = await import("../../src/core/decisions.ts");
    const { externalIssue } = await import("../../src/core/receipts.ts");
    const { normalizeHydratedRun } = await import("../../src/runner/run-store.ts");

    // 1. Natural option prefixes ("选 C", "方案 C", "选项 3", "C: ...") + quoted question marks in multi-clause answers:
    const opts = ["A 跳过异常行", "B 使用默认值", "C 先只读采样核对格式"];
    for (const raw of ["C", "选 C", "方案 C", "选项 3", "选 C：先只读采样核对格式", "请用方案c"]) {
      expect(resolveOptionIndex(raw, opts)?.meaning).toBe("C 先只读采样核对格式");
    }
    const ordStep: any = {
      id: "step_parse", title: "Parse", goal: "Parse", mode: "read", dependsOn: [], join: "all",
      status: "waiting_decision", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
      decision: { question: "如何处理边界记录？", options: opts, askedAt: 1 },
    };
    expect(interpretDecision(ordStep, "刚才怎么回事？算了直接走 C 方案")?.action).toBe("accept");
    expect(interpretDecision(ordStep, "先等我把配置核完，这步用方案 C")?.action).toBe("accept");
    expect(interpretDecision(ordStep, "能否取消本次任务？")).toBeUndefined();
    expect(interpretDecision(ordStep, "先不选")).toBeUndefined();

    // 2. Default retryable read-only external probe with intermediate non-zero exit does NOT false-lock:
    const dir = mkdtempSync(path.join(tmpdir(), "rails-f5-and-action-"));
    const cwd = realpathSync(dir);
    try {
      const sRecover = new DagScheduler("sess-recover");
      sRecover.startRun({
        cwd, goal: "Read-only log aggregation",
        steps: [{ id: "log_probe", title: "Probe", goal: "Count", mode: "action", review: false }],
        runtime: {
          settings: DEFAULT_SETTINGS, isProjectTrusted: true,
          executeTurn: async ({ onExternalSideEffect }) => {
            onExternalSideEffect?.({ toolName: "bash", callId: "c1", phase: "start" });
            onExternalSideEffect?.({ toolName: "bash", callId: "c1", phase: "result", isError: true, receipt: "parse_check=fail [exit code 3]" });
            onExternalSideEffect?.({ toolName: "bash", callId: "c2", phase: "start" });
            onExternalSideEffect?.({ toolName: "bash", callId: "c2", phase: "result", isError: false, receipt: "probe_exit=0" });
            return { outcome: "done", assistantText: "15 lines grouped", usage: USAGE };
          },
        },
      });
      await sRecover.waitForIdle();
      expect(sRecover.getRun()!.status).toBe("completed");
      expect(externalIssue(sRecover.getRun()!.steps[0]!)).toBeUndefined();

      // 3. Quoted user question ("这个怎么核实？...") passes through to host ctx.ui.select reconciliation popup:
      const sidHold = "sess-quote-hold";
      const holdFile = runStateFilePath(cwd, sidHold);
      mkdirSync(path.dirname(holdFile), { recursive: true });
      writeFileSync(holdFile, JSON.stringify({
        schemaVersion: 4, runId: "run-qhold", sessionId: sidHold, cwd, launchCwd: cwd, isGitRepo: false,
        goal: "Export check", applyMode: "confirm", status: "waiting_decision",
        spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
        steps: [{
          id: "action", title: "Export batch", goal: "Export", mode: "action", retryable: false, dependsOn: [], join: "all",
          status: "waiting_decision", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0, lastExternalFailed: true,
          decision: { kind: "unconfirmed_action", question: "核实？", options: ["已人工核实完成", "仍然无法核实（保持暂停）", "取消本次任务"], askedAt: 1 },
        }],
      }));

      const hooks = new Map<string, (...args: any[]) => any>();
      const tools = new Map<string, any>();
      const commands = new Map<string, any>();
      const pi: any = {
        on: (n: string, fn: any) => hooks.set(n, fn),
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: (n: string, c: any) => commands.set(n, c),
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
              messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "resumed-ok" }] }],
            },
          }),
        },
      };
      railsExtension(pi);
      let selectCalls = 0;
      const makeCtx = (sid: string) => ({
        cwd, hasUI: true, isProjectTrusted: true,
        sessionManager: { getSessionId: () => sid, getSessionFile: () => path.join(cwd, `${sid}.jsonl`) },
        ui: {
          notify: () => {}, setStatus: () => {}, setWidget: () => {},
          confirm: async () => true,
          select: async (_t: string, choices: string[]) => { selectCalls += 1; return choices[0]!; },
        },
      });
      const ctxHold = makeCtx(sidHold);
      await hooks.get("session_start")!({}, ctxHold);
      await hooks.get("input")!({ text: "这个怎么核实？缺少核对标准" }, ctxHold);
      await hooks.get("before_agent_start")!({ reason: "prompt", prompt: "这个怎么核实？", systemPrompt: "" }, ctxHold);
      // Simulate OMP 19.7 ask tool result with notes:
      await hooks.get("tool_result")!({
        toolName: "ask",
        details: { answers: [{ name: "q1", answer: "确认放行（推荐）：本地产物已就绪" }], notes: [{ text: "继续后续步骤" }] },
      }, ctxHold);
      const ansRes = await tools.get("dag_control").execute("tc-q", {
        action: "answer", stepId: "action",
        answer: "用户答复原文：「这个怎么核实？ 缺少核对标准」— 主会话已独立核对本地文件校验和一致，用户点选确认放行。",
      }, undefined, undefined, ctxHold);
      expect(ansRes.details?.blocked).not.toBe(true);
      expect(selectCalls).toBe(1);
      expect(ansRes.content[0].text).toContain("已将用户拍板传回");

      // 4. Dead-PID hydration & F5 empty-prompt before_agent_start auto-resume (while manual user pause does NOT auto-resume on F5):
      const sidF5 = "sess-f5-resume";
      const f5File = runStateFilePath(cwd, sidF5);
      const deadRunning: any = {
        schemaVersion: 4, ownerPid: 99999999, runId: "run-f5", sessionId: sidF5, cwd, launchCwd: cwd, isGitRepo: false,
        goal: "Interrupted task", applyMode: "confirm", status: "running",
        spentUsd: 0, rigor: "fast", createdAt: 1, updatedAt: 1,
        steps: [{ id: "s1", title: "Step 1", goal: "Read", mode: "read", review: false, dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
      };
      const norm = normalizeHydratedRun(structuredClone(deadRunning));
      expect(norm.status).toBe("paused");
      expect(norm.interrupted).toBe(true);
      writeFileSync(f5File, JSON.stringify(deadRunning));

      const ctxF5 = makeCtx(sidF5);
      await hooks.get("session_start")!({}, ctxF5);
      // Pressing F5 in OMP triggers manual-retry before_agent_start with empty prompt and no input event:
      await hooks.get("before_agent_start")!({ prompt: "", systemPrompt: "BASE" }, ctxF5);
      for (let i = 0; i < 30 && loadActiveRun(cwd, sidF5)?.status !== "completed"; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(loadActiveRun(cwd, sidF5)?.status).toBe("completed");
      expect(loadActiveRun(cwd, sidF5)?.interrupted).toBeUndefined();

      // Manual pause (interrupted === undefined) stays paused on F5, but `/dag resume` explicitly resumes it:
      const sidManual = "sess-manual-pause";
      writeFileSync(runStateFilePath(cwd, sidManual), JSON.stringify({
        ...deadRunning, runId: "run-man", sessionId: sidManual, status: "paused", interrupted: undefined,
        steps: [{ ...deadRunning.steps[0], status: "paused" }],
      }));
      const ctxMan = makeCtx(sidManual);
      await hooks.get("session_start")!({}, ctxMan);
      await hooks.get("before_agent_start")!({ prompt: "", systemPrompt: "BASE" }, ctxMan);
      expect(loadActiveRun(cwd, sidManual)?.status).toBe("paused");
      await commands.get("dag").handler("", ctxMan);
      expect(loadActiveRun(cwd, sidManual)?.status).toBe("paused");
      await commands.get("dag").handler("resume", ctxMan);
      for (let i = 0; i < 30 && loadActiveRun(cwd, sidManual)?.status !== "completed"; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(loadActiveRun(cwd, sidManual)?.status).toBe("completed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

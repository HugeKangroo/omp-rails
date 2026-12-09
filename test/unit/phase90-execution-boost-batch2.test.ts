import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { appendLoopGuardNotice, LOOP_GUARD_MARKER, StageLoopGuard } from "../../src/core/loop-guard.ts";
import { snapshotWorkspace } from "../../src/core/fs.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { DEFAULT_ENHANCE_SETTINGS } from "../../src/core/settings.ts";
import { observeToolExecutionResult } from "../../src/core/tool-observation.ts";
import type { EnhanceSettings, ObservedToolCall } from "../../src/core/types.ts";
import { loadProjectFastVerifyRules, runProjectFastVerifyChecks } from "../../src/flow/fast-verify.ts";
import { executeRoleStep } from "../../src/flow/orchestrator.ts";
import { buildHandoffErrorHint } from "../../src/omp/flow-payload.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const block = (text: string) => ({ type: "text", text });

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function loadRoles(cwd: string) {
  return discoverRoles({ cwd, builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "__no_global_roles") });
}

describe("Phase 90: Execution Boost Batch 2 — Loop-Guard & Opt-In Fast-Verify", () => {
  test("StageLoopGuard detects repeated edit failures, resets on progress, and escalates on persistence", () => {
    const guard = new StageLoopGuard();
    const failEdit = (target: string) => guard.observeToolResult({
      toolName: "edit",
      input: { path: target, oldText: "foo", newText: "bar" },
      content: [block("Error: oldText not found")],
      isError: true,
    });

    expect(failEdit("src/app.ts").severity).toBe("none");
    const second = failEdit("src/app.ts");
    expect(second.severity).toBe("nudge");
    expect(second.kind).toBe("repeated_edit_failure");
    expect(second.notice).toContain(LOOP_GUARD_MARKER);
    expect(second.notice).toContain("src/app.ts");

    const third = failEdit("src/app.ts");
    expect(third.severity).toBe("escalate");
    expect(third.kind).toBe("repeated_edit_failure");
    expect(third.reason).toContain("src/app.ts");

    // Successful edit resets edit failure streak cleanly.
    const okEdit = guard.observeToolResult({
      toolName: "edit",
      input: { path: "src/app.ts" },
      content: [block("Updated src/app.ts")],
      isError: false,
    });
    expect(okEdit.severity).toBe("none");
    expect(failEdit("src/app.ts").severity).toBe("none");
  });

  test("StageLoopGuard catches identical command errors across normalized timestamps and across failed edits", () => {
    const guard = new StageLoopGuard();
    const failBash = (ts: string, dur: string, err = "ModuleNotFoundError: No module named 'yaml'") =>
      guard.observeToolResult({
        toolName: "bash",
        input: { command: "python3 analyze.py" },
        content: [block(`[${ts}] Running...\n${err}\nFinished in ${dur}`)],
        details: { exitCode: 1 },
        isError: true,
      });

    // Consecutive identical error without edit: nudge on 2nd, escalate on 3rd.
    expect(failBash("2026-12-09T10:00:01Z", "0.41s").severity).toBe("none");
    const nudge = failBash("2026-12-09T10:00:09Z", "0.87s");
    expect(nudge.severity).toBe("nudge");
    expect(nudge.kind).toBe("repeated_error_loop");
    const esc = failBash("2026-12-09T10:00:15Z", "1.12s");
    expect(esc.severity).toBe("escalate");

    // Across edits: fail X -> edit ok -> fail X -> edit ok -> fail X -> nudge (3x across edits), 4x -> escalate.
    guard.reset();
    expect(failBash("2026-12-09T10:01:01Z", "0.20s").severity).toBe("none");
    expect(guard.observeToolResult({ toolName: "edit", input: { path: "analyze.py" }, content: [block("ok")], isError: false }).severity).toBe("none");
    expect(failBash("2026-12-09T10:01:05Z", "0.30s").severity).toBe("none");
    expect(guard.observeToolResult({ toolName: "edit", input: { path: "analyze.py" }, content: [block("ok")], isError: false }).severity).toBe("none");
    const acrossNudge = failBash("2026-12-09T10:01:09Z", "0.40s");
    expect(acrossNudge.severity).toBe("nudge");
    expect(acrossNudge.notice).toContain("across edits");

    // Different error after edit resets streak cleanly (legitimate debugging progress).
    expect(guard.observeToolResult({ toolName: "edit", input: { path: "analyze.py" }, content: [block("ok")], isError: false }).severity).toBe("none");
    expect(failBash("2026-12-09T10:01:15Z", "0.10s", "KeyError: 'total'").severity).toBe("none");

    // Passing bash clears all streaks.
    expect(guard.observeToolResult({ toolName: "bash", input: { command: "python3 analyze.py" }, content: [block("ok")], details: { exitCode: 0 }, isError: false }).severity).toBe("none");
    expect(failBash("2026-12-09T10:02:00Z", "0.10s", "KeyError: 'total'").severity).toBe("none");
  });

  test("StageLoopGuard detects redundant identical read loops without false triggers on distinct ranges", () => {
    const guard = new StageLoopGuard();
    // Distinct read ranges never trigger.
    for (const offset of [1, 51, 101, 151]) {
      expect(guard.observeToolResult({
        toolName: "read", input: { path: "notes.md", offset, limit: 50 }, content: [block("chunk")], isError: false,
      }).severity).toBe("none");
    }
    // Exact same read call 3x -> nudge, 4x -> escalate.
    const sameRead = () => guard.observeToolResult({
      toolName: "read", input: { path: "notes.md", offset: 1, limit: 50 }, content: [block("chunk")], isError: false,
    });
    expect(sameRead().severity).toBe("none");
    expect(sameRead().severity).toBe("none");
    expect(sameRead().severity).toBe("nudge");
    expect(sameRead().severity).toBe("escalate");

    // enhance_* tools and synthetic/unexecuted results are ignored.
    expect(guard.observeToolResult({ toolName: "enhance_handoff", input: {}, content: [block("err")], isError: true }).severity).toBe("none");
    expect(guard.observeToolResult({ toolName: "bash", input: {}, content: [block("err")], details: { __synthetic: true }, isError: true }).severity).toBe("none");
  });

  test("appendLoopGuardNotice is idempotent and TurnTracker strips loop-guard notice from raw outputSnippet", () => {
    const notice = `${LOOP_GUARD_MARKER} Repeated edit failure (2x) on "a.ts". Re-read the exact lines around your target before retrying.`;
    const base = [block("Error: oldText not found")];
    const once = appendLoopGuardNotice(base, notice)!;
    expect(once).toHaveLength(2);
    expect(appendLoopGuardNotice(once, notice)).toBeUndefined();

    const obs = observeToolExecutionResult({ toolName: "edit", isError: true, result: { content: once } }, { path: "a.ts" });
    expect(obs.text).toBe("Error: oldText not found");

    const tracker = new TurnTracker();
    const call = tracker.recordToolExecutionEnd(tmpdir(), {
      toolName: "edit", args: { path: "a.ts" }, isError: true, result: { content: once },
    });
    expect(call.outputSnippet).toBe("Error: oldText not found");
  });

  test("createOmpRoleSessionRunner injects loop-guard notice and hot-escalates to brainModel early", async () => {
    const cwd = makeTempDir("phase90-loop-esc-");
    const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
    const roles = loadRoles(cwd);
    try {
      const miniModel = { provider: "openai", id: "gpt-5.4-mini", api: "openai-responses", contextWindow: 400_000 };
      const brainModel = { provider: "openai", id: "gpt-5.4", api: "openai-responses", contextWindow: 400_000 };
      const handlers = new Map<string, (ev: any) => any>();
      const setModelCalls: any[] = [];
      let handoffTool: any = null;
      const toolResults: Array<{ content?: any[] } | undefined> = [];

      const session = {
        messages: [],
        async setModel(m: any) { setModelCalls.push(m); },
        async prompt() {
          for (let i = 1; i <= 3; i += 1) {
            const ev = {
              toolCallId: `e-${i}`, toolName: "edit", input: { path: "doc.md" },
              content: [block("Error: oldText not found")], isError: true,
            };
            toolResults.push(handlers.get("tool_result")?.(ev));
            handlers.get("tool_execution_end")?.({ ...ev, result: { content: toolResults.at(-1)?.content ?? ev.content } });
          }
          // Allow microtask hot-switch to settle before final handoff.
          await Promise.resolve();
          await Promise.resolve();
          writeFileSync(path.join(cwd, "doc.md"), "fixed\n", "utf8");
          await handoffTool.execute("ho-1", {
            verdict: "ready",
            summary: "Fixed doc.md after switching strategy.",
            artifactPaths: ["doc.md"],
            verifiedFacts: [{ claim: "Updated doc.md", evidenceRef: "doc.md" }],
          });
        },
        dispose() {}, steer() {}, abort() {}, getLastAssistantText: () => "", getLastAssistantMessage: () => null,
      };
      const pi = {
        getAllTools: () => [{ name: "read" }, { name: "edit" }, { name: "write" }, { name: "bash" }],
        pi: {
          settings: {},
          async createAgentSession(cfg: any) {
            handoffTool = cfg.customTools.find((t: any) => t.name === "enhance_handoff");
            for (const ext of cfg.preloadedPreparedExtensions) ext.factory({ on: (k: string, fn: any) => handlers.set(k, fn) });
            return { session };
          },
        },
      };
      const hostCtx = {
        cwd,
        modelRegistry: { getAll: () => [miniModel, brainModel] },
      };
      const settings: EnhanceSettings = {
        ...DEFAULT_ENHANCE_SETTINGS,
        defaultRole: "dev",
        brainModel: "openai/gpt-5.4",
        escalateToBrainAfterFailures: 2,
      };
      const mandate = store.upsertMandate({ goal: "Update doc.md" });
      store.saveFlowCheckpoint({
        flowId: "flow-loop-1", mandateId: mandate.id, goal: mandate.goal, cwd, roleChain: ["dev"],
        status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 2,
        snapshotJson: JSON.stringify({ flowId: "flow-loop-1", status: "running" }),
        updatedAt: new Date().toISOString(),
      });
      const res = await executeRoleStep({
        cwd, store, role: { ...roles.get("dev")!, model: "openai/gpt-5.4-mini" },
        mandate, upstreamHandoff: null, toTarget: "user", flowId: "flow-loop-1", nodeId: "n-dev",
        runner: createOmpRoleSessionRunner(pi, hostCtx, settings, roles, 0, true),
      });
      expect(res.ok).toBe(true);
      expect(toolResults[0]).toBeUndefined();
      expect(toolResults[1]?.content?.at(-1)?.text).toContain(LOOP_GUARD_MARKER);
      expect(toolResults[2]?.content?.at(-1)?.text).toContain("Persistent edit failure");
      expect(setModelCalls).toHaveLength(1);
      expect(setModelCalls[0].id).toBe("gpt-5.4");

      const board = store.listFlowBoardEvents("flow-loop-1");
      expect(board.some((e) => e.text.includes("loop-guard thrash") && e.text.includes("gpt-5.4"))).toBe(true);
    } finally {
      store.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("loop-guard escalation skips unsafe cross-API warm model switch without crashing", async () => {
    const cwd = makeTempDir("phase90-loop-unsafe-");
    const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
    const roles = loadRoles(cwd);
    try {
      const miniModel = { provider: "openai", id: "gpt-5.4-mini", api: "openai-responses", contextWindow: 400_000 };
      const anthropicBrain = { provider: "anthropic", id: "claude-opus-4-6", api: "anthropic-messages", contextWindow: 200_000 };
      const handlers = new Map<string, (ev: any) => any>();
      const setModelCalls: any[] = [];
      let handoffTool: any = null;
      const session = {
        messages: [{ role: "assistant", usage: { totalTokens: 5_000 }, content: [{ type: "text", text: "prior turn" }] }],
        async setModel(m: any) { setModelCalls.push(m); },
        async prompt() {
          for (let i = 1; i <= 3; i += 1) {
            const ev = {
              toolCallId: `e-${i}`, toolName: "edit", input: { path: "doc.md" },
              content: [block("Error: oldText not found")], isError: true,
            };
            handlers.get("tool_result")?.(ev);
          }
          await Promise.resolve();
          await Promise.resolve();
          writeFileSync(path.join(cwd, "doc.md"), "ok\n", "utf8");
          await handoffTool.execute("ho-1", {
            verdict: "ready",
            summary: "Completed doc.md.",
            artifactPaths: ["doc.md"],
            verifiedFacts: [{ claim: "Wrote doc.md", evidenceRef: "doc.md" }],
          });
        },
        dispose() {}, steer() {}, abort() {}, getLastAssistantText: () => "", getLastAssistantMessage: () => null,
      };
      const pi = {
        getAllTools: () => [{ name: "read" }, { name: "edit" }, { name: "write" }],
        pi: {
          settings: {},
          async createAgentSession(cfg: any) {
            handoffTool = cfg.customTools.find((t: any) => t.name === "enhance_handoff");
            for (const ext of cfg.preloadedPreparedExtensions) ext.factory({ on: (k: string, fn: any) => handlers.set(k, fn) });
            return { session };
          },
        },
      };
      const hostCtx = { cwd, modelRegistry: { getAll: () => [miniModel, anthropicBrain] } };
      const settings: EnhanceSettings = {
        ...DEFAULT_ENHANCE_SETTINGS, defaultRole: "dev",
        brainModel: "anthropic/claude-opus-4-6", escalateToBrainAfterFailures: 2,
      };
      const mandate = store.upsertMandate({ goal: "Update doc.md" });
      const res = await executeRoleStep({
        cwd, store, role: { ...roles.get("dev")!, model: "openai/gpt-5.4-mini" },
        mandate, upstreamHandoff: null, toTarget: "user", flowId: "flow-unsafe-1", nodeId: "n-dev",
        keepSessionWarm: true,
        runner: createOmpRoleSessionRunner(pi, hostCtx, settings, roles, 0, true),
      });
      expect(res.ok).toBe(true);
      expect(setModelCalls).toHaveLength(0);
    } finally {
      store.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("loadProjectFastVerifyRules enforces project trust, validates globs, and clamps timeouts", () => {
    const cwd = makeTempDir("phase90-fv-load-");
    try {
      mkdirSync(path.join(cwd, ".omp"), { recursive: true });
      writeFileSync(path.join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: {
          "omp-enhance": {
            fastVerifyCommands: [
              { id: "ts", when: ["**/*.ts"], command: "echo ts-ok", timeoutSec: 999 },
              { id: "bad-glob", when: ["../escape/**"], command: "echo nope" },
              { id: "empty-cmd", command: "   " },
              { id: "all", command: "echo all-ok", timeoutSec: 1 },
            ],
          },
        },
      }), "utf8");

      // Untrusted project -> fail-closed empty list!
      expect(loadProjectFastVerifyRules(cwd, false)).toEqual([]);

      // Trusted project -> loads valid rules, ignores invalid ones, clamps timeouts [5..120].
      const warnings: string[] = [];
      const rules = loadProjectFastVerifyRules(cwd, true, (w) => warnings.push(w));
      expect(rules).toHaveLength(2);
      expect(rules[0]).toEqual({ id: "ts", when: ["**/*.ts"], command: "echo ts-ok", timeoutSec: 120 });
      expect(rules[1]).toEqual({ id: "all", command: "echo all-ok", timeoutSec: 5 });
      expect(warnings.length).toBeGreaterThanOrEqual(2);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("runProjectFastVerifyChecks respects when-globs, role authority, deduplication, and invalidation", () => {
    const cwd = makeTempDir("phase90-fv-run-");
    const roles = loadRoles(cwd);
    try {
      const devRole = roles.get("dev")!;
      const roRole = roles.get("reviewer")!;
      const noBashWritableRole = {
        ...devRole,
        permissions: { tools: ["read", "write", "edit"], writable: ["**"] },
      };
      const rules = [{ id: "ts-check", when: ["**/*.ts"], command: "echo CHECK_RAN >> .fv-log", timeoutSec: 10 }];

      // 1. Non-matching file (e.g. README.md) -> O(1) skip, 0 executions!
      const docOnly = runProjectFastVerifyChecks({
        cwd, role: devRole, verdict: "ready", isProjectTrusted: true,
        baselineSnapshot: snapshotWorkspace(cwd), observedCalls: [], changedPaths: ["README.md"], rules,
      });
      expect(docOnly.ok).toBe(true);
      expect(docOnly.ran).toEqual([]);

      // 2. Read-only role & writable no-bash role -> skipped cleanly (respects role authority).
      const roSkip = runProjectFastVerifyChecks({
        cwd, role: roRole, verdict: "ready", isProjectTrusted: true,
        baselineSnapshot: snapshotWorkspace(cwd), observedCalls: [], changedPaths: ["src/a.ts"], rules,
      });
      expect(roSkip.ok).toBe(true);
      expect(roSkip.ran).toEqual([]);
      const noBashSkip = runProjectFastVerifyChecks({
        cwd, role: noBashWritableRole, verdict: "ready", isProjectTrusted: true,
        baselineSnapshot: snapshotWorkspace(cwd), observedCalls: [], changedPaths: ["src/a.ts"], rules,
      });
      expect(noBashSkip.ok).toBe(true);
      expect(noBashSkip.ran).toEqual([]);

      // 3. Deduplication: passing bash matching command + only read after -> skipped without re-running!
      const alreadyCalls: ObservedToolCall[] = [
        { toolCallId: "c1", toolName: "edit", isError: false, touchedPaths: ["src/a.ts"], timestamp: new Date().toISOString() },
        {
          toolCallId: "c2", toolName: "bash", isError: false, executionOutcome: "ok", exitCode: 0,
          command: "echo CHECK_RAN >> .fv-log && echo extra", touchedPaths: [], timestamp: new Date().toISOString(),
        },
        { toolCallId: "c3", toolName: "read", isError: false, touchedPaths: ["src/a.ts"], timestamp: new Date().toISOString() },
      ];
      const deduped = runProjectFastVerifyChecks({
        cwd, role: devRole, verdict: "ready", isProjectTrusted: true,
        baselineSnapshot: snapshotWorkspace(cwd), observedCalls: alreadyCalls, changedPaths: ["src/a.ts"], rules,
      });
      expect(deduped.ok).toBe(true);
      expect(deduped.ran).toHaveLength(1);
      expect(deduped.ran[0]!.skippedAlreadyVerified).toBe(true);

      // 4. Invalidation: edit AFTER passing bash forces a real execution!
      const staleCalls: ObservedToolCall[] = [
        ...alreadyCalls,
        { toolCallId: "c4", toolName: "edit", isError: false, touchedPaths: ["src/a.ts"], timestamp: new Date().toISOString() },
      ];
      const rerun = runProjectFastVerifyChecks({
        cwd, role: devRole, verdict: "ready", isProjectTrusted: true,
        baselineSnapshot: snapshotWorkspace(cwd), observedCalls: staleCalls, changedPaths: ["src/a.ts"], rules,
      });
      expect(rerun.ok).toBe(true);
      expect(rerun.ran).toHaveLength(1);
      expect(rerun.ran[0]!.skippedAlreadyVerified).toBeUndefined();
      expect(readFileSync(path.join(cwd, ".fv-log"), "utf8").trim()).toBe("CHECK_RAN");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("warm specialist session rejects ready handoff on fast-verify failure and succeeds after in-place fix", async () => {
    const cwd = makeTempDir("phase90-fv-e2e-");
    const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
    const roles = loadRoles(cwd);
    try {
      mkdirSync(path.join(cwd, ".omp"), { recursive: true });
      writeFileSync(path.join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: {
          "omp-enhance": {
            fastVerifyCommands: [
              { id: "marker-check", when: ["**/*.txt"], command: 'grep -q "READY_OK" deliverable.txt' },
            ],
          },
        },
      }), "utf8");

      let handoffTool: any = null;
      let firstHandoffRes: any = null;
      const session = {
        messages: [],
        async prompt() {
          // First attempt: writes incomplete content and calls enhance_handoff(verdict="ready").
          writeFileSync(path.join(cwd, "deliverable.txt"), "BROKEN_DRAFT\n", "utf8");
          firstHandoffRes = await handoffTool.execute("ho-1", {
            verdict: "ready",
            summary: "Wrote deliverable.txt",
            artifactPaths: ["deliverable.txt"],
            verifiedFacts: [{ claim: "Created deliverable.txt", evidenceRef: "deliverable.txt" }],
          });
          // Second attempt: fixes deliverable.txt in-place and retries enhance_handoff(verdict="ready").
          writeFileSync(path.join(cwd, "deliverable.txt"), "READY_OK\n", "utf8");
          await handoffTool.execute("ho-2", {
            verdict: "ready",
            summary: "Fixed deliverable.txt to satisfy marker-check",
            artifactPaths: ["deliverable.txt"],
            verifiedFacts: [{ claim: "deliverable.txt passes marker-check", evidenceRef: "deliverable.txt" }],
          });
        },
        dispose() {}, steer() {}, abort() {}, getLastAssistantText: () => "", getLastAssistantMessage: () => null,
      };
      const pi = {
        getAllTools: () => [{ name: "read" }, { name: "write" }, { name: "edit" }, { name: "bash" }],
        pi: {
          settings: {},
          async createAgentSession(cfg: any) {
            handoffTool = cfg.customTools.find((t: any) => t.name === "enhance_handoff");
            return { session };
          },
        },
      };
      const mandate = store.upsertMandate({ goal: "Produce verified deliverable.txt" });
      const runner = createOmpRoleSessionRunner(pi, { cwd, modelRegistry: {} }, undefined, roles, 0, true);
      const outcome = await runner.runRoleTurn({
        cwd, store, role: roles.get("dev")!, mandate, epistemicItems: [], upstreamHandoff: null, toTarget: "user",
        conditioningPrompt: "Role: dev\nStance:\n", taskPrompt: "Produce deliverable.txt",
        beforeSnapshot: snapshotWorkspace(cwd),
      });
      expect(outcome.envelope?.verdict).toBe("ready");
      expect(firstHandoffRes?.isError).toBe(true);
      const errJson = JSON.parse(firstHandoffRes.content[0].text);
      expect(errJson.error).toContain('Project fast-verify "marker-check"');
      expect(errJson.nextAction).toBe(buildHandoffErrorHint(errJson.error));
      expect(errJson.nextAction).toContain("fast-verify");
      // The passing fast-verify run is recorded as real observed execution evidence.
      expect(outcome.observedCalls.some((c) => c.toolName === "bash" && !c.isError && c.command?.includes("READY_OK"))).toBe(true);
    } finally {
      store.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

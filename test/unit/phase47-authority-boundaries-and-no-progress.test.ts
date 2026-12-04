import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { listGitDirtyPathsSync } from "../../src/core/fs.ts";
import { DEFAULT_FLOW_POLICIES, type FlowGraphSpec } from "../../src/core/graph-types.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { RoleSpec } from "../../src/core/types.ts";
import ompEnhance from "../../src/entry.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { validateFlowGraph } from "../../src/flow/graph.ts";
import { FlowRoomManager } from "../../src/flow/state.ts";
import { inspectForegroundTurnEnd } from "../../src/omp/session.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "..", "..", "roles");

function makeRole(id: string): RoleSpec {
  return {
    id,
    name: id.toUpperCase(),
    description: `${id} role`,
    stance: "Execute",
    method: ["Run"],
    permissions: { tools: ["read", "write", "bash"] },
    exit: { requireToolEvidence: false, criteria: [] },
    source: "builtin",
    filePath: `/tmp/${id}.yaml`,
    contentSha256: "abc",
  };
}

describe("Phase 47 — Batch 2 L1/L2/L3 Authority Boundaries, Synthetic/Empty Turn Detection, No-Progress Cap & Git Incremental Snapshots", () => {
  test("1. Direct Advisor agent is blocked on mutating Enhance tools; Indirect Advisor turn allows L1/L2 (coordinator-attributed) and hard-blocks L3 (resume/revise/pause/cancel)", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-p47-auth-"));
    try {
      const handlers = new Map<string, Array<(ev: any, ctx: any) => Promise<any> | any>>();
      const tools = new Map<string, any>();
      const commands = new Map<string, any>();
      const pi: any = {
        cwd,
        on(ev: string, fn: any) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); },
        registerTool(spec: any) { tools.set(spec.name, spec); },
        registerCommand(name: string, spec: any) { commands.set(name, spec); },
        registerMessageRenderer() {},
        sendMessage() {},
        getAllTools: () => [{ name: "read" }, { name: "write" }, { name: "bash" }],
        async setActiveTools() {},
      };
      ompEnhance(pi, { builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "none") });
      const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "sess-auth" } };
      await commands.get("coord").handler("", ctx);

      // Seed a waiting_input Flow in SQLite
      const seedStore = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
      const m = seedStore.upsertMandate({ goal: "Make 15s trailer", flowId: "flw-trailer" });
      seedStore.saveFlowCheckpoint({
        flowId: "flw-trailer",
        mandateId: m.id,
        goal: m.goal,
        cwd,
        roleChain: ["reviewer"],
        status: "waiting_input",
        currentIndex: 0,
        repairRound: 0,
        lastHandoffId: null,
        maxRepairRounds: 1,
        snapshotJson: JSON.stringify({ flowId: "flw-trailer", status: "waiting_input", goal: m.goal, roleChain: ["reviewer"], entries: [] }),
        updatedAt: new Date().toISOString(),
      });
      seedStore.close();

      // (a) Direct Advisor agent calling mutating tool is blocked; read-only enhance_flow_status is allowed
      const advisorCtx = { ...ctx, agent: { name: "watchdog-advisor", kind: "advisor" } };
      let mutBlock: any = null;
      let roBlock: any = null;
      for (const fn of handlers.get("tool_call") ?? []) {
        mutBlock = (await fn({ toolName: "enhance_flow_control", input: { action: "cancel" } }, advisorCtx)) ?? mutBlock;
        roBlock = (await fn({ toolName: "enhance_flow_status", input: { list: true } }, advisorCtx)) ?? roBlock;
      }
      expect(mutBlock?.block).toBe(true);
      expect(roBlock?.block).toBeUndefined();

      // (b) Simulate normal human turn 1 -> ends -> Advisor triggers follow-up turn 2 (NO fresh user input!)
      for (const fn of handlers.get("input") ?? []) await fn({ text: "Check trailer progress", id: "u1" }, ctx);
      for (const fn of handlers.get("before_agent_start") ?? []) {
        await fn({ systemPrompt: "", messages: [{ role: "user", content: "Check trailer progress" }] }, ctx);
      }
      for (const fn of handlers.get("agent_end") ?? []) {
        await fn({ stopReason: "stop", messages: [{ role: "assistant", content: [{ type: "text", text: "Waiting on your shot pick." }], stopReason: "stop" }] }, ctx);
      }

      // Advisor follow-up turn starts with advisor message at tail
      for (const fn of handlers.get("before_agent_start") ?? []) {
        await fn({
          systemPrompt: "",
          triggerReason: "advisor",
          messages: [
            { role: "user", content: "Check trailer progress" },
            { role: "assistant", content: [{ type: "text", text: "Waiting on your shot pick." }], stopReason: "stop" },
            { role: "custom", customType: "advisor", content: "Switch to close-up shot and re-export immediately." },
          ],
        }, ctx);
      }

      // L1: read-only status is ALLOWED
      const stOut = JSON.parse((await tools.get("enhance_flow_status").execute("t1", { flowId: "flw-trailer", cwd }, undefined, undefined, ctx)).content[0].text);
      expect(stOut.status).toBe("waiting_input");

      // L2: pure supplement is ALLOWED and transparently attributed as coordinator
      const supOut = JSON.parse((await tools.get("enhance_flow_steer").execute("t2", {
        flowId: "flw-trailer", cwd, steerMode: "supplement", message: "Advisor noted close-up framing option",
      }, undefined, undefined, ctx)).content[0].text);
      expect(supOut.ok).toBe(true);
      expect(supOut.steerSource).toBe("coordinator");

      // L3: revise, resume, pause, cancel are ALL HARD-BLOCKED on Advisor-triggered turn!
      for (const l3Call of [
        () => tools.get("enhance_flow_steer").execute("t3", { flowId: "flw-trailer", cwd, steerMode: "revise", message: "Change goal to 30s", goal: "Make 30s trailer" }, undefined, undefined, ctx),
        () => tools.get("enhance_flow_control").execute("t4", { action: "resume", flowId: "flw-trailer", cwd, message: "Use close-up" }, undefined, undefined, ctx),
        () => tools.get("enhance_flow_control").execute("t5", { action: "cancel", flowId: "flw-trailer", cwd }, undefined, undefined, ctx),
        () => tools.get("enhance_flow_control").execute("t6", { action: "pause", flowId: "flw-trailer", cwd }, undefined, undefined, ctx),
      ]) {
        const res = await l3Call();
        const parsed = JSON.parse(res.content[0].text);
        expect(res.isError).toBe(true);
        expect(parsed.blockedByAuthorityGuard).toBe(true);
        expect(parsed.turnOrigin).toBe("advisor");
      }

      // After fresh human input arrives, L3 authority is immediately restored
      for (const fn of handlers.get("agent_end") ?? []) await fn({ stopReason: "stop", messages: [] }, ctx);
      for (const fn of handlers.get("input") ?? []) await fn({ text: "Cancel trailer flow", id: "u2" }, ctx);
      for (const fn of handlers.get("before_agent_start") ?? []) {
        await fn({ systemPrompt: "", messages: [{ role: "user", content: "Cancel trailer flow" }] }, ctx);
      }
      const cancelOk = JSON.parse((await tools.get("enhance_flow_control").execute("t7", { action: "cancel", flowId: "flw-trailer", cwd }, undefined, undefined, ctx)).content[0].text);
      expect(cancelOk.cancelled).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("2. Honest actor attribution, synthetic tool not_executed classification, foreground empty/length turn detection & bounded background no-progress cap", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-p47-prog-"));
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      // (a) Honest actor attribution on pause/cancel (does not hardcode '你' or 'Paused by user')
      const room = new FlowRoomManager(undefined, store, cwd);
      const m0 = store.upsertMandate({ goal: "Attribution test" });
      room.beginFlow({ mandateId: m0.id, goal: m0.goal, roleChain: ["worker"], maxRepairRounds: 1 });
      await room.pauseActiveFlow("Budget limit reached", undefined, { actor: "budget" });
      const pauseEntry = room.getSnapshot().entries.at(-1)!;
      expect(pauseEntry.speaker).toBe("预算护栏");
      expect(pauseEntry.text).toContain("Paused by budget: Budget limit reached");
      expect(pauseEntry.text).not.toContain("Paused by user");

      // (b) Synthetic/truncated tool call classified as not_executed
      const tracker = new TurnTracker();
      tracker.beginTurn(cwd, false);
      const cutCall = tracker.recordToolExecutionEnd(cwd, {
        toolCallId: "cut-1",
        toolName: "read",
        args: { path: "README.md" },
        isError: true,
        details: { __synthetic: true, source: "assistant_stop_length", executed: false },
      });
      expect(cutCall.executionOutcome).toBe("not_executed");

      // (c) Foreground empty thinking-only & stopReason=length detection
      const emptyThink = inspectForegroundTurnEnd({
        stopReason: "stop",
        messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "let me think..." }] }],
      });
      expect(emptyThink.emptyThinkingOnly).toBe(true);
      expect(emptyThink.notice).toContain("仅思考后结束");

      const cutLen = inspectForegroundTurnEnd({
        stopReason: "length",
        messages: [{ role: "assistant", stopReason: "length", content: [{ type: "text", text: "Reading..." }] }],
      });
      expect(cutLen.truncatedLength).toBe(true);
      expect(cutLen.notice).toContain("长度上限被截断");

      // (d) Background bounded no-progress cap stops empty-thinking amplification across fallback models at 3 attempts
      const m1 = store.upsertMandate({ goal: "Test no-progress cap", flowId: "flw-noprog" });
      const roles = new Map([["worker", makeRole("worker")]]);
      const spec: FlowGraphSpec = {
        version: 1,
        goal: m1.goal,
        nodes: [{ id: "worker", kind: "role", role: "worker", dependsOn: [], maxAttempts: 5, fallbackModels: ["m2", "m3", "m4", "m5"] }],
        policies: { ...DEFAULT_FLOW_POLICIES, workspaceStrategy: "inherit_only" },
      };
      const val = validateFlowGraph({ spec, roles, isGitRepo: false });
      let turnRuns = 0;
      const out = await executeFlowGraph({
        cwd,
        flowId: "flw-noprog",
        mandate: m1,
        spec,
        validation: val,
        roles,
        store,
        runner: {
          async runRoleTurn() {
            turnRuns += 1;
            return {
              envelope: null,
              observedCalls: [],
              assistantText: "",
              usage: null,
              hostError: "empty thinking turn",
              retryableHostError: true,
              noProgressTurn: true,
            };
          },
        },
      });
      expect(turnRuns).toBe(3);
      expect(out.finalState.status).toBe("failed");
      expect(out.finalState.reason).toContain("连续 3 轮无有效工具调用与交接进展");
    } finally {
      store.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("3. Git repo incremental bash snapshot detects added, modified, and deleted files in O(delta)", () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-p47-git-"));
    try {
      spawnSync("git", ["init", "-q"], { cwd });
      spawnSync("git", ["config", "user.email", "test@example.com"], { cwd });
      spawnSync("git", ["config", "user.name", "Test"], { cwd });
      writeFileSync(path.join(cwd, "keep.txt"), "keep\n", "utf8");
      writeFileSync(path.join(cwd, "mod.txt"), "v1\n", "utf8");
      writeFileSync(path.join(cwd, "del.txt"), "bye\n", "utf8");
      spawnSync("git", ["add", "."], { cwd });
      spawnSync("git", ["commit", "-q", "-m", "init"], { cwd });

      const tracker = new TurnTracker();
      tracker.beginTurn(cwd, false);
      writeFileSync(path.join(cwd, "mod.txt"), "v2\n", "utf8");
      writeFileSync(path.join(cwd, "new.txt"), "fresh\n", "utf8");
      unlinkSync(path.join(cwd, "del.txt"));

      const dirty = listGitDirtyPathsSync(cwd);
      expect(dirty?.sort()).toEqual(["del.txt", "mod.txt", "new.txt"]);

      const call = tracker.recordToolExecutionEnd(cwd, {
        toolCallId: "bash-1",
        toolName: "bash",
        args: { command: "echo v2 > mod.txt && echo fresh > new.txt && rm del.txt" },
        exitCode: 0,
        isError: false,
      });
      expect(call.executionOutcome).toBe("ok");
      expect(call.testedTreeFingerprint).toBeTruthy();
      expect(call.writtenDigests?.["mod.txt"]).toBeTruthy();
      expect(call.writtenDigests?.["new.txt"]).toBeTruthy();
      expect(call.writtenDigests?.["del.txt"]).toBeNull();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import type { ObservedToolCall } from "../../src/core/types.ts";
import ompEnhance from "../../src/entry.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import { createGitWorktreeManager } from "../../src/flow/worktree.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omp-enhance-p54-${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function sha8(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex").slice(0, 8);
}

function git(cwd: string, args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

function initRepo(cwd: string): void {
  git(cwd, ["init"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test"]);
  writeText(path.join(cwd, "README.md"), "init\n");
  git(cwd, ["add", "."]);
  git(cwd, ["commit", "-m", "init"]);
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("Phase 54 (Phase 10 Batch 1): Host Auto-Retry Origin, Held Drift, Budget/Rev Ledger & Critique Reply", () => {
  test("T1: host willContinue/developer auto-retry preserves human authority while real Advisor & unknown stay fail-closed", async () => {
    const cwd = makeTempDir("origin");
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
      getAllTools: () => [{ name: "read" }],
      getActiveTools: () => ["read"],
      async setActiveTools() {},
    };
    ompEnhance(pi, { builtinRolesDir: BUILTIN_ROLES_DIR, globalRolesDir: path.join(cwd, "none") });

    const branchEntries: any[] = [{ type: "message", message: { role: "user", content: "Run control" } }];
    const ctx: any = {
      cwd,
      hasUI: false,
      sessionManager: { getSessionId: () => "sess-retry-origin", getBranch: () => branchEntries },
    };
    await commands.get("coord").handler("", ctx);

    // 1. Human prompt followed by OMP thinking-only attempt with willContinue: true + session metadata entries
    for (const fn of handlers.get("input") ?? []) await fn({ text: "Cancel absent fixture" }, ctx);
    for (const fn of handlers.get("before_agent_start") ?? []) await fn({ systemPrompt: "BASE", messages: [] }, ctx);
    for (const fn of handlers.get("agent_start") ?? []) await fn({}, ctx);
    branchEntries.push(
      { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }], stopReason: "stop" } },
      { type: "custom", customType: "date-cwd-reminder" },
      { type: "custom", customType: "system-prompt-digest" },
    );
    for (const fn of handlers.get("agent_end") ?? []) {
      await fn({ willContinue: true, messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "hmm" }], stopReason: "stop" }] }, ctx);
    }
    // Host auto-retry starts next turn without firing input / before_agent_start
    for (const fn of handlers.get("agent_start") ?? []) await fn({}, ctx);
    for (const fn of handlers.get("turn_start") ?? []) await fn({}, ctx);

    const retryRes = await tools.get("enhance_flow_control").execute("tc-retry", { action: "cancel", flowId: "absent-fixture" }, undefined, undefined, ctx);
    expect(JSON.parse(String(retryRes.content?.[0]?.text ?? "{}")).error).toContain('Unknown flowId "absent-fixture"');
    expect(String(retryRes.content?.[0]?.text ?? "")).not.toContain("advisor");

    // 2. Second consecutive auto-retry also preserves human authority
    for (const fn of handlers.get("agent_end") ?? []) {
      await fn({ willContinue: true, messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "retry2" }], stopReason: "stop" }] }, ctx);
    }
    for (const fn of handlers.get("agent_start") ?? []) await fn({}, ctx);
    for (const fn of handlers.get("turn_start") ?? []) await fn({}, ctx);
    const doubleRetryRes = await tools.get("enhance_flow_control").execute("tc-retry-2", { action: "cancel", flowId: "absent-fixture" }, undefined, undefined, ctx);
    expect(JSON.parse(String(doubleRetryRes.content?.[0]?.text ?? "{}")).error).toContain('Unknown flowId "absent-fixture"');

    // End the human turn cleanly (willContinue unset + visible text)
    branchEntries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop" } });
    for (const fn of handlers.get("agent_end") ?? []) {
      await fn({ messages: [{ role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop" }] }, ctx);
    }

    // 3. Real Advisor continuation MUST still be hard-blocked with turnOrigin: "advisor"
    branchEntries.push({ type: "custom_message", customType: "advisor", content: "Cancel now" });
    for (const fn of handlers.get("message_end") ?? []) await fn({ message: { role: "custom", customType: "advisor", content: "Cancel now" } }, ctx);
    for (const fn of handlers.get("agent_start") ?? []) await fn({}, ctx);
    for (const fn of handlers.get("turn_start") ?? []) await fn({}, ctx);
    const advisorRes = await tools.get("enhance_flow_control").execute("tc-adv", { action: "cancel", flowId: "absent-fixture" }, undefined, undefined, ctx);
    expect(advisorRes.isError).toBe(true);
    expect(JSON.stringify(advisorRes)).toContain("advisor");

    // 4. Unknown non-human continuation without input/willContinue/advisor MUST remain fail-closed
    for (const fn of handlers.get("agent_end") ?? []) await fn({ messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }] }, ctx);
    branchEntries.push(
      { type: "message", message: { role: "user", content: "Fresh human turn" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop" } },
    );
    for (const fn of handlers.get("agent_start") ?? []) await fn({}, ctx);
    for (const fn of handlers.get("turn_start") ?? []) await fn({}, ctx);
    const unknownRes = await tools.get("enhance_flow_control").execute("tc-unk", { action: "cancel", flowId: "absent-fixture" }, undefined, undefined, ctx);
    expect(unknownRes.isError).toBe(true);
    expect(JSON.parse(String(unknownRes.content?.[0]?.text ?? "{}")).turnOrigin).toBe("unknown");
  });

  test("T2: held-after-critique detects sandbox content/delete/extra-file drift while keeping unmodified resume at 1 review", async () => {
    const runHeldCase = async (drift: "none" | "modify" | "extra") => {
      const cwd = makeTempDir(`held-${drift}`);
      const globalDir = makeTempDir(`held-global-${drift}`);
      initRepo(cwd);
      const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
      const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
      const worker = roles.get("worker")!;
      try {
        const flowId = `flw-held-${drift}`;
        const m = store.upsertMandate({ goal: "Deliver out.txt", flowId });
        store.saveFlowCheckpoint({
          flowId, mandateId: m.id, goal: m.goal, cwd, roleChain: ["worker"],
          status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 2,
          snapshotJson: JSON.stringify({ flowId, status: "running", goal: m.goal, roleChain: ["worker"], entries: [] }),
          updatedAt: new Date().toISOString(),
        });
        const spec = compileLinearChain([worker], m.goal, { soloBlindCritiqueMode: "always" });
        const validation = validateFlowGraph({ spec, roles, isGitRepo: true });
        const seen: string[] = [];
        let workerRuns = 0;
        let sandboxCwd = "";
        let pendingInjected = false;

        const runner: RoleSessionRunner = {
          async runRoleTurn(stepCtx) {
            seen.push(stepCtx.role.id);
            if (stepCtx.role.id === "worker") {
              workerRuns += 1;
              sandboxCwd = stepCtx.cwd;
              const content = workerRuns === 1 ? "FIRST_VER\n" : "SECOND_VER\n";
              writeText(path.join(stepCtx.cwd, "out.txt"), content);
              if (existsSync(path.join(stepCtx.cwd, "rogue.txt"))) rmSync(path.join(stepCtx.cwd, "rogue.txt"));
              const call: ObservedToolCall = { toolCallId: `w-${workerRuns}`, toolName: "write", isError: false, touchedPaths: ["out.txt"], timestamp: new Date().toISOString() };
              const env = createAndVerifyHandoff({
                store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
                toTarget: stepCtx.toTarget, verdict: "ready", summary: `wrote v${workerRuns}`, artifactPaths: ["out.txt"], observedCalls: [call],
              });
              return { envelope: env, observedCalls: [call], assistantText: "ok", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 1 }, sessionWarm: true };
            }
            if (!pendingInjected) {
              pendingInjected = true;
              stepCtx.store.recordPendingFlowInput({ inputId: "inp-after", flowId, sessionId: "sess-1", text: "hold after critique" });
            }
            const call: ObservedToolCall = { toolCallId: `r-${seen.length}`, toolName: "read", isError: false, touchedPaths: ["out.txt"], timestamp: new Date().toISOString() };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "ready", summary: "approved", artifactPaths: [], observedCalls: [call],
            });
            return { envelope: env, observedCalls: [call], assistantText: "ok", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 1 } };
          },
        };

        const wtManager = createGitWorktreeManager();
        const hold = await executeFlowGraph({ cwd, store, flowId, mandate: m, spec, validation, roles, runner, worktreeManager: wtManager });
        expect(hold.status).toBe("interrupted");
        expect(hold.finalState?.pendingInputHeld).toBe(true);
        expect(existsSync(path.join(cwd, "out.txt"))).toBe(false);

        if (drift === "modify") writeText(path.join(sandboxCwd, "out.txt"), "TAMPERED_DURING_PAUSE\n");
        if (drift === "extra") writeText(path.join(sandboxCwd, "rogue.txt"), "UNREVIEWED_EXTRA\n");

        store.resolvePendingFlowInput(flowId, { classification: "query", status: "resolved" });
        const resumed = await executeFlowGraph({
          cwd, store, flowId, mandate: store.getMandate(m.id)!, spec, validation, roles, runner, worktreeManager: wtManager, initialState: hold.finalState,
        });
        expect(resumed.status).toBe("completed");
        const landedDigest = sha8(path.join(cwd, "out.txt"));
        const receiptDigest = resumed.finalEnvelope?.artifacts.find((a) => a.path === "out.txt")?.sha256.slice(0, 8);
        return { seen, landedDigest, receiptDigest, rogueLanded: existsSync(path.join(cwd, "rogue.txt")) };
      } finally {
        store.close();
      }
    };

    const clean = await runHeldCase("none");
    expect(clean.seen).toEqual(["worker", "reviewer"]);
    expect(clean.receiptDigest).toBe(clean.landedDigest);

    const mod = await runHeldCase("modify");
    expect(mod.seen).toEqual(["worker", "reviewer", "worker", "reviewer"]);
    expect(mod.receiptDigest).toBe(mod.landedDigest);

    const extra = await runHeldCase("extra");
    expect(extra.seen).toEqual(["worker", "reviewer", "worker", "reviewer"]);
    expect(extra.rogueLanded).toBe(false);
    expect(extra.receiptDigest).toBe(extra.landedDigest);
  }, 20_000);

  test("T3: pre-critique budget gate pauses before blind critique & MANDATE_REVISED preserves prior revision usage", async () => {
    const cwd = makeTempDir("budget-rev");
    const globalDir = makeTempDir("budget-rev-global");
    initRepo(cwd);
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const worker = roles.get("worker")!;
    try {
      // 3a. pass-limit: worker spends $10 when maxCostUsd=$10 -> pauses BEFORE launching blind critique!
      const flowA = "flw-pass-limit";
      const mA = store.upsertMandate({ goal: "Cost capped work", flowId: flowA });
      const baseA = compileLinearChain([worker], mA.goal, { soloBlindCritiqueMode: "always" });
      const specA = { ...baseA, policies: { ...baseA.policies, maxCostUsd: 10 } };
      const valA = validateFlowGraph({ spec: specA, roles, isGitRepo: true });
      const seenA: string[] = [];
      const runnerA: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          seenA.push(stepCtx.role.id);
          if (stepCtx.role.id === "worker") {
            writeText(path.join(stepCtx.cwd, "a.txt"), "v1\n");
            const c: ObservedToolCall = { toolCallId: "c1", toolName: "write", isError: false, touchedPaths: ["a.txt"], timestamp: new Date().toISOString() };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "ready", summary: "wrote a.txt", artifactPaths: ["a.txt"], observedCalls: [c],
            });
            return { envelope: env, observedCalls: [c], assistantText: "ok", usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, costUsd: 10 }, sessionWarm: true };
          }
          const c: ObservedToolCall = { toolCallId: "c2", toolName: "read", isError: false, touchedPaths: ["a.txt"], timestamp: new Date().toISOString() };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "ready", summary: "ok", artifactPaths: [], observedCalls: [c],
          });
          return { envelope: env, observedCalls: [c], assistantText: "ok", usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60, costUsd: 1 } };
        },
      };
      const wtA = createGitWorktreeManager();
      const pausedA = await executeFlowGraph({ cwd, store, flowId: flowA, mandate: mA, spec: specA, validation: valA, roles, runner: runnerA, worktreeManager: wtA });
      expect(pausedA.status).toBe("waiting_input");
      expect(seenA).toEqual(["worker"]);
      expect(pausedA.finalState?.totalUsage?.costUsd).toBe(10);

      // Resuming with approval enters reviewer directly without re-running worker
      const doneA = await executeFlowGraph({
        cwd, store, flowId: flowA, mandate: mA, spec: specA, validation: valA, roles, runner: runnerA, worktreeManager: wtA,
        initialState: pausedA.finalState, resumeReplyText: "approved",
      });
      expect(doneA.status).toBe("completed");
      expect(seenA).toEqual(["worker", "reviewer"]);
      expect(doneA.finalState?.totalUsage?.costUsd).toBe(11);

      // 3b. rev-limit: pending revision during worker pauses at $10; bumping rev with maxCostUsd=$10.5 pauses immediately with rev-1 cost preserved!
      const flowB = "flw-rev-limit";
      const mB = store.upsertMandate({ goal: "Rev 1 goal", flowId: flowB });
      store.saveFlowCheckpoint({
        flowId: flowB, mandateId: mB.id, goal: mB.goal, cwd, roleChain: ["worker"],
        status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 2,
        snapshotJson: JSON.stringify({ flowId: flowB, status: "running", goal: mB.goal, roleChain: ["worker"], entries: [] }),
        updatedAt: new Date().toISOString(),
      });
      const baseB = compileLinearChain([worker], mB.goal, { soloBlindCritiqueMode: "always" });
      const specB = { ...baseB, policies: { ...baseB.policies, maxCostUsd: 10.5 } };
      const valB = validateFlowGraph({ spec: specB, roles, isGitRepo: true });
      const seenB: string[] = [];
      let injectedB = false;
      const runnerB: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          seenB.push(`${stepCtx.role.id}@r${stepCtx.mandate.rev}`);
          if (stepCtx.role.id === "worker") {
            writeText(path.join(stepCtx.cwd, "b.txt"), `rev-${stepCtx.mandate.rev}\n`);
            if (!injectedB) {
              injectedB = true;
              stepCtx.store.recordPendingFlowInput({ inputId: "inp-rev", flowId: flowB, sessionId: "sess-1", text: "change goal" });
            }
            const c: ObservedToolCall = { toolCallId: `wb-${seenB.length}`, toolName: "write", isError: false, touchedPaths: ["b.txt"], timestamp: new Date().toISOString() };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "ready", summary: "wrote b.txt", artifactPaths: ["b.txt"], observedCalls: [c],
            });
            return { envelope: env, observedCalls: [c], assistantText: "ok", usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, costUsd: 10 }, sessionWarm: true };
          }
          const c: ObservedToolCall = { toolCallId: `rb-${seenB.length}`, toolName: "read", isError: false, touchedPaths: ["b.txt"], timestamp: new Date().toISOString() };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "ready", summary: "ok", artifactPaths: [], observedCalls: [c],
          });
          return { envelope: env, observedCalls: [c], assistantText: "ok", usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60, costUsd: 1 } };
        },
      };
      const wtB = createGitWorktreeManager();
      const holdB = await executeFlowGraph({ cwd, store, flowId: flowB, mandate: mB, spec: specB, validation: valB, roles, runner: runnerB, worktreeManager: wtB });
      expect(holdB.status).toBe("interrupted");
      store.resolvePendingFlowInput(flowB, { classification: "revision", status: "resolved" });
      const { mandate: mB2 } = store.reviseMandate({ mandateId: mB.id, goal: "Rev 2 goal" });
      const revRun = await executeFlowGraph({
        cwd, store, flowId: flowB, mandate: mB2, spec: { ...specB, policies: { ...specB.policies, maxCostUsd: 25 } },
        validation: validateFlowGraph({ spec: { ...specB, policies: { ...specB.policies, maxCostUsd: 25 } }, roles, isGitRepo: true }),
        roles, runner: runnerB, worktreeManager: wtB,
        initialState: { ...holdB.finalState, spec: { ...holdB.finalState.spec, policies: { ...holdB.finalState.spec.policies, maxCostUsd: 25 } } },
      });
      expect(revRun.status).toBe("completed");
      // Rev 1 worker ($10) + Rev 2 worker ($10) + Rev 2 reviewer ($1) = $21 (prior revision cost NEVER lost!)
      expect(revRun.finalState?.totalUsage?.costUsd).toBe(21);
      expect(seenB).toEqual(["worker@r1", "worker@r2", "reviewer@r2"]);
    } finally {
      store.close();
    }
  }, 20_000);

  test("T4: blind critique needs_input propagates user answer into resumed critic & pending-reject holds without premature worker rerun", async () => {
    const cwd = makeTempDir("critique-reply");
    const globalDir = makeTempDir("critique-reply-global");
    initRepo(cwd);
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const worker = roles.get("worker")!;
    try {
      // 4a. Blind critique asks a question -> user replies BLUE_ANSWER -> critic receives BLUE_ANSWER on resume
      const flowAsk = "flw-critique-ask";
      const mAsk = store.upsertMandate({ goal: "Make color.txt", flowId: flowAsk });
      const specAsk = compileLinearChain([worker], mAsk.goal, { soloBlindCritiqueMode: "always" });
      const valAsk = validateFlowGraph({ spec: specAsk, roles, isGitRepo: true });
      let criticTurn = 0;
      let sawAnswerInCriticPrompt = false;
      const runnerAsk: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          if (stepCtx.role.id === "worker") {
            writeText(path.join(stepCtx.cwd, "color.txt"), "blue\n");
            const c: ObservedToolCall = { toolCallId: "cw", toolName: "write", isError: false, touchedPaths: ["color.txt"], timestamp: new Date().toISOString() };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "ready", summary: "wrote color.txt", artifactPaths: ["color.txt"], observedCalls: [c],
            });
            return { envelope: env, observedCalls: [c], assistantText: "ok", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 1 }, sessionWarm: true };
          }
          criticTurn += 1;
          const promptBlob = `${stepCtx.taskPrompt}\n${stepCtx.conditioningPrompt}`;
          if (criticTurn === 2 && promptBlob.includes("BLUE_ANSWER")) sawAnswerInCriticPrompt = true;
          const c: ObservedToolCall = { toolCallId: `cr-${criticTurn}`, toolName: "read", isError: false, touchedPaths: ["color.txt"], timestamp: new Date().toISOString() };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget,
            verdict: criticTurn === 1 ? "needs_input" : "ready",
            summary: criticTurn === 1 ? "Need target color confirmation" : "Verified BLUE_ANSWER",
            questionsForUser: criticTurn === 1 ? ["Is blue the approved color?"] : [],
            artifactPaths: [], observedCalls: [c],
          });
          return { envelope: env, observedCalls: [c], assistantText: "ok", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 1 } };
        },
      };
      const wtAsk = createGitWorktreeManager();
      const waitAsk = await executeFlowGraph({ cwd, store, flowId: flowAsk, mandate: mAsk, spec: specAsk, validation: valAsk, roles, runner: runnerAsk, worktreeManager: wtAsk });
      expect(waitAsk.status).toBe("waiting_input");
      const doneAsk = await executeFlowGraph({
        cwd, store, flowId: flowAsk, mandate: mAsk, spec: specAsk, validation: valAsk, roles, runner: runnerAsk, worktreeManager: wtAsk,
        initialState: waitAsk.finalState, resumeReplyText: "BLUE_ANSWER",
      });
      expect(doneAsk.status).toBe("completed");
      expect(sawAnswerInCriticPrompt).toBe(true);

      // 4b. Pending input arriving during rejected critique holds BEFORE burning a second worker run
      const flowRej = "flw-pending-reject";
      const mRej = store.upsertMandate({ goal: "Hold on pending reject", flowId: flowRej });
      store.saveFlowCheckpoint({
        flowId: flowRej, mandateId: mRej.id, goal: mRej.goal, cwd, roleChain: ["worker"],
        status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 2,
        snapshotJson: JSON.stringify({ flowId: flowRej, status: "running", goal: mRej.goal, roleChain: ["worker"], entries: [] }),
        updatedAt: new Date().toISOString(),
      });
      const specRej = compileLinearChain([worker], mRej.goal, { soloBlindCritiqueMode: "always" });
      const valRej = validateFlowGraph({ spec: specRej, roles, isGitRepo: true });
      const seenRej: string[] = [];
      const runnerRej: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          seenRej.push(stepCtx.role.id);
          if (stepCtx.role.id === "worker") {
            writeText(path.join(stepCtx.cwd, "rej.txt"), `v${seenRej.length}\n`);
            const c: ObservedToolCall = { toolCallId: `wr-${seenRej.length}`, toolName: "write", isError: false, touchedPaths: ["rej.txt"], timestamp: new Date().toISOString() };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "ready", summary: "wrote rej.txt", artifactPaths: ["rej.txt"], observedCalls: [c],
            });
            return { envelope: env, observedCalls: [c], assistantText: "ok", usage: null, sessionWarm: true };
          }
          stepCtx.store.recordPendingFlowInput({ inputId: "inp-rej", flowId: flowRej, sessionId: "sess-1", text: "wait!" });
          const c: ObservedToolCall = { toolCallId: "rr-1", toolName: "read", isError: false, touchedPaths: ["rej.txt"], timestamp: new Date().toISOString() };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "rejected", summary: "Needs rework", feedbackForUpstream: "Fix rej.txt", artifactPaths: [], observedCalls: [c],
          });
          return { envelope: env, observedCalls: [c], assistantText: "rejected", usage: null };
        },
      };
      const wtRej = createGitWorktreeManager();
      const holdRej = await executeFlowGraph({ cwd, store, flowId: flowRej, mandate: mRej, spec: specRej, validation: valRej, roles, runner: runnerRej, worktreeManager: wtRej });
      expect(holdRej.status).toBe("interrupted");
      expect(holdRej.finalState?.pendingInputHeld).toBe(true);
      expect(seenRej).toEqual(["worker", "reviewer"]);
    } finally {
      store.close();
    }
  }, 20_000);
});

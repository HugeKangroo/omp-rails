import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, RoleSpec } from "../../src/core/types.ts";
import { isNodeValidlyReused } from "../../src/flow/board.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createInitialFlowState } from "../../src/flow/machine.ts";
import { aggregatePendingVerification } from "../../src/flow/verification-ledger.ts";
import { createGitWorktreeManager } from "../../src/flow/worktree.ts";
import { isLocalHostCommand } from "../../src/omp/flow-input-sync.ts";
import { attachHostRetryShortcut } from "../../src/omp/host-shortcuts.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { SessionBaselineManager } from "../../src/omp/session-baseline.ts";
import { ForegroundTurns } from "../../src/omp/turn-origin.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import { withEnhanceOverlayScope } from "../../src/ui/kit.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("phase100 Route A Batch 3: host timing, input sync, baselines, reuse & ledger", () => {
  test("local host slash commands never create orphaned flow_pending_inputs, and clarification Turn 1 resolves cleanly on Turn 2", () => {
    const cwd = makeTmp("omp-p100-input-");
    const branch: any[] = [];
    const sid = "sess-p100";
    const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => sid, getBranch: () => branch } };
    const hub = createWorkspaceHub({ cwd, getAllTools: () => [], getActiveTools: () => [] }, {
      pluginLockPath: path.join(cwd, "lock.json"),
      globalRolesDir: path.join(cwd, "none"),
      builtinRolesDir: BUILTIN_ROLES_DIR,
    });
    try {
      const ws = hub.getWorkspace(ctx);
      const mandate = ws.store.upsertMandate({ goal: "Ship feature", sessionId: sid });
      const flowId = ws.room.beginFlow({ mandateId: mandate.id, goal: mandate.goal, roleChain: ["worker"] });
      const queue = (id: string, text: string) =>
        hub.inputSync.onHostUserInput({ id, text }, ctx, () => ({ originWs: ws, allWorkspaces: [ws] }));

      // 1) Local host commands never enqueue pending holds.
      for (const cmd of ["/model gpt-5", "/compact", "/flow pause", "/pause --freeze", "/coord off", "/coord audit", "!git status"]) {
        expect(isLocalHostCommand(cmd)).toBe(true);
        queue(`cmd-${cmd}`, cmd);
      }
      expect(ws.store.listOpenPendingFlowInputs(flowId)).toEqual([]);

      // 2) Turn 1 asks a clarification question -> hold stays open as clarifying.
      queue("u-clarify", "改一下输出");
      branch.push({ type: "message", message: { role: "user", content: "改一下输出" } });
      hub.inputSync.observeHostTurnEvent(sid, "message_end", { message: { role: "user", content: "改一下输出" } }, ctx);
      hub.inputSync.onForegroundTurnEnd(sid, ctx, {
        messages: [
          { role: "user", content: "改一下输出" },
          { role: "assistant", content: "请问你想改成 JSON 还是 CSV？", stopReason: "stop" },
        ],
      });
      expect(ws.store.listOpenPendingFlowInputs(flowId).map((p) => p.inputId)).toEqual(["u-clarify"]);

      // 3) Turn 2 user replies "不用改了，只说明当前方案" and gets a clean human answer -> resolves Turn 1 clarifying hold too!
      queue("u-answer", "不用改了，只告诉我当前用了什么格式");
      branch.push({ type: "message", message: { role: "user", content: "不用改了，只告诉我当前用了什么格式" } });
      hub.inputSync.observeHostTurnEvent(sid, "message_end", { message: { role: "user", content: "不用改了，只告诉我当前用了什么格式" } }, ctx);
      hub.inputSync.onForegroundTurnEnd(sid, ctx, {
        messages: [
          { role: "user", content: "不用改了，只告诉我当前用了什么格式" },
          { role: "assistant", content: "当前方案输出标准 Markdown 报告，后台任务继续保持原方案执行。", stopReason: "stop" },
        ],
      });
      expect(ws.store.listOpenPendingFlowInputs(flowId)).toEqual([]);
    } finally {
      hub.disposeAll();
    }
  });

  test("pre-commit fresh human input overrides stale btw/extension tail, and omp-enhance-skill promotes to human", () => {
    const turns = new ForegroundTurns();
    const branch: any[] = [
      { type: "message", message: { role: "user", content: "first" } },
      { type: "message", message: { role: "custom", customType: "omp-enhance-btw", content: "side note" } },
    ];
    const ctx = { sessionManager: { getBranch: () => branch } };
    // Simulate btw turn finishing -> idle, branch STILL ends with omp-enhance-btw before next user msg commits.
    turns.message("s1", { role: "custom", customType: "omp-enhance-btw", content: "side note" }, ctx);
    turns.end("s1", { messages: [] }, ctx);

    // Fresh human input fires before_agent_start BEFORE OMP appends user message to branch!
    turns.start("s1", { prompt: "继续推进" }, ctx, { inputId: "uin-fresh", prompt: "继续推进" });
    expect(turns.isBtwTurn("s1")).toBe(false);
    expect(turns.origin("s1", ctx)).toBeNull();

    // Pre-commit unknown -> omp-enhance-skill promotes cleanly to human.
    turns.end("s1", { messages: [] }, ctx);
    turns.start("s1", {}, { sessionManager: { getBranch: () => [] } });
    expect(turns.origin("s1", { sessionManager: { getBranch: () => [] } })).toBe("unknown");
    turns.message("s1", { role: "custom", customType: "omp-enhance-skill", content: "run skill" }, { sessionManager: { getBranch: () => [] } });
    expect(turns.origin("s1", { sessionManager: { getBranch: () => [] } })).toBeNull();
  });

  test("SessionBaselineManager isolates sessions, restores baseModel on unresolved spec, and overlay scope guards F5 shortcut", async () => {
    const cwd = makeTmp("omp-p100-base-");
    const bm = new SessionBaselineManager();
    const mA = { provider: "openai", id: "gpt-a" };
    const mB = { provider: "openai", id: "gpt-b" };
    const mRole = { provider: "openai", id: "gpt-role" };
    let activeModel: any = mA;
    const setModelCalls: any[] = [];
    const pi: any = {
      getAllTools: () => [{ name: "read" }, { name: "write" }],
      getActiveTools: () => ["read", "write"],
      setActiveTools: async () => {},
      setModel: async (m: any) => { activeModel = m; setModelCalls.push(m); },
    };
    const mkRole = (model: string): RoleSpec => ({
      id: "r1", name: "R1", description: "", stance: "s", method: ["m"], model,
      permissions: { tools: ["read"] }, exit: { requireToolEvidence: false, criteria: [] },
      source: "builtin", filePath: "/tmp/r1.yaml", contentSha256: "x",
    });
    const ctxA = { model: mA, modelRegistry: { getAvailable: () => [mA, mB, mRole] } };
    const ctxB = { model: mB, modelRegistry: { getAvailable: () => [mA, mB, mRole] } };

    // Session A applies role with gpt-role.
    await bm.applyRoleOverrides("sess-A", mkRole("openai/gpt-role"), pi, ctxA);
    expect(activeModel).toEqual(mRole);

    // Switching to Session B with defaultRole=off MUST NOT overwrite Session B's model with Session A's baseModel!
    activeModel = mB;
    setModelCalls.length = 0;
    await bm.applyRoleOverrides("sess-B", null, pi, ctxB);
    expect(setModelCalls).toEqual([]);
    expect(activeModel).toEqual(mB);

    // Now apply gpt-role on Session B (base mB) -> switching to a role whose model fails to resolve MUST restore mB!
    await bm.applyRoleOverrides("sess-B", mkRole("openai/gpt-role"), pi, ctxB);
    expect(activeModel).toEqual(mRole);
    await bm.applyRoleOverrides("sess-B", mkRole("openai/missing-model"), pi, { ...ctxB, model: mRole });
    expect(activeModel).toEqual(mB);

    // Overlay scope suppresses host F5 shortcut even when onTerminalInput fires raw \x1b[15~.
    const hub = createWorkspaceHub({ cwd });
    try {
      const ws = hub.getWorkspace({ cwd });
      const m = ws.store.upsertMandate({ goal: "Paused task" });
      ws.store.saveFlowCheckpoint({
        flowId: "flw-p100", mandateId: m.id, goal: m.goal, cwd, roleChain: ["worker"],
        status: "interrupted", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
        snapshotJson: JSON.stringify({ flowId: "flw-p100", status: "interrupted", roleChain: ["worker"], stages: [], entries: [] }),
        updatedAt: new Date().toISOString(),
      });
      let termCb: ((data: string) => { consume?: boolean } | undefined) | null = null;
      const dispose = attachHostRetryShortcut(hub, {
        cwd, isIdle: () => true, sessionManager: { getSessionId: () => "s-f5", getBranch: () => [] },
        ui: { onTerminalInput: (fn: any) => { termCb = fn; return () => { termCb = null; }; }, notify: () => {} },
      });
      expect(termCb).not.toBeNull();
      await withEnhanceOverlayScope(async () => {
        expect(termCb!("\x1b[15~")).toBeUndefined();
      });
      dispose?.();
    } finally {
      hub.disposeAll();
    }
  });

  test("commit-backed reuse checks undefined, ledger blocks verifierId spoofing & sameObs self-clear, and merge preserves symlinks", async () => {
    const cwd = makeTmp("omp-p100-git-");
    const run = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    run(["init", "-q"]);
    run(["config", "user.name", "Test"]);
    run(["config", "user.email", "test@example.com"]);
    writeFileSync(path.join(cwd, "base.txt"), "base\n", "utf8");
    run(["add", "."]);
    run(["commit", "-q", "-m", "init"]);

    // 1) Commit-backed reuse works even when disk file is absent in main cwd!
    writeFileSync(path.join(cwd, "art.txt"), "hello-commit\n", "utf8");
    run(["add", "art.txt"]);
    run(["commit", "-q", "-m", "add art"]);
    const commitSha = run(["rev-parse", "HEAD"]);
    const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "none"), builtinRolesDir: BUILTIN_ROLES_DIR });
    const spec = compileLinearChain([roles.get("worker")!], "Produce art.txt");
    const val = validateFlowGraph({ spec, roles, isGitRepo: true });
    const st = createInitialFlowState({ flowId: "flw-reuse", mandateId: "m1", cwd, spec, validation: val, nowIso: new Date().toISOString() });
    const expectedSha = new Bun.CryptoHasher("sha256").update("hello-commit\n").digest("hex");
    rmSync(path.join(cwd, "art.txt")); // remove from disk so ONLY commitSha has it!
    st.nodes.worker!.commitSha = commitSha;
    st.reuseAttestations = [{ nodeId: "worker", fromRev: 1, toRev: 2, reason: "same artifact", artifactShas: { "art.txt": expectedSha } }];
    expect(isNodeValidlyReused(st, "worker", 2)).toBe(true);

    // 2) Verification ledger blocks worker spoofing verifierId="qa" AND sharing scenario="e2e" to clear QA failure!
    const baseEnv = {
      mandateId: "m1", mandateRev: 1, parentHandoffId: null, toTarget: "user",
      verdict: "ready" as const, summary: "ok", artifacts: [], verifiedFacts: [], openRisks: [],
      feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
    };
    const qaFail: HandoffEnvelope = {
      ...baseEnv, id: "ho-qa", fromRole: "qa", nodeId: "verify_api", isIndependentVerifier: true,
      verificationScope: {
        checked: [],
        checks: [{ id: "api_check", status: "failed", scenario: "e2e", verifierId: "verify_api", detail: "500 error" }],
      },
    };
    const workerSpoof: HandoffEnvelope = {
      ...baseEnv, id: "ho-w", fromRole: "worker", nodeId: "worker",
      verificationScope: {
        checked: ["api_check"],
        checks: [{ id: "api_check", status: "passed", scenario: "e2e", verifierId: "qa", supersedesCheckId: "api_check" }],
      },
    };
    const ledger = aggregatePendingVerification([qaFail, workerSpoof]);
    expect(ledger.failedChecks.some((c) => c.id === "api_check" && c.verifierId === "verify_api")).toBe(true);
    expect(ledger.checks.some((c) => c.id === "api_check" && c.verifierId === "qa" && c.status === "passed")).toBe(false);

    // 3) Auto-merge records dangling symlink as symlink artifact (not deleted).
    run(["checkout", "-q", "HEAD~1"]);
    const wt = createGitWorktreeManager();
    const w1 = await wt.prepareNodeWorktree({ cwd, flowId: "flw-sym", nodeId: "a" });
    const w2 = await wt.prepareNodeWorktree({ cwd, flowId: "flw-sym", nodeId: "b" });
    symlinkSync("nonexistent-target", path.join(w1.worktreePath, "link-a"));
    symlinkSync("nonexistent-target", path.join(w2.worktreePath, "link-a"));
    const c1 = await wt.prepareCandidateCommit({ worktreePath: w1.worktreePath, flowId: "flw-sym", nodeId: "a", summary: "sym a" });
    const c2 = await wt.prepareCandidateCommit({ worktreePath: w2.worktreePath, flowId: "flw-sym", nodeId: "b", summary: "sym b" });
    const merged = await wt.prepareMergeCandidate({
      cwd, flowId: "flw-sym", nodeId: "m", sourceRefs: { a: c1.commitRef, b: c2.commitRef },
    });
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(merged.mergedDeletedFiles ?? []).not.toContain("link-a");
      expect(merged.mergedArtifacts?.some((a) => a.path === "link-a" && a.digestKind === "symlink")).toBe(true);
    }
    await wt.cleanupFlowWorktrees(cwd, "flw-sym");
  });
});

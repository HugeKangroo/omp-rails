import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { EnhanceStore, ProjectBusyError } from "../../src/core/store.ts";
import { beginApply, directRef, flowRefPrefix } from "../../src/flow/change-refs.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { FlowRoomManager } from "../../src/flow/state.ts";
import { createGitWorktreeManager, undoFlowChanges } from "../../src/flow/worktree.ts";
import { resumeFlow } from "../../src/omp/flow-resume.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import type { ObservedToolCall } from "../../src/core/types.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}
function initRepo(dir: string): void {
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  writeFileSync(path.join(dir, "README.md"), "init\n", "utf8");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "init"]);
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("phase98 Route A Batch 1: first-class FLOW_PAUSE, unified project lock, crash recovery & corrupt cancel", () => {
  test("live pauseActiveFlow emits FLOW_PAUSE, retains Git worktree/refs and interrupted machine state, and resumes cleanly", async () => {
    const cwd = makeTmp("omp-p98-pause-");
    const globalDir = makeTmp("omp-p98-global-");
    initRepo(cwd);
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const worker = roles.get("worker")!;
    const room = new FlowRoomManager(undefined, store, cwd);
    const wt = createGitWorktreeManager();

    try {
      const m = store.upsertMandate({ goal: "Pause and preserve worktree", flowId: "flw-pause-wt" });
      const spec = compileLinearChain([worker], m.goal, { soloBlindCritiqueMode: "off" });
      const validation = validateFlowGraph({ spec, roles, isGitRepo: true });
      const flowId = room.beginFlow({ flowId: "flw-pause-wt", mandateId: m.id, goal: m.goal, roleChain: ["worker"] });
      let worktreeCwd = "";
      let turn = 0;

      const pausedResult = await executeFlowGraph({
        cwd, store, flowId, mandate: m, spec, validation, roles, worktreeManager: wt,
        signal: room.getAbortSignal(),
        observer: room.createObserver(),
        onStateChange: (st, opts) => room.setGraphState(st, opts),
        runner: {
          async runRoleTurn(stepCtx) {
            turn += 1;
            worktreeCwd = stepCtx.cwd;
            mkdirSync(path.join(stepCtx.cwd, "src"), { recursive: true });
            writeFileSync(path.join(stepCtx.cwd, "src/partial.ts"), "export const kept = 1;\n", "utf8");
            // Trigger live pause mid-stage!
            await room.pauseActiveFlow("Paused mid-stage by user");
            return { envelope: null, observedCalls: [], assistantText: "", usage: null, cancelledByUser: true };
          },
        },
      });
      room.finishFlow(pausedResult);

      expect(turn).toBe(1);
      expect(pausedResult.status).toBe("interrupted");
      expect(pausedResult.finalState?.status).toBe("interrupted");
      // Worktree, base ref, and partial file MUST survive pause!
      expect(existsSync(worktreeCwd)).toBe(true);
      expect(existsSync(path.join(worktreeCwd, "src/partial.ts"))).toBe(true);
      expect(directRef(cwd, flowRefPrefix(flowId) + "/base")).toBeTruthy();

      const savedCp = store.getFlowCheckpoint(flowId)!;
      expect(savedCp.status).toBe("interrupted");
      expect(JSON.parse(savedCp.machineStateJson!).status).toBe("interrupted");

      // Resume from checkpoint and deliver cleanly (including prior partial.ts)!
      const plan = room.resumeFlow(undefined, flowId);
      const resumedResult = await executeFlowGraph({
        cwd, store, flowId, mandate: m, spec, validation, roles, worktreeManager: wt,
        initialState: JSON.parse(savedCp.machineStateJson!),
        signal: room.getAbortSignal(),
        observer: room.createObserver(),
        onStateChange: (st, opts) => room.setGraphState(st, opts),
        runner: {
          async runRoleTurn(stepCtx) {
            expect(existsSync(path.join(stepCtx.cwd, "src/partial.ts"))).toBe(true);
            writeFileSync(path.join(stepCtx.cwd, "src/done.ts"), "export const done = 2;\n", "utf8");
            const call: ObservedToolCall = {
              toolCallId: "c-res", toolName: "write", isError: false,
              touchedPaths: ["src/done.ts"], timestamp: new Date().toISOString(),
            };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "ready", summary: "Finished after pause",
              artifactPaths: ["src/partial.ts", "src/done.ts"], observedCalls: [call],
              baselineSnapshot: stepCtx.beforeSnapshot,
              priorTurnChangedPaths: stepCtx.priorTurnChangedPaths,
              priorTurnDeletedPaths: stepCtx.priorTurnDeletedPaths,
            });
            return { envelope: env, observedCalls: [call], assistantText: "done", usage: null };
          },
        },
      });
      room.finishFlow(resumedResult);
      expect(plan.flowId).toBe(flowId);
      expect(resumedResult.status).toBe("completed");
      expect(readFileSync(path.join(cwd, "src/partial.ts"), "utf8")).toContain("kept = 1");
      expect(readFileSync(path.join(cwd, "src/done.ts"), "utf8")).toContain("done = 2");
    } finally {
      room.dispose();
      store.close();
    }
  }, 20_000);

  test("crash mid-publication (dead active_flow + applying undo receipt) blocks blind resume and lets /flow undo reclaim & restore", async () => {
    const cwd = makeTmp("omp-p98-crash-pub-");
    initRepo(cwd);
    const base = git(cwd, ["rev-parse", "HEAD"]);
    const baseIndex = git(cwd, ["write-tree"]);
    // Create a candidate commit changing README.md
    writeFileSync(path.join(cwd, "README.md"), "candidate-content\n", "utf8");
    git(cwd, ["add", "README.md"]);
    git(cwd, ["commit", "-m", "candidate"]);
    const after = git(cwd, ["rev-parse", "HEAD"]);
    git(cwd, ["reset", "--hard", base]);

    // Simulate crash mid-apply: main workspace modified, phase="applying" receipt written, SQLite has dead running active_flow!
    const flowId = "flw-crash-pub";
    beginApply(cwd, flowId, base, after, baseIndex);
    writeFileSync(path.join(cwd, "README.md"), "candidate-content\n", "utf8");

    const hub = createWorkspaceHub({ cwd });
    const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "sess-1" } };
    const ws = hub.getWorkspace(ctx);
    try {
      const m = ws.store.upsertMandate({ goal: "Publish safely", flowId });
      ws.store.saveFlowCheckpoint({
        flowId, mandateId: m.id, goal: m.goal, cwd, roleChain: ["worker"],
        status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
        snapshotJson: JSON.stringify({ flowId, status: "running", goal: m.goal, roleChain: ["worker"], entries: [], stages: [] }),
        ownerPid: 999999, ownerStartToken: "dead-owner", leaseToken: "tok-dead",
        updatedAt: new Date().toISOString(),
      });
      const db = new Database(ws.store.dbPath);
      db.query(
        "INSERT OR REPLACE INTO project_leases (lease_key, flow_id, owner_pid, owner_start_token, lease_token, acquired_at, heartbeat_at, expires_at) VALUES ('active_flow', ?, 999999, 'dead-owner', 'tok-dead', ?, ?, ?)",
      ).run(flowId, new Date(0).toISOString(), new Date(0).toISOString(), new Date(0).toISOString());
      db.close();

      // 1. Blind resume MUST be blocked while phase="applying" undo receipt is unresolved!
      await expect(resumeFlow({
        hub, originWs: ws, ctx, params: { flowId }, activeRole: null,
        source: { kind: "tool", nonHumanOrigin: null }, toolResult: (v) => v,
      })).rejects.toThrow(/未完成的主工作区写入记录/);

      // 2. /flow undo MUST auto-reclaim dead active_flow and restore README.md cleanly!
      const undone = undoFlowChanges(cwd, flowId);
      expect(undone.ok).toBe(true);
      expect(readFileSync(path.join(cwd, "README.md"), "utf8")).toBe("init\n");
      expect(ws.store.getFlowCheckpoint(flowId)?.status).toBe("interrupted");
    } finally {
      hub.disposeAll();
    }
  });

  test("corrupt snapshot_json and machine_state_json on a dead active Flow can always be cancelled and evicted", () => {
    const cwd = makeTmp("omp-p98-corrupt-");
    const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");
    const store = new EnhanceStore(dbPath);
    try {
      const m = store.upsertMandate({ goal: "Broken flow", flowId: "flw-broken" });
      store.saveFlowCheckpoint({
        flowId: "flw-broken", mandateId: m.id, goal: m.goal, cwd, roleChain: ["worker"],
        status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
        snapshotJson: JSON.stringify({ flowId: "flw-broken", status: "running", entries: [], stages: [] }),
        ownerPid: 999999, ownerStartToken: "dead",
        updatedAt: new Date().toISOString(),
      });
      const db = new Database(dbPath);
      db.query("UPDATE flow_runs SET snapshot_json = '{corrupt', machine_state_json = '{bad' WHERE flow_id = 'flw-broken'").run();
      db.close();

      // Cancelling must succeed (never deadlock the project!)
      const res = store.cancelFlowCheckpoint("flw-broken");
      expect(res.cancelled).toBe(true);
      expect(res.checkpoint?.status).toBe("cancelled");

      // And cross-mode lease acquisition enforces single-active-Flow mutex!
      const l1 = store.acquireScopedFlowLease("flw-1", "write_worktree");
      expect(() => store.acquireProjectFlowLease("flw-2")).toThrow(ProjectBusyError);
      expect(() => store.acquireScopedFlowLease("flw-3", "read")).toThrow(ProjectBusyError);
      store.releaseProjectFlowLease("flw-1", l1.leaseToken);
      expect(store.acquireProjectFlowLease("flw-2").leaseToken).toBeTruthy();
    } finally {
      store.close();
    }
  });
});

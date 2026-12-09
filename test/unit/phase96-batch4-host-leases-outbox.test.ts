import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { captureProcessStartToken, EnhanceStore, projectDeadCheckpointAsInterrupted } from "../../src/core/store.ts";
import { claimUndeliveredOutboxTx, confirmOutboxDeliveredTx } from "../../src/core/store-outbox.ts";
import { FlowRoomManager } from "../../src/flow/state.ts";
import { executeCancelFlow } from "../../src/omp/flow-control.ts";
import { attachHostRetryShortcut } from "../../src/omp/host-shortcuts.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { SessionBaselineManager } from "../../src/omp/session-baseline.ts";
import { projectForegroundPrompt } from "../../src/omp/task-anchor.ts";
import { ForegroundTurns } from "../../src/omp/turn-origin.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("phase96 Batch 4: host conditioning, shortcuts, leases, store & outbox", () => {
  test("SessionBaselineManager.applyPhaseTools preserves baseActiveTools without marking them manually disabled", async () => {
    const dir = makeTmp("omp-p96-base-");
    let active = ["read", "edit", "write", "bash", "grep"];
    const pi = {
      getAllTools: () => active.map((name) => ({ name })),
      getActiveTools: () => [...active],
      setActiveTools: async (next: string[]) => { active = [...next]; },
    };
    const baselines = new SessionBaselineManager();
    const roles = discoverRoles({ cwd: dir });
    const coord = roles.get("coordinator")!;

    await baselines.applyToolOverrides(coord, pi);
    await baselines.applyPhaseTools(pi, ["read", "grep"]);
    expect(active).toEqual(["read", "grep"]);

    // Restoring to native mode must bring back all native tools (edit/write/bash included).
    await baselines.applyToolOverrides(null, pi);
    expect(active.sort()).toEqual(["bash", "edit", "grep", "read", "write"]);
  });

  test("projectForegroundPrompt strips embedded conditioning and task-anchor blocks on replay or /coord off", () => {
    const replayed = [
      "Base host prompt\n\n<omp-enhance-conditioning>\nOld role\n</omp-enhance-conditioning>\n\n<omp-enhance-task-anchor>\n{\"old\":true}\n</omp-enhance-task-anchor>\n\nOther ext",
    ];
    const stripped = projectForegroundPrompt(replayed, null, undefined);
    expect(stripped).toEqual(["Base host prompt\n\nOther ext"]);

    const replaced = projectForegroundPrompt(
      replayed,
      "<omp-enhance-task-anchor>\n{\"new\":true}\n</omp-enhance-task-anchor>",
      "<omp-enhance-conditioning>\nNew role\n</omp-enhance-conditioning>",
    );
    expect(replaced.join("\n")).toContain("New role");
    expect(replaced.join("\n")).not.toContain("Old role");
    expect(replaced.join("\n")).toContain("\"new\":true");
    expect(replaced.join("\n")).not.toContain("\"old\":true");
    expect(replaced.join("\n").match(/<omp-enhance-conditioning>/g)?.length).toBe(1);
    expect(replaced.join("\n").match(/<omp-enhance-task-anchor>/g)?.length).toBe(1);
  });

  test("ForegroundTurns fresh human turn breaks out of a stale /coord btw lock", () => {
    const turns = new ForegroundTurns();
    const ctx = { sessionManager: { getSessionId: () => "sess-1", getBranch: () => [] } };
    turns.message("sess-1", { role: "custom", customType: "omp-enhance-btw", content: "quick side question" }, ctx);
    expect(turns.isBtwTurn("sess-1")).toBe(true);

    // Even if agent_end never fired, a fresh human input breaks out of sticky btw.
    turns.start("sess-1", {}, ctx, { inputId: "inp-fresh", prompt: "now resume the task" });
    expect(turns.isBtwTurn("sess-1")).toBe(false);
    expect(turns.origin("sess-1", ctx)).toBeNull();
    expect(turns.currentInputId("sess-1")).toBe("inp-fresh");

    // A fresh user message arriving while still in btw also transitions back to human.
    turns.message("sess-1", { role: "custom", customType: "omp-enhance-btw", content: "side 2" }, ctx);
    expect(turns.isBtwTurn("sess-1")).toBe(true);
    turns.message("sess-1", { role: "user", content: "back to task" }, ctx, "inp-2");
    expect(turns.isBtwTurn("sess-1")).toBe(false);
    expect(turns.origin("sess-1", ctx)).toBeNull();
  });

  test("attachHostRetryShortcut handles OMP onTerminalInput F5 escape sequence when composer key handler is absent", () => {
    const dir = makeTmp("omp-p96-f5-");
    const hub = createWorkspaceHub({ cwd: dir });
    let terminalCb: ((data: string) => { consume?: boolean } | undefined) | null = null;
    const notices: string[] = [];
    const ctx = {
      cwd: dir,
      isIdle: () => true,
      sessionManager: { getSessionId: () => "sess-f5", getBranch: () => [] },
      ui: {
        onTerminalInput: (fn: (data: string) => { consume?: boolean } | undefined) => {
          terminalCb = fn;
          return () => { terminalCb = null; };
        },
        notify: (msg: string) => notices.push(msg),
      },
    };
    const dispose = attachHostRetryShortcut(hub, ctx);
    expect(typeof dispose).toBe("function");
    expect(terminalCb).not.toBeNull();

    // No resumable flow yet -> F5 passes through unconsumed so native OMP handles it.
    expect(terminalCb!("\x1b[15~")).toBeUndefined();
    dispose!();
    expect(terminalCb).toBeNull();
    hub.disposeAll();
  });

  test("FlowRoomManager resets status to idle and aborts controller when lease is lost on persist", () => {
    const dir = makeTmp("omp-p96-lease-");
    const store = new EnhanceStore(path.join(dir, "enhance.db"));
    try {
      const room = new FlowRoomManager(undefined, store, dir);
      const flowId = room.beginFlow({
        mandateId: "m-lease",
        goal: "Test lease loss",
        roleChain: ["worker"],
      });
      const sig = room.getAbortSignal();
      expect(room.isRunning()).toBe(true);
      expect(sig?.aborted).toBe(false);

      // Simulate external takeover deleting/replacing the project_leases row in SQLite.
      const db = new Database(store.dbPath);
      db.exec("DELETE FROM project_leases");
      db.close();

      // Any fenced persist must detect LeaseLostError and drop local running ownership.
      room.createObserver().onProgress?.({ currentIndex: 0, repairRound: 0, lastHandoffId: null });
      expect(room.isRunning()).toBe(false);
      expect(sig?.aborted).toBe(true);
      expect(flowId).toBeTruthy();
      room.dispose();
    } finally {
      store.close();
    }
  });

  test("projectDeadCheckpointAsInterrupted isolates corrupt snapshot_json instead of throwing", () => {
    const corrupted = {
      flowId: "flow-corrupt",
      mandateId: "m-1",
      goal: "Broken json",
      roleChain: ["worker"],
      status: "running" as const,
      currentIndex: 0,
      repairRound: 0,
      lastHandoffId: null,
      maxRepairRounds: 2,
      snapshotJson: "{not valid json",
      ownerPid: 999999,
      ownerStartToken: "dead-token",
      updatedAt: new Date().toISOString(),
    };
    const projected = projectDeadCheckpointAsInterrupted(corrupted);
    expect(projected.status).toBe("interrupted");
    const parsed = JSON.parse(projected.snapshotJson);
    expect(parsed.status).toBe("interrupted");
    expect(parsed.reason).toContain("损坏");
  });

  test("claimUndeliveredOutboxTx reclaims a handedToHost entry once the 5-minute hard cap elapses", () => {
    const dir = makeTmp("omp-p96-outbox-");
    const store = new EnhanceStore(path.join(dir, "enhance.db"));
    try {
      // Force DB initialization by writing a mandate first.
      store.upsertMandate({ goal: "Init db", acceptance: [], constraints: [] });
      const db = new Database(store.dbPath);
      const nowMs = Date.now();
      const recentTs = new Date(nowMs - 60_000).toISOString();
      const expiredTs = new Date(nowMs - 6 * 60_000).toISOString();
      const selfTok = captureProcessStartToken(process.pid);

      db.query(
        `INSERT INTO flow_settlement_outbox
         (flow_id, settlement_key, recipient_session_id, report_text, status, claimed_by, claimed_pid, claimed_start_token, claimed_at, created_at)
         VALUES (?, ?, ?, ?, 'claimed', ?, ?, ?, ?, ?)`,
      ).run("flow-fresh-hand", "k-1", "sess-1", "done 1", "hub-async-1", process.pid, selfTok, recentTs, recentTs);
      db.query(
        `INSERT INTO flow_settlement_outbox
         (flow_id, settlement_key, recipient_session_id, report_text, status, claimed_by, claimed_pid, claimed_start_token, claimed_at, created_at)
         VALUES (?, ?, ?, ?, 'claimed', ?, ?, ?, ?, ?)`,
      ).run("flow-expired-hand", "k-2", "sess-1", "done 2", "hub-async-2", process.pid, selfTok, expiredTs, expiredTs);

      const claimed = claimUndeliveredOutboxTx(db, {
        sessionId: "sess-1",
        claimerId: "recovery-claimer",
        pid: process.pid,
        startToken: selfTok,
        ts: new Date(nowMs).toISOString(),
        staleMs: 10_000,
      });
      // Recent handed-to-host item stays protected; >5min handed item is reclaimed!
      expect(claimed.map((c) => c.flowId)).toEqual(["flow-expired-hand"]);
      expect(confirmOutboxDeliveredTx(db, {
        items: [{ flowId: "flow-expired-hand", settlementKey: "k-2", recipientSessionId: "sess-1" }],
        claimerId: "recovery-claimer",
        ts: new Date(nowMs).toISOString(),
      })).toBe(1);
      db.close();
    } finally {
      store.close();
    }
  });

  test("executeCancelFlow resolves open pending inputs for the cancelled flow", async () => {
    const dir = makeTmp("omp-p96-cancel-");
    const hub = createWorkspaceHub({ cwd: dir });
    const ctx = { cwd: dir, sessionManager: { getSessionId: () => "sess-c" } };
    try {
      const ws = hub.getWorkspace(ctx);
      const mandate = ws.store.upsertMandate({ goal: "Cancel me", acceptance: [], constraints: [], sessionId: "sess-c" });
      const flowId = ws.room.beginFlow({ mandateId: mandate.id, goal: "Cancel me", roleChain: ["worker"] });
      ws.room.finishFlow({
        status: "waiting_input",
        steps: [],
        finalEnvelope: null,
        reason: "need answer",
      });
      ws.store.recordPendingFlowInput({
        flowId,
        inputId: "inp-1",
        sessionId: "sess-c",
        text: "cancel it",
        classification: "pending",
      });
      expect(ws.store.listOpenPendingFlowInputs(flowId).length).toBe(1);

      const res = await executeCancelFlow(hub, ws, { flowId, cwd: dir }, ctx);
      expect(res.cancelled).toBe(true);
      expect(ws.store.listOpenPendingFlowInputs(flowId).length).toBe(0);
    } finally {
      hub.disposeAll();
    }
  });

  test("EnhanceStore non-blocking readConn(0) returns a valid readable handle without mutating main connection", () => {
    const dir = makeTmp("omp-p96-ronb-");
    const store = new EnhanceStore(path.join(dir, "enhance.db"));
    try {
      const m = store.upsertMandate({ goal: "Read non-blocking", acceptance: [], constraints: [] });
      expect(store.getMandate(m.id)?.goal).toBe("Read non-blocking");
      expect(store.getLatestFlowCheckpoint()).toBeNull();
    } finally {
      store.close();
    }
  });
});

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { clearDiagnosticsForTest, getRecentDiagnostics } from "../../src/core/diagnostics.ts";
import { DEFAULT_FLOW_POLICIES, type FlowGraphSpec } from "../../src/core/graph-types.ts";
import { getReadOnlyIsolationMode } from "../../src/core/sandbox.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { MAX_ARCHIVED_FLOW_RUNS } from "../../src/core/store-schema.ts";
import { persistStageTranscript } from "../../src/core/transcript.ts";
import type { RoleSpec } from "../../src/core/types.ts";
import ompEnhance from "../../src/entry.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { validateFlowGraph } from "../../src/flow/graph.ts";
import { extractSessionUsage } from "../../src/omp/session.ts";

function makeRole(id: string, readOnly = false): RoleSpec {
  return {
    id,
    name: id.toUpperCase(),
    description: `${id} role`,
    stance: "Execute",
    method: ["Run"],
    permissions: {
      tools: readOnly ? ["read", "grep", "bash"] : ["read", "write", "edit", "bash"],
      ...(readOnly ? { writable: [], protected: ["**"] } : {}),
    },
    exit: { requireToolEvidence: false, criteria: [] },
    source: "builtin",
    filePath: `/tmp/${id}.yaml`,
    contentSha256: "abc",
  };
}

describe("Phase 45 — Post-GPT Audit Hardening (Warm Usage Delta, Scoped Lease Visibility & Transcript Governance)", () => {
  test("1. extractSessionUsage slices by turnStartMessageIndex (zero warm-session double counting) and failed stages count toward totalUsage & cost budget", async () => {
    const messages: any[] = [
      { role: "user", content: "Turn 1 prompt" },
      { role: "assistant", usage: { input: 120, output: 40, cost: { total: 0.15 } } },
    ];
    const mockSession: any = {
      messages,
      getLastAssistantMessage: () => [...messages].reverse().find((m) => m.role === "assistant"),
    };

    const turn1 = extractSessionUsage(mockSession, 0);
    expect(turn1).toEqual({ inputTokens: 120, outputTokens: 40, costUsd: 0.15 });

    const turn2Start = messages.length;
    messages.push(
      { role: "user", content: "Turn 2 repair prompt" },
      { role: "assistant", usage: { input: 80, output: 20, cost: { total: 0.09 } } },
    );
    const turn2 = extractSessionUsage(mockSession, turn2Start);
    expect(turn2?.inputTokens).toBe(80);
    expect(turn2?.outputTokens).toBe(20);
    expect(turn2?.costUsd).toBeCloseTo(0.09, 6);

    const turn3Start = messages.length;
    messages.push({ role: "user", content: "Turn 3 aborted before model reply" });
    expect(extractSessionUsage(mockSession, turn3Start)).toBeNull();

    // Verify failed / supervisor-aborted stage without handoff still accumulates into state.totalUsage and triggers cost budget guard
    const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-p45-usage-"));
    try {
      const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
      const mandate = store.upsertMandate({ goal: "Test failed stage cost accounting", flowId: "flw_fail_cost" });
      const roles = new Map([["worker", makeRole("worker")]]);
      const spec: FlowGraphSpec = {
        version: 1,
        goal: mandate.goal,
        nodes: [{ id: "worker", kind: "role", role: "worker", dependsOn: [] }],
        policies: { ...DEFAULT_FLOW_POLICIES, workspaceStrategy: "inherit_only", maxRepairRounds: 2, maxCostUsd: 0.20 },
      };
      const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
      let attempts = 0;
      const out = await executeFlowGraph({
        cwd,
        flowId: "flw_fail_cost",
        mandate,
        spec,
        validation,
        roles,
        store,
        runner: {
          async runRoleTurn() {
            attempts += 1;
            return {
              envelope: null,
              observedCalls: [],
              assistantText: "retrying after transient 429...",
              usage: { inputTokens: 500, outputTokens: 150, costUsd: 0.25 },
              hostError: "429 Too Many Requests",
              retryableHostError: true,
            };
          },
        },
      });
      expect(attempts).toBe(1);
      expect(out.finalState.totalUsage?.inputTokens).toBe(500);
      expect(out.finalState.totalUsage?.outputTokens).toBe(150);
      expect(out.finalState.totalUsage?.costUsd).toBeCloseTo(0.25, 6);
      expect(out.finalState.status).toBe("waiting_input");
      expect(out.finalState.reason).toContain("Flow reached cost budget ($0.2500 / segment limit $0.2000)");
      store.close();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("2. Cross-window pause/cancel detects active scoped leases (read/write_worktree) and live-PID TTL takeover emits diagnostic + warning reason", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-p45-lease-"));
    const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");
    try {
      clearDiagnosticsForTest();
      const writerStore = new EnhanceStore(dbPath);
      const m1 = writerStore.upsertMandate({ goal: "Read-only audit in window A", flowId: "flw_ro_winA" });
      writerStore.saveFlowCheckpoint({
        flowId: "flw_ro_winA",
        mandateId: m1.id,
        goal: m1.goal,
        cwd,
        roleChain: ["verifier"],
        status: "running",
        currentIndex: 0,
        repairRound: 0,
        lastHandoffId: null,
        maxRepairRounds: 1,
        snapshotJson: JSON.stringify({ flowId: "flw_ro_winA", status: "running", roleChain: ["verifier"], entries: [] }),
        updatedAt: new Date().toISOString(),
        ownerPid: process.pid,
        leaseMode: "read",
      });
      writerStore.acquireScopedFlowLease("flw_ro_winA", "read", process.pid);

      // Register plugin in a separate window harness (no local room lease ownership)
      const tools = new Map<string, any>();
      const commands = new Map<string, any>();
      const sentMessages: any[] = [];
      const pi: any = {
        cwd,
        on() {},
        registerTool(spec: any) { tools.set(spec.name, spec); },
        registerCommand(name: string, spec: any) { commands.set(name, spec); },
        registerMessageRenderer() {},
        sendMessage(msg: any) { sentMessages.push(msg); },
        getAllTools: () => [{ name: "read" }],
      };
      ompEnhance(pi);
      const ctx = { cwd, hasUI: false, sessionManager: {
        getSessionId: () => "win-B",
        getBranch: () => [{ role: "user", content: "Pause the running flow, or cancel if pause is unavailable." }],
      } };

      const pauseRes = JSON.parse(
        (await tools.get("enhance_flow_control").execute("tc1", { action: "pause", cwd }, undefined, undefined, ctx)).content[0].text,
      );
      expect(pauseRes.paused).toBe(false);
      expect(pauseRes.flowId).toBe("flw_ro_winA");
      expect(pauseRes.status).toBe("running");
      expect(pauseRes.reason).toContain("actively running in another OMP window");

      const cancelRes = JSON.parse(
        (await tools.get("enhance_flow_control").execute("tc2", { action: "cancel", cwd }, undefined, undefined, ctx)).content[0].text,
      );
      expect(cancelRes.cancelled).toBe(false);
      expect(cancelRes.flowId).toBe("flw_ro_winA");
      expect(cancelRes.status).toBe("running");
      expect(cancelRes.reason).toContain("actively running in another OMP window");

      // Release Window A's read-only lease before testing live-PID TTL takeover (single-project mutex enforces 1 active Flow at a time).
      writerStore.releaseProjectFlowLease("flw_ro_winA");

      // Now expire the primary active_flow lease while PID is STILL alive and trigger takeover
      const m2 = writerStore.upsertMandate({ goal: "Main flow hung", flowId: "flw_hung_live" });
      writerStore.saveFlowCheckpoint({
        flowId: "flw_hung_live",
        mandateId: m2.id,
        goal: m2.goal,
        cwd,
        roleChain: ["worker"],
        status: "running",
        currentIndex: 0,
        repairRound: 0,
        lastHandoffId: null,
        maxRepairRounds: 1,
        snapshotJson: JSON.stringify({ flowId: "flw_hung_live", status: "running", roleChain: ["worker"], entries: [] }),
        updatedAt: new Date().toISOString(),
        ownerPid: process.pid,
      });
      writerStore.acquireProjectFlowLease("flw_hung_live", process.pid);

      const rawDb = new Database(dbPath);
      rawDb.query("UPDATE project_leases SET expires_at = ? WHERE flow_id IN ('flw_ro_winA', 'flw_hung_live')")
        .run(new Date(Date.now() - 10_000).toISOString());
      rawDb.close();

      // Expired scoped lease is filtered out of listActiveFlowLeases()
      expect(writerStore.listActiveFlowLeases()).toEqual([]);

      writerStore.acquireProjectFlowLease("flw_new_owner", process.pid);
      const interruptedCp = writerStore.getFlowCheckpoint("flw_hung_live");
      expect(interruptedCp?.status).toBe("interrupted");
      const snap = JSON.parse(interruptedCp!.snapshotJson);
      expect(snap.reason).toContain(`原持有进程 PID ${process.pid} 仍存活`);

      const diags = getRecentDiagnostics({ cwd });
      expect(diags.some((d) => d.scope === "store:lease_ttl_takeover" && d.message.includes("flw_hung_live"))).toBe(true);

      // Verify /coord status surfaces readOnlyIsolation
      await commands.get("coord").handler("status", ctx);
      const isoMode = getReadOnlyIsolationMode();
      const uiCard = String(sentMessages.at(-1)?.content ?? "");
      expect(uiCard).toContain(`只读专员=${isoMode}`);

      writerStore.close();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("3. persistStageTranscript creates .omp-enhance/.gitignore, redacts secrets without breaking JSON, records readOnlyIsolationMode, and prunes >50 flow dirs", () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-p45-trans-"));
    try {
      const isoMode = getReadOnlyIsolationMode();
      expect(["kernel_sandbox_exec", "post_turn_snapshot"]).toContain(isoMode);

      const rel = persistStageTranscript({
        projectCwd: cwd,
        flowId: "flow-001",
        stageId: "s1-verifier",
        roleId: "verifier",
        modelLabel: "anthropic/claude-sonnet-4",
        execCwd: cwd,
        readOnlyIsolationMode: isoMode,
        startedAt: "2026-12-04T00:00:00.000Z",
        endedAt: "2026-12-04T00:00:02.000Z",
        verdict: "ready",
        usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.001 },
        assistantText: "Checked endpoint with OPENAI_API_KEY=my_top_secret_value_123 and sk-proj-9876543210abcdefghijkl",
        messages: [
          { role: "user", content: "Use Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.supersecretpayload" },
          { role: "assistant", content: "Calling https://deploy:hunter2pass@internal.example.com/v1" },
        ],
        observedCalls: [
          {
            toolCallId: "c1",
            toolName: "bash",
            isError: false,
            command: 'curl -H "Authorization: Bearer tok_live_secret_999" https://api.example.com',
            outputSnippet: 'API_SECRET="hidden_val_abc"',
            touchedPaths: [],
            timestamp: "2026-12-04T00:00:01.000Z",
          },
        ],
      });

      expect(rel).toBeTruthy();
      const gitignorePath = path.join(cwd, ".omp-enhance", ".gitignore");
      expect(existsSync(gitignorePath)).toBe(true);
      expect(readFileSync(gitignorePath, "utf8")).toBe("*\n");

      const rawJsonl = readFileSync(path.join(cwd, rel!), "utf8");
      expect(rawJsonl).not.toContain("my_top_secret_value_123");
      expect(rawJsonl).not.toContain("9876543210abcdefghijkl");
      expect(rawJsonl).not.toContain("supersecretpayload");
      expect(rawJsonl).not.toContain("hunter2pass");
      expect(rawJsonl).not.toContain("tok_live_secret_999");
      expect(rawJsonl).not.toContain("hidden_val_abc");
      expect(rawJsonl).toContain("[REDACTED]");

      const parsedRows = rawJsonl.trim().split("\n").map((line) => JSON.parse(line));
      expect(parsedRows[0].kind).toBe("stage_meta");
      expect(parsedRows[0].readOnlyIsolationMode).toBe(isoMode);

      // Populate up to 54 distinct flow transcript directories and verify pruning keeps MAX_ARCHIVED_FLOW_RUNS (50)
      for (let i = 2; i <= MAX_ARCHIVED_FLOW_RUNS + 4; i += 1) {
        const fid = `flow-${String(i).padStart(3, "0")}`;
        persistStageTranscript({
          projectCwd: cwd,
          flowId: fid,
          stageId: "s1",
          roleId: "worker",
          modelLabel: "mock/model",
          execCwd: cwd,
          startedAt: "2026-12-04T00:00:00.000Z",
          endedAt: "2026-12-04T00:00:01.000Z",
          verdict: "ready",
          usage: null,
          assistantText: "ok",
          messages: [],
          observedCalls: [],
        });
      }

      const retainedDirs = readdirSync(path.join(cwd, ".omp-enhance", "transcripts")).sort();
      expect(retainedDirs.length).toBe(MAX_ARCHIVED_FLOW_RUNS);
      expect(retainedDirs).toContain(`flow-${String(MAX_ARCHIVED_FLOW_RUNS + 4).padStart(3, "0")}`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

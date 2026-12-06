import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FLOW_TOOL_NAMES } from "../../src/core/policy.ts";
import { EnhanceStore, SchemaVersionTooNewError } from "../../src/core/store.ts";
import ompEnhance from "../../src/entry.ts";
import { adaptOmpHost } from "../../src/omp/host-adapter.ts";
import { renderConditioningBlock } from "../../src/roles/conditioning.ts";
import { discoverRolesWithDiagnostics } from "../../src/roles/loader.ts";

describe("Phase 44 — Split Flow Tools, Heartbeat+TTL Leases, Batched Checkpoints & Schema Downgrade Guard", () => {
  test("1. Legacy enhance_flow mega-tool is completely removed and replaced by 4 focused tools with crisp schemas", () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-p44-tools-"));
    try {
      const registered = new Map<string, any>();
      const pi: any = {
        on() {},
        registerTool(spec: any) { registered.set(spec.name, spec); },
        registerCommand() {},
        registerMessageRenderer() {},
        getAllTools: () => [{ name: "read" }],
      };
      ompEnhance(pi);

      expect(registered.has("enhance_flow")).toBe(false);
      for (const toolName of FLOW_TOOL_NAMES) {
        expect(registered.has(toolName)).toBe(true);
      }
      expect(registered.get("enhance_flow_status").approval).toBe("read");
      expect(registered.get("enhance_flow_start").approval).toBe("exec");
      expect(registered.get("enhance_flow_steer").approval).toBe("exec");
      expect(registered.get("enhance_flow_control").approval).toBe("exec");

      const statusProps = Object.keys(registered.get("enhance_flow_status").parameters.properties);
      expect(statusProps).toEqual([
        "flowId", "cwd", "list", "transcriptStageId", "transcriptQuery", "transcriptOffset", "transcriptLimit",
      ]);

      const { roles } = discoverRolesWithDiagnostics({ cwd, isProjectTrusted: true });
      const coord = roles.get("coordinator")!;
      const block = renderConditioningBlock({ role: coord, availableRoles: [...roles.values()], activeWorkloads: [] });
      expect(block.length).toBeLessThan(6_200);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("2. Project leases store heartbeatAt/expiresAt, renew cleanly, and release automatically upon TTL expiry", () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-p44-lease-"));
    const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");
    try {
      const store = new EnhanceStore(dbPath);
      const mandate = store.upsertMandate({ goal: "Lease test", flowId: "flow-lease-1" });
      store.saveFlowCheckpoint({
        flowId: "flow-lease-1",
        mandateId: mandate.id,
        goal: mandate.goal,
        roleChain: ["worker"],
        status: "running",
        currentIndex: 0,
        repairRound: 0,
        lastHandoffId: null,
        maxRepairRounds: 1,
        snapshotJson: "{}",
        updatedAt: new Date().toISOString(),
        ownerPid: process.pid,
      });
      const acq1 = store.acquireProjectFlowLease("flow-lease-1", process.pid);
      const liveLease = store.getProjectFlowLease();
      expect(liveLease?.flowId).toBe("flow-lease-1");
      expect(typeof liveLease?.heartbeatAt).toBe("string");
      expect(typeof liveLease?.expiresAt).toBe("string");

      const renewed = store.renewFlowLease("flow-lease-1", acq1.leaseToken, 30_000);
      expect(renewed).toBe(true);

      // Simulate hung holder whose TTL expired in the past even though PID is alive!
      const rawDb = new Database(dbPath);
      rawDb.query("UPDATE project_leases SET expires_at = ? WHERE flow_id = ?")
        .run(new Date(Date.now() - 5_000).toISOString(), "flow-lease-1");
      rawDb.close();

      expect(store.getProjectFlowLease()).toBeNull();
      const acq2 = store.acquireProjectFlowLease("flow-lease-2", process.pid);
      expect(acq2.leaseToken).toBeTruthy();
      expect(store.getFlowCheckpoint("flow-lease-1")?.status).toBe("interrupted");

      store.close();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("3. listFlowCheckpoints batches flow_steers queries and SchemaVersionTooNewError guards against downgrades", () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "omp-p44-mig-"));
    const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");
    try {
      const store = new EnhanceStore(dbPath);
      for (const id of ["flow-a", "flow-b", "flow-c"]) {
        const m = store.upsertMandate({ goal: `Goal ${id}`, flowId: id });
        store.saveFlowCheckpoint({
          flowId: id, mandateId: m.id, goal: m.goal, roleChain: ["worker"], status: "waiting_input",
          currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1, snapshotJson: "{}",
          updatedAt: new Date().toISOString(),
        });
        store.appendFlowSteer(id, { steerId: `s-${id}`, text: `Note for ${id}` });
      }
      const listed = store.listFlowCheckpoints(10);
      expect(listed.length).toBe(3);
      for (const cp of listed) {
        expect(cp.userSteers?.map((s) => s.text)).toEqual([`Note for ${cp.flowId}`]);
      }
      store.close();

      // Bump DB user_version to 999 -> EnhanceStore refuses to clobber future schema!
      const rawDb = new Database(dbPath);
      rawDb.exec("PRAGMA user_version = 999;");
      rawDb.close();

      const oldPluginStore = new EnhanceStore(dbPath);
      expect(() => oldPluginStore.upsertMandate({ goal: "Should fail" })).toThrow(SchemaVersionTooNewError);
      expect(() => oldPluginStore.listFlowCheckpoints()).toThrow(SchemaVersionTooNewError);
      oldPluginStore.close();

      const adapted = adaptOmpHost({
        typebox: { Type: {} },
        getAllTools: () => [],
        setActiveTools: () => {},
        pi: { BUILTIN_TOOLS: { read: true }, createAgentSession: async () => ({ session: {} }) },
      });
      expect(adapted.capabilities).toEqual({
        hasTypebox: true,
        hasSessionFactory: true,
        hasBuiltinToolsRegistry: true,
        hasMessageRenderer: false,
        hasToolManagement: true,
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

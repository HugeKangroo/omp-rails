import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { HandoffEnvelope } from "../../src/core/types.ts";
import type { RoleStepContext } from "../../src/flow/orchestrator.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { registerEnhanceTools } from "../../src/omp/tools.ts";
import { resetRoleOverride, saveRoleSpec } from "../../src/roles/loader.ts";
import { BUILTIN_ROLES_DIR, cleanup, makeTmpDir, writeText } from "./phase13-fixtures.ts";

afterEach(cleanup);

function ready(ctx: RoleStepContext) {
  const envelope: HandoffEnvelope = {
    id: "handoff-" + ctx.nodeId, stageId: ctx.stageId, mandateId: ctx.mandate.id, mandateRev: ctx.mandate.rev,
    fromRole: ctx.role.id, parentHandoffId: null, toTarget: ctx.toTarget, verdict: "ready", summary: "done",
    artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
  };
  ctx.store.saveHandoff(envelope);
  return { envelope, assistantText: "done", usage: null, observedCalls: [] };
}

for (const mode of ["unchanged", "removed", "narrowed", "trust revoked", "authority unavailable"]) {
  test("R6 ordinary patches and local packages consult live authority; existing assignments stay frozen · " + mode, async () => {
    const cwd = makeTmpDir("task"), projectRoles = join(cwd, ".omp/roles"), globalRolesDir = makeTmpDir("roles");
    const pluginLockPath = join(makeTmpDir("settings"), "plugins.json");
    writeText(pluginLockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", supervisorEnabled: false } } }));
    function role(id: string, dir: string) {
      writeText(join(dir, id + ".yaml"), [
        "id: " + id, "name: " + id, "description: Inspect", "stance: Observe", "method: [Inspect]",
        "permissions: {tools: [read, grep], writable: [], protected: ['**']}", "exit: {require_tool_evidence: false, criteria: []}",
      ].join("\n"));
    }
    role("planner-r", globalRolesDir);
    const helperDir = mode === "trust revoked" ? projectRoles : globalRolesDir;
    role("helper-r", helperDir);
    const oldHome = process.env.OMP_ENHANCE_HOME;
    process.env.OMP_ENHANCE_HOME = makeTmpDir("trust");
    let unavailable = false;
    const ctx = { cwd, hasUI: false, isProjectTrusted() {
      if (unavailable) throw new Error("trust source unavailable");
      return true;
    } };
    const peerCtx = { cwd, hasUI: false, isProjectTrusted: () => true };
    const options = { globalRolesDir, pluginLockPath, builtinRolesDir: BUILTIN_ROLES_DIR };
    const peer = createWorkspaceHub({ cwd, sendMessage() {} }, options);
    const peerWs = peer.getWorkspace(peerCtx);
    const priorRoles = peerWs.roles, helper = priorRoles.get("helper-r")!;
    let ordinary: boolean | undefined, local: boolean | undefined, retryable: boolean | undefined;
    const calls = new Map<string, string[] | undefined>();
    const run = async (step: RoleStepContext) => {
      calls.set(step.nodeId!, step.role.permissions.tools);
      if (step.nodeId === "parent") {
        if (mode === "removed") resetRoleOverride({ id: helper.id, targetDir: helperDir });
        if (mode === "narrowed") saveRoleSpec({ ...helper, permissions: { ...helper.permissions, tools: ["read"] } }, helperDir, { globalRolesDir, overwrite: true });
        if (mode === "trust revoked") peer.revokeProjectTrust(cwd, peerWs, peerCtx);
        peerWs.refresh(peerCtx);
        unavailable = mode === "authority unavailable";
        const res = await ownerWs.patchActiveFlow!(step.flowId!, {
          addNodes: [{ id: "ordinary", kind: "role", role: helper.id, dependsOn: ["parent"] }],
        }, priorRoles);
        ordinary = res.patched;
        retryable = res.retryable;
        const pkg = await step.delegateWorkPackage!({
          requesterNodeId: "parent", targetRole: helper, brief: "review the task",
          upstreamHandoff: ready(step).envelope, signal: step.signal,
        });
        local = pkg.ok;
        unavailable = false;
      }
      return ready(step);
    };
    const tools = new Map<string, { name: string; execute: Function }>();
    const pi = { cwd, registerTool(tool: { name: string; execute: Function }) { tools.set(tool.name, tool); }, sendMessage() {} };
    const owner = createWorkspaceHub(pi, { ...options, runnerFactory: () => ({ runRoleTurn: run }) });
    const ownerWs = owner.getWorkspace(ctx);
    registerEnhanceTools(pi, owner);
    try {
      const result = await tools.get("enhance_flow_start")!.execute("start", {
        goal: "review the catalog", wait: true,
        nodes: [{ id: "parent", role: "planner-r", dependsOn: [] }, { id: "admitted", role: helper.id, dependsOn: ["parent"] }],
      }, null, null, ctx);
      expect(JSON.parse(result.content[0].text).status).toBe("completed");
      const accepted = mode === "unchanged";
      expect(ordinary).toBe(accepted);
      expect(local).toBe(accepted);
      expect(calls.has("ordinary")).toBe(accepted);
      expect([...calls.keys()].some(id => id.startsWith("wp-"))).toBe(accepted);
      expect(calls.get("admitted")).toEqual(["read", "grep"]);
      if (mode === "authority unavailable") expect(retryable).toBe(true);
    } finally {
      unavailable = false;
      try { await owner.disposeAll(); await peer.disposeAll(); }
      finally {
        if (oldHome === undefined) delete process.env.OMP_ENHANCE_HOME;
        else process.env.OMP_ENHANCE_HOME = oldHome;
      }
    }
  }, 20_000);
}

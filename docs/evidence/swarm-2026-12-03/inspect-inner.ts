// Read-only observations from the installed role definitions and graph compiler.
// This inspects declared topology and policy. It never creates model sessions.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { FlowGraphSpec } from "../../../src/core/graph-types.ts";
import { canRoleDelegateTo } from "../../../src/core/policy.ts";
import { compileLinearChain, normalizePolicies, validateFlowGraph } from "../../../src/flow/graph.ts";
import { expandGraphRoleWorkflows } from "../../../src/flow/workflow.ts";
import { discoverRolesWithDiagnostics } from "../../../src/roles/loader.ts";

const cwd = mkdtempSync(join(tmpdir(), "enhance-inner-"));
try {
  const { roles } = discoverRolesWithDiagnostics({
    cwd, builtinRolesDir: resolve(import.meta.dir, "../../../roles"), globalRolesDir: join(cwd, "empty"),
  });
  function role(id: string) {
    const r = roles.get(id);
    if (!r) throw new Error("Fixture role unavailable: " + id);
    return r;
  }
  const plans = ["worker", "optimizer", "algo"].map(id => {
    const r = role(id);
    const spec = expandGraphRoleWorkflows(compileLinearChain([r], "inspect role topology"), roles);
    return {
      role: id, declaredPhases: r.workflow?.phases.length ?? 0,
      nodes: spec.nodes.map(n => ({
        id: n.id, kind: n.kind, dependsOn: n.dependsOn, parentGroup: n.parentGroupId ?? null,
        sessionGroup: n.sessionGroup ?? null, sessionMode: n.sessionMode ?? null,
      })),
    };
  });
  const graph: FlowGraphSpec = {
    version: 1, goal: "Check two independent input sets", policies: normalizePolicies({}),
    nodes: ["a", "b"].map(id => ({
      id, kind: "role", role: "worker", dependsOn: [], tools: ["read"], writableScope: [],
      brief: { owns: "Check input " + id, acceptance: ["Report observation for " + id] },
    })),
  };
  const result = validateFlowGraph({spec: graph, roles, isGitRepo: false});
  console.log(JSON.stringify({
    plans,
    delegationPolicyFromWorker: Object.fromEntries(["worker", "verifier"].map(id =>
      [id, canRoleDelegateTo(role("worker"), role(id))])),
    twoReadOnlyWorkerNodes: { valid: result.ok, issues: result.issues },
  }, null, 2));
} finally {
  rmSync(cwd, {recursive: true, force: true});
}

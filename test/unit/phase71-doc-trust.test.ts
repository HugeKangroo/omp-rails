import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getRecentDiagnostics } from "../../src/core/diagnostics.ts";
import { snapshotSinglePathSync } from "../../src/core/fs.ts";
import type { FlowRunResult, HandoffEnvelope } from "../../src/core/types.ts";
import { enrichAuthoritativeFlowPayload } from "../../src/omp/flow-delivery.ts";
import { formatFlowEventReport } from "../../src/omp/hub-helpers.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";

test("settlement rechecks target trust across windows and logs each invalid project rule once", () => {
  const root = mkdtempSync(path.join(tmpdir(), "phase71-doc-trust-"));
  const cwd = path.join(root, "project"), flowId = "doc-trust";
  const oldHome = process.env.OMP_ENHANCE_HOME;
  process.env.OMP_ENHANCE_HOME = path.join(root, "profile");
  mkdirSync(path.join(cwd, ".omp"), { recursive: true });
  const options = { globalRolesDir: path.join(root, "roles"), pluginLockPath: path.join(root, "plugins.lock.json") };
  const a = createWorkspaceHub({ cwd }, options), b = createWorkspaceHub({ cwd }, options);
  try {
    let hostTrusted = true, trustUnavailable = false;
    const notifications: string[] = [];
    const ctx = {
      cwd, isProjectTrusted: (target: string) => {
        if (trustUnavailable) throw new Error("Session closed");
        return target === cwd && hostTrusted;
      }, sessionManager: { getSessionId: () => "a" },
      ui: { notify: (message: string) => notifications.push(message) },
    };
    const targetWs = a.getWorkspace(ctx), other = b.getWorkspace(ctx);
    const changed = "math.ts", doc = "docs/math.md";
    writeFileSync(path.join(cwd, changed), "export const count = 1;\n");
    const mandate = targetWs.store.upsertMandate({ goal: "Update math", flowId });
    const finalEnvelope: HandoffEnvelope = {
      id: "doc-policy", mandateId: mandate.id, mandateRev: mandate.rev, parentHandoffId: null, fromRole: "worker",
      toTarget: "user", verdict: "ready", summary: "Updated math", verifiedFacts: [], openRisks: [],
      feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
      artifacts: [{ path: changed, role: "changed", ...snapshotSinglePathSync(path.join(cwd, changed))! }],
    };
    const result: FlowRunResult = { status: "completed", finalEnvelope, steps: [] };
    const valid = { when: [changed], docs: [doc] };
    function configure(rules: unknown[]) {
      writeFileSync(path.join(cwd, ".omp/plugin-overrides.json"), JSON.stringify({ settings: { "omp-enhance": { docSyncRules: rules } } }));
    }
    function assertHints(expected: boolean) {
      const payload = enrichAuthoritativeFlowPayload(targetWs, result, { flowId, mandateId: mandate.id });
      expect(Object.hasOwn(payload, "docDrift")).toBe(expected);
      const report = formatFlowEventReport({ targetWs, originWs: targetWs, ctx, flowId, mandate, result, roleChain: ["worker"] });
      expect(report.includes("Doc sync hint")).toBe(expected);
    }
    const warnings = () => getRecentDiagnostics({ cwd }).filter(e => e.cwd === cwd && e.scope === "workspace:doc_sync_rules");
    configure([valid]);
    assertHints(true);
    hostTrusted = false;
    assertHints(false);
    hostTrusted = true;
    trustUnavailable = true;
    assertHints(false);
    expect(warnings().map(e => e.message)).toEqual([expect.stringContaining("trust is unavailable")]);
    trustUnavailable = false;
    b.revokeProjectTrust(cwd, other, ctx);
    expect(targetWs.isTrusted).toBe(true); // A still holds its original workspace during settlement.
    configure([valid, { when: [], docs: [doc] }]);
    assertHints(false);
    const invalidRules = () => warnings().filter(e => e.message.includes("docSyncRules["));
    expect(invalidRules()).toHaveLength(0);

    hostTrusted = false;
    b.grantProjectTrust(cwd, other, ctx);
    assertHints(true);
    assertHints(true);
    expect(invalidRules().map(e => e.message)).toEqual([expect.stringContaining("docSyncRules[1]")]);
    expect(notifications.filter(message => message.includes("docSyncRules"))).toHaveLength(0);
  } finally {
    a.disposeAll();
    b.disposeAll();
    if (oldHome === undefined) delete process.env.OMP_ENHANCE_HOME;
    else process.env.OMP_ENHANCE_HOME = oldHome;
    rmSync(root, { recursive: true, force: true });
  }
});

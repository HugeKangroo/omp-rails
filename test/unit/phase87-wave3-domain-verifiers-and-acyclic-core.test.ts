import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getRecentDiagnostics, recordDiagnostic } from "../../src/core/diagnostics.ts";
import { snapshotWorkspace } from "../../src/core/fs.ts";
import {
  expandBraceAlternatives, isWriteTargetPatternContainedIn, validatePermissionGlob, validateScopePattern,
} from "../../src/core/glob-scope.ts";
import * as coreScope from "../../src/core/scope.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { needsSchemaMigration } from "../../src/core/store-mandate.ts";
import { hasTable } from "../../src/core/store-schema.ts";
import { readRegisteredTranscript, writeStageTranscript } from "../../src/core/transcript-storage.ts";
import type { FlowMachineState } from "../../src/core/graph-types.ts";
import type { RoleSpec } from "../../src/core/types.ts";
import {
  applyNodeTemporaryGrants, consumeTemporaryGrants, formatAuthorizationQuestion,
} from "../../src/flow/auth-grants.ts";
import * as authPause from "../../src/flow/auth-pause.ts";
import { formatNodeBrief, isNodeValidlyReused } from "../../src/flow/board.ts";
import { heldDraftNodeId } from "../../src/flow/delivery-verify.ts";
import {
  algoDomainVerifier, DEFAULT_DOMAIN_VERIFIERS, mediaDomainVerifier, ppmDeliverableVerifier,
  runDomainStagePrepare, type DomainVerifier,
} from "../../src/flow/domain-verifiers.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import * as orchestrator from "../../src/flow/orchestrator.ts";
import * as settleHandoff from "../../src/flow/settle-handoff.ts";
import { executeRoleStep, resolveRepairTargetIndex } from "../../src/flow/stage-runner.ts";
import * as workflow from "../../src/flow/workflow.ts";
import * as flowDelivery from "../../src/omp/flow-delivery.ts";
import * as hubHelpers from "../../src/omp/hub-helpers.ts";
import * as flowGraphView from "../../src/ui/flow-graph-view.ts";
import { describeFlowStatusAndAction, isCoordinatorOnlyWaiting } from "../../src/ui/flow-status.ts";

const cleanupDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

function makeDevRole(overrides?: Partial<RoleSpec>): RoleSpec {
  return {
    id: "dev",
    name: "Developer",
    description: "Implementation specialist",
    source: "builtin",
    filePath: "roles/dev.yaml",
    contentSha256: "test-sha",
    stance: "Implement requested changes.",
    method: ["Edit targeted files"],
    permissions: { tools: ["read", "write", "edit", "bash"], writable: ["**"] },
    exit: { requireToolEvidence: false, criteria: [] },
    ...overrides,
  };
}

describe("Wave 3: pluggable DomainVerifier shell, unified transcript DDL, and acyclic modules", () => {
  test("ordinary code/text handoffs skip PPM, algo, and media domain verifiers cleanly", () => {
    const cwd = makeTmp("w3-fastpath-");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const before = snapshotWorkspace(cwd);
      writeFileSync(path.join(cwd, "notes.md"), "# hello\n", "utf8");
      const mandate = store.upsertMandate({
        goal: "Write notes.md",
        acceptance: ["notes.md"],
      });

      expect(ppmDeliverableVerifier.matchesDeliverable!("notes.md")).toBe(false);
      expect(ppmDeliverableVerifier.matchesDeliverable!("swatch.ppm")).toBe(true);
      expect(mediaDomainVerifier.matchesDeliverable!("notes.md")).toBe(false);
      expect(mediaDomainVerifier.matchesDeliverable!("clip.wav")).toBe(true);

      const env = createAndVerifyHandoff({
        store,
        role: makeDevRole(),
        cwd,
        mandate,
        summary: "Wrote notes.md",
        verdict: "ready",
        baselineSnapshot: before,
        artifactPaths: ["notes.md"],
      });
      expect(env.verdict).toBe("ready");
      expect(env.openRisks).toEqual([]);
      expect(env.artifacts.map((a) => a.path)).toEqual(["notes.md"]);
    } finally {
      store.close();
    }
  });

  test("custom DomainVerifier can be plugged into createAndVerifyHandoff and empty list bypasses domain shell", () => {
    const cwd = makeTmp("w3-custom-verifier-");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const before = snapshotWorkspace(cwd);
      // Deliberately malformed .ppm content to prove built-in PPM verifier rejects it while [] bypasses domain shell.
      writeFileSync(path.join(cwd, "bad.ppm"), "NOT_A_PPM", "utf8");
      const mandate = store.upsertMandate({
        goal: "Produce bad.ppm with 2x2 pure red pixels",
        acceptance: ["bad.ppm (2x2 pure red)"],
      });

      expect(() => createAndVerifyHandoff({
        store,
        role: makeDevRole(),
        cwd,
        mandate,
        summary: "Produced bad.ppm",
        verdict: "ready",
        baselineSnapshot: before,
        artifactPaths: ["bad.ppm"],
      })).toThrow(/not a valid PPM image/);

      // Core-only path (domainVerifiers: []) validates file existence without domain-specific PPM parsing.
      const coreOnly = createAndVerifyHandoff({
        store,
        role: makeDevRole(),
        cwd,
        mandate,
        summary: "Core-only pass",
        verdict: "ready",
        baselineSnapshot: before,
        artifactPaths: ["bad.ppm"],
        domainVerifiers: [],
      });
      expect(coreOnly.verdict).toBe("ready");

      // Custom pluggable verifier runs preHandoff, deliverable, and handoff hooks.
      const calls: string[] = [];
      const customVerifier: DomainVerifier = {
        id: "custom-check",
        matchesPreHandoff: () => true,
        verifyPreHandoff: () => { calls.push("pre"); },
        matchesDeliverable: (rel) => rel.endsWith(".ppm"),
        verifyDeliverable: (ctx) => { calls.push(`deliv:${ctx.relPath}`); },
        matchesHandoff: () => true,
        verifyHandoff: () => { calls.push("handoff"); return ["custom-domain-risk"]; },
      };
      const plugged = createAndVerifyHandoff({
        store,
        role: makeDevRole(),
        cwd,
        mandate,
        summary: "Custom verifier pass",
        verdict: "ready",
        baselineSnapshot: before,
        artifactPaths: ["bad.ppm"],
        domainVerifiers: [customVerifier],
      });
      expect(calls).toEqual(["pre", "deliv:bad.ppm", "handoff"]);
      expect(plugged.openRisks).toContain("custom-domain-risk");
      expect(DEFAULT_DOMAIN_VERIFIERS.map((v) => v.id)).toEqual(["ppm-image", "algo-experiments", "creative-media"]);
      expect(algoDomainVerifier.matchesPreHandoff!({
        cwd,
        role: makeDevRole(),
        verdict: "ready",
        after: snapshotWorkspace(cwd),
        afterPaths: ["bad.ppm"],
        hasBaselineSnapshot: true,
        turnChangedSet: new Set(["bad.ppm"]),
        explicitRelPaths: new Set(["bad.ppm"]),
        mandateArtifacts: [],
      })).toBe(false);
    } finally {
      store.close();
    }
  });

  test("media baseline backup failure records diagnostic instead of silently swallowing error", () => {
    const cwd = makeTmp("w3-media-diag-");
    writeFileSync(path.join(cwd, "demo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    // Create a regular file at .omp-enhance/baselines so mkdirSync inside backup fails deterministically.
    const enhanceDir = path.join(cwd, ".omp-enhance");
    const store = new EnhanceStore(path.join(enhanceDir, "state.sqlite"));
    store.upsertMandate({ goal: "init" });
    store.close();
    writeFileSync(path.join(enhanceDir, "baselines"), "blocking-file", "utf8");

    const before = snapshotWorkspace(cwd);
    runDomainStagePrepare({
      cwd,
      scopeText: "Do not overwrite the original demo.png; create a new candidate.",
      baselineSnapshot: before,
    });
    const diags = getRecentDiagnostics({ cwd, limit: 20 }).filter((d) => d.scope === "media:baseline_backup");
    expect(diags.length).toBeGreaterThanOrEqual(1);
    expect(diags.some((d) => d.message.includes("demo.png"))).toBe(true);
  });

  test("EnhanceStore owns transcript_files DDL at init and migration time", async () => {
    const cwd = makeTmp("w3-transcript-ddl-");
    const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");
    const store = new EnhanceStore(dbPath);
    try {
      store.upsertMandate({ goal: "Check unified DDL" });
    } finally {
      store.close();
    }

    // Fresh DB already contains transcript_files even before writeStageTranscript is invoked.
    const raw1 = new Database(dbPath);
    try {
      expect(hasTable(raw1, "transcript_files")).toBe(true);
      // Simulate pre-Wave-3 DB missing transcript_files -> needsSchemaMigration detects it.
      raw1.exec("DROP TABLE transcript_files;");
      expect(hasTable(raw1, "transcript_files")).toBe(false);
      expect(needsSchemaMigration(raw1)).toBe(true);
    } finally {
      raw1.close();
    }

    // Reopening EnhanceStore recreates transcript_files automatically.
    const store2 = new EnhanceStore(dbPath);
    try {
      store2.upsertMandate({ goal: "Trigger migration" });
    } finally {
      store2.close();
    }
    const raw2 = new Database(dbPath, { readonly: true });
    try {
      expect(hasTable(raw2, "transcript_files")).toBe(true);
    } finally {
      raw2.close();
    }

    // Transcript write & verified read work seamlessly against the unified schema.
    const rel = writeStageTranscript(cwd, "flow-ddl", "stage-1", '{"ok":true}\n');
    expect(rel).toContain("stage-1.jsonl");
    const content = await readRegisteredTranscript(cwd, "flow-ddl", "stage-1", (fh) => fh.readFile("utf8"));
    expect(content).toBe('{"ok":true}\n');
  });

  test("isNodeValidlyReused preserves generic affix formatting reuse while rejecting currency/unit changes", () => {
    const cwd = makeTmp("w3-reuse-");
    writeFileSync(path.join(cwd, "subtotal.txt"), "42\n", "utf8");
    const sha = snapshotWorkspace(cwd).get("subtotal.txt")!.sha256;

    const makeState = (fromGoal: string, toGoal: string): FlowMachineState => ({
      flowId: "flow-reuse",
      mandateId: "m-1",
      cwd,
      status: "running",
      spec: {
        version: 1,
        preset: "custom",
        goal: toGoal,
        nodes: [{ id: "extract", kind: "role", role: "dev", dependsOn: [] }],
        policies: {
          maxConcurrency: 1,
          maxRepairRounds: 2,
          workspaceStrategy: "inherit_only",
          pauseOnWaitingInput: "whole_flow",
          enableSessionReuse: false,
        },
      },
      nodeOrder: ["extract"],
      waves: [["extract"]],
      nodes: {
        extract: {
          nodeId: "extract",
          status: "succeeded",
          waveIndex: 0,
          effectiveWorkspace: "inherit",
          sessionResidency: "none",
          attempt: 1,
          repairRound: 0,
          activeStageId: null,
          worktreePath: null,
          commitRef: null,
          currentModel: null,
          triedModels: [],
          lastHandoffId: null,
          lastHandoff: null,
          lastGateEvidence: null,
          lastError: null,
          lastRepairFeedback: null,
          questionsForUser: [],
          startedAt: null,
          endedAt: null,
        },
      },
      repairRound: 0,
      maxRepairRounds: 2,
      lastRejectionSig: null,
      nextStageSeq: 1,
      boardSeq: 0,
      initialHandoffId: null,
      lastHandoffId: null,
      mergedRef: null,
      reuseAttestations: [{
        nodeId: "extract",
        fromRev: 1,
        toRev: 2,
        reason: "formatting only",
        artifactShas: { "subtotal.txt": sha },
        fromGoal,
        toGoal,
      }],
      startedAt: new Date().toISOString(),
      endedAt: null,
    });

    // Generic prefix/suffix formatting changes remain validly reusable (e.g. USD or EUR display prefix).
    expect(isNodeValidlyReused(
      makeState("Report the total in final.txt", "Report the total in final.txt with USD prefix"),
      "extract",
      2,
    )).toBe(true);
    expect(isNodeValidlyReused(
      makeState("Report the total in final.txt", "Report the total in final.txt with EUR suffix"),
      "extract",
      2,
    )).toBe(true);

    // Semantic currency or unit changes must NOT reuse stale upstream output!
    expect(isNodeValidlyReused(
      makeState("Compute total revenue in USD", "Compute total revenue in EUR"),
      "extract",
      2,
    )).toBe(false);
    expect(isNodeValidlyReused(
      makeState("Compute total revenue in USD", "Compute total revenue"),
      "extract",
      2,
    )).toBe(false);
    expect(isNodeValidlyReused(
      makeState("按美元单位统计总收入", "按欧元单位统计总收入"),
      "extract",
      2,
    )).toBe(false);
  });

  test("recordDiagnostic refuses to persist diagnostics.log through a symlinked .omp-enhance directory", () => {
    const cwd = makeTmp("w3-diag-sym-");
    const foreignDir = makeTmp("w3-diag-foreign-");
    symlinkSync(foreignDir, path.join(cwd, ".omp-enhance"));
    recordDiagnostic("test:symlink", "should stay in memory only", { cwd });
    expect(existsSync(path.join(foreignDir, "diagnostics.log"))).toBe(false);
    expect(getRecentDiagnostics({ cwd, limit: 10 }).some((d) => d.scope === "test:symlink")).toBe(true);
  });

  test("cycle-free extracted leaf modules preserve exact re-export parity", () => {
    expect(coreScope.expandBraceAlternatives).toBe(expandBraceAlternatives);
    expect(coreScope.isWriteTargetPatternContainedIn).toBe(isWriteTargetPatternContainedIn);
    expect(coreScope.validateScopePattern).toBe(validateScopePattern);
    expect(coreScope.validatePermissionGlob).toBe(validatePermissionGlob);
    expect(orchestrator.executeRoleStep).toBe(executeRoleStep);
    expect(orchestrator.resolveRepairTargetIndex).toBe(resolveRepairTargetIndex);
    expect(authPause.formatAuthorizationQuestion).toBe(formatAuthorizationQuestion);
    expect(authPause.applyNodeTemporaryGrants).toBe(applyNodeTemporaryGrants);
    expect(authPause.consumeTemporaryGrants).toBe(consumeTemporaryGrants);
    expect(flowGraphView.describeFlowStatusAndAction).toBe(describeFlowStatusAndAction);
    expect(flowGraphView.isCoordinatorOnlyWaiting).toBe(isCoordinatorOnlyWaiting);
    expect(flowDelivery.buildRevisionContextLine).toBe(hubHelpers.buildRevisionContextLine);
    expect(workflow.formatNodeBrief).toBe(formatNodeBrief);
    expect(settleHandoff.heldDraftNodeId).toBe(heldDraftNodeId);
  });
});

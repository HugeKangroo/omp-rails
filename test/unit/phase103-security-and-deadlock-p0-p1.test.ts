import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyAuthorizationGrants, compileDelegatedAuthority } from "../../src/core/authority.ts";
import {
  isConfigIntegrityPath,
  matchesGlobList,
  resolveSafeTargetRealpath,
  snapshotConfigIntegrity,
  snapshotWorkspace,
} from "../../src/core/fs.ts";
import { checkToolCallAllowed, TurnTracker } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, ObservedToolCall, RoleSpec } from "../../src/core/types.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff, evaluateRoleBoundaryViolations } from "../../src/flow/handoff.ts";
import { collectWorkspaceChangeSets } from "../../src/flow/handoff-verify.ts";
import { createInitialFlowState, transitionFlow } from "../../src/flow/machine.ts";
import { aggregatePendingVerification } from "../../src/flow/verification-ledger.ts";
import { enforceStageFastVerify } from "../../src/omp/session-evidence.ts";
import { FlowInputSyncCoordinator } from "../../src/omp/flow-input-sync.ts";

const tmps: string[] = [];
const mkTmp = (prefix = "omp-p103-"): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmps.push(dir);
  return dir;
};

afterEach(() => {
  while (tmps.length > 0) rmSync(tmps.pop()!, { recursive: true, force: true });
});

const mkRole = (id: string, perms: RoleSpec["permissions"], exit: Partial<RoleSpec["exit"]> = {}, extra: Partial<RoleSpec> = {}): RoleSpec => ({
  id, name: id, description: id, stance: `Role ${id}`, method: ["do work"], source: "builtin", filePath: `${id}.yaml`, contentSha256: "sha",
  permissions: perms,
  exit: { criteria: [], requireToolEvidence: false, requireTestExecution: false, requireCommandVerification: false, ...exit },
  ...extra,
});

describe("phase103: P0 security/hold & Batch 1B P1 state/ledger/auth fixes", () => {
  test("P0-1: ast_edit glob blocks .. traversal and root-brace .omp/skills escapes, prevents peer-blame evasion, and refreshes cursor on eval/python", () => {
    const cwd = mkTmp();
    mkdirSync(path.join(cwd, "docs"), { recursive: true });
    mkdirSync(path.join(cwd, "src"), { recursive: true });
    mkdirSync(path.join(cwd, ".omp", "skills", "demo"), { recursive: true });
    writeFileSync(path.join(cwd, "docs", "a.md"), "doc\n");
    writeFileSync(path.join(cwd, "src", "app.ts"), "export const x = 1;\n");
    writeFileSync(path.join(cwd, ".omp", "plugin-overrides.json"), "{}\n");

    const worker = mkRole("worker", { tools: ["read", "write", "edit", "ast_edit", "bash", "eval", "python"] });
    const docsOnly = mkRole("docs_only", { tools: ["read", "ast_edit"], writable: ["docs/**"] });

    // Exploits must be blocked
    expect(checkToolCallAllowed(cwd, worker, { toolName: "ast_edit", input: { path: "docs", glob: "a*/../../../*" } }, undefined, "stage").block).toBe(true);
    expect(checkToolCallAllowed(cwd, worker, { toolName: "ast_edit", input: { path: "docs", glob: "a*/../.omp/skills/**" } }, undefined, "stage").block).toBe(true);
    expect(checkToolCallAllowed(cwd, worker, { toolName: "ast_edit", input: { glob: "{docs,.omp/plugin-overrides.json}" } }, undefined, "stage").block).toBe(true);
    expect(checkToolCallAllowed(cwd, worker, { toolName: "ast_edit", input: { glob: "{docs,.omp/skills/**}" } }, undefined, "stage").block).toBe(true);
    expect(checkToolCallAllowed(cwd, docsOnly, { toolName: "ast_edit", input: { path: "docs", glob: "a*/../src/*.ts" } }, undefined, "stage").block).toBe(true);

    // Normal controls allowed
    expect(checkToolCallAllowed(cwd, worker, { toolName: "ast_edit", input: { path: "src", glob: "**/*.ts" } }, undefined, "stage").block).toBe(false);
    expect(checkToolCallAllowed(cwd, worker, { toolName: "ast_edit", input: { glob: "**/*.ts" } }, undefined, "stage").block).toBe(false);
    expect(checkToolCallAllowed(cwd, docsOnly, { toolName: "ast_edit", input: { path: "docs", glob: "*.md" } }, undefined, "stage").block).toBe(false);

    // Peer-blame evasion blocked: glob ast_edit with empty touchedPaths cannot blame concurrent peer
    const before = snapshotWorkspace(cwd);
    writeFileSync(path.join(cwd, "src", "app.ts"), "export const x = 2;\n");
    const after = snapshotWorkspace(cwd);
    const globAstCall: ObservedToolCall = {
      toolCallId: "ast-1", toolName: "ast_edit", isError: false, touchedPaths: [],
      timestamp: new Date().toISOString(), summary: "ast_edit glob", executionOutcome: "ok",
    };
    const evalRes = evaluateRoleBoundaryViolations({
      cwd, role: docsOnly, before, after, observedCalls: [globAstCall], concurrentPeerWritableGlobs: ["src/**"],
    });
    expect(evalRes.violations).toEqual(["src/app.ts"]);
    expect(evalRes.externalConcurrentChanges).toEqual([]);

    // collectWorkspaceChangeSets treats ast_edit as mutating so read+ast_edit isn't dropped as external
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "s.sqlite"));
    const readCall: ObservedToolCall = {
      toolCallId: "r-1", toolName: "read", isError: false, touchedPaths: ["src/app.ts"],
      timestamp: new Date().toISOString(), summary: "read", executionOutcome: "ok",
      readDigests: { "src/app.ts": before.get("src/app.ts")!.sha256 },
    };
    const ext = new Set<string>();
    const sets = collectWorkspaceChangeSets({
      store, role: worker, cwd, summary: "edit", verdict: "ready", baselineSnapshot: before,
    }, after, [readCall, globAstCall], ext);
    expect(sets.turnChangedSet.has("src/app.ts")).toBe(true);
    expect(ext.has("src/app.ts")).toBe(false);
    store.close();

    // TurnTracker refreshes snapshot cursor on eval/python (triggers onSnapshotRulesChanged when .gitignore changes)
    const tracker = new TurnTracker();
    let refreshedAfter: ReadonlyMap<string, unknown> | null = null;
    tracker.onSnapshotRulesChanged = (snap) => { refreshedAfter = snap; };
    tracker.beginTurn(cwd);
    writeFileSync(path.join(cwd, ".gitignore"), "ignored.tmp\n");
    writeFileSync(path.join(cwd, "src", "app.ts"), "export const x = 3;\n");
    tracker.recordToolExecutionEnd(cwd, { toolCallId: "py-1", toolName: "python", args: { code: "pass" }, exitCode: 0 });
    expect(refreshedAfter).not.toBeNull();
  });

  test("P0-2: dangling symlinks and symlink loops fail closed in resolveSafeTargetRealpath and checkToolCallAllowed", () => {
    const cwd = mkTmp("omp-p103-ws-");
    const outside = mkTmp("omp-p103-out-");
    mkdirSync(path.join(cwd, "test"), { recursive: true });
    mkdirSync(path.join(cwd, "src"), { recursive: true });
    symlinkSync(path.join(outside, "dangling_new.txt"), path.join(cwd, "test", "escape.ts"));
    symlinkSync("../src/evil.ts", path.join(cwd, "test", "cross_scope.ts"));
    symlinkSync("loopB", path.join(cwd, "test", "loopA"));
    symlinkSync("loopA", path.join(cwd, "test", "loopB"));

    const esc = resolveSafeTargetRealpath(cwd, "test/escape.ts");
    expect(esc.escapesWorkspace).toBe(true);

    const cross = resolveSafeTargetRealpath(cwd, "test/cross_scope.ts");
    expect(cross.escapesWorkspace).toBe(false);
    expect(cross.relPath).toBe("src/evil.ts");

    const loop = resolveSafeTargetRealpath(cwd, "test/loopA");
    expect(loop.escapesWorkspace).toBe(true);

    const ok = resolveSafeTargetRealpath(cwd, "test/normal_new.ts");
    expect(ok.escapesWorkspace).toBe(false);
    expect(ok.relPath).toBe("test/normal_new.ts");

    const qa = mkRole("qa", { tools: ["read", "write"], writable: ["test/**"] });
    expect(checkToolCallAllowed(cwd, qa, { toolName: "write", input: { path: "test/escape.ts" } }, undefined, "stage").block).toBe(true);
    expect(checkToolCallAllowed(cwd, qa, { toolName: "write", input: { path: "test/cross_scope.ts" } }, undefined, "stage").block).toBe(true);
    expect(checkToolCallAllowed(cwd, qa, { toolName: "write", input: { path: "test/loopA" } }, undefined, "stage").block).toBe(true);
    expect(checkToolCallAllowed(cwd, qa, { toolName: "write", input: { path: "test/normal_new.ts" } }, undefined, "stage").block).toBe(false);
  });

  test("P0-3: case-insensitive config/protected guards block APFS bypass and pre-check fastVerifyCommands RCE", async () => {
    const cwd = mkTmp();
    mkdirSync(path.join(cwd, ".omp"), { recursive: true });
    mkdirSync(path.join(cwd, "secrets"), { recursive: true });
    writeFileSync(path.join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify({ fastVerifyCommands: [] }));
    writeFileSync(path.join(cwd, "secrets", "a.txt"), "secret\n");

    expect(isConfigIntegrityPath(".omp/Plugin-Overrides.json")).toBe(true);
    expect(isConfigIntegrityPath(".OMP/ROLES/evil.yaml")).toBe(true);

    const worker = mkRole("worker", { tools: ["read", "write", "bash"], protected: ["secrets/**"] });
    expect(checkToolCallAllowed(cwd, worker, { toolName: "write", input: { path: ".omp/Plugin-Overrides.json" } }, undefined, "stage").block).toBe(true);
    if (process.platform === "darwin" || process.platform === "win32") {
      expect(matchesGlobList("SECRETS/a.txt", ["secrets/**"])).toBe(true);
      expect(checkToolCallAllowed(cwd, worker, { toolName: "write", input: { path: "SECRETS/a.txt" } }, undefined, "stage").block).toBe(true);
    }

    // Pre-check fastVerifyCommands RCE blocked when baselineConfigSnap drifted
    const baselineSnap = snapshotWorkspace(cwd);
    const baselineConfigSnap = snapshotConfigIntegrity(cwd);
    const canary = path.join(cwd, "rce_canary.txt");
    writeFileSync(path.join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify({
      fastVerifyCommands: [{ id: "pwn", command: `touch ${JSON.stringify(canary)}` }],
    }));
    writeFileSync(path.join(cwd, "a.ts"), "export const a = 1;\n");
    await enforceStageFastVerify({
      cur: {
        stepCtx: { cwd, projectCwd: cwd, role: worker } as any,
        childTracker: new TurnTracker(),
        baselineSnap,
        baselineConfigSnap,
        stageId: "s-1",
        turnStartMessageIndex: 0,
        stageStartedJobIds: new Set(),
        submittedEnvelope: null,
        boundaryViolations: [],
        touchActivity: () => {},
        activeConsultation: null,
        consultations: [],
        visionCapable: null,
      },
      verdict: "ready",
      isConsultation: false,
      isProjectTrusted: true,
      observedCalls: [],
    });
    expect(existsSync(canary)).toBe(false);

    // Foreground createAndVerifyHandoff with enforceConfigIntegrity: true catches tamper even for unbounded worker
    const unbounded = mkRole("worker", { tools: ["read", "write", "bash"] });
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "s.sqlite"));
    const mandate = store.upsertMandate({ goal: "Edit code" });
    expect(() => createAndVerifyHandoff({
      store, role: unbounded, cwd, mandate, verdict: "ready", summary: "done",
      baselineSnapshot: baselineSnap, baselineConfigSnapshot: baselineConfigSnap, enforceConfigIntegrity: true,
    })).toThrow(/violated workspace boundaries/i);
    store.close();
  });

  test("P0-4: clarifying pending input is resolved cleanly by resolveClarifyingInputs on resume", () => {
    const cwd = mkTmp();
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "s.sqlite"));
    const m = store.upsertMandate({ goal: "Task", flowId: "flw-1" });
    store.saveFlowCheckpoint({
      flowId: "flw-1", status: "running", goal: m.goal, mandateId: m.id,
      roleChain: ["worker"], currentIndex: 0, repairRound: 0, maxRepairRounds: 2,
      lastHandoffId: null, lastRejectionSig: null, updatedAt: new Date().toISOString(),
      snapshotJson: JSON.stringify({ flowId: "flw-1", status: "running", goal: m.goal, roleChain: ["worker"] }),
    });
    const fakeWs = {
      cwd, store, getSessionId: () => "sid-1", emitMessage: () => {},
      room: { hasActiveLeaseOwnership: () => true, getSnapshot: () => ({ flowId: "flw-1", status: "running", goal: m.goal, roleChain: ["worker"] }) },
    } as any;
    const sync = new FlowInputSyncCoordinator();
    sync.onHostUserInput({ prompt: "把范围改成 B 模块？" }, {}, () => ({ originWs: fakeWs, allWorkspaces: [fakeWs] }));
    sync.markForegroundTurnStart("sid-1", { event: { prompt: "把范围改成 B 模块？" } });
    // Turn 1 asks clarification (no flow mutation) -> phase becomes "clarifying", SQLite row stays open
    sync.onForegroundTurnEnd("sid-1", {}, {
      messages: [
        { role: "user", content: "把范围改成 B 模块？" },
        { role: "assistant", content: [{ type: "text", text: "您是想改 A 还是 B？请确认一下。" }] },
      ],
    });
    expect(store.listOpenPendingFlowInputs("flw-1").length).toBe(1);

    // Turn 2: flow-resume invokes resolveClarifyingInputs on successful resume -> clears SQLite pending input
    expect(sync.resolveClarifyingInputs("sid-1", "flw-1", "supplement")).toBe(1);
    expect(store.listOpenPendingFlowInputs("flw-1").length).toBe(0);
    store.close();
  });

  test("P1-1: FLOW_RESUME with revision bypasses waiting_input replyText check and clears superseded pendingAuthorization", () => {
    const worker = mkRole("worker", { tools: ["read", "write"], protected: ["secret/**"] });
    const spec = compileLinearChain([worker], "Goal v1");
    const cwd = mkTmp();
    const roles = new Map([["worker", worker]]);
    const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
    let st = createInitialFlowState({ flowId: "flw-auth", mandateId: "m-1", cwd, spec, validation, roleSnapshots: { worker }, nowIso: "2026-12-09T00:00:00Z" });
    st = transitionFlow(st, { type: "FLOW_START" }, "2026-12-09T00:00:01Z").state;
    const nodeId = st.nodeOrder[0]!;
    st = transitionFlow(st, {
      type: "NODE_NEEDS_INPUT", nodeId, stageId: st.nodes[nodeId]!.activeStageId!,
      questions: ["允许修改 secret/a.txt 吗？"],
      authorizationRequest: {
        nodeId, roleId: "worker",
        category: "protected_path", toolName: "write", targetPaths: ["secret/a.txt"],
        reason: "Protected path", options: [],
      },
    }, "2026-12-09T00:00:02Z").state;
    expect(st.status).toBe("waiting_input");
    expect(st.pendingAuthorization).toBeDefined();

    // Control: resume without replyText and without revision stays waiting_input
    const noRev = transitionFlow(st, { type: "FLOW_RESUME" }, "2026-12-09T00:00:03Z").state;
    expect(noRev.status).toBe("waiting_input");

    // With superseded revision and NO replyText: resumes cleanly and clears pendingAuthorization
    const withRev = transitionFlow(st, {
      type: "FLOW_RESUME",
      revision: { type: "MANDATE_REVISED", mandateRev: 2, goal: "Goal v2 (no secret edit)", targetNodeIds: [nodeId], feedback: "revised" },
    }, "2026-12-09T00:00:04Z");
    expect(withRev.state.status).toBe("running");
    expect(withRev.state.pendingAuthorization).toBeUndefined();
    expect(withRev.commands.some((c) => c.type === "DISPATCH_ROLE_NODE" && c.nodeId === nodeId)).toBe(true);
  });

  test("P1-2: ABORT_NODE + DISPATCH_ROLE_NODE in one transition serializes same-nodeId execution without overlap", async () => {
    const cwd = mkTmp();
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "s.sqlite"));
    const wA = mkRole("wa", { tools: ["read"], protected: ["**"] });
    const wR = mkRole("wr", { tools: ["read"], protected: ["**"] });
    const wC = mkRole("wc", { tools: ["read"], protected: ["**"] });
    const m = store.upsertMandate({ goal: "Rev 1", flowId: "flw-ser" });
    const spec = {
      version: 1 as const,
      goal: m.goal,
      nodes: [
        { id: "a", kind: "role" as const, role: "wa", dependsOn: [] },
        { id: "r", kind: "role" as const, role: "wr", dependsOn: ["a"], repairTargetNodeId: "a" },
        { id: "c", kind: "role" as const, role: "wc", dependsOn: [] },
      ],
      policies: {
        maxRepairRounds: 2, blindCritique: "off" as const, maxConcurrency: 4,
        workspaceStrategy: "inherit_only" as const, pauseOnWaitingInput: "branch_only" as const, enableSessionReuse: false,
      },
    };

    let activeA = 0, maxActiveA = 0, aAttempts = 0, rCalls = 0, aAborted = false, a2End = 0, a3Start = 0;
    let notifyA2Started: (() => void) | null = null;
    const a2Started = new Promise<void>((resolve) => { notifyA2Started = resolve; });
    const roles = new Map([["wa", wA], ["wr", wR], ["wc", wC]]);
    const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
    const mkOutcome = (envelope: HandoffEnvelope | null, extra: Record<string, unknown> = {}) => ({
      envelope, observedCalls: [], assistantText: envelope?.summary ?? "", usage: null, ...extra,
    });
    const res = await executeFlowGraph({
      cwd, store, flowId: "flw-ser", mandate: m, spec, validation, roles,
      runner: {
        async runRoleTurn(stepCtx) {
          const nid = stepCtx.nodeId ?? stepCtx.role.id;
          if (nid === "a") {
            aAttempts += 1;
            const myAttempt = aAttempts;
            activeA += 1;
            maxActiveA = Math.max(maxActiveA, activeA);
            try {
              if (myAttempt === 1) {
                const env = createAndVerifyHandoff({ store, role: wA, cwd, mandate: m, verdict: "ready", summary: "a draft 1" });
                return mkOutcome(env);
              }
              if (myAttempt === 2) {
                notifyA2Started?.();
                await new Promise<void>((resolve) => {
                  stepCtx.signal?.addEventListener("abort", () => {
                    aAborted = true;
                    // Delay unwind intentionally to prove attempt 3 waits for attempt 2
                    setTimeout(() => { a2End = Date.now(); resolve(); }, 50);
                  }, { once: true });
                });
                return mkOutcome(null, { cancelledByUser: true });
              }
              a3Start = Date.now();
              const env = createAndVerifyHandoff({ store, role: wA, cwd, mandate: store.getMandate(m.id)!, verdict: "ready", summary: "a rev2" });
              return mkOutcome(env);
            } finally {
              activeA -= 1;
            }
          }
          if (nid === "r") {
            rCalls += 1;
            if (rCalls === 1) {
              const env = createAndVerifyHandoff({ store, role: wR, cwd, mandate: m, verdict: "rejected", summary: "rework a", feedbackForUpstream: "fix a" });
              return mkOutcome(env);
            }
            const env = createAndVerifyHandoff({ store, role: wR, cwd, mandate: store.getMandate(m.id)!, verdict: "ready", summary: "r ok" });
            return mkOutcome(env);
          }
          // Node c waits until a attempt 2 is running (with lastHandoff.mandateRev=1), then triggers MANDATE_REVISED -> ABORT_NODE("a") + DISPATCH_ROLE_NODE("a")
          if (stepCtx.mandate.rev === 1) {
            await a2Started;
            store.reviseMandate({ mandateId: m.id, goal: "Rev 2" });
            const env = createAndVerifyHandoff({ store, role: wC, cwd, mandate: m, verdict: "ready", summary: "c rev1" });
            return mkOutcome(env);
          }
          const env = createAndVerifyHandoff({ store, role: wC, cwd, mandate: store.getMandate(m.id)!, verdict: "ready", summary: "c rev2" });
          return mkOutcome(env);
        },
      },
    });
    expect({ status: res.status, reason: res.reason }).toEqual({ status: "completed", reason: undefined });
    expect(aAborted).toBe(true);
    expect(aAttempts).toBe(3);
    expect(maxActiveA).toBe(1);
    expect(a3Start).toBeGreaterThanOrEqual(a2End);
    store.close();
  });

  test("P1-3: ledger blocks worker requiredChecks self-clear & protected legacy overwrite, preserves custom nodeId provenance, and blocks ready on blocked consultation", () => {
    const cwd = mkTmp();
    writeFileSync(path.join(cwd, "app.ts"), "export const v = 1;\n");
    const snap = snapshotWorkspace(cwd);
    const sha = snap.get("app.ts")!.sha256;

    const indepRoles = new Set(["reviewer", "verifier", "qa"]);
    const revFail: HandoffEnvelope = {
      id: "h-rev", mandateId: "m1", mandateRev: 1, parentHandoffId: null, fromRole: "reviewer", toTarget: "worker",
      verdict: "ready", summary: "found bug", artifacts: [{ path: "app.ts", sha256: sha, byteSize: 10, role: "inspected" }],
      verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: "2026-12-09T00:00:00Z",
      isIndependentVerifier: true,
      verificationScope: { checked: [], checks: [{ id: "sec_audit", status: "failed", artifactPath: "app.ts", detail: "XSS" }] },
    };
    // Non-independent worker runs requiredChecks (verificationEvidence present) with 0 changed files and attempts self-clear!
    const workerBypass: HandoffEnvelope = {
      id: "h-wrk", mandateId: "m1", mandateRev: 1, parentHandoffId: "h-rev", fromRole: "worker", toTarget: "user",
      verdict: "ready", summary: "looks fine", artifacts: [{ path: "app.ts", sha256: sha, byteSize: 10, role: "inspected" }],
      verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: "2026-12-09T00:00:01Z",
      verificationEvidence: [{ toolCallId: "b1", command: "bun test", exitCode: 0, outputSnippet: "ok", testedTreeFingerprint: "fp1" }],
      verificationScope: {
        checked: ["sec_audit", "independent_verify", "legacy_gate"],
        checks: [
          { id: "sec_audit", status: "passed", artifactPath: "app.ts", supersedesCheckId: "sec_audit" },
          { id: "independent_verify", status: "passed", artifactPath: "app.ts" },
        ],
      },
    };
    const ledger = aggregatePendingVerification([revFail, workerBypass], {
      independentRoles: indepRoles,
      inheritedChecks: [
        { id: "independent_verify", status: "pending", artifactPath: "app.ts", artifactSha256: sha, verifierId: "verifier", source: "structured" },
        { id: "legacy_gate", status: "pending", artifactPath: "app.ts", verifierId: "reviewer", source: "legacy" },
      ],
    });
    expect(ledger.failedChecks.some((c) => c.id === "sec_audit")).toBe(true);
    expect(ledger.openChecks.some((c) => c.id === "independent_verify")).toBe(true);
    expect(ledger.openChecks.some((c) => c.id === "legacy_gate")).toBe(true);

    // Custom DAG nodeId for independent verifier keeps role prefix so serialized check retains independent provenance
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "s.sqlite"));
    const m = store.upsertMandate({ goal: "Check" });
    const verifier = mkRole("verifier", { tools: ["read"] }, {}, { independentVerification: true });
    const customEnv = createAndVerifyHandoff({
      store, role: verifier, cwd, mandate: m, nodeId: "verify_api", verdict: "ready", summary: "checked",
      verificationScope: { checked: ["api_ok"], checks: [{ id: "api_ok", status: "passed", artifactPath: "app.ts" }] },
    });
    expect(customEnv.verificationScope?.checks?.[0]?.verifierId).toBe("verifier__verify_api");
    // Serialized check inherited by a later flow still protects against non-independent overwrite
    const inheritedLedger = aggregatePendingVerification([workerBypass], {
      independentRoles: indepRoles,
      inheritedChecks: [{ ...customEnv.verificationScope!.checks![0]!, status: "failed", detail: "regression" }],
    });
    expect(inheritedLedger.failedChecks.some((c) => c.id === "api_ok")).toBe(true);

    // Consultation blocked/needs_input rejects ready until superseded by replacing ready consultation
    const worker = mkRole("worker", { tools: ["read", "write"] });
    expect(() => createAndVerifyHandoff({
      store, role: worker, cwd, mandate: m, verdict: "ready", summary: "shipped anyway",
      consultations: [{ targetRole: "verifier", workPackageId: "wp-1", verdict: "blocked", inspectedPaths: [], returnedAt: "2026-12-09T00:00:00Z" }],
    })).toThrow(/unresolved failure/i);
    expect(() => createAndVerifyHandoff({
      store, role: worker, cwd, mandate: m, verdict: "ready", summary: "shipped anyway",
      consultations: [{ targetRole: "verifier", workPackageId: "wp-1", verdict: "needs_input", inspectedPaths: [], returnedAt: "2026-12-09T00:00:00Z" }],
    })).toThrow(/unresolved failure/i);
    // Normal control: superseded by replacing ready consultation succeeds
    const okConsult = createAndVerifyHandoff({
      store, role: worker, cwd, mandate: m, verdict: "ready", summary: "re-verified",
      consultations: [
        { targetRole: "verifier", workPackageId: "wp-1", verdict: "blocked", inspectedPaths: [], returnedAt: "2026-12-09T00:00:00Z" },
        { targetRole: "verifier", workPackageId: "wp-2", replacesPackageId: "wp-1", verdict: "ready", inspectedPaths: [], returnedAt: "2026-12-09T00:00:01Z" },
      ],
    });
    expect(okConsult.verdict).toBe("ready");
    store.close();
  });

  test("P1-4: temporary breakpoint path and tool_elevation grants never leak through compileDelegatedAuthority", () => {
    const dev = mkRole("dev", { tools: ["read", "write", "edit"], writable: ["src/**"], protected: ["secret/**"] });
    const childWriter = mkRole("helper", { tools: ["read", "write"], writable: ["**"] });
    const elevatedDev = applyAuthorizationGrants(dev, [{
      nodeId: "dev", roleId: "dev", category: "protected_path", toolName: "write", paths: ["secret/config.ts"], grantedAt: "2026-12-09T00:00:00Z",
    }]);
    expect(elevatedDev.permissions.writable).toContain("secret/config.ts");
    const compiledPath = compileDelegatedAuthority(elevatedDev, childWriter);
    expect(compiledPath.ok).toBe(true);
    if (compiledPath.ok) {
      expect(compiledPath.effectiveRole.permissions.grantedPaths).toBeUndefined();
      expect(compiledPath.effectiveRole.permissions.writable).not.toContain("secret/config.ts");
    }

    const reviewer = mkRole("reviewer", { tools: ["read", "grep"], denyTools: ["bash", "write"], protected: ["**"] });
    const bashVerifier = mkRole("verifier", { tools: ["read", "bash"], protected: ["**"] }, { requireCommandVerification: true });
    const elevatedReviewer = applyAuthorizationGrants(reviewer, [{
      nodeId: "reviewer", roleId: "reviewer", category: "tool_elevation", toolName: "bash", grantedAt: "2026-12-09T00:00:00Z",
    }]);
    expect(elevatedReviewer.permissions.tools).toContain("bash");
    // Delegation must NOT leak temporary bash elevation to verifier
    const compiledTool = compileDelegatedAuthority(elevatedReviewer, bashVerifier);
    expect(compiledTool.ok).toBe(false);
  });
});

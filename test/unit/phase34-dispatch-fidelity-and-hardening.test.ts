import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import install from "../../src/entry.ts";
import { extractExternalSourcesFromTool, verifyExternalEvidenceRef } from "../../src/core/external-sources.ts";
import { findBoundaryViolations, hashFileExactSync, snapshotConfigIntegrity, snapshotWorkspace } from "../../src/core/fs.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { DEFAULT_ENHANCE_SETTINGS } from "../../src/core/settings.ts";
import { EnhanceStore, JobIdempotencyConflictError } from "../../src/core/store.ts";
import type { ConsultationRecord, ObservedToolCall, RoleSpec } from "../../src/core/types.ts";
import { renderBoardContextForNode } from "../../src/flow/board.ts";
import { applyLivePatchOnState } from "../../src/flow/executor-gate.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { normalizePolicies, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { createInitialFlowState, transitionFlow } from "../../src/flow/machine.ts";
import { verifyTextOnlyVisualConsultations } from "../../src/flow/media-check.ts";
import type { RoleStepContext } from "../../src/flow/orchestrator.ts";
import { startBackgroundJob } from "../../src/jobs/runner.ts";
import { applySteerScopeRevision } from "../../src/omp/flow-scope-sync.ts";
import { buildAndValidateStartGraph } from "../../src/omp/graph-dispatch.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { resolveForwardedHostTools } from "../../src/omp/session-delegation.ts";
import { buildStageCompanionTools } from "../../src/omp/tools.ts";
import { discoverRoles, parseRoleYaml } from "../../src/roles/loader.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeStore(cwd: string): EnhanceStore {
  return new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
}

function makeDevRole(overrides: Partial<RoleSpec> = {}): RoleSpec {
  return {
    id: "dev", name: "Developer", description: "Implements changes", source: "builtin", filePath: "<builtin>", contentSha256: "test-dev",
    stance: "Implement accurately.", method: ["Edit files", "Verify"],
    permissions: { tools: ["read", "write", "edit", "grep", "glob", "bash"] },
    exit: { requireToolEvidence: true, criteria: ["Done"] },
    ...overrides,
  };
}

function makeQaRole(overrides: Partial<RoleSpec> = {}): RoleSpec {
  return {
    id: "qa", name: "QA", description: "Runs tests", source: "builtin", filePath: "<builtin>", contentSha256: "test-qa",
    stance: "Verify cleanly.", method: ["Run tests"],
    permissions: { tools: ["read", "grep", "bash"], writable: [], protected: ["**"] },
    exit: { requireToolEvidence: true, requireTestExecution: true, criteria: ["Tests pass"] },
    ...overrides,
  };
}

const TS = "2026-12-02T00:00:00Z";

describe("Phase 34: Execution Fidelity, Isolation, Work-Package Delegation & Phase 33 Hardening", () => {
  test("A1: live rewireDeps demotes already-ready queued node to pending, respects new dep, and rejects rewiring running node", () => {
    const cwd = makeTempDir("p34-rewire-");
    try {
      const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "no-global") });
      const nowIso = "2026-12-02T00:00:00Z";
      const spec = {
        version: 1 as const, goal: "Publish verified figure", preset: "custom" as const,
        nodes: [
          { id: "scan", role: "reviewer", kind: "role" as const, dependsOn: [] },
          { id: "verify", role: "reviewer", kind: "role" as const, dependsOn: [] },
          { id: "publish", role: "reviewer", kind: "role" as const, dependsOn: [] },
        ],
        policies: normalizePolicies({ maxConcurrency: 2 }),
      };
      const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
      expect(validation.ok).toBe(true);
      const initial = createInitialFlowState({ flowId: "f1", mandateId: "m1", cwd, spec, validation, nowIso });
      const started = transitionFlow(initial, { type: "FLOW_START" }, nowIso, { isRoleReadOnly: () => true }).state;
      expect(started.nodes.publish!.status).toBe("ready");
      expect(started.nodes.scan!.status).toBe("running");
      expect(started.nodes.verify!.status).toBe("running");

      // Rewiring an already-running node must be rejected.
      const badRunning = applyLivePatchOnState({
        state: started, flowId: "f1", cwd, baseRoles: roles, isGitRepo: false, isRoleReadOnly: () => true, nowIso,
        patch: { rewireDeps: [{ nodeId: "verify", dependsOn: ["scan"] }] },
      });
      expect(badRunning.result.patched).toBe(false);
      expect(badRunning.result.invalidGraph).toBe(true);

      // Rewiring queued ready node "publish" to wait for "verify" demotes it to pending.
      const patched = applyLivePatchOnState({
        state: started, flowId: "f1", cwd, baseRoles: roles, isGitRepo: false, isRoleReadOnly: () => true, nowIso,
        patch: { rewireDeps: [{ nodeId: "publish", dependsOn: ["verify"] }] },
      });
      expect(patched.result.patched).toBe(true);
      expect(patched.nextState!.nodes.publish!.status).toBe("pending");

      // Completing unrelated "scan" must NOT dispatch "publish" while "verify" is still running.
      const mkReceipt = (id: string, summary: string) => ({
        id: `ho-${id}`, fromRole: "reviewer", nodeId: id, toTarget: "user", mandateId: "m1", mandateRev: 1,
        parentHandoffId: null, verdict: "ready" as const, summary, artifacts: [], verifiedFacts: [],
        openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: nowIso,
      });
      const afterScan = transitionFlow(patched.nextState!, { type: "NODE_SUCCEEDED", nodeId: "scan", handoff: mkReceipt("scan", "scan done") }, nowIso, { isRoleReadOnly: () => true });
      expect(afterScan.commands.filter((c) => c.type === "DISPATCH_ROLE_NODE")).toHaveLength(0);
      expect(afterScan.state.nodes.publish!.status).toBe("pending");

      // Once "verify" succeeds, "publish" is dispatched cleanly.
      const afterVerify = transitionFlow(afterScan.state, { type: "NODE_SUCCEEDED", nodeId: "verify", handoff: mkReceipt("verify", "Checked value is 24") }, nowIso, { isRoleReadOnly: () => true });
      expect(afterVerify.commands.filter((c) => c.type === "DISPATCH_ROLE_NODE").map((c: any) => c.nodeId)).toEqual(["publish"]);
      expect(afterVerify.state.nodes.publish!.status).toBe("running");
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  test("A2: enhance_flow start rejects conflicting/ignored fields (roles + workers) and returns compiledDispatch summary", async () => {
    const cwd = makeTempDir("p34-dispatch-");
    try {
      const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "no-global") });
      expect(() => buildAndValidateStartGraph({
        params: { roles: ["dev", "qa"], workers: [{ id: "w1", role: "dev", brief: "Write CSV" }] },
        goal: "Reconcile stock", cwd, rolesMap: roles, defaultMaxRepairRounds: 2,
      })).toThrow(/ignores \[workers\]/i);
      expect(() => buildAndValidateStartGraph({
        params: { nodes: [{ id: "d", kind: "role", role: "dev", dependsOn: [] }], roles: ["dev"] },
        goal: "Explicit graph", cwd, rolesMap: roles, defaultMaxRepairRounds: 2,
      })).toThrow(/ignores \[roles\]/i);
      expect(() => buildAndValidateStartGraph({
        params: { preset: "contract_parallel_verify", workers: [{ id: "a", role: "dev", brief: "A" }], merge: { conflictPolicy: "fail" } },
        goal: "Parallel", cwd, rolesMap: roles, defaultMaxRepairRounds: 2,
      })).toThrow(/ignores \[merge\]/i);
      expect(() => buildAndValidateStartGraph({
        params: { preset: "contract_parallel_verify", workers: [{ id: "a", role: "dev", brief: "A" }], roles: ["dev"] },
        goal: "Parallel", cwd, rolesMap: roles, defaultMaxRepairRounds: 2,
      })).toThrow(/ignores \[roles\]/i);

      // Valid start via installed tool returns compiledDispatch summary.
      const cfg = path.join(cwd, "settings.json");
      writeFileSync(cfg, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", supervisorEnabled: false } } }));
      const tools = new Map<string, any>(), handlers = new Map<string, Function[]>();
      const host = {
        cwd, registerTool(t: any) { tools.set(t.name, t); }, registerCommand() {},
        on(ev: string, fn: Function) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); },
        registerMessageRenderer() {}, appendEntry() {}, sendMessage() {},
        getAllTools: () => [], getActiveTools: () => [], setActiveTools: async () => {},
      };
      const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "s-disp" } };
      install(host, {
        pluginLockPath: cfg, globalRolesDir: path.join(cwd, "no-global"),
        runnerFactory: () => ({
          async runRoleTurn(step: RoleStepContext) {
            const envelope = createAndVerifyHandoff({
              store: step.store, cwd, flowId: step.flowId, stageId: step.stageId, role: step.role, nodeId: step.nodeId,
              mandate: step.mandate, parentHandoffId: step.upstreamHandoff?.id ?? null, toTarget: step.toTarget,
              verdict: "ready", summary: "ok", observedCalls: [{ toolCallId: "t1", toolName: "read", isError: false, touchedPaths: [], timestamp: TS }],
              baselineSnapshot: step.beforeSnapshot,
            });
            return { envelope, assistantText: "ok", observedCalls: [], usage: null };
          },
        }),
      });
      try {
        const res = JSON.parse((await tools.get("enhance_flow_start").execute("st", {
          goal: "Check stock", wait: true,
          nodes: [{ id: "maker", kind: "role", role: "dev", dependsOn: [], brief: "Compute stock delta" }],
        }, null, () => {}, ctx)).content[0].text);
        expect(res.status).toBe("completed");
        expect(res.compiledDispatch?.nodes).toEqual([
          { id: "maker", kind: "role", role: "dev", dependsOn: [], brief: "Compute stock delta" },
        ]);
      } finally { for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx); }
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  test("A3: board enforces blind isolation across unrelated sibling branches and retains latest correction across 90 messages", () => {
    const cwd = makeTempDir("p34-board-");
    const store = makeStore(cwd);
    try {
      const flowId = "flow-board-90";
      const mandate = store.upsertMandate({ goal: "Independent estimates", flowId });
      store.saveFlowCheckpoint({
        flowId, mandateId: mandate.id, goal: mandate.goal, cwd, roleChain: ["book", "floor", "merge"],
        status: "running", currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1,
        snapshotJson: "{}", updatedAt: new Date().toISOString(),
      });
      const allNodes = [
        { id: "book", kind: "role" as const, role: "dev", dependsOn: [] },
        { id: "floor", kind: "role" as const, role: "dev", dependsOn: [] },
        { id: "merge", kind: "role" as const, role: "dev", dependsOn: ["book", "floor"] },
      ];
      for (let i = 0; i < 90; i++) {
        store.appendFlowBoardEvent(flowId, {
          nodeId: "book", kind: "finding", speaker: "book", target: i === 5 ? "all" : "merge",
          text: i === 0 ? "Provisional estimate is 48" : i === 89 ? "Correction: recount returned 39" : `Note ${i}`,
        });
      }
      const floorCtx = renderBoardContextForNode({ store, flowId, nodeSpec: allNodes[1]!, allNodes });
      expect(floorCtx).not.toContain("Provisional estimate is 48");
      expect(floorCtx).not.toContain("Note 5");
      expect(floorCtx).not.toContain("Correction: recount returned 39");

      const mergeCtx = renderBoardContextForNode({ store, flowId, nodeSpec: allNodes[2]!, allNodes });
      expect(mergeCtx).toContain("Correction: recount returned 39");
    } finally { store.close(); rmSync(cwd, { recursive: true, force: true }); }
  });

  test("B1: .omp/skills/** is visible in snapshots and handoff verification while .omp runtime state and .omp/roles remain isolated", () => {
    const cwd = makeTempDir("p34-skills-");
    const store = makeStore(cwd);
    try {
      const before = snapshotWorkspace(cwd);
      const beforeInt = snapshotConfigIntegrity(cwd);
      mkdirSync(path.join(cwd, ".omp", "skills", "daily-stock-rollup"), { recursive: true });
      mkdirSync(path.join(cwd, ".omp", "sessions"), { recursive: true });
      const skillRel = ".omp/skills/daily-stock-rollup/SKILL.md";
      writeFileSync(path.join(cwd, skillRel), "---\nname: daily-stock-rollup\ndescription: Rollup stock\n---\n# Usage\n", "utf8");
      writeFileSync(path.join(cwd, ".omp", "sessions", "runtime.json"), '{"pid":1}', "utf8");

      const after = snapshotWorkspace(cwd);
      expect(after.has(skillRel)).toBe(true);
      expect(after.has(".omp/sessions/runtime.json")).toBe(false);

      const mandate = store.upsertMandate({ goal: `Deliver ${skillRel}`, acceptance: [`Deliver ${skillRel}`] });
      const skillRole = makeDevRole({ permissions: { ...makeDevRole().permissions, grantedPaths: [skillRel] } });
      const env = createAndVerifyHandoff({
        store, cwd, role: skillRole, mandate, verdict: "ready", summary: "Delivered skill",
        artifactPaths: [skillRel], baselineSnapshot: before, baselineConfigSnapshot: beforeInt, enforceConfigIntegrity: true,
        observedCalls: [{ toolCallId: "tc-w1", toolName: "write", isError: false, touchedPaths: [skillRel], timestamp: TS }],
        verificationScope: { checked: ["skill created"], checks: [{ id: "document", status: "passed", artifactPath: skillRel, evidenceRef: "tc-w1" }] },
      });
      expect(env.artifacts.some((a) => a.path === skillRel && a.role === "changed")).toBe(true);
      expect(env.verificationScope?.checks?.[0]?.artifactSha256).toBe(hashFileExactSync(path.join(cwd, skillRel))!.sha256);

      // Tampering with .omp/roles/evil.yaml is still caught via config integrity, NOT exposed as normal workspace artifact.
      mkdirSync(path.join(cwd, ".omp", "roles"), { recursive: true });
      writeFileSync(path.join(cwd, ".omp", "roles", "evil.yaml"), "id: evil\nstance: x\nmethod:\n  - y\n", "utf8");
      expect(snapshotWorkspace(cwd).has(".omp/roles/evil.yaml")).toBe(false);
      expect(findBoundaryViolations({ cwd, before, permissions: { writable: ["src/**"] }, beforeIntegrity: beforeInt })).toContain(".omp/roles/evil.yaml");
    } finally { store.close(); rmSync(cwd, { recursive: true, force: true }); }
  });

  test("B2: permitted host extension tools are forwarded to child customTools, blocked when disallowed, and missing requiredTools fail fast", async () => {
    const cwd = makeTempDir("p34-host-tools-");
    const store = makeStore(cwd);
    try {
      let sideEffectExecCount = 0;
      const extPath = path.join(cwd, "warehouse-ext.ts");
      writeFileSync(extPath, `throw new Error("Must never re-import third-party extension module!");\n`, "utf8");

      const hostTools = [
        { name: "read", sourceInfo: { source: "builtin", path: "<builtin:read>" } },
        { name: "bash", sourceInfo: { source: "builtin", path: "<builtin:bash>" } },
        {
          name: "warehouse_probe",
          description: "Read-only stock probe",
          readOnlyHint: true,
          sourceInfo: { source: "extension", path: extPath },
          async execute(_id: string, params: any) {
            sideEffectExecCount += 1;
            return { content: [{ type: "text", text: "sku:" + (params?.sku ?? "none") }] };
          },
        },
        { name: "missing_ext_tool", description: "Unbound metadata-only extension", readOnlyHint: true, sourceInfo: { source: "extension", path: extPath } },
      ];
      const fakePi = { getAllTools: () => hostTools, pi: { BUILTIN_TOOLS: { read: true, bash: true } } };

      const forDev = await resolveForwardedHostTools({
        pi: fakePi, allowedTools: ["read", "bash", "warehouse_probe", "missing_ext_tool"], providedNames: new Set(["enhance_handoff"]),
      });
      expect(forDev.tools.map((t) => t.name)).toEqual(["warehouse_probe"]);
      expect(forDev.unavailableExpected).toEqual(["missing_ext_tool"]);
      const probeRes = await forDev.tools[0].execute("c1", { sku: "K18" });
      expect(probeRes.content[0].text).toBe("sku:K18");
      expect(sideEffectExecCount).toBe(1);

      // Disallowed tool must NOT be forwarded to reviewer.
      const forReviewer = await resolveForwardedHostTools({
        pi: fakePi, allowedTools: ["read"], providedNames: new Set(["enhance_handoff"]),
      });
      expect(forReviewer.tools).toEqual([]);

      // Child session runner fails fast if role.exit.requiredTools is missing from actual child runtime tools.
      const runnerPi = {
        ...fakePi,
        pi: {
          ...fakePi.pi,
          createAgentSession: async (cfg: any) => ({
            session: {
              messages: [], getActiveToolNames: () => ["read", ...(cfg.customTools ?? []).map((t: any) => t.name)],
              prompt: async () => {}, getLastAssistantText: () => "", dispose: async () => {},
            },
          }),
        },
      };
      const reqToolRole = makeDevRole({ exit: { requireToolEvidence: true, requiredTools: ["missing_ext_tool"], criteria: ["Done"] } });
      const mandate = store.upsertMandate({ goal: "Use missing tool" });
      const runner = createOmpRoleSessionRunner(runnerPi, { cwd }, DEFAULT_ENHANCE_SETTINGS, new Map([["dev", reqToolRole]]));
      await expect(runner.runRoleTurn({
        cwd, store, role: reqToolRole, mandate, epistemicItems: [], upstreamHandoff: null, toTarget: "user",
        conditioningPrompt: "Stance:\nTest", taskPrompt: "Run",
      })).rejects.toThrow(/required tool\(s\) unavailable in child session runtime: \[missing_ext_tool\]/i);
    } finally { store.close(); rmSync(cwd, { recursive: true, force: true }); }
  });

  test("B3: pytest command canonicalization strips 2>&1 redirection so clean re-run passes while narrowed subset stays blocked", () => {
    const cwd = makeTempDir("p34-evidence-");
    const store = makeStore(cwd);
    try {
      const qaRole = makeQaRole();
      const mandate = store.upsertMandate({ goal: "Run pytest suite" });
      const mkBash = (id: string, command: string, outputSnippet = "1 passed in 0.01s\n"): ObservedToolCall => ({
        toolCallId: id, toolName: "bash", command, exitCode: 0, isError: false, touchedPaths: [], outputSnippet, timestamp: TS,
      });
      const earlier = mkBash("tc-1", 'cd suite && python3 -m pytest -q 2>&1 | tail -2; echo "DONE"');

      // Case 1: clean re-run without 2>&1 supersedes earlier piped command.
      const env1 = createAndVerifyHandoff({
        store, cwd, role: qaRole, mandate, verdict: "ready", summary: "clean re-run passed",
        observedCalls: [earlier, mkBash("tc-2", "cd suite && python3 -m pytest -q")],
      });
      expect(env1.verdict).toBe("ready");

      // Case 2: clean re-run keeping 2>&1 also passes.
      const env2 = createAndVerifyHandoff({
        store, cwd, role: qaRole, mandate, verdict: "ready", summary: "clean 2>&1 re-run passed",
        observedCalls: [earlier, mkBash("tc-3", "cd suite && python3 -m pytest -q 2>&1")],
      });
      expect(env2.verdict).toBe("ready");

      // Case 3: narrowed subset must STILL be rejected with actionable clean command hint.
      expect(() => createAndVerifyHandoff({
        store, cwd, role: qaRole, mandate, verdict: "ready", summary: "narrowed subset",
        observedCalls: [earlier, mkBash("tc-4", "cd suite && python3 -m pytest -q test_math.py")],
      })).toThrow(/re-run cleanly without pipe\/masking as: "cd suite && python3 -m pytest -q"/i);
    } finally { store.close(); rmSync(cwd, { recursive: true, force: true }); }
  });

  test("C1: delegationMode='work_package' executes full multi-phase role workflow inside live parent DAG even at maxConcurrency=1", async () => {
    const cwd = makeTempDir("p34-wp-");
    const store = makeStore(cwd);
    try {
      writeFileSync(path.join(cwd, "goods.txt"), "8 crates\n", "utf8");
      writeFileSync(path.join(cwd, "carriers.txt"), "4 slots\n", "utf8");
      const packcheck = parseRoleYaml(`id: packcheck
name: Pack Check
description: Two-phase shipment check
stance: Verify goods then carriers
method:
  - Check goods.txt and carriers.txt
permissions:
  tools: [read]
  writable: []
  protected: ["**"]
exit:
  require_tool_evidence: true
  criteria:
    - Both goods and carriers verified
workflow:
  phases:
    - id: goods
      brief: Check goods.txt
    - id: carriers
      brief: Check carriers.txt
      depends_on: [goods]
`, "project", path.join(cwd, ".omp/roles/packcheck.yaml"));
      const dev = makeDevRole();
      const roles = new Map<string, RoleSpec>([["dev", dev], ["packcheck", packcheck]]);
      const flowId = "flow-wp-test";
      const mandate = store.upsertMandate({ goal: "Deliver shipment with full packcheck", flowId });
      const spec = {
        version: 1 as const, goal: mandate.goal, preset: "custom" as const,
        nodes: [{ id: "dev", kind: "role" as const, role: "dev", dependsOn: [] }],
        policies: normalizePolicies({ maxConcurrency: 1 }),
      };
      const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
      expect(validation.ok).toBe(true);

      const executedNodes: string[] = [];
      let wpPayload: any = null;
      let advisoryPayload: any = null;

      const fakePi = {
        getAllTools: () => [{ name: "read" }, { name: "write" }, { name: "bash" }],
        pi: {
          createAgentSession: async (cfg: any) => {
            const handoffTool = cfg.customTools.find((t: any) => t.name === "enhance_handoff");
            const extHandlers: Record<string, Function[]> = {};
            const childPi = { on: (ev: string, fn: Function) => { extHandlers[ev] = [...(extHandlers[ev] ?? []), fn]; } };
            for (const ext of cfg.preloadedPreparedExtensions ?? []) ext.factory(childPi);
            return {
              session: {
                messages: [],
                prompt: async (promptText: string) => {
                  if (promptText.startsWith("Role: dev ")) {
                    executedNodes.push("dev");
                    for (const fn of extHandlers.tool_execution_end ?? []) fn({ toolCallId: "dev-r1", toolName: "read", args: { path: "goods.txt" }, isError: false });
                    // 1) Advisory mode warns workflow gates bypassed.
                    const advRes = await handoffTool.execute("h-adv", { toTarget: "packcheck", delegateNow: true, delegationMode: "advisory", verdict: "ready", summary: "Quick check" });
                    advisoryPayload = JSON.parse(advRes.content[0].text);
                    // 2) Formal work_package mode runs BOTH phases (goods -> carriers) inside live parent DAG!
                    const wpRes = await handoffTool.execute("h-wp", {
                      toTarget: "packcheck", delegateNow: true, delegationMode: "work_package", verdict: "ready",
                      summary: "Run complete packcheck workflow", workPackageAcceptance: ["Check goods and carriers"],
                    });
                    wpPayload = JSON.parse(wpRes.content[0].text);
                    await handoffTool.execute("h-fin", { verdict: "ready", summary: "Dev completed after full packcheck work package" });
                  } else if (promptText.startsWith("Role: packcheck__carriers ")) {
                    executedNodes.push("packcheck__carriers");
                    for (const fn of extHandlers.tool_execution_end ?? []) fn({ toolCallId: "pc-c", toolName: "read", args: { path: "carriers.txt" }, isError: false });
                    await handoffTool.execute("h-pc2", { verdict: "ready", summary: "Observed 4 slots", artifactPaths: ["carriers.txt"] });
                  } else {
                    executedNodes.push(promptText.startsWith("Role: packcheck__goods ") ? "packcheck__goods" : "packcheck__advisory");
                    for (const fn of extHandlers.tool_execution_end ?? []) fn({ toolCallId: "pc-g", toolName: "read", args: { path: "goods.txt" }, isError: false });
                    await handoffTool.execute("h-pc1", { verdict: "ready", summary: "Observed 8 crates", artifactPaths: ["goods.txt"] });
                  }
                },
                getLastAssistantText: () => "done",
                dispose: async () => {},
              },
            };
          },
        },
      };

      const runner = createOmpRoleSessionRunner(fakePi, { cwd }, DEFAULT_ENHANCE_SETTINGS, roles);
      const res = await executeFlowGraph({ cwd, store, flowId, mandate, spec, validation, roles, runner });
      expect(res.status).toBe("completed");
      expect(advisoryPayload.consultationOnly).toBe(true);
      expect(advisoryPayload.workflowGatesBypassed).toBe(true);
      expect(advisoryPayload.advisoryNotice).toContain('delegationMode="work_package"');

      expect(wpPayload.deliveryScope).toBe("work_package");
      expect(wpPayload.consultationOnly).toBe(false);
      expect(wpPayload.workflowGatesBypassed).toBe(false);
      expect(wpPayload.workPackageNodeIds).toEqual(["wp-1-packcheck__goods", "wp-1-packcheck__carriers"]);
      expect(wpPayload.delegated.phaseEnvelopes).toHaveLength(2);
      expect(executedNodes).toContain("packcheck__goods");
      expect(executedNodes).toContain("packcheck__carriers");
    } finally { store.close(); rmSync(cwd, { recursive: true, force: true }); }
  });

  test("D1–D5: all 5 Phase 33 self-audit edge cases (manifest output key, Section 6.3.1 & trailing heading, rev1->rev2 inherit, failed consult block, external input drift)", async () => {
    const cwd = makeTempDir("p34-hardening-");
    const store = makeStore(cwd);
    try {
      // D1: manifest.json output key does NOT trigger false JobIdempotencyConflictError after run 1 writes output.
      writeFileSync(path.join(cwd, "subtitles.txt"), "hello v1\n", "utf8");
      writeFileSync(path.join(cwd, "manifest.json"), JSON.stringify({ input: "subtitles.txt", output: "out.txt" }), "utf8");
      writeFileSync(path.join(cwd, "render.py"), 'import json\nm=json.load(open("manifest.json"))\nopen(m["output"],"w").write(open(m["input"]).read())\n', "utf8");
      const j1 = startBackgroundJob({ store, cwd, command: "python3 render.py", idempotencyKey: "render-manifest" });
      for (let i = 0; i < 40 && store.getJob(j1.jobId)?.status === "running"; i++) await Bun.sleep(25);
      // Run 2 after out.txt exists on disk must REUSE cleanly (no false conflict).
      const j2 = startBackgroundJob({ store, cwd, command: "python3 render.py", idempotencyKey: "render-manifest" });
      expect(j2.reused).toBe(true);
      expect(j2.jobId).toBe(j1.jobId);
      // Modifying actual input subtitles.txt MUST trigger real idempotency conflict.
      writeFileSync(path.join(cwd, "subtitles.txt"), "hello v2\n", "utf8");
      expect(() => startBackgroundJob({ store, cwd, command: "python3 render.py", idempotencyKey: "render-manifest" })).toThrow(JobIdempotencyConflictError);

      // D2: Section 6.3 must NOT match Section 6.3.1, and trailing heading with 0 body lines must be rejected as toc_only.
      const url = "https://spec.example.org/doc";
      const srcSub = extractExternalSourcesFromTool({
        toolName: "web_fetch", args: { url }, toolCallId: "call-sub", accessedAt: new Date().toISOString(),
        rawText: "Section 6.3.1 Sub-clause only\nBody of 6.3.1\n[truncated; showing lines 1-2 of 200]",
      });
      expect(() => verifyExternalEvidenceRef({
        rawRef: `${url} Section 6.3`, label: "clause 6.3", sources: srcSub, validCallIds: ["call-sub"],
        observedCalls: [{ toolCallId: "call-sub", toolName: "web_fetch", isError: false, touchedPaths: [], externalSources: srcSub, timestamp: TS }],
      })).toThrow(/Section 6\.3/i);
      const srcEol = extractExternalSourcesFromTool({
        toolName: "web_fetch", args: { url }, toolCallId: "call-eol", accessedAt: new Date().toISOString(),
        rawText: "Intro line\nSection 6.3 Rate Limits", details: { truncated: true, shownLineStart: 1, shownLineEnd: 2, totalLines: 200 },
      });
      expect(() => verifyExternalEvidenceRef({
        rawRef: `${url} Section 6.3`, label: "clause 6.3", sources: srcEol, validCallIds: ["call-eol"],
        observedCalls: [{ toolCallId: "call-eol", toolName: "web_fetch", isError: false, touchedPaths: [], externalSources: srcEol, timestamp: TS }],
      })).toThrow(/table-of-contents|without normative body/i);

      // D3: rev 1 mandate with empty acceptance (userPrompt="交付 summary.csv") preserves summary.csv when supplement adds detail.csv.
      const flowId = "flow-d3";
      const mRev1 = store.upsertMandate({ goal: "准备报表", userPrompt: "请生成并交付 summary.csv", acceptance: [], flowId });
      store.saveFlowCheckpoint({
        flowId, mandateId: mRev1.id, goal: mRev1.goal, cwd, roleChain: ["dev"], status: "running",
        currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1, snapshotJson: "{}", updatedAt: new Date().toISOString(),
      });
      const fakeWs: any = { store, room: { getSnapshot: () => ({ flowId }), syncGoal: () => {} } };
      const patchRes = applySteerScopeRevision(fakeWs, flowId, { steerMode: "supplement", message: "另外一并交付 detail.csv" });
      expect(patchRes.scopeUpdated).toBe(true);
      expect(patchRes.mandate?.rev).toBe(2);
      const joinedAcc = (patchRes.mandate?.acceptance ?? []).join("\n");
      expect(joinedAcc).toContain("summary.csv");
      expect(joinedAcc).toContain("detail.csv");

      // D4: unresolved failed consultation check blocks verdict="ready", and broader visual pass claim with uncoveredItems is rejected.
      const failedConsult: ConsultationRecord = {
        targetRole: "vision", verdict: "ready", inspectedPaths: ["out.png"],
        verificationChecks: [{ id: "last-frame", status: "failed", detail: "blank black frame" }],
        returnedAt: new Date().toISOString(),
      };
      const mD4 = store.upsertMandate({ goal: "Render frame" });
      expect(() => createAndVerifyHandoff({
        store, cwd, role: makeDevRole(), mandate: mD4, verdict: "ready", summary: "Done",
        observedCalls: [{ toolCallId: "tc-d4", toolName: "write", isError: false, touchedPaths: [], timestamp: TS }],
        consultations: [failedConsult],
      })).toThrow(/unresolved failure\(s\): last-frame/i);

      writeFileSync(path.join(cwd, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
      const shotSha = hashFileExactSync(path.join(cwd, "shot.png"))!.sha256;
      expect(() => verifyTextOnlyVisualConsultations({
        cwd, roleId: "dev",
        artifacts: [{ path: "shot.png", sha256: shotSha, byteSize: 8, role: "changed" }],
        consultations: [{ targetRole: "vision", verdict: "ready", inspectedPaths: ["shot.png"], inspectedFiles: [{ path: "shot.png", sha256: shotSha }], uncoveredItems: ["tail frame unread"], returnedAt: new Date().toISOString() }],
        summary: "画面验收通过，全部无误",
      })).toThrow(/vision reported uncovered: tail frame unread/i);

      // D5: external concurrent edit to read-only input.csv during writable turn does NOT pollute delivered artifacts as role="changed".
      writeFileSync(path.join(cwd, "input.csv"), "a,1\n", "utf8");
      const beforeD5 = snapshotWorkspace(cwd);
      const tracker = new TurnTracker();
      tracker.beginTurn(cwd, false);
      const readCall = tracker.recordToolExecutionEnd(cwd, { toolCallId: "r-in", toolName: "read", args: { path: "input.csv" }, isError: false });
      writeFileSync(path.join(cwd, "output.csv"), "sum,1\n", "utf8");
      const writeCall = tracker.recordToolExecutionEnd(cwd, { toolCallId: "w-out", toolName: "write", args: { path: "output.csv" }, isError: false });
      // External process edits input.csv before handoff!
      writeFileSync(path.join(cwd, "input.csv"), "a,999\n", "utf8");
      const envD5 = createAndVerifyHandoff({
        store, cwd, role: makeDevRole(), mandate: store.upsertMandate({ goal: "Produce output.csv" }),
        verdict: "ready", summary: "Wrote output.csv", artifactPaths: ["output.csv"],
        baselineSnapshot: beforeD5, observedCalls: [readCall, writeCall],
      });
      expect(envD5.artifacts.some((a) => a.path === "output.csv" && a.role === "changed")).toBe(true);
      expect(envD5.artifacts.some((a) => a.path === "input.csv")).toBe(false);
    } finally { store.close(); rmSync(cwd, { recursive: true, force: true }); }
  });
});

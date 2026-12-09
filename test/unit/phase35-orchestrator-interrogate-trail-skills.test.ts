import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import install from "../../src/entry.ts";
import {
  DEFAULT_ENHANCE_SETTINGS,
  loadEnhanceSettings,
  resolveEffectiveRoleModelSpec,
  resolveRoleRuntimeConfig,
} from "../../src/core/settings.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { EnhanceSettings, HandoffEnvelope, RoleSpec } from "../../src/core/types.ts";
import { renderBoardContextForNode } from "../../src/flow/board.ts";
import {
  appendDecisionTrailRow,
  auditDecisionTrail,
  DECISION_TRAIL_HEADER,
  getDecisionTrailPath,
  readDecisionTrail,
  sanitizeTsvCell,
} from "../../src/flow/decision-trail.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileInterrogateGraph, compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createInitialFlowState, transitionFlow } from "../../src/flow/machine.ts";
import type { RoleSessionRunner, RoleStepContext } from "../../src/flow/orchestrator.ts";
import { listBundledSkills } from "../../src/omp/commands.ts";
import { enrichAuthoritativeFlowPayload } from "../../src/omp/flow-delivery.ts";
import { buildAndValidateStartGraph } from "../../src/omp/graph-dispatch.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { FlowSessionPool } from "../../src/omp/session-pool.ts";
import { SessionBaselineManager } from "../../src/omp/workspace.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");
const BUILTIN_ROLES_DIR = path.join(REPO_ROOT, "roles");
const TS = "2026-12-02T12:00:00Z";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeStore(cwd: string): EnhanceStore {
  return new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
}

function makeFakeHost(cwd: string, initialModel?: { provider: string; id: string; input?: string[] }) {
  const commands = new Map<string, { description: string; handler: Function; getArgumentCompletions?: Function }>();
  const tools = new Map<string, any>();
  const sentMessages: Array<{ msg: any; opts: any }> = [];
  let activeModel: any = initialModel ?? { provider: "default", id: "base-model", input: ["text"] };
  let thinkingLevel = "medium";
  let activeTools = ["read", "grep", "glob", "find", "lsp", "edit", "write", "apply_patch", "bash"];
  const modelsList = [
    activeModel,
    { provider: "brain", id: "opus-4", input: ["text", "image"] },
    { provider: "fast", id: "worker-1", input: ["text"] },
    { provider: "vis", id: "vision-1", input: ["text", "image"] },
  ];
  const pi: any = {
    cwd,
    pi: { settings: {} },
    registerCommand: (name: string, spec: any) => commands.set(name, spec),
    registerTool: (def: any) => tools.set(def.name, def),
    on: () => {},
    sendMessage: (msg: any, opts: any) => sentMessages.push({ msg, opts }),
    getAllTools: () => activeTools.map((name) => ({ name })),
    getActiveTools: () => [...activeTools],
    setActiveTools: async (next: string[]) => { activeTools = [...next]; },
    setModel: async (m: any) => { activeModel = m; ctx.model = m; },
    getModel: () => activeModel,
    getThinkingLevel: () => thinkingLevel,
    setThinkingLevel: (lvl: string) => { thinkingLevel = lvl; },
    appendEntry: () => {},
  };
  const ctx: any = {
    cwd,
    hasUI: false,
    model: activeModel,
    models: {
      list: () => modelsList,
      resolve: (spec: string) => {
        if (spec === "@slow" || spec === "@plan") return modelsList[1];
        if (spec === "@smol" || spec === "@task") return modelsList[2];
        if (spec === "@vision") return modelsList[3];
        return modelsList.find((m) => `${m.provider}/${m.id}` === spec || m.id === spec);
      },
    },
    sessionManager: { getSessionId: () => "sess-p35", getBranch: () => [], getEntries: () => [] },
    ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {} },
    isProjectTrusted: () => true,
  };
  return { pi, ctx, commands, tools, sentMessages, getModel: () => activeModel, getThinking: () => thinkingLevel, modelsList };
}

describe("Phase 35: Dual-Model Orchestrator, Empirical Interrogate, Decision Trail & Opt-In Skills", () => {
  test("T1a: Dual-Model settings parsing, role precedence (explicit > brain/worker > inherit), and foreground coordinator override/restore", async () => {
    const cwd = makeTempDir("p35-dual-settings-");
    try {
      mkdirSync(path.join(cwd, ".omp"), { recursive: true });
      writeFileSync(
        path.join(cwd, ".omp", "plugin-overrides.json"),
        JSON.stringify({
          settings: {
            "omp-enhance": {
              brainModel: "brain/opus-4:high",
              workerModel: "fast/worker-1:low",
              escalateToBrainAfterFailures: 3,
            },
          },
        }),
      );
      const settings = loadEnhanceSettings({ cwd, pluginLockPath: path.join(cwd, "no-lock.json"), isProjectTrusted: true });
      expect(settings.brainModel).toBe("brain/opus-4:high");
      expect(settings.workerModel).toBe("fast/worker-1:low");
      expect(settings.escalateToBrainAfterFailures).toBe(3);

      const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "g-roles"), builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true });
      const { pi, ctx, getModel, getThinking } = makeFakeHost(cwd);

      // Brain roles inherit brainModel; worker roles inherit workerModel; vision keeps explicit @vision; supervisor keeps supervisorModel.
      expect(resolveEffectiveRoleModelSpec(roles.get("coordinator")!, settings)).toBe("brain/opus-4:high");
      expect(resolveEffectiveRoleModelSpec(roles.get("planner")!, settings)).toBe("brain/opus-4:high");
      expect(resolveEffectiveRoleModelSpec(roles.get("reviewer")!, settings)).toBe("brain/opus-4:high");
      expect(resolveEffectiveRoleModelSpec(roles.get("dev")!, settings)).toBe("fast/worker-1:low");
      expect(resolveEffectiveRoleModelSpec(roles.get("qa")!, settings)).toBe("fast/worker-1:low");
      expect(resolveEffectiveRoleModelSpec(roles.get("vision")!, settings)).toBe("@vision");
      expect(resolveEffectiveRoleModelSpec(roles.get("supervisor")!, settings)).toBe("@advisor");

      const devRuntime = resolveRoleRuntimeConfig(roles.get("dev")!, pi, ctx, settings);
      expect((devRuntime.model as any).id).toBe("worker-1");
      expect(devRuntime.thinkingLevel).toBe("low");

      const plannerRuntime = resolveRoleRuntimeConfig(roles.get("planner")!, pi, ctx, settings);
      expect((plannerRuntime.model as any).id).toBe("opus-4");
      expect(plannerRuntime.thinkingLevel).toBe("high");

      // Empty defaults keep legacy inherit behavior intact.
      expect(resolveEffectiveRoleModelSpec(roles.get("dev")!, DEFAULT_ENHANCE_SETTINGS)).toBeUndefined();
      expect(resolveEffectiveRoleModelSpec(roles.get("coordinator")!, DEFAULT_ENHANCE_SETTINGS)).toBeUndefined();

      // Foreground SessionBaselineManager switches coordinator to brainModel and restores baseModel on /coord off.
      const baselines = new SessionBaselineManager();
      await baselines.applyRoleOverrides("s1", roles.get("coordinator")!, pi, ctx, settings);
      expect(getModel().id).toBe("opus-4");
      expect(getThinking()).toBe("high");

      await baselines.applyRoleOverrides("s1", null, pi, ctx, settings);
      expect(getModel().id).toBe("base-model");
      expect(getThinking()).toBe("medium");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("T1b: Cross-node repeated repair rejection escalates worker node to brainModel at threshold and clears on success (+ disabled control)", () => {
    const cwd = makeTempDir("p35-cross-esc-");
    try {
      const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "g"), builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true });
      const spec = compileLinearChain([roles.get("dev")!, roles.get("qa")!], "Fix auth edge case", {
        maxRepairRounds: 3,
        escalationBrainModel: "brain/opus-4",
        escalateAfterFailures: 2,
      });
      const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
      expect(validation.ok).toBe(true);

      let state = createInitialFlowState({ flowId: "flow-esc-1", mandateId: "m-1", cwd, spec, validation, nowIso: TS });
      state = transitionFlow(state, { type: "FLOW_START" }, TS).state;
      const makeHo = (id: string, role: string, verdict: "ready" | "rejected", fb?: string): HandoffEnvelope => ({
        id, mandateId: "m-1", mandateRev: 1, parentHandoffId: null, fromRole: role, toTarget: verdict === "rejected" ? "dev" : "qa",
        verdict, summary: fb ?? "ok", artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: fb ?? null, observedUsage: null, createdAt: TS,
      });

      // Initial dev succeeds -> qa rejects #1 (repairRound=1 < threshold 2 => NO escalation yet)
      state = transitionFlow(state, { type: "NODE_SUCCEEDED", nodeId: "dev", handoff: makeHo("h1", "dev", "ready") }, TS).state;
      const r1 = transitionFlow(state, { type: "NODE_REJECTED", nodeId: "qa", handoff: makeHo("h2", "qa", "rejected", "Bug A failed"), feedback: "Bug A failed" }, TS);
      state = r1.state;
      const d1 = r1.commands.find((c) => c.type === "DISPATCH_ROLE_NODE" && c.nodeId === "dev");
      expect(d1 && d1.type === "DISPATCH_ROLE_NODE" ? d1.modelOverride : undefined).toBeUndefined();
      expect(state.nodes.dev!.escalatedModel ?? null).toBeNull();

      // Dev succeeds repair #1 -> qa rejects #2 (repairRound=2 >= threshold 2 => ESCALATES to brain/opus-4!)
      state = transitionFlow(state, { type: "NODE_SUCCEEDED", nodeId: "dev", handoff: makeHo("h3", "dev", "ready") }, TS).state;
      const r2 = transitionFlow(state, { type: "NODE_REJECTED", nodeId: "qa", handoff: makeHo("h4", "qa", "rejected", "Bug B still failing"), feedback: "Bug B still failing" }, TS);
      state = r2.state;
      const d2 = r2.commands.find((c) => c.type === "DISPATCH_ROLE_NODE" && c.nodeId === "dev");
      expect(d2 && d2.type === "DISPATCH_ROLE_NODE" ? d2.modelOverride : undefined).toBe("brain/opus-4");
      expect(state.nodes.dev!.escalatedModel).toBe("brain/opus-4");
      expect(r2.commands.some((c) => c.type === "APPEND_BOARD" && c.entry.speaker === "orchestrator" && c.entry.text.includes("[Orchestrator Escalation]"))).toBe(true);

      // Once dev succeeds after brain escalation, escalatedModel resets to null so future work returns to workerModel!
      state = transitionFlow(state, { type: "NODE_SUCCEEDED", nodeId: "dev", handoff: makeHo("h5", "dev", "ready") }, TS).state;
      expect(state.nodes.dev!.escalatedModel).toBeNull();

      // Negative control: escalateAfterFailures = 0 disables escalation completely.
      const specOff = compileLinearChain([roles.get("dev")!, roles.get("qa")!], "No escalation", {
        maxRepairRounds: 3,
        escalationBrainModel: "brain/opus-4",
        escalateAfterFailures: 0,
      });
      const valOff = validateFlowGraph({ spec: specOff, roles, isGitRepo: false });
      let sOff = createInitialFlowState({ flowId: "flow-esc-off", mandateId: "m-2", cwd, spec: specOff, validation: valOff, nowIso: TS });
      sOff = transitionFlow(sOff, { type: "FLOW_START" }, TS).state;
      sOff = transitionFlow(sOff, { type: "NODE_SUCCEEDED", nodeId: "dev", handoff: makeHo("o1", "dev", "ready") }, TS).state;
      sOff = transitionFlow(sOff, { type: "NODE_REJECTED", nodeId: "qa", handoff: makeHo("o2", "qa", "rejected", "Fail 1"), feedback: "Fail 1" }, TS).state;
      sOff = transitionFlow(sOff, { type: "NODE_SUCCEEDED", nodeId: "dev", handoff: makeHo("o3", "dev", "ready") }, TS).state;
      const rOff2 = transitionFlow(sOff, { type: "NODE_REJECTED", nodeId: "qa", handoff: makeHo("o4", "qa", "rejected", "Fail 2"), feedback: "Fail 2" }, TS);
      const dOff2 = rOff2.commands.find((c) => c.type === "DISPATCH_ROLE_NODE" && c.nodeId === "dev");
      expect(dOff2 && dOff2.type === "DISPATCH_ROLE_NODE" ? dOff2.modelOverride : undefined).toBeUndefined();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("T1c: Mid-turn handoff-thrash hot-switches worker session to brainModel, logs trail, and resets warm session back to workerModel on next turn", async () => {
    const cwd = makeTempDir("p35-midturn-esc-");
    const store = makeStore(cwd);
    try {
      const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "g"), builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true });
      const mandate = store.upsertMandate({ goal: "Run check and hand off", flowId: "flow-mid-1" });
      store.saveFlowCheckpoint({
        flowId: "flow-mid-1", mandateId: mandate.id, goal: mandate.goal, cwd, roleChain: ["qa"], status: "running",
        currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 2, snapshotJson: "{}", updatedAt: TS,
      });
      const settings: EnhanceSettings = {
        ...DEFAULT_ENHANCE_SETTINGS,
        brainModel: "brain/opus-4",
        workerModel: "fast/worker-1",
        escalateToBrainAfterFailures: 2,
      };
      const { pi, ctx, modelsList } = makeFakeHost(cwd);
      const setModelCalls: string[] = [];
      let createdTurnCount = 0;

      pi.pi.createAgentSession = async (opts: any) => {
        const handoffTool = opts.customTools.find((t: any) => t.name === "enhance_handoff");
        const session: any = {
          messages: [],
          setModel: async (m: any) => { setModelCalls.push(`${m.provider}/${m.id}`); },
          setActiveTools: async () => {},
          getLastAssistantText: () => "done",
          dispose: async () => {},
          prompt: async () => {
            createdTurnCount += 1;
            if (createdTurnCount === 1) {
              // 1st invalid handoff (qa requires bash test execution) -> no escalation yet
              const e1 = await handoffTool.execute("c1", { verdict: "ready", summary: "attempt 1" });
              expect(e1.isError).toBe(true);
              expect(setModelCalls).toEqual([]);
              // 2nd consecutive invalid handoff -> triggers hot-switch to brain/opus-4!
              const e2 = await handoffTool.execute("c2", { verdict: "ready", summary: "attempt 2" });
              expect(e2.isError).toBe(true);
              expect(e2.content[0].text).toContain("brain/opus-4");
              expect(setModelCalls).toEqual(["brain/opus-4"]);
              // 3rd call (now running as brain): submit blocked/needs_input which passes without bash
              const ok3 = await handoffTool.execute("c3", { verdict: "needs_input", summary: "Escalated brain clarified gap", questionsForUser: ["Confirm target env?"] });
              expect(ok3.isError).toBeUndefined();
            } else {
              // Turn 2 on reused warm session: should have returned to workerModel before prompt!
              const ok = await handoffTool.execute("c4", { verdict: "needs_input", summary: "Warm turn on worker", questionsForUser: ["Next?"] });
              expect(ok.isError).toBeUndefined();
            }
          },
        };
        return { session };
      };

      const pool = new FlowSessionPool(pi, { cwd });
      const runner = createOmpRoleSessionRunner(pi, ctx, settings, roles, 0, true);
      const baseStep: RoleStepContext = {
        cwd, store, role: roles.get("qa")!, mandate, epistemicItems: [], upstreamHandoff: null, userSteers: [],
        toTarget: "user", flowId: "flow-mid-1", nodeId: "qa", stageId: "st-1",
        conditioningPrompt: "Stance:\nVerify.", taskPrompt: "Run verify",
        keepSessionWarm: true, reuseSession: false, sessionPool: pool,
      };
      const out1 = await runner.runRoleTurn(baseStep);
      expect(out1.envelope?.verdict).toBe("needs_input");
      expect(out1.modelLabel).toBe("brain/opus-4");
      expect(out1.sessionWarm).toBe(true);

      // Verify board event & decision trail logged the hot-switch escalation
      const boardEvents = store.listFlowBoardEvents("flow-mid-1");
      expect(boardEvents.some((e) => e.speaker === "orchestrator" && e.text.includes("Hot-switched fast/worker-1 → brain/opus-4"))).toBe(true);
      const trailRows = readDecisionTrail(cwd, "flow-mid-1");
      expect(trailRows.some((r) => r.phase === "escalate" && r.result.includes("brain/opus-4"))).toBe(true);

      // Turn 2 reuses warm handle without modelOverride -> automatically resets back to fast/worker-1!
      const out2 = await runner.runRoleTurn({ ...baseStep, stageId: "st-2", reuseSession: true });
      expect(setModelCalls).toEqual(["brain/opus-4", "fast/worker-1"]);
      expect(out2.modelLabel).toBe("fast/worker-1");
      expect(modelsList.length).toBeGreaterThan(2);

      // Negative control: escalateToBrainAfterFailures = 0 never calls setModel.
      const negCalls: string[] = [];
      pi.pi.createAgentSession = async (opts: any) => {
        const handoffTool = opts.customTools.find((t: any) => t.name === "enhance_handoff");
        return {
          session: {
            messages: [],
            setModel: async (m: any) => { negCalls.push(`${m.provider}/${m.id}`); },
            getLastAssistantText: () => "",
            dispose: async () => {},
            prompt: async () => {
              await handoffTool.execute("n1", { verdict: "ready", summary: "bad 1" });
              await handoffTool.execute("n2", { verdict: "ready", summary: "bad 2" });
              await handoffTool.execute("n3", { verdict: "needs_input", summary: "ask", questionsForUser: ["Q?"] });
            },
          },
        };
      };
      const negRunner = createOmpRoleSessionRunner(pi, ctx, { ...settings, escalateToBrainAfterFailures: 0 }, roles, 0, true);
      const negOut = await negRunner.runRoleTurn({ ...baseStep, stageId: "st-neg", keepSessionWarm: false, reuseSession: false, sessionPool: undefined });
      expect(negCalls).toEqual([]);
      expect(negOut.modelLabel).toBe("fast/worker-1");
    } finally {
      store.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("T2: preset='interrogate' compiles blind-isolated read-only adversaries + empirical verifier, enforces board isolation, and rejects conflicting params", () => {
    const cwd = makeTempDir("p35-interrogate-");
    const store = makeStore(cwd);
    try {
      const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "g"), builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true });
      const built = buildAndValidateStartGraph({
        params: { preset: "interrogate" },
        goal: "Audit token refresh race conditions in auth.ts",
        cwd,
        rolesMap: roles,
        defaultMaxRepairRounds: 2,
      });
      expect(built.validation.ok).toBe(true);
      expect(built.spec.preset).toBe("interrogate");
      expect(built.validation.leaseMode).toBe("read");
      expect(built.validation.hasWritableNodes).toBe(false);
      expect(built.validation.waves).toEqual([["adversary-1", "adversary-2"], ["verifier"]]);
      expect(built.spec.policies.maxRepairRounds).toBe(0);

      for (const n of built.spec.nodes) {
        expect(n.writableScope).toEqual([]);
        expect(n.tools).toContain("bash");
        expect(n.tools).not.toContain("edit");
        expect(n.tools).not.toContain("write");
        expect(n.tools).not.toContain("apply_patch");
      }

      // Blind isolation: adversary-1's finding MUST NOT leak to adversary-2, MUST be visible to downstream verifier!
      const mInt = store.upsertMandate({ goal: "Audit token refresh race conditions in auth.ts", flowId: "flow-int-1" });
      store.saveFlowCheckpoint({
        flowId: "flow-int-1", mandateId: mInt.id, goal: mInt.goal, cwd, roleChain: ["adversary-1", "adversary-2", "verifier"], status: "running",
        currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 0, snapshotJson: "{}", updatedAt: TS,
      });
      store.appendFlowBoardEvent("flow-int-1", {
        nodeId: "adversary-1", kind: "finding", speaker: "adversary-1", target: "all",
        text: "PROVEN: repro `bun test auth.test.ts` exited 1 on expired token race",
      });
      const adv2Ctx = renderBoardContextForNode({ store, flowId: "flow-int-1", nodeSpec: built.spec.nodes[1]!, allNodes: built.spec.nodes });
      expect(adv2Ctx ?? "").not.toContain("expired token race");
      const verifierCtx = renderBoardContextForNode({ store, flowId: "flow-int-1", nodeSpec: built.spec.nodes[2]!, allNodes: built.spec.nodes });
      expect(verifierCtx).toContain("expired token race");

      // Custom verifierRole="reviewer" compiles cleanly without exceeding reviewer's read-only capabilities.
      const customSpec = compileInterrogateGraph({
        goal: "Check docs accuracy",
        adversaries: [{ id: "adv-spec", role: "reviewer", brief: "Audit spec links" }],
        verifierRole: "reviewer",
      });
      const customVal = validateFlowGraph({ spec: customSpec, roles, isGitRepo: false });
      expect(customVal.ok).toBe(true);
      expect(customSpec.nodes.map((n) => n.id)).toEqual(["adv-spec", "verifier"]);

      // Conflicting dispatch parameters are rejected immediately.
      expect(() =>
        buildAndValidateStartGraph({
          params: { preset: "interrogate", workers: [{ role: "dev", brief: "edit" }] },
          goal: "Bad mix", cwd, rolesMap: roles, defaultMaxRepairRounds: 2,
        }),
      ).toThrow(/Conflicting enhance_flow_start parameters/);
    } finally {
      store.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("T3: decisions.tsv sanitizes formula injection, logs executeFlowGraph milestones, audits handoff pointers, exposes decisionTrailPath, and renders /flow trail", async () => {
    const cwd = makeTempDir("p35-trail-");
    const store = makeStore(cwd);
    try {
      // Formula-injection & tab/newline sanitization
      expect(sanitizeTsvCell("=CMD('calc')\t+bad\nline")).toBe("'=CMD('calc') +bad line");
      expect(sanitizeTsvCell("+1+1")).toBe("'+1+1");
      expect(sanitizeTsvCell("-2+3")).toBe("'-2+3");
      expect(sanitizeTsvCell("@SUM(A1:A2)")).toBe("'@SUM(A1:A2)");
      expect(sanitizeTsvCell("normal\tcell\r\nvalue")).toBe("normal cell value");

      // Run a real graph flow and verify decisions.tsv creation + valid SQLite audit
      const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "g"), builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true });
      const mandate = store.upsertMandate({ goal: "Build and verify trail", flowId: "flow-trail-1" });
      const spec = compileLinearChain([roles.get("planner")!], mandate.goal, { maxRepairRounds: 0 });
      const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
      const runner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          const env: HandoffEnvelope = {
            id: "ho-trail-real-1", mandateId: mandate.id, mandateRev: mandate.rev, parentHandoffId: null,
            fromRole: stepCtx.role.id, toTarget: "user", verdict: "ready", summary: "Plan locked",
            artifacts: [], verifiedFacts: [{ claim: "checked", evidenceRef: "read:1" }],
            openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: TS,
          };
          store.saveHandoff(env);
          return { envelope: env, observedCalls: [], assistantText: "Plan locked", usage: null };
        },
      };
      const execRes = await executeFlowGraph({ cwd, store, flowId: "flow-trail-1", mandate, spec, validation, roles, runner });
      expect(execRes.status).toBe("completed");

      const trailPath = getDecisionTrailPath(cwd, "flow-trail-1");
      expect(existsSync(trailPath)).toBe(true);
      const rawLines = readFileSync(trailPath, "utf8").trim().split("\n");
      expect(rawLines[0]).toBe(DECISION_TRAIL_HEADER);

      const goodAudit = auditDecisionTrail(cwd, "flow-trail-1", store);
      expect(goodAudit.ok).toBe(true);
      expect(goodAudit.rows.map((r) => r.phase)).toEqual(["start", "node_done", "settled"]);

      // Enriched authoritative payload exposes decisionTrailPath
      const fakeWs: any = { cwd, store, room: { getSnapshot: () => ({ flowId: "flow-trail-1", mandateId: mandate.id, stages: [] }) } };
      const enriched = enrichAuthoritativeFlowPayload(fakeWs, { status: "completed", flowId: "flow-trail-1" }, { flowId: "flow-trail-1", mandateId: mandate.id });
      expect(enriched.decisionTrailPath).toBe(trailPath);

      // Append forged handoff row -> auditDecisionTrail MUST flag it!
      appendDecisionTrailRow(cwd, "flow-trail-1", {
        phase: "node_done", decision: "node:ghost", why: "fabricated", evidence: "handoff:fake-999", result: "succeeded",
      });
      const badAudit = auditDecisionTrail(cwd, "flow-trail-1", store);
      expect(badAudit.ok).toBe(false);
      expect(badAudit.issues.some((i) => i.reason.includes("fake-999"))).toBe(true);
    } finally {
      store.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("T4: Bundled opt-in skills, package.json wiring, /coord status dual-model, /coord skill, /coord btw non-disruptive query, /flow trail, and strict command list", async () => {
    const cwd = makeTempDir("p35-commands-");
    try {
      // 1) All bundled skills exist with disable-model-invocation: true
      const skills = listBundledSkills();
      expect(skills.map((s) => s.name)).toEqual(["doc-sync", "grill-me", "interrogate", "reframe", "sharpen", "unslop"]);
      for (const sk of skills) {
        expect(sk.disableModelInvocation).toBe(true);
        expect(sk.description.length).toBeGreaterThan(15);
      }

      // 2) package.json exposes skills + minimal intent settings (including optional dual-model overrides)
      const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
      expect(pkg.files).toContain("skills");
      expect(pkg.omp.settings.brainModel.default).toBe("");
      expect(pkg.omp.settings.workerModel.default).toBe("");
      expect(pkg.omp.settings.rigor.default).toBe("balanced");

      // 3) Install extension with project dual-model overrides
      mkdirSync(path.join(cwd, ".omp"), { recursive: true });
      writeFileSync(
        path.join(cwd, ".omp", "plugin-overrides.json"),
        JSON.stringify({ settings: { "omp-enhance": { brainModel: "brain/opus-4", workerModel: "fast/worker-1", escalateToBrainAfterFailures: 2 } } }),
      );
      const host = makeFakeHost(cwd);
      install(host.pi, { globalRolesDir: path.join(cwd, "g-roles"), builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: path.join(cwd, "no-lock.json") });

      // Top-level commands strictly preserved as ["coord", "flow", "role"]
      expect([...host.commands.keys()].sort()).toEqual(["coord", "flow", "role"]);

      // Backward-compatible empty-prefix completions + typed completions for skill/btw/trail
      expect(host.commands.get("coord")!.getArgumentCompletions!("").map((c: any) => c.value)).toEqual(["on", "off", "status", "toggle"]);
      expect(host.commands.get("coord")!.getArgumentCompletions!("sk").map((c: any) => c.value)).toEqual(["skill "]);
      expect(host.commands.get("coord")!.getArgumentCompletions!("bt").map((c: any) => c.value)).toEqual(["btw "]);
      expect(host.commands.get("coord")!.getArgumentCompletions!("skill ref").map((c: any) => c.value)).toEqual(["skill reframe"]);
      expect(host.commands.get("flow")!.getArgumentCompletions!("").map((c: any) => c.value)).toEqual(["status", "cancel"]);
      expect(host.commands.get("flow")!.getArgumentCompletions!("tr").map((c: any) => c.value)).toEqual(["trail"]);

      // /coord status displays Dual-Model pairing
      await host.commands.get("coord")!.handler("status", host.ctx);
      const statusMsg = host.sentMessages.at(-1)!.msg.content;
      expect(statusMsg).toContain("双模型协作: 大脑=brain/opus-4 · 执行=fast/worker-1");

      // /coord skill list lists opt-in skills
      await host.commands.get("coord")!.handler("skill list", host.ctx);
      const skillListMsg = host.sentMessages.at(-1)!.msg.content;
      expect(skillListMsg).toContain("doc-sync [opt-in]");
      expect(skillListMsg).toContain("reframe [opt-in]");
      expect(skillListMsg).toContain("unslop [opt-in]");

      // /coord skill reframe <topic> dispatches interactive opt-in skill turn (NOT excluded from context)
      await host.commands.get("coord")!.handler("skill reframe auth token refresh", host.ctx);
      const skillTurn = host.sentMessages.at(-1)!;
      expect(skillTurn.msg.customType).toBe("omp-enhance-skill");
      expect(skillTurn.msg.excludeFromContext).toBeUndefined();
      expect(skillTurn.opts.triggerTurn).toBe(true);
      expect(skillTurn.msg.content).toContain("Target / Topic: auth token refresh");

      // /coord btw <question> sends non-disruptive read-only side-query without touching flow state
      await host.commands.get("coord")!.handler("btw why is worker-1 used?", host.ctx);
      const btwTurn = host.sentMessages.at(-1)!;
      expect(btwTurn.msg.customType).toBe("omp-enhance-btw");
      expect(btwTurn.opts.triggerTurn).toBe(true);
      expect(btwTurn.msg.content).toContain("BTW · Non-Disruptive Side Query");
      expect(btwTurn.msg.content).toContain("why is worker-1 used?");

      // /flow trail <flowId> renders audited trail output
      appendDecisionTrailRow(cwd, "flow-cmd-1", { phase: "start", decision: "preset:interrogate", why: "audit", evidence: "mandate:m1", result: "running" });
      await host.commands.get("flow")!.handler("trail flow-cmd-1", host.ctx);
      const trailMsg = host.sentMessages.at(-1)!.msg.content;
      expect(trailMsg).toContain("Decision Trail · ✓ audited (1 rows)");
      expect(trailMsg).toContain("preset:interrogate");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

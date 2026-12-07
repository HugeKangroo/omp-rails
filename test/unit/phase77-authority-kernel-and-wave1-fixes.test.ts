import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkRoleExitSatisfiability,
  compileDelegatedAuthority,
  compileRoleAuthority,
  expandBraceAlternatives,
  isWriteTargetPatternContainedIn,
} from "../../src/core/authority.ts";
import { checkToolCallAllowed, isHostToolPermitted, resolveRoleActiveTools } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { RoleSpec } from "../../src/core/types.ts";
import ompEnhance from "../../src/entry.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createInitialFlowState, transitionFlow } from "../../src/flow/machine.ts";
import { verifyProxyEvidence } from "../../src/omp/proxy-answer.ts";
import { FlowInputSyncCoordinator } from "../../src/omp/flow-input-sync.ts";
import { ForegroundWorkflowController } from "../../src/omp/workflow-fg.ts";
import { renderConditioningBlock } from "../../src/roles/conditioning.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import { parseRoleYaml } from "../../src/roles/serializer.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function makeDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Authority Kernel blocks unsatisfiable delegations, aligns exposed tools/conditioning, and fails closed on custom coordinators", () => {
  const cwd = makeDir("p77-auth-");
  const globalDir = makeDir("p77-auth-g-");
  const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
  const reviewer = roles.get("reviewer")!;
  const planner = roles.get("planner")!;
  const worker = roles.get("worker")!;
  const verifier = roles.get("verifier")!;
  const qa = roles.get("qa")!;
  const algo = roles.get("algo")!;

  // Read-only roles without bash CANNOT delegate to verifier (whose exit requires bash + command verification).
  expect(compileDelegatedAuthority(reviewer, verifier).ok).toBe(false);
  expect(compileDelegatedAuthority(planner, verifier).ok).toBe(false);
  // Bounded qa (writable: tests/**) CANNOT delegate to algo (requires algo_work/REPORT.md).
  expect(compileDelegatedAuthority(qa, algo).ok).toBe(false);
  // Positive controls: worker CAN delegate to verifier and reviewer.
  expect(compileDelegatedAuthority(worker, verifier).ok).toBe(true);
  expect(compileDelegatedAuthority(worker, reviewer).ok).toBe(true);

  // Conditioning block omits unsatisfiable verifier for reviewer, omits work_package in foreground mode, and discloses task allowlist.
  const revStage = renderConditioningBlock({ role: reviewer, mode: "stage", availableRoles: [...roles.values()], availableTools: ["read", "task", "enhance_handoff"] });
  expect(revStage).not.toMatch(/^- verifier \(/m);
  expect(revStage).toContain("Native task subagent allowlist: ONLY [scout, reviewer, security-reviewer]");

  const workerFg = renderConditioningBlock({ role: worker, mode: "foreground", availableRoles: [...roles.values()] });
  expect(workerFg).not.toContain('delegationMode="work_package"');
  const workerStage = renderConditioningBlock({ role: worker, mode: "stage", availableRoles: [...roles.values()] });
  expect(workerStage).toContain('delegationMode="work_package"');

  // Read-only role in foreground mode never sees enhance_flow_steer (matches runtime guard).
  const revFgTools = resolveRoleActiveTools(reviewer, ["read", "grep", "write", "bash"], "foreground");
  expect(revFgTools).not.toContain("enhance_flow_steer");
  expect(compileRoleAuthority(reviewer, ["read", "task"], "stage").taskSubagentAllowlist).toEqual(["scout", "reviewer", "security-reviewer"]);

  // Custom dispatch role without writable: [] fails CLOSED on unknown host tools.
  const customCoord: RoleSpec = {
    ...worker, id: "custom-coord", permissions: { dispatch: true },
  };
  expect(isHostToolPermitted(customCoord, "mystery_mutating_ext", "foreground", false, true)).toBe(false);
  expect(isHostToolPermitted(customCoord, "read", "foreground", false, true)).toBe(true);

  // Direct exit satisfiability proof catches a role whose required_tools are denied.
  const brokenRole: RoleSpec = {
    ...verifier, permissions: { ...verifier.permissions, denyTools: ["bash"] },
  };
  expect(checkRoleExitSatisfiability(brokenRole, "stage").ok).toBe(false);
});

test("compile-time glob validation rejects malformed role globs and write-target guard blocks brace-alternative escapes", () => {
  expect(() => parseRoleYaml(
    `id: bad_glob\nname: Bad\ndescription: Bad\nstance: hi\nmethod:\n  - step1\npermissions:\n  protected: ["src/{unbalanced"]\n`,
    "project", "bad_glob.yaml",
  )).toThrow(/unbalanced glob braces/i);

  expect(() => parseRoleYaml(
    `id: bad_escape\nname: Bad\ndescription: Bad\nstance: hi\nmethod:\n  - step1\npermissions:\n  writable: ["../outside/**"]\n`,
    "project", "bad_escape.yaml",
  )).toThrow(/cannot escape workspace/i);

  expect(expandBraceAlternatives("test/{unit,e2e}/foo.ts")).toEqual(["test/unit/foo.ts", "test/e2e/foo.ts"]);
  expect(isWriteTargetPatternContainedIn("test/{unit,e2e}/foo.ts", ["test/unit/**"])).toBe(false);
  expect(isWriteTargetPatternContainedIn("test/unit/{a,b}.ts", ["test/unit/**"])).toBe(true);
  expect(isWriteTargetPatternContainedIn("test/*.{test.ts,ts}", ["**/*.test.*"])).toBe(false);

  const cwd = makeDir("p77-glob-");
  mkdirSync(path.join(cwd, "test/unit"), { recursive: true });
  mkdirSync(path.join(cwd, "test/e2e"), { recursive: true });
  const unitWriter = parseRoleYaml(
    `id: unit_writer\nname: Unit\ndescription: Unit\nstance: hi\nmethod:\n  - step1\npermissions:\n  tools: ["read", "ast_edit"]\n  writable: ["test/unit/**"]\n`,
    "project", "unit_writer.yaml",
  );
  // Brace escape into test/e2e MUST be blocked!
  expect(checkToolCallAllowed(cwd, unitWriter, { toolName: "ast_edit", input: { paths: ["test/{unit,e2e}/foo.ts"] } }).block).toBe(true);
  // Unbalanced brace MUST fail closed!
  expect(checkToolCallAllowed(cwd, unitWriter, { toolName: "ast_edit", input: { paths: ["test/unit/{foo.ts"] } }).block).toBe(true);
  // Positive control: brace pattern fully contained in test/unit/** is allowed!
  expect(checkToolCallAllowed(cwd, unitWriter, { toolName: "ast_edit", input: { paths: ["test/unit/{a,b}.ts"] } }).block).toBe(false);
});

test("proxy answer workspace_file rejects directory '.' and internal .omp-enhance files while accepting real files", () => {
  const cwd = makeDir("p77-proxy-");
  mkdirSync(path.join(cwd, "src"), { recursive: true });
  writeFileSync(path.join(cwd, "config.yml"), "mode: strict\n");
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance/state.sqlite"));
  cleanup.push(() => store.close());
  const mandate = store.upsertMandate({ goal: "Check config", flowId: "f-p" });
  const cp = store.saveFlowCheckpoint({
    flowId: "f-p", mandateId: mandate.id, goal: mandate.goal, cwd, roleChain: ["worker"],
    status: "waiting_input", currentIndex: 0, repairRound: 0, maxRepairRounds: 1,
    lastHandoffId: null, snapshotJson: "{}", updatedAt: new Date().toISOString(),
  })!;

  for (const badRef of [".", "./", "src", ".omp-enhance/state.sqlite", "missing.yml"]) {
    const res = verifyProxyEvidence({ proxyBasis: "workspace_file", evidenceRef: badRef }, cwd, store, cp, {});
    expect("proxyEvidenceInvalid" in res && res.proxyEvidenceInvalid).toBe(true);
  }
  for (const goodRef of ["config.yml", "config.yml:1"]) {
    const res = verifyProxyEvidence({ proxyBasis: "workspace_file", evidenceRef: goodRef }, cwd, store, cp, {});
    expect("evidence" in res).toBe(true);
  }
});

test("user mandate revisions track revisionCount independently and reset repairRound instead of exhausting maxRepairRounds", () => {
  const cwd = makeDir("p77-rev-");
  const globalDir = makeDir("p77-rev-g-");
  const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
  const worker = roles.get("worker")!;
  const spec = compileLinearChain([worker], "v1", { maxRepairRounds: 1 });
  const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
  const now = new Date().toISOString();
  let state = createInitialFlowState({ flowId: "f-rev", mandateId: "m-rev", cwd, spec, validation, nowIso: now });
  state = transitionFlow(state, { type: "FLOW_START" }, now).state;
  state.repairRound = 1; // Specialist already used 1 repair round on rev 1.

  // User revises goal to rev 2 and rev 3 -> revisionCount increments, repairRound resets to 0!
  state = transitionFlow(state, { type: "MANDATE_REVISED", mandateRev: 2, goal: "v2", feedback: "rev2", targetNodeIds: [state.nodeOrder[0]!] }, now).state;
  expect(state.revisionCount).toBe(1);
  expect(state.repairRound).toBe(0);

  state = transitionFlow(state, { type: "MANDATE_REVISED", mandateRev: 3, goal: "v3", feedback: "rev3", targetNodeIds: [state.nodeOrder[0]!] }, now).state;
  expect(state.revisionCount).toBe(2);
  expect(state.repairRound).toBe(0);
});

test("agent_end ignores host subagent sessions and foreground workflow resets cleanly on /role off or session switch", async () => {
  const cwd = makeDir("p77-entry-");
  const globalDir = makeDir("p77-entry-g-");
  const hooks = new Map<string, Array<(...a: any[]) => any>>();
  const commands = new Map<string, any>();
  const notifications: string[] = [];
  const pi = {
    cwd,
    on: (ev: string, fn: (...a: any[]) => any) => { hooks.set(ev, [...(hooks.get(ev) ?? []), fn]); },
    registerCommand: (name: string, def: any) => { commands.set(name, def); },
    registerTool: () => {},
    sendMessage: () => true,
    getAllTools: () => ["read", "write", "bash"],
    setActiveTools: async () => {},
  };
  ompEnhance(pi, { globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pluginLockPath: path.join(cwd, "lock.json") });

  const mainCtx = {
    cwd, hasUI: true,
    ui: { notify: (msg: string) => notifications.push(msg), setStatus: () => {}, setWidget: () => {} },
    sessionManager: { getSessionId: () => "sess-main", getBranch: () => [], getEntries: () => [] },
  };
  const subCtx = {
    cwd, hasUI: false,
    sessionManager: {
      getSessionId: () => "sess-sub",
      getHeader: () => ({ parentSession: "/tmp/parent.jsonl" }),
      getSessionFile: () => "/tmp/parent/child.jsonl",
      getBranch: () => [], getEntries: () => [],
    },
  };
  cleanup.push(() => { for (const fn of hooks.get("session_shutdown") ?? []) fn({}, mainCtx); });

  await commands.get("coord").handler("", mainCtx);
  for (const fn of hooks.get("before_agent_start") ?? []) await fn({ systemPrompt: [] }, mainCtx);

  // Subagent finishing with an error/empty turn MUST NOT trigger foreground empty-turn notification or end main session turn!
  const beforeNotifCount = notifications.length;
  for (const fn of hooks.get("agent_end") ?? []) fn({ messages: [{ role: "assistant", stopReason: "aborted", content: [] }] }, subCtx);
  expect(notifications.length).toBe(beforeNotifCount);

  // ForegroundWorkflowController reset() un-wedges a cancelled workflow cleanly.
  const fg = new ForegroundWorkflowController();
  const wfRole = parseRoleYaml([
    "id: wf_demo",
    "name: WF",
    "description: WF",
    "stance: go",
    "method:",
    "  - step1",
    "permissions:",
    "  tools: [\"read\", \"write\", \"bash\"]",
    "workflow:",
    "  phases:",
    "    - id: gate1",
    "      kind: human",
    "      prompt: Approve?",
    "    - id: exec1",
    "      brief: Do work",
  ].join("\n"), "project", "wf_demo.yaml");
  fg.observeUserTurn("s1", { turnKey: "t1", userText: "start" });
  expect(fg.getActivePhaseContext("s1", cwd, wfRole)?.waitingHumanPrompt).toBe("Approve?");
  fg.observeUserTurn("s1", { turnKey: "t2", userText: "取消" });
  const cancelled = fg.onPhaseHandoff({
    sessionId: "s1", cwd, role: wfRole,
    handoff: { id: "h1", mandateId: "m1", mandateRev: 1, parentHandoffId: null, fromRole: "wf_demo", toTarget: "user", verdict: "ready", summary: "ok", artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString() },
  });
  expect(cancelled.cancelled).toBe(true);
  expect(fg.getActivePhaseContext("s1", cwd, wfRole)?.badge).toBe("cancelled");
  fg.reset("s1");
  expect(fg.getActivePhaseContext("s1", cwd, wfRole)?.waitingHumanPrompt).toBe("Approve?");
});

test("onHostUserInput holds running flows even alongside a historical failed flow or a second concurrent running flow", () => {
  const dirA = makeDir("p77-hold-a-");
  const dirB = makeDir("p77-hold-b-");
  const storeA = new EnhanceStore(path.join(dirA, ".omp-enhance/state.sqlite"));
  const storeB = new EnhanceStore(path.join(dirB, ".omp-enhance/state.sqlite"));
  cleanup.push(() => { storeA.close(); storeB.close(); });

  const mA = storeA.upsertMandate({ goal: "Task A", flowId: "f-run-a" });
  storeA.saveFlowCheckpoint({
    flowId: "f-run-a", mandateId: mA.id, goal: mA.goal, cwd: dirA, roleChain: ["worker"],
    status: "running", currentIndex: 0, repairRound: 0, maxRepairRounds: 1,
    lastHandoffId: null, ownerPid: process.pid, snapshotJson: "{}", updatedAt: new Date().toISOString(),
  });
  const mB = storeB.upsertMandate({ goal: "Old failed B", flowId: "f-fail-b" });
  storeB.saveFlowCheckpoint({
    flowId: "f-fail-b", mandateId: mB.id, goal: mB.goal, cwd: dirB, roleChain: ["worker"],
    status: "failed", currentIndex: 0, repairRound: 0, maxRepairRounds: 1,
    lastHandoffId: null, snapshotJson: "{}", updatedAt: new Date().toISOString(),
  });

  const makeFakeWs = (cwd: string, store: EnhanceStore, activeFlowId: string | null) => ({
    cwd, store,
    getSessionId: () => "sess-hold",
    room: {
      hasActiveLeaseOwnership: () => Boolean(activeFlowId),
      getSnapshot: () => ({
        flowId: activeFlowId, status: activeFlowId ? "running" : "idle",
        goal: activeFlowId ?? "", roleChain: ["worker"], stages: [], entries: [],
      }),
    },
  }) as any;

  const sync = new FlowInputSyncCoordinator();
  const wsA = makeFakeWs(dirA, storeA, "f-run-a");
  const wsBFailed = makeFakeWs(dirB, storeB, null);

  // Case 1: 1 running Flow + 1 historical failed Flow -> running Flow A MUST record pending hold!
  sync.onHostUserInput({ text: "改成用 PostgreSQL", id: "in-1" }, {}, () => ({ originWs: wsA, allWorkspaces: [wsA, wsBFailed] }));
  expect(storeA.listOpenPendingFlowInputs("f-run-a").map((p) => p.inputId)).toContain("in-1");

  // Case 2: 2 concurrent running Flows -> BOTH running Flows MUST record pending holds during disambiguation!
  const mB2 = storeB.upsertMandate({ goal: "Task B", flowId: "f-run-b" });
  storeB.saveFlowCheckpoint({
    flowId: "f-run-b", mandateId: mB2.id, goal: mB2.goal, cwd: dirB, roleChain: ["worker"],
    status: "running", currentIndex: 0, repairRound: 0, maxRepairRounds: 1,
    lastHandoffId: null, ownerPid: process.pid, snapshotJson: "{}", updatedAt: new Date().toISOString(),
  });
  const wsBRunning = makeFakeWs(dirB, storeB, "f-run-b");
  sync.onHostUserInput({ text: "先停一下改一下方案", id: "in-2" }, {}, () => ({ originWs: wsA, allWorkspaces: [wsA, wsBRunning] }));
  expect(storeA.listOpenPendingFlowInputs("f-run-a").map((p) => p.inputId)).toContain("in-2");
  expect(storeB.listOpenPendingFlowInputs("f-run-b").map((p) => p.inputId)).toContain("in-2");
});

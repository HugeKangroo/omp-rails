import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import type { EvidenceContractSpec, ExpectedCoverageSpec, ObservedToolCall } from "../../src/core/types.ts";
import createEnhanceExtension from "../../src/entry.ts";
import { aggregatePendingVerification, createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner, RoleStepContext, RoleTurnOutcome } from "../../src/flow/orchestrator.ts";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omp-enhance-${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeHarness(options: {
  cwd: string;
  globalDir: string;
  lockPath: string;
  runner?: RoleSessionRunner;
  maxRepairRounds?: number;
}) {
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const messages: Array<{ content: string; customType?: string; opts?: any }> = [];
  const pi: any = {
    cwd: options.cwd,
    typebox: {
      String: () => ({ type: "string" }),
      Number: () => ({ type: "number" }),
      Boolean: () => ({ type: "boolean" }),
      Array: (item: unknown) => ({ type: "array", items: item }),
      Optional: (item: unknown) => item,
      Union: (items: unknown[]) => ({ anyOf: items }),
      Literal: (value: unknown) => ({ const: value }),
      Record: (_k: unknown, v: unknown) => ({ type: "object", additionalProperties: v }),
      Object: (props: Record<string, unknown>) => ({ type: "object", properties: props }),
    },
    getAllTools: () => [{ name: "read" }, { name: "write" }, { name: "edit" }, { name: "grep" }, { name: "glob" }, { name: "find" }, { name: "bash" }],
    getActiveTools: () => ["read", "write", "edit", "grep", "glob", "find", "bash"],
    setActiveTools: async () => {},
    registerCommand: () => {},
    registerTool: (def: any) => tools.set(def.name, def),
    registerMessageRenderer: () => {},
    on: (ev: string, fn: (...args: any[]) => any) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
    appendEntry: () => {},
    sendMessage: (msg: any, opts?: any) => { messages.push({ ...msg, opts }); },
  };
  writeText(
    options.lockPath,
    JSON.stringify({
      settings: {
        "omp-enhance": {
          defaultRole: "coordinator",
          flowRoutingMode: "auto",
          supervisorEnabled: false,
          ...(options.maxRepairRounds !== undefined ? { flowMaxRepairRounds: options.maxRepairRounds } : {}),
        },
      },
    }),
  );
  createEnhanceExtension(pi, {
    globalRolesDir: options.globalDir,
    pluginLockPath: options.lockPath,
    ...(options.runner ? { runnerFactory: () => options.runner! } : {}),
  });
  return { tools, handlers, messages };
}

function makeStepHandoff(
  stepCtx: RoleStepContext,
  summary: string,
  opts?: {
    verdict?: "ready" | "rejected" | "needs_input";
    artifactPaths?: string[];
    feedbackForUpstream?: string;
    toolName?: string;
    questionsForUser?: string[];
  },
): RoleTurnOutcome {
  const calls: ObservedToolCall[] = [
    { toolCallId: `tc-${stepCtx.stageId}`, toolName: opts?.toolName ?? "write", isError: false, touchedPaths: opts?.artifactPaths ?? [], timestamp: new Date().toISOString() },
  ];
  const env = createAndVerifyHandoff({
    store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
    stageId: stepCtx.stageId, toTarget: stepCtx.toTarget, verdict: opts?.verdict ?? "ready",
    summary, artifactPaths: opts?.artifactPaths, feedbackForUpstream: opts?.feedbackForUpstream,
    questionsForUser: opts?.questionsForUser, baselineSnapshot: stepCtx.beforeSnapshot, observedCalls: calls,
  });
  return { envelope: env, observedCalls: calls, assistantText: summary, usage: null };
}

describe("Phase 23A + 23B: Transactional Revision, Old-DB Upgrade, Ledger Integrity, Live Input Sync & Dual-Window Consistency", () => {
  test("1. Transactional field merge preserves disjoint concurrent edits, dedupes late replay without rollback, and flags stale same-field conflict", () => {
    const dir = makeTmpDir("p23-tx");
    const dbPath = path.join(dir, ".omp-enhance", "state.sqlite");
    const s1 = new EnhanceStore(dbPath);
    const s2 = new EnhanceStore(dbPath);
    try {
      const m = s1.upsertMandate({ goal: "Deliver swatch", constraints: ["small"], acceptance: ["blue initially"], flowId: "flow-1" });
      s1.saveFlowCheckpoint({
        flowId: "flow-1", mandateId: m.id, goal: m.goal, cwd: dir, roleChain: ["dev"], status: "running",
        currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 2, snapshotJson: JSON.stringify({ flowId: "flow-1", goal: m.goal, status: "running", stages: [], entries: [] }),
        updatedAt: new Date().toISOString(),
      });

      // Disjoint edits from two separate store connections with same baseRev=1 -> BOTH preserved!
      const r1 = s1.reviseMandate({ flowId: "flow-1", acceptance: ["red requested"], baseRev: 1, requestId: "req-acc" });
      const r2 = s2.reviseMandate({ flowId: "flow-1", constraints: ["large requested"], baseRev: 1, requestId: "req-con" });
      expect(r1.mandate.rev).toBe(2);
      expect(r2.mandate.rev).toBe(3);
      expect(r2.mandate.acceptance).toEqual(["red requested"]);
      expect(r2.mandate.constraints).toEqual(["large requested"]);

      // Red -> Green -> late replay of older Red request MUST NOT roll back Green!
      const rRed = s1.reviseMandate({ flowId: "flow-1", goal: "RED", requestId: "op-red" });
      const rGreen = s2.reviseMandate({ flowId: "flow-1", goal: "GREEN", requestId: "op-green" });
      const rLateRed = s1.reviseMandate({ flowId: "flow-1", goal: "RED", requestId: "op-red" });
      expect(rRed.mandate.rev).toBe(4);
      expect(rGreen.mandate.rev).toBe(5);
      expect(rLateRed.deduped).toBe(true);
      expect(rLateRed.superseded).toBe(true);
      expect(rLateRed.mandate.rev).toBe(5);
      expect(rLateRed.mandate.goal).toBe("GREEN");

      // Same-field conflict against stale baseRev throws MandateRevisionConflictError without overwriting!
      expect(() => s2.reviseMandate({ flowId: "flow-1", goal: "YELLOW", baseRev: 4, requestId: "op-yellow" })).toThrow(/revision conflict/i);
      expect(s1.getMandate(m.id)?.goal).toBe("GREEN");
    } finally {
      s1.close();
      s2.close();
    }
  });

  test("2. Explicit empty arrays clear constraints/acceptance/expectedCoverage, and mismatched or unknown flowId/mandateId writes zero rows", async () => {
    const cwd = makeTmpDir("p23-bind");
    const globalDir = makeTmpDir("p23-bind-g");
    const lockPath = path.join(makeTmpDir("p23-bind-l"), "lock.json");
    const h = makeHarness({
      cwd, globalDir, lockPath,
      runner: { async runRoleTurn(stepCtx) { return makeStepHandoff(stepCtx, "Need confirmation", { verdict: "needs_input", questionsForUser: ["Continue?"] }); } },
    });
    const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "sess-main" } };
    const mandateTool = h.tools.get("enhance_mandate")!;

    // Create private session draft
    for (const fn of h.handlers.get("message_end") ?? []) await fn({ message: { role: "user", content: "Create my private draft and update the task requirements." } }, ctx);
    await mandateTool.execute("m-draft", { action: "set", goal: "PRIVATE SESSION DRAFT", constraints: ["draft-only"] }, null, null, ctx);

    // Pause Flow A, seed historical Flow B in store (single-active-Flow prevents two live waiting Flows)
    const covBlue: ExpectedCoverageSpec[] = [{ filePath: "asset.json", arrayPath: "swatches", keyField: "color", requiredKeys: ["BLUE"] }];
    const fA = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("start-a", {
      roles: ["dev"], goal: "Task A", constraints: ["public links only"], acceptance: ["also deliver mobile"], expectedCoverage: covBlue, wait: true,
    }, null, null, ctx)).content[0].text);
    const seedStore = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const mB = seedStore.upsertMandate({ goal: "Task B", constraints: ["B constraint"], acceptance: ["B acceptance"], flowId: "flow-hist-b" });
    seedStore.saveFlowCheckpoint({
      flowId: "flow-hist-b", mandateId: mB.id, goal: mB.goal, roleChain: ["dev"], status: "completed",
      currentIndex: 1, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1, updatedAt: new Date().toISOString(),
      snapshotJson: JSON.stringify({ flowId: "flow-hist-b", goal: mB.goal, roleChain: ["dev"], status: "completed", startedAt: null, endedAt: null, activeStageId: null, entries: [], stages: [] }),
    });
    seedStore.close();
    const fB = { flowId: "flow-hist-b", mandateId: mB.id };

    // enhance_mandate(get) with flowId A returns Task A (NOT private session draft)
    const getA = JSON.parse((await mandateTool.execute("get-a", { action: "get", flowId: fA.flowId }, null, null, ctx)).content[0].text);
    expect(getA.mandate.goal).toBe("Task A");

    // Mismatched (flowId A, mandateId B) fails with ZERO mutation on A or B
    const badBind = await mandateTool.execute("bad-bind", {
      action: "set", flowId: fA.flowId, mandateId: fB.mandateId, goal: "MIXED CORRUPTION",
    }, null, null, ctx);
    expect(badBind.isError).toBe(true);
    expect(badBind.content[0].text).toMatch(/Mismatched flowId/i);

    // Unknown flowId fails with ZERO orphan mandate creation
    const storeBefore = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const unknownSet = await mandateTool.execute("unknown-flow", { action: "set", flowId: "absent-flow-data", goal: "Orphan" }, null, null, ctx);
    expect(unknownSet.isError).toBe(true);
    expect(unknownSet.content[0].text).toMatch(/Unknown flowId/i);
    expect(storeBefore.getActiveMandate({ flowId: "absent-flow-data" })).toBeNull();

    // Explicit empty arrays via BOTH steer and enhance_mandate(set) actually clear fields!
    for (const fn of h.handlers.get("message_end") ?? []) await fn({ message: { role: "user", content: "clear extra restrictions" } }, ctx);
    const steerClear = JSON.parse((await h.tools.get("enhance_flow_steer")!.execute("steer-clear", {
      flowId: fA.flowId, steerMode: "revise", message: "clear extra restrictions", constraints: [], acceptance: [], expectedCoverage: [],
    }, null, null, ctx)).content[0].text);
    expect(steerClear.ok).toBe(true);
    const afterClearA = storeBefore.getMandate(fA.mandateId)!;
    expect(afterClearA.constraints).toEqual([]);
    expect(afterClearA.acceptance).toEqual([]);
    expect(afterClearA.expectedCoverage).toEqual([]);

    // Re-add on B then clear via enhance_mandate(set)
    const setClearB = JSON.parse((await mandateTool.execute("set-clear-b", {
      action: "set", flowId: fB.flowId, constraints: [], acceptance: [],
    }, null, null, ctx)).content[0].text);
    expect(setClearB.mandate.constraints).toEqual([]);
    expect(setClearB.mandate.acceptance).toEqual([]);
    expect(setClearB.syncedFlowId).toBe(fB.flowId);
    storeBefore.close();
  });

  test("3. Upgrading a real 6eba90c DB (missing Phase 22/23 columns + 55 completed + 1 waiting_input) succeeds on first turn and under concurrent open", async () => {
    const cwd = makeTmpDir("p23-upg");
    const globalDir = makeTmpDir("p23-upg-g");
    const lockPath = path.join(makeTmpDir("p23-upg-l"), "lock.json");
    const dbPath = path.join(cwd, ".omp-enhance", "state.sqlite");
    mkdirSync(path.dirname(dbPath), { recursive: true });

    // Create an authentic 6eba90c-era DB (has flow_runs WITHOUT has_pending_verification / settled_event_key / reviser_session_ids, user_version=0)
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE mandates (id TEXT PRIMARY KEY, rev INTEGER NOT NULL, goal TEXT NOT NULL, constraints TEXT NOT NULL, acceptance TEXT NOT NULL, status TEXT NOT NULL, session_id TEXT, flow_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE epistemic_items (id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL, kind TEXT NOT NULL, statement TEXT NOT NULL, evidence_ref TEXT, verification_plan TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE artifacts (artifact_id INTEGER PRIMARY KEY AUTOINCREMENT, mandate_id TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL, byte_size INTEGER NOT NULL, role TEXT NOT NULL, digest_kind TEXT, created_at TEXT NOT NULL);
      CREATE TABLE handoffs (id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL, mandate_rev INTEGER NOT NULL, parent_handoff_id TEXT, from_role TEXT NOT NULL, to_target TEXT NOT NULL, verdict TEXT NOT NULL, summary TEXT NOT NULL, artifacts TEXT NOT NULL, deleted_files TEXT, verified_facts TEXT NOT NULL, verification_evidence TEXT, verification_scope TEXT, rework_category TEXT, open_risks TEXT NOT NULL, questions_for_user TEXT, feedback_for_upstream TEXT, observed_usage TEXT, created_at TEXT NOT NULL);
      CREATE TABLE jobs (job_id TEXT PRIMARY KEY, mandate_id TEXT, hypothesis_id TEXT, idempotency_key TEXT, command TEXT NOT NULL, cwd TEXT NOT NULL, pid INTEGER NOT NULL, pgid INTEGER NOT NULL, owner_pid INTEGER, process_start_token TEXT, log_path TEXT NOT NULL, exit_file_path TEXT NOT NULL, status TEXT NOT NULL, exit_code INTEGER, started_at TEXT NOT NULL, ended_at TEXT);
      CREATE TABLE flow_runs (flow_id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL, goal TEXT NOT NULL, cwd TEXT, role_chain TEXT NOT NULL, status TEXT NOT NULL, current_index INTEGER NOT NULL, repair_round INTEGER NOT NULL, last_handoff_id TEXT, max_repair_rounds INTEGER NOT NULL, snapshot_json TEXT NOT NULL, owner_pid INTEGER, owner_start_token TEXT, lease_token TEXT, state_version INTEGER NOT NULL DEFAULT 0, next_stage_seq INTEGER, last_rejection_sig TEXT, user_steers TEXT, graph_spec_json TEXT, machine_state_json TEXT, lease_mode TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE project_leases (lease_key TEXT PRIMARY KEY, flow_id TEXT NOT NULL, owner_pid INTEGER NOT NULL, owner_start_token TEXT, lease_token TEXT, acquired_at TEXT NOT NULL);
      CREATE TABLE flow_steers (seq INTEGER PRIMARY KEY AUTOINCREMENT, steer_id TEXT UNIQUE NOT NULL, flow_id TEXT NOT NULL, text TEXT NOT NULL, target_role TEXT, created_at TEXT NOT NULL, consumed_at TEXT, consumed_by_stage TEXT);
    `);
    const oldTs = "2026-11-28T01:00:00.000Z";
    raw.query("INSERT INTO mandates VALUES (?, 1, ?, '[]', '[]', 'active', NULL, ?, ?, ?)").run("m-wait", "Waiting old task", "flow-wait-old", oldTs, oldTs);
    raw.query("INSERT INTO flow_runs (flow_id, mandate_id, goal, cwd, role_chain, status, current_index, repair_round, last_handoff_id, max_repair_rounds, snapshot_json, state_version, updated_at) VALUES (?, ?, ?, ?, ?, 'waiting_input', 0, 0, NULL, 2, ?, 1, ?)")
      .run("flow-wait-old", "m-wait", "Waiting old task", cwd, '["dev"]', JSON.stringify({ flowId: "flow-wait-old", mandateId: "m-wait", goal: "Waiting old task", roleChain: ["dev"], status: "waiting_input", stages: [], entries: [] }), oldTs);
    for (let i = 1; i <= 55; i++) {
      const ts = new Date(Date.parse("2026-11-28T02:00:00.000Z") + i * 1000).toISOString();
      raw.query("INSERT INTO mandates VALUES (?, 1, ?, '[]', '[]', 'completed', NULL, ?, ?, ?)").run(`m-c-${i}`, `Done #${i}`, `flow-done-${i}`, ts, ts);
      raw.query("INSERT INTO flow_runs (flow_id, mandate_id, goal, cwd, role_chain, status, current_index, repair_round, last_handoff_id, max_repair_rounds, snapshot_json, state_version, updated_at) VALUES (?, ?, ?, ?, ?, 'completed', 1, 0, NULL, 2, ?, 1, ?)")
        .run(`flow-done-${i}`, `m-c-${i}`, `Done #${i}`, cwd, '["dev"]', JSON.stringify({ flowId: `flow-done-${i}`, mandateId: `m-c-${i}`, goal: `Done #${i}`, roleChain: ["dev"], status: "completed", stages: [], entries: [] }), ts);
    }
    raw.close();

    // Verify concurrent dual-store open on unmigrated 6eba90c DB succeeds cleanly
    const c1 = new EnhanceStore(dbPath);
    const c2 = new EnhanceStore(dbPath);
    try {
      const [o1, o2] = await Promise.all([
        Promise.resolve().then(() => c1.listOpenActionableCheckpoints()),
        Promise.resolve().then(() => c2.listOpenActionableCheckpoints()),
      ]);
      expect(o1.some((c) => c.flowId === "flow-wait-old")).toBe(true);
      expect(o2.some((c) => c.flowId === "flow-wait-old")).toBe(true);
    } finally {
      c1.close();
      c2.close();
    }

    // Re-open through full extension harness: session_start -> before_agent_start -> ID-less resume directly (NO prior list call!)
    const h = makeHarness({
      cwd, globalDir, lockPath,
      runner: {
        async runRoleTurn(stepCtx) {
          writeText(path.join(stepCtx.cwd, "upgraded.txt"), "ok\n");
          return makeStepHandoff(stepCtx, "Completed waiting task after upgrade", { artifactPaths: ["upgraded.txt"] });
        },
      },
    });
    const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "sess-upg" } };
    for (const fn of h.handlers.get("session_start") ?? []) await fn({}, ctx);
    let injectedPrompt = "";
    for (const fn of h.handlers.get("before_agent_start") ?? []) {
      const out = await fn({ systemPrompt: ["BASE"], prompt: "继续处理之前等待的任务" }, ctx);
      if (out?.systemPrompt) injectedPrompt = out.systemPrompt.join("\n");
    }
    expect(injectedPrompt).toContain("Active Role: coordinator");
    expect(injectedPrompt).toContain("flow-wait-old");

    const resumed = JSON.parse((await h.tools.get("enhance_flow_control")!.execute("idless-resume", {
      action: "resume", message: "确认继续", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(resumed.status).toBe("completed");
    expect(resumed.flowId).toBe("flow-wait-old");

    // Empty project stays pure read-only with 0 files created
    const emptyDir = makeTmpDir("p23-empty");
    const emptyStore = new EnhanceStore(path.join(emptyDir, ".omp-enhance", "state.sqlite"));
    expect(emptyStore.listOpenActionableCheckpoints()).toEqual([]);
    expect(existsSync(path.join(emptyDir, ".omp-enhance", "state.sqlite"))).toBe(false);
    emptyStore.close();
  });

  test("4. Pure read-only audit rejection honors mandateRev guard in BOTH linear and DAG (unchanged completes; revised re-audits or blocks)", async () => {
    for (const route of ["linear", "dag"] as const) {
      // 4a) Unchanged rev-1 rejection -> completed (negative review honestly delivered)
      const cwdOk = makeTmpDir(`p23-ro-ok-${route}`);
      writeText(path.join(cwdOk, "red-spec.txt"), "bad red\n");
      const hOk = makeHarness({
        cwd: cwdOk, globalDir: makeTmpDir("p23-ro-g"), lockPath: path.join(makeTmpDir("p23-ro-l"), "lock.json"), maxRepairRounds: 1,
        runner: {
          async runRoleTurn(stepCtx) {
            return makeStepHandoff(stepCtx, "Red rejected", { verdict: "rejected", toolName: "read", artifactPaths: ["red-spec.txt"], feedbackForUpstream: "Red fails spec" });
          },
        },
      });
      const graph = route === "linear" ? { roles: ["reviewer"] } : { nodes: [{ id: "audit", kind: "role", role: "reviewer", dependsOn: [] }] };
      const resOk = JSON.parse((await hOk.tools.get("enhance_flow_start")!.execute("ro-ok", {
        goal: "review red-spec", ...graph, wait: true,
      }, null, null, { cwd: cwdOk, hasUI: false })).content[0].text);
      expect(resOk.status).toBe("completed");
      expect(resOk.finalEnvelope.verdict).toBe("rejected");

      // 4b) Mid-flight revised rev 1 -> rev 2 (maxRepairRounds=1): re-audits blue-spec on rev 2!
      const cwdRev = makeTmpDir(`p23-ro-rev-${route}`);
      writeText(path.join(cwdRev, "red-spec.txt"), "bad red\n");
      writeText(path.join(cwdRev, "blue-spec.txt"), "good blue\n");
      const seenRevs: number[] = [];
      let flowToolRef: any;
      const hRev = makeHarness({
        cwd: cwdRev, globalDir: makeTmpDir("p23-ro-g2"), lockPath: path.join(makeTmpDir("p23-ro-l2"), "lock.json"), maxRepairRounds: 1,
        runner: {
          async runRoleTurn(stepCtx) {
            seenRevs.push(stepCtx.mandate.rev);
            if (stepCtx.mandate.rev === 1) {
              for (const fn of hRev.handlers.get("message_end") ?? []) await fn({ message: { role: "user", content: "Switch review to blue-spec" } }, { cwd: cwdRev, hasUI: false });
              await flowToolRef.execute("ro-steer", {
                flowId: stepCtx.flowId, message: "Switch review to blue-spec", goal: "review blue-spec", acceptance: ["review blue-spec.txt"],
              }, null, null, { cwd: cwdRev, hasUI: false });
              return makeStepHandoff(stepCtx, "Red rejected", { verdict: "rejected", toolName: "read", artifactPaths: ["red-spec.txt"], feedbackForUpstream: "Red fails spec" });
            }
            return makeStepHandoff(stepCtx, "Blue approved", { verdict: "ready", toolName: "read", artifactPaths: ["blue-spec.txt"] });
          },
        },
      });
      flowToolRef = hRev.tools.get("enhance_flow_steer")!;
      const resRev = JSON.parse((await hRev.tools.get("enhance_flow_start")!.execute("ro-rev", {
        goal: "review red-spec", ...graph, wait: true,
      }, null, null, { cwd: cwdRev, hasUI: false })).content[0].text);
      expect(seenRevs).toEqual([1, 2]);
      expect(resRev.status).toBe("completed");
      expect(resRev.finalEnvelope.mandateRev).toBe(2);
      expect(resRev.finalEnvelope.summary).toBe("Blue approved");

      // 4c) Mid-flight revised with maxRepairRounds=0 -> blocked (NEVER completed on stale rev 1!)
      const cwdBlk = makeTmpDir(`p23-ro-blk-${route}`);
      writeText(path.join(cwdBlk, "red-spec.txt"), "bad red\n");
      let flowToolBlk: any;
      const hBlk = makeHarness({
        cwd: cwdBlk, globalDir: makeTmpDir("p23-ro-g3"), lockPath: path.join(makeTmpDir("p23-ro-l3"), "lock.json"), maxRepairRounds: 0,
        runner: {
          async runRoleTurn(stepCtx) {
            for (const fn of hBlk.handlers.get("message_end") ?? []) await fn({ message: { role: "user", content: "Switch to blue" } }, { cwd: cwdBlk, hasUI: false });
            await flowToolBlk.execute("ro-steer-blk", {
              flowId: stepCtx.flowId, message: "Switch to blue", goal: "review blue-spec",
            }, null, null, { cwd: cwdBlk, hasUI: false });
            return makeStepHandoff(stepCtx, "Red rejected", { verdict: "rejected", toolName: "read", artifactPaths: ["red-spec.txt"], feedbackForUpstream: "Red fails" });
          },
        },
      });
      flowToolBlk = hBlk.tools.get("enhance_flow_steer")!;
      const resBlk = JSON.parse((await hBlk.tools.get("enhance_flow_start")!.execute("ro-blk", {
        goal: "review red-spec", ...graph, policies: { maxRepairRounds: 0 }, wait: true,
      }, null, null, { cwd: cwdBlk, hasUI: false })).content[0].text);
      expect(resBlk.status).toBe("blocked");
    }
  });

  test("5. Verification ledger blocks cross-file check collision, reopens on delete, blocks legacy close of drifted check, rejects missing target pass, and enforces per-gap disclosure", () => {
    const cwd = makeTmpDir("p23-ledger");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const role = {
      id: "dev", name: "Dev", description: "Dev", stance: "Dev", method: [], permissions: {},
      exit: { requireToolEvidence: true, criteria: [] }, source: "builtin" as const, filePath: "dev.yaml", contentSha256: "x",
    };
    try {
      const m = store.upsertMandate({ goal: "Verify ledger" });
      writeText(path.join(cwd, "a.bin"), "alpha-v1");
      writeText(path.join(cwd, "b.bin"), "beta-v1");
      const callA: ObservedToolCall[] = [{ toolCallId: "c1", toolName: "write", isError: false, touchedPaths: ["a.bin", "b.bin"], timestamp: new Date().toISOString() }];

      // 5a) twoAssetsSharedId: b.bin passing 'import-A' MUST NOT close pending 'import-A' on a.bin!
      const env1 = createAndVerifyHandoff({
        store, role, cwd, mandate: m, toTarget: "user", verdict: "ready", summary: "Asset A pending",
        artifactPaths: ["a.bin"], observedCalls: callA,
        verificationScope: { checked: [], checks: [{ id: "import-A", status: "pending", artifactPath: "a.bin" }] },
      });
      const env2 = createAndVerifyHandoff({
        store, role, cwd, mandate: m, toTarget: "user", verdict: "ready", summary: "Asset B passed",
        artifactPaths: ["b.bin"], observedCalls: callA,
        verificationScope: { checked: [], checks: [{ id: "import-A", status: "passed", artifactPath: "b.bin", evidenceRef: "c1" }] },
      });
      const twoAssetLedger = aggregatePendingVerification([env1, env2]);
      expect(twoAssetLedger.openChecks.some((c) => c.id === "import-A" && c.artifactPath === "a.bin")).toBe(true);
      expect(twoAssetLedger.checks.some((c) => c.id === "import-A" && c.artifactPath === "b.bin" && c.status === "passed")).toBe(true);

      // 5b) deleted: deleting verified a.bin reopens its passed check!
      const envPassA = createAndVerifyHandoff({
        store, role, cwd, mandate: m, toTarget: "user", verdict: "ready", summary: "A passed",
        artifactPaths: ["a.bin"], observedCalls: callA,
        verificationScope: { checked: [], checks: [{ id: "shape", status: "passed", artifactPath: "a.bin", evidenceRef: "c1" }] },
      });
      const delLedger = aggregatePendingVerification([envPassA, { ...envPassA, id: "ho-del", artifacts: [], deletedFiles: ["a.bin"], verificationScope: undefined }]);
      expect(delLedger.openChecks.some((c) => c.id === "shape" && c.artifactPath === "a.bin" && c.detail?.includes("deleted"))).toBe(true);

      // 5c) changedWithLegacyClaim: v1->v2 drift + legacy scope.checked=['shape'] MUST keep 'shape' pending!
      writeText(path.join(cwd, "a.bin"), "alpha-v2-changed");
      const envDriftLegacy = createAndVerifyHandoff({
        store, role, cwd, mandate: m, toTarget: "user", verdict: "ready", summary: "Updated a.bin",
        artifactPaths: ["a.bin"], observedCalls: callA,
        verificationScope: { checked: ["shape"] },
      });
      const driftLedger = aggregatePendingVerification([envPassA, envDriftLegacy]);
      expect(driftLedger.openChecks.some((c) => c.id === "shape" && c.status === "pending")).toBe(true);

      // 5d) missingFromStart: claiming passed on nonexistent 'ghost.bin' throws!
      expect(() => createAndVerifyHandoff({
        store, role, cwd, mandate: m, toTarget: "user", verdict: "ready", summary: "Ghost check passed",
        observedCalls: callA,
        verificationScope: { checked: [], checks: [{ id: "shape", status: "passed", artifactPath: "ghost.bin", evidenceRef: "c1" }] },
      })).toThrow(/does not exist on disk/i);

      // 5e) unrelatedGap vs partialDeclared on counts.json ({ checked: 1, total: 2 })
      writeText(path.join(cwd, "counts.json"), JSON.stringify({ checked: 1, total: 2 }));
      const contract: EvidenceContractSpec[] = [{ filePath: "counts.json", actualCountField: "checked", expectedCountField: "total" }];
      const countCall: ObservedToolCall[] = [{ toolCallId: "c-cnt", toolName: "read", isError: false, touchedPaths: ["counts.json"], timestamp: new Date().toISOString() }];
      expect(() => createAndVerifyHandoff({
        store, role, cwd, mandate: m, toTarget: "user", verdict: "ready", summary: "All meshes verified",
        observedCalls: countCall, evidenceContracts: contract,
        verificationScope: { checked: ["meshes"], unchecked: ["Audio loudness"] },
      })).toThrow(/Contradictory ready handoff/i);

      const honestPartial = createAndVerifyHandoff({
        store, role, cwd, mandate: m, toTarget: "user", verdict: "ready", summary: "Mesh precheck done",
        observedCalls: countCall, evidenceContracts: contract,
        verificationScope: { checked: ["mesh 1"], unchecked: ["Mesh coverage 1/2"] },
      });
      expect(honestPartial.verdict).toBe("ready");
    } finally {
      store.close();
    }
  });

  test("6. Same-chat input hook detaches sync wait=true, holds old rev-1 until adjudicated, and dual-window anti-stale-redispatch blocks Window A rogue blue re-dispatch", async () => {
    // 6a) Same-chat sync wait=true detached on live input + pending input held until steer upgrades to rev 2!
    const cwd = makeTmpDir("p23-live-sync");
    const globalDir = makeTmpDir("p23-live-sync-g");
    const lockPath = path.join(makeTmpDir("p23-live-sync-l"), "lock.json");
    let workerEntered!: () => void;
    const workerEnteredP = new Promise<void>((r) => { workerEntered = r; });
    let releaseWorker!: () => void;
    const releaseWorkerP = new Promise<void>((r) => { releaseWorker = r; });
    const revsSeen: number[] = [];

    const h = makeHarness({
      cwd, globalDir, lockPath, maxRepairRounds: 1,
      runner: {
        async runRoleTurn(stepCtx) {
          revsSeen.push(stepCtx.mandate.rev);
          if (stepCtx.mandate.rev === 1) {
            workerEntered();
            await releaseWorkerP;
            writeText(path.join(stepCtx.cwd, "blue.txt"), "BLUE");
            return makeStepHandoff(stepCtx, "Delivered BLUE", { artifactPaths: ["blue.txt"] });
          }
          writeText(path.join(stepCtx.cwd, "red.txt"), "RED");
          return makeStepHandoff(stepCtx, "Delivered RED", { artifactPaths: ["red.txt"] });
        },
      },
    });
    const ctxA = { cwd, hasUI: false, sessionManager: { getSessionId: () => "win-A", getEntries: () => [{ id: "u-1", type: "message", message: { role: "user", content: "Make blue" } }] } };
    for (const fn of h.handlers.get("before_agent_start") ?? []) await fn({ systemPrompt: [], prompt: "Make blue" }, ctxA);
    const startP = h.tools.get("enhance_flow_start")!.execute("start-blue", {
      roles: ["dev"], goal: "Deliver BLUE", acceptance: ["blue.txt must contain BLUE"], wait: true,
    }, null, null, ctxA);

    await workerEnteredP;
    // User speaks mid-flight -> host fires input hook!
    for (const fn of h.handlers.get("input") ?? []) fn({ id: "msg-rev-red", text: "客户改主意了，只要红版 red.txt" }, ctxA);

    const detached = JSON.parse((await startP).content[0].text);
    expect(detached.detachedOnUserInput).toBe(true);
    expect(detached.pendingInputId).toBe("msg-rev-red");
    const flowId = detached.flowId as string;

    // Even if rev-1 worker finishes BEFORE steer arrives, pending-input gate holds completion until steer runs!
    releaseWorker();
    await new Promise((r) => setTimeout(r, 80));
    const midStatus = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("mid-st", { flowId }, null, null, ctxA)).content[0].text);
    expect(midStatus.status).toBe("running");

    // Coordinator steers in place with wait=true using requestId=pendingInputId
    const steerSettled = JSON.parse((await h.tools.get("enhance_flow_steer")!.execute("steer-red", {
      flowId, requestId: "msg-rev-red", message: "只要红版 red.txt",
      goal: "Deliver RED", acceptance: ["red.txt must contain RED"], wait: true,
    }, null, null, ctxA)).content[0].text);
    expect(steerSettled.status).toBe("completed");
    expect(steerSettled.mandateRev).toBe(2);
    expect(steerSettled.revisedInFlight).toBe(true);
    expect(revsSeen).toEqual([1, 2]);
    const stCheck = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    expect(stCheck.listFlowCheckpoints(20).length).toBe(1);
    stCheck.close();

    // 6b) Dual-window anti-stale-redispatch guard!
    const cwdDual = makeTmpDir("p23-dual");
    const hDual = makeHarness({
      cwd: cwdDual, globalDir: makeTmpDir("p23-dual-g"), lockPath: path.join(makeTmpDir("p23-dual-l"), "lock.json"), maxRepairRounds: 1,
      runner: {
        async runRoleTurn(stepCtx) {
          if (stepCtx.mandate.rev === 1) {
            // Simulate Window B revising A's Flow mid-flight!
            await hDual.tools.get("enhance_flow_steer")!.execute("winB-steer", {
              flowId: stepCtx.flowId, message: "改交红版 red.txt",
              goal: "Deliver RED", acceptance: ["red.txt must contain RED"],
            }, null, null, { cwd: cwdDual, hasUI: false, sessionManager: { getSessionId: () => "win-B", getBranch: () => [{ role: "user", content: "改交红版 red.txt" }] } });
            writeText(path.join(stepCtx.cwd, "blue.txt"), "BLUE");
            return makeStepHandoff(stepCtx, "Delivered BLUE", { artifactPaths: ["blue.txt"] });
          }
          writeText(path.join(stepCtx.cwd, "red.txt"), "RED");
          return makeStepHandoff(stepCtx, "Delivered RED", { artifactPaths: ["red.txt"] });
        },
      },
    });
    const dualEntries: any[] = [{ id: "turn-A-1", type: "message", message: { role: "user", content: "做蓝版" } }];
    const ctxDualA = { cwd: cwdDual, hasUI: false, sessionManager: { getSessionId: () => "win-A", getEntries: () => dualEntries } };
    for (const fn of hDual.handlers.get("before_agent_start") ?? []) await fn({ systemPrompt: [], prompt: "做蓝版" }, ctxDualA);
    const aFirst = JSON.parse((await hDual.tools.get("enhance_flow_start")!.execute("a-start-1", {
      roles: ["dev"], goal: "Deliver BLUE", acceptance: ["blue.txt must contain BLUE"], wait: true,
    }, null, null, ctxDualA)).content[0].text);
    expect(aFirst.status).toBe("completed");
    expect(aFirst.mandateRev).toBe(2);
    expect(aFirst.revisedInFlight).toBe(true);
    expect(aFirst.supersededGoal).toBe("Deliver BLUE");

    // Window A tries to re-dispatch blue in the SAME turn (turn-A-1, NO new user message!) -> BLOCKED!
    const aRogue = JSON.parse((await hDual.tools.get("enhance_flow_start")!.execute("a-rogue-blue", {
      roles: ["dev"], goal: "Deliver BLUE again", acceptance: ["blue.txt must contain BLUE"], wait: true,
    }, null, null, ctxDualA)).content[0].text);
    expect(aRogue.started).toBe(false);
    expect(aRogue.staleRedispatchBlocked).toBe(true);
    expect(aRogue.mandateRev).toBe(2);

    // Explicit stale basedOnFlowId + basedOnRev=1 -> ALSO BLOCKED even on a new turn!
    dualEntries.push({ id: "turn-A-2", type: "message", message: { role: "user", content: "保留原单，另做一个蓝版" } });
    for (const fn of hDual.handlers.get("before_agent_start") ?? []) await fn({ systemPrompt: [], prompt: "保留原单，另做一个蓝版" }, ctxDualA);
    const explicitStale = JSON.parse((await hDual.tools.get("enhance_flow_start")!.execute("a-explicit-stale", {
      roles: ["dev"], goal: "Deliver BLUE", basedOnFlowId: aFirst.flowId, basedOnRev: 1, wait: true,
    }, null, null, ctxDualA)).content[0].text);
    expect(explicitStale.started).toBe(false);
    expect(explicitStale.staleRevisionBlocked).toBe(true);

    // Genuine new user turn (turn-A-2) WITHOUT stale provenance -> ALLOWED as a separate independent Flow!
    const hNew = makeHarness({
      cwd: cwdDual, globalDir: makeTmpDir("p23-dual-g2"), lockPath: path.join(makeTmpDir("p23-dual-l2"), "lock.json"),
      runner: { async runRoleTurn(stepCtx) { writeText(path.join(stepCtx.cwd, "blue2.txt"), "BLUE2"); return makeStepHandoff(stepCtx, "Separate blue order", { artifactPaths: ["blue2.txt"] }); } },
    });
    for (const fn of hNew.handlers.get("before_agent_start") ?? []) await fn({ systemPrompt: [], prompt: "保留原单，另做一个蓝版" }, ctxDualA);
    const separateOk = JSON.parse((await hNew.tools.get("enhance_flow_start")!.execute("a-new-order", {
      roles: ["dev"], goal: "Separate blue order", acceptance: ["blue2.txt"], wait: true,
    }, null, null, ctxDualA)).content[0].text);
    expect(separateOk.status).toBe("completed");
    expect(separateOk.flowId).not.toBe(aFirst.flowId);
  });

  test("7. Progress query leaves mandateRev unchanged, pending-input query adjudication resumes rev-1 completion, and remote reviser watcher delivers rev-2 wakeup to Window B", async () => {
    // 7a) Progress query ("做到哪了") never bumps mandateRev; pending input resolved as query allows rev-1 completion!
    const cwd = makeTmpDir("p23-query");
    const globalDir = makeTmpDir("p23-query-g");
    const lockPath = path.join(makeTmpDir("p23-query-l"), "lock.json");
    let entered!: () => void;
    const enteredP = new Promise<void>((r) => { entered = r; });
    let release!: () => void;
    const releaseP = new Promise<void>((r) => { release = r; });
    const h = makeHarness({
      cwd, globalDir, lockPath,
      runner: {
        async runRoleTurn(stepCtx) {
          entered();
          await releaseP;
          writeText(path.join(stepCtx.cwd, "blue.txt"), "BLUE");
          return makeStepHandoff(stepCtx, "Delivered BLUE", { artifactPaths: ["blue.txt"] });
        },
      },
    });
    const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "win-Q" } };
    const startP = h.tools.get("enhance_flow_start")!.execute("q-start", {
      roles: ["dev"], goal: "Deliver BLUE", acceptance: ["blue.txt"], wait: true,
    }, null, null, ctx);
    await enteredP;

    // Pure progress query detaches with inputClassification='query' and NEVER touches mandateRev!
    for (const fn of h.handlers.get("input") ?? []) fn({ id: "q-msg-1", text: "做到哪了？" }, ctx);
    const detachedQ = JSON.parse((await startP).content[0].text);
    expect(detachedQ.detachedOnUserInput).toBe(true);
    expect(detachedQ.inputClassification).toBe("query");
    expect(detachedQ.mandateRev).toBe(1);

    // Manually inject an open pending input and finish worker -> held until adjudicated as query -> completes at rev 1!
    const st = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    st.recordPendingFlowInput({ inputId: "ambig-q-1", flowId: detachedQ.flowId, sessionId: "win-Q", text: "顺便问下好了没有", classification: "pending" });
    release();
    await new Promise((r) => setTimeout(r, 80));
    expect(st.getFlowCheckpoint(detachedQ.flowId)?.status).toBe("running");
    st.resolvePendingFlowInput(detachedQ.flowId, { inputId: "ambig-q-1", classification: "query", status: "resolved" });
    for (let i = 0; i < 40 && st.getFlowCheckpoint(detachedQ.flowId)?.status === "running"; i++) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const finalCp = st.getFlowCheckpoint(detachedQ.flowId)!;
    expect(finalCp.status).toBe("completed");
    expect(st.getMandate(finalCp.mandateId)?.rev).toBe(1);
    st.close();

    // 7b) Remote reviser Window B watches Window A's Flow in SQLite and gets authoritative rev-2 settlement wakeup!
    const cwdW = makeTmpDir("p23-watch");
    const globalW = makeTmpDir("p23-watch-g");
    const lockW = path.join(makeTmpDir("p23-watch-l"), "lock.json");
    let winAEntered!: () => void;
    const winAEnteredP = new Promise<void>((r) => { winAEntered = r; });
    let winARelease!: () => void;
    const winAReleaseP = new Promise<void>((r) => { winARelease = r; });
    const hWinA = makeHarness({
      cwd: cwdW, globalDir: globalW, lockPath: lockW, maxRepairRounds: 1,
      runner: {
        async runRoleTurn(stepCtx) {
          if (stepCtx.mandate.rev === 1) {
            winAEntered();
            await winAReleaseP;
            writeText(path.join(stepCtx.cwd, "blue.txt"), "BLUE");
            return makeStepHandoff(stepCtx, "BLUE rev1", { artifactPaths: ["blue.txt"] });
          }
          writeText(path.join(stepCtx.cwd, "red.txt"), "RED");
          return makeStepHandoff(stepCtx, "RED rev2", { artifactPaths: ["red.txt"] });
        },
      },
    });
    const hWinB = makeHarness({ cwd: cwdW, globalDir: globalW, lockPath: lockW });
    const ctxWinA = { cwd: cwdW, hasUI: true, sessionManager: { getSessionId: () => "win-A-proc" } };
    const ctxWinB = { cwd: cwdW, hasUI: true, sessionManager: { getSessionId: () => "win-B-proc" } };

    const aP = hWinA.tools.get("enhance_flow_start")!.execute("wa-start", {
      roles: ["dev"], goal: "Deliver BLUE", acceptance: ["blue.txt"], wait: true,
    }, null, null, ctxWinA);
    await winAEnteredP;
    const activeId = JSON.parse((await hWinA.tools.get("enhance_flow_status")!.execute("wa-st", {}, null, null, ctxWinA)).content[0].text).flowId as string;

    // Window B (separate harness instance sharing the same SQLite DB!) steers without wait=true
    for (const fn of hWinB.handlers.get("message_end") ?? []) await fn({ message: { role: "user", content: "改红 red.txt" } }, ctxWinB);
    const bSteer = JSON.parse((await hWinB.tools.get("enhance_flow_steer")!.execute("wb-steer", {
      flowId: activeId, message: "改红 red.txt", goal: "Deliver RED", acceptance: ["red.txt"],
    }, null, null, ctxWinB)).content[0].text);
    expect(bSteer.ok).toBe(true);
    expect(bSteer.mandateRev).toBe(2);
    expect(bSteer.deliveryNote).toMatch(/still running/i);

    winARelease();
    const aDone = JSON.parse((await aP).content[0].text);
    expect(aDone.status).toBe("completed");
    expect(aDone.mandateRev).toBe(2);

    // Wait briefly for Window B's remote watcher to deliver the rev-2 settlement wakeup!
    for (let i = 0; i < 30 && !hWinB.messages.some((m) => m.customType === "omp-enhance-flow-event"); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const bWakeup = hWinB.messages.find((m) => m.customType === "omp-enhance-flow-event");
    expect(bWakeup).toBeDefined();
    expect(bWakeup!.content).toContain("rev=2");
    expect(bWakeup!.content).toContain("Deliver RED");
    expect(bWakeup!.opts?.triggerTurn).toBe(true);

    for (const fn of hWinA.handlers.get("session_shutdown") ?? []) fn();
    for (const fn of hWinB.handlers.get("session_shutdown") ?? []) fn();
  });
});

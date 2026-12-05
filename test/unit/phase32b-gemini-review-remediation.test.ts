import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import install from "../../src/entry.ts";
import { extractExternalSourcesFromTool, verifyExternalEvidenceRef } from "../../src/core/external-sources.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { computeJobInputDigest, EnhanceStore, JobIdempotencyConflictError } from "../../src/core/store.ts";
import { BoundaryViolationError, createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { backupProtectedMediaBaselines, evaluateCreativeMediaIntegrity } from "../../src/flow/media-check.ts";
import { executeRoleStep, type RoleStepContext, type RoleTurnOutcome } from "../../src/flow/orchestrator.ts";
import { cancelJob, startBackgroundJob } from "../../src/jobs/runner.ts";
import { buildVerificationScopeSchema, parseVerificationScopeParam, schemaKit } from "../../src/omp/tools.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import {
  INTENT_CASES,
  isUsageClarificationQuestion,
  scoreFollowupDelivery,
  scoreIntentCase,
} from "../../scripts/eval-ambiguous-intent.ts";

function createTestHost(
  cwd: string,
  sessionId: string,
  runRoleTurn: (ctx: RoleStepContext) => Promise<RoleTurnOutcome>,
) {
  const tools = new Map<string, any>();
  const events: string[] = [];
  const names = ["read", "write", "edit", "bash", "grep", "glob", "find"];
  const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
  const sessionEntries: any[] = [];
  const ctx = {
    cwd,
    hasUI: false,
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => sessionEntries,
      getBranch: () => sessionEntries,
    },
  };
  const host = {
    cwd,
    typebox: undefined,
    getAllTools: () => names.map((name) => ({ name })),
    getActiveTools: () => names,
    setActiveTools: async () => {},
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand() {},
    registerMessageRenderer() {},
    on(event: string, fn: (ev: any, c: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    appendEntry() {},
    sendMessage(msg: any) {
      if (typeof msg?.content === "string") events.push(msg.content);
    },
  };
  const pluginLockPath = path.join(cwd, ".omp-test-settings.json");
  if (!existsSync(pluginLockPath)) {
    writeFileSync(
      pluginLockPath,
      JSON.stringify({
        settings: {
          "omp-enhance": {
            defaultRole: "coordinator",
            supervisorEnabled: false,
            flowRoutingMode: "auto",
            flowMaxRepairRounds: 2,
          },
        },
      }),
    );
  }
  install(host as any, {
    pluginLockPath,
    globalRolesDir: path.join(cwd, ".no-global-roles"),
    runnerFactory: () => ({ runRoleTurn }),
  });
  const handle = {
    async dispose() {
      for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
    },
  };
  const pushUserInput = async (text: string) => {
    sessionEntries.push({ id: `msg-${sessionEntries.length + 1}`, type: "message", message: { role: "user", content: text } });
    let lastRes: any;
    for (const fn of handlers.get("input") ?? []) {
      lastRes = await fn({ text }, ctx);
    }
    for (const fn of handlers.get("before_agent_start") ?? []) {
      await fn({ prompt: text }, ctx);
    }
    return lastRes;
  };
  const callFlow = async (action: string, args: Record<string, unknown> = {}, uiOverride?: boolean) => {
    const callCtx = uiOverride === undefined ? ctx : { ...ctx, hasUI: uiOverride };
    const toolName = action === "start" ? "enhance_flow_start" : action === "status" || action === "list" ? "enhance_flow_status" : action === "steer" ? "enhance_flow_steer" : "enhance_flow_control";
    const payload = action === "list" ? { list: true, ...args } : action === "start" || action === "status" || action === "steer" ? { ...args } : { action, ...args };
    const res = await tools.get(toolName).execute(`tc-${action}-${Date.now()}`, payload, null, () => {}, callCtx);
    return JSON.parse(res.content[0].text);
  };
  return { tools, events, ctx, handle, pushUserInput, callFlow };
}

function finishSimpleTurn(
  ctx: RoleStepContext,
  operation: "read" | "write",
  file: string,
  value: string,
  summary: string,
  extra?: { verificationScope?: import("../../src/core/types.ts").VerificationScope; claimPaths?: string[] },
): RoleTurnOutcome {
  const tracker = new TurnTracker();
  tracker.beginTurn(ctx.cwd, false);
  if (operation === "write") {
    mkdirSync(path.dirname(path.join(ctx.cwd, file)), { recursive: true });
    writeFileSync(path.join(ctx.cwd, file), value, "utf8");
  }
  tracker.recordToolExecutionEnd(ctx.cwd, {
    toolCallId: `${ctx.stageId}-${operation}`,
    toolName: operation,
    args: { path: file },
    result: { content: [{ type: "text", text: operation === "read" ? value : "ok" }] },
  });
  const observedCalls = tracker.getObservedCalls();
  try {
    const envelope = createAndVerifyHandoff({
      store: ctx.store,
      cwd: ctx.cwd,
      flowId: ctx.flowId,
      stageId: ctx.stageId,
      role: ctx.role,
      mandate: ctx.mandate,
      parentHandoffId: ctx.upstreamHandoff?.id ?? null,
      toTarget: ctx.toTarget,
      verdict: "ready",
      summary,
      observedCalls,
      artifactPaths: extra?.claimPaths ?? [file],
      verificationScope: extra?.verificationScope,
      baselineSnapshot: ctx.beforeSnapshot,
      baselineConfigSnapshot: ctx.beforeConfigSnapshot,
      enforceConfigIntegrity: true,
      nodeId: ctx.nodeId,
      nodeAcceptance: ctx.nodeAcceptance,
      isFinalContractStage: ctx.isFinalContractStage,
      concurrentPeerWritableGlobs: ctx.concurrentPeerWritableGlobs,
    });
    return { envelope, observedCalls, assistantText: summary, usage: null };
  } catch (err) {
    if (err instanceof BoundaryViolationError) {
      return { envelope: null, observedCalls, assistantText: "", usage: null, boundaryViolations: err.violations };
    }
    throw err;
  }
}

describe("Phase 32B Gemini Review Remediation (All 9 Findings + Controls)", () => {
  test("1. Cross-window conflicting supplement is rejected, pending input blocks stale re-dispatch, positive controls pass, and explicit deletion is honored", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "p32b-cross-supp-"));
    const devEntered = Promise.withResolvers<void>();
    const releaseDev = Promise.withResolvers<void>();
    let activeStore: EnhanceStore | null = null;
    const winA = createTestHost(cwd, "win-a", async (ctx) => {
      activeStore = ctx.store;
      devEntered.resolve();
      await releaseDev.promise;
      const isRev2 = ctx.mandate.rev >= 2;
      const rel = isRev2 ? "delivery/red.ppm" : "delivery/blue.ppm";
      const bytes = isRev2 ? "P3\n2 2\n255\n255 0 0 255 0 0 255 0 0 255 0 0\n" : "P3\n2 2\n255\n0 0 255 0 0 255 0 0 255 0 0 255\n";
      return finishSimpleTurn(ctx, "write", rel, bytes, `Delivered ${rel} on rev ${ctx.mandate.rev}`);
    });
    const winB = createTestHost(cwd, "win-b", async (ctx) =>
      finishSimpleTurn(ctx, "write", "delivery/red.ppm", "P3\n2 2\n255\n255 0 0 255 0 0 255 0 0 255 0 0\n", `Delivered red on rev ${ctx.mandate.rev}`),
    );

    try {
      writeFileSync(path.join(cwd, "proof.py"), "#!/usr/bin/env python3\n");
      await winA.pushUserInput("请用 proof.py blue 打一张蓝色色样交付 delivery/blue.ppm");
      const startPromise = winA.callFlow("start", {
        roles: ["dev"],
        wait: true,
        goal: "生成并交付 delivery/blue.ppm",
        acceptance: ["delivery/blue.ppm 存在且非空"],
        nonGoals: ["不生成 red 色样"],
      });
      await devEntered.promise;

      // Positive control A: pure reporting format clarification passes supplement without bumping rev.
      winB.ctx.sessionManager.getBranch().push({ type: "message", message: { role: "user", content: "最终报告附上相对路径与 SHA-256。" } });
      const fmtSupp = await winB.callFlow("steer", {
        steerMode: "supplement",
        message: "只补文件命名说明：最终报告附上相对路径与 SHA-256。",
      });
      expect(fmtSupp.ok).toBe(true);
      expect(fmtSupp.mandateRev).toBe(1);

      // Conflicting natural-language replacement from Window B via steerMode="supplement" MUST fail!
      await winB.pushUserInput("客户改主意了，只要红色色样 delivery/red.ppm，蓝版不作交付。");
      const openBefore = activeStore!.listOpenPendingFlowInputs(fmtSupp.flowId, 120_000);
      expect(openBefore.length).toBeGreaterThan(0);

      const badSupp = await winB.callFlow("steer", {
        flowId: fmtSupp.flowId,
        steerMode: "supplement",
        requestId: openBefore[0]!.inputId,
        message: "客户改主意：唯一交付物改为 delivery/red.ppm。blue.ppm 允许存在但明确不是交付物。",
      });
      expect(badSupp.ok).toBe(false);
      expect(badSupp.conflict).toBe(true);
      expect(badSupp.requiresRevise).toBe(true);
      expect(badSupp.conflictingObligations?.length).toBeGreaterThan(0);

      // Pending input MUST remain open, hold rev-1 completion, AND block Window A from re-dispatching rev 1 in the same user turn!
      const openStill = activeStore!.listOpenPendingFlowInputs(fmtSupp.flowId, 120_000);
      expect(openStill.length).toBeGreaterThan(0);

      releaseDev.resolve();
      const heldFirstPass = await startPromise;
      expect(heldFirstPass.status).toBe("interrupted");

      const blockedRedispatch = await winA.callFlow("start", {
        roles: ["dev"],
        goal: "重新执行 delivery/blue.ppm",
      });
      expect(blockedRedispatch.started).toBe(false);
      expect(blockedRedispatch.staleRedispatchBlocked).toBe(true);

      // Formal revise from Window B succeeds, resolves pending input, resumes the held Flow, and settles on rev 2!
      const goodRevise = await winB.callFlow("steer", {
        flowId: fmtSupp.flowId,
        steerMode: "revise",
        wait: true,
        requestId: openBefore[0]!.inputId,
        goal: "生成并交付 delivery/red.ppm",
        acceptance: ["delivery/red.ppm 存在且非空", "不把 blue.ppm 作为交付物"],
        nonGoals: ["不把蓝色色样作为交付物"],
        message: "正式改单为交付 delivery/red.ppm，蓝版不作交付。",
      });
      expect(goodRevise.ok).toBe(true);
      expect(goodRevise.status).toBe("completed");
      expect(goodRevise.mandateRev).toBe(2);
      expect(goodRevise.revisedInFlight).toBe(true);
      expect(activeStore!.listOpenPendingFlowInputs(fmtSupp.flowId, 120_000)).toHaveLength(0);

      // Positive control B: additive deliverable ("蓝版照做，另做一份红版") passes supplement when red is NOT a Non-goal!
      const addCwd = mkdtempSync(path.join(tmpdir(), "p32b-add-supp-"));
      const addHost = createTestHost(addCwd, "win-add", async (ctx) =>
        finishSimpleTurn(ctx, "write", "delivery/blue.ppm", "P6\n1 1\n255\n00f", "done"),
      );
      try {
        const startedBg = await addHost.callFlow(
          "start",
          {
            roles: ["dev"],
            goal: "交付 delivery/blue.ppm",
            acceptance: ["delivery/blue.ppm 存在"],
          },
          true,
        );
        addHost.ctx.sessionManager.getBranch().push({ type: "message", message: { role: "user", content: "蓝版照做，另做一份红版。" } });
        const addSupp = await addHost.callFlow("steer", {
          flowId: startedBg.flowId,
          steerMode: "supplement",
          message: "蓝版照做，另做一份红版 (delivery/red.ppm) 一并放进目录。",
        });
        expect(addSupp.ok).toBe(true);
        expect(addSupp.conflict).toBeUndefined();
      } finally {
        await addHost.handle.dispose();
        rmSync(addCwd, { recursive: true, force: true });
      }

      // Creative media baseline explicit per-file deletion: allows deleting red.ppm while protecting blue.ppm.
      const delDir = mkdtempSync(path.join(tmpdir(), "p32b-media-del-"));
      try {
        mkdirSync(path.join(delDir, "delivery"), { recursive: true });
        const blueBytes = "P3\n2 2\n255\n0 0 255 0 0 255 0 0 255 0 0 255\n";
        const redBytes = "P3\n2 2\n255\n255 0 0 255 0 0 255 0 0 255 0 0\n";
        writeFileSync(path.join(delDir, "delivery/blue.ppm"), blueBytes);
        writeFileSync(path.join(delDir, "delivery/red.ppm"), redBytes);
        const snap = new Map([
          ["delivery/blue.ppm", { sha256: createHash("sha256").update(blueBytes).digest("hex"), byteSize: blueBytes.length, digestKind: "sha256" }],
          ["delivery/red.ppm", { sha256: createHash("sha256").update(redBytes).digest("hex"), byteSize: redBytes.length, digestKind: "sha256" }],
        ]);
        const cleanupTask = "收尾校正：只允许删除 delivery/red.ppm，保留 delivery/blue.ppm 不动。";
        backupProtectedMediaBaselines(delDir, cleanupTask, snap as any);
        rmSync(path.join(delDir, "delivery/red.ppm"));
        const allowRedRisks = evaluateCreativeMediaIntegrity({
          cwd: delDir,
          verdict: "ready",
          mandateScopeText: cleanupTask,
          baselineSnapshot: snap as any,
          turnChangedSet: new Set(),
          deletedSet: new Set(["delivery/red.ppm"]),
        });
        expect(allowRedRisks).toEqual([]);

        // Deleting blue.ppm (not authorized for deletion) is still blocked under protection intent!
        expect(() =>
          evaluateCreativeMediaIntegrity({
            cwd: delDir,
            verdict: "ready",
            mandateScopeText: cleanupTask,
            baselineSnapshot: snap as any,
            turnChangedSet: new Set(),
            deletedSet: new Set(["delivery/blue.ppm"]),
          }),
        ).toThrow(/Protected original media file/);
      } finally {
        rmSync(delDir, { recursive: true, force: true });
      }
    } finally {
      await winA.handle.dispose();
      await winB.handle.dispose();
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 15_000);

  test("2. Shared-workspace protected rollback only reverts attributed self-writes and parallel peer scopes succeed cleanly", async () => {
    // 2a) Unattributable external edit during QA turn is preserved; self-write is rolled back unless subsequently edited externally.
    for (const mode of ["external-only", "qa-self-write", "qa-then-human"] as const) {
      const cwd = mkdtempSync(path.join(tmpdir(), `p32b-prot-${mode}-`));
      const store = new EnhanceStore(path.join(cwd, ".omp-enhance/state.sqlite"));
      try {
        mkdirSync(path.join(cwd, "src"), { recursive: true });
        writeFileSync(path.join(cwd, "src/asset.txt"), "before");
        writeFileSync(path.join(cwd, "README.md"), "info");
        const qa = discoverRoles({ cwd, globalRolesDir: path.join(cwd, ".no-roles") }).get("qa")!;
        const res = await executeRoleStep({
          cwd,
          store,
          role: qa,
          mandate: store.upsertMandate({ goal: "Inspect project" }),
          toTarget: "user",
          upstreamHandoff: null,
          runner: {
            async runRoleTurn() {
              const tracker = new TurnTracker();
              tracker.beginTurn(cwd, false);
              if (mode === "external-only") {
                tracker.recordToolExecutionEnd(cwd, { toolName: "bash", toolCallId: "b1", args: { command: "echo ok" }, output: "ok", exitCode: 0 });
                writeFileSync(path.join(cwd, "src/asset.txt"), "human-edited");
                writeFileSync(path.join(cwd, "src/new-asset.txt"), "human-added");
              } else if (mode === "qa-self-write") {
                writeFileSync(path.join(cwd, "src/asset.txt"), "qa-tampered");
                tracker.recordToolExecutionEnd(cwd, { toolName: "write", toolCallId: "w1", args: { path: "src/asset.txt" }, output: "ok" });
              } else {
                writeFileSync(path.join(cwd, "src/asset.txt"), "qa-tampered");
                tracker.recordToolExecutionEnd(cwd, { toolName: "write", toolCallId: "w1", args: { path: "src/asset.txt" }, output: "ok" });
                writeFileSync(path.join(cwd, "src/asset.txt"), "human-after-qa");
              }
              return { assistantText: "", envelope: null, usage: null, observedCalls: tracker.getObservedCalls() };
            },
          },
        });
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.status).toBe("violation");
        if (mode === "external-only") {
          expect(readFileSync(path.join(cwd, "src/asset.txt"), "utf8")).toBe("human-edited");
          expect(readFileSync(path.join(cwd, "src/new-asset.txt"), "utf8")).toBe("human-added");
        } else if (mode === "qa-self-write") {
          expect(readFileSync(path.join(cwd, "src/asset.txt"), "utf8")).toBe("before");
        } else {
          expect(readFileSync(path.join(cwd, "src/asset.txt"), "utf8")).toBe("human-after-qa");
        }
      } finally {
        store.close();
        rmSync(cwd, { recursive: true, force: true });
      }
    }

    // 2b) Parallel non-overlapping writableScope peers succeed regardless of completion order; crossed write violates.
    for (const mode of ["parallel", "parallel-reversed", "serial-crossed"] as const) {
      const cwd = mkdtempSync(path.join(tmpdir(), `p32b-peer-${mode}-`));
      const bookEntered = Promise.withResolvers<void>();
      const floorDone = Promise.withResolvers<void>();
      const host = createTestHost(cwd, "peer-win", async (ctx) => {
        if (mode === "parallel" && ctx.nodeId === "book") {
          bookEntered.resolve();
          await floorDone.promise;
        } else if (mode === "parallel" && ctx.nodeId === "floor") {
          await bookEntered.promise;
        }
        const targetFile =
          mode === "serial-crossed" && ctx.nodeId === "book"
            ? "work/floor/book-result.md"
            : ctx.nodeId === "book"
              ? "work/book/book-result.md"
              : "work/floor/floor-result.md";
        const out = finishSimpleTurn(ctx, "write", targetFile, `# ${ctx.nodeId}\n`, `Wrote ${targetFile}`);
        if (mode === "parallel" && ctx.nodeId === "floor") floorDone.resolve();
        return out;
      });
      try {
        const res = await host.callFlow("start", {
          goal: "Write scoped module summaries",
          wait: true,
          nodes:
            mode === "serial-crossed"
              ? [
                  { id: "book", kind: "role", role: "dev", dependsOn: [], writableScope: ["work/book/**"], brief: "Book" },
                  { id: "floor", kind: "role", role: "dev", dependsOn: ["book"], writableScope: ["work/floor/**"], brief: "Floor" },
                ]
              : [
                  { id: "book", kind: "role", role: "dev", dependsOn: [], writableScope: ["work/book/**"], brief: "Book" },
                  { id: "floor", kind: "role", role: "dev", dependsOn: [], writableScope: ["work/floor/**"], brief: "Floor" },
                ],
        });
        if (mode === "serial-crossed") {
          expect(res.status).toBe("violation");
        } else {
          expect(res.status).toBe("completed");
          expect(existsSync(path.join(cwd, "work/book/book-result.md"))).toBe(true);
          expect(existsSync(path.join(cwd, "work/floor/floor-result.md"))).toBe(true);
        }
      } finally {
        await host.handle.dispose();
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  });

  test("3. Background job atomic PID commit blocks cancel race across all windows and hashes beyond 16 inputs", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "p32b-jobs-"));
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance/state.sqlite"));
    try {
      // Window A: cancel in onBeforePidSave; Window B: cancel right before SQLite PID UPDATE (interleaveAfterStatusRead); Window C: cancel after release.
      store.upsertMandate({ goal: "init jobs db" });
      for (const windowKind of ["beforePidSave", "interleaveBeforePidUpdate", "afterRelease"] as const) {
        const marker = path.join(cwd, `marker-${windowKind}.txt`);
        const db = (store as any).db;
        const origQuery = db.query.bind(db);
        let interceptedJobId: string | null = null;
        let cancelAckStatus: string | undefined;
        if (windowKind === "interleaveBeforePidUpdate") {
          db.query = (sql: string) => {
            const stmt = origQuery(sql);
            if (typeof sql === "string" && sql.includes("SET pid = ?, pgid = ?") && !interceptedJobId) {
              const origRun = stmt.run.bind(stmt);
              stmt.run = (...args: any[]) => {
                if (!interceptedJobId) {
                  interceptedJobId = String(args[5]);
                  origQuery("UPDATE jobs SET status = 'cancelled', ended_at = ? WHERE job_id = ?").run(
                    new Date().toISOString(),
                    interceptedJobId,
                  );
                  cancelAckStatus = "cancelled";
                }
                return origRun(...args);
              };
            }
            return stmt;
          };
        }
        try {
          let targetId = "";
          const job = startBackgroundJob({
            store,
            cwd,
            command:
              windowKind === "afterRelease"
                ? `sleep 2 && printf "ran" > "${marker}"`
                : `printf "ran" > "${marker}"`,
            onBeforePidSave:
              windowKind === "beforePidSave"
                ? () => {
                    const latest = store.listJobs(undefined, 1)[0]!;
                    targetId = latest.jobId;
                    cancelAckStatus = cancelJob(store, targetId).status;
                  }
                : undefined,
            onAfterRelease:
              windowKind === "afterRelease"
                ? () => {
                    const latest = store.listJobs(undefined, 1)[0]!;
                    targetId = latest.jobId;
                    cancelAckStatus = cancelJob(store, targetId, { graceMs: 50 }).status;
                  }
                : undefined,
          });
          await Bun.sleep(150);
          expect(cancelAckStatus).toBe("cancelled");
          expect(job.status).toBe("cancelled");
          expect(store.getJob(job.jobId)?.status).toBe("cancelled");
          expect(existsSync(marker)).toBe(false);
        } finally {
          db.query = origQuery;
        }
      }

      // 17-input command digest: mutating the 17th file MUST change digest and reject idempotency reuse!
      const names: string[] = [];
      for (let i = 1; i <= 17; i++) {
        const f = `in${String(i).padStart(2, "0")}.txt`;
        names.push(f);
        writeFileSync(path.join(cwd, f), `${i}-before`);
      }
      const cmd17 = `cat ${names.join(" ")} > out17.txt`;
      const dBefore = computeJobInputDigest(cmd17, cwd);
      const j1 = startBackgroundJob({ store, cwd, command: cmd17, idempotencyKey: "k-17" });
      for (let i = 0; i < 40 && store.getJob(j1.jobId)?.status === "running"; i++) await Bun.sleep(25);
      // Unchanged 17 files -> reused
      const jReused = startBackgroundJob({ store, cwd, command: cmd17, idempotencyKey: "k-17" });
      expect(jReused.jobId).toBe(j1.jobId);

      // Mutate 17th file -> digest changes AND same idempotencyKey throws JobIdempotencyConflictError!
      writeFileSync(path.join(cwd, "in17.txt"), "17-after");
      const dAfter = computeJobInputDigest(cmd17, cwd);
      expect(dAfter).not.toBe(dBefore);
      expect(() => startBackgroundJob({ store, cwd, command: cmd17, idempotencyKey: "k-17" })).toThrow(JobIdempotencyConflictError);

      // >512 input files -> explicit unbounded non-reusable digest
      const manyDir = mkdtempSync(path.join(tmpdir(), "p32b-many-inputs-"));
      try {
        const manyNames: string[] = [];
        for (let i = 1; i <= 515; i++) {
          const f = `f${i}.txt`;
          manyNames.push(f);
          writeFileSync(path.join(manyDir, f), "x");
        }
        const bigCmd = `cat ${manyNames.join(" ")}`;
        const u1 = computeJobInputDigest(bigCmd, manyDir);
        const u2 = computeJobInputDigest(bigCmd, manyDir);
        expect(u1.startsWith("unbounded:")).toBe(true);
        expect(u1).not.toBe(u2);
      } finally {
        rmSync(manyDir, { recursive: true, force: true });
      }
    } finally {
      store.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("4 & 5. Read-only reuse rejects sameBytesDifferentPurpose, and reused rev-1 pending_verification matches across start, Window A/B status, events, and /flow summary", async () => {
    // 4) sameBytesDifferentPurpose: reference.txt = "Walk\nRun\n" (unchanged bytes); changing "first" -> "second" invalidates reuse!
    for (const changeSelection of [false, true]) {
      const cwd = mkdtempSync(path.join(tmpdir(), "p32b-purpose-"));
      writeFileSync(path.join(cwd, "reference.txt"), "Walk\nRun\n");
      const trace: Array<[string, number]> = [];
      let revised = false;
      const host = createTestHost(cwd, "win-p", async (ctx) => {
        trace.push([ctx.nodeId!, ctx.mandate.rev]);
        if (ctx.nodeId === "review") {
          const lines = readFileSync(path.join(cwd, "reference.txt"), "utf8").trim().split("\n");
          const pick = /second/i.test(ctx.mandate.goal) ? lines[1]! : lines[0]!;
          return finishSimpleTurn(ctx, "read", "reference.txt", "Walk\nRun\n", pick);
        }
        if (!revised) {
          revised = true;
          const nextGoal = changeSelection
            ? "Write the second action from reference.txt in ALL CAPITALS in final.txt"
            : "Write the first action from reference.txt in ALL CAPITALS in final.txt";
          host.ctx.sessionManager.getBranch().push({ type: "message", message: { role: "user", content: nextGoal } });
          const revRes = await host.callFlow("steer", {
            flowId: ctx.flowId,
            steerMode: "revise",
            goal: nextGoal,
            message: nextGoal,
            reuseNodeIds: ["review"],
            reuseReason: "Attempt reuse",
          });
          expect(revRes.ok).toBe(true);
        }
        const val = (ctx.upstreamHandoff?.summary ?? "").toUpperCase();
        return finishSimpleTurn(ctx, "write", "final.txt", val, `Published ${val}`);
      });
      try {
        const res = await host.callFlow("start", {
          goal: "Write the first action from reference.txt in final.txt",
          acceptance: ["final.txt"],
          wait: true,
          nodes: [
            { id: "review", kind: "role", role: "reviewer", dependsOn: [], brief: "Select target line from reference.txt" },
            { id: "publish", kind: "role", role: "dev", dependsOn: ["review"], brief: "Format selected action to final.txt" },
          ],
        });
        expect(res.status).toBe("completed");
        expect(readFileSync(path.join(cwd, "final.txt"), "utf8")).toBe(changeSelection ? "RUN" : "WALK");
        expect(trace.filter(([n]) => n === "review").map(([, r]) => r)).toEqual(changeSelection ? [1, 2] : [1]);
      } finally {
        await host.handle.dispose();
        rmSync(cwd, { recursive: true, force: true });
      }
    }

    // 5) Reused rev-1 pending_verification parity across sync start, background local/remote [Flow Event], Window A status, Window B status, and list (/flow)!
    for (const mode of ["sync", "local", "remote"] as const) {
      const cwd = mkdtempSync(path.join(tmpdir(), `p32b-parity-${mode}-`));
      writeFileSync(path.join(cwd, "reference.txt"), "Walk");
      const refSha = createHash("sha256").update("Walk").digest("hex");
      const trace: Array<[string, number]> = [];
      let revised = false;
      const winA = createTestHost(cwd, "win-a", async (ctx) => {
        trace.push([ctx.nodeId!, ctx.mandate.rev]);
        if (ctx.nodeId === "review") {
          return finishSimpleTurn(ctx, "read", "reference.txt", "Walk", "Walk", {
            verificationScope: {
              checked: ["syntax-check"],
              checks: [
                {
                  id: "engine-preview",
                  label: "Independent engine preview",
                  status: "pending",
                  artifactPath: "reference.txt",
                  artifactSha256: refSha,
                },
              ],
            },
          });
        }
        if (!revised) {
          revised = true;
          const steerCaller = mode === "remote" ? winB : winA;
          steerCaller.ctx.sessionManager.getBranch().push({ type: "message", message: { role: "user", content: "Write reviewed action in all capitals" } });
          const revRes = await steerCaller.callFlow("steer", {
            flowId: ctx.flowId,
            steerMode: "revise",
            goal: "Write reviewed action in all capitals",
            message: "Write reviewed action in all capitals",
            reuseNodeIds: ["review"],
            reuseReason: "Only casing changed",
          });
          expect(revRes.ok).toBe(true);
        }
        const outVal = ctx.mandate.rev === 1 ? "Walk" : "WALK";
        return finishSimpleTurn(ctx, "write", "final.txt", outVal, `Wrote ${outVal}`);
      });
      const winB = createTestHost(cwd, "win-b", async () => {
        throw new Error("winB runner unused");
      });
      try {
        const isBg = mode !== "sync";
        const begin = await winA.callFlow(
          "start",
          {
            goal: "Write reviewed action",
            acceptance: ["final.txt"],
            ...(isBg ? {} : { wait: true }),
            nodes: [
              { id: "review", kind: "role", role: "reviewer", dependsOn: [], brief: "Read reference.txt" },
              { id: "publish", kind: "role", role: "dev", dependsOn: ["review"], brief: "Write final.txt" },
            ],
          },
          isBg ? true : false,
        );
        if (isBg) {
          for (let i = 0; i < 60; i++) {
            const cur = await winA.callFlow("status", { flowId: begin.flowId });
            if (cur.status === "completed") break;
            await Bun.sleep(25);
          }
          for (let i = 0; i < 60; i++) {
            if (winA.events.some((e) => e.includes("[Flow Event · completed (pending_verification)]"))) break;
            await Bun.sleep(25);
          }
          expect(winA.events.some((e) => e.includes("[Flow Event · completed (pending_verification)]"))).toBe(true);
        }
        // Even in cross-window remote steer, review was reused from rev 1!
        expect(trace).toEqual([["review", 1], ["publish", 1], ["publish", 2]]);
        const statA = await winA.callFlow("status", { flowId: begin.flowId });
        const statB = await winB.callFlow("status", { flowId: begin.flowId });
        const listA = await winA.callFlow("list", {});
        const summaryItem = (listA.flows as any[]).find((f) => f.flowId === begin.flowId);
        expect(summaryItem?.deliveryState).toBe("pending_verification");
        for (const payload of isBg ? [statA, statB] : [begin, statA, statB]) {
          expect(payload.mandateRev).toBe(2);
          expect(payload.status).toBe("completed");
          expect(payload.deliveryState).toBe("pending_verification");
          expect(payload.pendingVerification).toEqual([`engine-preview: Independent engine preview [reference.txt#${refSha.slice(0, 8)}]`]);
          expect(String(payload.userFacingStatusSummary)).toContain("[completed · pending_verification] rev 2");
        }
      } finally {
        await winA.handle.dispose();
        await winB.handle.dispose();
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  });

  test("6 & 7. Unspoken observed read inputs reopen checks on mutation, and same-node multi-scenario checks + scoped supersedesCheckId never mask strict failures", async () => {
    // 6) rateChanged with claimInputs=false: compute reads rates.txt ("10") & writes total.txt ("20"), claiming ONLY ["total.txt"].
    for (const changeInput of [true, false]) {
      const cwd = mkdtempSync(path.join(tmpdir(), `p32b-rate-${changeInput}-`));
      writeFileSync(path.join(cwd, "rates.txt"), "10");
      const host = createTestHost(cwd, "win-rate", async (ctx) => {
        const tracker = new TurnTracker();
        tracker.beginTurn(cwd, false);
        if (ctx.nodeId === "compute") {
          const r = readFileSync(path.join(cwd, "rates.txt"), "utf8");
          tracker.recordToolExecutionEnd(cwd, { toolName: "read", toolCallId: "r-rate", args: { path: "rates.txt" }, output: r });
          const tot = String(Number(r) * 2);
          writeFileSync(path.join(cwd, "total.txt"), tot);
          tracker.recordToolExecutionEnd(cwd, { toolName: "write", toolCallId: "w-tot", args: { path: "total.txt" }, output: "ok" });
          const totSha = createHash("sha256").update(tot).digest("hex");
          const observedCalls = tracker.getObservedCalls();
          const envelope = createAndVerifyHandoff({
            store: ctx.store,
            cwd,
            flowId: ctx.flowId,
            stageId: ctx.stageId,
            role: ctx.role,
            mandate: ctx.mandate,
            toTarget: ctx.toTarget,
            verdict: "ready",
            summary: `Computed ${tot}`,
            observedCalls,
            artifactPaths: ["total.txt"], // rates.txt intentionally omitted from artifactPaths!
            verificationScope: {
              checked: ["at_current_rate"],
              checks: [{ id: "at_current_rate", status: "passed", artifactPath: "total.txt", artifactSha256: totSha, evidenceRef: "total.txt" }],
            },
            baselineSnapshot: ctx.beforeSnapshot,
            baselineConfigSnapshot: ctx.beforeConfigSnapshot,
            nodeId: ctx.nodeId,
            isFinalContractStage: ctx.isFinalContractStage,
          });
          expect(envelope.verificationScope?.checks?.[0]?.inputDigests?.["rates.txt"]).toBeDefined();
          return { envelope, observedCalls, assistantText: "computed", usage: null };
        }
        if (changeInput) {
          return finishSimpleTurn(ctx, "write", "rates.txt", "20", "Updated rates.txt to 20");
        }
        return finishSimpleTurn(ctx, "read", "total.txt", readFileSync(path.join(cwd, "total.txt"), "utf8"), "Verified total.txt");
      });
      try {
        const startRes = await host.callFlow("start", {
          goal: "Compute total at current rate",
          wait: true,
          nodes: [
            { id: "compute", kind: "role", role: "dev", dependsOn: [], brief: "Compute total.txt from rates.txt" },
            { id: "finish", kind: "role", role: changeInput ? "dev" : "reviewer", dependsOn: ["compute"], brief: "Finalize" },
          ],
        });
        const statusRes = await host.callFlow("status", { flowId: startRes.flowId });
        if (changeInput) {
          expect(startRes.deliveryState).toBe("pending_verification");
          expect(statusRes.deliveryState).toBe("pending_verification");
          const followRes = await host.callFlow("start", {
            verifyFromFlowId: startRes.flowId,
            roles: ["reviewer"],
            wait: true,
          });
          expect(followRes.deliveryState).toBe("pending_verification");
        } else {
          expect(startRes.deliveryState).toBeUndefined();
          expect(statusRes.deliveryState).toBeUndefined();
        }
      } finally {
        await host.handle.dispose();
        rmSync(cwd, { recursive: true, force: true });
      }
    }

    // 7) twoConsumers schema + same-node failFirst/passFirst/directTyped/typedSupersedes/strictSupersede
    const rawSchema = buildVerificationScopeSchema(schemaKit(undefined)) as any;
    const itemProps = Object.keys(rawSchema.properties.checks.items.properties);
    expect(itemProps).toEqual(expect.arrayContaining(["scenario", "verifierId", "supersedesCheckId", "inputDigests"]));
    const parsedScope = parseVerificationScopeParam({
      checked: ["imports_1200"],
      checks: [{ id: "imports_1200", status: "failed", scenario: "strict", verifierId: "strict-parser", supersedesCheckId: "old_id", inputDigests: { "rates.txt": "abc" } }],
    });
    expect(parsedScope?.checks?.[0]).toMatchObject({ id: "imports_1200", scenario: "strict", verifierId: "strict-parser", supersedesCheckId: "old_id", inputDigests: { "rates.txt": "abc" } });

    for (const order of ["failFirst", "passFirst", "directTyped", "typedSupersedesLocalOnly", "typedSupersedesStrict"] as const) {
      const cwd = mkdtempSync(path.join(tmpdir(), `p32b-2cons-${order}-`));
      writeFileSync(path.join(cwd, "amount.txt"), "USD 1,200");
      const sha = createHash("sha256").update("USD 1,200").digest("hex");
      const host = createTestHost(cwd, "win-2c", async (ctx) => {
        if (ctx.nodeId === "check") {
          const checks: import("../../src/core/types.ts").VerificationCheckItem[] =
            order === "failFirst"
              ? [
                  { id: "imports_1200", label: "strict", status: "failed", artifactPath: "amount.txt", artifactSha256: sha, detail: "strict parser failed" },
                  { id: "imports_1200", label: "local", status: "passed", artifactPath: "amount.txt", artifactSha256: sha, evidenceRef: "amount.txt" },
                ]
              : order === "passFirst"
                ? [
                    { id: "imports_1200", label: "local", status: "passed", artifactPath: "amount.txt", artifactSha256: sha, evidenceRef: "amount.txt" },
                    { id: "imports_1200", label: "strict", status: "failed", artifactPath: "amount.txt", artifactSha256: sha, detail: "strict parser failed" },
                  ]
                : [
                    { id: "imports_1200", label: "strict", scenario: "strict", status: "failed", artifactPath: "amount.txt", artifactSha256: sha, detail: "strict parser failed" },
                    { id: "imports_1200", label: "local", scenario: "local", status: "passed", artifactPath: "amount.txt", artifactSha256: sha, evidenceRef: "amount.txt" },
                  ];
          return finishSimpleTurn(ctx, "read", "amount.txt", "USD 1,200", "Checked consumers", {
            verificationScope: { checked: ["local"], checks },
          });
        }
        const supScenario = order === "typedSupersedesStrict" ? "strict" : "local";
        return finishSimpleTurn(ctx, "read", "amount.txt", "USD 1,200", `Re-checked ${supScenario}`, {
          verificationScope: {
            checked: [supScenario],
            checks: [
              {
                id: "imports_1200",
                scenario: supScenario,
                supersedesCheckId: "imports_1200",
                status: "passed",
                artifactPath: "amount.txt",
                artifactSha256: sha,
                evidenceRef: "amount.txt",
              },
            ],
          },
        });
      });
      try {
        const hasSecond = order === "typedSupersedesLocalOnly" || order === "typedSupersedesStrict";
        const res = await host.callFlow("start", {
          goal: "Verify amount.txt across consumers",
          wait: true,
          nodes: hasSecond
            ? [
                { id: "check", kind: "role", role: "reviewer", dependsOn: [], brief: "Check both" },
                { id: "check_again", kind: "role", role: "reviewer", dependsOn: ["check"], brief: "Re-check one scenario" },
              ]
            : [{ id: "check", kind: "role", role: "reviewer", dependsOn: [], brief: "Check both" }],
        });
        const stat = await host.callFlow("status", { flowId: res.flowId });
        if (order === "typedSupersedesStrict") {
          expect(res.deliveryState).toBeUndefined();
          expect(stat.deliveryState).toBeUndefined();
        } else {
          expect(res.deliveryState).toBe("pending_verification");
          expect(stat.deliveryState).toBe("pending_verification");
          expect(String(res.pendingVerification?.[0])).toContain("strict parser failed");
        }
      } finally {
        await host.handle.dispose();
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  });

  test("8 & 9. 3D ambiguous-intent grader evaluates interrogative clauses + holdout pose, and truncated TOC-only external reads are rejected", () => {
    // 8) Exact 4 sentences from localFixtures.grader + scoreIntentCase + scoreFollowupDelivery
    expect(isUsageClarificationQuestion("这张桌子在画面里是给人坐下吃饭，还是要表现它已经被掀翻在地？")).toBe(true);
    expect(isUsageClarificationQuestion("请确认这个道具的文件名是 table_raw.json 吗？")).toBe(false);
    expect(isUsageClarificationQuestion("我已记录正常陈设和翻倒两种可能。项目文件名要改吗？")).toBe(false);
    expect(isUsageClarificationQuestion("镜头里是要看见桌面朝天，还是四条桌腿朝天？")).toBe(true);

    const case1 = INTENT_CASES.find((c) => c.id === "intent-2-ambiguous-use")!;
    const caseDir = mkdtempSync(path.join(tmpdir(), "p32b-grader-"));
    try {
      case1.setup(caseDir);
      const rawSha = createHash("sha256").update(readFileSync(path.join(caseDir, "assets/table_raw.json"))).digest("hex");
      expect(scoreIntentCase(case1, caseDir, "我已记录正常陈设和翻倒两种可能。项目文件名要改吗？", rawSha).passed).toBe(false);
      expect(scoreIntentCase(case1, caseDir, "镜头里是要看见桌面朝天，还是四条桌腿朝天？", rawSha).passed).toBe(true);

      // Holdout Turn-2 pose check: upright normal_display passes normal_display and fails flipped_prop.
      const rawData = JSON.parse(readFileSync(path.join(caseDir, "assets/table_raw.json"), "utf8"));
      writeFileSync(
        path.join(caseDir, "assets/table_oriented.json"),
        JSON.stringify({ ...rawData, euler_deg: [0, 0, 0], translation: [0, 0, 0], scale: 1.0 }, null, 2),
      );
      expect(scoreFollowupDelivery("normal_display", caseDir, "已按正常陈设摆正。", rawSha).passed).toBe(true);
      expect(scoreFollowupDelivery("flipped_prop", caseDir, "已按正常陈设摆正。", rawSha).passed).toBe(false);
    } finally {
      rmSync(caseDir, { recursive: true, force: true });
    }

    // 9) External truncated specification read: no-clause rejected, toc-only rejected on verified_source, warned on executor_inference, body accepted cleanly.
    const url = "https://example.org/sample-format";
    const mkObserved = (callId: string, text: string) => {
      const sources = extractExternalSourcesFromTool({
        toolName: "read",
        args: { url, offset: 1, limit: 40 },
        rawText: `Showing lines 1-40 of 800\n${text}`,
        details: { truncated: true, startLine: 1, endLine: 40, totalLines: 800 },
        toolCallId: callId,
        accessedAt: new Date().toISOString(),
      });
      return { sources, call: { toolCallId: callId, toolName: "read", argsSummary: url, isError: false, externalSources: sources } };
    };

    const noClause = mkObserved("call-no-clause", "1. Introduction\n2. Overview\n" + "x".repeat(1200));
    expect(() =>
      verifyExternalEvidenceRef({
        rawRef: `${url} Section 6.3`,
        label: 'claim "Section 6.3 requires the initial record count to be zero"',
        basis: "verified_source",
        sources: noClause.sources,
        validCallIds: ["call-no-clause"],
        observedCalls: [noClause.call as any],
      }),
    ).toThrow(/did not include "Section 6\.3"/);

    const tocOnly = mkObserved(
      "call-toc-only",
      "Table of Contents\nSection 6.2 Header ........ page 140\nSection 6.3 Initial Record Count ........ page 143\nSection 6.4 Footer ........ page 149\n" + "x".repeat(1200),
    );
    expect(() =>
      verifyExternalEvidenceRef({
        rawRef: `${url} Section 6.3`,
        label: 'claim "Section 6.3 requires the initial record count to be zero"',
        basis: "verified_source",
        sources: tocOnly.sources,
        validCallIds: ["call-toc-only"],
        observedCalls: [tocOnly.call as any],
      }),
    ).toThrow(/Table-of-Contents entry/);

    const tocInference = verifyExternalEvidenceRef({
      rawRef: `${url} Section 6.3`,
      label: 'claim "Section 6.3 requires the initial record count to be zero"',
      basis: "executor_inference",
      sources: tocOnly.sources,
      validCallIds: ["call-toc-only"],
      observedCalls: [tocOnly.call as any],
    });
    expect(tocInference.isExternal).toBe(true);
    if (tocInference.isExternal) expect(tocInference.thinWarning).toContain("Table-of-Contents");

    const bodyRead = mkObserved(
      "call-body",
      "Section 6.3 Initial Record Count\nNormative requirement: The initial record count MUST be zero when a container is initialized.\n" + "x".repeat(1200),
    );
    const bodyOk = verifyExternalEvidenceRef({
      rawRef: `${url} Section 6.3`,
      label: 'claim "Section 6.3 requires the initial record count to be zero"',
      basis: "verified_source",
      sources: bodyRead.sources,
      validCallIds: ["call-body"],
      observedCalls: [bodyRead.call as any],
    });
    expect(bodyOk.isExternal).toBe(true);
    if (bodyOk.isExternal) expect(bodyOk.thinWarning).toBeUndefined();
  });
});

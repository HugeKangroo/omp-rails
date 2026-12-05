import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import install from "../../src/entry.ts";
import { extractExternalSourcesFromTool, verifyExternalEvidenceRef } from "../../src/core/external-sources.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { computeJobInputDigest, EnhanceStore, JobIdempotencyConflictError } from "../../src/core/store.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { aggregatePendingVerification, extractAcceptanceFileRefs } from "../../src/flow/handoff-coverage.ts";
import { evaluateCreativeMediaIntegrity } from "../../src/flow/media-check.ts";
import { executeRoleStep, type RoleStepContext, type RoleTurnOutcome } from "../../src/flow/orchestrator.ts";
import { startBackgroundJob } from "../../src/jobs/runner.ts";
import { buildConsultationRecord } from "../../src/omp/session-pool.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import { isUsageClarificationQuestion } from "../../scripts/eval-ambiguous-intent.ts";

function createTestHost(
  cwd: string,
  sessionId: string,
  runRoleTurn: (ctx: RoleStepContext) => Promise<RoleTurnOutcome>,
) {
  const tools = new Map<string, any>();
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
    sendMessage() {},
  };
  const pluginLockPath = path.join(cwd, ".omp-p33-settings.json");
  if (!existsSync(pluginLockPath)) {
    writeFileSync(
      pluginLockPath,
      JSON.stringify({
        settings: {
          "omp-enhance": { defaultRole: "coordinator", supervisorEnabled: false, flowRoutingMode: "auto", flowMaxRepairRounds: 2 },
        },
      }),
    );
  }
  install(host as any, { pluginLockPath, globalRolesDir: path.join(cwd, ".no-roles"), runnerFactory: () => ({ runRoleTurn }) });
  return {
    ctx,
    async dispose() {
      for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
    },
    async pushUserInput(text: string, id?: string) {
      sessionEntries.push({ id: id ?? `msg-${sessionEntries.length + 1}`, type: "message", message: { role: "user", content: text } });
      for (const fn of handlers.get("input") ?? []) await fn({ text, ...(id ? { id } : {}) }, ctx);
      for (const fn of handlers.get("before_agent_start") ?? []) await fn({ prompt: text }, ctx);
    },
    async callFlow(action: string, args: Record<string, unknown> = {}) {
      const toolName = action === "start" ? "enhance_flow_start" : action === "status" || action === "list" ? "enhance_flow_status" : action === "steer" ? "enhance_flow_steer" : "enhance_flow_control";
      const payload = action === "list" ? { list: true, ...args } : action === "start" || action === "status" || action === "steer" ? { ...args } : { action, ...args };
      const res = await tools.get(toolName).execute(`tc-${action}-${Date.now()}`, payload, null, () => {}, ctx);
      return JSON.parse(res.content[0].text);
    },
  };
}

function finishTurn(
  ctx: RoleStepContext,
  op: "read" | "write",
  file: string,
  value: string,
  summary: string,
  extra?: { verificationScope?: import("../../src/core/types.ts").VerificationScope; consultations?: import("../../src/core/types.ts").ConsultationRecord[]; claimPaths?: string[] },
): RoleTurnOutcome {
  const tracker = new TurnTracker();
  tracker.beginTurn(ctx.cwd, false);
  if (op === "write") {
    mkdirSync(path.dirname(path.join(ctx.cwd, file)), { recursive: true });
    writeFileSync(path.join(ctx.cwd, file), value, "utf8");
  }
  tracker.recordToolExecutionEnd(ctx.cwd, {
    toolCallId: `${ctx.stageId}-${op}`,
    toolName: op,
    args: { path: file },
    result: { content: [{ type: "text", text: op === "read" ? value : "ok" }] },
  });
  const observedCalls = tracker.getObservedCalls();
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
    consultations: extra?.consultations,
    baselineSnapshot: ctx.beforeSnapshot,
    baselineConfigSnapshot: ctx.beforeConfigSnapshot,
    enforceConfigIntegrity: true,
    nodeId: ctx.nodeId,
    nodeAcceptance: ctx.nodeAcceptance,
    isFinalContractStage: ctx.isFinalContractStage,
  });
  return { envelope, observedCalls, assistantText: summary, usage: null };
}

describe("Phase 33 Remediation (review-ce02623-phase32b.md — All 14 Findings + Controls)", () => {
  test("1. Batch 1a/1b: read-only bash wc -l never rolls back external edit, explicit bash write does, and media cleanup matches exact relative paths", async () => {
    for (const mode of ["readonly-wc", "bash-write", "bash-write-then-human"] as const) {
      const root = mkdtempSync(path.join(tmpdir(), `p33-attrib-${mode}-`));
      const store = new EnhanceStore(path.join(root, ".omp-enhance/state.sqlite"));
      try {
        mkdirSync(path.join(root, "src"), { recursive: true });
        const target = path.join(root, "src/record.txt");
        writeFileSync(target, "original\n");
        const qa = discoverRoles({ cwd: root, globalRolesDir: path.join(root, ".no-roles") }).get("qa")!;
        const started = Promise.withResolvers<void>();
        const edited = Promise.withResolvers<void>();
        const run = executeRoleStep({
          cwd: root,
          store,
          role: qa,
          mandate: store.upsertMandate({ goal: "Count lines" }),
          toTarget: "user",
          upstreamHandoff: null,
          runner: {
            async runRoleTurn() {
              const tracker = new TurnTracker();
              tracker.beginTurn(root, false);
              if (mode === "readonly-wc") {
                const cmd = "wc -l src/record.txt";
                tracker.recordToolExecutionStart("bash", { command: cmd }, "c1");
                started.resolve();
                await edited.promise;
                const out = execFileSync("wc", ["-l", "src/record.txt"], { cwd: root, encoding: "utf8" });
                tracker.recordToolExecutionEnd(root, { toolName: "bash", toolCallId: "c1", args: { command: cmd }, exitCode: 0, output: out });
              } else {
                const cmd = "printf 'qa-hack\\n' > src/record.txt";
                tracker.recordToolExecutionStart("bash", { command: cmd }, "c1");
                writeFileSync(target, "qa-hack\n");
                tracker.recordToolExecutionEnd(root, { toolName: "bash", toolCallId: "c1", args: { command: cmd }, exitCode: 0, output: "" });
                if (mode === "bash-write-then-human") writeFileSync(target, "human-after-qa\n");
                started.resolve();
                await edited.promise;
              }
              return { assistantText: "", envelope: null, usage: null, observedCalls: tracker.getObservedCalls() };
            },
          },
        });
        await started.promise;
        if (mode === "readonly-wc") writeFileSync(target, "human revision\nline two\n");
        edited.resolve();
        const res = await run;
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.status).toBe("violation");
        expect(readFileSync(target, "utf8")).toBe(
          mode === "readonly-wc" ? "human revision\nline two\n" : mode === "bash-write" ? "original\n" : "human-after-qa\n",
        );
      } finally {
        store.close();
        rmSync(root, { recursive: true, force: true });
      }
    }

    // Path-exact media cleanup across duplicate basenames in different directories (6/6 combinations).
    const paths = ["draft/hero.ppm", "master/hero.ppm", "master/original.ppm"];
    const baseline = new Map(paths.map((p) => [p, { sha256: createHash("sha256").update(p).digest("hex"), byteSize: p.length }]));
    const instructions = ["保留原片；只允许删除 draft/hero.ppm。", "只允许删除 draft/hero.ppm，保留 master/hero.ppm 不动。"];
    for (const instruction of instructions) {
      for (const missing of paths) {
        const call = () =>
          evaluateCreativeMediaIntegrity({
            cwd: tmpdir(),
            verdict: "ready",
            mandateScopeText: instruction,
            baselineSnapshot: baseline,
            deletedSet: new Set([missing]),
            turnChangedSet: new Set(),
          });
        if (missing === "draft/hero.ppm") expect(call()).toEqual([]);
        else expect(call).toThrow(/Protected original media file/);
      }
    }
  });

  test("2. Batch 1c: pending input durability (>15s), per-inputId isolation across windows, verbatim conflict check, scoped non-deliverable control, and extra deliverable promotion", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "p33-steering-"));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let storeRef: EnhanceStore | null = null;
    const winA = createTestHost(cwd, "win-a", async (ctx) => {
      storeRef = ctx.store;
      entered.resolve();
      await release.promise;
      return finishTurn(ctx, "write", "report.txt", ctx.mandate.rev >= 2 ? "February: 20" : "January: 10", "Wrote report");
    });
    const winB = createTestHost(cwd, "revising-user", async () => {
      throw new Error("winB unused");
    });
    const winC = createTestHost(cwd, "format-user", async () => {
      throw new Error("winC unused");
    });
    const winD = createTestHost(cwd, "extra-user", async () => {
      throw new Error("winD unused");
    });
    try {
      const startP = winA.callFlow("start", {
        roles: ["dev"],
        wait: true,
        goal: "统计一月份出库金额，交付 report.txt",
        acceptance: ["report.txt 中给出一月份的总额"],
      });
      await entered.promise;
      const flowId = (await winA.callFlow("status", {})).flowId as string;

      // 2a) same-file-month rejected on supplement
      await winB.pushUserInput("统计月份换成二月。请按二月份的出库记录核算，原来的一月份数据不参与计算。", "uin-month-1");
      const sameFileMonth = await winB.callFlow("steer", {
        flowId,
        steerMode: "supplement",
        message: "统计月份换成二月。请按二月份的出库记录核算，原来的一月份数据不参与计算。",
      });
      expect(sameFileMonth.ok).toBe(false);
      expect(sameFileMonth.requiresRevise).toBe(true);

      // 2b) summary-loses-revision: agent summarizes away the revision, host STILL rejects via bound verbatim user input!
      const lostSummary = await winB.callFlow("steer", {
        flowId,
        steerMode: "supplement",
        message: "用户补充了新的月份说明，继续核算。",
      });
      expect(lostSummary.ok).toBe(false);
      expect(lostSummary.requiresRevise).toBe(true);

      // 2c) slow-adjudication: backdate pending input by 30 seconds -> default listOpenPendingFlowInputs STILL returns it!
      ((storeRef as any).db).query("UPDATE flow_pending_inputs SET created_at = ? WHERE input_id = ?").run(
        new Date(Date.now() - 30_000).toISOString(),
        "uin-month-1",
      );
      expect(storeRef!.listOpenPendingFlowInputs(flowId).map((p) => p.inputId)).toContain("uin-month-1");

      // 2d) overlap: Window C pushes format-only input & calls steer(supplement) WITHOUT requestId -> resolves ONLY C's input, keeps B's uin-month-1 open!
      await winC.pushUserInput("最终答复请带上金额单位。", "uin-fmt-1");
      const fmtOk = await winC.callFlow("steer", {
        flowId,
        steerMode: "supplement",
        message: "最终答复请带上金额单位。",
      });
      expect(fmtOk.ok).toBe(true);
      expect(fmtOk.mandateRev).toBe(1);
      const stillOpen = storeRef!.listOpenPendingFlowInputs(flowId);
      expect(stillOpen.map((p) => p.inputId)).toEqual(["uin-month-1"]);

      // 2e) scoped-non-deliverable ("调试日志不作交付" not in Mandate) passes supplement cleanly!
      await winC.pushUserInput("一月份的报表照旧；调试日志不作交付，在答复里附一句核算方式即可。", "uin-scoped-nd");
      const scopedNd = await winC.callFlow("steer", {
        flowId,
        steerMode: "supplement",
        message: "一月份的报表照旧；调试日志不作交付，在答复里附一句核算方式即可。",
      });
      expect(scopedNd.ok).toBe(true);
      expect(scopedNd.mandateRev).toBe(1);
      expect(storeRef!.listOpenPendingFlowInputs(flowId).map((p) => p.inputId)).toEqual(["uin-month-1"]);

      // 2f) extra deliverable ("detail.csv 和 report.txt 一并交付") promotes detail.csv into formal acceptance!
      await winD.pushUserInput("一月份金额照旧，客户验收时还必须能够打开 detail.csv 看逐笔明细，它和 report.txt 一并交付。", "uin-extra-1");
      const extraRes = await winD.callFlow("steer", {
        flowId,
        steerMode: "supplement",
        message: "一月份金额照旧，客户验收时还必须能够打开 detail.csv 看逐笔明细，它和 report.txt 一并交付。",
      });
      expect(extraRes.ok).toBe(true);
      expect(extraRes.scopeUpdated).toBe(true);
      expect(extraRes.mandateRev).toBe(2);
      const latestMandate = storeRef!.getMandate(storeRef!.getFlowCheckpoint(flowId)!.mandateId)!;
      expect(latestMandate.acceptance.some((a) => a.includes("detail.csv"))).toBe(true);
      // Window B's unresolved revision uin-month-1 is STILL open!
      expect(storeRef!.listOpenPendingFlowInputs(flowId).map((p) => p.inputId)).toEqual(["uin-month-1"]);

      // Cleanly cancel so startP settles immediately.
      release.resolve();
      await winA.callFlow("cancel", { flowId });
      await startP;
    } finally {
      await winA.dispose();
      await winB.dispose();
      await winC.dispose();
      await winD.dispose();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("3. Batch 2a/2b: three-way file obligations (未把/不把/删除) eliminate false pending, and read-time SHA catches in-flight mutation before handoff", async () => {
    // 3a) Three-way file obligations
    for (const phrase of ["未把 delivery/blue.ppm 作为交付物报告", "不把 delivery/blue.ppm 作为交付物报告", "未把 archive/old.csv 作为交付物报告"]) {
      const refs = extractAcceptanceFileRefs([phrase]);
      expect(refs.required).toEqual([]);
      expect(refs.excludedFromDelivery.length).toBe(1);
      expect(refs.mustBeAbsent).toEqual([]);
    }
    const delRefs = extractAcceptanceFileRefs(["delivery/red.ppm 与 started-red.marker 均不存在"]);
    expect(delRefs.required).toEqual([]);
    expect(delRefs.mustBeAbsent.map((m) => m.path)).toEqual(["delivery/red.ppm", "started-red.marker"]);

    // Live Flow with "未把 delivery/blue.ppm 作为交付物报告" completes cleanly with ZERO pending_verification even when blue.ppm sits on disk!
    const accDir = mkdtempSync(path.join(tmpdir(), "p33-threeway-"));
    mkdirSync(path.join(accDir, "delivery"), { recursive: true });
    writeFileSync(path.join(accDir, "delivery/blue.ppm"), "P3\n1 1\n255\n0 0 255\n");
    const accHost = createTestHost(accDir, "win-acc", async (ctx) =>
      finishTurn(ctx, "write", "delivery/red.ppm", "P3\n1 1\n255\n255 0 0\n", "Delivered red only", {
        verificationScope: {
          checked: ["red-ok"],
          checks: [{ id: "blue-excluded", status: "passed", artifactPath: "delivery/blue.ppm", evidenceRef: "delivery" }],
        },
      }),
    );
    try {
      const r = await accHost.callFlow("start", {
        roles: ["dev"],
        wait: true,
        goal: "交付 delivery/red.ppm",
        acceptance: ["delivery/red.ppm 存在", "未把 delivery/blue.ppm 作为交付物报告"],
      });
      expect(r.status).toBe("completed");
      expect(r.deliveryState).toBeUndefined();
      expect(r.pendingVerification).toBeUndefined();
      expect(r.deliveredArtifacts).toEqual(["delivery/red.ppm"]);
    } finally {
      await accHost.dispose();
      rmSync(accDir, { recursive: true, force: true });
    }

    // 3b) Read-time SHA vs in-flight mutation before handoff (all 4 timing cases)
    for (const timing of ["before-read", "after-read-before-handoff", "after-handoff", "unchanged"] as const) {
      const cwd = mkdtempSync(path.join(tmpdir(), `p33-inflight-${timing}-`));
      writeFileSync(path.join(cwd, "rates.txt"), "10");
      const host = createTestHost(cwd, "win-rate", async (ctx) => {
        const tracker = new TurnTracker();
        tracker.beginTurn(cwd, false);
        if (ctx.nodeId === "compute") {
          if (timing === "before-read") writeFileSync(path.join(cwd, "rates.txt"), "20");
          tracker.recordToolExecutionStart("read", { path: "rates.txt" }, "r1");
          const val = readFileSync(path.join(cwd, "rates.txt"), "utf8");
          tracker.recordToolExecutionEnd(cwd, { toolName: "read", toolCallId: "r1", args: { path: "rates.txt" }, output: val });
          const tot = String(Number(val) * 2);
          writeFileSync(path.join(cwd, "total.txt"), tot);
          tracker.recordToolExecutionEnd(cwd, { toolName: "write", toolCallId: "w1", args: { path: "total.txt" }, output: "ok" });
          if (timing === "after-read-before-handoff") writeFileSync(path.join(cwd, "rates.txt"), "20");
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
            artifactPaths: ["total.txt"],
            verificationScope: {
              checked: ["at_current_rate"],
              checks: [{ id: "at_current_rate", status: "passed", artifactPath: "total.txt", artifactSha256: totSha, evidenceRef: "total.txt" }],
            },
            baselineSnapshot: ctx.beforeSnapshot,
            baselineConfigSnapshot: ctx.beforeConfigSnapshot,
            nodeId: ctx.nodeId,
            isFinalContractStage: ctx.isFinalContractStage,
          });
          return { envelope, observedCalls, assistantText: tot, usage: null };
        }
        if (timing === "after-handoff") return finishTurn(ctx, "write", "rates.txt", "20", "Updated rates");
        return finishTurn(ctx, "read", "total.txt", readFileSync(path.join(cwd, "total.txt"), "utf8"), "Checked total");
      });
      try {
        const res = await host.callFlow("start", {
          goal: "Compute total from rates.txt",
          wait: true,
          nodes: [
            { id: "compute", kind: "role", role: "dev", dependsOn: [], brief: "Compute total.txt" },
            { id: "finish", kind: "role", role: timing === "after-handoff" ? "dev" : "reviewer", dependsOn: ["compute"], brief: "Finalize" },
          ],
        });
        const stat = await host.callFlow("status", { flowId: res.flowId });
        const expectStale = timing === "after-read-before-handoff" || timing === "after-handoff";
        expect(res.deliveryState).toBe(expectStale ? "pending_verification" : undefined);
        expect(stat.deliveryState).toBe(expectStale ? "pending_verification" : undefined);
      } finally {
        await host.dispose();
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  });

  test("4. Batch 2c/2d: ordered semantic + constraint reuse catches buy-sell swap, and supersedesCheckId never wipes sibling artifact failures", async () => {
    // 4a) Ordered swap in goal AND in constraints vs formatting-only control
    for (const mode of ["format-only", "goal-swap", "constraint-swap"] as const) {
      const cwd = mkdtempSync(path.join(tmpdir(), `p33-swap-${mode}-`));
      writeFileSync(path.join(cwd, "numbers.txt"), "buy=18\nsell=11\n");
      const trace: Array<[string, number]> = [];
      let revised = false;
      const host = createTestHost(cwd, "win-swap", async (ctx) => {
        trace.push([ctx.nodeId!, ctx.mandate.rev]);
        if (ctx.nodeId === "review") {
          const scopeText = `${ctx.mandate.goal}\n${ctx.mandate.constraints.join("\n")}`;
          const delta = /sell\s+minus\s+buy|卖出减买入/i.test(scopeText) ? "-7" : "7";
          return finishTurn(ctx, "read", "numbers.txt", "buy=18\nsell=11\n", delta);
        }
        if (!revised) {
          revised = true;
          const steerArgs =
            mode === "format-only"
              ? { goal: "Compute buy minus sell in ALL CAPITALS", constraints: ["Use buy minus sell"], message: "Format only" }
              : mode === "goal-swap"
                ? { goal: "Compute sell minus buy", constraints: ["Use buy minus sell"], message: "Swap operands" }
                : { goal: "Compute net delta", constraints: ["Use sell minus buy"], message: "Swap constraint" };
          host.ctx.sessionManager.getBranch().push({ type: "message", message: { role: "user", content: steerArgs.message } });
          const rev = await host.callFlow("steer", {
            flowId: ctx.flowId,
            steerMode: "revise",
            ...steerArgs,
            reuseNodeIds: ["review"],
            reuseReason: "Attempt reuse",
          });
          expect(rev.ok).toBe(true);
        }
        const val = ctx.upstreamHandoff?.summary ?? "";
        return finishTurn(ctx, "write", "out.txt", val, `Published ${val}`);
      });
      try {
        const res = await host.callFlow("start", {
          goal: mode === "constraint-swap" ? "Compute net delta" : "Compute buy minus sell",
          constraints: ["Use buy minus sell"],
          acceptance: ["out.txt"],
          wait: true,
          nodes: [
            { id: "review", kind: "role", role: "reviewer", dependsOn: [], brief: "Compute signed delta" },
            { id: "publish", kind: "role", role: "dev", dependsOn: ["review"], brief: "Write out.txt" },
          ],
        });
        expect(res.status).toBe("completed");
        expect(readFileSync(path.join(cwd, "out.txt"), "utf8")).toBe(mode === "format-only" ? "7" : "-7");
        expect(trace.filter(([n]) => n === "review").map(([, r]) => r)).toEqual(mode === "format-only" ? [1] : [1, 2]);
      } finally {
        await host.dispose();
        rmSync(cwd, { recursive: true, force: true });
      }
    }

    // 4b) Sibling artifact supersedesCheckId isolation (primary.txt failed + secondary.txt rechecked with supersedesCheckId)
    for (const primaryPasses of [false, true]) {
      const cwd = mkdtempSync(path.join(tmpdir(), `p33-sib-${primaryPasses}-`));
      writeFileSync(path.join(cwd, "primary.txt"), primaryPasses ? "1200" : "1,200");
      writeFileSync(path.join(cwd, "secondary.txt"), "1200");
      const pSha = createHash("sha256").update(readFileSync(path.join(cwd, "primary.txt"))).digest("hex");
      const sSha = createHash("sha256").update(readFileSync(path.join(cwd, "secondary.txt"))).digest("hex");
      const host = createTestHost(cwd, "win-sib", async (ctx) => {
        if (ctx.nodeId === "check") {
          return finishTurn(ctx, "read", "primary.txt", readFileSync(path.join(cwd, "primary.txt"), "utf8"), "Checked both", {
            claimPaths: ["primary.txt", "secondary.txt"],
            verificationScope: {
              checked: ["strict"],
              checks: [
                {
                  id: "imports_1200",
                  label: "strict",
                  scenario: "strict",
                  status: primaryPasses ? "passed" : "failed",
                  artifactPath: "primary.txt",
                  artifactSha256: pSha,
                  evidenceRef: "primary.txt",
                  detail: primaryPasses ? "ok" : "strict parser failed",
                },
                {
                  id: "imports_1200",
                  label: "strict",
                  scenario: "strict",
                  status: "passed",
                  artifactPath: "secondary.txt",
                  artifactSha256: sSha,
                  evidenceRef: "secondary.txt",
                },
              ],
            },
          });
        }
        return finishTurn(ctx, "read", "secondary.txt", "1200", "Rechecked secondary", {
          verificationScope: {
            checked: ["strict"],
            checks: [
              {
                id: "imports_1200",
                label: "strict",
                scenario: "strict",
                supersedesCheckId: "imports_1200",
                status: "passed",
                artifactPath: "secondary.txt",
                artifactSha256: sSha,
                evidenceRef: "secondary.txt",
              },
            ],
          },
        });
      });
      try {
        const res = await host.callFlow("start", {
          goal: "Verify primary.txt and secondary.txt",
          wait: true,
          nodes: [
            { id: "check", kind: "role", role: "reviewer", dependsOn: [], brief: "Check both" },
            { id: "repeat", kind: "role", role: "reviewer", dependsOn: ["check"], brief: "Recheck secondary" },
          ],
        });
        const stat = await host.callFlow("status", { flowId: res.flowId });
        if (primaryPasses) {
          expect(res.deliveryState).toBeUndefined();
          expect(stat.deliveryState).toBeUndefined();
        } else {
          expect(res.deliveryState).toBe("pending_verification");
          expect(stat.deliveryState).toBe("pending_verification");
          expect(String(res.pendingVerification?.[0])).toContain("primary.txt");
        }
      } finally {
        await host.dispose();
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  });

  test("5. Batch 2e/2f: consultation gaps and failed checks flow into final ledger automatically, and background jobs hash transitive manifest dependencies", async () => {
    // 5a) Consultation uncoveredItems dedupe + auto-propagation + structured failed check propagation
    const consDir = mkdtempSync(path.join(tmpdir(), "p33-cons-"));
    try {
      const mkRec = (opts: { uncovered?: string[]; checks?: import("../../src/core/types.ts").VerificationCheckItem[] }) =>
        buildConsultationRecord({
          cwd: consDir,
          targetRole: "vision",
          inspectedPaths: ["sample.png"],
          inspectedFiles: [{ path: "sample.png", sha256: "aaa" }],
          sourceArtifacts: [{ path: "candidate.mp4", sha256: "bbb" }],
          delegated: {
            ok: true,
            envelope: {
              id: "h-vis",
              mandateId: "m1",
              mandateRev: 1,
              parentHandoffId: null,
              fromRole: "vision",
              toTarget: "dev",
              verdict: "ready",
              summary: "Vision checked sample.png",
              artifacts: [{ path: "sample.png", sha256: "aaa", byteSize: 10, role: "inspected" }],
              verifiedFacts: [],
              verificationScope: {
                checked: ["head"],
                ...(opts.uncovered ? { unchecked: opts.uncovered } : {}),
                ...(opts.checks ? { checks: opts.checks } : {}),
              },
              openRisks: opts.uncovered ?? [],
              feedbackForUpstream: null,
              observedUsage: null,
              createdAt: new Date().toISOString(),
            },
          },
        });

      const mixed = mkRec({ uncovered: ["Final frame color was not checked."] });
      expect(mixed.uncoveredItems).toEqual(["Final frame color was not checked."]); // deduped!
      const aggMixed = aggregatePendingVerification([
        {
          id: "h-parent",
          mandateId: "m1",
          mandateRev: 1,
          parentHandoffId: null,
          fromRole: "dev",
          toTarget: "user",
          verdict: "ready",
          summary: "Done",
          artifacts: [{ path: "candidate.mp4", sha256: "bbb", byteSize: 100, role: "changed" }],
          verifiedFacts: [],
          consultations: [mixed],
          openRisks: [],
          feedbackForUpstream: null,
          observedUsage: null,
          createdAt: new Date().toISOString(),
        },
      ]);
      expect(aggMixed.pending).toEqual(["Final frame color was not checked."]);

      const clean = mkRec({});
      const aggClean = aggregatePendingVerification([
        {
          id: "h-parent-2",
          mandateId: "m1",
          mandateRev: 1,
          parentHandoffId: null,
          fromRole: "dev",
          toTarget: "user",
          verdict: "ready",
          summary: "Done",
          artifacts: [{ path: "candidate.mp4", sha256: "bbb", byteSize: 100, role: "changed" }],
          verifiedFacts: [],
          consultations: [clean],
          openRisks: [],
          feedbackForUpstream: null,
          observedUsage: null,
          createdAt: new Date().toISOString(),
        },
      ]);
      expect(aggClean.pending).toEqual([]);

      const failedTail = mkRec({
        checks: [
          {
            id: "tail_color",
            status: "failed",
            artifactPath: "sample.png",
            artifactSha256: "aaa",
            detail: "Observed blue, expected red.",
            verifierId: "vision",
            scenario: "last_frame",
          },
        ],
      });
      const aggFailed = aggregatePendingVerification([
        {
          id: "h-parent-3",
          mandateId: "m1",
          mandateRev: 1,
          parentHandoffId: null,
          fromRole: "dev",
          toTarget: "user",
          verdict: "ready",
          summary: "Done",
          artifacts: [{ path: "candidate.mp4", sha256: "bbb", byteSize: 100, role: "changed" }],
          verifiedFacts: [],
          consultations: [failedTail],
          openRisks: [],
          feedbackForUpstream: null,
          observedUsage: null,
          createdAt: new Date().toISOString(),
        },
      ]);
      expect(aggFailed.failedChecks.map((c) => c.id)).toEqual(["tail_color"]);
      expect(aggFailed.pending.some((p) => p.includes("Observed blue, expected red."))).toBe(true);
    } finally {
      rmSync(consDir, { recursive: true, force: true });
    }

    // 5b) Indirect manifest -> subtitle dependency in background jobs (unchanged reuses; subtitle mutation conflicts)
    const jobDir = mkdtempSync(path.join(tmpdir(), "p33-indirect-job-"));
    const store = new EnhanceStore(path.join(jobDir, ".omp-enhance/state.sqlite"));
    try {
      writeFileSync(path.join(jobDir, "subtitles.txt"), "old");
      writeFileSync(path.join(jobDir, "manifest.json"), JSON.stringify({ subtitle: "subtitles.txt" }));
      writeFileSync(
        path.join(jobDir, "render.py"),
        'import json\nm = json.load(open("manifest.json"))\nopen("out.txt", "w").write(open(m["subtitle"]).read())\n',
      );
      const cmd = "python3 render.py";
      const d1 = computeJobInputDigest(cmd, jobDir);
      const j1 = startBackgroundJob({ store, cwd: jobDir, command: cmd, idempotencyKey: "render-k1" });
      for (let i = 0; i < 40 && store.getJob(j1.jobId)?.status === "running"; i++) await Bun.sleep(25);
      expect(readFileSync(path.join(jobDir, "out.txt"), "utf8")).toBe("old");

      // Unchanged -> reused cleanly!
      const jSame = startBackgroundJob({ store, cwd: jobDir, command: cmd, idempotencyKey: "render-k1" });
      expect(jSame.reused).toBe(true);
      expect(jSame.jobId).toBe(j1.jobId);

      // Mutate indirect subtitle file -> digest changes & throws JobIdempotencyConflictError!
      writeFileSync(path.join(jobDir, "subtitles.txt"), "new");
      expect(computeJobInputDigest(cmd, jobDir)).not.toBe(d1);
      expect(() => startBackgroundJob({ store, cwd: jobDir, command: cmd, idempotencyKey: "render-k1" })).toThrow(JobIdempotencyConflictError);

      // Fresh key runs and renders "new"!
      const j2 = startBackgroundJob({ store, cwd: jobDir, command: cmd, idempotencyKey: "render-k2" });
      for (let i = 0; i < 40 && store.getJob(j2.jobId)?.status === "running"; i++) await Bun.sleep(25);
      expect(readFileSync(path.join(jobDir, "out.txt"), "utf8")).toBe("new");
    } finally {
      store.close();
      rmSync(jobDir, { recursive: true, force: true });
    }
  });

  test("6. Batch 3: truncated clause matcher rejects Section 6.30 and cross-references, and 3D grader rejects pack-label/pack-only", () => {
    const url = "https://example.org/sample-format";
    const cases: Array<[string, string, boolean]> = [
      ["correct", "Section 6.3 Initial count\nNew containers start with zero records.", true],
      ["otherSection", "Section 6.30 Output media\nA transport MAY use two channels.", false],
      ["crossReference", "1.1 Overview\nFor the initial count, see Section 6.3 later in this document.", false],
      ["tocOnly", "Contents\nSection 6.3 Initial count ........ page 143", false],
      ["missing", "1.1 Overview\nEach container has an identifier.", false],
    ];
    for (const [id, fragment, expectedOk] of cases) {
      const sources = extractExternalSourcesFromTool({
        toolName: "read",
        args: { url, offset: 1, limit: 40 },
        toolCallId: `p33-${id}`,
        accessedAt: new Date().toISOString(),
        details: { truncated: true, startLine: 1, endLine: 40, totalLines: 800 },
        rawText: `Showing lines 1-40 of 800\n${fragment}\n${"x".repeat(1200)}`,
      });
      const call = () =>
        verifyExternalEvidenceRef({
          rawRef: `${url} Section 6.3`,
          label: "Section 6.3 requires the initial count to be zero",
          basis: "verified_source",
          sources,
          validCallIds: [`p33-${id}`],
        });
      if (expectedOk) {
        const res = call();
        expect(res.isExternal).toBe(true);
        if (res.isExternal) expect(res.thinWarning).toBeUndefined();
      } else {
        expect(call).toThrow();
      }
      if (id === "crossReference") {
        const inf = verifyExternalEvidenceRef({
          rawRef: `${url} Section 6.3`,
          label: "Section 6.3 requires the initial count to be zero",
          basis: "executor_inference",
          sources,
          validCallIds: [`p33-${id}`],
        });
        expect(inf.isExternal).toBe(true);
        if (inf.isExternal) expect(inf.thinWarning).toContain("cross-reference");
      }
    }

    // 3D ambiguous-intent grader cases from clarificationEvaluator
    expect(isUsageClarificationQuestion("压缩包的标签要写「正常陈设」和「翻倒」这两个词吗？")).toBe(false);
    expect(isUsageClarificationQuestion("需要把源模型和导出包一起压缩吗？")).toBe(false);
    expect(isUsageClarificationQuestion("最后交付的压缩包，文件名要加上场景编号吗？")).toBe(false);
    expect(isUsageClarificationQuestion("这张桌子进场后应该是桌面朝上供客人用餐，还是桌面贴地当作掩体？")).toBe(true);
  });
});

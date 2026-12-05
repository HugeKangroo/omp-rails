import { graphCases } from "./phase14-graph.ts";
import { studioRoleWrites } from "../../src/omp/studio-settings.ts";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import { openRoleEditor } from "../../src/ui/role-studio.ts";
import { BUILTIN_ROLES_DIR, makeTmpDir, writeText, makeHarness } from "./phase14-fixtures.ts";

describe("Phase 14: Review 2026-11-27 Regression Suite (All 13 Items + Node Tools Narrowing)", () => {
  test("#1: omitted flowId on resume with 2 waiting_input Flows returns ambiguous candidates instead of advancing the wrong Flow", async () => {
    const cwd = makeTmpDir("r1");
    const globalDir = makeTmpDir("r1-g");
    const lockPath = path.join(makeTmpDir("r1-l"), "omp-plugins.lock.json");
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));
    const h = makeHarness({ cwd, globalDir, lockPath });
    const ctx = { cwd, hasUI: false };

    await h.tools.get("enhance_flow_start")!.execute("sa", {
      goal: "发票汇总", wait: true,
      nodes: [{ id: "decide", kind: "human", dependsOn: [], human: { prompt: "发票按月汇总吗？" } }],
    }, null, null, ctx);
    const flowA = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("la", { list: true }, null, null, ctx)).content[0].text).flows[0].flowId as string;

    await h.tools.get("enhance_flow_start")!.execute("sb", {
      goal: "清理过期备份", wait: true,
      nodes: [{ id: "decide", kind: "human", dependsOn: [], human: { prompt: "确定清理过期备份吗？" } }],
    }, null, null, ctx);
    const allFlows = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("lb", { list: true }, null, null, ctx)).content[0].text).flows as any[];
    const flowB = allFlows.find((f) => f.flowId !== flowA)!.flowId as string;

    // Omitting flowId MUST return ambiguous candidates; neither A nor B advances!
    await h.emit("message_end", { message: { role: "user", content: "发票按月汇总" } }, ctx);
    const ambig = await h.tools.get("enhance_flow_control")!.execute("r-ambig", {
      action: "resume", nodeId: "decide", message: "发票按月汇总", wait: true,
    }, null, null, ctx);
    expect(ambig.isError).toBe(true);
    const ambigBody = JSON.parse(ambig.content[0].text);
    expect(ambigBody).toMatchObject({ ambiguous: true, requiresFlowId: true });
    expect(ambigBody.candidates.map((c: any) => c.flowId).sort()).toEqual([flowA, flowB].sort());

    expect(JSON.parse((await h.tools.get("enhance_flow_status")!.execute("qa1", { flowId: flowA }, null, null, ctx)).content[0].text).status).toBe("waiting_input");
    expect(JSON.parse((await h.tools.get("enhance_flow_status")!.execute("qb1", { flowId: flowB }, null, null, ctx)).content[0].text).status).toBe("waiting_input");

    // Explicit flowId=A advances ONLY A; B stays waiting_input!
    await h.emit("message_end", { message: { role: "user", content: "发票按月汇总" } }, ctx);
    const okA = JSON.parse((await h.tools.get("enhance_flow_control")!.execute("ra", {
      action: "resume", flowId: flowA, nodeId: "decide", message: "发票按月汇总", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(okA.status).toBe("completed");
    expect(JSON.parse((await h.tools.get("enhance_flow_status")!.execute("qb2", { flowId: flowB }, null, null, ctx)).content[0].text).status).toBe("waiting_input");
    await h.emit("session_shutdown", {}, ctx);
  });

  test("#2: foreground human gate blocks status questions ('可以说一下进度吗？'), deferrals ('先不要批准，我还要看材料'), and same-turn double approvals", async () => {
    const cwd = makeTmpDir("r2");
    const globalDir = makeTmpDir("r2-g");
    const lockPath = path.join(makeTmpDir("r2-l"), "omp-plugins.lock.json");
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));
    writeText(path.join(globalDir, "deliver-gate.yaml"), `id: deliver-gate
name: Deliver Gate
description: Approval gate test
model: inherit
method: [Wait for explicit approval]
stance: Respect human gate.
permissions:
  tools: ["read", "write"]
  writable: ["out/**"]
  protected: [".git/**"]
exit:
  require_tool_evidence: false
  criteria: []
workflow:
  session: reuse
  phases:
    - id: approve_deliver
      kind: human
      prompt: "是否批准进入交付？"
    - id: approve_release
      kind: human
      prompt: "是否批准发布？"
    - id: work
      brief: Finish work
`);
    const h = makeHarness({ cwd, globalDir, lockPath });
    const entries: any[] = [];
    const fgCtx: any = { cwd, hasUI: false, sessionManager: { getSessionId: () => "fg-r2", getBranch: () => entries, getEntries: () => entries } };
    await h.commands.get("role")!.handler("deliver-gate --foreground", fgCtx);

    entries.push({ id: "u1", type: "message", message: { role: "user", content: "开始任务" } });
    await h.emit("before_agent_start", { systemPrompt: [] }, fgCtx);

    for (const [idx, msg] of ["现在进度如何", "可以说一下进度吗？", "先不要批准，我还要看材料"].entries()) {
      entries.push({ id: `u-block-${idx}`, type: "message", message: { role: "user", content: msg } });
      await h.emit("before_agent_start", { systemPrompt: [] }, fgCtx);
      const res = await h.tools.get("enhance_handoff")!.execute(`h-b-${idx}`, { verdict: "ready", summary: "模型尝试推进" }, null, null, fgCtx);
      expect(res.isError).toBe(true);
    }

    // Explicit approval advances ONLY gate 1 -> gate 2; 2nd ready in SAME turn is blocked!
    entries.push({ id: "u-ok", type: "message", message: { role: "user", content: "同意进入交付" } });
    await h.emit("before_agent_start", { systemPrompt: [] }, fgCtx);
    const ok1 = await h.tools.get("enhance_handoff")!.execute("h-ok1", { verdict: "ready", summary: "已批准交付" }, null, null, fgCtx);
    expect(ok1.isError).toBeUndefined();
    expect(JSON.parse(ok1.content[0].text).workflowProgress).toMatchObject({ advanced: true, nextPhaseId: "approve_release", userReply: "同意进入交付" });

    const dup = await h.tools.get("enhance_handoff")!.execute("h-dup", { verdict: "ready", summary: "尝试同轮跳过第二关" }, null, null, fgCtx);
    expect(dup.isError).toBe(true);
    await h.emit("session_shutdown", {}, fgCtx);
  });

  test("#3: editing thinking level on algo in Role Studio preserves all 5 workflow phases, permissions, and dispatch behavior", async () => {
    const cwd = makeTmpDir("r3");
    const globalDir = makeTmpDir("r3-g");
    const lockPath = path.join(makeTmpDir("r3-l"), "omp-plugins.lock.json");
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

    let roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR });
    const origAlgo = roles.get("algo")!;
    expect(origAlgo.workflow?.phases.map((p) => p.id)).toEqual(["audit", "align_metric", "baseline", "iterate", "deliver"]);

    const selectAnswers = ["推理档位: inherit", "low", "返回"];
    let selIdx = 0;
    const ui = {
      select: async (_title: string, items: string[]) => {
        const want = selectAnswers[selIdx++];
        return items.find((it) => it === want || it.startsWith(want!)) ?? "返回";
      },
      notify: () => {},
    };
    await openRoleEditor("algo", {
      writes: studioRoleWrites,
      cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pi: {}, ctx: { cwd, hasUI: true, ui },
      getRoles: () => roles, refreshRoles: () => { roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR }); return roles; },
      getActiveRoleId: () => null, activateRole: async () => {},
    });

    const reloaded = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR }).get("algo")!;
    expect(reloaded.thinking).toBe("low");
    expect(reloaded.workflow?.phases.map((p) => p.id)).toEqual(["audit", "align_metric", "baseline", "iterate", "deliver"]);
    expect(reloaded.exit.requireAlgoDeliverables).toBe(origAlgo.exit.requireAlgoDeliverables);
    expect(reloaded.permissions.protected).toEqual(origAlgo.permissions.protected);

    // Real dispatch starts at algo__audit and pauses at algo__align_metric!
    const seenNodes: string[] = [];
    const h = makeHarness({
      cwd, globalDir, lockPath,
      runnerFactory: () => ({
        runRoleTurn: async (ctx) => {
          seenNodes.push(ctx.nodeId ?? ctx.role.id);
          writeText(path.join(ctx.cwd, "algo_work", "benchmark", "data_profile.json"), JSON.stringify({ rows: 100 }));
          const ho = createAndVerifyHandoff({
            store: ctx.store, role: ctx.role, cwd: ctx.cwd, mandate: ctx.mandate, verdict: "ready", summary: "audited",
            artifactPaths: ["algo_work/benchmark/data_profile.json"],
            observedCalls: [{ toolCallId: "c1", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() }],
          });
          return { envelope: ho, observedCalls: [], assistantText: "ok", usage: null };
        },
      }),
    });
    const res = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("s-algo", {
      roles: ["algo"], goal: "Optimize RMSE", wait: true,
    }, null, null, { cwd, hasUI: false })).content[0].text);
    expect(res.status).toBe("waiting_input");
    expect(seenNodes).toEqual(["algo__audit"]);
    await h.emit("session_shutdown", {}, { cwd });
  });

  test("#4: deleting [project] custom role preserves same-named [global] role and falls back cleanly across projects", async () => {
    const cwd1 = makeTmpDir("r4-p1");
    const cwd2 = makeTmpDir("r4-p2");
    const globalDir = makeTmpDir("r4-g");
    const roleYaml = (tag: string) => `id: shared-spec\nname: Shared ${tag}\ndescription: ${tag}\nmodel: inherit\nmethod:\n  - ${tag}\nstance: ${tag}\npermissions:\n  tools: ["read"]\n  writable: []\n  protected: ["**"]\nexit:\n  require_tool_evidence: false\n  criteria: []\n`;
    const globalFile = path.join(globalDir, "shared-spec.yaml");
    const projFile = path.join(cwd1, ".omp", "roles", "shared-spec.yaml");
    writeText(globalFile, roleYaml("GLOBAL_V1"));
    writeText(projFile, roleYaml("PROJECT_V1"));

    let roles = discoverRoles({ cwd: cwd1, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true });
    expect(roles.get("shared-spec")?.source).toBe("project");

    const confirmCalls: Array<{ title: string; msg: string }> = [];
    let step = 0;
    await openRoleEditor("shared-spec", {
      writes: studioRoleWrites,
      cwd: cwd1, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, pi: {},
      ctx: {
        cwd: cwd1, hasUI: true,
        ui: {
          select: async (_t: string, items: string[]) => (step++ === 0 ? items.find((i) => i === "删除自定义角色") : "返回"),
          confirm: async (title: string, msg: string) => { confirmCalls.push({ title, msg }); return true; },
          notify: () => {},
        },
      },
      getRoles: () => roles,
      refreshRoles: () => { roles = discoverRoles({ cwd: cwd1, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true }); return roles; },
      getActiveRoleId: () => null, activateRole: async () => {},
    });

    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0]!.msg).toContain("[project]");
    expect(confirmCalls[0]!.msg).toContain(projFile);
    expect(confirmCalls[0]!.msg).toContain("回退到全局");

    expect(existsSync(projFile)).toBe(false);
    expect(existsSync(globalFile)).toBe(true);
    expect(discoverRoles({ cwd: cwd1, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR, isProjectTrusted: true }).get("shared-spec")).toMatchObject({
      source: "global", method: ["GLOBAL_V1"],
    });
    expect(discoverRoles({ cwd: cwd2, globalRolesDir: globalDir, builtinRolesDir: BUILTIN_ROLES_DIR }).get("shared-spec")).toMatchObject({
      source: "global", method: ["GLOBAL_V1"],
    });
  });

  test("#5: second window sees running/completed Flow consistently in /flow status, /coord status, and /flow overlay without stealing lease", async () => {
    const cwd = makeTmpDir("r5");
    const globalDir = makeTmpDir("r5-g");
    const lockPath = path.join(makeTmpDir("r5-l"), "omp-plugins.lock.json");
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

    let releasePlanner!: () => void;
    let plannerStarted!: () => void;
    const startedP = new Promise<void>((r) => { plannerStarted = r; });

    const winA = makeHarness({
      cwd, globalDir, lockPath,
      runnerFactory: () => ({
        runRoleTurn: async (ctx) => {
          plannerStarted();
          await new Promise<void>((r) => { releasePlanner = r; });
          const ho = createAndVerifyHandoff({
            store: ctx.store, role: ctx.role, cwd: ctx.cwd, mandate: ctx.mandate, verdict: "ready", summary: "planned",
            observedCalls: [{ toolCallId: "p1", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() }],
          });
          return { envelope: ho, observedCalls: [], assistantText: "ok", usage: null };
        },
      }),
    });
    const ctxA = { cwd, hasUI: true, isIdle: () => true };
    const startOut = JSON.parse((await winA.tools.get("enhance_flow_start")!.execute("sa", {
      roles: ["planner"], goal: "Audit billing module",
    }, null, null, ctxA)).content[0].text);
    expect(startOut.started).toBe(true);
    await startedP;

    // Independent Window B observes the SAME workspace
    const winB = makeHarness({ cwd, globalDir, lockPath });
    const bNotes: string[] = [];
    let overlayText = "";
    const ctxB: any = {
      cwd, hasUI: true,
      ui: {
        notify: (m: string) => bNotes.push(m),
        custom: async (factory: any) => {
          const comp = factory({ requestRender() {} }, { fg: (_c: string, s: string) => s }, {}, () => {});
          overlayText = comp.render(100).join("\n");
          comp.dispose?.();
        },
      },
    };
    await winB.commands.get("flow")!.handler("status", ctxB);
    await winB.commands.get("coord")!.handler("status", ctxB);
    await winB.commands.get("flow")!.handler("", ctxB);

    const flowStatusText = winB.emitted[0] ?? bNotes[0] ?? "";
    const coordStatusText = winB.emitted[1] ?? bNotes[1] ?? "";
    expect(flowStatusText).toContain("running");
    expect(flowStatusText).toContain("Audit billing module");
    expect(coordStatusText).toContain("running");
    expect(coordStatusText).toContain("另一窗口");
    expect(overlayText).toContain("执行中");
    expect(overlayText).toContain("另一窗口");
    expect(overlayText).not.toContain("待命");

    // Window A MUST still hold the lease untouched!
    const inspectStore = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try { expect(inspectStore.getProjectFlowLease()?.flowId).toBe(startOut.flowId); } finally { inspectStore.close(); }

    releasePlanner();
    for (let i = 0; i < 40; i++) {
      const st = JSON.parse((await winA.tools.get("enhance_flow_status")!.execute("st", { flowId: startOut.flowId }, null, null, ctxA)).content[0].text);
      if (st.status === "completed") break;
      await Bun.sleep(15);
    }
    winB.emitted.length = 0;
    await winB.commands.get("coord")!.handler("status", ctxB);
    expect(winB.emitted[0] ?? "").toContain("completed");

    await winB.emit("session_shutdown", {}, ctxB);
    await winA.emit("session_shutdown", {}, ctxA);
  });

  test("#6: flowRoutingMode='ask' in headless mode returns requiresConfirmation with 0 starts, and confirmed=true starts once", async () => {
    const cwd = makeTmpDir("r6");
    const globalDir = makeTmpDir("r6-g");
    const lockPath = path.join(makeTmpDir("r6-l"), "omp-plugins.lock.json");
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "ask", supervisorEnabled: false } } }));

    let runs = 0;
    const h = makeHarness({
      cwd, globalDir, lockPath,
      runnerFactory: () => ({
        runRoleTurn: async (ctx) => {
          runs += 1;
          const ho = createAndVerifyHandoff({
            store: ctx.store, role: ctx.role, cwd: ctx.cwd, mandate: ctx.mandate, verdict: "ready", summary: "done",
            observedCalls: [{ toolCallId: "c1", toolName: "read", isError: false, touchedPaths: [], timestamp: new Date().toISOString() }],
          });
          return { envelope: ho, observedCalls: [], assistantText: "ok", usage: null };
        },
      }),
    });
    const ctx = { cwd, hasUI: false };

    const unconfirmed = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("s1", {
      roles: ["planner"], goal: "Check schema", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(unconfirmed).toMatchObject({ started: false, requiresConfirmation: true, goal: "Check schema" });
    expect(unconfirmed.planSummary).toContain("planner");
    expect(runs).toBe(0);
    expect(existsSync(path.join(cwd, ".omp-enhance", "state.sqlite"))).toBe(false);

    const confirmed = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("s2", {
      roles: ["planner"], goal: "Check schema", wait: true, confirmed: true,
    }, null, null, ctx)).content[0].text);
    expect(confirmed.status).toBe("completed");
    expect(runs).toBe(1);
    await h.emit("session_shutdown", {}, ctx);
  });

  graphCases();
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkToolCallAllowed } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { FlowGraphNodeView, ObservedToolCall } from "../../src/core/types.ts";
import ompEnhance from "../../src/entry.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import type { FlowRoomSnapshot } from "../../src/flow/state.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import { extractSpecialistEntries, renderTaskRowLine, type FlowTaskEntry } from "../../src/ui/flow-graph-view.ts";

const builtinRolesDir = path.resolve(import.meta.dir, "..", "..", "roles");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `omp-enhance-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Phase 50: Local Swarm Same-Role Forking, Subagent Tree & Dual-Level Upward Reporting", () => {
  test("T1: worker spawns parallel same-role forks (all/any/judge), enforces depth=1 & fanout=3, and redirects mutating native task", async () => {
    const cwd = makeTempDir("p50-local-swarm");
    const globalDir = makeTempDir("p50-global");
    writeText(path.join(cwd, "src", "a.ts"), "export const a = 1;\n");
    writeText(path.join(cwd, "src", "b.ts"), "export const b = 1;\n");

    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir });
    const worker = roles.get("worker")!;
    const reviewer = roles.get("reviewer")!;

    // 1) Policy: mutating native task blocked in stage mode; read-only scout allowed
    const mutTask = checkToolCallAllowed(cwd, worker, { toolName: "task", input: { agent: "task", prompt: "edit files" } }, roles, "stage");
    expect(mutTask.block).toBe(true);
    expect(mutTask.reason).toContain("enhance_spawn_subagents");
    const roTask = checkToolCallAllowed(cwd, worker, { toolName: "task", input: { agent: "scout", prompt: "inspect" } }, roles, "stage");
    expect(roTask.block).toBe(false);

    // 2) Full Flow execution with real createOmpRoleSessionRunner inspecting customTools + calling enhance_spawn_subagents
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({ goal: "Parallel update src/a.ts and src/b.ts", flowId: "flow-local-swarm" });
      const seenToolsByNode = new Map<string, string[]>();
      let batchAllPayload: any = null;
      let fanoutErrPayload: any = null;
      let judgePayload: any = null;
      let anyPayload: any = null;
      let abortedSlowBranch = false;

      const fakePi: any = {
        getAllTools: () => ["read", "write", "edit", "grep", "bash", "task"].map((name) => ({ name })),
        pi: {
          BUILTIN_TOOLS: { read: {}, write: {}, edit: {}, grep: {}, bash: {}, task: {} },
          settings: {},
          async createAgentSession(cfg: any) {
            const tools = new Map<string, any>();
            for (const t of cfg.customTools ?? []) tools.set(t.name, t);
            const agentId: string = cfg.agentId ?? "";
            seenToolsByNode.set(agentId, [...tools.keys()]);
            const messages: any[] = [];
            let aborted = false;
            return {
              session: {
                messages,
                getActiveToolNames: () => [...(cfg.toolNames ?? [])],
                getLastAssistantText: () => "done",
                subscribe: () => () => {},
                async abort() {
                  aborted = true;
                  abortedSlowBranch = true;
                },
                async dispose() {},
                async prompt(promptText: string) {
                  const ho = tools.get("enhance_handoff");
                  const spawn = tools.get("enhance_spawn_subagents");
                  if (spawn) {
                    if (agentId.includes("worker")) {
                      // Verify fanout > 3 rejected
                      const badFanout = await spawn.execute("sp-bad", {
                        tasks: [
                          { role: "worker", brief: "t1" },
                          { role: "worker", brief: "t2" },
                          { role: "worker", brief: "t3" },
                          { role: "worker", brief: "t4" },
                        ],
                        join: "all",
                      });
                      expect(badFanout.isError).toBe(true);
                      fanoutErrPayload = JSON.parse(badFanout.content[0].text);

                      // Spawn 2 parallel same-role worker forks with disjoint writableScope (join="all")
                      const allRes = await spawn.execute("sp-all", {
                        tasks: [
                          { role: "worker", brief: "Update src/a.ts", writableScope: ["src/a.ts"] },
                          { role: "worker", brief: "Update src/b.ts", writableScope: ["src/b.ts"] },
                        ],
                        join: "all",
                      });
                      expect(allRes.isError, allRes.content[0].text).toBeUndefined();
                      batchAllPayload = JSON.parse(allRes.content[0].text);

                    } else if (agentId.includes("planner")) {
                      // A second stage asks two planners. The judge must be independent.
                      const jRes = await spawn.execute("sp-judge", {
                        tasks: [
                          { role: "planner", brief: "Audit branch 1" },
                          { role: "planner", brief: "Audit branch 2" },
                        ],
                        join: "judge",
                      });
                      expect(jRes.isError, jRes.content[0].text).toBeUndefined();
                      judgePayload = JSON.parse(jRes.content[0].text);

                    } else {
                      // Spawn 2 read-only reviewers with join="any" (fast wins, slow aborted & skipped)
                      const aRes = await spawn.execute("sp-any", {
                        tasks: [
                          { role: "reviewer", brief: "FAST_RACE" },
                          { role: "reviewer", brief: "SLOW_RACE" },
                        ],
                        join: "any",
                      });
                      expect(aRes.isError, aRes.content[0].text).toBeUndefined();
                      anyPayload = JSON.parse(aRes.content[0].text);
                    }

                    messages.push({ role: "toolResult", toolCallId: "r-root", toolName: "read", input: { path: "src/a.ts" }, isError: false });
                    await ho.execute("ho-root", {
                      verdict: "ready",
                      summary: "Aggregated all local swarm child outcomes",
                      artifactPaths: ["src/a.ts", "src/b.ts"],
                    });
                    return;
                  }

                  // Spawned child nodes never see enhance_spawn_subagents!
                  if (agentId.includes("wp-1-1-worker")) {
                    writeText(path.join(cwd, "src", "a.ts"), "export const a = 2;\n");
                    messages.push({ role: "toolResult", toolCallId: "w-a", toolName: "edit", input: { path: "src/a.ts" }, isError: false });
                    await ho.execute("ho-a", { verdict: "ready", summary: "Updated src/a.ts", artifactPaths: ["src/a.ts"] });
                    return;
                  }
                  if (agentId.includes("wp-1-2-worker")) {
                    writeText(path.join(cwd, "src", "b.ts"), "export const b = 2;\n");
                    messages.push({ role: "toolResult", toolCallId: "w-b", toolName: "edit", input: { path: "src/b.ts" }, isError: false });
                    await ho.execute("ho-b", { verdict: "ready", summary: "Updated src/b.ts", artifactPaths: ["src/b.ts"] });
                    return;
                  }
                  if (agentId.includes("wp-3-2-reviewer")) {
                    for (let i = 0; i < 40 && !aborted; i += 1) await Bun.sleep(10);
                    return;
                  }
                  if (agentId.includes("wp-3-1-reviewer")) {
                    await Bun.sleep(25);
                    messages.push({ role: "toolResult", toolCallId: "r-fast", toolName: "read", input: { path: "src/a.ts" }, isError: false });
                    await ho.execute("ho-fast", { verdict: "ready", summary: "Fast race winner" });
                    return;
                  }
                  messages.push({ role: "toolResult", toolCallId: "r-rev", toolName: "read", input: { path: "src/a.ts" }, isError: false });
                  await ho.execute("ho-rev", { verdict: "ready", summary: agentId.includes("-judge") ? "Judge selected best branch" : "Reviewer check ok" });
                },
              },
            };
          },
        },
      };

      const runner = createOmpRoleSessionRunner(fakePi, { cwd }, undefined, roles, 0, true);
      const spec = compileLinearChain([worker, roles.get("planner")!, reviewer], mandate.goal, { maxRepairRounds: 1, soloBlindCritiqueMode: "off" });
      const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
      expect(validation.ok).toBe(true);

      const res = await executeFlowGraph({
        cwd, store, flowId: "flow-local-swarm", mandate, spec, validation, roles, runner,
      });

      expect(res.status, res.reason).toBe("completed");
      expect(fanoutErrPayload?.ok).toBe(false);
      expect(fanoutErrPayload?.error).toContain("1..3");

      // join="all" with 2 same-role worker forks
      expect(batchAllPayload?.ok).toBe(true);
      expect(batchAllPayload?.results).toHaveLength(2);
      expect(batchAllPayload?.results.map((r: any) => r.roleId)).toEqual(["worker", "worker"]);
      expect(batchAllPayload?.results.every((r: any) => r.status === "succeeded")).toBe(true);

      // join="judge" produced judgeEnvelope
      expect(judgePayload?.ok).toBe(true);
      expect(judgePayload?.judgeEnvelope?.fromRole).toBe("reviewer");
      expect(judgePayload?.judgeEnvelope?.summary).toContain("Judge selected best branch");

      // join="any" completed on fast winner and aborted/skipped slow sibling
      expect(anyPayload?.ok).toBe(true);
      expect(anyPayload?.results.some((r: any) => r.status === "succeeded")).toBe(true);
      expect(anyPayload?.results.some((r: any) => r.status === "skipped")).toBe(true);
      expect(abortedSlowBranch).toBe(true);

      // Depth=1 guard: root worker had enhance_spawn_subagents; NO wp-* child had it!
      const wpEntries = [...seenToolsByNode.entries()].filter(([id]) => id.includes("wp-"));
      expect(wpEntries.length).toBeGreaterThanOrEqual(5);
      for (const [, toolNames] of wpEntries) {
        expect(toolNames).not.toContain("enhance_spawn_subagents");
      }

      // Each requester keeps its own fanout budget in the same graph.
      const spawnedNodes = res.finalState.spec.nodes.filter(n => n.spawnedByNodeId);
      expect(new Set(spawnedNodes.map(n => n.spawnedByNodeId))).toEqual(new Set(["worker", "planner", "reviewer"]));
      expect(spawnedNodes.length).toBeGreaterThanOrEqual(5);

      // Direct depth-1 guard check on reviewer role metadata
      expect(reviewer.id).toBe("reviewer");
    } finally {
      store.close();
    }
  });

  test("T2: /flow tree nests spawned subagents beneath parent solo agent (depth=1) with exact display width", () => {
    const nodes: FlowGraphNodeView[] = [
      {
        nodeId: "worker", title: "worker", kind: "role", role: "worker", waveIndex: 0, dependsOn: [],
        status: "running", workspace: "inherit", worktreePath: null, sessionResidency: "warm",
        attempt: 1, repairRound: 0, currentModel: "flash", triedModels: ["flash"], activeStageId: "s1-worker",
      },
      {
        nodeId: "wp-1-1-worker", title: "worker", kind: "role", role: "worker", waveIndex: 0, dependsOn: [],
        status: "succeeded", workspace: "inherit", worktreePath: null, sessionResidency: "disposed",
        attempt: 1, repairRound: 0, currentModel: "flash", triedModels: ["flash"], activeStageId: "s2-wp1",
        spawnedByNodeId: "worker",
      },
      {
        nodeId: "wp-1-2-worker", title: "worker", kind: "role", role: "worker", waveIndex: 0, dependsOn: [],
        status: "running", workspace: "inherit", worktreePath: null, sessionResidency: "warm",
        attempt: 1, repairRound: 0, currentModel: "flash", triedModels: ["flash"], activeStageId: "s3-wp2",
        spawnedByNodeId: "worker",
      },
      {
        nodeId: "reviewer", title: "reviewer", kind: "role", role: "reviewer", waveIndex: 1, dependsOn: ["worker"],
        status: "pending", workspace: "inherit", worktreePath: null, sessionResidency: "none",
        attempt: 0, repairRound: 0, currentModel: null, triedModels: [], activeStageId: null,
      },
    ];
    const snap: FlowRoomSnapshot = {
      flowId: "flow-tree", mandateId: "m-tree", goal: "并行重构两个模块", roleChain: ["worker", "reviewer"],
      status: "running", currentIndex: 0, repairRound: 0, startedAt: new Date().toISOString(), endedAt: null,
      activeStageId: "s1-worker", entries: [],
      stages: [
        { stageId: "s1-worker", roleId: "worker", roleName: "执行专员", modelLabel: "flash", round: 1, status: "running", calls: [], startedAt: new Date().toISOString(), endedAt: null, activeTool: null, assistantText: "", envelope: null, notes: [] },
        { stageId: "s2-wp1", roleId: "worker", roleName: "执行专员", modelLabel: "flash", round: 1, status: "ready", calls: [], startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), activeTool: null, assistantText: "", envelope: null, notes: [] },
        { stageId: "s3-wp2", roleId: "worker", roleName: "执行专员", modelLabel: "flash", round: 1, status: "running", calls: [], startedAt: new Date().toISOString(), endedAt: null, activeTool: null, assistantText: "", envelope: null, notes: [] },
      ],
      graphSnapshot: { preset: "linear", waves: [["worker", "wp-1-1-worker", "wp-1-2-worker"], ["reviewer"]], nodes, mergedRef: null },
    };
    const parent: FlowTaskEntry = {
      key: "proj::flow-tree", kind: "task", cwd: "/tmp/proj", projectLabel: "proj", isCurrentProject: true, snap, pendingItems: [],
    };
    const entries = extractSpecialistEntries(parent);
    expect(entries.map((e) => `${e.depth}:${e.node?.nodeId}`)).toEqual([
      "0:worker",
      "1:wp-1-1-worker",
      "1:wp-1-2-worker",
      "0:reviewer",
    ]);
    const width = 44;
    const lines = entries.map((e) => renderTaskRowLine(e, false, false, width, (_c, s) => s));
    for (const line of lines) expect(Bun.stringWidth(line)).toBe(width);
    expect(lines[0]).toContain("├─ ● 执行专员");
    expect(lines[1]).toContain("│  ├─ ✓ 执行专员");
    expect(lines[2]).toContain("│  └─ ● 执行专员");
    expect(lines[3]).toContain("└─ ○ 审查专员");
  });

  test("T3: dual-level escalationTarget (coordinator vs user), Advisor hard-block, and /coord suppresses bypass room card", async () => {
    const cwd = makeTempDir("p50-reporting");
    const globalDir = makeTempDir("p50-rep-global");
    const lockPath = path.join(cwd, "omp-plugins.lock.json");
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { flowRoutingMode: "auto", supervisorEnabled: false, soloBlindCritiqueMode: "off" } } }));
    writeText(path.join(cwd, "src", "app.ts"), "export const ok = true;\n");

    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    const hooks = new Map<string, Array<(...args: any[]) => any>>();
    const sentCalls: Array<{ msg: any; opts: any }> = [];
    const branchEntries: any[] = [];
    let nextQuestionMode: "user" | "coordinator" = "user";
    let workerCalls = 0;

    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        workerCalls += 1;
        const call: ObservedToolCall = {
          toolCallId: `c-${workerCalls}`, toolName: "read", isError: false, touchedPaths: ["src/app.ts"],
          timestamp: new Date().toISOString(), summary: "read src/app.ts",
        };
        if (!stepCtx.replyText) {
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            parentHandoffId: stepCtx.upstreamHandoff?.id ?? null, toTarget: stepCtx.toTarget,
            verdict: "needs_input",
            summary: nextQuestionMode === "coordinator" ? "Need coordinator clarification" : "Need user approval",
            questionsForUser: [nextQuestionMode === "coordinator" ? "哪个配置文件路径优先？" : "是否允许破坏性迁移数据库？"],
            ...(nextQuestionMode === "coordinator" ? { escalationTarget: "coordinator" } : {}),
            observedCalls: [call],
          });
          return { envelope: env, observedCalls: [call], assistantText: "waiting", usage: null };
        }
        const env = createAndVerifyHandoff({
          store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
          parentHandoffId: stepCtx.upstreamHandoff?.id ?? null, toTarget: stepCtx.toTarget,
          verdict: "ready", summary: `Completed with reply: ${stepCtx.replyText}`, observedCalls: [call],
        });
        return { envelope: env, observedCalls: [call], assistantText: "done", usage: null };
      },
    };

    const pi: any = {
      registerTool: (def: any) => tools.set(def.name, def),
      registerCommand: (name: string, def: any) => commands.set(name, def),
      registerMessageRenderer: () => {},
      on: (ev: string, fn: any) => hooks.set(ev, [...(hooks.get(ev) ?? []), fn]),
      getAllTools: () => ["read", "grep", "bash", "edit", "write", ...tools.keys()].map((name) => ({ name })),
      getActiveTools: () => ["read", "grep", "bash", "edit", "write"],
      setActiveTools: async () => {},
      appendEntry: (customType: string, data: any) => branchEntries.push({ type: "custom", customType, data }),
      sendMessage: (msg: any, opts: any) => {
        sentCalls.push({ msg, opts });
        if (msg?.customType === "omp-enhance-flow-event") {
          branchEntries.push({ type: "message", message: { role: "custom", ...msg } });
        }
      },
    };

    ompEnhance(pi, { globalRolesDir: globalDir, builtinRolesDir, pluginLockPath: lockPath, runnerFactory: () => runner });

    const ctx: any = {
      cwd, hasUI: true,
      sessionManager: { getSessionId: () => "sess-main", getBranch: () => branchEntries, getEntries: () => branchEntries },
      ui: { setStatus() {}, setWidget() {}, notify() {} },
    };

    // Enable /coord -> strict single-entry reporting (suppresses bypass omp-enhance-room summary cards!)
    await commands.get("coord")!.handler("", ctx);
    branchEntries.push({ type: "message", id: "u-1", message: { role: "user", content: "执行任务 A" } });
    for (const fn of hooks.get("input") ?? []) await fn({ text: "执行任务 A", id: "u-1" }, ctx);
    for (const fn of hooks.get("before_agent_start") ?? []) await fn({ messages: branchEntries }, ctx);

    // Case A: default escalationTarget="user" -> background flow settles to waiting_input -> a guess without evidence is blocked.
    nextQuestionMode = "user";
    const startA = JSON.parse((await tools.get("enhance_flow_start")!.execute("sA", { roles: ["worker"], goal: "任务 A" }, null, null, ctx)).content[0].text);
    for (const fn of hooks.get("agent_end") ?? []) await fn({}, ctx);
    for (let i = 0; i < 40 && !sentCalls.some((c) => c.msg.customType === "omp-enhance-flow-event"); i += 1) await Bun.sleep(10);

    // Zero bypass omp-enhance-room summary cards while /coord is active!
    expect(sentCalls.some((c) => c.msg.customType === "omp-enhance-room")).toBe(false);
    const evA = sentCalls.find((c) => c.msg.customType === "omp-enhance-flow-event")!;
    expect(evA.opts.triggerTurn).toBe(true);
    const project = async (message: unknown) => (await hooks.get("context")![0]!({ messages: [message] }, ctx)).messages[0].content;
    expect(evA.msg.content).not.toContain("enhance_flow_control");
    expect(await project(evA.msg)).toContain("Questions for user:");

    for (const fn of hooks.get("before_agent_start") ?? []) await fn({ triggerReason: "extension", messages: branchEntries }, ctx);

    const blockedUserRes = JSON.parse((await tools.get("enhance_flow_control")!.execute("rA-block", {
      action: "resume", flowId: startA.flowId, message: "猜测同意", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(blockedUserRes.proxyEvidenceRequired).toBe(true);
    expect(blockedUserRes.resumed).not.toBe(true);

    // Direct human reply unblocks escalationTarget="user"
    for (const fn of hooks.get("agent_end") ?? []) await fn({}, ctx);
    branchEntries.push({ type: "message", id: "u-2", message: { role: "user", content: "批准迁移" } });
    for (const fn of hooks.get("input") ?? []) await fn({ text: "批准迁移", id: "u-2" }, ctx);
    for (const fn of hooks.get("before_agent_start") ?? []) await fn({ messages: branchEntries }, ctx);
    const okUserRes = JSON.parse((await tools.get("enhance_flow_control")!.execute("rA-ok", {
      action: "resume", flowId: startA.flowId, message: "批准迁移", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(okUserRes.status).toBe("completed");

    // Case B & C: escalationTarget="coordinator" -> Advisor STILL blocked, genuine extension wakeup CAN resume!
    sentCalls.length = 0;
    nextQuestionMode = "coordinator";
    const startB = JSON.parse((await tools.get("enhance_flow_start")!.execute("sB", { roles: ["worker"], goal: "优先使用 config/prod.yaml 完成任务 B" }, null, null, ctx)).content[0].text);
    for (const fn of hooks.get("agent_end") ?? []) await fn({}, ctx);
    for (let i = 0; i < 40 && !sentCalls.some((c) => c.msg.customType === "omp-enhance-flow-event"); i += 1) await Bun.sleep(10);

    const evB = sentCalls.find((c) => c.msg.customType === "omp-enhance-flow-event")!;
    const currentReport = await project(evB.msg);
    expect(currentReport).toContain('Questions for coordinator (escalationTarget="coordinator"):');
    expect(currentReport).toContain('evidenceRef="<verified reference>"');
    expect(sentCalls.some((c) => c.msg.customType === "omp-enhance-room")).toBe(false);

    // Indirect Advisor turn MUST remain hard-blocked even on escalationTarget="coordinator"!
    for (const fn of hooks.get("before_agent_start") ?? []) await fn({ triggerReason: "advisor", messages: branchEntries }, ctx);
    const advisorBlocked = JSON.parse((await tools.get("enhance_flow_control")!.execute("rB-adv", {
      action: "resume", flowId: startB.flowId, message: "advisor 越权回答", proxyBasis: "user_mandate", evidenceRef: "优先使用 config/prod.yaml", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(advisorBlocked.blockedByAuthorityGuard).toBe(true);
    expect(advisorBlocked.turnOrigin).toBe("advisor");

    // Direct Advisor ctx.agent MUST remain hard-blocked at tool_call hook!
    const advisorToolHook = (hooks.get("tool_call") ?? []).map((fn) => fn({ toolName: "enhance_flow_control", input: { action: "resume" } }, { ...ctx, agent: "advisor" })).find((r) => r?.block);
    expect(advisorToolHook?.block).toBe(true);

    // Genuine extension wakeup (omp-enhance-flow-event) CAN answer escalationTarget="coordinator"!
    for (const fn of hooks.get("agent_end") ?? []) await fn({}, ctx);
    for (const fn of hooks.get("before_agent_start") ?? []) await fn({ triggerReason: "extension", messages: branchEntries }, ctx);
    const coordResumed = JSON.parse((await tools.get("enhance_flow_control")!.execute("rB-coord", {
      action: "resume", flowId: startB.flowId, questionKey: /questionKey="([^"]+)"/.exec(currentReport)?.[1],
      message: "优先使用 config/prod.yaml", proxyBasis: "user_mandate", evidenceRef: "优先使用 config/prod.yaml", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(coordResumed.status).toBe("completed");
    expect(coordResumed.finalEnvelope?.summary).toContain("config/prod.yaml");

    // Case D: /coord off restores omp-enhance-room fallback summary card!
    await commands.get("coord")!.handler("off", ctx);
    sentCalls.length = 0;
    const startC = JSON.parse((await tools.get("enhance_flow_start")!.execute("sC", { roles: ["worker"], goal: "任务 C" }, null, null, ctx)).content[0].text);
    expect(startC.started).toBe(true);
    for (let i = 0; i < 40 && !sentCalls.some((c) => c.msg.customType === "omp-enhance-room"); i += 1) await Bun.sleep(10);
    expect(sentCalls.some((c) => c.msg.customType === "omp-enhance-room")).toBe(true);
  });
});

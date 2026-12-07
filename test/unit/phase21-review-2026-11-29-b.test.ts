import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotWorkspace } from "../../src/core/fs.ts";
import { resolveNodeEffectiveRole } from "../../src/core/scope.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { EvidenceContractSpec, ExpectedCoverageSpec, ObservedToolCall, VerificationScope } from "../../src/core/types.ts";
import createEnhanceExtension from "../../src/entry.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner, RoleStepContext, RoleTurnOutcome } from "../../src/flow/orchestrator.ts";
import { snapshotFromCheckpoint } from "../../src/flow/state.ts";
import { buildAndValidateStartGraph } from "../../src/omp/graph-dispatch.ts";
import { cloneRoleSpec, discoverRoles, parseRoleYaml, serializeRoleYaml } from "../../src/roles/loader.ts";
import { renderRoomCardLines } from "../../src/ui/flow-room.ts";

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

const sha256Of = (text: string): string => createHash("sha256").update(text).digest("hex");

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeHarness(options: {
  cwd: string;
  globalDir: string;
  lockPath: string;
  runner?: RoleSessionRunner;
}) {
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const messages: Array<{ content: string; customType?: string; details?: any; opts?: any }> = [];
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
    getAllTools: () => [
      { name: "read" }, { name: "write" }, { name: "edit" }, { name: "grep" }, { name: "glob" }, { name: "find" }, { name: "bash" },
    ],
    getActiveTools: () => ["read", "write", "edit", "grep", "glob", "find", "bash"],
    setActiveTools: async () => {},
    registerCommand: (name: string, def: any) => commands.set(name, def),
    registerTool: (def: any) => tools.set(def.name, def),
    registerMessageRenderer: () => {},
    on: (ev: string, fn: (...args: any[]) => any) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
    appendEntry: () => {},
    sendMessage: (msg: any, opts?: any) => messages.push({ ...msg, opts }),
  };

  writeText(
    options.lockPath,
    JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }),
  );
  createEnhanceExtension(pi, {
    globalRolesDir: options.globalDir,
    pluginLockPath: options.lockPath,
    ...(options.runner ? { runnerFactory: () => options.runner! } : {}),
  });
  return { commands, tools, handlers, messages };
}

function makeHandoff(
  stepCtx: RoleStepContext,
  summary: string,
  opts?: {
    artifactPaths?: string[];
    observedCalls?: ObservedToolCall[];
    verificationScope?: VerificationScope;
  },
): RoleTurnOutcome {
  const calls: ObservedToolCall[] = opts?.observedCalls ?? [
    { toolCallId: `tc-${stepCtx.stageId}`, toolName: "read", isError: false, touchedPaths: opts?.artifactPaths ?? [], timestamp: new Date().toISOString() },
  ];
  const env = createAndVerifyHandoff({
    store: stepCtx.store,
    role: stepCtx.role,
    cwd: stepCtx.cwd,
    mandate: stepCtx.mandate,
    stageId: stepCtx.stageId,
    toTarget: stepCtx.toTarget,
    verdict: "ready",
    summary,
    artifactPaths: opts?.artifactPaths,
    baselineSnapshot: stepCtx.beforeSnapshot,
    observedCalls: calls,
    verificationScope: opts?.verificationScope,
  });
  return { envelope: env, observedCalls: calls, assistantText: summary, usage: null };
}

describe("Phase 21 (review-2026-11-29 follow-up): Cross-Session v1→v2 Reopen, Mid-Flight Scope Sync, Unbounded Follow-Ups & Workflow Contracts", () => {
  test("1. Cross-session v1→v2 drift: read-only follow-up preserves v2 unit_scale pass AND reopens stale v1 engine_import consistently across tool, /flow status, and UI", async () => {
    const cwd = makeTmpDir("p21-v1v2");
    const globalDir = makeTmpDir("p21-v1v2-g");
    const lockPath = path.join(makeTmpDir("p21-v1v2-l"), "lock.json");
    const v1Content = '{"mesh":"table","version":1,"scale":1.0}\n';
    const v2Content = '{"mesh":"table","version":2,"scale":1.0,"broken_import":true}\n';
    const v1Sha = sha256Of(v1Content);
    const v2Sha = sha256Of(v2Content);

    // Session 1 (Flow A): produces v1 with engine_import=passed (v1) and unit_scale=pending (v1)
    const runner1: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        writeText(path.join(stepCtx.cwd, "assets/table.json"), v1Content);
        const call: ObservedToolCall = {
          toolCallId: "tc-v1-import", toolName: "bash", isError: false,
          touchedPaths: ["assets/table.json"], timestamp: new Date().toISOString(),
        };
        return makeHandoff(stepCtx, "Built v1; engine_import passed on v1, unit_scale pending", {
          artifactPaths: ["assets/table.json"],
          observedCalls: [call],
          verificationScope: {
            checked: ["engine_import"],
            unchecked: ["unit_scale"],
            checks: [
              { id: "engine_import", label: "Target engine import", status: "passed", artifactPath: "assets/table.json", evidenceRef: "tc-v1-import" },
              { id: "unit_scale", label: "Real-world unit scale", status: "pending", artifactPath: "assets/table.json" },
            ],
          },
        });
      },
    };

    const h1 = makeHarness({ cwd, globalDir, lockPath, runner: runner1 });
    const ctx = { cwd, hasUI: false };
    const flowAOut = JSON.parse((await h1.tools.get("enhance_flow_start")!.execute("sA", {
      roles: ["dev"], goal: "Build table v1", wait: true,
    }, null, null, ctx)).content[0].text);
    expect(flowAOut.deliveryState).toBe("pending_verification");
    const flowAId = JSON.parse((await h1.tools.get("enhance_flow_status")!.execute("stA", {}, null, null, ctx)).content[0].text).flowId as string;

    // Between sessions: main artifact is updated on disk from v1 -> v2!
    writeText(path.join(cwd, "assets/table.json"), v2Content);

    // Session 2 (fresh harness simulating restart): read-only reviewer verifies ONLY unit_scale on v2!
    let seenMandateAcceptance: string[] = [];
    const runner2: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        seenMandateAcceptance = [...stepCtx.mandate.acceptance];
        const call: ObservedToolCall = {
          toolCallId: "tc-v2-scale", toolName: "read", isError: false,
          touchedPaths: ["assets/table.json"], timestamp: new Date().toISOString(),
        };
        return makeHandoff(stepCtx, "Verified unit_scale on v2 (passed); engine_import not re-run yet", {
          artifactPaths: ["assets/table.json"],
          observedCalls: [call],
          verificationScope: {
            checked: ["unit_scale"],
            checks: [
              { id: "unit_scale", label: "Real-world unit scale", status: "passed", artifactPath: "assets/table.json", artifactSha256: v2Sha, evidenceRef: "tc-v2-scale" },
            ],
          },
        });
      },
    };

    const h2 = makeHarness({ cwd, globalDir, lockPath, runner: runner2 });
    const flowBOut = JSON.parse((await h2.tools.get("enhance_flow_start")!.execute("sB", {
      roles: ["reviewer"], verifyFromFlowId: flowAId, wait: true,
    }, null, null, ctx)).content[0].text);

    // Mandate acceptance MUST already mention the reopened engine_import stale check on v2!
    expect(seenMandateAcceptance.some((a) => a.includes("engine_import") && a.includes("stale"))).toBe(true);
    expect(flowBOut.hasArtifactDrift).toBe(true);
    expect(flowBOut.artifactIntegrity[0]).toMatchObject({ path: "assets/table.json", expectedSha256: v1Sha, currentSha256: v2Sha, integrity: "modified" });
    // unit_scale PASSED on v2 -> MUST NOT stay pending!
    expect(flowBOut.deliveryState).toBe("pending_verification");
    expect((flowBOut.pendingVerification as string[]).some((s) => s.includes("unit_scale"))).toBe(false);
    // engine_import was passed on v1 ONLY -> MUST be reopened on v2!
    expect((flowBOut.pendingVerification as string[]).some((s) => s.includes("engine_import") && s.includes(v2Sha.slice(0, 8)))).toBe(true);
    expect((flowBOut.checkedVerification as string[]).some((s) => s.includes("unit_scale"))).toBe(true);

    // Cross-surface consistency: /flow status AND /flow TUI card MUST agree!
    await h2.commands.get("flow")!.handler("status", ctx);
    const statusText = h2.messages.at(-1)?.content ?? "";
    expect(statusText).toContain("engine_import");
    expect(statusText).not.toContain("待验证: unit_scale");
    const flowBId = JSON.parse((await h2.tools.get("enhance_flow_status")!.execute("stB", {}, null, null, ctx)).content[0].text).flowId as string;

    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const cpB = store.getFlowCheckpoint(flowBId)!;
      const card = renderRoomCardLines(snapshotFromCheckpoint(cpB, cwd), 100, false).join("\n");
      const pendingBlock = card.split("[目标]")[0] ?? card;
      expect(card).toContain("◐ 已完成（待验证）");
      expect(pendingBlock).toContain("⏳ 待验证项 (1):");
      expect(pendingBlock).toContain("engine_import");
      expect(pendingBlock).not.toContain("unit_scale");
    } finally {
      store.close();
    }

    // Session 3: verify engine_import on v2 -> closes ALL checks cleanly!
    const runner3: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        const call: ObservedToolCall = {
          toolCallId: "tc-v2-import", toolName: "read", isError: false,
          touchedPaths: ["assets/table.json"], timestamp: new Date().toISOString(),
        };
        return makeHandoff(stepCtx, "Verified engine_import on v2 cleanly", {
          artifactPaths: ["assets/table.json"],
          observedCalls: [call],
          verificationScope: {
            checked: ["engine_import"],
            checks: [
              { id: "engine_import", label: "Target engine import", status: "passed", artifactPath: "assets/table.json", artifactSha256: v2Sha, evidenceRef: "tc-v2-import" },
            ],
          },
        });
      },
    };
    const h3 = makeHarness({ cwd, globalDir, lockPath, runner: runner3 });
    const flowCOut = JSON.parse((await h3.tools.get("enhance_flow_start")!.execute("sC", {
      roles: ["reviewer"], verifyFromFlowId: flowBId, wait: true,
    }, null, null, ctx)).content[0].text);
    expect(flowCOut.status).toBe("completed");
    expect(flowCOut.deliveryState).toBeUndefined();
    expect(flowCOut.pendingVerification).toBeUndefined();
  });

  test("2. Mid-flight scope narrowing (linear dev -> reviewer): enhance_mandate(set) + steer updates downstream reviewer mandate, conditioning, and persisted checkpoint goal", async () => {
    const cwd = makeTmpDir("p21-scope-lin");
    const globalDir = makeTmpDir("p21-scope-lin-g");
    const lockPath = path.join(makeTmpDir("p21-scope-lin-l"), "lock.json");

    let devEntered!: () => void;
    const devEnteredP = new Promise<void>((r) => { devEntered = r; });
    let releaseDev!: () => void;
    const releaseDevP = new Promise<void>((r) => { releaseDev = r; });

    let reviewerSeenGoal = "";
    let reviewerSeenRev = 0;
    let reviewerSeenAcceptance: string[] = [];
    let reviewerSeenConditioning = "";

    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        if (stepCtx.role.id === "dev") {
          devEntered();
          await releaseDevP;
          writeText(path.join(stepCtx.cwd, "out/booth_preview.txt"), "640x360 no-audio\n");
          return makeHandoff(stepCtx, "Delivered booth landscape preview only", { artifactPaths: ["out/booth_preview.txt"] });
        }
        reviewerSeenGoal = stepCtx.mandate.goal;
        reviewerSeenRev = stepCtx.mandate.rev;
        reviewerSeenAcceptance = [...stepCtx.mandate.acceptance];
        reviewerSeenConditioning = stepCtx.conditioningPrompt;
        return makeHandoff(stepCtx, "Approved booth-only preview");
      },
    };

    const h = makeHarness({ cwd, globalDir, lockPath, runner });
    const ctx = { cwd, hasUI: false };
    const mandateTool = h.tools.get("enhance_mandate")!;

    // Start linear dev -> reviewer initially asking for BOTH booth & mobile
    const runPromise = h.tools.get("enhance_flow_start")!.execute("start-1", {
      roles: ["dev", "reviewer"],
      goal: "制作展台横屏与手机竖屏两版预览片",
      acceptance: ["展台横屏 640x360 无音轨", "手机竖屏 360x640 带原声"],
      wait: true,
    }, null, null, ctx);

    await devEnteredP;
    const activeStatus = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("st-run", {}, null, null, ctx)).content[0].text);
    const flowId = activeStatus.flowId as string;

    // Mid-flight user cancels mobile version -> update mandate + steer while dev is still running
    for (const fn of h.handlers.get("message_end") ?? []) await fn({ message: { role: "user", content: "中途取消手机版，只要展台横屏无音轨版" } }, ctx);
    const setRes = JSON.parse((await mandateTool.execute("m-set", {
      action: "set",
      flowId,
      goal: "仅制作展台横屏预览片",
      constraints: ["不要手机竖屏版"],
      acceptance: ["仅交付展台横屏 640x360 无音轨"],
    }, null, null, ctx)).content[0].text);
    expect(setRes.syncedFlowId).toBe(flowId);

    await h.tools.get("enhance_flow_steer")!.execute("steer-1", {
      flowId, message: "中途取消手机版，只要展台横屏无音轨版",
    }, null, null, ctx);

    releaseDev();
    const finalOut = JSON.parse((await runPromise).content[0].text);
    expect(finalOut.status).toBe("completed");

    // Downstream reviewer MUST see the revised single-channel mandate and NEVER the obsolete mobile formal acceptance!
    expect(reviewerSeenGoal).toBe("仅制作展台横屏预览片");
    expect(reviewerSeenRev).toBeGreaterThanOrEqual(2);
    expect(reviewerSeenAcceptance).toEqual(["仅交付展台横屏 640x360 无音轨"]);
    expect(reviewerSeenConditioning).toContain("Active Mandate (rev");
    expect(reviewerSeenConditioning).not.toContain("手机竖屏 360x640 带原声");

    // Reloading in a brand-new harness MUST show the updated goal, NOT the old 2-channel goal!
    const hReload = makeHarness({ cwd, globalDir, lockPath });
    const reloaded = JSON.parse((await hReload.tools.get("enhance_flow_status")!.execute("st-re", { flowId }, null, null, ctx)).content[0].text);
    expect(reloaded.goal).toBe("仅制作展台横屏预览片");
  });

  test("3. Mid-flight atomic steer scope revision on DAG Flow supersedes pending downstream node brief & acceptance", async () => {
    const cwd = makeTmpDir("p21-scope-dag");
    const globalDir = makeTmpDir("p21-scope-dag-g");
    const lockPath = path.join(makeTmpDir("p21-scope-dag-l"), "lock.json");

    let devEntered!: () => void;
    const devEnteredP = new Promise<void>((r) => { devEntered = r; });
    let releaseDev!: () => void;
    const releaseDevP = new Promise<void>((r) => { releaseDev = r; });
    let reviewerTaskPrompt = "";

    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        if (stepCtx.role.id === "dev") {
          devEntered();
          await releaseDevP;
          writeText(path.join(stepCtx.cwd, "out/booth.mp4.meta"), "640x360 silent\n");
          return makeHandoff(stepCtx, "Produced booth output", { artifactPaths: ["out/booth.mp4.meta"] });
        }
        reviewerTaskPrompt = stepCtx.taskPrompt;
        return makeHandoff(stepCtx, "Verified booth-only output cleanly");
      },
    };

    const h = makeHarness({ cwd, globalDir, lockPath, runner });
    const ctx = { cwd, hasUI: false };

    const runP = h.tools.get("enhance_flow_start")!.execute("dag-start", {
      goal: "双渠道视频交付（展台+手机）",
      nodes: [
        { id: "build", kind: "role", role: "dev", dependsOn: [], brief: { owns: "生成展台与手机两版", acceptance: ["展台版完成", "手机版完成"] } },
        { id: "audit", kind: "role", role: "reviewer", dependsOn: ["build"], brief: { owns: "核对成片规格", acceptance: ["核对展台版规格", "核对手机竖屏带原声"] } },
      ],
      wait: true,
    }, null, null, ctx);

    await devEnteredP;
    const flowId = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("st-dag", {}, null, null, ctx)).content[0].text).flowId as string;

    // One atomic steer call narrows scope, replaces acceptance, and adds nonGoals!
    for (const fn of h.handlers.get("message_end") ?? []) await fn({ message: { role: "user", content: "取消手机竖屏版，只做展台横屏" } }, ctx);
    const steerRes = JSON.parse((await h.tools.get("enhance_flow_steer")!.execute("dag-steer", {
      flowId,
      message: "取消手机竖屏版，只做展台横屏",
      goal: "仅交付展台横屏版",
      acceptance: ["仅核对展台横屏 640x360 无音轨"],
      nonGoals: ["手机竖屏版"],
    }, null, null, ctx)).content[0].text);
    expect(steerRes.ok).toBe(true);
    expect(steerRes.scopeUpdated).toBe(true);
    expect(steerRes.mandateRev).toBeGreaterThanOrEqual(2);
    expect(steerRes.goal).toBe("仅交付展台横屏版");

    releaseDev();
    const out = JSON.parse((await runP).content[0].text);
    expect(out.status).toBe("completed");
    expect(reviewerTaskPrompt).toContain("Scope Revised · Mandate rev");
    expect(reviewerTaskPrompt).toContain("仅核对展台横屏 640x360 无音轨");
    expect(reviewerTaskPrompt).toContain("Non-goal: 手机竖屏版");
    expect(reviewerTaskPrompt).not.toContain("核对手机竖屏带原声");
  });

  test("4. Unbounded pending follow-up discovery survives 55 newer completed tasks (past 20-row list & 50-row archive cap) and hides once verified", async () => {
    const cwd = makeTmpDir("p21-unbounded");
    const globalDir = makeTmpDir("p21-unbounded-g");
    const lockPath = path.join(makeTmpDir("p21-unbounded-l"), "lock.json");

    let mode: "initial" | "close" = "initial";
    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        if (mode === "initial") {
          writeText(path.join(stepCtx.cwd, "assets/prop.json"), '{"id":"prop-1"}\n');
          return makeHandoff(stepCtx, "Precheck done; engine offline", {
            artifactPaths: ["assets/prop.json"],
            verificationScope: {
              checked: ["precheck"],
              unchecked: ["engine_import"],
              checks: [{ id: "engine_import", label: "Engine import", status: "pending", artifactPath: "assets/prop.json" }],
            },
          });
        }
        const call: ObservedToolCall = { toolCallId: "tc-close", toolName: "read", isError: false, touchedPaths: ["assets/prop.json"], timestamp: new Date().toISOString() };
        return makeHandoff(stepCtx, "Engine import verified", {
          artifactPaths: ["assets/prop.json"],
          observedCalls: [call],
          verificationScope: {
            checked: ["engine_import"],
            checks: [{ id: "engine_import", label: "Engine import", status: "passed", artifactPath: "assets/prop.json", evidenceRef: "tc-close" }],
          },
        });
      },
    };

    const h1 = makeHarness({ cwd, globalDir, lockPath, runner });
    const ctx = { cwd, hasUI: false };
    await h1.tools.get("enhance_flow_start")!.execute("init", {
      roles: ["dev"], goal: "Prepare prop asset", wait: true,
    }, null, null, ctx);
    const pendingFlowId = JSON.parse((await h1.tools.get("enhance_flow_status")!.execute("st0", {}, null, null, ctx)).content[0].text).flowId as string;

    // Persist 55 newer completed normal Flows directly into SQLite (exceeds both 20-row window AND 50-row MAX_ARCHIVED_FLOW_RUNS!)
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      for (let i = 1; i <= 55; i++) {
        const fid = `flow-normal-${String(i).padStart(3, "0")}`;
        const m = store.upsertMandate({ goal: `Normal task #${i}`, flowId: fid });
        const ts = new Date(Date.now() + i * 1000).toISOString();
        store.saveFlowCheckpoint({
          flowId: fid, mandateId: m.id, goal: m.goal, cwd, roleChain: ["dev"], status: "completed",
          currentIndex: 1, repairRound: 0, lastHandoffId: null, maxRepairRounds: 2,
          snapshotJson: JSON.stringify({ flowId: fid, mandateId: m.id, goal: m.goal, cwd, roleChain: ["dev"], status: "completed", currentIndex: 1, repairRound: 0, startedAt: ts, endedAt: ts, activeStageId: null, entries: [], stages: [] }),
          hasPendingVerification: false, updatedAt: ts,
        });
      }
      // Protected from archive eviction!
      expect(store.getFlowCheckpoint(pendingFlowId)).not.toBeNull();
    } finally {
      store.close();
    }

    // Fresh restarted harness finds old pendingFlowId WITHOUT needing its ID!
    const h2 = makeHarness({ cwd, globalDir, lockPath, runner });
    const stAfter55 = JSON.parse((await h2.tools.get("enhance_flow_status")!.execute("st55", {}, null, null, ctx)).content[0].text);
    expect((stAfter55.pendingFollowUps as any[]).some((f) => f.flowId === pendingFlowId && f.pendingFollowUp === true)).toBe(true);
    expect((stAfter55.flows as any[]).some((f) => f.flowId === pendingFlowId && f.pendingFollowUp === true)).toBe(true);

    // /flow status displays it with [待跟进验收]
    await h2.commands.get("flow")!.handler("status", ctx);
    expect(h2.messages.at(-1)?.content ?? "").toContain("[待跟进验收]");
    expect(h2.messages.at(-1)?.content ?? "").toContain("Prepare prop asset");

    // Coordinator before_agent_start system prompt automatically injects open pending_verification workload!
    let sysPrompt: string[] = [];
    for (const fn of h2.handlers.get("before_agent_start") ?? []) {
      const res = await fn({ systemPrompt: sysPrompt }, ctx);
      if (Array.isArray(res?.systemPrompt)) sysPrompt = res.systemPrompt;
    }
    expect(sysPrompt.join("\n")).toContain(pendingFlowId);
    expect(sysPrompt.join("\n")).toContain("status=pending_verification");

    // Verify & close pendingFlowId -> disappears from pendingFollowUps & active workloads!
    mode = "close";
    const verifyCloseOut = JSON.parse((await h2.tools.get("enhance_flow_start")!.execute("verify-close", {
      roles: ["reviewer"], verifyFromFlowId: pendingFlowId, wait: true,
    }, null, null, ctx)).content[0].text);
    expect(verifyCloseOut.status).toBe("completed");
    expect(verifyCloseOut.deliveryState).toBeUndefined();
    const stClosed = JSON.parse((await h2.tools.get("enhance_flow_status")!.execute("st-closed", {}, null, null, ctx)).content[0].text);
    expect(stClosed.pendingFollowUps).toBeUndefined();
    expect((stClosed.flows as any[]).some((f) => f.flowId === pendingFlowId)).toBe(false);
  });

  test("5. Workflow expansion preserves expectedCoverage & evidenceContracts on algo, and Role YAML round-trips & clones exit contracts", () => {
    const cwd = makeTmpDir("p21-wf-contracts");
    const globalDir = makeTmpDir("p21-wf-contracts-g");
    const rolesMap = discoverRoles({ cwd, globalRolesDir: globalDir, isProjectTrusted: true });

    const coverage: ExpectedCoverageSpec = {
      filePath: "results/sweep.json",
      arrayPath: "cases",
      keyField: "c_Ns_per_m",
      requiredKeys: [0, 2, 4],
      label: "Damping sweep",
    };
    const contract: EvidenceContractSpec = {
      filePath: "results/audit.json",
      expectedCountField: "targetCount",
      actualCountField: "fetchedCount",
      cursorField: "nextCursor",
    };

    // 5a) Passing expectedCoverage & evidenceContracts to workflow-enabled `algo` preserves both on the expanded final phase!
    const built = buildAndValidateStartGraph({
      params: { roles: ["algo"], expectedCoverage: [coverage], evidenceContracts: [contract] },
      goal: "Run algo workflow with explicit contracts",
      cwd,
      rolesMap,
      defaultMaxRepairRounds: 2,
    });
    expect(built.validation.ok).toBe(true);
    const finalPhase = built.spec.nodes.find((n) => n.isFinalWorkflowPhase);
    expect(finalPhase).toBeDefined();
    expect(finalPhase!.expectedCoverage).toEqual([coverage]);
    expect(finalPhase!.evidenceContracts).toEqual([contract]);

    // And resolving the expanded final phase role enforces BOTH contracts in createAndVerifyHandoff!
    const effRes = resolveNodeEffectiveRole(rolesMap.get("algo")!, finalPhase!);
    expect(effRes.ok).toBe(true);
    if (!effRes.ok) throw new Error(effRes.reason);
    expect(effRes.role.exit.expectedCoverage).toEqual([coverage]);
    expect(effRes.role.exit.evidenceContracts).toEqual([contract]);

    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({ goal: "Test expanded final phase contract enforcement" });
      writeText(path.join(cwd, "algo_work/REPORT.md"), "# Report\n");
      writeText(path.join(cwd, "algo_work/runs/exp_000/metrics.json"), '{"score":0.9}\n');
      writeText(path.join(cwd, "algo_work/best/README.md"), "# Best\n");
      writeText(path.join(cwd, "results/sweep.json"), JSON.stringify({ cases: [{ c_Ns_per_m: 0 }, { c_Ns_per_m: 2 }] }));
      const devLikeRole = { ...effRes.role, exit: { ...effRes.role.exit, requireAlgoDeliverables: false, requiredArtifacts: undefined } };
      const call: ObservedToolCall = { toolCallId: "tc-cov", toolName: "bash", isError: false, touchedPaths: ["results/sweep.json"], timestamp: "" };
      expect(() => createAndVerifyHandoff({
        store, role: devLikeRole, cwd, mandate, stageId: "s-algo-final", toTarget: "user", verdict: "ready",
        summary: "Sweep finished", observedCalls: [call], baselineSnapshot: snapshotWorkspace(cwd),
      })).toThrow(/missing required c_Ns_per_m item\(s\) \[4\]/);
    } finally {
      store.close();
    }

    // 5b) Role YAML exit.expected_coverage & exit.evidence_contracts parse, serialize, hash, and clone cleanly!
    const customYaml = [
      "id: domain-checker",
      'name: "Domain Checker"',
      'description: "Checks domain coverage and pagination contracts"',
      "stance: |",
      "  Verify domain contracts strictly.",
      "method:",
      '  - "Run checks and verify completeness"',
      "exit:",
      "  require_tool_evidence: true",
      "  expected_coverage:",
      '    - file_path: "results/sweep.json"',
      '      array_path: "cases"',
      '      key_field: "c_Ns_per_m"',
      "      required_keys: [0, 2, 4]",
      '      label: "Damping sweep"',
      "  evidence_contracts:",
      '    - file_path: "results/audit.json"',
      '      expected_count_field: "targetCount"',
      '      actual_count_field: "fetchedCount"',
      '      cursor_field: "nextCursor"',
      '      incomplete_status_values: ["partial", "not_run"]',
      "  criteria:",
      '    - "All contracts verified"',
      "",
    ].join("\n");
    const parsed1 = parseRoleYaml(customYaml, "project", path.join(cwd, ".omp/roles/domain-checker.yaml"));
    expect(parsed1.exit.expectedCoverage).toEqual([coverage]);
    expect(parsed1.exit.evidenceContracts).toEqual([{ ...contract, incompleteStatusValues: ["partial", "not_run"] }]);

    const serialized = serializeRoleYaml(parsed1);
    const parsed2 = parseRoleYaml(serialized, "project", path.join(cwd, ".omp/roles/domain-checker.yaml"));
    expect(parsed2.exit.expectedCoverage).toEqual(parsed1.exit.expectedCoverage);
    expect(parsed2.exit.evidenceContracts).toEqual(parsed1.exit.evidenceContracts);
    expect(parsed2.contentSha256).toBe(parsed1.contentSha256);

    // Mutating a contract changes contentSha256!
    const mutated = parseRoleYaml(customYaml.replace("[0, 2, 4]", "[0, 2, 4, 8]"), "project", path.join(cwd, ".omp/roles/domain-checker.yaml"));
    expect(mutated.contentSha256).not.toBe(parsed1.contentSha256);

    // Unknown field rejected strictly!
    expect(() => parseRoleYaml(customYaml.replace('cursor_field: "nextCursor"', 'bogus_field: "x"'), "project", "domain-checker.yaml")).toThrow(/Unknown exit\.evidence_contracts/);

    // cloneRoleSpec preserves both contracts on disk!
    const cloned = cloneRoleSpec({ sourceRole: parsed1, newId: "domain-checker-v2", targetDir: globalDir });
    expect(cloned.role.exit.expectedCoverage).toEqual(parsed1.exit.expectedCoverage);
    expect(cloned.role.exit.evidenceContracts).toEqual(parsed1.exit.evidenceContracts);
  });

  test("6. Idle single-project settlement delivers one clean wakeup while foreign cwd dispatch is rejected", async () => {
    const cwdHub = makeTmpDir("p21-idle-hub");
    const cwdForeign = makeTmpDir("p21-idle-foreign");
    const globalDir = makeTmpDir("p21-idle-g");
    const lockPath = path.join(makeTmpDir("p21-idle-l"), "lock.json");

    let releaseWork!: () => void;
    const gateP = new Promise<void>((r) => { releaseWork = r; });
    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        await gateP;
        return makeHandoff(stepCtx, `Audited ${path.basename(stepCtx.cwd)}`);
      },
    };

    const h = makeHarness({ cwd: cwdHub, globalDir, lockPath, runner });
    const ctx = { cwd: cwdHub, hasUI: true, isIdle: () => true, ui: { setWidget() {}, setStatus() {}, notify() {} } };

    const s1 = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("f1", { roles: ["reviewer"], goal: "Audit current project" }, null, null, ctx)).content[0].text);
    expect(s1.started).toBe(true);

    // Cross-project dispatch into cwdForeign MUST be rejected without polluting cwdHub.
    const sForeignRes = await h.tools.get("enhance_flow_start")!.execute("f2", { cwd: cwdForeign, roles: ["reviewer"], goal: "Audit foreign proj" }, null, null, ctx);
    expect(sForeignRes.isError).toBe(true);
    expect(JSON.parse(sForeignRes.content[0].text).error).toContain("不支持跨项目");

    // Release active project while foreground is IDLE -> delivers exactly 1 followUp wakeup!
    releaseWork();
    const wakeEvents = () => h.messages.filter((m) => m.customType === "omp-enhance-flow-event");
    for (let i = 0; i < 40 && wakeEvents().length < 1; i++) await Bun.sleep(15);
    await Bun.sleep(90);

    expect(wakeEvents()).toHaveLength(1);
    expect(wakeEvents()[0]!.content).toContain(s1.flowId);
    expect(wakeEvents()[0]!.opts).toEqual({ triggerTurn: true, deliverAs: "followUp" });
  });
});

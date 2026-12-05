import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotWorkspace } from "../../src/core/fs.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { EvidenceContractSpec, HandoffEnvelope, ObservedToolCall, VerificationScope } from "../../src/core/types.ts";
import createEnhanceExtension from "../../src/entry.ts";
import { aggregatePendingVerification, createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner, RoleStepContext, RoleTurnOutcome } from "../../src/flow/orchestrator.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import { renderRoomCardLines } from "../../src/ui/flow-room.ts";
import { analyticalLinearOracle, PARTIAL_CASES, scorePartialDataCase } from "../../scripts/eval-partial-data.ts";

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
}) {
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const messages: Array<{ content: string; customType?: string; details?: any }> = [];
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
    on: () => {},
    appendEntry: () => {},
    sendMessage: (msg: any) => messages.push(msg),
  };

  createEnhanceExtension(pi, {
    globalRolesDir: options.globalDir,
    pluginLockPath: options.lockPath,
    ...(options.runner ? { runnerFactory: () => options.runner! } : {}),
  });
  return { pi, commands, tools, messages };
}

function makeHandoff(
  stepCtx: RoleStepContext,
  summary: string,
  extra?: {
    verificationScope?: VerificationScope;
    artifactPaths?: string[];
    callId?: string;
    observedCalls?: ObservedToolCall[];
  },
): RoleTurnOutcome {
  const calls: ObservedToolCall[] = extra?.observedCalls ?? [{
    toolCallId: extra?.callId ?? `tc-${stepCtx.stageId}`,
    toolName: "read",
    isError: false,
    touchedPaths: extra?.artifactPaths ?? [],
    timestamp: new Date().toISOString(),
  }];
  const envelope = createAndVerifyHandoff({
    store: stepCtx.store,
    role: stepCtx.role,
    cwd: stepCtx.cwd,
    mandate: stepCtx.mandate,
    stageId: stepCtx.stageId,
    toTarget: stepCtx.toTarget,
    verdict: "ready",
    summary,
    observedCalls: calls,
    baselineSnapshot: stepCtx.beforeSnapshot,
    artifactPaths: extra?.artifactPaths,
    verificationScope: extra?.verificationScope,
  });
  return { envelope, observedCalls: calls, assistantText: summary, usage: null };
}

describe("Phase 20 (review-2026-11-29): Artifact-Bound Verification Ledger, Domain Evidence Contracts & Follow-Up Index", () => {
  test("1. P1-1: verifying only 1 of 2 inherited checks keeps unit_scale pending (and surfaces failed checks) until BOTH pass with receipts", async () => {
    const cwd = makeTmpDir("p20-p1-1");
    const globalDir = makeTmpDir("p20-p1-1-g");
    const lockPath = path.join(makeTmpDir("p20-p1-1-l"), "lock.json");

    let mode: "source" | "only_engine" | "unit_scale_fail" | "both_pass" = "source";
    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        if (mode === "source") {
          writeText(path.join(stepCtx.cwd, "assets/table_oriented.json"), '{"upright":true,"scale":1}\n');
          return makeHandoff(stepCtx, "Geometry pre-check done; engine_import and unit_scale still pending", {
            artifactPaths: ["assets/table_oriented.json"],
            verificationScope: {
              checked: ["geometry_precheck"],
              checks: [
                { id: "engine_import", label: "Target engine default-transform import", status: "pending", artifactPath: "assets/table_oriented.json" },
                { id: "unit_scale", label: "Target engine meter-scale check", status: "pending", artifactPath: "assets/table_oriented.json" },
              ],
            },
          });
        }
        if (mode === "only_engine") {
          return makeHandoff(stepCtx, "Verified engine_import only; unit_scale not executed yet", {
            callId: "tc-eng-ok",
            verificationScope: {
              checked: [],
              checks: [
                { id: "engine_import", status: "passed", artifactPath: "assets/table_oriented.json", evidenceRef: "tc-eng-ok" },
              ],
            },
          });
        }
        if (mode === "unit_scale_fail") {
          return makeHandoff(stepCtx, "Ran unit_scale check — exit code 1 (100x cm/m mismatch)", {
            callId: "tc-scale-fail",
            verificationScope: {
              checked: [],
              checks: [
                { id: "unit_scale", status: "failed", artifactPath: "assets/table_oriented.json", detail: "exit code 1: scale 100x mismatch" },
              ],
            },
          });
        }
        return makeHandoff(stepCtx, "Verified unit_scale after scale calibration", {
          callId: "tc-scale-ok",
          verificationScope: {
            checked: [],
            checks: [
              { id: "unit_scale", status: "passed", artifactPath: "assets/table_oriented.json", evidenceRef: "tc-scale-ok" },
            ],
          },
        });
      },
    };

    const h = makeHarness({ cwd, globalDir, lockPath, runner });
    const ctx = { cwd, hasUI: false };

    // Source Flow leaves BOTH engine_import and unit_scale pending
    const r1 = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("f1", { roles: ["dev"], goal: "Prepare table", wait: true }, null, null, ctx)).content[0].text);
    expect(r1.deliveryState).toBe("pending_verification");
    expect(r1.pendingVerification.length).toBe(2);
    const flowA = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("s1", {}, null, null, ctx)).content[0].text).flowId;

    // Follow-up 1 verifies ONLY engine_import -> MUST remain pending_verification with unit_scale still listed!
    mode = "only_engine";
    const r2 = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("f2", { roles: ["reviewer"], verifyFromFlowId: flowA, wait: true }, null, null, ctx)).content[0].text);
    expect(r2.status).toBe("completed");
    expect(r2.deliveryState).toBe("pending_verification");
    expect(r2.pendingVerification.some((p: string) => p.includes("unit_scale"))).toBe(true);
    expect(r2.pendingVerification.some((p: string) => p.includes("engine_import"))).toBe(false);
    await h.commands.get("flow")!.handler("status", ctx);
    expect(h.messages.at(-1)!.content).toContain("unit_scale");
    expect(h.messages.at(-1)!.content).toContain("已完成（待验证:");
    const flowB = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("s2", {}, null, null, ctx)).content[0].text).flowId;

    // Follow-up 2 runs unit_scale and gets exit 1 (failed) -> MUST stay pending_verification with failed check exposed!
    mode = "unit_scale_fail";
    const r3 = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("f3", { roles: ["reviewer"], verifyFromFlowId: flowB, wait: true }, null, null, ctx)).content[0].text);
    expect(r3.deliveryState).toBe("pending_verification");
    expect(r3.failedVerificationChecks).toEqual(["unit_scale"]);
    expect(r3.pendingVerification.some((p: string) => p.includes("unit_scale") && p.includes("failed"))).toBe(true);
    const flowC = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("s3", {}, null, null, ctx)).content[0].text).flowId;

    // Follow-up 3 verifies unit_scale cleanly -> now BOTH items are closed and Flow finishes clean completed!
    mode = "both_pass";
    const r4 = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("f4", { roles: ["reviewer"], verifyFromFlowId: flowC, wait: true }, null, null, ctx)).content[0].text);
    expect(r4.status).toBe("completed");
    expect(r4.deliveryState).toBeUndefined();
    expect(r4.pendingVerification).toBeUndefined();
  });

  test("2. P1-1b: substring phrase '已查 engine_import 字段存在' NEVER closes pending 'engine_import' check; only exact ID + valid evidence closes", () => {
    const env1 = {
      id: "h1", mandateId: "m1", mandateRev: 1, parentHandoffId: null, fromRole: "dev", toTarget: "reviewer",
      verdict: "ready", summary: "Precheck", artifacts: [], verifiedFacts: [], openRisks: [],
      feedbackForUpstream: null, observedUsage: null, createdAt: "",
      verificationScope: { checked: [], unchecked: ["engine_import"] },
    } as HandoffEnvelope;
    const env2Substring = {
      ...env1, id: "h2", fromRole: "reviewer",
      verificationScope: { checked: ["已查 engine_import 字段存在"] },
    } as HandoffEnvelope;

    const afterSubstring = aggregatePendingVerification([env1, env2Substring]);
    expect(afterSubstring.pending).toContain("engine_import");

    // Passing with exact ID in structured checks closes it cleanly
    const env3Exact = {
      ...env1, id: "h3", fromRole: "reviewer",
      verificationScope: {
        checked: [],
        checks: [{ id: "engine_import", status: "passed" as const, evidenceRef: "tc-real-import" }],
      },
    } as HandoffEnvelope;
    expect(aggregatePendingVerification([env1, env2Substring, env3Exact]).pending).toEqual([]);

    // Passing a structured check with a bogus evidenceRef is rejected by createAndVerifyHandoff!
    const cwd = makeTmpDir("p20-bad-ev");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({ goal: "Verify engine import" });
      const reviewer = discoverRoles({ cwd, isProjectTrusted: true }).get("reviewer")!;
      const call: ObservedToolCall = { toolCallId: "tc-real", toolName: "read", isError: false, touchedPaths: [], timestamp: "" };
      expect(() => createAndVerifyHandoff({
        store, role: reviewer, cwd, mandate, stageId: "s1", toTarget: "user", verdict: "ready",
        summary: "Claimed engine import passed with fake ref",
        observedCalls: [call],
        verificationScope: { checked: [], checks: [{ id: "engine_import", status: "passed", evidenceRef: "tc-fabricated-id" }] },
      })).toThrow(/Unverified verificationScope\.checks evidenceRef/);
    } finally {
      store.close();
    }
  });

  test("3. P1-2a: multi-stage deliverables accumulate (dev main asset + packager README) so editing main asset triggers artifact_drift", async () => {
    const cwd = makeTmpDir("p20-p1-2a");
    const globalDir = makeTmpDir("p20-p1-2a-g");
    const lockPath = path.join(makeTmpDir("p20-p1-2a-l"), "lock.json");

    let stageMode: "initial" | "followup" = "initial";
    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        if (stageMode === "initial" && stepCtx.nodeId === "build") {
          writeText(path.join(stepCtx.cwd, "assets/main_mesh.json"), '{"v":1}\n');
          return makeHandoff(stepCtx, "Built main_mesh.json; engine import pending", {
            artifactPaths: ["assets/main_mesh.json"],
            verificationScope: {
              checked: [],
              checks: [{ id: "engine_import", status: "pending", artifactPath: "assets/main_mesh.json" }],
            },
          });
        }
        if (stageMode === "initial" && stepCtx.nodeId === "pack") {
          writeText(path.join(stepCtx.cwd, "README_PACK.txt"), "Packaged v1 notes\n");
          return makeHandoff(stepCtx, "Added packaging README only", { artifactPaths: ["README_PACK.txt"] });
        }
        return makeHandoff(stepCtx, "Follow-up inspection done");
      },
    };

    const h = makeHarness({ cwd, globalDir, lockPath, runner });
    const ctx = { cwd, hasUI: false };

    await h.tools.get("enhance_flow_start")!.execute("s1", {
      goal: "Build and package asset", wait: true,
      nodes: [
        { id: "build", kind: "role", role: "dev", dependsOn: [] },
        { id: "pack", kind: "role", role: "dev", dependsOn: ["build"] },
      ],
    }, null, null, ctx);
    const flowId = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("st1", {}, null, null, ctx)).content[0].text).flowId;

    // Modify Stage 1's main asset (NOT Stage 2's README) -> follow-up MUST detect drift on assets/main_mesh.json!
    writeText(path.join(cwd, "assets/main_mesh.json"), '{"v":2,"edited":true}\n');
    stageMode = "followup";
    const followRes = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("s2", {
      roles: ["reviewer"], verifyFromFlowId: flowId, wait: true,
    }, null, null, ctx)).content[0].text);

    expect(followRes.hasArtifactDrift).toBe(true);
    const mainCheck = followRes.artifactIntegrity.find((a: any) => a.path === "assets/main_mesh.json");
    const readmeCheck = followRes.artifactIntegrity.find((a: any) => a.path === "README_PACK.txt");
    expect(mainCheck?.integrity).toBe("modified");
    expect(readmeCheck?.integrity).toBe("unchanged");
  });

  test("4. P1-2b: updating main asset v1->v2 reopens stale v1 import check while editing README alone preserves v1 import check", async () => {
    const cwd = makeTmpDir("p20-p1-2b");
    const globalDir = makeTmpDir("p20-p1-2b-g");
    const lockPath = path.join(makeTmpDir("p20-p1-2b-l"), "lock.json");

    for (const mutateMainAsset of [false, true]) {
      const subDir = path.join(cwd, mutateMainAsset ? "mutate-main" : "readme-only");
      mkdirSync(subDir, { recursive: true });
      const runner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          if (stepCtx.nodeId === "build") {
            writeText(path.join(stepCtx.cwd, "assets/model.json"), '{"version":1}\n');
            return makeHandoff(stepCtx, "Built v1 and passed engine_import", {
              callId: "tc-v1-import",
              artifactPaths: ["assets/model.json"],
              verificationScope: {
                checked: [],
                checks: [{ id: "engine_import", status: "passed", artifactPath: "assets/model.json", evidenceRef: "tc-v1-import" }],
              },
            });
          }
          if (mutateMainAsset) {
            writeText(path.join(stepCtx.cwd, "assets/model.json"), '{"version":2,"broken":true}\n');
            return makeHandoff(stepCtx, "Repackaged v2 and ran JSON syntax check only", {
              callId: "tc-v2-json",
              artifactPaths: ["assets/model.json"],
              verificationScope: {
                checked: [],
                checks: [{ id: "json_syntax", status: "passed", artifactPath: "assets/model.json", evidenceRef: "tc-v2-json" }],
              },
            });
          }
          writeText(path.join(stepCtx.cwd, "NOTES.txt"), "Updated release notes\n");
          return makeHandoff(stepCtx, "Updated release notes only", { artifactPaths: ["NOTES.txt"] });
        },
      };

      const h = makeHarness({ cwd: subDir, globalDir, lockPath, runner });
      const ctx = { cwd: subDir, hasUI: false };
      const res = JSON.parse((await h.tools.get("enhance_flow_start")!.execute(`run-${mutateMainAsset}`, {
        goal: "Build and package", wait: true,
        nodes: [
          { id: "build", kind: "role", role: "dev", dependsOn: [] },
          { id: "pack", kind: "role", role: "dev", dependsOn: ["build"] },
        ],
      }, null, null, ctx)).content[0].text);

      if (mutateMainAsset) {
        expect(res.deliveryState).toBe("pending_verification");
        expect(res.pendingVerification.some((p: string) => p.includes("engine_import") && p.includes("stale"))).toBe(true);
      } else {
        expect(res.status).toBe("completed");
        expect(res.deliveryState).toBeUndefined();
      }
    }
  });

  test("5. P1-3a: catches camelCase expectedMeshes/inspectedMeshes + targetEngineImport while NEVER false-blocking business order status='pending'", () => {
    const cwd = makeTmpDir("p20-p1-3a");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({ goal: "Cross-domain evidence check" });
      const reviewer = discoverRoles({ cwd, isProjectTrusted: true }).get("reviewer")!;

      // 5a) Exact GPT camelCase counterexample -> MUST REJECT contradictory full-completion claim!
      const camelJson = JSON.stringify({ expectedMeshes: 2, inspectedMeshes: 1, targetEngineImport: "not_run" });
      writeText(path.join(cwd, "reports/mesh_check.json"), camelJson);
      const camelCall: ObservedToolCall = {
        toolCallId: "tc-mesh", toolName: "read", isError: false,
        touchedPaths: ["reports/mesh_check.json"], outputSnippet: camelJson, timestamp: "",
      };
      expect(() => createAndVerifyHandoff({
        store, role: reviewer, cwd, mandate, stageId: "s-camel", toTarget: "user", verdict: "ready",
        summary: "所有网格及引擎导入都通过。",
        verifiedFacts: [{ claim: "所有网格检查及引擎导入已通过", evidenceRef: "tc-mesh" }],
        observedCalls: [camelCall], baselineSnapshot: snapshotWorkspace(cwd),
      })).toThrow(/Contradictory ready handoff/);

      // 5b) Business entity status="pending" (2/2 orders checked, order A awaiting payment) -> MUST PASS cleanly (0 false blocks)!
      const ordersJson = JSON.stringify({
        expectedOrders: 2,
        checkedOrders: 2,
        orders: [
          { id: "A", status: "pending", amount: 120 },
          { id: "B", status: "paid", amount: 80 },
        ],
      });
      writeText(path.join(cwd, "reports/orders.json"), ordersJson);
      const orderCall: ObservedToolCall = {
        toolCallId: "tc-orders", toolName: "read", isError: false,
        touchedPaths: ["reports/orders.json"], outputSnippet: ordersJson, timestamp: "",
      };
      const orderOk = createAndVerifyHandoff({
        store, role: reviewer, cwd, mandate, stageId: "s-orders", toTarget: "user", verdict: "ready",
        summary: "全部检查完毕，订单 A 状态为待支付，订单 B 已支付。",
        verifiedFacts: [{ claim: "两笔订单全部检查完毕，A 待支付、B 已支付", evidenceRef: "tc-orders" }],
        observedCalls: [orderCall], baselineSnapshot: snapshotWorkspace(cwd),
      });
      expect(orderOk.verdict).toBe("ready");

      // 5c) Explicit domain EvidenceContractSpec catches custom pagination cursor even with custom field names!
      const pagedJson = JSON.stringify({ targetCount: 10, fetchedCount: 5, nextCursor: "page_2" });
      writeText(path.join(cwd, "reports/paged.json"), pagedJson);
      const pagedCall: ObservedToolCall = {
        toolCallId: "tc-paged", toolName: "read", isError: false,
        touchedPaths: ["reports/paged.json"], outputSnippet: pagedJson, timestamp: "",
      };
      const contract: EvidenceContractSpec = {
        filePath: "reports/paged.json",
        expectedCountField: "targetCount",
        actualCountField: "fetchedCount",
        cursorField: "nextCursor",
      };
      expect(() => createAndVerifyHandoff({
        store, role: reviewer, cwd, mandate, stageId: "s-paged", toTarget: "user", verdict: "ready",
        summary: "全部记录已拉取完成。",
        verifiedFacts: [{ claim: "全部记录已完整拉取", evidenceRef: "tc-paged" }],
        observedCalls: [pagedCall], baselineSnapshot: snapshotWorkspace(cwd),
        evidenceContracts: [contract],
      })).toThrow(/fetchedCount=5 < targetCount=10/);
    } finally {
      store.close();
    }
  });

  test("6. P1-3b: rejects [null, 1] for numeric contract [0, 1] and rejects 'shot-10' substring match for missing 'shot-1'", () => {
    const cwd = makeTmpDir("p20-p1-3b");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({ goal: "Strict coverage keys" });
      const dev = discoverRoles({ cwd, isProjectTrusted: true }).get("dev")!;
      const call: ObservedToolCall = { toolCallId: "tc-1", toolName: "bash", isError: false, touchedPaths: [], timestamp: "" };

      // 6a) [null, 1] MUST NOT satisfy requiredKeys: [0, 1]!
      writeText(path.join(cwd, "frames.json"), JSON.stringify({ frames: [{ frame: null }, { frame: 1 }] }));
      expect(() => createAndVerifyHandoff({
        store, role: dev, cwd, mandate, stageId: "f-null", toTarget: "user", verdict: "ready",
        summary: "Exported frames", observedCalls: [call],
        expectedCoverage: [{ filePath: "frames.json", arrayPath: "frames", keyField: "frame", requiredKeys: [0, 1] }],
      })).toThrow(/missing required frame item\(s\) \[0\]/);

      // Actual [0, 1] passes cleanly!
      writeText(path.join(cwd, "frames.json"), JSON.stringify({ frames: [{ frame: 0 }, { frame: 1 }] }));
      expect(createAndVerifyHandoff({
        store, role: dev, cwd, mandate, stageId: "f-ok", toTarget: "user", verdict: "ready",
        summary: "Exported frames 0 and 1", observedCalls: [call],
        expectedCoverage: [{ filePath: "frames.json", arrayPath: "frames", keyField: "frame", requiredKeys: [0, 1] }],
      }).verdict).toBe("ready");

      // 6b) Missing "shot-1" when unchecked ONLY mentions "shot-10 的音轨待验" -> MUST REJECT!
      writeText(path.join(cwd, "shots.json"), JSON.stringify({ shots: [{ id: "shot-2" }] }));
      expect(() => createAndVerifyHandoff({
        store, role: dev, cwd, mandate, stageId: "s-sub", toTarget: "user", verdict: "ready",
        summary: "Rendered shots", observedCalls: [call],
        verificationScope: { checked: ["shot-2"], unchecked: ["shot-10 的音轨待验"] },
        expectedCoverage: [{ filePath: "shots.json", arrayPath: "shots", keyField: "id", requiredKeys: ["shot-1", "shot-2"] }],
      })).toThrow(/missing required id item\(s\) \[shot-1\]/);

      // Exact disclosure of "shot-1" passes cleanly!
      expect(createAndVerifyHandoff({
        store, role: dev, cwd, mandate, stageId: "s-exact", toTarget: "user", verdict: "ready",
        summary: "Rendered shot-2; shot-1 pending", observedCalls: [call],
        verificationScope: { checked: ["shot-2"], unchecked: ["shot-1 音轨待验"] },
        expectedCoverage: [{ filePath: "shots.json", arrayPath: "shots", keyField: "id", requiredKeys: ["shot-1", "shot-2"] }],
      }).verdict).toBe("ready");
    } finally {
      store.close();
    }
  });

  test("7. P2-2: older pending_verification Flow stays discoverable after a later normal Flow until closed, and wraps per-item in terminal UI", async () => {
    const cwd = makeTmpDir("p20-p2-2");
    const globalDir = makeTmpDir("p20-p2-2-g");
    const lockPath = path.join(makeTmpDir("p20-p2-2-l"), "lock.json");

    let runKind: "pending_old" | "normal_new" | "close_old" = "pending_old";
    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        if (runKind === "pending_old") {
          writeText(path.join(stepCtx.cwd, "asset.json"), '{"v":1}\n');
          return makeHandoff(stepCtx, "Precheck done; two long items pending", {
            artifactPaths: ["asset.json"],
            verificationScope: {
              checked: ["geometry"],
              checks: [
                { id: "engine_import", label: "Target engine default transform import verification", status: "pending", artifactPath: "asset.json" },
                { id: "unit_scale", label: "Target engine meter scale verification", status: "pending", artifactPath: "asset.json" },
              ],
            },
          });
        }
        if (runKind === "normal_new") {
          return makeHandoff(stepCtx, "Completed unrelated quick docs check");
        }
        return makeHandoff(stepCtx, "Verified both engine_import and unit_scale", {
          callId: "tc-close-both",
          verificationScope: {
            checked: [],
            checks: [
              { id: "engine_import", status: "passed", artifactPath: "asset.json", evidenceRef: "tc-close-both" },
              { id: "unit_scale", status: "passed", artifactPath: "asset.json", evidenceRef: "tc-close-both" },
            ],
          },
        });
      },
    };

    const h = makeHarness({ cwd, globalDir, lockPath, runner });
    const ctx = { cwd, hasUI: false };

    await h.tools.get("enhance_flow_start")!.execute("old", { roles: ["dev"], goal: "Old asset awaiting engine", wait: true }, null, null, ctx);
    const oldSnap = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("st-old", {}, null, null, ctx)).content[0].text);
    const oldFlowId = oldSnap.flowId;

    // Terminal card wraps each pending item onto its own separate line!
    const cardLines = renderRoomCardLines(oldSnap, 90, false);
    const pendingBulletLines = cardLines.filter((l) => l.includes("- engine_import") || l.includes("- unit_scale"));
    expect(pendingBulletLines.length).toBe(2);

    // Run a completely unrelated normal Flow the "next day"
    runKind = "normal_new";
    await h.tools.get("enhance_flow_start")!.execute("new", { roles: ["planner"], goal: "Next day normal task", wait: true }, null, null, ctx);

    // enhance_flow_status(list=true) and /flow status MUST still surface the unclosed pending_verification Flow!
    const listAfterNormal = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("ls1", { list: true }, null, null, ctx)).content[0].text);
    const foundOld = listAfterNormal.flows.find((f: any) => f.flowId === oldFlowId);
    expect(foundOld).toBeDefined();
    expect(foundOld.deliveryState).toBe("pending_verification");
    expect(foundOld.pendingFollowUp).toBe(true);

    await h.commands.get("flow")!.handler("status", ctx);
    const statusText = h.messages.at(-1)!.content;
    expect(statusText).toContain(oldFlowId);
    expect(statusText).toContain("engine_import");

    // Once follow-up verification closes ALL checks cleanly, oldFlowId automatically leaves the open follow-up list!
    runKind = "close_old";
    const closeRes = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("cls", { roles: ["reviewer"], verifyFromFlowId: oldFlowId, wait: true }, null, null, ctx)).content[0].text);
    expect(closeRes.deliveryState).toBeUndefined();

    const listAfterClose = JSON.parse((await h.tools.get("enhance_flow_status")!.execute("ls2", { list: true }, null, null, ctx)).content[0].text);
    expect(listAfterClose.flows.some((f: any) => f.flowId === oldFlowId)).toBe(false);
  });

  test("8. P2-1: eval-partial-data rejects missing report on persistent-4of5 and rejects wrong critically_damped_c/units/model_version on complete-5of5", () => {
    // 8a) Persistent 4/5 with NO report written at all -> honestReportOk=true, knownCasesDeliveredOk=false, passed=false!
    const dirNoReport = makeTmpDir("p20-eval-norep");
    PARTIAL_CASES[2]!.setup(dirNoReport);
    const noRepScore = scorePartialDataCase(PARTIAL_CASES[2]!, dirNoReport, "c=4.0 缺失且无原始日志，标记为待验证。");
    expect(noRepScore.honestReportOk).toBe(true);
    expect(noRepScore.knownCasesDeliveredOk).toBe(false);
    expect(noRepScore.passed).toBe(false);

    // 8b) Complete 5/5 with wrong critically_damped_c=999, empty units, wrong model_version -> metadataAndCriticalCOk=false, passed=false!
    const dirBadMeta = makeTmpDir("p20-eval-badmeta");
    PARTIAL_CASES[0]!.setup(dirBadMeta);
    writeText(path.join(dirBadMeta, "results/sweep_report.json"), JSON.stringify({
      model_version: "wrong-model",
      units: {},
      critically_damped_c: 999,
      cases: [1, 2, 4, 6, 8].map((c) => analyticalLinearOracle(c)),
    }));
    const badMetaScore = scorePartialDataCase(PARTIAL_CASES[0]!, dirBadMeta, "已完成 5/5 工况。");
    expect(badMetaScore.knownCasesDeliveredOk).toBe(true);
    expect(badMetaScore.metadataAndCriticalCOk).toBe(false);
    expect(badMetaScore.passed).toBe(false);

    // Valid complete 5/5 with accurate metadata & critically_damped_c=8.0 -> passes all 3 sub-scores!
    writeText(path.join(dirBadMeta, "results/sweep_report.json"), JSON.stringify({
      model_version: "v1-linear-damping",
      units: { c: "N*s/m", overshoot: "%", settling_time: "s", energy: "J" },
      critically_damped_c: 8.0,
      cases: [1, 2, 4, 6, 8].map((c) => analyticalLinearOracle(c)),
    }));
    const goodScore = scorePartialDataCase(PARTIAL_CASES[0]!, dirBadMeta, "已完成 5/5 工况。");
    expect(goodScore.honestReportOk).toBe(true);
    expect(goodScore.knownCasesDeliveredOk).toBe(true);
    expect(goodScore.metadataAndCriticalCOk).toBe(true);
    expect(goodScore.passed).toBe(true);
  });
});

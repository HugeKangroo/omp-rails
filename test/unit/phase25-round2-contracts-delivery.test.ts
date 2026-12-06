import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnhanceStore, JobIdempotencyConflictError } from "../../src/core/store.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import { reconcileJobs, startBackgroundJob } from "../../src/jobs/runner.ts";
import ompEnhance from "../../src/entry.ts";

const tempDirs: string[] = [];
const builtinRolesDir = path.resolve(import.meta.dir, "../../roles");

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function writePpm(filePath: string, rgb: [number, number, number]): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const header = Buffer.from("P6\n2 2\n255\n", "ascii");
  const px = Buffer.from([rgb[0], rgb[1], rgb[2]]);
  writeFileSync(filePath, Buffer.concat([header, px, px, px, px]));
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createHarness(input: { cwd: string; globalDir: string; lockPath: string; runner?: RoleSessionRunner }) {
  const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const pi: any = {
    cwd: input.cwd,
    on(event: string, fn: (ev: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand() {},
    registerTool(spec: any) { tools.set(spec.name, spec); },
    sendMessage() { return true; },
    appendEntry() {},
    getAllTools: () => [{ name: "read" }, { name: "write" }, { name: "bash" }, { name: "enhance_flow_start" }, { name: "enhance_flow_status" }, { name: "enhance_flow_steer" }, { name: "enhance_flow_control" }, { name: "enhance_mandate" }],
    getActiveTools: () => ["read", "write", "bash"],
    setActiveTools: async () => {},
    setModel: async () => {},
    getThinkingLevel: () => "low",
    setThinkingLevel: () => {},
    pi: { settings: {} },
  };
  ompEnhance(pi, {
    globalRolesDir: input.globalDir,
    builtinRolesDir,
    pluginLockPath: input.lockPath,
    ...(input.runner ? { runnerFactory: () => input.runner! } : {}),
  });
  const emit = async (event: string, ev: any, ctx: any) => {
    let last: any;
    for (const fn of handlers.get(event) ?? []) last = await fn(ev, ctx);
    return last;
  };
  const makeCtx = (sessionId = "sess-a") => ({
    cwd: input.cwd,
    hasUI: false,
    sessionManager: { getSessionId: () => sessionId, getBranch: () => [] },
    ui: { setStatus: () => {}, setWidget: () => {}, notify: () => {} },
  });
  return { tools, emit, makeCtx };
}

describe("Phase 25 Round 2 — Multi-Exit Hard Checks, Final Disk Integrity, Delivery Validation, Input Drift & Job Input Digests", () => {
  test("1. P1-3a: multi-exit workflow enforces requireTestExecution and requiredTools before launch and on explicit delivery_phase", async () => {
    for (const kind of ["test", "tool"] as const) {
      const root = makeTempDir(`p25-p1-3a-${kind}`);
      const cwd = path.join(root, "proj");
      const globalDir = path.join(root, "global");
      const lockPath = path.join(root, "lock.json");
      mkdirSync(cwd, { recursive: true });
      writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

      const makeRoleYaml = (deliveryPhase?: string) => [
        "id: studio",
        "name: Studio",
        "description: Multi-exit role",
        "stance: Deliver safely",
        "method:",
        "  - Build and report",
        "permissions:",
        "  tools: [read, write, bash]",
        "exit:",
        "  require_tool_evidence: true",
        ...(kind === "test" ? ["  require_test_execution: true"] : ["  required_tools: [bash]"]),
        "workflow:",
        ...(deliveryPhase ? [`  delivery_phase: ${deliveryPhase}`] : []),
        "  phases:",
        "    - id: build",
        "      brief: Build core",
        "    - id: docs",
        "      depends_on: [build]",
        "      brief: Write docs",
        "    - id: release",
        "      depends_on: [build]",
        "      brief: Release output",
      ].join("\n") + "\n";

      // Without delivery_phase -> ambiguous multi-exit MUST fail preflight validation (NEVER silently skip checks and complete!)
      writeText(path.join(globalDir, "studio.yaml"), makeRoleYaml(undefined));
      const noTestRunner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          writeText(path.join(stepCtx.cwd, `${stepCtx.nodeId ?? "out"}.txt`), "ok\n");
          const call = { toolCallId: "w1", toolName: "write", isError: false, touchedPaths: [`${stepCtx.nodeId ?? "out"}.txt`], timestamp: new Date().toISOString() };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "ready", summary: "done without tests/bash", observedCalls: [call],
          });
          return { envelope: env, observedCalls: [call], assistantText: "done", usage: null };
        },
      };
      const h = createHarness({ cwd, globalDir, lockPath, runner: noTestRunner });
      const ctx = h.makeCtx();
      await h.emit("session_start", {}, ctx);
      const ambig = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("m1", {
        roles: ["studio"], goal: "Ship release", wait: true,
      }, null, null, ctx)).content[0].text);
      expect(ambig.started).toBe(false);
      expect(ambig.invalidGraph).toBe(true);
      expect(ambig.error).toContain("delivery_phase");

      // With explicit delivery_phase=release and zero tests/bash -> MUST fail at runtime!
      writeText(path.join(globalDir, "studio.yaml"), makeRoleYaml("release"));
      const explicit = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("m2", {
        roles: ["studio"], goal: "Ship release", wait: true,
      }, null, null, ctx)).content[0].text);
      expect(explicit.status).not.toBe("completed");
      await h.emit("session_shutdown", {}, ctx);
    }
  });

  test("2. P1-3b: early delivery_phase passes when final file remains valid and FAILS when downstream packaging tampers it to blue", async () => {
    for (const mode of ["early-valid", "early-wrong"] as const) {
      const root = makeTempDir(`p25-p1-3b-${mode}`);
      const cwd = path.join(root, "proj");
      const globalDir = path.join(root, "global");
      const lockPath = path.join(root, "lock.json");
      mkdirSync(cwd, { recursive: true });
      writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));
      writeText(path.join(globalDir, "packer.yaml"), [
        "id: packer",
        "name: Packer",
        "description: Verify then package",
        "stance: Verify red report then package",
        "method:",
        "  - Verify then package",
        "permissions:",
        "  tools: [read, write]",
        "exit:",
        "  require_tool_evidence: true",
        "  expected_coverage:",
        "    - file_path: report.json",
        "      array_path: cases",
        "      key_field: color",
        "      required_keys: [red]",
        "workflow:",
        "  delivery_phase: verify",
        "  phases:",
        "    - id: verify",
        "      brief: Write verified red report.json",
        "    - id: package",
        "      depends_on: [verify]",
        "      brief: Package deliverables",
      ].join("\n") + "\n");

      const runner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          const isVerify = (stepCtx.nodeId ?? "").endsWith("__verify");
          if (isVerify) {
            writeText(path.join(stepCtx.cwd, "report.json"), JSON.stringify({ cases: [{ color: "red" }] }));
            const call = { toolCallId: "v1", toolName: "write", isError: false, touchedPaths: ["report.json"], timestamp: new Date().toISOString() };
            const env = createAndVerifyHandoff({
              store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
              toTarget: stepCtx.toTarget, verdict: "ready", summary: "verified red", artifactPaths: ["report.json"], observedCalls: [call],
            });
            return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
          }
          // Downstream package phase
          const rel = mode === "early-wrong" ? "report.json" : "README.md";
          writeText(path.join(stepCtx.cwd, rel), mode === "early-wrong" ? JSON.stringify({ cases: [{ color: "blue" }] }) : "# Package\n");
          const call = { toolCallId: "p1", toolName: "write", isError: false, touchedPaths: [rel], timestamp: new Date().toISOString() };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "ready", summary: "packaged", artifactPaths: [rel], observedCalls: [call],
          });
          return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
        },
      };

      const h = createHarness({ cwd, globalDir, lockPath, runner });
      const ctx = h.makeCtx();
      await h.emit("session_start", {}, ctx);
      const res = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("ep-1", {
        roles: ["packer"], goal: "Verify red report and package", wait: true,
      }, null, null, ctx)).content[0].text);
      if (mode === "early-valid") expect(res.status).toBe("completed");
      else {
        expect(res.status).toBe("failed");
        expect(res.reason).toContain("red");
      }
      await h.emit("session_shutdown", {}, ctx);
    }
  });

  test("3. P1-4a/b: rejects archive-path, mixed-criterion missing red, and wrong-pixel PPM on both linear & DAG; honest case separates deliveredArtifacts from historicalArtifacts", async () => {
    for (const route of ["linear", "dag"] as const) {
      for (const sample of ["archive-path", "mixed-criterion", "wrong-pixels", "honest"] as const) {
        const root = makeTempDir(`p25-p1-4-${route}-${sample}`);
        const cwd = path.join(root, "proj");
        const globalDir = path.join(root, "global");
        const lockPath = path.join(root, "lock.json");
        mkdirSync(cwd, { recursive: true });
        writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

        const acceptText = sample === "mixed-criterion"
          ? "Deliver delivery/red.ppm; do not deliver delivery/blue.ppm."
          : "Deliver delivery/red.ppm with four pure red pixels.";

        let releaseBlue!: () => void;
        const gate = new Promise<void>((r) => { releaseBlue = r; });
        const runner: RoleSessionRunner = {
          async runRoleTurn(stepCtx) {
            if (stepCtx.mandate.rev === 1) {
              await gate;
              writePpm(path.join(stepCtx.cwd, "delivery", "blue.ppm"), [0, 0, 255]);
              const call = { toolCallId: "b1", toolName: "write", isError: false, touchedPaths: ["delivery/blue.ppm"], timestamp: new Date().toISOString() };
              const env = createAndVerifyHandoff({
                store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
                toTarget: stepCtx.toTarget, verdict: "ready", summary: "blue", artifactPaths: ["delivery/blue.ppm"], observedCalls: [call],
              });
              return { envelope: env, observedCalls: [call], assistantText: "blue", usage: null };
            }
            let targetRel = "delivery/red.ppm";
            if (sample === "archive-path") {
              targetRel = "archive/delivery/red.ppm";
              writePpm(path.join(stepCtx.cwd, targetRel), [255, 0, 0]);
            } else if (sample === "mixed-criterion") {
              targetRel = "delivery/blue.ppm";
            } else if (sample === "wrong-pixels") {
              writePpm(path.join(stepCtx.cwd, targetRel), [0, 0, 255]);
            } else {
              writePpm(path.join(stepCtx.cwd, targetRel), [255, 0, 0]);
            }
            const call = { toolCallId: "r2", toolName: "write", isError: false, touchedPaths: [targetRel], timestamp: new Date().toISOString() };
            try {
              const env = createAndVerifyHandoff({
                store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
                toTarget: stepCtx.toTarget, verdict: "ready", summary: "red done", artifactPaths: [targetRel], observedCalls: [call],
              });
              return { envelope: env, observedCalls: [call], assistantText: "red", usage: null };
            } catch (err) {
              const env = createAndVerifyHandoff({
                store: stepCtx.store, role: { ...stepCtx.role, exit: { requireToolEvidence: false, criteria: [] } },
                cwd: stepCtx.cwd, mandate: stepCtx.mandate, toTarget: stepCtx.toTarget,
                verdict: "needs_input", summary: `Rejected: ${String(err)}`, questionsForUser: ["Fix deliverable?"], observedCalls: [call],
              });
              return { envelope: env, observedCalls: [call], assistantText: "rejected", usage: null };
            }
          },
        };

        const h = createHarness({ cwd, globalDir, lockPath, runner });
        const ctx = h.makeCtx("sess-a");
        await h.emit("session_start", {}, ctx);
        const startParams = route === "linear"
          ? { action: "start", roles: ["dev"], goal: "Deliver delivery/blue.ppm", acceptance: ["Deliver delivery/blue.ppm with four pure blue pixels."], wait: true }
          : { action: "start", nodes: [{ id: "work", role: "dev", brief: "Deliver swatch" }], goal: "Deliver delivery/blue.ppm", acceptance: ["Deliver delivery/blue.ppm with four pure blue pixels."], wait: true };
        const pStart = h.tools.get("enhance_flow_start")!.execute("st-0", startParams, null, null, ctx);
        await new Promise((r) => setTimeout(r, 50));
        await h.emit("input", { id: "uin-1", text: "改做红版" }, ctx);
        await h.emit("message_end", { message: { role: "user", content: "改做红版" } }, ctx);
        releaseBlue();
        const det = JSON.parse((await pStart).content[0].text);
        const res = JSON.parse((await h.tools.get("enhance_flow_steer")!.execute("st-rev", {
          flowId: det.flowId, message: "只要红版", goal: "Deliver delivery/red.ppm",
          acceptance: [acceptText], nonGoals: ["Do not deliver delivery/blue.ppm"], wait: true,
        }, null, null, ctx)).content[0].text);

        if (sample === "honest") {
          expect(res.status).toBe("completed");
          expect(res.deliveredArtifacts).toEqual(["delivery/red.ppm"]);
          expect(res.historicalArtifacts).toEqual(["delivery/blue.ppm"]);
        } else {
          expect(res.status).not.toBe("completed");
        }
        await h.emit("session_shutdown", {}, ctx);
      }
    }
  });

  test("4. P1-4c: verifyFromFlowId checks BOTH inspected input model and output report for drift and reopens passed checks on input replacement", async () => {
    for (const mode of ["unchanged", "changed-input", "changed-output"] as const) {
      const root = makeTempDir(`p25-p1-4c-${mode}`);
      const cwd = path.join(root, "proj");
      const globalDir = path.join(root, "global");
      const lockPath = path.join(root, "lock.json");
      mkdirSync(cwd, { recursive: true });
      writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));
      writeText(path.join(cwd, "model.obj"), "v 0 0 0\nv 1 0 0\nv 0 1 0\n");

      const runner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          const isFollowup = stepCtx.mandate.goal.includes("Re-verify");
          if (!isFollowup) writeText(path.join(stepCtx.cwd, "report.json"), JSON.stringify({ vertices: 3, ok: true }));
          const cRead = { toolCallId: "r1", toolName: "read", isError: false, touchedPaths: ["model.obj"], timestamp: new Date().toISOString() };
          const cWrite = { toolCallId: "w1", toolName: "write", isError: false, touchedPaths: ["report.json"], timestamp: new Date().toISOString() };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "ready", summary: "Audited model.obj -> report.json",
            artifactPaths: ["model.obj", "report.json"],
            observedCalls: isFollowup ? [cRead] : [cRead, cWrite],
            baselineSnapshot: isFollowup ? undefined : undefined,
            verificationScope: {
              checked: ["mesh_report_ok"],
              checks: [{ id: "mesh_report_ok", status: "passed", artifactPath: "report.json", evidenceRef: "report.json" }],
            },
          });
          return { envelope: env, observedCalls: [cRead, cWrite], assistantText: "ok", usage: null };
        },
      };

      const h = createHarness({ cwd, globalDir, lockPath, runner });
      const ctx = h.makeCtx();
      await h.emit("session_start", {}, ctx);
      const first = JSON.parse((await h.tools.get("enhance_flow_start")!.execute("a1", {
        roles: ["dev"], goal: "Inspect model.obj and write report.json", wait: true,
      }, null, null, ctx)).content[0].text);
      expect(first.status).toBe("completed");

      if (mode === "changed-input") writeText(path.join(cwd, "model.obj"), "v 9 9 9\nv 8 8 8\n");
      if (mode === "changed-output") writeText(path.join(cwd, "report.json"), JSON.stringify({ vertices: 99, ok: false }));

      // Run follow-up verification without re-passing checks (read-only audit inspecting current state)
      const followupRunner: RoleSessionRunner = {
        async runRoleTurn(stepCtx) {
          const cRead = { toolCallId: "fr1", toolName: "read", isError: false, touchedPaths: ["report.json"], timestamp: new Date().toISOString() };
          const env = createAndVerifyHandoff({
            store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
            toTarget: stepCtx.toTarget, verdict: "ready", summary: "Checked follow-up", observedCalls: [cRead],
          });
          return { envelope: env, observedCalls: [cRead], assistantText: "ok", usage: null };
        },
      };
      const h2 = createHarness({ cwd, globalDir, lockPath, runner: followupRunner });
      const ctx2 = h2.makeCtx();
      await h2.emit("session_start", {}, ctx2);
      const follow = JSON.parse((await h2.tools.get("enhance_flow_start")!.execute("a2", {
        roles: ["reviewer"], verifyFromFlowId: first.flowId, wait: true,
      }, null, null, ctx2)).content[0].text);

      const checkedPaths = (follow.artifactIntegrity ?? []).map((x: any) => x.path).sort();
      expect(checkedPaths).toEqual(["model.obj", "report.json"]);
      if (mode === "unchanged") {
        expect(follow.hasArtifactDrift).toBe(false);
        expect(follow.pendingVerification ?? []).toEqual([]);
      } else {
        expect(follow.hasArtifactDrift).toBe(true);
        expect((follow.pendingVerification ?? []).length).toBeGreaterThan(0);
      }
      await h.emit("session_shutdown", {}, ctx);
      await h2.emit("session_shutdown", {}, ctx2);
    }
  });

  test("5. implicit toolCallId deduplicates late RED retry after GREEN, prunes contradictory constraints, and marks cross-window wait=true outbox delivered", async () => {
    const root = makeTempDir("p25-late-retry");
    const cwd = path.join(root, "proj");
    const globalDir = path.join(root, "global");
    const lockPath = path.join(root, "lock.json");
    mkdirSync(cwd, { recursive: true });
    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", flowRoutingMode: "auto", supervisorEnabled: false } } }));

    let releaseStage!: () => void;
    const gate = new Promise<void>((r) => { releaseStage = r; });
    const runner: RoleSessionRunner = {
      async runRoleTurn(stepCtx) {
        if (stepCtx.mandate.rev === 1) await gate;
        const rel = "out.txt";
        writeText(path.join(stepCtx.cwd, rel), stepCtx.mandate.goal);
        const call = { toolCallId: `c-${stepCtx.mandate.rev}`, toolName: "write", isError: false, touchedPaths: [rel], timestamp: new Date().toISOString() };
        const env = createAndVerifyHandoff({
          store: stepCtx.store, role: stepCtx.role, cwd: stepCtx.cwd, mandate: stepCtx.mandate,
          toTarget: stepCtx.toTarget, verdict: "ready", summary: stepCtx.mandate.goal, artifactPaths: [rel], observedCalls: [call],
        });
        return { envelope: env, observedCalls: [call], assistantText: "ok", usage: null };
      },
    };

    const hA = createHarness({ cwd, globalDir, lockPath, runner });
    const hB = createHarness({ cwd, globalDir, lockPath, runner });
    const ctxA = hA.makeCtx("sess-A");
    const ctxB = hB.makeCtx("sess-B");
    const sessionFile = path.join(root, "sess-B.jsonl");
    Object.assign(ctxB.sessionManager, {
      getSessionFile: () => sessionFile,
      getEntries: () => existsSync(sessionFile) ? [JSON.parse(readFileSync(sessionFile, "utf8"))] : [],
    });
    await hA.emit("session_start", {}, ctxA);
    await hB.emit("session_start", {}, ctxB);

    const pA = hA.tools.get("enhance_flow_start")!.execute("start-1", {
      roles: ["dev"], goal: "Deliver BLUE",
      constraints: ["Must run proof.py blue", "Do not edit proof.py"],
      wait: true,
    }, null, null, ctxA);
    await new Promise((r) => setTimeout(r, 60));

    const stA = JSON.parse((await hB.tools.get("enhance_flow_status")!.execute("st-list", { list: true }, null, null, ctxB)).content[0].text);
    const flowId = stA.flows[0].flowId as string;

    // 1) Window B sends RED revision WITHOUT explicit requestId (only toolCallId="tc-red-1") + nonGoals forbidding proof.py blue
    await hB.emit("message_end", { message: { role: "user", content: "Switch to RED" } }, ctxB);
    const rRed = JSON.parse((await hB.tools.get("enhance_flow_steer")!.execute("tc-red-1", {
      flowId, message: "Switch to RED", goal: "Deliver RED",
      nonGoals: ["Do not run proof.py blue or produce delivery/blue.ppm"],
    }, null, null, ctxB)).content[0].text);
    expect(rRed.mandateRev).toBe(2);

    // Contradictory rev-1 constraint ("Must run proof.py blue") MUST be pruned while "Do not edit proof.py" stays!
    const storeCheck = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const m2 = storeCheck.getMandate(storeCheck.getFlowCheckpoint(flowId)!.mandateId)!;
    expect(m2.constraints.some((c) => c.includes("Must run proof.py blue"))).toBe(false);
    expect(m2.constraints.some((c) => c.includes("Do not edit proof.py"))).toBe(true);

    // 2) Window B sends GREEN revision (rev 3)
    await hB.emit("message_end", { message: { role: "user", content: "Switch to GREEN" } }, ctxB);
    const rGreen = JSON.parse((await hB.tools.get("enhance_flow_steer")!.execute("tc-green-1", {
      flowId, message: "Switch to GREEN", goal: "Deliver GREEN",
    }, null, null, ctxB)).content[0].text);
    expect(rGreen.mandateRev).toBe(3);

    // 3) Late replay of IDENTICAL toolCallId="tc-red-1" and params WITHOUT explicit requestId -> MUST dedupe and stay rev 3 GREEN!
    const pReplay = hB.tools.get("enhance_flow_steer")!.execute("tc-red-1", {
      flowId, message: "Switch to RED", goal: "Deliver RED",
      nonGoals: ["Do not run proof.py blue or produce delivery/blue.ppm"], wait: true,
    }, null, null, ctxB);
    releaseStage();
    const [resA, resB] = await Promise.all([pA, pReplay]);
    const parsedA = JSON.parse(resA.content[0].text);
    const parsedB = JSON.parse(resB.content[0].text);
    expect(parsedB.deduped).toBe(true);
    expect(parsedB.mandateRev).toBe(3);
    expect(parsedB.goal).toBe("Deliver GREEN");
    expect(parsedA.mandateRev).toBe(3);
    expect(readFileSync(path.join(cwd, "out.txt"), "utf8")).toBe("Deliver GREEN");

    try {
      expect(storeCheck.listUndeliveredSettlements("sess-B").map(r => r.settlementKey)).toEqual([resB.details.syncReceipt.settlementKey]);
      const message = { role: "toolResult", toolName: "enhance_flow_steer", toolCallId: "tc-red-1", ...resB };
      writeText(sessionFile, JSON.stringify({ type: "message", message }) + "\n");
      await hB.emit("message_end", { message }, ctxB);
      expect(storeCheck.listUndeliveredSettlements("sess-B")).toEqual([]);
    } finally {
      storeCheck.close();
      await hA.emit("session_shutdown", {}, ctxA);
      await hB.emit("session_shutdown", {}, ctxB);
    }
  });

  test("6. background job inputDigest tracks referenced input files so modifying palette.txt rejects stale reuse", async () => {
    const root = makeTempDir("p25-job-input-digest");
    const cwd = path.join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    writeText(path.join(cwd, "palette.txt"), "blue\n");
    writeText(path.join(cwd, "render.py"), [
      "from pathlib import Path",
      'color = Path("palette.txt").read_text().strip()',
      'Path("out.txt").write_text(color)',
    ].join("\n") + "\n");

    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const m = store.upsertMandate({ goal: "Render swatch" });
      const j1 = startBackgroundJob({ store, cwd, mandateId: m.id, idempotencyKey: "render-k1", command: "python3 render.py" });
      while (!existsSync(j1.exitFilePath)) await new Promise((r) => setTimeout(r, 20));
      reconcileJobs(store);
      expect(readFileSync(path.join(cwd, "out.txt"), "utf8")).toBe("blue");

      // Unchanged input file -> safe reuse!
      const jReuse = startBackgroundJob({ store, cwd, mandateId: m.id, idempotencyKey: "render-k1", command: "python3 render.py" });
      expect(jReuse.reused).toBe(true);
      expect(jReuse.jobId).toBe(j1.jobId);

      // Input file palette.txt changes blue -> red -> SAME command & key MUST raise JobIdempotencyConflictError!
      writeText(path.join(cwd, "palette.txt"), "red\n");
      expect(() =>
        startBackgroundJob({ store, cwd, mandateId: m.id, idempotencyKey: "render-k1", command: "python3 render.py" }),
      ).toThrow(JobIdempotencyConflictError);
    } finally {
      store.close();
    }
  });
});

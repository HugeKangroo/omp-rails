import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeSnapshotFingerprint, snapshotWorkspace } from "../../src/core/fs.ts";
import { checkToolCallAllowed, resolveRoleActiveTools } from "../../src/core/policy.ts";
import {
  DEFAULT_ENHANCE_SETTINGS,
  isBrainRole,
  isVisionSpecialistRole,
  loadEnhanceSettingsWithSources,
} from "../../src/core/settings.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { ObservedToolCall, RoleSpec } from "../../src/core/types.ts";
import ompEnhance from "../../src/entry.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { computeDownstreamObligations, snapshotReferencedRoles } from "../../src/flow/executor-gate.ts";
import { compileExperimentLoop, compileInterrogateGraph, compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { createInitialFlowState } from "../../src/flow/machine.ts";
import { executeRoleStep } from "../../src/flow/orchestrator.ts";
import { formatRuntimeVisionHint, renderConditioningBlock } from "../../src/roles/conditioning.ts";
import {
  cloneRoleSpec,
  discoverRoles,
  hasBuiltinRole,
  listAvailableBuiltinPacks,
  listDefaultActiveRoles,
  listUserVisibleRoles,
  parseRoleYaml,
  serializeRoleYaml,
} from "../../src/roles/loader.ts";
import { buildTaskPreviewLines, compactTaskStatus, describeFlowStatusAndAction } from "../../src/ui/flow-graph-view.ts";
import { roleGroupBadge, stripRoleDraft } from "../../src/ui/role-studio.ts";

const tempDirs: string[] = [];
const builtinRolesDir = path.resolve(import.meta.dir, "..", "..", "roles");

function tempDir(prefix = "omp-p37-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 37: Universal Default Primitives × Opt-In Role Packs × Outer-Flow Decoupling", () => {
  test("T1: default universal base stays domain-agnostic with enabledPacks=[] and activates specialized packs cleanly", () => {
    const root = tempDir();
    const cwd = path.join(root, "ws");
    const globalDir = path.join(root, "global-roles");
    const lockPath = path.join(root, "omp-plugins.lock.json");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(globalDir, { recursive: true });

    // Custom project role should always appear in default active pool
    writeText(
      path.join(cwd, ".omp", "roles", "inventory-clerk.yaml"),
      [
        "id: inventory-clerk",
        "name: 仓管核对员",
        "description: 核对仓库出入库台账",
        "stance: 核实原始单据",
        "method:",
        "  - 对照出入库台账核验",
        "exit:",
        "  require_tool_evidence: true",
        "  criteria:",
        "    - 账实一致",
      ].join("\n"),
    );

    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir });
    const packs = listAvailableBuiltinPacks(roles);
    expect(packs.map((p) => p.pack)).toEqual(["ml-algo", "optimizer", "software"]);
    expect(packs.find((p) => p.pack === "software")!.roles.map((r) => r.id)).toEqual(["dev", "qa"]);
    expect(packs.find((p) => p.pack === "ml-algo")!.roles.map((r) => r.id)).toEqual(["algo"]);
    expect(packs.find((p) => p.pack === "optimizer")!.roles.map((r) => r.id)).toEqual(["optimizer"]);

    // Default enabledPacks=[] -> universal core + custom role ONLY (excludes dev/qa/algo/optimizer/supervisor)
    const defaultActive = listDefaultActiveRoles(roles, DEFAULT_ENHANCE_SETTINGS.enabledPacks);
    expect(defaultActive.map((r) => r.id)).toEqual([
      "coordinator",
      "planner",
      "reviewer",
      "verifier",
      "vision",
      "worker",
      "inventory-clerk",
    ]);

    const coord = roles.get("coordinator")!;
    const blockDefault = renderConditioningBlock({
      role: coord,
      availableRoles: [...roles.values()],
      enabledPacks: [],
    });
    expect(blockDefault).toContain("## Available Specialists (Universal Primitives × Project Context/Skills)");
    for (const id of ["- planner (", "- reviewer (", "- verifier (", "- vision (", "- worker (", "- inventory-clerk ("]) {
      expect(blockDefault).toContain(id);
    }
    for (const packedId of ["- dev (", "- qa (", "- algo (", "- optimizer ("]) {
      expect(blockDefault).not.toContain(packedId);
    }
    expect(blockDefault).toContain("Optional specialized role packs");
    expect(blockDefault).toContain("software (dev, qa)");
    expect(blockDefault).toContain("ml-algo (algo)");
    expect(blockDefault).toContain("optimizer (optimizer)");

    // Settings loader accepts comma-separated string in global lockfile & array in project overrides with provenance
    writeText(
      lockPath,
      JSON.stringify({ settings: { "omp-enhance": { enabledPacks: "software, ml-algo" } } }),
    );
    const loadedGlobal = loadEnhanceSettingsWithSources({ cwd, pluginLockPath: lockPath });
    expect(loadedGlobal.settings.enabledPacks).toEqual(["software", "ml-algo"]);
    expect(loadedGlobal.sources.enabledPacks.layer).toBe("global");

    const blockWithPacks = renderConditioningBlock({
      role: coord,
      availableRoles: [...roles.values()],
      enabledPacks: loadedGlobal.settings.enabledPacks,
    });
    expect(blockWithPacks).toContain("- dev [pack:software] (");
    expect(blockWithPacks).toContain("- qa [pack:software] (");
    expect(blockWithPacks).toContain("- algo [pack:ml-algo] (");
    expect(blockWithPacks).not.toContain("- optimizer [pack:optimizer] (");
    expect(blockWithPacks).toContain("optimizer (optimizer)");
    expect(blockWithPacks).not.toContain("software (dev, qa)");

    // Project override replaces enabledPacks using array form
    writeText(
      path.join(cwd, ".omp", "plugin-overrides.json"),
      JSON.stringify({ settings: { "omp-enhance": { enabledPacks: ["optimizer"] } } }),
    );
    const loadedProject = loadEnhanceSettingsWithSources({ cwd, pluginLockPath: lockPath });
    expect(loadedProject.settings.enabledPacks).toEqual(["optimizer"]);
    expect(loadedProject.sources.enabledPacks.layer).toBe("project");
  });

  test("T2: on-demand pack invocation, built-in protection, clone-to-custom, lossless stripRoleDraft, and CLI /role list + /coord status", async () => {
    const root = tempDir();
    const cwd = path.join(root, "ws");
    const globalDir = path.join(root, "global-roles");
    const lockPath = path.join(root, "omp-plugins.lock.json");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(globalDir, { recursive: true });

    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir });

    // All 11 built-ins (universal + packs + supervisor) are protected from deletion
    for (const id of ["coordinator", "planner", "reviewer", "verifier", "vision", "worker", "dev", "qa", "algo", "optimizer", "supervisor"]) {
      expect(hasBuiltinRole(id, builtinRolesDir)).toBe(true);
      expect(roles.get(id)?.source).toBe("builtin");
    }

    // Even with enabledPacks=[], explicit dispatch of pack roles compiles cleanly
    const swSpec = compileLinearChain([roles.get("dev")!, roles.get("qa")!], "Fix bug and verify");
    expect(validateFlowGraph({ spec: swSpec, roles, isGitRepo: false }).ok).toBe(true);
    const optSpec = compileLinearChain([roles.get("optimizer")!], "Tune backtest parameters");
    expect(validateFlowGraph({ spec: optSpec, roles, isGitRepo: false }).ok).toBe(true);

    // Cloning optimizer -> quant-opt strips pack so it becomes an independent custom role
    const optimizer = roles.get("optimizer")!;
    expect(optimizer.pack).toBe("optimizer");
    const cloned = cloneRoleSpec({
      sourceRole: optimizer,
      newId: "quant-opt",
      description: "量化策略参数优化专员",
      targetDir: path.join(cwd, ".omp", "roles"),
      globalRolesDir: globalDir,
    });
    expect(cloned.role.pack).toBeUndefined();
    expect(cloned.role.source).toBe("project");
    expect(cloned.role.exit.requireCommandVerification).toBe(true);
    expect(cloned.role.workflow?.phases.map((p) => p.id)).toEqual(["baseline", "lock_scorer", "iterate", "verify"]);
    expect(roleGroupBadge(cloned.role, builtinRolesDir)).toBe("[自定义]");
    expect(roleGroupBadge(optimizer, builtinRolesDir)).toBe("[特化:optimizer]");
    expect(roleGroupBadge(roles.get("worker")!, builtinRolesDir)).toBe("[通用默认]");
    expect(roleGroupBadge(roles.get("coordinator")!, builtinRolesDir)).toBe("[总控入口]");

    // stripRoleDraft + serializeRoleYaml + parseRoleYaml preserves pack, tier, requireCommandVerification, checks, coverage, contracts, workflow
    const richRole: RoleSpec = {
      ...optimizer,
      exit: {
        ...optimizer.exit,
        requiredChecks: ["python3 opt_work/scorer.py"],
        expectedCoverage: [{ filePath: "opt_work/cases.json", keyField: "id", requiredKeys: ["a", "b"] }],
        evidenceContracts: [{ filePath: "opt_work/summary.json", expectedCountField: "expected", actualCountField: "actual" }],
      },
    };
    const yaml = serializeRoleYaml(stripRoleDraft(richRole));
    const parsed = parseRoleYaml(yaml, "project", path.join(cwd, ".omp", "roles", "optimizer.yaml"));
    expect(parsed.pack).toBe("optimizer");
    expect(parsed.tier).toBe("worker");
    expect(parsed.exit.requireCommandVerification).toBe(true);
    expect(parsed.exit.requiredChecks).toEqual(["python3 opt_work/scorer.py"]);
    expect(parsed.exit.expectedCoverage).toEqual(richRole.exit.expectedCoverage);
    expect(parsed.exit.evidenceContracts).toEqual(richRole.exit.evidenceContracts);
    expect(parsed.workflow?.phases.map((p) => p.id)).toEqual(["baseline", "lock_scorer", "iterate", "verify"]);

    // Verify /role list and /coord status display layered badges and enabledPacks cleanly
    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    const messages: string[] = [];
    const pi = {
      cwd,
      registerCommand(name: string, def: any) { commands.set(name, def); },
      registerTool() {},
      on() {},
      sendMessage(msg: any) { messages.push(String(msg?.content ?? "")); },
      getAllTools: () => [{ name: "read" }, { name: "bash" }],
      getActiveTools: () => ["read", "bash"],
      async setActiveTools() {},
      getThinkingLevel: () => "off",
      pi: { settings: {} },
    };
    ompEnhance(pi, { globalRolesDir: globalDir, builtinRolesDir, pluginLockPath: lockPath });
    const ctx = { cwd, hasUI: false, ui: { notify() {}, setStatus() {} } };

    await commands.get("role")!.handler("list", ctx);
    const listOut = messages.at(-1)!;
    expect(listOut).toContain("默认池: 纯通用底座");
    expect(listOut).toContain("coordinator [总控入口]");
    expect(listOut).toContain("worker [通用默认]");
    expect(listOut).toContain("verifier [通用默认]");
    expect(listOut).toContain("qa [特化:software]");
    expect(listOut).toContain("optimizer [特化:optimizer]");
    expect(listOut).toContain("quant-opt [自定义]");

    await commands.get("coord")!.handler("status", ctx);
    const statusOut = messages.at(-1)!;
    expect(statusOut).toContain("特化包=无(纯通用默认)");

    writeText(lockPath, JSON.stringify({ settings: { "omp-enhance": { enabledPacks: "software" } } }));
    await commands.get("coord")!.handler("status", ctx);
    expect(messages.at(-1)!).toContain("特化包=software");
  });

  test("T3: universal verifier enforces require_command_verification on a non-software domain task (CSV stock check)", async () => {
    const root = tempDir();
    const cwd = path.join(root, "warehouse");
    const globalDir = path.join(root, "global-roles");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(globalDir, { recursive: true });

    writeText(path.join(cwd, "stock.csv"), "sku,qty\nA1,40\nB2,60\n");
    writeText(
      path.join(cwd, "verify_stock.py"),
      [
        "import csv, sys",
        "with open('stock.csv') as f:",
        "    total = sum(int(r['qty']) for r in csv.DictReader(f))",
        "print(f'total={total}')",
        "sys.exit(0 if total == 100 else 1)",
      ].join("\n"),
    );

    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir });
    const verifier = roles.get("verifier")!;
    expect(verifier.exit.requireCommandVerification).toBe(true);
    expect(verifier.permissions.writable).toEqual([]);
    expect(verifier.permissions.protected).toEqual(["**"]);

    // Verifier permits bash and read, blocks direct file mutation tools
    const activeTools = resolveRoleActiveTools(verifier, ["read", "grep", "bash", "write", "edit", "apply_patch"], "stage");
    expect(activeTools).toContain("bash");
    expect(activeTools).toContain("read");
    expect(activeTools).not.toContain("write");
    expect(activeTools).not.toContain("edit");
    expect(activeTools).not.toContain("apply_patch");
    expect(checkToolCallAllowed(cwd, verifier, { toolName: "bash", input: { command: "python3 verify_stock.py" } }, roles, "stage")).toEqual({ block: false });
    expect(checkToolCallAllowed(cwd, verifier, { toolName: "write", input: { path: "stock.csv", content: "hack" } }, roles, "stage").block).toBe(true);

    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({
        goal: "核对仓库 stock.csv 总库存是否严格等于 100",
        constraints: ["只读核验，不改动原始台账"],
        acceptance: ["运行 python3 verify_stock.py 返回 0 且 total=100"],
      });
      const now = "2026-12-03T00:00:00.000Z";
      const fp1 = computeSnapshotFingerprint(snapshotWorkspace(cwd));
      const readCall: ObservedToolCall = {
        toolCallId: "c-read", toolName: "read", summary: "read stock.csv", isError: false, touchedPaths: ["stock.csv"], stageId: "st-1", timestamp: now,
      };

      // (a) Read-only without shell verification -> rejected
      expect(() =>
        createAndVerifyHandoff({
          store, role: verifier, cwd, mandate, stageId: "st-1", verdict: "ready",
          summary: "Checked by eye", observedCalls: [readCall],
        }),
      ).toThrow(/required verification tool.*bash|without a completed zero-exit verification command/i);

      // (b) Trivial shell command (ls / echo ok) -> rejected
      const trivialCall: ObservedToolCall = {
        toolCallId: "c-ls", toolName: "bash", summary: "bash ls", command: "ls && echo ok",
        exitCode: 0, outputSnippet: "stock.csv\nok", isError: false, touchedPaths: [], testedTreeFingerprint: fp1, stageId: "st-1", timestamp: now,
      };
      expect(() =>
        createAndVerifyHandoff({
          store, role: verifier, cwd, mandate, stageId: "st-1", verdict: "ready",
          summary: "Ran ls", observedCalls: [readCall, trivialCall],
        }),
      ).toThrow(/without a completed zero-exit verification command/);

      // (c) Masked exit status (|| true, pipe without pipefail, background launch) -> rejected
      const maskedOrTrue: ObservedToolCall = {
        toolCallId: "c-mask1", toolName: "bash", summary: "bash python3 verify_stock.py || true",
        command: "python3 verify_stock.py || true", exitCode: 0, outputSnippet: "total=99",
        isError: false, touchedPaths: [], testedTreeFingerprint: fp1, stageId: "st-1", timestamp: now,
      };
      expect(() =>
        createAndVerifyHandoff({
          store, role: verifier, cwd, mandate, stageId: "st-1", verdict: "ready",
          summary: "Masked || true", observedCalls: [readCall, maskedOrTrue],
        }),
      ).toThrow(/unverifiable|masked/);

      const maskedPipe: ObservedToolCall = {
        toolCallId: "c-mask2", toolName: "bash", summary: "bash python3 verify_stock.py | tail -n 1",
        command: "python3 verify_stock.py | tail -n 1", exitCode: 0, outputSnippet: "total=100",
        isError: false, touchedPaths: [], testedTreeFingerprint: fp1, stageId: "st-1", timestamp: now,
      };
      expect(() =>
        createAndVerifyHandoff({
          store, role: verifier, cwd, mandate, stageId: "st-1", verdict: "ready",
          summary: "Masked pipe", observedCalls: [readCall, maskedPipe],
        }),
      ).toThrow(/unverifiable|masked/);

      // (d) Failing command (exit=1) -> rejected both alone and even when paired with an earlier zero-exit bash call
      const failedCall: ObservedToolCall = {
        toolCallId: "c-fail", toolName: "bash", summary: "bash python3 verify_stock.py",
        command: "python3 verify_stock.py", exitCode: 1, outputSnippet: "total=90",
        isError: true, touchedPaths: [], testedTreeFingerprint: fp1, stageId: "st-1", timestamp: now,
      };
      expect(() =>
        createAndVerifyHandoff({
          store, role: verifier, cwd, mandate, stageId: "st-1", verdict: "ready",
          summary: "Failed run alone", observedCalls: [readCall, failedCall],
        }),
      ).toThrow(/required verification tool.*bash|failing or unverifiable verification command/i);
      expect(() =>
        createAndVerifyHandoff({
          store, role: verifier, cwd, mandate, stageId: "st-1", verdict: "ready",
          summary: "Failed run with prior ls", observedCalls: [readCall, trivialCall, failedCall],
        }),
      ).toThrow(/failing or unverifiable verification command/);

      // (e) Clean zero-exit python3 verify_stock.py on current tree -> PASSES and records verificationEvidence
      const passCall: ObservedToolCall = {
        toolCallId: "c-pass", toolName: "bash", summary: "bash python3 verify_stock.py",
        command: "python3 verify_stock.py", exitCode: 0, outputSnippet: "total=100",
        isError: false, touchedPaths: [], testedTreeFingerprint: fp1, stageId: "st-1", timestamp: now,
      };
      const verified = createAndVerifyHandoff({
        store, role: verifier, cwd, mandate, stageId: "st-1", verdict: "ready",
        summary: "Stock verified at total=100", observedCalls: [readCall, passCall],
      });
      expect(verified.verdict).toBe("ready");
      expect(verified.verificationEvidence).toHaveLength(1);
      expect(verified.verificationEvidence![0]).toMatchObject({
        command: "python3 verify_stock.py",
        exitCode: 0,
        testedTreeFingerprint: fp1,
        toolCallId: "c-pass",
      });

      // (f) Mutating workspace after the run invalidates fp1 (stale tree rejected!)
      writeText(path.join(cwd, "stock.csv"), "sku,qty\nA1,40\nB2,55\n");
      expect(() =>
        createAndVerifyHandoff({
          store, role: verifier, cwd, mandate, stageId: "st-1", verdict: "ready",
          summary: "Stale run", observedCalls: [readCall, passCall],
        }),
      ).toThrow(/workspace changed after the last verified verification command execution/);

      // (g) executeRoleStep must NOT tell bash-capable read-only verifier to avoid shell execution
      let capturedPrompt = "";
      await executeRoleStep({
        store, cwd, role: verifier, mandate, stageId: "st-verify-1", upstreamHandoff: null, toTarget: "user",
        runner: {
          async runRoleTurn(stepCtx) {
            capturedPrompt = stepCtx.taskPrompt;
            const fpNow = computeSnapshotFingerprint(snapshotWorkspace(cwd));
            const evCall: ObservedToolCall = {
              toolCallId: "c-step", toolName: "bash", summary: "bash python3 verify_stock.py",
              command: "python3 verify_stock.py", exitCode: 0, outputSnippet: "total=100",
              isError: false, touchedPaths: [], testedTreeFingerprint: fpNow, stageId: stepCtx.stageId, timestamp: now,
            };
            const ho = createAndVerifyHandoff({
              store, role: verifier, cwd, mandate, stageId: stepCtx.stageId, verdict: "ready",
              summary: "Verified via step", observedCalls: [evCall],
            });
            return { envelope: ho, observedCalls: [evCall], assistantText: "done", usage: null };
          },
        },
      });
      expect(capturedPrompt.length).toBeGreaterThan(0);
      expect(capturedPrompt).not.toContain("do NOT attempt shell execution");
    } finally {
      store.close();
    }
  });

  test("T4: outer Flow engine & presets have zero role-ID hardcoding and optimizer 4-phase scorer-locked workflow runs end-to-end", async () => {
    const root = tempDir();
    const cwd = path.join(root, "opt-ws");
    const globalDir = path.join(root, "global-roles");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(globalDir, { recursive: true });

    const roles = discoverRoles({ cwd, globalRolesDir: globalDir, builtinRolesDir });

    // 1) Structural isBrainRole + explicit tier override + custom @vision detection
    const customArch: RoleSpec = {
      id: "arch-counsel", name: "Arch", description: "Read-only architect", stance: "s", method: ["m"],
      permissions: { capabilities: ["fs_read"], writable: [], protected: ["**"] },
      exit: { requireToolEvidence: true, criteria: [] }, source: "project", filePath: "/tmp/arch.yaml", contentSha256: "a",
    };
    const customWorkerOverride: RoleSpec = { ...customArch, id: "fast-ro", tier: "worker" };
    const customBrainWriter: RoleSpec = {
      id: "lead-writer", name: "Lead", description: "Brain writer", tier: "brain", stance: "s", method: ["m"],
      permissions: {}, exit: { requireToolEvidence: false, criteria: [] }, source: "project", filePath: "/tmp/lead.yaml", contentSha256: "b",
    };
    const customVision: RoleSpec = {
      id: "frame-eye", name: "Frame Eye", description: "Custom vision inspector", model: "@vision", stance: "s", method: ["m"],
      permissions: { tools: ["read", "glob"], writable: [], protected: ["**"] },
      exit: { requireToolEvidence: true, criteria: [] }, source: "project", filePath: "/tmp/eye.yaml", contentSha256: "c",
    };

    expect(isBrainRole(customArch)).toBe(true);
    expect(isBrainRole(customWorkerOverride)).toBe(false);
    expect(isBrainRole(customBrainWriter)).toBe(true);
    expect(isBrainRole(roles.get("verifier")!)).toBe(false);
    expect(isBrainRole(roles.get("worker")!)).toBe(false);
    expect(isBrainRole(roles.get("planner")!)).toBe(true);
    expect(isBrainRole(roles.get("reviewer")!)).toBe(true);
    expect(isVisionSpecialistRole(customVision)).toBe(true);
    expect(isBrainRole(customVision)).toBe(false);
    expect(formatRuntimeVisionHint(false, customVision)).toContain("do NOT self-delegate");
    expect(formatRuntimeVisionHint(false, roles.get("worker")!)).toContain('toTarget="vision"');

    // 2) compileInterrogateGraph defaults to universal verifier with read+bash narrowed tools, while keeping explicit qa support
    const intSpec = compileInterrogateGraph({ goal: "Verify claims independently", rolesMap: roles });
    const verifyNode = intSpec.nodes.find((n) => n.id === "verifier")!;
    expect(verifyNode.role).toBe("verifier");
    expect(verifyNode.writableScope).toEqual([]);
    expect(verifyNode.tools).toContain("bash");
    expect(verifyNode.tools).not.toContain("write");
    expect(verifyNode.tools).not.toContain("edit");
    expect(validateFlowGraph({ spec: intSpec, roles, isGitRepo: false }).ok).toBe(true);

    const intQaSpec = compileInterrogateGraph({ goal: "Verify with qa", defaultRole: "qa", rolesMap: roles });
    expect(intQaSpec.nodes.find((n) => n.id === "verifier")!.role).toBe("qa");
    expect(intQaSpec.nodes.find((n) => n.id === "verifier")!.tools).toContain("bash");

    // 3) compileExperimentLoop defaults to lightweight universal worker (no forced 5-phase algo_work/ expansion)
    const expSpec = compileExperimentLoop({
      goal: "Tune query latency",
      workerBrief: "Optimize SQL query plan",
      scorerCommand: "python3 bench.py",
    });
    expect(expSpec.nodes[0]!.role).toBe("worker");
    expect(expSpec.nodes[0]!.id).toBe("worker");
    expect(expSpec.nodes).toHaveLength(2);
    expect(validateFlowGraph({ spec: expSpec, roles, isGitRepo: false }).ok).toBe(true);

    // 4) computeDownstreamObligations reads structural properties of custom roles (no hardcoded "reviewer"/"qa")
    const customRoles = new Map<string, RoleSpec>([...roles, [customArch.id, customArch]]);
    const customChain = compileLinearChain([roles.get("worker")!, customArch], "Produce & audit report");
    const customVal = validateFlowGraph({ spec: customChain, roles: customRoles, isGitRepo: false });
    expect(customVal.ok).toBe(true);
    const st = createInitialFlowState({
      flowId: "f-custom-ob", mandateId: "m-1", cwd, spec: customChain, validation: customVal,
      roleSnapshots: snapshotReferencedRoles(customChain, customRoles), nowIso: "2026-12-03T00:00:00.000Z",
    });
    const obligations = computeDownstreamObligations(st, customChain.nodes[0]!.id);
    expect(obligations.some((line) => line.includes('node "arch-counsel" (arch-counsel)'))).toBe(true);

    // 5) optimizer 4-phase scorer-locked workflow runs end-to-end and physically protects opt_work/scorer.py during iterate
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({
        goal: "使用通用评分闭环将回测得分从 0.50 提升到 >= 0.80",
        constraints: ["迭代期不得篡改评分器 opt_work/scorer.py"],
        acceptance: ["产出 opt_work/REPORT.md 与 opt_work/ledger.jsonl 并通过评分命令复核"],
      });
      const optSpec = compileLinearChain([roles.get("optimizer")!], mandate.goal);
      const optValidation = validateFlowGraph({ spec: optSpec, roles, isGitRepo: false });
      expect(optValidation.ok).toBe(true);
      const phasesSeen: string[] = [];
      let scorerTamperBlocked = false;

      const res = await executeFlowGraph({
        flowId: "flow-opt-p37", store, cwd, mandate, spec: optSpec, validation: optValidation, roles,
        runner: {
          async runRoleTurn(stepCtx) {
            const phaseId = (stepCtx.nodeId ?? "").split("__").pop() ?? "unknown";
            const ts = "2026-12-03T00:00:00.000Z";
            phasesSeen.push(phaseId);
            const calls: ObservedToolCall[] = [];
            if (phaseId === "baseline") {
              writeText(path.join(cwd, "opt_work", "baseline.json"), JSON.stringify({ score: 0.50 }));
              calls.push({ toolCallId: `w-${phaseId}`, toolName: "write", summary: "write opt_work/baseline.json", isError: false, touchedPaths: ["opt_work/baseline.json"], stageId: stepCtx.stageId, timestamp: ts });
            } else if (phaseId === "lock_scorer") {
              writeText(path.join(cwd, "opt_work", "scorer.py"), "print('score=0.85')\n");
              writeText(path.join(cwd, "opt_work", "cases.json"), JSON.stringify([{ id: "c1" }]));
              calls.push({ toolCallId: `w-${phaseId}`, toolName: "write", summary: "write opt_work/scorer.py", isError: false, touchedPaths: ["opt_work/scorer.py", "opt_work/cases.json"], stageId: stepCtx.stageId, timestamp: ts });
            } else if (phaseId === "iterate") {
              // Verify lock_protected physically blocks mutating opt_work/scorer.py during iterate!
              const tamper = checkToolCallAllowed(cwd, stepCtx.role, { toolName: "write", input: { path: "opt_work/scorer.py", content: "print('score=1.0')" } }, roles, "stage");
              scorerTamperBlocked = tamper.block;
              writeText(path.join(cwd, "opt_work", "ledger.jsonl"), JSON.stringify({ exp: 1, score: 0.85, status: "keep" }) + "\n");
              calls.push({ toolCallId: `w-${phaseId}`, toolName: "write", summary: "write opt_work/ledger.jsonl", isError: false, touchedPaths: ["opt_work/ledger.jsonl"], stageId: stepCtx.stageId, timestamp: ts });
            } else if (phaseId === "verify") {
              writeText(path.join(cwd, "opt_work", "REPORT.md"), "# Optimization Report\nBaseline 0.50 -> Best 0.85\n");
              calls.push({ toolCallId: `w-${phaseId}`, toolName: "write", summary: "write opt_work/REPORT.md", isError: false, touchedPaths: ["opt_work/REPORT.md"], stageId: stepCtx.stageId, timestamp: ts });
              const fpAfter = computeSnapshotFingerprint(snapshotWorkspace(cwd));
              calls.push({
                toolCallId: `b-${phaseId}`, toolName: "bash", summary: "bash python3 opt_work/scorer.py",
                command: "python3 opt_work/scorer.py", exitCode: 0, outputSnippet: "score=0.85",
                isError: false, touchedPaths: [], testedTreeFingerprint: fpAfter, stageId: stepCtx.stageId, timestamp: ts,
              });
            }
            const ho = createAndVerifyHandoff({
              store, role: stepCtx.role, cwd, mandate, stageId: stepCtx.stageId, verdict: "ready",
              summary: `Completed ${phaseId}`, observedCalls: calls,
              baselineSnapshot: stepCtx.beforeSnapshot,
              isFinalContractStage: stepCtx.isFinalContractStage,
            });
            return { envelope: ho, observedCalls: calls, assistantText: `done ${phaseId}`, usage: null };
          },
        },
      });

      expect(res.status).toBe("completed");
      expect(phasesSeen).toEqual(["baseline", "lock_scorer", "iterate", "verify"]);
      expect(scorerTamperBlocked).toBe(true);
    } finally {
      store.close();
    }
  });

  test("T5: describeFlowStatusAndAction provides single-source-of-truth parity across /flow TUI preview and /flow status", () => {
    const cases: Array<{
      name: string;
      status: any;
      resumable?: boolean;
      pendingVerification?: string[];
      questionsForUser?: string[];
      remoteOwnerPid?: number | null;
      rejectedAudit?: boolean;
      expectShort: string;
      expectActionSub: string;
    }> = [
      { name: "running local", status: "running", expectShort: "运行中", expectActionSub: "后台执行中" },
      { name: "running remote", status: "running", remoteOwnerPid: 4242, expectShort: "外窗运行", expectActionSub: "pid=4242" },
      { name: "waiting_input", status: "waiting_input", resumable: true, questionsForUser: ["选方案A还是B？"], expectShort: "待确认", expectActionSub: "选方案A还是B？" },
      { name: "interrupted", status: "interrupted", resumable: true, expectShort: "中断", expectActionSub: "/coord 续跑" },
      { name: "completed verified", status: "completed", expectShort: "已完成", expectActionSub: "已完成" },
      { name: "completed pending_verification", status: "completed", pendingVerification: ["真机导入未验"], expectShort: "待验证", expectActionSub: "真机导入未验" },
      { name: "completed rejectedAudit", status: "completed", rejectedAudit: true, expectShort: "审查阻断", expectActionSub: "阻断项" },
      { name: "violation", status: "violation", expectShort: "越界", expectActionSub: "越界已拦截" },
      { name: "blocked", status: "blocked", resumable: false, expectShort: "需介入", expectActionSub: "已中止需处理" },
      { name: "failed resumable", status: "failed", resumable: true, expectShort: "异常", expectActionSub: "/coord 续跑" },
      { name: "cancelled", status: "cancelled", resumable: false, expectShort: "已取消", expectActionSub: "已取消" },
      { name: "idle", status: "idle", expectShort: "空闲", expectActionSub: "待命" },
    ];

    for (const c of cases) {
      const desc = describeFlowStatusAndAction({
        status: c.status,
        resumable: c.resumable,
        pendingVerification: c.pendingVerification,
        questionsForUser: c.questionsForUser,
        remoteOwnerPid: c.remoteOwnerPid,
        rejectedAudit: c.rejectedAudit,
      });
      expect(desc.short).toBe(c.expectShort);
      expect(desc.nextAction).toContain(c.expectActionSub);

      const fakeSnap: any = {
        flowId: "flow-parity-1",
        goal: `Case: ${c.name}`,
        status: c.status,
        roleChain: ["worker", "verifier"],
        remoteOwnerPid: c.remoteOwnerPid ?? null,
        entries: [],
        stages: c.rejectedAudit
          ? [{ stageId: "s1", roleId: "reviewer", status: "completed", calls: [], envelope: { verdict: "rejected", questionsForUser: c.questionsForUser ?? [] } }]
          : [{ stageId: "s1", roleId: "worker", status: "completed", calls: [], envelope: { verdict: "ready", questionsForUser: c.questionsForUser ?? [] } }],
      };
      const compact = compactTaskStatus(fakeSnap, c.pendingVerification?.length ?? 0);
      expect(compact.short).toBe(desc.short);
      expect(compact.text).toBe(desc.text);

      const preview = buildTaskPreviewLines({ kind: "task", key: "k", cwd: "/tmp/proj", projectLabel: "proj", isCurrentProject: true, snap: fakeSnap, pendingItems: c.pendingVerification ?? [] }, 64).join("\n");
      expect(preview).toContain(`状态: ${desc.text}`);
      expect(preview).toContain(desc.nextAction.slice(0, 12));
    }
  });
});

// Run from the project root: bun docs/evidence/replay-readonly-reuse.ts
// Uses the registered Enhance tool, real workspace files and SQLite, and deterministic role turns.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import install from "../../src/entry.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleStepContext, RoleTurnOutcome } from "../../src/flow/orchestrator.ts";

function registerFlow(cwd: string, runRoleTurn: (ctx: RoleStepContext) => Promise<RoleTurnOutcome>) {
  const tools = new Map<string, any>();
  const names = ["read", "write", "edit", "bash", "grep", "glob", "find"];
  const host = {
    cwd,
    typebox: new Proxy({}, { get: () => () => ({}) }),
    getAllTools: () => names.map(name => ({ name })),
    getActiveTools: () => names,
    setActiveTools: async () => {},
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand() {}, registerMessageRenderer() {}, on() {}, appendEntry() {}, sendMessage() {},
  };
  const pluginLockPath = path.join(cwd, "review-settings.json");
  writeFileSync(pluginLockPath, JSON.stringify({ settings: { "omp-enhance": {
    defaultRole: "coordinator", supervisorEnabled: false, flowRoutingMode: "auto", flowMaxRepairRounds: 2,
  } } }));
  install(host, { pluginLockPath, globalRolesDir: path.join(cwd, "roles"), runnerFactory: () => ({ runRoleTurn }) });
  return async (action: "start" | "steer", args: Record<string, unknown>) => {
    const result = await tools.get("enhance_flow").execute(action, { action, ...args }, null, null, { cwd, hasUI: false });
    return JSON.parse(result.content[0].text);
  };
}

function finishTurn(ctx: RoleStepContext, operation: "read" | "write", file: string, value: string, summary: string) {
  const tracker = new TurnTracker();
  tracker.recordToolExecutionEnd(ctx.cwd, {
    toolCallId: ctx.stageId + "-" + operation, toolName: operation, args: { path: file },
    result: { content: [{ type: "text", text: operation === "read" ? value : "ok" }] },
  });
  const observedCalls = tracker.getObservedCalls();
  const envelope = createAndVerifyHandoff({
    store: ctx.store, cwd: ctx.cwd, flowId: ctx.flowId, stageId: ctx.stageId, role: ctx.role,
    mandate: ctx.mandate, parentHandoffId: ctx.upstreamHandoff?.id ?? null, toTarget: ctx.toTarget,
    verdict: "ready", summary, observedCalls, artifactPaths: [file], baselineSnapshot: ctx.beforeSnapshot,
    baselineConfigSnapshot: ctx.beforeConfigSnapshot, enforceConfigIntegrity: true,
    nodeId: ctx.nodeId, nodeAcceptance: ctx.nodeAcceptance, isFinalContractStage: ctx.isFinalContractStage,
  });
  return { envelope, observedCalls, assistantText: summary, usage: null };
}

async function runCase(changeReference: boolean, requestReuse: boolean) {
  const cwd = mkdtempSync(path.join(tmpdir(), "enhance-readonly-reuse-"));
  const reference = path.join(cwd, "reference.txt");
  const output = path.join(cwd, "final.txt");
  const readReference = () => readFileSync(reference, "utf8");
  const digest = () => createHash("sha256").update(readReference()).digest("hex");
  const trace: Array<{ node: string | undefined; revision: number }> = [];
  const reviewerReceipts: Array<{ role: string; sha256: string }> = [];
  let closeStore: (() => void) | undefined;
  let revised = false;
  try {
    writeFileSync(reference, "Walk");
    const originalDigest = digest();
    const call = registerFlow(cwd, async ctx => {
      closeStore = () => ctx.store.close();
      trace.push({ node: ctx.nodeId, revision: ctx.mandate.rev });
      if (ctx.nodeId === "review") {
        const value = readReference();
        const turn = finishTurn(ctx, "read", "reference.txt", value, value);
        reviewerReceipts.push(...turn.envelope.artifacts.map(({ role, sha256 }) => ({ role, sha256 })));
        return turn;
      }
      if (!revised) {
        revised = true;
        if (changeReference) writeFileSync(reference, "Run");
        const goal = "Write the latest reference action in ALL CAPITALS in final.txt";
        const revision = await call("steer", {
          flowId: ctx.flowId, goal, message: goal,
          ...(requestReuse ? { reuseNodeIds: ["review"], reuseReason: "Only presentation changed" } : {}),
        });
        assert.equal(revision.ok, true, JSON.stringify(revision));
      }
      const reviewed = ctx.upstreamHandoff?.summary;
      assert.ok(reviewed, "Publisher needs the upstream review");
      const formatted = ctx.mandate.rev === 1 ? reviewed : reviewed.toUpperCase();
      writeFileSync(output, formatted);
      return finishTurn(ctx, "write", "final.txt", formatted, "Printed " + formatted);
    });
    const start = await call("start", {
      goal: "Write the latest reference action in final.txt", acceptance: ["final.txt"], wait: true,
      nodes: [
        { id: "review", kind: "role", role: "reviewer", dependsOn: [], brief: "Read the current reference action and state it verbatim." },
        { id: "publish", kind: "role", role: "dev", dependsOn: ["review"], brief: "Format and publish the reviewed action." },
      ],
    });
    return {
      changeReference, requestReuse, status: start.status ?? start.error, revision: start.finalEnvelope?.mandateRev,
      expected: readReference().toUpperCase(), actual: existsSync(output) ? readFileSync(output, "utf8") : null,
      originalDigest, finalDigest: digest(), trace, reviewerReceipts,
    };
  } finally {
    closeStore?.();
    rmSync(cwd, { recursive: true, force: true });
  }
}

const results = [
  await runCase(false, true),
  await runCase(true, true),
  await runCase(true, false),
];
console.log(JSON.stringify(results, null, 2));
for (const result of results) {
  assert.equal(result.status, "completed");
  assert.equal(result.revision, 2);
  assert.equal(result.originalDigest !== result.finalDigest, result.changeReference);
  assert.ok(result.reviewerReceipts.every(receipt => receipt.role === "inspected"));
  assert.equal(result.actual, result.expected, "Deliver the current reference when changeReference=" + result.changeReference + ", requestReuse=" + result.requestReuse);
  assert.deepEqual(result.trace.filter(t => t.node === "review").map(t => t.revision), result.changeReference ? [1, 2] : [1]);
}

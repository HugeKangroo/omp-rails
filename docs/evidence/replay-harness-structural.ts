// From the repository root: bun docs/evidence/replay-harness-structural.ts
// Uses local disposable workspaces. Only the persistent-job cases launch OS processes.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import install from "../../src/entry.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { DEFAULT_ENHANCE_SETTINGS } from "../../src/core/settings.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { aggregatePendingVerification, createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { buildStageCompanionTools } from "../../src/omp/tools.ts";
import { cancelJob, reconcileSingleJob, startBackgroundJob } from "../../src/jobs/runner.ts";
import type { RoleStepContext, RoleTurnOutcome } from "../../src/flow/orchestrator.ts";
import type { HandoffEnvelope, VerificationCheckItem } from "../../src/core/types.ts";

function sandbox() {
  return mkdtempSync(path.join(tmpdir(), "omp-structural-review-"));
}

function mount(cwd: string, runRoleTurn: (ctx: RoleStepContext) => Promise<RoleTurnOutcome>) {
  const tools = new Map();
  const names = ["read", "write", "edit", "bash", "grep", "glob", "find"];
  const host = {
    cwd, typebox: new Proxy({}, { get: () => () => ({}) }),
    getAllTools: () => names.map(name => ({ name })), getActiveTools: () => names,
    setActiveTools: async () => {}, registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand() {}, registerMessageRenderer() {}, on() {}, appendEntry() {}, sendMessage() {}
  };
  const cfg = path.join(cwd, "review-settings.json");
  writeFileSync(cfg, JSON.stringify({ settings: { "omp-enhance": {
    defaultRole: "coordinator", supervisorEnabled: false, flowRoutingMode: "auto", flowMaxRepairRounds: 2
  } } }));
  install(host, { pluginLockPath: cfg, globalRolesDir: path.join(cwd, "review-roles"),
    runnerFactory: () => ({ runRoleTurn }) });
  return async (action: string, args: Record<string, unknown> = {}) => {
    const res = await tools.get("enhance_flow").execute(action, { action, ...args }, null, null, { cwd, hasUI: false });
    return JSON.parse(res.content[0].text);
  };
}

function fileTurn(ctx: RoleStepContext) {
  const tracker = new TurnTracker();
  const paths = new Set<string>();
  let index = 0;
  function record(toolName: string, name: string, result: string) {
    paths.add(name);
    tracker.recordToolExecutionEnd(ctx.cwd, {
      toolCallId: ctx.stageId + "-" + ++index, toolName, args: { path: name },
      result: { content: [{ type: "text", text: result }] }
    });
  }
  return {
    read(name: string) {
      const text = readFileSync(path.join(ctx.cwd, name), "utf8");
      record("read", name, text);
      return text.trim();
    },
    write(name: string, text: string) {
      writeFileSync(path.join(ctx.cwd, name), text);
      record("write", name, "ok");
    },
    submit(summary: string, checks: VerificationCheckItem[] = []) {
      const observedCalls = tracker.getObservedCalls();
      const envelope = createAndVerifyHandoff({
        store: ctx.store, cwd: ctx.cwd, flowId: ctx.flowId, stageId: ctx.stageId, role: ctx.role,
        mandate: ctx.mandate, parentHandoffId: ctx.upstreamHandoff?.id ?? null,
        toTarget: ctx.toTarget, verdict: "ready", summary, observedCalls,
        artifactPaths: [...paths], baselineSnapshot: ctx.beforeSnapshot,
        baselineConfigSnapshot: ctx.beforeConfigSnapshot, enforceConfigIntegrity: true,
        nodeId: ctx.nodeId, nodeAcceptance: ctx.nodeAcceptance, isFinalContractStage: ctx.isFinalContractStage,
        ...(checks.length ? { verificationScope: { checked: [], checks } } : {})
      });
      return { envelope, observedCalls, assistantText: summary, usage: null };
    }
  };
}

const node = (id: string, dependsOn: string[] = [], role = "dev", brief?: string) =>
  ({ id, dependsOn, role, kind: "role", ...(brief ? { brief } : {}) });

async function reviseLedger(mode: string) {
  const cwd = sandbox();
  const goal = (month: string) => "Use the " + month + " ledger to report the total in final.txt";
  for (const [month, total] of [["January", "10"], ["February", "20"]] as const) {
    writeFileSync(path.join(cwd, month + ".txt"), total);
  }
  const trace: object[] = [];
  let switched = false;
  const call = mount(cwd, async ctx => {
    const task = fileTurn(ctx);
    trace.push({ node: ctx.nodeId, rev: ctx.mandate.rev, upstreamRev: ctx.upstreamHandoff?.mandateRev ?? null,
      upstreamSummary: ctx.upstreamHandoff?.summary ?? null, facts: ctx.epistemicItems?.map(item => item.statement) });
    if (ctx.nodeId === "extract") {
      const month = ctx.mandate.goal.includes("February") ? "February" : "January";
      const total = task.read(month + ".txt");
      task.write("subtotal.txt", total);
      return task.submit("Measured total " + total + " from " + month + ".txt");
    }
    if (mode === "switch" && !switched) {
      switched = true;
      const next = goal("February");
      await call("steer", { flowId: ctx.flowId, message: next, goal: next, acceptance: ["final.txt"] });
      const tool = buildStageCompanionTools({}, ctx, DEFAULT_ENHANCE_SETTINGS).find(t => t.name === "enhance_mandate")!;
      const invoke = async (params: object) => JSON.parse((await tool.execute("late", params)).content[0].text);
      const draft = await invoke({ action: "set", acceptance: ["Compare the January subtotal to January.txt"] });
      const fact = await invoke({ action: "add_item", kind: "fact", status: "verified",
        statement: "The requested ledger total is 10", evidenceRef: "January.txt" });
      trace.push({ oldStageRevision: ctx.mandate.rev, lateDraftConflict: draft.conflict,
        lateFactStatus: fact.item?.status, lateFactOriginRevision: fact.item?.mandateRev ?? null });
    }
    task.write("final.txt", task.read("subtotal.txt"));
    return task.submit("Published the upstream subtotal in final.txt");
  });
  const result = await call("start", { goal: goal(mode === "feb" ? "February" : "January"), wait: true,
    acceptance: ["final.txt"], nodes: [node("extract", [], "dev", "Read the requested ledger."),
      node("publish", ["extract"], "dev", "Publish the verified upstream total.")] });
  return { mode, expected: mode === "jan" ? 10 : 20, actual: Number(readFileSync(path.join(cwd, "final.txt"))),
    status: result.status, finalRevision: result.finalEnvelope?.mandateRev, verdict: result.finalEnvelope?.verdict, trace };
}

async function inputVersion(mode: string) {
  const cwd = sandbox();
  writeFileSync(path.join(cwd, "rates.txt"), "10");
  const saved: HandoffEnvelope[] = [];
  const call = mount(cwd, async ctx => {
    const task = fileTurn(ctx), checks: VerificationCheckItem[] = [];
    if (ctx.nodeId === "compute" || ctx.nodeId === "recompute") {
      task.write("total.txt", String(2 * Number(task.read("rates.txt"))));
      assert.equal(Number(task.read("total.txt")), 2 * Number(task.read("rates.txt")));
      checks.push({ id: "two_units_at_current_rate", status: "passed", artifactPath: "total.txt", evidenceRef: "total.txt" });
    } else if (ctx.nodeId === "finish") {
      if (mode === "input-changed" || mode === "input-rechecked") task.write("rates.txt", "20");
      else if (mode === "output-changed") task.write("total.txt", "30");
      else task.write("notes.txt", "Package prepared");
    } else task.read("total.txt");
    const out = task.submit(ctx.nodeId ?? "Read prior receipt", checks);
    saved.push(out.envelope);
    return out;
  });
  const nodes = [node("compute"), node("finish", ["compute"])];
  if (mode === "input-rechecked") nodes.push(node("recompute", ["finish"]));
  const start = await call("start", { goal: "Calculate the total price of two units at the current rate and prepare the package", nodes, wait: true });
  const status = await call("status", { flowId: start.flowId });
  const ledger = aggregatePendingVerification(saved);
  const follow = await call("start", { roles: ["dev"], verifyFromFlowId: start.flowId, wait: true });
  assert.equal(follow.status, "completed");
  return { mode, expected: 2 * Number(readFileSync(path.join(cwd, "rates.txt"))),
    actual: Number(readFileSync(path.join(cwd, "total.txt"))), check: ledger.checks[0]?.status,
    dependencies: ledger.checkInputDeps, startStatus: start.status, startDelivery: start.deliveryState ?? null,
    queriedDelivery: status.deliveryState ?? null, followupDrift: follow.hasArtifactDrift, followupDelivery: follow.deliveryState ?? null };
}

async function parallelChecks(mode: string) {
  const cwd = sandbox();
  const amount = mode === "both-pass" ? "1200" : "1,200";
  writeFileSync(path.join(cwd, "amount.txt"), amount + "\n");
  const receipts: object[] = [];
  const call = mount(cwd, async ctx => {
    const task = fileTurn(ctx), checks: VerificationCheckItem[] = [];
    const x = task.read("amount.txt");
    if (ctx.nodeId === "strict" || ctx.nodeId === "local") {
      const value = ctx.nodeId === "strict" ? Number(x) : Number(x.replaceAll(",", ""));
      checks.push({ id: mode === "distinct-ids" ? "imports_1200_" + ctx.nodeId : "imports_1200",
        status: value === 1200 ? "passed" : "failed", artifactPath: "amount.txt", evidenceRef: "amount.txt",
        detail: ctx.nodeId + " importer got " + String(value) });
    }
    const out = task.submit(ctx.nodeId!, checks);
    for (const check of out.envelope.verificationScope?.checks ?? []) {
      receipts.push({ node: ctx.nodeId, id: check.id, status: check.status, sha: check.artifactSha256 });
    }
    return out;
  });
  const order = mode === "local-first" ? ["local", "strict"] : ["strict", "local"];
  const nodes = [node("source"), ...order.map(id => node(id, ["source"], "reviewer")), node("package", ["strict", "local"])];
  const start = await call("start", { goal: "Verify that the strict and localized consumers both import 1200", nodes, wait: true });
  const status = await call("status", { flowId: start.flowId });
  return { mode, bothConsumersPass: Number(amount) === 1200 && Number(amount.replaceAll(",", "")) === 1200, receipts,
    status: start.status, startDelivery: start.deliveryState ?? null, queriedDelivery: status.deliveryState ?? null,
    pending: status.pendingVerification ?? [] };
}

async function planEntry(mode: string) {
  const cwd = sandbox(), ran: string[] = [];
  const observation: { during?: string; patched?: boolean; error?: string } = {};
  const call = mount(cwd, async ctx => {
    const task = fileTurn(ctx);
    ran.push(ctx.role.id);
    if (ctx.role.id === "dev") {
      observation.during = (await call("status", { flowId: ctx.flowId })).status;
      const patch = await call("patch", { flowId: ctx.flowId, patch: { addNodes: [node("review", ["dev"], "reviewer")] } });
      observation.patched = patch.patched;
      observation.error = patch.error?.replace(ctx.flowId, "<flow>");
      task.write("inventory.txt", "1 item");
    } else assert.equal(task.read("inventory.txt"), "1 item");
    return task.submit("Recorded the item count.");
  });
  const plan = mode === "roles" ? { roles: ["dev"] } : { nodes: [node("dev")] };
  const start = await call("start", { goal: "Prepare the inventory.", ...plan, wait: true });
  const status = await call("status", { flowId: start.flowId });
  return { mode, during: observation.during, patched: observation.patched, error: observation.error ?? null,
    ran, finalStatus: status.status, persistedNodes: status.graphSnapshot?.nodes?.map((n: any) => n.nodeId) ?? null };
}

async function jobs() {
  const cwd = sandbox();
  const file = (name: string) => path.join(cwd, name);
  const a = new EnhanceStore(file(".omp-enhance/state.sqlite"));
  const b = new EnhanceStore(file(".omp-enhance/state.sqlite"));
  const wait = async (jobId: string) => {
    for (let i = 0; i < 200; i++) {
      const job = reconcileSingleJob(a, jobId);
      if (job && job.status !== "running") return job.status;
      await Bun.sleep(25);
    }
    throw Error("Job still running at the end of the observation window.");
  };
  try {
    const mandate = a.upsertMandate({ goal: "Copy the blue input" });
    const base = { store: a, cwd, mandateId: mandate.id };
    mkdirSync(file("inputs"));
    writeFileSync(file("inputs/source.txt"), "blue");
    const glob = { ...base, command: "cat inputs/*.txt > output.txt", idempotencyKey: "copy" };
    const first = startBackgroundJob(glob);
    await wait(first.jobId);
    const unchanged = startBackgroundJob(glob);
    const revised = a.reviseMandate({ mandateId: mandate.id, baseRev: mandate.rev, goal: "Copy the red input", requestId: "red" });
    writeFileSync(file("inputs/source.txt"), "red");
    let sameJob = false, replayStatus: string | undefined;
    try {
      const replay = startBackgroundJob(glob);
      sameJob = replay.jobId === first.jobId && Boolean(replay.reused);
      replayStatus = replay.status;
      await wait(replay.jobId);
    } catch (error) {
      replayStatus = (error as Error).name;
    }
    const before = readFileSync(file("output.txt"), "utf8");
    await wait(startBackgroundJob({ ...glob, idempotencyKey: "fresh" }).jobId);
    const after = readFileSync(file("output.txt"), "utf8");
    const positional = { ...base, command: "cp inputs/source.txt positional.txt", idempotencyKey: "positional" };
    await wait(startBackgroundJob(positional).jobId);
    let positionalReplay = "success";
    try { await wait(startBackgroundJob(positional).jobId); } catch (error) { positionalReplay = (error as Error).name; }
    const race: { id?: string; reservedPid?: number; ack?: string; start?: string } = {};
    try {
      const attempt = startBackgroundJob({ ...base, command: "cp inputs/source.txt cancel-marker.txt", idempotencyKey: "racing",
        onBeforePidSave() {
          const job = b.listJobs("running", 0).find(j => j.idempotencyKey === "racing")!;
          race.id = job.jobId;
          race.reservedPid = job.pid;
          race.ack = cancelJob(b, job.jobId).status;
        }
      });
      race.start = attempt.status;
    } catch (error) {
      race.start = (error as Error).name;
    }
    assert(race.id, "Cancellation injection did not run.");
    const raceEnd = await wait(race.id);
    const ordinary = startBackgroundJob({ ...base, command: "sleep 2 && cp inputs/source.txt control-marker.txt", idempotencyKey: "ordinary" });
    const ordinaryAck = cancelJob(b, ordinary.jobId)?.status;
    await Bun.sleep(2100);
    return { unchangedReused: unchanged.jobId === first.jobId && unchanged.reused, revisedTo: revised.mandate.rev,
      oldJobReused: sameJob, oldJobStatus: replayStatus,
      newInput: "red", outputBeforeNewKey: before, outputAfterNewKey: after, positionalReplay,
      race: { reservedPid: race.reservedPid, ack: race.ack, start: race.start, end: raceEnd, marker: existsSync(file("cancel-marker.txt")) },
      ordinary: { ack: ordinaryAck, end: reconcileSingleJob(a, ordinary.jobId)?.status, marker: existsSync(file("control-marker.txt")) },
      runningAtEnd: a.listJobs("running", 0).length };
  } finally {
    a.close();
    b.close();
  }
}

async function cases<T>(modes: string[], run: (mode: string) => Promise<T>) {
  const results = [];
  for (const mode of modes) results.push(await run(mode));
  return results;
}

const reviewCases = ["strict-first", "local-first", "distinct-ids", "both-pass"];
if (process.argv.includes("--parallel-only")) {
  console.log(JSON.stringify(await cases(reviewCases, parallelChecks), null, 2));
} else {
  console.log(JSON.stringify({
    goalRevision: await cases(["jan", "feb", "switch"], reviseLedger),
    inputVersion: await cases(["unchanged", "output-changed", "input-changed", "input-rechecked"], inputVersion),
    parallelChecks: await cases(reviewCases, parallelChecks),
    planEntry: await cases(["roles", "nodes"], planEntry),
    jobs: await jobs()
  }, null, 2));
}

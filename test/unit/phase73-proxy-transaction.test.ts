import { execFileSync } from "node:child_process";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_FLOW_POLICIES, type FlowGraphSpec, type FlowMachineState } from "../../src/core/graph-types.ts";
import { missingRecoveryInputs } from "../../src/flow/recovery.ts";
import { snapshotSinglePathSync } from "../../src/core/fs.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { answer, flowId } from "./phase73-proxy-process.ts";

const projects: string[] = [];
afterEach(() => { for (const cwd of projects.splice(0)) rmSync(cwd, { recursive: true, force: true }); });

async function run(cwd: string, mode: string, sid = "main", expected = 0, env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "phase73-proxy-process.ts"), cwd, mode, sid], {
    env: { ...process.env, ...env, HOME: cwd, OMP_ENHANCE_HOME: path.join(cwd, ".plugin-home") }, stdout: "pipe", stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code, err).toBe(expected);
  return out.trim() ? JSON.parse(out) : null;
}

async function seed(gitSandbox = false, seedEnv?: Record<string, string>) {
  const cwd = mkdtempSync(path.join(tmpdir(), "p73-proxy-"));
  projects.push(cwd);
  if (gitSandbox) {
    execFileSync("git", ["init", "-q"], { cwd });
    writeFileSync(path.join(cwd, ".gitignore"), ".omp-enhance/\n.plugin-home/\n");
    writeFileSync(path.join(cwd, "policy.txt"), answer);
    execFileSync("git", ["add", ".gitignore", "policy.txt"], { cwd });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base"], { cwd });
  }
  await run(cwd, "seed", "main", 0, seedEnv);
  return cwd;
}

function inspect(cwd: string) {
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance/state.sqlite"));
  const lines = (file: string) => {
    const p = path.join(cwd, file);
    return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n") : [];
  };
  try {
    const cp = store.getFlowCheckpoint(flowId)!, machine = JSON.parse(cp.machineStateJson!) as FlowMachineState;
    return {
      status: cp.status, node: machine.nodes.reviewer!, steers: store.listFlowSteers(flowId),
      board: store.listFlowBoardEvents(flowId).filter(b => b.kind === "user_steer" && b.speaker === "coordinator"),
      turns: lines("turns").map(line => JSON.parse(line)), receipts: lines("receipts"),
    };
  } finally { store.close(); }
}

test("process exit inside the acceptance transaction leaves the exact question unanswered and its audits empty", async () => {
  const cwd = await seed();
  await run(cwd, "exit-inside-commit", "main", 72);
  const before = inspect(cwd);
  expect(before.status).toBe("waiting_input");
  expect(before.node.status).toBe("waiting_input");
  expect(before.node.proxyAnswerCount ?? 0).toBe(0);
  for (const list of [before.steers, before.board, before.turns, before.receipts]) expect(list).toHaveLength(0);
  await run(cwd, "answer");
  const retry = inspect(cwd);
  for (const list of [retry.steers, retry.board, retry.turns, retry.receipts]) expect(list).toHaveLength(1);
  expect(retry.node.proxyAnswerCount).toBe(1);
});

test("accepted but undispatched reply survives process exit, is delivered on resume and retains the fuse", async () => {
  const cwd = await seed();
  await run(cwd, "exit-after-receipt", "main", 73);
  const durable = inspect(cwd);
  expect(durable.node).toMatchObject({ status: "ready", proxyAnswerCount: 1, pendingReplyText: expect.stringContaining(answer) });
  expect(durable.steers).toHaveLength(1);
  expect(durable.steers[0]).toMatchObject({ source: "coordinator", consumedByStage: "coordinator-resume" });
  expect(durable.board).toHaveLength(1);
  expect(durable.turns).toBeEmpty();
  expect(durable.receipts).toHaveLength(1);
  await run(cwd, "recover");
  const after = inspect(cwd);
  expect(after.turns).toEqual([durable.node.pendingReplyText]);
  expect(after.node).toMatchObject({ status: "waiting_input", proxyAnswerCount: 1, escalationTarget: "user" });
  expect(await run(cwd, "answer-current", "reopened")).toMatchObject({ blockedByAuthorityGuard: true, proxyEscalatedToUser: true });
  const final = inspect(cwd);
  for (const list of [final.steers, final.board, final.turns, final.receipts]) expect(list).toHaveLength(1);
});

test("two processes entering the version fence on one question leave exactly one accepted answer", async () => {
  const cwd = await seed();
  const results = await Promise.all([run(cwd, "race", "left"), run(cwd, "race", "right")]);
  expect(results.filter(r => r.error)).toHaveLength(1);
  expect(results.find(r => r.error).error).toMatch(/已更新|无法断点续跑/);
  const during = inspect(cwd);
  for (const list of [during.steers, during.board, during.turns, during.receipts]) expect(list).toHaveLength(1);
  expect(during.node).toMatchObject({ status: "waiting_input", proxyAnswerCount: 1, escalationTarget: "user" });
});

test("an interrupted in-flight dispatch retries with the same answer and no second acceptance", async () => {
  const cwd = await seed();
  await run(cwd, "exit-after-dispatch", "main", 74);
  const checkpoint = inspect(cwd);
  expect(checkpoint.node).toMatchObject({ status: "running", proxyAnswerCount: 1 });
  await run(cwd, "recover");
  const recovered = inspect(cwd);
  expect(recovered.turns).toEqual([checkpoint.node.lastReply]);
  for (const list of [recovered.steers, recovered.board, recovered.receipts]) expect(list).toHaveLength(1);
  expect(recovered.node.escalationTarget).toBe("user");
});

test("an unchanged published question can use evidence introduced before verification in a new mandate revision", async () => {
  const cwd = await seed();
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance/state.sqlite"));
  const rev = (() => {
    try { return store.reviseMandate({ flowId, constraints: [answer] }).mandate.rev; }
    finally { store.close(); }
  })();
  expect((await run(cwd, "revised")).error).toBeUndefined();
  const accepted = inspect(cwd);
  expect(accepted.board).toHaveLength(1);
  expect(accepted.board[0]?.metadata).toMatchObject({ mandateRev: rev, quoteField: "constraints", evidenceRef: answer });
  expect(accepted.node.proxyAnswerCount).toBe(1);
});

test("normal steer and pause after proxy acceptance keep the original receipt and node fuse", async () => {
  const cwd = await seed();
  const result = await run(cwd, "controls");
  expect(result.steer.ok).toBe(true);
  expect(result.pause.paused).toBe(true);
  const state = inspect(cwd);
  expect(state.status).toBe("interrupted");
  expect(state.node.proxyAnswerCount).toBe(1);
  expect(state.receipts).toHaveLength(1);
  expect(state.board).toHaveLength(1);
  expect(state.steers.filter(s => s.consumedByStage === "coordinator-resume")).toHaveLength(1);
  expect(state.steers.some(s => s.text === "Check exported names")).toBe(true);
});

function changeSandbox(cwd: string, change: string) {
  const sandbox = path.join(cwd, ".omp-enhance/worktrees", flowId, "_flow");
  const artifact = path.join(sandbox, "upstream.txt");
  expect(readFileSync(artifact, "utf8")).toBe("upstream output");
  if (change === "worktree") execFileSync("git", ["worktree", "remove", "--force", sandbox], { cwd });
  if (change === "edited") writeFileSync(artifact, "different bytes");
  if (change === "deleted") rmSync(artifact);
  if (change === "old-head") execFileSync("git", ["checkout", "--quiet", "--detach", "HEAD^"], { cwd: sandbox });
}

for (const boundary of ["before acceptance", "after crash"]) {
  for (const change of ["intact", "worktree", "edited", "deleted", "old-head"]) {
    test(`proxy recovery ${boundary} verifies the actual upstream output · ${change}`, async () => {
      const cwd = await seed(true);
      if (boundary === "after crash") await run(cwd, "exit-before-notice", "main", 75);
      changeSandbox(cwd, change);
      // Even a matching copy in the main tree is not the resumed role's input.
      writeFileSync(path.join(cwd, "upstream.txt"), "upstream output");
      const result = await run(cwd, boundary === "after crash" ? "recover" : "answer"), state = inspect(cwd);
      const accepted = change === "intact" || boundary === "after crash" ? 1 : 0;
      for (const list of [state.steers, state.board, state.receipts]) expect(list).toHaveLength(accepted);
      expect(state.node.proxyAnswerCount ?? 0).toBe(accepted);
      if (change === "intact") {
        expect(result.status).toBe("waiting_input");
        expect(state.turns).toHaveLength(1);
        expect(readFileSync(path.join(cwd, "observations"), "utf8").trim()).toBe("true");
      } else {
        expect(result.status).toBe("blocked");
        expect(result.reason).toContain("恢复依赖缺失");
        expect(state.turns).toBeEmpty();
        expect(existsSync(path.join(cwd, "observations"))).toBe(false);
      }
    });
  }
}

test("a committed answer is displayed on the accepting session after a crash before notification", async () => {
  const cwd = await seed();
  await run(cwd, "exit-before-notice", "main", 75);
  expect(inspect(cwd).receipts).toBeEmpty();
  await run(cwd, "reopen", "elsewhere");
  expect(inspect(cwd).receipts).toBeEmpty();
  await run(cwd, "reopen");
  await run(cwd, "reopen");
  expect(inspect(cwd).receipts).toEqual([expect.stringContaining("policy.txt")]);
  expect(inspect(cwd).steers).toHaveLength(1);
  expect(inspect(cwd).turns).toBeEmpty();
});

test("a visible native receipt survives exit before local acknowledgement without a duplicate on reopening", async () => {
  const cwd = await seed();
  await run(cwd, "exit-during-visible-receipt", "main", 76);
  await run(cwd, "reopen-sibling");
  await run(cwd, "reopen");
  await run(cwd, "recover");
  const entries = readFileSync(path.join(cwd, "branch-main"), "utf8").trim().split("\n");
  expect(entries).toHaveLength(1);
  expect(JSON.parse(entries[0]!).message).toMatchObject({ display: true, details: { eventId: expect.any(String) }, content: expect.stringContaining("已代答") });
  expect(inspect(cwd).turns).toHaveLength(1);
});

test("recovery verifies only the current producer of each mutable path and its recorded deletions", async () => {
  const cwd = await seed(true), store = new EnhanceStore(path.join(cwd, ".omp-enhance/state.sqlite"));
  try {
    const state = JSON.parse(store.getFlowCheckpoint(flowId)!.machineStateJson!) as FlowMachineState;
    const writer = state.nodes.worker!, first = writer.lastHandoff!;
    const file = "upstream.txt", removed = "removed.txt", reappeared = "restore.txt";
    const sandbox = path.join(cwd, ".omp-enhance/worktrees", flowId, "_flow");
    const live = path.join(sandbox, file), later = structuredClone(writer);
    first.artifacts.push({ ...first.artifacts[0]!, path: removed });
    writeFileSync(live, "legitimate successor output");
    later.nodeId = "successor";
    later.lastHandoff = { ...first, id: "second", artifacts: [{ ...first.artifacts[0]!, ...snapshotSinglePathSync(live)! }],
      deletedFiles: [removed, reappeared] };
    state.nodes.successor = later;
    state.nodeOrder.push(later.nodeId);
    const writers = [writer.nodeId, later.nodeId];
    expect(missingRecoveryInputs(state, { kind: "flow", writers })).toEqual([]);
    writeFileSync(path.join(sandbox, reappeared), "unreviewed");
    expect(missingRecoveryInputs(state, { kind: "flow", writers })).toEqual([later.nodeId]);
    rmSync(path.join(sandbox, reappeared));
    writeFileSync(live, "out of date");
    expect(missingRecoveryInputs(state, { kind: "flow", writers })).toEqual([later.nodeId]);
    writeFileSync(path.join(cwd, file), "legitimate successor output");
    expect(missingRecoveryInputs(state, { kind: "project", writers })).toEqual([]);
    rmSync(path.join(cwd, file));
    expect(missingRecoveryInputs(state, { kind: "project", writers })).toEqual([later.nodeId]);
  } finally { store.close(); }
});


for (const checkout of ["solo", "retained"] as const) {
  const retained = checkout === "retained";
  const graph: FlowGraphSpec = {
    version: 1, goal: "Review our compatibility policy.", policies: DEFAULT_FLOW_POLICIES,
    nodes: [
      { id: "worker", kind: "role", role: "worker", dependsOn: [], workspace: retained ? "worktree" : "inherit" },
      ...(retained ? [{ id: "merge", kind: "merge" as const, dependsOn: ["worker"], merge: { sourceNodeIds: ["worker"], conflictPolicy: "fail" as const } }] : []),
      { id: "reviewer", kind: "role", role: "worker", dependsOn: [retained ? "merge" : "worker"], workspace: "inherit" },
    ],
  };
  for (const boundary of ["before acceptance", "after crash"]) {
    for (const change of ["unchanged", "edited", "deleted", "authored", "authored then edited"]) {
      test(`resuming ${checkout} checkout ${boundary} verifies the effective upstream output · ${change}`, async () => {
        const authored = change.startsWith("authored");
        const cwd = await seed(true, { TEST_RECOVERY_GRAPH: JSON.stringify(graph), TEST_RECOVERY_DRAFT: String(authored) });
        const node = inspect(cwd).node;
        const dir = retained ? node.worktreePath! : path.join(cwd, ".omp-enhance/worktrees", flowId, "_flow");
        const file = path.join(dir, "upstream.txt");
        expect(readFileSync(file, "utf8")).toBe(authored ? "verified local draft" : "upstream output");
        if (authored) expect(node.lastHandoff).toMatchObject({ verdict: "needs_input", artifacts: [{ path: "upstream.txt", role: "changed" }] });
        const crashed = boundary === "after crash";
        if (crashed) await run(cwd, "exit-before-notice", "main", 75);
        if (change === "edited" || change === "authored then edited") writeFileSync(file, "different bytes");
        if (change === "deleted") rmSync(file);
        const result = await run(cwd, crashed ? "recover" : "answer"), state = inspect(cwd);
        const valid = change === "unchanged" || change === "authored";
        expect(result.status).toBe(valid ? "waiting_input" : "blocked");
        expect(state.turns).toHaveLength(valid ? 1 : 0);
        expect(state.board).toHaveLength(valid || crashed ? 1 : 0);
        if (!valid) expect(result.reason).toContain("恢复依赖缺失");
      });
    }
  }
}

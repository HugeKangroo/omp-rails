import { execFileSync } from "node:child_process";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FlowMachineState } from "../../src/core/graph-types.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { answer, flowId } from "./phase73-proxy-process.ts";

const projects: string[] = [];
afterEach(() => { for (const cwd of projects.splice(0)) rmSync(cwd, { recursive: true, force: true }); });

async function run(cwd: string, mode: string, sid = "main", expected = 0) {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "phase73-proxy-process.ts"), cwd, mode, sid], {
    env: { ...process.env, HOME: cwd, OMP_ENHANCE_HOME: path.join(cwd, ".plugin-home") }, stdout: "pipe", stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code, err).toBe(expected);
  return out.trim() ? JSON.parse(out) : null;
}

async function seed(gitSandbox = false) {
  const cwd = mkdtempSync(path.join(tmpdir(), "p73-proxy-"));
  projects.push(cwd);
  if (gitSandbox) {
    execFileSync("git", ["init", "-q"], { cwd });
    writeFileSync(path.join(cwd, ".gitignore"), ".omp-enhance/\n.plugin-home/\n");
    writeFileSync(path.join(cwd, "policy.txt"), answer);
    execFileSync("git", ["add", ".gitignore", "policy.txt"], { cwd });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base"], { cwd });
  }
  await run(cwd, "seed");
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

for (const keepSandbox of [false, true]) {
  test("recovery checks the upstream writer checkout before accepting a coordinator answer · keep " + keepSandbox, async () => {
    const cwd = await seed(true);
    if (!keepSandbox) execFileSync("git", ["worktree", "remove", "--force", path.join(cwd, ".omp-enhance/worktrees", flowId, "_flow")], { cwd });
    const result = await run(cwd, "answer"), state = inspect(cwd);
    if (!keepSandbox) {
      expect(result.status).toBe("blocked");
      expect(result.reason).toContain("恢复依赖缺失");
      for (const list of [state.steers, state.board, state.turns, state.receipts]) expect(list).toBeEmpty();
      expect(state.node.proxyAnswerCount ?? 0).toBe(0);
      expect(existsSync(path.join(cwd, "observations"))).toBe(false);
    } else {
      expect(result.status).toBe("waiting_input");
      for (const list of [state.steers, state.board, state.turns, state.receipts]) expect(list).toHaveLength(1);
      expect(readFileSync(path.join(cwd, "observations"), "utf8").trim()).toBe("true");
    }
  });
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
  await run(cwd, "reopen");
  await run(cwd, "recover");
  const entries = readFileSync(path.join(cwd, "branch-main"), "utf8").trim().split("\n");
  expect(entries).toHaveLength(1);
  expect(JSON.parse(entries[0]!).message).toMatchObject({ display: true, details: { eventId: expect.any(String) }, content: expect.stringContaining("已代答") });
  expect(inspect(cwd).turns).toHaveLength(1);
});

test("a vanished upstream checkout after atomic acceptance blocks the recovered dispatch", async () => {
  const cwd = await seed(true);
  await run(cwd, "exit-before-notice", "main", 75);
  execFileSync("git", ["worktree", "remove", "--force", path.join(cwd, ".omp-enhance/worktrees", flowId, "_flow")], { cwd });
  expect((await run(cwd, "recover")).status).toBe("blocked");
  const state = inspect(cwd);
  expect(state.turns).toBeEmpty();
  expect(existsSync(path.join(cwd, "observations"))).toBe(false);
  for (const list of [state.board, state.receipts, state.steers]) expect(list).toHaveLength(1);
});

import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";

async function run(cwd: string, mode: string, answer = "Approve") {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "phase75-human-decision-process.ts"), cwd, mode, answer], {
    env: { ...process.env, HOME: cwd, OMP_ENHANCE_HOME: cwd }, stdout: "pipe", stderr: "pipe",
  });
  const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (mode.startsWith("kill")) expect(child.signalCode, err).toBe("SIGKILL");
  else expect(code, err).toBe(0);
}

function inspect(cwd: string) {
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance/state.sqlite"));
  try {
    const flow = readFileSync(path.join(cwd, "id"), "utf8"), dispatches = path.join(cwd, "dispatches");
    const cp = store.getFlowCheckpoint(flow)!;
    return {
      flow: cp.status, node: JSON.parse(cp.machineStateJson!).nodes.approve.status,
      receipts: store.listFlowSteers(flow).map(s => [s.text, s.consumedByStage ?? null]),
      board: store.listFlowBoardEvents(flow).filter(e => e.kind === "user_steer").map(e => [e.nodeId, e.text, e.metadata?.decision]),
      dispatched: existsSync(dispatches) ? readFileSync(dispatches, "utf8").trim().split("\n") : [],
    };
  } finally { store.close(); }
}

for (const mode of ["normal", "kill-inside", "kill-after"]) {
  test(`human approval survives ${mode} with exactly one decision and one downstream dispatch`, async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "p75-human-"));
    const durable = { node: "succeeded", receipts: [["Approve", "human-resume"]], board: [["approve", "Approve", "proceed"]] };
    try {
      await run(cwd, "seed");
      await run(cwd, mode);
      if (mode === "kill-inside") {
        expect(inspect(cwd)).toEqual({ flow: "waiting_input", node: "waiting_input", receipts: [["Approve", null]], board: [], dispatched: [] });
        await run(cwd, "recover-queued");
      } else if (mode === "kill-after") {
        expect(inspect(cwd)).toEqual({ ...durable, flow: "running", dispatched: [] });
        await run(cwd, "recover-accepted");
      }
      expect(inspect(cwd)).toEqual({ ...durable, flow: "completed", dispatched: ["review"] });
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
}

test("a durably rejected approval stays cancelled after a kill before downstream scheduling", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "p75-cancel-"));
  try {
    await run(cwd, "seed");
    await run(cwd, "kill-after", "Cancel");
    const decision = { node: "cancelled", receipts: [["Cancel", "human-resume"]], board: [["approve", "Cancel", "cancel"]], dispatched: [] };
    expect(inspect(cwd)).toEqual({ ...decision, flow: "running" });
    await run(cwd, "recover-accepted", "Cancel");
    expect(inspect(cwd)).toEqual({ ...decision, flow: "cancelled" });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

for (const matching of [true, false]) {
  test(`upgrade of a pre-atomic human receipt requires the exact visible turn · matching=${matching}`, async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "p75-upgrade-"));
    try {
      await run(cwd, "seed");
      await run(cwd, "kill-inside");
      const flow = readFileSync(path.join(cwd, "id"), "utf8");
      const store = new EnhanceStore(path.join(cwd, ".omp-enhance/state.sqlite"));
      try {
        const cp = store.getFlowCheckpoint(flow)!, receipt = cp.userSteers![0]!;
        // Old writers advanced the room, consumed the steer, then died before transitioning the waiting machine.
        store.saveFlowCheckpoint({ ...cp, status: "running" });
        store.markFlowSteersConsumed(flow, [receipt.steerId!], "human-resume");
        store.commitWaitingResumeReply(flow, { consumedTurnKey: receipt.replyTo!.turnKey });
      } finally { store.close(); }
      if (!matching) writeFileSync(path.join(cwd, "turn.json"), JSON.stringify({ role: "user", content: "Different turn", timestamp: Date.now() }));
      await run(cwd, matching ? "recover-queued" : "recover-mismatch");
      const outcome = inspect(cwd);
      expect(outcome.node).toBe(matching ? "succeeded" : "waiting_input");
      expect(outcome.board).toHaveLength(matching ? 1 : 0);
      expect(outcome.dispatched).toHaveLength(matching ? 1 : 0);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
}

test("a newer peer decision received between reservation and acceptance fences the older reply", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "p75-opposed-"));
  try {
    await run(cwd, "seed");
    await run(cwd, "opposed");
    expect(inspect(cwd)).toEqual({
      flow: "waiting_input", node: "waiting_input", receipts: [["Approve", null], ["Cancel", null]], board: [], dispatched: [],
    });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

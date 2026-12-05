import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TurnTracker } from "../../src/core/policy.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileFanOutJoin } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { clearDeliveryFixtures, dev as writer, fixture } from "./delivery-graph-fixture.ts";

afterEach(clearDeliveryFixtures);
type Mode = "full" | "partial" | "pages" | "wrong-content" | "mixed-stage" | "mixed-version" | "empty" | "absent";

test.each<Mode>(["full", "partial", "pages", "wrong-content", "mixed-stage", "mixed-version", "empty", "absent"])(
  "resolver confirms a human edit only after reading the entire same version within the stage (%s)", async mode => {
    const graph = compileFanOutJoin({
      goal: "review", policies: { maxRepairRounds: 1, maxConcurrency: 1 },
      shards: ["a", "b"].map(id => ({ id, role: writer.id, brief: id, workspace: "worktree" })),
      merge: { conflictPolicy: "spawn_resolver", resolverRoleId: writer.id },
    });
    const f = fixture((dir, id) => {
      if (!["a", "b"].includes(id)) throw new Error("request human review");
      writeFileSync(join(dir, "old.txt"), id + "\n");
      return ["old.txt"];
    }, graph);
    const held = (await executeFlowGraph(f.input)).finalState;
    expect(held.status).toBe("waiting_input");
    const checkout = Object.values(held.nodes).find(node => node.resolution)!.resolution!.worktreePath;
    const file = join(checkout, "old.txt");
    const empty = mode === "empty" || mode === "absent";
    writeFileSync(file, empty ? "" : "first\nlast\n");
    f.input.runner.runRoleTurn = async ctx => {
      const tracker = new TurnTracker();
      tracker.beginTurn(checkout, false);
      const pages = mode === "full" || mode === "partial" || empty ? [1] : [1, 2];
      const calls = pages.map(n => {
        const id = "page-" + n;
        if (mode === "mixed-version") writeFileSync(file, n === 1 ? "changed\nlast\n" : "first\nlast\n");
        const args = mode === "full" || empty ? { path: "old.txt" } : { path: "old.txt", offset: n, limit: 1 };
        tracker.recordToolExecutionStart("read", args, id);
        let output = mode === "full" || empty ? readFileSync(file, "utf8") : n === 1 ? "first" : "last";
        if (mode === "mixed-version" && n === 1) output = "changed";
        if (mode === "wrong-content" && n === 1) output = "other";
        return tracker.recordToolExecutionEnd(checkout, {
          toolName: "read", toolCallId: id, stageId: mode === "mixed-stage" && n === 1 ? "previous" : ctx.stageId, args, output: mode === "absent" ? undefined : output,
          details: pages.length === 2 ? { shownRange: { start: n, end: n }, totalLines: 2 } : {},
        });
      });
      const envelope = createAndVerifyHandoff({
        store: ctx.store, role: ctx.role, cwd: checkout, mandate: ctx.mandate, stageId: ctx.stageId, nodeId: ctx.nodeId, toTarget: ctx.toTarget,
        verdict: "ready", summary: "reviewed", observedCalls: calls, baselineSnapshot: ctx.beforeSnapshot,
        resolutionConflicts: ctx.resolutionConflicts, artifactPaths: ["old.txt"],
      });
      return { envelope, observedCalls: calls, assistantText: "reviewed", usage: null };
    };
    const result = await executeFlowGraph({ ...f.input, initialState: held, resumeReplyText: "Please review" });
    expect(result.status).toBe(mode === "full" || mode === "pages" || mode === "empty" ? "completed" : "waiting_input");
  }, 30000,
);

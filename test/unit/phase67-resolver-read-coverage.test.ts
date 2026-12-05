import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TurnTracker } from "../../src/core/policy.ts";
import { collectStageCalls } from "../../src/omp/session-evidence.ts";
import type { ActiveTurnBindings } from "../../src/omp/session-pool.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileFanOutJoin } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { clearDeliveryFixtures, dev as writer, fixture, git } from "./delivery-graph-fixture.ts";

afterEach(clearDeliveryFixtures);
const modes = ["full", "partial", "pages", "wrong-content", "mixed-stage", "mixed-version", "empty", "absent",
  "formatted-live", "history-plain", "history-pages", "history-full", "history-gap", "history-wrong"] as const;
test.each(modes)(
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
    // CRLF is intentional in this repository. Keep Git's independent diff --check gate enabled.
    git(f.cwd, "config", "core.whitespace", "cr-at-eol");
    const held = (await executeFlowGraph(f.input)).finalState;
    expect(held.status).toBe("waiting_input");
    const checkout = Object.values(held.nodes).find(node => node.resolution)!.resolution!.worktreePath;
    const file = join(checkout, "old.txt");
    const empty = mode === "empty" || mode === "absent";
    const history = mode.startsWith("history");
    const formatted = history || mode === "formatted-live";
    writeFileSync(file, empty ? "" : formatted ? "first\r\n  last\r\n" : "first\nlast\n");
    f.input.runner.runRoleTurn = async ctx => {
      const tracker = new TurnTracker();
      tracker.beginTurn(checkout, false);
      const allAtOnce = ["full", "formatted-live", "history-full", "history-plain"].includes(mode);
      const pages = allAtOnce || mode === "partial" || mode === "history-gap" || empty ? [1] : [1, 2];
      const messages: unknown[] = [];
      for (const n of pages) {
        const id = "page-" + n;
        if (mode === "mixed-version") writeFileSync(file, n === 1 ? "changed\nlast\n" : "first\nlast\n");
        const args = allAtOnce || empty ? { path: "old.txt" } : { path: "old.txt", offset: n, limit: 1 };
        if (!history) tracker.recordToolExecutionStart("read", args, id);
        let output = mode === "full" || empty ? readFileSync(file, "utf8") : n === 1 ? "first" : "last";
        if (mode === "mixed-version" && n === 1) output = "changed";
        if (mode === "wrong-content" && n === 1) output = "other";
        if (formatted) {
          if (allAtOnce) output = mode === "history-plain" ? "first\n  last" : "1: first\n2:   last";
          else if (n === 1) output = "1|first\n\n[1 more lines in file. Use old.txt:2- to continue]";
          else output = "[Showing lines 2-2 of 2]\n" + (mode === "history-wrong" ? "2|old" : "2|  last");
        }
        if (history) {
          messages.push({ role: "assistant", content: [{ type: "toolCall", id, arguments: args }] },
            { role: "toolResult", toolName: "read", toolCallId: id, content: [{ type: "text", text: output }] });
          continue;
        }
        tracker.recordToolExecutionEnd(checkout, {
          toolName: "read", toolCallId: id, stageId: mode === "mixed-stage" && n === 1 ? "previous" : ctx.stageId, args, output: mode === "absent" ? undefined : output,
          details: pages.length === 2 ? { shownRange: { start: n, end: n }, totalLines: 2 } : {},
        });
      }
      const calls = history
        ? collectStageCalls({ stepCtx: ctx, childTracker: tracker, stageId: ctx.stageId, turnStartMessageIndex: 0 } as ActiveTurnBindings, messages)
        : tracker.getObservedCalls();
      const envelope = createAndVerifyHandoff({
        store: ctx.store, role: ctx.role, cwd: checkout, mandate: ctx.mandate, stageId: ctx.stageId, nodeId: ctx.nodeId, toTarget: ctx.toTarget,
        verdict: "ready", summary: "reviewed", observedCalls: calls, baselineSnapshot: ctx.beforeSnapshot,
        resolutionConflicts: ctx.resolutionConflicts, artifactPaths: ["old.txt"],
      });
      return { envelope, observedCalls: calls, assistantText: "reviewed", usage: null };
    };
    const result = await executeFlowGraph({ ...f.input, initialState: held, resumeReplyText: "Please review" });
    const approved = ["full", "pages", "empty", "formatted-live", "history-plain", "history-full", "history-pages"];
    expect(result.status, result.reason).toBe(approved.includes(mode) ? "completed" : "waiting_input");
  }, 30000,
);

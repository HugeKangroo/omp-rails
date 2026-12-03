// Executor-only serialization round trip. No real host process restart or UI.
import type { FlowGraphSpec, FlowMachineState } from "../../../../src/core/graph-types.ts";
import { executeFlowGraph } from "../../../../src/flow/executor.ts";
import { normalizePolicies, validateFlowGraph } from "../../../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../../../src/flow/handoff.ts";
import type { RoleSessionRunner } from "../../../../src/flow/orchestrator.ts";
import { parseRoleYaml } from "../../../../src/roles/loader.ts";
import { states, type Fixture } from "./common.ts";

const phases = `workflow:
  phases:
    - id: goods
      brief: Check goods
    - id: carriers
      brief: Check carriers
      depends_on: [goods]
`;
function role(cwd: string, id: string, multi: boolean) {
  return parseRoleYaml(`id: ${id}
name: ${id}
description: check
stance: check
method: [check]
permissions:
  tools: [read]
  writable: []
  protected: ["**"]
exit:
  require_tool_evidence: false
  criteria: [checked]
` + (multi ? phases : ""), "project", cwd + "/" + id + ".yaml");
}

export async function recovery(f: Fixture, mode: string) {
  const { cwd, store, signal, onStateChange, check } = f;
  const whole = mode.includes("whole"), erase = mode === "erase";
  const target = role(cwd, "check", !erase);
  const roles = new Map([["owner", role(cwd, "owner", false)], ["check", target]]);
  const flowId = "case", mandate = store.upsertMandate({ goal: "review independent items A and B", flowId });
  const spec: FlowGraphSpec = {
    version: 1, goal: mandate.goal, preset: "custom",
    nodes: [{ id: "owner", kind: "role", role: "owner", dependsOn: [] }],
    policies: normalizePolicies({ maxConcurrency: 1, ...(whole ? { pauseOnWaitingInput: "whole_flow" } : {}) }),
  };
  const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
  if (!validation.ok) throw new Error(JSON.stringify(validation.issues));
  const reply = "Use west warehouse", trace: unknown[] = [];
  let resumed = false, firstChild: string | undefined, received = 0;
  const runner: RoleSessionRunner = { async runRoleTurn(c) {
    const node = c.nodeId!, up = c.upstreamHandoff?.summary;
    const prompt = [c.replyText, c.taskPrompt, c.conditioningPrompt].join("\n");
    const seesReply = prompt.includes(reply);
    trace.push({ resumed, node, up, seesReply });
    const result = (verdict: "ready" | "needs_input" | "blocked", summary: string) => ({
      observedCalls: [], assistantText: summary, usage: null,
      envelope: createAndVerifyHandoff({ cwd, store, mandate, role: c.role, stageId: c.stageId, verdict, summary,
        observedCalls: [], questionsForUser: verdict === "needs_input" ? ["Which warehouse?"] : [] }),
    });
    if (node === "owner") {
      const items = resumed ? (mode.includes("noretry") ? [] : ["B"]) : erase ? ["A", "B"] : ["A"];
      for (const item of items) {
        const got = await c.delegateWorkPackage!({
          requesterNodeId: node, targetRole: target, brief: "check " + item, acceptance: ["verify " + item],
          upstreamHandoff: result("ready", "seed " + item).envelope, signal: c.signal,
        });
        trace.push({ item, ok: got.ok, status: got.status, error: got.error });
        check(!got.error?.includes("Duplicate node id"), "Resumed packages need unique IDs");
        if (mode === "multi") check(got.ok && got.phaseEnvelopes.length === 2, "Receive both successful phases");
      }
      // Simulate an overconfident parent. The executor must still keep A unresolved.
      return result("ready", "owner done");
    }
    firstChild ??= node;
    if (node === firstChild) {
      if (resumed) {
        received++;
        check(up === "seed A", "Restore A's own upstream handoff, never B's");
        check(seesReply, "Deliver the pending reply to the child that asked");
      } else if (mode.includes("wait")) return result("needs_input", "Need warehouse");
      else if (erase || mode.includes("block")) return result("blocked", "Cannot check A");
    }
    return result("ready", "success " + node);
  } };
  const execute = (initialState?: FlowMachineState) => executeFlowGraph({
    cwd, store, flowId, mandate, spec, validation, roles, runner, signal, onStateChange, initialState,
    resumeReplyText: resumed ? reply : undefined,
  });
  const first = await execute();
  check(Boolean(firstChild), "Exercise a delegated child");
  if (mode === "multi") check(first.status === "completed", "Normal two-phase package completes with one execution slot");
  else if (mode.includes("wait")) check(first.status === "waiting_input", "Expose the child question to the caller");
  else {
    check(["blocked", "failed", "violation"].includes(first.status), "Unresolved A prevents completed");
    if (firstChild) check(first.finalState.nodes[firstChild]?.status !== "skipped", "Another package must not silently skip A");
  }
  const observations = [{ status: first.status, nodes: states(first.finalState) }];
  if (!signal.aborted && first.status === "waiting_input") {
    resumed = true;
    const next = await execute(JSON.parse(JSON.stringify(first.finalState)));
    observations.push({ status: next.status, nodes: states(next.finalState) });
    // If a future scheduler changes node identity, follow the durable package ID here.
    check(received === 1, "Resume A once with its own context and reply");
    check(next.status === "completed", "The answered workflow can finish");
  }
  return { trace, observations };
}

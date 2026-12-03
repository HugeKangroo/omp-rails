// The designated synthesis role is named "summary". If the runtime adds an explicit
// delivery-owner field, set it in both fixtures before comparing final results.
import type { FlowGraphSpec, FlowNodeSpec } from "../../../../src/core/graph-types.ts";
import { DEFAULT_FLOW_POLICIES } from "../../../../src/core/graph-types.ts";
import type { RoleSpec } from "../../../../src/core/types.ts";
import { executeFlowGraph, type LivePatchHandler } from "../../../../src/flow/executor.ts";
import { validateFlowGraph } from "../../../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../../../src/flow/handoff.ts";
import { states, type Fixture } from "./common.ts";

export const roles = new Map<string, RoleSpec>(["a", "b", "summary"].map(id => [id, {
  id, name: id, description: id, stance: "read", method: ["inspect"],
  permissions: { tools: ["read"], writable: [], protected: ["**"] },
  exit: { requireToolEvidence: false, criteria: [] }, source: "builtin", filePath: "fixture", contentSha256: "0",
}]));
export const goal = "Combine available findings in the final summary";
export function nodes(gate?: FlowNodeSpec["gate"], any = false): FlowNodeSpec[] {
  const branches: FlowNodeSpec[] = ["a", "b"].map(id => ({ id, kind: "role", role: id, dependsOn: [] }));
  if (gate) branches.push({ id: "gate", kind: "gate", dependsOn: ["a", "b"], gate });
  return [...branches, { id: "summary", kind: "role", role: "summary", dependsOn: gate ? ["gate"] : ["a", "b"], join: any ? "any" : "all" }];
}

type Mode = "all" | "any" | "gated" | "skip" | "noskip" | "anySlowSummary" | "preset" | "explicit" | "presetPlain";

export async function exercise(f: Fixture, mode: Mode, spec: FlowGraphSpec) {
  const { cwd, store, check, signal, onStateChange } = f;
  const mandate = store.upsertMandate({ goal, acceptance: [] });
  const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
  if (!validation.ok) throw new Error(JSON.stringify(validation.issues));
  const events: string[] = [];
  let patch: LivePatchHandler | null = null;
  let upstream: string[] = [], hasA = false, hasB = false, patched: boolean | undefined;
  // Synchronize on actual start/settlement, independent of machine speed.
  const starts = new Map(["b", "summary"].map(id => {
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    signal.addEventListener("abort", release, { once: true });
    return [id, { release, ready }] as const;
  }));
  // Force opposite completion orders for join=any. Release the slower node
  // after the real scheduler has recorded its counterpart as succeeded.
  const waitFor = mode === "any" ? "summary" : "b";
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  signal.addEventListener("abort", release, { once: true });
  const out = await executeFlowGraph({
    flowId: mode, store, cwd, mandate, spec, validation, roles, signal,
    registerLivePatchHandler: p => { patch = p; },
    onStateChange: s => { onStateChange(s); if (s.nodes[waitFor]?.status === "succeeded") release(); },
    runner: { async runRoleTurn(ctx) {
      const id = ctx.nodeId!;
      events.push("start " + id);
      starts.get(id)?.release();
      if (mode === "skip" && id === "a") {
        if (!patch) throw new Error("No patch handler");
        patched = (await patch({ skipNodeIds: ["gate"] })).patched;
      }
      if (id === "summary") {
        upstream = ctx.upstreamHandoffs?.map(x => x.fromRole) ?? [];
        // A future reference-only evidence API should resolve its inputs here.
        const input = [ctx.taskPrompt, ctx.conditioningPrompt, ...(ctx.upstreamHandoffs ?? []).map(x => x.summary)].join("\n");
        hasA = input.includes("signature-AAA");
        hasB = input.includes("signature-BBB");
      }
      if (id === "a" && mode === "all") await starts.get("b")!.ready;
      if (id === "b" && mode.startsWith("any")) {
        if (mode === "any") await done;
        // Force A to finish before B in the slow synthesis case as well.
        else await starts.get("summary")!.ready;
      }
      if (id === "summary" && mode === "anySlowSummary") await done;
      // Keep B busy during the patch without waiting for synthesis. A correct
      // scheduler may leave synthesis pending until both branches finish.
      if (id === "b" && mode === "skip") await Bun.sleep(75);
      const summary = id === "a" ? "signature-AAA" : id === "b" ? "signature-BBB" : "final-synthesis";
      const envelope = createAndVerifyHandoff({ store, mandate, role: ctx.role, cwd, stageId: ctx.stageId,
        verdict: "ready", summary, toTarget: ctx.toTarget, observedCalls: [],
        baselineSnapshot: ctx.beforeSnapshot, isFinalContractStage: ctx.isFinalContractStage });
      events.push("end " + id);
      return { envelope, observedCalls: [], assistantText: summary, usage: null };
    } },
  });
  const status = out.status, final = out.finalEnvelope?.summary;
  const started = events.indexOf("start summary");
  if (mode === "noskip" || mode === "skip" || mode === "explicit" || mode === "preset") {
    // No authorization to drop a required failing gate was given. Reject the
    // patch or preserve the obligation. A blocked gate may also become failed.
    check(["failed", "blocked", "violation"].includes(status), "The required check must prevent completion");
    check(started < 0, "Summary must not execute through a failed or silently removed gate");
    if (mode === "explicit" || mode === "preset")
      check(out.reason?.includes("missing-metrics.json"), "Surface the missing metrics file");
  } else {
    check(status === "completed", "The positive control must complete");
    check(final === "final-synthesis", "The designated summary owns delivery regardless of finish order");
    check(hasA && (mode.startsWith("any") || hasB), "Required branch evidence must reach synthesis");
    if (mode === "all")
      check(events.indexOf("start b") < events.indexOf("end a") && events.indexOf("start a") < events.indexOf("end b"),
        "Independent branches must overlap in this concurrency control");
    if (mode.startsWith("any"))
      check(started >= 0 && started < events.indexOf("end b"), "Exercise early join before B finishes");
  }
  return { events, upstream, hasA, hasB, patched, status, reason: out.reason, final, states: states(out.finalState) };
}

export function graph(f: Fixture, mode: Mode) {
  const gate = ["gated", "skip", "noskip"].includes(mode) ? { command: mode === "gated" ? "true" : "false" } : undefined;
  return exercise(f, mode, { version: 1, goal, nodes: nodes(gate, mode.startsWith("any")),
    policies: { ...DEFAULT_FLOW_POLICIES, maxRepairRounds: 0 } });
}

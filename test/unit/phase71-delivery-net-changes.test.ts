import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DocDriftSummary } from "../../src/core/doc-drift.ts";
import { hashFileExactSync } from "../../src/core/fs.ts";
import type { FlowMachineState } from "../../src/core/graph-types.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope } from "../../src/core/types.ts";
import { executeFlowGraph, type ExecuteFlowGraphInput } from "../../src/flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { buildFlowGraphSnapshot } from "../../src/flow/machine.ts";
import { enrichAuthoritativeFlowPayload } from "../../src/omp/flow-delivery.ts";
import { formatFlowEventReport } from "../../src/omp/hub-helpers.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { changedFiles } from "./delivery-fixtures.ts";
import { clearDeliveryFixtures, dev, fixture, git } from "./delivery-graph-fixture.ts";

afterEach(clearDeliveryFixtures);

function persist(store: EnhanceStore, state: FlowMachineState) {
  const cp = store.getFlowCheckpoint(state.flowId)!;
  store.saveFlowCheckpoint({
    ...cp, status: state.status, machineStateJson: JSON.stringify(state),
    snapshotJson: JSON.stringify({ graphSnapshot: buildFlowGraphSnapshot(state) }),
    lastHandoffId: state.nodes["writer-2"]?.lastHandoff?.id ?? state.nodes["writer-1"]?.lastHandoff?.id ?? null,
  });
}

for (const vcs of ["git", "plain"] as const) {
  for (const changeManifest of [true, false]) {
    test(`${vcs} delivery records only final net changes after two writers (manifest changed: ${changeManifest})`, async () => {
      const spec = compileLinearChain([dev, dev], "Deliver configuration");
      if (vcs === "plain") {
        spec.nodes[1]!.dependsOn = ["pause"];
        spec.nodes.splice(1, 0, { id: "pause", kind: "human", dependsOn: ["writer-1"], human: { prompt: "Continue?" } });
      }
      const f = fixture(() => { throw new Error("unexpected default fixture writer"); }, spec);
      writeFileSync(path.join(f.cwd, "README.md"), "original\n");
      writeFileSync(path.join(f.cwd, "package.json"), "{}\n");
      if (vcs === "git") {
        git(f.cwd, "add", "README.md", "package.json");
        git(f.cwd, "commit", "-qm", "fixed launch baseline");
      } else rmSync(path.join(f.cwd, ".git"), { recursive: true });
      const originalReadme = hashFileExactSync(path.join(f.cwd, "README.md"))!.sha256;
      const writers: string[] = [], expected = changeManifest ? ["package.json"] : [];
      let store = f.store;
      const run = (initialState?: FlowMachineState) => {
        const input: ExecuteFlowGraphInput = {
          ...f.input, store, initialState,
          ...(initialState ? { resumeReplyText: "Continue", resumeTargetNodeId: "pause" } : {}),
          validation: validateFlowGraph({ spec, roles: f.input.roles, isGitRepo: vcs === "git" }),
          onStateChange: state => persist(store, state),
          runner: { async runRoleTurn(ctx) {
            writers.push(ctx.nodeId!);
            const first = ctx.nodeId === "writer-1";
            writeFileSync(path.join(ctx.cwd, "README.md"), first ? "interim\n" : "original\n");
            const files = ["README.md"], temporary = "bin/transient";
            if (first) {
              mkdirSync(path.join(ctx.cwd, "bin"), { recursive: true });
              writeFileSync(path.join(ctx.cwd, temporary), "temporary helper");
              files.push(temporary);
              if (changeManifest) {
                writeFileSync(path.join(ctx.cwd, "package.json"), '{"version":"2"}\n');
                files.push("package.json");
              }
            } else rmSync(path.join(ctx.cwd, temporary));
            const envelope: HandoffEnvelope = {
              id: "h-" + ctx.nodeId, mandateId: ctx.mandate.id, mandateRev: ctx.mandate.rev, parentHandoffId: ctx.upstreamHandoff?.id ?? null,
              fromRole: dev.id, toTarget: ctx.toTarget, verdict: "ready", summary: "Updated configuration",
              artifacts: changedFiles(ctx.cwd, ...files), deletedFiles: first ? [] : [temporary],
              verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
            };
            ctx.store.saveHandoff(envelope);
            return { envelope, observedCalls: [], assistantText: "Updated configuration", usage: null };
          } },
        };
        return executeFlowGraph(input);
      };
      try {
        let outcome = await run();
        if (vcs === "plain") {
          expect(outcome.status, outcome.reason).toBe("waiting_input");
          expect(writers).toEqual(["writer-1"]);
          const id = f.input.mandate.id;
          expect(store.getWorkspaceBaseline(f.flowId, id)?.get("README.md")).toBe(originalReadme);
          store.close();
          store = new EnhanceStore(path.join(f.cwd, ".omp-enhance", "state.sqlite"));
          const cp = store.getFlowCheckpoint(f.flowId)!;
          expect(cp.status).toBe("waiting_input");
          expect(store.getWorkspaceBaseline(f.flowId, id)?.get("README.md")).toBe(originalReadme);
          outcome = await run(JSON.parse(cp.machineStateJson!));
        }
        expect(outcome.status, outcome.reason).toBe("completed");
        expect(writers).toEqual(["writer-1", "writer-2"]);
        expect(outcome.netChangedFiles).toEqual(expected);
        expect(outcome.finalState.netChangedFiles).toEqual(expected);
        expect(buildFlowGraphSnapshot(outcome.finalState).netChangedFiles).toEqual(expected);
        const cp = store.getFlowCheckpoint(f.flowId)!;
        expect(cp.status).toBe("completed");
        expect(JSON.parse(cp.machineStateJson!).netChangedFiles).toEqual(expected);
        expect(store.getWorkspaceBaseline(f.flowId, f.input.mandate.id)).toBeNull();
        if (vcs === "git") {
          expect(outcome.mergedCommitSha).toBeTruthy();
          expect(git(f.cwd, "diff", "--name-only", "HEAD", outcome.mergedCommitSha!)).toBe(expected.join("\n"));
        }
        const ctx = { cwd: f.cwd, isProjectTrusted: () => false, sessionManager: { getSessionId: () => "net-docs" } };
        const hub = createWorkspaceHub({ cwd: f.cwd }, { pluginLockPath: path.join(f.cwd, "plugin-lock.json") });
        try {
          const ws = hub.getWorkspace(ctx);
          const opts = { flowId: f.flowId, mandateId: f.input.mandate.id };
          const summary = enrichAuthoritativeFlowPayload(ws, outcome, opts);
          const history = enrichAuthoritativeFlowPayload(ws, { status: "completed" }, opts);
          const hint = summary.docDrift as DocDriftSummary | undefined;
          const event = formatFlowEventReport({ targetWs: ws, originWs: ws, ctx, flowId: f.flowId, mandate: f.input.mandate, roleChain: ["writer"], result: outcome });
          expect(history.docDrift).toEqual(hint);
          expect(hint?.triggers ?? []).toEqual(expected);
          const hintLines = event.split("\n").filter(line => line.includes("Doc sync hint"));
          expect(hintLines).toHaveLength(changeManifest ? 1 : 0);
          if (changeManifest) expect(hintLines[0]).toContain(hint!.summary);
        } finally { hub.disposeAll(); }
      } finally { store.close(); }
    });
  }
}

test("v35 checkpoints survive migration and baseline retries keep the original tree", () => {
  const f = fixture(() => []);
  const { dbPath } = f.store, id = f.input.mandate.id;
  f.store.close();
  const legacy = new Database(dbPath);
  try { legacy.exec("DROP TABLE flow_workspace_baselines; PRAGMA user_version=35"); }
  finally { legacy.close(); }
  const store = new EnhanceStore(dbPath);
  try {
    expect(store.getFlowCheckpoint(f.flowId)?.mandateId).toBe(id);
    expect(store.getWorkspaceBaseline(f.flowId, id)).toBeNull();
    store.saveWorkspaceBaseline(f.flowId, id, [["README.md", "first"]]);
    store.saveWorkspaceBaseline(f.flowId, id, [["README.md", "second"]]);
    expect(store.getWorkspaceBaseline(f.flowId, id)?.get("README.md")).toBe("first");
  } finally { store.close(); }
});

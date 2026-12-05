import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotFromCheckpoint } from "../../src/flow/state.ts";
import { annotateOutboxReportWithLiveDrift } from "../../src/omp/cross-flow-lineage.ts";
import { resolveVerifyFollowupContext } from "../../src/omp/hub-helpers.ts";
import type { ManagedWorkspace } from "../../src/omp/workspace.ts";
import { snapshotPendingItems } from "../../src/ui/flow-cards.ts";
import { changedFiles } from "./delivery-fixtures.ts";
import type { FlowGraphSpec } from "../../src/core/graph-types.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, RoleSpec } from "../../src/core/types.ts";
import { executeFlowGraph, type ExecuteFlowGraphInput } from "../../src/flow/executor.ts";
import { compileFanOutJoin, compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createGitWorktreeManager, undoFlowChanges } from "../../src/flow/worktree.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
const dev: RoleSpec = {
  id: "writer", name: "writer", description: "writer", source: "builtin", filePath: "writer.yaml", contentSha256: "test",
  model: "inherit", method: [], stance: "write",
  permissions: { tools: ["read", "write"], writable: ["**"], protected: [".git/**"] },
  exit: { requireToolEvidence: false, criteria: [] },
};
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture(
  write: (dir: string, node: string) => string[],
  spec: FlowGraphSpec = compileLinearChain([dev], "Deliver files"),
) {
  const cwd = mkdtempSync(path.join(tmpdir(), "wave1-delivery-"));
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
  git(cwd, "init", "-q");
  git(cwd, "config", "user.name", "Delivery test");
  git(cwd, "config", "user.email", "test@local");
  writeFileSync(path.join(cwd, "old.txt"), "original\n");
  git(cwd, "add", "old.txt");
  git(cwd, "commit", "-qm", "base");
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
  cleanups.push(() => store.close());
  const flowId = "test-delivery", mandate = store.upsertMandate({ flowId, goal: spec.goal });
  store.saveFlowCheckpoint({
    flowId, mandateId: mandate.id, goal: spec.goal, cwd, roleChain: ["writer"], status: "running",
    currentIndex: 0, repairRound: 0, lastHandoffId: null, maxRepairRounds: 1, snapshotJson: "{}", updatedAt: new Date().toISOString(),
  });
  const roles = new Map([[dev.id, dev]]);
  const validation = validateFlowGraph({ spec, roles, isGitRepo: true });
  expect(validation.ok).toBe(true);
  const manager = createGitWorktreeManager();
  const calls: string[] = [];
  const input: ExecuteFlowGraphInput = {
    cwd, store, flowId, mandate, spec, roles, validation, worktreeManager: manager,
    runner: {
      async runRoleTurn(ctx) {
        calls.push(ctx.nodeId!);
        const files = write(ctx.cwd, ctx.nodeId!);
        const envelope: HandoffEnvelope = {
          id: `ho-${calls.length}`, mandateId: mandate.id, mandateRev: ctx.mandate.rev, parentHandoffId: null,
          fromRole: dev.id, toTarget: ctx.toTarget, verdict: "ready", summary: "Reviewed",
          artifacts: changedFiles(ctx.cwd, ...files),
          verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
        };
        store.saveHandoff(envelope);
        return { envelope, observedCalls: [], assistantText: "Reviewed", usage: null };
      },
    },
  };
  return { input, manager, calls, cwd, store, flowId };
}

function writeAnswer(dir: string): string[] {
  writeFileSync(path.join(dir, "answer.txt"), "reviewed\n");
  return ["answer.txt"];
}

describe("Wave 1 immutable Git delivery", () => {
  for (const action of ["excluded", "rename", "empty-receipt", "clean-filter"] as const) {
    test(`${action} blocks the actual candidate and preserves it without touching main`, async () => {
      const { input, cwd, store } = fixture((dir) => {
        if (action === "rename") {
          renameSync(path.join(dir, "old.txt"), path.join(dir, "answer.txt"));
          git(dir, "add", "-A");
          return ["answer.txt"];
        }
        writeAnswer(dir);
        return action === "empty-receipt" ? [] : ["answer.txt"];
      });
      if (action === "excluded") writeFileSync(path.join(cwd, ".git/info/exclude"), "answer.txt\n");
      if (action === "clean-filter") {
        writeFileSync(path.join(cwd, ".git/info/attributes"), "answer.txt filter=mutate\n");
        git(cwd, "config", "filter.mutate.clean", "sed s/reviewed/altered/g");
      }
      const checkpoints: string[] = [];
      const result = await executeFlowGraph({ ...input, onStateChange(s) { checkpoints.push(s.status); } });
      expect(result.status).toBe("blocked");
      expect(checkpoints).not.toContain("completed");
      expect(result.reason).toMatch(/missing|undeclared|content_drifted/);
      expect(store.getMandate(input.mandate.id)?.status).not.toBe("completed");
      expect(git(cwd, "cat-file", "-t", result.finalState.pendingLanding!.candidateCommitSha)).toBe("commit");
      expect(readFileSync(path.join(cwd, "old.txt"), "utf8")).toBe("original\n");
      expect(existsSync(path.join(cwd, "answer.txt"))).toBe(false);
    });
  }

  test("an author commit and a legitimate later replacement land exactly once, bypass hooks and support undo", async () => {
    const { input, cwd, flowId } = fixture((dir, node) => {
      writeAnswer(dir);
      if (node === "writer-1") {
        git(dir, "add", "answer.txt");
        git(dir, "commit", "--no-verify", "-qm", "author");
      } else writeFileSync(path.join(dir, "answer.txt"), "successor\n");
      return ["answer.txt"];
    }, compileLinearChain([dev, dev], "Replace reviewed output"));
    const hook = path.join(cwd, ".git/hooks/pre-commit");
    writeFileSync(hook, "#!/bin/sh\necho unreviewed > answer.txt\ngit add answer.txt\n");
    chmodSync(hook, 0o755);
    const result = await executeFlowGraph(input);
    expect(result.status).toBe("completed");
    expect(result.finalState.mainWorkspaceModified).toBe(true);
    expect(readFileSync(path.join(cwd, "answer.txt"), "utf8")).toBe("successor\n");
    expect(git(cwd, "show", `${result.mergedCommitSha}:answer.txt`)).toBe("successor");
    expect(undoFlowChanges(cwd, flowId).ok).toBe(true);
    expect(existsSync(path.join(cwd, "answer.txt"))).toBe(false);
  });

  test("late input holds a pinned SHA, keeps the mandate open, and resumes without rerunning a writer", async () => {
    const { input, cwd, store, flowId, calls } = fixture(writeAnswer);
    const held = await executeFlowGraph({
      ...input,
      onStateChange(s) {
        if (s.pendingLanding && s.status === "running") {
          store.recordPendingFlowInput({ inputId: "late", sessionId: "s", flowId, text: "pause" });
        }
      },
    });
    expect(held.status).toBe("interrupted");
    expect(held.finalState.pendingInputHeld).toBe(true);
    expect(store.getMandate(input.mandate.id)?.status).not.toBe("completed");
    expect(existsSync(path.join(cwd, "answer.txt"))).toBe(false);
    store.resolvePendingFlowInput(flowId, { inputId: "late", classification: "query", status: "resolved" });
    const resumed = await executeFlowGraph({ ...input, initialState: structuredClone(held.finalState) });
    expect(resumed.status).toBe("completed");
    expect(resumed.mergedCommitSha).toBe(held.finalState.pendingLanding!.candidateCommitSha);
    expect(calls).toHaveLength(1);
    expect(readFileSync(path.join(cwd, "answer.txt"), "utf8")).toBe("reviewed\n");
  });

  test("a revised mandate re-dispatches the writer and supersedes the held solo candidate", async () => {
    let revision = 0;
    const { input, cwd, store, flowId, calls } = fixture((dir) => {
      writeFileSync(path.join(dir, "answer.txt"), `revision ${++revision}\n`);
      return ["answer.txt"];
    });
    const held = await executeFlowGraph({
      ...input, onStateChange(s) {
        if (s.pendingLanding && s.status === "running") {
          store.recordPendingFlowInput({ inputId: "late", sessionId: "s", flowId, text: "revise" });
        }
      },
    });
    expect(held.status).toBe("interrupted");
    const first = held.finalState.pendingLanding!.candidateCommitSha;
    const { mandate } = store.reviseMandate({ mandateId: input.mandate.id, goal: "Revise the answer" });
    store.resolvePendingFlowInput(flowId, { inputId: "late", status: "resolved" });
    const resumed = await executeFlowGraph({ ...input, mandate, initialState: structuredClone(held.finalState) });
    expect(resumed.status, resumed.reason).toBe("completed");
    expect(calls).toHaveLength(2);
    expect(resumed.mergedCommitSha).not.toBe(first);
    expect(git(cwd, "show", `${first}:answer.txt`)).toBe("revision 1");
    expect(git(cwd, "show", `${resumed.mergedCommitSha}:answer.txt`)).toBe("revision 2");
    expect(readFileSync(path.join(cwd, "answer.txt"), "utf8")).toBe("revision 2\n");
  });

  test("unchanged reviewed paths are still checked in main before applying other changes", async () => {
    const { input, cwd } = fixture((dir) => {
      writeAnswer(dir);
      writeFileSync(path.join(cwd, "old.txt"), "user change\n");
      return ["answer.txt", "old.txt"];
    });
    const result = await executeFlowGraph(input);
    expect(result.status).toBe("waiting_input");
    expect(result.mainWorkspaceModified).toBe(false);
    expect(result.reason).toContain("old.txt");
    expect(existsSync(path.join(cwd, "answer.txt"))).toBe(false);
    expect(readFileSync(path.join(cwd, "old.txt"), "utf8")).toBe("user change\n");
    expect(git(cwd, "show", `${result.mergedRef}:answer.txt`)).toBe("reviewed");
  });

  test("undo bookkeeping failure after a real apply reports the write and preserves the candidate", async () => {
    const { input, cwd, flowId } = fixture(writeAnswer);
    // A file ref prevents creation of its /before and /after children.
    git(cwd, "update-ref", `refs/omp-enhance-undo/${flowId}`, "HEAD");
    const result = await executeFlowGraph(input);
    expect(result.status).toBe("waiting_input");
    expect(result.mainWorkspaceModified).toBe(true);
    expect(result.reason).toContain("mainWorkspaceModified=true");
    expect(readFileSync(path.join(cwd, "answer.txt"), "utf8")).toBe("reviewed\n");
    expect(git(cwd, "rev-parse", result.mergedRef!)).toBe(result.finalState.pendingLanding!.candidateCommitSha);
  });

  for (const mode of ["apply", "branch_preview"] as const) {
    test(`parallel ${mode} gates the pinned tree before publication`, async () => {
      const spec = compileFanOutJoin({
        goal: "two files", merge: { landingMode: mode },
        shards: ["a", "b"].map((id) => ({ id, brief: id, role: dev.id, workspace: "worktree", writableScope: [id] })),
        gate: { command: "test -f a && test -f b" },
      });
      const { input, cwd, manager } = fixture((dir, id) => {
        writeFileSync(path.join(dir, id), id);
        return [id];
      }, spec);
      if (mode === "apply") {
        // Corrupt a real committed worker ref after its receipt, before Git constructs the merge.
        const prepare = manager.prepareMergeCandidate.bind(manager);
        manager.prepareMergeCandidate = async (args) => {
          const source = args.sourceRefs.a!;
          await manager.withCommitWorktree!({ cwd, flowId: input.flowId, nodeId: "tamper", commitRef: source }, async ({ worktreePath }) => {
            writeFileSync(path.join(worktreePath, "a"), "altered");
            git(worktreePath, "commit", "-qam", "alter");
            git(worktreePath, "update-ref", source, "HEAD");
          });
          return prepare(args);
        };
      }
      const result = await executeFlowGraph(input);
      expect(result.finalState.nodes["verify-gate"]!.lastGateEvidence?.testedCommitSha).toBe(
        result.finalState.pendingLanding?.candidateCommitSha ?? result.mergedCommitSha ?? undefined,
      );
      if (mode === "apply") {
        expect(result.status).toBe("blocked");
        expect(result.reason).toContain("content_drifted");
      } else {
        expect(result.status).toBe("completed");
        expect(git(cwd, "rev-parse", result.mergedRef!)).toBe(result.mergedCommitSha!);
        expect(git(cwd, "show", `${result.mergedRef}:b`)).toBe("b");
      }
      expect(existsSync(path.join(cwd, "a"))).toBe(false);
      expect(existsSync(path.join(cwd, "b"))).toBe(false);
    });
  }
});

test("preview checks use the pinned ref, follow-up compares main separately, and outbox honors final deletions", () => {
  const { cwd, store, flowId } = fixture(writeAnswer);
  const original = git(cwd, "rev-parse", "HEAD");
  writeAnswer(cwd);
  const [answer] = changedFiles(cwd, "answer.txt");
  const [draft] = changedFiles(cwd, "old.txt");
  rmSync(path.join(cwd, "old.txt"));
  git(cwd, "add", "answer.txt", "old.txt");
  git(cwd, "commit", "-qm", "preview");
  const mergedRef = "omp-enhance/test", mergedCommitSha = git(cwd, "rev-parse", "HEAD");
  git(cwd, "branch", mergedRef);
  git(cwd, "switch", "-q", "--detach", original);
  const cp = store.getFlowCheckpoint(flowId)!;
  const receipt = { verdict: "ready", fromRole: "writer", mandateRev: 1 };
  const snapshot = {
    graphSnapshot: { nodes: [], mergedRef, mergedCommitSha },
    inheritedVerificationChecks: [{ id: "checked", status: "passed", inputDigests: { "answer.txt": answer!.sha256 } }],
    stages: [
      { envelope: { ...receipt, id: "draft", artifacts: [draft] } },
      { envelope: { ...receipt, id: "final", artifacts: [answer], deletedFiles: ["old.txt"] } },
    ],
  };
  const save = () => store.saveFlowCheckpoint({ ...cp, status: "completed", snapshotJson: JSON.stringify(snapshot) });
  save();
  const read = () => snapshotFromCheckpoint(store.getFlowCheckpoint(flowId)!, cwd);
  const ws = { cwd, store, room: { getSnapshot: read } } as unknown as ManagedWorkspace;
  const rec = { flowId, flowStatus: "completed", report: "done" } as Parameters<typeof annotateOutboxReportWithLiveDrift>[1];
  const report = () => annotateOutboxReportWithLiveDrift(ws, rec);
  expect(snapshotPendingItems(read())).toEqual([]);
  expect(report()).toBe("done");
  const follow = resolveVerifyFollowupContext(ws, flowId);
  expect(follow.sourcePreview).toEqual({ mergedRef, mergedCommitSha, issues: [] });
  expect(follow.artifactChecks).toMatchObject([{ path: "answer.txt", integrity: "missing" }]);
  expect(follow.mergedConstraints.join(" ")).toContain("main workspace");
  expect(follow.inheritedChecks.find(c => c.id === "checked")?.status).toBe("pending");
  git(cwd, "branch", "-f", mergedRef, original);
  expect(snapshotPendingItems(read()).join(" ")).toContain("preview");
  expect(report()).toContain("artifact_drift");
  expect(resolveVerifyFollowupContext(ws, flowId).sourcePreview?.issues.length).toBeGreaterThan(0);

  // The same receipts landed in the workspace. Reappearance is drift, including a dangling symlink.
  git(cwd, "switch", "-q", "--detach", mergedCommitSha);
  Object.assign(snapshot.graphSnapshot, { mergedRef: null, mergedCommitSha: null });
  save();
  expect(report()).toBe("done");
  symlinkSync("absent", path.join(cwd, "old.txt"));
  expect(report()).toContain("old.txt");

  // A held draft never declared as a final output is history even without a deletion receipt.
  const final = { ...snapshot.stages[1]!.envelope, deletedFiles: [] };
  const machine = {
    status: "completed", nodeOrder: ["writer"],
    nodes: { writer: { status: "succeeded", lastHandoff: final } },
  };
  store.saveFlowCheckpoint({
    ...cp, status: "completed", machineStateJson: JSON.stringify(machine),
    snapshotJson: JSON.stringify({
      ...snapshot, stages: [
        { envelope: { ...snapshot.stages[0]!.envelope, verdict: "needs_input" } }, { envelope: final },
      ],
    }),
  });
  expect(report()).toBe("done");
  expect(resolveVerifyFollowupContext(ws, flowId).artifactChecks.map(a => a.path)).toEqual(["answer.txt"]);
});

import { expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FlowGraphSpec } from "../../src/core/graph-types.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, RoleSpec } from "../../src/core/types.ts";
import type { ExecuteFlowGraphInput } from "../../src/flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createGitWorktreeManager } from "../../src/flow/worktree.ts";
import { changedFiles } from "./delivery-fixtures.ts";

export const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
export const dev: RoleSpec = {
  id: "writer", name: "writer", description: "writer", source: "builtin", filePath: "writer.yaml", contentSha256: "test",
  model: "inherit", method: [], stance: "write",
  permissions: { tools: ["read", "write"], writable: ["**"], protected: [".git/**"] },
  exit: { requireToolEvidence: false, criteria: [] },
};
const cleanups: Array<() => void> = [];
export function clearDeliveryFixtures() { while (cleanups.length) cleanups.pop()!(); }

export function fixture(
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

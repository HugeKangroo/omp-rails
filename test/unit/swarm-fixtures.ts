import { expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_FLOW_POLICIES, type FlowGraphSpec } from "../../src/core/graph-types.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { HandoffEnvelope, RoleSpec } from "../../src/core/types.ts";
import { validateFlowGraph } from "../../src/flow/graph.ts";

export const writer: RoleSpec = {
  id: "writer", name: "Writer", description: "Write", source: "builtin", filePath: "writer.yaml", contentSha256: "fixture",
  model: "inherit", method: [], stance: "write",
  permissions: { tools: ["read", "write"], writable: ["**"], protected: [".git/**"] },
  exit: { requireToolEvidence: false, criteria: [] },
};
export const judge: RoleSpec = {
  ...writer, id: "reviewer", stance: "read", permissions: { tools: ["read"], writable: [], protected: [".git/**"] },
};
export const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
export const read = (cwd: string, name: string) => readFileSync(path.join(cwd, name), "utf8");
const clean: Array<() => void> = [];
export function cleanupSwarmFixtures() { while (clean.length) clean.pop()!(); }

export function fixture(mixed: boolean) {
  const cwd = mkdtempSync(path.join(tmpdir(), "wave1-swarm-"));
  clean.push(() => rmSync(cwd, { recursive: true, force: true }));
  git(cwd, "init", "-q");
  git(cwd, "config", "user.name", "Fixture");
  git(cwd, "config", "user.email", "test@local");
  git(cwd, "commit", "--allow-empty", "-qm", "base");
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
  clean.push(() => store.close());
  const flowId = "swarm", mandate = store.upsertMandate({ flowId, goal: "Deliver files" });
  const roles = new Map([[writer.id, writer], [judge.id, judge]]);
  const spec: FlowGraphSpec = {
    version: 1, preset: "custom", goal: mandate.goal, deliveryNodeId: "lead",
    nodes: [{ id: "lead", kind: "role", role: writer.id, dependsOn: [], workspace: "inherit", writableScope: ["docs/**"] }],
    policies: { ...DEFAULT_FLOW_POLICIES, maxConcurrency: 4, soloBlindCritiqueMode: "off" },
  };
  if (mixed) spec.nodes.push(
    { id: "other", kind: "role", role: writer.id, dependsOn: [], workspace: "worktree", writableScope: ["other.txt"] },
    { id: "merge", kind: "merge", dependsOn: ["other"], merge: { sourceNodeIds: ["other"], landingMode: "apply" } },
  );
  const validation = validateFlowGraph({ spec, roles, isGitRepo: true });
  expect(validation.issues).toEqual([]);
  const receipt = (id: string): HandoffEnvelope => ({
    id, mandateId: mandate.id, mandateRev: mandate.rev, parentHandoffId: null, fromRole: writer.id,
    toTarget: "user", verdict: "ready", summary: "Reviewed", artifacts: [], verifiedFacts: [], openRisks: [],
    feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
  });
  return { cwd, flowId, mandate, store, roles, spec, validation, receipt };
}

import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  computeSnapshotFingerprint, findBoundaryViolations, MAX_STREAM_HASH_BYTES, shouldIncludeInWorkspaceSnapshot,
  snapshotSinglePathSync, snapshotWorkspace, verifyArtifactDigest,
} from "../../src/core/fs.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { isGlobScopeSubsetOf, resolveDelegatedRole, resolveDelegatedScope, resolveNodeEffectiveRole } from "../../src/core/scope.ts";
import { DEFAULT_ENHANCE_SETTINGS } from "../../src/core/settings.ts";
import type { FlowNodeSpec, HandoffEnvelope } from "../../src/core/types.ts";
import { verifyPublishedArtifact } from "../../src/flow/delivery-target.ts";
import { executeFlowGraph } from "../../src/flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { createInitialFlowState } from "../../src/flow/machine.ts";
import type { RoleSessionRunner } from "../../src/flow/orchestrator.ts";
import { createWorkPackageCoordinator } from "../../src/flow/work-packages.ts";
import { resolveCrossFlowLineageContext } from "../../src/omp/cross-flow-lineage.ts";
import { enrichAuthoritativeFlowPayload } from "../../src/omp/flow-delivery.ts";
import { resolveVerifyFollowupContext } from "../../src/omp/hub-helpers.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { executeSpawnSubagentsBatch } from "../../src/omp/session-delegation.ts";
import { parseRoleYaml } from "../../src/roles/serializer.ts";
import { buildStageCompanionTools, registerEnhanceTools } from "../../src/omp/tools.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function temp() {
  const dir = mkdtempSync(path.join(tmpdir(), "wave1-truth-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function write(root: string, rel: string, text: string) {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}
function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Lab", "-c", "user.email=lab@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
}
function fixture() {
  const cwd = temp();
  type Tool = { name: string; execute: (...args: unknown[]) => Promise<{ isError?: boolean; content: [{ text: string }] }> };
  const tools = new Map<string, Tool>();
  const pi = {
    cwd, registerTool: (t: Tool) => tools.set(t.name, t), getAllTools: () => [], getActiveTools: () => [],
    setActiveTools: async () => {}, sendMessage: () => {},
  };
  const hub = createWorkspaceHub(pi, { pluginLockPath: path.join(cwd, "isolated-plugin-lock.json"), globalRolesDir: path.join(cwd, "none"), builtinRolesDir: path.resolve(import.meta.dir, "../../roles") });
  cleanups.push(() => hub.disposeAll());
  registerEnhanceTools(pi, hub);
  const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "wave1", getBranch: () => [] } };
  const ws = hub.getWorkspace(ctx), { roles, store } = ws, role = roles.get("worker")!;
  const flowId = "truth", mandate = store.upsertMandate({ flowId, goal: "Deliver proof.bin" });
  return { cwd, tools, ctx, ws, roles, store, role, flowId, mandate };
}

test("Git index wins over every ignore layer, including dist, subdirectory cwd and linked worktrees", () => {
  const root = temp();
  git(root, "init", "-q");
  const rules = ["root", "nested", "info", "global", "dist"];
  for (const name of rules) write(root, `pkg/${name}/source.ts`, "original");
  git(root, "add", ".");
  write(root, ".gitignore", "pkg/root/\npkg/dist/\npkg/hidden/\n!pkg/hidden/revive.ts\n!pkg/info/keep.ts\n");
  write(root, "pkg/nested/.gitignore", "*.ts\n");
  write(root, ".git/info/exclude", "pkg/info/*.ts\n");
  write(root, "global", "pkg/global/*.ts\n");
  git(root, "config", "core.excludesFile", path.join(root, "global"));
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  const linked = path.join(temp(), "linked");
  git(root, "worktree", "add", "-q", "--detach", linked);
  for (const base of [root, linked]) {
    const cwd = path.join(base, "pkg");
    write(cwd, "hidden/revive.ts", "ignored");
    write(cwd, "info/keep.ts", "included by higher priority");
    for (const name of rules) write(cwd, `${name}/generated.ts`, "ignored");
    const before = snapshotWorkspace(cwd);
    expect(before.has("hidden/revive.ts")).toBe(false);
    expect(before.has("info/keep.ts")).toBe(true);
    const tracker = new TurnTracker();
    tracker.beginTurn(cwd);
    for (const name of rules) {
      const p = `${name}/source.ts`;
      expect(before.has(p)).toBe(true);
      expect(before.has(`${name}/generated.ts`)).toBe(false);
      expect(shouldIncludeInWorkspaceSnapshot(cwd, p)).toBe(true);
      write(cwd, p, "broken");
    }
    const call = tracker.recordToolExecutionEnd(cwd, { toolName: "bash", toolCallId: "test", input: { command: "true" }, exitCode: 0 });
    const after = snapshotWorkspace(cwd);
    expect(call.testedTreeFingerprint).toBe(computeSnapshotFingerprint(after));
    expect(call.testedTreeFingerprint).not.toBe(computeSnapshotFingerprint(before));
    expect(findBoundaryViolations({ cwd, before, after, permissions: { protected: ["**/source.ts"] } }))
      .toEqual(rules.map(n => `${n}/source.ts`).sort());
    const audits: boolean[] = [];
    tracker.onSnapshotRulesChanged = snap => { audits.push(snap.has("info/generated.ts")); };
    write(root, ".git/info/exclude", "");
    tracker.recordToolExecutionEnd(cwd, { toolName: "ast_edit", toolCallId: "edit", input: {} });
    write(root, ".git/info/exclude", "pkg/info/*.ts\n");
    tracker.recordToolExecutionEnd(cwd, { toolName: "bash", toolCallId: "edit2", input: { command: "false" }, exitCode: 1 });
    expect(audits).toEqual([true, false]);
  }
});

test("real passing receipts survive ignored output but fail for both reviewers when tracked code breaks", () => {
  const { store } = fixture(), cwd = temp();
  git(cwd, "init", "-q");
  write(cwd, "src/source.ts", "export const result = 42");
  write(cwd, "value.test.ts", "import {test,expect} from 'bun:test'; import {result} from './src/source'; test('value',()=>expect(result).toBe(42))");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "base");
  write(cwd, "src/.gitignore", "*.ts\n");
  const tracker = new TurnTracker();
  tracker.beginTurn(cwd);
  const run = () => spawnSync("bun", ["test"], { cwd, encoding: "utf8" });
  const result = run();
  expect(result.status).toBe(0);
  tracker.recordToolExecutionEnd(cwd, {
    toolName: "bash", toolCallId: "tested", args: { command: "bun test" }, exitCode: 0,
    result: { content: [{ type: "text", text: result.stdout + result.stderr }] },
  });
  const reviewers = ["packs/software/qa", "verifier"].map(name => {
    const file = path.resolve(import.meta.dir, "../../roles", name + ".yaml");
    const role = parseRoleYaml(readFileSync(file, "utf8"), "builtin", file);
    const mandate = store.upsertMandate({ goal: "Verify value", sessionId: role.id });
    // Refresh the boundary baseline to isolate stale evidence from write permissions.
    return () => createAndVerifyHandoff({
      cwd, role, store, mandate, verdict: "ready", summary: "Verified value",
      baselineSnapshot: snapshotWorkspace(cwd), observedCalls: tracker.getObservedCalls(),
    });
  });
  write(cwd, "src/generated.ts", "ignored");
  for (const review of reviewers) expect(review().verdict).toBe("ready");
  write(cwd, "src/source.ts", "export const result = 3");
  expect(run().status).toBe(1);
  for (const review of reviewers) expect(review).toThrow(/changed|stale|current workspace/i);
});

test("indirect changes hidden from Git status still invalidate the tested tree", () => {
  const cwd = temp();
  git(cwd, "init", "-q");
  write(cwd, ".gitignore", ".omp/\n");
  write(cwd, "source", "one");
  write(cwd, ".omp/skills/item", "one");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "base");
  git(cwd, "update-index", "--assume-unchanged", "source");
  const tracker = new TurnTracker();
  tracker.beginTurn(cwd);
  for (const p of ["source", ".omp/skills/item"]) {
    const old = computeSnapshotFingerprint(snapshotWorkspace(cwd));
    write(cwd, p, "two");
    expect(git(cwd, "status", "--porcelain")).toBe("");
    const call = tracker.recordToolExecutionEnd(cwd, { toolName: "bash", toolCallId: p, input: { command: "true" }, exitCode: 0 });
    expect(call.testedTreeFingerprint).not.toBe(old);
    expect(call.testedTreeFingerprint).toBe(computeSnapshotFingerprint(snapshotWorkspace(cwd)));
  }
});

test("non-Git fallback prunes ignored parents and compares symlinks without following them", () => {
  const cwd = temp();
  write(cwd, ".gitignore", "out/\n!out/keep\n!local\n");
  write(cwd, ".git/info/exclude", "local\n");
  write(cwd, "out/keep", "hidden");
  write(cwd, "local", "hidden");
  const link = path.join(cwd, "alias");
  symlinkSync("missing", link);
  expect([...snapshotWorkspace(cwd).keys()].sort()).toEqual([".gitignore", "alias"]);
  expect(shouldIncludeInWorkspaceSnapshot(cwd, "out/keep")).toBe(false);
  expect(verifyArtifactDigest(link, { sha256: "symlink:missing" }).ok).toBe(true);
  expect(verifyArtifactDigest(link, { sha256: "symlink:other" }).reason).toBe("content_drifted");
});

test("a sparse artifact survives a real held resume and SQLite follow-up, but cannot prove strong content", async () => {
  const { cwd, ws, store, role, roles, flowId, mandate } = fixture();
  const spec = compileLinearChain([role], mandate.goal, { workspaceStrategy: "inherit_only", soloBlindCritiqueMode: "off" });
  const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
  const file = path.join(cwd, "proof.bin");
  store.saveFlowCheckpoint({
    flowId, mandateId: mandate.id, goal: mandate.goal, roleChain: [role.id], status: "running",
    currentIndex: 0, repairRound: 0, maxRepairRounds: 1, lastHandoffId: null,
    snapshotJson: JSON.stringify(ws.room.getSnapshot()), updatedAt: new Date().toISOString(),
  });
  let attempts = 0;
  const runner: RoleSessionRunner = { async runRoleTurn(c) {
    attempts++;
    write(cwd, "proof.bin", "x");
    truncateSync(file, MAX_STREAM_HASH_BYTES + 1);
    const observedCalls = [{ toolName: "write", toolCallId: "write", isError: false, touchedPaths: ["proof.bin"], timestamp: new Date().toISOString() }];
    const envelope = createAndVerifyHandoff({
      cwd, store, mandate, role, nodeId: c.nodeId, verdict: "ready", summary: "Produced proof.bin", artifactPaths: ["proof.bin"], observedCalls,
    });
    store.recordPendingFlowInput({ flowId, inputId: "hold", sessionId: "wave1", text: "progress?" });
    return { envelope, observedCalls, assistantText: envelope.summary, usage: null };
  } };
  const args = { cwd, store, mandate, role, roles, flowId, spec, validation, runner };
  const held = await executeFlowGraph(args);
  expect(held.finalState.pendingInputHeld, held.reason).toBe(true);
  const entry = snapshotSinglePathSync(file)!;
  expect(entry.digestKind).toBe("stat_fingerprint");
  expect(verifyArtifactDigest(file, { sha256: entry.sha256 }).ok).toBe(true);
  expect(verifyArtifactDigest(file, entry, { requireStrongHash: true }).reason).toBe("strong_hash_required");
  store.resolvePendingFlowInput(flowId, { inputId: "hold", classification: "query" });
  const result = await executeFlowGraph({ ...args, initialState: structuredClone(held.finalState), resumeReplyText: "continue" });
  expect(result.status).toBe("completed");
  expect(attempts).toBe(1);
  store.saveFlowCheckpoint({
    flowId, mandateId: mandate.id, goal: mandate.goal, roleChain: [role.id], status: result.status,
    currentIndex: 0, repairRound: 0, maxRepairRounds: 1, lastHandoffId: result.finalEnvelope!.id,
    snapshotJson: JSON.stringify({ ...ws.room.getSnapshot(), flowId, mandateId: mandate.id, status: result.status }),
    machineStateJson: JSON.stringify(result.finalState), updatedAt: new Date().toISOString(),
  });
  expect(resolveVerifyFollowupContext(ws, flowId).artifactChecks[0]?.integrity).toBe("unchanged");
  expect(enrichAuthoritativeFlowPayload(ws, result, { flowId }).deliveredArtifacts).toEqual(["proof.bin"]);
  store.saveHandoff({
    ...result.finalEnvelope!, id: "independent", fromRole: "verifier", isIndependentVerifier: true,
    artifacts: [{ ...entry, path: "proof.bin", role: "inspected" }], createdAt: new Date().toISOString(),
  });
  const lineage = () => resolveCrossFlowLineageContext(ws, { supersedesFlowId: flowId });
  expect(lineage()?.inheritedChecks[0]?.status).toBe("passed");
  truncateSync(file, 100);
  expect(lineage()?.hasArtifactDrift).toBe(true);
  expect(lineage()?.inheritedChecks[0]?.status).toBe("pending");
  expect(verifyArtifactDigest(file, entry).reason).toBe("metadata_changed");
  expect(resolveVerifyFollowupContext(ws, flowId).hasArtifactDrift).toBe(true);
  expect(enrichAuthoritativeFlowPayload(ws, result, { flowId }).deliveryState).toBe("artifact_drift");
}, 15_000);

test("published preview verification follows the pinned branch, including subsequent ref drift", () => {
  const cwd = temp();
  git(cwd, "init", "-q");
  write(cwd, "file", "preview");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "preview");
  const target = { mergedRef: "omp-enhance/project", mergedCommitSha: git(cwd, "rev-parse", "HEAD") };
  const expected = snapshotSinglePathSync(path.join(cwd, "file"))!;
  git(cwd, "branch", target.mergedRef);
  write(cwd, "file", "different");
  git(cwd, "commit", "-qam", "main");
  expect(verifyPublishedArtifact(cwd, "file", expected, target).ok).toBe(true);
  git(cwd, "branch", "-f", target.mergedRef);
  expect(verifyPublishedArtifact(cwd, "file", expected, target).ok).toBe(false);
});

test("coordinator watch cannot launch even when invoked directly; stage watch binds declared job inputs", async () => {
  const { cwd, ws, ctx, tools, store, mandate, role } = fixture();
  await ws.applyActiveRole("coordinator", ctx, true);
  const job = tools.get("enhance_job")!;
  const call = (params: object) => job.execute("job", params, undefined, undefined, ctx);
  for (const action of ["watch", "start"]) {
    const refused = await call({ action, command: "touch escaped" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("never spawns");
  }
  expect(store.listJobs()).toHaveLength(0);
  expect(existsSync(path.join(cwd, "escaped"))).toBe(false);
  const stage = buildStageCompanionTools({}, {
    cwd, store, mandate, role, epistemicItems: [], upstreamHandoff: null, toTarget: "user", conditioningPrompt: "", taskPrompt: "",
  }, DEFAULT_ENHANCE_SETTINGS).find(t => t.name === "enhance_job")!;
  expect(JSON.stringify(stage.parameters)).toContain('"inputPaths"');
  write(cwd, "input", "one");
  const params = { action: "watch", command: "true", inputPaths: ["input"], idempotencyKey: "tracked", initialDelaySec: 0.01 };
  const first = await stage.execute("start", params);
  expect(first.isError).toBeUndefined();
  const jobId = store.listJobs()[0]!.jobId;
  expect((await call({ action: "watch", jobId, initialDelaySec: 0.01 })).isError).toBeUndefined();
  write(cwd, "input", "two");
  const conflict = await stage.execute("again", params);
  expect(conflict.isError).toBe(true);
  expect(conflict.content[0].text).toContain("conflict");
}, 15_000);

test("graph admission rechecks the pinned parent and persists inherited locks, including empty scopes", async () => {
  const { cwd, role, roles, flowId, store, mandate } = fixture();
  const parent = { ...role, permissions: { ...role.permissions, protected: ["private/**"] } };
  const spec = compileLinearChain([parent], mandate.goal);
  const node = spec.nodes[0]!;
  node.writableScope = ["src/a/**"];
  node.lockedProtected = ["src/a/secret"];
  const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
  const state = createInitialFlowState({ cwd, flowId, mandateId: mandate.id, spec, validation, roleSnapshots: { worker: parent }, nowIso: new Date().toISOString() });
  const envelope: HandoffEnvelope = {
    id: "request", mandateId: mandate.id, mandateRev: 1, parentHandoffId: null, fromRole: role.id, toTarget: role.id, verdict: "ready",
    summary: "request", observedUsage: null, artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, createdAt: new Date().toISOString(),
  };
  const patches: FlowNodeSpec[] = [];
  const coord = createWorkPackageCoordinator({
    flowId, store, getState: () => state, isLoopEnded: () => false,
    enqueuePatch: async req => {
      patches.push(...structuredClone(req.patch.addNodes ?? []));
      return { patched: false, error: "admission inspected" };
    },
  });
  const effective = resolveNodeEffectiveRole(parent, node);
  if (!effective.ok) throw new Error(effective.reason);
  const cur = {
    stepCtx: { nodeId: node.id, role: effective.role, mandate, delegateSubagentBatch: coord.delegateBatch }, consultations: [],
  } as unknown as Parameters<typeof executeSpawnSubagentsBatch>[0]["cur"];
  const spawn = (writableScope?: string[]) => executeSpawnSubagentsBatch({
    cur, roles, consultationDepth: 0, params: { tasks: [{ role: role.id, brief: "test", writableScope }] },
  });
  expect((await spawn(["src/b/**"])).payload.error).toContain("exceeds effective parent");
  expect(patches).toHaveLength(0);
  await spawn();
  expect(patches[0]?.writableScope).toEqual(["src/a/**"]);
  expect(patches[0]?.lockedProtected).toEqual(["private/**", "src/a/secret"]);
  patches.length = 0;
  const dispatch = (writableScope?: string[]) => coord.delegateBatch({
    requesterNodeId: node.id, tasks: [{ role, brief: "test", writableScope }], join: "all", upstreamHandoff: envelope,
  });
  for (const scope of [["src/b/**"], ["src/{a,b}/**"], ["src/a/../b/**"], ["**"]]) {
    expect((await dispatch(scope)).status).toBe("scope_rejected");
  }
  expect(patches).toHaveLength(0);
  await dispatch();
  await dispatch([]);
  await dispatch(["src/a/deeper/**"]);
  expect(patches.map(p => p.writableScope)).toEqual([["src/a/**"], [], ["src/a/deeper/**"]]);
  const child = resolveNodeEffectiveRole(role, patches[0]!);
  expect(child.ok && child.role.permissions.protected).toEqual(["private/**", "src/a/secret"]);
  expect(isGlobScopeSubsetOf(["src/{a,b}/**"], ["src/a/**"])).toBe(false);
  expect(resolveDelegatedScope(parent, role, []).ok).toBe(true);
  const scoped = { ...role, permissions: { writable: ["src/**"], protected: ["src\\a"] } };
  expect(resolveDelegatedRole(scoped, { ...role, permissions: { writable: ["src\\a"] } }).ok).toBe(false);
  const phase = resolveNodeEffectiveRole(role, { ...node, isWorkflowPhase: true, lockedProtected: scoped.permissions.protected });
  expect(phase.ok && phase.role.permissions.protected).toContain("src\\a");
});

test("both bundled skills teach the registered start tool", () => {
  for (const name of ["interrogate", "sharpen"]) {
    const body = readFileSync(path.resolve(import.meta.dir, "../../skills", name, "SKILL.md"), "utf8");
    expect(body).toContain("enhance_flow_start(");
    expect(body).not.toMatch(/\benhance_flow\s*\(/);
  }
});

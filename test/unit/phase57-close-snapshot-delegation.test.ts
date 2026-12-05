import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { computeSnapshotFingerprint, shouldIncludeInWorkspaceSnapshot, snapshotWorkspace } from "../../src/core/fs.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import type { RoleSpec } from "../../src/core/types.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { collectStageCalls } from "../../src/omp/session-evidence.ts";
import { registerEnhanceTools } from "../../src/omp/tools.ts";
import { ForegroundWorkflowController } from "../../src/omp/workflow-fg.ts";

const roots: string[] = [];
function temp() {
  const root = mkdtempSync(path.join(tmpdir(), "close57-"));
  roots.push(root);
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function put(cwd: string, rel: string, body = "data") {
  const file = path.join(cwd, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
}

test("Git skips only untracked generated files, except root project skills, in both full and refreshed snapshots", () => {
  const cwd = temp(), git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q");
  git("config", "core.excludesFile", path.join(cwd, ".git", "empty-excludes"));
  const dirs = ["__pycache__", "pkg/.pytest_cache", "node_modules/pkg", ".omp/cache", "dist", "pkg/build", "pkg/.omp/skills"];
  for (const dir of dirs) put(cwd, dir + "/tracked");
  git("add", ".");
  const tracker = new TurnTracker();
  tracker.beginTurn(cwd);
  const initial = computeSnapshotFingerprint(snapshotWorkspace(cwd));
  const refresh = (id: string) => tracker.recordToolExecutionEnd(cwd, {
    toolCallId: id, toolName: "bash", input: { command: "true" }, exitCode: 0,
  }).testedTreeFingerprint;
  for (const dir of dirs) put(cwd, dir + "/extra");
  expect(refresh("ignored")).toBe(initial);
  put(cwd, ".omp/skills/demo/SKILL.md");
  put(cwd, ".omp/skills/demo/node_modules/extra");
  put(cwd, ".gitignore", ".omp/\n");
  const full = snapshotWorkspace(cwd);
  for (const dir of dirs) {
    for (const [name, visible] of [["tracked", true], ["extra", false]] as const) {
      const rel = dir + "/" + name;
      expect(full.has(rel)).toBe(visible);
      expect(shouldIncludeInWorkspaceSnapshot(cwd, rel)).toBe(visible);
    }
  }
  expect(full.has(".omp/skills/demo/SKILL.md")).toBe(true);
  expect(full.has(".omp/skills/demo/node_modules/extra")).toBe(false);
  const opts = { extraSkipDirs: [".omp", "dist"] };
  expect(snapshotWorkspace(cwd, opts).has(".omp/skills/demo/SKILL.md")).toBe(false);
  expect(shouldIncludeInWorkspaceSnapshot(cwd, "dist/tracked", opts)).toBe(true);
  expect(refresh("skill")).toBe(computeSnapshotFingerprint(full));
  put(cwd, "dist/tracked", "changed");
  expect(refresh("tracked")).not.toBe(computeSnapshotFingerprint(full));
});

test("stage tracker reuses supplied immutable baselines and reads all SDK tool block forms", () => {
  const cwd = temp(), childTracker = new TurnTracker();
  const beforeSnapshot = snapshotWorkspace(cwd), beforeConfigSnapshot = new Map();
  put(cwd, "later");
  childTracker.beginTurn(cwd, false, { beforeSnapshot, beforeConfigSnapshot });
  expect(childTracker.getBaselineSnapshot()).toBe(beforeSnapshot);
  expect(childTracker.getBaselineConfigSnapshot()).toBe(beforeConfigSnapshot);
  const cur = { stepCtx: { cwd }, childTracker, turnStartMessageIndex: 0, stageId: "stage" } as Parameters<typeof collectStageCalls>[0];
  const calls = collectStageCalls(cur, ["toolCall", "toolUse", "tool_use"].flatMap((type, i) => [
    { role: "assistant", content: [{ type, id: type, input: { path: "doc" + i } }] },
    { role: "toolResult", toolCallId: type, toolName: "read" },
  ]));
  expect(calls.map(c => c.touchedPaths)).toEqual([["doc0"], ["doc1"], ["doc2"]]);
});

test("foreground consultation inherits phase scope and locks before the runner receives the role", async () => {
  const cwd = temp(), globalRolesDir = temp(), seen: RoleSpec[] = [];
  put(globalRolesDir, "lead.yaml", `id: lead
name: Lead
description: Review
tier: worker
stance: Review
method: [Review]
permissions:
  protected: ["private/**"]
workflow:
  phases:
    - id: draft
      writable: ["src/**"]
      lock_protected: ["src/locked"]
exit:
  require_tool_evidence: false
  criteria: [Review]
`);
  type Tool = { name: string; execute: (...args: unknown[]) => Promise<{ isError?: boolean; content: [{ text: string }] }> };
  const tools = new Map<string, Tool>();
  const pi = { cwd, registerTool: (t: Tool) => tools.set(t.name, t), getAllTools: () => [], getActiveTools: () => [], setActiveTools: async () => {} };
  const hub = createWorkspaceHub(pi, {
    globalRolesDir, builtinRolesDir: path.resolve(import.meta.dir, "../../roles"), pluginLockPath: path.join(temp(), "lock.json"),
    runnerFactory: () => ({ async runRoleTurn(c) {
      seen.push(c.role);
      if (seen.length === 2) {
        put(cwd, "outside");
        put(cwd, "src/locked");
        return { envelope: null, observedCalls: [], assistantText: "", usage: null };
      }
      const envelope = createAndVerifyHandoff({
        cwd, role: c.role, store: c.store, mandate: c.mandate, verdict: "ready", summary: "Done", observedCalls: [],
      });
      return { envelope, observedCalls: [], assistantText: "Done", usage: null };
    } }),
  });
  try {
    registerEnhanceTools(pi, hub, new ForegroundWorkflowController());
    const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "s" } };
    const ws = hub.getWorkspace(ctx);
    await ws.applyActiveRole("lead", ctx, true);
    ws.store.upsertMandate({ goal: "Review", sessionId: "s" });
    const res = await tools.get("enhance_handoff")!.execute("consult", {
      toTarget: "worker", delegateNow: true, confirmed: true, verdict: "ready", summary: "Review",
    }, undefined, undefined, ctx);
    expect(res.isError, res.content[0].text).not.toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.permissions.writable).toEqual(["src/**"]);
    expect(seen[0]!.permissions.protected).toEqual(expect.arrayContaining(["private/**", "src/locked"]));
    expect(ws.roles.get("worker")!.permissions.writable).toBeUndefined();
    const denied = await tools.get("enhance_handoff")!.execute("violate", {
      toTarget: "worker", delegateNow: true, confirmed: true, verdict: "ready", summary: "Check boundaries",
    }, undefined, undefined, ctx);
    expect(denied.isError).toBe(true);
    expect(JSON.parse(denied.content[0].text).delegated).toMatchObject({
      status: "violation", violations: ["outside", "src/locked"],
    });
  } finally { hub.disposeAll(); }
});

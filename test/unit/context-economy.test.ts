import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createContextEconomyTracker,
  extractControlPlaneSummary,
  filterApprovalDiffPatch,
} from "../../src/core/context-economy.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import railsExtension from "../../src/entry.ts";
import { buildPlaybookBlock } from "../../src/host/playbook.ts";
import { formatCompactStatus } from "../../src/host/status-ui.ts";
import { buildDagApplyTool } from "../../src/host/tool-apply.ts";
import { DagScheduler } from "../../src/runner/dag-scheduler.ts";
import type { SchedulerRuntime } from "../../src/runner/step-verify.ts";

const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
const done = { outcome: "done", assistantText: "ok", usage } as const;
const roots: string[] = [];
const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;

function makeProject() {
  const root = mkdtempSync(path.join(tmpdir(), "rails-ctx-econ-"));
  roots.push(root);
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = path.join(root, "cache");
  const cwd = path.join(root, "proj");
  mkdirSync(cwd, { recursive: true });
  return cwd;
}

afterEach(() => {
  if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

test("threshold-free context meter tracks usage, inline burn, delegation reset, compaction reset & keeps KV cache stable", async () => {
  const cwd = makeProject();
  const handlers = new Map<string, any>();
  const tools = new Map<string, any>();
  let activeTools = ["read", "grep", "bash", "edit", "task"];
  let compactions = 0;
  let hostUsage = { tokens: 18_000, contextWindow: 128_000, percent: 14.06 };
  const ctx = {
    cwd,
    hasUI: true,
    isProjectTrusted: () => true,
    getContextUsage: () => ({ ...hostUsage }),
    sessionManager: { getCompactionCount: () => compactions },
    ui: { setStatus: () => undefined, notify: () => undefined },
  };
  railsExtension({
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: () => undefined,
    on: (ev: string, fn: any) => handlers.set(ev, fn),
    getActiveTools: () => activeTools,
    setActiveTools: async (next: string[]) => { activeTools = next; },
    pi: { isReadOnlyAgent: ({ tools: list }: { tools: string[] }) => list.every((t) => ["read", "grep"].includes(t)) },
  });

  const beforeStart = handlers.get("before_agent_start")!;
  const toolResult = handlers.get("tool_result")!;
  const contextHook = handlers.get("context")!;
  const agentEnd = handlers.get("agent_end")!;

  const p1 = await beforeStart({ reason: "prompt", prompt: "Inspect modules", systemPrompt: "BASE" }, ctx);
  const originalMsgs = [{ role: "user", content: [{ type: "text", text: "Inspect modules" }] }];
  const c0 = contextHook({ messages: originalMsgs }, ctx);
  expect(c0.messages[0].content.map((b: any) => b.text).join("")).toContain("[context: 14% (18k/128k)]");
  expect(originalMsgs[0]!.content).toHaveLength(1);

  expect(toolResult({ toolName: "read", content: [{ type: "text", text: "x".repeat(14_000) }] }, ctx)).toBeUndefined();
  expect(toolResult({ toolName: "bash", content: [{ type: "text", text: "y".repeat(7_000) }] }, ctx)).toBeUndefined();
  const toolMsgs = [
    ...originalMsgs,
    { role: "assistant", content: [{ type: "toolCall", name: "bash" }] },
    { role: "toolResult", content: [{ type: "text", text: "raw output" }] },
  ];
  const c1 = contextHook({ messages: toolMsgs }, ctx);
  const tailText = c1.messages[2].content.map((b: any) => b.text).join("");
  expect(tailText).toContain("[context: 14% (18k/128k) · this turn +6.0k (+4.7% window) from 2 inline tools]");
  expect(toolMsgs[2]!.content).toHaveLength(1);
  expect(contextHook({ messages: c1.messages }, ctx)).toBeUndefined();

  toolResult({ toolName: "dag_run", content: [{ type: "text", text: "started" }] }, ctx);
  const c2 = contextHook({ messages: toolMsgs }, ctx);
  expect(c2.messages[2].content.map((b: any) => b.text).join("")).toBe("raw output\n[context: 14% (18k/128k)]");

  const p2 = await beforeStart({ reason: "prompt", prompt: "Follow-up", systemPrompt: "BASE" }, ctx);
  expect(p2.systemPrompt).toBe(p1.systemPrompt);

  compactions = 1;
  hostUsage = { tokens: 5_000, contextWindow: 128_000, percent: 3.9 };
  const c3 = contextHook({ messages: originalMsgs }, ctx);
  expect(c3.messages[0].content.map((b: any) => b.text).join("")).toContain("[context: 3.9% (5.0k/128k)]");

  agentEnd();
  const tracker = createContextEconomyTracker();
  tracker.onToolResult({ toolName: "read", details: { executed: false }, content: "x".repeat(9000) }, false);
  expect(tracker.formatMeterLine({})).toBeNull();
});

test("filterApprovalDiffPatch and dag_apply preview inline only protected/inputEdits diffs and offload full patch", async () => {
  const mixedPatch = [
    "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old app\n+new app",
    "diff --git a/AGENTS.md b/AGENTS.md\n--- a/AGENTS.md\n+++ b/AGENTS.md\n@@ -1 +1 @@\n-old rule\n+new rule",
    "diff --cow a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-user draft\n+merged draft",
  ].join("\n\n");
  const filtered = filterApprovalDiffPatch(mixedPatch, ["AGENTS.md", "notes.txt"]);
  expect(filtered).toContain("+new rule");
  expect(filtered).toContain("+merged draft");
  expect(filtered).not.toContain("+new app");
  expect(filterApprovalDiffPatch(mixedPatch, [])).toBe("");

  const cwd = makeProject();
  writeFileSync(path.join(cwd, "ordinary.ts"), "export const v = 1;\n");
  writeFileSync(path.join(cwd, "AGENTS.md"), "# Rules\n");
  const scheduler = new DagScheduler();
  const runtime: SchedulerRuntime = {
    settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
    isProjectTrusted: true,
    executeTurn: async ({ workDir }) => {
      writeFileSync(path.join(workDir, "ordinary.ts"), "export const v = 2; // ORDINARY_ONLY_MARKER\n");
      writeFileSync(path.join(workDir, "AGENTS.md"), "# Rules\n- PROTECTED_MARKER\n");
      return done;
    },
    reviewStep: async () => ({ result: { passed: true, verdict: "VERDICT: PASS", issues: [] }, usage }),
  };
  scheduler.startRun({
    cwd, goal: "mixed preview", applyMode: "confirm",
    steps: [{ id: "w", title: "edit", goal: "edit", mode: "write" }],
    runtime,
  });
  await scheduler.waitForIdle();
  const applyTool = buildDagApplyTool({
    getScheduler: () => scheduler,
    resolveRepoRoot: () => cwd,
    resolveTrust: () => true,
    loadSettings: () => DEFAULT_SETTINGS,
    formatCompactStatus,
  }, { en: (vals) => ({ type: "string", enum: [...vals] }), obj: (properties, required) => ({ type: "object", properties, required }) });
  const res = await applyTool.execute("p1", { action: "preview" }, undefined, undefined, { cwd, hasUI: true });
  const text = res.content[0]!.text;
  expect(text).toContain("PROTECTED_MARKER");
  expect(text).not.toContain("ORDINARY_ONLY_MARKER");
  expect(text).toContain("_preview.diff");
  const patchPath = path.join(cwd, ".omp-rails", "reports", scheduler.getRun()!.runId, "_preview.diff");
  expect(existsSync(patchPath)).toBe(true);
  expect(readFileSync(patchPath, "utf8")).toContain("ORDINARY_ONLY_MARKER");
});

test("extractControlPlaneSummary prioritizes summary headings, drops spentUsd from status, and preserves recent delivery anchors", async () => {
  const report = [
    "## Investigation Trace",
    "Long trace ".repeat(80),
    "## Summary",
    "- Fixed cache invalidation in auth token refresh.",
    "- Assumption: refresh TTL stays 24h.",
    "## Appendix",
    "Extra logs",
  ].join("\n");
  const distilled = extractControlPlaneSummary(report, 240);
  expect(distilled).toContain("Fixed cache invalidation");
  expect(distilled).toContain("refresh TTL stays 24h");
  expect(distilled).not.toContain("Investigation Trace");
  expect(distilled).not.toContain("Extra logs");

  const cwd = makeProject();
  const scheduler = new DagScheduler();
  const runtime: SchedulerRuntime = {
    settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
    isProjectTrusted: true,
    executeTurn: async ({ step }) => ({
      ...done,
      assistantText: step.id === "s1" ? `## Trace\n${"noise ".repeat(140)}\n## Summary\nFirst delivery contract locked.` : "Second done.",
    }),
  };
  scheduler.startRun({ cwd, goal: "First audit", steps: [{ id: "s1", title: "S1", goal: "audit", mode: "read", review: false }], runtime });
  await scheduler.waitForIdle();
  const firstRun = scheduler.getRun()!;
  const statusText = formatCompactStatus(firstRun);
  expect(statusText).not.toContain("spentUsd=");
  expect(statusText).toContain("First delivery contract locked.");

  scheduler.startRun({ cwd, goal: "Second audit", steps: [{ id: "s2", title: "S2", goal: "audit 2", mode: "read", review: false }], runtime });
  await scheduler.waitForIdle();
  const secondRun = scheduler.getRun()!;
  expect(secondRun.recentDeliveries?.length).toBe(1);
  expect(secondRun.recentDeliveries![0]!.goal).toBe("First audit");
  expect(secondRun.recentDeliveries![0]!.summary).toContain("First delivery contract locked.");
  const playbook = buildPlaybookBlock("assist", secondRun, null, null)!;
  expect(playbook).toContain("近期已完成交付索引");
  expect(playbook).toContain("First audit");
  expect(playbook).toContain("Second audit");
});

test("fail-fast rejects multi-line/oversized verify commands at launch and keeps control-plane delivery prompts lean", async () => {
  const { buildDagSteps } = await import("../../src/core/dag-graph.ts");
  const { buildStepSystemPrompt } = await import("../../src/runner/step-prompt.ts");
  const { formatDeliveryReport, formatStepLaneDelivery } = await import("../../src/runner/run-store.ts");
  expect(() => buildDagSteps([
    { id: "s1", title: "s1", goal: "edit", mode: "write" },
    { id: "s2", title: "s2", goal: "check", mode: "check", dependsOn: ["s1"], verify: ["python3 -c 'print(1)\nprint(2)'"] },
  ])).toThrow(/single line/);
  expect(() => buildDagSteps([
    { id: "s1", title: "s1", goal: "check", mode: "check", verify: ["echo " + "a".repeat(500)] },
  ])).toThrow(/500/);

  const cwd = makeProject();
  const writeStep = buildDagSteps([{ id: "w", title: "w", goal: "edit", mode: "write" }])[0]!;
  const sysPrompt = buildStepSystemPrompt({
    pi: {}, hostCtx: {}, settings: DEFAULT_SETTINGS, isProjectTrusted: true,
    step: writeStep, workDir: cwd, repoRoot: cwd, upstreamSummaries: [],
  }, null);
  expect(sysPrompt).toContain("~/.local/bin");
  expect(sysPrompt).toContain("assigned files/scope");

  const run = {
    runId: "run-1", cwd, goal: "g", isGitRepo: false, status: "running" as const,
    spentUsd: 0, rigor: "balanced" as const, createdAt: 1, updatedAt: 1,
    steps: [
      { ...writeStep, id: "a", title: "A", status: "passed" as const, summary: "## Summary\nDone cleanly.", reportPath: "/tmp/a.md" },
      { ...writeStep, id: "b", title: "B", status: "running" as const },
    ],
  };
  const laneMsg = formatStepLaneDelivery(run, run.steps[0]!);
  expect(laneMsg).toContain("无需调用 dag_control(status)");
  const report = formatDeliveryReport(run);
  expect(report).not.toContain("汇报前请先读取");
  expect(report).toContain("仅缺细节时");
});

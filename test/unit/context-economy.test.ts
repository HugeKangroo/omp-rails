import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  appendTailBlocksToMessages,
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
const prevFallbackLog = process.env.OMP_RAILS_FALLBACK_LOG_PATH;

function makeProject() {
  const root = mkdtempSync(path.join(tmpdir(), "rails-ctx-econ-"));
  roots.push(root);
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = path.join(root, "cache");
  process.env.OMP_RAILS_FALLBACK_LOG_PATH = path.join(root, "fallback.jsonl");
  const cwd = path.join(root, "proj");
  mkdirSync(cwd, { recursive: true });
  return cwd;
}

afterEach(() => {
  if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
  else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
  if (prevFallbackLog === undefined) delete process.env.OMP_RAILS_FALLBACK_LOG_PATH;
  else process.env.OMP_RAILS_FALLBACK_LOG_PATH = prevFallbackLog;
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

test("idle context hook is zero-mutation while appendTailBlocksToMessages attaches transient state without mutating inputs or duplicating tags", async () => {
  const cwd = makeProject();
  const handlers = new Map<string, any>();
  const tools = new Map<string, any>();
  let activeTools = ["read", "grep", "bash", "edit", "task"];
  const ctx = {
    cwd,
    hasUI: true,
    isProjectTrusted: () => true,
    getContextUsage: () => ({ tokens: 18_000, contextWindow: 128_000, percent: 14.06 }),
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

  const p1 = await beforeStart({ reason: "prompt", prompt: "Inspect modules", systemPrompt: "BASE" }, ctx);
  const originalMsgs = [{ role: "user", content: [{ type: "text", text: "Inspect modules" }] }];
  expect(contextHook({ messages: originalMsgs }, ctx)).toBeUndefined();
  expect(originalMsgs[0]!.content).toHaveLength(1);

  expect(toolResult({ toolName: "read", content: [{ type: "text", text: "x".repeat(14_000) }] }, ctx)).toBeUndefined();
  const toolMsgs = [
    ...originalMsgs,
    { role: "assistant", content: [{ type: "toolCall", name: "bash" }] },
    { role: "toolResult", content: [{ type: "text", text: "raw output" }] },
  ];
  expect(contextHook({ messages: toolMsgs }, ctx)).toBeUndefined();

  const p2 = await beforeStart({ reason: "prompt", prompt: "Follow-up", systemPrompt: "BASE" }, ctx);
  expect(p2.systemPrompt).toBe(p1.systemPrompt);

  const attached = appendTailBlocksToMessages(toolMsgs, ["<omp-rails-state>\nactive\n</omp-rails-state>"]);
  expect(attached?.messages[2]).toBeDefined();
  expect((attached!.messages[2] as any).content.map((b: any) => b.text).join("")).toContain("<omp-rails-state>");
  expect(toolMsgs[2]!.content).toHaveLength(1);
  expect(appendTailBlocksToMessages(attached!.messages, ["<omp-rails-state>\nactive\n</omp-rails-state>"])).toBeUndefined();
  expect(appendTailBlocksToMessages([{ role: "assistant", content: "hi" }], ["<omp-rails-state>\nx\n</omp-rails-state>"])).toBeUndefined();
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
  const playbook = buildPlaybookBlock("rails", secondRun, null, null)!;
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
  const sysPrompt = await buildStepSystemPrompt({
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
  const runningPlaybook = buildPlaybookBlock("rails", run, null, null)!;
  expect(runningPlaybook).toContain("深读、多文件分析");
  expect(runningPlaybook).toContain("## 对齐与自明沟通");
  expect(runningPlaybook).toContain("复述理解的目标、计划、验收标准");
  expect(runningPlaybook).toContain("不人为限条数/行数/题数");
  expect(runningPlaybook).toContain("调 ask 前先在正文用简明人话交代背景");
  expect(runningPlaybook).toContain("禁零铺垫甩表单");
  expect(runningPlaybook).toContain("选项写清后果与唯一推荐理由");
  expect(runningPlaybook).toContain("纯知会与待拍板分开");
  expect(runningPlaybook).toContain("自明交代");
  expect(runningPlaybook).toContain("绝不拿粗读提前下最终结论");
  expect(runningPlaybook).toContain("切勿拿主会话粗读提前下最终结论");
  const readyPlaybook = buildPlaybookBlock("rails", { ...run, status: "ready_to_apply", candidateCommit: "abc123" }, null, null)!;
  expect(readyPlaybook).toContain("言简意赅、逻辑清晰");
  expect(readyPlaybook).toContain("为何需确认");
  expect(readyPlaybook).toContain('dag_apply(action="apply", summary="...")');
  expect(readyPlaybook).not.toContain("唤起宿主弹窗由用户确认");
});

test("fail-safe layered assist auto-falls back to native OMP with JSONL trace log on isolation failure, ignores bad params, and supports direct/layered switch", async () => {
  const cwd = makeProject();
  const logPath = process.env.OMP_RAILS_FALLBACK_LOG_PATH!;
  mkdirSync(path.join(cwd, ".omp"), { recursive: true });
  const handlers = new Map<string, any>();
  const tools = new Map<string, any>();
  let activeTools = ["read", "grep", "bash", "edit", "write", "wait", "learn"];
  let statusLine: string | undefined;
  let confirmAnswer = false;
  const ctx = {
    cwd,
    hasUI: true,
    isProjectTrusted: () => true,
    ui: {
      setStatus: (_k: string, v: string | undefined) => { statusLine = v; },
      notify: () => undefined,
      confirm: async () => confirmAnswer,
    },
  };
  railsExtension({
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: () => undefined,
    on: (ev: string, fn: any) => handlers.set(ev, fn),
    getActiveTools: () => activeTools,
    setActiveTools: async (next: string[]) => { activeTools = next; },
    pi: { isReadOnlyAgent: ({ tools: list }: { tools: string[] }) => list.every((t) => ["read", "grep", "wait"].includes(t)) },
  });

  const beforeStart = handlers.get("before_agent_start")!;
  const sessionSwitch = handlers.get("session_switch")!;
  const toolCall = handlers.get("tool_call")!;
  const dagRun = tools.get("dag_run")!;
  const dagControl = tools.get("dag_control")!;

  await beforeStart({ reason: "prompt", prompt: "edit app", systemPrompt: "BASE" }, ctx);
  expect(activeTools).toContain("read");
  expect(activeTools).not.toContain("wait");
  expect(activeTools).toContain("learn");
  expect(activeTools).toContain("bash");
  expect(activeTools).toContain("dag_run");
  expect(activeTools).not.toContain("edit");

  // Bad caller params must NOT trip automatic fallback or write fallback log:
  const badParam = await dagRun.execute("bad1", { goal: "" }, undefined, undefined, ctx);
  expect(badParam.content[0].text).not.toContain("已自动回退到原生执行模式");
  expect(activeTools).not.toContain("edit");
  expect(existsSync(logPath)).toBe(false);

  // Business state conflict (all 3 concurrent plan slots occupied) must NEVER trip automatic fallback:
  const { runStateFilePath } = await import("../../src/runner/run-lock.ts");
  const { RUN_SCHEMA_VERSION } = await import("../../src/runner/run-lock.ts");
  const mkReady = (runId: string, t: number) => ({
    schemaVersion: RUN_SCHEMA_VERSION, revision: 1, runId, cwd, launchCwd: cwd,
    goal: `held-${t}`, isGitRepo: false, status: "ready_to_apply", candidateCommit: `snap-${t}`,
    verifiedCandidateCommit: `snap-${t}`, verifiedConfigHash: `h${t}`, spentUsd: 0, rigor: "balanced",
    createdAt: t, updatedAt: t,
    steps: [{ id: "w", title: "W", goal: "W", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, changedFiles: [`f${t}.txt`], verifyRuns: [], spentUsd: 0 }],
  });
  mkdirSync(path.dirname(runStateFilePath(cwd)), { recursive: true });
  writeFileSync(runStateFilePath(cwd), JSON.stringify({ ...mkReady("run-ready-1", 1), peerRuns: [mkReady("run-ready-2", 2), mkReady("run-ready-3", 3)] }));
  const conflict = await dagRun.execute("conf1", { goal: "new task" }, undefined, undefined, ctx);
  expect(conflict.content[0].text).toContain("已达上限（3/3");
  expect(conflict.content[0].text).not.toContain("已自动回退到原生执行模式");
  expect(activeTools).not.toContain("edit");
  expect(existsSync(logPath)).toBe(false);
  rmSync(path.join(cwd, ".omp-rails"), { recursive: true, force: true });

  // Declined confirm keeps layered mode:
  confirmAnswer = false;
  const declined = await dagControl.execute("dir-no", { action: "direct", reason: "need direct" }, undefined, undefined, ctx);
  expect(declined.details?.blocked).toBe(true);
  expect(activeTools).not.toContain("edit");

  const pbLayered = await beforeStart({ reason: "prompt", prompt: "init", systemPrompt: "BASE" }, ctx);
  const pbNative = await (async () => {
    const isoFail = await dagRun.execute("iso1", { goal: "update", scopeDir: ".omp" }, undefined, undefined, ctx);
    expect(isoFail.content[0].text).toContain("已自动回退到原生执行模式");
    expect(activeTools).toContain("bash");
    expect(activeTools).toContain("edit");
    expect(statusLine).toBe("已回退原生模式");
    expect(toolCall({ toolName: "bash", input: { command: "echo ok > note.txt" } }, ctx)).toBeUndefined();
    expect(toolCall({ toolName: "edit", input: { path: "AGENTS.md" } }, ctx)?.reason).toContain("受保护文件");
    return await beforeStart({ reason: "prompt", prompt: "continue", systemPrompt: "BASE" }, ctx);
  })();
  expect(pbNative.systemPrompt).toBe(pbLayered.systemPrompt);
  const tailNative = handlers.get("context")!({ messages: [{ role: "user", content: "continue" }] }, ctx);
  expect(tailNative.messages[0].content).toContain("当前会话已回退为原生执行模式");
  const records1 = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(records1).toHaveLength(1);
  expect(records1[0].source).toBe("dag_run_launch_error");
  expect(records1[0].cwd).toBe(cwd);
  expect(records1[0].reason).toContain("scopeDir");

  // Natural-language restore via dag_control(action="layered") restores layered control plane immediately:
  await dagControl.execute("lay1", { action: "layered" }, undefined, undefined, ctx);
  expect(activeTools).not.toContain("edit");
  expect(activeTools).toContain("bash");
  expect(statusLine).toBeUndefined();

  // Approved direct confirm unlocks, logs user_direct, and session_switch resets back to layered:
  confirmAnswer = true;
  const approved = await dagControl.execute("dir-yes", { action: "direct", reason: "用户要求不用后台" }, undefined, undefined, ctx);
  expect(approved.details?.directMode).toBe(true);
  expect(activeTools).toContain("edit");
  expect(statusLine).toBe("原生直通中");
  const records2 = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(records2).toHaveLength(2);
  expect(records2[1].source).toBe("user_direct");

  await sessionSwitch({}, ctx);
  expect(activeTools).not.toContain("edit");
  expect(statusLine).toBeUndefined();

  // strict_coordinator rejects direct mode:
  writeFileSync(path.join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { mode: "strict_coordinator" } } }));
  const strictReject = await dagControl.execute("dir-strict", { action: "direct", reason: "try bypass" }, undefined, undefined, ctx);
  expect(strictReject.details?.blocked).toBe(true);
  expect(strictReject.content[0].text).toContain("严格总控模式不支持");
});

test("integratedReview supersedes stale pre-merge parallel write-branch unverified notes and deduplicates remaining items", async () => {
  const { buildDagSteps } = await import("../../src/core/dag-graph.ts");
  const { collectRunUnverifiedNotes, formatDeliveryReport } = await import("../../src/runner/run-store.ts");
  const [w1, w2, chk] = buildDagSteps([
    { id: "tpl", title: "Template", goal: "g1", mode: "write" },
    { id: "docs", title: "Sync Docs", goal: "g2", mode: "write" },
    { id: "chk", title: "Verify", goal: "g3", mode: "check", dependsOn: ["tpl", "docs"] },
  ]);
  const run = {
    runId: "r-merge-uv", cwd: "/tmp", goal: "g", isGitRepo: false, status: "applied" as const, autoApplied: true,
    appliedFiles: ["out.docx", "doc.md"], spentUsd: 0, rigor: "balanced" as const, createdAt: 1, updatedAt: 1,
    steps: [
      { ...w1!, status: "passed" as const, reviewResult: { passed: true, verdict: "PASS", issues: [], unverified: ["Word not installed"] } },
      { ...w2!, status: "passed" as const, reviewResult: { passed: true, verdict: "PASS", issues: [], unverified: ["Parallel template.docx missing in branch snapshot"] } },
      { ...chk!, status: "passed" as const, reviewResult: { passed: true, verdict: "PASS", issues: [], unverified: ["Word not installed", "Manual font check"] } },
    ],
    integratedReview: { passed: true, verdict: "PASS", issues: [], unverified: ["Word not installed"] },
  };
  const notes = collectRunUnverifiedNotes(run);
  expect(notes.some((n) => n.includes("Parallel template.docx missing"))).toBe(false);
  expect(notes.filter((n) => n.includes("Word not installed"))).toHaveLength(1);
  expect(notes.some((n) => n.includes("Manual font check"))).toBe(true);
  const report = formatDeliveryReport(run);
  expect(report).not.toContain("Parallel template.docx missing");
  expect(report).toContain("已自动写回工作区");
  expect(report).toContain("含待目检项");
});

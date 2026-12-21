import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { evaluateToolPolicy } from "../../src/core/policy.ts";
import { classifyToolCapability } from "../../src/core/tool-observation.ts";
import railsExtension from "../../src/entry.ts";
import { PLAYBOOK_OPEN_TAG, STATE_OPEN_TAG } from "../../src/host/playbook.ts";
import { formatHostPermissionBaselineHint } from "../../src/host/status-ui.ts";
import { cowCaptureBaseline, cowCleanupRun } from "../../src/runner/native-cow.ts";
import { cleanupPriorRunArtifacts, pruneStaleSessionRuns, runStateFilePath } from "../../src/runner/run-store.ts";
import { createStepWorktree, inspectGitRepo } from "../../src/runner/worktree.ts";

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function makeTempGitRepo(prefix = "omp-rails-policy-"): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Test User"]);
  runGit(dir, ["config", "user.email", "test@example.com"]);
  writeFileSync(path.join(dir, "README.md"), "# initial\n");
  runGit(dir, ["add", "README.md"]);
  runGit(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

function mountExtension(initialTools: string[], readOnlyTools: ReadonlySet<string>) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const tools = new Map<string, any>();
  let activeTools = [...initialTools];
  railsExtension({
    pi: { isReadOnlyAgent: (a: { tools: string[] }) => a.tools.every((t) => readOnlyTools.has(t)) },
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: () => undefined,
    on: (ev: string, fn: any) => handlers.set(ev, fn),
    getActiveTools: () => activeTools,
    setActiveTools: async (next: string[]) => { activeTools = next; },
  });
  return { handlers, tools, getActiveTools: () => activeTools };
}

describe("Route A unified policy engine (L0-L3), Prompt Cache split, and auto-GC", () => {
  test("minimal producer denylist auto-exposes host/extension/MCP tools and bash while hiding file editors, task, and eval", async () => {
    const dir = makeTempGitRepo();
    try {
      const initial = [
        "read", "grep", "ask", "todo", "wait", "learn", "manage_skill", "update_notes", "report_issue",
        "goal", "propose", "lsp", "bash", "mcp_notion_search", "custom_plugin_tool",
        "edit", "write", "ast_edit", "patch", "task", "eval",
      ];
      const ro = new Set(["read", "grep", "ask", "todo", "wait"]);
      const { handlers, getActiveTools } = mountExtension(initial, ro);
      const ctx = { cwd: dir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined } };
      await handlers.get("before_agent_start")!({ reason: "prompt", prompt: "hi", systemPrompt: "BASE" }, ctx);

      const active = getActiveTools();
      for (const keep of [
        "read", "wait", "learn", "manage_skill", "update_notes", "report_issue", "goal", "propose",
        "lsp", "bash", "mcp_notion_search", "custom_plugin_tool", "dag_run", "dag_apply",
      ]) {
        expect(active).toContain(keep);
      }
      for (const hide of ["edit", "write", "ast_edit", "patch", "task", "eval"]) {
        expect(active).not.toContain(hide);
      }

      const toolCall = handlers.get("tool_call")!;
      expect(toolCall({ toolName: "manage_skill", input: { action: "delete", name: "old-skill" } }, ctx)).toBeUndefined();
      expect(toolCall({ toolName: "update_notes", input: { note: "ok" } }, ctx)).toBeUndefined();
      expect(toolCall({ toolName: "mcp_notion_search", input: { query: "spec" } }, ctx)).toBeUndefined();
      expect(toolCall({ toolName: "edit", input: { path: "README.md" } }, ctx)?.block).toBe(true);
      expect(toolCall({ toolName: "task", input: { agent: "scout" } }, ctx)?.block).toBe(true);
      expect(toolCall({ toolName: "eval", input: { code: "1+1" } }, ctx)?.block).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("main-session bash delegates general permissions to OMP native while enforcing protected governance files, .omp-rails exclude, and active-run Git drift guard", async () => {
    const dir = makeTempGitRepo();
    try {
      mkdirSync(path.join(dir, ".omp-rails", "reports"), { recursive: true });
      writeFileSync(path.join(dir, ".omp-rails", "reports", "scratch.md"), "internal\n");
      mkdirSync(path.join(dir, ".omp"), { recursive: true });
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { docSyncRules: [{ when: ["src/**"], docs: ["custom-guard.md"], requireApproval: true }] } },
      }));
      writeFileSync(path.join(dir, "AGENTS.md"), "# rules\n");
      writeFileSync(path.join(dir, "real-spec.md"), "# spec\n");
      symlinkSync("real-spec.md", path.join(dir, "SPEC.md"));

      let confirmCount = 0;
      const { handlers } = mountExtension(["read", "bash", "edit", "write"], new Set(["read"]));
      const toolCall = handlers.get("tool_call")!;
      const ctx = {
        cwd: dir, isProjectTrusted: true, hasUI: true,
        ui: { confirm: async () => { confirmCount++; return true; }, setStatus: () => undefined, notify: () => undefined },
      };

      for (const okCmd of [
        "git status",
        "git log -20 --oneline | head -n 5",
        "git commit -m 'fix: handle a > b cleanly'",
        "git add -A && git commit -m \"feat: sync\"",
        "git branch feat/test",
        "git stash list",
        "ls -la; find . -maxdepth 2",
        "bun test",
        "echo debug > /tmp/omp-rails-debug-note.log",
        "cat AGENTS.md",
        "sed -n '1,10p' AGENTS.md",
      ]) {
        expect(toolCall({ toolName: "bash", input: { command: okCmd } }, ctx)).toBeUndefined();
      }
      expect(confirmCount).toBe(0);
      expect(readFileSync(path.join(dir, ".git", "info", "exclude"), "utf8")).toContain(".omp-rails/");

      for (const protCmd of [
        "echo x >> AGENTS.md",
        "echo x >\"AGENTS.md\"",
        "sed -i '' 's/a/b/' real-spec.md",
        "rm -f AGENTS.md",
        "rm -rf .omp",
        "echo hack > custom-guard.md",
        "echo x | tee .omp/plugin-overrides.json",
      ]) {
        const res = toolCall({ toolName: "bash", input: { command: protCmd } }, ctx);
        expect(res?.block).toBe(true);
        expect(res?.reason).toContain("受保护文件");
      }

      const runFile = runStateFilePath(dir);
      mkdirSync(path.dirname(runFile), { recursive: true });
      writeFileSync(runFile, JSON.stringify({
        schemaVersion: 4, runId: "run-drift1", cwd: dir, goal: "work", isGitRepo: true, status: "running",
        steps: [{ id: "s1", title: "S1", goal: "g", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
      }));
      await handlers.get("before_agent_start")!({ reason: "prompt", prompt: "hi", systemPrompt: "BASE" }, ctx);
      expect(toolCall({ toolName: "bash", input: { command: "git status" } }, ctx)).toBeUndefined();
      expect(toolCall({ toolName: "bash", input: { command: "git stash list" } }, ctx)).toBeUndefined();
      const driftCommit = toolCall({ toolName: "bash", input: { command: "git commit -m 'drift'" } }, ctx);
      expect(driftCommit?.block).toBe(true);
      expect(driftCommit?.reason).toContain("未收口的后台任务");
      expect(toolCall({ toolName: "read", input: { path: ".omp-rails/runs/active.json" } }, ctx)?.block).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("worker actor enforces step-mode boundaries, tool classification honors OMP approval metadata, and /audit reports missing host permission baseline", () => {
    const dir = makeTempGitRepo("omp-rails-worker-pol-");
    try {
      const pi = {
        pi: { isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every((t) => t === "read") },
        getAllTools: () => [
          { name: "custom_readonly_ext", approval: "read" },
          { name: "custom_tier_obj_ext", approval: { tier: "read" } },
          { name: "mcp_custom_read", mcpServerName: "srv", approval: "read" },
        ],
      };
      const evalWorker = (toolName: string, input: any, stepMode: "read" | "check" | "write" | "action" = "write", readOnlyRepair = false) =>
        evaluateToolPolicy({
          actor: "worker", pi, ev: { toolName, input }, cwd: dir, repoRoot: dir,
          trusted: true, mode: "assist", directActive: true, stepMode, readOnlyRepair,
        });

      expect(evalWorker("bash", { command: "rm -rf dist && mkdir -p dist" }).action).toBe("allow");
      expect(evalWorker("bash", { command: "git add -A && git commit -m 'step'" }).action).toBe("allow");
      expect(evalWorker("bash", { command: "git push --dry-run origin main" }, "write").action).toBe("allow");
      expect(evalWorker("bash", { command: "git push origin main" }, "action").action).toBe("allow");
      expect(evalWorker("bash", { command: "git push origin main" }, "write").action).toBe("block");
      expect(evalWorker("bash", { command: "git push origin main" }, "check").action).toBe("block");
      expect(evalWorker("edit", { path: "../outside.ts" }, "write").action).toBe("block");
      expect(evalWorker("write", { path: "README.md", content: "x" }, "check").action).toBe("block");
      expect(evalWorker("bash", { command: "curl https://example.com" }, "action", true).action).toBe("block");

      expect(classifyToolCapability(pi, "custom_readonly_ext")).toBe("read_only");
      expect(classifyToolCapability(pi, "custom_tier_obj_ext")).toBe("read_only");
      expect(classifyToolCapability(pi, "mcp_custom_read")).toBe("external");

      expect(formatHostPermissionBaselineHint({})).toBeNull();
      const missingHint = formatHostPermissionBaselineHint({ pi: { settings: { getGlobalSettings: () => ({ bash: { patterns: [] } }) } } });
      expect(missingHint).toContain("bash.patterns");
      expect(missingHint).toContain("bashInterceptor.enabled: true");
      expect(missingHint).toContain("toolInterceptor.enabled: true");
      expect(formatHostPermissionBaselineHint({
        pi: { settings: { getGlobalSettings: () => ({ bash: { patterns: [{ match: "rm -rf /*", approval: "deny" }] }, bashInterceptor: { enabled: true }, toolInterceptor: { enabled: true } }) } },
      })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Prompt Cache stays byte-for-byte invariant in systemPrompt while context hook attaches dynamic state to user, toolResult, and custom wakeup tails", async () => {
    const dir = makeTempGitRepo();
    try {
      const { handlers, tools } = mountExtension(["read", "bash", "edit"], new Set(["read"]));
      const before = handlers.get("before_agent_start")!;
      const onContext = handlers.get("context")!;
      const ctx = {
        cwd: dir, isProjectTrusted: true, hasUI: true,
        ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined },
        getContextUsage: () => ({ tokens: 42_000, contextWindow: 1_000_000, percent: 4.2 }),
      };

      const idlePrompt = (await before({ reason: "prompt", prompt: "start", systemPrompt: "BASE" }, ctx))?.systemPrompt as string;
      expect(idlePrompt).toContain(PLAYBOOK_OPEN_TAG);
      expect(idlePrompt).not.toContain(STATE_OPEN_TAG);
      expect(onContext({ messages: [{ role: "user", content: "idle chat" }] }, ctx)).toBeUndefined();

      const runFile = runStateFilePath(dir);
      mkdirSync(path.dirname(runFile), { recursive: true });
      writeFileSync(runFile, JSON.stringify({
        schemaVersion: 4, runId: "run-cache1", cwd: dir, goal: "cache test", isGitRepo: true, status: "running",
        steps: [{ id: "s1", title: "Step 1", goal: "g", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
      }));
      const runningPrompt = (await before({ reason: "prompt", prompt: "status", systemPrompt: "BASE" }, ctx))?.systemPrompt as string;
      expect(runningPrompt).toBe(idlePrompt);

      writeFileSync(runFile, JSON.stringify({
        schemaVersion: 4, runId: "run-cache1", cwd: dir, goal: "cache test", isGitRepo: true, status: "ready_to_apply", candidateCommit: "abc123",
        steps: [{ id: "s1", title: "Step 1", goal: "g", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, changedFiles: ["a.ts"], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 2,
      }));
      const readyPrompt = (await before({ reason: "prompt", prompt: "apply", systemPrompt: "BASE" }, ctx))?.systemPrompt as string;
      expect(readyPrompt).toBe(idlePrompt);

      const histMsg = { role: "user", content: "earlier turn" };
      const wakeupMsg = { role: "custom", customType: "async-result", content: "<system-notice>done</system-notice>" };
      const ctxRes = onContext({ messages: [histMsg, wakeupMsg] }, ctx);
      expect(ctxRes.messages[0]).toBe(histMsg);
      expect(ctxRes.messages[1].content).toContain(STATE_OPEN_TAG);
      expect(ctxRes.messages[1].content).toContain("当前阶段规程（待确认写回）");
      expect(ctxRes.messages[1].content).not.toContain("[context:");
      expect(onContext({ messages: ctxRes.messages }, ctx)).toBeUndefined();

      writeFileSync(runFile, JSON.stringify({
        schemaVersion: 4, ownerPid: process.ppid, runId: "run-cache1", cwd: dir, goal: "cache test", isGitRepo: true, status: "running",
        steps: [
          { id: "s1", title: "Step 1", goal: "g", mode: "read", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
          { id: "s2", title: "Step 2", goal: "g", mode: "read", dependsOn: [], join: "all", status: "waiting_decision", decision: { question: "Deferred Q?", timing: "batch", askedAt: 1 }, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        ],
        spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 3,
      }));
      await before({ reason: "prompt", prompt: "check", systemPrompt: "BASE" }, ctx);
      const deferredWake = onContext({ messages: [{ role: "custom", customType: "async-result", content: "<system-notice>done</system-notice>" }] }, ctx);
      expect(deferredWake.messages[0].content).not.toContain("Deferred Q?");
      expect(deferredWake.messages[0].content).toContain("暂缓问题");
      const naturalUser = onContext({ messages: [{ role: "user", content: "how is it going?" }] }, ctx);
      expect(naturalUser.messages[0].content).toContain("Deferred Q?");

      await tools.get("dag_control")!.execute("d1", { action: "direct", reason: "dev server" }, undefined, undefined, ctx);
      const directPrompt = (await before({ reason: "prompt", prompt: "run dev", systemPrompt: "BASE" }, ctx))?.systemPrompt as string;
      expect(directPrompt).toBe(idlePrompt);
      const directTail = onContext({ messages: [{ role: "user", content: "run dev" }] }, ctx);
      expect(directTail.messages[0].content).toContain("当前会话已回退为原生执行模式（dev server）");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("auto-GC removes empty CoW parent hash dirs and prunes drifted ready_to_apply + orphan Git worktrees/branches", () => {
    const dir = makeTempGitRepo();
    const cacheRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "omp-rails-gc-cache-")));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      const s1 = cowCaptureBaseline(dir, "run-cow1");
      const s2 = cowCaptureBaseline(dir, "run-cow2");
      const hashDir = path.dirname(s1.cacheDir);
      expect(existsSync(s1.cacheDir)).toBe(true);
      expect(existsSync(s2.cacheDir)).toBe(true);
      cowCleanupRun(s1.cacheDir);
      expect(existsSync(s1.cacheDir)).toBe(false);
      expect(existsSync(hashDir)).toBe(true);
      expect(existsSync(s2.cacheDir)).toBe(true);
      cowCleanupRun(s2.cacheDir);
      expect(existsSync(s2.cacheDir)).toBe(false);
      expect(existsSync(hashDir)).toBe(false);

      const oldInfo = inspectGitRepo(dir, true);
      const driftedWt = createStepWorktree({ repoRoot: dir, runId: "run-drifted1", stepId: "s1", baseCommit: oldInfo.headSha! });
      const orphanWt = createStepWorktree({ repoRoot: dir, runId: "run-orphan1", stepId: "s1", baseCommit: oldInfo.headSha! });
      writeFileSync(path.join(dir, "advance.txt"), "new head\n");
      runGit(dir, ["add", "advance.txt"]);
      runGit(dir, ["commit", "-m", "advance HEAD"]);
      const newInfo = inspectGitRepo(dir, true);
      const freshWt = createStepWorktree({ repoRoot: dir, runId: "run-fresh1", stepId: "s1", baseCommit: newInfo.headSha! });

      const runsDir = path.join(dir, ".omp-rails", "runs");
      mkdirSync(runsDir, { recursive: true });
      writeFileSync(runStateFilePath(dir, "sess-drifted"), JSON.stringify({
        schemaVersion: 4, sessionId: "sess-drifted", runId: "run-drifted1", cwd: dir, goal: "old",
        isGitRepo: true, baseCommit: oldInfo.headSha, gitBaseline: oldInfo.gitBaseline, candidateCommit: oldInfo.headSha,
        status: "ready_to_apply", steps: [{ id: "s1", title: "S1", goal: "g", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, worktreePath: driftedWt.worktreePath, branchName: driftedWt.branchName, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, rigor: "fast", createdAt: 1, updatedAt: 1,
      }));
      writeFileSync(runStateFilePath(dir, "sess-fresh"), JSON.stringify({
        schemaVersion: 4, sessionId: "sess-fresh", runId: "run-fresh1", cwd: dir, goal: "fresh",
        isGitRepo: true, baseCommit: newInfo.headSha, gitBaseline: newInfo.gitBaseline, candidateCommit: newInfo.headSha,
        status: "ready_to_apply", steps: [{ id: "s1", title: "S1", goal: "g", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, worktreePath: freshWt.worktreePath, branchName: freshWt.branchName, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, rigor: "fast", createdAt: 2, updatedAt: 2,
      }));

      const pruned = pruneStaleSessionRuns(dir, "sess-current", (stale) => cleanupPriorRunArtifacts(stale, false));
      expect(pruned).toBe(1);
      expect(existsSync(runStateFilePath(dir, "sess-drifted"))).toBe(false);
      expect(existsSync(driftedWt.worktreePath)).toBe(false);
      expect(existsSync(orphanWt.worktreePath)).toBe(false);
      expect(runGit(dir, ["branch", "--list", "omp-rails/run-drifted1/*"])).toBe("");
      expect(runGit(dir, ["branch", "--list", "omp-rails/run-orphan1/*"])).toBe("");
      expect(existsSync(runStateFilePath(dir, "sess-fresh"))).toBe(true);
      expect(existsSync(freshWt.worktreePath)).toBe(true);
      expect(runGit(dir, ["branch", "--list", "omp-rails/run-fresh1/*"])).toContain("omp-rails/run-fresh1/s1");
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(dir, { recursive: true, force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  test("allows quoted heredoc git commit without false-blocking on protected file names inside commit body", () => {
    const dir = makeTempGitRepo();
    try {
      const { handlers } = mountExtension(["read", "bash"], new Set(["read"]));
      const call = handlers.get("tool_call")!;
      const ctx = { cwd: dir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined } };

      expect(call({ toolName: "bash", input: { command: "git commit -F - <<'EOF'\nchore: baseline\n\necho hack >> AGENTS.md\nrm -rf .omp\nEOF" } }, ctx)).toBeUndefined();
      expect(call({ toolName: "bash", input: { command: "git add -A\ngit commit -F - <<'EOF'\nchore: baseline\nEOF\ngit status" } }, ctx)).toBeUndefined();
      expect(call({ toolName: "bash", input: { command: "cat <<'EOF' > AGENTS.md\nhack\nEOF" } }, ctx)?.block).toBe(true);
      expect(call({ toolName: "bash", input: { command: "git commit -F - <<'EOF' > AGENTS.md\nmsg\nEOF" } }, ctx)?.block).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

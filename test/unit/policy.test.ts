import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { evaluateToolPolicy } from "../../src/core/policy.ts";
import { classifyToolCapability, isToolAllowedInMode } from "../../src/core/tool-observation.ts";
import railsExtension from "../../src/entry.ts";
import { PLAYBOOK_OPEN_TAG, STATE_OPEN_TAG } from "../../src/host/playbook.ts";
import { formatHostBrainModelHint, formatHostPermissionBaselineHint } from "../../src/host/status-ui.ts";
import { attachGitIsoWorkspace, initGitRunStore } from "../../src/runner/git-iso.ts";
import { initOvnfsRun, ovnfsCleanupRun, resolveOvnfsCommand } from "../../src/runner/ovnfs-iso.ts";
import { cleanupPriorRunArtifacts, pruneStaleSessionRuns, runStateFilePath } from "../../src/runner/run-store.ts";
import { clearActiveChildScope, registerActiveChildScope } from "../../src/runner/child-scope.ts";
import { inspectGitRepo } from "../../src/runner/worktree.ts";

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
  test("OMP-native coordinator role whitelist keeps read-only/meta/read-extensions/bash/read-only-task while hiding & blocking editors, writable task, eval, lsp, debug, MCP, and non-read plugins", async () => {
    const dir = makeTempGitRepo();
    try {
      const initial = [
        "read", "grep", "ask", "todo", "wait", "learn", "manage_skill", "update_notes", "report_issue",
        "goal", "propose", "lsp", "debug", "bash", "mcp_notion_search", "custom_plugin_tool", "custom_readonly_ext",
        "edit", "write", "ast_edit", "patch", "task", "eval",
      ];
      const ro = new Set(["read", "grep", "ask", "todo", "wait"]);
      const handlers = new Map<string, (...args: any[]) => any>();
      const tools = new Map<string, any>();
      let activeTools = [...initial];
      railsExtension({
        pi: {
          isReadOnlyAgent: ({ tools: list }: { tools?: string[] }) => Boolean(list?.length && list.every((t) => ro.has(t))),
          discoverAgents: async () => ({
            agents: [
              { name: "scout", source: "bundled", tools: ["read", "grep"] },
              { name: "reviewer", source: "bundled", tools: ["read", "bash"] },
              { name: "task", source: "bundled" },
              { name: "proj-mapper", source: "project", tools: ["read", "grep"] },
              { name: "proj-writer", source: "project", tools: ["read", "edit"] },
            ],
          }),
          SPECIAL_TOOL_NAMES: new Set(["resolve", "reject", "propose", "report_issue"]),
          HIDDEN_TOOLS: { goal: {}, think: {} },
        },
        getAllTools: () => [
          { name: "custom_readonly_ext", approval: "read" },
          { name: "custom_plugin_tool", approval: "exec" },
          { name: "mcp_notion_search", mcpServerName: "notion", approval: "read" },
        ],
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: () => undefined,
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        getActiveTools: () => activeTools,
        setActiveTools: async (next: string[]) => { activeTools = next; },
      });
      const ctx = { cwd: dir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined } };
      await handlers.get("before_agent_start")!({ reason: "prompt", prompt: "hi", systemPrompt: "BASE" }, ctx);

      for (const keep of [
        "read", "learn", "manage_skill", "update_notes", "report_issue", "goal", "propose",
        "custom_readonly_ext", "bash", "task", "dag_run", "dag_apply",
      ]) {
        expect(activeTools).toContain(keep);
      }
      for (const hide of ["wait", "grep", "edit", "write", "ast_edit", "patch", "eval", "lsp", "debug", "mcp_notion_search", "custom_plugin_tool"]) {
        expect(activeTools).not.toContain(hide);
      }

      const toolCall = handlers.get("tool_call")!;
      expect(toolCall({ toolName: "wait", input: {} }, ctx)?.block).toBe(true);
      expect(toolCall({ toolName: "wait", input: {} }, ctx)?.reason).toContain("事件驱动");
      expect(toolCall({ toolName: "manage_skill", input: { action: "delete", name: "old-skill" } }, ctx)).toBeUndefined();
      expect(toolCall({ toolName: "update_notes", input: { note: "ok" } }, ctx)).toBeUndefined();
      expect(toolCall({ toolName: "custom_readonly_ext", input: { q: "info" } }, ctx)).toBeUndefined();
      expect(toolCall({ toolName: "task", input: { agent: "scout", task: "map repo" } }, ctx)).toBeUndefined();
      expect(toolCall({ toolName: "task", input: { agent: "proj-mapper", task: "map repo" } }, ctx)).toBeUndefined();
      expect(toolCall({ toolName: "task", input: { context: "parallel recon", tasks: [{ agent: "scout", task: "a" }, { agent: "proj-mapper", task: "b" }] } }, ctx)).toBeUndefined();
      for (const badTask of [
        { task: "implicit default" },
        { agent: "task", task: "mutate" },
        { agent: "reviewer", task: "uses bash" },
        { agent: "proj-writer", task: "edits" },
        { agent: "scout", task: "iso", isolated: true },
        { agent: "scout", task: "tools", tools: ["my_fn"] },
        { context: "bad batch", tasks: [{ agent: "scout", task: "ok" }, { agent: "reviewer", task: "bash" }] },
        { context: "empty batch", tasks: [] },
      ]) {
        const res = toolCall({ toolName: "task", input: badTask }, ctx);
        expect(res?.block).toBe(true);
        expect(res?.reason).toContain("dag_run");
      }
      const untrustedCtx = { ...ctx, isProjectTrusted: false };
      await handlers.get("before_agent_start")!({ reason: "prompt", prompt: "untrusted", systemPrompt: "BASE" }, untrustedCtx);
      expect(toolCall({ toolName: "task", input: { agent: "scout", task: "map" } }, untrustedCtx)).toBeUndefined();
      expect(toolCall({ toolName: "task", input: { agent: "proj-mapper", task: "project agent untrusted" } }, untrustedCtx)?.block).toBe(true);
      await handlers.get("before_agent_start")!({ reason: "prompt", prompt: "trusted", systemPrompt: "BASE" }, ctx);

      for (const blockedName of ["mcp_notion_search", "custom_plugin_tool", "lsp", "debug", "edit", "eval"]) {
        const res = toolCall({ toolName: blockedName, input: { path: "README.md" } }, ctx);
        expect(res?.block).toBe(true);
        expect(res?.reason).toContain("dag_run");
      }

      await tools.get("dag_run")!.execute("iso-fb", { goal: "x", scopeDir: ".omp" }, undefined, undefined, ctx);
      expect(activeTools).toContain("mcp_notion_search");
      expect(activeTools).toContain("lsp");
      expect(toolCall({ toolName: "mcp_notion_search", input: { query: "spec" } }, ctx)).toBeUndefined();

      const subCtx = { ...ctx, agent: { kind: "sub", id: "scout-1", name: "scout", depth: 1 } };
      expect(await handlers.get("before_agent_start")!({ reason: "prompt", prompt: "map", systemPrompt: "SCOUT_BASE" }, subCtx)).toBeUndefined();
      expect(handlers.get("context")!({ messages: [{ role: "user", content: "map" }] }, subCtx)).toBeUndefined();
      expect(toolCall({ toolName: "dag_run", input: { goal: "nested" } }, subCtx)?.block).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("main-session bash allows pure local Git zero-modal, blocks non-Git bypasses to dag_run, enforces protected files & active-run drift, routes search/dir-read to scout, and keeps concrete file reads unrestricted", async () => {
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
      const { handlers, tools } = mountExtension(["read", "grep", "glob", "bash", "edit", "write"], new Set(["read", "grep", "glob"]));
      const toolCall = handlers.get("tool_call")!;
      const toolResult = handlers.get("tool_result")!;
      const ctx = {
        cwd: dir, isProjectTrusted: true, hasUI: true,
        ui: { confirm: async () => { confirmCount++; return true; }, setStatus: () => undefined, notify: () => undefined },
      };

      for (const okCmd of [
        "git status",
        "git log -20 --oneline",
        "git commit -m 'fix: handle a > b cleanly'",
        "git add -A && git commit -m \"feat: sync\"",
        "git branch feat/test",
        "git stash list",
      ]) {
        expect(toolCall({ toolName: "bash", input: { command: okCmd } }, ctx)).toBeUndefined();
      }
      expect(confirmCount).toBe(0);
      expect(readFileSync(path.join(dir, ".git", "info", "exclude"), "utf8")).toContain(".omp-rails/");

      for (const bypassCmd of [
        "ls -la; find . -maxdepth 2",
        "bun test",
        "python3 -c 'import os'",
        "echo debug > /tmp/omp-rails-debug-note.log",
        "cat AGENTS.md",
        "sed -n '1,10p' AGENTS.md",
        "git status && bun test",
        "git log -n 5 | tee out.txt",
        "git commit -m \"$(touch evil)\"",
        "git commit -m 'ok' > leak.txt",
      ]) {
        const res = toolCall({ toolName: "bash", input: { command: bypassCmd } }, ctx);
        expect(res?.block).toBe(true);
        expect(res?.reason).toContain("dag_run");
      }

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

      await handlers.get("before_agent_start")!({ reason: "prompt", prompt: "audit", systemPrompt: "BASE" }, ctx);
      mkdirSync(path.join(dir, "src"), { recursive: true });
      for (const concretePath of [
        "AGENTS.md", "README.md", "SPEC.md:1-80", ".omp-rails/reports/scratch.md",
        "agent://step1", "local://1.log", "skill://sharpen", "src/f0.ts", "src/f1.ts", "src/f2.ts", "src/f3.ts", "src/f4.ts",
      ]) {
        expect(toolCall({ toolName: "read", input: { path: concretePath } }, ctx)).toBeUndefined();
      }
      toolResult({ toolName: "read", input: { path: "src/big.ts" }, content: [{ type: "text", text: "x".repeat(17_000) }] }, ctx);
      expect(toolCall({ toolName: "read", input: { path: "src/next.ts" } }, ctx)).toBeUndefined();

      for (const scoutRouted of [
        { toolName: "read", input: { path: "." } },
        { toolName: "read", input: { path: "src" } },
        { toolName: "glob", input: { pattern: "src/*.ts" } },
        { toolName: "grep", input: { pattern: "foo" } },
        { toolName: "find", input: { query: "foo" } },
        { toolName: "ast_grep", input: { pattern: "foo" } },
        { toolName: "bash", input: { command: "git ls-files" } },
        { toolName: "bash", input: { command: "git ls-tree -r --name-only HEAD" } },
        { toolName: "bash", input: { command: "git grep divideQuota" } },
      ]) {
        const res = toolCall(scoutRouted, ctx);
        expect(res?.block).toBe(true);
        expect(res?.reason).toContain("scout");
      }

      const noDirect = await tools.get("dag_control")!.execute("d-direct", { action: "direct", reason: "run tests directly" }, undefined, undefined, ctx);
      expect(noDirect.content[0].text).toContain("未知 action");
      expect(toolCall({ toolName: "bash", input: { command: "git ls-files" } }, ctx)?.block).toBe(true);
      expect(toolCall({ toolName: "bash", input: { command: "bun test" } }, ctx)?.block).toBe(true);
      expect(toolCall({ toolName: "read", input: { path: "." } }, ctx)?.block).toBe(true);
      expect(toolCall({ toolName: "glob", input: { pattern: "src/*.ts" } }, ctx)?.block).toBe(true);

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
          trusted: true, mode: "rails", directActive: true, stepMode, readOnlyRepair,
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
      expect(formatHostBrainModelHint({})).toBeNull();
      expect(formatHostBrainModelHint({ pi: { settings: { getModelRole: (r: string) => (r === "advisor" ? "openrouter/deepseek/v4.1:max" : undefined) } } })).toContain("rails-brain");
      expect(formatHostBrainModelHint({ pi: { settings: { getModelRole: (r: string) => (r === "advisor" ? "openrouter/deepseek/v4.1:max" : undefined) } } }, "openrouter/qwen/qwen3.8-27b")).toBeNull();
      expect(formatHostBrainModelHint({ pi: { settings: { getModelRole: (r: string) => (r === "rails-brain" || r === "advisor" ? "strong" : undefined) } } })).toBeNull();
      const harnessHint = evaluateToolPolicy({
        actor: "main", pi, ev: { toolName: "bash", input: { command: "project_audit" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails", directActive: false,
      });
      expect(harnessHint.action).toBe("block");
      if (harnessHint.action === "block") {
        expect(harnessHint.reason).toContain("直接");
        expect(harnessHint.reason).toContain("project_audit");
      }

      for (const badUri of ["ssh://prod/etc/conf", "proc://12/kill", "local://rails/out.md", "agent://all", "agent://peers"]) {
        expect(evalWorker("write", { path: badUri, content: "x" }, "write").action).toBe("block");
      }
      expect(evalWorker("write", { path: "local://flow/out.md", content: "x" }, "write").action).toBe("allow");
      expect(evalWorker("write", { path: "agent://rails-v2-w1.0", content: "hi" }, "write").action).toBe("allow");
      expect(evalWorker("write", { path: "src/ok.ts", content: "x" }, "write").action).toBe("allow");

      for (const hTool of ["dag_run", "dag_control", "dag_apply", "project_audit"]) {
        expect(isToolAllowedInMode(pi, "write", hTool, false, true)).toBe(false);
        expect(evalWorker(hTool, {}, "write").action).toBe("block");
      }
      expect(evaluateToolPolicy({
        actor: "main", pi, ev: { toolName: "write", input: { path: "proc://bg/kill", content: "" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails",
        run: { runId: "r-pk", cwd: dir, goal: "g", isGitRepo: true, status: "running", steps: [], spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1 },
      }).action).toBe("block");

      const { handlers: gHandlers } = mountExtension(["read", "write"], new Set(["read"]));
      const gCall = gHandlers.get("tool_call")!;
      registerActiveChildScope("rails-v2-gc1", { stepMode: "check", workDir: dir, immutablePaths: ["bench/**"], readOnlyRepair: false });
      try {
        const gCtx = { cwd: dir, isProjectTrusted: true, agent: { kind: "sub", parentId: "rails-v2-gc1", id: "rails-v2-gc1.sub" } };
        expect(gCall({ toolName: "write", input: { path: "bench/score.ts", content: "1" } }, gCtx)?.block).toBe(true);
        expect(gCall({ toolName: "write", input: { path: "src/x.ts", content: "1" } }, gCtx)?.block).toBe(true);
      } finally {
        clearActiveChildScope("rails-v2-gc1");
      }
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

      await tools.get("dag_run")!.execute("iso-fb", { goal: "x", scopeDir: ".omp" }, undefined, undefined, ctx);
      const directPrompt = (await before({ reason: "prompt", prompt: "run dev", systemPrompt: "BASE" }, ctx))?.systemPrompt as string;
      expect(directPrompt).toBe(idlePrompt);
      const directTail = onContext({ messages: [{ role: "user", content: "run dev" }] }, ctx);
      expect(directTail.messages[0].content).toContain("当前会话已回退为原生执行模式");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("auto-GC removes empty cache parent hash dirs and prunes drifted ready_to_apply + orphan private Git/ovnfs stores", () => {
    const dir = makeTempGitRepo();
    const cacheRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "omp-rails-gc-cache-")));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = cacheRoot;
    try {
      const ovnfsBin = resolveOvnfsCommand();
      if (ovnfsBin) {
        const s1 = initOvnfsRun({ binary: ovnfsBin, targetRoot: dir, runId: "run-ov1", isGit: true, headSha: inspectGitRepo(dir, true).headSha, isProjectTrusted: true });
        const s2 = initOvnfsRun({ binary: ovnfsBin, targetRoot: dir, runId: "run-ov2", isGit: true, headSha: inspectGitRepo(dir, true).headSha, isProjectTrusted: true });
        const hashDir = path.dirname(s1.cacheDir);
        expect(existsSync(s1.cacheDir)).toBe(true);
        expect(existsSync(s2.cacheDir)).toBe(true);
        ovnfsCleanupRun(s1.cacheDir);
        expect(existsSync(s1.cacheDir)).toBe(false);
        expect(existsSync(hashDir)).toBe(true);
        ovnfsCleanupRun(s2.cacheDir);
        expect(existsSync(s2.cacheDir)).toBe(false);
        expect(existsSync(hashDir)).toBe(false);
      }

      const oldInfo = inspectGitRepo(dir, true);
      const driftedStore = initGitRunStore({ repoRoot: dir, runId: "run-drifted1", headSha: oldInfo.headSha, isProjectTrusted: true });
      const driftedWt = attachGitIsoWorkspace({ cacheDir: driftedStore.cacheDir, kind: "step", id: "s1", baseCommit: driftedStore.baseCommit });
      const orphanStore = initGitRunStore({ repoRoot: dir, runId: "run-orphan1", headSha: oldInfo.headSha, isProjectTrusted: true });
      const orphanWt = attachGitIsoWorkspace({ cacheDir: orphanStore.cacheDir, kind: "step", id: "s1", baseCommit: orphanStore.baseCommit });
      writeFileSync(path.join(dir, "advance.txt"), "new head\n");
      runGit(dir, ["add", "advance.txt"]);
      runGit(dir, ["commit", "-m", "advance HEAD"]);
      const newInfo = inspectGitRepo(dir, true);
      const freshStore = initGitRunStore({ repoRoot: dir, runId: "run-fresh1", headSha: newInfo.headSha, isProjectTrusted: true });
      const freshWt = attachGitIsoWorkspace({ cacheDir: freshStore.cacheDir, kind: "step", id: "s1", baseCommit: freshStore.baseCommit });

      const runsDir = path.join(dir, ".omp-rails", "runs");
      mkdirSync(runsDir, { recursive: true });
      writeFileSync(runStateFilePath(dir, "sess-drifted"), JSON.stringify({
        schemaVersion: 4, sessionId: "sess-drifted", runId: "run-drifted1", cwd: dir, goal: "old",
        isGitRepo: true, workspaceDriver: "git", workspaceCacheDir: driftedStore.cacheDir,
        baseCommit: oldInfo.headSha, gitBaseline: oldInfo.gitBaseline, candidateCommit: oldInfo.headSha,
        status: "ready_to_apply", steps: [{ id: "s1", title: "S1", goal: "g", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, worktreePath: driftedWt.worktreePath, branchName: driftedWt.branchName, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, rigor: "fast", createdAt: 1, updatedAt: 1,
      }));
      writeFileSync(runStateFilePath(dir, "sess-fresh"), JSON.stringify({
        schemaVersion: 4, sessionId: "sess-fresh", runId: "run-fresh1", cwd: dir, goal: "fresh",
        isGitRepo: true, workspaceDriver: "git", workspaceCacheDir: freshStore.cacheDir,
        baseCommit: newInfo.headSha, gitBaseline: newInfo.gitBaseline, candidateCommit: newInfo.headSha,
        status: "ready_to_apply", steps: [{ id: "s1", title: "S1", goal: "g", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, worktreePath: freshWt.worktreePath, branchName: freshWt.branchName, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, rigor: "fast", createdAt: 2, updatedAt: 2,
      }));

      const pruned = pruneStaleSessionRuns(dir, "sess-current", (stale) => cleanupPriorRunArtifacts(stale, false));
      expect(pruned).toBe(1);
      expect(existsSync(runStateFilePath(dir, "sess-drifted"))).toBe(false);
      expect(existsSync(driftedWt.worktreePath)).toBe(false);
      expect(existsSync(orphanWt.worktreePath)).toBe(false);
      expect(existsSync(runStateFilePath(dir, "sess-fresh"))).toBe(true);
      expect(existsSync(freshWt.worktreePath)).toBe(true);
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

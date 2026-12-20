import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { evaluateToolPolicy } from "../../src/core/policy.ts";
import railsExtension from "../../src/entry.ts";
import { PLAYBOOK_OPEN_TAG, STATE_OPEN_TAG } from "../../src/host/playbook.ts";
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

  test("L0/L1/L2/L3 main-session bash rules: zero-modal local Git + .omp-rails exclude, push confirm, workspace write deflection, protected files, and catastrophic blocks", async () => {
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

      let confirmResult = false;
      let confirmCount = 0;
      const { handlers, tools } = mountExtension(["read", "bash", "edit", "write"], new Set(["read"]));
      const toolCall = handlers.get("tool_call")!;
      const ctx = {
        cwd: dir, isProjectTrusted: true, hasUI: true,
        ui: { confirm: async () => { confirmCount++; return confirmResult; }, setStatus: () => undefined, notify: () => undefined },
      };

      // L0: non-isolatable main-repo Git ops & lightweight host probes (quoted '>', /dev/null, /tmp/, piped filters, reading/committing AGENTS.md via git)
      for (const okCmd of [
        "git status",
        "git log -5 --oneline",
        "git log -20 --oneline | head -n 5",
        "git commit -m 'fix: handle a > b cleanly'",
        "git add -A && git commit -m \"feat: sync\"",
        "git branch feat/test",
        "git stash push -m 'wip'",
        "git push --dry-run origin main",
        "ls -la 2>&1 >/dev/null",
        "echo debug > /tmp/omp-rails-debug-note.log",
        "git diff AGENTS.md",
        "git add AGENTS.md",
        "git restore --staged .",
        "pwd && which git",
        "lsof -i :3000 | grep LISTEN",
        "gh pr view 42",
        "gh auth status",
      ]) {
        expect(toolCall({ toolName: "bash", input: { command: okCmd } }, ctx)).toBeUndefined();
      }
      expect(confirmCount).toBe(0);
      expect(readFileSync(path.join(dir, ".git", "info", "exclude"), "utf8")).toContain(".omp-rails/");

      // L1: ALL project execution (scripts, tests, builds, file reads/writes, gh writes, git rm) deflected to dag_run
      for (const workCmd of [
        "bun test",
        "pytest -q",
        "python3 analyze.py",
        "node -e 'console.log(1)'",
        "npm run build",
        "curl -s https://example.com",
        "cat README.md",
        "sed -n '1,10p' AGENTS.md",
        "echo hi > src/a.ts",
        "echo hi>src/a.ts",
        "cat <<'EOF' > notes.md\nhello\nEOF",
        "echo hi | tee notes.md",
        "sed -i '' 's/a/b/' README.md",
        "perl -pi -e 's/a/b/' README.md",
        "mv README.md OLD.md",
        "rm README.md",
        "touch new-file.txt",
        "gh pr create --title x",
        "git rm README.md",
      ]) {
        const res = toolCall({ toolName: "bash", input: { command: workCmd } }, ctx);
        expect(res?.block).toBe(true);
        expect(res?.reason).toContain("dag_run");
      }

      // L2: protected files via bash blocked even AFTER unlocking direct mode (while reading AGENTS.md & ordinary scripts/edits pass in direct)
      confirmResult = true;
      await tools.get("dag_control")!.execute("dir-on", { action: "direct", reason: "test direct" }, undefined, undefined, ctx);
      expect(toolCall({ toolName: "bash", input: { command: "echo hi > README.md" } }, ctx)).toBeUndefined();
      expect(toolCall({ toolName: "bash", input: { command: "cat AGENTS.md" } }, ctx)).toBeUndefined();
      expect(toolCall({ toolName: "bash", input: { command: "sed -n '1,10p' AGENTS.md" } }, ctx)).toBeUndefined();
      expect(toolCall({ toolName: "bash", input: { command: "bun test" } }, ctx)).toBeUndefined();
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

      // L2: git push invokes async host confirm modal (no UI blocks, No blocks with rejected_by_user, Yes allows)
      const noUiPush = await toolCall({ toolName: "bash", input: { command: "git push origin main" } }, { ...ctx, hasUI: false });
      expect(noUiPush?.block).toBe(true);
      expect(noUiPush?.reason).toContain("无 UI 模式");

      confirmResult = false;
      const declinedPush = await toolCall({ toolName: "bash", input: { command: "git push origin main" } }, ctx);
      expect(declinedPush?.block).toBe(true);
      expect(declinedPush?.reason).toContain("rejected_by_user");

      confirmResult = true;
      const approvedPush = await toolCall({ toolName: "bash", input: { command: "git push origin main" } }, ctx);
      expect(approvedPush).toBeUndefined();

      // L3: catastrophic commands blocked even in direct mode
      for (const catCmd of [
        "rm -rf /",
        "rm -rf ~",
        "rm -rf $HOME",
        "rm -rf .",
        "rm -rf ..",
        "rm -rf *",
        "rm -rf /etc",
        "rm -rf /tmp",
        `rm -rf "${dir}"`,
        "git push --force origin main",
        "git push -f",
        "git push origin +main",
        "git reset --hard HEAD~1",
        "git clean -fd",
        "git checkout -- .",
        "git restore .",
        "dd if=/dev/zero of=/dev/disk0",
      ]) {
        const res = toolCall({ toolName: "bash", input: { command: catCmd } }, ctx);
        expect(res?.block).toBe(true);
        expect(res?.reason).toContain("L3 灾难防护");
      }

      // L2: active background run blocks main-repo baseline-drifting git writes while allowing git status/diff
      const runFile = runStateFilePath(dir);
      mkdirSync(path.dirname(runFile), { recursive: true });
      writeFileSync(runFile, JSON.stringify({
        schemaVersion: 4, runId: "run-drift1", cwd: dir, goal: "work", isGitRepo: true, status: "running",
        steps: [{ id: "s1", title: "S1", goal: "g", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
      }));
      await handlers.get("before_agent_start")!({ reason: "prompt", prompt: "hi", systemPrompt: "BASE" }, ctx);
      expect(toolCall({ toolName: "bash", input: { command: "git status" } }, ctx)).toBeUndefined();
      const driftCommit = toolCall({ toolName: "bash", input: { command: "git commit -m 'drift'" } }, ctx);
      expect(driftCommit?.block).toBe(true);
      expect(driftCommit?.reason).toContain("未收口的后台任务");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("worker actor enforces L3 catastrophic parity & write/check git push block while allowing safe workDir/tmp cleanup", () => {
    const dir = makeTempGitRepo("omp-rails-worker-pol-");
    try {
      const evalWorker = (toolName: string, input: any, stepMode: "read" | "check" | "write" | "action" = "write") =>
        evaluateToolPolicy({
          actor: "worker",
          pi: { pi: { isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every((t) => t === "read") } },
          ev: { toolName, input },
          cwd: dir,
          repoRoot: dir,
          trusted: true,
          mode: "assist",
          directActive: true,
          stepMode,
        });

      // Allowed inside worker isolated workspace
      expect(evalWorker("bash", { command: "rm -rf dist && mkdir -p dist" }).action).toBe("allow");
      expect(evalWorker("bash", { command: "rm -rf /tmp/omp-worker-test-123" }).action).toBe("allow");
      expect(evalWorker("bash", { command: "git add -A && git commit -m 'step'" }).action).toBe("allow");
      expect(evalWorker("bash", { command: "git push origin main" }, "action").action).toBe("allow");

      // Blocked in worker (L3 catastrophic + L2 git push in write/check)
      expect(evalWorker("bash", { command: "rm -rf /" }).action).toBe("block");
      expect(evalWorker("bash", { command: "rm -rf ~" }).action).toBe("block");
      expect(evalWorker("bash", { command: "rm -rf ." }).action).toBe("block");
      expect(evalWorker("bash", { command: "rm -rf .." }).action).toBe("block");
      expect(evalWorker("bash", { command: "git push --force origin main" }, "action").action).toBe("block");
      expect(evalWorker("bash", { command: "git reset --hard" }).action).toBe("block");
      expect(evalWorker("bash", { command: "git clean -fd" }).action).toBe("block");
      expect(evalWorker("bash", { command: "git push origin main" }, "write").action).toBe("block");
      expect(evalWorker("bash", { command: "git push origin main" }, "check").action).toBe("block");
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
      expect(ctxRes.messages[1].content).toContain("[context: 42k / 1M]");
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

  test("allows quoted heredoc git commit directly in assist mode while keeping non-git/unquoted/chained heredocs guarded", () => {
    const dir = makeTempGitRepo();
    try {
      const { handlers } = mountExtension(["read", "bash"], new Set(["read"]));
      const call = handlers.get("tool_call")!;
      const ctx = { cwd: dir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined } };

      expect(call({ toolName: "bash", input: { command: "git commit -F - <<'EOF'\nchore: baseline\n\ndetails\nEOF" } }, ctx)).toBeUndefined();
      expect(call({ toolName: "bash", input: { command: "git add -A\ngit commit -F - <<'EOF'\nchore: baseline\nEOF\ngit status" } }, ctx)).toBeUndefined();

      for (const bad of [
        "cat <<'EOF' > AGENTS.md\nhack\nEOF",
        "git commit -F - <<'EOF' > AGENTS.md\nmsg\nEOF",
        "git commit -F - <<EOF\n$(rm -rf /)\nEOF",
        "git commit -F - <<'EOF' && rm -rf /\nmsg\nEOF",
        "sh <<'EOF'\nrm -rf /\nEOF",
      ]) {
        expect(call({ toolName: "bash", input: { command: bad } }, ctx)?.block).toBe(true);
      }
      expect(evaluateToolPolicy({
        actor: "worker", pi: { pi: { isReadOnlyAgent: () => false } },
        ev: { toolName: "bash", input: { command: "sh <<'EOF'\nrm -rf /\nEOF" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "assist", stepMode: "write",
      }).action).toBe("block");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

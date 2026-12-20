import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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

function makeTempGitRepo(prefix = "omp-rails-git-"): string {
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

describe("4-Domain x 3-Risk permissions, D3 main-repo Git, and Prompt Cache split", () => {
  test("D1 assist control plane keeps host session/memory/skill tools while still hiding workspace mutators", async () => {
    const dir = makeTempGitRepo();
    try {
      const initial = [
        "read", "grep", "ask", "todo", "wait", "learn", "manage_skill", "checkpoint", "rewind",
        "context_notes", "new_context", "goal", "bash", "edit", "write", "ast_edit", "eval", "lsp", "task",
      ];
      const ro = new Set(["read", "grep", "ask", "todo", "wait"]);
      const { handlers, getActiveTools } = mountExtension(initial, ro);
      const ctx = { cwd: dir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined } };
      await handlers.get("before_agent_start")!({ reason: "prompt", prompt: "hi", systemPrompt: "BASE" }, ctx);

      const active = getActiveTools();
      for (const keep of ["read", "wait", "learn", "manage_skill", "checkpoint", "rewind", "context_notes", "new_context", "goal", "dag_run", "dag_apply"]) {
        expect(active).toContain(keep);
      }
      for (const hide of ["bash", "edit", "write", "ast_edit", "eval", "lsp", "task"]) {
        expect(active).not.toContain(hide);
      }
      const toolCall = handlers.get("tool_call")!;
      expect(toolCall({ toolName: "manage_skill", input: { action: "delete", name: "old-skill" } }, ctx)).toBeUndefined();
      expect(toolCall({ toolName: "goal", input: { action: "status" } }, ctx)).toBeUndefined();
      expect(toolCall({ toolName: "bash", input: { command: "echo hi" } }, ctx)?.block).toBe(true);
      expect(toolCall({ toolName: "edit", input: { path: "README.md" } }, ctx)?.block).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("D3 local reversible Git ops run with zero modals, exclude .omp-rails/, and guard active runs", async () => {
    const dir = makeTempGitRepo();
    try {
      const { tools } = mountExtension(["read"], new Set(["read"]));
      const dagApply = tools.get("dag_apply")!;
      let confirms = 0;
      const ctx = {
        cwd: dir, isProjectTrusted: true, hasUI: false,
        ui: { confirm: async () => { confirms++; return true; }, setStatus: () => undefined, notify: () => undefined },
      };

      // .omp-rails/ internal files must never be committed
      mkdirSync(path.join(dir, ".omp-rails", "reports"), { recursive: true });
      writeFileSync(path.join(dir, ".omp-rails", "reports", "scratch.md"), "internal\n");
      writeFileSync(path.join(dir, "a.txt"), "hello\n");
      writeFileSync(path.join(dir, "b.txt"), "world\n");

      // Explicit paths commit only stages/commits specified paths
      const c1 = (await dagApply.execute("1", { action: "git", op: "commit", message: "add a", paths: ["a.txt"] }, undefined, undefined, ctx)).content[0].text;
      expect(c1).toContain("已提交到本地仓库");
      expect(c1).toContain("add a");
      expect(confirms).toBe(0);
      expect(runGit(dir, ["show", "--name-only", "--pretty=format:", "HEAD"])).toBe("a.txt");
      expect(runGit(dir, ["status", "--porcelain"])).toContain("?? b.txt");

      // Respect already-staged changes when paths/all omitted
      writeFileSync(path.join(dir, "c.txt"), "unstaged\n");
      runGit(dir, ["add", "b.txt"]);
      const c2 = (await dagApply.execute("2", { action: "git", op: "commit", message: "add b staged only" }, undefined, undefined, ctx)).content[0].text;
      expect(c2).toContain("add b staged only");
      expect(runGit(dir, ["show", "--name-only", "--pretty=format:", "HEAD"])).toBe("b.txt");
      expect(runGit(dir, ["status", "--porcelain"])).toContain("?? c.txt");

      // Commit remaining untracked excluding .omp-rails/
      const c3 = (await dagApply.execute("3", { action: "git", op: "commit", message: "add c" }, undefined, undefined, ctx)).content[0].text;
      expect(c3).toContain("add c");
      const filesInC3 = runGit(dir, ["show", "--name-only", "--pretty=format:", "HEAD"]);
      expect(filesInC3).toBe("c.txt");
      expect(filesInC3).not.toContain(".omp-rails");

      // Reject path escape and .omp-rails explicit paths
      const badPath = (await dagApply.execute("4", { action: "git", op: "commit", message: "bad", paths: ["../escape.txt"] }, undefined, undefined, ctx)).content[0].text;
      expect(badPath).toContain("越界");
      const badInternal = (await dagApply.execute("5", { action: "git", op: "commit", message: "bad", paths: [".omp-rails/reports/scratch.md"] }, undefined, undefined, ctx)).content[0].text;
      expect(badInternal).toContain(".omp-rails");

      // Branch creation preserves uncommitted changes; switching to existing branch blocked while dirty
      writeFileSync(path.join(dir, "c.txt"), "dirty-change\n");
      const b1 = (await dagApply.execute("6", { action: "git", op: "branch", name: "feat/track-a" }, undefined, undefined, ctx)).content[0].text;
      expect(b1).toContain("feat/track-a");
      expect(runGit(dir, ["symbolic-ref", "--short", "HEAD"])).toBe("feat/track-a");
      expect(readFileSync(path.join(dir, "c.txt"), "utf8")).toBe("dirty-change\n");

      const dirtySwitch = (await dagApply.execute("7", { action: "git", op: "branch", name: "main" }, undefined, undefined, ctx)).content[0].text;
      expect(dirtySwitch).toContain("未提交改动");
      expect(runGit(dir, ["symbolic-ref", "--short", "HEAD"])).toBe("feat/track-a");

      // Stash push + clean switch + switch back + stash pop
      const s1 = (await dagApply.execute("8", { action: "git", op: "stash", message: "wip c" }, undefined, undefined, ctx)).content[0].text;
      expect(s1).toContain("暂存到 stash");
      expect(existsSync(path.join(dir, ".omp-rails", "reports", "scratch.md"))).toBe(true);
      const swMain = (await dagApply.execute("9", { action: "git", op: "branch", name: "main" }, undefined, undefined, ctx)).content[0].text;
      expect(swMain).toContain("切换到本地分支");
      await dagApply.execute("10", { action: "git", op: "branch", name: "feat/track-a" }, undefined, undefined, ctx);
      const sPop = (await dagApply.execute("11", { action: "git", op: "stash", pop: true }, undefined, undefined, ctx)).content[0].text;
      expect(sPop).toContain("弹出");
      expect(readFileSync(path.join(dir, "c.txt"), "utf8")).toBe("dirty-change\n");

      // Commit + tag + duplicate tag refusal + uncommit local commit
      await dagApply.execute("12", { action: "git", op: "commit", message: "save dirty c" }, undefined, undefined, ctx);
      const t1 = (await dagApply.execute("13", { action: "git", op: "tag", name: "v0.1.0", message: "first tag" }, undefined, undefined, ctx)).content[0].text;
      expect(t1).toContain("v0.1.0");
      const tDup = (await dagApply.execute("14", { action: "git", op: "tag", name: "v0.1.0" }, undefined, undefined, ctx)).content[0].text;
      expect(tDup).toContain("已存在");

      const u1 = (await dagApply.execute("15", { action: "git", op: "uncommit" }, undefined, undefined, ctx)).content[0].text;
      expect(u1).toContain("已软撤回本地提交");
      expect(runGit(dir, ["log", "-1", "--pretty=%s"])).toBe("add c");
      expect(runGit(dir, ["diff", "--cached", "--name-only"])).toBe("c.txt");
      expect(confirms).toBe(0);

      // Active run drift guard blocks main-repo git ops while run is ready_to_apply/running
      writeFileSync(runStateFilePath(dir), JSON.stringify({
        schemaVersion: 4, runId: "run-active", cwd: dir, goal: "g", isGitRepo: true, status: "ready_to_apply",
        steps: [], spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
      }));
      const blocked = (await dagApply.execute("16", { action: "git", op: "commit", message: "should block" }, undefined, undefined, ctx)).content[0].text;
      expect(blocked).toContain("未收口的后台任务");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("D3 R2 push enforces host confirmation, blocks force/flag injection, and protects pushed history from uncommit", async () => {
    const dir = makeTempGitRepo();
    const remote = mkdtempSync(path.join(tmpdir(), "omp-rails-remote-"));
    try {
      runGit(remote, ["init", "--bare", "-b", "main"]);
      runGit(dir, ["remote", "add", "origin", remote]);
      const { tools } = mountExtension(["read"], new Set(["read"]));
      const dagApply = tools.get("dag_apply")!;

      // Headless / non-UI blocks push
      const noUi = (await dagApply.execute("1", { action: "git", op: "push" }, undefined, undefined, { cwd: dir, hasUI: false })).content[0].text;
      expect(noUi).toContain("无 UI 模式");

      // User rejection stops push
      let lastBody = "";
      const declined = (await dagApply.execute("2", { action: "git", op: "push" }, undefined, undefined, {
        cwd: dir, hasUI: true, ui: { confirm: async (_t: string, body: string) => { lastBody = body; return false; } },
      })).content[0].text;
      expect(declined).toContain("rejected_by_user");
      expect(lastBody).toContain("initial commit");

      // Option / force refspec injection rejected before confirm
      const forceInject = (await dagApply.execute("3", { action: "git", op: "push", ref: "+main" }, undefined, undefined, {
        cwd: dir, hasUI: true, ui: { confirm: async () => true },
      })).content[0].text;
      expect(forceInject).toContain("无效推送引用");

      // Confirmed push succeeds
      const okPush = (await dagApply.execute("4", { action: "git", op: "push" }, undefined, undefined, {
        cwd: dir, hasUI: true, ui: { confirm: async () => true },
      })).content[0].text;
      expect(okPush).toContain("推送到 `origin`");
      expect(runGit(remote, ["rev-parse", "refs/heads/main"])).toBe(runGit(dir, ["rev-parse", "HEAD"]));

      // Set upstream tracking and add a second commit, push it, verify uncommit refuses pushed HEAD
      runGit(dir, ["branch", "--set-upstream-to=origin/main", "main"]);
      writeFileSync(path.join(dir, "d.txt"), "pushed\n");
      await dagApply.execute("5", { action: "git", op: "commit", message: "second commit" }, undefined, undefined, { cwd: dir, hasUI: false });
      await dagApply.execute("6", { action: "git", op: "push" }, undefined, undefined, {
        cwd: dir, hasUI: true, ui: { confirm: async () => true },
      });
      const blockedUncommit = (await dagApply.execute("7", { action: "git", op: "uncommit" }, undefined, undefined, { cwd: dir, hasUI: false })).content[0].text;
      expect(blockedUncommit).toContain("已推送至远端跟踪分支");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(remote, { recursive: true, force: true });
    }
  });

  test("Prompt Cache stays byte-for-byte invariant in systemPrompt while context hook attaches dynamic state to user, toolResult, and custom wakeup tails", async () => {
    const dir = makeTempGitRepo();
    try {
      const { handlers, tools } = mountExtension(["read", "bash"], new Set(["read"]));
      const before = handlers.get("before_agent_start")!;
      const onContext = handlers.get("context")!;
      const ctx = {
        cwd: dir, isProjectTrusted: true, hasUI: true,
        ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined },
        getContextUsage: () => ({ tokens: 42_000, contextWindow: 1_000_000, percent: 4.2 }),
      };

      // 1. Idle state
      const idlePrompt = (await before({ reason: "prompt", prompt: "start", systemPrompt: "BASE" }, ctx))?.systemPrompt as string;
      expect(idlePrompt).toContain(PLAYBOOK_OPEN_TAG);
      expect(idlePrompt).not.toContain(STATE_OPEN_TAG);

      // 2. Running state on disk -> systemPrompt MUST stay strictly identical; context tail carries <omp-rails-state>
      const runFile = runStateFilePath(dir);
      mkdirSync(path.dirname(runFile), { recursive: true });
      writeFileSync(runFile, JSON.stringify({
        schemaVersion: 4, runId: "run-cache1", cwd: dir, goal: "cache test", isGitRepo: true, status: "running",
        steps: [{ id: "s1", title: "Step 1", goal: "g", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
      }));
      const runningPrompt = (await before({ reason: "prompt", prompt: "status", systemPrompt: "BASE" }, ctx))?.systemPrompt as string;
      expect(runningPrompt).toBe(idlePrompt);

      // 3. Transition to ready_to_apply -> systemPrompt STILL strictly identical
      writeFileSync(runFile, JSON.stringify({
        schemaVersion: 4, runId: "run-cache1", cwd: dir, goal: "cache test", isGitRepo: true, status: "ready_to_apply", candidateCommit: "abc123",
        steps: [{ id: "s1", title: "Step 1", goal: "g", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, changedFiles: ["a.ts"], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 2,
      }));
      const readyPrompt = (await before({ reason: "prompt", prompt: "apply", systemPrompt: "BASE" }, ctx))?.systemPrompt as string;
      expect(readyPrompt).toBe(idlePrompt);

      // Context hook attaches dynamic state onto custom async wakeup tail without touching history
      const histMsg = { role: "user", content: "earlier turn" };
      const wakeupMsg = { role: "custom", customType: "async-result", content: "<system-notice>done</system-notice>" };
      const ctxRes = onContext({ messages: [histMsg, wakeupMsg] }, ctx);
      expect(ctxRes.messages[0]).toBe(histMsg);
      expect(ctxRes.messages[1].content).toContain(STATE_OPEN_TAG);
      expect(ctxRes.messages[1].content).toContain("当前阶段规程（待确认写回）");
      expect(ctxRes.messages[1].content).toContain("[context: 42k / 1M]");
      // Idempotent if called twice on same tail message
      expect(onContext({ messages: ctxRes.messages }, ctx)).toBeUndefined();

      // 4. Deferred batch questions stay out of background wakeup tails while parallel work runs, but surface on natural user turns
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

      // 5. Direct mode toggle -> systemPrompt STILL strictly identical, dynamic state carries direct notice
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
      // 1. cowCleanupRun cleans empty parent <hash> dir when last run is removed, while keeping sibling runs intact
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

      // 2. Drifted dead-session ready_to_apply run + orphan worktree/branch are auto-pruned while current baseline ready run stays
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
});

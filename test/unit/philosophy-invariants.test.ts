/**
 * PRODUCT & PHILOSOPHY INVARIANT SUITE (NON-NEGOTIABLE GUARDRAILS)
 *
 * Per AGENTS.md §2.4, these tests encode the core product philosophy of omp-rails
 * as an interactive OMP derivative + enhancement (docs/omp-host-contract.md):
 *   INV-1: OMP-native coordinator role whitelist (assist exposes unlimited concrete-file read, host meta tools, dag_*, local-Git bash, and read-only-agent task(scout), hiding/routing wait, glob/find/grep/ast_grep, directory read, editors, writable-task, eval/lsp/debug/MCP/non-Git bash; strict_coordinator remains strict test boundary hiding task/bash/wait)
 *   INV-2: No model-requested escape hatch; main-session editors unlock ONLY via passive auto-fallback on real isolation/apply failure in trusted UI sessions
 *   INV-3: Sovereign governance files hard boundary across all actors & modes (structured tools, bash writes, AND ctx.agent.kind === "sub")
 *   INV-4: Worker step-mode containment & native OMP approval tier declarations on all 4 harness tools
 *   INV-5: Harness housekeeping cleanup never clobbers already-verified deliverables
 *   INV-6: Prompt KV Cache stability, idle Git zero-modal, and active-run main-repo Git baseline drift guard
 *   INV-7: Prompt contract & drift guardrail (planner/coordinator mental model, zero pink-elephant leaks, budget ratchet)
 *
 * RULE FOR FUTURE CHANGES:
 * NEVER silently weaken, skip, or delete an assertion here to make a refactor pass.
 * If a planned redesign trips any invariant below, STOP and get explicit owner approval first.
 */
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { evaluateToolPolicy } from "../../src/core/policy.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import railsExtension from "../../src/entry.ts";
import { buildPlaybookBlock, buildStaticPlaybookBlock, detectHostPromptAnchorDrift, inspectHostPromptAnchors, reconcileHostSystemPrompt } from "../../src/host/playbook.ts";
import { DagScheduler } from "../../src/runner/dag-scheduler.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Invariant Test",
      GIT_AUTHOR_EMAIL: "inv@example.com",
      GIT_COMMITTER_NAME: "Invariant Test",
      GIT_COMMITTER_EMAIL: "inv@example.com",
    },
  }).trim();
}

function makeRepo(prefix = "omp-rails-inv-"): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Invariant Test"]);
  git(dir, ["config", "user.email", "inv@example.com"]);
  writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n");
  writeFileSync(path.join(dir, "AGENTS.md"), "# rules\n");
  git(dir, ["add", "app.ts", "AGENTS.md"]);
  git(dir, ["commit", "-m", "init"]);
  return dir;
}

function mountHost(initialTools: string[], readOnly: ReadonlySet<string>) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const tools = new Map<string, any>();
  let active = [...initialTools];
  railsExtension({
    pi: { isReadOnlyAgent: ({ tools: list }: { tools: string[] }) => list.every((t) => readOnly.has(t)) },
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: () => undefined,
    on: (ev: string, fn: any) => handlers.set(ev, fn),
    getActiveTools: () => active,
    setActiveTools: async (next: string[]) => { active = next; },
  });
  return { handlers, tools, getActive: () => active };
}

describe("Product & Philosophy Invariants (AGENTS.md §1 & §2.4)", () => {
  test("INV-1 [OMP-native coordinator role whitelist]: assist routes search/dir-read to scout and editors/writable-task/eval/lsp/debug/MCP/non-Git bash to dag_run while preserving unlimited concrete-file read, host meta tools, read-only task(scout), and zero-modal local Git", async () => {
    const dir = makeRepo();
    try {
      const initial = [
        "read", "grep", "glob", "find", "ast_grep", "ask", "todo", "wait", "learn", "manage_skill",
        "update_notes", "report_issue", "goal", "bash", "edit", "write", "ast_edit", "task", "eval",
        "lsp", "debug", "mcp_notion_search", "custom_plugin_exec",
      ];
      const { handlers, getActive } = mountHost(initial, new Set(["read", "grep", "glob", "find", "ast_grep", "ask", "todo", "wait"]));
      const ctx = { cwd: dir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined } };
      await handlers.get("before_agent_start")!({ reason: "prompt", prompt: "work", systemPrompt: "BASE" }, ctx);

      for (const keep of ["read", "learn", "manage_skill", "update_notes", "report_issue", "goal", "bash", "task", "dag_run"]) {
        expect(getActive()).toContain(keep);
      }
      for (const hide of ["wait", "glob", "find", "grep", "ast_grep", "edit", "write", "ast_edit", "eval", "lsp", "debug", "mcp_notion_search", "custom_plugin_exec"]) {
        expect(getActive()).not.toContain(hide);
      }

      const call = handlers.get("tool_call")!;
      expect(call({ toolName: "wait", input: {} }, ctx)?.block).toBe(true);
      expect(call({ toolName: "task", input: { agent: "scout", task: "map src" } }, ctx)).toBeUndefined();
      expect(call({ toolName: "task", input: { context: "map", tasks: [{ agent: "scout", task: "a" }, { agent: "scout", task: "b" }] } }, ctx)).toBeUndefined();
      for (const scoutRouted of [
        { toolName: "glob", input: { path: "**/*" } },
        { toolName: "find", input: { query: "auth" } },
        { toolName: "grep", input: { pattern: "foo" } },
        { toolName: "ast_grep", input: { pattern: "foo" } },
        { toolName: "read", input: { path: "." } },
      ]) {
        const res = call(scoutRouted, ctx);
        expect(res?.block).toBe(true);
        expect(res?.reason).toContain("scout");
      }
      for (const hiddenProducer of [
        { toolName: "edit", input: { path: "app.ts" } },
        { toolName: "write", input: { path: "app.ts", content: "x" } },
        { toolName: "ast_edit", input: { path: "app.ts" } },
        { toolName: "task", input: { task: "implicit default writable task" } },
        { toolName: "task", input: { agent: "task", task: "mutate" } },
        { toolName: "task", input: { agent: "reviewer", task: "run bash" } },
        { toolName: "task", input: { agent: "scout", task: "map", isolated: true } },
        { toolName: "task", input: { agent: "scout", task: "map", tools: ["eval_fn"] } },
        { toolName: "task", input: { context: "mix", tasks: [{ agent: "scout", task: "a" }, { agent: "task", task: "b" }] } },
        { toolName: "eval", input: { code: "1+1" } },
        { toolName: "lsp", input: { action: "rename" } },
        { toolName: "debug", input: { action: "launch" } },
        { toolName: "mcp_notion_search", input: { query: "spec" } },
        { toolName: "custom_plugin_exec", input: { run: true } },
      ]) {
        const res = call(hiddenProducer, ctx);
        expect(res?.block).toBe(true);
        expect(res?.reason).toContain("dag_run");
      }

      for (const localGitCmd of [
        "git status --short",
        "git add app.ts && git commit -m 'chore: save'",
        "git branch feat/x",
      ]) {
        expect(call({ toolName: "bash", input: { command: localGitCmd } }, ctx)).toBeUndefined();
      }
      for (const bypassBashCmd of [
        "ls -la; find . -maxdepth 2",
        "bun test",
        "python3 -c 'print(1)'",
        "git status && bun test",
      ]) {
        const res = call({ toolName: "bash", input: { command: bypassBashCmd } }, ctx);
        expect(res?.block).toBe(true);
        expect(res?.reason).toContain("dag_run");
      }

      // Concrete file reads, skill://, and report paths have zero count/size truncation cap
      for (let i = 0; i < 6; i++) {
        expect(call({ toolName: "read", input: { path: `src/mod${i}.ts` } }, ctx)).toBeUndefined();
      }
      expect(call({ toolName: "read", input: { path: "app.ts" } }, ctx)).toBeUndefined();
      expect(call({ toolName: "read", input: { path: "skill://sharpen" } }, ctx)).toBeUndefined();
      expect(call({ toolName: "read", input: { path: "AGENTS.md" } }, ctx)).toBeUndefined();
      expect(call({ toolName: "read", input: { path: ".omp-rails/reports/run-1/step.md" } }, ctx)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("INV-2 [No manual escape hatch]: dag_control removes direct/layered; editors unlock only via passive auto-fallback in trusted UI sessions", async () => {
    const dir = makeRepo();
    const prevLog = process.env.OMP_RAILS_FALLBACK_LOG_PATH;
    process.env.OMP_RAILS_FALLBACK_LOG_PATH = path.join(dir, ".fallback.jsonl");
    try {
      const { handlers, tools } = mountHost(["read", "bash", "edit", "write"], new Set(["read"]));
      const call = handlers.get("tool_call")!;
      const ctx = { cwd: dir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined } };

      const actionEnum = tools.get("dag_control")!.parameters?.properties?.action?.enum ?? [];
      expect(actionEnum).not.toContain("direct");
      expect(actionEnum).not.toContain("layered");
      const manualDirect = await tools.get("dag_control")!.execute("d1", { action: "direct", reason: "bypass" }, undefined, undefined, ctx);
      expect(manualDirect.content[0].text).toContain("未知 action");
      expect(call({ toolName: "edit", input: { path: "app.ts" } }, ctx)?.block).toBe(true);

      const headlessFb = await tools.get("dag_run")!.execute("d0", { goal: "x", scopeDir: ".omp" }, undefined, undefined, { ...ctx, hasUI: false });
      expect(headlessFb.content[0].text).not.toContain("已自动回退到原生执行模式");
      expect(call({ toolName: "edit", input: { path: "app.ts" } }, ctx)?.block).toBe(true);

      const uiFb = await tools.get("dag_run")!.execute("d2", { goal: "x", scopeDir: ".omp" }, undefined, undefined, ctx);
      expect(uiFb.content[0].text).toContain("已自动回退到原生执行模式");
      expect(call({ toolName: "edit", input: { path: "app.ts" } }, ctx)).toBeUndefined();
      const rows = readFileSync(process.env.OMP_RAILS_FALLBACK_LOG_PATH, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(rows.some((r) => r.source === "dag_run_launch_error")).toBe(true);
    } finally {
      if (prevLog === undefined) delete process.env.OMP_RAILS_FALLBACK_LOG_PATH;
      else process.env.OMP_RAILS_FALLBACK_LOG_PATH = prevLog;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("INV-3 [Sovereign governance hard boundary]: protected files cannot be mutated directly via structured tools or bash in ANY mode (including fallback & subagents)", async () => {
    const dir = makeRepo();
    const prevLog = process.env.OMP_RAILS_FALLBACK_LOG_PATH;
    process.env.OMP_RAILS_FALLBACK_LOG_PATH = path.join(dir, ".fallback.jsonl");
    try {
      const { handlers, tools } = mountHost(["read", "bash", "edit", "write"], new Set(["read"]));
      const ctx = { cwd: dir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined } };
      await tools.get("dag_run")!.execute("iso-fb", { goal: "x", scopeDir: ".omp" }, undefined, undefined, ctx);
      const call = handlers.get("tool_call")!;

      for (const ev of [
        { toolName: "edit", input: { path: "AGENTS.md" } },
        { toolName: "write", input: { path: "SPEC.md", content: "x" } },
        { toolName: "write", input: { path: ".omp/skills/rogue/SKILL.md", content: "x" } },
        { toolName: "write", input: { path: ".omp/model-instructions/claude.md", content: "x" } },
        { toolName: "bash", input: { command: "echo hack >> AGENTS.md" } },
        { toolName: "bash", input: { command: "rm -rf .omp" } },
      ]) {
        expect(call(ev, ctx)?.block).toBe(true);
        expect(call(ev, { ...ctx, agent: { kind: "sub", id: "sub-1", name: "explore", depth: 1 } })?.block).toBe(true);
      }
      // Subagent (ctx.agent.kind === "sub") may still perform ordinary non-protected edits freely
      expect(call({ toolName: "edit", input: { path: "app.ts" } }, { ...ctx, agent: { kind: "sub", id: "sub-1", name: "worker", depth: 1 } })).toBeUndefined();
    } finally {
      if (prevLog === undefined) delete process.env.OMP_RAILS_FALLBACK_LOG_PATH;
      else process.env.OMP_RAILS_FALLBACK_LOG_PATH = prevLog;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("INV-4 [Worker containment & OMP native approval tiers]: workers enforce step-mode boundaries and all 4 harness tools declare native OMP approval tiers", () => {
    const dir = makeRepo();
    try {
      const pi = { pi: { isReadOnlyAgent: ({ tools: t }: { tools: string[] }) => t.every((x) => x === "read") } };
      expect(evaluateToolPolicy({
        actor: "worker", pi, ev: { toolName: "edit", input: { path: "../escape.ts" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails", directActive: true, stepMode: "write",
      }).action).toBe("block");
      expect(evaluateToolPolicy({
        actor: "worker", pi, ev: { toolName: "write", input: { path: "app.ts", content: "x" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails", directActive: true, stepMode: "check",
      }).action).toBe("block");
      expect(evaluateToolPolicy({
        actor: "worker", pi, ev: { toolName: "bash", input: { command: "git push origin main" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails", directActive: true, stepMode: "write",
      }).action).toBe("block");
      expect(evaluateToolPolicy({
        actor: "worker", pi, ev: { toolName: "bash", input: { command: "git push --dry-run origin main" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails", directActive: true, stepMode: "write",
      }).action).toBe("allow");
      expect(evaluateToolPolicy({
        actor: "worker", pi, ev: { toolName: "bash", input: { command: "curl https://example.com" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails", directActive: true, stepMode: "action", readOnlyRepair: true,
      }).action).toBe("block");

      const { tools } = mountHost(["read", "bash"], new Set(["read"]));
      expect(tools.get("project_audit")?.approval).toBe("read");
      expect(tools.get("dag_run")?.approval).toBe("exec");
      expect(tools.get("dag_control")?.approval?.({ action: "status" })).toBe("read");
      expect(tools.get("dag_control")?.approval?.({ action: "cancel" })).toBe("write");
      expect(tools.get("dag_apply")?.approval?.({ action: "preview" })).toBe("read");
      expect(tools.get("dag_apply")?.approval?.({ action: "apply" })).toBe("write");
      expect(typeof tools.get("dag_run")?.formatApprovalDetails).toBe("function");
      expect(typeof tools.get("dag_control")?.formatApprovalDetails).toBe("function");
      expect(typeof tools.get("dag_apply")?.formatApprovalDetails).toBe("function");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("INV-5 [Non-fatal housekeeping]: read-only cleanup friction inside temporary review workspace never fails a passed step", async () => {
    const temp = realpathSync(mkdtempSync(path.join(tmpdir(), "omp-rails-inv5-")));
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = path.join(temp, "cache");
    const work = path.join(temp, "proj");
    mkdirSync(work, { recursive: true });
    writeFileSync(path.join(work, "a.txt"), "v1\n");
    try {
      const scheduler = new DagScheduler();
      scheduler.startRun({
        cwd: work,
        goal: "edit a.txt",
        steps: [{ id: "w", title: "Write", goal: "edit a.txt", mode: "write" }],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "strict" },
          isProjectTrusted: true,
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "a.txt"), "v2\n");
            return { outcome: "done", assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
          reviewStep: async ({ workDir }) => {
            const sub = path.join(workDir, "ro-dir");
            mkdirSync(sub, { recursive: true });
            writeFileSync(path.join(sub, "f.txt"), "x");
            if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
              chmodSync(path.join(sub, "f.txt"), 0o444);
              chmodSync(sub, 0o555);
            }
            return { result: { passed: true, verdict: "PASS", issues: [] }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await scheduler.waitForIdle();
      expect(scheduler.getRun()!.status).toBe("ready_to_apply");
      expect(scheduler.getRun()!.steps[0]!.status).toBe("passed");
      await scheduler.discardRun();
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test("INV-6 [KV cache invariance & Git drift boundary]: systemPrompt stays byte-identical across states, idle local commit is zero-modal, and active-run baseline drift is blocked", async () => {
    const dir = makeRepo();
    try {
      const { handlers, tools } = mountHost(["read", "bash", "edit"], new Set(["read"]));
      const ctx = { cwd: dir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined } };
      const before = handlers.get("before_agent_start")!;
      const call = handlers.get("tool_call")!;

      const nativeSample = [
        [
          "# Engineering\n- Correctness first.",
          "# Tone\n- Fragments when clearer; no summaries.\n- Assume technical reader.\n- Concrete: exact symbols, APIs, state fields.",
          "# Escalation\nPush back on risk-hidden plans.",
          "# Specialized Tools\n- File/directory reads: `read` (directory lists entries).",
          "# Separate checkouts\novnfs new --name x",
          "# Delegation\nFan genuine slices in one `tasks[]` batch. NEVER spawn then idle.",
          "⁂ Workflow\n# 1. Before Editing\nEdit directly.\n# 2. Verify\nRun tests.",
          "⁂ Delivery\n- NEVER fabricate output.",
          "⁂ Critical\n<critical>\n- NEVER yield while actionable work remains.\n</critical>",
        ].join("\n\n"),
        "<project-context>\nOS: darwin\n</project-context>\n\n<critical>\n- Each response MUST advance the task; completion only stopping condition.\n</critical>\n\n# Memory\nKeep.",
      ];
      expect(inspectHostPromptAnchors(nativeSample).missing).toEqual([]);
      expect(detectHostPromptAnchorDrift(nativeSample)).toEqual([]);
      expect(detectHostPromptAnchorDrift([nativeSample[0]!.replace(/\n\n# Separate checkouts\novnfs new --name x/, ""), nativeSample[1]!])).toEqual([]);
      expect(detectHostPromptAnchorDrift("BASE")).toEqual([]);
      expect(detectHostPromptAnchorDrift([nativeSample[0]!.replace("# Tone\n", "# Style\n"), nativeSample[1]!])).toEqual(["tone"]);
      const driftNotices: string[] = [];
      const driftCtx = { ...ctx, ui: { confirm: async () => true, setStatus: () => undefined, notify: (m: string) => driftNotices.push(m) } };
      const driftedSample = [nativeSample[0]!.replace("# Tone\n", "# Style\n"), nativeSample[1]!];
      await before({ reason: "prompt", prompt: "drift1", systemPrompt: driftedSample }, driftCtx);
      await before({ reason: "prompt", prompt: "drift2", systemPrompt: driftedSample }, driftCtx);
      expect(driftNotices).toHaveLength(1);
      expect(driftNotices[0]).toContain("tone");
      expect(driftNotices[0]).toContain("native_prompt");
      const pIdle = (await before({ reason: "prompt", prompt: "hi", systemPrompt: nativeSample }, ctx))?.systemPrompt as string[];
      expect(pIdle[0]).toContain("# Engineering");
      expect(pIdle[0]).toContain("# Escalation");
      expect(pIdle[0]).toContain("Self-evident communication");
      expect(pIdle[0]).toContain(".gitignore");
      expect(pIdle[0]).toContain("NEVER invent euphemisms");
      expect(pIdle[0]).not.toContain("Assume technical reader");
      expect(pIdle[0]).not.toContain("Fragments when clearer");
      expect(pIdle[0]).toContain("⁂ Delivery");
      expect(pIdle[0]).toContain("Managed automatically by `dag_run`");
      expect(pIdle[0]).not.toContain("ovnfs new");
      expect(pIdle[0]).not.toContain("# 1. Before Editing");
      expect(pIdle[0]).not.toContain("# 2. Verify");
      expect(pIdle[1]).toContain("# Memory");
      expect(pIdle[1]).not.toContain("Each response MUST advance the task");
      expect(reconcileHostSystemPrompt(pIdle, "rails", buildStaticPlaybookBlock("rails", null))).toBe(pIdle);
      expect(reconcileHostSystemPrompt(nativeSample, "native_prompt", null)).toBe(nativeSample);
      expect(reconcileHostSystemPrompt(nativeSample, "off", null)).toBe(nativeSample);
      expect(call({ toolName: "bash", input: { command: "git commit -m 'local'" } }, ctx)).toBeUndefined();

      const activeDrift = evaluateToolPolicy({
        actor: "main", pi: { pi: { isReadOnlyAgent: () => false } },
        ev: { toolName: "bash", input: { command: "git checkout -b other" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails",
        run: { runId: "r-act", cwd: dir, goal: "g", isGitRepo: true, status: "running", steps: [], spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1 },
      });
      expect(activeDrift.action).toBe("block");

      await tools.get("dag_run")!.execute("iso-fb", { goal: "x", scopeDir: ".omp" }, undefined, undefined, ctx);
      const pFallback = (await before({ reason: "prompt", prompt: "hi", systemPrompt: nativeSample }, ctx))?.systemPrompt;
      expect(pFallback).toEqual(pIdle);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("INV-7 [Prompt contract & drift guardrail]: locks main-session planner/coordinator identity, single-source split, zero pink-elephant jargon leaks, and strict size budgets", async () => {
    const railsStatic = buildStaticPlaybookBlock("rails", "SPEC.md")!;
    const strictStatic = buildStaticPlaybookBlock("strict_coordinator", "SPEC.md")!;
    expect(buildStaticPlaybookBlock("native_prompt", "SPEC.md")).toBeNull();
    expect(railsStatic).toContain("规划拆解");
    expect(railsStatic).not.toContain("不精读大篇原文或重规划");
    expect(railsStatic).not.toContain("仅按需再读本次相关的 docs/spec/*.md");
    expect(railsStatic).toContain("原生 bash");
    expect(railsStatic).toContain("自动写回");
    expect(railsStatic).toContain('task(agent="scout")');
    expect(railsStatic).toContain("事前验尸");
    expect(railsStatic).toContain("自明性");
    expect(railsStatic).toContain("禁零铺垫甩表单");
    expect(railsStatic).toContain("选项写清后果与唯一推荐理由");
    expect(railsStatic).toContain("纯知会与待拍板分开");
    expect(strictStatic).not.toContain('task(agent="scout")');
    expect(railsStatic.length).toBeLessThanOrEqual(950);
    expect(strictStatic.length).toBeLessThanOrEqual(950);

    const { tools } = mountHost(["read", "bash"], new Set(["read"]));
    const dagRunDesc = String(tools.get("dag_run")?.description ?? "");
    expect(dagRunDesc).toContain("planning, decomposition, and coordination");
    expect(dagRunDesc).toContain("local git commands");
    expect(dagRunDesc).toContain("Keep dispatch contracts concise");
    expect(dagRunDesc).toContain("Parallel-First Decomposition");
    expect(dagRunDesc).toContain("retryable=false");
    expect(dagRunDesc).not.toContain("Often the only field you need.");
    expect(String(tools.get("dag_run")?.parameters?.properties?.goal?.description ?? "")).not.toContain("Often the only field you need.");
    expect(dagRunDesc.length).toBeLessThanOrEqual(1_500);

    const readyBlock = buildPlaybookBlock("rails", {
      runId: "r-inv7", cwd: "/tmp", goal: "g", isGitRepo: true, status: "ready_to_apply", candidateCommit: "abc",
      steps: [{ id: "w", title: "W", goal: "W", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, changedFiles: ["AGENTS.md"], verifyRuns: [], spentUsd: 0 }],
      spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
    })!;
    const waitingBlock = buildPlaybookBlock("rails", {
      runId: "r-inv7w", cwd: "/tmp", goal: "g", isGitRepo: true, status: "waiting_decision",
      steps: [{ id: "a", title: "A", goal: "A", mode: "action", retryable: false, dependsOn: [], join: "all", status: "waiting_decision", decision: { kind: "unconfirmed_action", question: "q", askedAt: 1 }, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
      spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
    })!;
    const surfaceTexts = [
      railsStatic, strictStatic, readyBlock, waitingBlock, dagRunDesc,
      readFileSync(path.resolve(import.meta.dir, "../../src/core/policy.ts"), "utf8"),
      readFileSync(path.resolve(import.meta.dir, "../../src/host/tool-apply.ts"), "utf8"),
      readFileSync(path.resolve(import.meta.dir, "../../src/host/approval.ts"), "utf8"),
      readFileSync(path.resolve(import.meta.dir, "../../src/runner/run-store.ts"), "utf8"),
    ].join("\n");
    for (const banned of [
      "唤起宿主确认弹窗", "拍板落盘", "回“写回”", "宿主确认框", 'dag_apply(action="git")',
      'action="direct"', "action='direct'", 'action="layered"', "action='layered'",
    ]) {
      expect(surfaceTexts).not.toContain(banned);
    }

    const dirCap = mkdtempSync(path.join(tmpdir(), "rails-inv7-cap-"));
    try {
      const capHandlers = new Map<string, (...a: any[]) => any>();
      const capPi = {
        registerTool: () => undefined,
        registerCommand: () => undefined,
        on: (ev: string, fn: (...a: any[]) => any) => capHandlers.set(ev, fn),
        getAllTools: () => [{ name: "read", approval: "read" }, { name: "bash", approval: "exec" }],
        getActiveTools: () => ["read", "bash"],
        setActiveTools: () => undefined,
        pi: {
          settings: { getGlobalSettings: () => ({ task: { maxConcurrency: 24 } }) },
          isReadOnlyAgent: ({ tools: ts }: { tools: string[] }) => ts.every((t) => t === "read"),
        },
      };
      railsExtension(capPi);
      const capBefore = capHandlers.get("before_agent_start")!;
      const capCtx = { cwd: dirCap, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined } };
      const turn1 = (await capBefore({ reason: "prompt", prompt: "t1", systemPrompt: ["BASE"] }, capCtx))?.systemPrompt as string[];
      const turn2 = (await capBefore({ reason: "prompt", prompt: "t2", systemPrompt: ["BASE"] }, capCtx))?.systemPrompt as string[];
      expect(turn1.join("\n")).toContain("并发池基线");
      expect(turn2).toEqual(turn1);
      mkdirSync(path.join(dirCap, ".omp"), { recursive: true });
      writeFileSync(path.join(dirCap, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { mode: "native_prompt" } } }));
      expect(await capBefore({ reason: "prompt", prompt: "t3", systemPrompt: ["NATIVE"] }, capCtx)).toBeUndefined();
    } finally {
      rmSync(dirCap, { recursive: true, force: true });
    }
  });
});

/**
 * PRODUCT & PHILOSOPHY INVARIANT SUITE (NON-NEGOTIABLE GUARDRAILS)
 *
 * Per AGENTS.md §2.4, these tests encode the core product philosophy of omp-rails
 * in terms of user-visible behavior, NOT implementation details:
 *   INV-1: DAG-by-default & main-session context hygiene (assist never silently executes project work in main)
 *   INV-2: Reasoned opt-out only (skipping DAG requires real failure auto-fallback or host-confirmed reason)
 *   INV-3: Sovereign governance files hard boundary across all actors & modes (structured tools AND bash)
 *   INV-4: Catastrophic mistake safety parity on BOTH main session and background workers (without false positives)
 *   INV-5: Harness housekeeping cleanup never clobbers already-verified deliverables
 *   INV-6: Prompt KV Cache stability & zero-modal local Git with confirmed remote push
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
import { buildPlaybookBlock, buildStaticPlaybookBlock } from "../../src/host/playbook.ts";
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
  test("INV-1 [DAG-by-default]: assist main session routes all project work to dag_run while keeping OMP host tools & non-isolatable Git/env probes zero-friction", async () => {
    const dir = makeRepo();
    try {
      const initial = [
        "read", "grep", "glob", "ask", "todo", "wait", "learn", "manage_skill",
        "update_notes", "report_issue", "goal", "bash", "edit", "write", "ast_edit", "task", "eval",
      ];
      const { handlers, getActive } = mountHost(initial, new Set(["read", "grep", "glob", "ask", "todo", "wait"]));
      const ctx = { cwd: dir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined } };
      await handlers.get("before_agent_start")!({ reason: "prompt", prompt: "work", systemPrompt: "BASE" }, ctx);

      // Host control plane stays auto-exposed without allowlist drift
      for (const keep of ["read", "wait", "learn", "manage_skill", "update_notes", "report_issue", "goal", "bash", "dag_run"]) {
        expect(getActive()).toContain(keep);
      }
      // File producers & raw subagents stay hidden
      for (const hide of ["edit", "write", "ast_edit", "task", "eval"]) {
        expect(getActive()).not.toContain(hide);
      }

      const call = handlers.get("tool_call")!;
      // Real project work via bash MUST be deflected to dag_run (prevents skipping isolation/blind-review & context pollution)
      for (const projectWorkCmd of [
        "bun test",
        "pytest -q",
        "python3 scripts/analyze.py",
        "python3 -c \"open('app.ts', 'w').write('x')\"",
        "node -e \"console.log(1)\"",
        "npm run build",
        "cargo test",
        "curl -s https://example.com",
        "cat app.ts",
        "sed -n '1,5p' app.ts",
        "awk '{print $1}' app.ts",
        "echo hi > app.ts",
        "mv app.ts old.ts",
        "rm app.ts",
        "gh pr create --title test",
        "git rm app.ts",
        "git mv app.ts app2.ts",
      ]) {
        const res = call({ toolName: "bash", input: { command: projectWorkCmd } }, ctx);
        expect(res?.block).toBe(true);
        expect(res?.reason).toContain("dag_run");
      }

      // Non-isolatable main-repo Git & lightweight read-only host probes stay zero-friction
      for (const hostControlCmd of [
        "git status --short",
        "git diff --stat",
        "git log --oneline -5 | head -n 3",
        "git add app.ts && git commit -m 'chore: save'",
        "git branch feat/x",
        "git stash list",
        "ls -la",
        "pwd",
        "which bun",
        "lsof -i :3000 | grep LISTEN",
        "gh pr view 12",
        "gh status",
      ]) {
        expect(call({ toolName: "bash", input: { command: hostControlCmd } }, ctx)).toBeUndefined();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("INV-2 [Reasoned opt-out only]: bypassing DAG in main session requires explicit user-confirmed direct mode; headless or declined confirm stays DAG-by-default", async () => {
    const dir = makeRepo();
    const prevLog = process.env.OMP_RAILS_FALLBACK_LOG_PATH;
    process.env.OMP_RAILS_FALLBACK_LOG_PATH = path.join(dir, ".fallback.jsonl");
    try {
      const { handlers, tools } = mountHost(["read", "bash", "edit", "write"], new Set(["read"]));
      const call = handlers.get("tool_call")!;
      let allow = false;
      const ctx = { cwd: dir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => allow, setStatus: () => undefined, notify: () => undefined } };

      const headless = await tools.get("dag_control")!.execute("d0", { action: "direct", reason: "run script" }, undefined, undefined, { ...ctx, hasUI: false });
      expect(headless.details?.blocked).toBe(true);
      expect(call({ toolName: "bash", input: { command: "bun test" } }, ctx)?.block).toBe(true);

      const declined = await tools.get("dag_control")!.execute("d1", { action: "direct", reason: "run script" }, undefined, undefined, ctx);
      expect(declined.details?.blocked).toBe(true);
      expect(call({ toolName: "bash", input: { command: "bun test" } }, ctx)?.block).toBe(true);

      allow = true;
      const approved = await tools.get("dag_control")!.execute("d2", { action: "direct", reason: "user requested local run" }, undefined, undefined, ctx);
      expect(approved.details?.directMode).toBe(true);
      expect(call({ toolName: "bash", input: { command: "bun test" } }, ctx)).toBeUndefined();
      expect(call({ toolName: "edit", input: { path: "app.ts" } }, ctx)).toBeUndefined();
    } finally {
      if (prevLog === undefined) delete process.env.OMP_RAILS_FALLBACK_LOG_PATH;
      else process.env.OMP_RAILS_FALLBACK_LOG_PATH = prevLog;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("INV-3 [Sovereign governance hard boundary]: protected files cannot be mutated directly via structured tools or bash in ANY mode (including direct & recursive subagents)", async () => {
    const dir = makeRepo();
    const prevLog = process.env.OMP_RAILS_FALLBACK_LOG_PATH;
    process.env.OMP_RAILS_FALLBACK_LOG_PATH = path.join(dir, ".fallback.jsonl");
    try {
      const { handlers, tools } = mountHost(["read", "bash", "edit", "write"], new Set(["read"]));
      const ctx = { cwd: dir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => true, setStatus: () => undefined, notify: () => undefined } };
      await tools.get("dag_control")!.execute("d1", { action: "direct", reason: "direct session" }, undefined, undefined, ctx);
      const call = handlers.get("tool_call")!;

      for (const ev of [
        { toolName: "edit", input: { path: "AGENTS.md" } },
        { toolName: "write", input: { path: "SPEC.md", content: "x" } },
        { toolName: "write", input: { path: ".omp/skills/rogue/SKILL.md", content: "x" } },
        { toolName: "bash", input: { command: "echo hack >> AGENTS.md" } },
        { toolName: "bash", input: { command: "rm -rf .omp" } },
      ]) {
        expect(call(ev, ctx)?.block).toBe(true);
        expect(evaluateToolPolicy({
          actor: "recursive",
          pi: { pi: { isReadOnlyAgent: ({ tools: t }: { tools: string[] }) => t.every((x) => x === "read") } },
          ev, cwd: dir, repoRoot: dir, trusted: true, mode: "assist", directActive: true,
        }).action).toBe("block");
      }
    } finally {
      if (prevLog === undefined) delete process.env.OMP_RAILS_FALLBACK_LOG_PATH;
      else process.env.OMP_RAILS_FALLBACK_LOG_PATH = prevLog;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("INV-4 [Catastrophic safety parity]: L3 destructive mistakes are blocked on BOTH main (even direct) and workers while legitimate isolated cleanup passes", () => {
    const dir = makeRepo();
    try {
      const pi = { pi: { isReadOnlyAgent: ({ tools: t }: { tools: string[] }) => t.every((x) => x === "read") } };
      for (const actor of ["main", "worker"] as const) {
        for (const catastrophic of ["rm -rf /", "rm -rf ~", "rm -rf .", "rm -rf ..", "git push --force origin main", "git reset --hard", "git clean -fd"]) {
          const res = evaluateToolPolicy({
            actor, pi, ev: { toolName: "bash", input: { command: catastrophic } },
            cwd: dir, repoRoot: dir, trusted: true, mode: "assist", directActive: true, stepMode: "write",
          });
          expect(res.action).toBe("block");
        }
      }
      // Legitimate worker isolated cleanup must NOT false-positive
      expect(evaluateToolPolicy({
        actor: "worker", pi, ev: { toolName: "bash", input: { command: "rm -rf dist && rm -rf /tmp/omp-inv-scratch" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "assist", directActive: true, stepMode: "write",
      }).action).toBe("allow");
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

  test("INV-6 [KV cache invariance & Git friction boundary]: systemPrompt stays byte-identical across states, local commit is zero-modal, remote push requires host confirmation", async () => {
    const dir = makeRepo();
    try {
      const { handlers, tools } = mountHost(["read", "bash", "edit"], new Set(["read"]));
      let pushConfirmed = false;
      const ctx = { cwd: dir, isProjectTrusted: true, hasUI: true, ui: { confirm: async () => pushConfirmed, setStatus: () => undefined, notify: () => undefined } };
      const before = handlers.get("before_agent_start")!;
      const call = handlers.get("tool_call")!;

      const pIdle = (await before({ reason: "prompt", prompt: "hi", systemPrompt: "BASE" }, ctx))?.systemPrompt;
      expect(call({ toolName: "bash", input: { command: "git commit -m 'local'" } }, ctx)).toBeUndefined();
      const pushDeclined = await call({ toolName: "bash", input: { command: "git push origin main" } }, ctx);
      expect(pushDeclined?.block).toBe(true);
      expect(pushDeclined?.reason).toContain("rejected_by_user");
      pushConfirmed = true;
      expect(await call({ toolName: "bash", input: { command: "git push origin main" } }, ctx)).toBeUndefined();

      await tools.get("dag_control")!.execute("d1", { action: "direct", reason: "test" }, undefined, undefined, ctx);
      const pDirect = (await before({ reason: "prompt", prompt: "hi", systemPrompt: "BASE" }, ctx))?.systemPrompt;
      expect(pDirect).toBe(pIdle);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("INV-7 [Prompt contract & drift guardrail]: locks main-session planner/coordinator identity, forbids pink-elephant jargon leaks, and enforces prompt size budgets", () => {
    const assistStatic = buildStaticPlaybookBlock("assist", "SPEC.md")!;
    const strictStatic = buildStaticPlaybookBlock("strict_coordinator", "SPEC.md")!;
    expect(assistStatic).toContain("规划拆解");
    expect(assistStatic).not.toContain("不精读大篇原文或重规划");
    expect(assistStatic).not.toContain("仅按需再读本次相关的 docs/spec/*.md");
    expect(assistStatic).toContain("原生 bash");
    expect(assistStatic).toContain("retryable=false");
    expect(assistStatic.length).toBeLessThanOrEqual(2_200);
    expect(strictStatic.length).toBeLessThanOrEqual(2_200);

    const { tools } = mountHost(["read", "bash"], new Set(["read"]));
    const dagRunDesc = String(tools.get("dag_run")?.description ?? "");
    expect(dagRunDesc).toContain("planning, decomposition, and coordination");
    expect(dagRunDesc).toContain("local git commands");
    expect(dagRunDesc.length).toBeLessThanOrEqual(2_200);

    const readyBlock = buildPlaybookBlock("assist", {
      runId: "r-inv7", cwd: "/tmp", goal: "g", isGitRepo: true, status: "ready_to_apply", candidateCommit: "abc",
      steps: [{ id: "w", title: "W", goal: "W", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, changedFiles: ["AGENTS.md"], verifyRuns: [], spentUsd: 0 }],
      spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
    })!;
    const waitingBlock = buildPlaybookBlock("assist", {
      runId: "r-inv7w", cwd: "/tmp", goal: "g", isGitRepo: true, status: "waiting_decision",
      steps: [{ id: "a", title: "A", goal: "A", mode: "action", retryable: false, dependsOn: [], join: "all", status: "waiting_decision", decision: { kind: "unconfirmed_action", question: "q", askedAt: 1 }, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 }],
      spentUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
    })!;
    const surfaceTexts = [
      assistStatic, strictStatic, readyBlock, waitingBlock, dagRunDesc,
      readFileSync(path.resolve(import.meta.dir, "../../src/host/tool-apply.ts"), "utf8"),
      readFileSync(path.resolve(import.meta.dir, "../../src/host/approval.ts"), "utf8"),
      readFileSync(path.resolve(import.meta.dir, "../../src/runner/run-store.ts"), "utf8"),
    ].join("\n");
    for (const banned of ["唤起宿主确认弹窗", "拍板落盘", "回“写回”", "宿主确认框", 'dag_apply(action="git")']) {
      expect(surfaceTexts).not.toContain(banned);
    }
  });
});

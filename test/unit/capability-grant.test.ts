import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  deriveSubagentGrant, intersectCapabilityGrants, modeToCapabilityGrant,
  parseCapabilityGrantOverride, resolveEffectiveStepGrant, resolveHostConfigCeiling, resolveReviewerGrant,
} from "../../src/core/capability-grant.ts";
import { buildDagSteps, stepNeedsIsolation } from "../../src/core/dag-graph.ts";
import { findWritablePathViolations } from "../../src/core/doc-governance.ts";
import { auditProjectKnowledge } from "../../src/core/knowledge-audit.ts";
import { evaluateToolPolicy } from "../../src/core/policy.ts";
import { externalIssue, isOneShotIrreversible, requiresReconciliation } from "../../src/core/receipts.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import {
  isDebugReadOnlyAction, isLspReadOnlyAction, isReadOnlyMcpTool, isToolAllowedByGrant, shouldObserveToolSideEffect,
} from "../../src/core/tool-observation.ts";
import railsExtension from "../../src/entry.ts";
import { runBlindReview } from "../../src/runner/blind-review.ts";
import { clearActiveChildScope, registerActiveChildScope } from "../../src/runner/child-scope.ts";
import { DagScheduler } from "../../src/runner/dag-scheduler.ts";
import { executeStepTurn, resolveNativeAgentSpec } from "../../src/runner/step-executor.ts";

function makeTempDir(prefix = "omp-rails-grant-"): string {
  return realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
}

function makeGitRepo(prefix = "omp-rails-grant-git-"): string {
  const dir = makeTempDir(prefix);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Grant Test",
    GIT_AUTHOR_EMAIL: "grant@test.local",
    GIT_COMMITTER_NAME: "Grant Test",
    GIT_COMMITTER_EMAIL: "grant@test.local",
  };
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, env });
  mkdirSync(path.join(dir, "src", "auth"), { recursive: true });
  mkdirSync(path.join(dir, "docs"), { recursive: true });
  writeFileSync(path.join(dir, "src", "auth", "login.ts"), "export const ok = true;\n");
  writeFileSync(path.join(dir, "docs", "note.md"), "v1\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env });
  return dir;
}

describe("Phase 2: 5D monotonic CapabilityGrant, metadata grading & physical diff bounds", () => {
  test("monotonic lattice intersection strictly narrows every dimension and derives grandchild scopes", () => {
    const ro = new Set(["scout", "mapper"]);
    const parent = modeToCapabilityGrant("write");
    parent.writablePaths = ["src/**"];
    parent.immutablePaths = ["scripts/eval/**"];
    parent.deniedPaths = [".env*"];
    parent.externalPaths = { read: ["/tmp/assets"], write: ["/tmp/out"] };
    parent.uris = { local: "write_flow", ssh: { read: ["ssh://prod/var/log"], write: ["ssh://prod/srv/app"] } };
    parent.tools = { allow: ["read", "edit", "bash", "mcp_ops_read"], deny: ["debug"], mcpServers: ["ops", "docs"], allowMutatingMcp: true };
    parent.delegate = { maxDepth: 2, maxConcurrency: 4, allowedAgents: ["scout", "coder"] };

    const narrowed = intersectCapabilityGrants(parent, {
      fs: "write",
      writablePaths: ["src/auth/**"],
      immutablePaths: ["bench/**"],
      deniedPaths: ["secrets/**"],
      externalPaths: { read: ["/tmp/assets/sub", "/etc"], write: ["/tmp/other"] },
      uris: { local: "read_shared", ssh: { read: ["ssh://prod/var/log/app", "ssh://evil/root"], write: ["ssh://other/x"] } },
      exec: "probe_or_verify",
      external: "read_only",
      oneShotIrreversible: true,
      tools: { allow: ["read", "edit", "write_secret"], deny: ["browser"], mcpServers: ["ops", "unlisted"], allowMutatingMcp: true },
      delegate: { maxDepth: 2, maxConcurrency: 10, allowedAgents: "read_only" },
    }, ro);

    expect(narrowed.fs).toBe("write");
    expect(narrowed.writablePaths).toEqual(["src/auth/**"]);
    expect(narrowed.immutablePaths).toEqual(["scripts/eval/**", "bench/**"]);
    expect(narrowed.deniedPaths).toEqual([".env*", "secrets/**"]);
    expect(narrowed.externalPaths).toEqual({ read: ["/tmp/assets/sub"], write: [] });
    expect(narrowed.uris).toEqual({ local: "read_shared", ssh: { read: ["ssh://prod/var/log/app"], write: [] } });
    expect(narrowed.exec).toBe("probe_or_verify");
    expect(narrowed.external).toBe("read_only");
    expect(narrowed.oneShotIrreversible).toBe(true);
    expect(narrowed.tools?.allow).toEqual(["read", "edit"]);
    expect(narrowed.tools?.deny).toEqual(["debug", "browser"]);
    expect(narrowed.tools?.mcpServers).toEqual(["ops"]);
    expect(narrowed.tools?.allowMutatingMcp).toBe(false);
    expect(narrowed.delegate).toEqual({ maxDepth: 2, maxConcurrency: 4, allowedAgents: ["scout"] });

    const disjoint = intersectCapabilityGrants(parent, { writablePaths: ["docs/**"] }, ro);
    expect(disjoint.writablePaths).toEqual([]);
    expect(findWritablePathViolations(["src/auth/login.ts"], disjoint.writablePaths)).toEqual(["src/auth/login.ts"]);

    const widened = intersectCapabilityGrants(narrowed, {
      fs: "write", exec: "full", external: "mutating", oneShotIrreversible: false,
      uris: { local: "write_flow", ssh: { write: ["ssh://prod/srv/app"] } },
      tools: { allowMutatingMcp: true }, delegate: { maxDepth: 2, allowedAgents: "*" },
    }, ro);
    expect(widened.exec).toBe("probe_or_verify");
    expect(widened.external).toBe("read_only");
    expect(widened.oneShotIrreversible).toBe(true);
    expect(widened.uris?.local).toBe("read_shared");
    expect(widened.tools?.allowMutatingMcp).toBe(false);

    const grand = deriveSubagentGrant(narrowed, undefined, ro);
    expect(grand.delegate?.maxDepth).toBe(1);
    const greatGrand = deriveSubagentGrant(grand, undefined, ro);
    expect(greatGrand.delegate?.maxDepth).toBe(0);
    expect(greatGrand.delegate?.allowedAgents).toEqual([]);
  });

  test("host ceiling honors restrictedFolders/deny/prompt-tier guard and project override ceiling", () => {
    const dir = makeTempDir();
    try {
      mkdirSync(path.join(dir, ".omp"), { recursive: true });
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: {
          "omp-rails": {
            immutablePaths: ["scripts/eval/**"],
            ceiling: { external: "read_only", tools: { allowMutatingMcp: false } },
          },
        },
      }));
      const pi = {
        pi: {
          settings: {
            getGlobalSettings: () => ({
              tools: { restrictedFolders: [path.join(dir, "private")], approval: { dangerous_tool: "deny", deploy_tool: "prompt" } },
              bash: { patterns: [{ match: "terraform destroy *", approval: "prompt" }, { match: "mkfs*", approval: "deny" }] },
            }),
          },
          isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every((t) => t === "read"),
        },
        getAllTools: () => [
          { name: "read", approval: "read" },
          { name: "dangerous_tool", approval: "exec" },
          { name: "deploy_tool", approval: "exec" },
          { name: "bash", sourceInfo: { source: "builtin" } },
        ],
      };

      const ceiling = resolveHostConfigCeiling(pi, dir, true);
      expect(ceiling.external).toBe("read_only");
      expect(ceiling.tools?.deny).toContain("dangerous_tool");
      expect(ceiling.deniedPaths).toContain(path.join(dir, "private"));
      expect(ceiling.immutablePaths).toContain("scripts/eval/**");

      const implicitWrite = resolveEffectiveStepGrant({
        pi, cwd: dir, isProjectTrusted: true, step: { mode: "write" },
      });
      expect(implicitWrite.external).toBe("read_only");
      expect(evaluateToolPolicy({
        actor: "worker", pi, ev: { toolName: "read", input: { path: "private/secret.txt" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails", directActive: true, stepMode: "write", grant: implicitWrite,
      }).action).toBe("block");

      const mutPi = {
        pi: {
          settings: {
            getGlobalSettings: () => ({
              tools: { approval: { deploy_tool: "prompt", dangerous_tool: "deny" } },
              bash: { patterns: [{ match: "terraform destroy *", approval: "prompt" }, { match: "mkfs*", approval: "deny" }] },
            }),
          },
          isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every((t) => t === "read"),
        },
      };
      const implicitMutGrant = modeToCapabilityGrant("action");
      expect(evaluateToolPolicy({
        actor: "worker", pi: mutPi, ev: { toolName: "bash", input: { command: "terraform destroy -auto-approve" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails", directActive: true, stepMode: "action",
        grant: implicitMutGrant, explicitExternalMutating: false,
      }).action).toBe("block");
      expect(evaluateToolPolicy({
        actor: "worker", pi: mutPi, ev: { toolName: "bash", input: { command: "terraform destroy -auto-approve" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails", directActive: true, stepMode: "action",
        grant: implicitMutGrant, explicitExternalMutating: true,
      }).action).toBe("allow");
      expect(evaluateToolPolicy({
        actor: "worker", pi: mutPi, ev: { toolName: "bash", input: { command: "mkfs.ext4 /dev/sda1" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails", directActive: true, stepMode: "action",
        grant: implicitMutGrant, explicitExternalMutating: true,
      }).action).toBe("block");
      expect(evaluateToolPolicy({
        actor: "worker", pi: mutPi, ev: { toolName: "deploy_tool", input: {} },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails", directActive: true, stepMode: "action",
        grant: implicitMutGrant, explicitExternalMutating: false,
      }).action).toBe("block");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("metadata-based tool grading splits read_only vs mutating MCP, LSP, and Debug without regex", () => {
    const dir = makeTempDir();
    try {
      const pi = {
        getAllTools: () => [
          { name: "read", approval: "read" },
          { name: "bash", sourceInfo: { source: "builtin" } },
          { name: "lsp", sourceInfo: { source: "builtin" } },
          { name: "debug", sourceInfo: { source: "builtin" } },
          { name: "browser", sourceInfo: { source: "extension" } },
          { name: "mcp_ssh_inspect", mcpServerName: "ssh", annotations: { readOnlyHint: true } },
          { name: "mcp_ssh_exec", mcpServerName: "ssh", annotations: { readOnlyHint: false, destructiveHint: true } },
          { name: "mcp_docs_get", mcpServerName: "docs", approval: "read" },
        ],
        pi: {
          LSP_READONLY_ACTIONS: ["diagnostics", "hover"],
          DEBUG_READONLY_ACTIONS: ["stack_trace", "variables"],
          isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every((t) => t === "read"),
        },
      };

      expect(isReadOnlyMcpTool(pi, "mcp_ssh_inspect")).toBe(true);
      expect(isReadOnlyMcpTool(pi, "mcp_docs_get")).toBe(true);
      expect(isReadOnlyMcpTool(pi, "mcp_ssh_exec")).toBe(false);
      expect(isLspReadOnlyAction(pi, "diagnostics")).toBe(true);
      expect(isLspReadOnlyAction(pi, "rename")).toBe(false);
      expect(isDebugReadOnlyAction(pi, "stack_trace")).toBe(true);
      expect(isDebugReadOnlyAction(pi, "launch")).toBe(false);

      const roGrant = resolveReviewerGrant(modeToCapabilityGrant("action"), false);
      expect(isToolAllowedByGrant(pi, roGrant, "mcp_ssh_inspect")).toBe(true);
      expect(isToolAllowedByGrant(pi, roGrant, "mcp_ssh_exec")).toBe(false);
      expect(isToolAllowedByGrant(pi, roGrant, "browser")).toBe(false);
      expect(shouldObserveToolSideEffect(pi, "action", "mcp_ssh_inspect", modeToCapabilityGrant("action"))).toBe(false);
      expect(shouldObserveToolSideEffect(pi, "action", "mcp_ssh_exec", modeToCapabilityGrant("action"))).toBe(true);

      expect(evaluateToolPolicy({
        actor: "worker", pi, ev: { toolName: "lsp", input: { action: "diagnostics" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails", directActive: true, stepMode: "check", grant: roGrant,
      }).action).toBe("allow");
      expect(evaluateToolPolicy({
        actor: "worker", pi, ev: { toolName: "lsp", input: { action: "rename" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails", directActive: true, stepMode: "check", grant: roGrant,
      }).action).toBe("block");
      expect(evaluateToolPolicy({
        actor: "worker", pi, ev: { toolName: "debug", input: { action: "stack_trace" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails", directActive: true, stepMode: "check", grant: roGrant,
      }).action).toBe("allow");
      expect(evaluateToolPolicy({
        actor: "worker", pi, ev: { toolName: "debug", input: { action: "launch" } },
        cwd: dir, repoRoot: dir, trusted: true, mode: "rails", directActive: true, stepMode: "check", grant: roGrant,
      }).action).toBe("block");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("physical snapshot diff enforces writablePaths even against bash edits; .omp/flows & .omp/workflows are protected", async () => {
    const repo = makeGitRepo();
    try {
      const sched = new DagScheduler();
      sched.startRun({
        cwd: repo,
        goal: "Scoped edit in src/auth only",
        steps: [{
          id: "w", title: "Scoped write", goal: "Edit auth only",
          grant: { fs: "write", writablePaths: ["src/auth/**"] },
          review: false,
        }],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          isProjectTrusted: true,
          executeTurn: async ({ workDir }) => {
            writeFileSync(path.join(workDir, "docs", "note.md"), "escaped-via-bash\n");
            return { outcome: "done", assistantText: "edited", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sched.waitForIdle();
      const run = sched.getRun()!;
      expect(run.status).toBe("failed");
      expect(run.steps[0]!.error).toContain("超出授权可写范围");
      expect(run.steps[0]!.error).toContain("docs/note.md");

      const pi = { pi: { isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every((t) => t === "read") } };
      for (const cmd of ["echo hack > .omp/flows/release.md", "rm -rf .omp/workflowz/check.py", "rm -rf .omp/workflows/check.py", "echo hack >> AGENTS.md"]) {
        const res = evaluateToolPolicy({
          actor: "main", pi, ev: { toolName: "bash", input: { command: cmd } },
          cwd: repo, repoRoot: repo, trusted: true, mode: "rails", directActive: true,
        });
        expect(res.action).toBe("block");
        if (res.action === "block") expect(res.reason).toContain("受保护文件");
      }
      const catRes = evaluateToolPolicy({
        actor: "main", pi, ev: { toolName: "bash", input: { command: "cat AGENTS.md" } },
        cwd: repo, repoRoot: repo, trusted: true, mode: "rails", directActive: false,
      });
      expect(catRes.action).toBe("block");
      if (catRes.action === "block") expect(catRes.reason).not.toContain("受保护文件");
      const sedRes = evaluateToolPolicy({
        actor: "main", pi, ev: { toolName: "bash", input: { command: "sed -n '1,5p' AGENTS.md" } },
        cwd: repo, repoRoot: repo, trusted: true, mode: "rails", directActive: false,
      });
      expect(sedRes.action).toBe("block");
      if (sedRes.action === "block") expect(sedRes.reason).not.toContain("受保护文件");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("agent frontmatter grant/workflows load cleanly and grandchild ActiveChildScope enforces narrowed grant", async () => {
    const dir = makeTempDir();
    try {
      const agentsDir = path.join(dir, ".omp", "agents");
      mkdirSync(agentsDir, { recursive: true });
      const agentFile = path.join(agentsDir, "ops-scout.md");
      writeFileSync(agentFile, [
        "---",
        "name: ops-scout",
        "description: Read-only ops scout",
        "grant:",
        "  fs: read",
        "  exec: probe_or_verify",
        "  external: read_only",
        "  uris:",
        "    ssh:",
        "      read: ['ssh://prod/var/log']",
        "  delegate:",
        "    maxDepth: 1",
        "    allowedAgents: read_only",
        "workflows:",
        "  - .omp/workflows/log_check.py",
        "  - ../escape.py",
        "---",
        "Inspect logs safely.",
      ].join("\n"));

      const spec = await resolveNativeAgentSpec({
        pi: { pi: { discoverAgents: async () => ({ agents: [{ name: "ops-scout", source: "project", filePath: agentFile }] }) } },
        cwd: dir, isProjectTrusted: true, agentName: "ops-scout",
      });
      expect(spec?.grant?.external).toBe("read_only");
      expect(spec?.grant?.uris?.ssh?.read).toEqual(["ssh://prod/var/log"]);
      expect(spec?.workflows).toEqual([".omp/workflows/log_check.py"]);

      const handlers = new Map<string, (...args: any[]) => any>();
      railsExtension({
        pi: { isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every((t) => t === "read") },
        registerTool: () => undefined,
        registerCommand: () => undefined,
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        getActiveTools: () => ["read", "edit", "write", "task"],
        setActiveTools: async () => undefined,
      });
      const call = handlers.get("tool_call")!;
      registerActiveChildScope("rails-v2-parent", {
        stepMode: "write", workDir: dir, readOnlyRepair: false,
        grant: { fs: "write", writablePaths: ["src/auth/**"], exec: "full", external: "none", delegate: { maxDepth: 1, allowedAgents: "read_only" } },
      });
      try {
        const gCtx = { cwd: dir, isProjectTrusted: true, agent: { kind: "sub", parentId: "rails-v2-parent", id: "rails-v2-parent.0" } };
        expect(call({ toolName: "edit", input: { path: "src/auth/login.ts" } }, gCtx)).toBeUndefined();
        expect(call({ toolName: "edit", input: { path: "docs/note.md" } }, gCtx)?.block).toBe(true);
        expect(call({ toolName: "task", input: { agent: "scout", task: "nested" } }, gCtx)?.block).toBe(true);
      } finally {
        clearActiveChildScope("rails-v2-parent");
      }

      const [parsedGrant] = buildDagSteps([{
        id: "p", title: "P", goal: "g",
        grant: parseCapabilityGrantOverride({ fs: "read", external: "read_only", uris: { ssh: { read: ["ssh://prod/var/log"] } } }, dir),
      }]);
      expect(parsedGrant?.mode).toBe("read");
      expect(parsedGrant?.grant?.uris?.ssh?.read).toEqual(["ssh://prod/var/log"]);
      const effSshRead = resolveEffectiveStepGrant({ cwd: dir, isProjectTrusted: true, step: parsedGrant! });
      expect(effSshRead.external).toBe("read_only");
      expect(effSshRead.uris?.ssh?.read).toEqual(["ssh://prod/var/log"]);

      const bareRead = resolveEffectiveStepGrant({ cwd: dir, isProjectTrusted: true, step: { mode: "read" } });
      expect(bareRead.exec).toBe("none");
      expect(bareRead.delegate).toEqual({ maxDepth: 1, allowedAgents: "read_only" });
      const untrustedRead = resolveEffectiveStepGrant({ cwd: dir, isProjectTrusted: false, step: { mode: "read" } });
      expect(untrustedRead.delegate?.maxDepth).toBe(0);

      const roWf = resolveEffectiveStepGrant({
        cwd: dir, isProjectTrusted: true,
        step: { mode: "read", workflowz: [".omp/workflowz/log_check.py"] },
      });
      expect(roWf.fs).toBe("read");
      expect(roWf.writablePaths).toEqual([]);
      expect(roWf.exec).toBe("probe_or_verify");
      expect(roWf.delegate).toEqual({ maxDepth: 1, allowedAgents: "read_only" });

      const roAgentGrant = resolveEffectiveStepGrant({
        cwd: dir, isProjectTrusted: true,
        step: { mode: "read" },
        agentGrant: spec?.grant,
        hasWorkflowz: Boolean(spec?.workflowz?.length),
      });
      expect(roAgentGrant.exec).toBe("probe_or_verify");
      expect(roAgentGrant.external).toBe("read_only");
      expect(roAgentGrant.uris?.ssh?.read).toEqual(["ssh://prod/var/log"]);
      expect(roAgentGrant.delegate).toEqual({ maxDepth: 1, allowedAgents: "read_only" });

      const clampedByFlow = resolveEffectiveStepGrant({
        cwd: dir, isProjectTrusted: true,
        step: { mode: "read", workflowz: [".omp/workflowz/log_check.py"] },
        runGrant: { exec: "none", delegate: { maxDepth: 0 } },
      });
      expect(clampedByFlow.exec).toBe("none");
      expect(clampedByFlow.delegate?.maxDepth).toBe(0);

      const modeReadBlocksWrite = resolveEffectiveStepGrant({
        cwd: dir, isProjectTrusted: true,
        step: { mode: "read", grant: { fs: "write", writablePaths: ["src/**"], delegate: { maxDepth: 1, allowedAgents: "*" } } },
      });
      expect(modeReadBlocksWrite.fs).toBe("read");
      expect(modeReadBlocksWrite.writablePaths).toEqual([]);
      expect(modeReadBlocksWrite.delegate).toEqual({ maxDepth: 1, allowedAgents: "read_only" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("read-only full-observation Reviewer gets read-only MCP + ssh:// read + probes; ordinary action query error never triggers lock", async () => {
    const dir = makeTempDir();
    try {
      const pi = {
        getAllTools: () => [
          { name: "read", approval: "read" },
          { name: "bash", sourceInfo: { source: "builtin" } },
          { name: "eval", sourceInfo: { source: "builtin" } },
          { name: "edit", sourceInfo: { source: "builtin" } },
          { name: "mcp_ssh_inspect", mcpServerName: "ssh", annotations: { readOnlyHint: true } },
          { name: "mcp_ssh_exec", mcpServerName: "ssh", annotations: { readOnlyHint: false } },
        ],
        pi: {
          isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every((t) => t === "read"),
          discoverAgents: async () => ({ agents: [] }),
          createSubagentSettings: (_b: unknown, ov: Record<string, unknown>) => ov,
          createAgentSession: async (opts: any) => {
            const custom = (opts.customTools ?? []).map((t: any) => t.name);
            const all = ["read", "bash", "eval", "edit", "mcp_ssh_inspect", "mcp_ssh_exec", ...custom];
            let active: string[] = [];
            let guardFn: ((ev: any) => any) | undefined;
            opts.preloadedPreparedExtensions?.[0]?.factory?.({ on: (ev: string, fn: any) => { if (ev === "tool_call") guardFn = fn; } });
            return {
              session: {
                getAllToolNames: () => all,
                getEnabledToolNames: () => all,
                getActiveToolNames: () => active,
                setActiveToolsByName: async (next: string[]) => { active = next; },
                prompt: async () => {
                  expect(active).toContain("mcp_ssh_inspect");
                  expect(active).toContain("bash");
                  expect(active).toContain("eval");
                  expect(active).not.toContain("mcp_ssh_exec");
                  expect(active).not.toContain("edit");
                  expect(guardFn?.({ toolName: "read", input: { path: "ssh://prod/var/log/syslog" } })).toBeUndefined();
                  expect(guardFn?.({ toolName: "read", input: { path: "ssh://prod/etc/shadow" } })?.block).toBe(true);
                  expect(guardFn?.({ toolName: "mcp_ssh_exec", input: {} })?.block).toBe(true);
                },
                dispose: async () => undefined,
                messages: [
                  { role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "Remote state confirmed." } } },
                  { role: "assistant", content: "Yielded." },
                ],
              },
            };
          },
        },
      };

      const revNormal = await runBlindReview({
        pi, hostCtx: { model: { provider: "t", id: "m" } }, settings: DEFAULT_SETTINGS,
        isProjectTrusted: true, workDir: dir, repoRoot: dir, verifyRuns: [],
        step: {
          id: "remote-q", title: "Remote check", goal: "Check service", mode: "action", retryable: true,
          grant: { fs: "read", external: "mutating", uris: { ssh: { read: ["ssh://prod/var/log"], write: ["ssh://prod/srv/app"] } }, tools: { mcpServers: ["ssh"] } },
          dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
        },
      });
      expect(revNormal.result.passed).toBe(true);

      const [oneShotStep] = buildDagSteps([{
        id: "pay", title: "Pay", goal: "Charge", mode: "action", grant: { oneShotIrreversible: true },
      }]);
      expect(oneShotStep?.retryable).toBe(false);
      expect(isOneShotIrreversible(oneShotStep!)).toBe(true);
      let oneShotActive: string[] = [];
      const revOneShot = await runBlindReview({
        pi: {
          ...pi,
          pi: {
            ...pi.pi,
            createAgentSession: async (opts: any) => {
              const all = ["read", "bash", "eval", "edit", "mcp_ssh_inspect", "mcp_ssh_exec", ...(opts.customTools ?? []).map((t: any) => t.name)];
              return {
                session: {
                  getAllToolNames: () => all,
                  getEnabledToolNames: () => all,
                  getActiveToolNames: () => oneShotActive,
                  setActiveToolsByName: async (next: string[]) => { oneShotActive = next; },
                  prompt: async () => undefined,
                  dispose: async () => undefined,
                  messages: [
                    { role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "OK" } } },
                    { role: "assistant", content: "OK" },
                  ],
                },
              };
            },
          },
        },
        hostCtx: { model: { provider: "t", id: "m" } }, settings: DEFAULT_SETTINGS,
        isProjectTrusted: true, workDir: dir, repoRoot: dir, verifyRuns: [],
        step: oneShotStep!,
      });
      expect(revOneShot.result.passed).toBe(true);
      expect(oneShotActive).not.toContain("bash");
      expect(oneShotActive).not.toContain("eval");

      const [queryStep] = buildDagSteps([{ id: "q", title: "Query", goal: "Search", mode: "action", retryable: true }]);
      queryStep!.lastExternalFailed = true;
      queryStep!.actionLedger = { inFlight: [], failedCalls: ["mcp_ssh_inspect:1"], succeededCalls: 0, seq: 1 };
      expect(isOneShotIrreversible(queryStep!)).toBe(false);
      expect(externalIssue(queryStep!)).toBeUndefined();
      expect(requiresReconciliation(queryStep!)).toBe(false);

      const sched = new DagScheduler();
      sched.startRun({
        cwd: dir, goal: "Query retryable",
        steps: [{ id: "q", title: "Q", goal: "Q", mode: "action", retryable: true, review: false }],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted: true,
          executeTurn: async ({ step, onExternalSideEffect }) => {
            onExternalSideEffect?.({ toolName: "bash", callId: String(step.attempt), phase: "start" });
            onExternalSideEffect?.({ toolName: "bash", callId: String(step.attempt), phase: "result", isError: step.attempt === 1, receipt: step.attempt === 1 ? "exit 1" : "exit 0" });
            return { outcome: "done", assistantText: "Handled exit 1 cleanly.", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await sched.waitForIdle();
      expect(sched.getRun()!.status).toBe("completed");
      expect(sched.getRun()!.steps[0]!.hadExternalSideEffect).toBeUndefined();
      expect(existsSync(dir)).toBe(true);

      let dummyErr = false;
      const res = await executeStepTurn({
        pi: {
          pi: {
            discoverAgents: async () => ({ agents: [] }),
            createAgentSession: async () => { dummyErr = true; throw new Error("boom"); },
          },
        },
        hostCtx: {}, settings: DEFAULT_SETTINGS, isProjectTrusted: true,
        step: { ...oneShotStep!, agent: "missing-agent" }, workDir: dir, repoRoot: dir, upstreamSummaries: [],
      });
      expect(dummyErr).toBe(false);
      expect(res.outcome).toBe("error");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("externalPaths.read denies outside-workspace reads by default (even with line selectors) while allowing repo, local artifacts, and authorized prefixes", () => {
    const repo = makeGitRepo("omp-rails-extread-repo-");
    const extAllowed = makeTempDir("omp-rails-extread-allow-");
    const extDenied = makeTempDir("omp-rails-extread-deny-");
    const localArt = makeTempDir("omp-rails-extread-local-");
    try {
      const secretFile = path.join(extDenied, "secret.txt");
      const assetFile = path.join(extAllowed, "clip.png");
      const deniedInsideAllowed = path.join(extAllowed, ".env.local");
      const specFile = path.join(repo, "SPEC.md");
      const localContract = path.join(localArt, "rails", "r1", "contract.md");
      mkdirSync(path.dirname(localContract), { recursive: true });
      writeFileSync(secretFile, "top-secret\n");
      writeFileSync(assetFile, "png-bytes");
      writeFileSync(deniedInsideAllowed, "TOKEN=1\n");
      writeFileSync(specFile, "# Spec\n");
      writeFileSync(localContract, "# Contract\n");

      const baseGrant = resolveEffectiveStepGrant({
        cwd: repo, isProjectTrusted: true,
        step: { mode: "read" },
      });
      const pi = {
        getAllTools: () => [{ name: "read", approval: "read" }],
        pi: { isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every((t) => t === "read") },
      };

      const outsideBlocked = evaluateToolPolicy({
        actor: "worker", pi, cwd: repo, repoRoot: repo, trusted: true, mode: "rails", directActive: true, stepMode: "read",
        grant: baseGrant, allowedReadRoots: [repo, localArt],
        ev: { toolName: "read", input: { path: `${secretFile}:1-5` } },
      });
      expect(outsideBlocked.action).toBe("block");
      if (outsideBlocked.action === "block") expect(outsideBlocked.reason).toContain("externalPaths.read");

      const repoSpecOk = evaluateToolPolicy({
        actor: "worker", pi, cwd: repo, repoRoot: repo, trusted: true, mode: "rails", directActive: true, stepMode: "read",
        grant: baseGrant, allowedReadRoots: [repo, localArt],
        ev: { toolName: "read", input: { path: `${specFile}:1-5` } },
      });
      expect(repoSpecOk.action).toBe("allow");

      const localArtOk = evaluateToolPolicy({
        actor: "worker", pi, cwd: repo, repoRoot: repo, trusted: true, mode: "rails", directActive: true, stepMode: "read",
        grant: baseGrant, allowedReadRoots: [repo, localArt],
        ev: { toolName: "read", input: { path: localContract } },
      });
      expect(localArtOk.action).toBe("allow");

      const grantWithExt = {
        ...baseGrant,
        externalPaths: { read: [extAllowed], write: [] },
        deniedPaths: [".env*"],
      };
      const extOk = evaluateToolPolicy({
        actor: "worker", pi, cwd: repo, repoRoot: repo, trusted: true, mode: "rails", directActive: true, stepMode: "read",
        grant: grantWithExt, allowedReadRoots: [repo, localArt],
        ev: { toolName: "read", input: { path: assetFile } },
      });
      expect(extOk.action).toBe("allow");

      const deniedHit = evaluateToolPolicy({
        actor: "worker", pi, cwd: repo, repoRoot: repo, trusted: true, mode: "rails", directActive: true, stepMode: "read",
        grant: grantWithExt, allowedReadRoots: [repo, localArt],
        ev: { toolName: "read", input: { path: deniedInsideAllowed } },
      });
      expect(deniedHit.action).toBe("block");
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(extAllowed, { recursive: true, force: true });
      rmSync(extDenied, { recursive: true, force: true });
      rmSync(localArt, { recursive: true, force: true });
    }
  });

  test("guardGrandchildTool intersects custom subagent frontmatter grant with parent scope", () => {
    const repo = makeGitRepo("omp-rails-grandchild-grant-");
    try {
      const parentGrant = modeToCapabilityGrant("write");
      parentGrant.writablePaths = ["src/**"];
      parentGrant.externalPaths = { read: [], write: [] };
      const handlers = new Map<string, (...args: any[]) => any>();
      const pi = {
        taskDepth: 1,
        on: (ev: string, fn: (...args: any[]) => any) => handlers.set(ev, fn),
        getAllTools: () => [{ name: "edit", approval: "write" }, { name: "read", approval: "read" }],
        pi: { isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every((t) => t === "read") },
      };
      railsExtension(pi);
      const toolCall = handlers.get("tool_call")!;
      registerActiveChildScope("rails-v2-w", {
        stepMode: "write", workDir: repo, readOnlyRepair: false, grant: parentGrant,
        agentGrants: new Map([
          ["narrow-helper", { fs: "write", writablePaths: ["src/auth/**"] }],
          ["ro-helper", { fs: "read", writablePaths: [] }],
        ]),
        allowedReadRoots: [repo],
      });
      try {
        const ctxNarrow = { cwd: repo, isProjectTrusted: true, agent: { kind: "sub", id: "rails-v2-w.1", parentId: "rails-v2-w", name: "narrow-helper" } };
        expect(toolCall({ toolName: "edit", input: { path: "src/auth/login.ts" } }, ctxNarrow)).toBeUndefined();
        const blocked = toolCall({ toolName: "edit", input: { path: "src/other.ts" } }, ctxNarrow);
        expect(blocked?.block).toBe(true);
        expect(blocked?.reason).toContain("writablePaths");

        const ctxRo = { cwd: repo, isProjectTrusted: true, agent: { kind: "sub", id: "rails-v2-w.2", parentId: "rails-v2-w", name: "ro-helper" } };
        const roBlocked = toolCall({ toolName: "edit", input: { path: "src/auth/login.ts" } }, ctxRo);
        expect(roBlocked?.block).toBe(true);
      } finally {
        clearActiveChildScope("rails-v2-w");
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("monotonic writablePaths glob intersection prevents escalation and enforces conjunctive layers", () => {
    const base = modeToCapabilityGrant("write");
    const docsMd = { ...base, writablePaths: ["docs/*.md"] };
    expect(intersectCapabilityGrants(docsMd, { writablePaths: ["docs/secret.json"] }).writablePaths).toEqual([]);
    expect(intersectCapabilityGrants(docsMd, { writablePaths: ["docs/sub/**"] }).writablePaths).toEqual([]);

    const allTs = { ...base, writablePaths: ["**/*.ts"] };
    expect(intersectCapabilityGrants(allTs, { writablePaths: ["src/**/*.ts"] }).writablePaths).toEqual(["src/**/*.ts"]);

    const layered = intersectCapabilityGrants(allTs, { writablePaths: ["src/**"] });
    expect(layered.writablePathLayers).toEqual([["**/*.ts"], ["src/**"]]);
    expect(
      findWritablePathViolations(
        ["src/auth/login.ts", "src/README.md", "docs/x.ts"],
        layered.writablePaths, undefined, layered.writablePathLayers,
      ),
    ).toEqual(["docs/x.ts", "src/README.md"]);
  });

  test("physical diff check enforces plugin-overrides ceiling and agent frontmatter writablePaths", async () => {
    const repo = makeGitRepo("omp-rails-fullchain-wp-");
    const prevCache = process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
    process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = path.join(repo, ".test-cache");
    try {
      mkdirSync(path.join(repo, ".omp", "agents"), { recursive: true });
      writeFileSync(path.join(repo, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { ceiling: { writablePaths: ["src/**"] } } },
      }));
      writeFileSync(path.join(repo, ".omp", "agents", "scoped-writer.md"), [
        "---", "name: scoped-writer", "description: Narrow writer",
        "grant:", "  fs: write", "  writablePaths:", "    - src/auth/**", "---", "Edit auth only.",
      ].join("\n"));
      execFileSync("git", ["add", "-A"], { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" } });
      execFileSync("git", ["commit", "-m", "add overrides"], { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@l", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@l" } });

      let attempt = 0;
      const seenFeedback: string[] = [];
      const scheduler = new DagScheduler();
      scheduler.startRun({
        cwd: repo,
        goal: "Update auth login",
        steps: [{ id: "w", title: "Scoped write", goal: "Edit login.ts", mode: "write", agent: "scoped-writer", review: false }],
        runtime: {
          settings: { ...DEFAULT_SETTINGS, rigor: "fast" },
          isProjectTrusted: true,
          executeTurn: async ({ workDir, repairFeedback }) => {
            attempt += 1;
            if (repairFeedback) seenFeedback.push(repairFeedback);
            if (attempt === 1) {
              writeFileSync(path.join(workDir, "docs", "note.md"), "escaped ceiling\n");
            } else if (attempt === 2) {
              writeFileSync(path.join(workDir, "docs", "note.md"), "v1\n");
              writeFileSync(path.join(workDir, "src", "other.ts"), "escaped agent\n");
            } else {
              rmSync(path.join(workDir, "src", "other.ts"), { force: true });
              writeFileSync(path.join(workDir, "src", "auth", "login.ts"), "export const ok = 2;\n");
            }
            return { outcome: "done", assistantText: "done", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } };
          },
        },
      });
      await scheduler.waitForIdle();
      expect(attempt).toBe(3);
      expect(seenFeedback[0]).toContain("超出授权可写范围");
      expect(seenFeedback[0]).toContain("docs/note.md");
      expect(seenFeedback[1]).toContain("超出授权可写范围");
      expect(seenFeedback[1]).toContain("src/other.ts");
      expect(scheduler.getRun()!.status).toBe("ready_to_apply");
      expect(scheduler.previewApply(true).preview?.changedFiles).toEqual(["src/auth/login.ts"]);
      await scheduler.discardRun();
    } finally {
      if (prevCache === undefined) delete process.env.OMP_RAILS_WORKSPACE_CACHE_DIR;
      else process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = prevCache;
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("audit flags flow node with mode write exceeding read-only flow grant ceiling", () => {
    const dir = makeTempDir("omp-rails-flow-audit-");
    try {
      mkdirSync(path.join(dir, ".omp", "flows"), { recursive: true });
      writeFileSync(path.join(dir, "AGENTS.md"), "# Map\n");
      writeFileSync(path.join(dir, ".omp", "flows", "bad.md"), [
        "---", "name: bad", "description: Read ceiling with write node",
        "grant:", "  fs: read", "nodes:",
        "  - id: w", "    title: W", "    goal: W", "    mode: write", "---", "Body.",
      ].join("\n"));
      const report = auditProjectKnowledge(dir);
      expect(report.findings.some((f) => f.code === "flow_grant_exceeds_ceiling")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stepNeedsIsolation ignores delegate-only read nodes and runBlindReview threads workflowz agent canProbe", async () => {
    expect(stepNeedsIsolation({ mode: "read", grant: { delegate: { maxDepth: 1 } } } as any)).toBe(false);
    expect(stepNeedsIsolation({ mode: "read", workflowz: [".omp/workflowz/x.js"] } as any)).toBe(true);

    const repo = makeGitRepo("omp-rails-rev-probe-");
    try {
      mkdirSync(path.join(repo, ".omp", "agents"), { recursive: true });
      mkdirSync(path.join(repo, ".omp", "workflowz"), { recursive: true });
      writeFileSync(path.join(repo, ".omp", "workflowz", "x.js"), "export default 1;\n");
      writeFileSync(path.join(repo, ".omp", "agents", "wf-analyst.md"), [
        "---", "name: wf-analyst", "description: Workflowz analyst",
        "workflowz:", "  - .omp/workflowz/x.js", "---", "Analyze.",
      ].join("\n"));

      const capturedPrompts: string[] = [];
      const capturedActiveTools: string[][] = [];
      const makeMockPi = () => ({
        getAllTools: () => [{ name: "read", approval: "read" }, { name: "bash", approval: "exec" }, { name: "yield", approval: "read" }],
        pi: {
          isReadOnlyAgent: ({ tools }: { tools: string[] }) => tools.every((t) => t === "read"),
          discoverAgents: async () => ({ agents: [] }),
          createAgentSession: async (opts: any) => {
            const sys = typeof opts.systemPrompt === "function" ? opts.systemPrompt("") : String(opts.systemPrompt ?? "");
            capturedPrompts.push(sys);
            const active: string[] = [];
            return {
              session: {
                messages: [{ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "ok" } } }, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] }],
                getActiveToolNames: () => ["read", "bash", "yield"],
                getAllToolNames: () => ["read", "bash", "yield"],
                setActiveToolsByName: async (names: string[]) => { active.push(...names); capturedActiveTools.push(names); },
                prompt: async () => undefined,
                waitForIdle: async () => undefined,
                dispose: async () => undefined,
              },
            };
          },
        },
      });

      const baseReq = {
        hostCtx: { model: { provider: "p", id: "m" }, skills: [] }, settings: DEFAULT_SETTINGS,
        workDir: repo, repoRoot: repo, isProjectTrusted: true, diffStat: "", diffPatch: "", verifyRuns: [],
      };
      await runBlindReview({
        ...baseReq, pi: makeMockPi(),
        step: { id: "wf", title: "WF", goal: "g", mode: "read", agent: "wf-analyst", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
      });
      await runBlindReview({
        ...baseReq, pi: makeMockPi(),
        step: { id: "plain", title: "Plain", goal: "g", mode: "read", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
      });

      expect(capturedActiveTools[0]).toContain("bash");
      expect(capturedPrompts[0]).toContain("local probes");
      expect(capturedActiveTools[1]).not.toContain("bash");
      expect(capturedPrompts[1]).not.toContain("local probes");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("dag_run grant schema omits fs/exec footguns, reviewer keeps fs:read floor, report_issue is ignored/non-blocking, and exec steps may read tmpdir", async () => {
    const repo = makeGitRepo("omp-rails-honymoon-reg-");
    const scratchFile = path.join(tmpdir(), `omp-rails-scratch-${process.pid}-${Date.now()}.txt`);
    writeFileSync(scratchFile, "scratch-ok\n");
    try {
      // 1. LLM-facing grant schema omits low-level fs/exec while preserving business scope caps & config parsing
      const tools = new Map<string, any>();
      railsExtension({
        pi: { isReadOnlyAgent: ({ tools: ts }: { tools: string[] }) => ts.every((t) => t === "read") },
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: () => undefined,
        on: () => undefined,
        getActiveTools: () => ["read", "bash"],
        setActiveTools: async () => undefined,
      });
      const dagRunProps = tools.get("dag_run")!.parameters.properties;
      const runGrantProps = dagRunProps.grant.properties;
      const stepGrantProps = dagRunProps.steps.items.properties.grant.properties;
      for (const schemaProps of [runGrantProps, stepGrantProps]) {
        expect(schemaProps.fs).toBeUndefined();
        expect(schemaProps.exec).toBeUndefined();
        expect(schemaProps.delegate).toBeUndefined();
        expect(schemaProps.tools).toBeUndefined();
        expect(schemaProps.writablePaths).toBeDefined();
        expect(schemaProps.immutablePaths).toBeDefined();
        expect(schemaProps.externalPaths).toBeDefined();
        expect(schemaProps.uris).toBeDefined();
        expect(schemaProps.external).toBeDefined();
      }
      expect(parseCapabilityGrantOverride({ fs: "none", exec: "none", external: "read_only" }, repo)).toEqual({
        fs: "none", exec: "none", external: "read_only",
      });

      // 2. Reviewer keeps fs: "read" and local:// read_shared even when step grant had fs: "none", exec: "none", uris.local: "none"
      const blindStepGrant = {
        ...modeToCapabilityGrant("action"),
        fs: "none" as const, exec: "none" as const, uris: { local: "none" as const }, deniedPaths: [".env*"],
      };
      const revGrant = resolveReviewerGrant(blindStepGrant, false);
      expect(revGrant.fs).toBe("read");
      expect(revGrant.uris?.local).toBe("read_shared");
      expect(revGrant.exec).toBe("none");
      expect(revGrant.deniedPaths).toEqual([".env*"]);

      let capturedReviewTools: string[] = [];
      await runBlindReview({
        hostCtx: { model: { provider: "p", id: "m" }, skills: [] }, settings: DEFAULT_SETTINGS,
        workDir: repo, repoRoot: repo, isProjectTrusted: true, diffStat: "", diffPatch: "", verifyRuns: [],
        step: {
          id: "blind-fs-none", title: "Blind", goal: "g", mode: "action",
          grant: { fs: "none", exec: "none", external: "read_only" },
          dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0,
        },
        pi: {
          getAllTools: () => [{ name: "read", approval: "read" }, { name: "grep", approval: "read" }, { name: "bash", approval: "exec" }, { name: "yield", approval: "read" }],
          pi: {
            isReadOnlyAgent: ({ tools: ts }: { tools: string[] }) => ts.every((t) => t === "read" || t === "grep"),
            discoverAgents: async () => ({ agents: [] }),
            createAgentSession: async () => ({
              session: {
                messages: [{ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: "ok" } } }, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] }],
                getActiveToolNames: () => ["read", "grep", "bash", "yield"],
                getAllToolNames: () => ["read", "grep", "bash", "yield"],
                setActiveToolsByName: async (names: string[]) => { capturedReviewTools = names; },
                prompt: async () => undefined,
                waitForIdle: async () => undefined,
                dispose: async () => undefined,
              },
            }),
          },
        },
      });
      expect(capturedReviewTools).toContain("read");
      expect(capturedReviewTools).toContain("grep");

      // 3. report_issue is excluded from grant tool lists, never tracked as side effect, and allowed if force-mounted by autoqa
      const qaPi = {
        getAllTools: () => [{ name: "read", approval: "read" }, { name: "report_issue", sourceInfo: { source: "builtin" } }],
        pi: { isReadOnlyAgent: ({ tools: ts }: { tools: string[] }) => ts.every((t) => t === "read") },
      };
      const actionGrant = modeToCapabilityGrant("action");
      expect(isToolAllowedByGrant(qaPi, actionGrant, "report_issue")).toBe(false);
      expect(shouldObserveToolSideEffect(qaPi, "action", "report_issue", actionGrant)).toBe(false);
      expect(evaluateToolPolicy({
        actor: "worker", pi: qaPi, ev: { toolName: "report_issue", input: { report: "mismatch" } },
        cwd: repo, repoRoot: repo, trusted: true, mode: "rails", directActive: true, stepMode: "read", grant: revGrant,
      }).action).toBe("allow");

      // 4. exec-enabled action step can read tmpdir scratch files; pure read (exec: none) stays blocked
      const testScratchRead = async (mode: "action" | "read", grant: any) => {
        let decision: any;
        await executeStepTurn({
          pi: {
            getAllTools: () => [{ name: "read", approval: "read" }, { name: "bash", sourceInfo: { source: "builtin" } }],
            pi: {
              isReadOnlyAgent: ({ tools: ts }: { tools: string[] }) => ts.every((t) => t === "read"),
              discoverAgents: async () => ({ agents: [] }),
              createAgentSession: async (opts: any) => {
                let toolCallHook: any;
                const ext = opts.preloadedPreparedExtensions?.[0]?.factory;
                ext?.({ on: (ev: string, fn: any) => { if (ev === "tool_call") toolCallHook = fn; } });
                decision = toolCallHook?.({ toolName: "read", input: { path: scratchFile } });
                return {
                  session: {
                    messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] }],
                    getActiveToolNames: () => ["read", "bash"],
                    getAllToolNames: () => ["read", "bash"],
                    setActiveToolsByName: async () => undefined,
                    prompt: async () => undefined,
                    dispose: async () => undefined,
                  },
                };
              },
            },
          },
          hostCtx: { model: { provider: "p", id: "m" }, skills: [] }, settings: DEFAULT_SETTINGS,
          isProjectTrusted: true, workDir: repo, repoRoot: repo, upstreamSummaries: [],
          step: { id: `tmp-${mode}`, title: "Tmp", goal: "g", mode, grant, dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        });
        return decision;
      };
      expect(await testScratchRead("action", { exec: "full", external: "read_only" })).toBeUndefined();
      expect((await testScratchRead("read", { exec: "none", external: "none" }))?.block).toBe(true);
    } finally {
      rmSync(scratchFile, { force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

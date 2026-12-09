import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotWorkspace } from "../../src/core/fs.ts";
import { buildWorkspaceOrientation } from "../../src/core/orientation.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { RoleSpec } from "../../src/core/types.ts";
import { captureDiffExcerpt } from "../../src/flow/blind-critique.ts";
import { executeRoleStep, type RoleStepContext } from "../../src/flow/stage-runner.ts";
import { buildHandoffErrorHint, buildMissingHandoffNudge } from "../../src/omp/flow-payload.ts";
import {
  buildFlowControlParameters, buildFlowStartParameters, buildFlowStatusParameters, buildFlowSteerParameters,
} from "../../src/omp/flow-schema.ts";
import { buildStageHandoffSchema, schemaKit } from "../../src/omp/tools.ts";
import { renderConditioningBlock } from "../../src/roles/conditioning.ts";

const cleanupDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

function makeRole(overrides?: Partial<RoleSpec>): RoleSpec {
  return {
    id: "worker",
    name: "Universal Worker",
    description: "Executes tasks across domains",
    source: "builtin",
    filePath: "roles/worker.yaml",
    contentSha256: "test-sha",
    stance: "Execute faithfully.",
    method: ["Inspect workspace", "Deliver verified result"],
    permissions: { tools: ["read", "write", "edit", "grep", "bash"], writable: ["**"] },
    exit: { requireToolEvidence: false, criteria: [] },
    ...overrides,
  };
}

describe("Execution Boost Batch 1: schema descriptions, universal orientation, blind-critique new files, and handoff hints", () => {
  test("schemaKit propagates field descriptions on both plain JSON Schema and TypeBox nullable unions", () => {
    // 1. Plain JSON Schema fallback
    const plainKit = schemaKit({});
    const startPlain = buildFlowStartParameters(plainKit) as { properties: Record<string, { description?: string }> };
    expect(startPlain.properties.goal?.description).toContain("Clear, verifiable task goal");
    expect(startPlain.properties.roles?.description).toContain("linear specialist chain");
    expect(startPlain.properties.wait?.description).toContain("asynchronously");

    const statusPlain = buildFlowStatusParameters(plainKit) as { properties: Record<string, { description?: string }> };
    expect(statusPlain.properties.flowId?.description).toContain("Target flowId");

    const steerPlain = buildFlowSteerParameters(plainKit) as { properties: Record<string, { description?: string }> };
    expect(steerPlain.properties.steerMode?.description).toContain("supplement");

    const ctrlPlain = buildFlowControlParameters(plainKit) as { properties: Record<string, { description?: string }> };
    expect(ctrlPlain.properties.action?.description).toContain("pause");
    expect(ctrlPlain.properties.questionKey?.description).toContain("questionKey");

    const handoffPlain = buildStageHandoffSchema(plainKit) as { properties: Record<string, { description?: string }> };
    expect(handoffPlain.properties.verdict?.description).toContain("feedbackForUpstream");
    expect(handoffPlain.properties.delegateNow?.description).toContain("consult/delegate");

    // 2. TypeBox-style mock: optional fields wrapped in Optional(Union([v, Null()])) retain outer description!
    const fakeType = {
      String: (opts?: Record<string, unknown>) => ({ type: "string", ...opts }),
      Number: (opts?: Record<string, unknown>) => ({ type: "number", ...opts }),
      Boolean: (opts?: Record<string, unknown>) => ({ type: "boolean", ...opts }),
      Array: (items: unknown, opts?: Record<string, unknown>) => ({ type: "array", items, ...opts }),
      Literal: (constVal: string) => ({ const: constVal }),
      Null: () => ({ type: "null" }),
      Union: (anyOf: unknown[], opts?: Record<string, unknown>) => ({ anyOf, ...opts }),
      Record: (_k: unknown, v: unknown, opts?: Record<string, unknown>) => ({ type: "object", additionalProperties: v, ...opts }),
      Optional: (inner: any) => ({ ...inner, optional: true }),
      Object: (properties: Record<string, unknown>, opts?: Record<string, unknown>) => ({ type: "object", properties, ...opts }),
    };
    const tbKit = schemaKit({ typebox: { Type: fakeType } });
    const startTb = buildFlowStartParameters(tbKit) as { properties: Record<string, { description?: string; optional?: boolean }> };
    expect(startTb.properties.goal?.optional).toBe(true);
    expect(startTb.properties.goal?.description).toContain("Clear, verifiable task goal");
    expect(startTb.properties.roles?.description).toContain("linear specialist chain");
    const handoffTb = buildStageHandoffSchema(tbKit) as { properties: Record<string, { description?: string; optional?: boolean }> };
    expect(handoffTb.properties.verdict?.optional).toBeUndefined();
    expect(handoffTb.properties.verdict?.description).toContain("ready");
    expect(handoffTb.properties.feedbackForUpstream?.description).toContain("REQUIRED");
  });

  test("buildWorkspaceOrientation works cleanly across software repos, Python/data/media non-Git folders, and empty dirs", () => {
    // Empty dir
    const emptyDir = makeTmp("eb1-empty-");
    expect(buildWorkspaceOrientation(emptyDir, snapshotWorkspace(emptyDir))).toContain("empty directory (0 files)");

    // Broad non-Git daily folder (Python + data + docs + images + Makefile)
    const dataDir = makeTmp("eb1-data-");
    mkdirSync(path.join(dataDir, "data"), { recursive: true });
    mkdirSync(path.join(dataDir, "charts"), { recursive: true });
    writeFileSync(path.join(dataDir, "pyproject.toml"), "[tool.pytest.ini_options]\n[tool.ruff]\n", "utf8");
    writeFileSync(path.join(dataDir, "Makefile"), "build:\n\techo ok\ntest:\n\tpytest\n", "utf8");
    writeFileSync(path.join(dataDir, "README.md"), "# Analysis\n", "utf8");
    writeFileSync(path.join(dataDir, "data", "sales.csv"), "a,b\n1,2\n", "utf8");
    writeFileSync(path.join(dataDir, "charts", "plot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const dataOrientation = buildWorkspaceOrientation(dataDir, snapshotWorkspace(dataDir));
    expect(dataOrientation).toContain("Workspace orientation (5 files):");
    expect(dataOrientation).toContain("charts/ (1)");
    expect(dataOrientation).toContain("data/ (1)");
    expect(dataOrientation).toContain("Key entry files: README.md, pyproject.toml, Makefile");
    expect(dataOrientation).toContain("pyproject tools: [pytest, ruff]");
    expect(dataOrientation).toContain("Makefile targets: [build, test]");
    expect(dataOrientation).not.toContain("Git:");
    expect(dataOrientation.length).toBeLessThanOrEqual(1_200);

    // Git software repo with package.json scripts + dirty file
    const gitDir = makeTmp("eb1-git-");
    execFileSync("git", ["init", "-q"], { cwd: gitDir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: gitDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: gitDir });
    mkdirSync(path.join(gitDir, "src"), { recursive: true });
    writeFileSync(path.join(gitDir, "package.json"), JSON.stringify({ scripts: { test: "bun test", typecheck: "tsc --noEmit" } }), "utf8");
    writeFileSync(path.join(gitDir, "src", "index.ts"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: gitDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: gitDir });
    writeFileSync(path.join(gitDir, "src", "dirty.ts"), "export const y = 2;\n", "utf8");

    const gitOrientation = buildWorkspaceOrientation(gitDir, snapshotWorkspace(gitDir));
    expect(gitOrientation).toContain("package.json scripts: [test, typecheck]");
    expect(gitOrientation).toContain("Git:");
    expect(gitOrientation).toContain("src/dirty.ts");
    expect(gitOrientation.length).toBeLessThanOrEqual(1_200);
  });

  test("executeRoleStep injects cold-start workspace orientation once and omits it on warm reuse turns", async () => {
    const cwd = makeTmp("eb1-stage-orient-");
    writeFileSync(path.join(cwd, "notes.md"), "# hello\n", "utf8");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    try {
      const mandate = store.upsertMandate({ goal: "Inspect notes.md" });
      const seenPrompts: string[] = [];
      const runner = {
        async runRoleTurn(ctx: RoleStepContext) {
          seenPrompts.push(ctx.taskPrompt);
          return { envelope: null, observedCalls: [], assistantText: "", usage: null };
        },
      };

      await executeRoleStep({
        cwd, store, role: makeRole(), mandate, upstreamHandoff: null, toTarget: "user", runner, reuseSession: false,
      });
      await executeRoleStep({
        cwd, store, role: makeRole(), mandate, upstreamHandoff: null, toTarget: "user", runner, reuseSession: true,
      });

      expect(seenPrompts[0]).toContain("Workspace orientation (1 files):");
      expect(seenPrompts[0]).toContain("notes.md");
      expect(seenPrompts[1]).not.toContain("Workspace orientation");
    } finally {
      store.close();
    }
  });

  test("captureDiffExcerpt previews newly created untracked files in Git repos and changed files in non-Git workspaces", () => {
    // 1. Git repo with BOTH a modified tracked file and a brand-new untracked file + binary file
    const gitDir = makeTmp("eb1-diff-git-");
    execFileSync("git", ["init", "-q"], { cwd: gitDir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: gitDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: gitDir });
    writeFileSync(path.join(gitDir, "existing.ts"), "export const a = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: gitDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: gitDir });

    writeFileSync(path.join(gitDir, "existing.ts"), "export const a = 2;\n", "utf8");
    writeFileSync(path.join(gitDir, "brand-new.ts"), "export function greet() { return 'hi'; }\n", "utf8");
    writeFileSync(path.join(gitDir, "icon.bin"), Buffer.from([0, 1, 2, 3, 4]));

    const excerpt = captureDiffExcerpt(gitDir, ["existing.ts", "brand-new.ts", "icon.bin"]);
    expect(excerpt).toContain("diff --git a/existing.ts b/existing.ts");
    expect(excerpt).toContain("export const a = 2;");
    expect(excerpt).toContain("=== New/Untracked File: brand-new.ts");
    expect(excerpt).toContain("export function greet()");
    expect(excerpt).toContain("=== New/Untracked File: icon.bin (binary, 5B) ===");

    // 2. Non-Git folder (e.g. docs/notes or script folder)
    const plainDir = makeTmp("eb1-diff-plain-");
    writeFileSync(path.join(plainDir, "report.md"), "# Quarterly Summary\nRevenue grew 12%.\n", "utf8");
    const plainExcerpt = captureDiffExcerpt(plainDir, ["report.md"]);
    expect(plainExcerpt).toContain("=== New/Untracked File: report.md");
    expect(plainExcerpt).toContain("Revenue grew 12%.");
  });

  test("buildHandoffErrorHint, buildMissingHandoffNudge, and offline conditioning SNR helpers give concise actionable guidance", () => {
    expect(buildHandoffErrorHint("A rejected handoff requires feedbackForUpstream.")).toContain("feedbackForUpstream");
    expect(buildHandoffErrorHint('Unverified verifiedFacts evidenceRef "bad:99"')).toContain("evidenceRef");
    expect(buildHandoffErrorHint('Role "qa" requires at least one successful non-companion tool execution')).toContain("Execute the required verification tool");
    expect(buildHandoffErrorHint('Missing required deliverable "out.md"')).toContain("verificationScope.unchecked");
    expect(buildHandoffErrorHint('Contradictory ready handoff: evidence reports incomplete')).toContain("verificationScope.checks");
    expect(buildHandoffErrorHint('running on a text-only model (visionCapable=false)')).toContain('toTarget="vision"');
    expect(buildHandoffErrorHint("Unrelated custom failure")).toBeUndefined();

    const cleanNudge = buildMissingHandoffNudge([{ toolName: "read", isError: false }]);
    expect(cleanNudge).toContain('verdict="ready"');
    const errorNudge = buildMissingHandoffNudge([{ toolName: "bash", isError: true, executionOutcome: "error" }]);
    expect(errorNudge).toContain('recent tool "bash" returned an error');
    expect(errorNudge).toContain('verdict="blocked"');

    // Offline local role omits web-specific Research rule boilerplate while web-capable role retains it
    const offlineCond = renderConditioningBlock({ role: makeRole(), availableTools: ["grep", "glob", "edit"] });
    expect(offlineCond).toContain("ExternalLookup: unavailable");
    expect(offlineCond).not.toContain("Research rule:");

    const onlineCond = renderConditioningBlock({ role: makeRole(), availableTools: ["read", "web_search", "fetch"] });
    expect(onlineCond).toContain("Research rule:");
  });
});

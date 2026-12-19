import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import rails from "../../src/entry.ts";
import { buildDagSteps } from "../../src/core/dag-graph.ts";
import { inspectChangedGovernance } from "../../src/core/doc-governance.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { checkSensitiveApplyBarrier, confirmCandidateApply, recordSensitivePreview } from "../../src/host/approval.ts";
import { shouldTriggerBlindReview } from "../../src/runner/blind-review.ts";
import { DagScheduler } from "../../src/runner/dag-scheduler.ts";
import { readUndoRecordRaw } from "../../src/runner/fs-diff.ts";
import { loadActiveRun } from "../../src/runner/run-store.ts";

let root: string, cwd: string;
const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0 };
const env = ["OMP_RAILS_WORKSPACE_CACHE_DIR", "OMP_RAILS_PLUGIN_LOCK_PATH", "OMP_RAILS_FALLBACK_LOG_PATH"];
let previous: (string | undefined)[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rails-approval-"));
  previous = env.map((key) => process.env[key]);
  for (const key of env) process.env[key] = join(root, key);
  cwd = join(root, "project");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "doc.txt"), "original");
});
afterEach(() => {
  env.forEach((key, i) => {
    if (previous[i] === undefined) delete process.env[key];
    else process.env[key] = previous[i];
  });
  rmSync(root, { recursive: true, force: true });
});

function policy(...docs: string[]) {
  mkdirSync(join(cwd, ".omp"), { recursive: true });
  const docSyncRules = [{ when: ["source.ts"], docs, requireApproval: true }];
  writeFileSync(join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { mode: "assist", docSyncRules } } }));
}

async function assist(file: string, trusted: boolean, launch = cwd) {
  const hooks = new Map<string, any>();
  const tools = new Map<string, any>();
  rails({ on: (name: string, fn: any) => hooks.set(name, fn), registerTool: (t: any) => tools.set(t.name, t), registerCommand() {} });
  const ctx = { cwd: launch, hasUI: true, isProjectTrusted: trusted, ui: { confirm: async () => true, setStatus() {}, notify() {} } };
  await tools.get("dag_control")!.execute("d", { action: "direct", reason: "test" }, undefined, undefined, ctx);
  return hooks.get("tool_call")({ toolName: "write", input: { path: file, content: "edit" } }, ctx);
}

test("assist, blind review and delivery agree on physical targets and reverse custom links, respecting project trust", async () => {
  policy("approved.md", "protected/*.md", "rules.md");
  const step = buildDagSteps([{ id: "w", title: "edit", goal: "edit", mode: "write", review: false }])[0]!;
  symlinkSync("doc.txt", join(cwd, "approved.md"));
  symlinkSync("rules.md", join(cwd, "indirect.md"));
  mkdirSync(join(cwd, "real"));
  symlinkSync("real", join(cwd, "protected"));
  for (const trusted of [true, false]) {
    for (const file of ["approved.md", "doc.txt", "indirect.md", "real/item.md", "real/other.txt", "AGENTS.md"]) {
      const blocked = file === "AGENTS.md" || (trusted && file !== "real/other.txt");
      const gov = inspectChangedGovernance({ cwd, changedFiles: [file], isProjectTrusted: trusted });
      expect({ file, blocked: gov.sensitiveFiles.includes(file) }).toEqual({ file, blocked });
      expect({ file, blocked: !!(await assist(file, trusted))?.block }).toEqual({ file, blocked });
      const reviewed = shouldTriggerBlindReview({
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, step, changedFiles: [file], workDir: cwd, isProjectTrusted: trusted,
      });
      expect({ file, reviewed }).toEqual({ file, reviewed: blocked });
    }
  }
});

for (const isProjectTrusted of [true, false]) {
  test("scoped quick reviews load requireApproval from the original project only when trusted=" + isProjectTrusted, async () => {
    policy("sub/custom.md");
    mkdirSync(join(cwd, "sub"));
    const scheduler = new DagScheduler();
    const reviews: string[] = [];
    scheduler.startRun({
      cwd, goal: "update custom", scopeDir: "sub",
      steps: [{ id: "w", title: "edit", goal: "edit custom", mode: "write", review: false }],
      runtime: {
        settings: { ...DEFAULT_SETTINGS, rigor: "fast" }, isProjectTrusted,
        async executeTurn({ workDir }) {
          writeFileSync(join(workDir, "custom.md"), "proposed");
          return { outcome: "done", assistantText: "done", usage };
        },
        async reviewStep({ step }) {
          reviews.push(step.id);
          return { result: { passed: true, verdict: "PASS", issues: [] }, usage };
        },
      },
    });
    await scheduler.waitForIdle();
    expect(scheduler.getRun()?.status).toBe("ready_to_apply");
    expect(reviews).toEqual(isProjectTrusted ? ["w"] : []);
    await scheduler.discardRun();
  });
}

test("entering a Git repo through a symlink keeps relative and absolute writes protected", async () => {
  const alias = join(root, "alias");
  execFileSync("git", ["init", "-q"], { cwd });
  symlinkSync("project", alias);
  policy("doc.txt");
  for (const file of ["AGENTS.md", "doc.txt", join(alias, "doc.txt"), join(cwd, "AGENTS.md")]) {
    expect((await assist(file, true, alias))?.block).toBe(true);
  }
  expect(await assist("other.txt", true, alias)).toBeUndefined();
});

test("scoped candidates use the live project's approval rules for new links", () => {
  policy("sub/policy.md");
  const inspectRoot = join(root, "candidate");
  mkdirSync(inspectRoot);
  symlinkSync("policy.md", join(inspectRoot, "new.md"));
  const gov = inspectChangedGovernance({ cwd, inspectRoot, scopeDir: "sub", changedFiles: ["sub/new.md"], isProjectTrusted: true });
  expect(gov.sensitiveFiles).toEqual(["sub/new.md"]);
});

async function stage(mode: "auto" | "confirm", beforePatch?: () => void) {
  const scheduler = new DagScheduler();
  scheduler.startRun({
    cwd, goal: "update document", applyMode: mode,
    steps: [{ id: "write", title: "update", goal: "update", mode: "write", review: true }],
    runtime: {
      settings: DEFAULT_SETTINGS, isProjectTrusted: true, canAutoApply: () => true,
      async executeTurn({ workDir }) {
        writeFileSync(join(workDir, "doc.txt"), "candidate");
        return { outcome: "done", assistantText: "done", usage };
      },
      reviewStep: async () => ({ result: { passed: true, verdict: "PASS", issues: [] }, usage }),
      onStateChange(run) { if (run.status === "applying") beforePatch?.(); },
    },
  });
  await scheduler.waitForIdle();
  return scheduler;
}

async function confirm(scheduler: DagScheduler, during?: () => void) {
  const { run, preview, governance, unrestorableFiles } = scheduler.previewApply(true);
  return confirmCandidateApply({
    ctx: { hasUI: true, ui: { confirm: async () => { during?.(); return true; } } },
    repoKey: cwd, scheduler, cur: run, isTrusted: true, changedFiles: preview!.changedFiles, ...governance, unrestorableFiles,
  });
}

function expectHeld() {
  const saved = loadActiveRun(cwd)!;
  expect(saved.status).toBe("ready_to_apply");
  expect(saved.candidateCommit).toBeTruthy();
  expect(readFileSync(join(cwd, "doc.txt"), "utf8")).toBe("original");
  expect(readUndoRecordRaw(cwd)).toBeNull();
}

for (const driver of ["cow", "git"]) for (const mode of ["confirm", "auto"] as const) {
  test(driver + " " + mode + " reloads project approval rules immediately before writing", async () => {
    if (driver === "git") {
      const git = (...args: string[]) => execFileSync("git", args, { cwd });
      git("init", "-q");
      git("add", "doc.txt");
      git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    }
    let injected = false;
    const scheduler = await stage(mode, () => {
      if (injected) return;
      injected = true;
      policy("doc.txt");
    });
    if (mode === "confirm") {
      const gate = await confirm(scheduler);
      if (!gate.ok) throw Error(gate.message);
      expect(scheduler.applyChanges(true, gate.approved).error).toContain("受保护文件");
    } else expect(scheduler.getRun()?.autoApplyHoldReason).toContain("受保护文件");
    expect(injected).toBe(true);
    expectHeld();
    const fresh = await confirm(scheduler);
    if (!fresh.ok) throw Error(fresh.message);
    expect(scheduler.applyChanges(true, fresh.approved).ok).toBe(true);
    expect(readFileSync(join(cwd, "doc.txt"), "utf8")).toBe("candidate");
  });
}

test("the same sensitive file with a new alias invalidates preview, dialog and locked approval", async () => {
  policy("doc.txt");
  const scheduler = await stage("confirm");
  const { run, preview, governance } = scheduler.previewApply(true);
  const turns = new Map();
  expect(checkSensitiveApplyBarrier(undefined, cwd, run, governance, preview!.changedFiles, turns)).toContain("preview");
  recordSensitivePreview(turns, { epoch: 1, turn: 1 }, cwd, run, governance, preview!.changedFiles);
  expect(checkSensitiveApplyBarrier({ epoch: 1, turn: 1 }, cwd, run, governance, preview!.changedFiles, turns)).toBeNull();
  const gate = await confirm(scheduler);
  if (!gate.ok) throw Error(gate.message);
  const recheck = await confirm(scheduler, () => symlinkSync("doc.txt", join(cwd, "AGENTS.md")));
  expect(recheck.ok).toBe(false);
  const updated = scheduler.previewApply(true);
  expect(updated.governance.sensitiveFiles).toEqual(governance.sensitiveFiles);
  expect(updated.governance.sensitiveLinks).toContain("AGENTS.md -> doc.txt");
  expect(checkSensitiveApplyBarrier({ epoch: 1, turn: 2 }, cwd, run, updated.governance, preview!.changedFiles, turns)).toContain("preview");
  expect(scheduler.applyChanges(true, gate.approved).error).toContain("符号链接");
  expectHeld();
});

test("removing a live alias invalidates approval even when the candidate still has it", async () => {
  symlinkSync("doc.txt", join(cwd, "AGENTS.md"));
  const scheduler = await stage("confirm");
  const gate = await confirm(scheduler);
  if (!gate.ok) throw Error(gate.message);
  rmSync(join(cwd, "AGENTS.md"));
  expect(scheduler.previewApply(true).governance.sensitiveFiles).toEqual(["doc.txt"]);
  expect(scheduler.applyChanges(true, gate.approved).error).toContain("符号链接");
  expectHeld();
});

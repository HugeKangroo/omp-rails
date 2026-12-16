import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildDagSteps,
  collectTerminalWriteSteps,
  collectUpstreamWriteSteps,
  extendDagSteps,
  findReadySteps,
  findSupersededSiblings,
  isLinearPlan,
  projectRunStatus,
} from "../../src/core/dag-graph.ts";
import { classifyDeliverableArtifacts, extractMarkdownToc, formatUpstreamDeliverable } from "../../src/core/deliverable.ts";
import { expandTemplateSteps } from "../../src/core/templates.ts";
import { buildStepUserPrompt } from "../../src/runner/step-prompt.ts";
import { buildBlindReviewGoal } from "../../src/runner/blind-review.ts";

describe("core/templates & dag-graph", () => {
  test("expands all 5 built-in templates into valid acyclic DAGs", () => {
    for (const template of ["investigate", "action", "implement", "refactor", "swarm_explore"] as const) {
      const inputs = expandTemplateSteps({ template, goal: "Fix reconnect timeout", rigor: "balanced" });
      const steps = buildDagSteps(inputs);
      expect(steps.length).toBeGreaterThanOrEqual(1);
    }
    const actSteps = expandTemplateSteps({ template: "action", goal: "Fill visa form", rigor: "strict", acceptance: ["English only"], verify: ["true"] });
    expect(actSteps.length).toBe(1);
    expect(actSteps[0]!.mode).toBe("action");
    expect(actSteps[0]!.review).toBe(true);
    expect(actSteps[0]!.acceptance).toEqual(["English only"]);
    expect(actSteps[0]!.verify).toEqual(["true"]);

    const swarmBalanced = expandTemplateSteps({ template: "swarm_explore", goal: "Compare destinations", rigor: "balanced" });
    expect(swarmBalanced.at(-1)!.id).toBe("synthesize");
    expect(swarmBalanced.at(-1)!.review).toBe(true);
    const swarmFast = expandTemplateSteps({ template: "swarm_explore", goal: "Compare destinations", rigor: "fast" });
    expect(swarmFast.at(-1)!.review).toBeUndefined();
    const swarm = buildDagSteps(expandTemplateSteps({
      template: "swarm_explore",
      goal: "Compare caching designs",
      rigor: "strict",
      acceptance: ["Same dataset benchmark", "  ", "Zero data loss on restart"],
      branches: ["In-memory LRU", "SQLite WAL", "Disk JSON"],
    }));
    expect(swarm.map((s) => s.id)).toEqual(["explore-1", "explore-2", "explore-3", "synthesize"]);
    expect(swarm[0]!.goal).toContain("Compare caching designs");
    expect(swarm[0]!.acceptance).toBeUndefined();
    expect(swarm[3]!.acceptance).toEqual(["Same dataset benchmark", "Zero data loss on restart"]);
    expect(swarm[3]!.acceptance).toEqual(["Same dataset benchmark", "Zero data loss on restart"]);

    // extendDagSteps must enforce MAX_FANOUT_PER_WAVE across different passed-ancestor depths:
    const chain = buildDagSteps([
      { id: "p1", title: "P1", goal: "P1", mode: "read" },
      { id: "p2", title: "P2", goal: "P2", mode: "read", dependsOn: ["p1"] },
    ]);
    chain[0]!.status = "passed";
    chain[1]!.status = "passed";
    expect(() => extendDagSteps(chain, [
      { id: "a1", title: "A1", goal: "A1", mode: "read", dependsOn: ["p1"] },
      { id: "a2", title: "A2", goal: "A2", mode: "read", dependsOn: ["p1"] },
      { id: "a3", title: "A3", goal: "A3", mode: "read", dependsOn: ["p1"] },
      { id: "b1", title: "B1", goal: "B1", mode: "read", dependsOn: ["p2"] },
      { id: "b2", title: "B2", goal: "B2", mode: "read", dependsOn: ["p2"] },
    ])).toThrow(/limit 4/i);
    expect(isLinearPlan(swarm)).toBe(false);
    expect(findReadySteps(swarm).map((s) => s.id)).toEqual(["explore-1", "explore-2", "explore-3"]);
  });

  test("rejects cycles, duplicate IDs, unknown dependencies, and oversized fanout", () => {
    expect(() => buildDagSteps([
      { id: "a", title: "A", goal: "A", mode: "read", dependsOn: ["b"] },
      { id: "b", title: "B", goal: "B", mode: "read", dependsOn: ["a"] },
    ])).toThrow(/cycle/i);

    expect(() => buildDagSteps([
      { id: "a", title: "A", goal: "A", mode: "read" },
      { id: "a", title: "Dup", goal: "Dup", mode: "read" },
    ])).toThrow(/Duplicate/i);

    expect(() => buildDagSteps([
      { id: "a", title: "A", goal: "A", mode: "read", dependsOn: ["missing"] },
    ])).toThrow(/unknown/i);

    expect(() => buildDagSteps([
      { id: "s1", title: "1", goal: "1", mode: "read" },
      { id: "s2", title: "2", goal: "2", mode: "read" },
      { id: "s3", title: "3", goal: "3", mode: "read" },
      { id: "s4", title: "4", goal: "4", mode: "read" },
      { id: "s5", title: "5", goal: "5", mode: "read" },
    ])).toThrow(/limit 4/i);
  });

  test("enforces append-only extend without overwriting existing steps", () => {
    const initial = buildDagSteps([{ id: "scout", title: "Scout", goal: "Find root cause", mode: "read" }]);
    initial[0]!.status = "passed";

    expect(() => extendDagSteps(initial, [{ id: "scout", title: "Overwrite", goal: "Nope", mode: "write" }]))
      .toThrow(/append-only/i);

    const extended = extendDagSteps(initial, [
      { id: "fix-a", title: "Fix A", goal: "Fix module A", mode: "write", dependsOn: ["scout"] },
      { id: "fix-b", title: "Fix B", goal: "Fix module B", mode: "write", dependsOn: ["scout"] },
      { id: "join", title: "Verify", goal: "Integrate", mode: "read", dependsOn: ["fix-a", "fix-b"] },
    ]);
    expect(extended.length).toBe(4);
    expect(findReadySteps(extended).map((s) => s.id)).toEqual(["fix-a", "fix-b"]);
  });

  test("supports join='first_pass' winner detection and superseded sibling lookup", () => {
    const steps = buildDagSteps([
      { id: "try-1", title: "Try 1", goal: "Approach 1", mode: "write" },
      { id: "try-2", title: "Try 2", goal: "Approach 2", mode: "write" },
      { id: "pick", title: "Pick", goal: "Finalize", mode: "read", dependsOn: ["try-1", "try-2"], join: "first_pass" },
    ]);
    steps[0]!.status = "passed";
    steps[0]!.commitSha = "aaa111";
    steps[1]!.status = "running";

    const ready = findReadySteps(steps);
    expect(ready.map((s) => s.id)).toEqual(["pick"]);
    expect(findSupersededSiblings(ready[0]!, steps).map((s) => s.id)).toEqual(["try-2"]);
    expect(collectUpstreamWriteSteps(ready[0]!, steps).map((s) => s.id)).toEqual(["try-1"]);
  });

  test("collects upstream writes through read steps and computes terminal writes & run status", () => {
    const steps = buildDagSteps([
      { id: "w1", title: "W1", goal: "Write 1", mode: "write" },
      { id: "r1", title: "R1", goal: "Read 1", mode: "read", dependsOn: ["w1"] },
      { id: "w2", title: "W2", goal: "Write 2", mode: "write", dependsOn: ["r1"] },
    ]);
    expect(isLinearPlan(steps)).toBe(true);
    steps[0]!.status = "passed";
    steps[0]!.commitSha = "sha-w1";
    steps[1]!.status = "passed";
    expect(collectUpstreamWriteSteps(steps[2]!, steps).map((s) => s.id)).toEqual(["w1"]);

    steps[2]!.status = "passed";
    steps[2]!.commitSha = "sha-w2";
    expect(collectTerminalWriteSteps(steps).map((s) => s.id)).toEqual(["w2"]);
    expect(projectRunStatus(steps)).toBe("ready_to_apply");

    steps[2]!.status = "waiting_decision";
    expect(projectRunStatus(steps)).toBe("waiting_decision");
  });

  test("honors rigor on template review flags, read-only completed status, post-wave extend & first_pass lock", () => {
    const balancedImpl = expandTemplateSteps({ template: "implement", goal: "Edit a file", rigor: "balanced" });
    const strictImpl = expandTemplateSteps({ template: "implement", goal: "Edit a file", rigor: "strict" });
    expect(balancedImpl[0]!.review).toBeUndefined();
    expect(strictImpl[0]!.review).toBe(true);
    const balancedRefactor = expandTemplateSteps({ template: "refactor", goal: "Refactor", rigor: "balanced" });
    expect(balancedRefactor[1]!.review).toBeUndefined();

    const readOnly = buildDagSteps([{ id: "r", title: "R", goal: "Inspect", mode: "read" }]);
    readOnly[0]!.status = "passed";
    expect(projectRunStatus(readOnly)).toBe("completed");
    expect(projectRunStatus(readOnly, true)).toBe("waiting_decision");

    const cancelled = buildDagSteps([{ id: "c", title: "C", goal: "Work", mode: "write" }]);
    cancelled[0]!.status = "cancelled";
    expect(projectRunStatus(cancelled)).toBe("cancelled");

    // Completed wave of 4 does not block extending with new steps:
    const wave1 = buildDagSteps([
      { id: "w1", title: "1", goal: "1", mode: "read" },
      { id: "w2", title: "2", goal: "2", mode: "read" },
      { id: "w3", title: "3", goal: "3", mode: "read" },
      { id: "w4", title: "4", goal: "4", mode: "read" },
    ]);
    for (const s of wave1) s.status = "passed";
    const extended = extendDagSteps(wave1, [
      { id: "w5", title: "5", goal: "5", mode: "read", dependsOn: ["w1"] },
    ]);
    expect(extended.length).toBe(5);

    // first_pass superseded sibling is excluded from terminal writes even if both passed:
    const raced = buildDagSteps([
      { id: "a", title: "A", goal: "A", mode: "write" },
      { id: "b", title: "B", goal: "B", mode: "write" },
      { id: "j", title: "J", goal: "J", mode: "read", dependsOn: ["a", "b"], join: "first_pass" },
    ]);
    raced[0]!.status = "passed";
    raced[0]!.commitSha = "sha-a";
    raced[1]!.status = "passed";
    raced[1]!.commitSha = "sha-b";
    raced[1]!.supersededByFirstPass = true;
    raced[2]!.status = "passed";
    raced[2]!.winnerStepId = "a";
    expect(collectTerminalWriteSteps(raced).map((s) => s.id)).toEqual(["a"]);

    // Multi-hop first_pass excludes losing branch's upstream write step (b1 -> b2):
    const multiHop = buildDagSteps([
      { id: "a1", title: "A1", goal: "A1", mode: "write" },
      { id: "a2", title: "A2", goal: "A2", mode: "read", dependsOn: ["a1"] },
      { id: "b1", title: "B1", goal: "B1", mode: "write" },
      { id: "b2", title: "B2", goal: "B2", mode: "read", dependsOn: ["b1"] },
      { id: "pick", title: "Pick", goal: "Pick", mode: "read", dependsOn: ["a2", "b2"], join: "first_pass" },
    ]);
    multiHop[0]!.status = "passed"; multiHop[0]!.commitSha = "sha-a1";
    multiHop[1]!.status = "passed";
    multiHop[2]!.status = "passed"; multiHop[2]!.commitSha = "sha-b1";
    multiHop[3]!.status = "running";
    expect(findSupersededSiblings(multiHop[4]!, multiHop).map((s) => s.id).sort()).toEqual(["b1", "b2"]);
    multiHop[3]!.status = "skipped";
    multiHop[4]!.status = "passed"; multiHop[4]!.winnerStepId = "a2";
    expect(collectTerminalWriteSteps(multiHop).map((s) => s.id)).toEqual(["a1"]);

    // S01: first_pass winner MUST NOT supersede a sibling still required by another active consumer:
    const shared = buildDagSteps([
      { id: "fast", title: "Fast", goal: "Fast read", mode: "read" },
      { id: "slow", title: "Slow", goal: "Slow read", mode: "read" },
      { id: "pick", title: "Pick", goal: "First pass", mode: "read", dependsOn: ["fast", "slow"], join: "first_pass" },
      { id: "required", title: "Required", goal: "Needs slow", mode: "write", dependsOn: ["slow"] },
    ]);
    shared[0]!.status = "passed"; shared[0]!.finishedAt = 10;
    shared[1]!.status = "running";
    expect(findSupersededSiblings(shared[2]!, shared)).toEqual([]);

    // D07 & V05: Reject case-colliding step IDs (on case-insensitive volumes) & >5 verify commands:
    expect(() => buildDagSteps([
      { id: "A", title: "Upper", goal: "g1", mode: "write" },
      { id: "a", title: "Lower", goal: "g2", mode: "write" },
    ])).toThrow(/case-colliding/i);
    const single = buildDagSteps([{ id: "Alpha", title: "Alpha", goal: "g", mode: "read" }]);
    expect(() => extendDagSteps(single, [{ id: "alpha", title: "Lower", goal: "g2", mode: "write" }])).toThrow(/case-collide/i);
    expect(() => buildDagSteps([{
      id: "too-many", title: "Too many", goal: "g", mode: "write",
      verify: ["true", "true", "true", "true", "true", "false"],
    }])).toThrow(/max 5/);
  });

  test("extracts deterministic Markdown TOC, classifies multimodal artifacts safely & supports domain-neutral swarm_explore branchMode", () => {
    const md = [
      "# Scene Overview",
      "Intro paragraph.",
      "````md",
      "~~~",
      "# Fake Fenced Heading",
      "````",
      "## C# Lighting Pass ##",
      "Key light at 45 deg.",
      "### Notes",
      "Check skin tones.",
    ].join("\n");
    expect(extractMarkdownToc(md)).toEqual([
      "L1-L6 # Scene Overview",
      "L7-L8 ## C# Lighting Pass",
      "L9-L10 ### Notes",
    ]);
    expect(extractMarkdownToc("plain text without headings")).toEqual([]);

    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-deliv-"));
    try {
      mkdirSync(path.join(dir, "renders"), { recursive: true });
      mkdirSync(path.join(dir, "assets"), { recursive: true });
      mkdirSync(path.join(dir, "clips"), { recursive: true });
      writeFileSync(path.join(dir, "renders", "shot.png"), "png");
      writeFileSync(path.join(dir, "renders", "Final Render 01.png"), "png2");
      writeFileSync(path.join(dir, "renders", "Bank Statement.pdf"), "pdf");
      writeFileSync(path.join(dir, "assets", "hero.glb"), "glb");
      writeFileSync(path.join(dir, "assets", "Prop.uasset"), "uasset");
      writeFileSync(path.join(dir, "clips", "cut.avi"), "avi");

      const artifacts = classifyDeliverableArtifacts(
        dir,
        ["renders/shot.png", "renders/deleted.png", "../outside.png", "README.md"],
        "Preview `renders/Final Render 01.png`, [Statement](renders/Bank%20Statement.pdf), mesh `assets/hero.glb`, asset assets/Prop.uasset, clip clips/cut.avi, missing `renders/ghost.png`, escape `../evil.png`.",
      );
      expect(artifacts).toEqual({
        visual: ["renders/Bank Statement.pdf", "renders/Final Render 01.png", "renders/shot.png"],
        media3d: ["assets/Prop.uasset", "assets/hero.glb", "clips/cut.avi"],
      });
      expect(classifyDeliverableArtifacts(dir, ["README.md"], "No assets.")).toBeUndefined();

      const formatted = formatUpstreamDeliverable({
        id: "render",
        title: "Render Pass",
        summary: "Preview ready.",
        reportPath: "/tmp/render.md",
        reportToc: ["L1-L6 # Scene Overview"],
        artifacts,
      });
      expect(formatted).toContain("Full report: /tmp/render.md");
      expect(formatted).toContain("Outline (TOC): L1-L6 # Scene Overview");
      expect(formatted).toContain("Visual artifacts (inspect directly via `read`): renders/Bank Statement.pdf, renders/Final Render 01.png, renders/shot.png");
      expect(formatted).toContain("3D/Media/Game binary artifacts: assets/Prop.uasset, assets/hero.glb, clips/cut.avi");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Domain-neutral templates & P0-1: top-level acceptance attaches only to terminal deliverable steps, NOT read-only intermediate prep steps:
    for (const tpl of ["investigate", "refactor", "swarm_explore"] as const) {
      const steps = expandTemplateSteps({ template: tpl, goal: "Compare options", rigor: "balanced" });
      expect(steps.every((s) => s.agent === undefined)).toBe(true);
    }
    const refactorSteps = expandTemplateSteps({
      template: "refactor", goal: "Refactor auth", rigor: "balanced", acceptance: ["Export refreshToken()"],
    });
    expect(refactorSteps[0]!.id).toBe("analyze");
    expect(refactorSteps[0]!.acceptance).toBeUndefined();
    const analysis = { step: buildDagSteps(refactorSteps)[0]!, runAcceptance: ["Export refreshToken()"] };
    expect(analysis.step.goal).not.toContain("Export refreshToken()");
    expect(buildStepUserPrompt({ ...analysis, upstreamSummaries: [] })).toContain("Export refreshToken()");
    expect(buildBlindReviewGoal({ ...analysis, verifyRuns: [] })).toContain("Export refreshToken()");
    expect(refactorSteps[1]!.id).toBe("refactor");
    expect(refactorSteps[1]!.acceptance).toEqual(["Export refreshToken()"]);

    const defaultSwarm = expandTemplateSteps({
      template: "swarm_explore", goal: "Compare", rigor: "balanced", branches: ["A", "B"], acceptance: ["Pick 1 winner"],
    });
    expect(defaultSwarm[0]!.mode).toBe("read");
    expect(defaultSwarm[0]!.acceptance).toBeUndefined();
    expect(defaultSwarm[1]!.mode).toBe("read");
    expect(defaultSwarm[1]!.acceptance).toBeUndefined();
    expect(defaultSwarm[2]!.mode).toBe("read");
    expect(defaultSwarm[2]!.acceptance).toEqual(["Pick 1 winner"]);
    const actionSwarm = expandTemplateSteps({
      template: "swarm_explore", goal: "Live browser compare", rigor: "balanced",
      branches: ["A", "B", "C", "D"], branchMode: "action", verify: ["exit 0"],
    });
    expect(actionSwarm.filter((s) => s.mode === "action").length).toBe(4);
    expect(actionSwarm[0]!.verify).toEqual(["exit 0"]);
    expect(actionSwarm[4]!.id).toBe("synthesize");
    expect(actionSwarm[4]!.goal).toContain("中立对照");
    expect(actionSwarm[4]!.goal).toContain("事前验尸");

    // R6 & R7: Reject 1 or >4 branches, reject verify on read-only templates/steps, preserve literal %20 filenames & 13+ visual artifacts (R8):
    expect(() => expandTemplateSteps({ template: "swarm_explore", goal: "One", rigor: "balanced", branches: ["Only one"] })).toThrow(/至少需提供 2 路/);
    expect(() => expandTemplateSteps({ template: "swarm_explore", goal: "Five", rigor: "balanced", branches: ["1", "2", "3", "4", "5"] })).toThrow(/最多支持 4 路/);
    expect(() => expandTemplateSteps({ template: "investigate", goal: "Read", rigor: "balanced", verify: ["true"] })).toThrow(/不支持 verify/);
    expect(() => expandTemplateSteps({ template: "swarm_explore", goal: "Read", rigor: "balanced", verify: ["true"] })).toThrow(/branchMode="action"/);
    expect(() => buildDagSteps([{ id: "ro", title: "RO", goal: "Read", mode: "read", verify: ["true"] }])).toThrow(/Read-only step/);

    const litDir = mkdtempSync(path.join(tmpdir(), "rails-v2-r8-lit-"));
    try {
      for (let i = 1; i <= 13; i += 1) writeFileSync(path.join(litDir, `img-${String(i).padStart(2, "0")}.svg`), "<svg/>");
      writeFileSync(path.join(litDir, "plot%20A.svg"), "<svg/>");
      const all14 = classifyDeliverableArtifacts(
        litDir,
        [...Array.from({ length: 13 }, (_, i) => `img-${String(i + 1).padStart(2, "0")}.svg`), "plot%20A.svg"],
      );
      expect(all14?.visual?.length).toBe(14);
      expect(all14?.visual).toContain("plot%20A.svg");
    } finally {
      rmSync(litDir, { recursive: true, force: true });
    }

    // G07 & R1: extendDagSteps rejects depending on failed, cancelled, skipped, or first_pass-superseded steps:
    const fpDone = buildDagSteps([
      { id: "win", title: "Win", goal: "W", mode: "read" },
      { id: "lose", title: "Lose", goal: "L", mode: "read" },
    ]);
    fpDone[0]!.status = "passed";
    fpDone[1]!.status = "skipped";
    fpDone[1]!.supersededByFirstPass = true;
    expect(() => extendDagSteps(fpDone, [{ id: "bad-dep", title: "Bad", goal: "B", mode: "read", dependsOn: ["lose"] }])).toThrow(/unsatisfied\/superseded/);
    fpDone[1]!.status = "failed";
    fpDone[1]!.supersededByFirstPass = false;
    expect(() => extendDagSteps(fpDone, [{ id: "bad-fail", title: "Bad", goal: "B", mode: "read", dependsOn: ["lose"] }])).toThrow(/unsatisfied\/superseded/);

    // N6a: normalizeCustomPlanSteps attaches top-level verify ONLY to terminal executable frontier steps:
    const { normalizeCustomPlanSteps } = require("../../src/core/templates.ts");
    const chainNorm = normalizeCustomPlanSteps(
      [
        { id: "a", title: "A", goal: "Write a.txt", mode: "write", verify: ["test -s a.txt"] },
        { id: "b", title: "B", goal: "Write b.txt", mode: "write", dependsOn: ["a"], verify: ["test -s b.local"] },
      ],
      ["global acc"],
      ["test -s b.txt"],
    );
    expect(chainNorm[0].verify).toEqual(["test -s a.txt"]);
    expect(chainNorm[0].acceptance).toBeUndefined();
    expect(chainNorm[1].verify).toEqual(["test -s b.txt", "test -s b.local"]);
    expect(chainNorm[1].acceptance).toEqual(["global acc"]);
    const tailReadNorm = normalizeCustomPlanSteps(
      [
        { id: "a", title: "A", goal: "Write a.txt", mode: "write" },
        { id: "qa", title: "QA", goal: "Read a.txt", mode: "read", dependsOn: ["a"] },
      ],
      undefined,
      ["test -s a.txt"],
    );
    expect(tailReadNorm[0].verify).toEqual(["test -s a.txt"]);
    expect(tailReadNorm[1].verify).toBeUndefined();
  });
});

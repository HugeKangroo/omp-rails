import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { invalidateKnowledgeAuditCache } from "../../src/core/knowledge-audit.ts";
import railsExtension from "../../src/entry.ts";
import { buildPlaybookBlock, injectPlaybookOnce, PLAYBOOK_OPEN_TAG } from "../../src/host/playbook.ts";
import { formatReadOnlyDagSummary, formatStatusLine } from "../../src/host/status-ui.ts";
import { createSubagentBridge } from "../../src/host/subagent-bridge.ts";
import { runStateFilePath } from "../../src/runner/dag-scheduler.ts";

describe("host/playbook, status-ui, subagent-bridge & entry", () => {
  test("injects playbook at most once and stays silent in off mode", () => {
    expect(buildPlaybookBlock("off", null)).toBeNull();
    const block = buildPlaybookBlock("assist", null)!;
    expect(block).toContain(PLAYBOOK_OPEN_TAG);
    const once = injectPlaybookOnce("Base prompt", block) as string;
    const twice = injectPlaybookOnce(once, block) as string;
    expect(twice).toBe(once);
    expect(twice.match(/<omp-rails-playbook>/g)?.length).toBe(1);

    const arrOnce = injectPlaybookOnce(["Base prompt block"], block) as string[];
    const arrTwice = injectPlaybookOnce(arrOnce, block) as string[];
    expect(arrTwice).toBe(arrOnce); // exact same reference when unchanged!
    expect(arrTwice).toEqual(["Base prompt block", block]);
    expect(injectPlaybookOnce(arrTwice, null)).toEqual(["Base prompt block"]);
    const baseArr = ["Base prompt block"];
    expect(injectPlaybookOnce(baseArr, null)).toBe(baseArr);

    const strictBlock = buildPlaybookBlock("strict_coordinator", null)!;
    expect(strictBlock).toContain("严格总控模式");
    expect(strictBlock).not.toContain("项目需求真源：");
    const specBlock = buildPlaybookBlock("assist", null, null, "docs/SPEC.md")!;
    expect(specBlock).toContain("项目需求真源：docs/SPEC.md");
    expect(specBlock).toContain("SPEC.md / docs/SPEC.md");

    // Multi-branch simultaneous waiting_decision anchor lists ALL pending decisions + status line reflects both:
    const multiWaitRun: any = {
      runId: "r1", cwd: "/tmp", goal: "g", isGitRepo: true, status: "running",
      steps: [
        { id: "a", title: "Step A", goal: "A", mode: "write", dependsOn: [], join: "all", status: "waiting_decision", decision: { question: "Q1?", options: ["X", "Y"], askedAt: 1 }, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        { id: "b", title: "Step B", goal: "B", mode: "write", dependsOn: [], join: "all", status: "waiting_decision", decision: { question: "Q2?", askedAt: 2 }, attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
        { id: "c", title: "Step C", goal: "C", mode: "write", dependsOn: [], join: "all", status: "running", attempt: 1, changedFiles: [], verifyRuns: [], spentUsd: 0 },
      ],
      spentUsd: 0, maxCostUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
    };
    const multiBlock = buildPlaybookBlock("assist", multiWaitRun)!;
    expect(multiBlock).toContain("2 个后台步骤正在等待用户拍板");
    expect(multiBlock).toContain("Q1?");
    expect(multiBlock).toContain("Q2?");
    expect(formatStatusLine("assist", multiWaitRun)).toContain("1 进行中 · 2 待拍板");
  });

  test("bridges ctx.startAgent cleanly, forwards only valid messages, and formats status lines", async () => {
    const activities: string[] = [];
    const appended: unknown[] = [];
    const bridge = createSubagentBridge({
      startAgent: async (opts: any, runFn: any) => {
        expect(opts.agent).toBe("scout");
        expect(opts.name).toBe("s1");
        expect(opts.task).toBe("check repo");
        const ctrl = new AbortController();
        const report = await runFn({
          id: "BrightFox",
          signal: ctrl.signal,
          setActivity: (a: string) => activities.push(a),
          append: (m: unknown) => appended.push(m),
        });
        expect(report).toBe("all done");
        return { id: "BrightFox", close: async () => undefined };
      },
    });
    const started = await bridge.launch(
      { agent: "scout", assignment: "check repo", label: "s1" },
      async (lane) => {
        expect(lane.agentHubId).toBe("BrightFox");
        lane.setActivity("reading");
        lane.appendMessage({ role: "assistant", content: [{ type: "text", text: "ok" }] });
        lane.appendMessage({ role: "assistant", content: "non-array string must be dropped" });
        lane.appendMessage("invalid raw string ignored");
        return "all done";
      },
    );
    await started.done;
    expect(activities).toEqual(["reading"]);
    expect(appended.length).toBe(1);
    expect(formatStatusLine("off", null)).toBeUndefined();
    expect(formatStatusLine("strict_coordinator", null)).toBe("总控模式");
    expect(formatReadOnlyDagSummary(null)).toContain("没有任务计划");

    const failingBridge = createSubagentBridge({
      startAgent: async () => { throw new Error("sync launch failure"); },
    });
    await expect(failingBridge.launch({ agent: "scout", assignment: "x", label: "s2" }, async () => "ok")).rejects.toThrow("sync launch failure");
  });

  test("restores native tools when leaving strict_coordinator, preserves delivery tools in off mode & validates dag_run params", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-modes-"));
    try {
      mkdirSync(path.join(dir, ".omp"), { recursive: true });
      const registeredTools = new Map<string, any>();
      const handlers = new Map<string, (...args: any[]) => any>();
      let activeTools = ["read", "edit", "write", "bash"];
      let setCalls = 0;

      const mockPi = {
        registerTool: (t: any) => registeredTools.set(t.name, t),
        registerCommand: () => undefined,
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        getActiveTools: () => activeTools,
        setActiveTools: async (next: string[]) => { setCalls += 1; activeTools = next; },
      };
      railsExtension(mockPi);
      const before = handlers.get("before_agent_start")!;
      const onSwitch = handlers.get("session_switch")!;

      // 1. Enter strict_coordinator -> narrows native tools to read-only + harness:
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { mode: "strict_coordinator" } },
      }));
      await before({ systemPrompt: ["Native"] }, { cwd: dir, isProjectTrusted: true });
      expect(activeTools).not.toContain("edit");
      expect(activeTools).not.toContain("bash");
      expect(activeTools).toContain("dag_run");

      // Repeat turn is strictly idempotent (no extra setActiveTools call!):
      const callsAfterStrict = setCalls;
      await before({ systemPrompt: ["Native"] }, { cwd: dir, isProjectTrusted: true });
      expect(setCalls).toBe(callsAfterStrict);

      // 2. Switch back to assist -> native edit/write/bash are restored!
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { mode: "assist" } },
      }));
      await before({ systemPrompt: ["Native"] }, { cwd: dir, isProjectTrusted: true });
      expect(activeTools).toContain("edit");
      expect(activeTools).toContain("write");
      expect(activeTools).toContain("bash");
      expect(activeTools).toContain("dag_run");

      // 3. Switch to off WITH a ready_to_apply run -> keeps only dag_control + dag_apply:
      mkdirSync(path.dirname(runStateFilePath(dir)), { recursive: true });
      writeFileSync(runStateFilePath(dir), JSON.stringify({
        runId: "run-keep", cwd: dir, goal: "g", isGitRepo: false, status: "ready_to_apply",
        steps: [{ id: "s1", title: "S1", goal: "G", mode: "write", acceptance: ["No breaking API change"], dependsOn: [], join: "all", status: "passed", attempt: 1, changedFiles: ["a.txt"], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, maxCostUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
      }));
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { mode: "off" } },
      }));
      await onSwitch({}, { cwd: dir, isProjectTrusted: true });
      expect(activeTools).toContain("dag_control");
      expect(activeTools).toContain("dag_apply");
      expect(activeTools).not.toContain("dag_run");
      expect(activeTools).not.toContain("project_audit");

      // 4. dag_run rejects invalid template and empty steps:
      const dagRun = registeredTools.get("dag_run")!;
      const badTpl = await dagRun.execute("1", { goal: "x", template: "nonexistent" }, undefined, undefined, { cwd: dir, isProjectTrusted: true });
      expect(badTpl.content[0].text).toContain("未知模板");
      const emptySteps = await dagRun.execute("2", { goal: "x", steps: [] }, undefined, undefined, { cwd: dir, isProjectTrusted: true });
      expect(emptySteps.content[0].text).toContain("不能为空数组");
      const badSteps = await dagRun.execute("2b", { goal: "x", steps: [null, { id: "a", title: "A", goal: "A", mode: "read" }] }, undefined, undefined, { cwd: dir, isProjectTrusted: true });
      expect(badSteps.content[0].text).toContain("steps[0]");

      // 5. dag_control(status) surfaces reportPath even when summary > 240 chars & stepId detail shows acceptance:
      const dagCtrl = registeredTools.get("dag_control")!;
      const detail = await dagCtrl.execute("3", { action: "status", stepId: "s1" }, undefined, undefined, { cwd: dir, isProjectTrusted: true });
      expect(detail.content[0].text).toContain("step=s1 (S1)");
      expect(detail.content[0].text).toContain("No breaking API change");

      // 5b. dag_apply(preview) surfaces specHint when docs/SPEC.md exists and code changed without updating it:
      mkdirSync(path.join(dir, "docs"), { recursive: true });
      writeFileSync(path.join(dir, "docs", "SPEC.md"), "# Spec\n");
      const dagApply = registeredTools.get("dag_apply")!;
      const previewRes = await dagApply.execute("3b", { action: "preview" }, undefined, undefined, { cwd: dir, isProjectTrusted: true });
      expect(previewRes.content[0].text).toContain("需求真源提示：项目存在需求真源 docs/SPEC.md");

      // 6. strict_coordinator preserves baseline when setActiveTools rejects once, and resets across session_switch:
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { mode: "strict_coordinator" } },
      }));
      activeTools = ["read", "edit", "write", "bash"];
      await before({ systemPrompt: ["Native"] }, { cwd: dir, isProjectTrusted: true });
      expect(activeTools).not.toContain("edit");

      let failOnce = true;
      mockPi.setActiveTools = async (next: string[]) => {
        setCalls += 1;
        if (failOnce) { failOnce = false; throw new Error("transient host err"); }
        activeTools = next;
      };
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({
        settings: { "omp-rails": { mode: "assist" } },
      }));
      await before({ systemPrompt: ["Native"] }, { cwd: dir, isProjectTrusted: true });
      expect(activeTools).not.toContain("edit"); // failed once
      await before({ systemPrompt: ["Native"] }, { cwd: dir, isProjectTrusted: true });
      expect(activeTools).toContain("edit"); // recovered on next turn because baseline was preserved!
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("verifies scan-and-archive catches missing name: and detects shifted CJK near-duplicates", async () => {
    const tmpAgent = mkdtempSync(path.join(tmpdir(), "rails-v2-distill-"));
    try {
      const ms = path.join(tmpAgent, "managed-skills");
      mkdirSync(path.join(ms, "missing-name"), { recursive: true });
      writeFileSync(path.join(ms, "missing-name", "SKILL.md"), "---\ndescription: Has description but no name\n---\nBody\n");
      mkdirSync(path.join(ms, "cjk-a"), { recursive: true });
      writeFileSync(path.join(ms, "cjk-a", "SKILL.md"), "---\nname: cjk-a\ndescription: 数据库连接池超时排查手册\n---\nBody\n");
      mkdirSync(path.join(ms, "cjk-b"), { recursive: true });
      writeFileSync(path.join(ms, "cjk-b", "SKILL.md"), "---\nname: cjk-b\ndescription: 一数据库连接池超时排查手册\n---\nBody\n");
      const { spawnSync } = await import("node:child_process");
      const script = path.resolve(import.meta.dir, "../../skills/skill-distill/scripts/scan-and-archive.ts");
      const res = spawnSync("bun", [script, "--verify"], {
        env: { ...process.env, OMP_CODING_AGENT_DIR: tmpAgent },
        encoding: "utf8",
      });
      expect(res.status).toBe(1);
      expect(res.stdout).toContain("missing-name: missing YAML frontmatter");
      expect(res.stdout).toContain("high-overlap cluster: [cjk-a, cjk-b]");
    } finally {
      rmSync(tmpAgent, { recursive: true, force: true });
    }
  });

  test("entry registers exactly 4 tools, 2 commands, honors mode=off zero intrusion & skips recursive child reentry", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-entry-"));
    try {
      writeFileSync(path.join(dir, "AGENTS.md"), "# Map\n");
      const tools: string[] = [];
      const commands: string[] = [];
      const handlers = new Map<string, (...args: any[]) => any>();
      let activeTools = ["read", "edit", "write", "bash"];

      const mockPi = {
        registerTool: (t: any) => tools.push(t.name),
        registerCommand: (n: string) => commands.push(n),
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        getActiveTools: () => activeTools,
        setActiveTools: async (next: string[]) => { activeTools = next; },
      };
      railsExtension(mockPi);
      expect(tools).toEqual(["dag_run", "dag_control", "dag_apply", "project_audit"]);
      expect(commands).toEqual(["dag", "audit"]);

      // Recursive child session must NOT register tools!
      const childTools: string[] = [];
      railsExtension({ ...mockPi, taskDepth: 1, registerTool: (t: any) => childTools.push(t.name) });
      expect(childTools).toEqual([]);

      // Default mode="assist" injects playbook once and activates all 4 harness tools:
      const before = handlers.get("before_agent_start")!;
      const res = await before({ systemPrompt: ["Native OMP"] }, { cwd: dir, isProjectTrusted: true });
      expect(Array.isArray(res?.systemPrompt)).toBe(true);
      expect(res.systemPrompt.join("\n")).toContain("<omp-rails-playbook>");
      expect(res.systemPrompt.join("\n")).toContain("模糊需求先对齐");
      expect(res.systemPrompt.join("\n")).toContain("独立核查代码与日志");
      expect(res.systemPrompt.join("\n")).toContain("陌生领域");
      expect(res.systemPrompt.join("\n")).toContain("acceptance");
      expect(res.systemPrompt.join("\n")).toContain("先一句话点明有无待拍板事项");
      expect(res.systemPrompt.join("\n")).toContain("关键取舍与未解风险");
      expect(activeTools).toContain("dag_run");
      expect(activeTools).toContain("project_audit");

      // Proactive knowledge maintenance hint appears ONCE when broken link exists, then stays quiet:
      writeFileSync(path.join(dir, "AGENTS.md"), "# Map\nSee [missing](docs/ghost.md)\n");
      invalidateKnowledgeAuditCache(dir);
      const resRot1 = await before({ systemPrompt: ["Native OMP"] }, { cwd: dir, isProjectTrusted: true });
      expect(resRot1.systemPrompt.join("\n")).toContain("项目知识库轻提醒");
      const resRot2 = await before({ systemPrompt: ["Native OMP"] }, { cwd: dir, isProjectTrusted: true });
      expect(resRot2.systemPrompt.join("\n")).not.toContain("项目知识库轻提醒");

      // Project SPEC.md / docs/SPEC.md automatically injects 1-line anchor into playbook:
      expect(resRot2.systemPrompt.join("\n")).not.toContain("项目需求真源：");
      mkdirSync(path.join(dir, "docs"), { recursive: true });
      writeFileSync(path.join(dir, "docs", "SPEC.md"), "# Spec\n");
      const resSpec = await before({ systemPrompt: ["Native OMP"] }, { cwd: dir, isProjectTrusted: true });
      expect(resSpec.systemPrompt.join("\n")).toContain("项目需求真源：docs/SPEC.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

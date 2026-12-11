import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
    expect(strictBlock).not.toContain("伴随模式快捷调用");
    expect(strictBlock).not.toContain("项目需求真源：");
    const specBlock = buildPlaybookBlock("assist", null, null, "docs/SPEC.md")!;
    expect(specBlock).toContain("伴随模式快捷调用");
    expect(specBlock).toContain("dag_run -j");
    expect(specBlock).toContain("skill://interrogate");
    expect(specBlock).toContain("原生 `eval`");
    expect(specBlock).toContain("即便历史对话曾走后台任务也以本规则为准");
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
    expect(formatStatusLine("assist", {
      runId: "r-ready", cwd: "/tmp", goal: "g", isGitRepo: false, status: "ready_to_apply",
      steps: [{ id: "s1", title: "S1", goal: "G", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, changedFiles: ["a.txt"], verifyRuns: [], spentUsd: 0 }],
      spentUsd: 0, maxCostUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 1,
    })).toContain("请在对话中回复确认写回或放弃");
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

      // 1A: assist mode blocks direct edit/write on protected files (including symlinked .omp/skills target) while allowing ordinary files & mode=off:
      mkdirSync(path.join(dir, ".omp"), { recursive: true });
      mkdirSync(path.join(dir, "skills", "demo"), { recursive: true });
      symlinkSync("../skills", path.join(dir, ".omp", "skills"));
      writeFileSync(path.join(dir, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: demo\n---\n");
      const onToolCall = handlers.get("tool_call")!;
      const blockAgents = onToolCall({ toolName: "edit", input: { path: "AGENTS.md" } }, { cwd: dir, isProjectTrusted: true });
      expect(blockAgents?.block).toBe(true);
      expect(blockAgents?.reason).toContain("dag_run -j");
      const blockSpec = onToolCall({ toolName: "write", input: { path: "docs/SPEC.md" } }, { cwd: dir, isProjectTrusted: true });
      expect(blockSpec?.block).toBe(true);
      const blockSymSkill = onToolCall({ toolName: "edit", input: { path: "skills/demo/SKILL.md" } }, { cwd: dir, isProjectTrusted: true });
      expect(blockSymSkill?.block).toBe(true);
      const blockMultiPatch = onToolCall({
        toolName: "edit",
        input: { input: "@@:open README.md\n@@:find\nx\n@@:rep\ny\n@@:open skills/demo/SKILL.md\n@@:find\na\n@@:rep\nb\n" },
      }, { cwd: dir, isProjectTrusted: true });
      expect(blockMultiPatch?.block).toBe(true);
      expect(blockMultiPatch?.reason).toContain("skills/demo/SKILL.md");
      expect(onToolCall({ toolName: "edit", input: { input: "@@:open README.md\n@@:find\nx\n@@:rep\ny\n" } }, { cwd: dir, isProjectTrusted: true })).toBeUndefined();
      expect(onToolCall({ toolName: "edit", input: { path: "README.md" } }, { cwd: dir, isProjectTrusted: true })).toBeUndefined();
      // Future unknown mutating tool targeting protected path is automatically blocked via !isHostReadOnlyTool:
      expect(onToolCall({ toolName: "future_patch_tool", input: { path: "AGENTS.md" } }, { cwd: dir, isProjectTrusted: true })?.block).toBe(true);
      // Read-only tool reading protected path is allowed:
      expect(onToolCall({ toolName: "read", input: { path: "AGENTS.md" } }, { cwd: dir, isProjectTrusted: true })).toBeUndefined();
      expect(onToolCall({ toolName: "write", input: { path: "/tmp/external-scratch.md" } }, { cwd: dir, isProjectTrusted: true })).toBeUndefined();
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { mode: "off" } } }));
      expect(onToolCall({ toolName: "edit", input: { path: "AGENTS.md" } }, { cwd: dir, isProjectTrusted: true })).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces cross-turn human approval barrier before dag_apply(apply) on sensitive governance files", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-apply-barrier-"));
    try {
      mkdirSync(path.join(dir, ".omp"), { recursive: true });
      mkdirSync(path.join(dir, "skills", "demo"), { recursive: true });
      symlinkSync("../skills", path.join(dir, ".omp", "skills"));
      writeFileSync(path.join(dir, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: demo\n---\n");
      mkdirSync(path.dirname(runStateFilePath(dir)), { recursive: true });
      writeFileSync(runStateFilePath(dir), JSON.stringify({
        runId: "run-sens", cwd: dir, goal: "g", isGitRepo: false, status: "ready_to_apply",
        steps: [{ id: "s1", title: "S1", goal: "G", mode: "write", dependsOn: [], join: "all", status: "passed", attempt: 1, changedFiles: ["skills/demo/SKILL.md"], verifyRuns: [], spentUsd: 0 }],
        spentUsd: 0, maxCostUsd: 0, rigor: "balanced", createdAt: 1, updatedAt: 100,
      }));
      const tools = new Map<string, any>();
      const handlers = new Map<string, (...args: any[]) => any>();
      railsExtension({
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: () => undefined,
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        getActiveTools: () => ["read", "edit", "write", "bash"],
        setActiveTools: async () => undefined,
      });
      const dagApply = tools.get("dag_apply")!;
      const before = handlers.get("before_agent_start")!;
      const onInput = handlers.get("input")!;
      const onSwitch = handlers.get("session_switch")!;
      const ctx = { cwd: dir, isProjectTrusted: true };

      // 1. Direct apply without preview is blocked:
      await before({ reason: "prompt", systemPrompt: ["Native"] }, ctx);
      const directBlock = await dagApply.execute("1", { action: "apply" }, undefined, undefined, ctx);
      expect(directBlock.content[0].text).toContain("写回已拦截");
      expect(directBlock.content[0].text).toContain("必须先执行 preview");

      // 2. Preview followed by same-turn apply is blocked (and non-human hooks do not unlock):
      const prev1 = await dagApply.execute("2", { action: "preview" }, undefined, undefined, ctx);
      expect(prev1.content[0].text).toContain("⚠️ 重要提示");
      const sameTurnBlock = await dagApply.execute("3", { action: "apply" }, undefined, undefined, ctx);
      expect(sameTurnBlock.content[0].text).toContain("不可与 preview 在同一轮连续写回");
      onInput({ source: "extension", text: "synthetic" });
      await before({ reason: "async", systemPrompt: ["Native"] }, ctx);
      const stillBlocked = await dagApply.execute("3b", { action: "apply" }, undefined, undefined, ctx);
      expect(stillBlocked.content[0].text).toContain("写回已拦截");

      // 3. Session switch invalidates prior preview record:
      await onSwitch({}, ctx);
      onInput({ source: "interactive", text: "确认写回" });
      await before({ reason: "prompt", systemPrompt: ["Native"] }, ctx);
      const postSwitchBlock = await dagApply.execute("4", { action: "apply" }, undefined, undefined, ctx);
      expect(postSwitchBlock.content[0].text).toContain("必须先执行 preview");

      // 4. Fresh preview -> next real human turn (even if preview is re-called in turn 2) unlocks apply:
      await dagApply.execute("5", { action: "preview" }, undefined, undefined, ctx);
      onInput({ source: "interactive", text: "我确认同意，请写回" });
      await before({ reason: "prompt", systemPrompt: ["Native"] }, ctx);
      await dagApply.execute("5b", { action: "preview" }, undefined, undefined, ctx);
      const allowed = await dagApply.execute("6", { action: "apply" }, undefined, undefined, ctx);
      expect(allowed.content[0].text).toContain("已确认保留工作区改动");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("strict_coordinator delegates read-only filtering to host isReadOnlyAgent & dag_run emits non-blocking browser nudge when eval is active", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rails-v2-host-ro-"));
    try {
      mkdirSync(path.join(dir, ".omp"), { recursive: true });
      const tools = new Map<string, any>();
      const handlers = new Map<string, (...args: any[]) => any>();
      let activeTools = ["read", "edit", "write", "bash", "eval", "custom_ro_tool"];
      railsExtension({
        pi: { isReadOnlyAgent: (a: { tools: string[] }) => a.tools.every((t) => t === "read" || t === "custom_ro_tool") },
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: () => undefined,
        on: (ev: string, fn: any) => handlers.set(ev, fn),
        getActiveTools: () => activeTools,
        setActiveTools: async (next: string[]) => { activeTools = next; },
      });
      const before = handlers.get("before_agent_start")!;
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { mode: "strict_coordinator" } } }));
      await before({ systemPrompt: ["Native"] }, { cwd: dir, isProjectTrusted: true });
      expect(activeTools).toContain("custom_ro_tool");
      expect(activeTools).not.toContain("eval");
      expect(activeTools).not.toContain("bash");

      // Switch back to assist and launch a single-step Chrome check -> non-blocking browser nudge is emitted:
      writeFileSync(path.join(dir, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-rails": { mode: "assist" } } }));
      await before({ systemPrompt: ["Native"] }, { cwd: dir, isProjectTrusted: true });
      expect(activeTools).toContain("eval");
      const dagRun = tools.get("dag_run")!;
      const dagCtrl = tools.get("dag_control")!;
      const res = await dagRun.execute("b1", {
        goal: "只读检查用户 Chrome 当前标签页状态",
        steps: [{ id: "chk", title: "Check", goal: "Inspect Chrome tab", mode: "read" }],
      }, undefined, undefined, { cwd: dir, isProjectTrusted: true });
      expect(res.content[0].text).toContain("当前主会话已直接提供原生 eval");
      await dagCtrl.execute("b2", { action: "cancel" }, undefined, undefined, { cwd: dir, isProjectTrusted: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

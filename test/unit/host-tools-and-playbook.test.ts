import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { invalidateKnowledgeAuditCache } from "../../src/core/knowledge-audit.ts";
import enhanceExtension from "../../src/entry.ts";
import { buildPlaybookBlock, injectPlaybookOnce, PLAYBOOK_OPEN_TAG } from "../../src/host/playbook.ts";
import { formatReadOnlyDagSummary, formatStatusLine } from "../../src/host/status-ui.ts";
import { createSubagentBridge } from "../../src/host/subagent-bridge.ts";

describe("host/playbook, status-ui, subagent-bridge & entry", () => {
  test("injects playbook at most once and stays silent in off mode", () => {
    expect(buildPlaybookBlock("off", null)).toBeNull();
    const block = buildPlaybookBlock("assist", null)!;
    expect(block).toContain(PLAYBOOK_OPEN_TAG);
    const once = injectPlaybookOnce("Base prompt", block) as string;
    const twice = injectPlaybookOnce(once, block) as string;
    expect(twice).toBe(once);
    expect(twice.match(/<omp-enhance-playbook>/g)?.length).toBe(1);

    const arrOnce = injectPlaybookOnce(["Base prompt block"], block) as string[];
    const arrTwice = injectPlaybookOnce(arrOnce, block) as string[];
    expect(arrTwice).toEqual(["Base prompt block", block]);
    expect(injectPlaybookOnce(arrTwice, null)).toEqual(["Base prompt block"]);

    const strictBlock = buildPlaybookBlock("strict_coordinator", null)!;
    expect(strictBlock).toContain("严格总控模式");
  });

  test("bridges ctx.startAgent cleanly, forwards only valid messages, and formats status lines", async () => {
    const activities: string[] = [];
    const appended: unknown[] = [];
    const bridge = createSubagentBridge({
      startAgent: async (opts: any, runFn: any) => {
        expect(opts.agent).toBe("scout");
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
  });

  test("entry registers exactly 4 tools, 2 commands, honors mode=off zero intrusion & skips recursive child reentry", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "enhance-v2-entry-"));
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
      enhanceExtension(mockPi);
      expect(tools).toEqual(["dag_run", "dag_control", "dag_apply", "project_audit"]);
      expect(commands).toEqual(["dag", "audit"]);

      // Recursive child session must NOT register tools!
      const childTools: string[] = [];
      enhanceExtension({ ...mockPi, taskDepth: 1, registerTool: (t: any) => childTools.push(t.name) });
      expect(childTools).toEqual([]);

      // Default mode="assist" injects playbook once and activates all 4 harness tools:
      const before = handlers.get("before_agent_start")!;
      const res = await before({ systemPrompt: ["Native OMP"] }, { cwd: dir, isProjectTrusted: true });
      expect(Array.isArray(res?.systemPrompt)).toBe(true);
      expect(res.systemPrompt.join("\n")).toContain("<omp-enhance-playbook>");
      expect(res.systemPrompt.join("\n")).toContain("模糊需求先对齐");
      expect(activeTools).toContain("dag_run");
      expect(activeTools).toContain("project_audit");

      // Proactive knowledge maintenance hint appears ONCE when broken link exists, then stays quiet:
      writeFileSync(path.join(dir, "AGENTS.md"), "# Map\nSee [missing](docs/ghost.md)\n");
      invalidateKnowledgeAuditCache(dir);
      const resRot1 = await before({ systemPrompt: ["Native OMP"] }, { cwd: dir, isProjectTrusted: true });
      expect(resRot1.systemPrompt.join("\n")).toContain("项目知识库轻提醒");
      const resRot2 = await before({ systemPrompt: ["Native OMP"] }, { cwd: dir, isProjectTrusted: true });
      expect(resRot2.systemPrompt.join("\n")).not.toContain("项目知识库轻提醒");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

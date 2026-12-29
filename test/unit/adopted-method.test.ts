import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDagSteps } from "../../src/core/dag-graph.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";
import { applyChildToolScope, executeStepTurn, type ExecuteStepTurnInput, type DiscoveredAgentSpec } from "../../src/runner/step-executor.ts";
import { runBlindReview } from "../../src/runner/blind-review.ts";
import { DagScheduler } from "../../src/runner/dag-scheduler.ts";

const sketch = { id: "sample", title: "Find cuts", goal: "Test flash and short shots", mode: "read" as const };
const skill = (name: string, hide = false) => ({ name, filePath: "/methods/" + name, hide });

function fixture(...replies: string[]) {
  const agents: DiscoveredAgentSpec[] = [{
    name: "cutter", filePath: "cutter.md", source: "project", systemPrompt: "Cutter V1",
    skills: ["short-shot"], autoloadSkills: ["flash"], tools: ["read", "optional"], mcp: [], spawns: [],
  }];
  const visible = [skill("flash"), skill("short-shot"), skill("private"), skill("manual", true)];
  const sessions: any[] = [];
  let body = "test flash using adjacent frames";
  let discoveries = 0;
  const sdk = {
    discoverAgents: async () => { discoveries++; return { agents }; },
    filterSkillsByAllowlist: (skills: typeof visible, names?: string[]) => skills.filter(s => !names || names.includes(s.name)),
    SKILL_PROMPT_MESSAGE_TYPE: "skill-prompt",
    buildSkillPromptMessage: async (s: typeof visible[number], _args: unknown, invocation: string) => {
      expect(invocation).toBe("autoload");
      return { message: body, details: { path: s.filePath, name: s.name } };
    },
    createAgentSession: async (options: any) => {
      const calls: string[] = [];
      let tools = ["read", "need_decision", "manage_skill"];
      const session = {
        getActiveToolNames: () => tools,
        setActiveToolsByName: (active: string[]) => { tools = active; },
        sendCustomMessage(msg: any, opts: any) {
          expect(msg.display).toBe(false);
          expect(opts.triggerTurn).toBe(false);
          calls.push(msg.content);
        },
        prompt: function (this: any, text: string) {
          calls.push(text);
          const reply = this.messages[0]?.content;
          if (options.noContextFiles === true) {
            this.messages.unshift({ role: "toolResult", toolName: "yield", details: { status: "success", data: { verdict: "pass", summary: typeof reply === "string" ? reply : "PASS" } } });
          } else if (reply && typeof reply === "string" && reply.startsWith("{")) {
            try { this.messages.unshift({ role: "toolResult", toolName: "yield", details: { status: "success", data: JSON.parse(reply) } }); } catch {}
          }
        },
        messages: [{ role: "assistant", content: replies.shift() ?? "Done." }],
      };
      sessions.push({ options, calls, session });
      return { session };
    },
  };
  const cwd = mkdtempSync(join(tmpdir(), "rails-agent-method-"));
  const input: ExecuteStepTurnInput = {
    pi: { pi: sdk }, settings: DEFAULT_SETTINGS, isProjectTrusted: true,
    repoRoot: cwd, workDir: cwd, hostCtx: { skills: visible }, upstreamSummaries: [],
    step: buildDagSteps([{ ...sketch, agent: "cutter" }])[0]!,
  };
  return { agents, visible, sessions, input, upgrade() { body = "new strategy"; agents[0]!.systemPrompt = "Cutter V2"; },
    discoveries: () => discoveries, dispose() { rmSync(cwd, { recursive: true, force: true }); } };
}

test("a specialist resolves fresh agent and skill definitions per turn without caching full skill markdown in RunState", async () => {
  const f = fixture();
  try {
    const fresh = structuredClone(f.input.step);
    expect((await executeStepTurn(f.input)).outcome).toBe("done");
    const first = f.sessions[0];
    expect(first.calls[0]).toBe("test flash using adjacent frames");
    expect(first.options.skills.map((s: any) => [s.name, s.hide])).toEqual([["short-shot", false], ["flash", true]]);
    expect(first.options.enableMCP).toBe(false);
    expect(first.options.spawns).toBe("");
    expect(first.session.getActiveToolNames()).toEqual(["read", "need_decision"]);
    f.upgrade();
    const restored = JSON.parse(JSON.stringify(f.input.step));
    expect((await executeStepTurn({ ...f.input, step: restored })).outcome).toBe("done");
    expect(f.sessions[1].calls[0]).toBe("new strategy");
    expect(f.sessions[1].options.systemPrompt("")).toContain("Cutter V2");
    expect((await executeStepTurn({ ...f.input, step: fresh })).outcome).toBe("done");
    expect(f.sessions[2].calls[0]).toBe("new strategy");
    expect(f.sessions[2].options.systemPrompt("")).toContain("Cutter V2");
    f.visible.shift();
    expect((await executeStepTurn(f.input)).error).toContain("flash");
    expect(f.sessions.flatMap(s => s.calls)).toHaveLength(6);
  } finally { f.dispose(); }
});

test("a new scheduler resumes the specialist method after the main session answers a question", async () => {
  const f = fixture();
  try {
    const { pi, hostCtx, repoRoot: cwd, isProjectTrusted, settings } = f.input;
    const runtime = { pi, hostCtx, isProjectTrusted, settings };
    const create = pi.pi.createAgentSession;
    pi.pi.createAgentSession = async (options: any) => {
      const created = await create(options);
      if (f.sessions.length === 1) {
        created.session.prompt = () => options.customTools.find((t: any) => t.name === "need_decision")
          .execute("ask", { question: "Which unit?", options: ["frames", "seconds"] });
      }
      return created;
    };
    const first = new DagScheduler();
    first.startRun({ cwd, goal: sketch.goal, steps: [{ ...sketch, agent: "cutter", review: false }], runtime });
    await first.waitForIdle();
    expect(first.getRun()?.status).toBe("waiting_decision");
    f.upgrade();
    const next = new DagScheduler();
    expect(next.hydrate(cwd)?.steps[0]?.method?.source).toBe("cutter.md");
    await next.answerDecision(sketch.id, "frames", runtime);
    await next.waitForIdle();
    expect(next.getRun()?.status).toBe("completed");
    expect(f.sessions).toHaveLength(3);
    expect(next.getRun()?.steps[0]?.reviewResult?.passed).toBe(true);
    expect(f.sessions[1].calls[0]).toBe("new strategy");
    expect(f.sessions[1].calls[1]).toContain("Human answer: frames");
    expect(f.sessions[1].options.systemPrompt("")).toContain("Cutter V2");
  } finally { f.dispose(); }
});

test("OMP validates the specialist schema on retry and only the corrected JSON reaches review and handoff", async () => {
  const schema = { properties: { data: { elements: { type: "uint32" } }, frameCount: { type: "uint32" } } };
  const invalid = { data: [99] }, valid = { data: [5, 8], frameCount: 10 };
  const f = fixture(JSON.stringify(invalid), JSON.stringify(valid));
  try {
    const { pi, hostCtx, repoRoot: cwd, isProjectTrusted, settings } = f.input;
    const agent = f.agents[0]!;
    agent.structured = true;
    agent.output = schema;
    const checked: unknown[] = [];
    pi.pi.finalizeSubprocessOutput = ({ rawOutput, yieldItems, outputSchema, outputSchemaMode }: any) => {
      const data = yieldItems?.at(-1)?.data ?? JSON.parse(rawOutput);
      if (typeof data?.verdict === "string") return { structuredOutput: { status: "valid", data } };
      checked.push({ data, outputSchema, outputSchemaMode });
      return data?.frameCount === undefined ? { exitCode: 1 } : { structuredOutput: { status: "valid", data: { frameCount: data.frameCount, data: data.data } } };
    };
    const scheduler = new DagScheduler();
    scheduler.startRun({
      cwd, goal: sketch.goal, runtime: { pi, hostCtx, isProjectTrusted, settings },
      steps: [
        { ...sketch, agent: agent.name, review: true },
        { ...sketch, id: "report", dependsOn: [sketch.id], review: false },
      ],
    });
    await scheduler.waitForIdle();
    expect(scheduler.getRun()?.status).toBe("completed");
    expect(checked).toEqual([invalid, valid].map(data => ({ data, outputSchema: schema, outputSchemaMode: "strict" })));
    const [first, repair, reviewer, downstream] = f.sessions;
    for (const attempt of [first, repair]) expect(attempt.options.systemPrompt("")).toContain(JSON.stringify(schema));
    expect(repair.calls.at(-1)).toContain(JSON.stringify(invalid));
    expect(repair.calls.at(-1)).toContain("yield");
    for (const receiver of [reviewer, downstream]) {
      expect(receiver.calls.at(-1)).toContain(JSON.stringify(valid));
      expect(receiver.calls.at(-1)).not.toContain(JSON.stringify(invalid));
    }
  } finally { f.dispose(); }
});

test("structured false leaves prose alone and readSummarize false requests verbatim reads", async () => {
  const f = fixture("Two cuts.");
  try {
    Object.assign(f.agents[0]!, { structured: false, output: { required: ["cutFrames"] }, readSummarize: false });
    f.input.pi.pi.settings = { overlay: (options: unknown) => options };
    expect(await executeStepTurn(f.input)).toMatchObject({ outcome: "done", assistantText: "Two cuts." });
    expect(f.input.step.method?.output).toBeUndefined();
    const { options } = f.sessions[0];
    expect(options.systemPrompt("")).not.toContain("cutFrames");
    expect(options.settings["read.summarize.enabled"]).toBe(false);
  } finally { f.dispose(); }
});

test("a missing mandatory tool blocks that assignment before the model runs", async () => {
  const f = fixture();
  try {
    f.input.step = buildDagSteps([{ ...sketch, agent: "cutter", requiredTools: ["read", "missing"] }])[0]!;
    expect((await executeStepTurn(f.input)).error).toContain("missing");
    expect(f.sessions.flatMap(s => s.calls)).toEqual([]);
  } finally { f.dispose(); }
});

test("only mounted MCP services requested by the specialist are discovered, even with the main session in read-only mode", async () => {
  const f = fixture();
  try {
    const specialist = f.agents[0]!;
    specialist.mcp = ["frames", "unavailable"];
    delete specialist.spawns;
    f.input.pi.getAllTools = () => [{ mcpServerName: "frames" }, { mcpServerName: "unrelated" }];
    f.input.pi.getActiveTools = () => ["read"];
    f.input.pi.pi.settings = { overlay: (options: unknown) => options };
    expect((await executeStepTurn(f.input)).outcome).toBe("done");
    const { options } = f.sessions[0];
    expect(options.enableMCP).toBe(true);
    expect(options.settings["mcp.allowedServers"]).toEqual(["frames"]);
    expect(options.mcpServers).toBeUndefined();
    expect(options.spawns).toBe("");
    specialist.spawns = ["auditor", "viewer"];
    f.input.pi.getAllTools = () => [];
    expect((await executeStepTurn(f.input)).outcome).toBe("done");
    expect(f.sessions[1].options.enableMCP).toBe(false);
    expect(f.sessions[1].options.spawns).toBe("auditor,viewer");
  } finally { f.dispose(); }
});

test("a required command behind bash remains usable without enabling disabled tools", async () => {
  const command = "mcp__frames_inspect_cut";
  let enabled = ["bash", "read", "manage_skill", command];
  const child = {
    getActiveToolNames: () => ["bash", "read"],
    getEnabledToolNames: () => enabled,
    getAllToolNames: () => [...enabled, "disabled"],
    setActiveToolsByName: (names: string[]) => { enabled = names; },
  };
    await applyChildToolScope(child, {}, "action", null, true, false, [command]);
    expect(enabled).toEqual(["bash", "read", command]);
    await expect(applyChildToolScope(child, {}, "action", null, true, false, ["disabled"])).rejects.toThrow("disabled");
  });

test("cancelling during method loading does not start a model turn", async () => {
  const f = fixture();
  const controller = new AbortController();
  try {
    const sdk = f.input.pi.pi;
    const render = sdk.buildSkillPromptMessage;
    sdk.buildSkillPromptMessage = async (...args: unknown[]) => {
      controller.abort();
      return render(...args);
    };
    expect((await executeStepTurn({ ...f.input, signal: controller.signal })).outcome).toBe("aborted");
    expect(f.sessions[0].calls).toEqual(["test flash using adjacent frames"]);
  } finally { f.dispose(); }
});

test("an untrusted project cannot preload methods, including from a prior attempt", async () => {
  const f = fixture();
  try {
    f.input.step = buildDagSteps([{ ...sketch, useSkills: ["flash"] }])[0]!;
    expect((await executeStepTurn(f.input)).outcome).toBe("done");
    const untrusted = { ...f.input, isProjectTrusted: false };
    expect((await executeStepTurn(untrusted)).outcome).toBe("error");
    expect((await executeStepTurn({ ...untrusted, step: buildDagSteps([sketch])[0]! })).outcome).toBe("done");
    expect(f.sessions).toHaveLength(2);
    expect(f.sessions[1].options.skills).toEqual([]);
    expect(f.sessions[1].options.enableMCP).toBe(false);
  } finally { f.dispose(); }
});

test("explicit step.useSkills can preload manual or extra skills while unknown skills still fail cleanly", async () => {
  const f = fixture();
  try {
    for (const name of ["manual", "private"]) {
      f.input.step = buildDagSteps([{ ...sketch, agent: name === "manual" ? undefined : "cutter", useSkills: [name] }])[0]!;
      expect((await executeStepTurn(f.input)).outcome).toBe("done");
    }
    f.input.step = buildDagSteps([{ ...sketch, useSkills: ["nonexistent"] }])[0]!;
    expect((await executeStepTurn(f.input)).error).toContain("nonexistent");
  } finally { f.dispose(); }
});

test("clean review resolves its profile once and never preloads author methods", async () => {
  const f = fixture();
  try {
    f.agents[0]!.name = "reviewer";
    const review = await runBlindReview({ ...f.input, workerOutput: "two cuts", verifyRuns: [], diffPatch: "", diffStat: "" });
    expect(review.result.passed).toBe(true);
    expect(f.discoveries()).toBe(1);
    expect(f.sessions[0].options.skills).toEqual([]);
    expect(f.sessions[0].calls).toHaveLength(1);
  } finally { f.dispose(); }
});

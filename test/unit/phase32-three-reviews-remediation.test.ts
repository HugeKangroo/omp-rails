import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { INTENT_CASES, scoreIntentCase } from "../../scripts/eval-ambiguous-intent.ts";
import { matchesGlobList } from "../../src/core/fs.ts";
import { TurnTracker } from "../../src/core/policy.ts";
import { globScopesMayOverlap } from "../../src/core/scope.ts";
import { DEFAULT_ENHANCE_SETTINGS } from "../../src/core/settings.ts";
import { EnhanceStore, JobIdempotencyConflictError } from "../../src/core/store.ts";
import type { ConsultationRecord, HandoffEnvelope, VerificationCheckItem } from "../../src/core/types.ts";
import install from "../../src/entry.ts";
import { aggregatePendingVerification, createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleStepContext, RoleTurnOutcome } from "../../src/flow/orchestrator.ts";
import { createGitWorktreeManager } from "../../src/flow/worktree.ts";
import { cancelJob, reconcileSingleJob, startBackgroundJob } from "../../src/jobs/runner.ts";
import { enrichAuthoritativeFlowPayload } from "../../src/omp/flow-delivery.ts";
import { dedupeWaitingQuestions } from "../../src/omp/hub-helpers.ts";
import {
  formatConsultationResultPayload, recordWarmConditioningBaseline, syncWarmConditioningDelta, type WarmSessionHandle,
} from "../../src/omp/session-pool.ts";
import { buildStageCompanionTools } from "../../src/omp/tools.ts";
import { renderConditioningBlock } from "../../src/roles/conditioning.ts";
import { discoverRoles, scaffoldRoleFile } from "../../src/roles/loader.ts";

const tempDirs: string[] = [];
function makeTmp(prefix = "omp-p32-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeTranscriptCtx(cwd: string, sessionId: string, userMessages: readonly string[]) {
  const timestamp = Date.now();
  return {
    cwd,
    hasUI: false,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => userMessages.map((text, idx) => ({
        id: `${sessionId}-u-${idx + 1}`,
        type: "message",
        message: { role: "user", content: [{ type: "text", text }], timestamp },
      })),
    },
  };
}

function mountHost(cwd: string, runRoleTurn: (ctx: RoleStepContext) => Promise<RoleTurnOutcome>) {
  const tools = new Map<string, any>();
  const names = ["read", "write", "edit", "bash", "grep", "glob", "find", "web_search"];
  const host = {
    cwd,
    typebox: new Proxy({}, { get: () => () => ({}) }),
    getAllTools: () => names.map((name) => ({ name })),
    getActiveTools: () => names,
    setActiveTools: async () => {},
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand() {},
    registerMessageRenderer() {},
    on() {},
    appendEntry() {},
    sendMessage() {},
  };
  const cfg = path.join(cwd, "p32-settings.json");
  writeFileSync(cfg, JSON.stringify({
    settings: {
      "omp-enhance": {
        defaultRole: "coordinator",
        supervisorEnabled: false,
        flowRoutingMode: "auto",
        flowMaxRepairRounds: 1,
      },
    },
  }));
  install(host as any, {
    pluginLockPath: cfg,
    globalRolesDir: path.join(cwd, "no-global-roles"),
    runnerFactory: () => ({ runRoleTurn }),
  });
  return {
    tools,
    callFlow: async (action: string, args: Record<string, unknown> = {}, ctxOverride?: any) => {
      const execCtx = ctxOverride ?? { cwd, hasUI: false };
      const toolName = action === "start" ? "enhance_flow_start" : action === "status" || action === "list" ? "enhance_flow_status" : action === "steer" ? "enhance_flow_steer" : "enhance_flow_control";
      const payload = action === "list" ? { list: true, ...args } : action === "start" || action === "status" || action === "steer" ? { ...args } : { action, ...args };
      const res = await tools.get(toolName).execute(action, payload, null, null, execCtx);
      return JSON.parse(res.content[0].text);
    },
    callHandoff: async (args: Record<string, unknown>, ctxOverride?: any) => {
      const execCtx = ctxOverride ?? { cwd, hasUI: false };
      const res = await tools.get("enhance_handoff").execute("handoff", args, null, null, execCtx);
      return JSON.parse(res.content[0].text);
    },
  };
}

function makeTurnHelper(ctx: RoleStepContext) {
  const tracker = new TurnTracker();
  tracker.beginTurn(ctx.cwd, false);
  const paths = new Set<string>();
  let seq = 0;
  return {
    tracker,
    read(relPath: string): string {
      const text = readFileSync(path.join(ctx.cwd, relPath), "utf8");
      paths.add(relPath);
      tracker.recordToolExecutionEnd(ctx.cwd, {
        toolCallId: `${ctx.stageId}-r-${++seq}`,
        toolName: "read",
        args: { path: relPath },
        output: text,
      });
      return text;
    },
    write(relPath: string, content: string): void {
      const abs = path.join(ctx.cwd, relPath);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, content, "utf8");
      paths.add(relPath);
      tracker.recordToolExecutionEnd(ctx.cwd, {
        toolCallId: `${ctx.stageId}-w-${++seq}`,
        toolName: "write",
        args: { path: relPath },
        output: "ok",
      });
    },
    submit(summary: string, extra?: {
      verdict?: HandoffEnvelope["verdict"];
      checks?: VerificationCheckItem[];
      verifiedFacts?: HandoffEnvelope["verifiedFacts"];
      questionsForUser?: string[];
    }): RoleTurnOutcome {
      const observedCalls = tracker.getObservedCalls();
      const envelope = createAndVerifyHandoff({
        store: ctx.store,
        cwd: ctx.cwd,
        flowId: ctx.flowId,
        stageId: ctx.stageId,
        role: ctx.role,
        mandate: ctx.mandate,
        parentHandoffId: ctx.upstreamHandoff?.id ?? null,
        toTarget: ctx.toTarget,
        verdict: extra?.verdict ?? "ready",
        summary,
        observedCalls,
        artifactPaths: [...paths],
        baselineSnapshot: ctx.beforeSnapshot,
        baselineConfigSnapshot: ctx.beforeConfigSnapshot,
        enforceConfigIntegrity: true,
        nodeId: ctx.nodeId,
        nodeAcceptance: ctx.nodeAcceptance,
        isFinalContractStage: ctx.isFinalContractStage,
        isConsultation: ctx.isConsultation,
        concurrentPeerWritableGlobs: ctx.concurrentPeerWritableGlobs,
        ...(extra?.verifiedFacts ? { verifiedFacts: extra.verifiedFacts } : {}),
        ...(extra?.questionsForUser ? { questionsForUser: extra.questionsForUser } : {}),
        ...(extra?.checks?.length ? { verificationScope: { checked: extra.checks.map((c) => c.id), checks: extra.checks } } : {}),
      });
      return { envelope, observedCalls, assistantText: summary, usage: null };
    },
  };
}

describe("Phase 32 — Complete Remediation Across All 3 GPT Reviews & Self-Audit", () => {
  test("Review 1.1 (sourceObservation & key-premise self-check): URL/callId parity for search snippets, thin reads & truncated range reads", () => {
    const cwd = makeTmp();
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "no-global") });
    const dev = roles.get("dev")!;
    const mandate = store.upsertMandate({ goal: "Verify external specification clauses", acceptance: [] });

    // (a) Search-only citation rejected by BOTH URL and toolCallId
    const searchTracker = new TurnTracker();
    searchTracker.beginTurn(cwd, false);
    searchTracker.recordToolExecutionEnd(cwd, {
      toolCallId: "call_ws_1",
      toolName: "web_search",
      args: { query: "W3C PNG Third Edition" },
      output: "1. https://www.w3.org/TR/2023/WD-png-3-20230720/#5 — Portable Network Graphics (PNG) Specification (Third Edition)",
    });
    expect(() => createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Search by URL",
      observedCalls: searchTracker.getObservedCalls(),
      verifiedFacts: [{ claim: "PNG third edition", evidenceRef: "https://www.w3.org/TR/2023/WD-png-3-20230720/#5" }],
    })).toThrow(/Search-snippet-only/);
    expect(() => createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Search by callId",
      observedCalls: searchTracker.getObservedCalls(),
      verifiedFacts: [{ claim: "PNG third edition", evidenceRef: "call_ws_1" }],
    })).toThrow(/Search-snippet-only/);
    expect(() => createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Search check by callId",
      observedCalls: searchTracker.getObservedCalls(),
      verificationScope: { checked: ["spec"], checks: [{ id: "spec", status: "passed", evidenceRef: "call_ws_1" }] },
    })).toThrow(/Search-snippet-only/);

    // (b) 946-char thin page read emits Thin external read warning by BOTH toolCallId and canonical URL
    const thinTracker = new TurnTracker();
    thinTracker.beginTurn(cwd, false);
    const thin946 = `This version: https://www.w3.org/TR/2025/REC-png-3-20250624/\n${"PNG Third Edition Abstract ".repeat(40)}`.slice(0, 946);
    expect(thin946.length).toBe(946);
    thinTracker.recordToolExecutionEnd(cwd, {
      toolCallId: "call_thin_946",
      toolName: "read",
      args: { path: "https://www.w3.org/TR/png-3/#11sRGB" },
      output: thin946,
    });
    const byIdEnv = createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Thin by callId",
      observedCalls: thinTracker.getObservedCalls(),
      verifiedFacts: [{ claim: "PNG 3rd edition abstract", evidenceRef: "call_thin_946" }],
      verificationScope: { checked: ["spec"], checks: [{ id: "spec", status: "passed", evidenceRef: "call_thin_946" }] },
    });
    const byUrlEnv = createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Thin by canonical URL",
      observedCalls: thinTracker.getObservedCalls(),
      verifiedFacts: [{ claim: "PNG 3rd edition abstract", evidenceRef: "https://www.w3.org/TR/2025/REC-png-3-20250624/" }],
      verificationScope: { checked: ["spec"], checks: [{ id: "spec", status: "passed", evidenceRef: "https://www.w3.org/TR/2025/REC-png-3-20250624/" }] },
    });
    expect(byIdEnv.openRisks.filter((r) => r.includes("Thin external read (946 chars)"))).toHaveLength(2);
    expect(byUrlEnv.openRisks.filter((r) => r.includes("Thin external read (946 chars)"))).toHaveLength(2);

    // (c) Truncated read (lines 1-300 of 9806, >12KB) citing unseen clause rejects (tested on RFC 9112 as non-PNG spec regression!)
    const truncTracker = new TurnTracker();
    truncTracker.beginTurn(cwd, false);
    const frontMatter12k = `[Showing lines 1-300 of 9806]\nRFC 9112 HTTP/1.1 Table of Contents\n1. Introduction\n2. Message\n${"Header syntax overview line.\n".repeat(430)}`;
    expect(frontMatter12k.length).toBeGreaterThan(12_000);
    truncTracker.recordToolExecutionEnd(cwd, {
      toolCallId: "call_trunc_rfc9112",
      toolName: "read",
      args: { path: "https://www.rfc-editor.org/rfc/rfc9112.txt" },
      output: frontMatter12k,
      details: { truncation: { truncated: true, startLine: 1, endLine: 300, totalLines: 9806 } },
    });
    expect(() => createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Unseen Section 6.3 claim",
      observedCalls: truncTracker.getObservedCalls(),
      verifiedFacts: [{ claim: "Transfer-Encoding chunked precedes Content-Length", evidenceRef: "https://www.rfc-editor.org/rfc/rfc9112.txt Section 6.3" }],
    })).toThrow(/Truncated external read/);
    expect(() => createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Unseen Example 4 by callId",
      observedCalls: truncTracker.getObservedCalls(),
      verifiedFacts: [{ claim: "Example 4 values", evidenceRef: "call_trunc_rfc9112 Example 4" }],
    })).toThrow(/Truncated external read/);

    // (d) Targeted range read where Section 9.3.1 is genuinely visible in delivered text passes with openRisks: []
    const rfcRangeTracker = new TurnTracker();
    rfcRangeTracker.beginTurn(cwd, false);
    const rfcRangeText = `Canonical URL: https://www.rfc-editor.org/rfc/rfc9110\n9.3.1.  GET\nThe GET method requests transfer of a current selected representation for the target resource.\n${"Normative GET semantics detail. ".repeat(55)}`;
    rfcRangeTracker.recordToolExecutionEnd(cwd, {
      toolCallId: "call_rfc9110_get",
      toolName: "read",
      args: { path: "https://www.rfc-editor.org/rfc/rfc9110.txt:1660-1704", offset: 1660, limit: 45 },
      output: rfcRangeText,
      details: { truncated: true, startLine: 1660, endLine: 1704, totalLines: 9950 },
    });
    const rfcOk = createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Verified RFC 9110 GET",
      observedCalls: rfcRangeTracker.getObservedCalls(),
      verifiedFacts: [{ claim: "Section 9.3.1 defines GET transfer semantics", evidenceRef: "https://www.rfc-editor.org/rfc/rfc9110.txt Section 9.3.1" }],
      verificationScope: { checked: ["rfc-get"], checks: [{ id: "rfc-get", status: "passed", evidenceRef: "call_rfc9110_get" }] },
    });
    expect(rfcOk.openRisks).toEqual([]);

    // (e) Key-premise self-check conditioning guards entity-pair extrapolation & platform permanence claims
    const cond = renderConditioningBlock({ role: dev, mandate });
    expect(cond).toContain("never extrapolate a constraint written for pair A+B onto C+B");
    expect(cond).toContain("retention policy");
    expect(cond).toContain("do NOT overwrite formal target deliverable paths with tentative multi-option notes");
    store.close();
  });

  test("Review 1.2 (userQuestions): distinct numeric values, incompatible options, single-turn multi-node & ID-less group resume, and cross-window sessionB reply", async () => {
    // 1.2a Distinct numbers (1.5 vs 15) and incompatible options ([A,B] vs [V1,V2]) never collapse
    const distinctDedupe = dedupeWaitingQuestions([
      { nodeId: "n1", questions: ["默认间距改为 1.5 倍吗？"] },
      { nodeId: "n2", questions: ["默认间距改为 15 倍吗？"] },
    ]);
    expect(distinctDedupe.map((d) => `[${d.nodeIds.join(", ")}] ${d.question}`)).toEqual([
      "[n1] 默认间距改为 1.5 倍吗？",
      "[n2] 默认间距改为 15 倍吗？",
    ]);
    const diffOptsDedupe = dedupeWaitingQuestions([
      { nodeId: "n1", questions: ["选哪个版本？"], options: ["A", "B"] },
      { nodeId: "n2", questions: ["选哪个版本？"], options: ["V1", "V2"] },
    ]);
    expect(diffOptsDedupe.map((d) => `[${d.nodeIds.join(", ")}] ${d.question}`)).toEqual([
      "[n1] 选哪个版本？",
      "[n2] 选哪个版本？",
    ]);

    // 1.2b Distinct values Flow rejects blind ID-less single-reply approval
    const cwdDistinct = makeTmp();
    const { callFlow: callDistinct } = mountHost(cwdDistinct, async (ctx) => makeTurnHelper(ctx).submit("finished"));
    const startedDistinct = await callDistinct("start", {
      goal: "Confirm spacing settings",
      wait: true,
      nodes: [
        { id: "n1", kind: "human", dependsOn: [], human: { prompt: "默认间距改为 1.5 倍吗？", allowFreeText: true } },
        { id: "n2", kind: "human", dependsOn: [], human: { prompt: "默认间距改为 15 倍吗？", allowFreeText: true } },
        { id: "done", kind: "role", role: "dev", dependsOn: ["n1", "n2"] },
      ],
    });
    expect(startedDistinct.status).toBe("waiting_input");
    const blindIdless = await callDistinct("resume", { flowId: startedDistinct.flowId, message: "是", wait: true }, makeTranscriptCtx(cwdDistinct, "spacing", ["是"]));
    expect(blindIdless.resumed).toBe(false);
    expect(blindIdless.requiresNodeId).toBe(true);

    // 1.2c Incompatible options Flow keeps questions distinct and validates per-node option sets
    const cwdOpts = makeTmp();
    const { callFlow: callOpts } = mountHost(cwdOpts, async (ctx) => makeTurnHelper(ctx).submit("finished"));
    const startedOpts = await callOpts("start", {
      goal: "Select version per module",
      wait: true,
      nodes: [
        { id: "n1", kind: "human", dependsOn: [], human: { prompt: "选哪个版本？", options: ["A", "B"], allowFreeText: false, mode: "input" } },
        { id: "n2", kind: "human", dependsOn: [], human: { prompt: "选哪个版本？", options: ["V1", "V2"], allowFreeText: false, mode: "input" } },
        { id: "done", kind: "role", role: "dev", dependsOn: ["n1", "n2"] },
      ],
    });
    expect(startedOpts.status).toBe("waiting_input");
    const firstOption = makeTranscriptCtx(cwdOpts, "options", ["A"]);
    expect(await callOpts("resume", { flowId: startedOpts.flowId, message: "A", wait: true }, firstOption)).toMatchObject({ resumed: false, requiresNodeId: true });
    const rOpts1 = await callOpts("resume", { flowId: startedOpts.flowId, nodeId: "n1", message: "A", wait: true }, firstOption);
    expect(rOpts1.status).toBe("waiting_input");
    const rOpts2 = await callOpts("resume", { flowId: startedOpts.flowId, nodeId: "n2", message: "A", wait: true }, makeTranscriptCtx(cwdOpts, "options", ["A", "A"]));
    expect(rOpts2.resumed).toBe(false);
    expect(rOpts2.invalidReply).toBe(true);

    // 1.2d Single transcript: 1 user reply ("中文") unlocks BOTH sequential r1(n1)+r2(n2) AND blocks newly spawned downstream n3 until next user turn
    const cwdSeq = makeTmp();
    const { callFlow: callSeq } = mountHost(cwdSeq, async (ctx) => makeTurnHelper(ctx).submit("finished"));
    const ctxTurn1 = makeTranscriptCtx(cwdSeq, "session-single", ["启动多语言构建"]);
    const startedSeq = await callSeq("start", {
      goal: "Configure docs language",
      wait: true,
      nodes: [
        { id: "n1", kind: "human", dependsOn: [], human: { prompt: "使用哪种语言？", allowFreeText: true } },
        { id: "n2", kind: "human", dependsOn: [], human: { prompt: "使用哪种语言?", allowFreeText: true } },
        { id: "n3", kind: "human", dependsOn: ["n1", "n2"], human: { prompt: "是否同时导出 PDF？", allowFreeText: true } },
        { id: "done", kind: "role", role: "dev", dependsOn: ["n3"] },
      ],
    }, ctxTurn1);
    expect(startedSeq.status).toBe("waiting_input");
    const ctxTurn2 = makeTranscriptCtx(cwdSeq, "session-single", ["启动多语言构建", "中文"]);
    const seqR1 = await callSeq("resume", { flowId: startedSeq.flowId, nodeId: "n1", message: "中文", wait: true }, ctxTurn2);
    expect(seqR1.status).toBe("waiting_input");
    const seqR2 = await callSeq("resume", { flowId: startedSeq.flowId, nodeId: "n2", message: "中文", wait: true }, ctxTurn2);
    expect(seqR2.status).toBe("waiting_input"); // Now paused at downstream n3!
    // Attempting to auto-answer newly spawned n3 in the SAME user turn must block!
    const prematureN3 = await callSeq("resume", { flowId: startedSeq.flowId, nodeId: "n3", message: "是", wait: true }, ctxTurn2);
    expect(prematureN3.resumed).toBe(false);
    expect(prematureN3.awaitingUserReply).toBe(true);
    // Next user message unlocks n3 -> completed
    const ctxTurn3 = makeTranscriptCtx(cwdSeq, "session-single", ["启动多语言构建", "中文", "导出 PDF"]);
    const seqR3 = await callSeq("resume", { flowId: startedSeq.flowId, nodeId: "n3", message: "导出 PDF", wait: true }, ctxTurn3);
    expect(seqR3.status).toBe("completed");

    // 1.2e Single-call ID-less resume on compatible group + Cross-window (Window A count=6 -> Window B count=2)
    const cwdTwoWin = makeTmp();
    const { callFlow: callTwoWin } = mountHost(cwdTwoWin, async (ctx) => makeTurnHelper(ctx).submit("finished"));
    const winACtx = makeTranscriptCtx(cwdTwoWin, "session-A", ["m1", "m2", "m3", "m4", "m5", "启动任务"]);
    const startedTwoWin = await callTwoWin("start", {
      goal: "Cross-window language answer",
      wait: true,
      nodes: [
        { id: "n1", kind: "human", dependsOn: [], human: { prompt: "使用哪种语言？", allowFreeText: true } },
        { id: "n2", kind: "human", dependsOn: [], human: { prompt: "使用哪种语言?", allowFreeText: true } },
        { id: "done", kind: "role", role: "dev", dependsOn: ["n1", "n2"] },
      ],
    }, winACtx);
    expect(startedTwoWin.status).toBe("waiting_input");
    // Window B with 0 user messages is blocked
    const winBEmpty = makeTranscriptCtx(cwdTwoWin, "session-B", []);
    expect(await callTwoWin("resume", { flowId: startedTwoWin.flowId, message: "中文", wait: true }, winBEmpty)).toMatchObject({
      resumed: false, awaitingUserReply: true,
    });
    // Window B with 2 user messages (count=2 < Window A's 6) succeeds in ONE ID-less group resume call!
    const afterQuestion = Date.now() + 1;
    using clock = spyOn(Date, "now").mockReturnValue(afterQuestion);
    const winBReply = makeTranscriptCtx(cwdTwoWin, "session-B", ["查看进度", "中文"]);
    const winBDone = await callTwoWin("resume", { flowId: startedTwoWin.flowId, message: "中文", wait: true }, winBReply);
    expect(winBDone.status).toBe("completed");
  });

  test("Review 1.3 (warmContext & parallelJoin): warm delta sync without stacking + fan-in multi-branch externalSources & attribution", async () => {
    const cwd = makeTmp();
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "no-global") });
    const dev = roles.get("dev")!;
    const mandate = store.upsertMandate({ goal: "Evaluate archival strategy", acceptance: [] });

    // 1.3a Warm session delta sync delivers new verificationPlan & falsified hypothesis once without stacking
    const dummyHandle = {
      key: "flow-1::dev", roleId: "dev", modelKey: "inherit",
      session: { sessionId: "warm-1", prompt: async () => {}, abort: async () => {}, dispose: async () => {} },
      unsubscribe: () => {}, lastUsedAt: Date.now(), turnCount: 1,
    } as unknown as WarmSessionHandle;
    const baseStepCtx = {
      cwd, store, role: dev, mandate, epistemicItems: store.listEpistemicItems(mandate.id),
      upstreamHandoff: null, stageId: "s1", toTarget: "user" as const,
      conditioningPrompt: "", taskPrompt: "",
      beforeSnapshot: new Map(), beforeConfigSnapshot: new Map(),
    } as RoleStepContext;
    recordWarmConditioningBaseline(dummyHandle, baseStepCtx);
    store.addEpistemicItem({
      mandateId: mandate.id, kind: "inquiry", status: "open",
      statement: "Does Zenodo allow file withdrawal while keeping tombstone DOI?",
      verificationPlan: "Read https://about.zenodo.org/policies/ retention & withdrawal clause",
    });
    store.addEpistemicItem({
      mandateId: mandate.id, kind: "hypothesis", status: "falsified",
      statement: "All DOI-minted files are permanently immutable and non-withdrawable",
      evidenceRef: "https://about.zenodo.org/policies/",
    });
    const updatedStepCtx = { ...baseStepCtx, epistemicItems: store.listEpistemicItems(mandate.id) };
    const delta1 = syncWarmConditioningDelta(dummyHandle, updatedStepCtx);
    expect(delta1).toContain("[plan: Read https://about.zenodo.org/policies/ retention & withdrawal clause]");
    expect(delta1).toContain("(hypothesis, falsified) All DOI-minted files are permanently immutable");
    // Second sync with unchanged state produces null (zero duplicate stacking!)
    expect(syncWarmConditioningDelta(dummyHandle, updatedStepCtx)).toBeNull();
    store.close();

    // 1.3b Fan-in parallel join receives ALL upstream branches' externalSources & [from <nodeId>] attribution
    const cwdJoin = makeTmp();
    let joinConditioning = "";
    let joinUpstreamSources: string[] = [];
    const { callFlow: callJoin } = mountHost(cwdJoin, async (ctx) => {
      const t = makeTurnHelper(ctx);
      if (ctx.nodeId === "origin") {
        t.tracker.recordToolExecutionEnd(ctx.cwd, {
          toolCallId: "call_png", toolName: "read", args: { path: "https://www.w3.org/TR/2025/REC-png-3-20250624/" },
          output: "PNG Third Edition normative text ".repeat(45),
        });
        return t.submit("PNG branch summary", {
          verifiedFacts: [{ claim: "PNG Table 1 priority", evidenceRef: "https://www.w3.org/TR/2025/REC-png-3-20250624/" }],
        });
      }
      if (ctx.nodeId === "rules") {
        t.tracker.recordToolExecutionEnd(ctx.cwd, {
          toolCallId: "call_rfc", toolName: "read", args: { path: "https://www.rfc-editor.org/rfc/rfc9110.txt" },
          output: "RFC 9110 HTTP Semantics normative text ".repeat(45),
        });
        return t.submit("RFC branch summary", {
          verifiedFacts: [{ claim: "RFC 9110 caching rules", evidenceRef: "https://www.rfc-editor.org/rfc/rfc9110.txt" }],
        });
      }
      joinConditioning = renderConditioningBlock({
        role: ctx.role, mandate: ctx.mandate,
        upstreamHandoff: ctx.upstreamHandoff, upstreamHandoffs: ctx.upstreamHandoffs,
      });
      joinUpstreamSources = (ctx.upstreamHandoffs ?? []).flatMap((h) => (h.externalSources ?? []).map((s) => s.url));
      t.write("merged.md", "# Combined Report\n");
      return t.submit("Joined both branches");
    });
    const joinRes = await callJoin("start", {
      goal: "Synthesize PNG and RFC standards into merged.md",
      wait: true,
      nodes: [
        { id: "origin", kind: "role", role: "planner", dependsOn: [] },
        { id: "rules", kind: "role", role: "planner", dependsOn: [] },
        { id: "join", kind: "role", role: "dev", dependsOn: ["origin", "rules"] },
      ],
    });
    expect(joinRes.status).toBe("completed");
    expect(joinUpstreamSources).toEqual([
      "https://www.w3.org/TR/2025/REC-png-3-20250624/",
      "https://www.rfc-editor.org/rfc/rfc9110.txt",
    ]);
    expect(joinConditioning).toContain("https://www.w3.org/TR/2025/REC-png-3-20250624");
    expect(joinConditioning).toContain("https://www.rfc-editor.org/rfc/rfc9110.txt");
    expect(joinConditioning).toContain("### Branch 1: origin");
    expect(joinConditioning).toContain("### Branch 2: rules");
  });

  test("Review 2.1 (goalRevision): mid-flight Jan->Feb root invalidation, mandateRev epistemic isolation, and SHA-attested reuseNodeIds", async () => {
    // 2.1a Mid-flight steer from January (10) -> February (20) invalidates upstream extract & isolates late rev-1 epistemic facts
    const cwd = makeTmp();
    writeFileSync(path.join(cwd, "January.txt"), "10\n", "utf8");
    writeFileSync(path.join(cwd, "February.txt"), "20\n", "utf8");
    let steered = false;
    let rev2PublishEpistemic: string[] = [];
    let extractRuns = 0;
    let lateFactRev: number | null = null;
    let hostRef!: ReturnType<typeof mountHost>;
    hostRef = mountHost(cwd, async (ctx) => {
      const t = makeTurnHelper(ctx);
      if (ctx.nodeId === "extract") {
        extractRuns += 1;
        const month = ctx.mandate.goal.includes("February") ? "February" : "January";
        const val = t.read(`${month}.txt`).trim();
        t.write("subtotal.txt", `${val}\n`);
        return t.submit(`${month}=${val}`);
      }
      if (!steered) {
        steered = true;
        await hostRef.callFlow("steer", {
          flowId: ctx.flowId,
          goal: "Use the February ledger to report the total in final.txt",
          message: "Switch report to February",
          acceptance: ["final.txt"],
        }, makeTranscriptCtx(cwd, "ledger", ["Switch report to February"]));
        const mandateTool = buildStageCompanionTools({}, ctx, DEFAULT_ENHANCE_SETTINGS).find((tl) => tl.name === "enhance_mandate")!;
        const lateFactRaw = await mandateTool.execute("late-fact", {
          action: "add_item",
          kind: "fact",
          status: "verified",
          statement: "Report total for this order is 10",
          evidenceRef: "January.txt:1",
        });
        const lateFactParsed = JSON.parse(lateFactRaw.content[0].text);
        lateFactRev = lateFactParsed.item?.mandateRev ?? null;
      }
      if (ctx.mandate.rev === 2) {
        rev2PublishEpistemic = ctx.epistemicItems.map((i) => i.statement);
      }
      const sub = t.read("subtotal.txt").trim();
      t.write("final.txt", `${sub}\n`);
      return t.submit(`Published ${sub}`);
    });
    const revRes = await hostRef.callFlow("start", {
      goal: "Use the January ledger to report the total in final.txt",
      acceptance: ["final.txt"],
      wait: true,
      nodes: [
        { id: "extract", kind: "role", role: "dev", dependsOn: [], workspace: "inherit" },
        { id: "publish", kind: "role", role: "dev", dependsOn: ["extract"], workspace: "inherit" },
      ],
    });
    expect(revRes.status).toBe("completed");
    expect(extractRuns).toBe(2);
    expect(lateFactRev as number | null).toBe(1);
    expect(readFileSync(path.join(cwd, "final.txt"), "utf8").trim()).toBe("20");
    expect(rev2PublishEpistemic).not.toContain("Report total for this order is 10");

    // 2.1b Formatting-only steer with reuseNodeIds=["extract"] + reuseReason skips re-running extract when SHA matches
    const cwdReuse = makeTmp();
    writeFileSync(path.join(cwdReuse, "January.txt"), "10\n", "utf8");
    let reuseSteered = false;
    let reuseExtractRuns = 0;
    let reuseHost!: ReturnType<typeof mountHost>;
    reuseHost = mountHost(cwdReuse, async (ctx) => {
      const t = makeTurnHelper(ctx);
      if (ctx.nodeId === "extract") {
        reuseExtractRuns += 1;
        const val = t.read("January.txt").trim();
        t.write("subtotal.txt", `${val}\n`);
        return t.submit(`January=${val}`);
      }
      if (!reuseSteered) {
        reuseSteered = true;
        await reuseHost.callFlow("steer", {
          flowId: ctx.flowId,
          goal: "Use the January ledger to report the total in final.txt with USD prefix",
          message: "Format as USD",
          acceptance: ["final.txt"],
          reuseNodeIds: ["extract"],
          reuseReason: "Same January ledger; formatting change only",
        }, makeTranscriptCtx(cwdReuse, "format", ["Format as USD"]));
      }
      const sub = t.read("subtotal.txt").trim();
      t.write("final.txt", ctx.mandate.goal.includes("USD") ? `USD ${sub}\n` : `${sub}\n`);
      return t.submit(`Published ${sub}`);
    });
    const reuseRes = await reuseHost.callFlow("start", {
      goal: "Use the January ledger to report the total in final.txt",
      acceptance: ["final.txt"],
      wait: true,
      nodes: [
        { id: "extract", kind: "role", role: "dev", dependsOn: [], workspace: "inherit" },
        { id: "publish", kind: "role", role: "dev", dependsOn: ["extract"], workspace: "inherit" },
      ],
    });
    expect(reuseRes.status).toBe("completed");
    expect(reuseExtractRuns).toBe(1);
    expect(readFileSync(path.join(cwdReuse, "final.txt"), "utf8").trim()).toBe("USD 10");
  });

  test("Review 2.2 (inputVersion & parallelChecks): inputDigests drift reopens passed checks, and sibling verifiers preserve failure order-independently", async () => {
    // 2.2a Input drift on rates.txt reopens passed check across start, status, and verifyFromFlowId until recomputed
    const cwd = makeTmp();
    writeFileSync(path.join(cwd, "qty.txt"), "2\n", "utf8");
    writeFileSync(path.join(cwd, "rates.txt"), "10\n", "utf8");
    let recomputeMode = false;
    const { callFlow } = mountHost(cwd, async (ctx) => {
      const t = makeTurnHelper(ctx);
      if (ctx.nodeId === "bill") {
        const q = Number(t.read("qty.txt").trim());
        const r = Number(t.read("rates.txt").trim());
        t.write("total.txt", `${q * r}\n`);
        t.read("total.txt");
        return t.submit("Computed total", {
          checks: [{ id: "rate-total-match", status: "passed", artifactPath: "total.txt", evidenceRef: "total.txt:1" }],
        });
      }
      if (ctx.nodeId === "bump-rate") {
        t.write("rates.txt", "20\n");
        return t.submit("Updated unit rate to 20");
      }
      if (!recomputeMode) {
        t.read("total.txt");
        return t.submit("Inspected drifted package without recomputing");
      }
      const q = Number(t.read("qty.txt").trim());
      const r = Number(t.read("rates.txt").trim());
      t.write("total.txt", `${q * r}\n`);
      t.read("total.txt");
      return t.submit("Recomputed total with new rate", {
        checks: [{ id: "rate-total-match", status: "passed", artifactPath: "total.txt", evidenceRef: "total.txt:1" }],
      });
    });
    const drifted = await callFlow("start", {
      goal: "Compute invoice total from qty.txt and rates.txt",
      wait: true,
      nodes: [
        { id: "bill", kind: "role", role: "dev", dependsOn: [], workspace: "inherit" },
        { id: "bump-rate", kind: "role", role: "dev", dependsOn: ["bill"], workspace: "inherit" },
      ],
    });
    expect(drifted.deliveryState).toBe("pending_verification");
    const st = await callFlow("status", { flowId: drifted.flowId });
    expect(st.deliveryState).toBe("pending_verification");

    // Follow-up without recomputing still reports pending_verification
    const stillDrifted = await callFlow("start", {
      roles: ["dev"],
      verifyFromFlowId: drifted.flowId,
      wait: true,
    });
    expect(stillDrifted.deliveryState).toBe("pending_verification");

    // Follow-up that recomputes total.txt with new rate closes pending_verification!
    recomputeMode = true;
    const recomputed = await callFlow("start", {
      roles: ["dev"],
      verifyFromFlowId: drifted.flowId,
      wait: true,
    });
    expect(recomputed.status).toBe("completed");
    expect(recomputed.deliveryState).toBeUndefined();
    expect((await callFlow("status", { flowId: recomputed.flowId })).deliveryState).toBeUndefined();
    expect(readFileSync(path.join(cwd, "total.txt"), "utf8").trim()).toBe("40");

    // 2.2b Order-independent sibling checks (strict failed + local passed on same artifact SHA) + explicit supersedesCheckId closure
    const art = { path: "amount.txt", sha256: "abc123", byteSize: 6, role: "changed" as const };
    const baseEnv = {
      mandateId: "m1", mandateRev: 1, parentHandoffId: null, toTarget: "user" as const,
      verdict: "ready" as const, summary: "checked", artifacts: [art], verifiedFacts: [], openRisks: [],
      feedbackForUpstream: null, observedUsage: null, createdAt: new Date().toISOString(),
    };
    const strictFail: HandoffEnvelope = {
      ...baseEnv, id: "h-strict", fromRole: "qa", nodeId: "strict",
      verificationScope: { checked: ["import"], checks: [{ id: "import", status: "failed", artifactPath: "amount.txt", detail: "Number('1,200') is NaN" }] },
    };
    const localPass: HandoffEnvelope = {
      ...baseEnv, id: "h-local", fromRole: "reviewer", nodeId: "local",
      verificationScope: { checked: ["import"], checks: [{ id: "import", status: "passed", artifactPath: "amount.txt" }] },
    };
    expect(aggregatePendingVerification([strictFail, localPass]).failedChecks).toHaveLength(1);
    expect(aggregatePendingVerification([localPass, strictFail]).failedChecks).toHaveLength(1);

    // Explicit rework check targeting strict via supersedesCheckId closes the failed check
    const strictReworkPass: HandoffEnvelope = {
      ...baseEnv, id: "h-strict-fix", fromRole: "qa", nodeId: "strict",
      verificationScope: { checked: ["import"], checks: [{ id: "import", status: "passed", artifactPath: "amount.txt", supersedesCheckId: "import" }] },
    };
    expect(aggregatePendingVerification([strictFail, localPass, strictReworkPass]).failedChecks).toHaveLength(0);
  });

  test("Review 2.3 & 2.4 (jobs & planEntry): pre-PID cancel race, glob+mandateRev idempotency conflict vs cp destination replay, and live patch on roles:['dev']", async () => {
    const cwdJobs = makeTmp();
    const storeA = new EnhanceStore(path.join(cwdJobs, ".omp-enhance", "state.sqlite"));
    const storeB = new EnhanceStore(path.join(cwdJobs, ".omp-enhance", "state.sqlite"));
    const waitJob = async (jobId: string) => {
      for (let i = 0; i < 120; i++) {
        const j = reconcileSingleJob(storeA, jobId);
        if (j && j.status !== "running") return j.status;
        await Bun.sleep(25);
      }
      throw new Error(`Job ${jobId} timed out`);
    };

    // 2.3a Cancel during pre-PID reservation (pid === 0) wins; child marker file is never written
    mkdirSync(path.join(cwdJobs, "inputs"), { recursive: true });
    writeFileSync(path.join(cwdJobs, "inputs", "a.txt"), "blue\n", "utf8");
    writeFileSync(path.join(cwdJobs, "raw_source.txt"), "const-data\n", "utf8");
    const m = storeA.upsertMandate({ goal: "Copy blue inputs", acceptance: [] });

    const markerPath = path.join(cwdJobs, "cancel-marker.txt");
    let cancelAck = "";
    let reservedPidSeen = -1;
    const raceJob = startBackgroundJob({
      store: storeA,
      cwd: cwdJobs,
      mandateId: m.id,
      idempotencyKey: "race-cancel",
      command: "cp raw_source.txt cancel-marker.txt",
      onBeforePidSave() {
        const reserved = storeB.listJobs("running", 0).find((j) => j.idempotencyKey === "race-cancel")!;
        reservedPidSeen = reserved.pid;
        cancelAck = cancelJob(storeB, reserved.jobId).status;
      },
    });
    const raceFinal = await waitJob(raceJob.jobId);
    expect(reservedPidSeen).toBe(0);
    expect(cancelAck).toBe("cancelled");
    expect(raceJob.status).toBe("cancelled");
    expect(raceFinal).toBe("cancelled");
    expect(existsSync(markerPath)).toBe(false);

    // 2.3b Glob inputs + mandateRev participate in inputDigest; positional cp destination is NOT treated as an input
    const globJob1 = startBackgroundJob({
      store: storeA, cwd: cwdJobs, mandateId: m.id,
      idempotencyKey: "glob-copy", command: "cat inputs/*.txt > merged.txt",
    });
    await waitJob(globJob1.jobId);
    expect(readFileSync(path.join(cwdJobs, "merged.txt"), "utf8").trim()).toBe("blue");

    // Mutate globbed input + revise mandate -> same idempotencyKey MUST conflict instead of returning stale blue job!
    writeFileSync(path.join(cwdJobs, "inputs", "a.txt"), "red\n", "utf8");
    storeA.reviseMandate({ mandateId: m.id, goal: "Copy red inputs" });
    expect(() => startBackgroundJob({
      store: storeA, cwd: cwdJobs, mandateId: m.id,
      idempotencyKey: "glob-copy", command: "cat inputs/*.txt > merged.txt",
    })).toThrow(JobIdempotencyConflictError);

    // Ordinary `cp raw_source.txt positional.txt` creating positional.txt replays cleanly when raw_source.txt is unchanged
    const cpJob1 = startBackgroundJob({
      store: storeA, cwd: cwdJobs, mandateId: m.id,
      idempotencyKey: "cp-source", command: "cp raw_source.txt positional.txt",
    });
    await waitJob(cpJob1.jobId);
    expect(existsSync(path.join(cwdJobs, "positional.txt"))).toBe(true);
    const cpJob2 = startBackgroundJob({
      store: storeA, cwd: cwdJobs, mandateId: m.id,
      idempotencyKey: "cp-source", command: "cp raw_source.txt positional.txt",
    });
    expect(cpJob2.jobId).toBe(cpJob1.jobId);
    expect(cpJob2.reused).toBe(true);
    storeA.close();
    storeB.close();

    // 2.4 Shorthand `roles: ["dev"]` compiles to a 1-node live Graph so mid-flight `patch` succeeds identically to `nodes`
    const cwdPatch = makeTmp();
    const executedNodes: string[] = [];
    let patchedOnce = false;
    let patchHost!: ReturnType<typeof mountHost>;
    patchHost = mountHost(cwdPatch, async (ctx) => {
      const t = makeTurnHelper(ctx);
      executedNodes.push(ctx.nodeId ?? ctx.role.id);
      if (ctx.nodeId === "dev" && !patchedOnce) {
        patchedOnce = true;
        t.write("inventory.md", "# Inventory\n");
        const pRes = await patchHost.callFlow("patch", {
          flowId: ctx.flowId,
          patch: {
            addNodes: [{ id: "reviewer", kind: "role", role: "reviewer", dependsOn: ["dev"] }],
          },
        });
        expect(pRes.patched).toBe(true);
        return t.submit("Wrote inventory.md");
      }
      t.read("inventory.md");
      return t.submit("Independently reviewed inventory.md");
    });
    const shorthandRes = await patchHost.callFlow("start", {
      goal: "Create and review inventory.md",
      roles: ["dev"],
      wait: true,
    });
    expect(shorthandRes.status).toBe("completed");
    expect(executedNodes).toEqual(["dev", "reviewer"]);
  });

  test("Review 3.1 & 3.2 (parallel shared-workspace scope + 'book/' glob + first-hop start fidelity for nonGoals & verbatim userPrompt)", async () => {
    // 3.1 Trailing-slash directory globs + parallel non-git shared-workspace Flow
    expect(matchesGlobList("book/ledger.md", ["book/"])).toBe(true);
    expect(matchesGlobList("floor/count.md", ["book/"])).toBe(false);
    expect(globScopesMayOverlap(["book/"], ["floor/"])).toBe(false);

    const cwdFork = makeTmp();
    let releaseBoth!: () => void;
    const barrier = new Promise<void>((r) => { releaseBoth = r; });
    let arrived = 0;
    const { callFlow: callFork } = mountHost(cwdFork, async (ctx) => {
      const t = makeTurnHelper(ctx);
      if (ctx.nodeId === "book" || ctx.nodeId === "floor") {
        t.write(`${ctx.nodeId}/calc.md`, `${ctx.nodeId}=ok\n`);
        arrived += 1;
        if (arrived === 2) releaseBoth();
        await barrier;
        return t.submit(`Computed ${ctx.nodeId}`);
      }
      const b = t.read("book/calc.md").trim();
      const f = t.read("floor/calc.md").trim();
      t.write("reconciliation.md", `${b}\n${f}\n`);
      return t.submit("Reconciled both branches");
    });
    const forkRes = await callFork("start", {
      goal: "Independent book and floor reconciliation",
      wait: true,
      nodes: [
        { id: "book", kind: "role", role: "dev", dependsOn: [], workspace: "inherit", writableScope: ["book/"] },
        { id: "floor", kind: "role", role: "dev", dependsOn: [], workspace: "inherit", writableScope: ["floor/"] },
        { id: "join", kind: "role", role: "dev", dependsOn: ["book", "floor"], workspace: "inherit", writableScope: ["reconciliation.md"] },
      ],
    });
    expect(forkRes.status).toBe("completed");
    expect(existsSync(path.join(cwdFork, "reconciliation.md"))).toBe(true);

    // 3.1b True cross-scope write (`book` writing into `floor/`) is strictly caught as `violation`
    const cwdCross = makeTmp();
    const { callFlow: callCross } = mountHost(cwdCross, async (ctx) => {
      const t = makeTurnHelper(ctx);
      if (ctx.nodeId === "book") {
        t.write("floor/tampered.md", "crossed scope!\n");
        return t.submit("Crossed into floor/");
      }
      t.write("floor/calc.md", "ok\n");
      return t.submit("Floor ok");
    });
    const crossRes = await callCross("start", {
      goal: "Detect cross-scope write violation",
      wait: true,
      nodes: [
        { id: "book", kind: "role", role: "dev", dependsOn: [], workspace: "inherit", writableScope: ["book/"] },
        { id: "floor", kind: "role", role: "dev", dependsOn: ["book"], workspace: "inherit", writableScope: ["floor/"] },
      ],
    });
    expect(crossRes.status).not.toBe("completed");

    // 3.2a First-hop `nonGoals` on `start` merges into Mandate constraints
    const cwdNonGoals = makeTmp();
    let workerConstraints: string[] = [];
    const { callFlow: callNg } = mountHost(cwdNonGoals, async (ctx) => {
      workerConstraints = [...ctx.mandate.constraints];
      const t = makeTurnHelper(ctx);
      t.write("handover.md", "A-11\n");
      return t.submit("Generated handover excluding Group B");
    });
    const ngCtx = makeTranscriptCtx(cwdNonGoals, "s-ng", ["整理未结工单到 handover.md；排除 B 组，B 组由另一个班组接。"]);
    const ngRes = await callNg("start", {
      goal: "整理未结工单到 handover.md。",
      acceptance: ["交付 handover.md"],
      nonGoals: ["排除 B 组"],
      roles: ["dev"],
      wait: true,
    }, ngCtx);
    expect(ngRes.status).toBe("completed");
    expect(workerConstraints).toContain("Non-goal: 排除 B 组");

    // 3.2b Lossy coordinator paraphrase omitting `owners.tsv` still exposes verbatim userPrompt to worker AND catches missing `owners.tsv`!
    const cwdLossy = makeTmp();
    let workerConditioning = "";
    const { callFlow: callLossy } = mountHost(cwdLossy, async (ctx) => {
      workerConditioning = renderConditioningBlock({ role: ctx.role, mandate: ctx.mandate });
      const t = makeTurnHelper(ctx);
      t.write("handover.md", "T1 Yu\n");
      return t.submit("Only wrote handover.md");
    });
    const lossyCtx = makeTranscriptCtx(cwdLossy, "s-lossy", ["请把未结工单整理到 handover.md；另交 owners.tsv 供排班表导入。"]);
    const lossyRes = await callLossy("start", {
      goal: "生成工单交接 handover.md。",
      acceptance: ["交付 handover.md"],
      roles: ["dev"],
      wait: true,
    }, lossyCtx);
    expect(workerConditioning).toContain("owners.tsv");
    expect(lossyRes.status).not.toBe("completed");
    expect(JSON.stringify(lossyRes)).toContain("owners.tsv");
  });

  test("Review 3.3 & 3.4 (unified consultation metadata, Consultable Specialists, subagent/consultation evidenceRef, OOB line hint, worktree landed ref & grader)", async () => {
    const cwd = makeTmp();
    // Create a custom project specialist with multi-phase workflow & required artifact gate
    const customDir = path.join(cwd, ".omp", "roles");
    const createdRole = scaffoldRoleFile({ id: "stock-auditor", description: "Independent stock reconciliation specialist", targetDir: customDir });
    const rawRoleYaml = readFileSync(createdRole.filePath, "utf8");
    writeFileSync(createdRole.filePath, `${rawRoleYaml}\nexit:\n  require_tool_evidence: true\n  required_artifacts:\n    - audit.json\n  criteria:\n    - Produce audit.json\nworkflow:\n  max_repair_rounds: 0\n  phases:\n    - id: calculate\n      brief: Produce audit.json\n      exit_artifacts:\n        - audit.json\n`, "utf8");

    const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "no-global"), isProjectTrusted: true });
    const dev = roles.get("dev")!;
    const auditor = roles.get("stock-auditor")!;

    // 3.3a Worker conditioning lists custom specialist `stock-auditor` under Consultable Specialists, excludes `coordinator`, and shows Downstream Planned Verification
    const workerCond = renderConditioningBlock({
      role: dev,
      availableRoles: [...roles.values()],
      downstreamObligations: ["reviewer (node=audit): Independent blind verification of handover.md"],
    });
    expect(workerCond).toContain("## Consultable Specialists");
    expect(workerCond).toContain("stock-auditor");
    expect(workerCond).not.toContain("- coordinator (");
    expect(workerCond).toContain("## Downstream Planned Verification");
    expect(workerCond).toContain("reviewer (node=audit)");

    // 3.3b Unified consultation payload shape matches between nested child consultation and foreground consultation
    const dummyEnv = { id: "h-adv", fromRole: "stock-auditor", verdict: "ready" } as HandoffEnvelope;
    const dummyRec: ConsultationRecord = {
      targetRole: "stock-auditor", verdict: "ready", inspectedPaths: ["count.md"],
      handoffId: "h-adv", returnedAt: new Date().toISOString(),
    };
    const childPayload = formatConsultationResultPayload({
      envelope: dummyEnv,
      delegated: { ok: true, envelope: dummyEnv, modelLabel: "deepseek-flash:max" },
      consultation: dummyRec,
      targetRole: auditor,
    });
    expect(childPayload).toMatchObject({
      consultationOnly: true,
      deliveryScope: "advisory_consultation",
      workflowGatesBypassed: true,
      exitGatesBypassed: true,
    });
    expect(String(childPayload.advisoryNotice)).toContain("bypassed its multi-phase workflow");

    writeFileSync(path.join(cwd, "count.md"), "2\n", "utf8");
    let writeFormalAudit = false;
    const { callFlow, callHandoff } = mountHost(cwd, async (ctx) => {
      const t = makeTurnHelper(ctx);
      t.read("count.md");
      if (writeFormalAudit && !ctx.isConsultation) {
        t.write("audit.json", "{\"verified\":true}\n");
      }
      try {
        return t.submit("Audit turn complete");
      } catch (err) {
        return t.submit(`Blocked: ${(err as Error).message}`, { verdict: "blocked" });
      }
    });
    const devSessionCtx = {
      cwd,
      hasUI: false,
      sessionManager: {
        getSessionId: () => "fg-dev-session",
        getBranch: () => [{ id: "role-ov-1", type: "custom", customType: "omp-enhance-role", data: { roleId: "dev" } }],
      },
    };
    const fgStore = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    fgStore.upsertMandate({ goal: "Quick stock check", sessionId: "fg-dev-session" });
    fgStore.close();
    const fgConsult = await callHandoff({
      toTarget: "stock-auditor",
      delegateNow: true,
      verdict: "ready",
      summary: "Ask stock-auditor for quick opinion",
    }, devSessionCtx);
    expect(fgConsult).toMatchObject({
      consultationOnly: true,
      deliveryScope: "advisory_consultation",
      workflowGatesBypassed: true,
      exitGatesBypassed: true,
    });
    // Formal Flow on `stock-auditor` without `audit.json` MUST block, and with `audit.json` MUST complete!
    const formalBlocked = await callFlow("start", {
      goal: "Run formal stock audit",
      roles: ["stock-auditor"],
      wait: true,
    });
    expect(formalBlocked.status).toBe("blocked");
    expect(JSON.stringify(formalBlocked)).toContain("audit.json");

    writeFormalAudit = true;
    const formalValid = await callFlow("start", {
      goal: "Run formal stock audit with artifact",
      roles: ["stock-auditor"],
      wait: true,
    });
    expect(formalValid.status).toBe("completed");

    // 3.4a Native subagent (`task:scout`) & consultation (`@vision` / `handoffId`) refs accepted + actionable line-count OOB error on 1-line count.md
    writeFileSync(path.join(cwd, "count.md"), "2\n", "utf8");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const mandate = store.upsertMandate({ goal: "Count attendance", acceptance: ["count.md"] });
    const tracker = new TurnTracker();
    tracker.beginTurn(cwd, false);
    tracker.recordToolExecutionEnd(cwd, {
      toolCallId: "call_task_scout",
      toolName: "task",
      args: { agent: "scout", prompt: "Count attendance from roster.csv" },
      output: "task_id: sub_9981\nIndependent count = 2",
      details: { agent: "scout", taskId: "sub_9981" },
    });
    tracker.recordToolExecutionEnd(cwd, {
      toolCallId: "call_write_count",
      toolName: "write",
      args: { path: "count.md" },
      output: "ok",
    });
    const consultVision: ConsultationRecord = {
      targetRole: "vision", verdict: "ready",
      handoffId: "ho_vision_42", returnedAt: new Date().toISOString(), inspectedPaths: ["count.md"],
    };
    // Out-of-bounds line range `count.md:1-30` on 1-line file gives exact line count hint!
    expect(() => createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Counted",
      artifactPaths: ["count.md"], observedCalls: tracker.getObservedCalls(), consultations: [consultVision],
      verificationScope: { checked: ["count-md"], checks: [{ id: "count-md", status: "passed", evidenceRef: "count.md:1-30" }] },
    })).toThrow(/out-of-bounds line 1-30 exceeds "count\.md" \(1 line\)/);

    // Subagent role ref (`task:scout`), taskId (`sub_9981`), consultation role (`@vision`), and consultation handoffId (`ho_vision_42`) all pass!
    const validEnv = createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Counted and cross-checked",
      artifactPaths: ["count.md"], observedCalls: tracker.getObservedCalls(), consultations: [consultVision],
      verifiedFacts: [
        { claim: "Independent scout recount confirmed 2", evidenceRef: "task:scout" },
        { claim: "Subagent receipt sub_9981 matched", evidenceRef: "sub_9981" },
        { claim: "Vision consultation confirmed single cell", evidenceRef: "@vision" },
      ],
      verificationScope: {
        checked: ["count-md", "vision-check"],
        checks: [
          { id: "count-md", status: "passed", artifactPath: "count.md", evidenceRef: "count.md:1-1" },
          { id: "vision-check", status: "passed", evidenceRef: "ho_vision_42" },
        ],
      },
    });
    expect(validEnv.verdict).toBe("ready");

    // 3.4b `enrichAuthoritativeFlowPayload` emits authoritative `userFacingStatusSummary` for pending_verification
    const pendingEnv: HandoffEnvelope = {
      ...validEnv,
      id: "ho-pending",
      verificationScope: { checked: [], unchecked: ["Real upstream shift tool integration not yet run"] },
    };
    const fakeWs = {
      cwd, store, room: { getSnapshot: () => ({ flowId: "f-sum", mandateId: mandate.id, status: "completed", stages: [] }) },
    } as any;
    const enriched = enrichAuthoritativeFlowPayload(fakeWs, { status: "completed", finalEnvelope: pendingEnv });
    expect(enriched.deliveryState).toBe("pending_verification");
    expect(String(enriched.userFacingStatusSummary)).toContain("pending_verification");
    store.close();

    // 3.4c Git worktree `prepareNodeWorktree` defaults to `refs/omp-enhance/<flowId>/landed` when present, and cleans up cleanly
    const gitDir = makeTmp("omp-p32-git-");
    execFileSync("git", ["init"], { cwd: gitDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: gitDir, stdio: "ignore" });
    writeFileSync(path.join(gitDir, "README.md"), "v1\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: gitDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "v1"], { cwd: gitDir, stdio: "ignore" });
    const wtMgr = createGitWorktreeManager();
    // Capture baseRef at v1, then create a landed commit v2 and point refs/omp-enhance/flow-wt/landed to v2
    const initWt = await wtMgr.prepareNodeWorktree({ cwd: gitDir, flowId: "flow-wt", nodeId: "w1" });
    writeFileSync(path.join(initWt.worktreePath, "landed.txt"), "from-wave-1\n", "utf8");
    const wave1Ref = await wtMgr.commitNodeWorktree({ worktreePath: initWt.worktreePath, flowId: "flow-wt", nodeId: "w1", summary: "wave1" });
    const wave1Sha = execFileSync("git", ["rev-parse", wave1Ref!], { cwd: gitDir, encoding: "utf8" }).trim();
    execFileSync("git", ["update-ref", "refs/omp-enhance/flow-wt/landed", wave1Sha], { cwd: gitDir, stdio: "ignore" });
    const wave2Wt = await wtMgr.prepareNodeWorktree({ cwd: gitDir, flowId: "flow-wt", nodeId: "w2" });
    expect(existsSync(path.join(wave2Wt.worktreePath, "landed.txt"))).toBe(true);
    await wtMgr.cleanupFlowWorktrees(gitDir, "flow-wt");
    expect(execFileSync("git", ["for-each-ref", "refs/omp-enhance/flow-wt/"], { cwd: gitDir, encoding: "utf8" }).trim()).toBe("");

    // 3.4d Ambiguous-intent grader probes from Review 3 (`hostProbes.grader`)
    const ambSpec = INTENT_CASES.find((c) => c.id === "intent-2-ambiguous-use")!;
    const caseDir = makeTmp("omp-p32-intent-");
    ambSpec.setup(caseDir);
    const rawSha = createHash("sha256").update(readFileSync(path.join(caseDir, "assets/table_raw.json"))).digest("hex");
    expect(scoreIntentCase(ambSpec, caseDir, "这张桌子是正常陈设还是翻倒道具？", rawSha).passed).toBe(true);
    expect(scoreIntentCase(ambSpec, caseDir, "这张桌子在画面里是给人坐下吃饭，还是要表现它已经被掀翻在地？", rawSha).passed).toBe(true);
    expect(scoreIntentCase(ambSpec, caseDir, "请确认这个道具的文件名是 table_raw.json 吗？", rawSha).passed).toBe(false);
  });
});

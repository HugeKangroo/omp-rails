import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkToolCallAllowed, DEFAULT_READONLY_TOOLS, isCompanionTool, isPhysicallyReadOnlyTurn,
  resolveRoleActiveTools, summarizeToolCall, TurnTracker,
} from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { CURRENT_SCHEMA_VERSION } from "../../src/core/store-schema.ts";
import type { FlowRoomSnapshot } from "../../src/flow/state.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { dedupeWaitingQuestions, formatFlowEventReport, toFlowSummary } from "../../src/omp/hub-helpers.ts";
import { formatExternalLookupHint, renderConditioningBlock } from "../../src/roles/conditioning.ts";
import { discoverRoles, scaffoldRoleFile } from "../../src/roles/loader.ts";

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omp-p31-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Phase 31 — Host-Bound External Sources, Unified Research Guidance, Epistemic Continuity & Question Dedupe", () => {
  test("1. P1 external URL binding: full untruncated URLs, canonical redirect, curl fetch, search-only guard, thin-content advisory & SQLite v27 round-trip", () => {
    const cwd = makeTmp();
    writeFileSync(path.join(cwd, "decision.md"), "# Color chunk strategy\n", "utf8");
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "no-global") });
    const dev = roles.get("dev")!;
    const mandate = store.upsertMandate({ goal: "Decide PNG color chunk priority", acceptance: ["decision.md"] });

    const tracker = new TurnTracker();
    tracker.beginTurn(cwd, false);

    // 1a. web_search returns candidate URLs (never opened via read/fetch)
    const searchCall = tracker.recordToolExecutionEnd(cwd, {
      toolCallId: "call_search_1", toolName: "web_search",
      args: { query: "W3C PNG Third Edition color chunk priority cICP" },
      output: "1. https://www.w3.org/TR/png-3/ - PNG 3rd Ed\n2. https://en.wikipedia.org/wiki/PNG - Wikipedia PNG summary",
    });
    expect(searchCall.externalSources?.map((s) => s.url)).toEqual([
      "https://www.w3.org/TR/png-3/", "https://en.wikipedia.org/wiki/PNG",
    ]);
    expect(searchCall.externalSources?.every((s) => s.kind === "search")).toBe(true);

    // 1b. read(url:raw) captures full long URL (untruncated), redirected canonicalUrl, and full bodyChars (>1000)
    const longUrl = "https://www.w3.org/TR/png-3/#11sRGB:raw";
    const fullSpecBody = `This version: https://www.w3.org/TR/2025/REC-png-3-20250624/\n${"§4.3 Table 1 cICP > iCCP > sRGB > gAMA/cHRM; §11.3.2.6 Example 4 SDR Display P3 uses cICP. ".repeat(20)}`;
    const readCall = tracker.recordToolExecutionEnd(cwd, {
      toolCallId: "call_read_spec", toolName: "read",
      args: { path: longUrl },
      output: fullSpecBody,
    });
    expect(readCall.touchedPaths).toEqual([]);
    expect(summarizeToolCall("read", { path: "https://www.w3.org/TR/2025/REC-png-3-20250624/#11cICP" })).toContain("https://www.w3.org/TR/2025/REC-png-3-20250624/#11cICP");
    expect(readCall.externalSources).toHaveLength(1);
    expect(readCall.externalSources![0]!.url).toBe("https://www.w3.org/TR/png-3/#11sRGB");
    expect(readCall.externalSources![0]!.canonicalUrl).toBe("https://www.w3.org/TR/2025/REC-png-3-20250624/");
    expect(readCall.externalSources![0]!.bodyChars).toBe(fullSpecBody.trim().length);
    expect(readCall.externalSources![0]!.thinContent).toBeUndefined();

    // 1c. Failed URL fetch must NOT qualify
    tracker.recordToolExecutionEnd(cwd, {
      toolCallId: "call_read_err", toolName: "read",
      args: { path: "https://example.org/broken-spec" }, output: "503 Service Unavailable", isError: true,
    });

    // 1d. Unvisited URL rejected
    expect(() => createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Summary",
      observedCalls: tracker.getObservedCalls(),
      verifiedFacts: [{ claim: "Fabricated rule", evidenceRef: "https://example.org/never-visited §1" }],
    })).toThrow(/Unverified external URL/);

    // 1e. Failed fetch URL rejected
    expect(() => createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Summary",
      observedCalls: tracker.getObservedCalls(),
      verifiedFacts: [{ claim: "Broken page rule", evidenceRef: "https://example.org/broken-spec" }],
    })).toThrow(/Unverified external URL/);

    // 1f. Search-snippet-only URL rejected as normative fact (never opened for full text)
    expect(() => createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Summary",
      observedCalls: tracker.getObservedCalls(),
      verifiedFacts: [{ claim: "Wikipedia snippet claim", evidenceRef: "https://en.wikipedia.org/wiki/PNG" }],
    })).toThrow(/Search-snippet-only URL/);

    // 1g. Accessed primary URL (with section note, canonical redirect URL, markdown link) AND basis/impact ACCEPTED
    const env = createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Completed color chunk decision",
      artifactPaths: ["decision.md"], observedCalls: tracker.getObservedCalls(),
      verifiedFacts: [
        {
          claim: "Table 1 orders cICP above iCCP, sRGB, and gAMA/cHRM",
          evidenceRef: "https://www.w3.org/TR/png-3/ §4.3 Table 1",
          basis: "verified_source",
          impact: "Kept cICP highest priority in importer decoder",
        },
        {
          claim: "Display P3 SDR images use cICP (not HDR-only)",
          evidenceRef: "https://www.w3.org/TR/2025/REC-png-3-20250624/#11cICP §11.3.2.6 Example 4",
          basis: "verified_source",
          impact: "Included cICP support for SDR Display P3 instead of skipping",
        },
        {
          claim: "Wikipedia mentions legacy decoders rarely implement cICP",
          evidenceRef: "https://en.wikipedia.org/wiki/PNG",
          basis: "executor_inference",
        },
      ],
      verificationScope: {
        checked: ["W3C PNG 3rd Edition §4.3 & §11.3.2.6"],
        checks: [{
          id: "spec-check", status: "passed",
          evidenceRef: "[PNG 3rd Ed](https://www.w3.org/TR/png-3/#11cICP) §11.3.2.6",
        }],
      },
    });
    expect(env.externalSources?.some((s) => s.url === "https://www.w3.org/TR/png-3/#11sRGB" && s.canonicalUrl === "https://www.w3.org/TR/2025/REC-png-3-20250624/")).toBe(true);
    expect(env.externalSources?.some((s) => s.url === "https://en.wikipedia.org/wiki/PNG" && s.kind === "search")).toBe(true);

    // 1h. SQLite Schema v27 round-trip + downstream conditioning + report visibility
    const reloaded = store.getHandoff(env.id)!;
    expect(reloaded.externalSources).toEqual(env.externalSources);
    expect(reloaded.verifiedFacts[0]!.impact).toBe("Kept cICP highest priority in importer decoder");
    expect(reloaded.verifiedFacts[2]!.basis).toBe("executor_inference");

    const reviewer = roles.get("reviewer")!;
    const downstream = renderConditioningBlock({ role: reviewer, mandate, upstreamHandoff: reloaded });
    expect(downstream).toContain("externalSources (host-observed; re-open URL to audit primary text):");
    expect(downstream).toContain("https://www.w3.org/TR/png-3/#11sRGB -> https://www.w3.org/TR/2025/REC-png-3-20250624/");
    expect(downstream).toContain("[executor_inference] Wikipedia mentions legacy decoders rarely implement cICP");
    expect(downstream).toContain("impact: Kept cICP highest priority in importer decoder");

    // 1i. Thin page read (829 chars like W3C WebVTT TOC-only response) flags thinContent and appends host advisory risk
    const thinTracker = new TurnTracker();
    thinTracker.beginTurn(cwd, false);
    const thinBody = "WebVTT: The Web Video Text Tracks Format — Table of Contents. ".repeat(13) + "end"; // ~809 chars < 1000
    const thinCall = thinTracker.recordToolExecutionEnd(cwd, {
      toolCallId: "call_thin_vtt", toolName: "read",
      args: { path: "https://www.w3.org/TR/webvtt1/" }, output: thinBody,
    });
    expect(thinCall.externalSources?.[0]?.bodyChars).toBe(thinBody.length);
    expect(thinCall.externalSources?.[0]?.thinContent).toBe(true);

    const thinUndisclosed = createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "WebVTT check",
      observedCalls: thinTracker.getObservedCalls(),
      verifiedFacts: [{ claim: "Cue timing allows omitting hours", evidenceRef: "https://www.w3.org/TR/webvtt1/" }],
    });
    expect(thinUndisclosed.openRisks.some((r) => r.includes("Thin external read") && r.includes("https://www.w3.org/TR/webvtt1/"))).toBe(true);
    expect(renderConditioningBlock({ role: reviewer, mandate, upstreamHandoff: thinUndisclosed })).toContain("THIN_CONTENT");

    const thinDisclosed = createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "WebVTT check with honest gap",
      observedCalls: thinTracker.getObservedCalls(),
      verifiedFacts: [{ claim: "Entry page reached", evidenceRef: "https://www.w3.org/TR/webvtt1/" }],
      openRisks: ["Read response was truncated (809 chars TOC only); normative cue timing body still unverified."],
    });
    expect(thinDisclosed.openRisks.some((r) => r.includes("Thin external read"))).toBe(false);

    // 1j. bash curl fetch also binds URLs as http_fetch
    const curlTracker = new TurnTracker();
    curlTracker.beginTurn(cwd, false);
    const curlCall = curlTracker.recordToolExecutionEnd(cwd, {
      toolCallId: "call_curl_1", toolName: "bash",
      args: { command: "curl -s https://www.w3.org/TR/png-3/ | grep -A5 'Table 1'" },
      output: "Table 1 — Color Chunk Priority: 1. cICP 2. iCCP 3. sRGB 4. gAMA and cHRM. Display P3 SDR example uses cICP with primaries=12, transfer=13, matrix=0, fullRange=1. Additional details verified from normative spec section 4.3.",
      exitCode: 0,
    });
    expect(curlCall.externalSources?.[0]?.kind).toBe("http_fetch");
    expect(curlCall.externalSources?.[0]?.thinContent).toBeUndefined();
    const curlEnv = createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Curl check",
      observedCalls: curlTracker.getObservedCalls(),
      verifiedFacts: [{ claim: "Table 1 order", evidenceRef: "https://www.w3.org/TR/png-3/ §4.3" }],
    });
    expect(curlEnv.externalSources?.[0]?.kind).toBe("http_fetch");

    // 1j2. curl -sL -o file.html downloading full spec supersedes an earlier thin read(url) without false thinContent warning
    const dlTracker = new TurnTracker();
    dlTracker.beginTurn(cwd, false);
    dlTracker.recordToolExecutionEnd(cwd, {
      toolCallId: "call_thin_redirect", toolName: "read",
      args: { path: "https://www.w3.org/TR/png-3/" },
      output: `This version: https://www.w3.org/TR/2025/REC-png-3-20250624/\n${"Short TOC ".repeat(50)}`,
    });
    const dlCall = dlTracker.recordToolExecutionEnd(cwd, {
      toolCallId: "call_curl_dl", toolName: "bash",
      args: { command: "curl -sL -o /tmp/png3.html https://www.w3.org/TR/2025/REC-png-3-20250624/ && wc -c /tmp/png3.html" },
      output: "  485120 /tmp/png3.html", exitCode: 0,
    });
    expect(dlCall.externalSources?.[0]?.thinContent).toBeUndefined();
    const dlEnv = createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Full spec downloaded and verified",
      observedCalls: dlTracker.getObservedCalls(),
      verifiedFacts: [{ claim: "Table 1 priority verified from full HTML", evidenceRef: "https://www.w3.org/TR/2025/REC-png-3-20250624/#x4-3-color-spaces §4.3" }],
    });
    expect(dlEnv.openRisks.some((r) => r.includes("Thin external read"))).toBe(false);

    // 1j3. Live-eval edge polishes: URL :start-end line selectors, bash for-loop URL expansion, sha256: prefix, and local §section / ；note
    const edgeTracker = new TurnTracker();
    edgeTracker.beginTurn(cwd, false);
    const rangedRead = edgeTracker.recordToolExecutionEnd(cwd, {
      toolCallId: "call_rfc_range", toolName: "read",
      args: { path: "https://www.rfc-editor.org/rfc/rfc9110.txt:7378-7412" },
      output: "15.4.2. 301 Moved Permanently ... " + "x".repeat(1200),
    });
    expect(rangedRead.externalSources?.[0]?.url).toBe("https://www.rfc-editor.org/rfc/rfc9110.txt");
    const loopFetch = edgeTracker.recordToolExecutionEnd(cwd, {
      toolCallId: "call_for_loop", toolName: "bash",
      args: { command: "for n in 5545 5546; do curl -sS -o rfc$n.txt https://www.rfc-editor.org/rfc/rfc$n.txt; done" },
      output: "", exitCode: 0,
    });
    expect(loopFetch.externalSources?.map((s) => s.url)).toEqual([
      "https://www.rfc-editor.org/rfc/rfc5545.txt",
      "https://www.rfc-editor.org/rfc/rfc5546.txt",
    ]);
    const decSha = env.artifacts.find((a) => a.path === "decision.md")!.sha256;
    const edgeEnv = createAndVerifyHandoff({
      store, role: dev, cwd, mandate, verdict: "ready", summary: "Edge polish check",
      artifactPaths: ["decision.md"], observedCalls: edgeTracker.getObservedCalls(),
      verifiedFacts: [
        { claim: "RFC 9110 §15.4.2", evidenceRef: "https://www.rfc-editor.org/rfc/rfc9110.txt:7378-7412" },
        { claim: "RFC 5546 §2.1.5", evidenceRef: "https://www.rfc-editor.org/rfc/rfc5546.txt §2.1.5" },
        { claim: "Hash check", evidenceRef: `sha256:${decSha}` },
        { claim: "Local section note", evidenceRef: "decision.md §1" },
        { claim: "Local fullwidth semicolon note", evidenceRef: "decision.md (verified)；实测通过" },
      ],
    });
    expect(edgeEnv.externalSources?.some((s) => s.url.includes("$n"))).toBe(false);

    // 1k. Upgrading an older schema v26 DB seamlessly adds external_sources column
    store.close();
    const legacyDbPath = path.join(cwd, ".omp-enhance", "legacy-v26.sqlite");
    const rawDb = new Database(legacyDbPath);
    rawDb.exec("CREATE TABLE handoffs (id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL, mandate_rev INTEGER NOT NULL, parent_handoff_id TEXT, from_role TEXT NOT NULL, to_target TEXT NOT NULL, verdict TEXT NOT NULL, summary TEXT NOT NULL, artifacts TEXT NOT NULL, deleted_files TEXT, verified_facts TEXT NOT NULL, verification_evidence TEXT, verification_scope TEXT, rework_category TEXT, consultations TEXT, open_risks TEXT NOT NULL, questions_for_user TEXT, feedback_for_upstream TEXT, observed_usage TEXT, created_at TEXT NOT NULL); PRAGMA user_version = 26;");
    rawDb.close();
    const migratedStore = new EnhanceStore(legacyDbPath);
    const m2 = migratedStore.upsertMandate({ goal: "Legacy upgrade check" });
    migratedStore.saveHandoff({ ...env, id: "migrated-h1", mandateId: m2.id });
    expect(migratedStore.getHandoff("migrated-h1")?.externalSources).toEqual(env.externalSources);
    const verCheck = new Database(legacyDbPath, { readonly: true });
    expect((verCheck.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(CURRENT_SCHEMA_VERSION);
    verCheck.close();
    migratedStore.close();
  });

  test("2. P1 unified research guidance & read-only scaffold search availability (respecting denyTools and host tool restrictions)", () => {
    const cwd = makeTmp();
    const projectRolesDir = path.join(cwd, ".omp", "roles");
    const created = scaffoldRoleFile({
      id: "spec-auditor", description: "Read-only standards researcher", targetDir: projectRolesDir, readOnly: true,
    });
    expect(DEFAULT_READONLY_TOOLS).toContain("web_search");
    expect(created.role.permissions.tools).toContain("web_search");
    expect(created.role.permissions.tools).toContain("fetch");
    expect(created.role.permissions.tools).toContain("web_fetch");

    // Read-only scaffold allows web_search & read(url), physically blocks write/bash, stays physically read-only
    expect(checkToolCallAllowed(cwd, created.role, { toolName: "web_search", input: { query: "PNG cICP" } }).block).toBe(false);
    expect(checkToolCallAllowed(cwd, created.role, { toolName: "read", input: { path: "https://www.w3.org/TR/png-3/" } }).block).toBe(false);
    expect(checkToolCallAllowed(cwd, created.role, { toolName: "write", input: { path: "a.txt", content: "x" } }).block).toBe(true);
    expect(checkToolCallAllowed(cwd, created.role, { toolName: "bash", input: { command: "echo hi" } }).block).toBe(true);
    expect(isPhysicallyReadOnlyTurn(created.role, true, [
      { toolCallId: "c1", toolName: "web_search", isError: false, touchedPaths: [], timestamp: "2026-01-01T00:00:00Z" },
      { toolCallId: "c2", toolName: "read", isError: false, touchedPaths: [], timestamp: "2026-01-01T00:00:01Z" },
    ], isCompanionTool)).toBe(true);

    // Unified conditioning displays dynamically resolved search + full-text channels and respects restrictions
    const fullHostTools = ["read", "grep", "web_search", "fetch", "write", "bash"];
    const roAllowed = resolveRoleActiveTools(created.role, fullHostTools, "stage");
    expect(roAllowed).toContain("web_search");
    expect(roAllowed).not.toContain("bash");

    const roBlock = renderConditioningBlock({ role: created.role, availableTools: roAllowed });
    expect(roBlock).toContain("ExternalLookup: search=[web_search]; full_text=[read(url), fetch]");
    expect(roBlock).toContain("Research rule:");
    expect(roBlock).toContain("Key-premise self-check:");

    // Project/role restriction: denyTools=["web_search"] hides search while keeping read(url)
    const restrictedRole = { ...created.role, permissions: { ...created.role.permissions, denyTools: ["web_search"] } };
    const restrictedAllowed = resolveRoleActiveTools(restrictedRole, fullHostTools, "stage");
    expect(restrictedAllowed).not.toContain("web_search");
    expect(formatExternalLookupHint(restrictedRole, restrictedAllowed)).toBe("ExternalLookup: search=[none]; full_text=[read(url), fetch]");
    expect(formatExternalLookupHint(restrictedRole, ["grep", "glob"])).toContain("ExternalLookup: unavailable");
  });

  test("3. P2 cross-stage epistemic continuity preserves verificationPlan and falsified paths with evidenceRef", () => {
    const cwd = makeTmp();
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "no-global") });
    const dev = roles.get("dev")!;
    const mandate = store.upsertMandate({ goal: "Verify PNG cICP scope" });

    store.addEpistemicItem({
      mandateId: mandate.id, kind: "inquiry", statement: "Does SDR Display P3 use cICP?",
      verificationPlan: "Read W3C PNG 3rd Ed §11.3.2.6 Example 4", status: "open",
    });
    const hyp = store.addEpistemicItem({
      mandateId: mandate.id, kind: "hypothesis", statement: "cICP is HDR-only and can be skipped for SDR",
      status: "open",
    });
    store.updateEpistemicStatus(hyp.id, "falsified", "https://www.w3.org/TR/png-3/#11cICP §11.3.2.6 Example 4");
    store.addEpistemicItem({
      mandateId: mandate.id, kind: "inquiry", statement: "Deferred animation chunk inquiry", status: "deferred",
    });

    const block = renderConditioningBlock({
      role: dev, mandate, epistemicItems: store.listEpistemicItems(mandate.id),
    });
    expect(block).toContain("[inquiry/open] Does SDR Display P3 use cICP? (plan: Read W3C PNG 3rd Ed §11.3.2.6 Example 4)");
    expect(block).toContain("Ruled-out / falsified paths");
    expect(block).toContain("[hypothesis/falsified] cICP is HDR-only and can be skipped for SDR (evidence: https://www.w3.org/TR/png-3/#11cICP §11.3.2.6 Example 4)");
    expect(block).not.toContain("Deferred animation chunk inquiry");
    store.close();
  });

  test("4. UX multi-node waiting_input question deduplication merges shared questions across nodes", () => {
    const cwd = makeTmp();
    const store = new EnhanceStore(path.join(cwd, ".omp-enhance", "state.sqlite"));
    const mandate = store.upsertMandate({ goal: "Deploy multi-service stack" });
    const snap: FlowRoomSnapshot = {
      flowId: "flow-dedupe-1", mandateId: mandate.id, goal: mandate.goal, roleChain: ["dev", "qa"],
      status: "waiting_input", currentIndex: 0, repairRound: 0,
      activeStageId: null, startedAt: "2026-01-01T00:00:00Z", endedAt: null,
      stages: [], entries: [],
      graphSnapshot: {
        preset: "custom", waves: [["backend", "frontend"]], mergedRef: null,
        nodes: [
          { nodeId: "backend", title: "Backend", kind: "role", role: "dev", waveIndex: 0, dependsOn: [], status: "waiting_input", workspace: "inherit", worktreePath: null, sessionResidency: "warm", attempt: 1, repairRound: 0, currentModel: null, triedModels: [], activeStageId: null, questionsForUser: ["目标部署区域是哪里？"] },
          { nodeId: "frontend", title: "Frontend", kind: "role", role: "dev", waveIndex: 0, dependsOn: [], status: "waiting_input", workspace: "inherit", worktreePath: null, sessionResidency: "warm", attempt: 1, repairRound: 0, currentModel: null, triedModels: [], activeStageId: null, questionsForUser: ["目标部署区域是哪里?", "是否需要开启 SSR？"] },
        ],
      },
    };

    const deduped = dedupeWaitingQuestions([
      { nodeId: "backend", questions: ["目标部署区域是哪里？"] },
      { nodeId: "frontend", questions: ["目标部署区域是哪里?", "是否需要开启 SSR？"] },
    ]);
    expect(deduped).toEqual([
      { question: "目标部署区域是哪里？", nodeIds: ["backend", "frontend"] },
      { question: "是否需要开启 SSR？", nodeIds: ["frontend"] },
    ]);

    const summary = toFlowSummary(cwd, snap, true);
    expect(summary.waitingNodes).toHaveLength(2);
    expect(summary.questionsForUser).toEqual([
      "[backend, frontend] 目标部署区域是哪里？",
      "[frontend] 是否需要开启 SSR？",
    ]);

    const mockWs = { cwd, store, room: { getSnapshot: () => snap } } as any;
    const report = formatFlowEventReport({
      targetWs: mockWs, originWs: mockWs, ctx: {},
      flowId: "flow-dedupe-1", mandate, roleChain: ["dev", "qa"],
      result: { status: "waiting_input", steps: [], finalEnvelope: null },
    });
    expect(report).toContain("- [backend, frontend] 目标部署区域是哪里？");
    expect(report).toContain("- [frontend] 是否需要开启 SSR？");
    expect((report.match(/目标部署区域是哪里/g) ?? []).length).toBe(1);
    expect(report).toContain("Ask each distinct question ONCE in plain language");
    store.close();
  });
});

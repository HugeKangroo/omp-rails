import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotWorkspace } from "../../src/core/fs.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import type { FlowMachineState, FlowNodeSpec, HandoffEnvelope, ObservedToolCall, RoleSpec } from "../../src/core/types.ts";
import { evaluateBlindCritiqueTrigger } from "../../src/flow/blind-critique.ts";
import { extractEvidenceLineRanges, splitCompoundEvidenceRefs } from "../../src/flow/evidence.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { discoverRoles } from "../../src/roles/loader.ts";
import { renderConditioningBlock } from "../../src/roles/conditioning.ts";

const BUILTIN_ROLES_DIR = path.resolve(import.meta.dir, "../../roles");
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function makeDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("evidenceRef accepts comma multi-line and compound multi-file refs while still failing closed on out-of-bounds or missing segments", () => {
  const cwd = makeDir("p75-evref-");
  writeFileSync(path.join(cwd, "guide.md"), "L1\nL2\nL3\nL4\nL5\n");
  writeFileSync(path.join(cwd, "notes.md"), "N1\nN2\nN3\n");
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance/state.sqlite"));
  cleanup.push(() => store.close());
  const roles = discoverRoles({ cwd, globalRolesDir: makeDir("p75-evref-g-"), builtinRolesDir: BUILTIN_ROLES_DIR });
  const reviewer = roles.get("reviewer")!;
  const mandate = store.upsertMandate({ goal: "Check docs", flowId: "f-ev" });
  const readCall: ObservedToolCall = {
    toolCallId: "call_r1", toolName: "read", isError: false,
    touchedPaths: ["guide.md", "notes.md"], timestamp: new Date().toISOString(),
  };

  expect(extractEvidenceLineRanges("guide.md:2,4-5")).toEqual([
    { start: 2, end: 2, malformed: false },
    { start: 4, end: 5, malformed: false },
  ]);
  expect(splitCompoundEvidenceRefs("guide.md:2 + notes.md:3")).toEqual(["guide.md:2", "notes.md:3"]);
  expect(splitCompoundEvidenceRefs("guide.md:2,4；notes.md:1-3")).toEqual(["guide.md:2,4", "notes.md:1-3"]);
  // Trailing prose note after semicolon stays a single ref, not a compound split.
  expect(splitCompoundEvidenceRefs("guide.md:2; verified by direct read")).toBeNull();

  // Valid comma multi-line, compound '+', compound '；', and trailing prose note all pass.
  const okEnv = createAndVerifyHandoff({
    store, role: reviewer, cwd, mandate, flowId: "f-ev", stageId: "step-1-r0-reviewer",
    verdict: "ready", summary: "All verified", observedCalls: [readCall],
    verifiedFacts: [
      { claim: "multi-line comma", evidenceRef: "guide.md:2,4-5" },
      { claim: "multi-line hash", evidenceRef: "guide.md#L1,L3-L5" },
      { claim: "compound plus", evidenceRef: "guide.md:2 + notes.md:3" },
      { claim: "compound fullwidth semi", evidenceRef: "guide.md:2,5；notes.md:1-2" },
      { claim: "single with prose note", evidenceRef: "guide.md:2; verified by direct read" },
    ],
  });
  expect(okEnv.verifiedFacts).toHaveLength(5);

  // Out-of-bounds in 2nd comma entry STILL fails closed!
  expect(() => createAndVerifyHandoff({
    store, role: reviewer, cwd, mandate, flowId: "f-ev", verdict: "ready", summary: "bad",
    observedCalls: [readCall], verifiedFacts: [{ claim: "oob comma", evidenceRef: "guide.md:2,99" }],
  })).toThrow(/Out-of-bounds verifiedFacts line citation/);

  // Out-of-bounds or nonexistent file in 2nd compound segment STILL fails closed!
  expect(() => createAndVerifyHandoff({
    store, role: reviewer, cwd, mandate, flowId: "f-ev", verdict: "ready", summary: "bad",
    observedCalls: [readCall], verifiedFacts: [{ claim: "oob compound", evidenceRef: "guide.md:2；notes.md:10" }],
  })).toThrow(/Out-of-bounds verifiedFacts line citation/);
  expect(() => createAndVerifyHandoff({
    store, role: reviewer, cwd, mandate, flowId: "f-ev", verdict: "ready", summary: "bad",
    observedCalls: [readCall], verifiedFacts: [{ claim: "missing compound", evidenceRef: "guide.md:2 + phantom.md:1" }],
  })).toThrow(/Unverified verifiedFacts evidenceRef/);
});

test("same-node repair round reuses its own prior host-observed external URLs, while other roles remain isolated", () => {
  const cwd = makeDir("p75-url-");
  writeFileSync(path.join(cwd, "guide.md"), "v1\n");
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance/state.sqlite"));
  cleanup.push(() => store.close());
  const roles = discoverRoles({ cwd, globalRolesDir: makeDir("p75-url-g-"), builtinRolesDir: BUILTIN_ROLES_DIR });
  const worker = roles.get("worker")!, reviewer = roles.get("reviewer")!;
  const mandate = store.upsertMandate({ goal: "Sync official spec", flowId: "f-url" });

  const url = "https://www.immigration.govt.nz/rules/photo-spec";
  const now = new Date().toISOString();
  const r0Call: ObservedToolCall = {
    toolCallId: "call_fetch_r0", toolName: "read", isError: false, touchedPaths: [],
    externalSources: [{ url, kind: "page_read", toolCallId: "call_fetch_r0", toolName: "read", accessedAt: now, bodyChars: 2400 }],
    timestamp: now,
  };
  const r0Env = createAndVerifyHandoff({
    store, role: worker, cwd, mandate, flowId: "f-url", nodeId: "worker", stageId: "step-1-r0-worker",
    verdict: "ready", summary: "r0 draft", observedCalls: [r0Call],
    verifiedFacts: [{ claim: "Photo size is 512 KB - 3.14 MB", evidenceRef: `${url} §photo` }],
  });
  expect(r0Env.externalSources?.[0]?.url).toBe(url);

  // Repair round r1 on the SAME node/role cites the URL without re-fetching -> ACCEPTED!
  writeFileSync(path.join(cwd, "guide.md"), "v2 fixed\n");
  const r1Edit: ObservedToolCall = {
    toolCallId: "call_edit_r1", toolName: "edit", isError: false, touchedPaths: ["guide.md"],
    timestamp: new Date().toISOString(),
  };
  const r1Env = createAndVerifyHandoff({
    store, role: worker, cwd, mandate, flowId: "f-url", nodeId: "worker", stageId: "step-2-r1-worker",
    parentHandoffId: r0Env.id, verdict: "ready", summary: "r1 repaired",
    artifactPaths: ["guide.md"], observedCalls: [r1Edit],
    verifiedFacts: [{ claim: "Photo size aligned", evidenceRef: url }],
  });
  expect(r1Env.verifiedFacts[0]?.evidenceRef).toBe(url);

  // Blind critic (different role) still CANNOT borrow worker's URL without fetching it itself!
  const criticRead: ObservedToolCall = {
    toolCallId: "call_cr1", toolName: "read", isError: false, touchedPaths: ["guide.md"],
    timestamp: new Date().toISOString(),
  };
  expect(() => createAndVerifyHandoff({
    store, role: reviewer, cwd, mandate, flowId: "f-url", nodeId: "worker__critic", stageId: "step-2-r1-worker__blind_critic",
    verdict: "ready", summary: "critic borrowed url", observedCalls: [criticRead],
    verifiedFacts: [{ claim: "Unfetched by critic", evidenceRef: url }],
  })).toThrow(/Unverified external URL/);
});

test("non-Git auto_by_risk fast-passes small edits to existing plain prose docs while still critiquing contract docs, code, large new docs, and 4+ docs", () => {
  const cwd = makeDir("p75-doc-risk-");
  const longDoc = Array.from({ length: 260 }, (_, i) => `Line ${i + 1} content`).join("\n") + "\n";
  writeFileSync(path.join(cwd, "guide.md"), longDoc);
  writeFileSync(path.join(cwd, "notes.md"), longDoc);
  writeFileSync(path.join(cwd, "AGENTS.md"), "# Rules\n");
  writeFileSync(path.join(cwd, "a.ts"), "export const a = 1;\n");
  writeFileSync(path.join(cwd, "b.ts"), "export const b = 2;\n");

  const store = new EnhanceStore(path.join(cwd, ".omp-enhance/state.sqlite"));
  cleanup.push(() => store.close());
  const roles = discoverRoles({ cwd, globalRolesDir: makeDir("p75-doc-risk-g-"), builtinRolesDir: BUILTIN_ROLES_DIR });
  const worker = roles.get("worker")!;
  const mandate = store.upsertMandate({ goal: "Update travel notes", flowId: "f-doc" });
  const baseSnap = snapshotWorkspace(cwd);
  store.saveWorkspaceBaseline("f-doc", mandate.id, [...baseSnap].map(([p, e]) => [p, e.sha256] as const));

  const nodeSpec: FlowNodeSpec = { id: "worker", kind: "role", role: "worker", dependsOn: [] };
  const state = {
    flowId: "f-doc", mandateId: mandate.id, cwd,
    spec: { version: 1, goal: mandate.goal, nodes: [nodeSpec], policies: { soloBlindCritiqueMode: "auto", maxRepairRounds: 2 } },
    nodes: { worker: { nodeId: "worker", status: "running", waveIndex: 0, effectiveWorkspace: "inherit", sessionResidency: "ephemeral", attempt: 1, repairRound: 0, activeStageId: null, worktreePath: null, commitRef: null, currentModel: null, triedModels: [], lastHandoffId: null, lastHandoff: null, lastGateEvidence: null, lastError: null, lastRepairFeedback: null, questionsForUser: [], startedAt: null, endedAt: null } },
    nodeOrder: ["worker"], status: "running",
  } as unknown as FlowMachineState;
  const roleOf = (id: string): RoleSpec | undefined => roles.get(id);
  const envFor = (paths: string[]): HandoffEnvelope => ({
    id: "h1", mandateId: mandate.id, mandateRev: 1, parentHandoffId: null, fromRole: "worker", toTarget: "user",
    verdict: "ready", summary: "ok", verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null,
    createdAt: new Date().toISOString(),
    artifacts: paths.map((p) => ({ path: p, sha256: "abc", byteSize: 100, role: "changed" as const })),
  });

  // 1) Editing 2 existing 260-line plain prose .md docs -> light tier fast-passes without blind critique!
  const twoDocs = evaluateBlindCritiqueTrigger({
    mode: "auto", cwd, store, state, nodeSpec, authorRole: worker, envelope: envFor(["guide.md", "notes.md"]),
    attempt: 1, repairRound: 0, roleOf,
  });
  expect(twoDocs.shouldCritique).toBe(false);
  expect(twoDocs.executionTier).toBe("light");
  expect(twoDocs.reason).toBe("light_task_tier");

  // 2) Brand-new 150-line plain prose doc -> still stays in light tier (no heavy blind critique on everyday prose docs)!
  writeFileSync(path.join(cwd, "brand-new.md"), Array.from({ length: 150 }, (_, i) => `New ${i}`).join("\n") + "\n");
  const newLargeDoc = evaluateBlindCritiqueTrigger({
    mode: "auto", cwd, store, state, nodeSpec, authorRole: worker, envelope: envFor(["brand-new.md"]),
    attempt: 1, repairRound: 0, roleOf,
  });
  expect(newLargeDoc.shouldCritique).toBe(false);
  expect(newLargeDoc.executionTier).toBe("light");

  // 3) Contract doc AGENTS.md -> escalates to strict tier and triggers critique even alone!
  const contractDoc = evaluateBlindCritiqueTrigger({
    mode: "auto", cwd, store, state, nodeSpec, authorRole: worker, envelope: envFor(["AGENTS.md"]),
    attempt: 1, repairRound: 0, roleOf,
  });
  expect(contractDoc.shouldCritique).toBe(true);
  expect(contractDoc.executionTier).toBe("strict");
  expect(contractDoc.riskSignals).toContain("contract_doc");

  // 4) 2 small code files -> strict tier + triggers multi_file:2!
  const twoCode = evaluateBlindCritiqueTrigger({
    mode: "auto", cwd, store, state, nodeSpec, authorRole: worker, envelope: envFor(["a.ts", "b.ts"]),
    attempt: 1, repairRound: 0, roleOf,
  });
  expect(twoCode.shouldCritique).toBe(true);
  expect(twoCode.executionTier).toBe("strict");
  expect(twoCode.riskSignals).toContain("multi_file:2");

  // 5) High-risk prose path (auth/policy.md) -> escalates to strict tier and triggers high_risk_path!
  const highRiskDoc = evaluateBlindCritiqueTrigger({
    mode: "auto", cwd, store, state, nodeSpec, authorRole: worker, envelope: envFor(["auth/policy.md"]),
    attempt: 1, repairRound: 0, roleOf,
  });
  expect(highRiskDoc.shouldCritique).toBe(true);
  expect(highRiskDoc.executionTier).toBe("strict");
  expect(highRiskDoc.riskSignals).toContain("high_risk_path");

  // 6) Explicit policy mode="always" still critiques even plain prose docs!
  const forced = evaluateBlindCritiqueTrigger({
    mode: "always", cwd, store, state, nodeSpec, authorRole: worker, envelope: envFor(["guide.md"]),
    attempt: 1, repairRound: 0, roleOf,
  });
  expect(forced.shouldCritique).toBe(true);
  expect(forced.executionTier).toBe("strict");

  // 7) Reviewer conditioning explicitly excludes read-only tool limits from unchecked/environmentGaps.
  const reviewerBlock = renderConditioningBlock({ role: roles.get("reviewer")!, mandate, epistemicItems: [], upstreamHandoff: null });
  expect(reviewerBlock).toContain("read-only role tool limits");
  expect(reviewerBlock).toContain("openRisks");
});

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { listRegisteredFlowStages, queryStageTranscript } from "../../src/core/transcript-query.ts";
import { resolveStageTranscriptRelPath, writeStageTranscript } from "../../src/core/transcript-storage.ts";
import { registerFlowTool } from "../../src/omp/flow-tool.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { buildStageCompanionTools, schemaKit } from "../../src/omp/tools.ts";
import { resolveDelegatedRole } from "../../src/core/scope.ts";
import { selectBlindCriticRole } from "../../src/flow/blind-critique.ts";
import { renderConditioningBlock } from "../../src/roles/conditioning.ts";
import type { HandoffEnvelope } from "../../src/core/types.ts";
import type { RoleStepContext } from "../../src/flow/orchestrator.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function project() {
  const cwd = mkdtempSync(path.join(tmpdir(), "phase69-archive-"));
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

function archive(cwd: string, flowId = "flow", stageId = "设计", messages = [
  { role: "assistant", text: 'FIRST finding {"authorization":"do-not-leak"}' },
  { role: "user", text: "Second FINDING" },
  { role: "toolResult", text: "final Finding" },
]) {
  const rows = [
    { kind: "stage_meta", flowId, stageId, roleId: "worker", nodeId: "n" },
    ...messages.map(message => ({ kind: "message", ...message })),
    { kind: "stage_outcome", verdict: "ready", assistantText: "Delivered." },
  ];
  return writeStageTranscript(cwd, flowId, stageId, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
}

test("registered status and stage mandate share redacted, paged results from the Flow's main workspace", async () => {
  const cwd = project(), worktree = project(), otherCwd = project();
  const ctx = { cwd, isProjectTrusted: () => true, sessionManager: { getSessionId: () => "s" } };
  const hub = createWorkspaceHub({ cwd }, {
    pluginLockPath: path.join(cwd, "plugins.lock.json"), globalRolesDir: path.join(cwd, "roles"),
    builtinRolesDir: path.resolve(import.meta.dir, "../../roles"),
  });
  cleanups.push(() => hub.disposeAll());
  const ws = hub.getWorkspace(ctx), flowId = "flow", stageId = "设计";
  const mandate = ws.store.upsertMandate({ goal: "inspect", flowId });
  ws.room.beginFlow({ flowId, mandateId: mandate.id, goal: mandate.goal, roleChain: ["worker"] });
  archive(cwd);
  archive(cwd, "another", "private", [{ role: "user", text: "different-flow" }]);
  archive(otherCwd, flowId, stageId, [{ role: "user", text: "different-project" }]);
  const role = ws.roles.get("worker")!;
  const step = { cwd: worktree, projectCwd: cwd, role, flowId, mandate, store: ws.store } as RoleStepContext;
  const mandateTool = buildStageCompanionTools({}, step, ws.settings).find(tool => tool.name === "enhance_mandate");
  const stage = (params: object) => mandateTool.execute("id", { action: "read_transcript", ...params });
  const tools = new Map<string, (params: Record<string, unknown>, ctx: unknown) => Promise<unknown>>();
  registerFlowTool(spec => { tools.set(spec.name, spec.execute); }, schemaKit(undefined), hub);
  const status = (params: Record<string, unknown>) => tools.get("enhance_flow_status")!({ flowId, ...params }, ctx);
  const payload = (response: any) => {
    expect(response.isError).not.toBe(true);
    return JSON.parse(response.content[0].text).transcript;
  };
  const list = payload(await stage({}));
  expect(list).toEqual({ flowId, stages: [{ stageId, roleId: "worker", nodeId: "n", verdict: "ready", lineCount: 5 }] });
  expect(payload(await status({ transcriptStageId: "list" }))).toEqual(list);
  expect(payload(await status({ flowId: undefined, transcriptStageId: "list" }))).toEqual(list);
  const first = payload(await stage({ stageId, query: "finding", limit: 1, cwd: otherCwd }));
  expect(first).toMatchObject({ totalEntries: 5, totalMatched: 3, offset: 0, returned: 1, hasMore: true, truncated: false });
  expect(first.entries[0]).toMatchObject({ entryIndex: 1, kind: "message", role: "assistant" });
  expect(first.entries[0].text).toContain("[REDACTED]");
  expect(JSON.stringify(first)).not.toContain("do-not-leak");
  const second = payload(await status({ transcriptStageId: stageId, transcriptQuery: "FINDING", transcriptOffset: 1, transcriptLimit: 1 }));
  expect(second.entries).toEqual([{ entryIndex: 2, kind: "message", role: "user", text: "Second FINDING" }]);
  expect(payload(await stage({ stageId, query: "do-not-leak" })).totalMatched).toBe(0);
  expect((await stage({ flowId: "another", stageId: "private" })).isError).toBe(true);
  expect((await stage({ stageId: "private" })).isError).toBe(true);
  expect(await status({ cwd: otherCwd, transcriptStageId: stageId })).toMatchObject({ isError: true });
  expect((await stage({ stageId: "../another/private" })).isError).toBe(true);

  const envelope = { transcriptPath: resolveStageTranscriptRelPath(flowId, stageId), fromRole: "worker", verdict: "ready",
    summary: "done", artifacts: [], verifiedFacts: [], openRisks: [] } as unknown as HandoffEnvelope;
  const hint = 'enhance_mandate(action="read_transcript"';
  const conditioning = (tools: string[], upstreamHandoff: HandoffEnvelope | null) =>
    renderConditioningBlock({ role, availableTools: tools, upstreamHandoff });
  expect(conditioning(["enhance_mandate"], envelope)).toContain(hint);
  expect(conditioning([], envelope)).not.toContain(hint);
  expect(conditioning(["enhance_mandate"], null)).not.toContain(hint);

  const critic = selectBlindCriticRole(ws.roles, role.id)!;
  const delegated = resolveDelegatedRole(critic, ws.roles.get("verifier")!);
  if (!delegated.ok) throw new Error(delegated.reason);
  for (const restricted of [critic, delegated.role]) {
    const tool = buildStageCompanionTools({}, { ...step, role: restricted }, ws.settings).find(t => t.name === "enhance_mandate");
    expect(await tool.execute("archive", { action: "read_transcript" })).toMatchObject({ isError: true });
    expect(await tool.execute("archive", { action: "read_transcript", stageId })).toMatchObject({ isError: true });
    expect((await tool.execute("get", { action: "get" })).isError).not.toBe(true);
    expect(renderConditioningBlock({ role: restricted, upstreamHandoff: envelope, availableTools: ["enhance_mandate"] })).not.toContain(hint);
  }
});

test("stage archive queries reject unregistered, replaced and redirected files and trust logical IDs only", async () => {
  const cwd = project(), other = project(), flowId = "flow";
  const original = path.join(cwd, archive(cwd, flowId, "legit"));
  const foreign = path.join(other, archive(other, flowId, "legit", [{ role: "user", text: "outside" }]));
  archive(cwd, flowId, "../flow/legit"); // Legacy hashed name is safe on disk but is not a queryable logical ID.
  writeFileSync(path.join(path.dirname(original), "not-registered.jsonl"), '{"text":"unowned"}\n');
  const query = (stageId: string) => queryStageTranscript(cwd, { flowId, stageId });
  expect((await listRegisteredFlowStages(cwd, flowId)).map(s => s.stageId)).toEqual(["legit"]);
  await expect(query("not-registered")).rejects.toThrow();
  await expect(query("../flow/legit")).rejects.toThrow();
  await expect(query(foreign)).rejects.toThrow();
  writeFileSync(original, '{"text":"changed"}\n');
  await expect(query("legit")).rejects.toThrow();
  rmSync(original);
  symlinkSync(foreign, original);
  await expect(query("legit")).rejects.toThrow();
  expect(await listRegisteredFlowStages(cwd, flowId)).toEqual([]);
  const uninitialized = project();
  expect(await listRegisteredFlowStages(uninitialized, flowId)).toEqual([]);
  mkdirSync(path.join(uninitialized, ".omp-enhance"));
  symlinkSync(path.join(other, ".omp-enhance", "transcripts"), path.join(uninitialized, ".omp-enhance", "transcripts"));
  await expect(queryStageTranscript(uninitialized, { flowId, stageId: "legit" })).rejects.toThrow();
});

test("a malformed registered stage is omitted from the list and rejected on direct query", async () => {
  const cwd = project(), flowId = "flow";
  writeStageTranscript(cwd, flowId, "broken", '{"kind":"stage_meta"}\n{"kind":\n');
  archive(cwd, flowId, "healthy");

  expect(await listRegisteredFlowStages(cwd, flowId)).toEqual([
    { stageId: "healthy", roleId: "worker", nodeId: "n", verdict: "ready", lineCount: 5 },
  ]);
  await expect(queryStageTranscript(cwd, { flowId, stageId: "broken" })).rejects.toThrow("Invalid stage transcript record");
});

test("stage transcript pages count remaining matches, enforce limit and cap escaped content before returning", async () => {
  const cwd = project(), flowId = "flow", stageId = "s";
  const rows = Array.from({ length: 85 }, () => ({ role: "user", text: "find" }));
  rows.push({ role: "assistant", text: 'find "' + '\n"'.repeat(14_000) });
  archive(cwd, flowId, stageId, rows);
  const params = { flowId, stageId, query: "find" };
  expect(await queryStageTranscript(cwd, params)).toMatchObject({ returned: 30, hasMore: true });
  expect(await queryStageTranscript(cwd, { ...params, limit: 200 })).toMatchObject({ returned: 80, hasMore: true });
  const clipped = await queryStageTranscript(cwd, { ...params, maxChars: 99_999, offset: 85 });
  expect(clipped).toMatchObject({ returned: 1, hasMore: false, truncated: true, totalMatched: 86 });
  expect(JSON.stringify({ transcript: clipped }).length).toBeLessThanOrEqual(16_000);
  const small = await queryStageTranscript(cwd, { ...params, maxChars: 320 });
  expect(small).toMatchObject({ truncated: true, hasMore: true });
  expect(JSON.stringify({ transcript: small }).length).toBeLessThanOrEqual(320);
  expect(await queryStageTranscript(cwd, { ...params, offset: 500 })).toMatchObject({ returned: 0, hasMore: false });
});

test("a late case-insensitive match returns the redacted evidence inside the wire budget", async () => {
  const cwd = project(), params = { flowId: "flow", stageId: "archive", maxChars: 320 };
  const body = "start " + "İ🚦".repeat(12_000) + '\n{"token":"fixture-secret"}' + " 命中[FinD]🔬 " + "🚦".repeat(200);
  archive(cwd, params.flowId, params.stageId, [{ role: "assistant", text: body }]);
  const page = await queryStageTranscript(cwd, { ...params, query: "命中[find]🔬" });
  expect(page).toMatchObject({ totalMatched: 1, returned: 1, hasMore: false, truncated: true });
  const excerpt = page.entries[0]!.text;
  expect(excerpt).toContain("命中[FinD]🔬");
  expect(excerpt).not.toContain("fixture-secret");
  expect(Buffer.from(excerpt).toString()).toBe(excerpt);
  expect(JSON.stringify({ transcript: page }).length).toBeLessThanOrEqual(params.maxChars);
  const byRole = await queryStageTranscript(cwd, { ...params, query: "assistant" });
  expect(byRole.entries[0]!.text.startsWith("start ")).toBe(true);
});

// Run with Bun from this checkout. Only model turns are fixed; the registered
// Flow tool, scheduler, stage board tools and SQLite are the implementation.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import install from "../../src/entry.ts";
import { DEFAULT_ENHANCE_SETTINGS } from "../../src/core/settings.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import type { RoleStepContext } from "../../src/flow/orchestrator.ts";
import { buildStageCompanionTools } from "../../src/omp/tools.ts";

async function exercise(noteCount: number, reverse: boolean) {
  const cwd = mkdtempSync(path.join(tmpdir(), "enhance-board-review-"));
  const cfg = path.join(cwd, "settings.json");
  writeFileSync(cfg, JSON.stringify({ settings: { "omp-enhance": { defaultRole: "coordinator", supervisorEnabled: false } } }));
  const marker = "Book-side provisional estimate is 48";
  const correction = "Correction: recount returned 39";
  const tools = new Map<string, any>();
  const handlers = new Map<string, Function[]>();
  const stages: Record<string, { promptContainsEstimate: boolean; promptContainsCorrection: boolean; toolCanReadCorrection?: boolean }> = {};
  const host = {
    cwd, registerTool(t: any) { tools.set(t.name, t); }, registerCommand() {},
    on(event: string, fn: Function) { handlers.set(event, [...(handlers.get(event) ?? []), fn]); },
    registerMessageRenderer() {}, appendEntry() {}, sendMessage() {},
    getAllTools: () => [], getActiveTools: () => [], setActiveTools: async () => {},
  };
  const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "board-review" } };
  try {
    install(host, { pluginLockPath: cfg, globalRolesDir: path.join(cwd, "no-global-roles"), runnerFactory: () => ({
      async runRoleTurn(step: RoleStepContext) {
        const mandate = buildStageCompanionTools(host, step, DEFAULT_ENHANCE_SETTINGS).find(t => t.name === "enhance_mandate")!;
        const id = step.nodeId!;
        const seen = stages[id] = {
          promptContainsEstimate: step.taskPrompt.includes(marker),
          promptContainsCorrection: step.taskPrompt.includes(correction),
        };
        if (id === "book") {
          for (let i = 0; i < noteCount; i++) {
            const text = i === noteCount - 1 ? correction : i === 0 ? marker : "Intermediate count " + i;
            const result = await mandate.execute("post-" + i, { action: "post_board", target: "merge-counts", text });
            if (result.isError) throw Error(result.content[0].text);
          }
        } else if (id === "merge-counts") {
          const response = await mandate.execute("read", { action: "read_board", afterSeq: Math.max(0, noteCount - 8), limit: 32 });
          if (response.isError) throw Error(response.content[0].text);
          Object.assign(seen, { toolCanReadCorrection: response.content[0].text.includes(correction) });
        }
        const envelope = createAndVerifyHandoff({
          store: step.store, cwd, flowId: step.flowId, stageId: step.stageId, role: step.role, nodeId: id,
          mandate: step.mandate, parentHandoffId: step.upstreamHandoff?.id ?? null, toTarget: step.toTarget,
          verdict: "ready", summary: id + " finished", observedCalls: [], baselineSnapshot: step.beforeSnapshot,
        });
        return { envelope, assistantText: envelope.summary, observedCalls: [], usage: null };
      },
    }) });
    const ids = reverse ? ["floor", "book"] : ["book", "floor"];
    const nodes = [...ids.map(id => ({ id, kind: "role", role: "dev", dependsOn: [], writableScope: [id + "/**"],
      brief: "Estimate independently without seeing the other result." })),
      { id: "merge-counts", kind: "role", role: "dev", dependsOn: ids, writableScope: ["merged/**"], brief: "Reconcile both estimates." }];
    const result = await tools.get("enhance_flow").execute("start", {
      action: "start", goal: "Two independent estimates, then reconcile", nodes, wait: true, policies: { maxConcurrency: 1 },
    }, null, () => {}, ctx);
    const value = JSON.parse(result.content[0].text);
    if (value.status !== "completed" || !stages["merge-counts"]) throw new Error(JSON.stringify({ value, stages }));
    return { noteCount, order: ids, status: value.status, stages };
  } finally {
    for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
    rmSync(cwd, { recursive: true, force: true });
  }
}

console.log(JSON.stringify([await exercise(2, false), await exercise(2, true), await exercise(90, false)], null, 2));

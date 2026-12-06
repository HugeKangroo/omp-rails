// Loaded by the real OMP binary in the loopback test. Seed an actual compacted session branch.
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { OmpHostContext, OmpHostExtensionApi } from "../../src/omp/host-adapter.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import type { RoleSpec } from "../../src/core/types.ts";

interface ProbeSessionManager {
  appendMessage(message: { role: "user"; content: string; timestamp: number }): string;
  appendCompaction(summary: string, shortSummary: string, firstKeptEntryId: string, tokensBefore: number): string;
}
type ProbeApi = OmpHostExtensionApi & { pi: { SessionManager: { inMemory(cwd: string): ProbeSessionManager } } };

export default function stageProbe(pi: ProbeApi): void {
  pi.on("session_start", async (_event: unknown, ctx: OmpHostContext & { cwd: string }) => {
    const store = new EnhanceStore(path.join(ctx.cwd, ".omp-enhance", "state.sqlite"));
    const report = path.join(ctx.cwd, "probe-result.json");
    try {
      const sm = pi.pi.SessionManager.inMemory(ctx.cwd);
      sm.appendMessage({ role: "user", content: "old context", timestamp: 1 });
      const kept = sm.appendMessage({ role: "user", content: "retained message", timestamp: 2 });
      sm.appendCompaction("phase69-native-summary", "summary", kept, 8192);
      const stageApi = { ...pi, pi: { ...pi.pi, SessionManager: { inMemory: () => sm } } };
      const role: RoleSpec = {
        id: "probe", name: "Probe", description: "Loopback reader", stance: "Read the fixture", method: ["Read"],
        permissions: { tools: ["read"], writable: [], protected: ["**"] }, exit: { requireToolEvidence: false, criteria: [] },
        source: "builtin", filePath: "", contentSha256: "",
      };
      const runner = createOmpRoleSessionRunner(stageApi, ctx);
      const outcome = await runner.runRoleTurn({
        cwd: ctx.cwd, store, role, mandate: store.upsertMandate({ goal: "Keep phase69-anchor-constraint" }),
        epistemicItems: [], upstreamHandoff: null, toTarget: "user", conditioningPrompt: "Probe\nStance:\nRead.",
        taskPrompt: "phase69-stage-input", stageId: "probe", stallTimeoutMs: 15_000,
      });
      writeFileSync(report, JSON.stringify({ calls: outcome.observedCalls, error: outcome.hostError ?? undefined }));
    } catch (error) {
      writeFileSync(report, JSON.stringify({ error: String(error) }));
    } finally {
      store.close();
    }
  });
}

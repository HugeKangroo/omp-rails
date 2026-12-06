import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnhanceStore } from "../../src/core/store.ts";
import { projectWaitingContext } from "../../src/omp/settlement-context.ts";
import { fixture, flowId, sid } from "./phase58-outbox-fixture.ts";

test("a queued question is resolved at model consumption, including peer cancellation and a different recipient", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "late-waiting-"));
  const sent = Promise.withResolvers<void>();
  const f = fixture(cwd, () => { sent.resolve(); return true; }, true);
  const peer = new EnhanceStore(f.ws.store.dbPath);
  try {
    await f.start();
    await sent.promise;
    const notice = f.branch.find(e => e.customType === "omp-enhance-flow-event");
    expect(notice.content).not.toContain("enhance_flow_control");
    expect(notice.content).not.toContain("Which layout?");
    const messages = [{ role: "custom", ...notice }];
    const project = () => projectWaitingContext(messages, () => [f.ws], () => sid)?.messages[0]?.content;
    expect(project()).toContain("Which layout?");
    expect(project()).toContain("enhance_flow_control");
    expect(projectWaitingContext(messages, () => [f.ws], () => "different session")).toBeUndefined();
    expect(peer.cancelFlowCheckpoint(flowId).cancelled).toBe(true);
    expect(project()).toContain("Flow history");
    expect(project()).not.toContain("enhance_flow_control");
    expect(project()).not.toContain("Which layout?");
    expect(notice.details.triggerTurn).toBe(true);
    expect(f.hub.replayUndeliveredSettlements(f.ctx)).toBe(0);
  } finally { peer.close(); await f.hub.shutdownAll(f.ctx); rmSync(cwd, { recursive: true, force: true }); }
});

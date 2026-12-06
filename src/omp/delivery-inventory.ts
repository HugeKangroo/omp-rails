import { detectDocDrift } from "../core/doc-drift.ts";
import type { ArtifactRecord, FlowMachineState, HandoffEnvelope } from "../core/types.ts";
import { verifyPublishedArtifact, type PublishedTarget } from "../flow/delivery-target.ts";
import { collectEnvelopeExpectations, publishedEnvelopes } from "../flow/delivery-verify.ts";
import { CREATIVE_MEDIA_EXT_RE } from "../flow/handoff.ts";
import { extractAcceptanceFileRefs } from "../flow/handoff-coverage.ts";
import { snapshotFromCheckpoint } from "../flow/state-helpers.ts";
import type { ManagedWorkspace } from "./workspace.ts";

export interface LiveMediaArtifact { path: string; sha256: string; byteSize: number; }
interface DriftedArtifactRecord { path: string; expectedSha256: string; status: "missing" | "modified"; actualSha256?: string; }

export function resolveLiveDeliveredInventory(
  ws: ManagedWorkspace, activeEnvs: readonly HandoffEnvelope[], acceptance: readonly string[],
  target?: PublishedTarget | null, sources?: readonly ArtifactRecord[],
) {
  const negatedSet = new Set(extractAcceptanceFileRefs(acceptance).negated.map((p) => p.toLowerCase()));
  const changedFiles: string[] = [];
  const liveAll: LiveMediaArtifact[] = [], liveMedia: LiveMediaArtifact[] = [], drifted: DriftedArtifactRecord[] = [];
  const { expectedArtifacts, expectedDeleted } = collectEnvelopeExpectations(activeEnvs);
  for (const rel of expectedDeleted) {
    const live = verifyPublishedArtifact(ws.cwd, rel, null, target);
    if (live.ok) changedFiles.push(rel);
    else drifted.push({ path: rel, expectedSha256: "(deleted)", status: "modified" });
  }
  for (const s of sources ?? expectedArtifacts.values()) {
    if (negatedSet.has(s.path.toLowerCase())) continue;
    const live = verifyPublishedArtifact(ws.cwd, s.path, s, target);
    if (!live.ok || live.byteSize === undefined) {
      drifted.push({ path: s.path, expectedSha256: s.sha256, actualSha256: live.actualDigest, status: live.reason === "missing" ? "missing" : "modified" });
      continue;
    }
    const item: LiveMediaArtifact = { path: s.path, sha256: s.sha256, byteSize: live.byteSize };
    liveAll.push(item);
    // A verification-only Flow can expose inspected inputs in its inventory.
    if (expectedArtifacts.has(s.path)) changedFiles.push(s.path);
    if (CREATIVE_MEDIA_EXT_RE.test(s.path)) liveMedia.push(item);
  }
  return { liveAll, liveMedia, drifted, changedFiles };
}

export function completedDeliveryDocDrift(ws: ManagedWorkspace, changedFiles: readonly string[]) {
  return changedFiles.length ? detectDocDrift({ cwd: ws.cwd, changedFiles, isProjectTrusted: ws.isTrusted === true }) : null;
}

export function settledReportDocDrift(
  ws: ManagedWorkspace, flowId: string, live: FlowMachineState | null | undefined, receipts: HandoffEnvelope[],
  acceptance: readonly string[], target?: PublishedTarget | null,
) {
  try {
    const checkpoint = live?.status !== "completed" && ws.store?.isClosed() === false ? ws.store.getFlowCheckpoint(flowId) : null;
    const state = live?.status === "completed" ? JSON.stringify(live) : checkpoint?.machineStateJson;
    const published = publishedEnvelopes(state, receipts);
    const publishedTarget = target ?? (live?.status === "completed" ? live : checkpoint && snapshotFromCheckpoint(checkpoint, ws.cwd).graphSnapshot);
    const inventory = resolveLiveDeliveredInventory(ws, published, acceptance, publishedTarget);
    return completedDeliveryDocDrift(ws, inventory.changedFiles);
  } catch {
    // A malformed historical receipt cannot prevent persistence of the settlement report.
    return null;
  }
}

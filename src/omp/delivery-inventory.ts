import { detectDocDrift } from "../core/doc-drift.ts";
import type { DigestVerifyResult } from "../core/fs.ts";
import type { ArtifactRecord } from "../core/types.ts";
import { verifyPublishedArtifact, previewDocTargets } from "../flow/delivery-target.ts";
import { collectEnvelopeExpectations } from "../flow/delivery-verify.ts";
import { CREATIVE_MEDIA_EXT_RE } from "../flow/handoff.ts";
import { extractAcceptanceFileRefs } from "../flow/handoff-coverage.ts";
import type { ReportDelivery } from "./delivery-projection.ts";
import type { ManagedWorkspace } from "./workspace.ts";

export interface LiveMediaArtifact { path: string; sha256: string; byteSize: number; }
interface DriftedArtifactRecord { path: string; expectedSha256: string; status: "missing" | "modified"; actualSha256?: string; }

export function reportInventory(ws: ManagedWorkspace, delivery: ReportDelivery, acceptance: readonly string[]) {
  const { expectedArtifacts, expectedDeleted } = collectEnvelopeExpectations(delivery.receipts);
  const negated = new Set(extractAcceptanceFileRefs(acceptance).negated.map(p => p.toLowerCase()));
  const { target, net, uncertain } = delivery;
  const retained = (file: string) => !net || net.has(file);
  const changed = new Map<string, ArtifactRecord | null>();
  for (const [file, art] of expectedArtifacts) if (retained(file) && !negated.has(file.toLowerCase())) changed.set(file, art);
  for (const file of expectedDeleted) if (retained(file)) changed.set(file, null);
  const checks = new Map<string, DigestVerifyResult>();
  function verify(file: string, art: ArtifactRecord | null) {
    let result = checks.get(file);
    if (!result) {
      result = verifyPublishedArtifact(ws.cwd, file, art, target, expectedArtifacts.keys());
      checks.set(file, result);
    }
    return result;
  }
  return {
    summary(sources: readonly ArtifactRecord[]) {
      const liveAll: LiveMediaArtifact[] = [], liveMedia: LiveMediaArtifact[] = [], drifted: DriftedArtifactRecord[] = [];
      for (const file of expectedDeleted) {
        if (retained(file) && !verify(file, null).ok) drifted.push({ path: file, expectedSha256: "(deleted)", status: "modified" });
      }
      // A verification-only Flow may also expose inspected inputs.
      for (const source of sources) {
        const file = source.path;
        if (expectedDeleted.has(file) || negated.has(file.toLowerCase()) || (expectedArtifacts.has(file) && !retained(file))) continue;
        const art = expectedArtifacts.get(file) ?? source;
        const live = verify(file, art);
        if (!live.ok || live.byteSize === undefined) {
          drifted.push({ path: file, expectedSha256: art.sha256, actualSha256: live.actualDigest, status: live.reason === "missing" ? "missing" : "modified" });
          continue;
        }
        const item = { path: file, sha256: art.sha256, byteSize: live.byteSize };
        liveAll.push(item);
        if (CREATIVE_MEDIA_EXT_RE.test(file)) liveMedia.push(item);
      }
      return { liveAll, liveMedia, drifted };
    },
    docDrift() {
      if (!changed.size || target?.unavailable) return null;
      // Match the cheap path rules first. Only evidence that can trigger or mute
      // a hint needs a live digest check when rendering an asynchronous event.
      const changedFiles = [...changed.keys()].filter(file => !uncertain?.has(file));
      return detectDocDrift({
        cwd: ws.cwd, changedFiles, rules: ws.readDocSyncRules?.() ?? null,
        verifyChangedFile: file => verify(file, changed.get(file)!).ok,
        defaultDocs: target?.mergedRef ? () => previewDocTargets(ws.cwd, target) : undefined,
      });
    },
  };
}

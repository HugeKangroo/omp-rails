import { lstatSync } from "node:fs";
import path from "node:path";
import { verifyArtifactDigest, type DigestVerifyResult, type SnapshotEntry } from "../core/fs.ts";
import type { HandoffEnvelope, ArtifactRecord } from "../core/types.ts";
import { collectEnvelopeExpectations } from "./delivery-verify.ts";
import { runGit, verifyCommitPath } from "./git-delivery.ts";

export interface PublishedTarget {
  mergedRef?: string | null;
  mergedCommitSha?: string | null;
}

// A successful preview publishes a named ref and its pinned SHA. Never fall
// back to the main workspace when a published ref disappears or moves.
export function verifyPublishedArtifact(
  cwd: string, rel: string, expected: (Pick<SnapshotEntry, "sha256" | "digestKind"> & { byteSize?: number }) | null,
  target?: PublishedTarget | null,
): DigestVerifyResult {
  if (!target?.mergedRef) {
    const file = path.resolve(cwd, rel);
    if (expected) return verifyArtifactDigest(file, expected);
    try {
      return lstatSync(file, { throwIfNoEntry: false }) ? { ok: false, reason: "content_drifted" } : { ok: true };
    } catch { return { ok: false, reason: "unreadable" }; }
  }
  const sha = target.mergedCommitSha;
  const ref = runGit(cwd, ["rev-parse", "--verify", "--end-of-options", `refs/heads/${target.mergedRef}`]);
  if (!sha || !ref.ok || ref.stdout !== sha) return { ok: false, reason: "content_drifted" };
  try {
    const reason = verifyCommitPath(cwd, sha, rel, expected);
    if (reason) return { ok: false, reason: reason === "not a blob" || reason === "reappeared" ? "content_drifted" : reason };
    if (!expected) return { ok: true };
    return { ok: true, actualDigest: expected.sha256, actualKind: expected.digestKind, byteSize: expected.byteSize };
  } catch { return { ok: false, reason: "unreadable" }; }
}


// Include successful deletions in the same final receipt projection as landing.
// Follow-up checks may also depend on inspected inputs outside the delivered diff.
export function publishedDeliveryIssues(
  cwd: string, envelopes: readonly HandoffEnvelope[], target?: PublishedTarget | null,
  inputs: readonly ArtifactRecord[] = [],
): string[] {
  const issues: string[] = [];
  try {
    const { expectedArtifacts, expectedDeleted } = collectEnvelopeExpectations(envelopes);
    for (const art of inputs) {
      if (!expectedArtifacts.has(art.path) && !expectedDeleted.has(art.path)) expectedArtifacts.set(art.path, art);
    }
    for (const p of [...expectedArtifacts.keys(), ...expectedDeleted]) {
      const check = verifyPublishedArtifact(cwd, p, expectedArtifacts.get(p) ?? null, target);
      if (!check.ok) issues.push(`${p} (${check.reason})`);
    }
  } catch (err) { issues.push(String(err)); }
  return issues;
}

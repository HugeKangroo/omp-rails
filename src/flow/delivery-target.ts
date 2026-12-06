import path from "node:path";
import { deletedFileIsAbsent, hasNestedFile, verifyArtifactDigest, type DigestVerifyResult, type SnapshotEntry } from "../core/fs.ts";
import type { HandoffEnvelope, ArtifactRecord } from "../core/types.ts";
import { collectEnvelopeExpectations } from "./delivery-verify.ts";
import { runGit, verifyCommitPath } from "./git-delivery.ts";

export interface PublishedTarget {
  mergedRef?: string | null;
  mergedCommitSha?: string | null;
  unavailable?: string;
}

// A successful preview publishes a named ref and its pinned SHA. Never fall
// back to the main workspace when a published ref disappears or moves.
export function verifyPublishedArtifact(
  cwd: string, rel: string, expected: (Pick<SnapshotEntry, "sha256" | "digestKind"> & { byteSize?: number }) | null,
  target?: PublishedTarget | null, deliveredFiles: Iterable<string> = [],
): DigestVerifyResult {
  if (target?.unavailable) return { ok: false, reason: "unreadable" };
  if (!target?.mergedRef) {
    const file = path.resolve(cwd, rel);
    if (expected) return verifyArtifactDigest(file, expected);
    try {
      return deletedFileIsAbsent(cwd, rel, deliveredFiles) ? { ok: true } : { ok: false, reason: "content_drifted" };
    } catch { return { ok: false, reason: "unreadable" }; }
  }
  const sha = target.mergedCommitSha;
  const ref = runGit(cwd, ["rev-parse", "--verify", "--end-of-options", `refs/heads/${target.mergedRef}`]);
  if (!sha || !ref.ok || ref.stdout !== sha) return { ok: false, reason: "content_drifted" };
  try {
    const reason = verifyCommitPath(cwd, sha, rel, expected, !expected && hasNestedFile(rel, deliveredFiles));
    if (reason) return { ok: false, reason: reason === "not a blob" || reason === "reappeared" ? "content_drifted" : reason };
    if (!expected) return { ok: true };
    return { ok: true, actualDigest: expected.sha256, actualKind: expected.digestKind, byteSize: expected.byteSize };
  } catch { return { ok: false, reason: "unreadable" }; }
}


// Default doc destinations must be read from the same pinned tree as the delivery.
export function previewDocTargets(cwd: string, target: PublishedTarget): string[] {
  if (!target.mergedCommitSha) return [];
  const entries = runGit(cwd, ["--literal-pathspecs", "ls-tree", "-z", target.mergedCommitSha, "--", "README.md", "docs"]);
  if (!entries.ok) return [];
  const docs: string[] = [];
  for (const row of entries.raw.split("\0")) {
    const [metadata, name] = row.split("\t");
    if (name === "README.md" && /^100(?:644|755) blob /.test(metadata!)) docs.push(name);
    if (name === "docs" && metadata?.startsWith("040000 tree ")) docs.push("docs/");
  }
  return docs;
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
    const writes = [...expectedArtifacts.keys()];
    for (const art of inputs) {
      if (!expectedArtifacts.has(art.path) && !expectedDeleted.has(art.path)) expectedArtifacts.set(art.path, art);
    }
    for (const p of [...expectedArtifacts.keys(), ...expectedDeleted]) {
      const check = verifyPublishedArtifact(cwd, p, expectedArtifacts.get(p) ?? null, target, writes);
      if (!check.ok) issues.push(`${p} (${check.reason})`);
    }
  } catch (err) { issues.push(String(err)); }
  return issues;
}

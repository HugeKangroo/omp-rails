import { createHash } from "node:crypto";
import type { HandoffEnvelope, VerificationEvidenceRecord } from "../core/types.ts";

// Gates have no role-tool trace. Bind the observed outcome to the board event
// at execution time, including earlier attempts that the latest node replaces.
export function gateReceipt(env: HandoffEnvelope, evidence: VerificationEvidenceRecord, passed: boolean) {
  const digest = createHash("sha256").update(JSON.stringify([
    env.id, env.mandateId, env.mandateRev, passed, evidence.stageId, evidence.toolCallId, evidence.command,
    evidence.exitCode, evidence.testedTreeFingerprint, evidence.testedCommitSha, evidence.outputSnippet,
    Object.entries(evidence.metrics ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
  ])).digest("hex");
  return { handoffId: env.id, digest };
}

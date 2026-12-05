import type { Database } from "bun:sqlite";
import type { HandoffEnvelope } from "./types.ts";

export function saveHandoffRow(db: Database, envelope: HandoffEnvelope): void {
  db.query(
    [
      "INSERT OR REPLACE INTO handoffs (",
      "id, mandate_id, mandate_rev, parent_handoff_id, from_role, node_id, to_target, verdict, summary,",
      "artifacts, deleted_files, verified_facts, external_sources, verification_evidence, verification_scope,",
      "rework_category, consultations, open_risks, questions_for_user, escalation_target, feedback_for_upstream,",
      "observed_usage, transcript_path, created_at, stage_id, is_consultation_request, winner_node_id",
      ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ].join(" "),
  ).run(
    envelope.id, envelope.mandateId, envelope.mandateRev, envelope.parentHandoffId, envelope.fromRole, envelope.nodeId ?? null,
    envelope.toTarget, envelope.verdict, envelope.summary, JSON.stringify(envelope.artifacts),
    envelope.deletedFiles !== undefined ? JSON.stringify(envelope.deletedFiles) : null, JSON.stringify(envelope.verifiedFacts),
    envelope.externalSources?.length ? JSON.stringify(envelope.externalSources) : null,
    envelope.verificationEvidence !== undefined ? JSON.stringify(envelope.verificationEvidence) : null,
    envelope.verificationScope !== undefined ? JSON.stringify(envelope.verificationScope) : null, envelope.reworkCategory ?? null,
    envelope.consultations?.length ? JSON.stringify(envelope.consultations) : null,
    JSON.stringify(envelope.openRisks), envelope.questionsForUser !== undefined ? JSON.stringify(envelope.questionsForUser) : null,
    envelope.escalationTarget ?? null,
    envelope.feedbackForUpstream, envelope.observedUsage ? JSON.stringify(envelope.observedUsage) : null,
    envelope.transcriptPath ?? null, envelope.createdAt, envelope.stageId ?? null, envelope.isConsultationRequest ? 1 : null, envelope.winnerNodeId ?? null,
  );
}

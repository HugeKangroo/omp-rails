import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { findRoleBoundaryViolations } from "../core/authority.ts";
import {
  computeSnapshotFingerprint, matchesGlobList, normalizeRelPath, snapshotWorkspace, type SnapshotEntry,
} from "../core/fs.ts";
import { hasWriteBoundary, isCompanionTool, isPhysicallyReadOnlyTurn, isRoleReadOnly, isValidExecutionEvidence } from "../core/policy.ts";
import type { EnhanceStore } from "../core/store.ts";
import type {
  CheckAssertionSpec, ConsultationRecord, EscalationTarget, EvidenceContractSpec, ExpectedCoverageSpec,
  HandoffEnvelope, HandoffVerdict, Mandate, ObservedToolCall, ReworkCategory, RoleSpec,
  UsageSummary, VerificationEvidenceRecord, VerificationScope, VerifiedFact,
} from "../core/types.ts";
import { assertResolutionCoverage, assertResolutionReads } from "./merge-handoff.ts";
import {
  isRecognizedTestCommand, resolveJobExecution, verifyCommandExecutionEvidence, verifyQaTestExecution,
} from "./evidence.ts";
import {
  aggregatePendingVerification, buildInheritedCheckSeeds, getEffectiveMandateConstraints,
} from "./handoff-coverage.ts";
import {
  CREATIVE_MEDIA_EXT_RE, IMAGE_ARTIFACT_EXT_RE, runDomainHandoffVerifiers, runDomainPreHandoffVerifiers,
  VIDEO_ARTIFACT_EXT_RE, VISUAL_ARTIFACT_EXT_RE, type DomainVerifier,
} from "./domain-verifiers.ts";
import {
  assertReadyToolEvidence, buildArtifactRecords, collectExternalSourcesWithPrior, collectWorkspaceChangeSets,
  createEvidenceRefVerifier, normalizeAndAssertVerificationScope, registerAllowedCallId, verifyReadyExitContracts,
} from "./handoff-verify.ts";

export {
  aggregatePendingVerification, buildInheritedCheckSeeds, CREATIVE_MEDIA_EXT_RE, IMAGE_ARTIFACT_EXT_RE,
  isRecognizedTestCommand, VIDEO_ARTIFACT_EXT_RE, VISUAL_ARTIFACT_EXT_RE,
};

export class BoundaryViolationError extends Error {
  readonly violations: string[];
  readonly roleId: string;
  constructor(roleId: string, violations: readonly string[], note?: string) {
    const sorted = [...new Set(violations)].sort();
    super(`Role "${roleId}" violated workspace boundaries: ${sorted.join(", ")}${note ? ` ${note}` : ""}`);
    this.name = "BoundaryViolationError";
    this.roleId = roleId;
    this.violations = sorted;
  }
}

function findNestedEnhanceSubproject(cwd: string, relPath: string): string | null {
  const segs = normalizeRelPath(relPath).split("/").filter(Boolean);
  for (let i = segs.length - 1; i >= 1; i -= 1) {
    const prefix = segs.slice(0, i).join("/");
    if (existsSync(path.join(cwd, prefix, ".omp-enhance"))) return prefix;
  }
  return null;
}

export function evaluateRoleBoundaryViolations(input: {
  cwd: string; role: RoleSpec; before: ReadonlyMap<string, SnapshotEntry>; after: ReadonlyMap<string, SnapshotEntry>;
  beforeIntegrity?: ReadonlyMap<string, SnapshotEntry>; observedCalls?: readonly ObservedToolCall[];
  concurrentPeerWritableGlobs?: readonly string[]; claimedArtifactPaths?: readonly string[];
}): { violations: string[]; externalConcurrentChanges: string[]; externalSuspected: boolean; nestedSubprojects: string[] } {
  const raw = findRoleBoundaryViolations({
    cwd: input.cwd, before: input.before, after: input.after, role: input.role,
    ...(input.beforeIntegrity ? { beforeIntegrity: input.beforeIntegrity } : {}),
  });
  if (raw.length === 0) return { violations: [], externalConcurrentChanges: [], externalSuspected: false, nestedSubprojects: [] };
  const nestedSubprojects = [...new Set(raw.map((rel) => findNestedEnhanceSubproject(input.cwd, rel)).filter((p): p is string => Boolean(p)))].sort();
  const calls = input.observedCalls ?? [], readOnly = isRoleReadOnly(input.role);
  if (isPhysicallyReadOnlyTurn(input.role, readOnly, calls, isCompanionTool)) {
    return { violations: [], externalConcurrentChanges: raw, externalSuspected: true, nestedSubprojects };
  }
  const claimedSet = new Set((input.claimedArtifactPaths ?? []).map((p) => normalizeRelPath(path.relative(input.cwd, path.resolve(input.cwd, p)))));
  const isSelfReferenced = (rel: string): boolean =>
    claimedSet.has(rel) || calls.some((c) =>
      (c.touchedPaths ?? []).some((p) => normalizeRelPath(p) === rel)
      || (!c.isError && c.toolName === "ast_edit" && (c.touchedPaths ?? []).length === 0)
      || (typeof c.command === "string" && (c.command.includes(rel) || c.command.includes(path.basename(rel)))),
    );
  const peerGlobs = input.concurrentPeerWritableGlobs ?? [];
  if (peerGlobs.length > 0) {
    const peerChanges: string[] = [], ownViolations: string[] = [];
    for (const rel of raw) {
      if (!input.beforeIntegrity?.has(rel) && !isSelfReferenced(rel) && matchesGlobList(rel, peerGlobs)) peerChanges.push(rel);
      else ownViolations.push(rel);
    }
    if (peerChanges.length > 0) {
      return {
        violations: ownViolations, externalConcurrentChanges: peerChanges,
        externalSuspected: ownViolations.length === 0 || (calls.length > 0 && !ownViolations.some(isSelfReferenced)) || nestedSubprojects.length > 0,
        nestedSubprojects,
      };
    }
  }
  return { violations: raw, externalConcurrentChanges: [], externalSuspected: (calls.length > 0 && !raw.some(isSelfReferenced)) || nestedSubprojects.length > 0, nestedSubprojects };
}

export interface CreateHandoffInput {
  store: EnhanceStore; role: RoleSpec; cwd: string; summary: string; verdict: HandoffVerdict;
  mandate?: Mandate | null; defaultGoal?: string; sessionId?: string | null; flowId?: string | null;
  stageId?: string; parentHandoffId?: string | null; toTarget?: string; artifactPaths?: readonly string[];
  baselineSnapshot?: ReadonlyMap<string, SnapshotEntry> | null; baselineConfigSnapshot?: ReadonlyMap<string, SnapshotEntry> | null;
  afterSnapshot?: ReadonlyMap<string, SnapshotEntry> | null; enforceConfigIntegrity?: boolean;
  resolutionConflicts?: readonly string[]; deletedFiles?: readonly string[];
  observedCalls?: readonly ObservedToolCall[]; verifiedFacts?: readonly VerifiedFact[];
  verificationScope?: VerificationScope | null; expectedCoverage?: readonly ExpectedCoverageSpec[];
  evidenceContracts?: readonly EvidenceContractSpec[]; checkAssertions?: readonly CheckAssertionSpec[]; reworkCategory?: ReworkCategory | null;
  openRisks?: readonly string[]; questionsForUser?: readonly string[]; escalationTarget?: EscalationTarget;
  winnerNodeId?: string; feedbackForUpstream?: string | null; observedUsage?: UsageSummary | null; isConsultation?: boolean;
  visionCapable?: boolean | null; hasVisionConsultant?: boolean; consultations?: readonly ConsultationRecord[];
  nodeId?: string; nodeAcceptance?: readonly string[]; isFinalContractStage?: boolean;
  concurrentPeerWritableGlobs?: readonly string[]; priorTurnChangedPaths?: readonly string[]; priorTurnDeletedPaths?: readonly string[];
  domainVerifiers?: readonly DomainVerifier[];
}

function checkBoundaryAndCollectExternal(
  input: CreateHandoffInput, after: ReadonlyMap<string, SnapshotEntry>, observedCalls: readonly ObservedToolCall[], feedbackForUpstream: string | null,
): Set<string> {
  if (!input.baselineSnapshot) return new Set();
  const checkIntegrity = input.enforceConfigIntegrity === true || hasWriteBoundary(input.role);
  const evalRes = evaluateRoleBoundaryViolations({
    cwd: input.cwd, role: input.role, before: input.baselineSnapshot, after, observedCalls,
    ...(input.concurrentPeerWritableGlobs ? { concurrentPeerWritableGlobs: input.concurrentPeerWritableGlobs } : {}),
    ...(input.artifactPaths ? { claimedArtifactPaths: input.artifactPaths } : {}),
    ...(checkIntegrity && input.baselineConfigSnapshot ? { beforeIntegrity: input.baselineConfigSnapshot } : {}),
  });
  if (evalRes.violations.length > 0) {
    const subNote = evalRes.nestedSubprojects.length > 0 ? `; nested subproject(s): ${evalRes.nestedSubprojects.join(", ")}` : "";
    const fb = input.verdict === "rejected" && feedbackForUpstream ? `; preserved rejected feedback: ${feedbackForUpstream.slice(0, 180)}` : "";
    const note = evalRes.externalSuspected ? `(possible external concurrent edit; no observed tool call referenced these paths${subNote}${fb})` : (subNote || fb ? `(${`${subNote}${fb}`.slice(2)})` : undefined);
    throw new BoundaryViolationError(input.role.id, evalRes.violations, note);
  }
  return new Set(evalRes.externalConcurrentChanges);
}

function buildAllowedEvidenceIndex(
  executionCalls: readonly ObservedToolCall[], artifacts: readonly import("../core/types.ts").ArtifactRecord[],
  mandateArtifacts: readonly import("../core/types.ts").ArtifactRecord[], after: ReadonlyMap<string, SnapshotEntry>,
  consultations?: readonly ConsultationRecord[],
) {
  const allowedCallAndHash = new Set<string>(), allowedFilePaths = new Set<string>(), validCallIds: string[] = [];
  for (const call of executionCalls) {
    if (!isValidExecutionEvidence(call.toolName, call.isError, call)) continue;
    registerAllowedCallId(allowedCallAndHash, call.toolCallId);
    if (call.subagentSummary) registerAllowedCallId(allowedCallAndHash, call.subagentSummary);
    validCallIds.push(call.toolCallId);
  }
  for (const artifact of [...artifacts, ...mandateArtifacts]) {
    if (after.get(artifact.path)?.sha256 === artifact.sha256) { allowedCallAndHash.add(artifact.sha256); allowedFilePaths.add(artifact.path); }
  }
  for (const c of consultations ?? []) {
    if (c.handoffId) registerAllowedCallId(allowedCallAndHash, c.handoffId);
    if (c.targetRole) { allowedCallAndHash.add(`@${c.targetRole}`); allowedCallAndHash.add(`consultation:${c.targetRole}`); }
  }
  return { allowedCallAndHash, allowedFilePaths, validCallIds };
}

function appendConcurrentAndThinRisks(
  extraRisks: string[], externalConcurrentSet: ReadonlySet<string>, readOnlyCallPaths: ReadonlySet<string>,
  explicitRelPaths: ReadonlySet<string>, externalThinWarnings: readonly string[], openRisks: readonly string[] | undefined, normalizedScope: VerificationScope | undefined,
): void {
  if (externalConcurrentSet.size > 0) {
    const extList = [...externalConcurrentSet].sort();
    extraRisks.push(`External concurrent workspace change(s) observed during read-only turn: ${extList.join(", ")}`);
    const drifted = extList.filter((rel) => readOnlyCallPaths.has(rel) || explicitRelPaths.has(rel));
    if (drifted.length > 0) extraRisks.push(`Input file(s) changed concurrently during read-only inspection (input_drift): ${drifted.join(", ")}`);
  }
  if (externalThinWarnings.length > 0) {
    const disclosed = [...(openRisks ?? []), ...(normalizedScope?.unchecked ?? []), ...(normalizedScope?.environmentGaps ?? [])].join("\n");
    if (!/(?:thin|truncat|incomplete|toc|missing.*(?:body|section|text)|未含.*正文|正文.*缺失|截断)/i.test(disclosed)) extraRisks.push(...new Set(externalThinWarnings));
  }
}

function collectRequiredArtifactsAndExecution(
  input: CreateHandoffInput, after: ReadonlyMap<string, SnapshotEntry>, afterPaths: readonly string[],
  candidates: Set<string>, executionCalls: readonly ObservedToolCall[],
): VerificationEvidenceRecord[] | undefined {
  if (input.verdict !== "ready" || input.isConsultation) return undefined;
  if ((input.role.exit.requiredArtifacts?.length ?? 0) > 0) {
    const missing: string[] = [];
    for (const pattern of input.role.exit.requiredArtifacts!) {
      const matched = afterPaths.filter((p) => matchesGlobList(p, [pattern]));
      if (matched.length === 0) missing.push(pattern); else for (const hit of matched) candidates.add(hit);
    }
    if (missing.length > 0) throw new Error(`Role "${input.role.id}" cannot submit verdict="ready" without required deliverable artifact(s): ${missing.join(", ")}.`);
  }
  const needsExecEv = input.role.exit.requireTestExecution || input.role.exit.requireCommandVerification || (input.role.exit.requiredChecks?.length ?? 0) > 0;
  if (!needsExecEv) return undefined;
  return !input.role.exit.requireTestExecution && input.role.exit.requireCommandVerification
    ? verifyCommandExecutionEvidence(input.role.id, executionCalls, after, input.store, input.stageId, input.role.exit.requiredChecks)
    : verifyQaTestExecution(input.role.id, executionCalls, after, input.store, input.stageId, input.role.exit.requiredChecks);
}

function assembleHandoffEnvelope(
  input: CreateHandoffInput, mandate: Mandate, summary: string, feedbackForUpstream: string | null, questionsForUser: string[],
  artifacts: import("../core/types.ts").ArtifactRecord[], deletedFiles: string[], verifiedFacts: VerifiedFact[],
  externalSources: import("../core/types.ts").ExternalSourceRecord[], verificationEvidence: VerificationEvidenceRecord[] | undefined,
  normalizedScope: VerificationScope | undefined, extraRisks: string[],
): HandoffEnvelope {
  const isIndepRole = Boolean(input.role.independentVerification || isRoleReadOnly(input.role) || input.role.exit.requireTestExecution || input.role.exit.requireCommandVerification);
  const env: HandoffEnvelope = {
    id: randomUUID(), mandateId: mandate.id, mandateRev: mandate.rev, parentHandoffId: input.parentHandoffId ?? null,
    fromRole: input.role.id, toTarget: input.toTarget ?? "user", verdict: input.verdict, summary, artifacts, verifiedFacts,
    openRisks: [...(input.openRisks ?? []), ...extraRisks], feedbackForUpstream,
    observedUsage: input.isConsultation ? null : input.observedUsage ?? null, createdAt: new Date().toISOString(),
  };
  if (input.nodeId) env.nodeId = input.nodeId; if (isIndepRole) env.isIndependentVerifier = true;
  if (deletedFiles.length > 0) env.deletedFiles = deletedFiles; if (externalSources.length > 0) env.externalSources = externalSources;
  if (verificationEvidence) env.verificationEvidence = verificationEvidence; if (normalizedScope) env.verificationScope = normalizedScope;
  if (input.reworkCategory) env.reworkCategory = input.reworkCategory;
  if (input.consultations?.length) env.consultations = input.consultations.map((c) => ({ ...c, inspectedPaths: [...(c.inspectedPaths ?? [])] }));
  if (questionsForUser.length > 0) env.questionsForUser = questionsForUser;
  if (input.verdict === "needs_input") env.escalationTarget = input.escalationTarget === "coordinator" ? "coordinator" : "user";
  if (input.stageId) env.stageId = input.stageId; if (input.isConsultation) env.isConsultationRequest = true;
  if (input.winnerNodeId?.trim()) env.winnerNodeId = input.winnerNodeId.trim();
  return env;
}

function verifyFactsList(
  verifiedFacts: readonly VerifiedFact[],
  verifyRef: (rawRef: string, label: string, fieldKind: "verifiedFacts" | "verificationScope.checks", basis?: VerifiedFact["basis"]) => void,
): void {
  for (const fact of verifiedFacts) {
    const ref = fact.evidenceRef?.trim();
    if (!ref) throw new Error(`Unverified verifiedFacts evidenceRef "${fact.evidenceRef}" for claim "${fact.claim}" (empty evidenceRef).`);
    verifyRef(ref, `claim "${fact.claim}"`, "verifiedFacts", fact.basis);
  }
}

export function createAndVerifyHandoff(input: CreateHandoffInput): HandoffEnvelope {
  const summary = input.summary.trim();
  if (!summary) throw new Error("Handoff summary must be non-empty.");
  const feedbackForUpstream = input.feedbackForUpstream?.trim() || null;
  if (input.verdict === "rejected" && !feedbackForUpstream) throw new Error("A rejected handoff requires concrete reproduction/mismatch feedback in feedbackForUpstream.");
  const rawQuestions = (input.questionsForUser ?? []).map((q) => q.trim()).filter(Boolean);
  const questionsForUser = rawQuestions.length > 0 ? rawQuestions : (input.verdict === "needs_input" ? [summary] : []);
  const observedCalls = input.observedCalls ?? [], after = input.afterSnapshot ?? snapshotWorkspace(input.cwd);
  const existingMandate = input.mandate ?? input.store.getActiveMandate({ ...(input.flowId ? { flowId: input.flowId } : {}), ...(input.sessionId ? { sessionId: input.sessionId } : {}) });
  const currentTreeFp = computeSnapshotFingerprint(after);
  const executionCalls = observedCalls.filter((c) => c.toolName !== "enhance_job" || (c.testedTreeFingerprint === currentTreeFp && resolveJobExecution(c, input.store, existingMandate)));
  assertReadyToolEvidence(input.role, input.verdict, input.isConsultation, executionCalls);
  const externalConcurrentSet = checkBoundaryAndCollectExternal(input, after, observedCalls, feedbackForUpstream);
  const afterPaths = [...after.keys()], changes = collectWorkspaceChangeSets(input, after, observedCalls, externalConcurrentSet);
  const verificationEvidence = collectRequiredArtifactsAndExecution(input, after, afterPaths, changes.candidates, executionCalls);
  const mandateArtifacts = existingMandate ? input.store.listArtifacts(existingMandate.id) : [], resolvedCwd = path.resolve(input.cwd);
  runDomainPreHandoffVerifiers({
    cwd: resolvedCwd, role: input.role, verdict: input.verdict, isConsultation: input.isConsultation, after, afterPaths,
    hasBaselineSnapshot: Boolean(input.baselineSnapshot), turnChangedSet: changes.turnChangedSet, explicitRelPaths: changes.explicitRelPaths, mandateArtifacts,
  }, input.domainVerifiers);
  const artifacts = buildArtifactRecords(input, after, changes), deletedFiles = [...changes.deletedSet].sort();
  if (input.resolutionConflicts && input.verdict === "ready" && !input.isConsultation) {
    assertResolutionCoverage(input.resolutionConflicts, { artifacts, deletedFiles }, changes.explicitRelPaths);
    assertResolutionReads(input.resolutionConflicts, artifacts, observedCalls, input.stageId);
  }
  const { allowedCallAndHash, allowedFilePaths, validCallIds } = buildAllowedEvidenceIndex(executionCalls, artifacts, mandateArtifacts, after, input.consultations);
  const observedExternalSources = collectExternalSourcesWithPrior(input, observedCalls, existingMandate);
  const { verifyRef, citedSearchSources, externalThinWarnings } = createEvidenceRefVerifier({ resolvedCwd, after, afterPaths, allowedCallAndHash, allowedFilePaths, observedExternalSources, validCallIds, observedCalls });
  const verifiedFacts = [...(input.verifiedFacts ?? [])];
  verifyFactsList(verifiedFacts, verifyRef);
  const mandate = existingMandate ?? input.store.upsertMandate({ goal: input.defaultGoal?.trim() || summary, ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.flowId ? { flowId: input.flowId } : {}) });
  const { normalizedScope, effAcceptance } = normalizeAndAssertVerificationScope(input, resolvedCwd, mandate, artifacts, after, changes, executionCalls, currentTreeFp, validCallIds.length > 0, verifyRef);
  if (input.verdict === "ready" && !input.isConsultation) verifyReadyExitContracts(input, resolvedCwd, mandate, summary, afterPaths, artifacts, observedCalls, verifiedFacts, normalizedScope);
  const extraRisks = runDomainHandoffVerifiers({
    cwd: resolvedCwd, role: input.role, verdict: input.verdict, isConsultation: input.isConsultation, afterPaths, artifacts,
    baselineSnapshot: input.baselineSnapshot, turnChangedSet: changes.turnChangedSet, deletedSet: changes.deletedSet, explicitRelPaths: changes.explicitRelPaths,
    mandateScopeText: [mandate.goal, ...getEffectiveMandateConstraints(mandate), ...effAcceptance].join("\n"),
    summary, verifiedFacts, scope: normalizedScope, consultations: input.consultations, visionCapable: input.visionCapable, hasVisionConsultant: input.hasVisionConsultant,
  }, input.domainVerifiers);
  appendConcurrentAndThinRisks(extraRisks, externalConcurrentSet, changes.readOnlyCallPaths, changes.explicitRelPaths, externalThinWarnings, input.openRisks, normalizedScope);
  const externalSources = [...observedExternalSources.filter((s) => s.kind !== "search"), ...citedSearchSources.filter((s, i, arr) => arr.findIndex((x) => x.url === s.url) === i)];
  const envelope = assembleHandoffEnvelope(input, mandate, summary, feedbackForUpstream, questionsForUser, artifacts, deletedFiles, verifiedFacts, externalSources, verificationEvidence, normalizedScope, extraRisks);
  input.store.recordArtifacts(mandate.id, artifacts);
  input.store.saveHandoff(envelope);
  return envelope;
}

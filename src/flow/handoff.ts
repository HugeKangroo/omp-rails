import { randomUUID } from "node:crypto";
import { deletedFileIsAbsent } from "../core/fs.ts";
import { existsSync } from "node:fs";
import path from "node:path";
import { findRoleBoundaryViolations, getRoleProtectedGlobs } from "../core/authority.ts";
import {
  computeSnapshotFingerprint, diffSnapshots, matchesGlobList, normalizeRelPath, snapshotWorkspace,
  type SnapshotEntry,
} from "../core/fs.ts";
import { collectObservedExternalSources, verifyExternalEvidenceRef } from "../core/external-sources.ts";
import { hasWriteBoundary, isCompanionTool, isPhysicallyReadOnlyTurn, isRoleReadOnly, isValidExecutionEvidence } from "../core/policy.ts";
import type { EnhanceStore } from "../core/store.ts";
import type {
  ArtifactRecord, CheckAssertionSpec, ConsultationRecord, EscalationTarget, EvidenceContractSpec, ExpectedCoverageSpec,
  ExternalSourceRecord, HandoffEnvelope, HandoffVerdict, Mandate, ObservedToolCall, ReworkCategory, RoleSpec,
  UsageSummary, VerificationCheckItem, VerificationEvidenceRecord, VerificationScope, VerifiedFact,
} from "../core/types.ts";
import { assertResolutionCoverage, assertResolutionReads } from "./merge-handoff.ts";
import { runHandoffCheckAssertions } from "./check-assertions.ts";
import {
  countFileLines, extractEvidenceLineRanges, findUnresolvedTaskToolGaps, isRecognizedTestCommand, MAX_LINE_CHECK_BYTES,
  resolveJobExecution, splitCompoundEvidenceRefs, stripEvidenceSelectorAndNotes, verifyCommandExecutionEvidence, verifyQaTestExecution,
} from "./evidence.ts";
import {
  aggregatePendingVerification, buildInheritedCheckSeeds, extractAcceptanceFileRefs, getEffectiveMandateAcceptance,
  getEffectiveMandateConstraints, verifyAcceptanceDeliverables, verifyDeliverableCoverage, verifyEvidenceGapConsistency,
} from "./handoff-coverage.ts";
import {
  CREATIVE_MEDIA_EXT_RE, IMAGE_ARTIFACT_EXT_RE, runDomainHandoffVerifiers, runDomainPreHandoffVerifiers,
  VIDEO_ARTIFACT_EXT_RE, VISUAL_ARTIFACT_EXT_RE, type DomainVerifier,
} from "./domain-verifiers.ts";

export {
  aggregatePendingVerification, buildInheritedCheckSeeds, CREATIVE_MEDIA_EXT_RE, IMAGE_ARTIFACT_EXT_RE,
  isRecognizedTestCommand, VIDEO_ARTIFACT_EXT_RE, VISUAL_ARTIFACT_EXT_RE,
};

const TEST_GLOBS = ["test/**", "tests/**", "**/*.test.*", "**/*.spec.*"] as const;
const EVIDENCE_ID_PREFIX_RE = /^(?:call_id|toolcallid|tool_call_id|callid|id|sha256|sha-256)\s*[:=]\s*/i;

function registerAllowedCallId(allowed: Set<string>, rawId: string): void {
  const trimmed = rawId.trim();
  if (!trimmed) return;
  allowed.add(trimmed);
  if (trimmed.includes("|") || trimmed.includes("::")) {
    for (const seg of trimmed.split(/\||::/)) { const clean = seg.trim(); if (clean.length >= 3) allowed.add(clean); }
  }
}

function matchesAllowedCallOrHash(allowedIds: ReadonlySet<string>, rawRef: string): boolean {
  const trimmed = rawRef.trim();
  if (!trimmed) return false;
  if (allowedIds.has(trimmed)) return true;
  const unquoted = trimmed.replace(/^[`"']+|[`"']+$/g, "").trim();
  const noPrefix = unquoted.replace(EVIDENCE_ID_PREFIX_RE, "").replace(/^[`"']+|[`"']+$/g, "").trim();
  if (noPrefix && allowedIds.has(noPrefix)) return true;
  const stripped = stripEvidenceSelectorAndNotes(noPrefix || unquoted).replace(EVIDENCE_ID_PREFIX_RE, "").trim();
  return Boolean(stripped && allowedIds.has(stripped));
}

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
  const protectedGlobs = getRoleProtectedGlobs(input.role);
  const isSelfReferenced = (rel: string): boolean =>
    claimedSet.has(rel) || calls.some((c) =>
      (c.touchedPaths ?? []).some((p) => normalizeRelPath(p) === rel)
      || (typeof c.command === "string" && (c.command.includes(rel) || c.command.includes(path.basename(rel)))),
    );
  const peerGlobs = input.concurrentPeerWritableGlobs ?? [];
  if (peerGlobs.length > 0) {
    const peerChanges: string[] = [], ownViolations: string[] = [];
    for (const rel of raw) {
      const inIntegrity = Boolean(input.beforeIntegrity?.has(rel));
      if (!inIntegrity && !isSelfReferenced(rel) && matchesGlobList(rel, peerGlobs)) peerChanges.push(rel);
      else ownViolations.push(rel);
    }
    if (peerChanges.length > 0) {
      const referenced = ownViolations.some(isSelfReferenced);
      return {
        violations: ownViolations, externalConcurrentChanges: peerChanges,
        externalSuspected: ownViolations.length === 0 || (calls.length > 0 && !referenced) || nestedSubprojects.length > 0,
        nestedSubprojects,
      };
    }
  }
  const referenced = raw.some(isSelfReferenced);
  return { violations: raw, externalConcurrentChanges: [], externalSuspected: (calls.length > 0 && !referenced) || nestedSubprojects.length > 0, nestedSubprojects };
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
  winnerNodeId?: string;
  feedbackForUpstream?: string | null;
  observedUsage?: UsageSummary | null; isConsultation?: boolean;
  visionCapable?: boolean | null; hasVisionConsultant?: boolean; consultations?: readonly ConsultationRecord[];
  nodeId?: string; nodeAcceptance?: readonly string[]; isFinalContractStage?: boolean;
  concurrentPeerWritableGlobs?: readonly string[];
  priorTurnChangedPaths?: readonly string[];
  priorTurnDeletedPaths?: readonly string[];
  domainVerifiers?: readonly DomainVerifier[];
}

export function createAndVerifyHandoff(input: CreateHandoffInput): HandoffEnvelope {
  const summary = input.summary.trim();
  if (!summary) throw new Error("Handoff summary must be non-empty.");
  const feedbackForUpstream = input.feedbackForUpstream?.trim() || null;
  if (input.verdict === "rejected" && !feedbackForUpstream) {
    throw new Error("A rejected handoff requires concrete reproduction/mismatch feedback in feedbackForUpstream.");
  }
  const rawQuestions = (input.questionsForUser ?? []).map((q) => q.trim()).filter(Boolean);
  const questionsForUser = rawQuestions.length > 0 ? rawQuestions : (input.verdict === "needs_input" ? [summary] : []);

  const observedCalls = input.observedCalls ?? [];
  const existingMandate = input.mandate ?? input.store.getActiveMandate({ ...(input.flowId ? { flowId: input.flowId } : {}), ...(input.sessionId ? { sessionId: input.sessionId } : {}) });
  const after = input.afterSnapshot ?? snapshotWorkspace(input.cwd);
  const currentTreeFp = computeSnapshotFingerprint(after);
  const executionCalls = observedCalls.filter(c => c.toolName !== "enhance_job"
    || (c.testedTreeFingerprint === currentTreeFp && resolveJobExecution(c, input.store, existingMandate)));
  if (input.verdict === "ready") {
    if (input.role.exit.requireToolEvidence && !executionCalls.some((c) => isValidExecutionEvidence(c.toolName, c.isError, c))) {
      throw new Error(`Role "${input.role.id}" requires at least one successful non-companion tool execution before a ready handoff.`);
    }
    const reqTools = !input.isConsultation ? (input.role.exit.requiredTools ?? []) : [];
    if (reqTools.length > 0) {
      const okTools = new Set(executionCalls.filter((c) => isValidExecutionEvidence(c.toolName, c.isError, c)).map((c) => c.toolName));
      const missingTools = reqTools.filter((req) => !okTools.has(req) && !(req === "bash" && okTools.has("enhance_job")));
      if (missingTools.length > 0) {
        throw new Error(`Role "${input.role.id}" cannot submit verdict="ready" without executing required verification tool(s): ${missingTools.join(", ")}.`);
      }
    }
  }

  let externalConcurrentSet = new Set<string>();
  if (input.baselineSnapshot) {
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
    externalConcurrentSet = new Set(evalRes.externalConcurrentChanges);
  }

  const afterPaths = [...after.keys()];
  const candidates = new Set<string>(), deletedSet = new Set<string>(), turnChangedSet = new Set<string>(), explicitRelPaths = new Set<string>();
  const mutatingCallPaths = new Set(observedCalls.filter((c) => c.toolName === "write" || c.toolName === "edit" || c.toolName === "apply_patch" || c.toolName === "bash").flatMap((c) => c.touchedPaths ?? []).map((p) => normalizeRelPath(p)));
  const writtenDigestPaths = new Set(observedCalls.flatMap((c) => Object.keys(c.writtenDigests ?? {})).map((p) => normalizeRelPath(p)));
  const readOnlyCallPaths = new Set(observedCalls.filter((c) => c.toolName === "read" || c.toolName === "grep" || c.toolName === "glob").flatMap((c) => c.touchedPaths ?? []).map((p) => normalizeRelPath(p)));
  const readDigestByPath = new Map<string, string>();
  for (const c of observedCalls) if (!c.isError && c.readDigests) {
    for (const [p, dig] of Object.entries(c.readDigests)) readDigestByPath.set(normalizeRelPath(p), typeof dig === "string" ? dig : dig.snapshot);
  }
  // A human can delete a conflict before this turn's baseline. Only host-provided
  // conflict paths may attest such a deletion. Never infer it from a snapshot gap.
  const conflicts = new Set(input.resolutionConflicts);
  const absent = (rel: string) => deletedFileIsAbsent(input.cwd, rel, after.keys());
  for (const file of input.deletedFiles ?? []) {
    const rel = normalizeRelPath(path.relative(input.cwd, path.resolve(input.cwd, file)));
    if (!conflicts.has(rel) && !input.baselineSnapshot?.has(rel)) throw new Error(`Unrecognized deletion outside the baseline and conflicts: ${rel}`);
    if (!absent(rel)) throw new Error(`Declared deletion still exists: ${rel}`);
    explicitRelPaths.add(rel);
    deletedSet.add(rel);
  }
  for (const artifactPath of input.artifactPaths ?? []) {
    const rel = normalizeRelPath(path.relative(input.cwd, path.resolve(input.cwd, artifactPath)));
    if (!rel || rel === ".." || rel.startsWith("../")) continue;
    explicitRelPaths.add(rel);
    if (after.has(rel)) candidates.add(rel);
    else if (input.baselineSnapshot?.has(rel) || (conflicts.has(rel) && absent(rel))) deletedSet.add(rel);
  }
  const hasShellCall = observedCalls.some(
    (c) => !c.isError && ["bash", "eval", "python"].includes(c.toolName),
  );
  if (input.baselineSnapshot) {
    const diff = diffSnapshots(input.baselineSnapshot, after);
    for (const relPath of [...diff.added, ...diff.modified]) {
      if (externalConcurrentSet.has(relPath)) continue;
      if (
        !hasShellCall && !explicitRelPaths.has(relPath) && !mutatingCallPaths.has(relPath)
        && !writtenDigestPaths.has(relPath) && readDigestByPath.has(relPath)
        && readDigestByPath.get(relPath) !== after.get(relPath)?.sha256
      ) {
        externalConcurrentSet.add(relPath); continue;
      }
      candidates.add(relPath); turnChangedSet.add(relPath);
    }
    for (const relPath of diff.deleted) if (!externalConcurrentSet.has(relPath)) deletedSet.add(relPath);
  }
  if (input.verdict === "ready" && !input.isConsultation) {
    for (const raw of input.priorTurnChangedPaths ?? []) {
      const rel = normalizeRelPath(raw);
      if (rel && after.has(rel) && !externalConcurrentSet.has(rel)) { candidates.add(rel); turnChangedSet.add(rel); }
    }
    for (const raw of input.priorTurnDeletedPaths ?? []) {
      const rel = normalizeRelPath(raw);
      if (rel && absent(rel) && !externalConcurrentSet.has(rel)) deletedSet.add(rel);
    }
  }

  if (input.verdict === "ready" && !input.isConsultation && (input.role.exit.requiredArtifacts?.length ?? 0) > 0) {
    const missingPatterns: string[] = [];
    for (const pattern of input.role.exit.requiredArtifacts!) {
      const matched = afterPaths.filter((p) => matchesGlobList(p, [pattern]));
      if (matched.length === 0) missingPatterns.push(pattern);
      else for (const hit of matched) candidates.add(hit);
    }
    if (missingPatterns.length > 0) throw new Error(`Role "${input.role.id}" cannot submit verdict="ready" without required deliverable artifact(s): ${missingPatterns.join(", ")}.`);
  }

  let verificationEvidence: VerificationEvidenceRecord[] | undefined;
  const hasRequiredChecks = (input.role.exit.requiredChecks?.length ?? 0) > 0;
  if (input.verdict === "ready" && !input.isConsultation && (input.role.exit.requireTestExecution || input.role.exit.requireCommandVerification || hasRequiredChecks)) {
    verificationEvidence = !input.role.exit.requireTestExecution && input.role.exit.requireCommandVerification
      ? verifyCommandExecutionEvidence(input.role.id, executionCalls, after, input.store, input.stageId, input.role.exit.requiredChecks)
      : verifyQaTestExecution(input.role.id, executionCalls, after, input.store, input.stageId, input.role.exit.requiredChecks);
  }

  const mandateArtifacts = existingMandate ? input.store.listArtifacts(existingMandate.id) : [];

  const resolvedCwd = path.resolve(input.cwd);
  runDomainPreHandoffVerifiers({
    cwd: resolvedCwd,
    role: input.role,
    verdict: input.verdict,
    isConsultation: input.isConsultation,
    after,
    afterPaths,
    hasBaselineSnapshot: Boolean(input.baselineSnapshot),
    turnChangedSet,
    explicitRelPaths,
    mandateArtifacts,
  }, input.domainVerifiers);

  if (isRoleReadOnly(input.role) && candidates.size === 0) {
    for (const rp of readOnlyCallPaths) if (after.has(rp)) candidates.add(rp);
  }
  const artifacts: ArtifactRecord[] = [...candidates]
    .filter((relPath) => after.has(relPath))
    .map((relPath): ArtifactRecord => {
      const entry = after.get(relPath)!;
      const beforeSha = input.baselineSnapshot?.get(relPath)?.sha256;
      const unchanged = turnChangedSet.has(relPath)
        ? false
        : beforeSha !== undefined
          ? beforeSha === entry.sha256
          : (isRoleReadOnly(input.role) || (readOnlyCallPaths.has(relPath) && !mutatingCallPaths.has(relPath)));
      const digestKind = entry.digestKind;
      const role = unchanged
        ? "inspected"
        : relPath === "algo_work/REPORT.md"
          ? "report"
          : matchesGlobList(relPath, ["algo_work/runs/**/metrics.json"])
            ? "metrics"
            : matchesGlobList(relPath, TEST_GLOBS)
              ? "test"
              : "changed";
      return { path: relPath, sha256: entry.sha256, byteSize: entry.byteSize, role, ...(digestKind ? { digestKind } : {}) };
    })
    .sort((left, right) => left.path.localeCompare(right.path));
  const deletedFiles = [...deletedSet].sort();
  if (input.resolutionConflicts && input.verdict === "ready" && !input.isConsultation) {
    assertResolutionCoverage(input.resolutionConflicts, { artifacts, deletedFiles }, explicitRelPaths);
    assertResolutionReads(input.resolutionConflicts, artifacts, observedCalls, input.stageId);
  }

  const allowedCallAndHash = new Set<string>(), allowedFilePaths = new Set<string>();
  const validCallIds: string[] = [];
  for (const call of executionCalls) {
    if (isValidExecutionEvidence(call.toolName, call.isError, call)) {
      registerAllowedCallId(allowedCallAndHash, call.toolCallId);
      if (call.subagentSummary) registerAllowedCallId(allowedCallAndHash, call.subagentSummary);
      validCallIds.push(call.toolCallId);
    }
  }
  const hasValidTool = validCallIds.length > 0;
  for (const artifact of [...artifacts, ...mandateArtifacts]) {
    const live = after.get(artifact.path);
    if (live && live.sha256 === artifact.sha256) {
      allowedCallAndHash.add(artifact.sha256);
      allowedFilePaths.add(artifact.path);
    }
  }

  const observedExternalSources = collectObservedExternalSources(observedCalls);
  const isRepairStage = Boolean(input.stageId && /-r[1-9]\d*-/.test(input.stageId));
  if (existingMandate && !input.store.isClosed() && (isRepairStage || input.parentHandoffId)) {
    const seenUrls = new Set(observedExternalSources.map((s) => `${s.kind}:${s.url}`));
    const priorSameNode = input.store.listHandoffs(existingMandate.id).filter((h) =>
      h.fromRole === input.role.id
      && h.mandateRev === existingMandate.rev
      && (input.nodeId ? h.nodeId === input.nodeId : h.id === input.parentHandoffId)
      && (isRepairStage || h.id === input.parentHandoffId),
    );
    for (const prev of priorSameNode) {
      for (const src of prev.externalSources ?? []) {
        const key = `${src.kind}:${src.url}`;
        if (!seenUrls.has(key)) {
          seenUrls.add(key);
          observedExternalSources.push(src);
        }
      }
    }
  }
  for (const c of input.consultations ?? []) {
    if (c.handoffId) registerAllowedCallId(allowedCallAndHash, c.handoffId);
    if (c.targetRole) { allowedCallAndHash.add(`@${c.targetRole}`); allowedCallAndHash.add(`consultation:${c.targetRole}`); }
  }
  const citedSearchSources: ExternalSourceRecord[] = [], externalThinWarnings: string[] = [];
  const verifiedFacts = [...(input.verifiedFacts ?? [])];
  const lineCountCache = new Map<string, number>();
  const verifyAtomicEvidenceRef = (rawRef: string, label: string, fieldKind: "verifiedFacts" | "verificationScope.checks", basis?: VerifiedFact["basis"]): void => {
    const ext = verifyExternalEvidenceRef({ rawRef, label, basis, sources: observedExternalSources, validCallIds, observedCalls });
    if (ext.isExternal) {
      if (ext.source.kind === "search") citedSearchSources.push(ext.source);
      if (ext.thinWarning) externalThinWarnings.push(ext.thinWarning);
      return;
    }
    if (matchesAllowedCallOrHash(allowedCallAndHash, rawRef)) return;
    const lineRanges = extractEvidenceLineRanges(rawRef);
    if (lineRanges.some((r) => r.malformed)) {
      throw new Error(fieldKind === "verifiedFacts" ? `Invalid verifiedFacts line range "${rawRef}" for ${label}.` : `Unverified ${fieldKind} evidenceRef "${rawRef}" for ${label}: invalid line range.`);
    }
    const stripped = stripEvidenceSelectorAndNotes(rawRef);
    if (stripped) {
      const absTarget = path.resolve(resolvedCwd, stripped);
      if (absTarget === resolvedCwd && lineRanges.length === 0 && hasValidTool && after.size > 0) return;
      if (absTarget !== resolvedCwd) {
        const normRel = normalizeRelPath(path.relative(resolvedCwd, absTarget));
        if (normRel && normRel !== ".." && !normRel.startsWith("../") && normRel !== ".omp-enhance" && !normRel.startsWith(".omp-enhance/")) {
          const fileEntry = after.get(normRel);
          const fileAllowed = allowedFilePaths.has(normRel) || (hasValidTool && fileEntry !== undefined);
          if (fileAllowed && lineRanges.length > 0 && fileEntry && fileEntry.byteSize <= MAX_LINE_CHECK_BYTES && existsSync(absTarget)) {
            let totalLines = lineCountCache.get(absTarget);
            if (totalLines === undefined) { totalLines = countFileLines(absTarget); lineCountCache.set(absTarget, totalLines); }
            for (const lr of lineRanges) {
              if (lr.start < 1 || lr.end > totalLines) {
                const span = lr.end !== lr.start ? `${lr.start}-${lr.end}` : `${lr.start}`;
                throw new Error(fieldKind === "verifiedFacts"
                  ? `Out-of-bounds verifiedFacts line citation "${rawRef}" for ${label}: line ${span} exceeds "${normRel}" (${totalLines} line${totalLines === 1 ? "" : "s"}).`
                  : `Unverified ${fieldKind} evidenceRef "${rawRef}" for ${label}: out-of-bounds line ${span} exceeds "${normRel}" (${totalLines} line${totalLines === 1 ? "" : "s"}).`);
              }
            }
          }
          if (fileAllowed || (lineRanges.length === 0 && hasValidTool && afterPaths.some((p) => p.startsWith(`${normRel}/`)))) return;
        }
      }
    }
    const hint = validCallIds.length > 0 ? `valid toolCallIds: ${validCallIds.join(", ")}, accessed external URL, or workspace path[:line]` : "run a verification tool first and cite its toolCallId, accessed URL, artifact sha256, or workspace path[:line]";
    throw new Error(`Unverified ${fieldKind} evidenceRef "${rawRef}" for ${label} (${hint}).`);
  };
  const verifySingleEvidenceRef = (rawRef: string, label: string, fieldKind: "verifiedFacts" | "verificationScope.checks", basis?: VerifiedFact["basis"]): void => {
    const compound = splitCompoundEvidenceRefs(rawRef);
    if (compound) {
      for (const seg of compound) verifyAtomicEvidenceRef(seg, label, fieldKind, basis);
      return;
    }
    verifyAtomicEvidenceRef(rawRef, label, fieldKind, basis);
  };
  for (const fact of verifiedFacts) {
    const evidenceRef = fact.evidenceRef?.trim();
    if (!evidenceRef) throw new Error(`Unverified verifiedFacts evidenceRef "${fact.evidenceRef}" for claim "${fact.claim}" (empty evidenceRef).`);
    verifySingleEvidenceRef(evidenceRef, `claim "${fact.claim}"`, "verifiedFacts", fact.basis);
  }

  const mandate = existingMandate ?? input.store.upsertMandate({
    goal: input.defaultGoal?.trim() || summary,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.flowId ? { flowId: input.flowId } : {}),
  });

  const inspectedDigestMap: Record<string, string> = {};
  for (const a of artifacts) if (a.role === "inspected") inspectedDigestMap[a.path] = readDigestByPath.get(a.path) ?? a.sha256;
  for (const [rp, dig] of readDigestByPath) if (!mutatingCallPaths.has(rp)) inspectedDigestMap[rp] = dig;
  for (const rp of readOnlyCallPaths) if (!mutatingCallPaths.has(rp) && !(rp in inspectedDigestMap)) { const dig = input.baselineSnapshot?.get(rp)?.sha256 ?? after.get(rp)?.sha256; if (dig) inspectedDigestMap[rp] = dig; }
  const defaultVerifierId = input.nodeId?.trim() || input.role.id;
  const negatedAccPaths = new Set(extractAcceptanceFileRefs(getEffectiveMandateAcceptance(mandate, { nodeAcceptance: input.nodeAcceptance })).negated.map((p) => p.toLowerCase()));

  const normalizeCheckItem = (raw: VerificationCheckItem): VerificationCheckItem | null => {
    const id = raw.id?.trim();
    if (!id) return null;
    const rawArtPath = raw.artifactPath?.trim(), relArtPath = rawArtPath ? normalizeRelPath(path.relative(resolvedCwd, path.resolve(resolvedCwd, rawArtPath))) : undefined;
    const liveArt = relArtPath ? after.get(relArtPath) : undefined, evidenceRef = raw.evidenceRef?.trim();
    if (raw.status === "passed") {
      if (relArtPath && !liveArt && !negatedAccPaths.has(relArtPath.toLowerCase())) throw new Error(`Cannot mark verification check "${id}" as passed: artifact "${relArtPath}" does not exist on disk.`);
      if (evidenceRef) verifySingleEvidenceRef(evidenceRef, `passed check "${id}"`, "verificationScope.checks");
      else if (input.role.exit.requireToolEvidence && !hasValidTool) throw new Error(`Passed verification check "${id}" requires observed tool evidence or explicit evidenceRef.`);
      if (raw.artifactSha256?.trim() && liveArt && raw.artifactSha256.trim() !== liveArt.sha256) throw new Error(`Stale artifactSha256 on passed check "${id}" for "${relArtPath}": receipt=${raw.artifactSha256.trim().slice(0, 12)}, current=${liveArt.sha256.slice(0, 12)}.`);
    }
    const sha = raw.artifactSha256?.trim() || liveArt?.sha256, inputDigests: Record<string, string> = { ...(raw.inputDigests ?? {}) };
    for (const [p, dig] of Object.entries(inspectedDigestMap)) if (p !== relArtPath && !(p in inputDigests)) inputDigests[p] = dig;
    return {
      id, ...(raw.label?.trim() ? { label: raw.label.trim() } : {}), status: raw.status, ...(relArtPath ? { artifactPath: relArtPath } : {}), ...(sha ? { artifactSha256: sha } : {}),
      ...(evidenceRef ? { evidenceRef } : {}), ...(raw.detail?.trim() ? { detail: raw.detail.trim() } : {}), verifierId: raw.verifierId?.trim() || defaultVerifierId,
      ...(raw.scenario?.trim() ? { scenario: raw.scenario.trim() } : {}), ...(Object.keys(inputDigests).length > 0 ? { inputDigests } : {}),
      ...(raw.supersedesCheckId?.trim() ? { supersedesCheckId: raw.supersedesCheckId.trim() } : {}),
      ...(raw.judge ? { judge: raw.judge } : {}), ...(raw.observedValue !== undefined ? { observedValue: raw.observedValue } : {}), ...(raw.expectedRule?.trim() ? { expectedRule: raw.expectedRule.trim() } : {}),
    };
  };
  const normalizedChecks = input.verificationScope?.checks?.map(normalizeCheckItem).filter((c): c is VerificationCheckItem => c !== null);
  let normalizedScope = input.verificationScope
    ? {
        checked: input.verificationScope.checked.map((s) => s.trim()).filter(Boolean),
        ...(input.verificationScope.unchecked?.length ? { unchecked: input.verificationScope.unchecked.map((s) => s.trim()).filter(Boolean) } : {}),
        ...(input.verificationScope.environmentGaps?.length ? { environmentGaps: input.verificationScope.environmentGaps.map((s) => s.trim()).filter(Boolean) } : {}),
        ...(normalizedChecks && normalizedChecks.length > 0 ? { checks: normalizedChecks } : {}),
      }
    : undefined;
  const effAcceptance = getEffectiveMandateAcceptance(mandate, { nodeAcceptance: input.nodeAcceptance });
  const includeUserGlobal = input.isFinalContractStage ?? (input.toTarget === undefined || input.toTarget === "user");
  normalizedScope = runHandoffCheckAssertions({
    cwd: resolvedCwd, roleId: input.role.id, verdict: input.verdict, isConsultation: input.isConsultation,
    readOnly: isRoleReadOnly(input.role), includeUserGlobal, roleAssertions: input.role.exit.checkAssertions,
    nodeAssertions: input.checkAssertions, mandateAssertions: mandate.checkAssertions, effectiveAcceptance: effAcceptance,
    observedCalls: executionCalls, stageId: input.stageId, currentTreeFp, scope: normalizedScope,
  });
  const mandateScopeText = [mandate.goal, ...getEffectiveMandateConstraints(mandate), ...effAcceptance].join("\n");
  if (input.verdict === "ready" && !input.isConsultation) {
    const coverageSpecs = [...(input.role.exit.expectedCoverage ?? []), ...(input.expectedCoverage ?? [])];
    if (coverageSpecs.length > 0) verifyDeliverableCoverage(resolvedCwd, coverageSpecs, normalizedScope);
    const evidenceContracts = [...(input.role.exit.evidenceContracts ?? []), ...(input.evidenceContracts ?? [])];
    const hasStructuredJsonEvidence = evidenceContracts.length > 0
      || observedCalls.some((c) => Boolean(c.outputSnippet?.includes("{") || c.outputTail?.includes("{")) || (c.touchedPaths ?? []).some((p) => p.toLowerCase().endsWith(".json")))
      || verifiedFacts.some((f) => f.evidenceRef.toLowerCase().includes(".json"));
    if (hasStructuredJsonEvidence) {
      verifyEvidenceGapConsistency(resolvedCwd, observedCalls, verifiedFacts, summary, normalizedScope, evidenceContracts);
    }
    verifyAcceptanceDeliverables({
      cwd: resolvedCwd, mandate, afterPaths, artifacts, observedCalls, verifiedFacts, scope: normalizedScope, nodeId: input.nodeId, roleId: input.role.id,
      nodeAcceptance: input.nodeAcceptance, readOnly: isRoleReadOnly(input.role), includeUserGlobal: input.isFinalContractStage ?? (input.toTarget === undefined || input.toTarget === "user"),
      ...(input.domainVerifiers ? { domainVerifiers: input.domainVerifiers } : {}),
    });
    const taskToolGaps = findUnresolvedTaskToolGaps(observedCalls);
    if (taskToolGaps.length > 0) {
      const gapDesc = taskToolGaps.map((g) => `${g.missingTool}${g.subagentRole ? ` in @${g.subagentRole}` : ""}`).join(", ");
      throw new Error(`Role "${input.role.id}" cannot submit verdict="ready": nested task subagent failed due to missing tool(s) (${gapDesc}) without recovery. Execute directly with available tools, delegate to a capable role, or submit verdict="blocked" reporting this capability_gap.`);
    }
    const consults = input.consultations ?? [];
    for (let ci = 0; ci < consults.length; ci++) {
      const c = consults[ci]!, srcSig = (c.sourceArtifacts ?? []).map((s) => `${normalizeRelPath(s.path)}:${s.sha256}`).sort().join("|");
      if (consults.slice(ci + 1).some((l) => l.verdict === "ready" && !l.uncoveredItems?.length && !l.verificationChecks?.some((x) => x.status !== "passed") && (c.workPackageId ? l.replacesPackageId === c.workPackageId : (l.targetRole === c.targetRole && Boolean(srcSig) && (l.sourceArtifacts ?? []).map((s) => `${normalizeRelPath(s.path)}:${s.sha256}`).sort().join("|") === srcSig)))) continue;
      const failedChecks = (c.verificationChecks ?? []).filter((x) => x.status === "failed");
      if (c.verdict === "rejected" || failedChecks.length > 0) {
        const desc = failedChecks.length > 0 ? failedChecks.map((f) => `${f.id}${f.detail ? ` (${f.detail})` : ""}`).join(", ") : `verdict="${c.verdict}"`;
        throw new Error(`Role "${input.role.id}" cannot submit verdict="ready" while delegated consultation @${c.targetRole} reported unresolved failure(s): ${desc}. Fix and re-verify or submit verdict="blocked" / "rejected".`);
      }
    }
  }
  const extraRisks: string[] = runDomainHandoffVerifiers({
    cwd: resolvedCwd,
    role: input.role,
    verdict: input.verdict,
    isConsultation: input.isConsultation,
    afterPaths,
    artifacts,
    baselineSnapshot: input.baselineSnapshot,
    turnChangedSet,
    deletedSet,
    explicitRelPaths,
    mandateScopeText,
    summary,
    verifiedFacts,
    scope: normalizedScope,
    consultations: input.consultations,
    visionCapable: input.visionCapable,
    hasVisionConsultant: input.hasVisionConsultant,
  }, input.domainVerifiers);
  if (externalConcurrentSet.size > 0) {
    const extList = [...externalConcurrentSet].sort();
    extraRisks.push(`External concurrent workspace change(s) observed during read-only turn: ${extList.join(", ")}`);
    const driftedInputs = extList.filter((rel) => readOnlyCallPaths.has(rel) || explicitRelPaths.has(rel));
    if (driftedInputs.length > 0) {
      extraRisks.push(`Input file(s) changed concurrently during read-only inspection (input_drift): ${driftedInputs.join(", ")}`);
    }
  }
  if (externalThinWarnings.length > 0) {
    const disclosed = [...(input.openRisks ?? []), ...(normalizedScope?.unchecked ?? []), ...(normalizedScope?.environmentGaps ?? [])].join("\n");
    if (!/(?:thin|truncat|incomplete|toc|missing.*(?:body|section|text)|未含.*正文|正文.*缺失|截断)/i.test(disclosed)) {
      extraRisks.push(...new Set(externalThinWarnings));
    }
  }
  const externalSources = [...observedExternalSources.filter((s) => s.kind !== "search"), ...citedSearchSources.filter((s, i, arr) => arr.findIndex((x) => x.url === s.url) === i)];
  const consultations = input.consultations?.length
    ? input.consultations.map((c) => ({ ...c, inspectedPaths: [...(c.inspectedPaths ?? [])] })) : undefined;
  const isIndepRole = Boolean(input.role.independentVerification || isRoleReadOnly(input.role) || input.role.exit.requireTestExecution || input.role.exit.requireCommandVerification);
  const envelope: HandoffEnvelope = {
    id: randomUUID(), mandateId: mandate.id, mandateRev: mandate.rev,
    parentHandoffId: input.parentHandoffId ?? null, fromRole: input.role.id,
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    ...(isIndepRole ? { isIndependentVerifier: true } : {}),
    toTarget: input.toTarget ?? "user", verdict: input.verdict, summary, artifacts,
    ...(deletedFiles.length > 0 ? { deletedFiles } : {}), verifiedFacts,
    ...(externalSources.length > 0 ? { externalSources } : {}),
    ...(verificationEvidence ? { verificationEvidence } : {}),
    ...(normalizedScope ? { verificationScope: normalizedScope } : {}),
    ...(input.reworkCategory ? { reworkCategory: input.reworkCategory } : {}),
    ...(consultations ? { consultations } : {}),
    openRisks: [...(input.openRisks ?? []), ...extraRisks],
    ...(questionsForUser.length > 0 ? { questionsForUser } : {}),
    ...(input.verdict === "needs_input"
      ? { escalationTarget: input.escalationTarget === "coordinator" ? "coordinator" : "user" }
      : {}),
    ...(input.stageId ? { stageId: input.stageId } : {}),
    ...(input.isConsultation ? { isConsultationRequest: true } : {}),
    ...(input.winnerNodeId?.trim() ? { winnerNodeId: input.winnerNodeId.trim() } : {}),
    feedbackForUpstream, observedUsage: input.isConsultation ? null : input.observedUsage ?? null, createdAt: new Date().toISOString(),
  };
  input.store.recordArtifacts(mandate.id, artifacts);
  input.store.saveHandoff(envelope);
  return envelope;
}

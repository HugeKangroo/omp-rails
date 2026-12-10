import { existsSync } from "node:fs";
import path from "node:path";
import { deletedFileIsAbsent, diffSnapshots, matchesGlobList, normalizeRelPath, type SnapshotEntry } from "../core/fs.ts";
import { collectObservedExternalSources, verifyExternalEvidenceRef } from "../core/external-sources.ts";
import { isRoleReadOnly, isValidExecutionEvidence } from "../core/policy.ts";
import type {
  ArtifactRecord, ConsultationRecord, ExternalSourceRecord, HandoffVerdict, Mandate, ObservedToolCall,
  RoleSpec, VerificationCheckItem, VerificationScope, VerifiedFact,
} from "../core/types.ts";
import { runHandoffCheckAssertions } from "./check-assertions.ts";
import {
  countFileLines, extractEvidenceLineRanges, findUnresolvedTaskToolGaps, MAX_LINE_CHECK_BYTES,
  splitCompoundEvidenceRefs, stripEvidenceSelectorAndNotes,
} from "./evidence.ts";
import {
  extractAcceptanceFileRefs, getEffectiveMandateAcceptance, verifyAcceptanceDeliverables,
  verifyDeliverableCoverage, verifyEvidenceGapConsistency,
} from "./handoff-coverage.ts";
import type { CreateHandoffInput } from "./handoff.ts";

const TEST_GLOBS = ["test/**", "tests/**", "**/*.test.*", "**/*.spec.*"] as const;
const EVIDENCE_ID_PREFIX_RE = /^(?:call_id|toolcallid|tool_call_id|callid|id|sha256|sha-256)\s*[:=]\s*/i;

export function registerAllowedCallId(allowed: Set<string>, rawId: string): void {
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

export function assertReadyToolEvidence(
  role: RoleSpec, verdict: HandoffVerdict, isConsultation: boolean | undefined, executionCalls: readonly ObservedToolCall[],
): void {
  if (verdict !== "ready") return;
  if (role.exit.requireToolEvidence && !executionCalls.some((c) => isValidExecutionEvidence(c.toolName, c.isError, c))) {
    throw new Error(`Role "${role.id}" requires at least one successful non-companion tool execution before a ready handoff.`);
  }
  const reqTools = !isConsultation ? (role.exit.requiredTools ?? []) : [];
  if (reqTools.length === 0) return;
  const okTools = new Set(executionCalls.filter((c) => isValidExecutionEvidence(c.toolName, c.isError, c)).map((c) => c.toolName));
  const missingTools = reqTools.filter((req) => !okTools.has(req) && !(req === "bash" && okTools.has("enhance_job")));
  if (missingTools.length > 0) throw new Error(`Role "${role.id}" cannot submit verdict="ready" without executing required verification tool(s): ${missingTools.join(", ")}.`);
}

export interface WorkspaceChangeSets {
  candidates: Set<string>; deletedSet: Set<string>; turnChangedSet: Set<string>; explicitRelPaths: Set<string>;
  mutatingCallPaths: Set<string>; readOnlyCallPaths: Set<string>; readDigestByPath: Map<string, string>;
}

export function collectWorkspaceChangeSets(
  input: CreateHandoffInput, after: ReadonlyMap<string, SnapshotEntry>, observedCalls: readonly ObservedToolCall[], externalConcurrentSet: Set<string>,
): WorkspaceChangeSets {
  const candidates = new Set<string>(), deletedSet = new Set<string>(), turnChangedSet = new Set<string>(), explicitRelPaths = new Set<string>();
  const mutatingCallPaths = new Set(observedCalls.filter((c) => ["write", "edit", "apply_patch", "ast_edit", "multi_edit", "bash"].includes(c.toolName)).flatMap((c) => c.touchedPaths ?? []).map(normalizeRelPath));
  const writtenDigestPaths = new Set(observedCalls.flatMap((c) => Object.keys(c.writtenDigests ?? {})).map(normalizeRelPath));
  const readOnlyCallPaths = new Set(observedCalls.filter((c) => ["read", "grep", "glob"].includes(c.toolName)).flatMap((c) => c.touchedPaths ?? []).map(normalizeRelPath));
  const readDigestByPath = new Map<string, string>();
  for (const c of observedCalls) if (!c.isError && c.readDigests) for (const [p, dig] of Object.entries(c.readDigests)) readDigestByPath.set(normalizeRelPath(p), typeof dig === "string" ? dig : dig.snapshot);
  const conflicts = new Set(input.resolutionConflicts), absent = (rel: string) => deletedFileIsAbsent(input.cwd, rel, after.keys());
  for (const file of input.deletedFiles ?? []) {
    const rel = normalizeRelPath(path.relative(input.cwd, path.resolve(input.cwd, file)));
    if (!conflicts.has(rel) && !input.baselineSnapshot?.has(rel)) throw new Error(`Unrecognized deletion outside the baseline and conflicts: ${rel}`);
    if (!absent(rel)) throw new Error(`Declared deletion still exists: ${rel}`);
    explicitRelPaths.add(rel); deletedSet.add(rel);
  }
  for (const artifactPath of input.artifactPaths ?? []) {
    const rel = normalizeRelPath(path.relative(input.cwd, path.resolve(input.cwd, artifactPath)));
    if (!rel || rel === ".." || rel.startsWith("../")) continue;
    explicitRelPaths.add(rel);
    if (after.has(rel)) candidates.add(rel); else if (input.baselineSnapshot?.has(rel) || (conflicts.has(rel) && absent(rel))) deletedSet.add(rel);
  }
  const sets: WorkspaceChangeSets = { candidates, deletedSet, turnChangedSet, explicitRelPaths, mutatingCallPaths, readOnlyCallPaths, readDigestByPath };
  mergeBaselineAndPriorChanges(input, after, observedCalls, externalConcurrentSet, writtenDigestPaths, sets, absent);
  return sets;
}

function mergeBaselineAndPriorChanges(
  input: CreateHandoffInput, after: ReadonlyMap<string, SnapshotEntry>, observedCalls: readonly ObservedToolCall[],
  externalConcurrentSet: Set<string>, writtenDigestPaths: ReadonlySet<string>, sets: WorkspaceChangeSets, absent: (rel: string) => boolean,
): void {
  const hasShellCall = observedCalls.some((c) => !c.isError && ["bash", "eval", "python", "ast_edit"].includes(c.toolName));
  if (input.baselineSnapshot) {
    const diff = diffSnapshots(input.baselineSnapshot, after);
    for (const relPath of [...diff.added, ...diff.modified]) {
      if (externalConcurrentSet.has(relPath)) continue;
      if (!hasShellCall && !sets.explicitRelPaths.has(relPath) && !sets.mutatingCallPaths.has(relPath) && !writtenDigestPaths.has(relPath) && sets.readDigestByPath.has(relPath) && sets.readDigestByPath.get(relPath) !== after.get(relPath)?.sha256) {
        externalConcurrentSet.add(relPath); continue;
      }
      sets.candidates.add(relPath); sets.turnChangedSet.add(relPath);
    }
    for (const relPath of diff.deleted) if (!externalConcurrentSet.has(relPath)) sets.deletedSet.add(relPath);
  }
  if (input.verdict === "ready" && !input.isConsultation) {
    for (const raw of input.priorTurnChangedPaths ?? []) { const rel = normalizeRelPath(raw); if (rel && after.has(rel) && !externalConcurrentSet.has(rel)) { sets.candidates.add(rel); sets.turnChangedSet.add(rel); } }
    for (const raw of input.priorTurnDeletedPaths ?? []) { const rel = normalizeRelPath(raw); if (rel && absent(rel) && !externalConcurrentSet.has(rel)) sets.deletedSet.add(rel); }
  }
}

export function buildArtifactRecords(
  input: CreateHandoffInput, after: ReadonlyMap<string, SnapshotEntry>, sets: WorkspaceChangeSets,
): ArtifactRecord[] {
  if (isRoleReadOnly(input.role) && sets.candidates.size === 0) for (const rp of sets.readOnlyCallPaths) if (after.has(rp)) sets.candidates.add(rp);
  return [...sets.candidates].filter((relPath) => after.has(relPath)).map((relPath): ArtifactRecord => {
    const entry = after.get(relPath)!, beforeSha = input.baselineSnapshot?.get(relPath)?.sha256;
    const unchanged = sets.turnChangedSet.has(relPath) ? false
      : beforeSha !== undefined ? beforeSha === entry.sha256 : (isRoleReadOnly(input.role) || (sets.readOnlyCallPaths.has(relPath) && !sets.mutatingCallPaths.has(relPath)));
    const kind = unchanged ? "inspected" : relPath === "algo_work/REPORT.md" ? "report"
      : matchesGlobList(relPath, ["algo_work/runs/**/metrics.json"]) ? "metrics" : matchesGlobList(relPath, TEST_GLOBS) ? "test" : "changed";
    return { path: relPath, sha256: entry.sha256, byteSize: entry.byteSize, role: kind, ...(entry.digestKind ? { digestKind: entry.digestKind } : {}) };
  }).sort((a, b) => a.path.localeCompare(b.path));
}

export function collectExternalSourcesWithPrior(
  input: CreateHandoffInput, observedCalls: readonly ObservedToolCall[], existingMandate: Mandate | null,
): ExternalSourceRecord[] {
  const sources = collectObservedExternalSources(observedCalls);
  const isRepairStage = Boolean(input.stageId && /-r[1-9]\d*-/.test(input.stageId));
  if (!existingMandate || input.store.isClosed() || (!isRepairStage && !input.parentHandoffId)) return sources;
  const seenUrls = new Set(sources.map((s) => `${s.kind}:${s.url}`));
  const priorSameNode = input.store.listHandoffs(existingMandate.id).filter((h) =>
    h.fromRole === input.role.id && h.mandateRev === existingMandate.rev
    && (input.nodeId ? h.nodeId === input.nodeId : h.id === input.parentHandoffId) && (isRepairStage || h.id === input.parentHandoffId),
  );
  for (const prev of priorSameNode) for (const src of prev.externalSources ?? []) {
    const key = `${src.kind}:${src.url}`; if (!seenUrls.has(key)) { seenUrls.add(key); sources.push(src); }
  }
  return sources;
}

function assertLineRangesInBounds(
  absTarget: string, normRel: string, rawRef: string, label: string, fieldKind: "verifiedFacts" | "verificationScope.checks",
  lineRanges: ReturnType<typeof extractEvidenceLineRanges>, lineCountCache: Map<string, number>,
): void {
  let totalLines = lineCountCache.get(absTarget);
  if (totalLines === undefined) { totalLines = countFileLines(absTarget); lineCountCache.set(absTarget, totalLines); }
  for (const lr of lineRanges) {
    if (lr.start >= 1 && lr.end <= totalLines) continue;
    const span = lr.end !== lr.start ? `${lr.start}-${lr.end}` : `${lr.start}`;
    throw new Error(fieldKind === "verifiedFacts"
      ? `Out-of-bounds verifiedFacts line citation "${rawRef}" for ${label}: line ${span} exceeds "${normRel}" (${totalLines} line${totalLines === 1 ? "" : "s"}).`
      : `Unverified ${fieldKind} evidenceRef "${rawRef}" for ${label}: out-of-bounds line ${span} exceeds "${normRel}" (${totalLines} line${totalLines === 1 ? "" : "s"}).`);
  }
}

export function createEvidenceRefVerifier(ctx: {
  resolvedCwd: string; after: ReadonlyMap<string, SnapshotEntry>; afterPaths: readonly string[];
  allowedCallAndHash: ReadonlySet<string>; allowedFilePaths: ReadonlySet<string>;
  observedExternalSources: readonly ExternalSourceRecord[]; validCallIds: readonly string[]; observedCalls: readonly ObservedToolCall[];
}) {
  const { resolvedCwd, after, afterPaths, allowedCallAndHash, allowedFilePaths, observedExternalSources, validCallIds, observedCalls } = ctx;
  const hasValidTool = validCallIds.length > 0, citedSearchSources: ExternalSourceRecord[] = [], externalThinWarnings: string[] = [];
  const lineCountCache = new Map<string, number>();

  const verifyWorkspacePath = (rawRef: string, stripped: string, label: string, fieldKind: "verifiedFacts" | "verificationScope.checks", lineRanges: ReturnType<typeof extractEvidenceLineRanges>): boolean => {
    const absTarget = path.resolve(resolvedCwd, stripped);
    if (absTarget === resolvedCwd) return lineRanges.length === 0 && hasValidTool && after.size > 0;
    const normRel = normalizeRelPath(path.relative(resolvedCwd, absTarget));
    if (!normRel || normRel === ".." || normRel.startsWith("../") || normRel === ".omp-enhance" || normRel.startsWith(".omp-enhance/")) return false;
    const fileEntry = after.get(normRel), fileAllowed = allowedFilePaths.has(normRel) || (hasValidTool && fileEntry !== undefined);
    if (fileAllowed && lineRanges.length > 0 && fileEntry && fileEntry.byteSize <= MAX_LINE_CHECK_BYTES && existsSync(absTarget)) {
      assertLineRangesInBounds(absTarget, normRel, rawRef, label, fieldKind, lineRanges, lineCountCache);
    }
    return fileAllowed || (lineRanges.length === 0 && hasValidTool && afterPaths.some((p) => p.startsWith(`${normRel}/`)));
  };

  const verifyAtomic = (rawRef: string, label: string, fieldKind: "verifiedFacts" | "verificationScope.checks", basis?: VerifiedFact["basis"]): void => {
    const ext = verifyExternalEvidenceRef({ rawRef, label, basis, sources: observedExternalSources, validCallIds, observedCalls });
    if (ext.isExternal) { if (ext.source.kind === "search") citedSearchSources.push(ext.source); if (ext.thinWarning) externalThinWarnings.push(ext.thinWarning); return; }
    if (matchesAllowedCallOrHash(allowedCallAndHash, rawRef)) return;
    const lineRanges = extractEvidenceLineRanges(rawRef);
    if (lineRanges.some((r) => r.malformed)) throw new Error(fieldKind === "verifiedFacts" ? `Invalid verifiedFacts line range "${rawRef}" for ${label}.` : `Unverified ${fieldKind} evidenceRef "${rawRef}" for ${label}: invalid line range.`);
    const stripped = stripEvidenceSelectorAndNotes(rawRef);
    if (stripped && verifyWorkspacePath(rawRef, stripped, label, fieldKind, lineRanges)) return;
    const hint = validCallIds.length > 0 ? `valid toolCallIds: ${validCallIds.join(", ")}, accessed external URL, or workspace path[:line]` : "run a verification tool first and cite its toolCallId, accessed URL, artifact sha256, or workspace path[:line]";
    throw new Error(`Unverified ${fieldKind} evidenceRef "${rawRef}" for ${label} (${hint}).`);
  };

  const verifyRef = (rawRef: string, label: string, fieldKind: "verifiedFacts" | "verificationScope.checks", basis?: VerifiedFact["basis"]): void => {
    const compound = splitCompoundEvidenceRefs(rawRef);
    if (compound) { for (const seg of compound) verifyAtomic(seg, label, fieldKind, basis); return; }
    verifyAtomic(rawRef, label, fieldKind, basis);
  };
  return { verifyRef, citedSearchSources, externalThinWarnings };
}

function assertPassedCheckValid(
  raw: VerificationCheckItem, id: string, relArtPath: string | undefined, liveArt: SnapshotEntry | undefined, evidenceRef: string | undefined,
  role: RoleSpec, negatedAccPaths: ReadonlySet<string>, hasValidTool: boolean,
  verifyRef: (rawRef: string, label: string, fieldKind: "verifiedFacts" | "verificationScope.checks") => void,
): void {
  if (raw.status !== "passed") return;
  if (relArtPath && !liveArt && !negatedAccPaths.has(relArtPath.toLowerCase())) throw new Error(`Cannot mark verification check "${id}" as passed: artifact "${relArtPath}" does not exist on disk.`);
  if (evidenceRef) verifyRef(evidenceRef, `passed check "${id}"`, "verificationScope.checks");
  else if (role.exit.requireToolEvidence && !hasValidTool) throw new Error(`Passed verification check "${id}" requires observed tool evidence or explicit evidenceRef.`);
  if (raw.artifactSha256?.trim() && liveArt && raw.artifactSha256.trim() !== liveArt.sha256) throw new Error(`Stale artifactSha256 on passed check "${id}" for "${relArtPath}": receipt=${raw.artifactSha256.trim().slice(0, 12)}, current=${liveArt.sha256.slice(0, 12)}.`);
}

function normalizeSingleCheckItem(
  raw: VerificationCheckItem, cwd: string, role: RoleSpec, after: ReadonlyMap<string, SnapshotEntry>, negatedAccPaths: ReadonlySet<string>,
  inspectedDigestMap: Record<string, string>, defaultVerifierId: string, hasValidTool: boolean,
  verifyRef: (rawRef: string, label: string, fieldKind: "verifiedFacts" | "verificationScope.checks") => void,
): VerificationCheckItem | null {
  const id = raw.id?.trim(); if (!id) return null;
  const rawArtPath = raw.artifactPath?.trim(), relArtPath = rawArtPath ? normalizeRelPath(path.relative(cwd, path.resolve(cwd, rawArtPath))) : undefined;
  const liveArt = relArtPath ? after.get(relArtPath) : undefined, evidenceRef = raw.evidenceRef?.trim();
  assertPassedCheckValid(raw, id, relArtPath, liveArt, evidenceRef, role, negatedAccPaths, hasValidTool, verifyRef);
  const sha = raw.artifactSha256?.trim() || liveArt?.sha256, inputDigests: Record<string, string> = { ...(raw.inputDigests ?? {}) };
  for (const [p, dig] of Object.entries(inspectedDigestMap)) if (p !== relArtPath && !(p in inputDigests)) inputDigests[p] = dig;
  const item: VerificationCheckItem = { id, status: raw.status, verifierId: raw.verifierId?.trim() || defaultVerifierId };
  if (raw.label?.trim()) item.label = raw.label.trim();
  if (relArtPath) item.artifactPath = relArtPath;
  if (sha) item.artifactSha256 = sha;
  if (evidenceRef) item.evidenceRef = evidenceRef;
  if (raw.detail?.trim()) item.detail = raw.detail.trim();
  if (raw.scenario?.trim()) item.scenario = raw.scenario.trim();
  if (Object.keys(inputDigests).length > 0) item.inputDigests = inputDigests;
  if (raw.supersedesCheckId?.trim()) item.supersedesCheckId = raw.supersedesCheckId.trim();
  if (raw.judge) item.judge = raw.judge;
  if (raw.observedValue !== undefined) item.observedValue = raw.observedValue;
  if (raw.expectedRule?.trim()) item.expectedRule = raw.expectedRule.trim();
  return item;
}

export function normalizeAndAssertVerificationScope(
  input: CreateHandoffInput, cwd: string, mandate: Mandate, artifacts: readonly ArtifactRecord[], after: ReadonlyMap<string, SnapshotEntry>,
  sets: WorkspaceChangeSets, executionCalls: readonly ObservedToolCall[], currentTreeFp: string, hasValidTool: boolean,
  verifyRef: (rawRef: string, label: string, fieldKind: "verifiedFacts" | "verificationScope.checks") => void,
): { normalizedScope: VerificationScope | undefined; effAcceptance: string[] } {
  const inspectedDigestMap: Record<string, string> = {};
  for (const a of artifacts) if (a.role === "inspected") inspectedDigestMap[a.path] = sets.readDigestByPath.get(a.path) ?? a.sha256;
  for (const [rp, dig] of sets.readDigestByPath) if (!sets.mutatingCallPaths.has(rp)) inspectedDigestMap[rp] = dig;
  for (const rp of sets.readOnlyCallPaths) if (!sets.mutatingCallPaths.has(rp) && !(rp in inspectedDigestMap)) { const dig = input.baselineSnapshot?.get(rp)?.sha256 ?? after.get(rp)?.sha256; if (dig) inspectedDigestMap[rp] = dig; }
  const nodeTag = input.nodeId?.trim();
  const isIndepRole = Boolean(input.role.independentVerification || isRoleReadOnly(input.role) || input.role.exit.requireTestExecution || input.role.exit.requireCommandVerification);
  const defaultVerifierId = isIndepRole && nodeTag && nodeTag !== input.role.id && !nodeTag.startsWith(`${input.role.id}__`)
    ? `${input.role.id}__${nodeTag}` : (nodeTag || input.role.id);
  const effAcceptance = getEffectiveMandateAcceptance(mandate, { nodeAcceptance: input.nodeAcceptance });
  const negatedAccPaths = new Set(extractAcceptanceFileRefs(effAcceptance).negated.map((p) => p.toLowerCase()));
  const normalizedChecks = input.verificationScope?.checks
    ?.map((raw) => normalizeSingleCheckItem(raw, cwd, input.role, after, negatedAccPaths, inspectedDigestMap, defaultVerifierId, hasValidTool, verifyRef))
    .filter((c): c is VerificationCheckItem => c !== null);
  let normalizedScope: VerificationScope | undefined = input.verificationScope ? {
    checked: input.verificationScope.checked.map((s) => s.trim()).filter(Boolean),
    ...(input.verificationScope.unchecked?.length ? { unchecked: input.verificationScope.unchecked.map((s) => s.trim()).filter(Boolean) } : {}),
    ...(input.verificationScope.environmentGaps?.length ? { environmentGaps: input.verificationScope.environmentGaps.map((s) => s.trim()).filter(Boolean) } : {}),
    ...(normalizedChecks?.length ? { checks: normalizedChecks } : {}),
  } : undefined;
  const includeUserGlobal = input.isFinalContractStage ?? (input.toTarget === undefined || input.toTarget === "user");
  normalizedScope = runHandoffCheckAssertions({
    cwd, roleId: input.role.id, verdict: input.verdict, isConsultation: input.isConsultation, readOnly: isRoleReadOnly(input.role), includeUserGlobal,
    roleAssertions: input.role.exit.checkAssertions, nodeAssertions: input.checkAssertions, mandateAssertions: mandate.checkAssertions,
    effectiveAcceptance: effAcceptance, observedCalls: executionCalls, stageId: input.stageId, currentTreeFp, scope: normalizedScope,
  });
  return { normalizedScope, effAcceptance };
}

export function verifyReadyExitContracts(
  input: CreateHandoffInput, cwd: string, mandate: Mandate, summary: string, afterPaths: readonly string[],
  artifacts: readonly ArtifactRecord[], observedCalls: readonly ObservedToolCall[], verifiedFacts: readonly VerifiedFact[], scope: VerificationScope | undefined,
): void {
  const coverageSpecs = [...(input.role.exit.expectedCoverage ?? []), ...(input.expectedCoverage ?? [])];
  if (coverageSpecs.length > 0) verifyDeliverableCoverage(cwd, coverageSpecs, scope);
  const evidenceContracts = [...(input.role.exit.evidenceContracts ?? []), ...(input.evidenceContracts ?? [])];
  const hasJson = evidenceContracts.length > 0
    || observedCalls.some((c) => Boolean(c.outputSnippet?.includes("{") || c.outputTail?.includes("{")) || (c.touchedPaths ?? []).some((p) => p.toLowerCase().endsWith(".json")))
    || verifiedFacts.some((f) => f.evidenceRef.toLowerCase().includes(".json"));
  if (hasJson) verifyEvidenceGapConsistency(cwd, observedCalls, verifiedFacts, summary, scope, evidenceContracts);
  verifyAcceptanceDeliverables({
    cwd, mandate, afterPaths, artifacts, observedCalls, verifiedFacts, scope, nodeId: input.nodeId, roleId: input.role.id,
    nodeAcceptance: input.nodeAcceptance, readOnly: isRoleReadOnly(input.role),
    includeUserGlobal: input.isFinalContractStage ?? (input.toTarget === undefined || input.toTarget === "user"),
    ...(input.domainVerifiers ? { domainVerifiers: input.domainVerifiers } : {}),
  });
  const taskToolGaps = findUnresolvedTaskToolGaps(observedCalls);
  if (taskToolGaps.length > 0) {
    const gapDesc = taskToolGaps.map((g) => `${g.missingTool}${g.subagentRole ? ` in @${g.subagentRole}` : ""}`).join(", ");
    throw new Error(`Role "${input.role.id}" cannot submit verdict="ready": nested task subagent failed due to missing tool(s) (${gapDesc}) without recovery. Execute directly with available tools, delegate to a capable role, or submit verdict="blocked" reporting this capability_gap.`);
  }
  const consults = input.consultations ?? [], sigOf = (c: ConsultationRecord) => (c.sourceArtifacts ?? []).map((s) => `${normalizeRelPath(s.path)}:${s.sha256}`).sort().join("|");
  for (let ci = 0; ci < consults.length; ci++) {
    const c = consults[ci]!, srcSig = sigOf(c);
    if (consults.slice(ci + 1).some((l) => l.verdict === "ready" && !l.uncoveredItems?.length && !l.verificationChecks?.some((x) => x.status !== "passed") && (c.workPackageId ? l.replacesPackageId === c.workPackageId : (l.targetRole === c.targetRole && Boolean(srcSig) && sigOf(l) === srcSig)))) continue;
    const failedChecks = (c.verificationChecks ?? []).filter((x) => x.status === "failed");
    if (c.verdict === "rejected" || c.verdict === "blocked" || c.verdict === "needs_input" || failedChecks.length > 0) {
      const desc = failedChecks.length > 0 ? failedChecks.map((f) => `${f.id}${f.detail ? ` (${f.detail})` : ""}`).join(", ") : `verdict="${c.verdict}"`;
      throw new Error(`Role "${input.role.id}" cannot submit verdict="ready" while delegated consultation @${c.targetRole} reported unresolved failure(s): ${desc}. Fix and re-verify or submit verdict="blocked" / "rejected".`);
    }
  }
}

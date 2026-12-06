import { formatExternalSource } from "../core/external-sources.ts";
import { verifyArtifactDigest } from "../core/fs.ts";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { canRoleDispatch, isInternalRole } from "../core/policy.ts";
import { projectDeadCheckpointAsInterrupted } from "../core/store.ts";
import type { FlowMachineState, FlowRoomStatus, HandoffEnvelope, PersistedFlowCheckpoint, VerificationCheckItem } from "../core/types.ts";
import { publishedEnvelopes } from "../flow/delivery-verify.ts";
import { publishedDeliveryIssues } from "../flow/delivery-target.ts";
import { appendBoardEntrySafe } from "../flow/board.ts";
import { aggregatePendingVerification, buildInheritedCheckSeeds, filterActiveRevisionEnvelopes } from "../flow/handoff-coverage.ts";
import { areWaitingNodesSingleGroup, buildFlowGraphSnapshot, computeHumanOptionsSig, normalizeWaitingQuestionKeyText, transitionFlow } from "../flow/machine.ts";
import { isCheckpointResumable, snapshotFromCheckpoint, type FlowRoomSnapshot } from "../flow/state.ts";
import { buildFlowRecoverySummary, flowSnapshotSignature, type FlowRecoverySummary } from "../flow/state-helpers.ts";
import type { TrustedPeerRoleGroup } from "../roles/conditioning.ts";
import { discoverRolesWithDiagnostics } from "../roles/loader.ts";
import { settledReportDocDrift } from "./delivery-inventory.ts";
import { collectIndependentRoleIds } from "./cross-flow-lineage.ts";
import { buildRevisionContextLine } from "./flow-delivery.ts";
import { readTrustStore, sameProjectPath, type TrustEvaluation } from "./trust.ts";
import type { BackgroundFlowSettlement, EmitMessageOptions, ManagedWorkspace } from "./workspace.ts";

const MAX_TRACKED_SUBPROJECTS = 24;
const NON_TERMINAL_FLOW_STATUSES = new Set(["running", "waiting_input", "interrupted", "failed"]);

export interface HubFlowSummary {
  cwd: string; flowId: string | null; status: FlowRoomStatus; resumable: boolean;
  roleChain: string[]; currentIndex: number; repairRound: number; goal: string;
  reason?: string; questionsForUser?: string[]; waitingNodes?: Array<{ nodeId: string; questions: string[] }>;
  mergedRef?: string | null; mergedCommitSha?: string | null; graphProgress?: { done: number; total: number };
  remoteOwnerPid?: number | null; updatedAt?: string; deliveryState?: "verified" | "pending_verification";
  verificationIncomplete?: boolean; pendingVerification?: string[]; failedVerificationChecks?: string[];
  verifiedSourceFlowId?: string; pendingFollowUp?: boolean; recoverySummary?: FlowRecoverySummary;
}
export interface ResumableFlowCandidate { ws: ManagedWorkspace; cwd: string; flowId: string; status: string; goal: string; waitingNodes?: Array<{ nodeId: string; questions: string[] }>; recoverySummary?: FlowRecoverySummary; }
export interface NonTerminalFlowCandidate { ws: ManagedWorkspace; cwd: string; flowId: string; status: string; goal: string; roleChain: string[]; }

export function emitWorkspaceMessage(pi: any, ctx: any, text: string, options?: EmitMessageOptions): void {
  const outPath = process.env.OMP_ENHANCE_CMD_OUT;
  if (outPath) {
    const outPayload = options?.cmdOutText ?? text;
    try {
      mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      appendFileSync(outPath, outPayload.endsWith("\n") ? outPayload : `${outPayload}\n`, "utf8");
    } catch {}
  }
  try {
    const excludeFromContext = options?.excludeFromContext ?? true;
    const opts = { triggerTurn: false, ...(ctx?.isIdle?.() === false ? { deliverAs: "followUp" } : {}) };
    if (typeof pi?.sendMessage === "function") {
      pi.sendMessage({ customType: "omp-enhance", content: text, display: true, ...(excludeFromContext ? { excludeFromContext: true } : {}) }, opts);
    } else {
      ctx?.ui?.notify?.(text, "info");
    }
  } catch {}
}

export function resolveHubProjectsFilePath(options: { globalRolesDir?: string } = {}): string {
  const envHome = process.env.OMP_ENHANCE_HOME?.trim();
  if (envHome) return path.join(path.resolve(envHome), ".omp", "enhance", "hub-projects.json");
  if (options.globalRolesDir) {
    const defaultRoles = path.join(homedir(), ".omp", "enhance", "roles");
    const resolvedRoles = path.resolve(options.globalRolesDir);
    if (resolvedRoles !== path.resolve(defaultRoles)) return path.join(path.dirname(resolvedRoles), "hub-projects.json");
  }
  return path.join(homedir(), ".omp", "enhance", "hub-projects.json");
}

export function readHubProjectsMap(filePath: string): Record<string, string[]> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(v)) out[k] = v.filter((it): it is string => typeof it === "string" && it.trim().length > 0);
    }
    return out;
  } catch { return {}; }
}

export function persistSecondaryProject(filePath: string, primaryCwd: string, targetCwd: string): void {
  if (primaryCwd === targetCwd) return;
  try {
    const map = readHubProjectsMap(filePath);
    const prev = (map[primaryCwd] ?? []).filter((p) => p !== targetCwd && p !== primaryCwd);
    map[primaryCwd] = [targetCwd, ...prev].slice(0, MAX_TRACKED_SUBPROJECTS);
    mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}`;
    writeFileSync(tmp, `${JSON.stringify(map, null, 2)}\n`, "utf8");
    renameSync(tmp, filePath);
  } catch {}
}

export function collectWaitingNodes(
  snap: FlowRoomSnapshot,
): Array<{ nodeId: string; questions: string[]; escalationTarget?: "coordinator" | "user"; options?: string[]; optionsSig?: string }> {
  const fromGraph = (snap.graphSnapshot?.nodes ?? [])
    .filter((n) => n.status === "waiting_input")
    .map((n) => ({
      nodeId: n.nodeId,
      questions: n.questionsForUser?.length ? [...n.questionsForUser] : [n.summary ?? "需要用户确认"],
      ...(n.escalationTarget ? { escalationTarget: n.escalationTarget } : {}),
      ...(n.humanOptions?.length ? { options: [...n.humanOptions] } : {}),
      ...(n.humanOptionsSig ? { optionsSig: n.humanOptionsSig } : {}),
    }));
  if (fromGraph.length > 0) return fromGraph;
  const env = [...snap.stages].reverse().find((s) => s.envelope?.questionsForUser?.length)?.envelope;
  return env?.questionsForUser?.length
    ? [{ nodeId: env.fromRole, questions: [...env.questionsForUser], ...(env.escalationTarget ? { escalationTarget: env.escalationTarget } : {}) }]
    : [];
}

export function dedupeWaitingQuestions(
  waitingNodes: ReadonlyArray<{ nodeId: string; questions: readonly string[]; options?: readonly string[]; optionsSig?: string }>,
): Array<{ question: string; nodeIds: string[]; options?: string[] }> {
  const byKey = new Map<string, { question: string; nodeIds: string[]; options?: string[] }>();
  for (const w of waitingNodes) {
    const optSig = w.optionsSig ?? (w.options?.length ? JSON.stringify(w.options.map((o) => o.trim().toLowerCase())) : "free");
    for (const rawQ of w.questions) {
      const q = rawQ.trim();
      if (!q) continue;
      const key = `${normalizeWaitingQuestionKeyText(q)}::${optSig}`;
      const existing = byKey.get(key);
      if (existing) { if (!existing.nodeIds.includes(w.nodeId)) existing.nodeIds.push(w.nodeId); }
      else byKey.set(key, { question: q, nodeIds: [w.nodeId], ...(w.options?.length ? { options: [...w.options] } : {}) });
    }
  }
  return [...byKey.values()];
}

function dedupeEnvelopes(list: readonly (HandoffEnvelope | null | undefined)[]): HandoffEnvelope[] {
  const seen = new Set<string>(), out: HandoffEnvelope[] = [];
  for (const env of list) {
    if (!env || seen.has(env.id)) continue;
    seen.add(env.id);
    out.push(env);
  }
  return out;
}

export function collectPendingVerification(
  envOrList: HandoffEnvelope | null | undefined | readonly (HandoffEnvelope | null | undefined)[],
  inheritedChecks?: readonly VerificationCheckItem[],
): string[] {
  const list = Array.isArray(envOrList) ? envOrList : [envOrList];
  return aggregatePendingVerification(dedupeEnvelopes(list), { inheritedChecks }).pending;
}

export function decorateFlowDeliveryPayload<T extends object>(
  payload: T,
  opts?: { extraEnvelopes?: readonly (HandoffEnvelope | null | undefined)[]; inheritedChecks?: readonly VerificationCheckItem[]; reusedHandoffIds?: ReadonlySet<string>; targetRev?: number; independentRoles?: ReadonlySet<string> },
): T {
  const rec = payload as Record<string, unknown>;
  if (rec.status !== "completed") return payload;
  const fromSteps = Array.isArray(rec.steps) ? (rec.steps as Array<{ envelope?: HandoffEnvelope | null }>).map((s) => s?.envelope) : [];
  const fromStages = Array.isArray(rec.stages) ? (rec.stages as Array<{ envelope?: HandoffEnvelope | null }>).map((s) => s?.envelope) : [];
  const finalEnv = rec.finalEnvelope as HandoffEnvelope | null | undefined;
  const inherited = opts?.inheritedChecks ?? (Array.isArray(rec.inheritedVerificationChecks) ? (rec.inheritedVerificationChecks as VerificationCheckItem[]) : undefined);
  const reusedSet = opts?.reusedHandoffIds ?? (Array.isArray(rec.reusedHandoffIds) ? new Set(rec.reusedHandoffIds as string[]) : undefined);
  const envelopes = filterActiveRevisionEnvelopes(dedupeEnvelopes([...(opts?.extraEnvelopes ?? []), ...fromSteps, ...fromStages, finalEnv]), opts?.targetRev, reusedSet);
  const indepRoles = opts?.independentRoles ?? (rec.roleSnapshots && typeof rec.roleSnapshots === "object" ? collectIndependentRoleIds(undefined, rec.roleSnapshots as Record<string, import("../core/types.ts").RoleSpec>) : undefined);
  const target = typeof rec.mergedRef === "string"
    ? { mergedRef: rec.mergedRef, mergedCommitSha: typeof rec.mergedCommitSha === "string" ? rec.mergedCommitSha : null }
    : undefined;
  const agg = aggregatePendingVerification(envelopes, { target, inheritedChecks: inherited, ...(typeof rec.cwd === "string" ? { cwd: rec.cwd } : {}), ...(indepRoles ? { independentRoles: indepRoles } : {}) });
  if (agg.pending.length === 0) return payload;
  return {
    ...payload,
    deliveryState: "pending_verification",
    verificationIncomplete: true,
    pendingVerification: agg.pending,
    ...(agg.checked.length ? { checkedVerification: agg.checked } : {}),
    ...(agg.checks.length ? { verificationChecks: agg.checks } : {}),
    ...(agg.failedChecks.length ? { failedVerificationChecks: agg.failedChecks.map((c) => c.id) } : {}),
  };
}

export interface VerifyFollowupArtifactCheck { path: string; expectedSha256: string; currentSha256: string | null; integrity: "unchanged" | "modified" | "missing"; }
export interface VerifyFollowupContext {
  reportedRisks: string[];
  sourcePreview?: { mergedRef: string; mergedCommitSha: string | null; issues: string[] };
  sourceFlowId: string; priorGoal: string; defaultGoal: string; mergedConstraints: string[];
  pendingVerification: string[]; checkedVerification: string[]; inheritedChecks: VerificationCheckItem[];
  artifactChecks: VerifyFollowupArtifactCheck[]; hasArtifactDrift: boolean; initialHandoff: HandoffEnvelope | null;
}

export function resolveVerifyFollowupContext(targetWs: ManagedWorkspace, verifyFromFlowId: string): VerifyFollowupContext {
  const cp = !targetWs.store.isClosed() ? targetWs.store.getFlowCheckpoint(verifyFromFlowId) : null;
  const liveSnap = targetWs.room.getSnapshot();
  const snap = cp ? snapshotFromCheckpoint(cp, targetWs.cwd) : (liveSnap.flowId === verifyFromFlowId ? liveSnap : null);
  if (!snap) throw new Error(`Unknown source flowId "${verifyFromFlowId}" for follow-up verification.`);
  const mandate = snap.mandateId && !targetWs.store.isClosed() ? targetWs.store.getMandate(snap.mandateId) : null;
  const persistedHandoffs = snap.mandateId && !targetWs.store.isClosed() ? [...targetWs.store.listHandoffs(snap.mandateId)].reverse() : [];
  const reusedIds = new Set<string>();
  if (cp?.machineStateJson) {
    try {
      const ms = JSON.parse(cp.machineStateJson) as FlowMachineState;
      const curRev = mandate?.rev ?? ms.reconciledMandateRev ?? 1;
      for (const att of ms.reuseAttestations ?? []) {
        if (att.toRev === curRev) { const hid = ms.nodes?.[att.nodeId]?.lastHandoff?.id; if (hid) reusedIds.add(hid); }
      }
    } catch {}
  }
  const active = filterActiveRevisionEnvelopes(dedupeEnvelopes([...persistedHandoffs, ...snap.stages.map((s) => s.envelope)]), mandate?.rev, reusedIds);
  const allEnvs = publishedEnvelopes(cp?.machineStateJson, active);
  const target = snap.graphSnapshot;
  const agg = aggregatePendingVerification(allEnvs, { inheritedChecks: snap.inheritedVerificationChecks, cwd: targetWs.cwd, target });
  const sourcePreview = target?.mergedRef ? {
    mergedRef: target.mergedRef, mergedCommitSha: target.mergedCommitSha ?? null,
    issues: publishedDeliveryIssues(targetWs.cwd, allEnvs, target, agg.trackedArtifacts),
  } : undefined;
  // A follow-up runs in the workspace. Only reuse passes for bytes also present there.
  const artifactChecks: VerifyFollowupArtifactCheck[] = agg.trackedArtifacts.map((art) => {
    const abs = path.resolve(targetWs.cwd, art.path);
    const check = verifyArtifactDigest(abs, art);
    return {
      path: art.path, expectedSha256: art.sha256, currentSha256: check.actualDigest ?? null,
      integrity: check.ok ? "unchanged" : check.reason === "missing" ? "missing" : "modified",
    };
  });
  const priorGoal = mandate?.goal ?? snap.goal;
  const previewIssues = sourcePreview?.issues.map((issue) => `Source preview verification failed: ${issue}`) ?? [];
  const previewNotes = sourcePreview ? [
    `Source preview ${sourcePreview.mergedRef} at ${sourcePreview.mergedCommitSha ?? "unknown SHA"}. `
      + "This follow-up checks the main workspace. A workspace mismatch alone does not imply preview drift.",
    ...previewIssues,
  ] : [];
  const mergedConstraints = [...(mandate?.constraints ?? []), ...previewNotes, ...artifactChecks.map((a) =>
    sourcePreview ? `Main workspace: ${a.path} is ${a.integrity} relative to the preview receipt (expected=${a.expectedSha256}, current=${a.currentSha256 ?? "unavailable"})`
      : a.integrity === "unchanged" ? `Target artifact ${a.path} digest=${a.expectedSha256} (unchanged since ${verifyFromFlowId})`
      : `artifact_drift: ${a.path} is ${a.integrity} since ${verifyFromFlowId} (expected=${a.expectedSha256}, current=${a.currentSha256 ?? "missing"})`,
  )];
  const hasArtifactDrift = artifactChecks.some((c) => c.integrity !== "unchanged");
  const inheritedChecks = buildInheritedCheckSeeds(agg, artifactChecks);
  const workspaceChecks = hasArtifactDrift ? aggregatePendingVerification([], { inheritedChecks }) : agg;
  const effectivePending = [...workspaceChecks.pending, ...previewIssues];
  return {
    reportedRisks: [...new Set(allEnvs.flatMap(env => env.openRisks ?? []))],
    sourceFlowId: verifyFromFlowId, priorGoal, defaultGoal: `Re-verify delivered artifacts from ${verifyFromFlowId}: ${priorGoal}`,
    mergedConstraints, pendingVerification: effectivePending, checkedVerification: workspaceChecks.checked, inheritedChecks,
    ...(sourcePreview ? { sourcePreview } : {}),
    artifactChecks, hasArtifactDrift, initialHandoff: allEnvs.at(-1) ?? null,
  };
}

export function toFlowSummary(cwd: string, snap: FlowRoomSnapshot, resumable: boolean, mandateAcceptance?: readonly string[]): HubFlowSummary {
  const waitingNodes = snap.status === "waiting_input" ? collectWaitingNodes(snap) : [];
  const userWaitingNodes = waitingNodes.filter((w) => !(w.escalationTarget === "coordinator" && !w.options?.length));
  const dedupedQ = dedupeWaitingQuestions(userWaitingNodes);
  const allQuestions = dedupedQ.map((g) => (userWaitingNodes.length > 1 ? `[${g.nodeIds.join(", ")}] ${g.question}` : g.question));
  const gNodes = snap.graphSnapshot?.nodes;
  const graphProgress = gNodes?.length ? { done: gNodes.filter((n) => n.status === "succeeded" || n.status === "skipped").length, total: gNodes.length } : undefined;
  const reusedSet = snap.reusedHandoffIds?.length ? new Set(snap.reusedHandoffIds) : undefined;
  const agg = snap.status === "completed"
    ? aggregatePendingVerification(filterActiveRevisionEnvelopes(dedupeEnvelopes(snap.stages.map((s) => s.envelope)), undefined, reusedSet), { inheritedChecks: snap.inheritedVerificationChecks, cwd, target: snap.graphSnapshot, independentRoles: collectIndependentRoleIds(undefined, snap.roleSnapshots) })
    : null;
  const pendingVerification = agg?.pending ?? [];
  const failedChecks = agg?.failedChecks.map((c) => c.id) ?? [];
  const recoverySummary = (snap.status === "interrupted" || snap.status === "waiting_input" || snap.status === "failed" || snap.status === "blocked")
    ? buildFlowRecoverySummary(cwd, snap, mandateAcceptance) : undefined;
  return {
    cwd, flowId: snap.flowId, status: snap.status, resumable, roleChain: snap.roleChain,
    currentIndex: snap.currentIndex ?? 0, repairRound: snap.repairRound ?? 0, goal: snap.goal,
    ...(snap.reason ? { reason: snap.reason } : {}), ...(allQuestions.length > 0 ? { questionsForUser: allQuestions } : {}),
    ...(waitingNodes.length > 0 ? { waitingNodes } : {}), ...(snap.graphSnapshot?.mergedRef ? { mergedRef: snap.graphSnapshot.mergedRef } : {}),
    ...(snap.graphSnapshot?.mergedCommitSha ? { mergedCommitSha: snap.graphSnapshot.mergedCommitSha } : {}),
    ...(graphProgress ? { graphProgress } : {}), ...(snap.remoteOwnerPid ? { remoteOwnerPid: snap.remoteOwnerPid } : {}),
    ...(snap.updatedAt ? { updatedAt: snap.updatedAt } : {}),
    ...(snap.verifiedSourceFlowId ? { verifiedSourceFlowId: snap.verifiedSourceFlowId } : {}),
    ...(pendingVerification.length > 0 ? { deliveryState: "pending_verification" as const, verificationIncomplete: true, pendingVerification } : {}),
    ...(failedChecks.length > 0 ? { failedVerificationChecks: failedChecks } : {}),
    ...(recoverySummary ? { recoverySummary } : {}),
  };
}

export function formatFlowEventReport(settlement: BackgroundFlowSettlement, snap = settlement.targetWs.room.getSnapshot()): string {
  const { targetWs, flowId, mandate, roleChain, result, error } = settlement;
  const status = error ? "failed" : (result?.status ?? "failed"), env = result?.finalEnvelope ?? null;
  const summary = error ? (error instanceof Error ? error.message : String(error)) : (env?.summary ?? result?.reason ?? status);
  const isRejectedAudit = status === "completed" && env?.verdict === "rejected";
  const sameFlow = !snap.flowId || snap.flowId === flowId;
  const reusedSet = new Set<string>(sameFlow ? snap.reusedHandoffIds : []);
  const currentMachine = targetWs.room.getPersistedMachineState?.();
  const liveMs = currentMachine?.flowId === flowId ? currentMachine : null;
  for (const att of liveMs?.reuseAttestations ?? []) {
    if (att.toRev === mandate.rev) { const hid = liveMs?.nodes?.[att.nodeId]?.lastHandoff?.id; if (hid) reusedSet.add(hid); }
  }
  const stageEnvelopes = sameFlow ? snap.stages.map((stage) => stage.envelope) : [];
  const allEnvs = filterActiveRevisionEnvelopes(dedupeEnvelopes([...(result?.steps?.map((s) => s.envelope) ?? []), ...stageEnvelopes, env]), mandate.rev, reusedSet);
  const target = result?.mergedRef ? result : sameFlow ? snap.graphSnapshot : undefined;
  const aggScope = aggregatePendingVerification(allEnvs, { inheritedChecks: snap.inheritedVerificationChecks, cwd: targetWs.cwd, target,
    independentRoles: collectIndependentRoleIds(targetWs.roles, snap.roleSnapshots) });
  const pendingVerification = status === "completed" && !isRejectedAudit ? aggScope.pending : [];
  const statusTag = isRejectedAudit ? " (audit_rejected)" : pendingVerification.length > 0 ? " (pending_verification)" : "";
  const revLine = buildRevisionContextLine(targetWs, mandate);
  const lines = [
    `[Flow Event · ${status}${statusTag}] flowId=${flowId} · rev=${mandate.rev} · cwd=${targetWs.cwd} · chain=${roleChain.join(" → ")}`,
    `Goal: ${mandate.goal}`, ...(revLine ? [revLine] : []), `Summary: ${summary}`,
  ];
  const mergedRef = result?.mergedRef ?? snap.graphSnapshot?.mergedRef;
  const mergedSha = result?.mergedCommitSha ?? snap.graphSnapshot?.mergedCommitSha;
  if (mergedRef) lines.push(`Delivery ref: ${mergedRef}${mergedSha ? ` (${mergedSha})` : ""}`);
  if (isRejectedAudit && env?.feedbackForUpstream) lines.push(`Findings: ${env.feedbackForUpstream}`);
  else if (result?.reason && result.reason !== summary) lines.push(`Detail: ${result.reason}`);
  if (status === "violation" && !targetWs.store.isClosed()) {
    const boardFindings = targetWs.store.listFlowBoardEvents(flowId).filter((e) => e.kind === "finding").map((e) => e.text.trim()).filter(Boolean);
    if (boardFindings.length > 0) lines.push("Preserved findings (do NOT drop despite violation):", ...boardFindings.slice(-3).map((f) => `- ${f.slice(0, 240)}`));
  }
  if (env?.artifacts.length) lines.push(`Artifacts: ${env.artifacts.map((a) => `${a.path} [${a.role}]`).join(", ")}`);
  if (env?.deletedFiles?.length) lines.push(`Deleted files: ${env.deletedFiles.join(", ")}`);
  const docDrift = status === "completed" ? settledReportDocDrift(targetWs, flowId, liveMs, allEnvs, mandate.acceptance, target) : null;
  if (docDrift) lines.push(`Doc sync hint (non-blocking): ${docDrift.summary} Use /coord skill doc-sync or a doc-scoped follow-up. AGENTS.md and CLAUDE.md edits require user approval.`);
  if (env?.verifiedFacts.length) lines.push("Claimed facts (self-reported with evidenceRef):", ...env.verifiedFacts.map((f) => `- ${f.basis === "executor_inference" ? "[executor_inference] " : ""}${f.claim} (evidence: ${f.evidenceRef}${f.impact ? `; impact: ${f.impact}` : ""})`));
  if (env?.externalSources?.length) lines.push("External sources (host-observed):", ...env.externalSources.map(s => `- ${formatExternalSource(s)}`));
  if (aggScope.checked.length > 0 || aggScope.pending.length > 0) {
    const parts: string[] = [];
    if (aggScope.checked.length) parts.push(`checked=[${aggScope.checked.join(", ")}]`);
    if (aggScope.pending.length) parts.push(`pending=[${aggScope.pending.join(", ")}]`);
    lines.push(`Verification scope: ${parts.join("; ")}`);
  }
  if (pendingVerification.length > 0) {
    lines.push(
      `Delivery notice (pending_verification): Pre-checks completed, but end-to-end verification is still pending for [${pendingVerification.join("; ")}]. Lead your reply with what passed pre-checks AND clearly flag these pending items (do NOT open with bare "完成" or claim full target-side acceptance passed). When the missing environment/engine is ready, start a linked follow-up verification with enhance_flow_start(verifyFromFlowId="${flowId}", cwd="${targetWs.cwd}", ...).`,
    );
  }
  if (env?.reworkCategory) lines.push(`Rework category: ${env.reworkCategory}`);
  if (env?.openRisks.length) lines.push("Open risks:", ...env.openRisks.map((r) => `- ${r}`));
  const waitingNodes = status === "waiting_input" ? collectWaitingNodes(snap) : [];
  if (waitingNodes.length > 0) {
    const cands = env?.artifacts.length ? env.artifacts : (!targetWs.store.isClosed() ? targetWs.store.listArtifacts(mandate.id) : []);
    if (cands.length > 0) lines.push(`Candidate artifacts: ${cands.slice(-6).map((a) => `${a.path}@${a.sha256.slice(0, 8)}`).join(", ")}`);
    const coordNodes = waitingNodes.filter((w) => w.escalationTarget === "coordinator" && !w.options?.length);
    const userNodes = waitingNodes.filter((w) => !(w.escalationTarget === "coordinator" && !w.options?.length));
    const coordDeduped = dedupeWaitingQuestions(coordNodes);
    const userDeduped = dedupeWaitingQuestions(userNodes);
    const singleTarget = waitingNodes.length === 1;
    const resumeHint = singleTarget
      ? `enhance_flow_control(action="resume", flowId="${flowId}", cwd="${targetWs.cwd}", message="<answer>")`
      : `enhance_flow_control(action="resume", flowId="${flowId}", cwd="${targetWs.cwd}", nodeId="<nodeId>", message="<answer>")`;
    if (coordDeduped.length > 0) {
      lines.push(
        'Questions for coordinator (escalationTarget="coordinator"):',
        ...coordDeduped.map((g) => `- [${g.nodeIds.join(", ")}] ${g.question}`),
      );
    }
    if (userDeduped.length > 0) {
      lines.push(
        "Questions for user:",
        ...userDeduped.map((g) => `- [${g.nodeIds.join(", ")}] ${g.question}${g.options?.length ? ` (options: ${g.options.join(" / ")})` : ""}`),
      );
    }
    if (coordDeduped.length > 0 && userDeduped.length === 0) {
      lines.push(
        `Action required: These questions target the coordinator (non-sovereign clarification). If you have the authoritative context, answer directly via ${resumeHint}; otherwise ask the user in plain language and wait.`,
      );
    } else if (coordDeduped.length > 0 && userDeduped.length > 0) {
      lines.push(
        `Action required: Handle coordinator-targeted items via ${resumeHint} (by nodeId) if known; for user-targeted items, ask each distinct question ONCE in plain language and STOP to wait for the user's reply — do NOT guess on the user's behalf.`,
      );
    } else {
      lines.push(
        `Action required: Ask each distinct question ONCE in plain language (merge overlapping questions so the user never answers the same question twice) and STOP to wait for their reply — do NOT guess or answer on the user's behalf. Once the user replies, resume with ${resumeHint}.`,
      );
    }
  }
  return lines.join("\n");
}

export function collectResumableFlowCandidates(workspaces: readonly ManagedWorkspace[]): ResumableFlowCandidate[] {
  const out: ResumableFlowCandidate[] = [], seen = new Set<string>();
  const pushSnap = (ws: ManagedWorkspace, flowId: string, status: string, goal: string, snap: FlowRoomSnapshot): void => {
    const key = `${ws.cwd}::${flowId}`;
    if (seen.has(key)) return;
    seen.add(key);
    const waitingNodes = collectWaitingNodes(snap);
    const acc = snap.mandateId && !ws.store.isClosed() ? ws.store.getMandate(snap.mandateId)?.acceptance : undefined;
    const recoverySummary = buildFlowRecoverySummary(ws.cwd, snap, acc);
    out.push({ ws, cwd: ws.cwd, flowId, status, goal, ...(waitingNodes.length > 0 ? { waitingNodes } : {}), recoverySummary });
  };
  for (const ws of workspaces) {
    const persistedIds = new Set<string>();
    const initialSnap = ws.room.getSnapshot();
    if (!ws.store.isClosed()) {
      const merged = [...ws.store.listFlowCheckpoints(50)];
      const seenCp = new Set(merged.map((c) => c.flowId));
      for (const o of ws.store.listOpenActionableCheckpoints()) if (!seenCp.has(o.flowId)) { seenCp.add(o.flowId); merged.push(o); }
      for (const raw of merged) {
        persistedIds.add(raw.flowId);
        const cp = raw.status === "running" && (!ws.room.hasActiveLeaseOwnership() || initialSnap.flowId !== raw.flowId)
          ? projectDeadCheckpointAsInterrupted(raw) : raw;
        if (initialSnap.flowId === cp.flowId && cp.status !== "running" && initialSnap.status !== cp.status) {
          ws.room.syncFromCheckpoint(cp);
        }
        if (isCheckpointResumable(cp)) pushSnap(ws, cp.flowId, cp.status, cp.goal, snapshotFromCheckpoint(cp, ws.cwd));
      }
    }
    const snap = ws.room.getSnapshot();
    if (snap.flowId && !ws.store.isClosed()) {
      if (persistedIds.has(snap.flowId)) continue;
      const persisted = ws.store.getFlowCheckpoint(snap.flowId);
      if (persisted) {
        if (persisted.status !== "running" && snap.status !== persisted.status) ws.room.syncFromCheckpoint(persisted);
        if (isCheckpointResumable(persisted)) pushSnap(ws, persisted.flowId, persisted.status, persisted.goal, snapshotFromCheckpoint(persisted, ws.cwd));
        continue;
      }
    }
    if (ws.room.isResumable() && snap.flowId) pushSnap(ws, snap.flowId, snap.status, snap.goal, snap);
  }
  return out;
}

export function collectNonTerminalFlowCandidates(workspaces: readonly ManagedWorkspace[]): NonTerminalFlowCandidate[] {
  const out: NonTerminalFlowCandidate[] = [], seen = new Set<string>();
  const add = (ws: ManagedWorkspace, flowId: string, status: string, goal: string, roleChain: readonly string[]): void => {
    const key = `${ws.cwd}::${flowId}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ws, cwd: ws.cwd, flowId, status, goal, roleChain: [...roleChain] });
  };
  for (const ws of workspaces) {
    const persistedIds = new Set<string>();
    const snap = ws.room.getSnapshot();
    if (!ws.store.isClosed()) {
      const merged = [...ws.store.listFlowCheckpoints(50)];
      const seenCp = new Set(merged.map((c) => c.flowId));
      for (const o of ws.store.listOpenActionableCheckpoints()) if (!seenCp.has(o.flowId)) { seenCp.add(o.flowId); merged.push(o); }
      for (const c of merged) {
        persistedIds.add(c.flowId);
        if (snap.flowId === c.flowId && c.status !== "running" && snap.status !== c.status) ws.room.syncFromCheckpoint(c);
        if (NON_TERMINAL_FLOW_STATUSES.has(c.status)) add(ws, c.flowId, c.status, c.goal, c.roleChain);
      }
    }
    const freshSnap = ws.room.getSnapshot();
    if (ws.room.hasActiveLeaseOwnership() && freshSnap.flowId) {
      if (!ws.store.isClosed() && persistedIds.has(freshSnap.flowId)) continue;
      add(ws, freshSnap.flowId, freshSnap.status, freshSnap.goal, freshSnap.roleChain);
    }
  }
  return out;
}

export function collectTrustedPeerProjectRoles(input: {
  workspaces: ReadonlyMap<string, ManagedWorkspace>; originWs: ManagedWorkspace; trustStorePath: string;
  evaluateTrust: (targetCwd: string, ctx?: any) => TrustEvaluation; globalRolesDir: string; builtinRolesDir?: string; ctx?: any;
}): TrustedPeerRoleGroup[] {
  const candidatePaths: string[] = [];
  const addCandidate = (rawPath: string): void => {
    const resolved = path.resolve(rawPath);
    if (!sameProjectPath(resolved, input.originWs.cwd) && !candidatePaths.some((p) => sameProjectPath(p, resolved))) candidatePaths.push(resolved);
  };
  for (const ws of input.workspaces.values()) addCandidate(ws.cwd);
  for (const trustedPath of readTrustStore(input.trustStorePath).trustedProjects) addCandidate(trustedPath);
  const groups: TrustedPeerRoleGroup[] = [];
  for (const peerCwd of candidatePaths.sort()) {
    let isDir = false;
    try { isDir = existsSync(peerCwd) && statSync(peerCwd).isDirectory(); } catch {}
    if (!isDir || !input.evaluateTrust(peerCwd, input.ctx).trusted) continue;
    const loaded = [...input.workspaces.values()].find((w) => sameProjectPath(w.cwd, peerCwd));
    const roleMap = loaded ? loaded.refresh(input.ctx) : discoverRolesWithDiagnostics({ cwd: peerCwd, globalRolesDir: input.globalRolesDir, builtinRolesDir: input.builtinRolesDir, isProjectTrusted: true }).roles;
    const projectSpecialists = [...roleMap.values()].filter((r) => r.source === "project" && !isInternalRole(r) && !canRoleDispatch(r)).sort((a, b) => a.id.localeCompare(b.id)).map((r) => ({ id: r.id, name: r.name, description: r.description }));
    if (projectSpecialists.length > 0) groups.push({ cwd: peerCwd, roles: projectSpecialists });
  }
  return groups;
}

export { areWaitingNodesSingleGroup, computeHumanOptionsSig };

const workspaceSnapshotCache = new WeakMap<ManagedWorkspace, { rev: string; checkedAt: number; hasRemoteRunning: boolean; snaps: FlowRoomSnapshot[] }>();

export function collectWorkspaceFlowSnapshots(ws: ManagedWorkspace): FlowRoomSnapshot[] {
  const live = ws.room.getSnapshot();
  const storeRev = !ws.store.isClosed() ? ws.store.getFlowRunsRevision() : "closed";
  const rev = `${storeRev}::${ws.room.hasActiveLeaseOwnership()}::${flowSnapshotSignature(live)}`;
  const cached = workspaceSnapshotCache.get(ws);
  const now = Date.now();
  if (cached && cached.rev === rev && (!cached.hasRemoteRunning || now - cached.checkedAt < 1_000)) {
    return cached.snaps;
  }
  const out: FlowRoomSnapshot[] = [], seen = new Set<string>();
  if (ws.room.hasActiveLeaseOwnership() && live.flowId) { out.push(live); seen.add(live.flowId); }
  if (!ws.store.isClosed()) {
    for (const raw of ws.store.listFlowSummaryCheckpoints(20)) {
      if (seen.has(raw.flowId)) continue;
      const cp = raw.status === "running" ? projectDeadCheckpointAsInterrupted(raw) : raw;
      const snap = snapshotFromCheckpoint(cp, ws.cwd);
      out.push(cp.status === "running" ? { ...snap, remoteOwnerPid: cp.ownerPid ?? process.pid } : snap);
      seen.add(cp.flowId);
    }
  }
  if (out.length === 0 && (live.flowId || live.entries.length > 0 || live.stages.length > 0)) out.push(live);
  const hasRemoteRunning = out.some((s) => s.status === "running" && Boolean(s.remoteOwnerPid));
  workspaceSnapshotCache.set(ws, { rev, checkedAt: now, hasRemoteRunning, snaps: out });
  return out;
}

export function persistHeldHumanDecision(input: {
  expectedVersion?: number; targetWs: ManagedWorkspace; cp: PersistedFlowCheckpoint | null; persistedMachine: FlowMachineState; flowId: string; nodeId: string; replyText: string; ctx?: any;
}): { state: FlowMachineState; reason?: string } {
  const now = new Date().toISOString();
  const out = transitionFlow(input.persistedMachine, { type: "FLOW_RESUME", targetNodeId: input.nodeId, replyText: input.replyText }, now);
  const { store, room, cwd } = input.targetWs;
  const { cp, flowId, expectedVersion } = input;
  const save = () => {
    for (const cmd of out.commands) if (cmd.type === "APPEND_BOARD") {
      const saved = expectedVersion === undefined ? appendBoardEntrySafe(store, flowId, cmd.entry) : store.appendFlowBoardEvent(flowId, cmd.entry);
      if (saved?.seq) out.state.boardSeq = Math.max(out.state.boardSeq, saved.seq);
    }
    if (!cp || store.isClosed()) return null;
    const updatedSnap = {
      ...snapshotFromCheckpoint(cp, cwd), status: "waiting_input" as const,
      ...(out.state.reason ? { reason: out.state.reason } : {}), graphSnapshot: buildFlowGraphSnapshot(out.state),
    };
    return store.saveFlowCheckpoint({
      ...cp, status: "waiting_input", ownerPid: null, ownerStartToken: null, leaseToken: null,
      snapshotJson: JSON.stringify(updatedSnap), machineStateJson: JSON.stringify(out.state), updatedAt: now,
    }, expectedVersion === undefined ? undefined : { expectedStateVersion: expectedVersion, expectedLeaseToken: null });
  };
  const savedCp = expectedVersion === undefined ? save() : store.commitAtFlowVersion(flowId, expectedVersion, save);
  if (savedCp && room.getSnapshot().flowId === flowId) room.syncFromCheckpoint(savedCp, input.ctx);
  return { state: out.state, ...(out.state.reason ? { reason: out.state.reason } : {}) };
}

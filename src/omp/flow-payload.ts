import type {
  ConsultationRecord, FlowStageTrace, HandoffEnvelope, ObservedToolCall, RoomEntry, VerificationScope,
} from "../core/types.ts";

export const MAX_FLOW_TOOL_RESULT_CHARS = 32_000;
const MAX_STATUS_ENTRIES = 20;
const MAX_STAGE_CALLS_IN_TOOL = 8;
const MAX_STAGE_NOTES_IN_TOOL = 6;
const MAX_HANDOFF_ARTIFACTS = 40;
const MAX_HANDOFF_FACTS = 24;
const MAX_HANDOFF_RISKS = 16;
const MAX_HANDOFF_SOURCES = 16;
const MAX_HANDOFF_CHECKS = 32;
const MAX_CONSULTATIONS = 12;
const MAX_FLOW_SUMMARIES = 12;
const MAX_DELIVERED_LIST = 50;
const TRANSCRIPT_HINT = 'Detailed stage logs are persisted on disk; inspect on demand via enhance_flow_status(flowId=..., transcriptStageId="list").';

export function clipToolText(text: unknown, maxChars: number): string {
  if (typeof text !== "string") return "";
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}… [truncated ${omitted} chars]`;
}

function projectToolCallForMain(call: ObservedToolCall): Record<string, unknown> {
  return {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    isError: call.isError,
    ...(call.executionOutcome ? { executionOutcome: call.executionOutcome } : {}),
    ...(typeof call.exitCode === "number" ? { exitCode: call.exitCode } : {}),
    ...(call.summary ? { summary: clipToolText(call.summary, 160) } : {}),
    timestamp: call.timestamp,
  };
}

function projectConsultationForMain(c: ConsultationRecord): Record<string, unknown> {
  return {
    targetRole: c.targetRole,
    ...(c.handoffId ? { handoffId: c.handoffId } : {}),
    ...(c.workPackageId ? { workPackageId: c.workPackageId } : {}),
    verdict: c.verdict,
    inspectedPaths: (c.inspectedPaths ?? []).slice(0, 16),
    ...(c.inspectedPaths && c.inspectedPaths.length > 16 ? { inspectedPathsTruncated: c.inspectedPaths.length - 16 } : {}),
    ...(c.localChecklist ? { localChecklist: c.localChecklist } : {}),
    ...(c.observations?.length ? { observations: c.observations.slice(0, 8).map((o) => clipToolText(o, 240)) } : {}),
    ...(c.uncoveredItems?.length ? { uncoveredItems: c.uncoveredItems.slice(0, 8).map((o) => clipToolText(o, 200)) } : {}),
    returnedAt: c.returnedAt,
  };
}

function projectVerificationScope(scope: VerificationScope): Record<string, unknown> {
  const checks = scope.checks?.slice(0, MAX_HANDOFF_CHECKS).map((ch) => {
    if (!ch.inputDigests || Object.keys(ch.inputDigests).length <= 8) return ch;
    const { inputDigests, ...rest } = ch;
    return { ...rest, inputDigestCount: Object.keys(inputDigests).length };
  });
  return {
    checked: scope.checked.slice(0, 24),
    ...(scope.unchecked?.length ? { unchecked: scope.unchecked.slice(0, 24) } : {}),
    ...(scope.environmentGaps?.length ? { environmentGaps: scope.environmentGaps.slice(0, 16) } : {}),
    ...(checks?.length ? { checks } : {}),
    ...(scope.checks && scope.checks.length > MAX_HANDOFF_CHECKS ? { checksTruncated: scope.checks.length - MAX_HANDOFF_CHECKS } : {}),
  };
}

export function projectHandoffForMain(env: HandoffEnvelope | null | undefined, compact = false): Record<string, unknown> | null {
  if (!env || typeof env !== "object") return null;
  if (compact) {
    return {
      id: env.id,
      mandateRev: env.mandateRev,
      fromRole: env.fromRole,
      ...(env.nodeId ? { nodeId: env.nodeId } : {}),
      toTarget: env.toTarget,
      verdict: env.verdict,
      summary: clipToolText(env.summary, 400),
      ...(env.questionsForUser?.length ? { questionsForUser: env.questionsForUser } : {}),
      ...(env.transcriptPath ? { transcriptPath: env.transcriptPath } : {}),
      artifactCount: env.artifacts?.length ?? 0,
    };
  }
  const arts = Array.isArray(env.artifacts) ? env.artifacts : [];
  const del = Array.isArray(env.deletedFiles) ? env.deletedFiles : [];
  const facts = Array.isArray(env.verifiedFacts) ? env.verifiedFacts : [];
  const risks = Array.isArray(env.openRisks) ? env.openRisks : [];
  const ext = Array.isArray(env.externalSources) ? env.externalSources : [];
  const cons = Array.isArray(env.consultations) ? env.consultations : [];
  return {
    id: env.id,
    mandateId: env.mandateId,
    mandateRev: env.mandateRev,
    parentHandoffId: env.parentHandoffId,
    ...(env.stageId ? { stageId: env.stageId } : {}),
    ...(env.nodeId ? { nodeId: env.nodeId } : {}),
    fromRole: env.fromRole,
    toTarget: env.toTarget,
    verdict: env.verdict,
    summary: clipToolText(env.summary, 1_200),
    artifacts: arts.slice(0, MAX_HANDOFF_ARTIFACTS),
    ...(arts.length > MAX_HANDOFF_ARTIFACTS ? { artifactsTruncated: arts.length - MAX_HANDOFF_ARTIFACTS } : {}),
    ...(del.length ? { deletedFiles: del.slice(0, MAX_HANDOFF_ARTIFACTS) } : {}),
    verifiedFacts: facts.slice(0, MAX_HANDOFF_FACTS).map((f) => ({ ...f, claim: clipToolText(f.claim, 300) })),
    ...(facts.length > MAX_HANDOFF_FACTS ? { verifiedFactsTruncated: facts.length - MAX_HANDOFF_FACTS } : {}),
    openRisks: risks.slice(0, MAX_HANDOFF_RISKS).map((r) => clipToolText(r, 240)),
    ...(risks.length > MAX_HANDOFF_RISKS ? { openRisksTruncated: risks.length - MAX_HANDOFF_RISKS } : {}),
    ...(env.questionsForUser?.length ? { questionsForUser: env.questionsForUser } : {}),
    ...(env.escalationTarget ? { escalationTarget: env.escalationTarget } : {}),
    ...(env.winnerNodeId ? { winnerNodeId: env.winnerNodeId } : {}),
    feedbackForUpstream: env.feedbackForUpstream ? clipToolText(env.feedbackForUpstream, 1_200) : null,
    ...(env.verificationScope ? { verificationScope: projectVerificationScope(env.verificationScope) } : {}),
    ...(env.reworkCategory ? { reworkCategory: env.reworkCategory } : {}),
    ...(env.observedUsage ? { observedUsage: env.observedUsage } : {}),
    ...(env.transcriptPath ? { transcriptPath: env.transcriptPath } : {}),
    ...(ext.length ? { externalSources: ext.slice(0, MAX_HANDOFF_SOURCES) } : {}),
    ...(cons.length ? { consultations: cons.slice(0, MAX_CONSULTATIONS).map(projectConsultationForMain) } : {}),
    createdAt: env.createdAt,
  };
}

export function projectStageForMain(st: FlowStageTrace, compact = false): Record<string, unknown> {
  const calls = Array.isArray(st.calls) ? st.calls : [];
  const notes = Array.isArray(st.notes) ? st.notes : [];
  return {
    stageId: st.stageId,
    ...(st.nodeId ? { nodeId: st.nodeId } : {}),
    roleId: st.roleId,
    roleName: st.roleName,
    round: st.round,
    modelLabel: st.modelLabel,
    status: st.status,
    startedAt: st.startedAt,
    endedAt: st.endedAt,
    activeTool: st.activeTool,
    callCount: calls.length,
    calls: compact ? [] : calls.slice(-MAX_STAGE_CALLS_IN_TOOL).map(projectToolCallForMain),
    assistantText: compact ? "" : clipToolText(st.assistantText, 400),
    envelope: st.envelope ? projectHandoffForMain(st.envelope, compact) : null,
    notes: compact ? [] : notes.slice(-MAX_STAGE_NOTES_IN_TOOL).map((n) => clipToolText(n, 200)),
    ...(st.hostError ? { hostError: clipToolText(st.hostError, 400) } : {}),
    ...(st.transcriptPath ? { transcriptPath: st.transcriptPath } : {}),
  };
}

function projectEntryForMain(e: RoomEntry): RoomEntry {
  return e.text.length > 300 ? { ...e, text: clipToolText(e.text, 300) } : e;
}

export function projectFlowToolPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const src = payload as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === "finalState" || k === "roleSnapshots") continue;
    if (k === "entries" && Array.isArray(v)) {
      const entries = v as RoomEntry[];
      out.entries = entries.slice(-MAX_STATUS_ENTRIES).map(projectEntryForMain);
      if (entries.length > MAX_STATUS_ENTRIES) out.entriesTruncated = entries.length - MAX_STATUS_ENTRIES;
      continue;
    }
    if (k === "stages" && Array.isArray(v)) {
      out.stages = (v as FlowStageTrace[]).map((st) => projectStageForMain(st, false));
      continue;
    }
    if (k === "steps" && Array.isArray(v)) {
      out.steps = v.map((step: any) => (step && typeof step === "object"
        ? { stepIndex: step.stepIndex, roleId: step.roleId, round: step.round, envelope: projectHandoffForMain(step.envelope, false) }
        : step));
      continue;
    }
    if (k === "finalEnvelope" && v && typeof v === "object") {
      out.finalEnvelope = projectHandoffForMain(v as HandoffEnvelope, false);
      continue;
    }
    if (k === "consultations" && Array.isArray(v)) {
      out.consultations = (v as ConsultationRecord[]).slice(0, MAX_CONSULTATIONS).map(projectConsultationForMain);
      if (v.length > MAX_CONSULTATIONS) out.consultationsTruncated = v.length - MAX_CONSULTATIONS;
      continue;
    }
    if (k === "flows" && Array.isArray(v)) {
      out.flows = v.slice(0, MAX_FLOW_SUMMARIES);
      if (v.length > MAX_FLOW_SUMMARIES) out.flowsTruncated = v.length - MAX_FLOW_SUMMARIES;
      continue;
    }
    if ((k === "deliveredArtifacts" || k === "historicalArtifacts") && Array.isArray(v)) {
      out[k] = v.slice(0, MAX_DELIVERED_LIST);
      if (v.length > MAX_DELIVERED_LIST) out[`${k}Truncated`] = v.length - MAX_DELIVERED_LIST;
      continue;
    }
    out[k] = v;
  }
  return out;
}

export function serializeFlowToolPayload(payload: unknown, maxChars = MAX_FLOW_TOOL_RESULT_CHARS): string {
  const projected = projectFlowToolPayload(payload);
  let json = JSON.stringify(projected);
  if (json.length <= maxChars || !projected || typeof projected !== "object" || Array.isArray(projected)) return json;
  const src = payload as Record<string, unknown>;
  const slim: Record<string, unknown> = { ...(projected as Record<string, unknown>), payloadTruncated: true, transcriptHint: TRANSCRIPT_HINT };
  delete slim.entries;
  if (Array.isArray(src.stages)) {
    slim.stages = (src.stages as FlowStageTrace[]).slice(-6).map((st) => projectStageForMain(st, true));
    if (src.stages.length > 6) slim.stagesTruncated = src.stages.length - 6;
  }
  if (Array.isArray(src.steps)) {
    slim.steps = src.steps.slice(-6).map((s: any) => ({ stepIndex: s.stepIndex, roleId: s.roleId, round: s.round, envelope: projectHandoffForMain(s.envelope, true) }));
    if (src.steps.length > 6) slim.stepsTruncated = src.steps.length - 6;
  }
  if (src.finalEnvelope && typeof src.finalEnvelope === "object") slim.finalEnvelope = projectHandoffForMain(src.finalEnvelope as HandoffEnvelope, true);
  delete slim.consultations;
  json = JSON.stringify(slim);
  if (json.length <= maxChars) return json;
  const minimalKeys = [
    "ok", "started", "resumed", "paused", "cancelled", "busy", "held", "activeFlowBlocked", "activeFlowId", "activeStatus", "activeGoal",
    "cwd", "flowId", "mandateId", "mandateRev", "status", "resumable", "goal", "reason", "error", "questionKey", "waitingNodes",
    "deliveryState", "verificationIncomplete", "pendingVerification", "failedVerificationChecks", "userFacingStatusSummary",
    "mergedRef", "mergedCommitSha", "decisionTrailPath", "payloadTruncated", "transcriptHint",
  ];
  const minimal: Record<string, unknown> = {};
  for (const key of minimalKeys) if (key in slim) minimal[key] = slim[key];
  if (typeof minimal.goal === "string") minimal.goal = clipToolText(minimal.goal, 400);
  if (typeof minimal.activeGoal === "string") minimal.activeGoal = clipToolText(minimal.activeGoal, 400);
  if (typeof minimal.reason === "string") minimal.reason = clipToolText(minimal.reason, 800);
  if (typeof minimal.error === "string") minimal.error = clipToolText(minimal.error, 800);
  if (typeof minimal.userFacingStatusSummary === "string") minimal.userFacingStatusSummary = clipToolText(minimal.userFacingStatusSummary, 600);
  if (Array.isArray(minimal.waitingNodes)) {
    minimal.waitingNodes = minimal.waitingNodes.slice(0, 6).map((n: any) =>
      n && typeof n === "object"
        ? {
            nodeId: n.nodeId,
            ...(n.role ? { role: n.role } : {}),
            ...(n.escalationTarget ? { escalationTarget: n.escalationTarget } : {}),
            ...(Array.isArray(n.questions) ? { questions: n.questions.slice(0, 4).map((q: unknown) => clipToolText(String(q), 300)) } : {}),
            ...(Array.isArray(n.options) ? { options: n.options.slice(0, 8).map((o: unknown) => clipToolText(String(o), 100)) } : {}),
          }
        : n,
    );
  }
  if (Array.isArray(minimal.pendingVerification)) {
    minimal.pendingVerification = minimal.pendingVerification.slice(0, 12).map((p: unknown) => clipToolText(String(p), 200));
  }
  if (Array.isArray(minimal.failedVerificationChecks)) {
    minimal.failedVerificationChecks = minimal.failedVerificationChecks.slice(0, 12).map((c: unknown) =>
      typeof c === "string" ? clipToolText(c, 200) : c,
    );
  }
  let outJson = JSON.stringify(minimal);
  if (outJson.length <= maxChars) return outJson;
  delete minimal.waitingNodes;
  delete minimal.pendingVerification;
  delete minimal.failedVerificationChecks;
  outJson = JSON.stringify(minimal);
  if (outJson.length <= maxChars) return outJson;
  return JSON.stringify({
    flowId: minimal.flowId ?? null,
    status: minimal.status ?? null,
    payloadTruncated: true,
    transcriptHint: TRANSCRIPT_HINT,
  });
}

export interface WarmModelMeta {
  provider?: string;
  id?: string;
  api?: string;
  contextWindow?: number;
}

export function extractModelMeta(model: unknown): WarmModelMeta {
  if (!model || typeof model !== "object") return {};
  const m = model as Record<string, unknown>;
  return {
    ...(typeof m.provider === "string" && m.provider ? { provider: m.provider } : {}),
    ...(typeof m.id === "string" && m.id ? { id: m.id } : {}),
    ...(typeof m.api === "string" && m.api ? { api: m.api } : {}),
    ...(typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow) && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
  };
}

export function estimateSessionContextTokens(session: any): number {
  const hostUsage = session?.getContextUsage?.();
  if (typeof hostUsage?.tokens === "number" && Number.isFinite(hostUsage.tokens) && hostUsage.tokens > 0) return Math.ceil(hostUsage.tokens);
  const msgs: any[] = Array.isArray(session?.messages) ? session.messages : [];
  if (msgs.length === 0) return 0;
  let lastUsageIdx = -1, baseTokens = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const u = msgs[i]?.role === "assistant" ? msgs[i]?.usage : null;
    if (!u || typeof u !== "object") continue;
    const inp = Number(u.inputTokens ?? u.input ?? 0) || 0;
    const cacheRead = Number(u.cacheRead ?? u.cacheReadInputTokens ?? 0) || 0;
    const cacheWrite = Number(u.cacheWrite ?? u.cacheCreationInputTokens ?? 0) || 0;
    const out = Number(u.outputTokens ?? u.output ?? 0) || 0;
    const total = Number(u.totalTokens ?? u.total ?? 0) || (inp + cacheRead + cacheWrite + out);
    if (total > 0) { lastUsageIdx = i; baseTokens = total; break; }
  }
  let trailingChars = 0;
  for (let i = lastUsageIdx + 1; i < msgs.length; i++) {
    try { trailingChars += JSON.stringify(msgs[i]).length; } catch {}
  }
  return baseTokens + Math.ceil(trailingChars / 3);
}

export function assessWarmModelSwitch(
  session: any,
  current: WarmModelMeta,
  nextModel: unknown,
): { safe: true; unchanged: boolean; next: WarmModelMeta } | { safe: false; reason: string; next: WarmModelMeta } {
  const next = extractModelMeta(nextModel);
  const unchanged = Boolean(current.provider && next.provider && current.id && next.id && current.provider === next.provider && current.id === next.id);
  if (unchanged) return { safe: true, unchanged: true, next };
  const usedTokens = estimateSessionContextTokens(session);
  if (current.api && next.api && current.api !== next.api && usedTokens > 0) {
    return {
      safe: false,
      next,
      reason: `Warm session API changed (${current.api} -> ${next.api}) with active history (~${usedTokens} tokens); recreating fresh session from checkpoint.`,
    };
  }
  const targetWindow = next.contextWindow;
  if (targetWindow && targetWindow > 0) {
    const limit = Math.floor(targetWindow * 0.75);
    if (usedTokens > limit) {
      return {
        safe: false,
        next,
        reason: `Warm session context (~${usedTokens} tokens) exceeds 75% of target model contextWindow (${targetWindow}); recreating fresh session from checkpoint.`,
      };
    }
  }
  return { safe: true, unchanged: false, next };
}

/**
 * Maps recoverable `enhance_handoff` validation failures to a concise, actionable
 * next-step hint so models self-correct in 1 turn instead of guessing blindly.
 */
export function buildHandoffErrorHint(errorMessage: string): string | undefined {
  if (/feedbackForUpstream/i.test(errorMessage)) {
    return "Provide concrete file:line reproduction and fix guidance in feedbackForUpstream, then retry enhance_handoff.";
  }
  if (/Unverified .*evidenceRef|line citation|invalid line range/i.test(errorMessage)) {
    return "Verify the file/line range on disk or cite an observed toolCallId, valid workspace path[:line], artifact sha256, or accessed URL in verifiedFacts[].evidenceRef.";
  }
  if (/requires at least one successful|required verification tool|cannot submit verdict="ready" without executing/i.test(errorMessage)) {
    return "Execute the required verification tool/command directly first and verify it succeeds before calling enhance_handoff(verdict='ready').";
  }
  if (/Missing required deliverable|required deliverable artifact/i.test(errorMessage)) {
    return "Create and verify the missing deliverable file(s), or record the exact gap in verificationScope.unchecked / environmentGaps.";
  }
  if (/Contradictory ready handoff|Incomplete deliverable coverage/i.test(errorMessage)) {
    return "Either backfill the missing items/checks or disclose every open gap explicitly in verificationScope.checks / unchecked / environmentGaps.";
  }
  if (/text-only model \(visionCapable=false\)/i.test(errorMessage)) {
    return [
      'Delegate visual inspection via enhance_handoff(toTarget="vision", delegateNow=true, verdict="ready", artifactPaths=[...])',
      "or disclose the limitation in verificationScope.environmentGaps.",
    ].join(" ");
  }
  if (/Project fast-verify/i.test(errorMessage)) {
    return "Fix the failing project fast-verify check and re-run it until it passes before calling enhance_handoff(verdict='ready').";
  }
  if (/summary must be non-empty/i.test(errorMessage)) {
    return "Provide a concise, factual summary of your work or blocking reason, then retry enhance_handoff.";
  }
  return undefined;
}

export function buildMissingHandoffNudge(
  observedCalls: ReadonlyArray<{ toolName: string; isError?: boolean; executionOutcome?: string }>,
): string {
  const recentErr = observedCalls.slice(-3).find((c) => c.isError || c.executionOutcome === "error");
  if (recentErr) {
    return [
      `You finished without calling enhance_handoff (recent tool "${recentErr.toolName}" returned an error).`,
      'Either resolve and verify it now, or call enhance_handoff with verdict="blocked" / verdict="needs_input" explaining the blocker.',
    ].join(" ");
  }
  return [
    'Submit your final role conclusion now using enhance_handoff (verdict="ready" if complete,',
    '"needs_input" if awaiting a decision, "rejected" with feedbackForUpstream if verification failed, or "blocked" if stuck).',
  ].join(" ");
}

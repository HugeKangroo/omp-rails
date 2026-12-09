import { compileDelegatedAuthority, compileRoleAuthority } from "../core/authority.ts";
import { recordDiagnostic, runAsyncWithDiagnostic, runWithDiagnostic } from "../core/diagnostics.ts";
import { hostToolCallId, modelSettingsReader, toolExecutionEvents } from "./host-adapter.ts";
import { buildReadOnlySandboxedBashTool, collectStageCalls, enforceStageFastVerify, handleStageToolResult, trackStageToolEvent, watchBoundaryChanges } from "./session-evidence.ts";
import { resolveSoloHarnessSpec } from "../core/solo-harness.ts";
import { StageLoopGuard } from "../core/loop-guard.ts";
import { stageUsage } from "./session-usage.ts";
import { canRoleDelegateTo, canRoleUseCompanionTool, isRoleReadOnly, resolveRoleActiveTools, TurnTracker } from "../core/policy.ts";
import { DEFAULT_ENHANCE_SETTINGS, modelSupportsVision, resolveModelSpec, resolveRoleRuntimeConfig } from "../core/settings.ts";
import { getReadOnlyIsolationMode } from "../core/sandbox.ts";
import { persistStageTranscript } from "../core/transcript.ts";
import type { ConsultationRecord, EnhanceSettings, HandoffEnvelope, RoleSpec, SupervisorDecision } from "../core/types.ts";
import { BoundaryViolationError, createAndVerifyHandoff } from "../flow/handoff.ts";
import { executeRoleStep, type RoleSessionRunner, type RoleStepContext, type RoleTurnOutcome } from "../flow/orchestrator.ts";
import { cancelJobAsync } from "../jobs/runner.ts";
import { latestObservationSignals, parseSupervisorDecision, renderSupervisorPrompt, runWithSessionSupervisor, type SessionSupervisorControl, type SupervisorInspector } from "../jobs/supervisor.ts";
import { formatExternalLookupHint, formatRuntimeVisionHint } from "../roles/conditioning.ts";
import {
  type ActiveTurnBindings, buildConsultationRecord, captureConsultationSourceArtifacts, countActiveAsyncJobs,
  createChildSettingsProxy, createConsultationBridge, extractSessionHostError, extractSessionUsage, FlowSessionPool,
  formatActiveConsultationPulse, formatConsultationResultPayload, formatResolvedModelLabel, inspectForegroundTurnEnd, isolateModelRegistry,
  isRetryableHostError, isSupervisorSteerSubscribeEvent, lastAssistantErroredOrAborted, rebindWarmSession, recordWarmConditioningBaseline,
  sanitizeHostError, startStallWatchdog, syncWarmConditioningDelta, turnFailedOrAborted, type WarmSessionHandle,
} from "./session-pool.ts";
import { projectStageContext } from "./task-anchor.ts";
import { assessWarmModelSwitch, buildHandoffErrorHint, buildMissingHandoffNudge, extractModelMeta } from "./flow-payload.ts";
import { resolveAgentInheritanceProfile, withChildSessionReentryGuard } from "./agent-inheritance.ts";
import { buildSpawnSubagentsTool, classifyPolicyAuthorization, cleanupStageTempDir, createStageTempDir, executeDelegatedWorkPackage, extractAllowedExternalReadPaths, inspectChildRuntimeTools, maybeEscalateSessionToBrain, resolveForwardedHostTools, resolveWarmSessionToolNames } from "./session-delegation.ts";
import { asVerifiedFacts, buildStageCompanionTools, buildStageHandoffSchema, parseReworkCategoryParam, parseVerificationScopeParam, schemaKit } from "./tools.ts";

export {
  countActiveAsyncJobs, createChildSettingsProxy, extractSessionHostError, extractSessionUsage,
  inspectForegroundTurnEnd, isolateModelRegistry, sanitizeHostError, turnFailedOrAborted,
};

const MAX_CONSULTATION_DEPTH = 3;
const MAX_ADVISORY_CONSULTATIONS_PER_STAGE = 6;

export function createOmpSupervisorInspector(pi: any, hostCtx: any, settings?: EnhanceSettings): SupervisorInspector {
  return {
    async evaluatePulse(pulse, supervisorRole, signal) {
      if (signal?.aborted) throw new DOMException("Supervisor pulse aborted.", "AbortError");
      const { model, thinkingLevel } = resolveRoleRuntimeConfig(supervisorRole, modelSettingsReader(pi, hostCtx), hostCtx, settings);
      const inMemorySession = pi?.pi?.SessionManager?.inMemory?.(hostCtx?.cwd);
      const supId = `enhance-sup-${pulse.checkNumber}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const supProfile = resolveAgentInheritanceProfile({
        role: supervisorRole, settings, allowedTools: [], isProjectTrusted: false, mode: "supervisor",
      });
      const createSup = () => pi.pi.createAgentSession({
        cwd: hostCtx.cwd, agentId: supId, parentTaskPrefix: supId, taskDepth: 1,
        modelRegistry: isolateModelRegistry(hostCtx.modelRegistry),
        ...(inMemorySession ? { sessionManager: inMemorySession } : {}),
        ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}),
        settings: createChildSettingsProxy(pi.pi.settings),
        hasUI: supProfile.hasUI, autoApprove: supProfile.autoApprove, enableMemory: supProfile.enableMemory,
        bindProcessState: supProfile.bindProcessState, disableExtensionDiscovery: supProfile.disableExtensionDiscovery,
        noContextFiles: supProfile.noContextFiles, enableMCP: supProfile.enableMCP, enableLsp: supProfile.enableLsp,
        restrictToolNames: true, toolNames: [],
        skills: [], rules: [], promptTemplates: [], slashCommands: [],
        customSystemPrompt: renderSupervisorPrompt(supervisorRole, pulse.targetKind),
      });
      const created = supProfile.disableExtensionDiscovery
        ? await createSup()
        : await withChildSessionReentryGuard<any>(createSup, signal);
      const onPulseAbort = () => { void created.session.abort?.(); };
      try {
        if (signal?.aborted) throw new DOMException("Supervisor pulse aborted.", "AbortError");
        signal?.addEventListener("abort", onPulseAbort, { once: true });
        const schema = pulse.targetKind === "job"
          ? '{"action":"continue"|"abort","reason":"...","nextCheckSec":60,"evidence":"..."}'
          : '{"action":"continue"|"steer"|"abort","reason":"...","nextCheckSec":60,"evidence":"...","steerMessage":"..."}';
        await created.session.prompt(["Runtime pulse:", JSON.stringify(pulse), `Reply ONLY with JSON: ${schema}.`].join("\n"));
        if (signal?.aborted) throw new DOMException("Supervisor pulse aborted.", "AbortError");
        const text = created.session.getLastAssistantText?.() ?? "", decision = parseSupervisorDecision(text);
        if (!decision) throw new Error(`Supervisor returned an invalid decision: ${text.slice(0, 500)}`);
        const supUsage = extractSessionUsage(created.session);
        return supUsage ? { ...decision, usage: supUsage } : decision;
      } finally {
        signal?.removeEventListener("abort", onPulseAbort);
        await created.session.dispose();
      }
    },
  };
}
export function createOmpRoleSessionRunner(
  pi: any, hostCtx: any, settings?: EnhanceSettings, roles?: ReadonlyMap<string, RoleSpec>, consultationDepth = 0, isProjectTrusted = false,
): RoleSessionRunner {
  const kit = schemaKit(pi);
  const handoffSchema = buildStageHandoffSchema(kit);
  return {
    async runRoleTurn(stepCtx: RoleStepContext): Promise<RoleTurnOutcome> {
      let cancelledByUser = false, cancelRequested = false, supervisorAborted = false, preemptedForRevision = false;
      let sessionAbortSent = false, thrownHostError: string | null = null;
      const isCancelledNow = (): boolean =>
        cancelledByUser || cancelRequested || Boolean(stepCtx.signal?.aborted) || Boolean(stepCtx.observer?.isCancelled?.());
      if (isCancelledNow()) return { envelope: null, observedCalls: [], assistantText: "", usage: null, cancelledByUser: true };

      const childTracker = new TurnTracker();
      childTracker.beginTurn(stepCtx.cwd, false, {
        beforeSnapshot: stepCtx.beforeSnapshot, beforeConfigSnapshot: stepCtx.beforeConfigSnapshot,
      });
      const baselineSnap = childTracker.getBaselineSnapshot(stepCtx.cwd);
      const baselineConfigSnap = childTracker.getBaselineConfigSnapshot(stepCtx.cwd);
      const available = pi.getAllTools?.() ?? ["read", "write", "edit", "grep", "bash"];
      const { localSwarm } = resolveSoloHarnessSpec(stepCtx.role, settings);
      const canSpawnLocalSwarm = Boolean(
        stepCtx.delegateSubagentBatch && stepCtx.nodeId && localSwarm.enabled
        && consultationDepth < localSwarm.maxNestingDepth && !stepCtx.nodeId.startsWith("wp-")
        && canRoleUseCompanionTool(stepCtx.role, "enhance_spawn_subagents").allowed,
      );
      const compiledAuthority = compileRoleAuthority(stepCtx.role, available, "stage", { allowLocalSwarm: canSpawnLocalSwarm });
      const allowedTools = compiledAuthority.allowedTools;
      const stageId = stepCtx.stageId ?? `${stepCtx.role.id}-${Date.now()}`, pool = stepCtx.sessionPool instanceof FlowSessionPool ? stepCtx.sessionPool : null;
      const nodeKeyId = stepCtx.sessionSlotId ?? stepCtx.nodeId ?? stepCtx.role.id;
      const reader = modelSettingsReader(pi, hostCtx);
      const { model: defaultModel, thinkingLevel } = resolveRoleRuntimeConfig(stepCtx.role, reader, hostCtx, settings);
      const overrideModel = stepCtx.modelOverride ? resolveModelSpec(stepCtx.modelOverride, hostCtx, reader) : undefined;
      const model = overrideModel ?? defaultModel;
      let modelLabel = formatResolvedModelLabel(model, stepCtx.modelOverride ?? stepCtx.role.model ?? "default");
      const inheritance = resolveAgentInheritanceProfile({
        role: stepCtx.role, settings, allowedTools, isProjectTrusted, mode: "stage",
      });
      const allowReadTranscript = allowedTools.includes("enhance_mandate")
        && canRoleUseCompanionTool(stepCtx.role, "enhance_mandate", "read_transcript").allowed;
      let warmHandle = stepCtx.reuseSession && pool && stepCtx.flowId ? pool.checkoutWarm(stepCtx.flowId, nodeKeyId, stepCtx.cwd) : null;
      let warmSwitchCheck = warmHandle && model ? assessWarmModelSwitch(warmHandle.session, warmHandle.modelMeta ?? {}, model) : null;
      if (warmHandle) {
        const existingTools = inspectChildRuntimeTools(warmHandle.session) ?? warmHandle.registeredToolNames ?? null;
        const missingTools = existingTools === null ? allowedTools.length > 0 : allowedTools.some((t) => !existingTools.includes(t));
        const envelopeChanged = (warmHandle.readOnlyBashSandbox !== undefined && warmHandle.readOnlyBashSandbox !== inheritance.readOnlyBashSandbox)
          || (warmHandle.allowReadTranscript !== undefined && warmHandle.allowReadTranscript !== allowReadTranscript);
        const unsafeModel = Boolean(warmSwitchCheck && !warmSwitchCheck.safe);
        if (missingTools || envelopeChanged || unsafeModel) {
          if (warmSwitchCheck && !warmSwitchCheck.safe) recordDiagnostic("session:warm_model_switch", warmSwitchCheck.reason, { cwd: stepCtx.cwd });
          await pool?.disposeNode(stepCtx.flowId!, nodeKeyId);
          warmHandle = null; warmSwitchCheck = null;
        }
      }
      let childSession: any = null, stalledInfo: { idleSec: number } | null = null;
      let watchdogRef: ReturnType<typeof startStallWatchdog> | null = null;
      const stageStartedAt = new Date().toISOString();
      const stageTempDir = createStageTempDir(stepCtx.flowId, stageId), allowedExternalPaths = extractAllowedExternalReadPaths(stepCtx);
      const bindings: ActiveTurnBindings = {
        stepCtx, childTracker, baselineSnap, baselineConfigSnap, stageId, turnStartMessageIndex: 0,
        compactedAnchorActive: warmHandle?.turnRef.current.compactedAnchorActive,
        stageStartedJobIds: new Set<string>(), submittedEnvelope: null, boundaryViolations: [],
        touchActivity: () => watchdogRef?.touch(),
        activeConsultation: null, consultations: [], visionCapable: warmHandle ? warmHandle.visionCapable : null,
        stageTempDir, allowedExternalPaths, loopGuard: new StageLoopGuard({ strict: settings?.rigor === "strict" }),
      };
      watchBoundaryChanges(bindings);
      // Do NOT bind onto warmHandle.turnRef before rebindWarmSession succeeds; otherwise a failed
      // rebind -> disposeWarm -> scrubWarmHandleBindings would wipe this turn's live bindings!
      let turnRef: { current: ActiveTurnBindings } = { current: bindings };
      const triggerSessionAbort = async (isStall = false): Promise<void> => {
        if (!isStall) { cancelledByUser = true; cancelRequested = true; }
        turnRef.current.activeConsultation?.abortController.abort();
        if (!childSession || sessionAbortSent) return;
        sessionAbortSent = true;
        await childSession.abort?.();
      };
      bindings.triggerAbort = triggerSessionAbort;
      const onExternalAbort = () => { void triggerSessionAbort(false); };
      stepCtx.signal?.addEventListener("abort", onExternalAbort, { once: true });
      const watchdog = startStallWatchdog({
        timeoutMs: stepCtx.stallTimeoutMs,
        onStall: (idleSec) => { stalledInfo = { idleSec }; void triggerSessionAbort(true); },
      });
      watchdogRef = watchdog;
      const collectObservedCalls = () => collectStageCalls(turnRef.current, childSession?.messages);

      const childHandoffTool = {
        name: "enhance_handoff", label: "Submit Role Handoff", loadMode: "essential",
        description: 'Submit the final verified role conclusion, or set toTarget + delegateNow=true mid-turn: delegationMode="advisory" (default quick opinion) or delegationMode="work_package" (run target role full workflow & gates inside the active Flow DAG).',
        parameters: handoffSchema,
        async execute(_toolCallId: string, params: any) {
          const cur = turnRef.current; cur.touchActivity();
          try {
            const wantDelegate = params.delegateNow === true && typeof params.toTarget === "string" && params.toTarget.trim() !== "" && params.toTarget.trim() !== "user";
            const consultId = wantDelegate ? params.toTarget.trim() : "";
            let consultRole: RoleSpec | undefined;
            if (wantDelegate) {
              if (consultationDepth >= MAX_CONSULTATION_DEPTH) throw new Error(`Maximum specialist consultation depth (${MAX_CONSULTATION_DEPTH}) reached.`);
              const isWp = params.delegationMode === "work_package";
              if (!isWp && cur.consultations.filter((c) => !c.workPackageId).length >= MAX_ADVISORY_CONSULTATIONS_PER_STAGE) {
                throw new Error(`Maximum advisory consultations (${MAX_ADVISORY_CONSULTATIONS_PER_STAGE}) per stage reached.`);
              }
              const target = roles?.get(consultId);
              const baseRole = roles?.get(cur.stepCtx.role.id.split("__", 1)[0]!);
              const hasTempGrant = Boolean(cur.stepCtx.role.permissions.grantedPaths?.length);
              const delegatorRole = hasTempGrant && baseRole && isRoleReadOnly(baseRole)
                ? baseRole
                : hasTempGrant
                  ? { ...cur.stepCtx.role, permissions: { ...cur.stepCtx.role.permissions, grantedPaths: undefined } }
                  : cur.stepCtx.role;
              const compiled = compileDelegatedAuthority(delegatorRole, target, { allowSameRoleFork: isWp });
              if (!compiled.ok || !target) throw new Error(compiled.ok ? `Unknown delegation target role "${consultId}".` : compiled.reason);
              consultRole = isWp && cur.stepCtx.delegateWorkPackage && cur.stepCtx.nodeId ? target : compiled.effectiveRole;
            }
            const effectiveTarget = consultRole ? consultRole.id : (params.verdict === "rejected" ? (cur.stepCtx.repairTargetRoleId ?? "user") : cur.stepCtx.toTarget);
            const questionsForUser = Array.isArray(params.questionsForUser)
              ? params.questionsForUser.filter((q: unknown): q is string => typeof q === "string" && q.trim().length > 0) : undefined;
            const hasVisionConsultant = Boolean(roles?.has("vision") && cur.stepCtx.role.id !== "vision" && canRoleDelegateTo(cur.stepCtx.role, roles.get("vision")).allowed);
            await enforceStageFastVerify({ cur, verdict: params.verdict, isConsultation: Boolean(consultRole), isProjectTrusted, observedCalls: collectObservedCalls() });
            const envelope = createAndVerifyHandoff({
              store: cur.stepCtx.store, role: cur.stepCtx.role, cwd: cur.stepCtx.cwd, mandate: cur.stepCtx.mandate,
              flowId: cur.stepCtx.flowId, stageId: cur.stageId, parentHandoffId: cur.stepCtx.upstreamHandoff?.id ?? null,
              toTarget: effectiveTarget, verdict: params.verdict, summary: params.summary,
              artifactPaths: params.artifactPaths, baselineSnapshot: cur.baselineSnap,
              resolutionConflicts: cur.stepCtx.resolutionConflicts, deletedFiles: params.deletedFiles,
              baselineConfigSnapshot: cur.baselineConfigSnap, enforceConfigIntegrity: true,
              observedCalls: collectObservedCalls(), verifiedFacts: asVerifiedFacts(params.verifiedFacts),
              openRisks: params.openRisks, questionsForUser,
              ...(params.escalationTarget === "coordinator" || params.escalationTarget === "user"
                ? { escalationTarget: params.escalationTarget }
                : {}),
              winnerNodeId: typeof params.winnerNodeId === "string" ? params.winnerNodeId : undefined,
              feedbackForUpstream: params.feedbackForUpstream,
              verificationScope: parseVerificationScopeParam(params.verificationScope),
              reworkCategory: parseReworkCategoryParam(params.reworkCategory),
              observedUsage: consultRole ? null : extractSessionUsage(childSession, cur.turnStartMessageIndex), isConsultation: Boolean(consultRole),
              visionCapable: cur.visionCapable, hasVisionConsultant, consultations: cur.consultations,
              nodeId: cur.stepCtx.nodeId, nodeAcceptance: cur.stepCtx.nodeAcceptance,
              isFinalContractStage: cur.stepCtx.isFinalContractStage, concurrentPeerWritableGlobs: cur.stepCtx.concurrentPeerWritableGlobs,
              ...(cur.stepCtx.priorTurnChangedPaths?.length ? { priorTurnChangedPaths: cur.stepCtx.priorTurnChangedPaths } : {}),
              ...(cur.stepCtx.priorTurnDeletedPaths?.length ? { priorTurnDeletedPaths: cur.stepCtx.priorTurnDeletedPaths } : {}),
            });
            if (consultRole) {
              if (params.delegationMode === "work_package") {
                const wpAcc = Array.isArray(params.workPackageAcceptance) ? params.workPackageAcceptance.filter((x: unknown): x is string => typeof x === "string" && x.trim().length > 0) : undefined;
                const { payload, isError } = await executeDelegatedWorkPackage({
                  cur, targetRole: consultRole, envelope, acceptance: wpAcc, requestKey: typeof params.requestKey === "string" ? params.requestKey : undefined, replacesPackageId: typeof params.replacesPackageId === "string" ? params.replacesPackageId : undefined,
                  fallbackRunner: createOmpRoleSessionRunner(pi, hostCtx, settings, roles, consultationDepth + 1, isProjectTrusted),
                });
                return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) };
              }
              const sourceArtifacts = captureConsultationSourceArtifacts(cur.stepCtx.cwd, envelope.artifacts);
              const bridge = createConsultationBridge(cur, consultRole.id, cur.stepCtx.signal);
              try {
                const delegated = await executeRoleStep({
                  cwd: cur.stepCtx.cwd, projectCwd: cur.stepCtx.projectCwd, store: cur.stepCtx.store, role: consultRole, mandate: cur.stepCtx.mandate,
                  upstreamHandoff: envelope, userSteers: cur.stepCtx.userSteers, toTarget: cur.stepCtx.role.id,
                  flowId: cur.stepCtx.flowId, observer: bridge.observer, supervisor: cur.stepCtx.supervisor, signal: bridge.signal,
                  onStageUsage: cur.stepCtx.onStageUsage, isConsultation: true, availableRoles: roles ? [...roles.values()] : undefined, enabledPacks: settings?.enabledPacks,
                  runner: createOmpRoleSessionRunner(pi, hostCtx, settings, roles, consultationDepth + 1, isProjectTrusted),
                });
                const rec = buildConsultationRecord({
                  cwd: cur.stepCtx.cwd, targetRole: consultRole.id, delegated,
                  inspectedPaths: bridge.getInspectedPaths(), inspectedFiles: bridge.getInspectedFiles(), sourceArtifacts,
                });
                cur.consultations.push(rec);
                if (cur.stepCtx.flowId && !cur.stepCtx.store.isClosed()) {
                  runWithDiagnostic("session:board", "Consultation board append failed", () => cur.stepCtx.store.appendFlowBoardEvent(cur.stepCtx.flowId!, { nodeId: cur.stepCtx.nodeId ?? null, kind: "finding", speaker: consultRole.id, target: cur.stepCtx.role.id, text: `Consultation @${consultRole.id} -> ${rec.verdict}${rec.inspectedPaths.length ? ` (${rec.inspectedPaths.slice(0, 6).join(", ")})` : ""}` }), cur.stepCtx.cwd);
                }
                return { content: [{ type: "text", text: JSON.stringify(formatConsultationResultPayload({ envelope, delegated, consultation: rec, targetRole: consultRole }), null, 2) }], ...(!delegated.ok ? { isError: true } : {}) };
              } finally { bridge.finish(); }
            }
            cur.consecutiveHandoffErrors = 0; cur.submittedEnvelope = envelope;
            cur.stepCtx.observer?.bindControls?.(null, cur.stageId);
            return { content: [{ type: "text", text: JSON.stringify(envelope, null, 2) }] };
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (error instanceof BoundaryViolationError) {
              cur.boundaryViolations.push(...error.violations);
              cur.fatalViolationAbort = true;
              const fb = params.verdict === "rejected" ? String(params.feedbackForUpstream ?? params.summary ?? "").trim() : "";
              if (fb && cur.stepCtx.flowId && !cur.stepCtx.store.isClosed()) {
                runWithDiagnostic("session:board", "Violation feedback board append failed", () => cur.stepCtx.store.appendFlowBoardEvent(cur.stepCtx.flowId!, { nodeId: cur.stepCtx.nodeId ?? null, kind: "finding", speaker: cur.stepCtx.role.id, target: cur.stepCtx.repairTargetRoleId ?? "all", text: fb }), cur.stepCtx.cwd);
              }
              void cur.triggerAbort?.(true);
              return { content: [{ type: "text", text: JSON.stringify({ error: msg, fatalViolation: true }, null, 2) }], isError: true };
            }
            cur.consecutiveHandoffErrors = (cur.consecutiveHandoffErrors ?? 0) + 1;
            if (cur.consecutiveHandoffErrors >= 3 && !cur.policyBlocked) {
              cur.policyBlocked = { category: "capability", toolName: "enhance_handoff", reason: msg, denials: cur.consecutiveHandoffErrors };
              void cur.triggerAbort?.(true);
              return { content: [{ type: "text", text: JSON.stringify({ error: msg, circuitBreakerTripped: true }, null, 2) }], isError: true };
            }
            const esc = await maybeEscalateSessionToBrain({ cur, childSession, settings, pi, hostCtx, currentModelLabel: cur.modelLabel ?? modelLabel, activeHandle, error });
            if (esc.escalated) { modelLabel = esc.modelLabel; }
            const nextAction = buildHandoffErrorHint(msg);
            return { content: [{ type: "text", text: JSON.stringify({ error: msg, ...(nextAction ? { nextAction } : {}), ...(esc.escalated ? { orchestratorEscalatedTo: esc.modelLabel } : {}) }, null, 2) }], isError: true };
          }
        },
      };

      const childGuardExt = (childPi: any): void => {
        childPi.on("session_compact", () => { turnRef.current.compactedAnchorActive = true; });
        childPi.on("context", (ev: { messages?: Parameters<typeof projectStageContext>[1] }) => projectStageContext(turnRef.current, ev.messages));
        childPi.on("tool_call", (ev: any) => {
          const cur = turnRef.current; cur.touchActivity();
          const toolName = ev.toolName ?? ev.name ?? "";
          const toolMeta = pi.getAllTools?.().find((t: any) => t?.name === toolName);
          const decision = cur.childTracker.checkToolCallAllowed(cur.stepCtx.cwd, cur.stepCtx.role, { toolName, input: ev.input ?? ev.args, ...(toolMeta ? { toolMeta } : {}) }, roles, "stage", { stageTempDir: cur.stageTempDir, allowedExternalPaths: cur.allowedExternalPaths });
          if (decision.block) {
            cur.consecutivePolicyDenials = (cur.consecutivePolicyDenials ?? 0) + 1;
            const reason = decision.reason ?? `Tool "${toolName}" denied by role policy.`;
            recordDiagnostic("policy.tool_denied", `${cur.stepCtx.role.id} denied ${toolName}: ${reason}`, { cwd: cur.stepCtx.cwd });
            const authReq = !cur.authorizationRequest ? classifyPolicyAuthorization({ cur, toolName, toolInput: ev.input ?? ev.args, reason }) : null;
            if (authReq) {
              cur.authorizationRequest = authReq;
              void cur.triggerAbort?.(true);
            } else if (cur.consecutivePolicyDenials >= 3 && !cur.policyBlocked && !cur.authorizationRequest) {
              cur.policyBlocked = { category: "permission", toolName, reason, denials: cur.consecutivePolicyDenials };
              void cur.triggerAbort?.(true);
            }
            return decision;
          }
          cur.consecutivePolicyDenials = 0;
          return undefined;
        });
        childPi.on("tool_result", (ev: any) => handleStageToolResult(turnRef.current, ev, (reason, hardStop) => {
          const cur = turnRef.current;
          void maybeEscalateSessionToBrain({
            cur, childSession, settings, pi, hostCtx, currentModelLabel: cur.modelLabel ?? modelLabel, activeHandle, forceReason: reason,
          }).then((esc) => {
            if (esc.escalated) { modelLabel = esc.modelLabel; return; }
            if (hardStop && !cur.policyBlocked && !cur.submittedEnvelope) {
              cur.policyBlocked = { category: "capability", toolName: String(ev?.toolName ?? "loop_guard"), reason: `Loop guard stopped persistent thrashing: ${reason}`, denials: 3 };
              void cur.triggerAbort?.(true);
            }
          });
        }));
        for (const type of toolExecutionEvents) {
          childPi.on(type, (ev: unknown) => { trackStageToolEvent(turnRef.current, type, ev); });
        }
      };

      let activeHandle: WarmSessionHandle | null = warmHandle;
      bindings.modelLabel = modelLabel;
      bindings.modelMeta = warmHandle ? warmHandle.modelMeta : extractModelMeta(model);
      bindings.visionCapable = warmHandle ? warmHandle.visionCapable : modelSupportsVision(model);

      if (warmHandle) {
        const shouldHotSwitch = Boolean(model && warmSwitchCheck?.safe && (!warmSwitchCheck.unchanged || warmHandle.escalatedToBrain || Boolean(overrideModel)));
        const rebound = await rebindWarmSession({
          warmHandle, allowedTools, model, fallbackLabel: stepCtx.modelOverride ?? stepCtx.role.model ?? "default",
          shouldHotSwitch, isBrainEscalation: Boolean(overrideModel), cwd: stepCtx.cwd,
          disposeWarm: async () => { await pool?.disposeNode(stepCtx.flowId!, nodeKeyId); await runAsyncWithDiagnostic("session:dispose", "Warm dispose", () => Promise.resolve(warmHandle?.session?.dispose?.()), stepCtx.cwd); },
        });
        if (rebound.ok) {
          warmHandle.turnRef.current = bindings;
          turnRef = warmHandle.turnRef;
          childSession = warmHandle.session; modelLabel = rebound.modelLabel;
          bindings.modelLabel = modelLabel; bindings.modelMeta = warmHandle.modelMeta; bindings.visionCapable = rebound.visionCapable;
          stepCtx.observer?.onStageModelResolved?.(stageId, modelLabel);
        } else {
          warmHandle = null; activeHandle = null; bindings.visionCapable = modelSupportsVision(model);
        }
      }
      if (!warmHandle) {
        const isConsultStage = consultationDepth > 0 || stepCtx.isConsultation === true;
        const extraStageTools = buildStageCompanionTools(pi, stepCtx, settings ?? DEFAULT_ENHANCE_SETTINGS, (jobId) => turnRef.current.stageStartedJobIds.add(jobId), {
          getStepCtx: () => turnRef.current.stepCtx, isConsultationStage: isConsultStage,
          onSelfMandateUpdated: (m) => { turnRef.current.stepCtx.mandate = m; turnRef.current.stepCtx.observer?.onStageMandateSynced?.(turnRef.current.stageId, m); },
          getLocalChecklist: () => turnRef.current.localChecklist ?? null,
          onLocalChecklistUpdated: (cl) => { turnRef.current.localChecklist = cl; },
        });
        const baseCond = isConsultStage ? stepCtx.conditioningPrompt.replace(/^Acceptance-Draft rule:[^\n]*\n?/m, "") : stepCtx.conditioningPrompt;
        const extHint = formatExternalLookupHint(stepCtx.role, allowedTools);
        const withExt = /^ExternalLookup:[^\n]*$/m.test(baseCond) ? baseCond.replace(/^ExternalLookup:[^\n]*$/m, extHint) : baseCond.replace("\nStance:\n", `\n${extHint}\nStance:\n`);
        const vHint = !withExt.includes("\nRuntimeVision: ") ? formatRuntimeVisionHint(bindings.visionCapable, stepCtx.role.id) : null;
        const readOnlyBashTool = inheritance.readOnlyBashSandbox
          ? [buildReadOnlySandboxedBashTool(kit, () => turnRef.current, stageTempDir)]
          : [];
        const localSwarmTools = canSpawnLocalSwarm
          ? [buildSpawnSubagentsTool({ pi, roles, consultationDepth, getCur: () => turnRef.current })]
          : [];
        const providedNames = new Set<string>([
          childHandoffTool.name,
          ...localSwarmTools.map((t) => t.name),
          ...readOnlyBashTool.map((t) => t.name),
          ...extraStageTools.map((t: any) => String(t?.name ?? "")),
        ]);
        const sessionToolNames = resolveWarmSessionToolNames({
          role: stepCtx.role, roles, available, allowedTools, keepSessionWarm: stepCtx.keepSessionWarm,
          readOnlyBashSandbox: inheritance.readOnlyBashSandbox, allowLocalSwarm: canSpawnLocalSwarm,
        });
        const forwardedHost = await resolveForwardedHostTools({ pi, hostCtx, execCwd: stepCtx.cwd, allowedTools: sessionToolNames, providedNames });
        const unavailHint = forwardedHost.unavailableExpected.length > 0 ? `RuntimeUnavailableTools: ${forwardedHost.unavailableExpected.join(", ")} (not bound in this child session; use an available alternative or report capability gap)` : null;
        const basePrompt = vHint ? withExt.replace("\nStance:\n", `\n${vHint}\nStance:\n`) : withExt;
        const tempHint = `StageTempDir: ${stageTempDir} (write temporary scratch files/probes ONLY here; never wildcard-delete shared /tmp; host cleans this directory automatically on stage exit)`;
        const sysPrompt = (unavailHint ? basePrompt.replace("\nStance:\n", `\n${unavailHint}\nStance:\n`) : basePrompt).replace("\nStance:\n", `\n${tempHint}\nStance:\n`);
        stepCtx.observer?.onStageModelResolved?.(stageId, modelLabel);
        const inMemorySession = pi?.pi?.SessionManager?.inMemory?.(stepCtx.cwd);
        const stageAgentId = `enhance-stage-${stageId.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
        const createStage = () => pi.pi.createAgentSession({
          cwd: stepCtx.cwd, agentId: stageAgentId, parentTaskPrefix: stageAgentId, taskDepth: 1,
          modelRegistry: isolateModelRegistry(hostCtx.modelRegistry), ...(inMemorySession ? { sessionManager: inMemorySession } : {}),
          ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}),
          settings: createChildSettingsProxy(pi.pi.settings),
          hasUI: inheritance.hasUI, autoApprove: inheritance.autoApprove, enableMemory: inheritance.enableMemory,
          bindProcessState: inheritance.bindProcessState, disableExtensionDiscovery: inheritance.disableExtensionDiscovery,
          noContextFiles: inheritance.noContextFiles, enableMCP: inheritance.enableMCP, enableLsp: inheritance.enableLsp,
          preloadedCustomToolPaths: [], promptTemplates: [], slashCommands: [],
          customSystemPrompt: sysPrompt, customTools: [childHandoffTool, ...extraStageTools, ...localSwarmTools, ...readOnlyBashTool, ...forwardedHost.tools],
          preloadedPreparedExtensions: [{ path: "<enhance-guard>", resolvedPath: "<enhance-guard>", factory: childGuardExt, error: null }],
          restrictToolNames: true, toolNames: sessionToolNames, allowRestrictedCustomTools: true,
        });
        const created = await (
          inheritance.disableExtensionDiscovery
            ? createStage()
            : withChildSessionReentryGuard<any>(createStage, stepCtx.signal)
        ).catch((err: unknown) => {
          watchdog.stop(); stepCtx.signal?.removeEventListener("abort", onExternalAbort);
          cleanupStageTempDir(stageTempDir); throw err;
        });
        childSession = created.session;
        const earlyStall = stalledInfo ?? watchdog.wasStalled();
        if (isCancelledNow() || earlyStall) {
          watchdog.stop(); stepCtx.signal?.removeEventListener("abort", onExternalAbort);
          await runAsyncWithDiagnostic("session:dispose", "Child dispose", () => Promise.resolve(childSession?.dispose?.()), stepCtx.cwd);
          childSession = null; cleanupStageTempDir(stageTempDir);
          return isCancelledNow()
            ? { envelope: null, observedCalls: [], assistantText: "", usage: null, cancelledByUser: true }
            : { envelope: null, observedCalls: [], assistantText: "", usage: null, modelLabel, stalled: { idleSec: earlyStall!.idleSec, currentModel: modelLabel } };
        }
        const runtimeTools = inspectChildRuntimeTools(childSession);
        if (sessionToolNames.length > allowedTools.length && typeof childSession?.setActiveTools === "function") {
          await childSession.setActiveTools(allowedTools);
        }
        if (runtimeTools && !isConsultStage && (stepCtx.role.exit.requiredTools?.length ?? 0) > 0) {
          const missingReq = stepCtx.role.exit.requiredTools!.filter((t) => !runtimeTools.includes(t) && !(t === "bash" && runtimeTools.includes("enhance_job")));
          if (missingReq.length > 0) {
            watchdog.stop(); stepCtx.signal?.removeEventListener("abort", onExternalAbort);
            await runAsyncWithDiagnostic("session:dispose", "Child dispose", () => Promise.resolve(childSession?.dispose?.()), stepCtx.cwd);
            cleanupStageTempDir(stageTempDir);
            throw new Error(`Role "${stepCtx.role.id}" required tool(s) unavailable in child session runtime: [${missingReq.join(", ")}].`);
          }
        }
        if (pool && stepCtx.flowId) {
          activeHandle = {
            key: `${stepCtx.flowId}::${nodeKeyId}`, flowId: stepCtx.flowId, nodeId: nodeKeyId, roleId: stepCtx.role.id, cwd: stepCtx.cwd,
            session: childSession, modelLabel, modelMeta: extractModelMeta(model), visionCapable: bindings.visionCapable, turnRef, disposed: false,
            readOnlyBashSandbox: inheritance.readOnlyBashSandbox, allowReadTranscript, registeredToolNames: runtimeTools ?? [...sessionToolNames],
          };
          recordWarmConditioningBaseline(activeHandle, stepCtx);
        }
      }
      bindings.turnStartMessageIndex = warmHandle && Array.isArray(childSession?.messages) ? childSession.messages.length : 0;

      let suppressSteerUntilMs = 0, sessionStreamEvents = 0;
      const unsubActivity = typeof childSession?.subscribe === "function" ? childSession.subscribe((ev?: any) => {
        // Public SDKs can also stream tool events directly. Without an ID,
        // leave correlation to the extension rather than recording twice.
        if (toolExecutionEvents.includes(ev?.type) && hostToolCallId(ev)
          && !trackStageToolEvent(turnRef.current, ev.type, ev)) return;
        if (Date.now() < suppressSteerUntilMs || isSupervisorSteerSubscribeEvent(ev)) return;
        sessionStreamEvents += 1; watchdog.touch();
        turnRef.current.stepCtx.observer?.onSessionActivity?.(turnRef.current.stageId, typeof ev?.type === "string" ? ev.type : "streaming");
      }) : null;
      let shouldKeepWarm = false;
      try {
        if (isCancelledNow()) { cancelledByUser = true; return { envelope: null, observedCalls: [], assistantText: "", usage: null, cancelledByUser: true }; }
        const preRunStall = stalledInfo ?? watchdog.wasStalled();
        if (preRunStall) return { envelope: null, observedCalls: [], assistantText: "", usage: null, modelLabel, stalled: { idleSec: preRunStall.idleSec, currentModel: modelLabel } };
        stepCtx.observer?.bindControls?.({
          steer: async (msg: string) => { watchdog.touch(); await childSession.steer?.(msg.startsWith("[Coordinator ") || msg.startsWith("[User ") ? msg : `[User interjection in Flow room]: ${msg}`); },
          abort: async () => { await triggerSessionAbort(false); },
          preemptForRevision: async () => {
            if (!turnRef.current.submittedEnvelope) {
              preemptedForRevision = true; sessionAbortSent = true;
              turnRef.current.activeConsultation?.abortController.abort(); await childSession?.abort?.();
            }
          },
        }, stageId);
        await stepCtx.observer?.drainPendingSteers?.({ roleId: stepCtx.role.id, ...(stepCtx.nodeId ? { nodeId: stepCtx.nodeId } : {}), stageId, phase: "mid_stage" });
        const finish = (abortedBySupervisor: SupervisorDecision | null = null, supervisorDecisions: readonly SupervisorDecision[] = []): RoleTurnOutcome => {
          const cur = turnRef.current, baseUsage = extractSessionUsage(childSession, cur.turnStartMessageIndex);
          const usage = stageUsage(baseUsage, supervisorDecisions);
          const observedCalls = collectObservedCalls();
          const assistantText = childSession?.getLastAssistantText?.() ?? "";
          const cancelled = isCancelledNow(), preempted = preemptedForRevision && !cancelled && !cur.submittedEnvelope, stalled = stalledInfo ?? watchdog.wasStalled();
          const fatalViolation = Boolean(cur.fatalViolationAbort);
          const authorizationRequest = !cur.submittedEnvelope && !cancelled && !preempted && !fatalViolation ? (cur.authorizationRequest ?? null) : null;
          const policyBlocked = !cur.submittedEnvelope && !cancelled && !preempted && !fatalViolation && !authorizationRequest ? (cur.policyBlocked ?? null) : null;
          const hostError = !cur.submittedEnvelope && !cancelled && !preempted && !abortedBySupervisor
            && !stalled && !fatalViolation && !authorizationRequest && !policyBlocked
            ? (thrownHostError ?? extractSessionHostError(childSession, cur.turnStartMessageIndex))
            : null;
          shouldKeepWarm = Boolean(stepCtx.keepSessionWarm && pool && activeHandle && !cancelled && !preempted && !abortedBySupervisor && !fatalViolation && !policyBlocked && (cur.submittedEnvelope?.verdict === "ready" || cur.submittedEnvelope?.verdict === "needs_input" || Boolean(authorizationRequest) || Boolean(stalled) || isRetryableHostError(hostError)));
          const effectiveModelLabel = cur.modelLabel ?? modelLabel;
          const turnMessages: unknown[] = (Array.isArray(childSession?.messages) ? childSession.messages : []).slice(cur.turnStartMessageIndex);
          const verdictLabel = cur.submittedEnvelope?.verdict
            ?? (cancelled ? "cancelled" : preempted ? "revision_preempted" : fatalViolation ? "violation" : authorizationRequest ? "needs_authorization" : policyBlocked ? "blocked" : abortedBySupervisor ? "aborted_by_supervisor" : stalled ? "stalled" : hostError ? "host_error" : "missing_handoff");
          const transcriptPath = stepCtx.flowId
            ? persistStageTranscript({
                projectCwd: stepCtx.projectCwd ?? stepCtx.cwd, flowId: stepCtx.flowId, stageId, nodeId: stepCtx.nodeId,
                roleId: stepCtx.role.id, modelLabel: effectiveModelLabel, execCwd: stepCtx.cwd,
                ...(isRoleReadOnly(stepCtx.role) ? { readOnlyIsolationMode: getReadOnlyIsolationMode() } : {}),
                startedAt: stageStartedAt, endedAt: new Date().toISOString(), verdict: verdictLabel,
                usage, assistantText, messages: turnMessages, observedCalls,
                error: hostError ?? authorizationRequest?.reason ?? policyBlocked?.reason ?? abortedBySupervisor?.reason ?? null,
              })
            : null;
          if (cur.submittedEnvelope) {
            let updated = false;
            const prevU = cur.submittedEnvelope.observedUsage;
            if (usage && (!prevU || prevU.inputTokens !== usage.inputTokens || prevU.outputTokens !== usage.outputTokens || prevU.costUsd !== usage.costUsd)) {
              cur.submittedEnvelope = { ...cur.submittedEnvelope, observedUsage: usage };
              updated = true;
            }
            if (transcriptPath && !cur.submittedEnvelope.transcriptPath) {
              cur.submittedEnvelope = { ...cur.submittedEnvelope, transcriptPath };
              updated = true;
            }
            if (updated && !stepCtx.store.isClosed() && stepCtx.store.getHandoff(cur.submittedEnvelope.id)) {
              stepCtx.store.saveHandoff(cur.submittedEnvelope);
            }
          }
          const hasEffectiveTool = observedCalls.some((c) => c.executionOutcome !== "not_executed" && !c.isError);
          const noProgressTurn = !cur.submittedEnvelope && !hasEffectiveTool;
          return {
            envelope: cur.submittedEnvelope, observedCalls, assistantText, usage, modelLabel: effectiveModelLabel,
            ...(noProgressTurn ? { noProgressTurn: true } : {}),
            ...(transcriptPath ? { transcriptPath } : {}),
            ...(shouldKeepWarm ? { sessionWarm: true } : {}), ...(stalled && !cur.submittedEnvelope ? { stalled: { idleSec: stalled.idleSec, currentModel: effectiveModelLabel } } : {}),
            ...(authorizationRequest ? { authorizationRequest } : {}),
            ...(policyBlocked ? { policyBlocked } : {}),
            ...(abortedBySupervisor && !cur.submittedEnvelope ? { abortedBySupervisor } : {}), ...(preempted ? { preemptedForRevision: true } : {}),
            ...(cancelled ? { cancelledByUser: true } : {}), ...(cur.boundaryViolations.length > 0 ? { boundaryViolations: cur.boundaryViolations } : {}),
            ...(hostError ? { hostError, retryableHostError: isRetryableHostError(hostError) } : {}), ...(cur.localChecklist ? { localChecklist: cur.localChecklist } : {}),
          };
        };
        let decisions: readonly SupervisorDecision[] = [];
        const runTurn = async (control: SessionSupervisorControl): Promise<void> => {
          decisions = control.decisions;
          try {
            if (isCancelledNow() || stalledInfo || watchdog.wasStalled() || control.aborted) return;
            const warmDelta = warmHandle ? syncWarmConditioningDelta(warmHandle, stepCtx) : null;
            const promptText = warmHandle
              ? [`StageTempDir: ${stageTempDir}`, warmDelta ?? "", stepCtx.taskPrompt].filter(Boolean).join("\n\n")
              : stepCtx.taskPrompt;
            await childSession.prompt(promptText);
            if (!turnRef.current.submittedEnvelope) {
              await stepCtx.observer?.drainPendingSteers?.({
                roleId: stepCtx.role.id, ...(stepCtx.nodeId ? { nodeId: stepCtx.nodeId } : {}), stageId, phase: "mid_stage",
              });
            }
            if (!control.aborted && !isCancelledNow() && !preemptedForRevision && !stalledInfo && !watchdog.wasStalled() && !turnRef.current.fatalViolationAbort && !turnRef.current.authorizationRequest && !turnRef.current.policyBlocked && !turnRef.current.submittedEnvelope && !lastAssistantErroredOrAborted(childSession)) {
              await childSession.prompt(buildMissingHandoffNudge(collectObservedCalls()));
            }
          } catch (err) {
            if (!isCancelledNow() && !preemptedForRevision && !supervisorAborted && !control.aborted && !stalledInfo && !turnRef.current.fatalViolationAbort && !turnRef.current.authorizationRequest && !turnRef.current.policyBlocked) thrownHostError = sanitizeHostError(err instanceof Error ? err.message : String(err));
          }
        };
        const supervisor = stepCtx.supervisor;
        if (!supervisor) {
          await runTurn({ aborted: false, decisions: [] });
          return finish();
        }
        const supervised = await runWithSessionSupervisor({
          supervisorRole: supervisor.role, inspector: supervisor.inspector as SupervisorInspector, goal: stepCtx.mandate.goal,
          initialDelayMs: supervisor.initialDelayMs, minIntervalMs: supervisor.minIntervalMs, maxIntervalMs: supervisor.maxIntervalMs, signal: stepCtx.signal,
          getPulse: () => {
            void stepCtx.observer?.drainPendingSteers?.({ roleId: stepCtx.role.id, ...(stepCtx.nodeId ? { nodeId: stepCtx.nodeId } : {}), stageId, phase: "mid_stage" });
            const calls = collectObservedCalls();
            const retryHandoff = calls.filter(c => c.toolName === "enhance_handoff" && c.executionOutcome === "error").length < 3;
            const tracker = turnRef.current.childTracker, failure = tracker.getLastCompletedError();
            return {
              calls: calls.length, streamEvents: sessionStreamEvents, toolRevision: tracker.getToolRevision(), activeTool: tracker.getActiveTool(),
              // Preserve the existing two handoff validation retries before escalating.
              lastCompletedError: failure?.name === "enhance_handoff" && retryHandoff ? undefined : failure,
              observationSignals: latestObservationSignals(calls),
              activeConsultation: formatActiveConsultationPulse(turnRef.current.activeConsultation),
              summary: calls.slice(-3).map(c => {
                if (c.executionOutcome === "not_executed") return c.toolName + ":not_executed";
                if (c.executionOutcome !== "error") return c.toolName;
                return c.toolName + (c.toolName === "enhance_handoff" && retryHandoff ? ":validation_retry" : ":error");
              }).join(", "),
              roleId: stepCtx.role.id, readOnly: isRoleReadOnly(stepCtx.role), allowedTools, activeAsyncJobs: countActiveAsyncJobs(childSession, hostCtx),
            };
          },
          onSteer: async (message) => { stepCtx.observer?.onSupervisorNote?.(stageId, `↺ steer: ${message}`); suppressSteerUntilMs = Date.now() + 30; await childSession.steer?.(message.startsWith("[Supervisor]:") ? message : `[Supervisor]: ${message}`); },
          onAbort: async () => { supervisorAborted = true; sessionAbortSent = true; turnRef.current.activeConsultation?.abortController.abort(); stepCtx.observer?.onSupervisorNote?.(stageId, "✕ aborted by supervisor"); await childSession.abort?.(); },
          run: runTurn,
        }).catch((error: unknown) => {
          // External cancellation rejects supervision even when prior requests
          // incurred usage. Snapshot the completed observations before disposal.
          if (!stepCtx.signal?.aborted) throw error;
          return { aborted: null, decisions };
        });
        return finish(supervised.aborted, supervised.decisions);
      } finally {
        watchdog.stop(); if (typeof unsubActivity === "function") runWithDiagnostic("session:unsub", "Unsubscribe failed", unsubActivity, stepCtx.cwd);
        stepCtx.signal?.removeEventListener("abort", onExternalAbort); stepCtx.observer?.bindControls?.(null, stageId);
        if ((supervisorAborted && !turnRef.current.submittedEnvelope) || isCancelledNow()) {
          await Promise.allSettled([...turnRef.current.stageStartedJobIds].map(id => cancelJobAsync(stepCtx.store, id)));
        }
        if (shouldKeepWarm && pool && activeHandle) pool.putWarm(activeHandle); else { if (pool && stepCtx.flowId) pool.releaseWarm(stepCtx.flowId, nodeKeyId); if (activeHandle) activeHandle.disposed = true; await childSession?.dispose?.(); }
        cleanupStageTempDir(stageTempDir);
      }
    },
  };
}

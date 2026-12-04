import { canRoleDelegateTo, canRoleUseCompanionTool, isRoleReadOnly, resolveRoleActiveTools, summarizeToolCall, TurnTracker } from "../core/policy.ts";
import { DEFAULT_ENHANCE_SETTINGS, modelSupportsVision, resolveModelSpec, resolveRoleRuntimeConfig } from "../core/settings.ts";
import { execReadOnlySandboxedBash, getReadOnlyIsolationMode } from "../core/sandbox.ts";
import { persistStageTranscript } from "../core/transcript.ts";
import type { ConsultationRecord, EnhanceSettings, HandoffEnvelope, ObservedToolCall, RoleSpec, SupervisorDecision, UsageSummary } from "../core/types.ts";
import { BoundaryViolationError, createAndVerifyHandoff } from "../flow/handoff.ts";
import { executeRoleStep, type RoleSessionRunner, type RoleStepContext, type RoleTurnOutcome } from "../flow/orchestrator.ts";
import { cancelJobsByIds } from "../jobs/runner.ts";
import { parseSupervisorDecision, renderSupervisorPrompt, runWithSessionSupervisor, type SessionSupervisorControl, type SupervisorInspector } from "../jobs/supervisor.ts";
import { formatExternalLookupHint, formatRuntimeVisionHint } from "../roles/conditioning.ts";
import {
  type ActiveTurnBindings, buildConsultationRecord, captureConsultationSourceArtifacts, countActiveAsyncJobs,
  createChildSettingsProxy, createConsultationBridge, extractSessionHostError, extractSessionUsage, FlowSessionPool,
  formatActiveConsultationPulse, formatConsultationResultPayload, formatResolvedModelLabel, inspectForegroundTurnEnd, isolateModelRegistry,
  isRetryableHostError, isSupervisorSteerSubscribeEvent, lastAssistantErroredOrAborted, recordWarmConditioningBaseline,
  sanitizeHostError, startStallWatchdog, syncWarmConditioningDelta, turnFailedOrAborted, type WarmSessionHandle,
} from "./session-pool.ts";
import { resolveAgentInheritanceProfile, withChildSessionReentryGuard } from "./agent-inheritance.ts";
import { buildSpawnSubagentsTool, cleanupStageTempDir, createStageTempDir, executeDelegatedWorkPackage, extractAllowedExternalReadPaths, inspectChildRuntimeTools, maybeEscalateSessionToBrain, resolveForwardedHostTools } from "./session-delegation.ts";
import { asVerifiedFacts, buildStageCompanionTools, buildVerificationScopeSchema, parseReworkCategoryParam, parseVerificationScopeParam, schemaKit } from "./tools.ts";

export {
  countActiveAsyncJobs, createChildSettingsProxy, extractSessionHostError, extractSessionUsage,
  inspectForegroundTurnEnd, isolateModelRegistry, sanitizeHostError, turnFailedOrAborted,
};

const MAX_CONSULTATION_DEPTH = 3;

export function createOmpSupervisorInspector(pi: any, hostCtx: any, settings?: EnhanceSettings): SupervisorInspector {
  return {
    async evaluatePulse(pulse, supervisorRole, signal) {
      if (signal?.aborted) throw new DOMException("Supervisor pulse aborted.", "AbortError");
      const { model, thinkingLevel } = resolveRoleRuntimeConfig(supervisorRole, pi, hostCtx, settings);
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
  const handoffSchema = kit.obj({
    verdict: kit.en(["ready", "needs_input", "rejected", "blocked"]), summary: kit.str(), toTarget: kit.str(), delegateNow: kit.bool(),
    delegationMode: kit.en(["advisory", "work_package"]), workPackageAcceptance: kit.arr(kit.str()), requestKey: kit.str(), replacesPackageId: kit.str(),
    artifactPaths: kit.arr(kit.str()), verifiedFacts: kit.arr(kit.obj({ claim: kit.str(), evidenceRef: kit.str(), basis: kit.en(["verified_source", "executor_inference"]), impact: kit.str() }, ["claim", "evidenceRef"])),
    openRisks: kit.arr(kit.str()), questionsForUser: kit.arr(kit.str()),
    escalationTarget: kit.en(["coordinator", "user"]), feedbackForUpstream: kit.str(),
    verificationScope: buildVerificationScopeSchema(kit, false), reworkCategory: kit.en(["goal_revision", "artifact_fix", "rubric_revision"]),
  }, ["verdict", "summary"]);
  return {
    async runRoleTurn(stepCtx: RoleStepContext): Promise<RoleTurnOutcome> {
      let cancelledByUser = false, cancelRequested = false, supervisorAborted = false, preemptedForRevision = false;
      let sessionAbortSent = false, thrownHostError: string | null = null;
      const isCancelledNow = (): boolean =>
        cancelledByUser || cancelRequested || Boolean(stepCtx.signal?.aborted) || Boolean(stepCtx.observer?.isCancelled?.());
      if (isCancelledNow()) return { envelope: null, observedCalls: [], assistantText: "", usage: null, cancelledByUser: true };

      const childTracker = new TurnTracker();
      childTracker.beginTurn(stepCtx.cwd, false);
      const baselineSnap = stepCtx.beforeSnapshot ?? childTracker.getBaselineSnapshot(stepCtx.cwd);
      const baselineConfigSnap = stepCtx.beforeConfigSnapshot ?? childTracker.getBaselineConfigSnapshot(stepCtx.cwd);
      const stageId = stepCtx.stageId ?? `${stepCtx.role.id}-${Date.now()}`, pool = stepCtx.sessionPool instanceof FlowSessionPool ? stepCtx.sessionPool : null;
      const nodeKeyId = stepCtx.sessionSlotId ?? stepCtx.nodeId ?? stepCtx.role.id;
      const warmHandle = stepCtx.reuseSession && pool && stepCtx.flowId ? pool.checkoutWarm(stepCtx.flowId, nodeKeyId, stepCtx.cwd) : null;
      let childSession: any = null, stalledInfo: { idleSec: number } | null = null;
      let watchdogRef: ReturnType<typeof startStallWatchdog> | null = null;
      const stageStartedAt = new Date().toISOString();
      const stageTempDir = createStageTempDir(stepCtx.flowId, stageId), allowedExternalPaths = extractAllowedExternalReadPaths(stepCtx);
      const bindings: ActiveTurnBindings = {
        stepCtx, childTracker, baselineSnap, baselineConfigSnap, stageId, turnStartMessageIndex: 0,
        stageStartedJobIds: new Set<string>(), submittedEnvelope: null, boundaryViolations: [],
        touchActivity: () => watchdogRef?.touch(),
        activeConsultation: null, consultations: [], visionCapable: warmHandle ? warmHandle.visionCapable : null, stageTempDir, allowedExternalPaths,
      };
      const turnRef = warmHandle ? warmHandle.turnRef : { current: bindings };
      if (warmHandle) warmHandle.turnRef.current = bindings;
      const triggerSessionAbort = async (isStall = false): Promise<void> => {
        if (!isStall) { cancelledByUser = true; cancelRequested = true; }
        turnRef.current.activeConsultation?.abortController.abort();
        if (!childSession || sessionAbortSent) return;
        sessionAbortSent = true;
        await childSession.abort?.();
      };
      const onExternalAbort = () => { void triggerSessionAbort(false); };
      stepCtx.signal?.addEventListener("abort", onExternalAbort, { once: true });
      const watchdog = startStallWatchdog({
        timeoutMs: stepCtx.stallTimeoutMs,
        onStall: (idleSec) => {
          stalledInfo = { idleSec };
          void triggerSessionAbort(true);
        },
      });
      watchdogRef = watchdog;
      const collectObservedCalls = (): ObservedToolCall[] => {
        const cur = turnRef.current, calls = new Map<string, ObservedToolCall>();
        for (const call of cur.childTracker.getObservedCalls()) calls.set(call.toolCallId, call);
        const messages: any[] = (Array.isArray(childSession?.messages) ? childSession.messages : []).slice(cur.turnStartMessageIndex);
        const argsByCallId = new Map<string, unknown>();
        for (const m of messages) if (m?.role === "assistant" && Array.isArray(m.content)) for (const part of m.content) if (part?.type === "toolCall" && typeof part.id === "string") argsByCallId.set(part.id, part.arguments ?? part.input ?? part.args);
        const fallbackTracker = new TurnTracker();
        for (const m of messages) {
          if (m?.role !== "toolResult" || typeof m.toolCallId !== "string" || calls.has(m.toolCallId)) continue;
          const parsed = fallbackTracker.recordToolExecutionEnd(cur.stepCtx.cwd, {
            toolCallId: m.toolCallId, toolName: typeof m.toolName === "string" ? m.toolName : "unknown",
            args: m.args ?? m.input ?? argsByCallId.get(m.toolCallId), result: m, output: m.output, details: m.details,
            exitCode: typeof m.exitCode === "number" ? m.exitCode : undefined, isError: m.isError === true, stageId: cur.stageId,
          });
          calls.set(m.toolCallId, { ...parsed, timestamp: typeof m.timestamp === "string" ? m.timestamp : parsed.timestamp });
        }
        return [...calls.values()];
      };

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
              const check = canRoleDelegateTo(cur.stepCtx.role, roles?.get(consultId), {
                allowSameRoleFork: params.delegationMode === "work_package",
              });
              if (!check.allowed) throw new Error(check.reason ?? `Unknown delegation target role "${consultId}".`);
              consultRole = roles?.get(consultId);
            }
            const effectiveTarget = consultRole ? consultRole.id : (params.verdict === "rejected" ? (cur.stepCtx.repairTargetRoleId ?? "user") : cur.stepCtx.toTarget);
            const questionsForUser = Array.isArray(params.questionsForUser)
              ? params.questionsForUser.filter((q: unknown): q is string => typeof q === "string" && q.trim().length > 0) : undefined;
            const hasVisionConsultant = Boolean(roles?.has("vision") && cur.stepCtx.role.id !== "vision" && canRoleDelegateTo(cur.stepCtx.role, roles.get("vision")).allowed);
            const envelope = createAndVerifyHandoff({
              store: cur.stepCtx.store, role: cur.stepCtx.role, cwd: cur.stepCtx.cwd, mandate: cur.stepCtx.mandate,
              flowId: cur.stepCtx.flowId, stageId: cur.stageId, parentHandoffId: cur.stepCtx.upstreamHandoff?.id ?? null,
              toTarget: effectiveTarget, verdict: params.verdict, summary: params.summary,
              artifactPaths: params.artifactPaths, baselineSnapshot: cur.baselineSnap,
              baselineConfigSnapshot: cur.baselineConfigSnap, enforceConfigIntegrity: true,
              observedCalls: collectObservedCalls(), verifiedFacts: asVerifiedFacts(params.verifiedFacts),
              openRisks: params.openRisks, questionsForUser,
              ...(params.escalationTarget === "coordinator" || params.escalationTarget === "user"
                ? { escalationTarget: params.escalationTarget }
                : {}),
              feedbackForUpstream: params.feedbackForUpstream,
              verificationScope: parseVerificationScopeParam(params.verificationScope),
              reworkCategory: parseReworkCategoryParam(params.reworkCategory),
              observedUsage: extractSessionUsage(childSession, cur.turnStartMessageIndex), isConsultation: Boolean(consultRole),
              visionCapable: cur.visionCapable, hasVisionConsultant, consultations: cur.consultations,
              nodeId: cur.stepCtx.nodeId, nodeAcceptance: cur.stepCtx.nodeAcceptance,
              isFinalContractStage: cur.stepCtx.isFinalContractStage, concurrentPeerWritableGlobs: cur.stepCtx.concurrentPeerWritableGlobs,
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
                  cwd: cur.stepCtx.cwd, store: cur.stepCtx.store, role: consultRole, mandate: cur.stepCtx.mandate,
                  upstreamHandoff: envelope, userSteers: cur.stepCtx.userSteers, toTarget: cur.stepCtx.role.id,
                  flowId: cur.stepCtx.flowId, observer: bridge.observer, supervisor: cur.stepCtx.supervisor, signal: bridge.signal,
                  isConsultation: true, availableRoles: roles ? [...roles.values()] : undefined, enabledPacks: settings?.enabledPacks,
                  runner: createOmpRoleSessionRunner(pi, hostCtx, settings, roles, consultationDepth + 1, isProjectTrusted),
                });
                const rec = buildConsultationRecord({
                  cwd: cur.stepCtx.cwd, targetRole: consultRole.id, delegated,
                  inspectedPaths: bridge.getInspectedPaths(), inspectedFiles: bridge.getInspectedFiles(), sourceArtifacts,
                });
                cur.consultations.push(rec);
                if (cur.stepCtx.flowId && !cur.stepCtx.store.isClosed()) {
                  try { cur.stepCtx.store.appendFlowBoardEvent(cur.stepCtx.flowId, { nodeId: cur.stepCtx.nodeId ?? null, kind: "finding", speaker: consultRole.id, target: cur.stepCtx.role.id, text: `Consultation @${consultRole.id} -> ${rec.verdict}${rec.inspectedPaths.length ? ` (${rec.inspectedPaths.slice(0, 6).join(", ")})` : ""}` }); } catch {}
                }
                return { content: [{ type: "text", text: JSON.stringify(formatConsultationResultPayload({ envelope, delegated, consultation: rec, targetRole: consultRole }), null, 2) }], ...(!delegated.ok ? { isError: true } : {}) };
              } finally { bridge.finish(); }
            }
            cur.consecutiveHandoffErrors = 0; cur.submittedEnvelope = envelope;
            cur.stepCtx.observer?.bindControls?.(null, cur.stageId);
            return { content: [{ type: "text", text: JSON.stringify(envelope, null, 2) }] };
          } catch (error) {
            if (error instanceof BoundaryViolationError) {
              cur.boundaryViolations.push(...error.violations);
              const fb = params.verdict === "rejected" ? String(params.feedbackForUpstream ?? params.summary ?? "").trim() : "";
              if (fb && cur.stepCtx.flowId && !cur.stepCtx.store.isClosed()) {
                try { cur.stepCtx.store.appendFlowBoardEvent(cur.stepCtx.flowId, { nodeId: cur.stepCtx.nodeId ?? null, kind: "finding", speaker: cur.stepCtx.role.id, target: cur.stepCtx.repairTargetRoleId ?? "all", text: fb }); } catch {}
              }
            }
            cur.consecutiveHandoffErrors = (cur.consecutiveHandoffErrors ?? 0) + 1;
            const esc = await maybeEscalateSessionToBrain({ cur, childSession, settings, pi, hostCtx, currentModelLabel: cur.modelLabel ?? modelLabel, activeHandle, error });
            if (esc.escalated) { modelLabel = esc.modelLabel; }
            return { content: [{ type: "text", text: JSON.stringify({ error: error instanceof Error ? error.message : String(error), ...(esc.escalated ? { orchestratorEscalatedTo: esc.modelLabel } : {}) }, null, 2) }], isError: true };
          }
        },
      };

      const childGuardExt = (childPi: any): void => {
        childPi.on("tool_call", (ev: any) => {
          const cur = turnRef.current; cur.touchActivity();
          const toolName = ev.toolName ?? ev.name ?? "";
          const toolMeta = pi.getAllTools?.().find((t: any) => t?.name === toolName);
          const decision = cur.childTracker.checkToolCallAllowed(cur.stepCtx.cwd, cur.stepCtx.role, { toolName, input: ev.input ?? ev.args, ...(toolMeta ? { toolMeta } : {}) }, roles, "stage", { stageTempDir: cur.stageTempDir, allowedExternalPaths: cur.allowedExternalPaths });
          return decision.block ? decision : undefined;
        });
        childPi.on("tool_execution_start", (ev: any) => {
          const cur = turnRef.current; cur.touchActivity();
          const toolName = ev.toolName ?? ev.name ?? "", input = ev.args ?? ev.input;
          cur.childTracker.recordToolExecutionStart(toolName, input, ev.toolCallId ?? ev.id);
          cur.stepCtx.observer?.onToolStart?.(cur.stageId, summarizeToolCall(toolName, input));
          void cur.stepCtx.observer?.drainPendingSteers?.({ roleId: cur.stepCtx.role.id, ...(cur.stepCtx.nodeId ? { nodeId: cur.stepCtx.nodeId } : {}), stageId: cur.stageId, phase: "mid_stage" });
        });
        childPi.on("tool_execution_end", (ev: any) => {
          const cur = turnRef.current; cur.touchActivity();
          const call = cur.childTracker.recordToolExecutionEnd(cur.stepCtx.cwd, {
            toolCallId: ev.toolCallId ?? ev.id ?? "call", toolName: ev.toolName ?? ev.name ?? "unknown",
            args: ev.args, input: ev.input, result: ev.result, output: ev.output, details: ev.details,
            exitCode: typeof ev.exitCode === "number" ? ev.exitCode : undefined, isError: Boolean(ev.isError ?? ev.result?.isError), stageId: cur.stageId,
          });
          cur.stepCtx.observer?.onToolEnd?.(cur.stageId, call);
          void cur.stepCtx.observer?.drainPendingSteers?.({ roleId: cur.stepCtx.role.id, ...(cur.stepCtx.nodeId ? { nodeId: cur.stepCtx.nodeId } : {}), stageId: cur.stageId, phase: "mid_stage" });
        });
      };

      const available = pi.getAllTools?.() ?? ["read", "write", "edit", "grep", "bash"];
      const canSpawnLocalSwarm = Boolean(
        stepCtx.delegateSubagentBatch
        && stepCtx.nodeId
        && consultationDepth < 1
        && !stepCtx.nodeId.startsWith("wp-")
        && canRoleUseCompanionTool(stepCtx.role, "enhance_spawn_subagents").allowed,
      );
      const baseAllowedTools = resolveRoleActiveTools(stepCtx.role, available, "stage");
      const allowedTools = canSpawnLocalSwarm && !baseAllowedTools.includes("enhance_spawn_subagents")
        ? [...baseAllowedTools, "enhance_spawn_subagents"]
        : baseAllowedTools;
      const { model: defaultModel, thinkingLevel } = resolveRoleRuntimeConfig(stepCtx.role, pi, hostCtx, settings);
      const overrideModel = stepCtx.modelOverride ? resolveModelSpec(stepCtx.modelOverride, hostCtx, pi) : undefined;
      const model = overrideModel ?? defaultModel;
      let modelLabel = formatResolvedModelLabel(model, stepCtx.modelOverride ?? stepCtx.role.model ?? "default");
      let activeHandle: WarmSessionHandle | null = warmHandle;
      bindings.modelLabel = modelLabel; bindings.visionCapable = warmHandle ? warmHandle.visionCapable : modelSupportsVision(model);

      if (warmHandle) {
        childSession = warmHandle.session;
        modelLabel = warmHandle.modelLabel; bindings.modelLabel = modelLabel;
        if (typeof childSession.setActiveTools === "function") { try { await childSession.setActiveTools(allowedTools); } catch {} }
        const desiredWarmModel = overrideModel ?? (warmHandle.escalatedToBrain ? defaultModel : undefined);
        if (desiredWarmModel && typeof childSession.setModel === "function") {
          try { await childSession.setModel(desiredWarmModel); modelLabel = formatResolvedModelLabel(desiredWarmModel, stepCtx.modelOverride ?? stepCtx.role.model ?? "default"); warmHandle.modelLabel = modelLabel; warmHandle.visionCapable = modelSupportsVision(desiredWarmModel); warmHandle.escalatedToBrain = Boolean(overrideModel); bindings.modelLabel = modelLabel; bindings.visionCapable = warmHandle.visionCapable; } catch {}
        }
        stepCtx.observer?.onStageModelResolved?.(stageId, modelLabel);
      } else {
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
        const inheritance = resolveAgentInheritanceProfile({
          role: stepCtx.role, settings, allowedTools, isProjectTrusted, mode: "stage",
        });
        const readOnlyBashTool = inheritance.readOnlyBashSandbox
          ? [{
              name: "bash",
              label: "Read-Only Sandboxed Shell",
              loadMode: "essential",
              description: "Execute a read-only verification command in an OS-sandboxed shell (workspace writes denied; scratch files permitted under $TMPDIR).",
              parameters: kit.obj({ command: kit.str(), timeoutSec: kit.num() }, ["command"]),
              async execute(toolCallId: string, params: any) {
                const cur = turnRef.current;
                cur.touchActivity();
                const cmd = typeof params?.command === "string" ? params.command : "";
                if (!cmd.trim()) return { content: [{ type: "text", text: "Empty command." }], isError: true };
                const alreadyRecordedBefore = cur.childTracker.getObservedCalls().some((c) => c.toolCallId === toolCallId);
                if (!alreadyRecordedBefore) {
                  cur.childTracker.recordToolExecutionStart("bash", params, toolCallId);
                  cur.stepCtx.observer?.onToolStart?.(cur.stageId, summarizeToolCall("bash", params));
                }
                const timeoutMs = typeof params?.timeoutSec === "number" && Number.isFinite(params.timeoutSec)
                  ? Math.max(1_000, Math.min(600_000, Math.round(params.timeoutSec * 1000)))
                  : 120_000;
                const execRes = await execReadOnlySandboxedBash({
                  command: cmd,
                  cwd: cur.stepCtx.cwd,
                  stageTempDir: cur.stageTempDir ?? stageTempDir,
                  timeoutMs,
                  signal: cur.stepCtx.signal,
                });
                cur.touchActivity();
                const resPayload = {
                  content: [{ type: "text", text: execRes.output || `(exit ${execRes.exitCode})` }],
                  details: { exitCode: execRes.exitCode, sandboxed: execRes.sandboxed },
                  ...(execRes.exitCode !== 0 ? { isError: true } : {}),
                };
                if (!cur.childTracker.getObservedCalls().some((c) => c.toolCallId === toolCallId)) {
                  const call = cur.childTracker.recordToolExecutionEnd(cur.stepCtx.cwd, {
                    toolCallId,
                    toolName: "bash",
                    args: params,
                    result: resPayload,
                    output: execRes.output,
                    details: resPayload.details,
                    exitCode: execRes.exitCode,
                    isError: execRes.exitCode !== 0,
                    stageId: cur.stageId,
                  });
                  cur.stepCtx.observer?.onToolEnd?.(cur.stageId, call);
                }
                return resPayload;
              },
            }]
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
        const forwardedHost = await resolveForwardedHostTools({ pi, hostCtx, allowedTools, providedNames });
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
          restrictToolNames: true, toolNames: allowedTools, allowRestrictedCustomTools: true,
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
          try { await childSession?.dispose?.(); } catch {}
          childSession = null; cleanupStageTempDir(stageTempDir);
          return isCancelledNow()
            ? { envelope: null, observedCalls: [], assistantText: "", usage: null, cancelledByUser: true }
            : { envelope: null, observedCalls: [], assistantText: "", usage: null, modelLabel, stalled: { idleSec: earlyStall!.idleSec, currentModel: modelLabel } };
        }
        const runtimeTools = inspectChildRuntimeTools(childSession);
        if (runtimeTools && !isConsultStage && (stepCtx.role.exit.requiredTools?.length ?? 0) > 0) {
          const missingReq = stepCtx.role.exit.requiredTools!.filter((t) => !runtimeTools.includes(t) && !(t === "bash" && runtimeTools.includes("enhance_job")));
          if (missingReq.length > 0) {
            try { await childSession?.dispose?.(); } catch {}
            cleanupStageTempDir(stageTempDir);
            throw new Error(`Role "${stepCtx.role.id}" required tool(s) unavailable in child session runtime: [${missingReq.join(", ")}].`);
          }
        }
        if (pool && stepCtx.flowId) {
          activeHandle = { key: `${stepCtx.flowId}::${nodeKeyId}`, flowId: stepCtx.flowId, nodeId: nodeKeyId, roleId: stepCtx.role.id, cwd: stepCtx.cwd, session: childSession, modelLabel, visionCapable: bindings.visionCapable, turnRef, disposed: false };
          recordWarmConditioningBaseline(activeHandle, stepCtx);
        }
      }
      bindings.turnStartMessageIndex = warmHandle && Array.isArray(childSession?.messages) ? childSession.messages.length : 0;

      let suppressSteerUntilMs = 0, sessionStreamEvents = 0;
      const unsubActivity = typeof childSession?.subscribe === "function" ? childSession.subscribe((ev?: any) => {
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
          let usage: UsageSummary | null = baseUsage ? { ...baseUsage } : null;
          for (const d of supervisorDecisions) {
            if (!d.usage) continue;
            if (!usage) usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
            usage.inputTokens += d.usage.inputTokens;
            usage.outputTokens += d.usage.outputTokens;
            usage.costUsd += d.usage.costUsd;
          }
          const observedCalls = collectObservedCalls();
          const assistantText = childSession?.getLastAssistantText?.() ?? "";
          const cancelled = isCancelledNow(), preempted = preemptedForRevision && !cancelled && !cur.submittedEnvelope, stalled = stalledInfo ?? watchdog.wasStalled();
          const hostError = !cur.submittedEnvelope && !cancelled && !preempted && !abortedBySupervisor && !stalled ? (thrownHostError ?? extractSessionHostError(childSession)) : null;
          shouldKeepWarm = Boolean(stepCtx.keepSessionWarm && pool && activeHandle && !cancelled && !preempted && !abortedBySupervisor && (cur.submittedEnvelope?.verdict === "ready" || cur.submittedEnvelope?.verdict === "needs_input" || Boolean(stalled) || isRetryableHostError(hostError)));
          const effectiveModelLabel = cur.modelLabel ?? modelLabel;
          const turnMessages: unknown[] = (Array.isArray(childSession?.messages) ? childSession.messages : []).slice(cur.turnStartMessageIndex);
          const verdictLabel = cur.submittedEnvelope?.verdict
            ?? (cancelled ? "cancelled" : preempted ? "revision_preempted" : abortedBySupervisor ? "aborted_by_supervisor" : stalled ? "stalled" : hostError ? "host_error" : "missing_handoff");
          const transcriptPath = stepCtx.flowId
            ? persistStageTranscript({
                projectCwd: stepCtx.projectCwd ?? stepCtx.cwd, flowId: stepCtx.flowId, stageId, nodeId: stepCtx.nodeId,
                roleId: stepCtx.role.id, modelLabel: effectiveModelLabel, execCwd: stepCtx.cwd,
                ...(isRoleReadOnly(stepCtx.role) ? { readOnlyIsolationMode: getReadOnlyIsolationMode() } : {}),
                startedAt: stageStartedAt, endedAt: new Date().toISOString(), verdict: verdictLabel,
                usage, assistantText, messages: turnMessages, observedCalls,
                error: hostError ?? abortedBySupervisor?.reason ?? null,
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
            ...(abortedBySupervisor && !cur.submittedEnvelope ? { abortedBySupervisor } : {}), ...(preempted ? { preemptedForRevision: true } : {}),
            ...(cancelled ? { cancelledByUser: true } : {}), ...(cur.boundaryViolations.length > 0 ? { boundaryViolations: cur.boundaryViolations } : {}),
            ...(hostError ? { hostError, retryableHostError: isRetryableHostError(hostError) } : {}), ...(cur.localChecklist ? { localChecklist: cur.localChecklist } : {}),
          };
        };
        const runTurn = async (control: SessionSupervisorControl): Promise<RoleTurnOutcome> => {
          try {
            if (isCancelledNow() || stalledInfo || watchdog.wasStalled() || control.aborted) return finish();
            const warmDelta = warmHandle ? syncWarmConditioningDelta(warmHandle, stepCtx) : null;
            const promptText = warmHandle
              ? [`StageTempDir: ${stageTempDir}`, warmDelta ?? "", stepCtx.replyText ? `User reply: ${stepCtx.replyText}` : "", stepCtx.repairFeedback ? `Repair / continuation feedback: ${stepCtx.repairFeedback}` : "", stepCtx.taskPrompt].filter(Boolean).join("\n\n")
              : stepCtx.taskPrompt;
            await childSession.prompt(promptText);
            if (!turnRef.current.submittedEnvelope) {
              await stepCtx.observer?.drainPendingSteers?.({
                roleId: stepCtx.role.id, ...(stepCtx.nodeId ? { nodeId: stepCtx.nodeId } : {}), stageId, phase: "mid_stage",
              });
            }
            if (!control.aborted && !isCancelledNow() && !preemptedForRevision && !stalledInfo && !watchdog.wasStalled() && !turnRef.current.submittedEnvelope && !lastAssistantErroredOrAborted(childSession)) {
              await childSession.prompt("Submit your final role conclusion now using the enhance_handoff tool.");
            }
          } catch (err) {
            if (!isCancelledNow() && !preemptedForRevision && !supervisorAborted && !control.aborted && !stalledInfo) thrownHostError = sanitizeHostError(err instanceof Error ? err.message : String(err));
          }
          return finish();
        };
        const supervisor = stepCtx.supervisor;
        if (!supervisor) return await runTurn({ aborted: false, decisions: [] });
        const supervised = await runWithSessionSupervisor({
          supervisorRole: supervisor.role, inspector: supervisor.inspector as SupervisorInspector, goal: stepCtx.mandate.goal,
          initialDelayMs: supervisor.initialDelayMs, minIntervalMs: supervisor.minIntervalMs, maxIntervalMs: supervisor.maxIntervalMs, signal: stepCtx.signal,
          getPulse: () => {
            void stepCtx.observer?.drainPendingSteers?.({ roleId: stepCtx.role.id, ...(stepCtx.nodeId ? { nodeId: stepCtx.nodeId } : {}), stageId, phase: "mid_stage" });
            const calls = collectObservedCalls(), handoffErrs = calls.filter((c) => c.toolName === "enhance_handoff" && c.isError).length;
            return {
              calls: calls.length, streamEvents: sessionStreamEvents, activeTool: turnRef.current.childTracker.getActiveTool(),
              activeConsultation: formatActiveConsultationPulse(turnRef.current.activeConsultation),
              summary: calls.slice(-3).map((c) => `${c.toolName}${c.isError ? (c.toolName === "enhance_handoff" && handoffErrs < 3 ? ":validation_retry" : ":error") : ""}`).join(", "),
              roleId: stepCtx.role.id, readOnly: isRoleReadOnly(stepCtx.role), allowedTools, activeAsyncJobs: countActiveAsyncJobs(childSession, hostCtx),
            };
          },
          onSteer: async (message) => { stepCtx.observer?.onSupervisorNote?.(stageId, `↺ steer: ${message}`); suppressSteerUntilMs = Date.now() + 30; await childSession.steer?.(message.startsWith("[Supervisor]:") ? message : `[Supervisor]: ${message}`); },
          onAbort: async () => { supervisorAborted = true; sessionAbortSent = true; turnRef.current.activeConsultation?.abortController.abort(); stepCtx.observer?.onSupervisorNote?.(stageId, "✕ aborted by supervisor"); await childSession.abort?.(); },
          run: runTurn,
        });
        if (supervised.aborted && !turnRef.current.submittedEnvelope) {
          supervisorAborted = true;
          return finish(supervised.aborted, supervised.decisions);
        }
        if (supervised.result && supervised.decisions.some((d) => Boolean(d.usage))) {
          const mergedUsage: UsageSummary = {
            inputTokens: supervised.result.usage?.inputTokens ?? 0,
            outputTokens: supervised.result.usage?.outputTokens ?? 0,
            costUsd: supervised.result.usage?.costUsd ?? 0,
          };
          for (const d of supervised.decisions) {
            if (!d.usage) continue;
            mergedUsage.inputTokens += d.usage.inputTokens;
            mergedUsage.outputTokens += d.usage.outputTokens;
            mergedUsage.costUsd += d.usage.costUsd;
          }
          supervised.result.usage = mergedUsage;
          if (supervised.result.envelope) {
            supervised.result.envelope = { ...supervised.result.envelope, observedUsage: mergedUsage };
            if (!stepCtx.store.isClosed() && stepCtx.store.getHandoff(supervised.result.envelope.id)) {
              stepCtx.store.saveHandoff(supervised.result.envelope);
            }
          }
        }
        return supervised.result ?? finish(null, supervised.decisions);
      } finally {
        watchdog.stop(); if (typeof unsubActivity === "function") { try { unsubActivity(); } catch {} }
        stepCtx.signal?.removeEventListener("abort", onExternalAbort); stepCtx.observer?.bindControls?.(null, stageId);
        if (((supervisorAborted && !turnRef.current.submittedEnvelope) || isCancelledNow()) && turnRef.current.stageStartedJobIds.size > 0) cancelJobsByIds(stepCtx.store, turnRef.current.stageStartedJobIds);
        if (shouldKeepWarm && pool && activeHandle) pool.putWarm(activeHandle); else { if (pool && stepCtx.flowId) pool.releaseWarm(stepCtx.flowId, nodeKeyId); if (activeHandle) activeHandle.disposed = true; await childSession?.dispose?.(); }
        cleanupStageTempDir(stageTempDir);
      }
    },
  };
}

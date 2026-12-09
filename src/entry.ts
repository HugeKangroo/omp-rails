import { confirmHostSyncResults } from "./omp/settlement-receipts.ts";
import { recordDiagnostic, runWithDiagnostic } from "./core/diagnostics.ts";
import { classifyHostTool, PURE_READONLY_CAPABILITIES } from "./core/capabilities.ts";
import { auditProjectKnowledgeCached, summarizeKnowledgeMaintenanceHint } from "./core/knowledge-audit.ts";
import { canRoleDispatch, MUTATING_HOST_TOOLS, resolveRoleActiveTools } from "./core/policy.ts";
import {
  modelSupportsVision,
  resolveDefaultGlobalRolesDir,
  resolveModelSpec,
} from "./core/settings.ts";
import { runDomainStagePrepare } from "./flow/domain-verifiers.ts";
import type { RoleSessionRunner } from "./flow/orchestrator.ts";
import { reconcileJobs } from "./jobs/runner.ts";
import { isRecursiveExtensionReentry } from "./omp/agent-inheritance.ts";
import { registerEnhanceCommands } from "./omp/commands.ts";
import { isAdvisorAgentCtx } from "./omp/flow-input-sync.ts";
import { adaptOmpHost, modelSettingsReader, toolExecutionEvents, toolExpansionHint, trackHostToolEvent } from "./omp/host-adapter.ts";
import { attachHostRetryShortcut, handleHostPauseInput } from "./omp/host-shortcuts.ts";
import { createWorkspaceHub } from "./omp/hub.ts";
import { projectWaitingContext } from "./omp/settlement-context.ts";
import { projectForegroundPrompt, readForegroundTaskAnchor, tryTaskAnchorProjection } from "./omp/task-anchor.ts";
import { registerEnhanceTools } from "./omp/tools.ts";
import { ForegroundWorkflowController } from "./omp/workflow-fg.ts";
import { isHostSubagentSession, sessionKey } from "./omp/workspace.ts";
import { renderConditioningBlock } from "./roles/conditioning.ts";
import { registerRoomMessageRenderer } from "./ui/flow-room.ts";

export interface EnhanceOptions {
  globalRolesDir?: string;
  builtinRolesDir?: string;
  pluginLockPath?: string;
  runnerFactory?: (pi: any, ctx: any) => RoleSessionRunner;
}

export default function ompEnhance(rawPi: any, options: EnhanceOptions = {}): void {
  if (isRecursiveExtensionReentry(rawPi)) return;
  const { raw: pi, capabilities } = adaptOmpHost(rawPi);
  const hub = createWorkspaceHub(pi, options);
  const fgWorkflow = new ForegroundWorkflowController();
  const compactedSessions = new Set<string>();
  const sessionKnowledgeHintSeen = new Map<string, string>();
  let disposeRetryShortcut: (() => void) | undefined;
  pi.on("context", (event: any, ctx: any) => projectWaitingContext(event.messages, () => {
    try { return hub.hydrateTrackedWorkspaces(hub.getWorkspace(ctx), ctx); } catch { return hub.listWorkspaces(); }
  }, () => sessionKey(ctx)));
  pi.on("session_compact", (_ev: unknown, ctx: any) => {
    if (!isHostSubagentSession(ctx)) compactedSessions.add(sessionKey(ctx));
  });
  if (capabilities.hasMessageRenderer) registerRoomMessageRenderer(pi, () => toolExpansionHint(pi.pi));
  if (!capabilities.hasSessionFactory && !options.runnerFactory) {
    recordDiagnostic("entry:capabilities", "Host lacks createAgentSession. Managed specialist execution is unavailable.");
  }
  if (!capabilities.hasToolManagement) {
    recordDiagnostic("entry:capabilities", "Host lacks tool management. Foreground restrictions rely on the tool_call guard.");
  }

  const onSessionLifecycle = async (_ev: any, ctx: any): Promise<void> => {
    try {
      const ws = hub.getWorkspace(ctx);
      await ws.syncSessionLifecycle(ctx);
      if (!isHostSubagentSession(ctx)) {
        disposeRetryShortcut?.();
        disposeRetryShortcut = attachHostRetryShortcut(hub, ctx, pi);
        hub.replayUndeliveredSettlements(ctx, ws);
      }
    } catch (err) {
      recordDiagnostic("entry:lifecycle", "Session lifecycle sync failed", { cwd: ctx?.cwd, error: err });
    }
  };
  for (const lifecycleEvent of ["session_start", "session_switch", "session_branch", "session_tree"] as const) {
    pi.on(lifecycleEvent, (ev: unknown, ctx: any) => {
      // Rebuild from the selected branch; a fork or tree move can jump before the summary.
      const sid = sessionKey(ctx);
      if (lifecycleEvent === "session_switch") {
        compactedSessions.clear();
        sessionKnowledgeHintSeen.clear();
        const prevSid = hub.getWorkspace(ctx).lastSessionId;
        hub.onSessionSwitched(prevSid, sid);
        if (prevSid && prevSid !== sid) { hub.getWorkspace(ctx).trackers.delete(prevSid); fgWorkflow.reset(prevSid); }
      } else if (lifecycleEvent === "session_branch" || lifecycleEvent === "session_tree") {
        hub.setForegroundTurnActive(false, sid);
      }
      if (lifecycleEvent !== "session_start") fgWorkflow.reset(sid);
      const branch = ctx?.sessionManager?.getBranch?.();
      if (Array.isArray(branch)) {
        if (branch.some(e => e?.type === "compaction" || e?.message?.role === "compactionSummary")) compactedSessions.add(sid);
        else compactedSessions.delete(sid);
      }
      return onSessionLifecycle(ev, ctx);
    });
  }

  pi.on("session_shutdown", async (_event: unknown, ctx: any) => {
    disposeRetryShortcut?.();
    disposeRetryShortcut = undefined;
    compactedSessions.clear();
    sessionKnowledgeHintSeen.clear();
    fgWorkflow.resetAll();
    await hub.shutdownAll(ctx);
  });

  pi.on("input", (event: any, ctx: any) => {
    try {
      if (isHostSubagentSession(ctx)) return;
      const pauseHandled = handleHostPauseInput(event, ctx, hub);
      if (pauseHandled) return pauseHandled;
      hub.inputSync.onHostUserInput(event, ctx, (c) => {
        const originWs = hub.getWorkspace(c);
        return { originWs, allWorkspaces: hub.hydrateTrackedWorkspaces(originWs, c) };
      });
    } catch (err) {
      recordDiagnostic("entry:input", "Host input hook failed", { cwd: ctx?.cwd, error: err });
    }
  });

  const confirmResults = (ctx: any, sid: string, messages: readonly unknown[]) => {
    const busy = confirmHostSyncResults(ctx, sid, messages, receipt => {
      const target = hub.findWorkspaceByFlowId(receipt.flowId, ctx);
      return target?.cwd === receipt.cwd ? target.store : undefined;
    });
    if (busy) hub.replayUndeliveredSettlements(ctx);
  };
  for (const hostEv of ["agent_start", "turn_start", "message_end"] as const) {
    pi.on(hostEv, (event: any, ctx: any) => {
      try {
        if (isHostSubagentSession(ctx)) return;
        const sid = sessionKey(ctx);
        if (hostEv === "agent_start") hub.setForegroundTurnActive(true, sid);
        if (hostEv === "message_end") {
          confirmResults(ctx, sid, [event?.message]);
          const msg = event?.message;
          if (msg?.role === "user" && !msg?.customType) {
            const committedText = extractMsgText(msg);
            if (committedText) {
              const turnKey = typeof event?.id === "string" ? event.id : typeof msg?.id === "string" ? msg.id : (hub.inputSync.getLastInputId(sid) ? `in-${hub.inputSync.getLastInputId(sid)}` : `ev-${++fgTurnSeq}`);
              fgWorkflow.observeUserTurn(sid, { turnKey, userText: committedText });
              hub.inputSync.setCurrentUserTurn(sid, turnKey, committedText);
            }
          }
        }
        hub.inputSync.observeHostTurnEvent(sid, hostEv, event, ctx);
      } catch (err) {
        recordDiagnostic(`entry:${hostEv}`, `Host ${hostEv} origin tracking failed`, { cwd: ctx?.cwd, error: err });
      }
    });
  }

  pi.on("before_agent_start", async (event: any, ctx: any) => {
    try {
      const isSub = isHostSubagentSession(ctx);
      const sid = sessionKey(ctx);
      if (!isSub) hub.setForegroundTurnActive(true, sid);
      const ws = hub.getWorkspace(ctx);
      if (!isSub && !ws.store.isClosed()) reconcileJobs(ws.store);
      ws.refresh(ctx);
      try { await ws.syncActiveRole(ctx); } catch (syncErr) {
        recordDiagnostic("entry:sync_role", "Failed to sync active role in before_agent_start", { cwd: ws.cwd, error: syncErr });
      }
      if (!isSub) hub.syncGlobalUi(ctx, ws);
      const userTurn = extractLatestUserTurn(event, ctx, hub.inputSync.getLastInputId(sid));
      if (!isSub) {
        hub.inputSync.markForegroundTurnStart(sid, { event, ctx, userTurnKey: userTurn?.turnKey ?? null });
      }
      if (userTurn) {
        fgWorkflow.observeUserTurn(sid, userTurn);
        hub.inputSync.setCurrentUserTurn(sid, userTurn.turnKey, userTurn.userText);
      } else {
        const fallbackInputId = hub.inputSync.getLastInputId(sid);
        if (fallbackInputId) hub.inputSync.setCurrentUserTurn(sid, fallbackInputId);
      }
      const role = ws.getActiveRole(ctx);
      const branchEntries = ctx?.sessionManager?.getBranch?.();
      const hasCompaction = compactedSessions.has(sid) || (
        Array.isArray(branchEntries)
        && branchEntries.some((e: any) => e?.type === "compaction" || e?.message?.role === "compactionSummary")
      );
      const anchor = !isSub && hasCompaction
        ? tryTaskAnchorProjection(ws.cwd, () => readForegroundTaskAnchor(hub.hydrateTrackedWorkspaces(ws, ctx), ws, sid, Boolean(role))) : null;
      const existing = Array.isArray(event?.systemPrompt) ? event.systemPrompt : event?.systemPrompt ? [event.systemPrompt] : [];
      if (!role) {
        fgWorkflow.reset(sid);
        const hasInjected = existing.some((b: unknown) => typeof b === "string" && (b.includes("<omp-enhance-conditioning>") || b.includes("<omp-enhance-task-anchor>")));
        return anchor || hasInjected ? { systemPrompt: projectForegroundPrompt(existing, anchor ?? null) } : undefined;
      }

      const tracker = ws.trackers.get(sid);
      const isPureDispatch = canRoleDispatch(role);
      tracker.beginTurn(ws.cwd, true, { skipWorkspaceSnapshot: isPureDispatch });
      const mandate = ws.store.getActiveMandate({ sessionId: sid });
      if (mandate) {
        tracker.recordObservedMandateRev(mandate.id, mandate.rev);
        if (!isPureDispatch) {
          runDomainStagePrepare({
            cwd: ws.cwd,
            scopeText: [mandate.goal, ...mandate.constraints, ...mandate.acceptance].join("\n"),
            baselineSnapshot: tracker.getBaselineSnapshot(ws.cwd),
          });
        }
      }
      const fgPhase = fgWorkflow.getActivePhaseContext(sid, ws.cwd, role, mandate?.goal);
      const effectiveRole = fgPhase?.effectiveRole ?? role;
      const effectiveModel =
        effectiveRole.model && effectiveRole.model !== "inherit" ? resolveModelSpec(effectiveRole.model, ctx, modelSettingsReader(pi, ctx)) : ctx?.model;
      const hostTools = pi.getAllTools?.();
      const liveActiveTools = ws.baselines.getLiveActiveToolsIfReliable(pi);
      const catalog = hostTools ?? liveActiveTools;
      const roleTools = catalog ? resolveRoleActiveTools(effectiveRole, catalog, "foreground") : undefined;
      if (fgPhase && roleTools) {
        await ws.baselines.applyPhaseTools(pi, roleTools);
      }
      const effectiveAvailTools = roleTools && liveActiveTools && !fgPhase
        ? roleTools.filter((t) => liveActiveTools.includes(t))
        : roleTools;
      const baseBlock = renderConditioningBlock({
        role: effectiveRole,
        mode: "foreground",
        mandate,
        epistemicItems: mandate ? ws.store.listEpistemicItems(mandate.id) : [],
        upstreamHandoff: mandate ? ws.store.getLatestHandoff(mandate.id) : null,
        visionCapable: modelSupportsVision(effectiveModel),
        availableRoles: [...ws.roles.values()],
        ...(effectiveAvailTools ? { availableTools: effectiveAvailTools } : {}),
        ...(canRoleDispatch(effectiveRole)
          ? {
              enabledPacks: ws.settings.enabledPacks,
              activeWorkloads: hub.collectActiveWorkloads(ws),
            }
          : {}),
      });
      let block = fgPhase
        ? (baseBlock.includes("</omp-enhance-conditioning>")
          ? baseBlock.replace("</omp-enhance-conditioning>", `${fgPhase.promptNote}\n</omp-enhance-conditioning>`)
          : `${baseBlock}\n\n${fgPhase.promptNote}`)
        : baseBlock;
      if (canRoleDispatch(effectiveRole)) {
        const maintHint = summarizeKnowledgeMaintenanceHint(auditProjectKnowledgeCached(ws.cwd), { includeMissingAgents: false });
        const hintKey = `${sid}::${ws.cwd}`;
        if (maintHint && sessionKnowledgeHintSeen.get(hintKey) !== maintHint) {
          sessionKnowledgeHintSeen.set(hintKey, maintHint);
          const note = [
            `ProjectKnowledgeMaintenance (one-time notice): ${maintHint}.`,
            "Only at a natural moment (never hijack an unrelated quick query), briefly offer 1 short-option maintenance proposal",
            "(scripts & single-source docs first; proposal-only diff for AGENTS.md/CLAUDE.md/.omp/skills/**).",
          ].join(" ");
          block = block.includes("</omp-enhance-conditioning>")
            ? block.replace("</omp-enhance-conditioning>", `${note}\n</omp-enhance-conditioning>`)
            : `${block}\n${note}`;
        }
      }
      if (fgPhase && ws.settings.showStatusBar) {
        runWithDiagnostic("entry:status", "Update phase status", () => ctx?.ui?.setStatus?.("omp-enhance", `enhance:${role.id} [${fgPhase.badge}]`), ws.cwd);
      }
      return { systemPrompt: projectForegroundPrompt(existing, anchor ?? null, block) };
    } catch (err) {
      recordDiagnostic("entry:before_agent_start", "Conditioning hook failed", { cwd: ctx?.cwd, error: err });
      return undefined;
    }
  });

  pi.on("agent_end", (event: any, ctx: any) => {
    try {
      if (isHostSubagentSession(ctx)) return;
      const sid = sessionKey(ctx);
      hub.setForegroundTurnActive(false, sid);
      const ws = hub.getWorkspace(ctx);
      const inspected = hub.inputSync.onForegroundTurnEnd(sid, ctx, event);
      if (ws.getActiveRole(ctx)) {
        const tracker = ws.trackers.get(sid);
        if (inspected.failedOrAborted || inspected.emptyThinkingOnly || inspected.truncatedLength || inspected.unfulfilledAction) {
          tracker.markTurnFailed();
          if (inspected.notice) {
            const scope = inspected.unfulfilledAction ? "entry:unfulfilled_action" : "entry:empty_or_truncated_turn";
            recordDiagnostic(scope, inspected.notice, { cwd: ws.cwd });
            if (inspected.unfulfilledAction) ws.emitMessage(ctx, inspected.notice);
            else runWithDiagnostic("entry:notify", "Notify turn notice", () => ctx?.ui?.notify?.(`[omp-enhance] ${inspected.notice}`, "warning"), ws.cwd);
          }
        } else {
          tracker.completeTurn();
        }
      }
      confirmResults(ctx, sid, event?.messages ?? []);
      hub.flushPendingWakeups(ctx);
    } catch (err) {
      recordDiagnostic("entry:agent_end", "Agent end hook failed", { cwd: ctx?.cwd, error: err });
    }
  });

  pi.on("tool_call", (event: any, ctx: any) => {
    try {
      const sid = sessionKey(ctx);
      const toolName = event?.toolName ?? event?.name ?? "", input = event?.input ?? event?.args;
      const act = typeof input?.action === "string" ? input.action.trim().toLowerCase() : "";
      const readOnlyComp =
        toolName === "enhance_flow_status"
        || (toolName === "enhance_mandate" && (act === "get" || act === "list" || act === "status"))
        || (toolName === "enhance_job" && (act === "list" || act === "tail"));
      if (isAdvisorAgentCtx(ctx) && toolName.startsWith("enhance_") && !readOnlyComp) {
        return {
          block: true,
          reason: `Native Advisor agent is restricted from calling mutating Enhance tool "${toolName}"${act ? ` (action="${act}")` : ""}. Provide advisory feedback to the user/coordinator instead.`,
        };
      }
      if (hub.inputSync.isBtwTurn(sid)) {
        const capability = classifyHostTool(toolName);
        if (!readOnlyComp && (capability === "unknown" || !PURE_READONLY_CAPABILITIES.has(capability))) {
          return { block: true, reason: `Read-only /coord btw turn blocked mutating tool "${toolName}"${act ? ` (action="${act}")` : ""}. Answer concisely without modifying files or Flows.` };
        }
      }
      const ws = hub.getWorkspace(ctx);
      const role = ws.getActiveRole(ctx);
      if (!role) return undefined;
      const fgPhase = fgWorkflow.getActivePhaseContext(sid, ws.cwd, role);
      const effectiveRole = fgPhase?.effectiveRole ?? role;
      const tracker = ws.trackers.get(sid);
      const toolMeta = pi.getAllTools?.().find((t: any) => t?.name === toolName);
      const decision = tracker.checkToolCallAllowed(ws.cwd, effectiveRole, { toolName, input, ...(toolMeta ? { toolMeta } : {}) }, ws.roles);
      if (!decision.block && (MUTATING_HOST_TOOLS as readonly string[]).includes(toolName)) {
        const m = !ws.store.isClosed() ? ws.store.getActiveMandate({ sessionId: sid }) : null;
        if (m) {
          runDomainStagePrepare({
            cwd: ws.cwd,
            scopeText: [m.goal, ...m.constraints, ...m.acceptance].join("\n"),
            baselineSnapshot: tracker.getBaselineSnapshot(ws.cwd),
          });
        }
      }
      return decision.block ? decision : undefined;
    } catch (err) {
      recordDiagnostic("entry:tool_call", "Tool guard failed", { cwd: ctx?.cwd, error: err });
      return undefined;
    }
  });

  for (const type of toolExecutionEvents) {
    pi.on(type, (event: unknown, ctx: any) => {
      try {
        const ws = hub.getWorkspace(ctx);
        if (ws.getActiveRole(ctx)) trackHostToolEvent(ws.trackers.get(sessionKey(ctx)), ws.cwd, type, event);
      } catch (err) {
        recordDiagnostic(`entry:${type}`, "Tool execution tracking failed", { cwd: ctx?.cwd, error: err });
      }
    });
  }

  registerEnhanceTools(pi, hub, fgWorkflow);
  registerEnhanceCommands(pi, hub, {
    pluginLockPath: options.pluginLockPath,
    globalRolesDir: options.globalRolesDir ?? resolveDefaultGlobalRolesDir(),
    builtinRolesDir: options.builtinRolesDir,
    onRoleChanged: (sid) => fgWorkflow.reset(sid),
  });
}

function extractMsgText(msg: any): string {
  if (!msg) return "";
  if (typeof msg === "string") return msg.trim();
  if (typeof msg.content === "string") return msg.content.trim();
  if (Array.isArray(msg.content)) {
    return msg.content.map((p: any) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : "")).filter(Boolean).join("\n").trim();
  }
  return typeof msg.text === "string" ? msg.text.trim() : "";
}

let fgTurnSeq = 0;

function extractLatestUserTurn(event: any, ctx: any, fallbackInputId?: string | null): { turnKey: string; userText: string } | null {
  const direct = extractMsgText(event?.userMessage ?? event?.prompt ?? event?.message);
  const fn = ctx?.sessionManager?.getBranch ?? ctx?.sessionManager?.getEntries;
  let userCount = 0, lastKey = "", lastText = "";
  if (typeof fn === "function") {
    try {
      const entries: any[] = fn.call(ctx.sessionManager) ?? [];
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i], m = e?.type === "message" ? e.message : e;
        if (m?.role === "user" && !m?.customType) {
          userCount += 1;
          lastKey = typeof e?.id === "string" ? e.id : `u-${userCount}`;
          lastText = extractMsgText(m);
        }
      }
    } catch (error) { recordDiagnostic("entry:user_turn", "Failed to inspect session branch for latest user turn", { cwd: ctx?.cwd, error }); }
  }
  // In real OMP 19.4.9, before_agent_start fires before the incoming user prompt is
  // committed to getBranch(). Prefer the fresh incoming prompt when branch still trails it.
  if (direct && (userCount === 0 || lastText !== direct)) {
    return { turnKey: fallbackInputId ? `in-${fallbackInputId}` : `ev-${++fgTurnSeq}`, userText: direct };
  }
  if (userCount > 0) return { turnKey: lastKey, userText: lastText };
  return direct ? { turnKey: fallbackInputId ? `in-${fallbackInputId}` : `ev-${++fgTurnSeq}`, userText: direct } : null;
}

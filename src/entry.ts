import { recordDiagnostic } from "./core/diagnostics.ts";
import { canRoleDispatch, MUTATING_HOST_TOOLS, resolveRoleActiveTools } from "./core/policy.ts";
import {
  modelSupportsVision,
  resolveDefaultGlobalRolesDir,
  resolveModelSpec,
} from "./core/settings.ts";
import { backupProtectedMediaBaselines } from "./flow/media-check.ts";
import type { RoleSessionRunner } from "./flow/orchestrator.ts";
import { reconcileJobs } from "./jobs/runner.ts";
import { isRecursiveExtensionReentry } from "./omp/agent-inheritance.ts";
import { registerEnhanceCommands } from "./omp/commands.ts";
import { isAdvisorAgentCtx } from "./omp/flow-input-sync.ts";
import { adaptOmpHost } from "./omp/host-adapter.ts";
import { createWorkspaceHub } from "./omp/hub.ts";
import { inspectForegroundTurnEnd } from "./omp/session.ts";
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
  const { raw: pi } = adaptOmpHost(rawPi);
  const hub = createWorkspaceHub(pi, options);
  const fgWorkflow = new ForegroundWorkflowController();
  registerRoomMessageRenderer(pi);

  const onSessionLifecycle = async (_ev: any, ctx: any): Promise<void> => {
    try {
      const ws = hub.getWorkspace(ctx);
      await ws.syncSessionLifecycle(ctx);
      if (!isHostSubagentSession(ctx)) hub.replayUndeliveredSettlements(ctx, ws);
    } catch (err) {
      recordDiagnostic("entry:lifecycle", "Session lifecycle sync failed", { cwd: ctx?.cwd, error: err });
    }
  };
  for (const lifecycleEvent of ["session_start", "session_switch", "session_branch", "session_tree"] as const) {
    pi.on(lifecycleEvent, onSessionLifecycle);
  }

  pi.on("session_shutdown", async () => {
    await hub.shutdownAll();
  });

  pi.on("input", (event: any, ctx: any) => {
    try {
      if (isHostSubagentSession(ctx)) return;
      hub.inputSync.onHostUserInput(event, ctx, (c) => {
        const originWs = hub.getWorkspace(c);
        return { originWs, allWorkspaces: hub.hydrateTrackedWorkspaces(originWs, c) };
      });
    } catch (err) {
      recordDiagnostic("entry:input", "Host input hook failed", { cwd: ctx?.cwd, error: err });
    }
  });

  for (const hostEv of ["agent_start", "turn_start", "message_end"] as const) {
    pi.on(hostEv, (event: any, ctx: any) => {
      try {
        if (isHostSubagentSession(ctx)) return;
        const sid = sessionKey(ctx);
        if (hostEv === "agent_start") hub.setForegroundTurnActive(true);
        hub.inputSync.observeHostTurnEvent(sid, hostEv, event, ctx);
      } catch (err) {
        recordDiagnostic(`entry:${hostEv}`, `Host ${hostEv} origin tracking failed`, { cwd: ctx?.cwd, error: err });
      }
    });
  }

  pi.on("before_agent_start", async (event: any, ctx: any) => {
    try {
      const isSub = isHostSubagentSession(ctx);
      if (!isSub) hub.setForegroundTurnActive(true);
      const ws = hub.getWorkspace(ctx);
      if (!isSub && !ws.store.isClosed()) reconcileJobs(ws.store);
      ws.refresh(ctx);
      const sid = sessionKey(ctx);
      await ws.syncActiveRole(ctx);
      if (!isSub) hub.syncGlobalUi(ctx, ws);
      const role = ws.getActiveRole(ctx);
      if (!role) return undefined;

      const tracker = ws.trackers.get(sid);
      const isPureDispatch = canRoleDispatch(role);
      tracker.beginTurn(ws.cwd, true, { skipWorkspaceSnapshot: isPureDispatch });
      const userTurn = extractLatestUserTurn(event, ctx);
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
      const mandate = ws.store.getActiveMandate({ sessionId: sid });
      if (mandate) {
        tracker.recordObservedMandateRev(mandate.id, mandate.rev);
        if (!isPureDispatch) {
          backupProtectedMediaBaselines(ws.cwd, [mandate.goal, ...mandate.constraints, ...mandate.acceptance].join("\n"), tracker.getBaselineSnapshot(ws.cwd));
        }
      }
      const fgPhase = fgWorkflow.getActivePhaseContext(sid, ws.cwd, role, mandate?.goal);
      const effectiveRole = fgPhase?.effectiveRole ?? role;
      const effectiveModel =
        effectiveRole.model && effectiveRole.model !== "inherit" ? resolveModelSpec(effectiveRole.model, ctx, pi) : ctx?.model;
      const hostTools = pi.getAllTools?.();
      const liveActiveTools = ws.baselines.getLiveActiveToolsIfReliable(pi);
      const roleTools = Array.isArray(hostTools) ? resolveRoleActiveTools(effectiveRole, hostTools, "foreground") : undefined;
      const effectiveAvailTools = roleTools && liveActiveTools
        ? roleTools.filter((t) => liveActiveTools.includes(t))
        : roleTools;
      const baseBlock = renderConditioningBlock({
        role: effectiveRole,
        mandate,
        epistemicItems: mandate ? ws.store.listEpistemicItems(mandate.id) : [],
        upstreamHandoff: mandate ? ws.store.getLatestHandoff(mandate.id) : null,
        visionCapable: modelSupportsVision(effectiveModel),
        availableRoles: [...ws.roles.values()],
        ...(effectiveAvailTools ? { availableTools: effectiveAvailTools } : {}),
        ...(canRoleDispatch(effectiveRole)
          ? {
              enabledPacks: ws.settings.enabledPacks,
              trustedPeerRoles: hub.collectTrustedPeerRoles(ws, ctx),
              activeWorkloads: hub.collectActiveWorkloads(),
            }
          : {}),
      });
      const block = fgPhase ? `${baseBlock}\n\n${fgPhase.promptNote}` : baseBlock;
      if (fgPhase && ws.settings.showStatusBar) {
        try { ctx?.ui?.setStatus?.("omp-enhance", `enhance:${role.id} [${fgPhase.badge}]`); } catch {}
      }
      const existing = Array.isArray(event?.systemPrompt) ? event.systemPrompt : event?.systemPrompt ? [event.systemPrompt] : [];
      return { systemPrompt: [...existing, block] };
    } catch (err) {
      recordDiagnostic("entry:before_agent_start", "Conditioning hook failed", { cwd: ctx?.cwd, error: err });
      return undefined;
    }
  });

  pi.on("agent_end", (event: any, ctx: any) => {
    try {
      hub.setForegroundTurnActive(false);
      const ws = hub.getWorkspace(ctx);
      const sid = sessionKey(ctx);
      hub.inputSync.onForegroundTurnEnd(sid, ctx, event);
      if (ws.getActiveRole(ctx)) {
        const tracker = ws.trackers.get(sid);
        const inspected = inspectForegroundTurnEnd(event);
        if (inspected.failedOrAborted || inspected.emptyThinkingOnly || inspected.truncatedLength) {
          tracker.markTurnFailed();
          if (inspected.notice) {
            recordDiagnostic("entry:empty_or_truncated_turn", inspected.notice, { cwd: ws.cwd });
            try { ctx?.ui?.notify?.(`[omp-enhance] ${inspected.notice}`, "warning"); } catch {}
          }
        } else {
          tracker.completeTurn();
        }
      }
      hub.flushPendingWakeups(ctx);
    } catch (err) {
      recordDiagnostic("entry:agent_end", "Agent end hook failed", { cwd: ctx?.cwd, error: err });
    }
  });

  pi.on("tool_call", (event: any, ctx: any) => {
    try {
      const ws = hub.getWorkspace(ctx);
      const sid = sessionKey(ctx);
      const toolName = event?.toolName ?? event?.name ?? "", input = event?.input ?? event?.args;
      const act = typeof input?.action === "string" ? input.action.trim().toLowerCase() : "";
      const readOnlyComp =
        toolName === "enhance_flow_status"
        || (toolName === "enhance_mandate" && (act === "get" || act === "list" || act === "status"))
        || (toolName === "enhance_job" && (act === "list" || act === "tail" || act === "reconcile"));
      if (isAdvisorAgentCtx(ctx) && toolName.startsWith("enhance_") && !readOnlyComp) {
        return {
          block: true,
          reason: `Native Advisor agent is restricted from calling mutating Enhance tool "${toolName}"${act ? ` (action="${act}")` : ""}. Provide advisory feedback to the user/coordinator instead.`,
        };
      }
      if (hub.inputSync.isBtwTurn(sid)) {
        if ((MUTATING_HOST_TOOLS as readonly string[]).includes(toolName) || toolName.startsWith("mcp_") || (toolName.startsWith("enhance_") && !readOnlyComp)) {
          return { block: true, reason: `Read-only /coord btw turn blocked mutating tool "${toolName}"${act ? ` (action="${act}")` : ""}. Answer concisely without modifying files or Flows.` };
        }
      }
      const role = ws.getActiveRole(ctx);
      if (!role) return undefined;
      const fgPhase = fgWorkflow.getActivePhaseContext(sid, ws.cwd, role);
      const effectiveRole = fgPhase?.effectiveRole ?? role;
      const tracker = ws.trackers.get(sid);
      const toolMeta = pi.getAllTools?.().find((t: any) => t?.name === toolName);
      const decision = tracker.checkToolCallAllowed(ws.cwd, effectiveRole, { toolName, input, ...(toolMeta ? { toolMeta } : {}) }, ws.roles);
      if (!decision.block && (MUTATING_HOST_TOOLS as readonly string[]).includes(toolName)) {
        const m = !ws.store.isClosed() ? ws.store.getActiveMandate({ sessionId: sid }) : null;
        if (m) backupProtectedMediaBaselines(ws.cwd, [m.goal, ...m.constraints, ...m.acceptance].join("\n"), tracker.getBaselineSnapshot(ws.cwd));
      }
      return decision.block ? decision : undefined;
    } catch (err) {
      recordDiagnostic("entry:tool_call", "Tool guard failed", { cwd: ctx?.cwd, error: err });
      return undefined;
    }
  });

  pi.on("tool_execution_start", (event: any, ctx: any) => {
    try {
      const ws = hub.getWorkspace(ctx);
      if (!ws.getActiveRole(ctx)) return;
      ws.trackers.get(sessionKey(ctx)).recordToolExecutionStart(
        event?.toolName ?? event?.name ?? "",
        event?.args ?? event?.input,
        event?.toolCallId ?? event?.id,
      );
    } catch (err) {
      recordDiagnostic("entry:tool_execution_start", "Tool execution start tracking failed", { cwd: ctx?.cwd, error: err });
    }
  });

  pi.on("tool_execution_end", (event: any, ctx: any) => {
    try {
      const ws = hub.getWorkspace(ctx);
      if (!ws.getActiveRole(ctx)) return;
      ws.trackers.get(sessionKey(ctx)).recordToolExecutionEnd(ws.cwd, {
        toolCallId: event?.toolCallId ?? event?.id ?? "call", toolName: event?.toolName ?? event?.name ?? "unknown",
        args: event?.args, input: event?.input, result: event?.result, output: event?.output, details: event?.details,
        exitCode: typeof event?.exitCode === "number" ? event.exitCode : undefined,
        isError: Boolean(evHasError(event)),
      });
    } catch (err) {
      recordDiagnostic("entry:tool_execution_end", "Tool execution end tracking failed", { cwd: ctx?.cwd, error: err });
    }
  });

  registerEnhanceTools(pi, hub, fgWorkflow);
  registerEnhanceCommands(pi, hub, {
    globalRolesDir: options.globalRolesDir ?? resolveDefaultGlobalRolesDir(),
    builtinRolesDir: options.builtinRolesDir,
  });
}

function evHasError(event: any): boolean {
  return Boolean(event?.isError ?? event?.result?.isError);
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

function extractLatestUserTurn(event: any, ctx: any): { turnKey: string; userText: string } | null {
  const fn = ctx?.sessionManager?.getBranch ?? ctx?.sessionManager?.getEntries;
  if (typeof fn === "function") {
    try {
      const entries: any[] = fn.call(ctx.sessionManager) ?? [];
      let userCount = 0, lastKey = "", lastText = "";
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i], m = e?.type === "message" ? e.message : e;
        if (m?.role === "user") { userCount += 1; lastKey = typeof e?.id === "string" ? e.id : `u-${userCount}`; lastText = extractMsgText(m); }
      }
      if (userCount > 0) return { turnKey: lastKey, userText: lastText };
    } catch {}
  }
  const direct = extractMsgText(event?.userMessage ?? event?.prompt ?? event?.message);
  return direct ? { turnKey: `ev-${++fgTurnSeq}`, userText: direct } : null;
}

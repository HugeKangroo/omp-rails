import { recordDiagnostic } from "../core/diagnostics.ts";
import { diffSnapshots, snapshotConfigIntegrity } from "../core/fs.ts";
import { appendLoopGuardNotice } from "../core/loop-guard.ts";
import { execReadOnlySandboxedBash } from "../core/sandbox.ts";
import { appendObservationNotice, type ToolResultObservationInput } from "../core/tool-observation.ts";
import { formatFastVerifyFailure, runProjectFastVerifyChecksAsync } from "../flow/fast-verify.ts";
import { trackHostToolEvent, type ToolExecutionEvent } from "./host-adapter.ts";
import { isToolBlock } from "./turn-origin.ts";
import type { HandoffVerdict, ObservedToolCall } from "../core/types.ts";
import { evaluateRoleBoundaryViolations } from "../flow/handoff.ts";
import type { ActiveTurnBindings } from "./session-pool.ts";

export async function enforceStageFastVerify(input: {
  cur: ActiveTurnBindings;
  verdict: HandoffVerdict;
  isConsultation: boolean;
  isProjectTrusted: boolean;
  observedCalls: readonly ObservedToolCall[];
}): Promise<void> {
  const { cur } = input;
  if (cur.boundaryViolations.length > 0) return;
  if (cur.baselineConfigSnap) {
    const cfgDiff = diffSnapshots(cur.baselineConfigSnap, snapshotConfigIntegrity(cur.stepCtx.cwd));
    if (cfgDiff.added.length || cfgDiff.modified.length || cfgDiff.deleted.length) return;
  }
  const outcome = await runProjectFastVerifyChecksAsync({
    cwd: cur.stepCtx.cwd,
    configCwd: cur.stepCtx.projectCwd,
    role: cur.stepCtx.role,
    verdict: input.verdict,
    isConsultation: input.isConsultation,
    isProjectTrusted: input.isProjectTrusted,
    baselineSnapshot: cur.baselineSnap,
    observedCalls: input.observedCalls,
    signal: cur.stepCtx.signal,
    onWarning: (msg) => recordDiagnostic("fast-verify.config", msg, { cwd: cur.stepCtx.cwd }),
  });
  for (const entry of outcome.ran) {
    if (entry.skippedAlreadyVerified) continue;
    cur.childTracker.recordToolExecutionEnd(cur.stepCtx.cwd, {
      toolCallId: `fast-verify-${entry.id}-${Date.now().toString(36)}`,
      toolName: "bash",
      args: { command: entry.command },
      output: entry.outputTail ?? "",
      exitCode: entry.exitCode,
      isError: false,
      stageId: cur.stageId,
    });
  }
  if (!outcome.ok && outcome.failed) {
    throw new Error(formatFastVerifyFailure(outcome.failed));
  }
}

export function handleStageToolResult(
  cur: ActiveTurnBindings,
  event: ToolResultObservationInput,
  onLoopEscalate?: (reason: string, stop?: boolean) => void,
): { content: unknown[] } | undefined {
  const obs = appendObservationNotice(event);
  const decision = cur.loopGuard?.observeToolResult(event);
  let nextContent: unknown[] | undefined = obs?.content;
  if (decision && decision.severity !== "none" && decision.notice) {
    if ((decision.severity === "escalate" || decision.severity === "stop") && decision.reason) {
      onLoopEscalate?.(decision.reason, decision.severity === "stop");
    }
    const base = nextContent ?? (Array.isArray(event?.content) ? event.content : undefined);
    const updated = appendLoopGuardNotice(base, decision.notice);
    if (updated) nextContent = updated;
  }
  return nextContent ? { content: nextContent } : undefined;
}

export function trackStageToolEvent(cur: ActiveTurnBindings, type: ToolExecutionEvent, event: unknown): boolean {
  const observed = trackHostToolEvent(cur.childTracker, cur.stepCtx.cwd, type, event, cur.stageId);
  if (!observed) return false;
  cur.touchActivity();
  if (observed.type === "tool_execution_update") return true;
  const { observer, role, nodeId } = cur.stepCtx;
  if (observed.type === "tool_execution_start") observer?.onToolStart?.(cur.stageId, observed.summary);
  else observer?.onToolEnd?.(cur.stageId, observed.call);
  void observer?.drainPendingSteers?.({ roleId: role.id, nodeId, stageId: cur.stageId, phase: "mid_stage" });
  return true;
}

export function watchBoundaryChanges(bindings: ActiveTurnBindings): void {
  const { childTracker, baselineSnap, baselineConfigSnap, stepCtx } = bindings;
  childTracker.onSnapshotRulesChanged = after => {
    if (!baselineSnap) return;
    const audit = evaluateRoleBoundaryViolations({
      cwd: stepCtx.cwd, role: stepCtx.role, before: baselineSnap, after,
      beforeIntegrity: baselineConfigSnap ?? undefined, observedCalls: childTracker.getObservedCalls(),
      concurrentPeerWritableGlobs: stepCtx.concurrentPeerWritableGlobs,
    });
    bindings.boundaryViolations.push(...audit.violations);
  };
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object";

// Fill gaps in the SDK event stream by call identity, scoped to this stage.
export function collectStageCalls(cur: ActiveTurnBindings, history: unknown): ObservedToolCall[] {
  const messages = Array.isArray(history) ? history.slice(cur.turnStartMessageIndex).filter(record) : [];
  const argsByCallId = new Map<string, unknown>();
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (record(part) && isToolBlock(part) && typeof part.id === "string") argsByCallId.set(part.id, part.arguments ?? part.input ?? part.args);
    }
  }
  for (const m of messages) {
    if (m.role !== "toolResult" || typeof m.toolCallId !== "string" || cur.childTracker.hasObservedCall(m.toolCallId)) continue;
    const timestamp = typeof m.timestamp === "number" ? m.timestamp : typeof m.timestamp === "string" ? Date.parse(m.timestamp) : NaN;
    const endedMs = Number.isFinite(new Date(timestamp).getTime()) ? timestamp : undefined;
    cur.childTracker.recordToolExecutionEnd(cur.stepCtx.cwd, {
      toolCallId: m.toolCallId, toolName: typeof m.toolName === "string" ? m.toolName : "unknown",
      args: m.args ?? m.input ?? argsByCallId.get(m.toolCallId), result: m, output: m.output, details: m.details,
      exitCode: typeof m.exitCode === "number" ? m.exitCode : undefined, isError: m.isError === true, stageId: cur.stageId,
    }, { endedMs });
  }
  return cur.childTracker.getObservedCalls();
}

export function buildReadOnlySandboxedBashTool(
  kit: { obj: (props: Record<string, unknown>, required: string[]) => unknown; str: (desc?: string) => unknown; num: (desc?: string) => unknown },
  getCur: () => ActiveTurnBindings,
  fallbackTempDir: string,
) {
  return {
    name: "bash",
    label: "Read-Only Sandboxed Shell",
    loadMode: "essential",
    description: "Execute a read-only verification command in an OS-sandboxed shell (workspace writes denied; scratch files permitted under $TMPDIR).",
    parameters: kit.obj({ command: kit.str("Shell command to execute read-only"), timeoutSec: kit.num("Optional timeout in seconds") }, ["command"]),
    async execute(toolCallId: string, params: any) {
      const cur = getCur();
      cur.touchActivity();
      const cmd = typeof params?.command === "string" ? params.command : "";
      if (!cmd.trim()) return { content: [{ type: "text", text: "Empty command." }], isError: true };
      trackStageToolEvent(cur, "tool_execution_start", { toolCallId, toolName: "bash", args: params });
      const timeoutMs = typeof params?.timeoutSec === "number" && Number.isFinite(params.timeoutSec)
        ? Math.max(1_000, Math.min(600_000, Math.round(params.timeoutSec * 1000)))
        : 120_000;
      const execRes = await execReadOnlySandboxedBash({
        command: cmd,
        cwd: cur.stepCtx.cwd,
        stageTempDir: cur.stageTempDir ?? fallbackTempDir,
        timeoutMs,
        signal: cur.stepCtx.signal,
      });
      cur.touchActivity();
      const resPayload = {
        content: [{ type: "text", text: execRes.output || `(exit ${execRes.exitCode})` }],
        details: { exitCode: execRes.exitCode, sandboxed: execRes.sandboxed },
        ...(execRes.exitCode !== 0 ? { isError: true } : {}),
      };
      trackStageToolEvent(cur, "tool_execution_end", {
        toolCallId, toolName: "bash", args: params, result: resPayload, output: execRes.output, exitCode: execRes.exitCode,
      });
      return resPayload;
    },
  };
}

export function sanitizeHostError(raw: string): string {
  const redacted = raw.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]").replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-[REDACTED]")
    .replace(/\b(api[_-]?key|token|secret|password|authorization)\s*([=:])\s*([^\s"',;}\]]+)/gi, "$1$2[REDACTED]")
    .replace(/(https?:\/\/)([^/@\s:]+):([^/@\s]+)@/gi, "$1[REDACTED]:[REDACTED]@").replace(/\s+/g, " ").trim();
  return redacted.length > 600 ? `${redacted.slice(0, 599)}…` : redacted;
}

export function extractSessionHostError(session: any, startIndex = 0): string | null {
  const inspectMsg = (m: any): string | null => {
    if (!m || m.stopReason === "aborted") return null;
    const rawErr = (typeof m.errorMessage === "string" && m.errorMessage.trim()) ? m.errorMessage
      : (typeof m.error === "string" && m.error.trim()) ? m.error
      : (typeof m.error?.message === "string" && m.error.message.trim()) ? m.error.message
      : m.stopReason === "error" ? "Model turn terminated with stopReason=error" : null;
    return rawErr ? sanitizeHostError(rawErr) : null;
  };
  const msgs: any[] = Array.isArray(session?.messages) ? session.messages : [];
  const floor = Math.max(0, Math.min(startIndex, msgs.length));
  if (startIndex === 0 && !msgs.some((m) => m?.role === "assistant")) {
    const fromLast = inspectMsg(session?.getLastAssistantMessage?.());
    if (fromLast) return fromLast;
  }
  for (let i = msgs.length - 1; i >= floor; i--) {
    const m = msgs[i];
    if (m?.role === "assistant" || m?.stopReason || m?.errorMessage || m?.error) { const hit = inspectMsg(m); if (hit) return hit; }
  }
  return null;
}

export function countActiveAsyncJobs(session: any, hostCtx?: any): number {
  for (const source of [session, hostCtx]) {
    if (!source) continue;
    const snap = source?.getAsyncJobSnapshot?.();
    if (Array.isArray(snap?.running)) return snap.running.length;
    if (typeof snap?.running === "number" && Number.isFinite(snap.running)) return Math.max(0, snap.running);
    if (typeof snap?.active === "number" && Number.isFinite(snap.active)) return Math.max(0, snap.active);
    const running = source?.asyncJobManager?.getRunningJobs?.();
    if (Array.isArray(running)) return running.length;
  }
  return 0;
}

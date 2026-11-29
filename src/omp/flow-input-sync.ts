import { randomUUID } from "node:crypto";
import type { PendingInputClassification } from "../core/types.ts";
import { PENDING_INPUT_HOLD_PREFIX } from "../flow/board.ts";
import { snapshotFromCheckpoint } from "../flow/state.ts";
import { enrichAuthoritativeFlowPayload, SessionDispatchGuard } from "./flow-delivery.ts";
import { collectNonTerminalFlowCandidates, decorateFlowDeliveryPayload } from "./hub-helpers.ts";
import type { ManagedWorkspace } from "./workspace.ts";

const PURE_PROGRESS_QUERY_RE = /^(?:(?:现在|目前|目前为止|当前|任务|那个|这个)?(?:做到哪(?:儿|里)?了|进度(?:怎么样|如何)?|状态(?:怎么样|如何)?|跑(?:得|的)?怎么样了|好了吗|完了吗|完成(?:了)?吗|还在跑吗|怎么样了)[？?。!！\s]*|(?:status|progress|any\s+update|how(?:'s|\s+is)\s+it\s+going|where\s+are\s+we|done\s+yet)[?.\s!]*)$/i;
const NEGATED_SEPARATE_RE = /(?:不要|别|不用|不必|无需|不是|并非|勿|don['’]?t|do\s+not|not)\s*(?:再)?(?:保留原|保留(?:原来的|原本的|之前的|第一)|另|再|单独|keep\s+(?:the\s+)?(?:original|first|existing)|separate|open\s+a\s+new)/i;
const IN_PLACE_REPLACE_RE = /(?:把这(?:一)?单|把原单|原单直接|就地|(?:改|换)(?:成|为)|replace\s+(?:this|the\s+current)\s+(?:order|task|flow))/i;
const SEPARATE_ORDER_RE = /(?:保留(?:原单|(?:原来的|原本的|之前的|第一(?:个|单))(?:任务|订单|单子?|流程|版本|蓝版|红版)?(?=[，,。；;\s]|$))|原单(?:不变|继续|留着)|(?:另|再)(?:做|开|建|起)一(?:个|单|份)|单独(?:再)?(?:做|开|建)|keep\s+(?:the\s+)?(?:original|first|existing)\s+(?:order|task|flow|one)|separate\s+(?:order|task|flow)|in\s+addition,?\s+(?:make|create|start))/i;

export function classifyBusyUserInput(rawText: string): PendingInputClassification {
  const clean = rawText.trim();
  if (!clean) return "query";
  if (PURE_PROGRESS_QUERY_RE.test(clean)) return "query";
  if (NEGATED_SEPARATE_RE.test(clean) || IN_PLACE_REPLACE_RE.test(clean)) return "pending";
  if (SEPARATE_ORDER_RE.test(clean)) return "separate_order";
  return "pending";
}

export function extractIncomingHostInput(event: any): { text: string; inputId: string } | null {
  const raw = typeof event === "string"
    ? event
    : typeof event?.text === "string"
      ? event.text
      : typeof event?.prompt === "string"
        ? event.prompt
        : typeof event?.content === "string"
          ? event.content
          : typeof event?.message === "string"
            ? event.message
            : typeof event?.message?.text === "string"
              ? event.message.text
              : "";
  const text = raw.trim();
  if (!text) return null;
  const rawId = typeof event?.id === "string" && event.id.trim()
    ? event.id.trim()
    : typeof event?.messageId === "string" && event.messageId.trim()
      ? event.messageId.trim()
      : typeof event?.inputId === "string" && event.inputId.trim()
        ? event.inputId.trim()
        : `uin-${randomUUID()}`;
  return { text, inputId: rawId };
}

export interface SyncWaitHandle {
  sessionId: string;
  flowId: string;
  ws: ManagedWorkspace;
  detach: (payload: Record<string, unknown>) => void;
}

export interface RemoteWatchEntry {
  flowId: string;
  sessionId: string;
  ws: ManagedWorkspace;
  minRev: number;
  timer: ReturnType<typeof setInterval>;
}

export class FlowInputSyncCoordinator {
  readonly dispatchGuard = new SessionDispatchGuard();
  private readonly syncWaitsBySession = new Map<string, SyncWaitHandle>();
  private readonly userTurnKeyBySession = new Map<string, string>();
  private readonly lastInputIdBySession = new Map<string, string>();
  private readonly openInputFlowBySession = new Map<string, { ws: ManagedWorkspace; flowId: string; inputId: string; awaitingNextTurn: boolean }>();
  private readonly remoteWatches = new Map<string, RemoteWatchEntry>();

  setCurrentUserTurn(sessionId: string, turnKey: string): void {
    this.userTurnKeyBySession.set(sessionId, turnKey);
    const open = this.openInputFlowBySession.get(sessionId);
    if (open && open.awaitingNextTurn) open.awaitingNextTurn = false;
  }

  getCurrentUserTurn(sessionId: string): string | null {
    return this.userTurnKeyBySession.get(sessionId) ?? null;
  }

  getLastInputId(sessionId: string): string | null {
    return this.lastInputIdBySession.get(sessionId) ?? null;
  }

  registerSyncWait(handle: SyncWaitHandle): () => void {
    this.syncWaitsBySession.set(handle.sessionId, handle);
    return () => {
      if (this.syncWaitsBySession.get(handle.sessionId) === handle) {
        this.syncWaitsBySession.delete(handle.sessionId);
      }
    };
  }

  onHostUserInput(
    event: any,
    ctx: any,
    resolveWorkspaces: (ctx: any) => { originWs: ManagedWorkspace; allWorkspaces: ManagedWorkspace[] },
  ): void {
    const incoming = extractIncomingHostInput(event);
    if (!incoming) return;
    const { originWs, allWorkspaces } = resolveWorkspaces(ctx);
    const sid = originWs.getSessionId(ctx);
    this.lastInputIdBySession.set(sid, incoming.inputId);

    const activeWait = this.syncWaitsBySession.get(sid);
    const candidates = collectNonTerminalFlowCandidates(allWorkspaces);
    const runningCandidates = candidates.filter((c) => c.status === "running");
    const cls = classifyBusyUserInput(incoming.text);

    // Ambiguous target across multiple active/waiting flows: never mutate silently.
    if (candidates.length > 1) {
      if (activeWait) {
        activeWait.detach({
          detachedOnUserInput: true,
          ambiguous: true,
          inputClassification: "ambiguous",
          flowId: activeWait.flowId,
          cwd: activeWait.ws.cwd,
          status: "running",
          pendingInputId: incoming.inputId,
          pendingUserInput: incoming.text,
          candidates: candidates.map(({ cwd, flowId, status, goal, roleChain }) => ({ cwd, flowId, status, goal, roleChain })),
          actionRequired: "Multiple active/paused Flows exist. Ask ONE brief disambiguation question before modifying any Flow.",
        });
      }
      return;
    }

    const target = activeWait
      ? { ws: activeWait.ws, flowId: activeWait.flowId }
      : runningCandidates.length === 1
        ? { ws: runningCandidates[0]!.ws, flowId: runningCandidates[0]!.flowId }
        : null;
    if (!target) return;

    const cp = !target.ws.store.isClosed() ? target.ws.store.getFlowCheckpoint(target.flowId) : null;
    const mandate = cp && !target.ws.store.isClosed() ? target.ws.store.getMandate(cp.mandateId) : null;

    if (cls === "query" || cls === "separate_order") {
      if (activeWait) {
        activeWait.detach({
          detachedOnUserInput: true,
          inputClassification: cls,
          flowId: target.flowId,
          cwd: target.ws.cwd,
          status: cp?.status ?? "running",
          ...(mandate ? { mandateId: mandate.id, mandateRev: mandate.rev, goal: mandate.goal } : {}),
          pendingInputId: incoming.inputId,
          pendingUserInput: incoming.text,
          actionRequired: cls === "query"
            ? "User is only asking for progress. Report the current Flow status in plain language WITHOUT modifying the mandate or starting a second Flow."
            : "User explicitly requested keeping the original Flow and creating a separate order. Keep this Flow untouched and start a separate Flow for the new order.",
        });
      }
      return;
    }

    // Potential mid-flight revision on the single running Flow: persist pending input & detach sync wait immediately.
    if (!target.ws.store.isClosed()) {
      try {
        target.ws.store.recordPendingFlowInput({
          inputId: incoming.inputId, flowId: target.flowId, sessionId: sid, text: incoming.text, classification: "pending",
        });
        this.openInputFlowBySession.set(sid, { ws: target.ws, flowId: target.flowId, inputId: incoming.inputId, awaitingNextTurn: Boolean(activeWait) });
      } catch {}
    }

    if (activeWait) {
      activeWait.detach({
        detachedOnUserInput: true,
        inputClassification: "pending",
        flowId: target.flowId,
        cwd: target.ws.cwd,
        status: cp?.status ?? "running",
        ...(mandate ? { mandateId: mandate.id, mandateRev: mandate.rev, goal: mandate.goal } : {}),
        pendingInputId: incoming.inputId,
        pendingUserInput: incoming.text,
        actionRequired: `A new user message arrived while Flow "${target.flowId}" is running: "${incoming.text}". Do NOT start a second Flow for a revision. Immediately call enhance_flow(action="steer", flowId="${target.flowId}", requestId="${incoming.inputId}", message=..., goal=..., acceptance=[...], nonGoals=[...], wait=true) to revise the existing Flow in place (or answer directly if it is only a progress question).`,
      });
    }
  }

  onForegroundTurnEnd(sessionId: string, ctx?: any): void {
    const open = this.openInputFlowBySession.get(sessionId);
    if (!open || open.awaitingNextTurn) return;
    this.openInputFlowBySession.delete(sessionId);
    if (!open.ws.store.isClosed()) {
      try {
        open.ws.store.resolvePendingFlowInput(open.flowId, { inputId: open.inputId, classification: "query", status: "resolved" });
        if (open.ws.store.listOpenPendingFlowInputs(open.flowId).length === 0) {
          const cp = open.ws.store.getFlowCheckpoint(open.flowId);
          if (cp?.status === "interrupted" && snapshotFromCheckpoint(cp, open.ws.cwd).reason?.startsWith(PENDING_INPUT_HOLD_PREFIX)) {
            void open.ws.resumeManagedFlow(ctx ?? { cwd: open.ws.cwd, hasUI: false }, Boolean(ctx?.hasUI), undefined, open.ws, open.flowId).catch(() => {});
          }
        }
      } catch {}
    }
  }

  watchRemoteFlowSettlement(input: {
    ws: ManagedWorkspace;
    flowId: string;
    sessionId: string;
    minRev: number;
    onSettled: (reportPayload: { flowId: string; settlementKey: string; report: string; mandateRev: number }) => void;
    buildReport: (ws: ManagedWorkspace, flowId: string) => { settlementKey: string; report: string; mandateRev: number } | null;
  }): void {
    const key = `${input.sessionId}::${input.flowId}`;
    const prev = this.remoteWatches.get(key);
    if (prev) { clearInterval(prev.timer); this.remoteWatches.delete(key); }
    const timer = setInterval(() => {
      if (input.ws.store.isClosed()) { clearInterval(timer); this.remoteWatches.delete(key); return; }
      const cp = input.ws.store.getFlowCheckpoint(input.flowId);
      if (!cp || cp.status === "running") return;
      const mandate = input.ws.store.getMandate(cp.mandateId);
      if (mandate && mandate.rev < input.minRev) return;
      clearInterval(timer);
      this.remoteWatches.delete(key);
      const built = input.buildReport(input.ws, input.flowId);
      if (built) input.onSettled({ flowId: input.flowId, ...built });
    }, 400);
    timer.unref?.();
    this.remoteWatches.set(key, { flowId: input.flowId, sessionId: input.sessionId, ws: input.ws, minRev: input.minRev, timer });
  }

  disposeAll(): void {
    for (const w of this.remoteWatches.values()) clearInterval(w.timer);
    this.remoteWatches.clear();
    this.syncWaitsBySession.clear();
  }
}

export async function waitForFlowSettlement(
  ws: ManagedWorkspace,
  flowId: string,
  opts: { minRev?: number; timeoutMs?: number; signal?: AbortSignal; initialMandateRev?: number; initialGoal?: string } = {},
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + (opts.timeoutMs ?? 180_000);
  while (Date.now() < deadline) {
    if (opts.signal?.aborted) break;
    if (ws.store.isClosed()) break;
    const cp = ws.store.getFlowCheckpoint(flowId);
    if (cp && cp.status !== "running") {
      const mandate = ws.store.getMandate(cp.mandateId);
      if (!opts.minRev || !mandate || mandate.rev >= opts.minRev) {
        const snap = snapshotFromCheckpoint(cp, ws.cwd);
        const finalEnvelope = cp.lastHandoffId ? ws.store.getHandoff(cp.lastHandoffId) : null;
        return enrichAuthoritativeFlowPayload(
          ws,
          decorateFlowDeliveryPayload({ cwd: ws.cwd, ...snap, finalEnvelope }),
          { flowId, mandateId: cp.mandateId, initialMandateRev: opts.initialMandateRev, initialGoal: opts.initialGoal },
        );
      }
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  const cp = !ws.store.isClosed() ? ws.store.getFlowCheckpoint(flowId) : null;
  const snap = cp ? snapshotFromCheckpoint(cp, ws.cwd) : ws.room.getSnapshot();
  return enrichAuthoritativeFlowPayload(ws, { cwd: ws.cwd, ...snap, waitTimedOut: true }, { flowId });
}

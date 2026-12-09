import { reserveSyncResult } from "./settlement-receipts.ts";
import { randomUUID } from "node:crypto";
import { recordDiagnostic } from "../core/diagnostics.ts";
import { projectDeadCheckpointAsInterrupted } from "../core/store.ts";
import { currentSettlement, historicalSettlementReport, OUTBOX_SETTLEABLE_STATUSES } from "../core/store-outbox.ts";
import type { PendingInputClassification } from "../core/types.ts";
import { PENDING_INPUT_HOLD_PREFIX } from "../flow/board.ts";
import { snapshotFromCheckpoint } from "../flow/state.ts";
import { enrichAuthoritativeFlowPayload, SessionDispatchGuard } from "./flow-delivery.ts";
import { collectNonTerminalFlowCandidates, decorateFlowDeliveryPayload } from "./hub-helpers.ts";
import type { ManagedWorkspace } from "./workspace.ts";
import { inspectForegroundTurnEnd } from "./turn-inspection.ts";
import { ForegroundTurns, hostMessages, visibleText } from "./turn-origin.ts";
export {
  detectNonHumanTurnOrigin, isAdvisorAgentCtx, isHostAutoRetryTail, sliceMessagesAfterLastUser,
  type ForegroundTurnKind, type NonHumanTurnOrigin,
} from "./turn-origin.ts";

const PURE_PROGRESS_QUERY_RE = /^(?:(?:现在|目前|目前为止|当前|任务|那个|这个)?(?:做到哪(?:儿|里)?了|进度(?:怎么样|如何)?|状态(?:怎么样|如何)?|跑(?:得|的)?怎么样了|好了吗|完了吗|完成(?:了)?吗|还在跑吗|怎么样了)[？?。!！\s]*|(?:status|progress|any\s+update|how(?:'s|\s+is)\s+it\s+going|where\s+are\s+we|done\s+yet)[?.\s!]*)$/i;
const EXPLANATORY_QUERY_RE = /(?:^(?:(?:你|你们|当前|现在|这里|刚才|这个|为什么|为啥|为何|怎么|什么|哪个|哪几个|用了|用的是|是用|是不是|有没有|能否说明).{0,60}[？?]|(?:why|what|which|how)\s+(?:model|tool|approach|did\s+you|are\s+you|isn't|aren't|not)\b[^.!]{0,80}\??)$)/i;
const ACTION_OR_MUTATION_RE = /(?:改成|换成|改为|换为|改用|换用|改一下|换一下|停掉|暂停|先停|别往下|取消|算了|(?<!为什么|为啥|为何)(?:不要|别用|不用)|避开|加上|补充|参考|注意|保留原|另(?:做|开|建)|change\s+to|switch\s+to|replace|stop|pause|cancel|abort|don['’]?t\s+use|avoid|instead\s+of|use\s+.+\s+instead)/i;
const PAUSE_INTENT_RE = /^(?:先(?:停一下|暂停|别往下(?:跑|做|生成|执行)了?)|暂停(?:一下|当前(?:任务|流程))?|等(?:一下|会儿?)[，,。\s]*(?:先)?(?:别往下|我(?:先)?看)|hold\s+on|pause(?:\s+(?:this|the)\s+(?:flow|task))?)[？?。!！\s]*$/i;
const CANCEL_INTENT_RE = /^(?:(?:算了[，,\s]*)?(?:取消|彻底停掉|终止)(?:这个|当前)?(?:任务|流程|吧)?|不要(?:做了|继续了|再跑了)|cancel(?:\s+(?:this|the)\s+(?:flow|task))?|abort(?:\s+(?:this|the)\s+(?:flow|task))?)[？?。!！\s]*$/i;

const READONLY_SLASH_CMD_RE = /^\/(?:flow(?:\s+(?:status|hub|room|monitor|(?:trail|diff)(?:\s+\S+)?|(?:logs|transcript)(?:\s+\S+){0,2}))?|coord\s+(?:status|btw(?:\s+[\s\S]*)?|skill(?:\s+list)?)|role(?:\s+(?:list|studio|show(?:\s+\S*)?))?|hub|jobs|todo|btw(?:\s+[\s\S]*)?|skills|help|status)\s*$/i;
const LOCAL_HOST_CMD_RE = new RegExp(
  "^(?:!|\\/(?:flow|coord|role|pause|hub|jobs|todo|btw|skills|help|status|model|models|thinking|compact|clear|new|reset|resume|"
  + "session|sessions|tree|branch|fork|switch|settings|config|theme|hotkeys|keybindings|login|logout|auth|plugin|plugins|mcp|lsp|"
  + "memory|export|share|copy|reload|quit|exit|cost|usage|stats|context|doctor|permissions|trust|debug|version|about)(?:\\s|$))",
  "i",
);

export function isReadOnlySlashCommand(rawText: string): boolean {
  return READONLY_SLASH_CMD_RE.test(rawText.trim());
}

export function isLocalHostCommand(rawText: string): boolean {
  const clean = rawText.trim();
  return READONLY_SLASH_CMD_RE.test(clean) || LOCAL_HOST_CMD_RE.test(clean);
}

export function classifyBusyUserInput(rawText: string): PendingInputClassification {
  const clean = rawText.trim();
  if (!clean) return "query";
  if (isReadOnlySlashCommand(clean)) return "query";
  if (PURE_PROGRESS_QUERY_RE.test(clean)) return "query";
  if (PAUSE_INTENT_RE.test(clean)) return "pause";
  if (CANCEL_INTENT_RE.test(clean)) return "cancel";
  if (EXPLANATORY_QUERY_RE.test(clean) && !ACTION_OR_MUTATION_RE.test(clean)) return "query";
  return "pending";
}

export function extractIncomingHostInput(event: any): { text: string; inputId: string } | null {
  const raw = typeof event === "string" ? event : typeof event?.text === "string" ? event.text : typeof event?.prompt === "string" ? event.prompt
    : typeof event?.content === "string" ? event.content : typeof event?.message === "string" ? event.message : typeof event?.message?.text === "string" ? event.message.text : "";
  const text = raw.trim();
  if (!text) return null;
  const rawId = (typeof event?.id === "string" && event.id.trim()) ? event.id.trim()
    : (typeof event?.messageId === "string" && event.messageId.trim()) ? event.messageId.trim()
    : (typeof event?.inputId === "string" && event.inputId.trim()) ? event.inputId.trim() : `uin-${randomUUID()}`;
  return { text, inputId: rawId };
}
export interface SyncWaitHandle { sessionId: string; flowId: string; ws: ManagedWorkspace; detach: (payload: Record<string, unknown>) => void; }
export type RegisterSyncWait = (handle: Pick<SyncWaitHandle, "flowId" | "detach">) => () => void;

export function openSyncWait(flowId: string, register: RegisterSyncWait, onDetach?: () => void) {
  const input = Promise.withResolvers<Record<string, unknown>>();
  let state: "waiting" | "detached" | "returning" = "waiting";
  const unregister = register({ flowId, detach(payload) {
    if (state !== "waiting") return;
    state = "detached";
    onDetach?.();
    input.resolve(payload);
  } });
  const finish = () => {
    if (state === "waiting") state = "returning";
    return state === "detached";
  };
  return {
    finish, get detached() { return state === "detached"; },
    wait<T>(task: Promise<T>) { return Promise.race([task, input.promise]).finally(unregister); },
  };
}
export interface RemoteWatchEntry { flowId: string; sessionId: string; ws: ManagedWorkspace; minRev: number; timer: ReturnType<typeof setInterval>; }

interface OpenPendingInput {
  originWs: ManagedWorkspace;
  ws: ManagedWorkspace;
  flowId: string;
  inputId: string;
  text: string;
  phase: "queued" | "starting" | "bound" | "clarifying";
}

export class FlowInputSyncCoordinator {
  readonly dispatchGuard = new SessionDispatchGuard();
  private readonly syncWaitsBySession = new Map<string, Set<SyncWaitHandle>>();
  private readonly userTurnKeyBySession = new Map<string, string>();
  private readonly userTextBySession = new Map<string, string>();
  private readonly lastInputBySession = new Map<string, { inputId: string; text: string }>();
  private readonly openInputsBySession = new Map<string, OpenPendingInput[]>();
  private readonly remoteWatches = new Map<string, RemoteWatchEntry>();
  private readonly turns = new ForegroundTurns();

  isBtwTurn(sessionId: string): boolean { return this.turns.isBtwTurn(sessionId); }
  getBoundUserReply(sessionId: string) { return this.turns.currentReply(sessionId); }
  getNonHumanTurnOrigin(sessionId: string, ctx?: any) { return this.turns.origin(sessionId, ctx); }

  private bindInput(sessionId: string, text: string, phase: "starting" | "bound"): string | undefined {
    const queue = this.openInputsBySession.get(sessionId);
    const first = queue?.find((p) => (p.phase === "queued" || p.phase === "starting") && p.text === text);
    if (!first || !queue) return undefined;
    for (const item of queue) {
      if (item.inputId === first.inputId && (item.phase === "queued" || item.phase === "starting")) item.phase = phase;
    }
    return first.inputId;
  }

  getBoundInputId(sessionId: string): string | undefined {
    const id = this.turns.currentInputId(sessionId);
    return this.openInputsBySession.get(sessionId)?.find((p) => p.inputId === id && (p.phase === "starting" || p.phase === "bound"))?.inputId;
  }

  resolveClarifyingInputs(sessionId: string, flowId: string, classification: PendingInputClassification): number {
    const queue = this.openInputsBySession.get(sessionId);
    if (!queue?.length) return 0;
    let resolved = 0;
    const kept: OpenPendingInput[] = [];
    for (const item of queue) {
      if (item.phase === "clarifying" && item.flowId === flowId && !item.ws.store.isClosed()) {
        if (item.ws.store.resolvePendingFlowInput(flowId, { inputId: item.inputId, sessionId, classification })) resolved += 1;
        continue;
      }
      kept.push(item);
    }
    if (kept.length) this.openInputsBySession.set(sessionId, kept);
    else this.openInputsBySession.delete(sessionId);
    return resolved;
  }

  markForegroundTurnStart(sessionId: string, opts: { event?: any; ctx?: any; userTurnKey?: string | null }): void {
    const incoming = this.lastInputBySession.get(sessionId);
    const last = hostMessages(opts.event?.messages).at(-1);
    const direct = opts.event?.userMessage ?? opts.event?.prompt ?? (last?.role === "user" ? last : undefined);
    const text = typeof direct === "string" ? direct.trim() : visibleText(direct);
    this.turns.start(sessionId, opts.event, opts.ctx, {
      prompt: text, inputId: this.bindInput(sessionId, text, "starting") ?? (incoming?.text === text ? incoming.inputId : undefined),
    });
  }
  observeHostTurnEvent(sessionId: string, eventName: "agent_start" | "turn_start" | "message_end", event: any, ctx?: any): void {
    if (eventName !== "message_end") return this.turns.start(sessionId, event, ctx);
    const message = hostMessages([event])[0];
    const text = message?.role === "user" ? visibleText(message) : undefined;
    const incoming = this.lastInputBySession.get(sessionId);
    const bound = text ? this.bindInput(sessionId, text, "bound") : undefined;
    this.turns.message(sessionId, event, ctx, bound ?? (incoming && incoming.text === text ? incoming.inputId : undefined));
  }

  setCurrentUserTurn(sessionId: string, turnKey: string, userText?: string): void {
    this.userTurnKeyBySession.set(sessionId, turnKey);
    if (userText?.trim()) this.userTextBySession.set(sessionId, userText.trim());
  }
  getCurrentUserTurn(sessionId: string): string | null { return this.userTurnKeyBySession.get(sessionId) ?? null; }
  getCurrentUserText(sessionId: string): string | null { return this.userTextBySession.get(sessionId) ?? null; }
  getLastInputId(sessionId: string): string | null { return this.lastInputBySession.get(sessionId)?.inputId ?? null; }
  registerSyncWait(handle: SyncWaitHandle): () => void {
    const waits = this.syncWaitsBySession.get(handle.sessionId) ?? new Set<SyncWaitHandle>();
    waits.add(handle);
    this.syncWaitsBySession.set(handle.sessionId, waits);
    return () => {
      waits.delete(handle);
      if (!waits.size && this.syncWaitsBySession.get(handle.sessionId) === waits) this.syncWaitsBySession.delete(handle.sessionId);
    };
  }

  hasSyncWait(sessionId: string, ws: ManagedWorkspace, flowId: string): boolean {
    return [...(this.syncWaitsBySession.get(sessionId) ?? [])].some(wait => wait.ws === ws && wait.flowId === flowId);
  }

  onHostUserInput(
    event: any,
    ctx: any,
    resolveWorkspaces: (ctx: any) => { originWs: ManagedWorkspace; allWorkspaces: ManagedWorkspace[] },
  ): void {
    const incoming = extractIncomingHostInput(event);
    if (!incoming || isLocalHostCommand(incoming.text)) return;
    const { originWs, allWorkspaces } = resolveWorkspaces(ctx);
    const sid = originWs.getSessionId(ctx);
    this.lastInputBySession.set(sid, incoming);
    this.userTextBySession.set(sid, incoming.text);

    const waits = [...(this.syncWaitsBySession.get(sid) ?? [])];
    const activeWait = waits[0];
    const candidates = collectNonTerminalFlowCandidates(allWorkspaces);
    const runningCandidates = candidates.filter((c) => c.status === "running");
    const activeCandidates = candidates.filter((c) => c.status === "running" || c.status === "waiting_input");
    const cls = classifyBusyUserInput(incoming.text);

    const holdRunningTarget = (flowTarget: { ws: ManagedWorkspace; flowId: string }): void => {
      if (flowTarget.ws.store.isClosed()) return;
      try {
        const saved = flowTarget.ws.store.recordPendingFlowInput({
          inputId: incoming.inputId, flowId: flowTarget.flowId, sessionId: sid, text: incoming.text, classification: cls,
        });
        if (saved?.status === "pending") {
          const queue = this.openInputsBySession.get(sid) ?? [];
          if (!queue.some((p) => p.inputId === saved.inputId && p.flowId === flowTarget.flowId)) {
            queue.push({ ...flowTarget, originWs, inputId: saved.inputId, text: saved.text, phase: "queued" });
          }
          this.openInputsBySession.set(sid, queue);
        } else if (!saved) throw new Error("No matching Flow checkpoint for incoming input");
      } catch (error) {
        recordDiagnostic("input:record", "未能持久化插话，无法保证交付已暂停。", { cwd: flowTarget.ws.cwd, error });
        ctx?.ui?.notify?.("插话保存失败，无法保证交付已暂停。请检查任务状态并重试。", "warning");
      }
    };

    // Ambiguous target across multiple active/waiting flows: hold every running Flow so none lands stale output while disambiguating.
    if (activeCandidates.length > 1) {
      if (cls !== "query" && cls !== "separate_order") {
        for (const runCand of runningCandidates) holdRunningTarget({ ws: runCand.ws, flowId: runCand.flowId });
      }
      for (const activeWait of waits) {
        activeWait.detach({
          detachedOnUserInput: true, ambiguous: true, inputClassification: "ambiguous", flowId: activeWait.flowId, cwd: activeWait.ws.cwd, status: "running",
          pendingInputId: incoming.inputId, pendingUserInput: incoming.text,
          candidates: activeCandidates.map(({ cwd, flowId, status, goal, roleChain }) => ({ cwd, flowId, status, goal, roleChain })),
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
      for (const activeWait of waits) {
        activeWait.detach({
          detachedOnUserInput: true, inputClassification: cls, flowId: target.flowId, cwd: target.ws.cwd, status: cp?.status ?? "running",
          ...(mandate ? { mandateId: mandate.id, mandateRev: mandate.rev, goal: mandate.goal } : {}),
          pendingInputId: incoming.inputId, pendingUserInput: incoming.text,
          actionRequired: cls === "query"
            ? "User is asking a progress or explanatory question. Answer directly in plain language (note that the background Flow continues untouched) WITHOUT modifying the mandate or starting a second Flow."
            : "This OMP window keeps 1 active Flow at a time. Leave the running Flow untouched and ask the user whether to "
              + "finish/pause/cancel it first, or open a separate OMP window/tab for the new unrelated task.",
        });
      }
      return;
    }

    // Potential mid-flight interruption (supplement / revise / pause / cancel / ambiguous): hold premature completion until adjudicated.
    holdRunningTarget(target);

    if (activeWait) {
      const guidance = cls === "pause"
        ? `User asked to pause Flow "${target.flowId}": "${incoming.text}". Call enhance_flow_control(action="pause", flowId="${target.flowId}", message=...) to halt safely while keeping checkpoints & partial artifacts resumable, and acknowledge in 1 line.`
        : cls === "cancel"
          ? `User asked to cancel Flow "${target.flowId}": "${incoming.text}". Call enhance_flow_control(action="cancel", flowId="${target.flowId}") and acknowledge in 1 line.`
          : `New user message arrived while Flow "${target.flowId}" is running: "${incoming.text}". Classify the interruption cleanly before acting (always open your reply with a 1-line acknowledgment of how you handled it): `
            + `(1) Additive info/hint/reference (same goal) -> enhance_flow_steer(steerMode="supplement", flowId="${target.flowId}", requestId="${incoming.inputId}", message=...); `
            + `(2) Direction pivot / changed goal or acceptance -> enhance_flow_steer(steerMode="revise", flowId="${target.flowId}", requestId="${incoming.inputId}", message=..., goal=..., acceptance=[...], nonGoals=[...]); `
            + `(3) Soft pause / cancel -> enhance_flow_control(action="pause"|"cancel", flowId="${target.flowId}"); `
            + `(4) Pure question -> answer directly (auto-releases hold); `
            + `(5) Genuinely ambiguous -> do NOT mutate; ask ONE concise disambiguation question with 2-3 short options.`;
      for (const wait of waits) wait.detach({
        detachedOnUserInput: true, inputClassification: cls, flowId: target.flowId, cwd: target.ws.cwd, status: cp?.status ?? "running",
        ...(mandate ? { mandateId: mandate.id, mandateRev: mandate.rev, goal: mandate.goal } : {}),
        pendingInputId: incoming.inputId, pendingUserInput: incoming.text, actionRequired: guidance,
      });
    }
  }

  onForegroundTurnEnd(sessionId: string, ctx?: any, event?: any) {
    const inspected = inspectForegroundTurnEnd(event);
    const currentId = this.getBoundInputId(sessionId);
    const origin = this.turns.end(sessionId, event, ctx);
    const queue = this.openInputsBySession.get(sessionId);
    if (!queue || origin === "retry") return inspected;

    // OMP may consume several queued user messages in one agent run. Associate each
    // bound input with its own answer, never a later answer following an empty attempt.
    const answers = new Map<string, typeof inspected>();
    const bound = queue.filter((p) => p.phase === "starting" || p.phase === "bound").reverse();
    const collectAnswers = (messages: any[], fromEvent: boolean) => {
      const unmatched = [...bound];
      let end = messages.length;
      for (let i = messages.length - 1; i >= 0 && unmatched.length; i--) {
        if (messages[i].role !== "user") continue;
        const text = visibleText(messages[i]);
        const index = unmatched.findIndex((p) => p.text === text);
        if (index >= 0) {
          const item = unmatched.splice(index, 1)[0]!;
          if (!answers.has(item.inputId)) answers.set(item.inputId, fromEvent && end === messages.length
            ? inspected : inspectForegroundTurnEnd({ messages: messages.slice(i, end) }));
        }
        end = i;
      }
    };
    const delta = hostMessages(event?.messages);
    collectAnswers(delta, true);
    // A user-less delta belongs only to the current user, who may have no hold. Older items
    // need their own branch evidence, even if the final reply was visible.
    if (!delta.some((m) => m.role === "user") && currentId) answers.set(currentId, inspected);
    if (answers.size < bound.length) collectAnswers(hostMessages(ctx?.sessionManager?.getBranch?.()), false);
    const turnCleanAnswer = origin === "human" && inspected.hasVisibleText && !inspected.failedOrAborted && !inspected.truncatedLength && !inspected.unfulfilledAction && !inspected.asksClarification;
    const retained: OpenPendingInput[] = queue.filter((p) => p.phase === "queued");
    for (const item of queue) {
      if (item.phase === "queued" || item.ws.store.isClosed()) continue;
      const { ws, flowId, inputId } = item;
      const isClarifying = item.phase === "clarifying";
      const answer = isClarifying ? undefined : answers.get(inputId);
      try {
        const pending = ws.store.listOpenPendingFlowInputs(flowId).find((p) => p.inputId === inputId && p.sessionId === sessionId);
        if (!pending) continue;
        if (!isClarifying && origin === "human" && answer?.asksClarification && pending.classification === "pending") {
          item.phase = "clarifying"; retained.push(item);
          recordDiagnostic("input:clarification_hold", `Flow ${flowId} kept pending input ${inputId} open while awaiting user clarification.`, { cwd: ws.cwd });
          continue;
        }
        const canResolve = isClarifying
          ? (turnCleanAnswer && !inspected.hasFlowMutation)
          : (origin === "human" && Boolean(answer?.hasVisibleText) && !answer?.failedOrAborted
            && !answer?.truncatedLength && !answer?.hasFlowMutation && !answer?.unfulfilledAction && !answer?.asksClarification);
        if (!canResolve || !ws.store.resolvePendingFlowInput(flowId, { inputId, sessionId, classification: "query" })) {
          if (isClarifying) { retained.push(item); continue; }
          const action = pending.classification === "pause" || pending.classification === "cancel" ? `尚未确认 ${pending.classification} 已执行` : "未收到可确认的答复或执行结果";
          const message = `${answer?.stoppedWithoutTools ? "本轮未执行工具调用。" : ""}Flow ${flowId} 的插话仍待处理（${action}）。已保留交付，需继续处理或重试。`;
          recordDiagnostic("input:held", message, { cwd: ws.cwd });
          item.originWs.emitMessage(ctx, message);
          if (answer === inspected && answer.unfulfilledAction) inspected.notice = undefined;
          continue;
        }
        if (ws.store.listOpenPendingFlowInputs(flowId).length) continue;
        const cp = ws.store.getFlowCheckpoint(flowId);
        if (cp?.status === "interrupted" && snapshotFromCheckpoint(cp, ws.cwd).reason?.startsWith(PENDING_INPUT_HOLD_PREFIX)) {
          void ws.resumeManagedFlow(ctx ?? { cwd: ws.cwd, hasUI: false }, Boolean(ctx?.hasUI), undefined, item.originWs, flowId).catch((error) => {
            const message = `待判输入已处理，恢复交付失败。请稍后继续。\n${String(error)}`;
            recordDiagnostic("input:resume", message, { cwd: ws.cwd, error });
            item.originWs.emitMessage(ctx, message);
          });
        }
      } catch (error) {
        if (isClarifying) retained.push(item);
        recordDiagnostic("input:settle", "未能确认待判输入处理结果。", { cwd: ws.cwd, error });
      }
    }
    if (retained.length) this.openInputsBySession.set(sessionId, retained);
    else this.openInputsBySession.delete(sessionId);
    return inspected;
  }

  watchRemoteFlowSettlement(input: {
    ws: ManagedWorkspace;
    flowId: string;
    sessionId: string;
    minRev: number;
    onSettled: (reportPayload: { flowId: string; settlementKey: string; report: string; mandateRev: number }) => boolean | void;
    buildReport: (ws: ManagedWorkspace, flowId: string) => { settlementKey: string; report: string; mandateRev: number } | null;
  }): void {
    const key = `${input.sessionId}::${input.flowId}`;
    const prev = this.remoteWatches.get(key);
    if (prev) { clearInterval(prev.timer); this.remoteWatches.delete(key); }
    let emptyTicks = 0, staleRevTicks = 0;
    const startedAt = Date.now(), MAX_REMOTE_WATCH_MS = 30 * 60 * 1000;
    const stop = () => { clearInterval(timer); this.remoteWatches.delete(key); };
    const timer = setInterval(() => {
      if (input.ws.store.isClosed() || Date.now() - startedAt > MAX_REMOTE_WATCH_MS) { stop(); return; }
      const rawCp = input.ws.store.getFlowCheckpoint(input.flowId);
      if (!rawCp) { if (++emptyTicks >= 6) stop(); return; }
      const cp = rawCp.status === "running" ? projectDeadCheckpointAsInterrupted(rawCp) : rawCp;
      if (cp.status === "running") return;
      const mandate = input.ws.store.getMandate(cp.mandateId);
      if (mandate && mandate.rev < input.minRev) {
        if (++staleRevTicks >= 25) stop();
        return;
      }
      const built = input.buildReport(input.ws, input.flowId);
      const handled = built ? input.onSettled({ flowId: input.flowId, ...built }) : false;
      if (handled !== false || ++emptyTicks >= 6) stop();
    }, 200);
    timer.unref?.();
    this.remoteWatches.set(key, { flowId: input.flowId, sessionId: input.sessionId, ws: input.ws, minRev: input.minRev, timer });
  }

  disposeAll(): void {
    for (const w of this.remoteWatches.values()) clearInterval(w.timer);
    this.remoteWatches.clear();
    this.syncWaitsBySession.clear();
    this.openInputsBySession.clear();
    this.turns.clear();
    this.lastInputBySession.clear();
    this.userTurnKeyBySession.clear();
    this.userTextBySession.clear();
  }
}

export async function waitForFlowSettlement(
  ws: ManagedWorkspace,
  flowId: string,
  opts: {
    minRev?: number; timeoutMs?: number; signal?: AbortSignal; initialMandateRev?: number; initialGoal?: string;
    sessionId: string; runToken?: string | null; registerSyncWait: RegisterSyncWait; delivery?: Promise<unknown>;
  },
): Promise<Record<string, unknown>> {
  const receipt = ws.store.settlementWait(flowId, opts.sessionId, opts.runToken ?? null);
  const subscribed = opts.delivery ? opts.delivery.then(() => receipt.subscribe()) : receipt.subscribe();
  let detached = false;
  const waiting = openSyncWait(flowId, opts.registerSyncWait, () => { detached = true; });
  const poll = async () => {
    await subscribed;
    const deadline = Date.now() + (opts.timeoutMs ?? 180_000);
    while (Date.now() < deadline) {
      if (detached) return {};
      if (opts.signal?.aborted) break;
      if (ws.store.isClosed()) break;
      const cp = ws.store.getFlowCheckpoint(flowId);
      const observed = receipt.event();
      const snap = cp && snapshotFromCheckpoint(cp, ws.cwd);
      const reserve = () => {
        if (waiting.finish() || !observed) return;
        const delivery = reserveSyncResult(ws.store, ws.cwd, flowId, observed.settlementKey, opts.sessionId);
        if (delivery.syncReceipt && !currentSettlement(ws.store.getFlowCheckpoint(flowId), observed)) {
          return { ...delivery, cwd: ws.cwd, flowId, deliveryState: "settlement_report", settlementReport: historicalSettlementReport(flowId, observed) };
        }
        return delivery;
      };
      if (observed && !currentSettlement(cp, observed)) {
        const delivery = reserve();
        if (delivery?.deliveryState) return delivery;
        return { ...delivery, cwd: ws.cwd, flowId, deliveryState: "settlement_report", settlementKey: observed.settlementKey,
          settlementReport: historicalSettlementReport(flowId, observed) };
      }
      const differentRun = cp?.status === "running" ? cp.leaseToken !== opts.runToken
        : Boolean(cp?.settledEventKey && OUTBOX_SETTLEABLE_STATUSES.has(cp.status));
      if (opts.runToken && !observed && differentRun) {
        waiting.finish();
        return { cwd: ws.cwd, flowId, waitSuperseded: true, reason: "The observed run ended without a settlement report before another run took over." };
      }
      if (cp && snap && cp.status !== "running") {
        const mandate = ws.store.getMandate(cp.mandateId);
        if (!opts.minRev || !mandate || mandate.rev >= opts.minRev) {
          const finalEnvelope = cp.lastHandoffId ? ws.store.getHandoff(cp.lastHandoffId) : null;
          const result = enrichAuthoritativeFlowPayload(
            ws,
            decorateFlowDeliveryPayload({
              cwd: ws.cwd, ...snap, finalEnvelope, ...(cp.status === "waiting_input" && cp.waitingQuestionKey ? { questionKey: cp.waitingQuestionKey } : {}),
            }),
            { flowId, mandateId: cp.mandateId, initialMandateRev: opts.initialMandateRev, initialGoal: opts.initialGoal },
          );
          const delivery = reserve();
          return delivery?.deliveryState ? delivery : { ...result, ...delivery };
        }
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    const cp = !ws.store.isClosed() ? ws.store.getFlowCheckpoint(flowId) : null;
    const snap = cp ? snapshotFromCheckpoint(cp, ws.cwd) : ws.room.getSnapshot();
    return enrichAuthoritativeFlowPayload(ws, { cwd: ws.cwd, ...snap, waitTimedOut: true }, { flowId });
  };
  const result = await waiting.wait(poll());
  await subscribed;
  return result;
}

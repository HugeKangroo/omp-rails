import { randomUUID } from "node:crypto";
import type { PendingInputClassification } from "../core/types.ts";
import { PENDING_INPUT_HOLD_PREFIX } from "../flow/board.ts";
import { snapshotFromCheckpoint } from "../flow/state.ts";
import { enrichAuthoritativeFlowPayload, SessionDispatchGuard } from "./flow-delivery.ts";
import { collectNonTerminalFlowCandidates, decorateFlowDeliveryPayload } from "./hub-helpers.ts";
import type { ManagedWorkspace } from "./workspace.ts";

const PURE_PROGRESS_QUERY_RE = /^(?:(?:现在|目前|目前为止|当前|任务|那个|这个)?(?:做到哪(?:儿|里)?了|进度(?:怎么样|如何)?|状态(?:怎么样|如何)?|跑(?:得|的)?怎么样了|好了吗|完了吗|完成(?:了)?吗|还在跑吗|怎么样了)[？?。!！\s]*|(?:status|progress|any\s+update|how(?:'s|\s+is)\s+it\s+going|where\s+are\s+we|done\s+yet)[?.\s!]*)$/i;
const EXPLANATORY_QUERY_RE = /(?:^(?:(?:你|你们|当前|现在|这里|刚才|这个|为什么|为啥|为何|怎么|什么|哪个|哪几个|用了|用的是|是用|是不是|有没有|能否说明).{0,60}[？?]|(?:why|what|which|how)\s+(?:model|tool|approach|did\s+you|are\s+you|isn't|aren't|not)\b[^.!]{0,80}\??)$)/i;
const ACTION_OR_MUTATION_RE = /(?:改成|换成|改为|换为|改用|换用|改一下|换一下|停掉|暂停|先停|别往下|取消|算了|(?<!为什么|为啥|为何)(?:不要|别用|不用)|避开|加上|补充|参考|注意|保留原|另(?:做|开|建)|change\s+to|switch\s+to|replace|stop|pause|cancel|abort|don['’]?t\s+use|avoid|instead\s+of|use\s+.+\s+instead)/i;
const PAUSE_INTENT_RE = /^(?:先(?:停一下|暂停|别往下(?:跑|做|生成|执行)了?)|暂停(?:一下|当前(?:任务|流程))?|等(?:一下|会儿?)[，,。\s]*(?:先)?(?:别往下|我(?:先)?看)|hold\s+on|pause(?:\s+(?:this|the)\s+(?:flow|task))?)[？?。!！\s]*$/i;
const CANCEL_INTENT_RE = /^(?:(?:算了[，,\s]*)?(?:取消|彻底停掉|终止)(?:这个|当前)?(?:任务|流程|吧)?|不要(?:做了|继续了|再跑了)|cancel(?:\s+(?:this|the)\s+(?:flow|task))?|abort(?:\s+(?:this|the)\s+(?:flow|task))?)[？?。!！\s]*$/i;
const NEGATED_SEPARATE_RE = /(?:不要|别|不用|不必|无需|不是|并非|勿|don['’]?t|do\s+not|not)\s*(?:再)?(?:保留原|保留(?:原来的|原本的|之前的|第一)|另|再|单独|keep\s+(?:the\s+)?(?:original|first|existing)|separate|open\s+a\s+new)/i;
const IN_PLACE_REPLACE_RE = /(?:把这(?:一)?单|把原单|原单直接|就地|(?:改|换)(?:成|为)|replace\s+(?:this|the\s+current)\s+(?:order|task|flow))/i;
const SEPARATE_ORDER_RE = /(?:保留(?:原单|(?:原来的|原本的|之前的|第一(?:个|单))(?:任务|订单|单子?|流程|版本)?(?=[，,。；;\s]|$))|原单(?:不变|继续|留着)|(?:另|再)(?:做|开|建|起)一(?:个|单|份)|单独(?:再)?(?:做|开|建)|keep\s+(?:the\s+)?(?:original|first|existing)\s+(?:order|task|flow|one)|separate\s+(?:order|task|flow)|in\s+addition,?\s+(?:make|create|start))/i;

const READONLY_SLASH_CMD_RE = /^\/(?:flow(?:\s+(?:status|hub|room|monitor|trail(?:\s+\S*)?))?|coord\s+(?:status|btw(?:\s+[\s\S]*)?|skill(?:\s+list)?)|role(?:\s+(?:list|studio|show(?:\s+\S*)?))?|hub|jobs|todo|btw(?:\s+[\s\S]*)?|skills|help|status)\s*$/i;

export function isReadOnlySlashCommand(rawText: string): boolean {
  return READONLY_SLASH_CMD_RE.test(rawText.trim());
}

export function classifyBusyUserInput(rawText: string): PendingInputClassification {
  const clean = rawText.trim();
  if (!clean) return "query";
  if (isReadOnlySlashCommand(clean)) return "query";
  if (PURE_PROGRESS_QUERY_RE.test(clean)) return "query";
  if (PAUSE_INTENT_RE.test(clean)) return "pause";
  if (CANCEL_INTENT_RE.test(clean)) return "cancel";
  if (EXPLANATORY_QUERY_RE.test(clean) && !ACTION_OR_MUTATION_RE.test(clean)) return "query";
  if (NEGATED_SEPARATE_RE.test(clean) || IN_PLACE_REPLACE_RE.test(clean)) return "pending";
  if (SEPARATE_ORDER_RE.test(clean)) return "separate_order";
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
export interface RemoteWatchEntry { flowId: string; sessionId: string; ws: ManagedWorkspace; minRev: number; timer: ReturnType<typeof setInterval>; }

export function isAdvisorAgentCtx(ctx: any): boolean {
  if (!ctx || typeof ctx !== "object") return false;
  if (ctx.isAdvisor === true) return true;
  const agent = ctx.agent;
  if (typeof agent === "string") return /\b(?:advisor|watchdog)\b/i.test(agent);
  if (agent && typeof agent === "object") {
    const raw = [agent.id, agent.name, agent.kind, agent.role, agent.type].filter((v): v is string => typeof v === "string").join(" ");
    return /\b(?:advisor|watchdog)\b/i.test(raw);
  }
  return false;
}

export type NonHumanTurnOrigin = "advisor" | "extension" | "unknown";

function extractBranchMessages(event: any, ctx: any): any[] {
  const rawList: any[] = Array.isArray(event?.messages)
    ? event.messages
    : (Array.isArray(ctx?.sessionManager?.getBranch?.()) ? ctx.sessionManager.getBranch() : []);
  const out: any[] = [];
  for (const raw of rawList) {
    const m = raw?.type === "message" && raw.message ? raw.message : raw;
    if (!m || typeof m !== "object") continue;
    const customType = String(m.customType ?? raw?.customType ?? "").toLowerCase();
    const isSpecialCustom = customType === "advisor" || customType.startsWith("advisor-") || customType === "omp-enhance-flow-event";
    if (!m.role && !isSpecialCustom) continue;
    out.push({ ...m, ...(customType ? { customType } : {}) });
  }
  return out;
}

function isRetryableAssistantMessage(m: any): boolean {
  if (!m || m.role !== "assistant") return false;
  const sr = String(m.stopReason ?? "").toLowerCase();
  if (sr === "length" || sr === "error" || sr === "aborted") return true;
  const content = m.content;
  if (typeof content === "string") return content.trim().length === 0;
  if (!Array.isArray(content) || content.length === 0) return true;
  const hasVisibleText = content.some((p: any) =>
    (typeof p === "string" ? p : p?.type === "text" ? p.text ?? "" : "").trim().length > 0,
  );
  const hasToolCall = content.some((p: any) =>
    p?.type === "toolCall" || p?.type === "toolUse" || p?.type === "tool_use",
  );
  return !hasVisibleText && !hasToolCall;
}

function countBranchUserMessages(event: any, ctx: any): number {
  let count = 0;
  for (const m of extractBranchMessages(event, ctx)) {
    if (m?.role === "user") count += 1;
  }
  return count;
}

function isHostContinuationAssistant(m: any): boolean {
  if (!m || m.role !== "assistant") return false;
  if (isRetryableAssistantMessage(m)) return true;
  // Also allow OMP smart unexpected-stop continuations where an assistant stopped with visible text and no tool calls.
  const content = m.content;
  if (Array.isArray(content)) {
    const hasToolCall = content.some((p: any) =>
      p?.type === "toolCall" || p?.type === "toolUse" || p?.type === "tool_use",
    );
    if (hasToolCall) return false;
  }
  return true;
}

export function isHostAutoRetryTail(event: any, ctx: any): boolean {
  const msgs = extractBranchMessages(event, ctx);
  let lastUserIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === "user") { lastUserIdx = i; break; }
  }
  if (lastUserIdx < 0) return false;
  const tail = msgs.slice(lastUserIdx + 1);
  if (tail.length === 0) return false;
  let sawDeveloperRetry = false;
  for (let i = 0; i < tail.length; i++) {
    const m = tail[i];
    const ct = String(m?.customType ?? "").toLowerCase();
    if (ct === "advisor" || ct.startsWith("advisor-") || ct === "omp-enhance-flow-event" || m?.role === "advisor" || m?.role === "custom") {
      return false;
    }
    if (m?.role === "developer") {
      if (i === 0 || !isHostContinuationAssistant(tail[i - 1])) return false;
      sawDeveloperRetry = true;
    }
  }
  return sawDeveloperRetry;
}

function hasDisallowedOriginMessage(msgs: readonly any[]): boolean {
  for (const m of msgs) {
    const ct = String(m?.customType ?? "").toLowerCase();
    if (ct === "advisor" || ct.startsWith("advisor-") || ct === "omp-enhance-flow-event" || m?.role === "advisor" || m?.role === "custom") {
      return true;
    }
  }
  return false;
}

function isHostAutoRetryAgentEnd(event: any, ctx: any): boolean {
  if (detectNonHumanTurnOrigin(event, ctx) !== null || detectNonHumanTurnOrigin(undefined, ctx) !== null) return false;
  const branchMsgs = extractBranchMessages(undefined, ctx);
  const evMsgs = extractBranchMessages(event, undefined);
  const fullMsgs = branchMsgs.length > 0 ? branchMsgs : evMsgs;
  let lastUserIdx = -1;
  for (let i = fullMsgs.length - 1; i >= 0; i--) {
    if (fullMsgs[i]?.role === "user") { lastUserIdx = i; break; }
  }
  const tail = lastUserIdx >= 0 ? fullMsgs.slice(lastUserIdx + 1) : [];
  if (hasDisallowedOriginMessage(tail) || hasDisallowedOriginMessage(evMsgs)) return false;
  const lastEv = evMsgs[evMsgs.length - 1];
  const lastBranch = tail[tail.length - 1];
  if (event?.willContinue === true) {
    const last = lastEv ?? lastBranch;
    if (last?.role === "developer") {
      const prev = lastEv ? evMsgs[evMsgs.length - 2] : tail[tail.length - 2];
      return !prev || isHostContinuationAssistant(prev);
    }
    if (last?.role === "assistant") return isHostContinuationAssistant(last);
    return isHostAutoRetryTail(event, ctx) || isHostAutoRetryTail(undefined, ctx);
  }
  // Without willContinue=true, only treat as mid-retry if an unanswered developer continuation prompt is at the very end.
  return lastBranch?.role === "developer" && isHostAutoRetryTail(undefined, ctx);
}

export function detectNonHumanTurnOrigin(event: any, ctx: any): "advisor" | "extension" | null {
  const explicit = String(event?.triggerReason ?? ctx?.turnOrigin ?? "").toLowerCase();
  if (explicit === "advisor" || explicit === "watchdog") return "advisor";
  if (explicit === "extension") return "extension";
  const msgs = extractBranchMessages(event, ctx);
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    const customType = String(m?.customType ?? "").toLowerCase();
    if (customType === "advisor" || customType.startsWith("advisor-") || m?.role === "advisor") return "advisor";
    if (customType === "omp-enhance-flow-event") return "extension";
    if (m?.role === "user") return null;
  }
  return null;
}

export class FlowInputSyncCoordinator {
  readonly dispatchGuard = new SessionDispatchGuard();
  private readonly syncWaitsBySession = new Map<string, SyncWaitHandle>();
  private readonly userTurnKeyBySession = new Map<string, string>();
  private readonly userTextBySession = new Map<string, string>();
  private readonly lastInputIdBySession = new Map<string, string>();
  private readonly openInputFlowBySession = new Map<string, { ws: ManagedWorkspace; flowId: string; inputId: string; awaitingNextTurn: boolean }>();
  private readonly remoteWatches = new Map<string, RemoteWatchEntry>();
  private readonly btwReadOnlySessions = new Set<string>();
  private readonly humanInputSeqBySession = new Map<string, number>();
  private readonly lastTurnHumanSeqBySession = new Map<string, number>();
  private readonly lastCompletedUserKeyBySession = new Map<string, string>();
  private readonly nonHumanTurnOriginBySession = new Map<string, NonHumanTurnOrigin>();
  private readonly nonHumanSetAtUserCountBySession = new Map<string, number>();
  private readonly awaitingHumanUserMsgBySession = new Set<string>();
  private readonly turnActiveBySession = new Set<string>();
  private readonly pendingHostAutoRetryBySession = new Set<string>();

  private setNonHumanOrigin(sessionId: string, origin: NonHumanTurnOrigin, ctx?: any, event?: any): void {
    this.nonHumanTurnOriginBySession.set(sessionId, origin);
    this.nonHumanSetAtUserCountBySession.set(sessionId, countBranchUserMessages(event, ctx));
  }
  private clearNonHumanOrigin(sessionId: string): void {
    this.nonHumanTurnOriginBySession.delete(sessionId);
    this.nonHumanSetAtUserCountBySession.delete(sessionId);
  }

  markBtwTurn(sessionId: string): void { this.btwReadOnlySessions.add(sessionId); }
  isBtwTurn(sessionId: string): boolean { return this.btwReadOnlySessions.has(sessionId); }
  clearBtwTurn(sessionId: string): void { this.btwReadOnlySessions.delete(sessionId); }

  markForegroundTurnStart(sessionId: string, opts: { event?: any; ctx?: any; userTurnKey?: string | null }): void {
    this.turnActiveBySession.add(sessionId);
    const hadPendingRetry = this.pendingHostAutoRetryBySession.delete(sessionId);
    const curSeq = this.humanInputSeqBySession.get(sessionId) ?? 0;
    const prevSeq = this.lastTurnHumanSeqBySession.get(sessionId) ?? 0;
    const hasNewInputHook = curSeq > prevSeq;
    const prevCompletedKey = this.lastCompletedUserKeyBySession.get(sessionId);
    const hasNewUserTurnKey = Boolean(opts.userTurnKey && opts.userTurnKey !== prevCompletedKey);
    const explicitNonHuman = detectNonHumanTurnOrigin(opts.event, opts.ctx);
    if (hasNewInputHook || (hasNewUserTurnKey && !explicitNonHuman)) {
      this.lastTurnHumanSeqBySession.set(sessionId, curSeq);
      this.clearNonHumanOrigin(sessionId);
      if (hasNewInputHook && explicitNonHuman) {
        // Branch still ends at prior advisor/extension until message_end(user) commits the new prompt.
        this.awaitingHumanUserMsgBySession.add(sessionId);
      }
    } else if (explicitNonHuman) {
      this.awaitingHumanUserMsgBySession.delete(sessionId);
      this.setNonHumanOrigin(sessionId, explicitNonHuman, opts.ctx, opts.event);
    } else if (hadPendingRetry || isHostAutoRetryTail(opts.event, opts.ctx)) {
      if (this.nonHumanTurnOriginBySession.get(sessionId) === "unknown") {
        this.clearNonHumanOrigin(sessionId);
      }
    } else if (prevCompletedKey && (!opts.userTurnKey || opts.userTurnKey === prevCompletedKey)) {
      this.setNonHumanOrigin(sessionId, "unknown", opts.ctx, opts.event);
    }
  }
  observeHostTurnEvent(sessionId: string, eventName: "agent_start" | "turn_start" | "message_end", event: any, ctx?: any): void {
    if (eventName === "message_end") {
      const m = event?.message ?? event;
      const ct = String(m?.customType ?? event?.customType ?? "").toLowerCase();
      if (m?.role === "user") {
        this.awaitingHumanUserMsgBySession.delete(sessionId);
        this.pendingHostAutoRetryBySession.delete(sessionId);
        this.turnActiveBySession.add(sessionId);
        this.clearNonHumanOrigin(sessionId);
        const curSeq = this.humanInputSeqBySession.get(sessionId) ?? 0;
        this.lastTurnHumanSeqBySession.set(sessionId, curSeq);
      } else if (ct === "advisor" || ct.startsWith("advisor-") || m?.role === "advisor") {
        this.awaitingHumanUserMsgBySession.delete(sessionId);
        this.pendingHostAutoRetryBySession.delete(sessionId);
        this.setNonHumanOrigin(sessionId, "advisor", ctx, event);
      } else if (ct === "omp-enhance-flow-event" && this.nonHumanTurnOriginBySession.get(sessionId) !== "advisor") {
        this.awaitingHumanUserMsgBySession.delete(sessionId);
        this.pendingHostAutoRetryBySession.delete(sessionId);
        this.setNonHumanOrigin(sessionId, "extension", ctx, event);
      } else if (m?.role === "developer" && this.nonHumanTurnOriginBySession.get(sessionId) === "unknown") {
        if (isHostAutoRetryTail(undefined, ctx)) {
          this.clearNonHumanOrigin(sessionId);
        }
      }
      return;
    }
    const curSeq = this.humanInputSeqBySession.get(sessionId) ?? 0;
    const prevSeq = this.lastTurnHumanSeqBySession.get(sessionId) ?? 0;
    if (curSeq > prevSeq) {
      this.pendingHostAutoRetryBySession.delete(sessionId);
      this.turnActiveBySession.add(sessionId);
      this.lastTurnHumanSeqBySession.set(sessionId, curSeq);
      this.clearNonHumanOrigin(sessionId);
      if (detectNonHumanTurnOrigin(event, ctx)) this.awaitingHumanUserMsgBySession.add(sessionId);
      return;
    }
    if (this.awaitingHumanUserMsgBySession.has(sessionId)) {
      this.turnActiveBySession.add(sessionId);
      return;
    }
    const explicit = detectNonHumanTurnOrigin(event, ctx);
    if (explicit) {
      this.pendingHostAutoRetryBySession.delete(sessionId);
      this.turnActiveBySession.add(sessionId);
      this.setNonHumanOrigin(sessionId, explicit, ctx, event);
      return;
    }
    if (this.pendingHostAutoRetryBySession.has(sessionId) || isHostAutoRetryTail(event, ctx)) {
      if (eventName === "agent_start") this.pendingHostAutoRetryBySession.delete(sessionId);
      this.turnActiveBySession.add(sessionId);
      if (this.nonHumanTurnOriginBySession.get(sessionId) === "unknown") {
        this.clearNonHumanOrigin(sessionId);
      }
      return;
    }
    if (!this.turnActiveBySession.has(sessionId) && this.lastCompletedUserKeyBySession.has(sessionId)) {
      this.turnActiveBySession.add(sessionId);
      if (!this.nonHumanTurnOriginBySession.has(sessionId)) {
        this.setNonHumanOrigin(sessionId, "unknown", ctx, event);
      }
    }
  }
  getNonHumanTurnOrigin(sessionId: string, ctx?: any): NonHumanTurnOrigin | null {
    const live = ctx ? detectNonHumanTurnOrigin(undefined, ctx) : null;
    if (live === "advisor") return "advisor";
    const tracked = this.nonHumanTurnOriginBySession.get(sessionId);
    if (tracked && ctx) {
      const setCount = this.nonHumanSetAtUserCountBySession.get(sessionId);
      if (setCount !== undefined && countBranchUserMessages(undefined, ctx) > setCount && live === null) {
        this.clearNonHumanOrigin(sessionId);
        return null;
      }
    }
    if (tracked === "advisor") return "advisor";
    if (tracked === "extension" || live === "extension") return "extension";
    if (tracked === "unknown") {
      if (ctx && isHostAutoRetryTail(undefined, ctx)) {
        this.clearNonHumanOrigin(sessionId);
        return null;
      }
      return "unknown";
    }
    return null;
  }

  setCurrentUserTurn(sessionId: string, turnKey: string, userText?: string): void {
    this.userTurnKeyBySession.set(sessionId, turnKey);
    if (userText?.trim()) this.userTextBySession.set(sessionId, userText.trim());
    const open = this.openInputFlowBySession.get(sessionId);
    if (open?.awaitingNextTurn) open.awaitingNextTurn = false;
  }
  getCurrentUserTurn(sessionId: string): string | null { return this.userTurnKeyBySession.get(sessionId) ?? null; }
  getCurrentUserText(sessionId: string): string | null { return this.userTextBySession.get(sessionId) ?? null; }
  getLastInputId(sessionId: string): string | null { return this.lastInputIdBySession.get(sessionId) ?? null; }
  registerSyncWait(handle: SyncWaitHandle): () => void {
    this.syncWaitsBySession.set(handle.sessionId, handle);
    return () => { if (this.syncWaitsBySession.get(handle.sessionId) === handle) this.syncWaitsBySession.delete(handle.sessionId); };
  }

  onHostUserInput(
    event: any,
    ctx: any,
    resolveWorkspaces: (ctx: any) => { originWs: ManagedWorkspace; allWorkspaces: ManagedWorkspace[] },
  ): void {
    const incoming = extractIncomingHostInput(event);
    if (!incoming || isReadOnlySlashCommand(incoming.text)) return;
    const { originWs, allWorkspaces } = resolveWorkspaces(ctx);
    const sid = originWs.getSessionId(ctx);
    this.humanInputSeqBySession.set(sid, (this.humanInputSeqBySession.get(sid) ?? 0) + 1);
    this.awaitingHumanUserMsgBySession.add(sid);
    this.pendingHostAutoRetryBySession.delete(sid);
    this.clearNonHumanOrigin(sid);
    this.lastInputIdBySession.set(sid, incoming.inputId);
    this.userTextBySession.set(sid, incoming.text);

    const activeWait = this.syncWaitsBySession.get(sid);
    const candidates = collectNonTerminalFlowCandidates(allWorkspaces);
    const runningCandidates = candidates.filter((c) => c.status === "running");
    const cls = classifyBusyUserInput(incoming.text);

    // Ambiguous target across multiple active/waiting flows: never mutate silently.
    if (candidates.length > 1) {
      if (activeWait) {
        activeWait.detach({
          detachedOnUserInput: true, ambiguous: true, inputClassification: "ambiguous", flowId: activeWait.flowId, cwd: activeWait.ws.cwd, status: "running",
          pendingInputId: incoming.inputId, pendingUserInput: incoming.text,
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
          detachedOnUserInput: true, inputClassification: cls, flowId: target.flowId, cwd: target.ws.cwd, status: cp?.status ?? "running",
          ...(mandate ? { mandateId: mandate.id, mandateRev: mandate.rev, goal: mandate.goal } : {}),
          pendingInputId: incoming.inputId, pendingUserInput: incoming.text,
          actionRequired: cls === "query"
            ? "User is asking a progress or explanatory question. Answer directly in plain language (note that the background Flow continues untouched) WITHOUT modifying the mandate or starting a second Flow."
            : "User explicitly requested keeping the original Flow and creating a separate order. Acknowledge keeping the original Flow untouched and start a separate Flow for the new order.",
        });
      }
      return;
    }

    // Potential mid-flight interruption (supplement / revise / pause / cancel / ambiguous): hold premature completion until adjudicated.
    if (!target.ws.store.isClosed()) {
      try {
        target.ws.store.recordPendingFlowInput({
          inputId: incoming.inputId, flowId: target.flowId, sessionId: sid, text: incoming.text, classification: cls,
        });
        this.openInputFlowBySession.set(sid, { ws: target.ws, flowId: target.flowId, inputId: incoming.inputId, awaitingNextTurn: Boolean(activeWait) });
      } catch {}
    }

    if (activeWait) {
      const guidance = cls === "pause"
        ? `User asked to pause Flow "${target.flowId}": "${incoming.text}". Call enhance_flow_control(action="pause", flowId="${target.flowId}", message=...) to halt safely while keeping checkpoints & partial artifacts resumable, and acknowledge in 1 line.`
        : cls === "cancel"
          ? `User asked to cancel Flow "${target.flowId}": "${incoming.text}". Call enhance_flow_control(action="cancel", flowId="${target.flowId}") and acknowledge in 1 line.`
          : `New user message arrived while Flow "${target.flowId}" is running: "${incoming.text}". Classify the interruption cleanly before acting (always open your reply with a 1-line acknowledgment of how you handled it): `
            + `(1) Additive info/hint/reference (same goal) -> enhance_flow_steer(steerMode="supplement", flowId="${target.flowId}", requestId="${incoming.inputId}", message=...); `
            + `(2) Direction pivot / changed goal or acceptance -> enhance_flow_steer(steerMode="revise", flowId="${target.flowId}", requestId="${incoming.inputId}", message=..., goal=..., acceptance=[...], nonGoals=[...], wait=true); `
            + `(3) Soft pause / cancel -> enhance_flow_control(action="pause"|"cancel", flowId="${target.flowId}"); `
            + `(4) Pure question -> answer directly (auto-releases hold); `
            + `(5) Genuinely ambiguous -> do NOT mutate; ask ONE concise disambiguation question with 2-3 short options.`;
      activeWait.detach({
        detachedOnUserInput: true, inputClassification: cls, flowId: target.flowId, cwd: target.ws.cwd, status: cp?.status ?? "running",
        ...(mandate ? { mandateId: mandate.id, mandateRev: mandate.rev, goal: mandate.goal } : {}),
        pendingInputId: incoming.inputId, pendingUserInput: incoming.text, actionRequired: guidance,
      });
    }
  }

  onForegroundTurnEnd(sessionId: string, ctx?: any, event?: any): void {
    const wasHumanTurn = !this.nonHumanTurnOriginBySession.has(sessionId);
    const continuingRetry = wasHumanTurn && isHostAutoRetryAgentEnd(event, ctx);
    this.btwReadOnlySessions.delete(sessionId);
    this.turnActiveBySession.delete(sessionId);
    this.awaitingHumanUserMsgBySession.delete(sessionId);
    const curKey = this.userTurnKeyBySession.get(sessionId);
    if (curKey) this.lastCompletedUserKeyBySession.set(sessionId, curKey);
    this.clearNonHumanOrigin(sessionId);
    if (continuingRetry) {
      this.pendingHostAutoRetryBySession.add(sessionId);
      return;
    }
    this.pendingHostAutoRetryBySession.delete(sessionId);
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
    onSettled: (reportPayload: { flowId: string; settlementKey: string; report: string; mandateRev: number }) => boolean | void;
    buildReport: (ws: ManagedWorkspace, flowId: string) => { settlementKey: string; report: string; mandateRev: number } | null;
  }): void {
    const key = `${input.sessionId}::${input.flowId}`;
    const prev = this.remoteWatches.get(key);
    if (prev) { clearInterval(prev.timer); this.remoteWatches.delete(key); }
    let emptyTicks = 0;
    const timer = setInterval(() => {
      if (input.ws.store.isClosed()) { clearInterval(timer); this.remoteWatches.delete(key); return; }
      const cp = input.ws.store.getFlowCheckpoint(input.flowId);
      if (!cp || cp.status === "running") return;
      const mandate = input.ws.store.getMandate(cp.mandateId);
      if (mandate && mandate.rev < input.minRev) return;
      const built = input.buildReport(input.ws, input.flowId);
      const handled = built ? input.onSettled({ flowId: input.flowId, ...built }) : false;
      if (handled !== false || ++emptyTicks >= 6) {
        clearInterval(timer);
        this.remoteWatches.delete(key);
      }
    }, 200);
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

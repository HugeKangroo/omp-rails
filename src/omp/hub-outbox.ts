import { persistedFlowEvents, readSyncReceipts, settlementEventId } from "./settlement-receipts.ts";
import { projectWaitingContext } from "./settlement-context.ts";
import { randomUUID } from "node:crypto";
import { recordDiagnostic } from "../core/diagnostics.ts";
import { canRoleDispatch } from "../core/policy.ts";
import { retireOutboxPresenter } from "../core/store-outbox.ts";
import { safeParseObject } from "../core/store-schema.ts";
import {
  captureProcessStartToken, computeSettlementKey, isSqliteBusyError, type OutboxRecord, type WaitingGuardPatch,
} from "../core/store.ts";
import { snapshotFromCheckpoint } from "../flow/state.ts";
import {
  branchWaitingCursor, captureUserTranscriptCursor, deliverClaimedOutboxRecords, isHostSubagentSession,
  normalizeRecipientSessionId, registeredFlowEvents, writeClaim, type ClaimWrite, type WaitingCursor, type WaitingCursors,
} from "./flow-delivery.ts";
import type { PendingWakeup, WorkspaceHub } from "./hub.ts";
import { formatFlowEventReport } from "./hub-helpers.ts";
import type { BackgroundFlowSettlement, ManagedWorkspace } from "./workspace.ts";

type OutboxOp = ClaimWrite | {
  kind: "enqueue"; ws: ManagedWorkspace; item: PendingWakeup; waitingGuard?: WaitingGuardPatch; expectedStateVersion?: number;
};
const MAX_WRITE_FAILURES = 3;
interface Scan {
  ws: ManagedWorkspace; originWs: ManagedWorkspace; ctx: any; sid: string; waitForIdle?: boolean;
}

const session = (ws: ManagedWorkspace, ctx: any) => normalizeRecipientSessionId(ws.getSessionId(ctx));
const scanKey = (s: Scan) => JSON.stringify([s.ws.cwd, s.sid]);
const wakeKey = (w: PendingWakeup) => JSON.stringify([w.targetWs.cwd, w.recipientSessionId, w.flowId, w.settlementKey]);
const waitingKey = (ws: ManagedWorkspace, sid: string, flowId: string) => JSON.stringify([ws.cwd, sid, flowId]);
const accepts = (sid: string, recipient: string) => sid === recipient || recipient === "__default__";

export function createHubOutbox(pi: any, hub: () => WorkspaceHub) {
  const claimerId = `hub-async-${randomUUID()}`, selfStartToken = captureProcessStartToken(process.pid);
  const pendingWakeups = new Map<string, PendingWakeup>();
  const notifiedWhileUndelivered = new Set<string>();
  const pendingOutboxOps = new Map<ManagedWorkspace, Array<OutboxOp & { failures?: number }>>();
  const pendingScans = new Map<string, Scan>();
  const waitingCursors = new Map<string, { key: string; cursor: WaitingCursor }>();
  type Confirmation = Extract<ClaimWrite, { kind: "confirm" }>;
  const SUBMITTED_STALE_MS = 120_000;
  const submitted = new Map<string, { sid: string; id: string; op: Confirmation; submittedAt: number }>();
  const flushingReceipts = new Map<string, Promise<void>>();
  const activeForegroundSessions = new Set<string>();
  const hasForegroundTurnActive = (sid?: string): boolean =>
    sid ? activeForegroundSessions.has(sid) : activeForegroundSessions.size > 0;
  let timer: ReturnType<typeof setTimeout> | undefined, deadline = 0;
  let activeCtx: any;

  function scheduleFallbackFlush(delay = 150): void {
    const due = Date.now() + delay;
    if (timer && deadline <= due) return;
    clearTimeout(timer);
    deadline = due;
    timer = setTimeout(() => {
      timer = undefined;
      try { flushPendingWakeups(); }
      catch (error) {
        recordDiagnostic("hub:flush_wakeups", "Deferred outbox flush", { error });
        scheduleFallbackFlush();
      }
    }, delay);
    timer.unref?.();
  }

  // Each workspace has one writer. A failed release must commit before another
  // claim, and a delayed confirm must finish before its claim can go stale.
  function drain(ws: ManagedWorkspace): void {
    const ops = pendingOutboxOps.get(ws);
    if (!ops || ws.store.isClosed()) return;
    for (let remaining = ops.length; remaining; remaining--) {
      const op = ops[0]!;
      try {
        if (op.kind === "enqueue") {
          const { flowId, settlementKey, report, recipientSessionId } = op.item;
          ws.store.recordFlowSettlementOutbox(flowId, settlementKey, report, recipientSessionId, op.waitingGuard, {
            nonBlocking: true, expectedStateVersion: op.expectedStateVersion, historicalReport: op.item.historicalReport,
          });
        } else writeClaim(claimerId, op);
      } catch (error) {
        if (isSqliteBusyError(error)) { scheduleFallbackFlush(); return; }
        op.failures = (op.failures ?? 0) + 1;
        if (op.failures < MAX_WRITE_FAILURES) { scheduleFallbackFlush(5000); return; }
        const ids = op.kind === "enqueue" ? [op.item.flowId] : op.records.map(r => r.flowId);
        if (op.kind === "release") {
          // The host declined these rows. Keep the owner-fenced release until it succeeds,
          // but let unrelated settlements and queued writes progress after repeated failures.
          if (op.failures === MAX_WRITE_FAILURES) recordDiagnostic("hub:outbox_write", "Retrying failed claim release", { cwd: ws.cwd, error });
          ops.push(ops.shift()!);
          scheduleFallbackFlush(5000);
          continue;
        }
        recordDiagnostic("hub:outbox_write", `Dropped ${op.kind} after ${op.failures} failures for ${ids.join(", ")}`, { cwd: ws.cwd, error });
        // Leave durable claims alone. Their normal lease/receipt recovery still
        // applies, but unrelated records can be claimed on this scan.
      }
      ops.shift();
    }
    if (!ops.length) pendingOutboxOps.delete(ws);
  }

  function hasBlockingWrites(ws: ManagedWorkspace) {
    return pendingOutboxOps.get(ws)?.some(op => op.kind !== "release" || (op.failures ?? 0) < MAX_WRITE_FAILURES);
  }

  function write(op: OutboxOp): void {
    const queued = pendingOutboxOps.get(op.ws);
    if (queued) { queued.push(op); return; }
    pendingOutboxOps.set(op.ws, [op]);
    drain(op.ws);
  }

  const emitEventMessage = (content: string, originWs: ManagedWorkspace, ctx: any,
    eventIds?: string[], waitingCursors: WaitingCursors = {}, reports = [content], wakeCoordinator = true): boolean => {
    let delivered = false;
    try {
      const shouldWake = Boolean(wakeCoordinator && !isHostSubagentSession(ctx) && canRoleDispatch(originWs.getActiveRole(ctx)));
      delivered = typeof pi?.sendMessage === "function" && pi.sendMessage(
        {
          customType: "omp-enhance-flow-event", content, display: false, excludeFromContext: false,
          ...(eventIds?.length ? { details: { eventIds, triggerTurn: shouldWake, ...(Object.keys(waitingCursors).length ? { waitingCursors } : {}) } } : {}),
        },
        { triggerTurn: shouldWake, deliverAs: "followUp" },
      ) !== false;
    } catch (error) { recordDiagnostic("outbox:send", "Outbox sendMessage failed; durable outbox will retry", { cwd: originWs.cwd, error }); }
    for (const [index, report] of reports.entries()) {
      const noticeKey = JSON.stringify([session(originWs, ctx), eventIds?.[index]]);
      if (ctx?.hasUI && typeof ctx.ui?.notify === "function" && !notifiedWhileUndelivered.has(noticeKey)) {
        const item = { customType: "omp-enhance-flow-event", content: report, details: { eventIds: [eventIds?.[index]] } };
        const live = projectWaitingContext([item], () => hub().listWorkspaces(), () => session(originWs, ctx));
        const text = live?.messages[0]?.content;
        const firstLine = (typeof text === "string" ? text : report).trimStart().split("\n", 1)[0] || "后台任务状态已更新";
        try {
          ctx.ui.notify(`[omp-enhance] ${firstLine.slice(0, 120)} · 请在主会话处理，详情见 /flow`, "info");
          if (!delivered) notifiedWhileUndelivered.add(noticeKey);
        } catch (error) { recordDiagnostic("outbox:notify", "Outbox UI toast notification failed", { cwd: originWs.cwd, error }); }
      }
      if (delivered) notifiedWhileUndelivered.delete(noticeKey);
    }
    return delivered;
  };

  function onBackgroundFlowSettled(settlement: BackgroundFlowSettlement): void {
    if (typeof pi?.sendMessage !== "function" && !settlement.ctx?.hasUI) return;
    const { targetWs: ws, originWs, ctx, flowId, seed } = settlement;
    const snap = ws.room.getSnapshot();
    const status = settlement.error ? "failed" : (settlement.result?.status ?? snap.status);
    const liveSid = session(originWs, ctx), sid = normalizeRecipientSessionId(seed?.recipientSessionIds?.[0] ?? liveSid);
    const cp = !ws.store.isClosed() ? ws.store.getFlowCheckpoint(flowId) : null;
    if (cp && settlement.committedVersion !== undefined && cp.stateVersion !== settlement.committedVersion) return;
    const key = seed?.settlementKey ?? cp?.settledEventKey ?? computeSettlementKey(snap) ?? `${flowId}:${status}:${snap.stages.length}`;
    const item = {
      targetWs: ws, originWs, ctx, flowId, status, settlementKey: key, recipientSessionId: sid,
      report: seed?.reportText ?? formatFlowEventReport(settlement), historicalReport: seed?.historicalReport,
    };
    pendingWakeups.set(wakeKey(item), item);
    const origin = !cp?.originSessionId || sid === normalizeRecipientSessionId(cp.originSessionId);
    const missingGuard = status === "waiting_input" && origin && (cp?.settledEventKey !== key || cp.waitingUserMsgCount == null);
    const cursor = !missingGuard ? null : seed?.waitingUserMsgCount != null
      ? { count: seed.waitingUserMsgCount, lastUserTurnKey: seed.waitingLastUserTurnKey ?? "" }
      : liveSid === sid ? captureUserTranscriptCursor(ctx) : null;
    if (cursor) waitingCursors.set(waitingKey(ws, sid, flowId), { key, cursor: { count: cursor.count, lastUserTurnKey: cursor.lastUserTurnKey } });
    if (!ws.store.isClosed() && (settlement.alreadyPersistedOutboxKey !== key || cursor)) {
      const waitingGuard = status === "waiting_input" ? {
        waitingQuestionKey: seed?.waitingQuestionKey, preserveExistingWaitingGuard: seed?.preserveExistingWaitingGuard,
        waitingUserMsgCount: cursor?.count, waitingLastUserTurnKey: cursor?.lastUserTurnKey,
      } : undefined;
      write({ kind: "enqueue", ws, item, expectedStateVersion: settlement.committedVersion, waitingGuard });
    }
    scheduleFallbackFlush(60);
  }

  // Only forget a wakeup after all its writes succeeded and SQLite agrees it
  // no longer needs delivery. This also covers a peer holding a live claim.
  function reconcile(scan: Scan): boolean {
    const { ws, sid } = scan;
    if (pendingOutboxOps.has(ws) || ws.store.isClosed()) return false;
    const open = ws.store.listUndeliveredSettlements(sid);
    if (!open.length) pendingScans.delete(scanKey(scan));
    for (const [k, item] of pendingWakeups) {
      if (item.targetWs !== ws || !accepts(sid, item.recipientSessionId)) continue;
      if (!open.some(r => r.flowId === item.flowId && r.settlementKey === item.settlementKey
        && r.originSessionId === item.recipientSessionId)) {
        pendingWakeups.delete(k);
        notifiedWhileUndelivered.delete(JSON.stringify([sid, settlementEventId(ws, sid, item.flowId, item.settlementKey)]));
      }
    }
    const ephemeral = !scan.ctx?.sessionManager?.getSessionFile?.();
    const allSubmitted = open.length > 0 && open.every(r => submitted.has(settlementEventId(ws, sid, r.flowId, r.settlementKey)));
    return !(ephemeral && allSubmitted);
  }

  // sendMessage may only queue a follow-up. Keep its claim until the recipient session
  // registers the occurrence, then let the native writer finish before acknowledging it.
  function confirmRegistered(ctx: any, sid: string): void {
    if (!submitted.size || flushingReceipts.has(sid)) return;
    const sm = ctx?.sessionManager;
    try {
      const file = sm?.getSessionFile?.();
      if (!file) return;
      const receipts = registeredFlowEvents(ctx);
      const found = [...submitted].filter(([, item]) => item.sid === sid && receipts.has(item.id));
      if (!found.length) return;
      const confirm = (onDisk?: Set<string>) => {
        if (sm.getSessionFile() !== file || sm.isSessionConfirmedOnDisk?.() === false) return;
        for (const [key, item] of found) {
          if (submitted.get(key) !== item || (onDisk && !onDisk.has(item.id))) continue;
          submitted.delete(key);
          write(item.op);
        }
      };
      const barrier = typeof sm.flush === "function" ? sm.flush() : persistedFlowEvents(file, new Set(found.map(([, item]) => item.id)));
      if (!barrier?.then) { confirm(); return; }
      flushingReceipts.set(sid, Promise.resolve(barrier).then(confirmed => confirm(confirmed instanceof Set ? confirmed : undefined)).catch(error => {
        recordDiagnostic("hub:outbox_receipt", "Session flush failed", { error });
      }).finally(() => flushingReceipts.delete(sid)));
    } catch (error) { recordDiagnostic("hub:outbox_receipt", "Session receipt unavailable", { error }); }
  }

  function deliver(scans: Scan[], remote = false): number {
    const first = scans[0];
    if (!first) return 0;
    const { originWs, ctx, sid } = first;
    confirmRegistered(ctx, sid);
    const groups: Array<{ ws: ManagedWorkspace; records: OutboxRecord[] }> = [];
    const checked: Scan[] = [];
    let receipts: ReturnType<typeof readSyncReceipts> | undefined;
    for (const scan of scans) {
      const { ws } = scan;
      if (ws.store.isClosed()) { pendingScans.delete(scanKey(scan)); continue; }
      pendingScans.set(scanKey(scan), scan);
      if (hasBlockingWrites(ws)) continue;
      let records: OutboxRecord[];
      try {
        records = ws.store.claimUndeliveredOutbox(sid, claimerId, selfStartToken, {
          nonBlocking: true, readReceipts: () => {
            const evidence = receipts ??= readSyncReceipts(ctx, sid);
            return { persistent: evidence.persistent, receipts: evidence.receipts.get(ws.cwd) };
          },
        });
      } catch (error) {
        if (isSqliteBusyError(error)) scheduleFallbackFlush();
        else {
          recordDiagnostic("hub:replay_outbox", "Outbox claim failed", { cwd: ws.cwd, error });
          scheduleFallbackFlush(5000);
        }
        continue;
      }
      // This caller may still receive the complete result through its explicit wait.
      const held = records.filter(r => hub().inputSync.hasSyncWait(originWs.getSessionId(ctx), ws, r.flowId));
      if (held.length) {
        write({ kind: "release", ws, records: held });
        records = records.filter(r => !held.includes(r));
      }
      checked.push(scan);
      for (const r of records) {
        const item = {
          targetWs: ws, originWs, ctx, flowId: r.flowId, settlementKey: r.settlementKey,
          recipientSessionId: r.recipientSessionId, status: r.flowStatus ?? "completed", report: r.report,
        };
        pendingWakeups.set(wakeKey(item), item);
      }
      const now = Date.now();
      records = records.filter((r) => {
        const key = settlementEventId(ws, sid, r.flowId, r.settlementKey);
        const prev = submitted.get(key);
        if (!prev) return true;
        if (now - prev.submittedAt > SUBMITTED_STALE_MS) { submitted.delete(key); return true; }
        return false;
      });
      if (records.length) groups.push({ ws, records });
    }
    let handled = 0;
    if (remote && (hasForegroundTurnActive(sid) || ctx?.isIdle?.() === false)) {
      for (const group of groups) { write({ kind: "release", ...group }); handled += group.records.length; }
    } else if (groups.length) {
      handled = deliverClaimedOutboxRecords({
        claimedGroups: groups, fgWs: originWs, ctx, curSid: sid, claimerId, emit: emitEventMessage, write,
        awaitReceipt(id, op) { submitted.set(id, { sid, id, op, submittedAt: Date.now() }); },
        onDelivered: (ws, rec, cursor) => {
          const id = waitingKey(ws, sid, rec.flowId);
          if (cursor) waitingCursors.set(id, { key: rec.settlementKey, cursor });
          else waitingCursors.delete(id);
        },
      });
    }
    if (groups.length) confirmRegistered(ctx, sid);
    for (const scan of checked) {
      const needsPoll = reconcile(scan);
      if (needsPoll && pendingScans.has(scanKey(scan)) && !pendingOutboxOps.has(scan.ws)) scheduleFallbackFlush();
    }
    return handled;
  }

  function flushPendingWakeups(ctx?: any): void {
    if (ctx) activeCtx = ctx;
    for (const ws of pendingOutboxOps.keys()) drain(ws);
    if (hasForegroundTurnActive() && !ctx) {
      if (pendingScans.size || pendingWakeups.size) scheduleFallbackFlush();
      return;
    }
    const fallback = pendingWakeups.values().next().value ?? pendingScans.values().next().value;
    const liveCtx = activeCtx ?? fallback?.ctx;
    if (!liveCtx) return;
    const originWs = activeCtx ? hub().getWorkspace(liveCtx) : fallback!.originWs;
    const sid = session(originWs, liveCtx);
    // A session switch only suspends delivery. Its outstanding writes still
    // drain above, and switching back can resume the original recipient.
    const targets = new Set<ManagedWorkspace>();
    for (const scan of pendingScans.values()) if (scan.sid === sid) targets.add(scan.ws);
    for (const item of pendingWakeups.values()) {
      if (!accepts(sid, item.recipientSessionId)) continue;
      const ws = item.targetWs;
      if (!ws.store.isClosed()) { targets.add(ws); continue; }
      // A closed store cannot attest that the frozen question is still current. Reopen will project it.
      if (pendingOutboxOps.has(ws) || item.status === "waiting_input") continue;
      const saved = waitingCursors.get(waitingKey(ws, sid, item.flowId));
      const cursors = saved?.key === item.settlementKey ? { [item.flowId]: saved.cursor } : {};
      const ids = [settlementEventId(ws, sid, item.flowId, item.settlementKey)];
      if (emitEventMessage(item.report, originWs, liveCtx, ids, cursors)) pendingWakeups.delete(wakeKey(item));
      else scheduleFallbackFlush();
    }
    const scans: Scan[] = [];
    for (const ws of targets) {
      const scan = { ws, originWs, ctx: liveCtx, sid };
      if (!ctx && pendingScans.get(scanKey(scan))?.waitForIdle && liveCtx?.isIdle?.() === false) {
        scheduleFallbackFlush();
      } else scans.push(scan);
    }
    deliver(scans);
  }

  function replayUndeliveredSettlements(ctx: any, origin?: ManagedWorkspace): number {
    activeCtx = ctx;
    for (const ws of pendingOutboxOps.keys()) drain(ws);
    if (pendingWakeups.size) scheduleFallbackFlush(0);
    const originWs = origin ?? hub().getWorkspace(ctx), sid = session(originWs, ctx);
    const workspaces = hub().hydrateTrackedWorkspaces(originWs, ctx);
    for (const ws of workspaces) ws.replayProxyNotices(ctx);
    return deliver(workspaces.map(ws => ({ ws, originWs, ctx, sid })));
  }

  const watchRemoteFlowSettlement: WorkspaceHub["watchRemoteFlowSettlement"] =
    (targetWs, flowId, sessionId, minRev, originWs, ctx) => {
      const normSid = normalizeRecipientSessionId(sessionId);
      hub().inputSync.watchRemoteFlowSettlement({
        ws: targetWs, flowId, sessionId: normSid, minRev,
        buildReport: (ws, fid) => {
          const cp = ws.store.getFlowCheckpoint(fid);
          if (!cp || cp.status === "running") return null;
          const m = ws.store.getMandate(cp.mandateId);
          const snap = snapshotFromCheckpoint(cp, ws.cwd);
          const key = cp.settledEventKey ?? computeSettlementKey(snap) ?? `${fid}:${cp.status}:${snap.stages.length}`;
          return { settlementKey: key, report: "", mandateRev: m?.rev ?? minRev };
        },
        onSettled: () => {
          if (session(originWs, activeCtx ?? ctx) !== normSid) return true;
          return deliver([{ ws: targetWs, originWs, ctx, sid: normSid, waitForIdle: true }], true) > 0;
        },
      });
    };

  function waitingUserTurn(flowId: string, ctx?: any, target?: { ws: ManagedWorkspace; questionIssuedAt?: string }) {
    const questionIssuedAt = target?.questionIssuedAt;
    const ws = target?.ws ?? hub().findWorkspaceByFlowId(flowId, ctx) ?? (ctx ? hub().getWorkspace(ctx) : undefined);
    const sid = ws ? session(ws, ctx) : "__default__";
    const cp = ws && !ws.store.isClosed() ? ws.store.getFlowCheckpoint(flowId) : null;
    const origin = !cp?.originSessionId || sid === normalizeRecipientSessionId(cp.originSessionId);
    const waiting = cp?.status === "waiting_input" || cp?.cancelledFromStatus === "waiting_input";
    const peerWaiting = !origin && waiting;
    const current = captureUserTranscriptCursor(ctx, waiting);
    const endedAt = cp && safeParseObject<{ endedAt?: string }>(cp.snapshotJson)?.endedAt;
    const issuedAt = cp ? Date.parse(questionIssuedAt ?? endedAt ?? cp.updatedAt) : undefined;
    const reply = current?.count ? { text: current.lastUserText, key: current.lastUserTurnKey, at: current.lastUserAt } : hub().inputSync.getBoundUserReply(sid);
    function blocked() {
      if (!current || (current.count === 0 && reply)) {
        if (!reply) return waiting;
        return peerWaiting || cp?.waitingConsumedTurnKey === reply.key || (issuedAt !== undefined && (reply.at === undefined || reply.at <= issuedAt || reply.at > Date.now()));
      }
      if (cp?.waitingConsumedTurnKey === current.lastUserTurnKey) return true;
      if (!origin && current.count === 0) return true;
      // Counts from sibling branches of one session are not comparable. A dated
      // active-branch turn can establish order even when its branch is shorter.
      const at = current.lastUserAt;
      if (at !== undefined && issuedAt !== undefined && (at < issuedAt || at > Date.now())) return true;
      const receipt = () => cp?.settledEventKey && ws ? branchWaitingCursor(ctx, settlementEventId(ws, sid, flowId, cp.settledEventKey), flowId, cp.settledEventKey) : null;
      const saved = origin && ws && waitingCursors.get(waitingKey(ws, sid, flowId));
      const emitted = saved && (!cp?.settledEventKey || saved.key === cp.settledEventKey) ? saved.cursor : null;
      const stored = origin && cp?.waitingUserMsgCount != null
        ? { count: cp.waitingUserMsgCount, lastUserTurnKey: cp.waitingLastUserTurnKey } : null;
      // A matching emission can repair a replay-inflated count while its writer waits.
      const cursor = emitted && (!stored || emitted.count < stored.count) ? emitted : stored;
      // A later settlement can freeze this turn as its baseline while the addressed question was already open.
      const retained = questionIssuedAt && endedAt && questionIssuedAt < endedAt;
      if (!retained && origin && cursor?.lastUserTurnKey === current.lastUserTurnKey) return true;
      if (at !== undefined && issuedAt !== undefined && at > issuedAt) return false;
      // Missing or tied timestamps need a receipt physically preceding the
      // message. A shared ancestor can predate both sibling branches.
      const baseline = waiting ? receipt() : cursor ?? receipt();
      if (!baseline) return waiting || Boolean(cp?.waitingLastUserTurnKey === current.lastUserTurnKey);
      // For equal or absent timestamps require the frozen prefix on this branch.
      return current.count <= baseline.count
        || captureUserTranscriptCursor(ctx, waiting, baseline.count)?.lastUserTurnKey !== baseline.lastUserTurnKey;
    }
    return { reply, blocked: blocked() };
  }

  return {
    pendingWakeups, onBackgroundFlowSettled, flushPendingWakeups, replayUndeliveredSettlements,
    watchRemoteFlowSettlement, waitingUserTurn,
    isSelfResumeBlockedDuringWakeup: (flowId: string, ctx?: any) => waitingUserTurn(flowId, ctx).blocked,
    setForegroundTurnActive(active: boolean, sessionId?: string) {
      const key = normalizeRecipientSessionId(sessionId);
      if (active) activeForegroundSessions.add(key);
      else activeForegroundSessions.delete(key);
      if (activeForegroundSessions.size === 0 && (pendingWakeups.size || pendingScans.size)) scheduleFallbackFlush(0);
    },
    onSessionSwitched(prevSessionId?: string, nextSessionId?: string) {
      for (const raw of [prevSessionId, nextSessionId]) {
        if (!raw) continue;
        const norm = normalizeRecipientSessionId(raw);
        activeForegroundSessions.delete(norm);
        if (raw === prevSessionId) {
          for (const [k, item] of submitted) if (item.sid === norm) submitted.delete(k);
        }
      }
      if (activeForegroundSessions.size === 0 && (pendingWakeups.size || pendingScans.size)) scheduleFallbackFlush(0);
    },
    async finishReceipts(ctx: any) {
      if (ctx && submitted.size) confirmRegistered(ctx, session(hub().getWorkspace(ctx), ctx));
      await Promise.allSettled(flushingReceipts.values());
    },
    dispose() {
      const stores = new Set([...pendingScans.values()].map(scan => scan.ws.store));
      for (const { op } of submitted.values()) stores.add(op.ws.store);
      for (const store of stores) retireOutboxPresenter(store.dbPath, claimerId);
      submitted.clear();
      for (const ws of pendingOutboxOps.keys()) drain(ws);
      clearTimeout(timer); timer = undefined;
      pendingOutboxOps.clear(); pendingWakeups.clear(); pendingScans.clear(); waitingCursors.clear(); notifiedWhileUndelivered.clear();
      activeForegroundSessions.clear(); activeCtx = undefined;
    },
  };
}

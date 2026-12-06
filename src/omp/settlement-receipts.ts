import { randomUUID } from "node:crypto";
import { captureProcessStartToken, isSqliteBusyError } from "../core/store-schema.ts";
import type { EnhanceStore } from "../core/store.ts";
import { normalizeRecipientSessionId, type SyncSettlementReceipt } from "../core/store-outbox.ts";

const ownerStart = captureProcessStartToken(process.pid);
const flowTools = new Set(["enhance_flow_start", "enhance_flow_control", "enhance_flow_steer"]);

export function reserveSyncResult(store: EnhanceStore, cwd: string, flowId: string, settlementKey: string, sid: string) {
  const recipientSessionId = normalizeRecipientSessionId(sid);
  const receipt = { cwd, flowId, settlementKey, recipientSessionId, claimId: `sync-${randomUUID()}` };
  try {
    if (store.reserveSyncSettlement(receipt, ownerStart)) {
      return { settlementKey, syncReceipt: receipt };
    }
  } catch (error) {
    if (!isSqliteBusyError(error)) throw error;
  }
  // No right to return a second copy. The durable Outbox owns the full report.
  return { flowId, cwd, settlementKey, deliveryState: "settlement_notification" as const };
}

export function syncReceiptFromMessage(msg: any, sid: string): SyncSettlementReceipt | undefined {
  if (msg?.role !== "toolResult" || !flowTools.has(msg.toolName) || msg.isError) return;
  const r = msg.details?.syncReceipt;
  if (r?.recipientSessionId === normalizeRecipientSessionId(sid) && typeof r.cwd === "string" && typeof r.flowId === "string" &&
      typeof r.settlementKey === "string" && typeof r.claimId === "string") return r;
}

export function readSyncReceipts(ctx: any, sid: string) {
  const receipts = new Map<string, SyncSettlementReceipt[]>();
  const sm = ctx?.sessionManager;
  let entries: unknown, persistent = false;
  // Delivery belongs to a session, including an earlier branch. Reply authority is branch-local.
  try {
    entries = (sm?.getEntries ?? sm?.getBranch)?.call(sm);
    persistent = Boolean(sm?.getSessionFile?.());
  } catch { /* Without host evidence the Outbox can still replay. */ }
  if (!Array.isArray(entries)) return { persistent, receipts };
  for (const entry of entries) {
    const receipt = syncReceiptFromMessage(entry?.message ?? entry, sid);
    if (!receipt) continue;
    const group = receipts.get(receipt.cwd) ?? [];
    group.push(receipt);
    receipts.set(receipt.cwd, group);
  }
  return { persistent, receipts };
}

// A message_end callback may precede native persistence. Replay reconciles it on reopen.
export function confirmHostSyncResults(ctx: any, sid: string, messages: readonly unknown[], locate: (receipt: SyncSettlementReceipt) => EnhanceStore | undefined) {
  const results = messages.map(msg => syncReceiptFromMessage(msg, sid)).filter(r => r !== undefined);
  if (!results.length) return false;
  const { persistent, receipts } = readSyncReceipts(ctx, sid);
  if (!persistent) return false;
  let busy = false;
  for (const receipt of results) {
    if (!receipts.get(receipt.cwd)?.some(r => r.claimId === receipt.claimId && r.settlementKey === receipt.settlementKey && r.flowId === receipt.flowId)) continue;
    try { locate(receipt)?.confirmOutboxDelivered(receipt.claimId, [receipt], undefined, { nonBlocking: true }); }
    catch (error) {
      if (!isSqliteBusyError(error)) throw error;
      busy = true;
    }
  }
  return busy;
}

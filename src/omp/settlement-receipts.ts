import { createReadStream, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { captureProcessStartToken, isSqliteBusyError } from "../core/store-schema.ts";
import type { EnhanceStore } from "../core/store.ts";
import { recordDiagnostic } from "../core/diagnostics.ts";
import { normalizeRecipientSessionId, retrySettlementWrite, type SyncSettlementReceipt } from "../core/store-outbox.ts";

const ownerStart = captureProcessStartToken(process.pid);
const flowTools = new Set(["enhance_flow_start", "enhance_flow_control", "enhance_flow_steer"]);

const eventPrefix = "settlement:v2:";
const workspaceRoots = new WeakMap<{ cwd: string }, string>();

// Session-wide receipts outlive the active branch. Their namespace must include the
// originating workspace, even when a copied database contains the same Flow and version.
export function settlementEventId(ws: { cwd: string }, sid: string, flowId: string, settlementKey: string): string {
  let cwd = workspaceRoots.get(ws);
  if (!cwd) {
    try { cwd = realpathSync.native(ws.cwd); } catch { cwd = ws.cwd; }
    workspaceRoots.set(ws, cwd);
  }
  return eventPrefix + JSON.stringify([cwd, normalizeRecipientSessionId(sid), flowId, settlementKey]);
}

export function parseSettlementEventId(id: unknown) {
  if (typeof id !== "string" || !id.startsWith(eventPrefix)) return;
  try {
    const parts: unknown = JSON.parse(id.slice(eventPrefix.length));
    if (!Array.isArray(parts) || parts.length !== 4 || !parts.every(p => typeof p === "string" && p.length)) return;
    const [cwd, recipientSessionId, flowId, settlementKey] = parts as [string, string, string, string];
    return { cwd, recipientSessionId, flowId, settlementKey };
  } catch { return; }
}

export function reserveSyncResult(store: EnhanceStore, cwd: string, flowId: string, settlementKey: string, sid: string) {
  const recipientSessionId = normalizeRecipientSessionId(sid);
  const reservation = { cwd, flowId, settlementKey, recipientSessionId, claimId: `sync-${randomUUID()}` };
  let reserved = false;
  try {
    reserved = store.reserveSyncSettlement(reservation, ownerStart);
    const receipt = reserved && store.presentSyncSettlement(reservation);
    if (receipt) {
      return { settlementKey, syncReceipt: receipt };
    }
  } catch (error) {
    if (!isSqliteBusyError(error)) throw error;
    if (reserved) {
      // The caller is returning a pointer. Release only its provisional token, even after a peer takes over.
      void retrySettlementWrite(() => store.releaseOutboxClaim(reservation.claimId, [reservation], { nonBlocking: true }))
        .catch(error => recordDiagnostic("store:outbox_release", "Could not release foreground reservation", { cwd, error }));
    }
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

// A receipt belongs to the recipient session even after the user changes branches.
export function sessionReceiptEntries(ctx: any): any[] {
  const sm = ctx?.sessionManager;
  try {
    const entries = (sm?.getEntries ?? sm?.getBranch)?.call(sm);
    return Array.isArray(entries) ? entries : [];
  } catch { return []; }
}

// Older hosts may expose their JSONL and entries without a flush barrier.
export async function persistedFlowEvents(file: string, wanted: ReadonlySet<string>): Promise<Set<string>> {
  const found = new Set<string>();
  const stream = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.includes("omp-enhance-flow-event")) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const event = entry?.message ?? entry;
      if (event?.customType !== "omp-enhance-flow-event" || !Array.isArray(event.details?.eventIds)) continue;
      for (const id of event.details.eventIds) if (wanted.has(id)) found.add(id);
      if (found.size === wanted.size) break;
    }
  } finally { lines.close(); stream.destroy(); }
  return found;
}

export function readSyncReceipts(ctx: any, sid: string) {
  const receipts = new Map<string, SyncSettlementReceipt[]>();
  const sm = ctx?.sessionManager;
  let persistent = false;
  // Delivery belongs to a session, including an earlier branch. Reply authority is branch-local.
  try {
    persistent = Boolean(sm?.getSessionFile?.());
  } catch { /* Without host evidence the Outbox can still replay. */ }
  for (const entry of sessionReceiptEntries(ctx)) {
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

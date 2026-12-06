import { normalizeRecipientSessionId } from "../core/store-outbox.ts";
import { parseSettlementEventId, settlementEventId } from "./settlement-receipts.ts";
import type { ManagedWorkspace } from "./workspace.ts";

// OMP can enqueue a follow-up and persist it after a peer has already answered or cancelled.
// The transcript carries a stable, inert notice. Only the model context needs live instructions.
export function waitingReceiptText(id: string) {
  return `[Flow receipt · waiting_input] ${id}\nCurrent questions are available from enhance_flow_status.`;
}

type Message = { role?: string; customType?: string; content?: unknown; details?: { eventIds?: unknown[] } };

export function projectWaitingContext(messages: readonly Message[] | undefined, workspaces: () => readonly ManagedWorkspace[], session: () => string) {
  if (!Array.isArray(messages)) return;
  let projected: Message[] | undefined, known: readonly ManagedWorkspace[] | undefined, sid: string | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg: Message = messages[i]!;
    if (msg.role === "user") break;
    if (msg.customType !== "omp-enhance-flow-event" || typeof msg.content !== "string" || !Array.isArray(msg.details?.eventIds)) continue;
    let content = msg.content;
    for (const id of msg.details.eventIds) {
      const ref = parseSettlementEventId(id);
      if (!ref || typeof id !== "string") continue;
      const notice = waitingReceiptText(id);
      if (!content.includes(notice)) continue;
      sid ??= normalizeRecipientSessionId(session());
      if (ref.recipientSessionId !== sid) continue;
      known ??= workspaces();
      const ws = known.find(w => settlementEventId(w, ref.recipientSessionId, ref.flowId, ref.settlementKey) === id);
      try {
        const report = ws?.store.currentWaitingReport(ref.flowId, ref.settlementKey, sid);
        const historical = `[Flow history] flowId=${ref.flowId} · No current question verified for this settlement.`;
        content = content.replace(notice, () => report ?? historical);
      } catch { /* An unavailable store leaves only the read-only status hint. */ }
    }
    if (content === msg.content) continue;
    projected ??= [...messages];
    projected[i] = { ...msg, content };
  }
  return projected && { messages: projected };
}

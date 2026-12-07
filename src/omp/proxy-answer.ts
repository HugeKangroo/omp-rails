import { sessionReceiptEntries } from "./settlement-receipts.ts";
import { retrySettlementWrite } from "../core/store-outbox.ts";
import { recordDiagnostic } from "../core/diagnostics.ts";
import { statSync } from "node:fs";
import { resolveSafeTargetRealpath } from "../core/fs.ts";
import { PROXY_BASES, type ProxyAnswerEvidence } from "../core/graph-types.ts";
import type { Mandate, MandateRevisionRecord } from "../core/types.ts";
import type { EnhanceStore, PersistedFlowCheckpoint } from "../core/store.ts";
export { proxyHumanOnlyReason } from "../flow/machine.ts";
import { stripEvidenceSelectorAndNotes } from "../flow/evidence.ts";
import { snapshotFromCheckpoint } from "../flow/state.ts";
import { hostMessages, visibleText } from "./turn-origin.ts";

const normalizeQuote = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();

function quoteSource(store: EnhanceStore, mandate: Mandate, ctx: any, ref: string): ProxyAnswerEvidence["quoteField"] {
  const quote = normalizeQuote(ref);
  if ((quote.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 6 && (quote.match(/\p{Script=Han}/gu)?.length ?? 0) < 4) return;
  const contains = (s?: string) => s !== undefined && normalizeQuote(s).includes(quote);
  const fields = (m: Mandate | MandateRevisionRecord) => [
    { field: "goal" as const, values: [m.goal] },
    { field: "constraints" as const, values: m.constraints },
    { field: "acceptance" as const, values: m.acceptance },
    { field: "userPrompt" as const, values: m.userPrompt ? [m.userPrompt] : [] },
  ];
  const current = fields(mandate);
  const primary = current.filter(f => f.field !== "userPrompt");
  const exact = primary.find(f => f.values.some(value => normalizeQuote(value) === quote));
  if (exact) return exact.field;
  // A retired clause can still occur in a negation, the launch prompt or chat.
  // In that case require the complete current clause as evidence.
  const retired = mandate.rev > 1 && store.listMandateRevisions(mandate.id).some(r => r.rev < mandate.rev && fields(r).some(f => {
    const active = current.find(c => c.field === f.field)!.values;
    return f.values.some(old => contains(old) && !active.some(value => normalizeQuote(value) === normalizeQuote(old)));
  }));
  if (retired) return;
  const match = current.find(f => f.values.some(contains));
  if (match) return match.field;
  const entries = ctx?.sessionManager?.getBranch?.();
  if (hostMessages(entries).some(m => m.role === "user" && !m.customType && contains(visibleText(m)))) return "currentBranch";
}

function evidenceExists(evidence: ProxyAnswerEvidence, cwd: string, store: EnhanceStore, cp: PersistedFlowCheckpoint): boolean {
  const ref = evidence.evidenceRef;
  switch (evidence.proxyBasis) {
    case "workspace_file": {
      const stripped = stripEvidenceSelectorAndNotes(ref) || ref;
      if (!stripped || stripped === "." || stripped === "./") return false;
      const resolved = resolveSafeTargetRealpath(cwd, stripped);
      if (resolved.escapesWorkspace || !resolved.relPath) return false;
      if (resolved.relPath === ".omp-enhance" || resolved.relPath.startsWith(".omp-enhance/")) return false;
      const stat = statSync(resolved.resolvedPath, { throwIfNoEntry: false });
      return Boolean(stat?.isFile());
    }
    case "prior_handoff": {
      if (store.getHandoff(ref)?.mandateId === cp.mandateId) return true;
      if (snapshotFromCheckpoint(cp).stages.some(s => s.stageId === ref)) return true;
      return store.listArtifacts(cp.mandateId).some(a => a.path === ref)
        || store.listHandoffs(cp.mandateId).some(h => h.stageId === ref || h.artifacts.some(a => a.path === ref));
    }
    case "user_mandate": return Boolean(evidence.quoteField);
  }
}

export function verifyProxyEvidence(
  params: Record<string, unknown>, cwd: string, store: EnhanceStore, cp: PersistedFlowCheckpoint, ctx: any,
): { evidence: ProxyAnswerEvidence & { mandateRev: number } } | { error: string; proxyEvidenceRequired?: true; proxyEvidenceInvalid?: true } {
  const evidenceRef = typeof params.evidenceRef === "string" ? params.evidenceRef.trim() : "";
  const proxyBasis = PROXY_BASES.find(b => b === params.proxyBasis);
  const guide = "请先用只读工具核实目标、工作区文件或上游记录，缺少依据时直接在主会话向用户提问。";
  if (!params.proxyBasis || !evidenceRef) return { proxyEvidenceRequired: true, error: `代答须提供 proxyBasis 和 evidenceRef。${guide}` };
  if (proxyBasis) {
    try {
      const mandate = store.getMandate(cp.mandateId);
      if (mandate) {
        const quoteField = proxyBasis === "user_mandate" ? quoteSource(store, mandate, ctx, evidenceRef) : undefined;
        const evidence = { proxyBasis, evidenceRef, mandateRev: mandate.rev, ...(quoteField ? { quoteField } : {}) };
        if (evidenceExists(evidence, cwd, store, cp)) return { evidence };
      }
    } catch { /* Missing, unreadable or changed evidence cannot authorize a reply. */ }
  }
  return { proxyEvidenceInvalid: true, error: `未能核验代答引用。${guide}` };
}

const oneLine = (s: string) => s.replace(/[\p{Cc}\s]+/gu, " ").trim();
export function formatProxyAnswer(reply: string, { proxyBasis, evidenceRef, mandateRev, quoteField }: ProxyAnswerEvidence): string {
  const source = quoteField ? ` · source=rev${mandateRev}/${quoteField}` : "";
  return `[Coordinator Proxy Answer · basis=${proxyBasis} · ref=${oneLine(evidenceRef)}${source}]\n${reply}`;
}

export function formatProxyNotice(flowId: string, nodes: readonly string[], reply: string, evidence: ProxyAnswerEvidence): string {
  const brief = (s: string) => oneLine(s).slice(0, 100);
  const source = evidence.quoteField ? ` · rev${evidence.mandateRev}/${evidence.quoteField}` : "";
  return `[omp-enhance] 已代答 ${flowId}/${nodes.join(", ")}：${brief(reply)}（依据：${brief(evidence.evidenceRef)}${source}）`;
}

export function replayProxyNotices(pi: any, ctx: any, store: EnhanceStore, currentSession: () => string): void {
  if (!ctx?.hasUI) return;
  const recipient = currentSession();
  const show = (eventId: string, text: string) => {
    if (recipient !== currentSession()) return false;
    const seen = () => {
      try {
        return sessionReceiptEntries(ctx).some((entry: any) => {
          const msg = entry.message ?? entry;
          return msg.customType === "omp-enhance-proxy-receipt" && msg.details?.eventId === eventId;
        });
      } catch { return false; }
    };
    if (seen()) return true;
    try {
      pi?.sendMessage?.({ customType: "omp-enhance-proxy-receipt", content: text, display: true, excludeFromContext: true, details: { eventId } },
        { triggerTurn: false, deliverAs: "followUp" });
    } catch { /* Interactive notification can still present the receipt. */ }
    if (typeof ctx.ui?.notify !== "function") return seen();
    ctx.ui.notify(text, "info");
    return true;
  };
  void retrySettlementWrite(() => store.deliverProxyNotices(recipient, show)).catch(error => {
    recordDiagnostic("proxy:notice", "Could not deliver a proxy answer receipt", { error });
  });
}

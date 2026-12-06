import { statSync } from "node:fs";
import { resolveSafeTargetRealpath } from "../core/fs.ts";
import { PROXY_BASES, type ProxyAnswerEvidence } from "../core/graph-types.ts";
import type { EnhanceStore, PersistedFlowCheckpoint } from "../core/store.ts";
export { proxyHumanOnlyReason } from "../flow/machine.ts";
import { snapshotFromCheckpoint } from "../flow/state.ts";
import { hostMessages, visibleText } from "./turn-origin.ts";

const normalizeQuote = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();

function mandateHasQuote(store: EnhanceStore, id: string, ctx: any, ref: string): boolean {
  const quote = normalizeQuote(ref);
  // Count meaningful characters, allowing shorter CJK quotations with no word separators.
  if ((quote.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 6 && (quote.match(/\p{Script=Han}/gu)?.length ?? 0) < 4) return false;
  const contains = (s?: string) => s !== undefined && normalizeQuote(s).includes(quote);
  const mandate = store.getMandate(id);
  if (mandate && [mandate.goal, mandate.userPrompt, ...mandate.constraints, ...mandate.acceptance].some(contains)) return true;
  if (store.listMandateRevisions(id).some(r => [r.goal, ...r.constraints, ...r.acceptance].some(contains))) return true;
  const entries = ctx?.sessionManager?.getBranch?.() ?? ctx?.sessionManager?.getEntries?.();
  return hostMessages(entries).some(m => m.role === "user" && !m.customType && contains(visibleText(m)));
}

function evidenceExists(evidence: ProxyAnswerEvidence, cwd: string, store: EnhanceStore, cp: PersistedFlowCheckpoint, ctx: any): boolean {
  const ref = evidence.evidenceRef;
  switch (evidence.proxyBasis) {
    case "workspace_file": {
      const path = resolveSafeTargetRealpath(cwd, ref);
      if (path.escapesWorkspace) return false;
      const stat = statSync(path.resolvedPath, { throwIfNoEntry: false });
      return Boolean(stat?.isFile() || stat?.isDirectory());
    }
    case "prior_handoff": {
      if (store.getHandoff(ref)?.mandateId === cp.mandateId) return true;
      if (snapshotFromCheckpoint(cp).stages.some(s => s.stageId === ref)) return true;
      return store.listArtifacts(cp.mandateId).some(a => a.path === ref)
        || store.listHandoffs(cp.mandateId).some(h => h.stageId === ref || h.artifacts.some(a => a.path === ref));
    }
    case "user_mandate": return mandateHasQuote(store, cp.mandateId, ctx, ref);
  }
}

export function verifyProxyEvidence(
  params: Record<string, unknown>, cwd: string, store: EnhanceStore, cp: PersistedFlowCheckpoint, ctx: any,
): { evidence: ProxyAnswerEvidence } | { error: string; proxyEvidenceRequired?: true; proxyEvidenceInvalid?: true } {
  const evidenceRef = typeof params.evidenceRef === "string" ? params.evidenceRef.trim() : "";
  const proxyBasis = PROXY_BASES.find(b => b === params.proxyBasis);
  const guide = "请先用只读工具核实目标、工作区文件或上游记录，缺少依据时直接在主会话向用户提问。";
  if (!params.proxyBasis || !evidenceRef) return { proxyEvidenceRequired: true, error: `代答须提供 proxyBasis 和 evidenceRef。${guide}` };
  if (proxyBasis) {
    const evidence = { proxyBasis, evidenceRef };
    try {
      if (evidenceExists(evidence, cwd, store, cp, ctx)) return { evidence };
    } catch { /* Missing, unreadable or changed evidence cannot authorize a reply. */ }
  }
  return { proxyEvidenceInvalid: true, error: `未能核验代答引用。${guide}` };
}

const oneLine = (s: string) => s.replace(/[\p{Cc}\s]+/gu, " ").trim();
export function formatProxyAnswer(reply: string, { proxyBasis, evidenceRef }: ProxyAnswerEvidence): string {
  return `[Coordinator Proxy Answer · basis=${proxyBasis} · ref=${oneLine(evidenceRef)}]\n${reply}`;
}

export function notifyProxyAnswer(ctx: any, flowId: string, nodes: readonly string[], reply: string, ref: string): void {
  if (!ctx?.hasUI) return;
  const brief = (s: string) => oneLine(s).slice(0, 100);
  try { ctx.ui?.notify?.(`[omp-enhance] 已代答 ${flowId}/${nodes.join(", ")}：${brief(reply)}（依据：${brief(ref)}）`, "info"); }
  catch { /* UI teardown must not turn an accepted resume into a failed tool call. */ }
}

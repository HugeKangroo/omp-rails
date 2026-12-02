import { createHash } from "node:crypto";
import path from "node:path";
import { type EnhanceStore, MandateRevisionConflictError, type ReviseMandateResult } from "../core/store.ts";
import type { EpistemicKind, EpistemicStatus, EvidenceContractSpec, ExpectedCoverageSpec, Mandate, MandateStatus } from "../core/types.ts";
import type { ManagedWorkspace } from "./workspace.ts";

const EPISTEMIC_KINDS: readonly EpistemicKind[] = ["fact", "hypothesis", "inquiry", "decision"];
const EPISTEMIC_STATUSES: readonly EpistemicStatus[] = ["open", "verified", "falsified", "deferred"];
const MANDATE_STATUSES: readonly MandateStatus[] = ["active", "completed", "archived"];
const asString = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export function parsePatchStringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.filter((it): it is string => typeof it === "string" && it.trim().length > 0).map((it) => it.trim()) : undefined;
}

export function parsePatchExpectedCoverage(raw: unknown): ExpectedCoverageSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ExpectedCoverageSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>, filePath = asString(r.filePath), keyField = asString(r.keyField);
    const req = Array.isArray(r.requiredKeys) ? r.requiredKeys.filter((k): k is string | number => (typeof k === "string" && k.trim().length > 0) || (typeof k === "number" && Number.isFinite(k))) : [];
    if (filePath && keyField && req.length > 0) out.push({ filePath, keyField, requiredKeys: req, ...(asString(r.arrayPath) ? { arrayPath: asString(r.arrayPath) } : {}), ...(asString(r.label) ? { label: asString(r.label) } : {}) });
  }
  return out;
}

export function parsePatchEvidenceContracts(raw: unknown): EvidenceContractSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: EvidenceContractSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>, incVals = parsePatchStringArray(r.incompleteStatusValues);
    const c: EvidenceContractSpec = {
      ...(asString(r.filePath) ? { filePath: asString(r.filePath) } : {}), ...(asString(r.expectedCountField) ? { expectedCountField: asString(r.expectedCountField) } : {}),
      ...(asString(r.actualCountField) ? { actualCountField: asString(r.actualCountField) } : {}), ...(asString(r.cursorField) ? { cursorField: asString(r.cursorField) } : {}),
      ...(asString(r.hasMoreField) ? { hasMoreField: asString(r.hasMoreField) } : {}), ...(asString(r.checkStatusField) ? { checkStatusField: asString(r.checkStatusField) } : {}),
      ...(incVals?.length ? { incompleteStatusValues: incVals } : {}), ...(asString(r.missingArrayField) ? { missingArrayField: asString(r.missingArrayField) } : {}),
    };
    if (Object.keys(c).length > 0) out.push(c);
  }
  return out;
}

export function syncMandateScopeToWorkspaceFlow(ws: ManagedWorkspace, mandate: Mandate, opts?: { flowId?: string }): { syncedFlowId?: string } {
  const roomSnap = ws.room.getSnapshot();
  if (opts?.flowId) {
    const existsInRoom = roomSnap.flowId === opts.flowId, cp = !ws.store.isClosed() ? ws.store.getFlowCheckpoint(opts.flowId) : null;
    if ((!existsInRoom && !cp) || (cp && cp.mandateId !== mandate.id)) return {};
    if (existsInRoom) ws.room.syncGoal(mandate.goal);
    if (cp && !ws.store.isClosed()) ws.store.updateFlowRunGoal(opts.flowId, mandate.goal);
    return { syncedFlowId: opts.flowId };
  }
  const byMandate = !ws.store.isClosed() ? ws.store.findFlowCheckpointByMandate(mandate.id) : null;
  const targetFlowId = (mandate.flowId && !ws.store.isClosed() && ws.store.getFlowCheckpoint(mandate.flowId)?.mandateId === mandate.id ? mandate.flowId : undefined) ?? byMandate?.flowId ?? (roomSnap.mandateId === mandate.id ? roomSnap.flowId ?? undefined : undefined);
  if (!targetFlowId) return {};
  if (roomSnap.flowId === targetFlowId) ws.room.syncGoal(mandate.goal);
  if (!ws.store.isClosed()) ws.store.updateFlowRunGoal(targetFlowId, mandate.goal);
  return { syncedFlowId: targetFlowId };
}

export interface ScopeRevisionOutcome {
  scopeUpdated: boolean; steerMode?: "supplement" | "revise"; preemptRecommended?: boolean; mandate?: Mandate; result?: ReviseMandateResult;
  conflict?: { mandateId: string; baseRev: number; currentRev: number; conflictingFields: string[]; currentMandate: Mandate; error: string; requiresRevise?: boolean; conflictingObligations?: string[] };
}

const EXCLUSIVE_REPLACE_RE = /(?:改交|改为交付|换成交付|唯一交付物?(?:改为|为|是)|只要[^，。；\n]{1,24}(?:色样|版本|文件|方案|结果)[，,。；\s]*(?:不要|不作|不再|蓝|旧|原)|不作交付|不再交付|不是交付物|取消交付|不用交付|\b(?:only\s+deliver|sole\s+deliverable|replace\s+.*\s+with|instead\s+of\s+delivering|do\s+not\s+deliver)\b)/i;
const FILE_TOKEN_RE = /([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]{1,8})/g;

export function detectSupplementMandateConflict(mandate: Mandate, suppText: string): string[] {
  const clean = suppText.trim();
  if (!clean) return [];
  const conflicts: string[] = [];
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const reqFiles = new Set<string>();
  for (const src of [mandate.goal, ...mandate.acceptance]) {
    if (/(?:不|勿|不要|禁止|\bnot\b|\bno\b)/i.test(src) && !/(?:非空|不得手写|不得伪造|不得仅凭)/.test(src)) continue;
    for (const m of src.matchAll(FILE_TOKEN_RE)) reqFiles.add(m[1]!);
  }
  if (EXCLUSIVE_REPLACE_RE.test(clean)) {
    conflicts.push(`directive replaces or cancels active deliverable scope (goal="${mandate.goal}")`);
  }
  for (const rf of reqFiles) {
    const base = path.basename(rf);
    const negRe = new RegExp(`(?:${esc(rf)}|${esc(base)})[^。；\\n]{0,24}(?:不作交付|不再交付|不是交付物|不用交|取消|作废)|(?:不作交付|不再交付|不是交付物|不用交|取消)[^。；\\n]{0,24}(?:${esc(rf)}|${esc(base)})`, "i");
    if (negRe.test(clean)) conflicts.push(`negates required deliverable "${rf}" in active acceptance`);
  }
  for (const c of mandate.constraints) {
    if (!/^non-goal\s*:/i.test(c.trim())) continue;
    const body = c.replace(/^non-goal\s*:\s*/i, "").trim();
    const asciiToks = [...body.matchAll(/[A-Za-z0-9_.-]{3,}/g)].map((m) => m[0]!.toLowerCase())
      .filter((t) => !["not", "the", "and", "for", "with", "any", "other", "new", "file", "files", "ppm", "json", "md", "txt", "py"].includes(t));
    for (const tok of asciiToks) {
      const hitRe = new RegExp(`(?<![A-Za-z0-9_.-])${esc(tok)}(?![A-Za-z0-9_.-])`, "i");
      const negInSupp = new RegExp(`(?:不|不要|禁止|未|无需|\\bno\\b|\\bnot\\b)[^，。；\\n]{0,16}${esc(tok)}`, "i");
      if (hitRe.test(clean) && !negInSupp.test(clean)) {
        conflicts.push(`requests "${tok}" which is barred by active constraint "${c}"`);
        break;
      }
    }
  }
  return [...new Set(conflicts)];
}

const deriveImplicitRequestId = (toolCallId: string | undefined, payload: unknown): string | undefined =>
  toolCallId?.trim()
    ? `tc:${toolCallId.trim()}:${createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16)}`
    : undefined;

export function applySteerScopeRevision(
  ws: ManagedWorkspace,
  flowId: string,
  params: Record<string, unknown>,
  opts?: {
    sourceSessionId?: string | null;
    sourceMessageId?: string | null;
    toolCallId?: string;
    steer?: { steerId?: string; text: string; targetRole?: string | null } | null;
    resolvePendingInputId?: string | null;
  },
): ScopeRevisionOutcome {
  const rawMode = asString(params.steerMode);
  if (rawMode && rawMode !== "supplement" && rawMode !== "revise") {
    throw new Error(`Invalid steerMode "${rawMode}" (expected "supplement" or "revise").`);
  }
  const nextGoal = asString(params.goal);
  const nextConstraints = parsePatchStringArray(params.constraints);
  const nextAcceptance = parsePatchStringArray(params.acceptance);
  const nextNonGoals = parsePatchStringArray(params.nonGoals);
  const nextCoverage = parsePatchExpectedCoverage(params.expectedCoverage);
  const nextContracts = parsePatchEvidenceContracts(params.evidenceContracts);
  const hasBreakingPatch = nextGoal !== undefined || nextAcceptance !== undefined || nextNonGoals !== undefined
    || nextCoverage !== undefined || nextContracts !== undefined;
  if (rawMode === "supplement" && hasBreakingPatch) {
    throw new Error('steerMode="supplement" only supports additive info/constraints without replacing goal, acceptance, nonGoals, expectedCoverage, or evidenceContracts; use steerMode="revise" for direction changes.');
  }
  const effectiveMode: "supplement" | "revise" = rawMode === "supplement" ? "supplement" : "revise";
  const requestId = asString(params.requestId) ?? asString(params.idempotencyKey) ?? asString(params.steerId)
    ?? deriveImplicitRequestId(opts?.toolCallId, { flowId, effectiveMode, nextGoal, nextConstraints, nextAcceptance, nextNonGoals, nextCoverage, nextContracts, text: opts?.steer?.text });
  const baseRev = typeof params.baseRev === "number" && Number.isInteger(params.baseRev) ? params.baseRev : undefined;
  const hasScopePatch = hasBreakingPatch || nextConstraints !== undefined;
  if (ws.store.isClosed()) return { scopeUpdated: false, steerMode: effectiveMode, preemptRecommended: false };

  if (effectiveMode === "supplement") {
    const cp = ws.store.getFlowCheckpoint(flowId);
    const curMandate = cp ? ws.store.getMandate(cp.mandateId) : null;
    const suppText = [
      opts?.steer?.text ?? asString(params.message) ?? "",
      ...(nextConstraints?.length ? [`Additional constraints: ${nextConstraints.join("; ")}`] : []),
    ].filter(Boolean).join("\n");
    if (curMandate && suppText) {
      const suppConflicts = detectSupplementMandateConflict(curMandate, suppText);
      if (suppConflicts.length > 0) {
        return {
          scopeUpdated: false, steerMode: "supplement", preemptRecommended: false, mandate: curMandate,
          conflict: {
            mandateId: curMandate.id, baseRev: curMandate.rev, currentRev: curMandate.rev,
            conflictingFields: ["goal", "acceptance", "nonGoals"], currentMandate: curMandate,
            requiresRevise: true, conflictingObligations: suppConflicts,
            error: `steerMode="supplement" conflicts with active Mandate rev ${curMandate.rev} obligations (${suppConflicts.join("; ")}). Re-call enhance_flow(action="steer", steerMode="revise", flowId="${flowId}", goal=..., acceptance=[...], constraints=[...], nonGoals=[...]) so all windows share the updated authoritative scope.`,
          },
        };
      }
    }
    const resolveId = opts?.resolvePendingInputId?.trim();
    try {
      ws.store.resolvePendingFlowInput(flowId, { ...(resolveId ? { inputId: resolveId } : {}), classification: "supplement", status: "resolved" });
    } catch {}
    const appended = opts?.steer && suppText
      ? ws.store.appendFlowSteer(flowId, { ...opts.steer, text: suppText })
      : undefined;
    return {
      scopeUpdated: false, steerMode: "supplement", preemptRecommended: false,
      ...(curMandate ? { mandate: curMandate } : {}),
      ...(appended && curMandate ? { result: { mandate: curMandate, changed: false, changedFields: [], deduped: false, appliedRev: curMandate.rev, currentRev: curMandate.rev, superseded: false, steer: appended } } : {}),
    };
  }

  if (!hasScopePatch && !opts?.steer) {
    return { scopeUpdated: false, steerMode: "revise", preemptRecommended: false };
  }
  try {
    const res = ws.store.reviseMandate({
      flowId,
      ...(asString(params.mandateId) ? { mandateId: asString(params.mandateId) } : {}),
      ...(nextGoal !== undefined ? { goal: nextGoal } : {}),
      ...(nextConstraints !== undefined ? { constraints: nextConstraints } : {}),
      ...(nextNonGoals !== undefined ? { nonGoals: nextNonGoals } : {}),
      ...(nextAcceptance !== undefined ? { acceptance: nextAcceptance } : {}),
      ...(nextCoverage !== undefined ? { expectedCoverage: nextCoverage } : {}),
      ...(nextContracts !== undefined ? { evidenceContracts: nextContracts } : {}),
      ...(requestId ? { requestId } : {}),
      ...(baseRev !== undefined ? { baseRev } : {}),
      ...(opts?.sourceSessionId ? { sourceSessionId: opts.sourceSessionId } : {}),
      ...(opts?.sourceMessageId ? { sourceMessageId: opts.sourceMessageId } : {}),
      ...(opts?.steer ? { steer: opts.steer } : {}),
      ...(opts?.resolvePendingInputId ? { resolvePendingInputId: opts.resolvePendingInputId } : {}),
    });
    if (res.syncedFlowId && ws.room.getSnapshot().flowId === res.syncedFlowId) {
      ws.room.syncGoal(res.mandate.goal);
    }
    return { scopeUpdated: res.changed || res.deduped, steerMode: "revise", preemptRecommended: res.changed, mandate: res.mandate, result: res };
  } catch (err) {
    if (err instanceof MandateRevisionConflictError) {
      return {
        scopeUpdated: false,
        mandate: err.currentMandate,
        conflict: {
          mandateId: err.mandateId, baseRev: err.baseRev, currentRev: err.currentRev,
          conflictingFields: err.conflictingFields, currentMandate: err.currentMandate, error: err.message,
        },
      };
    }
    throw err;
  }
}

export function applyMandateToolSet(
  ws: ManagedWorkspace,
  params: Record<string, unknown>,
  scope?: { sessionId?: string | null; lockedMandate?: Mandate; toolCallId?: string },
  validStatuses?: readonly MandateStatus[],
): { mandate: Mandate; epistemicItems: ReturnType<ManagedWorkspace["store"]["listEpistemicItems"]>; syncedFlowId?: string; deduped?: boolean; superseded?: boolean; conflict?: ScopeRevisionOutcome["conflict"] } {
  const goal = asString(params.goal) ?? scope?.lockedMandate?.goal;
  const explicitFlowId = asString(params.flowId), explicitMandateId = scope?.lockedMandate?.id ?? asString(params.mandateId), status = asString(params.status);
  if (status && validStatuses && !validStatuses.includes(status as MandateStatus)) throw new Error(`Invalid mandate status "${status}".`);
  const constraints = parsePatchStringArray(params.constraints), nonGoals = parsePatchStringArray(params.nonGoals), acceptance = parsePatchStringArray(params.acceptance);
  const expectedCoverage = parsePatchExpectedCoverage(params.expectedCoverage), evidenceContracts = parsePatchEvidenceContracts(params.evidenceContracts);
  const requestId = asString(params.requestId) ?? asString(params.idempotencyKey)
    ?? deriveImplicitRequestId(scope?.toolCallId, { explicitFlowId, explicitMandateId, goal, constraints, nonGoals, acceptance, expectedCoverage, evidenceContracts, status });
  const sourceMessageId = asString(params.sourceMessageId), baseRev = typeof params.baseRev === "number" && Number.isInteger(params.baseRev) ? params.baseRev : undefined;
  if (goal === undefined && constraints === undefined && nonGoals === undefined && acceptance === undefined && expectedCoverage === undefined && evidenceContracts === undefined && status === undefined) {
    throw new Error("enhance_mandate set requires a goal or fields to update.");
  }
  try {
    const res = ws.store.reviseMandate({
      ...(explicitFlowId ? { flowId: explicitFlowId } : {}), ...(explicitMandateId ? { mandateId: explicitMandateId } : {}),
      ...(scope?.sessionId && !scope?.lockedMandate && !explicitFlowId ? { sessionId: scope.sessionId } : {}),
      ...(scope?.sessionId ? { sourceSessionId: scope.sessionId } : {}),
      ...(goal !== undefined ? { goal } : {}), ...(constraints !== undefined ? { constraints } : {}),
      ...(nonGoals !== undefined ? { nonGoals } : {}), ...(acceptance !== undefined ? { acceptance } : {}),
      ...(expectedCoverage !== undefined ? { expectedCoverage } : {}), ...(evidenceContracts !== undefined ? { evidenceContracts } : {}),
      ...(status ? { status: status as MandateStatus } : {}), ...(requestId ? { requestId } : {}),
      ...(sourceMessageId ? { sourceMessageId } : {}), ...(baseRev !== undefined ? { baseRev } : {}),
      allowCreate: !explicitFlowId && !explicitMandateId,
    });
    if (res.syncedFlowId && ws.room.getSnapshot().flowId === res.syncedFlowId) ws.room.syncGoal(res.mandate.goal);
    return {
      mandate: res.mandate, epistemicItems: ws.store.listEpistemicItems(res.mandate.id),
      ...(res.syncedFlowId ? { syncedFlowId: res.syncedFlowId } : {}), ...(res.deduped ? { deduped: true, superseded: res.superseded } : {}),
    };
  } catch (err) {
    if (err instanceof MandateRevisionConflictError) {
      return {
        mandate: err.currentMandate, epistemicItems: ws.store.listEpistemicItems(err.currentMandate.id),
        conflict: { mandateId: err.mandateId, baseRev: err.baseRev, currentRev: err.currentRev, conflictingFields: err.conflictingFields, currentMandate: err.currentMandate, error: err.message },
      };
    }
    throw err;
  }
}

export function executeMandateParams(
  store: EnhanceStore, params: Record<string, unknown>, scope?: { sessionId?: string | null; lockedMandate?: Mandate },
) {
  const action = asString(params.action) ?? "get";
  if (action === "get") {
    const explicitFlowId = asString(params.flowId), explicitMandateId = asString(params.mandateId);
    const mandate = scope?.lockedMandate
      ? (store.getMandate(scope.lockedMandate.id) ?? scope.lockedMandate)
      : (explicitFlowId || explicitMandateId
          ? store.resolveMandateBinding({ flowId: explicitFlowId, mandateId: explicitMandateId, sessionId: scope?.sessionId }).mandate
          : store.getActiveMandate({ sessionId: scope?.sessionId }));
    return { mandate, epistemicItems: mandate ? store.listEpistemicItems(mandate.id) : [] };
  }
  if (action === "add_item") {
    const explicitFlowId = asString(params.flowId), explicitMandateId = asString(params.mandateId);
    const resolved = scope?.lockedMandate
      ? scope.lockedMandate.id
      : (explicitFlowId || explicitMandateId
          ? store.resolveMandateBinding({ flowId: explicitFlowId, mandateId: explicitMandateId, sessionId: scope?.sessionId }).mandate?.id
          : store.getActiveMandate({ sessionId: scope?.sessionId })?.id);
    if (!resolved) throw new Error("enhance_mandate add_item requires an active mandate.");
    const kind = asString(params.kind), statement = asString(params.statement), status = asString(params.status);
    if (!kind || !EPISTEMIC_KINDS.includes(kind as EpistemicKind)) throw new Error("add_item requires kind fact|hypothesis|inquiry|decision.");
    if (!statement) throw new Error("enhance_mandate add_item requires a statement.");
    if (status && !EPISTEMIC_STATUSES.includes(status as EpistemicStatus)) throw new Error(`Invalid epistemic status "${status}".`);
    return {
      item: store.addEpistemicItem({
        mandateId: resolved, kind: kind as EpistemicKind, statement,
        evidenceRef: asString(params.evidenceRef), verificationPlan: asString(params.verificationPlan),
        ...(status ? { status: status as EpistemicStatus } : {}),
        ...(scope?.lockedMandate ? { mandateRev: scope.lockedMandate.rev } : {}),
      }),
    };
  }
  if (action === "update_item") {
    const itemId = asString(params.itemId), status = asString(params.status);
    if (!itemId || !status || !EPISTEMIC_STATUSES.includes(status as EpistemicStatus)) throw new Error("update_item requires itemId and a valid status.");
    return { item: store.updateEpistemicStatus(itemId, status as EpistemicStatus, asString(params.evidenceRef), scope?.lockedMandate?.rev) };
  }
  throw new Error(`Unknown enhance_mandate action "${action}".`);
}

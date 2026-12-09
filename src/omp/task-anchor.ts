import { recordDiagnostic } from "../core/diagnostics.ts";
import { getRoleProtectedGlobs } from "../core/authority.ts";
import { resolveEffectiveWritableScope } from "../core/scope.ts";
import type { FlowUserSteer, Mandate } from "../core/types.ts";
import { snapshotFromCheckpoint } from "../flow/state.ts";
import { collectAllWorkspaceFlowSummaries } from "./flow-delivery.ts";
import { collectWaitingNodes } from "./hub-helpers.ts";
import type { ActiveTurnBindings } from "./session-pool.ts";
import type { ManagedWorkspace } from "./workspace.ts";

const anchorType = "omp-enhance-task-anchor";
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function formatAnchor(data: object): string {
  // Key order from YAML, SQLite or a tool call must not change the prompt prefix.
  const json = JSON.stringify(data, (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return `<${anchorType}>\n${json.replaceAll("<", "\\u003c")}\n</${anchorType}>`;
}

function mandateFields(mandate: Mandate) {
  const { id, rev, goal, constraints, acceptance, stageDraft } = mandate;
  const draft = stageDraft?.baseRev === rev ? stageDraft : null;
  return { id, rev, goal, constraints, acceptance, stageDraft: draft && {
    baseRev: draft.baseRev, draftRev: draft.draftRev, authorRole: draft.authorRole, reason: draft.reason, constraints: draft.constraints, acceptance: draft.acceptance,
  } };
}

function orderedSteers(steers: readonly FlowUserSteer[]) {
  // Legacy receipts have no sequence. Keep their original relative order.
  return [...steers].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)).map(({ text, targetRole, source }) => ({ text, targetRole, source }));
}

interface AnchorFlow {
  cwd: string; flowId: string; goal: string; mandateRev?: number; status: "waiting_input" | "running" | "interrupted" | "pending_verification";
  waitingNodes: ReturnType<typeof collectWaitingNodes>; pendingVerification: readonly string[]; userSteers: readonly FlowUserSteer[];
}

export function buildForegroundTaskAnchor(mandate: Mandate | null, flows: readonly AnchorFlow[]): string | null {
  if (!mandate && !flows.length) return null;
  return formatAnchor({
    mandate: mandate && mandateFields(mandate),
    flows: [...flows].sort((a, b) => compare(a.cwd, b.cwd) || compare(a.flowId, b.flowId)).map(f => ({
      ...f, userSteers: orderedSteers(f.userSteers.filter(s => !s.consumedAt)),
      waitingNodes: [...f.waitingNodes].sort((a, b) => compare(a.nodeId, b.nodeId)).map(n => ({
        nodeId: n.nodeId, questions: n.questions, recipient: n.escalationTarget ?? "user", options: n.options ?? [],
      })),
    })),
  });
}

const EMBEDDED_CONDITIONING_RE = /\n*<omp-enhance-conditioning>\n[\s\S]*?\n<\/omp-enhance-conditioning>\n*/g;
const EMBEDDED_ANCHOR_RE = /\n*<omp-enhance-task-anchor>\n[\s\S]*?\n<\/omp-enhance-task-anchor>\n*/g;

// Some host adapters replay a previously projected system prompt. Replace only
// our own complete blocks; another extension may have added blocks after them.
export function projectForegroundPrompt(existing: readonly unknown[], anchor: string | null, conditioning?: string): unknown[] {
  const result: unknown[] = [];
  let hasAnchor = false, hasConditioning = false;
  for (const block of existing) {
    if (typeof block === "string" && block.startsWith(`<${anchorType}>\n`) && block.endsWith(`\n</${anchorType}>`)) {
      if (!anchor || hasAnchor) continue;
      if (conditioning && !hasConditioning) { result.push(conditioning); hasConditioning = true; }
      result.push(anchor);
      hasAnchor = true;
    } else if (typeof block === "string" && block.startsWith("<omp-enhance-conditioning>\n") && block.endsWith("\n</omp-enhance-conditioning>")) {
      if (conditioning && !hasConditioning) { result.push(conditioning); hasConditioning = true; }
    } else if (typeof block === "string" && (block.includes("<omp-enhance-conditioning>\n") || block.includes(`<${anchorType}>\n`))) {
      const cleaned = block
        .replace(EMBEDDED_CONDITIONING_RE, "\n\n")
        .replace(EMBEDDED_ANCHOR_RE, "\n\n")
        .trim();
      if (cleaned) result.push(cleaned);
    } else {
      result.push(block);
    }
  }
  if (conditioning && !hasConditioning) result.push(conditioning);
  if (anchor && !hasAnchor) result.push(anchor);
  return result;
}

export function tryTaskAnchorProjection<T>(cwd: string, read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    recordDiagnostic("task-anchor:projection", "Task anchor data unavailable for this workspace", { cwd, error, persist: false });
  }
}

function readWorkspaceAnchorFlows(ws: ManagedWorkspace): AnchorFlow[] {
  const flows: AnchorFlow[] = [];
  const live = ws.room.hasActiveLeaseOwnership() ? ws.room.getSnapshot() : null;
  // Query each workspace separately: copied projects can share historical Flow IDs.
  for (const s of collectAllWorkspaceFlowSummaries([ws])) {
    if (!s.flowId) continue;
    const status = s.pendingFollowUp ? "pending_verification" : s.status;
    if (status !== "running" && status !== "waiting_input" && status !== "interrupted" && status !== "pending_verification") continue;
    const cp = ws.store.getFlowCheckpoint(s.flowId);
    const snap = live?.flowId === s.flowId ? live : cp ? snapshotFromCheckpoint(cp, ws.cwd) : null;
    if (!snap) continue;
    const mandate = snap.mandateId ? ws.store.getMandate(snap.mandateId) : null;
    const hasWaiting = status === "waiting_input" || snap.graphSnapshot?.nodes.some(n => n.status === "waiting_input");
    flows.push({
      cwd: ws.cwd, flowId: s.flowId, goal: mandate?.goal ?? s.goal, status, mandateRev: mandate?.rev, waitingNodes: hasWaiting ? collectWaitingNodes(snap) : [],
      pendingVerification: s.pendingVerification ?? [], userSteers: cp?.userSteers ?? snap.userSteers ?? [],
    });
  }
  return flows;
}

export function readForegroundTaskAnchor(
  workspaces: readonly ManagedWorkspace[], origin: ManagedWorkspace, sid: string, hasRole: boolean,
): string | null {
  const open = workspaces.filter(ws => !ws.store.isClosed());
  const flows = open.flatMap(ws => tryTaskAnchorProjection(ws.cwd, () => readWorkspaceAnchorFlows(ws)) ?? []);
  if (!hasRole && !flows.some(f => f.status !== "pending_verification")
      && !open.some(ws => tryTaskAnchorProjection(ws.cwd, () => ws.store.listUndeliveredSettlements(sid).length))) return null;
  let mandate = tryTaskAnchorProjection(origin.cwd, () => origin.store.getActiveMandate({ sessionId: sid }));
  if (!mandate) {
    const primaryFlow = flows.find((f) => f.cwd === origin.cwd && f.status !== "pending_verification") ?? flows.find((f) => f.cwd === origin.cwd);
    if (primaryFlow) {
      mandate = tryTaskAnchorProjection(origin.cwd, () => {
        const cp = origin.store.getFlowCheckpoint(primaryFlow.flowId);
        return cp?.mandateId ? origin.store.getMandate(cp.mandateId) : null;
      });
    }
  }
  return buildForegroundTaskAnchor(mandate ?? null, flows);
}

export function buildStageTaskAnchor(bindings: ActiveTurnBindings): string {
  const { stepCtx, localChecklist, consultations } = bindings;
  const { mandate, role, userSteers, epistemicItems } = stepCtx;
  const { expectedCoverage, evidenceContracts, checkAssertions, requiredChecks } = role.exit;
  return formatAnchor({
    mandate: mandateFields(mandate), roleId: role.id, nodeId: stepCtx.nodeId,
    permissions: { writable: resolveEffectiveWritableScope(role) ?? ["**"], protected: [...getRoleProtectedGlobs(role)] },
    exit: { expectedCoverage, evidenceContracts, checkAssertions, requiredChecks }, localChecklist,
    userSteers: orderedSteers((userSteers ?? []).filter(s =>
      (!s.consumedAt || s.consumedByStage === bindings.stageId) && (!s.targetRole || s.targetRole === role.id || s.targetRole === stepCtx.nodeId))),
    consultations: consultations.map(c => ({
      targetRole: c.targetRole, verdict: c.verdict, observations: c.observations, uncoveredItems: c.uncoveredItems, localChecklist: c.localChecklist,
    })),
    epistemicItems: epistemicItems.filter(e => e.status === "open" && e.mandateId === mandate.id && (e.mandateRev ?? 1) === mandate.rev)
      .map(({ id, kind, statement, evidenceRef, verificationPlan }) => ({ id, kind, statement, evidenceRef, verificationPlan })).sort((a, b) => compare(a.id, b.id)),
  });
}

type ContextMessage = { role?: string; customType?: string; content?: unknown };
export function projectPostCompactionAnchor(
  messages: readonly ContextMessage[], anchorText: string | null, { forceAfterCompaction = false } = {},
): ContextMessage[] | undefined {
  if (!anchorText) return;
  const roles = messages.map(m => m.role);
  const summary = roles.lastIndexOf("compactionSummary");
  if (summary < 0 && !forceAfterCompaction) return;
  const isAnchor = (m: ContextMessage) => m.role === "custom" && m.customType === anchorType;
  const existing = messages.findIndex(isAnchor);
  // A host can report compaction but omit the summary message. Keep preexisting
  // history as a prefix, and leave the latest user turn in its original role.
  const user = roles.lastIndexOf("user");
  const at = summary >= 0 ? summary + 1 : existing >= 0 ? existing : user >= 0 ? user : messages.length;
  if (existing === at && messages[at]?.content === anchorText && !messages.slice(at + 1).some(isAnchor)) return;
  const anchor = { role: "custom", customType: anchorType, content: anchorText, display: false, timestamp: 0 };
  return [...messages.slice(0, at).filter(m => !isAnchor(m)), anchor, ...messages.slice(at).filter(m => !isAnchor(m))];
}

function readStageAnchorBindings(bindings: ActiveTurnBindings): ActiveTurnBindings | undefined {
  const { stepCtx } = bindings;
  const { store } = stepCtx;
  if (store.isClosed()) return;
  const mandate = store.getMandate(stepCtx.mandate.id) ?? stepCtx.mandate;
  const liveSteers = stepCtx.flowId ? store.listFlowSteers(stepCtx.flowId) : [];
  // A stage may intentionally have an empty input view (e.g. independent critique).
  // Refresh bound receipts and include new steers only after delivery to this stage.
  const bound = stepCtx.userSteers ?? stepCtx.observer?.getUserSteers?.() ?? liveSteers;
  const byId = new Map(liveSteers.map(s => [s.steerId, s]));
  const ids = new Set(bound.map(s => s.steerId));
  const userSteers = [
    ...bound.map(s => s.steerId ? byId.get(s.steerId) ?? s : s),
    ...liveSteers.filter(s => s.consumedByStage === bindings.stageId && !ids.has(s.steerId)),
  ];
  return { ...bindings, stepCtx: { ...stepCtx, mandate, userSteers, epistemicItems: store.listEpistemicItems(mandate.id) } };
}

export function projectStageContext(bindings: ActiveTurnBindings, messages?: readonly ContextMessage[]) {
  if (!Array.isArray(messages) || !(bindings.compactedAnchorActive || messages.some(m => m.role === "compactionSummary"))) return;
  const snapshot = tryTaskAnchorProjection(bindings.stepCtx.cwd, () => readStageAnchorBindings(bindings));
  if (!snapshot) return;
  const projected = projectPostCompactionAnchor(messages, buildStageTaskAnchor(snapshot), { forceAfterCompaction: bindings.compactedAnchorActive });
  if (projected) return { messages: projected };
}

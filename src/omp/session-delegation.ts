import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { modelSupportsVision, resolveModelSpec } from "../core/settings.ts";
import type { ConsultationRecord, EnhanceSettings, HandoffEnvelope, InspectedArtifactRef, RoleSpec } from "../core/types.ts";
import { appendDecisionTrailRow } from "../flow/decision-trail.ts";
import { executeFlowGraph } from "../flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../flow/graph.ts";
import type { RoleSessionRunner, WorkPackageResult } from "../flow/orchestrator.ts";
import { mintWorkPackageReceiptId } from "../flow/work-packages.ts";
import { type ActiveTurnBindings, captureConsultationSourceArtifacts, formatResolvedModelLabel, type WarmSessionHandle } from "./session-pool.ts";

const ENHANCE_SRC_ROOT = path.resolve(import.meta.dir, "..");
const extToolCache = new Map<string, { mtimeMs: number; tools: Map<string, any> }>();

export async function resolveForwardedHostTools(input: {
  pi: any; hostCtx?: any; allowedTools: readonly string[]; providedNames: ReadonlySet<string>;
}): Promise<{ tools: any[]; unavailableExpected: string[] }> {
  const { pi, hostCtx, allowedTools, providedNames } = input;
  const allHost: any[] = Array.isArray(pi?.getAllTools?.()) ? pi.getAllTools() : [];
  const builtins = new Set<string>(Object.keys(pi?.pi?.BUILTIN_TOOLS ?? {}));
  const allowedSet = new Set(allowedTools), byPath = new Map<string, Set<string>>();
  const tools: any[] = [], loaded = new Set<string>(), expected = new Set<string>();
  for (const raw of allHost) {
    if (!raw || typeof raw !== "object" || typeof raw.name !== "string") continue;
    const name = raw.name;
    if (!allowedSet.has(name) || providedNames.has(name) || builtins.has(name) || name.startsWith("mcp_")) continue;
    const src = raw.sourceInfo?.source, srcPath = typeof raw.sourceInfo?.path === "string" ? raw.sourceInfo.path : "";
    if (!(src === "extension" || src === "custom" || typeof raw.execute === "function" || (srcPath && !srcPath.startsWith("<builtin")))) continue;
    expected.add(name);
    if (typeof raw.execute === "function") { tools.push(raw); loaded.add(name); continue; }
    if (srcPath && existsSync(srcPath)) {
      const resolved = path.resolve(srcPath);
      if (!resolved.startsWith(ENHANCE_SRC_ROOT + path.sep) && resolved !== ENHANCE_SRC_ROOT) {
        const s = byPath.get(resolved) ?? new Set<string>(); s.add(name); byPath.set(resolved, s); continue;
      }
    }
    if (typeof hostCtx?.invokeTool === "function") {
      tools.push({
        name, label: raw.label ?? name, description: raw.description ?? name,
        parameters: raw.parameters ?? { type: "object", properties: {} },
        ...(raw.readOnlyHint !== undefined ? { readOnlyHint: raw.readOnlyHint } : {}),
        ...(raw.destructiveHint !== undefined ? { destructiveHint: raw.destructiveHint } : {}),
        ...(raw.annotations ? { annotations: raw.annotations } : {}),
        async execute(_id: string, params: unknown) { return await hostCtx.invokeTool(name, params ?? {}); },
      });
      loaded.add(name);
    }
  }
  for (const [extPath, wanted] of byPath) {
    try {
      const mtimeMs = statSync(extPath).mtimeMs;
      let cached = extToolCache.get(extPath);
      if (!cached || cached.mtimeMs !== mtimeMs) {
        const mod = await import(`${pathToFileURL(extPath).href}?v=${mtimeMs}`);
        const factory = typeof mod?.default === "function" ? mod.default : null, map = new Map<string, any>();
        if (factory) {
          const shim = Object.assign(Object.create(Object.getPrototypeOf(pi ?? {})), pi, {
            registerTool(def: any) { if (def && typeof def.name === "string" && typeof def.execute === "function") map.set(def.name, def); },
            registerCommand() {}, registerShortcut() {}, registerFlag() {}, registerMessageRenderer() {}, registerProvider() {}, on() {},
          });
          await factory(shim);
        }
        cached = { mtimeMs, tools: map }; extToolCache.set(extPath, cached);
      }
      for (const name of wanted) { const def = cached.tools.get(name); if (def && !loaded.has(name)) { tools.push(def); loaded.add(name); } }
    } catch {}
  }
  return { tools, unavailableExpected: [...expected].filter((n) => !loaded.has(n)) };
}

export function inspectChildRuntimeTools(session: any): string[] | null {
  const fromActive = typeof session?.getActiveToolNames === "function" ? session.getActiveToolNames() : null;
  if (Array.isArray(fromActive) && fromActive.length > 0) return fromActive.filter((n): n is string => typeof n === "string");
  const fromAgent = Array.isArray(session?.agent?.state?.tools) ? session.agent.state.tools.map((t: any) => t?.name).filter((n: unknown): n is string => typeof n === "string") : null;
  return fromAgent && fromAgent.length > 0 ? fromAgent : null;
}

export async function executeDelegatedWorkPackage(input: {
  cur: ActiveTurnBindings; targetRole: RoleSpec; envelope: HandoffEnvelope;
  acceptance?: readonly string[]; requestKey?: string; replacesPackageId?: string; fallbackRunner: RoleSessionRunner;
}): Promise<{ payload: Record<string, unknown>; isError: boolean }> {
  const { cur, targetRole, envelope, acceptance, requestKey, replacesPackageId, fallbackRunner } = input;
  const sourceArtifacts = captureConsultationSourceArtifacts(cur.stepCtx.cwd, envelope.artifacts);
  const brief = envelope.summary;
  let wpRes: WorkPackageResult;

  if (cur.stepCtx.delegateWorkPackage && cur.stepCtx.nodeId) {
    wpRes = await cur.stepCtx.delegateWorkPackage({
      requesterNodeId: cur.stepCtx.nodeId, targetRole, brief, ...(acceptance?.length ? { acceptance } : {}),
      ...(requestKey?.trim() ? { requestKey: requestKey.trim() } : {}), ...(replacesPackageId?.trim() ? { replacesPackageId: replacesPackageId.trim() } : {}),
      upstreamHandoff: envelope, signal: cur.stepCtx.signal,
    });
  } else {
    const rolesMap = new Map<string, RoleSpec>([[targetRole.id, targetRole]]);
    const spec = compileLinearChain([targetRole], brief, { maxRepairRounds: 1 });
    if (acceptance?.length) {
      for (const n of spec.nodes) {
        if (n.kind === "role") n.brief = { owns: typeof n.brief === "string" ? n.brief : (n.brief?.owns ?? brief), acceptance: [...acceptance] };
      }
    }
    const validation = validateFlowGraph({ spec, roles: rolesMap, isGitRepo: false });
    if (!validation.ok) {
      wpRes = { ok: false, status: "invalid_graph", workPackageNodeIds: [], terminalNodeId: "", envelope: null, phaseEnvelopes: [], error: validation.issues.map((i) => i.message).join(" | ") };
    } else {
      const wpFlowId = cur.stepCtx.flowId ?? `wp-${Date.now().toString(36)}`;
      const sub = await executeFlowGraph({
        cwd: cur.stepCtx.cwd, store: cur.stepCtx.store, flowId: wpFlowId,
        mandate: cur.stepCtx.mandate, spec, validation, roles: rolesMap, runner: fallbackRunner,
        initialHandoff: envelope, userSteers: cur.stepCtx.userSteers, observer: cur.stepCtx.observer,
        supervisor: cur.stepCtx.supervisor, signal: cur.stepCtx.signal,
      });
      const nodeIds = sub.finalState.nodeOrder;
      const phaseEnvelopes = nodeIds.map((id) => sub.finalState.nodes[id]?.lastHandoff).filter((e): e is HandoffEnvelope => Boolean(e));
      const env = sub.finalEnvelope ?? phaseEnvelopes.at(-1) ?? null;
      wpRes = {
        ok: sub.status === "completed", status: sub.status, workPackageId: wpFlowId,
        ...(sub.status === "completed" ? { receiptId: mintWorkPackageReceiptId(wpFlowId, env?.id) } : {}),
        workPackageNodeIds: nodeIds, terminalNodeId: nodeIds.at(-1) ?? targetRole.id, envelope: env,
        phaseEnvelopes, ...(sub.reason ? { error: sub.reason } : {}),
      };
    }
  }

  const inspectedMap = new Map<string, InspectedArtifactRef>();
  for (const env of wpRes.phaseEnvelopes) for (const a of env.artifacts) inspectedMap.set(a.path, { path: a.path, sha256: a.sha256 });
  const obs = wpRes.phaseEnvelopes.flatMap((e) => [e.summary, ...e.verifiedFacts.map((f) => `${f.claim} [${f.evidenceRef}]`)].filter(Boolean));
  const checks = wpRes.phaseEnvelopes.flatMap((e) => e.verificationScope?.checks ?? []);
  const uncovered = [...new Set(wpRes.phaseEnvelopes.flatMap((e) => [...(e.verificationScope?.unchecked ?? []), ...(e.verificationScope?.environmentGaps ?? [])]).map((s) => s.trim()).filter(Boolean))];
  const workPackageId = wpRes.workPackageId;
  const receiptId = wpRes.receiptId ?? (wpRes.ok ? mintWorkPackageReceiptId(workPackageId ?? targetRole.id, wpRes.envelope?.id) : undefined);
  const rec: ConsultationRecord = {
    targetRole: targetRole.id, ...(wpRes.envelope?.id ? { handoffId: wpRes.envelope.id } : {}),
    ...(workPackageId ? { workPackageId } : {}), ...(replacesPackageId?.trim() ? { replacesPackageId: replacesPackageId.trim() } : {}),
    ...(receiptId ? { receiptId } : {}),
    verdict: wpRes.ok ? (wpRes.envelope?.verdict ?? "ready") : (wpRes.envelope?.verdict ?? "blocked"),
    inspectedPaths: [...inspectedMap.keys()].sort(),
    ...(inspectedMap.size > 0 ? { inspectedFiles: [...inspectedMap.values()].sort((a, b) => a.path.localeCompare(b.path)) } : {}),
    ...(sourceArtifacts.length > 0 ? { sourceArtifacts: [...sourceArtifacts] } : {}),
    ...(obs.length > 0 ? { observations: obs.slice(0, 12) } : {}),
    ...(uncovered.length > 0 ? { uncoveredItems: uncovered } : {}),
    ...(checks.length > 0 ? { verificationChecks: checks } : {}),
    returnedAt: new Date().toISOString(),
  };
  cur.consultations.push(rec);
  if (cur.stepCtx.flowId && !cur.stepCtx.store.isClosed()) {
    try {
      const artNote = rec.inspectedPaths.length ? ` artifacts=[${rec.inspectedPaths.slice(0, 6).join(", ")}]` : "";
      cur.stepCtx.store.appendFlowBoardEvent(cur.stepCtx.flowId, {
        nodeId: cur.stepCtx.nodeId ?? null, kind: "finding", speaker: "host", target: "all",
        text: `[Host WorkPackage Receipt ${receiptId ?? "unverified"}] pkg=${workPackageId ?? targetRole.id} role=${targetRole.id} status=${wpRes.status} verdict=${rec.verdict}${artNote}`,
        metadata: { ...(receiptId ? { receiptId } : {}), ...(workPackageId ? { workPackageId } : {}), ...(replacesPackageId?.trim() ? { replacesPackageId: replacesPackageId.trim() } : {}), targetRole: targetRole.id, status: wpRes.status, verdict: rec.verdict, ...(wpRes.envelope?.id ? { handoffId: wpRes.envelope.id } : {}) },
      });
    } catch {}
  }
  return {
    isError: !wpRes.ok,
    payload: {
      handoff: envelope,
      delegated: { ok: wpRes.ok, status: wpRes.status, ...(workPackageId ? { workPackageId } : {}), ...(receiptId ? { receiptId } : {}), envelope: wpRes.envelope, phaseEnvelopes: wpRes.phaseEnvelopes, consultationOnly: false, workflowGatesBypassed: false, ...(wpRes.error ? { error: wpRes.error } : {}) },
      consultation: rec, ...(workPackageId ? { workPackageId } : {}), ...(receiptId ? { receiptId } : {}),
      workPackageNodeIds: wpRes.workPackageNodeIds, terminalNodeId: wpRes.terminalNodeId,
      consultationOnly: false, deliveryScope: "work_package", workflowGatesBypassed: false,
    },
  };
}

export async function maybeEscalateSessionToBrain(input: {
  cur: ActiveTurnBindings; childSession: any; settings?: EnhanceSettings; pi: any; hostCtx: any;
  currentModelLabel: string; activeHandle: WarmSessionHandle | null; error: unknown;
}): Promise<{ escalated: true; modelLabel: string; visionCapable: boolean | null } | { escalated: false }> {
  const { cur, childSession, settings, pi, hostCtx, currentModelLabel, activeHandle, error } = input;
  const brainSpec = settings?.brainModel?.trim(), threshold = settings?.escalateToBrainAfterFailures ?? 2;
  if (!brainSpec || threshold <= 0 || cur.escalatedToBrain || (cur.consecutiveHandoffErrors ?? 0) < threshold) return { escalated: false };
  if (typeof childSession?.setModel !== "function") return { escalated: false };
  const brainModel = resolveModelSpec(brainSpec, hostCtx, pi);
  if (!brainModel) return { escalated: false };
  const nextLabel = formatResolvedModelLabel(brainModel, brainSpec);
  if (nextLabel === currentModelLabel) return { escalated: false };
  try {
    await childSession.setModel(brainModel);
    cur.escalatedToBrain = true;
    const visionCapable = modelSupportsVision(brainModel);
    cur.modelLabel = nextLabel; cur.visionCapable = visionCapable;
    if (activeHandle) { activeHandle.modelLabel = nextLabel; activeHandle.visionCapable = visionCapable; activeHandle.escalatedToBrain = true; }
    cur.stepCtx.observer?.onStageModelResolved?.(cur.stageId, nextLabel);
    if (cur.stepCtx.flowId && !cur.stepCtx.store.isClosed()) {
      const reason = (error instanceof Error ? error.message : String(error)).slice(0, 180);
      try {
        cur.stepCtx.store.appendFlowBoardEvent(cur.stepCtx.flowId, {
          nodeId: cur.stepCtx.nodeId ?? null, kind: "system", speaker: "orchestrator", target: cur.stepCtx.role.id,
          text: `[Orchestrator Escalation] Hot-switched ${currentModelLabel} → ${nextLabel} after ${cur.consecutiveHandoffErrors} consecutive handoff errors (${reason}).`,
        });
      } catch {}
      appendDecisionTrailRow(cur.stepCtx.cwd, cur.stepCtx.flowId, {
        phase: "escalate", decision: `hot_switch:${cur.stepCtx.nodeId ?? cur.stepCtx.role.id}`, why: reason,
        evidence: `stage:${cur.stageId}`, result: `${currentModelLabel} -> ${nextLabel}`,
      });
    }
    return { escalated: true, modelLabel: nextLabel, visionCapable };
  } catch { return { escalated: false }; }
}

const ABS_EXT_PATH_RE = /(?<![A-Za-z0-9_.:/-])(\/(?:private\/)?(?:tmp|var|Users|home|opt|etc|mnt|Volumes)\/[^\s"'`),;:\]}]+)/g;
const REL_PARENT_PATH_RE = /(?<![A-Za-z0-9_.-])(\.\.(?:\/[^\s"'`),;:\]}]+)+)/g;

export function createStageTempDir(flowId: string | null | undefined, stageId: string): string {
  const safe = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40) || "stage";
  const dir = path.join(os.tmpdir(), "omp-enhance-stage", `${safe(flowId ?? "adhoc")}-${safe(stageId)}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function cleanupStageTempDir(dir: string | null | undefined): void {
  if (!dir) return;
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

export function extractAllowedExternalReadPaths(stepCtx: {
  cwd: string; mandate: { goal: string; userPrompt?: string; constraints: readonly string[]; acceptance: readonly string[] };
  upstreamHandoff?: HandoffEnvelope | null; upstreamHandoffs?: readonly HandoffEnvelope[];
  userSteers?: readonly { text: string }[]; nodeBrief?: string; nodeAcceptance?: readonly string[];
}): string[] {
  const ups = stepCtx.upstreamHandoffs?.length ? stepCtx.upstreamHandoffs : (stepCtx.upstreamHandoff ? [stepCtx.upstreamHandoff] : []);
  const texts = [
    stepCtx.mandate.goal, stepCtx.mandate.userPrompt ?? "", ...stepCtx.mandate.constraints, ...stepCtx.mandate.acceptance,
    stepCtx.nodeBrief ?? "", ...(stepCtx.nodeAcceptance ?? []), ...(stepCtx.userSteers ?? []).map((s) => s.text),
    ...ups.flatMap((u) => [u.summary, ...u.artifacts.map((a) => a.path), ...u.verifiedFacts.flatMap((f) => [f.claim, f.evidenceRef]), ...u.openRisks]),
  ].filter(Boolean);
  const out = new Set<string>();
  for (const txt of texts) {
    for (const m of txt.matchAll(ABS_EXT_PATH_RE)) out.add(path.resolve(m[1]!.replace(/[.,;:!?)]+$/, "")));
    for (const m of txt.matchAll(REL_PARENT_PATH_RE)) out.add(path.resolve(stepCtx.cwd, m[1]!.replace(/[.,;:!?)]+$/, "")));
  }
  return [...out];
}

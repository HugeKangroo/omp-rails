import { compileDelegatedAuthority } from "../core/authority.ts";
import { readFlowTranscript } from "../core/transcript-query.ts";
import { buildSharedCheckSchemas } from "./flow-schema.ts";
import { authorizeBudgetTool, checkpointBudgetPause, mandateCheckpoint } from "./budget-authority.ts";
import { canRoleDelegateTo, canRoleDispatch, canRoleUseCompanionTool, resolveRoleActiveTools } from "../core/policy.ts";
import { isVisionSpecialistRole, modelSupportsVision, normalizeUsageSummary } from "../core/settings.ts";
import { JobIdempotencyConflictError, MandateRevisionConflictError, type EnhanceStore } from "../core/store.ts";
import type {
  ConsultationRecord, EnhanceSettings, EpistemicKind, EpistemicStatus, HandoffVerdict, Mandate, MandateStatus,
  ReworkCategory, RoleSpec, UsageSummary, VerificationCheckItem, VerificationCheckStatus,
  VerificationScope, VerifiedFact,
} from "../core/types.ts";
import { runDomainStagePrepare } from "../flow/domain-verifiers.ts";
import { BoundaryViolationError, createAndVerifyHandoff } from "../flow/handoff.ts";
import { executeRoleStep, type RoleStepContext, type RoleSupervisorConfig } from "../flow/orchestrator.ts";
import { cancelJobAsync, readJobLogTail, reconcileJobs, startBackgroundJob } from "../jobs/runner.ts";
import { watchBackgroundJob, type SupervisorInspector } from "../jobs/supervisor.ts";
import { applyMandateToolSet, executeMandateParams, parsePatchStringArray } from "./flow-scope-sync.ts";
import { registerFlowTool } from "./flow-tool.ts";
import type { WorkspaceHub } from "./hub.ts";
import { buildConsultationRecord, captureConsultationSourceArtifacts, createForegroundConsultationObserver, formatConsultationResultPayload } from "./session-pool.ts";
import type { ForegroundWorkflowController } from "./workflow-fg.ts";
import type { WorkspaceRuntime } from "./workspace.ts";
export type { WorkspaceRuntime };

const EPISTEMIC_KINDS: readonly EpistemicKind[] = ["fact", "hypothesis", "inquiry", "decision"];
const EPISTEMIC_STATUSES: readonly EpistemicStatus[] = ["open", "verified", "falsified", "deferred"];
const MANDATE_STATUSES: readonly MandateStatus[] = ["active", "completed", "archived"];
const VERDICTS: readonly HandoffVerdict[] = ["ready", "needs_input", "rejected", "blocked"];
const REWORK_CATEGORIES: readonly ReworkCategory[] = ["goal_revision", "artifact_fix", "rubric_revision"];

const asString = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const asStringArray = (v: unknown): string[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const items = v.filter((it): it is string => typeof it === "string" && it.trim().length > 0);
  return items.length > 0 ? items : undefined;
};
export const asVerifiedFacts = (v: unknown): VerifiedFact[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const facts = v.flatMap((it): VerifiedFact[] => {
    if (typeof it !== "object" || it === null) return [];
    const r = it as Record<string, unknown>, claim = asString(r.claim), evidenceRef = asString(r.evidenceRef);
    const basis = r.basis === "verified_source" || r.basis === "executor_inference" ? r.basis : undefined;
    const impact = asString(r.impact);
    return claim && evidenceRef ? [{ claim, evidenceRef, ...(basis ? { basis } : {}), ...(impact ? { impact } : {}) }] : [];
  });
  return facts.length > 0 ? facts : undefined;
};

const parseStringRecord = (v: unknown): Record<string, string> | undefined => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) if (k.trim() && typeof val === "string" && val.trim()) out[k.trim()] = val.trim();
  return Object.keys(out).length > 0 ? out : undefined;
};
const CHECK_STATUSES: readonly VerificationCheckStatus[] = ["pending", "passed", "failed"];
export function parseVerificationScopeParam(v: unknown): VerificationScope | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const r = v as Record<string, unknown>, checked = asStringArray(r.checked) ?? [], unchecked = asStringArray(r.unchecked), environmentGaps = asStringArray(r.environmentGaps);
  const checks: VerificationCheckItem[] = Array.isArray(r.checks)
    ? r.checks.flatMap((it): VerificationCheckItem[] => {
        if (!it || typeof it !== "object" || Array.isArray(it)) return [];
        const c = it as Record<string, unknown>, id = asString(c.id), status = asString(c.status), inDig = parseStringRecord(c.inputDigests);
        if (!id || !status || !CHECK_STATUSES.includes(status as VerificationCheckStatus)) return [];
        return [{
          id, status: status as VerificationCheckStatus,
          ...(asString(c.label) ? { label: asString(c.label) } : {}), ...(asString(c.artifactPath) ? { artifactPath: asString(c.artifactPath) } : {}),
          ...(asString(c.artifactSha256) ? { artifactSha256: asString(c.artifactSha256) } : {}), ...(asString(c.evidenceRef) ? { evidenceRef: asString(c.evidenceRef) } : {}),
          ...(asString(c.detail) ? { detail: asString(c.detail) } : {}), ...(asString(c.scenario) ? { scenario: asString(c.scenario) } : {}),
          ...(asString(c.verifierId) ? { verifierId: asString(c.verifierId) } : {}), ...(asString(c.supersedesCheckId) ? { supersedesCheckId: asString(c.supersedesCheckId) } : {}),
          ...(inDig ? { inputDigests: inDig } : {}),
        }];
      })
    : [];
  if (checked.length === 0 && !unchecked && !environmentGaps && checks.length === 0) return undefined;
  return { checked, ...(unchecked ? { unchecked } : {}), ...(environmentGaps ? { environmentGaps } : {}), ...(checks.length > 0 ? { checks } : {}) };
}
export function buildVerificationScopeSchema(kit: ReturnType<typeof schemaKit>, requireChecked = false): unknown {
  const checkItemSchema = kit.obj({
    id: kit.str("Stable check id"),
    label: kit.str("Human-readable check description"),
    status: kit.en(CHECK_STATUSES, "'passed' | 'failed' | 'pending'"),
    artifactPath: kit.str("Workspace file path bound to this check"),
    artifactSha256: kit.str("Optional verified SHA-256 digest"),
    evidenceRef: kit.str("toolCallId, workspace path[:line], or accessed URL proving passed status"),
    detail: kit.str("Concise observed result or failure detail"),
    scenario: kit.str("Optional scenario/case label"),
    verifierId: kit.str("Optional verifier role/node id"),
    supersedesCheckId: kit.str("Prior check id superseded by this re-check"),
    inputDigests: kit.rec(kit.str(), "Map of inspected input path -> sha256"),
  }, ["id", "status"]);
  return kit.obj({
    checked: kit.arr(kit.str(), "Checks actually executed and verified in this turn"),
    unchecked: kit.arr(kit.str(), "Mandate-required checks NOT yet executed (leave empty for FYI notes)"),
    environmentGaps: kit.arr(kit.str(), "Missing mandate-required runtime tools/environments preventing verification"),
    checks: kit.arr(checkItemSchema, "Structured per-artifact verification receipts"),
  }, requireChecked ? ["checked"] : [], "Honest scope of what was verified vs left pending");
}
export function buildStageHandoffSchema(kit: ReturnType<typeof schemaKit>): unknown {
  return kit.obj({
    verdict: kit.en(
      VERDICTS,
      "'ready' when done; 'needs_input' to ask blocking question; 'rejected' (needs feedbackForUpstream) on audit fail; 'blocked' if stuck",
    ),
    summary: kit.str("Concise factual summary of what was accomplished, observed, or blocked"),
    toTarget: kit.str("Target specialist role id ONLY when delegateNow=true (omit for normal stage completion)"),
    delegateNow: kit.bool("Set true ONLY to consult/delegate mid-turn to toTarget instead of ending your stage"),
    delegationMode: kit.en(["advisory", "work_package"], "'advisory' (default quick single-turn consult) or 'work_package' (full sub-workflow with exit gates)"),
    workPackageAcceptance: kit.arr(kit.str(), "Measurable acceptance criteria when delegationMode='work_package'"),
    requestKey: kit.str("Stable idempotency key for work_package retries"),
    replacesPackageId: kit.str("Prior workPackageId replaced by this revised delegation"),
    artifactPaths: kit.arr(kit.str(), "Workspace-relative paths of key deliverables created, modified, or inspected"),
    deletedFiles: kit.arr(kit.str(), "Workspace-relative paths intentionally deleted in this turn"),
    verifiedFacts: kit.arr(kit.obj({
      claim: kit.str("Concrete factual claim"),
      evidenceRef: kit.str("Exact workspace path[:line], observed toolCallId, artifact sha256, or accessed URL"),
      basis: kit.en(["verified_source", "executor_inference"], "Source basis of this claim"),
      impact: kit.str("Why this fact matters for downstream decisions"),
    }, ["claim", "evidenceRef"]), "Evidence-backed facts verified during this turn"),
    openRisks: kit.arr(kit.str(), "Non-blocking caveats, residual risks, or FYI observations"),
    questionsForUser: kit.arr(kit.str(), "Concrete decision questions (required when verdict='needs_input')"),
    escalationTarget: kit.en(["coordinator", "user"], "Set 'coordinator' if main coordinator can answer from workspace/mandate, else 'user'"),
    feedbackForUpstream: kit.str("Concrete file:line reproduction & fix instructions (REQUIRED when verdict='rejected')"),
    winnerNodeId: kit.str("Selected winning candidate node id when acting as judge"),
    verificationScope: buildVerificationScopeSchema(kit, false),
    reworkCategory: kit.en(REWORK_CATEGORIES, "Classification of rework when verdict='rejected'"),
  }, ["verdict", "summary"]);
}
export const parseReworkCategoryParam = (v: unknown): ReworkCategory | undefined => { const s = asString(v); return s && REWORK_CATEGORIES.includes(s as ReworkCategory) ? (s as ReworkCategory) : undefined; };
export function schemaKit(pi: any) {
  const T = pi?.typebox?.Type;
  const withDesc = (desc?: string) => (desc ? { description: desc } : undefined);
  const opt = (v: unknown): unknown => {
    if (!T?.Optional) return v;
    const desc = v && typeof v === "object" && typeof (v as { description?: unknown }).description === "string"
      ? (v as { description: string }).description
      : undefined;
    return T.Union && T.Null
      ? T.Optional(desc ? T.Union([v, T.Null()], { description: desc }) : T.Union([v, T.Null()]))
      : T.Optional(v);
  };
  return {
    str: (desc?: string): unknown => (T?.String ? T.String(withDesc(desc)) : { type: "string", ...(desc ? { description: desc } : {}) }),
    num: (desc?: string): unknown => (T?.Number ? T.Number(withDesc(desc)) : { type: "number", ...(desc ? { description: desc } : {}) }),
    bool: (desc?: string): unknown => (T?.Boolean ? T.Boolean(withDesc(desc)) : { type: "boolean", ...(desc ? { description: desc } : {}) }),
    arr: (item: unknown, desc?: string): unknown => (T?.Array ? T.Array(item, withDesc(desc)) : { type: "array", items: item, ...(desc ? { description: desc } : {}) }),
    en: (values: readonly string[], desc?: string): unknown =>
      T?.Union ? T.Union(values.map((v: string) => T.Literal(v)), withDesc(desc)) : { type: "string", enum: values, ...(desc ? { description: desc } : {}) },
    anyOf: (variants: readonly unknown[], desc?: string): unknown =>
      T?.Union ? T.Union([...variants], withDesc(desc)) : { anyOf: [...variants], ...(desc ? { description: desc } : {}) },
    rec: (value: unknown, desc?: string): unknown =>
      T?.Record ? T.Record(T.String(), value, withDesc(desc)) : { type: "object", additionalProperties: value, ...(desc ? { description: desc } : {}) },
    obj: (props: Record<string, unknown>, req: string[], desc?: string): unknown =>
      T?.Object
        ? T.Object(
            Object.fromEntries(Object.entries(props).map(([k, v]) => [k, req.includes(k) ? v : opt(v)])),
            { additionalProperties: false, ...(desc ? { description: desc } : {}) },
          )
        : { type: "object", properties: props, required: req, additionalProperties: false, ...(desc ? { description: desc } : {}) },
  };
}
function extractForegroundUsage(ctx: any): UsageSummary | null {
  const direct = normalizeUsageSummary(ctx?.getLastAssistantMessage?.()?.usage);
  if (direct) return direct;
  const entries: any[] = ctx?.sessionManager?.getBranch?.() ?? ctx?.sessionManager?.getEntries?.() ?? [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i], msg = e?.type === "message" ? e.message : e;
    const u = msg?.role === "assistant" && msg?.usage ? normalizeUsageSummary(msg.usage) : null;
    if (u) return u;
  }
  return null;
}
const toolResult = (payload: unknown, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) });
const toolError = (error: unknown) => error instanceof JobIdempotencyConflictError
  ? toolResult({ ok: false, conflict: true, idempotencyKey: error.idempotencyKey, existingJobId: error.existingJobId, existingCommand: error.existingCommand, existingCwd: error.existingCwd, requestedCommand: error.requestedCommand, requestedCwd: error.requestedCwd, error: error.message }, true)
  : toolResult({ error: error instanceof Error ? error.message : String(error) }, true);

async function executeJobParams(input: {
  store: EnhanceStore; cwd: string; role: RoleSpec | null; params: Record<string, unknown>;
  settings: EnhanceSettings; supervisor?: RoleSupervisorConfig;
  defaultMandateId?: string | null; defaultGoal?: string; signal?: AbortSignal;
  onJobStarted?: (jobId: string) => void;
}) {
  const action = asString(input.params.action);
  const perm = canRoleUseCompanionTool(input.role, "enhance_job", action ?? "start");
  if (!perm.allowed) throw new Error(perm.reason);

  // Both entry points pass through the same authorization and job reservation.
  const launch = (command: string) => {
    const permission = canRoleUseCompanionTool(input.role, "enhance_job", "start");
    if (!permission.allowed) throw new Error(permission.reason);
    const job = startBackgroundJob({
      store: input.store, cwd: input.cwd, command,
      mandateId: asString(input.params.mandateId) ?? input.defaultMandateId ?? null,
      hypothesisId: asString(input.params.hypothesisId),
      idempotencyKey: asString(input.params.idempotencyKey),
      inputPaths: asStringArray(input.params.inputPaths),
    });
    if (!job.reused) input.onJobStarted?.(job.jobId);
    return job;
  };
  if (action === "start") {
    const command = asString(input.params.command);
    if (!command) throw new Error("enhance_job start requires a command.");
    const job = launch(command);
    return { job, ...(job.reused ? { reused: true } : {}) };
  }
  if (action === "list" || action === "reconcile") { reconcileJobs(input.store); return { jobs: input.store.listJobs() }; }
  if (action === "tail") {
    reconcileJobs(input.store);
    const job = asString(input.params.jobId) ? input.store.getJob(asString(input.params.jobId)!) : null;
    if (!job) throw new Error("enhance_job tail requires a known jobId.");
    return { job, tail: readJobLogTail(job) };
  }
  if (action === "cancel") {
    const jobId = asString(input.params.jobId);
    if (!jobId) throw new Error("enhance_job cancel requires a jobId.");
    return { job: await cancelJobAsync(input.store, jobId) };
  }
  if (action === "watch") {
    const jobId = asString(input.params.jobId), command = asString(input.params.command);
    const job = jobId ? input.store.getJob(jobId) : command ? launch(command) : null;
    if (!job) throw new Error(jobId ? `Unknown jobId "${jobId}".` : "enhance_job watch requires a jobId or command.");
    const supEnabled = input.settings.supervisorEnabled !== false && Boolean(input.supervisor);
    const delaySec = typeof input.params.initialDelaySec === "number" && Number.isFinite(input.params.initialDelaySec)
      ? Math.max(0, input.params.initialDelaySec) : input.settings.supervisorInitialDelaySec;
    const result = await watchBackgroundJob({
      store: input.store, jobId: job.jobId, supervisorEnabled: supEnabled,
      ...(supEnabled && input.supervisor ? { supervisorRole: input.supervisor.role, inspector: input.supervisor.inspector as SupervisorInspector } : {}),
      goal: asString(input.params.goal) ?? input.defaultGoal ?? job.command,
      initialDelayMs: delaySec * 1000, signal: input.signal,
    });
    return { started: !jobId && !job.reused, ...(job.reused ? { reused: true } : {}), ...result };
  }
  throw new Error(`Unknown enhance_job action "${action}".`);
}

export function buildStageCompanionTools(
  pi: any, stepCtx: RoleStepContext, settings: EnhanceSettings, onJobStarted?: (jobId: string) => void,
  opts?: {
    getStepCtx?: () => RoleStepContext; isConsultationStage?: boolean; onSelfMandateUpdated?: (mandate: Mandate) => void;
    getLocalChecklist?: () => { acceptance: string[]; constraints: string[] } | null;
    onLocalChecklistUpdated?: (cl: { acceptance: string[]; constraints: string[] }) => void;
  },
): any[] {
  const kit = schemaKit(pi), fallbackCtx = opts?.getStepCtx ? undefined : stepCtx;
  const getCtx = (): RoleStepContext => opts?.getStepCtx?.() ?? fallbackCtx!;
  const allowReadTranscript = canRoleUseCompanionTool(stepCtx.role, "enhance_mandate", "read_transcript").allowed;
  const stageMandateActions = allowReadTranscript
    ? ["set", "get", "add_item", "update_item", "post_board", "read_board", "read_transcript"]
    : ["set", "get", "add_item", "update_item", "post_board", "read_board"];
  const tools: any[] = [{
    name: "enhance_mandate", label: "Stage Mandate, Epistemic & Flow Board", loadMode: "essential",
    description: allowReadTranscript
      ? "Read the Mandate, save a stage draft or local checklist, update epistemic items, use the Flow Board, or query an archived stage."
      : "Read the Mandate, save a stage draft or local checklist, update epistemic items, or use the Flow Board.",
    parameters: kit.obj({
      action: kit.en(stageMandateActions, "Action: get/set stage draft, add_item/update_item epistemic fact, post_board/read_board finding, or read_transcript"),
      constraints: kit.arr(kit.str(), "Additive stage-draft constraints when action='set'"),
      acceptance: kit.arr(kit.str(), "Additive measurable acceptance criteria when action='set'"),
      reason: kit.str("Rationale for stage-draft update"),
      status: kit.en([...MANDATE_STATUSES, ...EPISTEMIC_STATUSES], "Epistemic item status when adding/updating"),
      kind: kit.en(EPISTEMIC_KINDS, "Epistemic item kind: fact | hypothesis | inquiry | decision"),
      statement: kit.str("Epistemic item statement (or fallback board text)"),
      evidenceRef: kit.str("Workspace path[:line], toolCallId, or URL backing a fact"),
      verificationPlan: kit.str("How to test/verify a hypothesis or inquiry"),
      itemId: kit.str("Target epistemic item id for update_item"),
      text: kit.str("Board finding text for post_board"),
      target: kit.str("Target audience for post_board (default 'all')"),
      afterSeq: kit.num("Read board entries with seq > afterSeq"),
      limit: kit.num("Max entries/lines to return"),
      ...(allowReadTranscript ? {
        stageId: kit.str("Archived stageId (or 'list') for read_transcript"),
        query: kit.str("Case-insensitive search filter for read_transcript"),
        offset: kit.num("Zero-based line offset for read_transcript"),
      } : {}),
    }, ["action"]),
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const ctx = getCtx(), action = asString(params.action);
        if (action === "read_transcript") {
          const access = canRoleUseCompanionTool(ctx.role, "enhance_mandate", action);
          if (!access.allowed) throw new Error(access.reason);
          if (!ctx.flowId || (params.flowId !== undefined && params.flowId !== ctx.flowId)) throw new Error("Transcript lookup requires the current Flow");
          const transcript = await readFlowTranscript(ctx.projectCwd ?? ctx.cwd, {
            flowId: ctx.flowId, stageId: asString(params.stageId) ?? "list", query: asString(params.query),
            offset: typeof params.offset === "number" ? params.offset : undefined, limit: typeof params.limit === "number" ? params.limit : undefined,
          });
          return { content: [{ type: "text", text: JSON.stringify({ transcript }) }] };
        }
        if (action === "post_board") {
          const text = asString(params.text) ?? asString(params.statement);
          if (!text) throw new Error("enhance_mandate post_board requires non-empty text.");
          if (!ctx.flowId) throw new Error("post_board is only available inside an active Flow.");
          return toolResult({ entry: ctx.store.appendFlowBoardEvent(ctx.flowId, { nodeId: ctx.nodeId ?? ctx.role.id, kind: "finding", speaker: ctx.nodeId ?? ctx.role.id, target: asString(params.target) ?? "all", text }) });
        }
        if (action === "read_board") {
          const afterSeq = typeof params.afterSeq === "number" ? params.afterSeq : undefined;
          return toolResult({ entries: ctx.flowId ? ctx.store.listFlowBoardEvents(ctx.flowId, { afterSeq, limit: typeof params.limit === "number" ? params.limit : 30, ...(afterSeq === undefined ? { latest: true } : {}) }) : [] });
        }
        if (action === "get" && opts?.isConsultationStage) {
          return toolResult({ scope: "consultation_local", localChecklist: opts.getLocalChecklist?.() ?? { acceptance: [], constraints: [] }, ...executeMandateParams(ctx.store, params, { lockedMandate: ctx.mandate }) });
        }
        if (action === "set") {
          const curMandate = ctx.mandate, reqGoal = asString(params.goal), reason = asString(params.reason);
          const acceptance = parsePatchStringArray(params.acceptance), constraints = parsePatchStringArray(params.constraints);
          if (opts?.isConsultationStage) {
            const localChecklist = { acceptance: acceptance ?? [], constraints: constraints ?? [] };
            opts.onLocalChecklistUpdated?.(localChecklist);
            return toolResult({ scope: "consultation_local", localChecklist, mandate: curMandate, note: "Saved to consultation-local checklist without modifying global Mandate." });
          }
          if (reqGoal && reqGoal !== curMandate.goal) {
            throw new Error(`Stage "${ctx.role.id}" cannot replace the user Mandate goal; save an additive acceptance/constraints draft only.`);
          }
          if (acceptance === undefined && constraints === undefined) throw new Error("Stage enhance_mandate set requires acceptance or constraints.");
          try {
            const saved = ctx.store.saveMandateStageDraft({ mandateId: curMandate.id, baseRev: curMandate.rev, authorRole: ctx.role.id, nodeId: ctx.nodeId, acceptance, constraints, ...(reason ? { reason } : {}) });
            const stageDraftScope = [saved.mandate.goal, ...saved.mandate.constraints, ...saved.mandate.acceptance, ...saved.draft.constraints, ...saved.draft.acceptance].join("\n");
            runDomainStagePrepare({ cwd: ctx.cwd, scopeText: stageDraftScope, baselineSnapshot: ctx.beforeSnapshot });
            opts?.onSelfMandateUpdated?.(saved.mandate);
            return toolResult({ scope: "stage_draft", mandate: saved.mandate, stageDraft: saved.draft, epistemicItems: ctx.store.listEpistemicItems(saved.mandate.id) });
          } catch (err) {
            if (err instanceof MandateRevisionConflictError) {
              return toolResult({ ok: false, conflict: true, mandateId: err.mandateId, baseRev: err.baseRev, currentRev: err.currentRev, currentMandate: err.currentMandate, error: err.message }, true);
            }
            throw err;
          }
        }
        return toolResult(executeMandateParams(ctx.store, params, { lockedMandate: ctx.mandate }));
      } catch (err) { return toolError(err); }
    },
  }];
  if (canRoleUseCompanionTool(stepCtx.role, "enhance_job", "start").allowed) {
    tools.push({
      name: "enhance_job", label: "Stage Background Job", loadMode: "essential", approval: "exec",
      description: "Start, watch, list, reconcile, tail, or cancel background jobs inside this stage.",
      parameters: kit.obj({
        action: kit.en(["start", "watch", "list", "reconcile", "tail", "cancel"]),
        command: kit.str(), jobId: kit.str(), mandateId: kit.str(), hypothesisId: kit.str(),
        idempotencyKey: kit.str(), inputPaths: kit.arr(kit.str()), initialDelaySec: kit.num(), goal: kit.str(),
      }, ["action"]),
      async execute(_id: string, params: Record<string, unknown>, toolSignal?: unknown) {
        try {
          const ctx = getCtx(), sig = toolSignal instanceof AbortSignal ? toolSignal : ctx.signal;
          return toolResult(await executeJobParams({
            store: ctx.store, cwd: ctx.cwd, role: ctx.role, params, settings, supervisor: ctx.supervisor,
            defaultMandateId: ctx.mandate.id, defaultGoal: ctx.mandate.goal, signal: sig, onJobStarted,
          }));
        } catch (err) { return toolError(err); }
      },
    });
  }
  return tools;
}

export function registerEnhanceTools(pi: any, hub: WorkspaceHub, fgWorkflow?: ForegroundWorkflowController): void {
  const kit = schemaKit(pi);
  const registerTool = (input: {
    name: string; label: string; description: string; approval?: "read" | "write" | "exec"; parameters: unknown;
    execute: (params: Record<string, unknown>, ctx: any, signal?: AbortSignal, toolCallId?: string) => Promise<unknown>;
  }): void => {
    pi.registerTool({
      name: input.name, label: input.label, description: input.description,
      loadMode: "essential", ...(input.approval ? { approval: input.approval } : {}), parameters: input.parameters,
      execute: (toolCallId: string, params: Record<string, unknown>, signal: unknown, _onUpdate: unknown, ctx: any) =>
        input.execute(params, ctx, signal instanceof AbortSignal ? signal : undefined, toolCallId),
    });
  };

  const checks = buildSharedCheckSchemas(kit);
  registerTool({
    name: "enhance_mandate", label: "Enhance Mandate",
    description: "Set or read the active Mandate, and add/update epistemic-board items for the current project.",
    parameters: kit.obj({
      action: kit.en(["set", "get", "add_item", "update_item"]), cwd: kit.str(), goal: kit.str(),
      constraints: kit.arr(kit.str()), nonGoals: kit.arr(kit.str()), acceptance: kit.arr(kit.str()),
      expectedCoverage: kit.arr(checks.coverageSchema),
      evidenceContracts: kit.arr(checks.evidenceContractSchema),
      checkAssertions: kit.arr(checks.checkAssertionSchema),
      requestId: kit.str(), idempotencyKey: kit.str(), baseRev: kit.num(), sourceMessageId: kit.str(), reason: kit.str(),
      mandateId: kit.str(), status: kit.en([...MANDATE_STATUSES, ...EPISTEMIC_STATUSES]), kind: kit.en(EPISTEMIC_KINDS),
      flowId: kit.str(), statement: kit.str(), evidenceRef: kit.str(), verificationPlan: kit.str(), itemId: kit.str(),
    }, ["action"]),
    async execute(params, ctx, _signal, toolCallId) {
      try {
        const originWs = hub.getWorkspace(ctx), ws = hub.resolveTargetWorkspace(originWs, asString(params.cwd), ctx);
        const sid = originWs.getSessionId(ctx), tracker = ws.trackers.get(sid), activeRole = originWs.getActiveRole(ctx);
        const action = asString(params.action);
        if (action === "set") {
          const explicitFlowId = asString(params.flowId), explicitMandateId = asString(params.mandateId);
          if (activeRole && !canRoleDispatch(activeRole)) {
            const bound = (explicitFlowId || explicitMandateId)
              ? ws.store.resolveMandateBinding({ flowId: explicitFlowId, mandateId: explicitMandateId, sessionId: sid }).mandate
              : ws.store.getActiveMandate({ sessionId: sid });
            if (bound) {
              const reqGoal = asString(params.goal), reason = asString(params.reason);
              if (reqGoal && reqGoal !== bound.goal) throw new Error(`Foreground specialist "${activeRole.id}" cannot replace the user Mandate goal; save an additive acceptance/constraints draft only.`);
              const acceptance = parsePatchStringArray(params.acceptance), constraints = parsePatchStringArray(params.constraints);
              if (acceptance === undefined && constraints === undefined) throw new Error("Specialist enhance_mandate set requires acceptance or constraints.");
              const baseRev = (typeof params.baseRev === "number" && Number.isInteger(params.baseRev)) ? params.baseRev : (tracker.getObservedMandateRev(bound.id) ?? bound.rev);
              try {
                const saved = ws.store.saveMandateStageDraft({ mandateId: bound.id, baseRev, authorRole: activeRole.id, acceptance, constraints, ...(reason ? { reason } : {}) });
                const draftScopeText = [saved.mandate.goal, ...saved.mandate.constraints, ...saved.mandate.acceptance, ...saved.draft.constraints, ...saved.draft.acceptance].join("\n");
                runDomainStagePrepare({ cwd: ws.cwd, scopeText: draftScopeText, baselineSnapshot: tracker.getBaselineSnapshot(ws.cwd) });
                return toolResult({ scope: "stage_draft", cwd: ws.cwd, mandate: saved.mandate, stageDraft: saved.draft, epistemicItems: ws.store.listEpistemicItems(saved.mandate.id) });
              } catch (err) {
                if (err instanceof MandateRevisionConflictError) {
                  return toolResult({ ok: false, conflict: true, cwd: ws.cwd, mandateId: err.mandateId, baseRev: err.baseRev, currentRev: err.currentRev, currentMandate: err.currentMandate, error: err.message }, true);
                }
                throw err;
              }
            }
          }
          const turnOrigin = hub.inputSync.getNonHumanTurnOrigin(sid, ctx);
          if (turnOrigin) return toolResult({
            ok: false, blockedByAuthorityGuard: true, turnOrigin,
            error: "Mandate changes require a direct user turn.",
          }, true);
          const bound = mandateCheckpoint(ws.store, {
            flowId: explicitFlowId, mandateId: explicitMandateId, sessionId: sid, goal: asString(params.goal),
          });
          if (bound && checkpointBudgetPause(bound) && !authorizeBudgetTool(hub, bound.flowId, ctx, { action: "revise" })) {
            return toolResult({ ok: false, held: true, blockedByAuthorityGuard: true, error: "预算暂停中。需要用户明确修订要求。" }, true);
          }
          const out = applyMandateToolSet(ws, params, { sessionId: sid, toolCallId }, MANDATE_STATUSES);
          if (out.conflict) return toolResult({ ok: false, conflict: true, cwd: ws.cwd, ...out.conflict }, true);
          tracker.recordObservedMandateRev(out.mandate.id, out.mandate.rev, true);
          const setScopeText = [out.mandate.goal, ...out.mandate.constraints, ...out.mandate.acceptance].join("\n");
          runDomainStagePrepare({ cwd: ws.cwd, scopeText: setScopeText, baselineSnapshot: tracker.getBaselineSnapshot(ws.cwd) });
          return toolResult({ cwd: ws.cwd, ...out });
        }
        const got = executeMandateParams(ws.store, params, { sessionId: sid });
        if (action === "get" && "mandate" in got && got.mandate) tracker.recordObservedMandateRev(got.mandate.id, got.mandate.rev, true);
        return toolResult({ cwd: ws.cwd, ...got });
      } catch (err) { return toolError(err); }
    },
  });

  registerTool({
    name: "enhance_handoff", label: "Enhance Handoff",
    description: "Create a verified HandoffEnvelope for the active role; optionally delegate immediately.",
    parameters: kit.obj({
      verdict: kit.en(VERDICTS, "'ready' when done, 'needs_input' for user decision, 'rejected' (requires feedbackForUpstream), or 'blocked'"),
      summary: kit.str("Concise factual summary of results or blocking reason"),
      toTarget: kit.str("Target specialist role id ONLY when delegateNow=true"),
      artifactPaths: kit.arr(kit.str(), "Workspace-relative paths of key deliverables"),
      verifiedFacts: kit.arr(
        kit.obj({
          claim: kit.str("Factual claim"),
          evidenceRef: kit.str("path[:line], toolCallId, sha256, or URL"),
          basis: kit.en(["verified_source", "executor_inference"]),
          impact: kit.str(),
        }, ["claim", "evidenceRef"]),
        "Evidence-backed facts",
      ),
      verificationScope: buildVerificationScopeSchema(kit, false),
      reworkCategory: kit.en(REWORK_CATEGORIES, "Rework classification on rejection"),
      openRisks: kit.arr(kit.str(), "Non-blocking caveats or residual risks"),
      questionsForUser: kit.arr(kit.str(), "Blocking questions when verdict='needs_input'"),
      feedbackForUpstream: kit.str("Concrete reproduction/fix feedback (required when verdict='rejected')"),
      delegateNow: kit.bool("Set true to consult toTarget immediately instead of finishing"),
      confirmed: kit.bool("Explicit confirmation when flowRoutingMode='ask'"),
    }, ["verdict", "summary"]),
    async execute(params, ctx, signal) {
      try {
        const ws = hub.getWorkspace(ctx); ws.refresh(ctx);
        const active = ws.getActiveRole(ctx), role = active ?? ws.roles.get("worker") ?? ws.roles.get("dev");
        if (!role) throw new Error("No active role and no builtin fallback role available.");
        const handoffPerm = canRoleUseCompanionTool(active, "enhance_handoff");
        if (!handoffPerm.allowed) throw new Error(handoffPerm.reason);
        const verdict = asString(params.verdict), summary = asString(params.summary);
        if (!verdict || !VERDICTS.includes(verdict as HandoffVerdict)) {
          throw new Error("enhance_handoff requires verdict ready|needs_input|rejected|blocked.");
        }
        if (!summary) throw new Error("enhance_handoff requires a summary.");
        const toTarget = asString(params.toTarget) ?? "user", wantDelegate = params.delegateNow === true && toTarget !== "user";
        const sid = ws.getSessionId(ctx), tracker = ws.trackers.get(sid), mandate = ws.store.getActiveMandate({ sessionId: sid });
        const fgPhase = fgWorkflow?.getActivePhaseContext(sid, ws.cwd, role, mandate?.goal);
        const effectiveRole = fgPhase?.effectiveRole ?? role;
        let targetRole: RoleSpec | undefined;

        if (wantDelegate) {
          targetRole = ws.roles.get(toTarget);
          const compiled = compileDelegatedAuthority(effectiveRole, targetRole);
          if (!compiled.ok || !targetRole) throw new Error(compiled.ok ? `Unknown delegation target role "${toTarget}".` : compiled.reason);
          targetRole = compiled.effectiveRole;
          if (ws.settings.flowRoutingMode === "manual" && !isVisionSpecialistRole(targetRole)) {
            return toolResult({
              started: false,
              blockedByRoutingMode: "manual",
              suggestion: "Automatic delegation is disabled (flowRoutingMode=manual). Remove or change flowRoutingMode in .omp/plugin-overrides.json (or omp-plugins.lock.json).",
            });
          }
          if (ws.settings.flowRoutingMode === "ask" && !isVisionSpecialistRole(targetRole)) {
            if (ctx?.hasUI) {
              if (typeof ctx?.ui?.confirm !== "function") return toolResult({ started: false, declined: true, reason: "Interactive confirmation unavailable under flowRoutingMode=ask." });
              const ok = (await ctx.ui.confirm("委派专员执行单轮咨询？", `目录: ${ws.cwd}\n目标角色: ${targetRole!.id}\n摘要: ${summary}`)) === true;
              if (!ok) return toolResult({ started: false, declined: true, reason: "User declined specialist delegation." });
            } else if (params.confirmed !== true) {
              return toolResult({ started: false, requiresConfirmation: true, cwd: ws.cwd, toTarget: targetRole!.id, reason: 'flowRoutingMode is "ask" without interactive UI; confirm and re-call with confirmed=true.' });
            }
          }
        }

        const fgVisionCapable = ctx?.model ? modelSupportsVision(ctx.model) : null;
        const fgHasVision = Boolean(ws.roles.has("vision") && !isVisionSpecialistRole(effectiveRole) && canRoleDelegateTo(effectiveRole, ws.roles.get("vision")).allowed);
        const envelope = createAndVerifyHandoff({
          store: ws.store, role: effectiveRole, cwd: ws.cwd, mandate, sessionId: sid, toTarget,
          parentHandoffId: mandate ? ws.store.getLatestHandoff(mandate.id)?.id ?? null : null,
          verdict: verdict as HandoffVerdict, summary, artifactPaths: asStringArray(params.artifactPaths),
          baselineSnapshot: tracker.getBaselineSnapshot(ws.cwd), baselineConfigSnapshot: tracker.getBaselineConfigSnapshot(ws.cwd),
          enforceConfigIntegrity: true,
          observedCalls: tracker.getObservedCalls(), verifiedFacts: asVerifiedFacts(params.verifiedFacts),
          verificationScope: parseVerificationScopeParam(params.verificationScope),
          reworkCategory: parseReworkCategoryParam(params.reworkCategory),
          openRisks: asStringArray(params.openRisks), questionsForUser: asStringArray(params.questionsForUser),
          feedbackForUpstream: asString(params.feedbackForUpstream), observedUsage: targetRole ? null : extractForegroundUsage(ctx),
          isConsultation: Boolean(targetRole), visionCapable: fgVisionCapable, hasVisionConsultant: fgHasVision,
          consultations: tracker.getConsultations(),
        });

        if (wantDelegate && targetRole) {
          const sourceArtifacts = captureConsultationSourceArtifacts(ws.cwd, envelope.artifacts);
          const fgObs = createForegroundConsultationObserver(ws.cwd);
          const delegated = await executeRoleStep({
            cwd: ws.cwd, store: ws.store, role: targetRole, upstreamHandoff: envelope,
            mandate: ws.store.getMandate(envelope.mandateId)!, toTarget: active?.id ?? "user", availableRoles: [...ws.roles.values()],
            observer: fgObs.observer, runner: ws.runnerFor(ctx), supervisor: ws.supervisorFor(ctx), signal, isConsultation: true,
          });
          const consultation = buildConsultationRecord({
            cwd: ws.cwd, targetRole: targetRole.id, delegated,
            inspectedPaths: fgObs.getInspectedPaths(), inspectedFiles: fgObs.getInspectedFiles(), sourceArtifacts,
          });
          tracker.recordConsultation(consultation);
          return toolResult(formatConsultationResultPayload({ envelope, delegated, consultation, targetRole }), !delegated.ok);
        }
        if (fgPhase && fgWorkflow) {
          const prog = await fgWorkflow.onPhaseHandoffAsync({ sessionId: sid, cwd: ws.cwd, role, handoff: envelope, signal });
          if (prog.gateError) return toolResult({ handoff: envelope, error: prog.gateError, phaseAdvanced: false, ...(prog.gateEvidence ? { gateEvidence: prog.gateEvidence } : {}), ...(prog.cancelled ? { cancelled: true } : {}), ...(prog.held ? { held: true } : {}) }, true);
          if (prog.advanced) {
            ws.trackers.reset(sid, ws.cwd);
            const nextPhase = fgWorkflow.getActivePhaseContext(sid, ws.cwd, role, mandate?.goal);
            const catalog = pi.getAllTools?.() ?? ws.baselines.getLiveActiveToolsIfReliable(pi);
            if (nextPhase && catalog) {
              await ws.baselines.applyPhaseTools(pi, resolveRoleActiveTools(nextPhase.effectiveRole, catalog, "foreground"), sid);
            }
          }
          return toolResult({ handoff: envelope, workflowProgress: prog });
        }
        return toolResult({ handoff: envelope });
      } catch (error) {
        if (error instanceof BoundaryViolationError) return toolResult({ error: error.message, status: "violation", violations: error.violations }, true);
        return toolError(error);
      }
    },
  });

  registerFlowTool(registerTool, kit, hub);

  registerTool({
    name: "enhance_job", label: "Enhance Job", approval: "exec",
    description: "Start, watch with adaptive supervision, list, reconcile, tail, or cancel background jobs in the current project.",
    parameters: kit.obj({
      action: kit.en(["start", "watch", "list", "reconcile", "tail", "cancel"]),
      cwd: kit.str(), command: kit.str(), jobId: kit.str(), mandateId: kit.str(),
      hypothesisId: kit.str(), idempotencyKey: kit.str(), inputPaths: kit.arr(kit.str()), initialDelaySec: kit.num(), goal: kit.str(),
    }, ["action"]),
    async execute(params, ctx, signal) {
      try {
        const originWs = hub.getWorkspace(ctx); originWs.refresh(ctx);
        const reqCwd = asString(params.cwd);
        const targetWs = reqCwd ? hub.resolveTargetWorkspace(originWs, reqCwd, ctx) : originWs;
        targetWs.refresh(ctx);
        const sid = originWs.getSessionId(ctx), activeMandate = targetWs.store.getActiveMandate({ sessionId: sid });
        const res = await executeJobParams({
          store: targetWs.store, cwd: targetWs.cwd, role: originWs.getActiveRole(ctx), params, settings: targetWs.settings,
          supervisor: targetWs.supervisorFor(ctx), defaultMandateId: activeMandate?.id ?? null, defaultGoal: activeMandate?.goal, signal,
        });
        hub.syncGlobalUi(ctx, originWs);
        return toolResult(res);
      } catch (error) { return toolError(error); }
    },
  });
}

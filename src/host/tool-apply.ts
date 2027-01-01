import { existsSync } from "node:fs";
import path from "node:path";
import { intersectCapabilityGrants, parseCapabilityGrantOverride, resolveHostConfigCeiling } from "../core/capability-grant.ts";
import { assertValidVerifyCommands, MAX_OUTER_LANES_CEILING } from "../core/dag-graph.ts";
import { cleanStringList } from "../core/paths.ts";
import { filterApprovalDiffPatch } from "../core/context-economy.ts";
import { normalizeImmutablePatterns } from "../core/doc-governance.ts";
import { loadProjectFlowTemplate } from "../core/flow-loader.ts";
import { resolveRunLaneCap } from "../core/resource-pool.ts";
import { modelIdentity, RAILS_BRAIN_ROLE, resolveModelSpec, resolveRailsRoleModelSpec } from "../core/settings.ts";
import { expandTemplateSteps, normalizeCustomPlanSteps } from "../core/templates.ts";
import { errText, isGuidedMode, TEMPLATE_NAMES, type RailsMode, type RailsSettings, type RunState, type StepInput } from "../core/types.ts";
import type { DagScheduler } from "../runner/dag-scheduler.ts";
import type { PoolTargetKind, SessionPlanPool } from "../runner/plan-pool.ts";
import { offloadDiffPatch } from "../runner/reports.ts";
import { checkCandidateApplyReady } from "../runner/run-delivery.ts";
import { persistPreviewedCandidateSig } from "../runner/run-lock.ts";
import { collectRunUnverifiedNotes, SEALED_PREVIEW_NOTICE } from "../runner/run-store.ts";
import { checkWorkspaceBaselineDrift, probeWorkspace, resolveDisplayArtifactPaths } from "../runner/workspace-driver.ts";
import { checkSensitiveApplyBarrier, confirmCandidateApply, formatApplyApprovalDetails, formatFallbackUnlockNote,
  formatFileList, recordSensitivePreview, type DirectModeController, type SensitivePreviewRecord } from "./approval.ts";
import { syncHostPoolStatusUi, syncHostStatusUi } from "./status-ui.ts";
export interface ApplySchemaKit { str?: (d?: string) => any; en: (vals: readonly string[], d?: string) => any; obj: (props: Record<string, any>, required: string[]) => any; }
export function makeSchemaKit(tb: any) {
  const T = tb?.Type;
  const options = (description?: string) => description ? { description } : undefined;
  const scalar = (name: "String" | "Number" | "Boolean") => (description?: string) =>
    T ? T[name](options(description)) : { type: name.toLowerCase(), ...options(description) };
  return {
    str: scalar("String"), num: scalar("Number"), bool: scalar("Boolean"),
    any: (description?: string) => T ? T.Unknown(options(description)) : { ...(options(description) ?? {}) },
    arr: (items: unknown, description?: string) =>
      T ? T.Array(items, options(description)) : { type: "array", items, ...options(description) },
    en: (vals: readonly string[], description?: string) =>
      T ? T.Union(vals.map((v) => T.Literal(v)), options(description)) : { type: "string", enum: [...vals], ...options(description) },
    obj: (props: Record<string, any>, required: string[]) => {
      if (!T) return { type: "object", properties: props, ...(required.length ? { required } : {}) };
      const req = new Set(required), shaped: Record<string, any> = {};
      for (const [k, v] of Object.entries(props)) shaped[k] = req.has(k) ? v : T.Optional(v);
      return T.Object(shaped);
    },
  };
}
export function parseEnumParam<T extends string>(raw: unknown, allowed: readonly T[], label: string): T | undefined {
  if (raw == null || (typeof raw === "string" && !raw.trim())) return;
  const value = typeof raw === "string" ? raw.trim().replace(/^"([^"]*)"$/, "$1").trim().toLowerCase() : null;
  const match = allowed.find(item => item.toLowerCase() === value);
  if (!match) throw new Error(`未知${label} "${raw}"，可选值：${allowed.join(", ")}。`);
  return match;
}
export function parseStepsParam(raw: unknown): StepInput[] {
  if (!Array.isArray(raw)) throw new Error("参数 steps 必须是步骤数组。");
  if (!raw.length) throw new Error("参数 steps 不能为空数组，请至少提供 1 个步骤。");
  const invalidIdx = raw.findIndex((item) => !item || typeof item !== "object" || Array.isArray(item));
  if (invalidIdx >= 0) throw new Error(`参数 steps[${invalidIdx}] 必须是步骤对象。`);
  return raw;
}
export function parseMaxConcurrency(raw: unknown): number | undefined {
  if (raw == null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_OUTER_LANES_CEILING) {
    throw new Error(`maxConcurrency 必须是 1-${MAX_OUTER_LANES_CEILING} 之间的整数（收到 ${String(raw)}）。`);
  }
  return n;
}
export function parseDagRunOptions(params: Record<string, unknown>, cwd: string) {
  const goal = typeof params?.goal === "string" ? params.goal.trim() : "";
  if (!goal) throw new Error("请提供清晰的 goal。");
  return {
    goal, customSteps: params.steps == null ? undefined : parseStepsParam(params.steps),
    scopeDir: typeof params.scopeDir === "string" && params.scopeDir.trim() ? params.scopeDir.trim() : undefined,
    flow: typeof params.flow === "string" && params.flow.trim() ? params.flow.trim() : undefined,
    replan: typeof params.replan === "boolean" ? params.replan : undefined, template: parseEnumParam(params.template, TEMPLATE_NAMES, "模板"),
    branchMode: parseEnumParam(params.branchMode, ["read", "check", "action", "write"], " branchMode"),
    applyMode: parseEnumParam(params.applyMode, ["auto", "confirm"], " applyMode"),
    deliveryPolicy: parseEnumParam(params.deliveryPolicy, ["merge", "select"], " deliveryPolicy"),
    maxConcurrency: parseMaxConcurrency(params.maxConcurrency),
    immutablePaths: normalizeImmutablePatterns(cwd, cleanStringList(params?.immutablePaths)),
    authorizedProtectedPaths: normalizeImmutablePatterns(cwd, cleanStringList(params?.authorizedProtectedPaths)),
    grant: parseCapabilityGrantOverride(params?.grant, cwd),
    acceptance: cleanStringList(params?.acceptance), verify: cleanStringList(params?.verify), branches: cleanStringList(params?.branches),
    context: typeof params?.context === "string" ? params.context : undefined, retryable: typeof params?.retryable === "boolean" ? params.retryable : undefined,
  };
}
export function shouldPlanWithDistinctBrain(pi: any, settings: RailsSettings, ctx: any): boolean {
  const omp = pi?.pi?.settings, brainSpec = resolveRailsRoleModelSpec(omp, RAILS_BRAIN_ROLE, settings.brainModel);
  if (!brainSpec) return false;
  const hostId = modelIdentity(ctx?.model), brainId = modelIdentity(resolveModelSpec(brainSpec, ctx, omp).model);
  return Boolean(brainId && brainId !== hostId);
}
function loadCustomFlowPlan(deps: HostBindings & { pi: any }, opt: ReturnType<typeof parseDagRunOptions>, flowBaseDir: string, cleanFlow: string, ctx: any) {
  const trusted = deps.resolveTrust(ctx, flowBaseDir), loaded = loadProjectFlowTemplate(flowBaseDir, cleanFlow, trusted);
  const deliveryPolicy = opt.deliveryPolicy ?? loaded.deliveryPolicy;
  const context = [loaded.body, opt.context].filter(Boolean).join("\n\n") || undefined;
  const acceptance = [...new Set([...(loaded.acceptance ?? []), ...(opt.acceptance ?? [])])];
  const verify = loaded.verify?.length || opt.verify?.length ? [...(loaded.verify ?? []), ...(opt.verify ?? [])] : undefined;
  let flowGrant = opt.grant;
  if (loaded.grant) {
    const bound = intersectCapabilityGrants(resolveHostConfigCeiling(deps.pi, flowBaseDir, trusted), loaded.grant);
    flowGrant = opt.grant ? intersectCapabilityGrants(bound, opt.grant) : bound;
  }
  const steps = normalizeCustomPlanSteps(loaded.nodes, acceptance, verify, deliveryPolicy);
  const maxConcurrency = steps.length <= 1 && opt.maxConcurrency === 1 ? undefined : opt.maxConcurrency;
  return { opt: { ...opt, context, acceptance, verify, grant: flowGrant, flowName: loaded.name, deliveryPolicy, maxConcurrency }, template: opt.template ?? "implement", steps };
}
export function resolveDagLaunchPlan(deps: HostBindings & { pi: any }, opt: ReturnType<typeof parseDagRunOptions>, cwd: string, settings: RailsSettings, ctx: any) {
  const cleanFlow = opt.flow?.replace(/\.md$/i, "");
  const flowBaseDir = cleanFlow && existsSync(path.join(cwd, ".omp", "flows", `${cleanFlow}.md`)) ? cwd : deps.resolveRepoRoot(cwd);
  const isCustomFlow = Boolean(!opt.customSteps && cleanFlow && (existsSync(path.join(flowBaseDir, ".omp", "flows", `${cleanFlow}.md`)) || !(TEMPLATE_NAMES as readonly string[]).includes(cleanFlow)));
  if (isCustomFlow) return loadCustomFlowPlan(deps, opt, flowBaseDir, cleanFlow!, ctx);
  const template = (opt.template ?? (!opt.customSteps && cleanFlow ? cleanFlow : "implement")) as NonNullable<typeof opt.template>;
  const deliveryPolicy = opt.deliveryPolicy ?? (!opt.customSteps && template === "swarm_explore" && opt.branchMode === "write" ? "select" : undefined);
  const canWrite = opt.customSteps ? true : probeWorkspace(cwd, opt.scopeDir, deps.pi?.pi?.settings).canWrite;
  let steps: StepInput[];
  if (opt.customSteps) steps = normalizeCustomPlanSteps(opt.customSteps, opt.acceptance, opt.verify, deliveryPolicy);
  else if (!cleanFlow && (opt.replan ?? (!opt.template && canWrite)) && shouldPlanWithDistinctBrain(deps.pi, settings, ctx)) {
    assertValidVerifyCommands(opt.verify, "Top-level plan");
    steps = [{ id: "brain-plan", title: "Brain 动态探测与拆解", kind: "replan", mode: "read", goal: `结合当前并发资源池按最短关键路径输出并行执行子图 steps[]。\n\n目标：${opt.goal}` }];
  } else steps = expandTemplateSteps({ ...opt, template, rigor: settings.rigor, canWrite });
  const maxConcurrency = steps.length <= 1 && opt.maxConcurrency === 1 ? undefined : opt.maxConcurrency;
  return { opt: { ...opt, deliveryPolicy, maxConcurrency }, template, steps };
}
export function buildGrantSchema(kit: ReturnType<typeof makeSchemaKit>) {
  return kit.obj({
    fs: kit.en(["none", "read", "write"], "Local filesystem access."),
    writablePaths: kit.arr(kit.str(), "Optional repo-relative glob allowlist for write steps (verified via physical diff)."),
    immutablePaths: kit.arr(kit.str(), "Optional frozen read-only repo-relative globs."),
    deniedPaths: kit.arr(kit.str(), "Optional denied paths/globs."),
    externalPaths: kit.obj({ read: kit.arr(kit.str()), write: kit.arr(kit.str()) }, []),
    uris: kit.obj({ local: kit.en(["none", "read_shared", "write_flow"]), ssh: kit.obj({ read: kit.arr(kit.str()), write: kit.arr(kit.str()) }, []) }, []),
    exec: kit.en(["none", "probe_or_verify", "full"], "Execution level."),
    external: kit.en(["none", "read_only", "mutating"], "External/remote access level."),
    oneShotIrreversible: kit.bool("Set true ONLY for one-time irreversible external mutations."),
    tools: kit.obj({ allow: kit.arr(kit.str()), deny: kit.arr(kit.str()), mcpServers: kit.arr(kit.str()), allowMutatingMcp: kit.bool() }, []),
    delegate: kit.obj({ maxDepth: kit.num("0, 1, or 2"), maxConcurrency: kit.num("Optional inner subagent cap"), allowedAgents: kit.arr(kit.str(), "Optional explicit agent allowlist.") }, []),
  }, []);
}
export function buildStepSchema(kit: ReturnType<typeof makeSchemaKit>) {
  return kit.obj({
    id: kit.str("Short step id (alphanumeric, '-', '_')."),
    title: kit.str("Short plain-language title."),
    goal: kit.str("Concrete goal for this step."),
    mode: kit.en(["read", "check", "action", "write"],
      "'write' (isolated edits), 'check' (isolated tests/builds/recomputation, no edits/MCP), "
      + "'read' (static read-only, no verify), or 'action' (browser/MCP/external ops). Optional when grant is specified."),
    dependsOn: kit.arr(kit.str(), "Prerequisite step ids that MUST finish first. Omit or leave [] to run IN PARALLEL with sibling steps; "
      + "add ids ONLY for true upstream dependencies or final synthesis/verification."),
    acceptance: kit.arr(kit.str(), "Optional observable acceptance criteria for this step."),
    verify: kit.arr(kit.str(), "Optional single-line (<=500 chars, no newlines) shell commands for check/write/action (write checks also run on merged result; not allowed on read)."),
    review: kit.bool("Optional: omit by default (balanced merges multi-write checks into one final blind review); pass true only for extra per-step review, false to skip optional review."),
    retryable: kit.bool(
      "Optional (action only, default true): set false ONLY for a dedicated, truly irreversible external mutation "
      + "(payment, sending external messages, remote destructive write/delete). NEVER set false on queries, probes, scripts, or idempotent ops. Ignored on write.",
    ),
    when: kit.obj({ step: kit.str(), path: kit.str(), equals: kit.any(), notEquals: kit.any(), in: kit.arr(kit.any()), exists: kit.bool() }, ["step"]),
    kind: kit.en(["step", "replan"], "Advanced: 'step' (default) or 'replan' (read-only Brain node that dynamically appends downstream steps via yield)."),
    output: kit.any("Advanced: optional JTD/JSON output schema enforced via yield (enables downstream when predicates)."),
    workflowz: kit.arr(kit.str(), "Advanced: optional .omp/workflowz/*.js|ts|py scripts for Agent-layer eval %load."),
    grant: buildGrantSchema(kit),
    join: kit.en(["all", "settled"], "Advanced: 'all' (default, wait for all dependsOn to pass) or 'settled' (read-only comparison step: runs once all dependsOn settle with >=1 passed)."),
    agent: kit.str("Advanced: optional native agent name (bundled or .omp/agents/<name>.md)."),
    instructions: kit.str("Advanced: brief constraints, order, or fallback only (never include secrets or multi-KB line-by-line code/test specs — workers read the repo and SPEC directly)."),
    useSkills: kit.arr(kit.str(), "Advanced: preload selected visible OMP skill names (fixed on retry)."),
    requiredTools: kit.arr(kit.str(), "Advanced: required OMP tool names only (put shell binaries like bun in verify)."),
    model: kit.str("Advanced: optional model override (e.g. '@slow', '@smol')."),
    handoff: kit.obj({
      acceptance: kit.arr(kit.str(), "Advanced: handoff-only requirements (e.g. temporary draft), not required on final product."),
      verify: kit.arr(kit.str(), "Advanced: handoff-only checks (check/action/write; <=5 commands total per step)."),
    }, []),
  }, ["id", "title", "goal"]);
}
export interface HostBindings {
  getScheduler: (cwd: string, ctx?: any) => DagScheduler; resolveRepoRoot: (cwd: string) => string;
  getPlanPool?: (cwd: string, ctx?: any) => SessionPlanPool; resolveSessionId?: (ctx: any) => string | undefined;
  resolveTrust: (ctx: any, cwd: string) => boolean; loadSettings: (ctx: any, cwd: string, isTrusted: boolean) => RailsSettings;
  getTurnState?: () => { epoch: number; turn: number; lastPromptAt?: number; isWakeupTurn?: boolean }; directMode?: DirectModeController;
  currentPrompts?: (cwd: string, params?: Record<string, unknown>, previous?: RunState | readonly RunState[] | null) => {
    humanPrompts: string[]; consume: (runId?: string, dropHandoff?: boolean) => void;
  };
}
export interface ApplyToolDeps extends HostBindings { formatCompactStatus: (run: RunState) => string; }
export const textResult = (text: string, details?: Record<string, unknown>) => ({ content: [{ type: "text", text }], ...(details ? { details } : {}) });
export function resolveHostTarget(deps: HostBindings, cwd: string, ctx: any, kind: PoolTargetKind, runId?: string, stepId?: string): DagScheduler | null {
  const pool = deps.getPlanPool?.(cwd, ctx);
  if (pool) return pool.resolveTarget(kind, cwd, runId, stepId);
  const s = deps.getScheduler(cwd, ctx); s.hydrate(cwd); return s;
}
export function syncDepsStatusUi(deps: HostBindings, ctx: any, cwd: string, mode: RailsMode, changed?: RunState | null, liveTransition = false): void {
  const pool = deps.getPlanPool?.(cwd, ctx), settings = deps.loadSettings(ctx, cwd, deps.resolveTrust(ctx, cwd));
  const opts = { liveTransition, directMode: deps.directMode?.state(), maxLanes: resolveRunLaneCap({ pi: (deps as { pi?: any }).pi, settings, hostCtx: ctx }) };
  if (pool) syncHostPoolStatusUi(ctx, mode, pool.listRuns(), opts, changed);
  else syncHostStatusUi(ctx, mode, changed ?? null, opts);
}
const collectPreviewVisualPaths = (run: RunState): string[] =>
  [...new Set(run.steps.flatMap((s) => s.status === "passed" && s.artifacts?.visual?.length ? resolveDisplayArtifactPaths(run, s, s.artifacts.visual) : []))];
function formatPreviewDiffLines(
  run: RunState, preview: NonNullable<ReturnType<DagScheduler["previewApply"]>["preview"]>,
  governance: ReturnType<DagScheduler["previewApply"]>["governance"], hostCtx?: any,
): string[] {
  const out = [`改动文件 (${preview.changedFiles.length}): ${formatFileList(preview.changedFiles, 15)}`];
  if (preview.diffStat) out.push(`变更统计:\n${preview.diffStat}`);
  if (!preview.diffPatch) return out;
  const mustReview = [...governance.sensitiveFiles, ...(governance.sensitiveLinks ?? []), ...(preview.inputEdits ?? [])];
  const patchPath = offloadDiffPatch(run, "_preview", preview.diffPatch, hostCtx).diffPath;
  const focusedPatch = filterApprovalDiffPatch(preview.diffPatch, mustReview, run.scopeDir);
  if (focusedPatch) out.push(`需重点核对的改动详情:\n${focusedPatch}`);
  if (patchPath) out.push(`完整差异文件（普通文件已通过独立复核，直接将此路径提供给用户按需查阅，主会话无需通读全文）：${patchPath}`);
  return out;
}
function buildPreviewGuidanceLines(
  run: RunState, preview: ReturnType<DagScheduler["previewApply"]>["preview"],
  governance: ReturnType<DagScheduler["previewApply"]>["governance"], unrestorableFiles: readonly string[], approvalHolds: readonly string[],
): string[] {
  const lines: string[] = [];
  const conflictReason = run.autoApplyHoldKind === "conflict"
    ? (run.autoApplyHoldReason ?? "目标文件与当前工作区发生并发冲突")
    : (preview?.changedFiles.length ? checkWorkspaceBaselineDrift(run, preview.changedFiles) : null);
  if (preview && run.status !== "ready_to_apply") lines.push(SEALED_PREVIEW_NOTICE);
  if (conflictReason && !approvalHolds.length) {
    lines.push(`⚠️ 基线冲突提示：${conflictReason}。当前快照无法通过 apply 直接写回，严禁向用户索要写回确认！`
      + "请 read 当前工作区对应文件核对差异：若两侧改动兼容，直接调 dag_apply(action=\"discard\") 放弃旧快照并基于最新原件发起新 dag_run 自动合入交付（无需询问用户）；"
      + "仅当同一处业务内容真矛盾无法代决时，才展示两边具体差异请用户选择。");
  } else if (approvalHolds.length || unrestorableFiles.length || (run.status === "ready_to_apply" && preview?.changedFiles.length)) {
    const linkNote = governance.sensitiveLinks?.length ? `（映射：${governance.sensitiveLinks.join(", ")}）` : "";
    const head = approvalHolds.length ? `⚠️ 重要提示：本次改动包含需直接确认的关键配置或受保护规则 [${approvalHolds.join(", ")}]${linkNote}。` : "提示：本次待确认写回改动已就绪。";
    const what = approvalHolds.length || unrestorableFiles.length ? "交代「为何需确认 + 实际改了哪些规则/配置或文件要点」" : "简述本次改动要点与影响范围";
    lines.push(`${head}请用言简意赅、逻辑清晰的人话${what}（不限条数或行数、不压缩关键信息、不露插件内部标识符，可直说 git worktree/diff/.gitignore 等通用概念；`
      + "纯知会备注与需确认事项分开）。汇报完直接结束本轮等用户回复确认写回，勿调 ask 造成双重确认，也勿在同一唤醒回合擅自调用 apply。");
  }
  return lines;
}
async function handleApplyPreview(deps: ApplyToolDeps, previewKey: string, scheduler: DagScheduler, isTrusted: boolean, previewTurns: Map<string, SensitivePreviewRecord>, hostCtx?: any) {
  let res = scheduler.previewApply(isTrusted);
  if (res.run.status === "ready_to_apply" && res.run.autoApplyHoldKind !== "conflict" && res.preview?.changedFiles.length && checkWorkspaceBaselineDrift(res.run, res.preview.changedFiles)) {
    if (await scheduler.rebaseForApply(isTrusted, (deps as { pi?: any }).pi?.pi?.settings)) res = scheduler.previewApply(isTrusted);
  }
  const { run, preview, governance, unrestorableFiles, approvalHolds } = res;
  const runPreviewKey = `${previewKey}::${run.runId}`;
  const previewSig = recordSensitivePreview(previewTurns, deps.getTurnState?.(), runPreviewKey, run, governance, preview?.changedFiles ?? []);
  if (previewSig && run.previewedCandidateSig !== previewSig) persistPreviewedCandidateSig(run, previewSig);
  const lines = [deps.formatCompactStatus(run), ...buildPreviewGuidanceLines(run, preview, governance, unrestorableFiles, approvalHolds)];
  if (unrestorableFiles.length > 0) lines.push(`⚠️ 撤回限制提示：以下文件超出备份范围无法一键自动撤回（${unrestorableFiles.join(", ")}），写回前请向用户明示。`);
  const unverified = collectRunUnverifiedNotes(run);
  if (unverified.length > 0) lines.push(`⚠️ 待人工目检/未核验项（纯知会，用业务人话如实转告未测范围，与可选加项彻底分节，不照抄内部函数名或称已自动通过）：\n- ${unverified.join("\n- ")}`);
  const visualPreviews = collectPreviewVisualPaths(run);
  if (visualPreviews.length > 0) lines.push(`视觉预览路径（写回前可直接 read 查看）：${formatFileList(visualPreviews, 10)}`);
  if (governance.docDriftSummary) lines.push(`文档同步备注（非阻塞知会，顺带一句话告知即可，勿为此弹 ask 打断）：${governance.docDriftSummary}`);
  if (governance.specHint) lines.push(`需求文档备注（非阻塞知会，勿为此弹 ask 打断）：${governance.specHint}`);
  if (preview) lines.push(...formatPreviewDiffLines(run, preview, governance, hostCtx));
  else if (run.status === "apply_failed") lines.push(run.error ?? "上次写回工作区过程中断，请先核对主目录文件与 .omp-rails/last-apply-undo.json。");
  else if (run.undone) lines.push("本次改动已撤回。");
  else lines.push(run.status === "completed" ? "当前计划为只读或零文件改动任务，无需写回工作区。" : "当前计划无待应用的候选改动。");
  return textResult(lines.join("\n\n"), { sensitiveFiles: governance.sensitiveFiles, changedFiles: preview?.changedFiles ?? [], unrestorableFiles });
}
async function handleApplyCommit(
  deps: ApplyToolDeps, ctx: any, repoKey: string, previewKey: string, scheduler: DagScheduler,
  isTrusted: boolean, previewTurns: Map<string, SensitivePreviewRecord>, finish: () => void, summary?: string,
) {
  const cur = scheduler.getRun();
  if (!cur) return textResult("写回失败：当前项目没有可应用的任务计划。", { blocked: true });
  if (cur.status === "completed") return textResult("当前计划为只读或零文件改动任务，无需写回工作区。");
  const notReady = checkCandidateApplyReady(cur, isTrusted, false);
  if (notReady) {
    const prefix = cur.status === "verifying" || cur.status === "apply_failed" || cur.status === "ready_to_apply" ? "写回已拦截：" : "写回失败：";
    return textResult(`${prefix}${notReady}`, { blocked: true });
  }
  if (deps.getTurnState?.().isWakeupTurn === true) {
    return textResult("写回已暂停：当前为后台唤醒回合，不可在同一唤醒回合直接发起写回。请先执行 dag_apply(action=\"preview\")，在正文中用人话交代改动要点与原因并结束本轮，等用户明确回复后再执行写回。", { blocked: true });
  }
  const { preview, governance, unrestorableFiles, approvalHolds, approvalFacts } = scheduler.previewApply(isTrusted, { omitPatch: true }), changedFiles = preview?.changedFiles ?? [];
  const runPreviewKey = `${previewKey}::${cur.runId}`;
  const blocked = checkSensitiveApplyBarrier(deps.getTurnState?.(), runPreviewKey, cur, { ...governance, approvalHolds }, changedFiles, previewTurns, unrestorableFiles);
  if (blocked) return textResult(blocked, { blocked: true, sensitiveFiles: governance.sensitiveFiles });
  if (!changedFiles.length) return textResult("没有可确认的候选文件，已阻止写回。", { blocked: true });
  const gate = await confirmCandidateApply({
    ctx, repoKey, scheduler, cur, isTrusted, changedFiles, unrestorableFiles, summary, approvalHolds, approvalFacts,
    ...governance, unverified: collectRunUnverifiedNotes(cur),
  });
  if (!gate.ok) return textResult(gate.message, { blocked: true, sensitiveFiles: governance.sensitiveFiles });
  const res = scheduler.applyChanges(isTrusted, gate.approved);
  if (!res.ok) {
    const mode = deps.loadSettings(ctx, cur.launchCwd ?? cur.cwd, isTrusted).mode;
    const latest = scheduler.getRun();
    syncHostStatusUi(ctx, mode, latest, { directMode: deps.directMode?.state() });
    if (latest?.status === "apply_failed" && isGuidedMode(mode) && deps.directMode) {
      const fb = await deps.directMode.triggerAutoFallback(ctx, { source: "apply_failed", reason: res.error ?? "写回工作区中断", runId: cur.runId });
      return textResult(`写回失败：${res.error}${formatFallbackUnlockNote(fb, "可直接核查或处理工作区")}`);
    }
    return textResult(`写回失败：${res.error}`);
  }
  finish();
  const undoHint = res.unrestorableFiles?.length ? `；注意：${formatFileList(res.unrestorableFiles, 10)} 无法一键自动撤回` : "";
  return textResult(
    `已成功写回工作区并清理隔离工作区（共 ${res.appliedFiles.length} 个文件：${formatFileList(res.appliedFiles, 15)}${undoHint}，`
    + "落盘文件与刚核验的隔离快照一致，可直接按既有验证证据交付，无需在主会话重复跑相同校验，回复时勿提内部工具名）。",
  );
}
function handleApplyUndo(cwd: string, scheduler: DagScheduler | null, pool: SessionPlanPool | undefined, runId: string | undefined, finish: (undoneRunId?: string) => void) {
  const res = pool ? pool.undoApply(cwd, runId) : scheduler!.undoLastApply(cwd);
  if (!res.ok) return textResult(`撤回失败：${res.error}`, { driftedFiles: res.driftedFiles, skippedFiles: res.skippedFiles });
  finish(res.runId);
  const skipNote = res.skippedFiles.length > 0 ? `（跳过超大或越界文件：${formatFileList(res.skippedFiles, 10)}）` : "";
  return textResult(`已撤回最近一次写回，恢复 ${res.restoredFiles.length} 个文件：${formatFileList(res.restoredFiles, 15)}${skipNote}。`);
}
async function handleApplyDiscard(scheduler: DagScheduler, finish: () => void) {
  const wasApplyFailed = scheduler.getRun()?.status === "apply_failed";
  const run = await scheduler.discardRun();
  finish();
  const extraNote = wasApplyFailed
    ? " 注意：上次写回曾发生中断，主目录部分文件可能已变更，请核对工作区或 .omp-rails/last-apply-undo.json。"
    : (!run.isGitRepo && !run.workspaceCacheDir && run.steps.some((s) => s.mode === "write")
        ? " 注意：该记录来自旧版非 Git 模式，主目录中可能已有先前直接写入的文件未自动回退，请人工核对文件或 .omp-rails/last-apply-undo.json。"
        : "");
  return textResult(`已放弃候选改动并清理隔离工作区（runId=${run.runId}）。${extraNote}`);
}
export function buildDagApplyTool(deps: ApplyToolDeps, kit: ApplySchemaKit) {
  const previewTurns = new Map<string, SensitivePreviewRecord>();
  const str = (d: string) => kit.str?.(d) ?? { type: "string", description: d };
  return {
    name: "dag_apply", label: "Apply Background Changes", loadMode: "essential" as const,
    approval: (args: Record<string, unknown>) => (args?.action === "preview" ? "read" as const : "write" as const),
    formatApprovalDetails: formatApplyApprovalDetails,
    description: "Preview, confirm-apply, undo, or discard isolated dag_run workspace changes (pass runId when 2+ plans coexist).",
    parameters: kit.obj({
      action: kit.en(["preview", "apply", "undo", "discard"]),
      runId: str("Optional target runId when 2+ plans coexist in this session."),
      summary: str("Optional deprecated field (ignored by deterministic confirmation dialogs)."),
    } as Record<string, any>, ["action"]),
    execute: async (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd(), repoKey = deps.resolveRepoRoot(cwd);
      const sessionId = deps.resolveSessionId?.(ctx), previewKey = sessionId ? `${repoKey}::${sessionId}` : repoKey;
      const isTrusted = deps.resolveTrust(ctx, cwd), settings = deps.loadSettings(ctx, cwd, isTrusted);
      const action = typeof params?.action === "string" ? params.action : "", pool = deps.getPlanPool?.(cwd, ctx);
      const runId = typeof params?.runId === "string" && params.runId.trim() ? params.runId.trim() : undefined;
      try {
        const pending = deps.currentPrompts?.(cwd);
        const makeFinish = (targetId?: string) => (overrideId?: string) => {
          const rid = overrideId ?? targetId;
          pending?.consume(rid, true);
          if (rid) previewTurns.delete(`${previewKey}::${rid}`);
          syncDepsStatusUi(deps, ctx, cwd, settings.mode, rid ? pool?.getScheduler(rid)?.getRun() : deps.getScheduler(cwd, ctx).getRun());
        };
        if (action === "undo") return handleApplyUndo(cwd, pool ? null : resolveHostTarget(deps, cwd, ctx, "apply", runId), pool, runId, makeFinish(runId));
        if (action === "preview" || action === "apply" || action === "discard") {
          const s = resolveHostTarget(deps, cwd, ctx, action, runId);
          if (!s) return textResult(`当前项目没有可${action === "preview" ? "预览" : action === "apply" ? "应用" : "放弃"}的任务计划。`, action === "apply" ? { blocked: true } : undefined);
          if (action === "preview") return await handleApplyPreview(deps, previewKey, s, isTrusted, previewTurns, ctx);
          if (action === "apply") {
            const summary = typeof params?.summary === "string" ? params.summary : undefined;
            return await handleApplyCommit(deps, ctx, repoKey, previewKey, s, isTrusted, previewTurns, makeFinish(s.getRun()?.runId), summary);
          }
          return await handleApplyDiscard(s, makeFinish(s.getRun()?.runId));
        }
        return textResult(`未知 action "${action}"。`);
      } catch (err) { return textResult(`操作失败：${errText(err)}`); }
    },
  };
}

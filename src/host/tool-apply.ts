import { filterApprovalDiffPatch } from "../core/context-economy.ts";
import { isGuidedMode, type RailsSettings, type RunState } from "../core/types.ts";
import type { DagScheduler } from "../runner/dag-scheduler.ts";
import { offloadPreviewPatch } from "../runner/reports.ts";
import { persistPreviewedCandidateSig } from "../runner/run-lock.ts";
import { collectRunUnverifiedNotes, isCandidateVerified, resolveDisplayArtifactPaths, SEALED_PREVIEW_NOTICE } from "../runner/run-store.ts";
import { computeRunVerifyConfigHash } from "../runner/run-verify.ts";
import {
  checkSensitiveApplyBarrier, confirmCandidateApply, formatFallbackUnlockNote, formatFileList, recordSensitivePreview,
  type DirectModeController, type SensitivePreviewRecord,
} from "./approval.ts";
import { syncHostStatusUi } from "./status-ui.ts";

export interface ApplySchemaKit {
  en: (vals: readonly string[], d?: string) => any;
  obj: (props: Record<string, any>, required: string[]) => any;
}
export function makeSchemaKit(tb: any) {
  const T = tb?.Type;
  const options = (description?: string) => description ? { description } : undefined;
  const scalar = (name: "String" | "Number" | "Boolean") => (description?: string) =>
    T ? T[name](options(description)) : { type: name.toLowerCase(), ...options(description) };
  return {
    str: scalar("String"), num: scalar("Number"), bool: scalar("Boolean"),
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
export function buildStepSchema(kit: ReturnType<typeof makeSchemaKit>) {
  return kit.obj({
    id: kit.str("Short step id (alphanumeric, '-', '_')."),
    title: kit.str("Short plain-language title."),
    goal: kit.str("Concrete goal for this step."),
    mode: kit.en(["read", "check", "action", "write"],
      "'write' (isolated edits), 'check' (isolated tests/builds/recomputation, no edits/MCP), 'read' (static read-only, no verify), or 'action' (browser/MCP/external ops)."),
    dependsOn: kit.arr(kit.str(), "Prerequisite step ids that MUST finish first. Omit or leave [] to run IN PARALLEL with sibling steps; "
      + "add ids ONLY for true upstream dependencies or final synthesis/verification."),
    acceptance: kit.arr(kit.str(), "Optional observable acceptance criteria for this step."),
    verify: kit.arr(kit.str(), "Optional single-line (<=500 chars, no newlines) shell commands for check/write/action (write checks also run on merged result; not allowed on read)."),
    review: kit.bool("Optional: omit by default (balanced merges multi-write checks into one final blind review); pass true only for extra per-step review, false to skip optional review."),
    retryable: kit.bool("Optional (action only, default true): set false ONLY for a dedicated, truly irreversible external mutation (payment, sending external messages, remote destructive write/delete). NEVER set false on queries, probes, scripts, or idempotent operations. Ignored on write steps."),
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
  }, ["id", "title", "goal", "mode"]);
}
export interface HostBindings {
  getScheduler: (cwd: string, ctx?: any) => DagScheduler; resolveRepoRoot: (cwd: string) => string;
  resolveSessionId?: (ctx: any) => string | undefined;
  resolveTrust: (ctx: any, cwd: string) => boolean; loadSettings: (ctx: any, cwd: string, isTrusted: boolean) => RailsSettings;
  getTurnState?: () => { epoch: number; turn: number; lastPromptAt?: number };
  currentPrompts?: (cwd: string, params?: Record<string, unknown>, previous?: RunState | null) => { humanPrompts: string[]; consume: (runId?: string) => void };
  directMode?: DirectModeController;
}
export interface ApplyToolDeps extends HostBindings { formatCompactStatus: (run: RunState) => string; }
export const textResult = (text: string, details?: Record<string, unknown>) => ({ content: [{ type: "text", text }], ...(details ? { details } : {}) });

function collectPreviewVisualPaths(run: RunState): string[] {
  const out = new Set<string>();
  for (const s of run.steps) {
    if (s.status !== "passed" || !s.artifacts?.visual?.length) continue;
    for (const p of resolveDisplayArtifactPaths(run, s, s.artifacts.visual)) out.add(p);
  }
  return [...out];
}
function formatPreviewDiffLines(
  run: RunState,
  preview: NonNullable<ReturnType<DagScheduler["previewApply"]>["preview"]>,
  governance: ReturnType<DagScheduler["previewApply"]>["governance"],
): string[] {
  const out = [`改动文件 (${preview.changedFiles.length}): ${formatFileList(preview.changedFiles, 15)}`];
  if (preview.diffStat) out.push(`变更统计:\n${preview.diffStat}`);
  if (!preview.diffPatch) return out;
  const mustReview = [...governance.sensitiveFiles, ...(governance.sensitiveLinks ?? []), ...(preview.inputEdits ?? [])];
  const patchPath = offloadPreviewPatch(run.cwd, run.runId, preview.diffPatch);
  const focusedPatch = filterApprovalDiffPatch(preview.diffPatch, mustReview, run.scopeDir);
  if (focusedPatch) out.push(`需逐行确认改动详情（受保护/叠加未提交文件）:\n${focusedPatch}`);
  if (patchPath) out.push(`完整差异文件（普通文件已通过独立复核，直接将此路径提供给用户按需查阅，主会话无需通读全文）：${patchPath}`);
  return out;
}
function handleApplyPreview(
  deps: ApplyToolDeps, repoKey: string, scheduler: DagScheduler, isTrusted: boolean,
  previewTurns: Map<string, SensitivePreviewRecord>,
) {
  const { run, preview, governance, unrestorableFiles } = scheduler.previewApply(isTrusted);
  const previewSig = recordSensitivePreview(previewTurns, deps.getTurnState?.(), repoKey, run, governance, preview?.changedFiles ?? []);
  if (previewSig && run.previewedCandidateSig !== previewSig) persistPreviewedCandidateSig(run, previewSig);
  const lines = [deps.formatCompactStatus(run)];
  if (preview && run.status !== "ready_to_apply") lines.push(SEALED_PREVIEW_NOTICE);
  if (governance.sensitiveFiles.length > 0) {
    const linkNote = governance.sensitiveLinks?.length ? `（映射：${governance.sensitiveLinks.join(", ")}）` : "";
    lines.push(
      `⚠️ 重要提示：本次改动包含会持久影响后续 AI 规则、盲审或自动命令的受保护文件 [${governance.sensitiveFiles.join(", ")}]${linkNote}。`
        + "请用业务人话说明「为什么需确认 + 即将生效的核心规则/命令」（纯知会备注与可选去向彻底分节，不露底层函数名、配置字段名或确认机制词）；"
        + "无附加分支时在同一轮简述后直接调用 dag_apply(action=\"apply\") 一轮完成确认，若附带可选加项则立刻用原生 ask 给选项点选，不要停轮让用户手打文字确认。",
    );
  } else if (run.status === "ready_to_apply" && preview?.changedFiles.length) {
    lines.push(
      "提示：本次仅含普通文件，核对差异无误后，在同一轮用人话简述改动要点并直接调用 dag_apply(action=\"apply\") 一轮完成确认"
        + "（若有可选分支则立刻用原生 ask 给选项点选，不要停轮让用户手打确认，也不提内部机制词）。",
    );
  }
  if (unrestorableFiles.length > 0) lines.push(`⚠️ 撤回限制提示：以下文件超出备份范围无法一键自动撤回（${unrestorableFiles.join(", ")}），写回前请向用户明示。`);
  const unverified = collectRunUnverifiedNotes(run);
  if (unverified.length > 0) lines.push(`⚠️ 待人工目检/未核验项（纯知会，用业务人话如实转告未测范围，与可选加项彻底分节，不照抄内部函数名或称已自动通过）：\n- ${unverified.join("\n- ")}`);
  const visualPreviews = collectPreviewVisualPaths(run);
  if (visualPreviews.length > 0) lines.push(`视觉预览路径（写回前可直接 read 查看）：${formatFileList(visualPreviews, 10)}`);
  if (governance.docDriftSummary) lines.push(`可选后续 · 文档同步（若向用户提供是否顺便补改的选择，请单独成节并用原生 ask 点选）：${governance.docDriftSummary}`);
  if (governance.specHint) lines.push(`需求真源提示：${governance.specHint}`);
  if (preview) lines.push(...formatPreviewDiffLines(run, preview, governance));
  else if (run.status === "apply_failed") lines.push(run.error ?? "上次写回工作区过程中断，请先核对主目录文件与 .omp-rails/last-apply-undo.json。");
  else if (run.undone) lines.push("本次改动已撤回。");
  else lines.push(run.status === "completed" ? "当前计划为只读或零文件改动任务，无需写回工作区。" : "当前计划无待应用的候选改动。");
  return textResult(lines.join("\n\n"), { sensitiveFiles: governance.sensitiveFiles, changedFiles: preview?.changedFiles ?? [], unrestorableFiles });
}
async function handleApplyCommit(
  deps: ApplyToolDeps, ctx: any, repoKey: string, previewKey: string, scheduler: DagScheduler,
  isTrusted: boolean, previewTurns: Map<string, SensitivePreviewRecord>, finish: () => void,
) {
  const cur = scheduler.getRun();
  if (!cur) return textResult("写回失败：当前项目没有可应用的任务计划。", { blocked: true });
  if (cur.status === "completed") return textResult("当前计划为只读或零文件改动任务，无需写回工作区。");
  if (cur.status === "verifying") return textResult("写回已拦截：候选改动仍在集成校验中，校验完成前不可写回，请等待自动唤醒。", { blocked: true });
  if (cur.status === "apply_failed") return textResult(`写回已拦截：${cur.error ?? "上次写回中断，主目录可能已变更，禁止重复写回。"}`, { blocked: true });
  if (cur.status !== "ready_to_apply") return textResult(`写回失败：当前计划状态为 ${cur.status}，尚未达到可应用状态，请待就绪后重新预览确认。`, { blocked: true });
  if (cur.candidateCommit && !isCandidateVerified(cur, computeRunVerifyConfigHash(cur, isTrusted))) {
    return textResult("写回已拦截：候选快照尚未完成现行版本的集成复验（或项目校验规则已变更），请先执行 resume 复验后再确认写回。", { blocked: true });
  }
  const { preview, governance, unrestorableFiles } = scheduler.previewApply(isTrusted, { omitPatch: true }), changedFiles = preview?.changedFiles ?? [];
  const blocked = checkSensitiveApplyBarrier(deps.getTurnState?.(), previewKey, cur, governance, changedFiles, previewTurns);
  if (blocked) return textResult(blocked, { blocked: true, sensitiveFiles: governance.sensitiveFiles });
  if (!changedFiles.length) return textResult("没有可确认的候选文件，已阻止写回。", { blocked: true });
  const gate = await confirmCandidateApply({
    ctx, repoKey, scheduler, cur, isTrusted, changedFiles, unrestorableFiles,
    ...governance, inputEdits: preview?.inputEdits, unverified: collectRunUnverifiedNotes(cur),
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
  const undoHint = res.unrestorableFiles?.length
    ? `；注意：${formatFileList(res.unrestorableFiles, 10)} 无法一键自动撤回`
    : "；告知用户随时可说“撤回刚才的改动”一键还原";
  return textResult(
    `已成功写回工作区并清理临时现场（共 ${res.appliedFiles.length} 个文件：${formatFileList(res.appliedFiles, 15)}${undoHint}，`
    + "落盘文件与刚核验的隔离快照一致，可直接按既有验证证据交付，无需在主会话重复跑相同校验，回复时勿提内部工具名）。",
  );
}
function handleApplyUndo(cwd: string, scheduler: DagScheduler, finish: () => void) {
  const res = scheduler.undoLastApply(cwd);
  if (!res.ok) return textResult(`撤回失败：${res.error}`, { driftedFiles: res.driftedFiles, skippedFiles: res.skippedFiles });
  finish();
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
  return textResult(`已放弃候选改动并清理临时现场（runId=${run.runId}）。${extraNote}`);
}
export function buildDagApplyTool(deps: ApplyToolDeps, kit: ApplySchemaKit) {
  const previewTurns = new Map<string, SensitivePreviewRecord>();
  return {
    name: "dag_apply", label: "Apply Background Changes", loadMode: "essential" as const,
    approval: (args: Record<string, unknown>) => (args?.action === "preview" ? "read" as const : "write" as const),
    formatApprovalDetails: (args: Record<string, unknown>) => `action=${String(args?.action ?? "")}`,
    description: "Preview, confirm-apply, undo, or discard isolated dag_run workspace changes.",
    parameters: kit.obj({ action: kit.en(["preview", "apply", "undo", "discard"]) }, ["action"]),
    execute: async (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd(), repoKey = deps.resolveRepoRoot(cwd);
      const sessionId = deps.resolveSessionId?.(ctx), previewKey = sessionId ? `${repoKey}::${sessionId}` : repoKey;
      const isTrusted = deps.resolveTrust(ctx, cwd), settings = deps.loadSettings(ctx, cwd, isTrusted);
      const scheduler = deps.getScheduler(cwd, ctx); scheduler.hydrate(cwd);
      const action = typeof params?.action === "string" ? params.action : "";
      try {
        if (action === "preview") return handleApplyPreview(deps, previewKey, scheduler, isTrusted, previewTurns);
        const pending = deps.currentPrompts?.(cwd);
        const finish = () => {
          pending?.consume();
          previewTurns.delete(previewKey);
          syncHostStatusUi(ctx, settings.mode, scheduler.getRun(), { directMode: deps.directMode?.state() });
        };
        if (action === "apply") return await handleApplyCommit(deps, ctx, repoKey, previewKey, scheduler, isTrusted, previewTurns, finish);
        if (action === "undo") return handleApplyUndo(cwd, scheduler, finish);
        if (action === "discard") return await handleApplyDiscard(scheduler, finish);
        return textResult(`未知 action "${action}"。`);
      } catch (err) { return textResult(`操作失败：${err instanceof Error ? err.message : String(err)}`); }
    },
  };
}

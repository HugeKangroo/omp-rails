import { filterApprovalDiffPatch } from "../core/context-economy.ts";
import { cleanStringList } from "../core/dag-graph.ts";
import type { RailsSettings, RunState } from "../core/types.ts";
import type { DagScheduler } from "../runner/dag-scheduler.ts";
import {
  branchMainRepo, commitMainRepo, inspectGitPushPlan, pushMainRepo, REPO_GIT_OPS, stashMainRepo, tagMainRepo, uncommitMainRepo,
} from "../runner/repo-git.ts";
import { computeRunVerifyConfigHash } from "../runner/run-delivery.ts";
import {
  collectRunUnverifiedNotes, isCandidateVerified, isRunActive, offloadPreviewPatch, persistPreviewedCandidateSig,
  resolveDisplayArtifactPaths, SEALED_PREVIEW_NOTICE,
} from "../runner/run-store.ts";
import {
  checkSensitiveApplyBarrier, confirmCandidateApply, formatFileList, recordSensitivePreview, verifyHostGitPushApproval,
  type DirectModeController, type SensitivePreviewRecord,
} from "./approval.ts";
import { syncHostStatusUi } from "./status-ui.ts";

export interface ApplySchemaKit {
  str?: (d?: string) => any;
  bool?: (d?: string) => any;
  arr?: (items: unknown, d?: string) => any;
  en: (vals: readonly string[], d?: string) => any;
  obj: (props: Record<string, any>, required: string[]) => any;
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
        + "请用自明人话说明「为什么需确认 + 即将生效的核心规则/命令」（纯知会备注与可选建议分开写，禁吐内部弹窗词或源码函数名）；"
        + "无多分支时在同一轮直接调用 dag_apply(action=\"apply\") 确认，有可选加项时用原生 ask 弹选项，勿让用户先打字回“写回”。",
    );
  } else if (run.status === "ready_to_apply" && preview?.changedFiles.length) {
    lines.push(
      "提示：本次仅含普通文件，核对差异无误后，在同一轮用自明人话简述改动要点并直接调用 dag_apply(action=\"apply\") 确认写回"
        + "（有可选分支时用原生 ask 弹选项，勿先让用户打字回“写回”，也勿吐内部弹窗词）。",
    );
  }
  if (unrestorableFiles.length > 0) lines.push(`⚠️ 撤回限制提示：以下文件超出备份范围无法一键自动撤回（${unrestorableFiles.join(", ")}），写回前请向用户明示。`);
  const unverified = collectRunUnverifiedNotes(run);
  if (unverified.length > 0) lines.push(`⚠️ 待人工目检/未核验项（用人话如实转告未测范围，与可选加项分开写，勿照抄内部函数名或称已自动通过）：\n- ${unverified.join("\n- ")}`);
  const visualPreviews = collectPreviewVisualPaths(run);
  if (visualPreviews.length > 0) lines.push(`视觉预览路径（写回前可直接 read 查看）：${formatFileList(visualPreviews, 10)}`);
  if (governance.docDriftSummary) lines.push(`文档同步提示：${governance.docDriftSummary}`);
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
  const { preview, governance, unrestorableFiles } = scheduler.previewApply(isTrusted), changedFiles = preview?.changedFiles ?? [];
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
    if (latest?.status === "apply_failed" && mode === "assist" && deps.directMode) {
      const fb = await deps.directMode.triggerAutoFallback(ctx, { source: "apply_failed", reason: res.error ?? "写回工作区中断", runId: cur.runId });
      const note = fb.unlocked
        ? `\n已自动回退到原生执行模式并记录溯源日志${fb.logPath ? `（${fb.logPath}）` : ""}，可直接核查或处理工作区（受保护文件仍禁直写）。`
        : "";
      return textResult(`写回失败：${res.error}${note}`);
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
const optStr = (v: unknown): string | undefined => typeof v === "string" ? v : undefined;

async function handleMainRepoGit(cwd: string, params: Record<string, unknown>, scheduler: DagScheduler, ctx: any) {
  const cur = scheduler.getRun();
  if (cur && (isRunActive(cur) || cur.status === "ready_to_apply" || cur.status === "apply_failed")) {
    return textResult(
      `主仓 Git 操作已阻止：当前存在未收口的后台任务（${cur.runId}，状态 ${cur.status}），请先完成、写回或放弃该任务后再执行，避免工作区基线漂移。`,
      { blocked: true },
    );
  }
  const op = (optStr(params.op) ?? "").trim().toLowerCase();
  if (op === "commit") {
    return textResult(commitMainRepo(cwd, { message: optStr(params.message), paths: cleanStringList(params.paths), all: params.all === true }));
  }
  if (op === "branch") {
    return textResult(branchMainRepo(cwd, { name: optStr(params.name), checkout: typeof params.checkout === "boolean" ? params.checkout : undefined }));
  }
  if (op === "tag") return textResult(tagMainRepo(cwd, { name: optStr(params.name), message: optStr(params.message) }));
  if (op === "stash") return textResult(stashMainRepo(cwd, { message: optStr(params.message), pop: params.pop === true }));
  if (op === "uncommit") return textResult(uncommitMainRepo(cwd));
  if (op === "push") {
    const plan = inspectGitPushPlan(cwd, { remote: optStr(params.remote), ref: optStr(params.ref) });
    const approval = await verifyHostGitPushApproval(ctx, plan);
    if (!approval.approved) return textResult(approval.reason ?? "远端推送已取消。", { blocked: true });
    return textResult(pushMainRepo(plan));
  }
  return textResult(`未知 git op "${op}"，可选值：${REPO_GIT_OPS.join(", ")}。`, { blocked: true });
}
export function buildDagApplyTool(deps: ApplyToolDeps, kit: ApplySchemaKit) {
  const previewTurns = new Map<string, SensitivePreviewRecord>();
  const str = kit.str ?? ((description?: string) => ({ type: "string", ...(description ? { description } : {}) }));
  const bool = kit.bool ?? ((description?: string) => ({ type: "boolean", ...(description ? { description } : {}) }));
  const arr = kit.arr ?? ((items: unknown, description?: string) => ({ type: "array", items, ...(description ? { description } : {}) }));
  return {
    name: "dag_apply", label: "Workspace Delivery & Git", loadMode: "essential" as const,
    description: "Preview, confirm-apply, undo, or discard isolated dag_run changes, or run main-repo Git actions (action='git': local reversible commit/branch/tag/stash/uncommit with zero modals; remote push with host confirmation).",
    parameters: kit.obj({
      action: kit.en(["preview", "apply", "undo", "discard", "git"]),
      op: kit.en(REPO_GIT_OPS, "For action='git': commit, branch, tag, stash, uncommit (0 modal), or push (confirmed)."),
      message: str("For action='git' (commit/tag/stash): commit subject/body or optional tag/stash message."),
      paths: arr(str(), "For action='git' op='commit': optional repo-relative paths to stage and commit."),
      all: bool("For action='git' op='commit': stage all tracked + non-ignored untracked files (excluding .omp-rails/)."),
      name: str("For action='git' (branch/tag): branch or tag name."),
      checkout: bool("For action='git' op='branch': switch to the branch (default true)."),
      pop: bool("For action='git' op='stash': pop latest stash when working tree is clean."),
      remote: str("For action='git' op='push': remote name (default 'origin')."),
      ref: str("For action='git' op='push': branch or tag ref (default current branch; force flags forbidden)."),
    }, ["action"]),
    execute: async (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd(), repoKey = deps.resolveRepoRoot(cwd);
      const sessionId = deps.resolveSessionId?.(ctx), previewKey = sessionId ? `${repoKey}::${sessionId}` : repoKey;
      const isTrusted = deps.resolveTrust(ctx, cwd), settings = deps.loadSettings(ctx, cwd, isTrusted);
      const scheduler = deps.getScheduler(cwd, ctx); scheduler.hydrate(cwd);
      const action = typeof params?.action === "string" ? params.action : "";
      try {
        if (action === "preview") return handleApplyPreview(deps, previewKey, scheduler, isTrusted, previewTurns);
        if (action === "git") return await handleMainRepoGit(cwd, params, scheduler, ctx);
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

import type { RailsSettings, RunState } from "../core/types.ts";
import type { ApprovedApplyTarget, DagScheduler } from "../runner/dag-scheduler.ts";
import { computeRunVerifyConfigHash } from "../runner/run-delivery.ts";
import { collectRunUnverifiedNotes, isCandidateVerified, resolveDisplayArtifactPaths } from "../runner/run-store.ts";
import { checkSensitiveApplyBarrier, confirmCandidateApply, formatFileList, recordSensitivePreview, type SensitivePreviewRecord } from "./approval.ts";
import { syncHostStatusUi } from "./status-ui.ts";

export interface ApplySchemaKit { en: (vals: readonly string[], d?: string) => any; obj: (props: Record<string, any>, required: string[]) => any; }
export interface ApplyToolDeps {
  getScheduler: (cwd: string) => DagScheduler; resolveRepoRoot: (cwd: string) => string;
  resolveTrust: (ctx: any, cwd: string) => boolean; loadSettings: (ctx: any, cwd: string, isTrusted: boolean) => RailsSettings;
  getTurnState?: () => { epoch: number; turn: number }; formatCompactStatus: (run: RunState) => string;
}
const textResult = (text: string, details?: Record<string, unknown>) => ({ content: [{ type: "text", text }], ...(details ? { details } : {}) });

function collectPreviewVisualPaths(run: RunState): string[] {
  const out = new Set<string>();
  for (const s of run.steps) {
    if (s.status !== "passed" || s.supersededByFirstPass || !s.artifacts?.visual?.length) continue;
    for (const p of resolveDisplayArtifactPaths(run, s, s.artifacts.visual)) out.add(p);
  }
  return [...out];
}

function handleApplyPreview(
  deps: ApplyToolDeps, repoKey: string, scheduler: DagScheduler, isTrusted: boolean,
  previewTurns: Map<string, SensitivePreviewRecord>,
) {
  const { run, preview, governance, unrestorableFiles } = scheduler.previewApply(isTrusted);
  recordSensitivePreview(previewTurns, deps.getTurnState?.(), repoKey, run, governance.sensitiveFiles, preview?.changedFiles ?? []);
  const lines = [deps.formatCompactStatus(run)];
  if (run.status === "verifying") lines.push("提示：候选改动正在执行集成校验，当前为草稿预览，校验完成前不可写回工作区。");
  if (governance.sensitiveFiles.length > 0) {
    const linkNote = governance.sensitiveLinks?.length ? `（映射：${governance.sensitiveLinks.join(", ")}）` : "";
    lines.push(`⚠️ 重要提示：本次改动包含规范或配置敏感文件 [${governance.sensitiveFiles.join(", ")}]${linkNote}，请向用户逐项说明后立即结束本轮，待用户下一轮明确同意后再 apply。`);
  }
  if (unrestorableFiles.length > 0) lines.push(`⚠️ 撤回限制提示：以下文件超出备份范围无法一键自动撤回（${unrestorableFiles.join(", ")}），写回前请向用户明示。`);
  const unverified = collectRunUnverifiedNotes(run);
  if (unverified.length > 0) lines.push(`⚠️ 待人工目检/未核验项（请如实转告用户，勿称已自动通过）：\n- ${unverified.join("\n- ")}`);
  const visualPreviews = collectPreviewVisualPaths(run);
  if (visualPreviews.length > 0) lines.push(`视觉预览路径（写回前可直接 read 查看）：${formatFileList(visualPreviews, 10)}`);
  if (governance.docDriftSummary) lines.push(`文档同步提示：${governance.docDriftSummary}`);
  if (governance.specHint) lines.push(`需求真源提示：${governance.specHint}`);
  if (preview) {
    lines.push(`改动文件 (${preview.changedFiles.length}): ${formatFileList(preview.changedFiles, 15)}`);
    if (preview.diffStat) lines.push(`变更统计:\n${preview.diffStat}`);
    if (preview.diffPatch) lines.push(`改动详情:\n${preview.diffPatch}`);
  } else if (run.status === "apply_failed") lines.push(run.error ?? "上次写回工作区过程中断，请先核对主目录文件与 .omp-rails/last-apply-undo.json。");
  else lines.push(run.status === "completed" ? "当前计划为只读或零文件改动任务，无需写回工作区。" : "当前计划无待应用的候选改动。");
  return textResult(lines.join("\n\n"), { sensitiveFiles: governance.sensitiveFiles, changedFiles: preview?.changedFiles ?? [], unrestorableFiles });
}

async function handleApplyCommit(
  deps: ApplyToolDeps, ctx: any, repoKey: string, scheduler: DagScheduler,
  isTrusted: boolean, settings: RailsSettings, previewTurns: Map<string, SensitivePreviewRecord>,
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
  const blocked = checkSensitiveApplyBarrier(deps.getTurnState?.(), repoKey, cur, governance.sensitiveFiles, changedFiles, previewTurns);
  if (blocked) return textResult(blocked, { blocked: true, sensitiveFiles: governance.sensitiveFiles });
  let approved: ApprovedApplyTarget;
  if (changedFiles.length > 0) {
    const gate = await confirmCandidateApply({
      ctx, repoKey, scheduler, cur, isTrusted, changedFiles, unrestorableFiles,
      sensitiveFiles: governance.sensitiveFiles, sensitiveLinks: governance.sensitiveLinks,
      docDriftSummary: governance.docDriftSummary, unverified: collectRunUnverifiedNotes(cur),
    });
    if (!gate.ok) return textResult(gate.message, { blocked: true, sensitiveFiles: governance.sensitiveFiles });
    approved = gate.approved;
  } else {
    approved = { runId: cur.runId, revision: cur.revision ?? 0, baseCommit: cur.baseCommit, candidateCommit: cur.candidateCommit, verifiedConfigHash: cur.verifiedConfigHash, changedFiles: [] };
  }
  const res = scheduler.applyChanges(isTrusted, approved);
  if (!res.ok) return textResult(`写回失败：${res.error}`);
  previewTurns.delete(repoKey);
  syncHostStatusUi(ctx, settings.mode, scheduler.getRun());
  const undoHint = res.unrestorableFiles?.length
    ? `；注意：${formatFileList(res.unrestorableFiles, 10)} 无法一键自动撤回`
    : "；告知用户随时可说“撤回刚才的改动”一键还原";
  return textResult(`已成功写回工作区并清理临时现场（共 ${res.appliedFiles.length} 个文件：${formatFileList(res.appliedFiles, 15)}${undoHint}，回复时勿提内部工具名）。`);
}

function handleApplyUndo(
  ctx: any, cwd: string, repoKey: string, scheduler: DagScheduler,
  settings: RailsSettings, previewTurns: Map<string, SensitivePreviewRecord>,
) {
  const res = scheduler.undoLastApply(cwd);
  if (!res.ok) return textResult(`撤回失败：${res.error}`, { driftedFiles: res.driftedFiles, skippedFiles: res.skippedFiles });
  previewTurns.delete(repoKey);
  syncHostStatusUi(ctx, settings.mode, scheduler.getRun());
  const skipNote = res.skippedFiles.length > 0 ? `（跳过超大或越界文件：${formatFileList(res.skippedFiles, 10)}）` : "";
  return textResult(`已撤回最近一次写回，恢复 ${res.restoredFiles.length} 个文件：${formatFileList(res.restoredFiles, 15)}${skipNote}。`);
}

async function handleApplyDiscard(
  ctx: any, repoKey: string, scheduler: DagScheduler,
  settings: RailsSettings, previewTurns: Map<string, SensitivePreviewRecord>,
) {
  const wasApplyFailed = scheduler.getRun()?.status === "apply_failed";
  const run = await scheduler.discardRun();
  previewTurns.delete(repoKey);
  syncHostStatusUi(ctx, settings.mode, run);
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
    name: "dag_apply",
    label: "Preview, Apply, or Undo Changes",
    description:
      "Preview isolated candidate changes (highlighting AGENTS.md, CLAUDE.md, SPEC.md, docs/SPEC.md, .omp/agents, "
      + ".omp/skills, .omp/plugin-overrides.json), apply after user confirmation, undo the last apply, or discard.",
    parameters: kit.obj({ action: kit.en(["preview", "apply", "undo", "discard"]) }, ["action"]),
    execute: async (_id: string, params: Record<string, unknown>, _sig: AbortSignal | undefined, _upd: unknown, ctx: any) => {
      const cwd = ctx?.cwd ?? process.cwd();
      const repoKey = deps.resolveRepoRoot(cwd);
      const isTrusted = deps.resolveTrust(ctx, cwd);
      const settings = deps.loadSettings(ctx, cwd, isTrusted);
      const scheduler = deps.getScheduler(cwd);
      scheduler.hydrate(cwd);
      const action = typeof params?.action === "string" ? params.action : "";
      try {
        if (action === "preview") return handleApplyPreview(deps, repoKey, scheduler, isTrusted, previewTurns);
        if (action === "apply") return await handleApplyCommit(deps, ctx, repoKey, scheduler, isTrusted, settings, previewTurns);
        if (action === "undo") return handleApplyUndo(ctx, cwd, repoKey, scheduler, settings, previewTurns);
        if (action === "discard") return await handleApplyDiscard(ctx, repoKey, scheduler, settings, previewTurns);
        return textResult(`未知 action "${action}"。`);
      } catch (err) {
        return textResult(`操作失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

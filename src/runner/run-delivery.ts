import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { collectTerminalWriteSteps, projectRunStatus } from "../core/dag-graph.ts";
import { classifyDeliverableArtifacts, extractMarkdownToc } from "../core/deliverable.ts";
import { inspectChangedGovernance, type GovernanceHighlight } from "../core/doc-governance.ts";
import { invalidateKnowledgeAuditCache } from "../core/knowledge-audit.ts";
import { resolveSafeScopeDir } from "../core/paths.ts";
import type { RailsSettings, RunState, StepArtifacts, StepReviewResult, StepState, UsageSummary } from "../core/types.ts";
import { runBlindReview, shouldTriggerBlindReview } from "./blind-review.ts";
import { computeVerifyConfigHash, formatFastVerifyFailure, runFastVerifyChecks, snapshotVerifyConfig, type FastVerifyOutcome } from "./fast-verify.ts";
import { COPY_MAX_BYTES, MAX_STREAM_HASH_BYTES } from "./cow-manifest.ts";
import {
  capturePreApplyBackups, listUnrestorableUndoFiles, parentEscapesWorkspace, readUndoRecordRaw,
  restoreLastApplyUndo, rollbackPreApplyUndoRecord, saveApplyUndoRecord, type RestoreUndoResult,
} from "./fs-diff.ts";
import { SAFE_RUN_ID_RE } from "./run-lock.ts";
import {
  clearRunCandidate, collectRunBranches, formatDeliveryReport, isCandidateVerified, isRunActive,
} from "./run-store.ts";
import {
  applyPreparedWorkspace, buildWorkspacePreview, cleanupRunWorkspaces, createInternalWorkspace,
  isCowRun, isWorkspaceClean, listWorkspaceChangedFiles, mergeStepsIntoWorkDir, prepareWorkspaceApply,
  removeWorkspaceHandle, resolveRunTargetDir, toProjectRelPaths, workspaceSnapshotExists,
} from "./workspace-driver.ts";
import { inspectGitRepo, type CandidatePreview } from "./worktree.ts";

export interface ApplyPreviewResult { run: RunState; preview: CandidatePreview | null; governance: GovernanceHighlight; unrestorableFiles: string[]; }
export interface IntegratedVerifyResult { ok: boolean; reason?: string; budgetPaused?: boolean; reviewResult?: StepReviewResult; configHash?: string; }

export function computeRunVerifyConfigHash(run: RunState, isProjectTrusted: boolean): string {
  const passedWrites = run.steps.filter((s) => s.mode === "write" && s.status === "passed" && !s.supersededByFirstPass);
  return computeVerifyConfigHash(run.launchCwd ?? run.cwd, isProjectTrusted, run.rigor, [...(run.verify ?? []), ...passedWrites.flatMap((s) => s.verify ?? [])]);
}

function isAlreadyFullyVerifiedSingleStep(run: RunState, candidateCommit: string, fullChanged: readonly string[], currentHash: string): boolean {
  if (!run.baseCommit) return false;
  const passedWrites = run.steps.filter((s) => s.mode === "write" && s.status === "passed" && !s.supersededByFirstPass);
  if (passedWrites.length !== 1) return false;
  const only = passedWrites[0]!;
  if (only.commitSha !== candidateCommit || only.verifiedCommitSha !== candidateCommit || only.baseCommit !== run.baseCommit) return false;
  if (!only.verifiedConfigHash || only.verifiedConfigHash !== currentHash) return false;
  if (run.verify?.length && !run.verify.every((v) => only.verify?.includes(v))) return false;
  if (run.acceptance?.length && (!only.reviewResult?.passed || !run.acceptance.every((a) => only.acceptance?.includes(a)))) return false;
  return only.changedFiles.length === fullChanged.length && only.changedFiles.every((f, i) => f === fullChanged[i]);
}

const cowUndoCapForRun = (run: RunState): number =>
  isCowRun(run) ? (run.isCowVolume ? MAX_STREAM_HASH_BYTES : COPY_MAX_BYTES) : 0;

export function integrateSettledRun(run: RunState, isProjectTrusted = false): void {
  const projected = projectRunStatus(run.steps, run.budgetPaused === true);
  run.status = projected;
  const hasWorkspace = Boolean(run.baseCommit && (run.isGitRepo || run.workspaceCacheDir));
  if (projected === "ready_to_apply" && hasWorkspace) {
    const terminalWrites = collectTerminalWriteSteps(run.steps);
    if (terminalWrites.length === 0) {
      run.status = "completed";
    } else if (terminalWrites.some((t) => !t.commitSha || !workspaceSnapshotExists(run, t.commitSha))) {
      clearRunCandidate(run); run.status = "failed";
      run.error = "候选快照重建失败：部分已完成写步骤的隔离快照已缺失，已阻断写回并保留现场供排查。";
    } else {
      let candidateCommit: string | undefined, candidateBranch: string | undefined, candidateWorktree: string | undefined;
      if (terminalWrites.length === 1) {
        const only = terminalWrites[0]!;
        candidateCommit = only.commitSha; candidateBranch = only.branchName; candidateWorktree = only.worktreePath;
      } else {
        if (run.candidateBranch?.includes("_internal/")) removeWorkspaceHandle(run, run.candidateWorktree, run.candidateBranch);
        const wt = createInternalWorkspace(run, "integrate", terminalWrites[0]!.commitSha!);
        const merged = mergeStepsIntoWorkDir(run, wt.worktreePath, terminalWrites, false);
        if (!merged.ok || !merged.headSha) {
          removeWorkspaceHandle(run, wt.worktreePath, wt.branchName); clearRunCandidate(run); run.status = "failed";
          run.error = merged.conflictFiles.length > 0
            ? `并行改动合并发生冲突（${merged.conflictFiles.join(", ")}），可追加依赖这两个分支的写步骤解决冲突，或请用户裁定。`
            : (merged.error ?? "并行改动合并失败，可追加显式合并写步骤解决或请用户裁定。");
        } else { candidateCommit = merged.headSha; candidateBranch = wt.branchName; candidateWorktree = wt.worktreePath; }
      }
      if (candidateCommit && run.status !== "failed") {
        const fullChanged = run.baseCommit ? listWorkspaceChangedFiles(run, run.baseCommit, candidateCommit) : [];
        if (run.baseCommit && fullChanged.length === 0) {
          if (candidateBranch?.includes("_internal/")) removeWorkspaceHandle(run, candidateWorktree, candidateBranch);
          clearRunCandidate(run); run.status = "completed";
        } else {
          run.candidateCommit = candidateCommit; run.candidateBranch = candidateBranch; run.candidateWorktree = candidateWorktree;
          const currentHash = computeRunVerifyConfigHash(run, isProjectTrusted);
          if (isAlreadyFullyVerifiedSingleStep(run, candidateCommit, fullChanged, currentHash)) {
            run.verifiedCandidateCommit = candidateCommit; run.verifiedConfigHash = currentHash; run.status = "ready_to_apply";
          } else { run.verifiedCandidateCommit = undefined; run.verifiedConfigHash = undefined; run.status = "verifying"; }
        }
      }
    }
  }
  if (hasWorkspace && (run.status === "completed" || run.status === "cancelled")) {
    cleanupRunWorkspaces(run, collectRunBranches(run));
    clearRunCandidate(run);
  }
  run.summary = formatDeliveryReport(run);
}

export interface IntegratedVerifyOptions {
  pi?: any; hostCtx?: any; settings?: RailsSettings; isProjectTrusted: boolean; signal?: AbortSignal;
  verifyStep?: (input: { cwd: string; configCwd: string; changedFiles: readonly string[]; extraCommands?: readonly string[]; signal?: AbortSignal }) => Promise<FastVerifyOutcome>;
  reviewStep?: (input: {
    step: StepState; workDir: string; repoRoot: string; diffStat: string; diffPatch: string; truncated?: boolean;
    workerOutput?: string; reportPath?: string; reportToc?: readonly string[]; artifacts?: StepArtifacts; signal?: AbortSignal;
  }) => Promise<{ result: StepReviewResult; usage: UsageSummary; infraError?: boolean; budgetPaused?: boolean }>;
}

function offloadIntegratedOutput(runId: string, cwd: string, text: string): { reportPath?: string; reportToc?: string[]; offloadError?: string } {
  if (text.length <= 8_000) return {};
  if (!SAFE_RUN_ID_RE.test(runId)) return { offloadError: `runId "${runId}" 非法，无法写入集成摘要。` };
  const abs = path.join(cwd, ".omp-rails", "reports", runId, "_integrate.md");
  try {
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, text, "utf8");
    const toc = extractMarkdownToc(text);
    return { reportPath: abs, ...(toc.length > 0 ? { reportToc: toc } : {}) };
  } catch (err) {
    return { offloadError: `无法写入集成摘要 (${abs}): ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function maybeReviewIntegratedCandidate(
  run: RunState, passedWrites: readonly StepState[], verifyDir: string, changedFiles: readonly string[],
  verifyRuns: FastVerifyOutcome["ran"], options: IntegratedVerifyOptions,
): Promise<IntegratedVerifyResult> {
  const effectiveSettings = options.settings ? { ...options.settings, rigor: run.rigor } : undefined;
  if ((!options.reviewStep && !options.pi) || !effectiveSettings || changedFiles.length === 0) return { ok: true };
  const allOptedOut = passedWrites.length > 0 && passedWrites.every((s) => s.review === false);
  const reviewedFiles = new Set(passedWrites.filter((s) => s.reviewResult?.passed).flatMap((s) => s.changedFiles));
  const missingPlanAcc = Boolean(run.acceptance?.length && passedWrites.some((s) => !s.reviewResult?.passed || !run.acceptance!.every((a) => s.acceptance?.includes(a))));
  const unreviewedFiles = missingPlanAcc ? [...changedFiles] : changedFiles.filter((f) => {
    if (!reviewedFiles.has(f)) return true;
    const touchers = passedWrites.filter((s) => s.changedFiles.includes(f));
    return touchers.length > 1 || touchers.some((s) => !s.reviewResult?.passed);
  });
  const projectUnreviewed = toProjectRelPaths(run, unreviewedFiles);
  const acceptance = [...new Set([...(run.acceptance ?? []), ...passedWrites.flatMap((s) => s.acceptance ?? [])])];
  const decisionHistory = passedWrites.flatMap((s) => s.decisionHistory ?? []);
  const synthStep: StepState = {
    id: "_integrate", title: "集成复核", goal: run.goal, mode: "write", dependsOn: [], join: "all",
    ...(allOptedOut ? { review: false } : {}),
    ...(acceptance.length > 0 ? { acceptance } : {}),
    ...(decisionHistory.length > 0 ? { decisionHistory } : {}),
    status: "running", attempt: 1, changedFiles: [...changedFiles], verifyRuns, spentUsd: 0,
  };
  const crossStepPlanAcc = Boolean(run.acceptance?.length && passedWrites.length >= 2 && !allOptedOut);
  const trigger = run.rigor === "strict"
    || crossStepPlanAcc
    || (!allOptedOut && run.rigor === "balanced" && changedFiles.length >= 3)
    || (projectUnreviewed.length > 0 && shouldTriggerBlindReview({
      settings: effectiveSettings, step: synthStep, changedFiles: projectUnreviewed, workDir: verifyDir, repoRoot: run.cwd, scopeDir: run.scopeDir,
    }));
  if (!trigger) return { ok: true };
  if (run.budgetStopped) {
    return { ok: false, reason: "已停止继续消耗预算，未发起付费集成盲审；候选改动缺少最终独立复核，暂不可直接写回（可放弃本次改动，或提高预算上限后恢复复核）。" };
  }
  if (run.maxCostUsd > 0 && run.spentUsd >= run.maxCostUsd) return { ok: false, budgetPaused: true };
  const workerOutput = passedWrites
    .filter((s) => s.summary?.trim())
    .map((s) => `[${s.id}] ${s.title}:\n${s.summary!.trim()}${s.reportToc?.length ? `\nOutline (TOC): ${s.reportToc.join(" | ")}` : ""}`)
    .join("\n\n");
  const offloaded = offloadIntegratedOutput(run.runId, run.cwd, workerOutput);
  if (offloaded.offloadError) return { ok: false, reason: `集成复核完整报告落盘失败：${offloaded.offloadError}` };
  const artifacts = classifyDeliverableArtifacts(verifyDir, changedFiles, workerOutput);
  const diff = buildWorkspacePreview(run, run.baseCommit!, run.candidateCommit!);
  const common = {
    step: synthStep, workDir: verifyDir, repoRoot: run.cwd, diffStat: diff.diffStat, diffPatch: diff.diffPatch,
    truncated: diff.truncated, ...(workerOutput ? { workerOutput } : {}), ...offloaded,
    ...(run.context ? { runContext: run.context } : {}),
    ...(artifacts ? { artifacts } : {}), signal: options.signal,
  };
  let billed = false;
  const onUsage = (u: UsageSummary): void => { billed = true; run.spentUsd += u.costUsd; };
  const rev = options.reviewStep
    ? await options.reviewStep(common)
    : await runBlindReview({
        ...common, pi: options.pi, hostCtx: options.hostCtx, settings: effectiveSettings,
        launchCwd: run.launchCwd, isProjectTrusted: options.isProjectTrusted, verifyRuns,
        isBudgetExhausted: () => run.maxCostUsd > 0 && run.spentUsd >= run.maxCostUsd, onUsage,
      });
  if (!billed) run.spentUsd += rev.usage.costUsd;
  if (rev.budgetPaused) return { ok: false, budgetPaused: true };
  return rev.result.passed
    ? { ok: true, reviewResult: rev.result }
    : { ok: false, reviewResult: rev.result, reason: `候选合并后的独立盲审发现问题：\n- ${rev.result.issues.join("\n- ")}` };
}

export async function verifyIntegratedCandidate(run: RunState, options: IntegratedVerifyOptions): Promise<IntegratedVerifyResult> {
  if (run.status !== "verifying" || (!run.isGitRepo && !run.workspaceCacheDir) || !run.baseCommit || !run.candidateCommit) {
    return { ok: false, reason: "候选快照缺少集成校验所需的基线或快照信息。" };
  }
  const passedWrites = run.steps.filter((s) => s.mode === "write" && s.status === "passed" && !s.supersededByFirstPass);
  const changedFiles = listWorkspaceChangedFiles(run, run.baseCommit, run.candidateCommit);
  const projectChangedFiles = toProjectRelPaths(run, changedFiles);
  const extraCommands = [...new Set([...(run.verify ?? []), ...passedWrites.flatMap((s) => s.verify ?? [])])];
  const maxExtraRules = Math.max(25, passedWrites.length * 5);
  const configCwd = run.launchCwd ?? run.cwd;
  const verifySnap = snapshotVerifyConfig(configCwd, options.isProjectTrusted, run.rigor, extraCommands);
  const tempWt = createInternalWorkspace(run, "verify", run.candidateCommit);
  const verifyDir = tempWt.worktreePath;
  try {
    const res = options.verifyStep
      ? await options.verifyStep({ cwd: verifyDir, configCwd, changedFiles: projectChangedFiles, extraCommands, signal: options.signal })
      : await runFastVerifyChecks({
          cwd: verifyDir, ...(tempWt.stageRoot ? { projectCwd: tempWt.stageRoot } : {}), configCwd,
          isProjectTrusted: options.isProjectTrusted, changedFiles: projectChangedFiles, extraCommands, maxExtraRules,
          rules: verifySnap.rules, configError: verifySnap.error, signal: options.signal,
        });
    const dirtyAfterVerify = res.ok && !isWorkspaceClean(run, verifyDir, run.candidateCommit);
    if (!res.ok || dirtyAfterVerify) {
      return {
        ok: false,
        reason: dirtyAfterVerify
          ? "集成复验期间修改了工作树文件，验证内容与交付快照不一致，已阻止写回。"
          : `候选合并后的集成复验失败：${res.failed ? formatFastVerifyFailure(res.failed) : "验证未通过"}`,
      };
    }
    const reviewOut = await maybeReviewIntegratedCandidate(run, passedWrites, verifyDir, changedFiles, res.ran, options);
    return reviewOut.ok ? { ...reviewOut, configHash: verifySnap.hash } : reviewOut;
  } finally {
    removeWorkspaceHandle(run, tempWt.stageRoot ?? tempWt.worktreePath, tempWt.branchName);
  }
}

export function cleanupCancelledRunArtifacts(run: RunState, branches?: readonly string[]): void {
  cleanupRunWorkspaces(run, branches ?? collectRunBranches(run));
}

export function detachCancelledStepWorktrees(targets: readonly StepState[]): { worktreePath: string; branchName?: string }[] {
  const handles: { worktreePath: string; branchName?: string }[] = [];
  for (const s of targets) {
    if (s.status !== "cancelled") continue;
    if (s.worktreePath) handles.push({ worktreePath: s.worktreePath, branchName: s.branchName });
    s.worktreePath = undefined; s.branchName = undefined; s.commitSha = undefined;
  }
  return handles;
}

export function cleanupStepWorktreeHandles(run: RunState, handles: readonly { worktreePath: string; branchName?: string }[]): void {
  for (const h of handles) removeWorkspaceHandle(run, h.worktreePath, h.branchName);
}

export function applyIntegratedVerifyOutcome(
  run: RunState, expectedCandidate: string, check: IntegratedVerifyResult, isProjectTrusted = false,
): void {
  if (check.ok) {
    const currentHash = computeRunVerifyConfigHash(run, isProjectTrusted);
    if (!check.configHash || check.configHash !== currentHash) {
      run.verifiedCandidateCommit = undefined; run.verifiedConfigHash = undefined; run.integratedReview = undefined;
      run.status = "paused";
      run.error = "集成校验或复核期间项目校验规则已变更，已阻止按旧结果放行，请执行 resume 按最新规则复验。";
    } else {
      run.verifiedCandidateCommit = expectedCandidate; run.verifiedConfigHash = check.configHash;
      run.integratedReview = check.reviewResult; run.status = "ready_to_apply"; run.error = undefined;
    }
  }
  else if (check.budgetPaused) { run.budgetPaused = true; run.status = "waiting_decision"; run.error = undefined; }
  else {
    if (run.candidateBranch?.includes("_internal/")) removeWorkspaceHandle(run, run.candidateWorktree, run.candidateBranch);
    clearRunCandidate(run); run.integratedReview = check.reviewResult; run.status = "failed"; run.error = check.reason ?? "集成复验失败。";
  }
  run.summary = formatDeliveryReport(run);
}

export function buildRunApplyPreview(run: RunState, isProjectTrusted: boolean): ApplyPreviewResult {
  const canPreview = run.status !== "applied" && run.status !== "applying" && run.status !== "cancelled" && run.status !== "apply_failed"
    && (run.isGitRepo || Boolean(run.workspaceCacheDir)) && Boolean(run.baseCommit) && Boolean(run.candidateCommit);
  const preview = canPreview ? buildWorkspacePreview(run, run.baseCommit!, run.candidateCommit!) : null;
  if (canPreview && run.scopeDir && !resolveSafeScopeDir(run.cwd, run.scopeDir)) {
    throw new Error(`隔离范围目录 "${run.scopeDir}" 已变为符号链接、缺失或越界项目目录，无法安全预览或写回。`);
  }
  const targetDir = resolveRunTargetDir(run);
  const projectRelFiles = preview ? toProjectRelPaths(run, preview.changedFiles) : [];
  const governance = inspectChangedGovernance({
    cwd: run.cwd,
    configCwd: run.launchCwd ?? run.cwd,
    inspectRoot: run.candidateWorktree && existsSync(run.candidateWorktree) ? run.candidateWorktree : run.cwd,
    ...(run.scopeDir ? { scopeDir: run.scopeDir } : {}),
    changedFiles: projectRelFiles,
    isProjectTrusted,
  });
  const unrestorableFiles = preview?.changedFiles.length
    ? toProjectRelPaths(run, listUnrestorableUndoFiles(targetDir, preview.changedFiles, run.isGitRepo ? run.baseCommit : undefined, { cowUndoCapBytes: cowUndoCapForRun(run) }))
    : [];
  const displayPreview = preview && run.scopeDir ? { ...preview, changedFiles: projectRelFiles } : preview;
  return { run, preview: displayPreview, governance, unrestorableFiles };
}

export function executeRunApply(
  run: RunState, isProjectTrusted = false, onBeforePatch?: () => void,
): { ok: boolean; appliedFiles: string[]; unrestorableFiles?: string[]; error?: string } {
  if (run.status === "completed") return { ok: true, appliedFiles: [] };
  if (run.status === "verifying") return { ok: false, appliedFiles: [], error: "候选改动仍在集成校验中，校验完成前不可写回。" };
  if (run.status === "apply_failed") {
    return { ok: false, appliedFiles: [], error: "上次写回过程中断，主目录可能已部分变更，请先核对文件状态，禁止重复写回。" };
  }
  if (run.status !== "ready_to_apply") return { ok: false, appliedFiles: [], error: `当前计划状态为 ${run.status}，尚未达到可应用状态。` };
  if (!run.isGitRepo && !run.workspaceCacheDir) return { ok: false, appliedFiles: [], error: "当前计划未启用隔离工作区，不支持后台候选写回。" };
  if (!run.baseCommit || !run.candidateCommit) {
    if (collectTerminalWriteSteps(run.steps).length > 0) {
      return { ok: false, appliedFiles: [], error: "候选快照尚未完成集成重建，请先执行 resume 恢复并复验后再写回。" };
    }
    cleanupRunWorkspaces(run, collectRunBranches(run));
    clearRunCandidate(run);
    run.status = "applied";
    run.appliedFiles = [];
    invalidateKnowledgeAuditCache(run.cwd);
    return { ok: true, appliedFiles: [] };
  }
  if (!isCandidateVerified(run, computeRunVerifyConfigHash(run, isProjectTrusted))) {
    return { ok: false, appliedFiles: [], error: "候选快照尚未完成现行版本的集成复验（或项目校验规则已变更），请先执行 resume 复验后再确认写回。" };
  }
  if (run.scopeDir && !resolveSafeScopeDir(run.cwd, run.scopeDir)) {
    return { ok: false, appliedFiles: [], error: `隔离范围目录 "${run.scopeDir}" 已变为符号链接、缺失或越界项目目录，已阻止写回工作区。` };
  }
  const targetDir = resolveRunTargetDir(run);
  const prepared = prepareWorkspaceApply(run, run.baseCommit, run.candidateCommit);
  if (!prepared.ok) return { ok: false, appliedFiles: [], error: prepared.error };
  const escapingPaths = prepared.appliedFiles.filter((f) => parentEscapesWorkspace(targetDir, f));
  if (escapingPaths.length > 0) {
    return { ok: false, appliedFiles: [], error: `候选改动包含越界或受保护内部路径（${escapingPaths.join(", ")}），已阻止写回工作区。` };
  }
  const cowCap = cowUndoCapForRun(run);
  const gitBase = run.isGitRepo ? run.baseCommit : undefined;
  const unrestorableFiles = listUnrestorableUndoFiles(targetDir, prepared.appliedFiles, gitBase, { cowUndoCapBytes: cowCap });
  const prevUndoRaw = readUndoRecordRaw(run.cwd);
  const preBackups = capturePreApplyBackups(targetDir, prepared.appliedFiles, { baseCommit: gitBase, runId: run.runId, cowUndoCapBytes: cowCap });
  const meta = { runId: run.runId, baseCommit: run.baseCommit, candidateCommit: run.candidateCommit, targetRoot: targetDir };
  saveApplyUndoRecord(run.cwd, meta, preBackups, false);
  run.status = "applying"; run.ownerPid = process.pid; onBeforePatch?.();
  const applied = applyPreparedWorkspace(run, prepared);
  if (!applied.ok) {
    if (!applied.touchedAny) {
      rollbackPreApplyUndoRecord(run.cwd, prevUndoRaw, preBackups, targetDir);
      run.status = "ready_to_apply"; onBeforePatch?.();
      return { ok: false, appliedFiles: [], error: applied.error };
    }
    try { saveApplyUndoRecord(run.cwd, meta, preBackups, true); } catch (err) { void err; }
    clearRunCandidate(run); run.status = "apply_failed"; run.appliedFiles = toProjectRelPaths(run, prepared.appliedFiles);
    run.error = `写回工作区中途失败（${applied.error ?? "未知错误"}），主目录可能已部分变更；已保留 .omp-rails/last-apply-undo.json 备份并禁止重复写回，请核对磁盘或撤回。`;
    run.summary = formatDeliveryReport(run); invalidateKnowledgeAuditCache(run.cwd);
    return { ok: false, appliedFiles: [], error: run.error };
  }
  const projectApplied = toProjectRelPaths(run, prepared.appliedFiles);
  const projectUnrestorable = toProjectRelPaths(run, unrestorableFiles);
  try {
    saveApplyUndoRecord(run.cwd, meta, preBackups, true);
    cleanupRunWorkspaces(run, collectRunBranches(run));
    clearRunCandidate(run); run.status = "applied"; run.appliedFiles = projectApplied;
    invalidateKnowledgeAuditCache(run.cwd);
    return { ok: true, appliedFiles: projectApplied, ...(projectUnrestorable.length > 0 ? { unrestorableFiles: projectUnrestorable } : {}) };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    clearRunCandidate(run); run.status = "apply_failed"; run.appliedFiles = projectApplied;
    run.error = `改动已写入工作区（涉及 ${projectApplied.join(", ")}），但写后指纹或清理发生异常（${detail}）。主目录已实际变更，请核对文件与 .omp-rails/last-apply-undo.json，切勿重复写回。`;
    run.summary = formatDeliveryReport(run); invalidateKnowledgeAuditCache(run.cwd);
    return { ok: false, appliedFiles: projectApplied, error: run.error };
  }
}

export function executeRunUndo(run: RunState | null, cwd?: string): RestoreUndoResult {
  if (isRunActive(run)) {
    return { ok: false, restoredFiles: [], skippedFiles: [], driftedFiles: [], error: "当前仍有进行中或暂停的任务计划，请先取消或放弃后再撤回。" };
  }
  const targetRoot = run?.cwd ?? inspectGitRepo(cwd ?? process.cwd()).root;
  const res = restoreLastApplyUndo(targetRoot);
  if (res.ok) {
    invalidateKnowledgeAuditCache(targetRoot);
    if (run && run.status === "applied") run.summary = `已撤回本次写回（恢复 ${res.restoredFiles.length} 个文件）。`;
    else if (run && run.status === "apply_failed") {
      run.status = "cancelled";
      run.error = undefined;
      run.summary = `已撤回中断写回的变更（恢复 ${res.restoredFiles.length} 个文件），可重新开始任务。`;
    }
  }
  return res;
}

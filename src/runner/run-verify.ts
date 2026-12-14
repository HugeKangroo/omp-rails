import { collectTerminalWriteSteps } from "../core/dag-graph.ts";
import { classifyDeliverableArtifacts, collectUpstreamDeliverables } from "../core/deliverable.ts";
import type { RailsSettings, RunState, StepReviewResult, StepState } from "../core/types.ts";
import { EMPTY_REVIEW_DIFF, invokeBlindReviewWithBilling, shouldTriggerBlindReview, type ReviewStepCallback } from "./blind-review.ts";
import { computeVerifyConfigHash, formatFastVerifyFailure, runFastVerifyChecks, snapshotVerifyConfig, type FastVerifyOutcome } from "./fast-verify.ts";
import { clearRunCandidate, collectRunBranches, formatDeliveryReport, offloadMarkdownReport } from "./run-store.ts";
import {
  buildWorkspacePreview, cleanupRunWorkspaces, createInternalWorkspace, isWorkspaceClean,
  listWorkspaceChangedFiles, removeWorkspaceHandle, toProjectRelPaths,
} from "./workspace-driver.ts";

export interface IntegratedVerifyResult {
  ok: boolean; reason?: string; budgetPaused?: boolean; reviewResult?: StepReviewResult;
  configHash?: string; reviewAttemptsUsed?: number; verifyRuns?: FastVerifyOutcome["ran"];
}
export interface IntegratedVerifyOptions {
  pi?: any; hostCtx?: any; settings?: RailsSettings; isProjectTrusted: boolean; signal?: AbortSignal;
  verifyStep?: (input: { cwd: string; configCwd: string; changedFiles: readonly string[]; extraCommands?: readonly string[]; signal?: AbortSignal }) => Promise<FastVerifyOutcome>;
  reviewStep?: ReviewStepCallback;
}
export const runScopeOptions = (run: RunState): { repoRoot: string; scopeDir: string } | undefined =>
  run.scopeDir ? { repoRoot: run.cwd, scopeDir: run.scopeDir } : undefined;
export function computeRunVerifyConfigHash(run: RunState, isProjectTrusted: boolean): string {
  const passedWrites = run.steps.filter((s) => s.mode === "write" && s.status === "passed" && !s.supersededByFirstPass);
  return computeVerifyConfigHash(
    run.launchCwd ?? run.cwd, isProjectTrusted, run.rigor,
    [...(run.verify ?? []), ...passedWrites.flatMap((s) => s.verify ?? [])],
    runScopeOptions(run),
  );
}
export function isAlreadyFullyVerifiedSingleStep(run: RunState, candidateCommit: string, fullChanged: readonly string[], currentHash: string): boolean {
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
export function hasPendingPlanLevelChecks(run: RunState, passedWrites: readonly StepState[], isProjectTrusted: boolean): boolean {
  if (passedWrites.length === 0) return false;
  const hasPlanVerify = Boolean(run.verify?.length), hasPlanAcc = Boolean(run.acceptance?.length);
  if (!hasPlanVerify && !hasPlanAcc && run.rigor !== "strict") return false;
  if (passedWrites.length === 1) {
    const only = passedWrites[0]!;
    const hash = computeRunVerifyConfigHash(run, isProjectTrusted);
    const verifyOk = !hasPlanVerify || (only.verifiedConfigHash === hash && run.verify!.every((v) => only.verify?.includes(v)));
    const accOk = !hasPlanAcc || (only.reviewResult?.passed === true && run.acceptance!.every((a) => only.acceptance?.includes(a)));
    if (verifyOk && accOk && (run.rigor !== "strict" || only.reviewResult?.passed === true)) return false;
  }
  return true;
}
function shouldTriggerIntegratedReview(
  run: RunState, passedWrites: readonly StepState[], verifyDir: string, changedFiles: readonly string[],
  effectiveSettings: RailsSettings, synthStep: StepState, allOptedOut: boolean,
): boolean {
  if (run.rigor === "strict") return true;
  if (!allOptedOut && run.acceptance?.length) return true;
  if (changedFiles.length === 0) return false;
  if (!allOptedOut && run.rigor === "balanced") return true;
  const reviewedFiles = new Set(passedWrites.filter((s) => s.reviewResult?.passed).flatMap((s) => s.changedFiles));
  const unreviewedFiles = changedFiles.filter((f) => {
    if (!reviewedFiles.has(f)) return true;
    const touchers = passedWrites.filter((s) => s.changedFiles.includes(f));
    return touchers.length > 1 || touchers.some((s) => !s.reviewResult?.passed);
  });
  const projectUnreviewed = toProjectRelPaths(run, unreviewedFiles);
  return projectUnreviewed.length > 0 && shouldTriggerBlindReview({
    settings: effectiveSettings, step: synthStep, changedFiles: projectUnreviewed,
    workDir: verifyDir, repoRoot: run.cwd, scopeDir: run.scopeDir,
  });
}
async function maybeReviewIntegratedCandidate(
  run: RunState, passedWrites: readonly StepState[], verifyDir: string, changedFiles: readonly string[],
  verifyRuns: FastVerifyOutcome["ran"], configHash: string, maxReviewAttempts: number, options: IntegratedVerifyOptions,
): Promise<IntegratedVerifyResult> {
  const effectiveSettings = options.settings ? { ...options.settings, rigor: run.rigor } : undefined;
  if ((!options.reviewStep && !options.pi) || !effectiveSettings) return { ok: true };
  const allOptedOut = passedWrites.length > 0 && passedWrites.every((s) => s.review === false);
  const acceptance = [...new Set([...(run.acceptance ?? []), ...passedWrites.flatMap((s) => s.acceptance ?? [])])];
  const termWrites = collectTerminalWriteSteps(run.steps);
  const depIds = (termWrites.length > 0 ? termWrites : passedWrites).map((s) => s.id);
  const decisionHistory = run.steps.filter((s) => s.status === "passed" && !s.supersededByFirstPass).flatMap((s) => s.decisionHistory ?? []);
  const synthStep: StepState = {
    id: "_integrate", title: "集成复核", goal: run.goal, mode: "write", dependsOn: depIds, join: "all",
    ...(allOptedOut ? { review: false } : {}),
    ...(acceptance.length > 0 ? { acceptance } : {}),
    ...(decisionHistory.length > 0 ? { decisionHistory } : {}),
    status: "running", attempt: 1, changedFiles: [...changedFiles], verifyRuns, spentUsd: 0,
  };
  if (!shouldTriggerIntegratedReview(run, passedWrites, verifyDir, changedFiles, effectiveSettings, synthStep, allOptedOut)) return { ok: true };
  if (run.budgetStopped) return { ok: false, reason: "已停止继续消耗预算，未发起付费集成盲审；候选改动缺少最终独立复核，暂不可直接写回（可放弃本次改动，或提高预算上限后恢复复核）。" };
  if (run.maxCostUsd > 0 && run.spentUsd >= run.maxCostUsd) return { ok: false, budgetPaused: true, configHash, verifyRuns, reviewAttemptsUsed: 0 };
  const workerOutput = passedWrites
    .filter((s) => s.summary?.trim())
    .map((s) => `[${s.id}] ${s.title}:\n${s.summary!.trim()}${s.reportToc?.length ? `\nOutline (TOC): ${s.reportToc.join(" | ")}` : ""}`).join("\n\n");
  const offloaded = offloadMarkdownReport(run.cwd, run.runId, "_integrate", workerOutput, 8_000);
  if (offloaded.offloadError) return { ok: false, reason: `集成复核完整报告落盘失败：${offloaded.offloadError}` };
  const artifacts = classifyDeliverableArtifacts(verifyDir, changedFiles, workerOutput);
  const diff = changedFiles.length > 0 ? buildWorkspacePreview(run, run.baseCommit!, run.candidateCommit!) : EMPTY_REVIEW_DIFF;
  const upstreamDeliverables = collectUpstreamDeliverables(run, synthStep);
  const rev = await invokeBlindReviewWithBilling({
    step: synthStep, workDir: verifyDir, repoRoot: run.cwd, diffStat: diff.diffStat, diffPatch: diff.diffPatch,
    truncated: diff.truncated, ...(workerOutput ? { workerOutput } : {}), ...offloaded, upstreamDeliverables,
    ...(run.context ? { runContext: run.context } : {}), ...(artifacts ? { artifacts } : {}),
    ...(run.userBrief ? { userBrief: run.userBrief } : {}), ...(run.userBriefPath ? { userBriefPath: run.userBriefPath } : {}),
    signal: options.signal, reviewStep: options.reviewStep, pi: options.pi, hostCtx: options.hostCtx,
    settings: effectiveSettings, launchCwd: run.launchCwd, isProjectTrusted: options.isProjectTrusted,
    verifyRuns, maxReviewAttempts, isBudgetExhausted: () => run.maxCostUsd > 0 && run.spentUsd >= run.maxCostUsd,
    billUsage: (u) => { run.spentUsd += u.costUsd; },
  });
  if (rev.budgetPaused) return { ok: false, budgetPaused: true, configHash, verifyRuns, reviewAttemptsUsed: rev.attemptsUsed ?? 1 };
  return rev.result.passed
    ? { ok: true, reviewResult: rev.result }
    : { ok: false, reviewResult: rev.result, reason: `候选合并后的独立盲审发现问题：\n- ${rev.result.issues.join("\n- ")}` };
}

export async function verifyIntegratedCandidate(run: RunState, options: IntegratedVerifyOptions): Promise<IntegratedVerifyResult> {
  if (run.status !== "verifying" || (!run.isGitRepo && !run.workspaceCacheDir) || !run.baseCommit || !run.candidateCommit) {
    return { ok: false, reason: "候选快照缺少集成校验所需的基线或快照信息。" };
  }
  const passedWrites = run.steps.filter((s) => s.mode === "write" && s.status === "passed" && !s.supersededByFirstPass);
  const changedFiles = listWorkspaceChangedFiles(run, run.baseCommit, run.candidateCommit), projectChangedFiles = toProjectRelPaths(run, changedFiles);
  const extraCommands = [...new Set([...(run.verify ?? []), ...passedWrites.flatMap((s) => s.verify ?? [])])];
  const maxExtraRules = Math.max(25, passedWrites.length * 5), configCwd = run.launchCwd ?? run.cwd;
  const verifySnap = snapshotVerifyConfig(configCwd, options.isProjectTrusted, run.rigor, extraCommands, runScopeOptions(run));
  const pending = run.pendingIntegratedReview;
  const reuseVerify = Boolean(pending?.verified && pending.commitSha === run.candidateCommit && pending.verifiedConfigHash === verifySnap.hash);
  const maxReviewAttempts = reuseVerify ? Math.max(1, 2 - (pending?.retriesUsed ?? 0)) : 2;
  const tempWt = createInternalWorkspace(run, "verify", run.candidateCommit, undefined, verifySnap.scopedInputs?.files);
  const verifyDir = tempWt.worktreePath;
  try {
    let verifyRuns: FastVerifyOutcome["ran"] = reuseVerify ? (pending?.verifyRuns ?? []) : [];
    if (!reuseVerify) {
      const res = options.verifyStep
        ? await options.verifyStep({ cwd: verifyDir, configCwd, changedFiles: projectChangedFiles, extraCommands, signal: options.signal })
        : await runFastVerifyChecks({
            cwd: verifyDir, ...(tempWt.stageRoot ? { projectCwd: tempWt.stageRoot } : {}), configCwd,
            isProjectTrusted: options.isProjectTrusted, changedFiles: projectChangedFiles, extraCommands, maxExtraRules,
            rules: verifySnap.rules, configError: verifySnap.error,
            scopedIncompleteReason: verifySnap.scopedInputs?.incompleteReason, signal: options.signal,
          });
      verifyRuns = res.ran;
      const dirtyAfterVerify = res.ok && !isWorkspaceClean(run, verifyDir, run.candidateCommit);
      if (!res.ok || dirtyAfterVerify) {
        const reason = dirtyAfterVerify ? "集成复验期间修改了工作树文件，验证内容与交付快照不一致，已阻止写回。"
          : `候选合并后的集成复验失败：${res.failed ? formatFastVerifyFailure(res.failed) : "验证未通过"}`;
        return { ok: false, reason, verifyRuns };
      }
    }
    const reviewOut = await maybeReviewIntegratedCandidate(run, passedWrites, verifyDir, changedFiles, verifyRuns, verifySnap.hash, maxReviewAttempts, options);
    return reviewOut.ok ? { ...reviewOut, configHash: verifySnap.hash, verifyRuns } : { ...reviewOut, verifyRuns };
  } finally { removeWorkspaceHandle(run, tempWt.stageRoot ?? tempWt.worktreePath, tempWt.branchName); }
}
export function applyIntegratedVerifyOutcome(
  run: RunState, expectedCandidate: string, check: IntegratedVerifyResult, isProjectTrusted = false,
): void {
  const savedVerify = check.verifyRuns?.length ? check.verifyRuns : undefined;
  if (check.ok) {
    const currentHash = computeRunVerifyConfigHash(run, isProjectTrusted);
    if (!check.configHash || check.configHash !== currentHash) {
      run.verifiedCandidateCommit = undefined; run.verifiedConfigHash = undefined; run.integratedReview = undefined;
      run.integratedVerifyRuns = undefined; run.pendingIntegratedReview = undefined; run.status = "paused";
      run.error = "集成校验或复核期间项目校验规则或校验输入已变更，已阻止按旧结果放行，请执行 resume 按最新规则复验。";
    } else {
      run.pendingIntegratedReview = undefined;
      const finalChanged = run.baseCommit ? listWorkspaceChangedFiles(run, run.baseCommit, expectedCandidate) : [];
      if (finalChanged.length === 0) {
        cleanupRunWorkspaces(run, collectRunBranches(run));
        clearRunCandidate(run);
        run.integratedReview = check.reviewResult; run.integratedVerifyRuns = savedVerify; run.status = "completed"; run.error = undefined;
      } else {
        run.verifiedCandidateCommit = expectedCandidate; run.verifiedConfigHash = check.configHash;
        run.integratedReview = check.reviewResult; run.integratedVerifyRuns = savedVerify; run.status = "ready_to_apply"; run.error = undefined;
      }
    }
  } else if (check.budgetPaused) {
    const termKey = collectTerminalWriteSteps(run.steps).map((t) => t.commitSha ?? "").join(",");
    const prev = run.pendingIntegratedReview?.commitSha === expectedCandidate ? run.pendingIntegratedReview : undefined;
    run.pendingIntegratedReview = {
      output: "", commitSha: expectedCandidate, ...(termKey ? { baseCommit: termKey } : {}),
      ...(check.configHash ? { verifiedConfigHash: check.configHash } : {}),
      ...(check.verifyRuns?.length ? { verifyRuns: check.verifyRuns } : {}),
      retriesUsed: (prev?.retriesUsed ?? 0) + (check.reviewAttemptsUsed ?? 0),
      verified: true,
    };
    run.integratedVerifyRuns = undefined; run.budgetPaused = true; run.status = "waiting_decision"; run.error = undefined;
  } else {
    if (run.candidateBranch?.includes("_internal/")) removeWorkspaceHandle(run, run.candidateWorktree, run.candidateBranch);
    clearRunCandidate(run); run.integratedReview = check.reviewResult; run.integratedVerifyRuns = savedVerify; run.status = "failed"; run.error = check.reason ?? "集成复验失败。";
  }
  run.summary = formatDeliveryReport(run);
}

import { collectTerminalWriteSteps, stepCommands } from "../core/dag-graph.ts";
import { classifyDeliverableArtifacts } from "../core/deliverable.ts";
import { upstreamEvidence } from "./step-evidence.ts";
import type { RailsSettings, RunState, StepReviewResult, StepState } from "../core/types.ts";
import { EMPTY_REVIEW_DIFF, invokeBlindReviewWithBilling, MAX_INLINE_WORKER_OUTPUT_CHARS, shouldTriggerBlindReview } from "./blind-review.ts";
import { computeVerifyConfigHash, formatFastVerifyFailure, snapshotVerifyConfig, type FastVerifyOutcome } from "./fast-verify.ts";
import { clearRunCandidate, collectRunBranches, formatDeliveryReport, isBudgetExceeded, offloadMarkdownReport } from "./run-store.ts";
import { executeVerification, remainingReviewAttempts, runScopeOptions, type SchedulerRuntime } from "./step-verify.ts";
import {
  buildWorkspacePreview, cleanupRunWorkspaces, createInternalWorkspace, isWorkspaceClean,
  listWorkspaceChangedFiles, removeWorkspaceHandle, toProjectRelPaths,
} from "./workspace-driver.ts";

export interface IntegratedVerifyResult {
  ok: boolean; reason?: string; budgetPaused?: boolean; reviewResult?: StepReviewResult;
  configHash?: string; reviewAttemptsUsed?: number; verifyRuns?: FastVerifyOutcome["ran"];
}
export interface IntegratedVerifyOptions extends Pick<SchedulerRuntime, "pi" | "hostCtx" | "isProjectTrusted" | "verifyStep" | "reviewStep"> {
  settings?: RailsSettings; signal?: AbortSignal;
}
export const passedWriteSteps = (run: RunState) => run.steps.filter((s) => s.mode === "write" && s.status === "passed" && !s.supersededByFirstPass);
export function integratedVerifyPlan(run: RunState, writes: readonly StepState[] = passedWriteSteps(run)) {
  const plan = run.verify ?? [];
  const commands = writes.flatMap(s => (writes.length === 1 ? stepCommands(s) : s.verify) ?? []);
  const extraCommands = [...plan, ...commands.filter(cmd => !plan.includes(cmd))];
  return { extraCommands, maxExtraRules: Math.max(25, writes.length * 5) };
}
export function computeRunVerifyConfigHash(run: RunState, isProjectTrusted: boolean): string {
  return computeVerifyConfigHash(run.launchCwd ?? run.cwd, isProjectTrusted, run.rigor, integratedVerifyPlan(run).extraCommands, runScopeOptions(run));
}
function coversPlan(run: RunState, step: StepState, hash: string): boolean {
  if (run.rigor !== "fast" && !step.reviewResult?.passed) return false;
  if (run.verify?.length && (step.verifiedConfigHash !== hash || !run.verify.every((v, i) => step.verify?.[i] === v))) return false;
  return !run.acceptance?.length || Boolean(step.reviewResult?.passed && run.acceptance.every((a) => step.acceptance?.includes(a)));
}
export function isAlreadyFullyVerifiedSingleStep(run: RunState, candidateCommit: string, fullChanged: readonly string[], currentHash: string): boolean {
  if (!run.baseCommit) return false;
  const passedWrites = passedWriteSteps(run);
  if (passedWrites.length !== 1) return false;
  const only = passedWrites[0]!;
  if (only.commitSha !== candidateCommit || only.verifiedCommitSha !== candidateCommit || only.baseCommit !== run.baseCommit) return false;
  if (!only.verifiedConfigHash || only.verifiedConfigHash !== currentHash) return false;
  if (!coversPlan(run, only, currentHash)) return false;
  return only.changedFiles.length === fullChanged.length && only.changedFiles.every((f, i) => f === fullChanged[i]);
}
export function hasPendingPlanLevelChecks(run: RunState, passedWrites: readonly StepState[], isProjectTrusted: boolean): boolean {
  if (passedWrites.length === 0) return false;
  if (!run.verify?.length && !run.acceptance?.length && run.rigor === "fast") return false;
  return passedWrites.length !== 1 || !coversPlan(run, passedWrites[0]!, computeRunVerifyConfigHash(run, isProjectTrusted));
}
function shouldTriggerIntegratedReview(
  run: RunState, passedWrites: readonly StepState[], verifyDir: string, changedFiles: readonly string[],
  effectiveSettings: RailsSettings, synthStep: StepState, isProjectTrusted: boolean,
): boolean {
  if (run.rigor !== "fast") return true;
  if (synthStep.review !== false && run.acceptance?.length) return true;
  if (changedFiles.length === 0) return false;
  const unreviewedFiles = changedFiles.filter((f) => {
    const touchers = passedWrites.filter((s) => s.changedFiles.includes(f));
    return touchers.length !== 1 || !touchers[0]?.reviewResult?.passed;
  });
  const projectUnreviewed = toProjectRelPaths(run, unreviewedFiles);
  return projectUnreviewed.length > 0 && shouldTriggerBlindReview({
    settings: effectiveSettings, step: synthStep, changedFiles: projectUnreviewed,
    workDir: verifyDir, repoRoot: run.cwd, scopeDir: run.scopeDir, configCwd: run.launchCwd, isProjectTrusted,
  });
}
async function maybeReviewIntegratedCandidate(
  run: RunState, passedWrites: readonly StepState[], verifyDir: string, changedFiles: readonly string[],
  verifyRuns: FastVerifyOutcome["ran"], configHash: string, maxReviewAttempts: number, options: IntegratedVerifyOptions,
): Promise<IntegratedVerifyResult> {
  const effectiveSettings = options.settings ? { ...options.settings, rigor: run.rigor } : undefined;
  if ((!options.reviewStep && !options.pi) || !effectiveSettings) return { ok: true };
  const allOptedOut = run.rigor === "fast" && passedWrites.length > 0 && passedWrites.every((s) => s.review === false);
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
  if (!shouldTriggerIntegratedReview(run, passedWrites, verifyDir, changedFiles, effectiveSettings, synthStep, options.isProjectTrusted)) return { ok: true };
  if (run.budgetStopped) return { ok: false, reason: "已停止继续消耗预算，未发起付费集成盲审；候选改动缺少最终独立复核，暂不可直接写回（可放弃本次改动，或提高预算上限后恢复复核）。" };
  if (isBudgetExceeded(run)) return { ok: false, budgetPaused: true, configHash, verifyRuns, reviewAttemptsUsed: 0 };
  const workerOutput = passedWrites
    .filter((s) => s.summary?.trim())
    .map((s) => `[${s.id}] ${s.title}:\n${s.summary!.trim()}${s.reportToc?.length ? `\nOutline (TOC): ${s.reportToc.join(" | ")}` : ""}`).join("\n\n");
  const offloaded = offloadMarkdownReport(run.cwd, run.runId, "_integrate", workerOutput, MAX_INLINE_WORKER_OUTPUT_CHARS);
  if (offloaded.offloadError) return { ok: false, reason: `集成复核完整报告落盘失败：${offloaded.offloadError}` };
  const artifacts = classifyDeliverableArtifacts(verifyDir, changedFiles, workerOutput);
  const diff = changedFiles.length > 0 ? buildWorkspacePreview(run, run.baseCommit!, run.candidateCommit!) : EMPTY_REVIEW_DIFF;
  const upstreamDeliverables = upstreamEvidence(run, synthStep, verifyDir);
  const rev = await invokeBlindReviewWithBilling({
    step: synthStep, workDir: verifyDir, repoRoot: run.cwd, diffStat: diff.diffStat, diffPatch: diff.diffPatch,
    truncated: diff.truncated, workerOutput: workerOutput || undefined, ...offloaded, upstreamDeliverables, artifacts,
    runContext: run.context, userBrief: run.userBrief, userBriefPath: run.userBriefPath, signal: options.signal,
  }, {
    reviewStep: options.reviewStep, pi: options.pi, hostCtx: options.hostCtx,
    settings: effectiveSettings, launchCwd: run.launchCwd, isProjectTrusted: options.isProjectTrusted,
    verifyRuns, maxReviewAttempts, isBudgetExhausted: () => isBudgetExceeded(run),
    onUsage: (u) => { run.spentUsd += u.costUsd; },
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
  const passedWrites = passedWriteSteps(run);
  const changedFiles = listWorkspaceChangedFiles(run, run.baseCommit, run.candidateCommit), projectChangedFiles = toProjectRelPaths(run, changedFiles);
  const { extraCommands, maxExtraRules } = integratedVerifyPlan(run, passedWrites);
  const configCwd = run.launchCwd ?? run.cwd;
  const verifySnap = snapshotVerifyConfig(configCwd, options.isProjectTrusted, run.rigor, extraCommands, runScopeOptions(run));
  const pending = run.pendingIntegratedReview;
  const reuseVerify = Boolean(pending?.verified && pending.commitSha === run.candidateCommit && pending.verifiedConfigHash === verifySnap.hash);
  const maxReviewAttempts = remainingReviewAttempts(reuseVerify ? pending?.retriesUsed : 0);
  const tempWt = createInternalWorkspace(run, "verify", run.candidateCommit, undefined, verifySnap.scopedInputs?.files);
  const verifyDir = tempWt.worktreePath;
  try {
    let verifyRuns: FastVerifyOutcome["ran"] = reuseVerify ? (pending?.verifyRuns ?? []) : [];
    if (!reuseVerify) {
      const res = await executeVerification(options, {
        cwd: verifyDir, configCwd, repoRoot: run.cwd, changedFiles: projectChangedFiles, extraCommands, signal: options.signal,
      }, verifySnap, tempWt.stageRoot, maxExtraRules);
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

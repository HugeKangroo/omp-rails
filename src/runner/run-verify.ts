import { existsSync } from "node:fs";
import path from "node:path";
import { formatGrantPathViolation, resolveEffectiveRunGrant } from "../core/capability-grant.ts";
import { resolveDeliverableWriteSteps, stepCommands, winnerLineageIds } from "../core/dag-graph.ts";
import { classifyDeliverableArtifacts, mergeStepArtifacts } from "../core/deliverable.ts";
import { isLocalUri, resolveLocalUriPath } from "../core/paths.ts";
import type { RailsSettings, RunState, StepReviewResult, StepState } from "../core/types.ts";
import { EMPTY_REVIEW_DIFF, invokeBlindReviewWithBilling, shouldTriggerBlindReview } from "./blind-review.ts";
import { computeVerifyConfigHash, formatFastVerifyFailure, snapshotVerifyConfig, type FastVerifyOutcome } from "./fast-verify.ts";
import { offloadMarkdownReport } from "./reports.ts";
import { appendExtendedSteps, clearRunCandidate, collectRunBranches, formatDeliveryReport } from "./run-store.ts";
import { executeVerification, findUnauthorizedGov, remainingReviewAttempts, type SchedulerRuntime } from "./step-verify.ts";
import * as workspace from "./workspace-driver.ts";
export interface IntegratedVerifyResult {
  ok: boolean; repairable?: boolean; reason?: string; reviewPaused?: boolean; reviewResult?: StepReviewResult;
  configHash?: string; verifyRuns?: FastVerifyOutcome["ran"];
}
export interface IntegratedVerifyOptions extends Pick<SchedulerRuntime, "pi" | "hostCtx" | "isProjectTrusted" | "verifyStep" | "reviewStep"> {
  settings?: RailsSettings; signal?: AbortSignal;
}
export function passedWriteSteps(run: RunState): StepState[] {
  const all = run.steps.filter((s) => s.mode === "write" && s.status === "passed");
  if (run.deliveryPolicy !== "select") return all;
  if (!run.selectedWinnerStepId) return [];
  const lineage = winnerLineageIds(run.steps, run.selectedWinnerStepId);
  return all.filter((s) => lineage.has(s.id));
}
export function integratedVerifyPlan(run: RunState, writes: readonly StepState[] = passedWriteSteps(run)) {
  const plan = run.verify ?? [];
  const commands = writes.flatMap(s => (writes.length === 1 ? stepCommands(s) : s.verify) ?? []);
  const extraCommands = [...plan, ...commands.filter(cmd => !plan.includes(cmd))];
  return { extraCommands, maxExtraRules: Math.max(25, writes.length * 5) };
}
export function computeRunVerifyConfigHash(run: RunState, isProjectTrusted: boolean): string {
  return computeVerifyConfigHash(run.launchCwd ?? run.cwd, isProjectTrusted, run.rigor, integratedVerifyPlan(run).extraCommands);
}
function coversPlan(run: RunState, step: StepState, hash: string): boolean {
  if (run.rigor !== "fast" && !step.reviewResult?.passed) return false;
  if (run.verify?.length && (step.verifiedConfigHash !== hash || !run.verify.every((v, i) => step.verify?.[i] === v))) return false;
  return !run.acceptance?.length || Boolean(step.reviewResult?.passed && run.acceptance.every((a) => step.acceptance?.includes(a)));
}
export function isAlreadyFullyVerifiedSingleStep(run: RunState, candidateCommit: string, fullChanged: readonly string[], currentHash: string): boolean {
  if (!run.baseCommit) return false;
  const passedWrites = passedWriteSteps(run);
  const terminalWrites = resolveDeliverableWriteSteps(run);
  if (terminalWrites.length !== 1) return false;
  const only = terminalWrites[0]!;
  if (only.commitSha !== candidateCommit || only.verifiedCommitSha !== candidateCommit) return false;
  if (!only.verifiedConfigHash || only.verifiedConfigHash !== currentHash || !coversPlan(run, only, currentHash)) return false;
  if (only.changedFiles.length !== fullChanged.length || !only.changedFiles.every((f, i) => f === fullChanged[i])) return false;
  if (passedWrites.length === 1) return only.baseCommit === run.baseCommit;
  return passedWrites.every((w) => Boolean(w.reviewResult?.passed && w.verifiedCommitSha === w.commitSha && w.verifiedConfigHash));
}
export function hasPendingPlanLevelChecks(run: RunState, passedWrites: readonly StepState[], isProjectTrusted: boolean): boolean {
  if (passedWrites.length === 0) return false;
  if (!run.verify?.length && !run.acceptance?.length && run.rigor === "fast") return false;
  const terminalWrites = resolveDeliverableWriteSteps(run);
  const candidate = terminalWrites.length === 1
    ? terminalWrites[0]
    : (terminalWrites.length === 0 && passedWrites.length === 1 ? passedWrites[0] : undefined);
  if (!candidate) return true;
  const hash = computeRunVerifyConfigHash(run, isProjectTrusted);
  if (passedWrites.length > 1 && !passedWrites.every((w) => Boolean(w.reviewResult?.passed))) return true;
  return !coversPlan(run, candidate, hash);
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
  const projectUnreviewed = workspace.toProjectRelPaths(run, unreviewedFiles);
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
  const termWrites = resolveDeliverableWriteSteps(run);
  const depIds = (termWrites.length > 0 ? termWrites : passedWrites).map((s) => s.id);
  const decisionHistory = run.steps.filter((s) => s.status === "passed").flatMap((s) => s.decisionHistory ?? []);
  const synthStep: StepState = {
    id: "_integrate", title: "集成复核", goal: run.goal, mode: "write", dependsOn: depIds, join: "all",
    ...(allOptedOut ? { review: false } : {}),
    ...(acceptance.length > 0 ? { acceptance } : {}),
    ...(decisionHistory.length > 0 ? { decisionHistory } : {}),
    status: "running", attempt: 1, changedFiles: [...changedFiles], verifyRuns, spentUsd: 0,
  };
  if (!shouldTriggerIntegratedReview(run, passedWrites, verifyDir, changedFiles, effectiveSettings, synthStep, options.isProjectTrusted)) return { ok: true };
  const workerOutput = passedWrites
    .filter((s) => s.summary?.trim())
    .map((s) => `[${s.id}] ${s.title}:\n${s.summary!.trim()}`).join("\n\n");
  const offloaded = offloadMarkdownReport(run, "_integrate", workerOutput);
  if (offloaded.offloadError) return { ok: false, reason: `集成复核完整报告落盘失败：${offloaded.offloadError}` };
  const stagedVisual = passedWrites.flatMap((s) => (s.artifacts?.visual ?? []).filter((p) => {
    const abs = isLocalUri(p) ? resolveLocalUriPath(run.localArtifactsDir, p) : (path.isAbsolute(p) ? p : undefined);
    return Boolean(abs && existsSync(abs));
  }));
  const artifacts = mergeStepArtifacts(
    classifyDeliverableArtifacts(verifyDir, changedFiles, workerOutput, true),
    stagedVisual.length ? { visual: stagedVisual } : undefined,
  );
  const diff = changedFiles.length > 0 ? workspace.buildWorkspacePreview(run, run.baseCommit!, run.candidateCommit!, { candidateDir: verifyDir }) : EMPTY_REVIEW_DIFF;
  const hubIds = [...new Set(passedWrites.map((s) => s.agentHubId).filter((id): id is string => Boolean(id)))];
  const reportPaths = passedWrites.map((s) => s.reportPath).filter((p): p is string => Boolean(p));
  const rev = await invokeBlindReviewWithBilling(run, options, effectiveSettings, maxReviewAttempts, {
    step: synthStep, workDir: verifyDir, diffStat: diff.diffStat, diffPatch: diff.diffPatch, truncated: diff.truncated,
    ...(hubIds.length === 1 ? { parentAgentId: hubIds[0] } : {}),
    ...(reportPaths.length ? { reportPaths } : {}),
    workerOutput: workerOutput || undefined, ...offloaded, artifacts, signal: options.signal,
  });
  if (rev.offloadError) return { ok: false, reason: `集成复核完整差异落盘失败：${rev.offloadError}` };
  if (rev.infraError) {
    return {
      ok: false, reviewPaused: true, configHash, verifyRuns,
      reason: `候选合并后的独立复核暂未完成（${rev.result.issues.join("；")}），已合并快照与集成校验结果已封存保留；切换可用模型或恢复服务后继续即可直接补审。`,
    };
  }
  return rev.result.passed
    ? { ok: true, reviewResult: rev.result }
    : { ok: false, repairable: true, reviewResult: rev.result, reason: `候选合并后的独立盲审发现问题：\n- ${rev.result.issues.join("\n- ")}` };
}
function resolveReusableIntegratedVerify(
  run: RunState, candidateCommit: string, hash: string,
): { reused: boolean; runs: FastVerifyOutcome["ran"]; retriesUsed: number } {
  const pending = run.pendingIntegratedReview;
  if (pending?.verified && pending.commitSha === candidateCommit && pending.verifiedConfigHash === hash) {
    return { reused: true, runs: pending.verifyRuns ?? [], retriesUsed: pending.retriesUsed };
  }
  const termWrites = resolveDeliverableWriteSteps(run), only = termWrites.length === 1 ? termWrites[0] : undefined;
  if (only && only.commitSha === candidateCommit && only.verifiedCommitSha === candidateCommit && only.verifiedConfigHash === hash) {
    return { reused: true, runs: only.verifyRuns, retriesUsed: 0 };
  }
  return { reused: false, runs: [], retriesUsed: 0 };
}
export async function verifyIntegratedCandidate(run: RunState, options: IntegratedVerifyOptions): Promise<IntegratedVerifyResult> {
  if (run.status !== "verifying" || (!run.isGitRepo && !run.workspaceCacheDir) || !run.baseCommit || !run.candidateCommit) {
    return { ok: false, reason: "候选快照缺少集成校验所需的基线或快照信息。" };
  }
  const passedWrites = passedWriteSteps(run);
  const changedFiles = workspace.listWorkspaceChangedFiles(run, run.baseCommit, run.candidateCommit);
  const projectChangedFiles = workspace.toProjectRelPaths(run, changedFiles);
  const configCwd = run.launchCwd ?? run.cwd;
  const runGrant = resolveEffectiveRunGrant({ pi: options.pi, cwd: configCwd, isProjectTrusted: options.isProjectTrusted, runGrant: run.grant, immutablePaths: run.immutablePaths });
  const grantErr = formatGrantPathViolation(runGrant, projectChangedFiles, run.scopeDir);
  if (grantErr) return { ok: false, reason: `候选改动${grantErr}，已阻止校验与写回。` };
  const { extraCommands, maxExtraRules } = integratedVerifyPlan(run, passedWrites);
  const verifySnap = snapshotVerifyConfig(configCwd, options.isProjectTrusted, run.rigor, extraCommands);
  const cached = resolveReusableIntegratedVerify(run, run.candidateCommit, verifySnap.hash);
  const maxReviewAttempts = remainingReviewAttempts(cached.retriesUsed);
  const tempWt = workspace.createInternalWorkspace(run, "verify", run.candidateCommit);
  const verifyDir = tempWt.worktreePath;
  try {
    const unauth = findUnauthorizedGov(run, options.isProjectTrusted, passedWrites, projectChangedFiles, verifyDir);
    if (unauth.length) return { ok: false, repairable: true, reason: `候选改动包含本轮未要求修改的受保护治理/配置路径（${unauth.join(", ")}），请还原后仅保留授权范围改动。` };
    let verifyRuns = cached.runs;
    if (!cached.reused) {
      const res = await executeVerification(options, {
        cwd: verifyDir, configCwd, repoRoot: run.cwd, changedFiles: projectChangedFiles, extraCommands, signal: options.signal,
      }, verifySnap, tempWt.stageRoot, maxExtraRules);
      verifyRuns = res.ran;
      const dirtyAfterVerify = res.ok && !workspace.isWorkspaceClean(run, verifyDir, run.candidateCommit);
      if (!res.ok || dirtyAfterVerify) {
        const reason = dirtyAfterVerify ? "集成复验期间修改了工作树文件，验证内容与交付快照不一致，已阻止写回。"
          : `候选合并后的集成复验失败：${res.failed ? formatFastVerifyFailure(res.failed) : "验证未通过"}`;
        return { ok: false, ...(!dirtyAfterVerify ? { repairable: true } : {}), reason, verifyRuns };
      }
    }
    const reviewOut = await maybeReviewIntegratedCandidate(run, passedWrites, verifyDir, changedFiles, verifyRuns, verifySnap.hash, maxReviewAttempts, options);
    return reviewOut.ok ? { ...reviewOut, configHash: verifySnap.hash, verifyRuns } : { ...reviewOut, verifyRuns };
  } finally { workspace.removeWorkspaceHandle(run, tempWt.stageRoot ?? tempWt.worktreePath, tempWt.branchName); }
}
export function trySpawnIntegratedAutoRepair(
  run: RunState, input: { reason: string; dependsOn: readonly string[]; isProjectTrusted: boolean; ompSettings?: any;
  reviewResult?: StepReviewResult; verifyRuns?: FastVerifyOutcome["ran"]; },
): boolean {
  if (run.rigor === "fast" || (run.deliveryPolicy === "select" && !run.selectedWinnerStepId) || (run.integratedRepairRounds ?? 0) >= 1 || !input.dependsOn.length) {
    return false;
  }
  const round = (run.integratedRepairRounds ?? 0) + 1, baseId = `integrate-fix-${round}`;
  const fixId = run.steps.some((s) => s.id === baseId) ? `${baseId}-${Date.now().toString(36)}` : baseId;
  const stepVerify = integratedVerifyPlan(run, passedWriteSteps(run)).extraCommands.slice(0, 20);
  const prevWinner = run.deliveryPolicy === "select" ? run.selectedWinnerStepId : undefined;
  workspace.releaseInternalCandidateWorkspace(run);
  try {
    appendExtendedSteps(run, [{
      id: fixId, title: "修复整单复验问题", mode: "write", dependsOn: [...input.dependsOn],
      ...(stepVerify.length ? { verify: stepVerify } : {}),
      goal: `修复合并候选后的整单问题，保持前置步骤已完成的业务改动不退化：\n${input.reason}`,
    }], undefined, undefined, input.isProjectTrusted, input.ompSettings);
    if (prevWinner) run.selectedWinnerStepId = fixId;
    run.integratedRepairRounds = round; run.integratedReview = input.reviewResult;
    run.integratedVerifyRuns = input.verifyRuns; run.summary = formatDeliveryReport(run);
    return true;
  } catch (err) { void err; return false; }
}
export function applyIntegratedVerifyOutcome(run: RunState, expectedCandidate: string, check: IntegratedVerifyResult, isProjectTrusted = false, ompSettings?: any): void {
  const savedVerify = check.verifyRuns?.length ? check.verifyRuns : undefined;
  if (check.ok) {
    const currentHash = computeRunVerifyConfigHash(run, isProjectTrusted);
    if (!check.configHash || check.configHash !== currentHash) {
      run.verifiedCandidateCommit = undefined; run.verifiedConfigHash = undefined; run.integratedReview = undefined;
      run.integratedVerifyRuns = undefined; run.pendingIntegratedReview = undefined; run.status = "paused";
      run.error = "集成校验或复核期间项目校验规则或校验输入已变更，已阻止按旧结果放行，请执行 resume 按最新规则复验。";
    } else {
      run.pendingIntegratedReview = undefined;
      const finalChanged = run.baseCommit ? workspace.listWorkspaceChangedFiles(run, run.baseCommit, expectedCandidate) : [];
      if (finalChanged.length === 0) {
        workspace.cleanupRunWorkspaces(run, collectRunBranches(run));
        clearRunCandidate(run);
        run.integratedReview = check.reviewResult; run.integratedVerifyRuns = savedVerify; run.status = "completed"; run.error = undefined;
      } else {
        run.verifiedCandidateCommit = expectedCandidate; run.verifiedConfigHash = check.configHash;
        run.integratedReview = check.reviewResult; run.integratedVerifyRuns = savedVerify; run.status = "ready_to_apply"; run.error = undefined;
      }
    }
  } else if (check.reviewPaused) {
    const termKey = resolveDeliverableWriteSteps(run).map((t) => t.commitSha ?? "").join(",");
    run.pendingIntegratedReview = {
      output: "", commitSha: expectedCandidate, ...(termKey ? { baseCommit: termKey } : {}),
      ...(check.configHash ? { verifiedConfigHash: check.configHash } : {}),
      ...(check.verifyRuns?.length ? { verifyRuns: check.verifyRuns } : {}),
      retriesUsed: 0,
      verified: true,
    };
    run.integratedVerifyRuns = savedVerify; run.status = "paused"; run.error = check.reason;
  } else {
    const termWrites = resolveDeliverableWriteSteps(run);
    if (check.repairable && trySpawnIntegratedAutoRepair(run, {
      reason: check.reason ?? "集成复验未通过", dependsOn: termWrites.map((s) => s.id),
      isProjectTrusted, ompSettings, reviewResult: check.reviewResult, verifyRuns: savedVerify,
    })) return;
    workspace.releaseInternalCandidateWorkspace(run);
    clearRunCandidate(run); run.integratedReview = check.reviewResult; run.integratedVerifyRuns = savedVerify; run.status = "failed";
    run.error = `${check.reason ?? "集成复验失败。"}\n（已完成步骤的隔离成果均已保留；请调用 dag_control(action="extend") 追加依赖终点写步骤的补修步骤，无需重开整单。）`;
  }
  run.summary = formatDeliveryReport(run);
}

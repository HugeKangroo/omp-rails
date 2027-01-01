import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { formatGrantPathViolation, resolveEffectiveRunGrant } from "../core/capability-grant.ts";
import { resolveDeliverableWriteSteps, stepCommands, winnerLineageIds } from "../core/dag-graph.ts";
import { classifyDeliverableArtifacts, mergeStepArtifacts } from "../core/deliverable.ts";
import { isGovernanceSensitivePath } from "../core/doc-governance.ts";
import { isLocalUri, resolveLocalUriPath, resolveSafeScopeDir, safeLstat } from "../core/paths.ts";
import type { RailsSettings, RunState, StepReviewResult, StepState } from "../core/types.ts";
import { EMPTY_REVIEW_DIFF, invokeBlindReviewWithBilling, shouldTriggerBlindReview } from "./blind-review.ts";
import { computeVerifyConfigHash, formatFastVerifyFailure, snapshotVerifyConfig, type FastVerifyOutcome, type VerifyConfigSnapshot } from "./fast-verify.ts";
import { captureWorkspaceFingerprint, fingerprintsEqual, type FileFingerprint } from "./fs-diff.ts";
import { copyEntryAtomic } from "./iso-clone.ts";
import { offloadMarkdownReport } from "./reports.ts";
import { appendExtendedSteps, clearRunCandidate, collectRunBranches, formatDeliveryReport } from "./run-store.ts";
import { executeVerification, findUnauthorizedGov, remainingReviewAttempts, type SchedulerRuntime } from "./step-verify.ts";
import * as workspace from "./workspace-driver.ts";
import { runGitBuffer } from "./worktree.ts";
export interface IntegratedVerifyResult {
  ok: boolean; repairable?: boolean; reason?: string; reviewPaused?: boolean; reviewResult?: StepReviewResult;
  configHash?: string; verifyRuns?: FastVerifyOutcome["ran"];
}
export interface IntegratedVerifyOptions extends Pick<SchedulerRuntime, "pi" | "hostCtx" | "isProjectTrusted" | "verifyStep" | "reviewStep"> {
  settings?: RailsSettings; signal?: AbortSignal;
}
export interface LiveRebaseOptions extends IntegratedVerifyOptions { ompSettings?: any; allowSameFileMerge?: boolean; }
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
async function runCandidateVerifyCommands(
  run: RunState, verifyDir: string, stageRoot: string | undefined, projectChangedFiles: readonly string[],
  verifySnap: VerifyConfigSnapshot, extraCommands: readonly string[], maxExtraRules: number, options: IntegratedVerifyOptions,
  expectedRef: string,
): Promise<{ ok: boolean; repairable?: boolean; reason?: string; verifyRuns: FastVerifyOutcome["ran"] }> {
  const res = await executeVerification(options, {
    cwd: verifyDir, configCwd: run.launchCwd ?? run.cwd, repoRoot: run.cwd, changedFiles: projectChangedFiles, extraCommands, signal: options.signal,
  }, verifySnap, stageRoot, maxExtraRules);
  const dirty = res.ok && !workspace.isWorkspaceClean(run, verifyDir, expectedRef);
  if (res.ok && !dirty) return { ok: true, verifyRuns: res.ran };
  const reason = dirty ? "集成复验期间修改了工作树文件，验证内容与交付快照不一致，已阻止写回。"
    : `候选合并后的集成复验失败：${res.failed ? formatFastVerifyFailure(res.failed) : "验证未通过"}`;
  return { ok: false, ...(!dirty ? { repairable: true } : {}), reason, verifyRuns: res.ran };
}
export const checkRunGrantViolation = (run: RunState, isProjectTrusted: boolean, projectRelFiles: readonly string[], pi?: any): string | null =>
  formatGrantPathViolation(
    resolveEffectiveRunGrant({ pi, cwd: run.launchCwd ?? run.cwd, isProjectTrusted, runGrant: run.grant, immutablePaths: run.immutablePaths }),
    projectRelFiles, run.scopeDir,
  );
export async function verifyIntegratedCandidate(run: RunState, options: IntegratedVerifyOptions): Promise<IntegratedVerifyResult> {
  if (run.status !== "verifying" || (!run.isGitRepo && !run.workspaceCacheDir) || !run.baseCommit || !run.candidateCommit) {
    return { ok: false, reason: "候选快照缺少集成校验所需的基线或快照信息。" };
  }
  const passedWrites = passedWriteSteps(run);
  const changedFiles = workspace.listWorkspaceChangedFiles(run, run.baseCommit, run.candidateCommit);
  const projectChangedFiles = workspace.toProjectRelPaths(run, changedFiles);
  const configCwd = run.launchCwd ?? run.cwd;
  const grantErr = checkRunGrantViolation(run, options.isProjectTrusted, projectChangedFiles, options.pi);
  if (grantErr) return { ok: false, reason: `候选改动${grantErr}，已阻止校验与写回。` };
  const { extraCommands, maxExtraRules } = integratedVerifyPlan(run, passedWrites);
  const verifySnap = snapshotVerifyConfig(configCwd, options.isProjectTrusted, run.rigor, extraCommands);
  const cached = resolveReusableIntegratedVerify(run, run.candidateCommit, verifySnap.hash);
  const maxReviewAttempts = remainingReviewAttempts(cached.retriesUsed);
  return workspace.withInternalWorkspace(run, "verify", run.candidateCommit, undefined, async (tempWt) => {
    const verifyDir = tempWt.worktreePath;
    const unauth = findUnauthorizedGov(run, options.isProjectTrusted, passedWrites, projectChangedFiles, verifyDir);
    if (unauth.length) return { ok: false, repairable: true, reason: `候选改动包含本轮未要求修改的受保护治理/配置路径（${unauth.join(", ")}），请还原后仅保留授权范围改动。` };
    let verifyRuns = cached.runs;
    if (!cached.reused) {
      const vOut = await runCandidateVerifyCommands(run, verifyDir, tempWt.stageRoot, projectChangedFiles, verifySnap, extraCommands, maxExtraRules, options, run.candidateCommit!);
      verifyRuns = vOut.verifyRuns;
      if (!vOut.ok) return { ok: false, ...(vOut.repairable ? { repairable: true } : {}), reason: vOut.reason, verifyRuns };
    }
    const reviewOut = await maybeReviewIntegratedCandidate(run, passedWrites, verifyDir, changedFiles, verifyRuns, verifySnap.hash, maxReviewAttempts, options);
    return reviewOut.ok ? { ...reviewOut, configHash: verifySnap.hash, verifyRuns } : { ...reviewOut, verifyRuns };
  });
}
type RebaseOp = { rel: string; kind: "copy" | "noop" } | { rel: string; kind: "merge"; buf: Buffer };
function isMergeableText(dir: string, rel: string, fp: FileFingerprint): boolean {
  return fp.exists && fp.kind === "file" && (fp.size ?? 0) <= 4 * 1024 * 1024 && !readFileSync(path.join(dir, rel)).includes(0);
}
function planLiveRebaseOps(
  run: RunState, baseDir: string, candDir: string, targetRoot: string, relFiles: readonly string[], allowMerge: boolean,
): { ok: true; ops: RebaseOp[]; anyMerged: boolean } | { ok: false; reason: string } {
  const ops: RebaseOp[] = [];
  let anyMerged = false;
  for (const rel of relFiles) {
    const projRel = workspace.toProjectRelPaths(run, [rel])[0]!;
    const baseFp = captureWorkspaceFingerprint(baseDir, rel), candFp = captureWorkspaceFingerprint(candDir, rel);
    const liveFp = captureWorkspaceFingerprint(targetRoot, rel);
    if (fingerprintsEqual(baseFp, liveFp)) { ops.push({ rel, kind: "copy" }); continue; }
    if (fingerprintsEqual(candFp, liveFp)) { ops.push({ rel, kind: "noop" }); continue; }
    if (!allowMerge || isGovernanceSensitivePath(projRel) || !isMergeableText(baseDir, rel, baseFp) || !isMergeableText(candDir, rel, candFp) || !isMergeableText(targetRoot, rel, liveFp)) {
      return { ok: false, reason: `工作区目标文件在执行期间已发生并发变更（${projRel}）` };
    }
    const merged = runGitBuffer(targetRoot, ["merge-file", "-p", path.join(targetRoot, rel), path.join(baseDir, rel), path.join(candDir, rel)]);
    if (!merged.ok) return { ok: false, reason: `工作区目标文件存在同处并发修改冲突（${projRel}）` };
    ops.push({ rel, kind: "merge", buf: merged.stdout }); anyMerged = true;
  }
  return { ok: true, ops, anyMerged };
}
function applyRebaseOpsToWorkDir(candDir: string, freshDir: string, ops: readonly RebaseOp[]): void {
  for (const op of ops) {
    if (op.kind === "copy") copyEntryAtomic(candDir, freshDir, op.rel, safeLstat(path.join(candDir, op.rel)) ? "M" : "D");
    else if (op.kind === "merge") { const dst = path.join(freshDir, op.rel); mkdirSync(path.dirname(dst), { recursive: true }); writeFileSync(dst, op.buf); }
  }
}
function commitRebasedRun(
  run: RunState, freshInit: Partial<RunState>, freshWt: { worktreePath: string; branchName?: string },
  sealedSha: string, verifySnapHash: string, verifyRuns: FastVerifyOutcome["ran"],
  reviewResult: StepReviewResult | undefined, anyMerged: boolean, writes: readonly StepState[],
): void {
  const oldWs = { ...run };
  workspace.releaseInternalCandidateWorkspace(run);
  const priorReview = anyMerged ? reviewResult : (run.integratedReview ?? (writes.length === 1 ? writes[0]?.reviewResult : undefined));
  Object.assign(run, freshInit, {
    candidateCommit: sealedSha, candidateBranch: freshWt.branchName, candidateWorktree: freshWt.worktreePath,
    verifiedCandidateCommit: sealedSha, verifiedConfigHash: verifySnapHash, integratedVerifyRuns: verifyRuns,
    ...(priorReview ? { integratedReview: priorReview } : {}), autoApplyHoldReason: undefined, autoApplyHoldKind: undefined,
  });
  if (writes.length === 1) {
    Object.assign(writes[0]!, {
      baseCommit: freshInit.baseCommit, commitSha: sealedSha, verifiedCommitSha: sealedSha,
      verifiedConfigHash: verifySnapHash, worktreePath: freshWt.worktreePath, branchName: freshWt.branchName,
    });
  }
  if (oldWs.workspaceCacheDir && oldWs.workspaceCacheDir !== run.workspaceCacheDir) workspace.cleanupRunWorkspaces(oldWs, collectRunBranches(oldWs));
  run.summary = formatDeliveryReport(run);
}
async function runRebaseInFreshWorkspace(
  run: RunState, candDir: string, plan: { ops: RebaseOp[]; anyMerged: boolean },
  freshInit: Partial<RunState>, options: LiveRebaseOptions,
): Promise<{ rebased: boolean; reason?: string }> {
  const tempRun: RunState = { ...run, ...freshInit }, freshWt = workspace.createStepWorkspace(tempRun, "rebase", freshInit.baseCommit!);
  let keep = false;
  try {
    applyRebaseOpsToWorkDir(candDir, freshWt.worktreePath, plan.ops);
    const sealed = workspace.sealWorkspaceStep(tempRun, freshWt.worktreePath, "rebase", "rebase candidate", freshInit.baseCommit);
    if (!sealed.commitSha || !sealed.changedFiles.length) {
      workspace.cleanupRunWorkspaces(run, collectRunBranches(run)); clearRunCandidate(run);
      run.status = "completed"; run.summary = formatDeliveryReport(run); return { rebased: true };
    }
    const writes = passedWriteSteps(run), rebasedProj = workspace.toProjectRelPaths(tempRun, sealed.changedFiles);
    const { extraCommands, maxExtraRules } = integratedVerifyPlan(run, writes);
    const verifySnap = snapshotVerifyConfig(run.launchCwd ?? run.cwd, options.isProjectTrusted, run.rigor, extraCommands);
    const vOut = await runCandidateVerifyCommands(tempRun, freshWt.worktreePath, freshWt.stageRoot, rebasedProj, verifySnap, extraCommands, maxExtraRules, options, sealed.commitSha);
    if (!vOut.ok) return { rebased: false, reason: vOut.reason };
    const revOut: IntegratedVerifyResult = plan.anyMerged
      ? await maybeReviewIntegratedCandidate({ ...tempRun, candidateCommit: sealed.commitSha }, writes, freshWt.worktreePath, sealed.changedFiles, vOut.verifyRuns, verifySnap.hash, 2, options)
      : { ok: true };
    if (!revOut.ok) return { rebased: false, reason: revOut.reason };
    keep = true;
    commitRebasedRun(run, freshInit, freshWt, sealed.commitSha, verifySnap.hash, vOut.verifyRuns, revOut.reviewResult, plan.anyMerged, writes);
    return { rebased: true };
  } catch (err) {
    return { rebased: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    if (!keep) {
      workspace.removeWorkspaceHandle(tempRun, freshWt.stageRoot ?? freshWt.worktreePath, freshWt.branchName);
      workspace.cleanupRunWorkspaces(tempRun, collectRunBranches(tempRun));
    }
  }
}
function canAttemptLiveRebase(run: RunState): boolean {
  if (run.status !== "ready_to_apply" || run.undone || !run.baseCommit || !run.candidateCommit || (!run.isGitRepo && !run.workspaceCacheDir)) return false;
  if (run.scopeDir && !resolveSafeScopeDir(run.cwd, run.scopeDir)) return false;
  if (run.gitBaseline || run.isGitRepo) {
    try { if (workspace.gitBaselineDrift(run)) return false; } catch { return false; }
  }
  return true;
}
export async function tryRebaseCandidateOntoLiveWorkspace(run: RunState, options: LiveRebaseOptions): Promise<{ rebased: boolean; reason?: string }> {
  if (!canAttemptLiveRebase(run)) return { rebased: false };
  return workspace.withInternalWorkspace(run, "clean", run.candidateCommit!, "preview", async (candWt) => {
    const relFiles = workspace.listWorkspaceChangedFiles(run, run.baseCommit!, run.candidateCommit!, candWt.worktreePath);
    if (!relFiles.length || !workspace.checkWorkspaceBaselineDrift(run, workspace.toProjectRelPaths(run, relFiles))) return { rebased: false };
    const plan = workspace.withInternalWorkspace(run, "clean", run.baseCommit!, "base", (baseWt) =>
      planLiveRebaseOps(run, baseWt.worktreePath, candWt.worktreePath, workspace.resolveRunTargetDir(run), relFiles, options.allowSameFileMerge === true));
    if (!plan.ok) return { rebased: false, reason: plan.reason };
    const probe = workspace.probeWorkspace(run.cwd, run.scopeDir, options.ompSettings ?? options.pi?.pi?.settings);
    if (!probe.canWrite) return { rebased: false };
    const rbId = `${run.runId.slice(0, 48)}-rb${Date.now().toString(36).slice(-5)}`;
    const freshInit = workspace.initializeRunWorkspace(probe, rbId, true, options.isProjectTrusted);
    return freshInit.baseCommit ? await runRebaseInFreshWorkspace(run, candWt.worktreePath, plan, freshInit, options) : { rebased: false };
  });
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
      run.integratedReview = check.reviewResult; run.integratedVerifyRuns = savedVerify; run.error = undefined;
      const finalChanged = run.baseCommit ? workspace.listWorkspaceChangedFiles(run, run.baseCommit, expectedCandidate) : [];
      if (finalChanged.length === 0) {
        workspace.cleanupRunWorkspaces(run, collectRunBranches(run));
        clearRunCandidate(run); run.status = "completed";
      } else {
        run.verifiedCandidateCommit = expectedCandidate; run.verifiedConfigHash = check.configHash; run.status = "ready_to_apply";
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

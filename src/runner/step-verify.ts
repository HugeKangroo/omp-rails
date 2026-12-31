import path from "node:path";
import { endedWithoutPassing, stepCommands } from "../core/dag-graph.ts";
import { collectStepPathViolations, collectUnauthorizedGovernanceEdits } from "../core/doc-governance.ts";
import { safeLstat } from "../core/paths.ts";
import { externalIssue } from "../core/receipts.ts";
import { shortHash } from "../core/tool-observation.ts";
import type { PendingReviewState, RailsSettings, RepairFailureKind, RunState, StepDecisionRequest, StepState } from "../core/types.ts";
import { EMPTY_REVIEW_DIFF, invokeBlindReviewWithBilling, shouldTriggerBlindReview, type ReviewStepCallback } from "./blind-review.ts";
import { formatFastVerifyFailure, runFastVerifyChecks, snapshotVerifyConfig, type FastVerifyOutcome, type VerifyConfigSnapshot } from "./fast-verify.ts";
import { captureWorkspaceFingerprint, fingerprintsEqual, type FileFingerprint } from "./fs-diff.ts";
import { buildRunGovernanceAuthInput, changesSince, collectAndStageStepArtifacts, offloadStepSummary, readRunUserBrief, syncRunContract } from "./reports.ts";
import type { StepSessionSlot } from "./child-scope.ts";
import { formatMidRunGuidancePrompt, type ExecuteStepTurnResult, type SteerDeliveryMode, type SteerHandler, type StepTurnRequest } from "./step-prompt.ts";
import * as workspace from "./workspace-driver.ts";
export function getStepReviewTopology(run: RunState, step: StepState): { isTerminalStep: boolean; deferToIntegratedReview: boolean } {
  return {
    isTerminalStep: !run.steps.some(other => other.dependsOn.includes(step.id)),
    deferToIntegratedReview: step.mode === "write" && run.steps.filter(s => s.mode === "write").length >= 2,
  };
}
export interface LaneIncomingMessage { from: string; text: string; operator?: boolean; broadcast?: boolean; }
export interface SteerStepOptions { deliverAs?: SteerDeliveryMode; from?: string; operator?: boolean; }
export interface SteerStepResult { run: RunState; live: string[]; queued: string[]; }
export interface StepSteerChannel { register: (handler: SteerHandler | null) => void; registerGateAbort?: (abort: (() => void) | null) => void; drainQueued: () => string[]; }
export function recordStepSteerBrief(
  run: RunState, stepIds: readonly string[], rawText: string,
  options: Pick<SteerStepOptions, "from" | "operator"> | undefined, persist: () => void,
): string {
  const text = rawText.trim();
  if (!text) return "";
  const who = options?.operator ? "用户" : (options?.from?.trim() || "主会话");
  const note = `[运行中纠偏 · ${who} → ${stepIds.join(", ")}] ${text}`;
  for (const s of run.steps) if (stepIds.includes(s.id)) s.steerNotes = [...(s.steerNotes ?? []), note];
  syncRunContract(run);
  persist();
  return text;
}
export class StepSteerRegistry {
  private readonly handlers = new Map<string, SteerHandler>();
  private readonly gateAborts = new Map<string, () => void>();
  private readonly queued = new Map<string, string[]>();
  private readonly activities = new Map<string, (label: string) => void>();
  forStep(stepId: string, setActivity?: (label: string) => void): StepSteerChannel {
    if (setActivity) this.activities.set(stepId, setActivity);
    return {
      register: (h) => { if (h) this.handlers.set(stepId, h); else this.handlers.delete(stepId); },
      registerGateAbort: (fn) => { if (fn) this.gateAborts.set(stepId, fn); else this.gateAborts.delete(stepId); },
      drainQueued: () => { const list = this.queued.get(stepId) ?? []; this.queued.delete(stepId); return list; },
    };
  }
  clear(stepId?: string): void {
    if (!stepId) { this.handlers.clear(); this.gateAborts.clear(); this.queued.clear(); this.activities.clear(); return; }
    this.handlers.delete(stepId); this.gateAborts.delete(stepId); this.queued.delete(stepId); this.activities.delete(stepId);
  }
  bindLaneMessage(
    isCurrentRun: () => boolean, resolveRunningId: () => string | undefined,
    deliver: (stepId: string, text: string, opts: SteerStepOptions) => Promise<unknown>,
  ) {
    return async (msg: LaneIncomingMessage): Promise<void> => {
      if (!isCurrentRun()) { if (msg.broadcast) return; throw new Error("当前后台计划已切换或结束。"); }
      const targetId = resolveRunningId();
      if (!targetId) { if (msg.broadcast) return; throw new Error("该步骤当前未在运行中，无法接收运行中消息。"); }
      await deliver(targetId, msg.text, { deliverAs: "steer", from: msg.from, operator: msg.operator });
    };
  }
  async deliver(run: RunState, stepId: string | undefined, rawText: string, options: SteerStepOptions | undefined, persist: () => void): Promise<SteerStepResult> {
    const text = rawText.trim();
    if (!text) throw new Error("纠偏内容 message 不能为空。");
    const targets = stepId ? run.steps.filter((s) => s.id === stepId) : run.steps.filter((s) => s.status === "running");
    if (stepId && targets.length === 0) throw new Error(`未找到步骤 "${stepId}"。`);
    if (targets.length === 0) throw new Error("当前没有正在运行中的步骤可接收纠偏。");
    const nonRunning = targets.filter((s) => s.status !== "running");
    if (nonRunning.length > 0) {
      throw new Error(`目标步骤当前未在运行中（${nonRunning.map((s) => `${s.id}(${s.status})`).join(", ")}），无法发送运行中纠偏；待拍板请用 answer，已完成请用 extend。`);
    }
    const mode: SteerDeliveryMode = options?.deliverAs === "followUp" ? "followUp" : "steer";
    recordStepSteerBrief(run, targets.map((s) => s.id), text, options, persist);
    const promptMsg = formatMidRunGuidancePrompt(text, mode, options?.operator);
    const live: string[] = [], queued: string[] = [];
    for (const step of targets) {
      const handler = this.handlers.get(step.id);
      if (handler) {
        try {
          await handler(promptMsg, mode);
          this.activities.get(step.id)?.(`${step.title}: 已接收${mode === "followUp" ? "排队" : "实时"}纠偏`);
          live.push(step.id);
          continue;
        } catch (err) { void err; }
      }
      this.queued.set(step.id, [...(this.queued.get(step.id) ?? []), text]);
      queued.push(step.id);
      const abortGate = mode === "steer" ? this.gateAborts.get(step.id) : undefined;
      if (abortGate) {
        this.activities.get(step.id)?.(`${step.title}: 已中断当前复核，转向落实新纠偏`);
        try { abortGate(); } catch (err) { void err; }
      } else if (mode === "followUp") {
        this.activities.get(step.id)?.(`${step.title}: 已排队纠偏（待当前复核完成后执行）`);
      }
    }
    return { run, live, queued };
  }
}
export interface AgentLaneCallbacks { setActivity: (label: string) => void; appendMessage: (msg: unknown) => void; signal: AbortSignal; agentHubId?: string; }
export interface AgentLaneLauncher {
  launch(
    opts: { agent: string; assignment: string; label: string; onMessage?: (msg: LaneIncomingMessage) => Promise<void> | void },
    work: (lane: AgentLaneCallbacks) => Promise<string>,
  ): Promise<{ id: string; done: Promise<void>; cancel?: () => Promise<void> | void }>;
}
interface VerifyRequest { cwd: string; configCwd: string; repoRoot: string; changedFiles: readonly string[]; extraCommands?: readonly string[]; signal?: AbortSignal; }
export interface SchedulerRuntime {
  pi?: any; hostCtx?: any; isProjectTrusted: boolean; settings: RailsSettings;
  canAutoApply?: (run: RunState) => boolean;
  launcher?: AgentLaneLauncher; onStateChange?: (run: RunState) => void;
  executeTurn?: (input: StepTurnRequest) => Promise<ExecuteStepTurnResult>;
  verifyStep?: (input: VerifyRequest) => Promise<FastVerifyOutcome>;
  reviewStep?: ReviewStepCallback;
}
export interface StepGateOutcome {
  passed: boolean; feedback: string; issues?: string[]; failureKind?: RepairFailureKind; zeroChange?: boolean;
  revise?: boolean; steeredDuringGate?: boolean; aborted?: boolean; fatal?: boolean; infraPaused?: boolean;
  needsDecision?: StepDecisionRequest; pendingReview?: PendingReviewState;
}
export const isStepAbortedOrStopped = (step: StepState, signal: AbortSignal) =>
  signal.aborted || step.status === "paused" || endedWithoutPassing(step);
export const remainingReviewAttempts = (used = 0): number => Math.max(1, 2 - used);
export const findUnauthorizedGov = (run: RunState, isProjectTrusted: boolean, steps: readonly StepState[], changed: readonly string[], inspectRoot?: string): string[] =>
  !readRunUserBrief(run) || !changed.length ? [] : collectUnauthorizedGovernanceEdits(buildRunGovernanceAuthInput(run, isProjectTrusted, steps, changed, inspectRoot));
function checkWriteStepConflicts(run: RunState, step: StepState, workDir: string, preConflictFps: ReadonlyMap<string, FileFingerprint>): string | null {
  if (!step.conflictFiles?.length && !step.allowConflictWorktree && preConflictFps.size === 0) return null;
  const unresolved = workspace.findWorkspaceConflicts(run, workDir, step.conflictFiles ?? [], step.baseCommit);
  if (unresolved.length > 0) return `冲突文件仍包含未解决的冲突标记（${unresolved.join(", ")}），请彻底清理冲突标记并保留正确合并内容后再完成。`;
  const untouched = workspace.listWorkspaceUnmergedPaths(run, workDir).filter((rel) => {
    const prev = preConflictFps.get(rel);
    return Boolean(prev && fingerprintsEqual(captureWorkspaceFingerprint(workDir, rel), prev));
  });
  return untouched.length > 0 ? `冲突文件仍处于未处理的合并冲突状态（${untouched.join(", ")}，可能是删除/修改或二进制冲突），请明确编辑、删除或确认保留方案后再完成。` : null;
}
interface VerifyAttempt {
  run: RunState; runtime: SchedulerRuntime; effectiveSettings: RailsSettings; step: StepState; workDir: string;
  workerOutput: string; structuredError?: string; signal: AbortSignal; outerSignal?: AbortSignal; lane?: AgentLaneCallbacks; pending?: PendingReviewState;
  reviewerSlot?: StepSessionSlot; deltaRevision?: boolean;
}
async function runStepBlindReviewGate(input: VerifyAttempt & {
  diffStat: string; diffPatch: string; truncated?: boolean; verifiedConfigHash?: string;
}): Promise<StepGateOutcome> {
  const { run, runtime, effectiveSettings, step, workDir, diffStat, diffPatch, truncated, workerOutput, signal, lane } = input;
  if (workerOutput.trim().length > 1_200) {
    const off = offloadStepSummary(run, step, workerOutput);
    if (off.offloadError) return { passed: false, feedback: `完整报告落盘失败，盲审无法核对内容：${off.offloadError}`, fatal: true };
  }
  lane?.setActivity(`${step.title}: 独立盲审中`);
  const parentAgentId = lane?.agentHubId ?? step.agentHubId;
  const rev = await invokeBlindReviewWithBilling(run, runtime, effectiveSettings, remainingReviewAttempts(input.pending?.retriesUsed ?? 0), {
    step, workDir, diffStat, diffPatch, truncated, workerOutput, signal, changes: changesSince(run, step),
    ...(parentAgentId ? { parentAgentId } : {}), reportPath: step.reportPath, artifacts: step.artifacts,
    onActivity: lane?.setActivity, onMessage: lane?.appendMessage, sessionSlot: input.reviewerSlot, deltaRevision: input.deltaRevision,
  });
  if (rev.offloadError) return { passed: false, feedback: `完整差异落盘失败，盲审无法核对变更：${rev.offloadError}`, fatal: true };
  if (isStepAbortedOrStopped(step, input.outerSignal ?? signal)) return { passed: false, feedback: "", aborted: true };
  if (signal.aborted) return { passed: false, feedback: "", steeredDuringGate: true };
  if (rev.infraError) {
    return {
      passed: false,
      feedback: `独立复核暂未完成（${rev.result.issues.join("；")}），已完成成果与校验记录已封存保留；切换可用模型或恢复服务后继续即可直接补审，无需重跑已完成步骤。`,
      pendingReview: {
        output: workerOutput, commitSha: step.commitSha, baseCommit: step.baseCommit,
        verified: Boolean(input.verifiedConfigHash), verifiedConfigHash: input.verifiedConfigHash,
        ...(step.mode === "write" ? { newIgnored: step.omittedFiles ?? [] } : {}), verifyRuns: step.verifyRuns, retriesUsed: 0,
      },
    };
  }
  step.reviewResult = rev.result;
  if (rev.result.passed) return { passed: true, feedback: "" };
  const label = rev.result.revise ? "独立盲审要求局部修订" : "独立盲审发现问题";
  return {
    passed: false, failureKind: "review", ...(rev.result.revise ? { revise: true } : {}),
    feedback: `${label}：\n- ${rev.result.issues.join("\n- ")}`, issues: rev.result.issues,
  };
}
export function executeVerification(
  runtime: Pick<SchedulerRuntime, "verifyStep" | "isProjectTrusted">, request: VerifyRequest,
  snapshot?: VerifyConfigSnapshot, projectCwd?: string, maxExtraRules?: number,
): Promise<FastVerifyOutcome> {
  if (runtime.verifyStep) return runtime.verifyStep(request);
  return runFastVerifyChecks({
    ...request, isProjectTrusted: runtime.isProjectTrusted, projectCwd, maxExtraRules,
    rules: snapshot?.rules ?? [], configError: snapshot?.error,
  });
}
async function runStepVerifyPhase(
  { run, runtime, step, workDir, signal, outerSignal, lane, pending }: VerifyAttempt, snapshot: VerifyConfigSnapshot,
  project?: { changedFiles: readonly string[]; projectCwd?: string; cleanRef?: string; missing?: readonly string[] },
): Promise<StepGateOutcome | null> {
  if (pending?.verified && pending.verifiedConfigHash === snapshot.hash && pending.verifyRuns) {
    step.verifyRuns = pending.verifyRuns;
    return null;
  }
  lane?.setActivity(`${step.title}: ${project ? "机械校验中" : "校验中"}`);
  const verifyRes = await executeVerification(runtime, {
    cwd: workDir, configCwd: run.launchCwd ?? run.cwd, repoRoot: run.cwd, changedFiles: project?.changedFiles ?? [], extraCommands: stepCommands(step), signal,
  }, project && snapshot, project?.projectCwd);
  step.verifyRuns = verifyRes.ran;
  if (isStepAbortedOrStopped(step, outerSignal ?? signal)) return { passed: false, feedback: "", aborted: true };
  if (verifyRes.aborted || signal.aborted) return { passed: false, feedback: "", steeredDuringGate: true };
  if (!verifyRes.ok) {
    const { failed } = verifyRes;
    let feedback = failed ? formatFastVerifyFailure(failed) : "校验失败，校验器未提供失败详情。";
    if (project?.missing?.length) feedback += `\n（注意：工作树新增了被 .gitignore 忽略且不会随写回交付的文件：${project.missing.join(", ")}，校验已在干净候选树中执行）`;
    return { passed: false, failureKind: "verify", feedback, fatal: !failed || failed.configError };
  }
  if (project?.cleanRef && !workspace.isWorkspaceClean(run, workDir, project.cleanRef)) {
    return { passed: false, failureKind: "verify", feedback: "校验命令执行期间修改了工作树文件或提交，导致已校验版本与待交付快照不一致。请修复源码使校验在不改写文件的前提下通过，并重新验证。" };
  }
  return null;
}
const UNCONFIRMED_OPTIONS = ["已人工核实完成", "仍然无法核实（保持暂停）", "取消本次任务"];
const unconfirmedGate = (question: string): StepGateOutcome => ({
  passed: false, feedback: "", needsDecision: { kind: "unconfirmed_action", question, options: UNCONFIRMED_OPTIONS, askedAt: Date.now() },
});
function describeExternalHold(step: StepState, base: string): string {
  const ledger = step.actionLedger, stats: string[] = [];
  if (ledger?.succeededCalls) stats.push(`成功 ${ledger.succeededCalls} 次`);
  if (ledger?.failedCalls.length) {
    const tools = [...new Set(ledger.failedCalls.map((c) => c.split(":")[0] || c))];
    stats.push(`失败 ${ledger.failedCalls.length} 次（${tools.slice(-3).join(", ")}）`);
  }
  if (ledger?.inFlight.length) stats.push(`未回执 ${ledger.inFlight.length} 次`);
  const errLine = (step.priorReceipt ?? "").split("\n").reverse().find((line) => line.includes(" ERROR: ") || line.includes("outcome unconfirmed"));
  const parts = [`${base}（该步骤设为不可自动重试的一次性外部操作，为防重复提交已暂停。）`];
  if (stats.length) parts.push(`执行记录：${stats.join("，")}。`);
  if (errLine) parts.push(`最近异常：${errLine.slice(0, 180)}。`);
  if (step.receiptPath) parts.push(`完整回执日志：${step.receiptPath}`);
  return parts.join("");
}
function checkWorkerOutcome({ step, structuredError }: VerifyAttempt): StepGateOutcome | null {
  const issue = externalIssue(step);
  if (!issue) {
    if (step.mode === "action" && step.lastExternalFailed) {
      return { passed: false, feedback: "上一次外部工具调用返回错误，请根据回执调整参数或改用备用方式重试。" };
    }
    if ((step.kind === "replan" || step.output !== undefined || step.method?.output !== undefined) && step.structuredOutput === undefined) {
      return { passed: false, feedback: `请调用 yield 工具按专员 output schema 提交有效的结构化结果。${structuredError ? `\n${structuredError}` : ""}` };
    }
    return null;
  }
  const msg = issue === "unknown"
    ? "上一次一次性外部操作缺少回执，请先人工核对外部系统实际状态后再决定如何收尾。"
    : "一次性外部操作调用返回失败，请先人工核对外部系统实际状态后再决定继续、重试或取消。";
  return unconfirmedGate(describeExternalHold(step, msg));
}
async function withCleanStepWorkspace<T>(
  run: RunState, stepId: string, cleanRef: string | undefined, enabled: boolean,
  fn: (cleanWt: ReturnType<typeof workspace.createInternalWorkspace> | null) => Promise<T>,
): Promise<T> {
  const hasDriver = Boolean(run.isGitRepo || workspace.isOvnfsRun(run));
  const cleanWt = enabled && hasDriver && cleanRef ? workspace.createInternalWorkspace(run, "clean", cleanRef, stepId) : null;
  try { return await fn(cleanWt); }
  finally { if (cleanWt) workspace.removeWorkspaceHandle(run, cleanWt.stageRoot ?? cleanWt.worktreePath, cleanWt.branchName); }
}
function findStrandedCheckFiles(workDir: string, cleanDir: string, workerOutput: string): string[] {
  const found = new Set<string>();
  const re = /(?:^|[\s`"'(\[（])([A-Za-z0-9_./-]+\.(?:md|txt|json|jsonl|csv|html|rst|ya?ml))(?=$|[\s`"')\]）,:：。，])/g;
  for (const m of workerOutput.matchAll(re)) {
    const token = m[1]!.replace(/^\.\//, "");
    if (!token || token.startsWith("/") || token.includes("..") || token.startsWith(".omp-rails")) continue;
    if (safeLstat(path.join(workDir, token))?.isFile() && !safeLstat(path.join(cleanDir, token))?.isFile()) found.add(token);
  }
  return [...found];
}
export async function verifyAndReviewDeliverableStep(input: VerifyAttempt, readOnlyRepair: boolean): Promise<StepGateOutcome> {
  const { step, run, runtime, effectiveSettings, workDir, workerOutput } = input;
  if (!workerOutput.trim()) return { passed: false, feedback: "步骤返回了空内容，未产出有效结论。", fatal: true };
  const issue = checkWorkerOutcome(input), commands = stepCommands(step);
  const verifySnap = step.mode !== "read" && commands?.length ? snapshotVerifyConfig(run.launchCwd ?? run.cwd, runtime.isProjectTrusted, run.rigor, commands) : undefined;
  const needReview = !issue && Boolean(runtime.reviewStep || runtime.pi)
    && shouldTriggerBlindReview({ settings: effectiveSettings, step, changedFiles: [], ...getStepReviewTopology(run, step) });
  const isolatedNonWrite = step.mode === "check" || (step.mode === "read" && Boolean(step.worktreePath));
  return withCleanStepWorkspace(run, step.id, step.baseCommit, isolatedNonWrite && (Boolean(verifySnap) || needReview), async (cleanWt) => {
    if (isolatedNonWrite && cleanWt && workDir !== cleanWt.worktreePath) {
      const stranded = findStrandedCheckFiles(workDir, cleanWt.worktreePath, workerOutput);
      if (stranded.length > 0) {
        return {
          passed: false, failureKind: "verify",
          feedback: `当前步骤为 mode="${step.mode}"（临时工作区不会保留或交付新文件）：检测到回复引用了仅写入临时副本的文件（${stranded.join(", ")}），该文件在干净复核副本与主会话中均不可见。请直接在最终回复正文中完整输出全部结论与证据（如需交付文件请改用 mode="write"）。`,
        };
      }
    }
    const target = cleanWt ? { ...input, workDir: cleanWt.worktreePath } : input;
    if (verifySnap) {
      const failed = await runStepVerifyPhase(target, verifySnap);
      if (failed?.aborted || failed?.steeredDuringGate) return failed;
      if (failed && !issue) return readOnlyRepair ? { ...failed, fatal: true } : failed;
    }
    if (issue) return issue;
    const verifyDir = cleanWt?.worktreePath ?? workDir;
    step.artifacts = collectAndStageStepArtifacts({
      run, stepId: step.id, workDir, verifyDir, reportText: workerOutput,
    });
    return needReview ? runStepBlindReviewGate({ ...target, diffStat: "", diffPatch: "", verifiedConfigHash: verifySnap?.hash }) : { passed: true, feedback: "" };
  });
}
async function runSealedWriteVerifyAndReview(input: VerifyAttempt, cleanRef?: string): Promise<StepGateOutcome> {
  const { run, runtime, effectiveSettings, step, workDir, workerOutput, pending } = input;
  const verifySnap = snapshotVerifyConfig(run.launchCwd ?? run.cwd, runtime.isProjectTrusted, run.rigor, stepCommands(step));
  const projectChangedFiles = workspace.toProjectRelPaths(run, step.changedFiles);
  const needsCleanWt = Boolean(step.commitSha || runtime.reviewStep || runtime.pi || (run.scopeDir && verifySnap.rules.length > 0));
  return withCleanStepWorkspace(run, step.id, cleanRef, needsCleanWt, async (cleanWt) => {
    const verifyDir = cleanWt?.worktreePath ?? workDir, changed = new Set(step.changedFiles);
    const missing = (step.omittedFiles ?? []).filter(file => !cleanWt || !changed.has(file) || !safeLstat(path.join(verifyDir, file))?.isFile());
    const sealed = { ...input, workDir: verifyDir };
    const failed = await runStepVerifyPhase(sealed, verifySnap, {
      changedFiles: projectChangedFiles, projectCwd: cleanWt?.stageRoot, cleanRef, missing: cleanWt ? missing : undefined,
    });
    if (failed) return failed;
    if (!pending) {
      step.artifacts = collectAndStageStepArtifacts({
        run, stepId: step.id, workDir, verifyDir,
        changedFiles: step.changedFiles, reportText: workerOutput, changedOnly: true,
      });
    }
    const isAutoFix = Boolean(run.integratedRepairRounds) && step.id.startsWith("integrate-fix-");
    const needReview = !isAutoFix && (Boolean(pending) || (Boolean(runtime.reviewStep || runtime.pi) && shouldTriggerBlindReview({
      settings: effectiveSettings, step, changedFiles: projectChangedFiles, workDir: verifyDir,
      repoRoot: run.cwd, scopeDir: run.scopeDir, configCwd: run.launchCwd, isProjectTrusted: runtime.isProjectTrusted, ...getStepReviewTopology(run, step),
    })));
    if (needReview) {
      const reviewDiff = step.baseCommit && step.commitSha ? workspace.buildWorkspacePreview(run, step.baseCommit, step.commitSha, { candidateDir: verifyDir }) : EMPTY_REVIEW_DIFF;
      const revGate = await runStepBlindReviewGate({ ...sealed, ...reviewDiff, verifiedConfigHash: verifySnap.hash });
      if (!revGate.passed) return revGate;
    }
    step.omittedFiles = missing;
    if (!step.changedFiles.length && !step.commitSha && !step.verifyRuns.length && !needReview && !workerOutput.trim()) {
      return { passed: false, feedback: "写步骤未产生任何文件改动，且未返回有效说明或通过自动校验/复核，无法判定已完成。" };
    }
    step.verifiedCommitSha = step.commitSha; step.verifiedConfigHash = verifySnap.hash; step.conflictFiles = undefined;
    return { passed: true, feedback: "" };
  });
}
function resumePendingWriteReview(input: VerifyAttempt): Promise<StepGateOutcome> | StepGateOutcome {
  const { run, step, pending, workDir } = input;
  if (!pending?.verified || !Array.isArray(pending.newIgnored)) {
    return { passed: false, fatal: true, feedback: "暂停前缺少完整的校验封存记录，请重新执行该步骤并核对交付物。" };
  }
  const expectedRef = pending.commitSha ?? pending.baseCommit ?? step.baseCommit;
  if (!expectedRef) return { passed: false, fatal: true, feedback: "暂停前缺少已核验快照或基线引用，无法续审；请重新执行步骤。" };
  const refMismatch = pending.commitSha ? step.commitSha !== pending.commitSha : Boolean(step.commitSha);
  if (refMismatch || !workspace.isWorkspaceClean(run, workDir, expectedRef)) {
    return { passed: false, fatal: true, feedback: "暂停期间工作副本相对已核验快照发生变化，已阻止沿用旧执行说明直接续审；请核对工作区并重新执行步骤。" };
  }
  step.omittedFiles = [...new Set([...(step.omittedFiles ?? []), ...pending.newIgnored])];
  return runSealedWriteVerifyAndReview(input, expectedRef);
}
function checkWritePathBoundary(
  run: RunState, runtime: SchedulerRuntime, step: StepState, workDir: string, changedFiles: readonly string[], zeroChange: boolean,
): StepGateOutcome | null {
  const projectRelFiles = workspace.toProjectRelPaths(run, changedFiles);
  const { immutable, outOfWritable } = collectStepPathViolations({
    configCwd: run.launchCwd ?? run.cwd, isProjectTrusted: runtime.isProjectTrusted,
    runImmutablePaths: run.immutablePaths, stepGrant: step.grant, runGrant: run.grant, projectRelFiles, scopeDir: run.scopeDir,
  });
  const unauth = immutable.length || outOfWritable.length ? [] : findUnauthorizedGov(run, runtime.isProjectTrusted, [step], projectRelFiles, workDir);
  if (!immutable.length && !outOfWritable.length && !unauth.length) return null;
  const why = immutable.length ? `冻结只读路径（${immutable.join(", ")}）`
    : outOfWritable.length ? `超出授权可写范围（${outOfWritable.join(", ")}）`
    : `本轮未要求修改的受保护治理/配置路径（${unauth.join(", ")}）`;
  return {
    passed: false, failureKind: "verify", ...(zeroChange ? { zeroChange: true } : {}),
    feedback: `步骤修改了${why}，已拒绝在越界状态下执行校验；请还原这些未授权修改并仅改本轮明确要求的范围。`,
  };
}
export async function verifyAndReviewWriteStep(
  input: VerifyAttempt, baselineIgnored: ReadonlySet<string>, preConflictFps: ReadonlyMap<string, FileFingerprint>, persist: () => void,
): Promise<StepGateOutcome> {
  const { run, step, pending, workDir } = input;
  const issue = checkWorkerOutcome(input);
  if (issue) return issue;
  if (pending) return resumePendingWriteReview(input);
  const prevCommitSha = step.commitSha, prevOutputHash = step.repair?.lastOutputHash;
  const conflictFeedback = checkWriteStepConflicts(run, step, workDir, preConflictFps);
  if (conflictFeedback) return { passed: false, failureKind: "verify", feedback: conflictFeedback };
  const isMergeRes = Boolean(step.allowConflictWorktree || step.conflictFiles?.length);
  const committed = workspace.sealWorkspaceStep(run, workDir, step.id, step.title, step.baseCommit, isMergeRes, prevCommitSha);
  step.changedFiles = committed.changedFiles;
  step.commitSha = (committed.changedFiles.length > 0 || committed.isMergeCommit) ? committed.commitSha : undefined;
  const zeroChange = !isMergeRes && Boolean(step.repair && prevCommitSha && step.commitSha === prevCommitSha
    && (!prevOutputHash || shortHash(input.workerOutput.trim()) === prevOutputHash));
  const boundary = checkWritePathBoundary(run, input.runtime, step, workDir, committed.changedFiles, zeroChange);
  if (boundary) return boundary;
  const newIgnored = workspace.listWorkspaceIgnoredFiles(run, workDir).filter((f) => !baselineIgnored.has(f));
  step.omittedFiles = [...new Set([...(step.omittedFiles ?? []), ...newIgnored])];
  if (newIgnored.length) persist();
  if (committed.changedFiles.length === 0 && step.omittedFiles.length > 0) {
    return {
      passed: false, ...(zeroChange ? { zeroChange: true } : {}),
      feedback: `工作区中产生了被 .gitignore 忽略的文件（${step.omittedFiles.join(", ")}），当前无 ovnfs 的 Git 回退模式未产生可交付改动。请安装/启用 ovnfs、输出到非忽略目录或向用户直白说明 .gitignore 冲突，切勿静默交付空结果。`,
    };
  }
  const gate = await runSealedWriteVerifyAndReview(input, committed.commitSha ?? step.baseCommit);
  return !gate.passed && zeroChange ? { ...gate, zeroChange: true } : gate;
}

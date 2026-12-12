import { findReadySteps, isLinearPlan, projectRunStatus } from "../core/dag-graph.ts";
import type { RunState, StepInput, StepState, TemplateName } from "../core/types.ts";
import type { RestoreUndoResult } from "./fs-diff.ts";
import {
  applyIntegratedVerifyOutcome, buildRunApplyPreview, cleanupCancelledRunArtifacts,
  cleanupCancelledStepWorktrees, executeRunApply, executeRunUndo, integrateSettledRun,
  verifyIntegratedCandidate, type ApplyPreviewResult,
} from "./run-delivery.ts";
import {
  appendExtendedSteps, applyBudgetContinue, applyBudgetExceededPause, applyStepDecisionAnswer,
  assertCanStartNewRun, assertRunMutable, cleanupPriorRunArtifacts,
  computeSuggestedBudgetCap, createInitialRunState, failRunningSteps, formatDeliveryReport,
  formatStepLaneDelivery, isActivelyOwnedElsewhere, isRunTerminalOrStale, LIVE_RUN_OWNERS,
  loadActiveRun, markBudgetStoppedSteps, markFirstPassSuperseded, markTargetStepsCancelled,
  markTargetStepsPaused, markUnsatisfiableRunSteps, needsCandidateVerificationOrRebuild, normalizeHydratedRun,
  reactivateStepsForResume, resolveWaitingDecisionStep, saveActiveRun,
  selectLaunchableSteps, STOP_ANSWER_RE,
} from "./run-store.ts";
import {
  prepareStepWorkDir, runStepPipeline,
  type AgentLaneCallbacks, type AgentLaneLauncher, type SchedulerRuntime,
} from "./step-pipeline.ts";
import { ensureWorktreeExcluded, inspectGitRepo } from "./worktree.ts";

export type { ApplyPreviewResult } from "./run-delivery.ts";
export { isRunActive, loadActiveRun, runNeedsDeliveryTools, runStateFilePath } from "./run-store.ts";
export type { AgentLaneCallbacks, AgentLaneLauncher, SchedulerRuntime } from "./step-pipeline.ts";

export function formatNonGitWriteBlockMsg(mode?: string): string {
  const base = "当前目录不是已初始化首个提交的 Git 仓库，为防误删或无法可靠撤回，隔离写流水线暂不支持直接写入（只读调研与审计可正常使用）。";
  if (mode === "strict_coordinator") {
    return `${base}当前处于严格总控模式（主会话只读），请先询问用户：① 是否先检查大文件/.env/嵌套 .git 后初始化 Git 并做首个提交再重新派工；② 或在 /settings 中切换为 assist/off 模式后再直接修改。`;
  }
  return `${base}请先询问用户：① 是否先检查大文件/.env/嵌套 .git 后初始化 Git 并做首个提交，再重新派工；② 或不建 Git、直接在主会话用原生工具修改（受保护规范文件除外）。`;
}
export const NON_GIT_WRITE_BLOCK_MSG = formatNonGitWriteBlockMsg("assist");

export interface BudgetAnswerOptions { budgetDecision?: "stop" | "continue" | "keep_paused"; newMaxCostUsd?: number; }

export class DagScheduler {
  private run: RunState | null = null;
  private readonly controllers = new Map<string, { token: number; ctrl: AbortController }>();
  private readonly laneCancels = new Map<string, () => Promise<void> | void>();
  private readonly activeTasks = new Set<Promise<void>>();
  private readonly stepTasks = new Map<string, Set<Promise<void>>>();
  private runtime: SchedulerRuntime | null = null;
  private scheduling = false;
  private finalizing: Promise<void> | null = null;
  private verifyAbort: AbortController | null = null;
  private tokenSeq = 0;

  getRun(): RunState | null { return this.run; }

  hasOwnedActiveRun(): boolean {
    return this.activeTasks.size > 0 && Boolean(this.run && (this.run.status === "running" || this.run.status === "verifying"));
  }

  hydrate(cwd: string): RunState | null {
    if (this.activeTasks.size > 0 && this.run) return this.run;
    const loaded = loadActiveRun(cwd);
    this.run = loaded ? normalizeHydratedRun(loaded) : null;
    return this.run;
  }

  private refreshIdleRun(): void {
    if (this.activeTasks.size === 0 && this.run) this.hydrate(this.run.cwd);
  }

  private assertNotOwnedElsewhere(run: RunState, verb: string): void {
    if (this.activeTasks.size === 0 && isActivelyOwnedElsewhere(run)) {
      throw new Error(`当前计划 (${run.runId}) 正由另一执行者运行中，无法在当前窗口${verb}。`);
    }
  }

  private syncLiveOwner(): void {
    if (!this.run) return;
    if (this.activeTasks.size > 0) LIVE_RUN_OWNERS.add(this.run.runId);
    else LIVE_RUN_OWNERS.delete(this.run.runId);
  }

  async waitForIdle(): Promise<void> { while (this.activeTasks.size > 0) await Promise.allSettled([...this.activeTasks]); }

  private async waitForStepIdle(stepId: string): Promise<void> {
    while ((this.stepTasks.get(stepId)?.size ?? 0) > 0) await Promise.allSettled([...(this.stepTasks.get(stepId) ?? [])]);
    if (this.run && !this.run.steps.some((s) => s.status === "running")) await this.waitForIdle();
  }

  private persist(options?: { replaceExisting?: boolean }): void {
    if (!this.run) return;
    this.run.updatedAt = Date.now();
    saveActiveRun(this.run, options);
    this.runtime?.onStateChange?.(this.run);
  }

  startRun(input: { cwd: string; launchCwd?: string; goal: string; context?: string; template?: TemplateName; steps: StepInput[]; runtime: SchedulerRuntime }): RunState {
    this.hydrate(input.cwd);
    assertCanStartNewRun(this.run);
    const repo = inspectGitRepo(input.cwd);
    const hasGitHead = Boolean(repo.isGit && repo.headSha);
    if (!hasGitHead && input.steps.some((s) => s.mode === "write")) throw new Error(formatNonGitWriteBlockMsg(input.runtime.settings.mode));
    const nextRun = createInitialRunState({
      repoRoot: repo.root, launchCwd: input.launchCwd ?? input.cwd, isGitRepo: hasGitHead, baseCommit: repo.headSha,
      goal: input.goal, context: input.context, template: input.template, steps: input.steps, settings: input.runtime.settings,
    });
    cleanupPriorRunArtifacts(this.run);
    if (hasGitHead) ensureWorktreeExcluded(repo.root);
    this.runtime = input.runtime; this.run = nextRun; this.persist({ replaceExisting: true }); this.kickSchedule();
    return this.run;
  }

  extendRun(additions: readonly StepInput[], runtime?: SchedulerRuntime): RunState {
    this.refreshIdleRun();
    const run = assertRunMutable(this.run, "追加步骤", false);
    this.assertNotOwnedElsewhere(run, "追加步骤");
    if (run.budgetPaused) throw new Error('当前计划因费用上限暂停，请先回答是否继续或停止后再追加步骤。');
    if ((!run.isGitRepo || !run.baseCommit) && additions.some((s) => s.mode === "write")) throw new Error(formatNonGitWriteBlockMsg(runtime?.settings.mode ?? this.runtime?.settings.mode));
    if (runtime) this.runtime = runtime;
    appendExtendedSteps(run, additions);
    this.persist(); this.kickSchedule();
    return run;
  }

  private async resolveBudgetPause(runRef: RunState, trimmed: string, options?: BudgetAnswerOptions): Promise<RunState> {
    if (options?.budgetDecision === "keep_paused") return runRef;
    if (options?.budgetDecision === "stop" || (!options?.budgetDecision && STOP_ANSWER_RE.test(trimmed))) {
      for (const s of runRef.steps) if (s.status === "running") { s.status = "skipped"; s.finishedAt = Date.now(); this.controllers.get(s.id)?.ctrl.abort(); }
      this.closeLaneHandles();
      await this.waitForIdle();
      if (isRunTerminalOrStale(this.run, runRef) || !runRef.budgetPaused) throw new Error("等待期间计划状态已变更，回答已取消。");
      runRef.budgetPaused = false;
      markBudgetStoppedSteps(runRef);
      runRef.ownerPid = process.pid;
      await this.finalizeIfSettled();
      return runRef;
    }
    if (options?.budgetDecision !== "continue" || typeof options.newMaxCostUsd !== "number") {
      const nextCap = computeSuggestedBudgetCap(runRef);
      throw new Error(`预算已达上限（已用 $${runRef.spentUsd.toFixed(3)} / 上限 $${runRef.maxCostUsd.toFixed(2)}），未收到经核实的加额批准。继续执行必须明确确认新的总预算上限（例如 $${nextCap.toFixed(2)}），或回答停止以保留已完成结果。`);
    }
    await this.waitForIdle();
    if (isRunTerminalOrStale(this.run, runRef) || !runRef.budgetPaused) throw new Error("等待期间计划状态已变更，无法继续执行。");
    applyBudgetContinue(runRef, options.newMaxCostUsd);
    runRef.ownerPid = process.pid; this.persist(); this.kickSchedule();
    return runRef;
  }

  async answerDecision(stepId: string, answerText: string, runtime?: SchedulerRuntime, options?: BudgetAnswerOptions): Promise<RunState> {
    this.refreshIdleRun();
    const runRef = assertRunMutable(this.run, "回答拍板");
    this.assertNotOwnedElsewhere(runRef, "回答拍板");
    if (runtime) this.runtime = runtime;
    const trimmed = answerText.trim();
    const explicitTarget = stepId ? runRef.steps.find((s) => s.id === stepId && s.status === "waiting_decision") : undefined;
    if (runRef.budgetPaused && !explicitTarget) return this.resolveBudgetPause(runRef, trimmed, options);
    const target = explicitTarget ?? resolveWaitingDecisionStep(runRef, stepId);
    await this.waitForStepIdle(target.id);
    if (isRunTerminalOrStale(this.run, runRef) || target.status !== "waiting_decision") throw new Error("等待期间计划状态已变更，无法应用该拍板。");
    applyStepDecisionAnswer(runRef, target, trimmed);
    this.persist(); this.kickSchedule();
    return runRef;
  }

  pauseRun(stepId?: string): RunState {
    this.refreshIdleRun();
    const run = assertRunMutable(this.run, "暂停");
    this.assertNotOwnedElsewhere(run, "暂停");
    for (const step of markTargetStepsPaused(run, stepId)) if (step.status === "paused") this.controllers.get(step.id)?.ctrl.abort();
    if (!stepId) this.verifyAbort?.abort();
    this.closeLaneHandles(stepId);
    run.status = (!stepId && run.status === "verifying") ? "paused" : projectRunStatus(run.steps, run.budgetPaused === true);
    this.persist(); return run;
  }

  async resumeRun(runtime?: SchedulerRuntime, retryFailed = true): Promise<RunState> {
    this.refreshIdleRun();
    const run = assertRunMutable(this.run, "恢复");
    if (run.budgetPaused) throw new Error('当前计划因费用上限暂停，请先征得用户确认并调用 dag_control(action="answer", answer=...) 决定继续或停止。');
    this.assertNotOwnedElsewhere(run, "恢复");
    if (runtime) this.runtime = runtime;
    const toWait = run.steps.filter((s) => s.status === "paused" || (retryFailed && (s.status === "failed" || s.status === "skipped")));
    if (run.steps.some((s) => s.status === "running")) { for (const s of toWait) await this.waitForStepIdle(s.id); } else await this.waitForIdle();
    if (isRunTerminalOrStale(this.run, run) || run.budgetPaused) throw new Error("等待期间计划状态已变更，无法恢复。");
    const reactivated = reactivateStepsForResume(run, retryFailed, new Set([...this.controllers.keys(), ...this.stepTasks.keys()]));
    const hasReadyPending = findReadySteps(run.steps).length > 0;
    const needsCandidateRebuild = needsCandidateVerificationOrRebuild(run);
    if (reactivated === 0 && !hasReadyPending && !needsCandidateRebuild) throw new Error("当前计划没有处于暂停或失败状态的步骤可恢复。");
    run.ownerPid = process.pid; run.error = undefined;
    if (reactivated === 0 && !hasReadyPending && needsCandidateRebuild) { await this.finalizeIfSettled(); return run; }
    run.status = "running"; this.persist(); this.kickSchedule();
    return run;
  }

  async cancelRun(stepId?: string): Promise<RunState> {
    this.refreshIdleRun();
    const runRef = this.run;
    if (!runRef) throw new Error("当前项目没有可取消的任务计划。");
    if (runRef.status === "applied" || runRef.status === "completed") throw new Error(`任务计划已结束 (${runRef.status})，无法取消。`);
    this.assertNotOwnedElsewhere(runRef, "取消");
    const targets = markTargetStepsCancelled(runRef, stepId);
    for (const step of targets) if (step.status === "cancelled") this.controllers.get(step.id)?.ctrl.abort();
    if (!stepId) {
      runRef.budgetPaused = false; runRef.status = "cancelled";
      this.verifyAbort?.abort(); this.closeLaneHandles(); await this.waitForIdle();
      if (this.run !== runRef) return runRef;
      cleanupCancelledRunArtifacts(runRef);
      markUnsatisfiableRunSteps(runRef); runRef.status = "cancelled"; this.persist();
      return runRef;
    }
    this.closeLaneHandles(stepId); await this.waitForStepIdle(stepId);
    if (this.run !== runRef) return runRef;
    cleanupCancelledStepWorktrees(runRef, targets);
    markUnsatisfiableRunSteps(runRef);
    if (findReadySteps(runRef.steps).length > 0 && !this.checkBudgetExceeded()) this.kickSchedule();
    else if (!runRef.steps.some((s) => s.status === "running")) await this.finalizeIfSettled();
    else { runRef.status = projectRunStatus(runRef.steps, runRef.budgetPaused === true); this.persist(); }
    return runRef;
  }

  previewApply(isProjectTrusted?: boolean): ApplyPreviewResult {
    this.refreshIdleRun();
    if (!this.run) throw new Error("当前项目没有可预览的任务计划。");
    return buildRunApplyPreview(this.run, isProjectTrusted ?? this.runtime?.isProjectTrusted ?? false);
  }

  applyChanges(): { ok: boolean; appliedFiles: string[]; unrestorableFiles?: string[]; error?: string } {
    this.refreshIdleRun();
    if (!this.run) return { ok: false, appliedFiles: [], error: "当前项目没有可应用的任务计划。" };
    if (this.activeTasks.size === 0 && isActivelyOwnedElsewhere(this.run)) {
      return { ok: false, appliedFiles: [], error: `当前计划 (${this.run.runId}) 正由另一会话运行或校验中，请稍后再试。` };
    }
    const res = executeRunApply(this.run);
    if (res.ok || this.run.status === "apply_failed") this.persist();
    return res;
  }

  undoLastApply(cwd?: string): RestoreUndoResult {
    this.refreshIdleRun();
    const res = executeRunUndo(this.run, cwd);
    if (res.ok && this.run) this.persist();
    return res;
  }

  async discardRun(): Promise<RunState> {
    this.refreshIdleRun();
    if (!this.run) throw new Error("当前项目没有可放弃的任务计划。");
    if (this.run.status === "applied") throw new Error('改动已写回工作区，如需回退请改用 dag_apply(action="undo")。');
    if (this.run.status === "completed") throw new Error("当前计划为只读或零改动任务，无待放弃的改动。");
    return this.cancelRun();
  }

  private closeLaneHandles(stepId?: string): void {
    if (stepId) {
      const fn = this.laneCancels.get(stepId);
      if (!fn || this.run?.steps.some((s) => s.id !== stepId && s.status === "running" && this.laneCancels.get(s.id) === fn)) return;
      try { void fn(); } catch (err) { void err; }
      return;
    }
    for (const close of new Set(this.laneCancels.values())) try { void close(); } catch (err) { void err; }
  }

  private checkBudgetExceeded(): boolean {
    if (!this.run || !applyBudgetExceededPause(this.run)) return false;
    this.persist(); return true;
  }

  private async advanceAfterStep(run: RunState): Promise<void> {
    if (this.run !== run) return;
    markUnsatisfiableRunSteps(run);
    if (findReadySteps(run.steps).length > 0 && !this.checkBudgetExceeded()) this.kickSchedule();
    else if (!run.steps.some((s) => s.status === "running")) await this.finalizeIfSettled();
  }

  private kickSchedule(): void {
    if (this.scheduling || !this.run || !this.runtime) return;
    this.scheduling = true;
    try {
      markUnsatisfiableRunSteps(this.run);
      const ready = findReadySteps(this.run.steps);
      if (ready.length === 0) { if (!this.run.steps.some((s) => s.status === "running")) void this.finalizeIfSettled(); return; }
      if (this.checkBudgetExceeded()) return;
      if (isLinearPlan(this.run.steps) && ready.length === 1 && this.activeTasks.size === 0) { this.launchLinearLane(); return; }
      for (const step of selectLaunchableSteps(this.run, ready)) {
        for (const sibId of markFirstPassSuperseded(this.run, step)) this.controllers.get(sibId)?.ctrl.abort();
        this.launchSingleStepLane(step);
      }
    } finally { this.scheduling = false; }
  }

  private launchLinearLane(): void {
    const run = this.run!, first = findReadySteps(run.steps)[0];
    if (!first) return;
    first.status = "running"; first.startedAt = first.startedAt ?? Date.now(); this.persist();
    const laneWork = async (lane?: AgentLaneCallbacks): Promise<string> => {
      try {
        let current: StepState | undefined = first;
        while (this.run === run && current && (current.status === "running" || current.status === "pending")) {
          await this.executeStep(current, lane);
          markUnsatisfiableRunSteps(run);
          if ((current.status as StepState["status"]) !== "passed" || !isLinearPlan(run.steps)) break;
          const next = findReadySteps(run.steps)[0];
          if (!next || this.checkBudgetExceeded()) break;
          current = next;
        }
      } finally { await this.advanceAfterStep(run); }
      return formatDeliveryReport(run);
    };
    this.trackLaneTask(first.agent ?? (first.mode === "read" ? "scout" : "task"), run.goal, run.runId, laneWork, run.steps.map((s) => s.id));
  }

  private launchSingleStepLane(step: StepState): void {
    const run = this.run!;
    step.status = "running"; step.startedAt = Date.now(); this.persist();
    const laneWork = async (lane?: AgentLaneCallbacks): Promise<string> => {
      try { if (step.status === "running") await this.executeStep(step, lane); }
      finally { await this.advanceAfterStep(run); }
      return formatStepLaneDelivery(run, step);
    };
    this.trackLaneTask(step.agent ?? (step.mode === "read" ? "scout" : "task"), `${step.title}: ${step.goal}`, step.id, laneWork, [step.id]);
  }

  private bindStepTasks(ids: readonly string[] | undefined, task: Promise<void>, add: boolean): void {
    for (const id of ids ?? []) {
      const set = this.stepTasks.get(id) ?? (add ? new Set<Promise<void>>() : undefined);
      if (!set) continue;
      if (add) { set.add(task); this.stepTasks.set(id, set); } else { set.delete(task); if (set.size === 0) this.stepTasks.delete(id); }
    }
  }

  private trackLaneTask(
    agent: string, assignment: string, label: string,
    work: (lane?: AgentLaneCallbacks) => Promise<string>,
    targetStepIds?: readonly string[],
  ): void {
    const launcher = this.runtime?.launcher;
    const run = this.run;
    let task!: Promise<void>;
    const laneKeys = targetStepIds?.length ? targetStepIds : [label];
    task = (async () => {
      let cancelFn: (() => Promise<void> | void) | undefined;
      try {
        if (launcher) {
          const started = await launcher.launch({ agent, assignment, label }, (lane) => work(lane));
          cancelFn = started.cancel;
          if (cancelFn) for (const k of laneKeys) this.laneCancels.set(k, cancelFn);
          if (run && (this.run !== run || run.status === "paused" || run.status === "cancelled")) {
            try { void cancelFn?.(); } catch (e) { void e; }
          }
          await started.done;
        } else {
          await work(undefined);
        }
      } catch (err) {
        if (run && this.run === run) {
          failRunningSteps(run, err instanceof Error ? err.message : String(err), targetStepIds);
          if (!run.steps.some((s) => s.status === "running")) await this.finalizeIfSettled();
          else this.persist();
        }
      } finally {
        if (cancelFn) for (const k of laneKeys) if (this.laneCancels.get(k) === cancelFn) this.laneCancels.delete(k);
        this.activeTasks.delete(task); this.bindStepTasks(targetStepIds, task, false); this.syncLiveOwner();
      }
    })();
    this.activeTasks.add(task); this.bindStepTasks(targetStepIds, task, true); this.syncLiveOwner();
  }

  private async executeStep(step: StepState, lane?: AgentLaneCallbacks): Promise<void> {
    const run = this.run!, runtime = this.runtime!, token = ++this.tokenSeq, ctrl = new AbortController();
    this.controllers.set(step.id, { token, ctrl });
    const onLaneAbort = () => ctrl.abort();
    lane?.signal.addEventListener("abort", onLaneAbort, { once: true });
    if (lane?.signal.aborted) ctrl.abort();

    step.status = "running"; step.startedAt = step.startedAt ?? Date.now();
    if (lane?.agentHubId) step.agentHubId = lane.agentHubId;
    this.persist();

    try {
      const prep = prepareStepWorkDir(run, step);
      if (!prep.ok) {
        step.status = "failed"; step.conflictFiles = prep.conflictFiles; step.error = prep.error; step.finishedAt = Date.now();
        this.persist(); return;
      }
      await runStepPipeline({ run, runtime, step, workDir: prep.workDir, signal: ctrl.signal, lane, persist: () => this.persist() });
    } catch (err) {
      const curStatus = step.status as StepState["status"];
      if (curStatus !== "paused" && curStatus !== "cancelled" && curStatus !== "skipped") {
        step.status = "failed"; step.error = err instanceof Error ? err.message : String(err); step.finishedAt = Date.now();
        this.persist();
      }
    } finally {
      lane?.signal.removeEventListener("abort", onLaneAbort);
      if (this.controllers.get(step.id)?.token === token) this.controllers.delete(step.id);
    }
  }

  private async finalizeIfSettled(): Promise<void> {
    if (this.finalizing) { await this.finalizing; return; }
    const run = this.run;
    if (!run) return;
    const task = (async () => {
      integrateSettledRun(run);
      this.persist();
      if (this.run !== run || run.status !== "verifying" || !run.candidateCommit || !this.runtime) return;
      const expectedCandidate = run.candidateCommit, expectedRev = run.revision, ctrl = new AbortController();
      this.verifyAbort = ctrl;
      try {
        const check = await verifyIntegratedCandidate(run, { isProjectTrusted: this.runtime.isProjectTrusted, verifyStep: this.runtime.verifyStep, signal: ctrl.signal });
        if (ctrl.signal.aborted || this.run !== run || run.status !== "verifying" || run.candidateCommit !== expectedCandidate || run.revision !== expectedRev) return;
        applyIntegratedVerifyOutcome(run, expectedCandidate, check);
        this.persist();
      } finally { if (this.verifyAbort === ctrl) this.verifyAbort = null; }
    })();
    this.finalizing = task; this.activeTasks.add(task); this.syncLiveOwner();
    try { await task; } finally { this.activeTasks.delete(task); if (this.finalizing === task) this.finalizing = null; this.syncLiveOwner(); }
  }
}

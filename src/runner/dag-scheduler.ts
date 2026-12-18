import { buildDagSteps, findReadySteps, isLinearPlan, isStepActive, MAX_CONCURRENT_LANES, skippedStepOutcome } from "../core/dag-graph.ts";
import { blockingReceipt } from "../core/receipts.ts";
import { restoreSkippedDependents } from "../core/templates.ts";
import type { RunState, StepInput, StepState } from "../core/types.ts";
import type { RestoreUndoResult } from "./fs-diff.ts";
import * as delivery from "./run-delivery.ts";
import * as store from "./run-store.ts";
import { prepareStepWorkDir, runStepPipeline, type AgentLaneCallbacks, type AgentLaneLauncher, type SchedulerRuntime } from "./step-pipeline.ts";
import { cleanupRunWorkspaces, initializeRunWorkspace, probeWorkspace } from "./workspace-driver.ts";
import { inspectGitRepo } from "./worktree.ts";
export type { ApplyPreviewResult, ApprovedApplyTarget } from "./run-delivery.ts";
export { isRunActive, loadActiveRun, runNeedsDeliveryTools, runStateFilePath, type BudgetAnswerOptions } from "./run-store.ts";
export type { AgentLaneCallbacks, AgentLaneLauncher, SchedulerRuntime } from "./step-pipeline.ts";

export interface StartRunInput extends store.StartRunInputBase { runtime: SchedulerRuntime; }
export class DagScheduler {
  private readonly sessionId?: string;
  private run: RunState | null = null;
  private readonly controllers = new Map<string, AbortController>();
  private readonly laneCancels = new Map<string, () => Promise<void> | void>();
  private readonly activeTasks = new Map<Promise<void>, { runningId?: string; laneKeys: readonly string[] }>();
  private runtime: SchedulerRuntime | null = null;
  private scheduling = false;
  private finalizing: Promise<void> | null = null;
  private verifyAbort: AbortController | null = null;

  constructor(sessionId?: string) { this.sessionId = store.normalizeSessionId(sessionId); }
  getRun(): RunState | null { return this.run; }
  hasOwnedActiveRun(): boolean { return this.activeTasks.size > 0 && Boolean(this.run && (this.run.status === "running" || this.run.status === "verifying" || this.run.status === "applying")); }
  hydrate(cwd: string): RunState | null {
    if (this.activeTasks.size > 0 && this.run) return this.run;
    const loaded = store.loadActiveRun(cwd, this.sessionId);
    this.run = loaded ? store.normalizeHydratedRun(loaded) : null;
    return this.run;
  }
  private refreshIdleRun(): void { if (this.activeTasks.size === 0 && this.run) this.hydrate(this.run.cwd); }
  private assertNotOwnedElsewhere(run: RunState, verb: string): void {
    if (this.activeTasks.size === 0 && store.isActivelyOwnedElsewhere(run)) throw new Error(`当前计划 (${run.runId}) 正由另一执行者运行中，无法在当前窗口${verb}。`);
  }
  private syncLiveOwner(): void {
    if (!this.run) return;
    if (this.activeTasks.size > 0) store.LIVE_RUN_OWNERS.add(this.run.runId); else store.LIVE_RUN_OWNERS.delete(this.run.runId);
  }
  async waitForIdle(): Promise<void> { while (this.activeTasks.size) await Promise.allSettled(this.activeTasks.keys()); }
  private async waitForStepIdle(stepId: string): Promise<void> {
    for (const [task, info] of this.activeTasks) if (info.runningId === stepId) await Promise.allSettled([task]);
    if (this.run && !this.run.steps.some((s) => s.status === "running")) await this.waitForIdle();
  }
  private persist(options?: { replaceExisting?: boolean; background?: boolean }): boolean {
    if (!this.run) return false;
    if (this.run.applyMode === "auto" && !this.runtime?.canAutoApply?.(this.run)) this.run.applyMode = "confirm";
    this.run.updatedAt = Date.now();
    try { store.saveActiveRun(this.run, options); this.runtime?.onStateChange?.(this.run); return true; }
    catch (err) { if (options?.background && err instanceof store.StaleRunStateError) { this.yieldStaleOwnership(); return false; } throw err; }
  }
  private yieldStaleOwnership(): void {
    const stale = this.run;
    this.run = null; this.verifyAbort?.abort();
    for (const controller of this.controllers.values()) controller.abort();
    this.closeLaneHandles(); if (stale) store.LIVE_RUN_OWNERS.delete(stale.runId);
  }

  startRun(input: StartRunInput): RunState {
    const steps = buildDagSteps(input.steps, input.runtime.settings.actionRetry);
    const needsWorkspace = steps.some(s => s.mode !== "read");
    const probe = probeWorkspace(input.cwd, input.scopeDir);
    if (!probe.canWrite && (needsWorkspace || input.scopeDir?.trim())) {
      throw new Error(probe.blockReason ?? "无法隔离执行，请切入项目子目录或指定 scopeDir。");
    }
    let prior: RunState | null = null;
    const nextRun = store.withRunLock(probe.root, () => {
      this.hydrate(input.cwd); store.assertCanStartNewRun(this.run); prior = this.run;
      const created = store.createInitialRunState({
        ...input, sessionId: this.sessionId, steps, repoRoot: probe.root, launchCwd: input.launchCwd ?? input.cwd, isGitRepo: probe.isGitRepo,
        scopeDir: probe.scopeRel, settings: input.runtime.settings,
      });
      Object.assign(created, initializeRunWorkspace(probe, created.runId, needsWorkspace));
      try { this.runtime = input.runtime; this.run = created; this.persist({ replaceExisting: true }); }
      catch (err) { this.run = prior; store.cleanupPriorRunArtifacts(created); throw err; }
      return created;
    }, this.sessionId);
    store.cleanupAfterRunStart(prior, nextRun);
    this.kickSchedule();
    return nextRun;
  }

  extendRun(additions: readonly StepInput[], runtime?: SchedulerRuntime, restrictMode?: "confirm", extraHumanPrompts?: readonly string[]): RunState {
    this.refreshIdleRun();
    const run = store.assertRunMutable(this.run, "追加步骤", false);
    this.assertNotOwnedElsewhere(run, "追加步骤");
    if (run.budgetPaused) throw new Error('当前计划因费用上限暂停，请先回答是否继续或停止后再追加步骤。');
    store.appendExtendedSteps(run, additions, extraHumanPrompts, (runtime ?? this.runtime)?.settings.actionRetry);
    if (runtime) this.runtime = runtime;
    if (restrictMode === "confirm") run.applyMode = "confirm";
    this.persist(); this.verifyAbort?.abort(); this.kickSchedule();
    return run;
  }

  private async resolveBudgetPause(runRef: RunState, trimmed: string, options?: store.BudgetAnswerOptions): Promise<RunState> {
    if (options?.budgetDecision === "keep_paused") return runRef;
    if (options?.budgetDecision === "stop" || (!options?.budgetDecision && store.interpretBudgetDecision(trimmed) === "stop")) {
      this.skipActiveSteps(runRef.steps);
      this.closeLaneHandles(); await this.waitForIdle();
      if (store.isRunTerminalOrStale(this.run, runRef) || !runRef.budgetPaused) throw new Error("等待期间计划状态已变更，回答已取消。");
      runRef.budgetPaused = false; runRef.budgetStopped = true; runRef.ownerPid = process.pid;
      await this.finalizeIfSettled();
      return runRef;
    }
    if (options?.budgetDecision !== "continue" || typeof options.newMaxCostUsd !== "number") {
      const nextCap = store.computeSuggestedBudgetCap(runRef);
      throw new Error(`预算已达上限（已用 $${runRef.spentUsd.toFixed(3)} / 上限 $${runRef.maxCostUsd.toFixed(2)}），未收到经核实的加额批准。继续执行必须明确确认新的总预算上限（例如 $${nextCap.toFixed(2)}），或回答停止以保留已完成结果。`);
    }
    await this.waitForIdle();
    if (store.isRunTerminalOrStale(this.run, runRef) || !runRef.budgetPaused) throw new Error("等待期间计划状态已变更，无法继续执行。");
    store.applyBudgetContinue(runRef, options.newMaxCostUsd);
    runRef.ownerPid = process.pid; this.persist(); this.kickSchedule();
    return runRef;
  }

  async answerDecision(stepId: string, answerText: string, runtime?: SchedulerRuntime, options?: store.BudgetAnswerOptions): Promise<RunState> {
    this.refreshIdleRun();
    const runRef = store.assertRunMutable(this.run, "回答拍板");
    if (options?.expectedRunId && (runRef.runId !== options.expectedRunId || (options.expectedRevision !== undefined && (runRef.revision ?? 0) !== options.expectedRevision))) {
      throw new Error("确认期间任务状态或修订已变更，请先查看最新状态。");
    }
    this.assertNotOwnedElsewhere(runRef, "回答拍板");
    if (runtime) this.runtime = runtime;
    const trimmed = answerText.trim();
    if (options?.budgetDecision && (!runRef.budgetPaused || stepId)) throw new Error("预算问题已变化，请先查看最新状态。");
    if (runRef.budgetPaused && !stepId) {
      if (options?.humanPrompts?.length) {
        store.applyUserBrief(runRef, options.humanPrompts);
        this.persist();
      }
      return this.resolveBudgetPause(runRef, trimmed, options);
    }
    const target = store.resolveWaitingDecisionStep(runRef, stepId);
    if (options?.expectedQuestionKey && JSON.stringify([target.id, target.decision]) !== options.expectedQuestionKey) {
      throw new Error("确认期间该步骤问题已变更，请先查看最新状态。");
    }
    const question = target.decision;
    await this.waitForStepIdle(target.id);
    if (store.isRunTerminalOrStale(this.run, runRef) || !question || target.decision !== question) {
      throw new Error("等待期间计划状态已变更，无法应用该拍板。");
    }
    store.applyUserBrief(runRef, options?.humanPrompts);
    const outcome = store.applyStepDecisionAnswer(runRef, target, trimmed, options?.allowActionRetry, options?.reconciliationDecision);
    if (outcome === "cancel_run") { this.persist(); return this.cancelRun(); }
    if (outcome === "cancelled") { await this.settleAfterStepCancel(runRef, [target]); return runRef; }
    this.persist();
    if (outcome === "resumed") this.kickSchedule();
    return runRef;
  }

  private async settleAfterStepCancel(runRef: RunState, cancelled: readonly StepState[]): Promise<void> {
    if (runRef.status === "cancelled") {
      const branches = store.collectRunBranches(runRef);
      delivery.detachCancelledStepWorktrees(cancelled); store.clearRunCandidate(runRef);
      runRef.summary = store.formatDeliveryReport(runRef); this.persist();
      cleanupRunWorkspaces(runRef, branches);
      return;
    }
    const staleWts = delivery.detachCancelledStepWorktrees(cancelled);
    if (runRef.status === "failed" || runRef.status === "completed") runRef.summary = store.formatDeliveryReport(runRef);
    this.persist(); delivery.cleanupStepWorktreeHandles(runRef, staleWts);
    await this.kickSchedule(runRef);
  }
  pauseRun(stepId?: string, interrupted = false): RunState {
    this.refreshIdleRun();
    const run = store.assertRunMutable(this.run, "暂停");
    this.assertNotOwnedElsewhere(run, "暂停");
    if (run.status === "failed") throw new Error("当前计划已处于失败状态，无需暂停（可直接 resume 重试、extend 补修或 cancel 取消）。");
    if (stepId && run.status === "verifying") throw new Error("候选改动正在集成校验中，无法按单个步骤暂停；如需中止请暂停或取消整个计划。");
    const pausingWholeVerify = !stepId && run.status === "verifying", pausedSteps = store.markTargetStepsPaused(run, stepId);
    if (pausedSteps.length === 0 && !pausingWholeVerify) throw new Error("当前计划没有处于运行中或等待中的步骤可暂停。");
    for (const step of pausedSteps) this.controllers.get(step.id)?.abort();
    if (pausingWholeVerify) this.verifyAbort?.abort();
    this.closeLaneHandles(stepId);
    run.status = pausingWholeVerify ? "paused" : store.projectSafeRunStatus(run);
    run.interrupted = !stepId && interrupted && run.status === "paused" ? true : undefined;
    this.persist(); return run;
  }

  async resumeRun(runtime?: SchedulerRuntime, retryFailed = true, stepId?: string, humanPrompts?: readonly string[]): Promise<RunState> {
    this.refreshIdleRun();
    const run = store.assertRunMutable(this.run, "恢复");
    if (run.budgetPaused) throw new Error('当前计划因费用上限暂停，请先征得用户确认并调用 dag_control(action="answer", answer=...) 决定继续或停止。');
    this.assertNotOwnedElsewhere(run, "恢复");
    if (runtime) this.runtime = runtime;
    const toWait = store.resumeTargets(run, retryFailed, stepId);
    if (run.steps.some((s) => s.status === "running")) { for (const s of toWait) await this.waitForStepIdle(s.id); } else await this.waitForIdle();
    if (store.isRunTerminalOrStale(this.run, run) || run.budgetPaused) throw new Error("等待期间计划状态已变更，无法恢复。");
    const activeIds = new Set([...this.controllers.keys(), ...[...this.activeTasks.values()].flatMap(v => v.runningId ? [v.runningId] : [])]);
    const ready = store.resumeTargets(run, retryFailed, stepId).filter(s => toWait.includes(s) && !activeIds.has(s.id));
    if (stepId && !ready.length) throw new Error(`步骤 "${stepId}" 当前不可恢复。`);
    const hasReadyPending = findReadySteps(run.steps).length > 0;
    const expectedHash = delivery.computeRunVerifyConfigHash(run, this.runtime?.isProjectTrusted ?? false);
    const needsCandidateRebuild = store.needsCandidateVerificationOrRebuild(run, expectedHash);
    if (!ready.length && !hasReadyPending && !needsCandidateRebuild) throw new Error("当前计划没有处于暂停或失败状态的步骤可恢复。");
    store.applyUserBrief(run, humanPrompts);
    ready.forEach(store.resumeStep);
    if (stepId) restoreSkippedDependents(run.steps, new Set([stepId]), "paused");
    run.ownerPid = process.pid; run.error = undefined; run.budgetStopped = false; run.interrupted = undefined; run.status = "running";
    if (!ready.length && !hasReadyPending) await this.finalizeIfSettled();
    else { this.persist(); this.kickSchedule(); }
    return run;
  }

  async cancelRun(stepId?: string): Promise<RunState> {
    this.refreshIdleRun();
    const runRef = store.assertCancellableRun(this.run, stepId);
    this.assertNotOwnedElsewhere(runRef, "取消");
    const changed = store.markTargetStepsCancelled(runRef, stepId);
    for (const step of changed) this.controllers.get(step.id)?.abort();
    if (!stepId) {
      runRef.budgetPaused = false; runRef.interrupted = undefined; runRef.status = "cancelled";
      this.verifyAbort?.abort();
    }
    this.closeLaneHandles(stepId);
    if (stepId) await this.waitForStepIdle(stepId);
    else await this.waitForIdle();
    if (this.run !== runRef) return runRef;
    store.markUnsatisfiableRunSteps(runRef);
    runRef.status = stepId ? store.projectSafeRunStatus(runRef) : "cancelled";
    await this.settleAfterStepCancel(runRef, changed);
    return runRef;
  }

  previewApply(isProjectTrusted?: boolean): delivery.ApplyPreviewResult {
    this.refreshIdleRun();
    if (!this.run) throw new Error("当前项目没有可预览的任务计划。");
    return delivery.buildRunApplyPreview(this.run, isProjectTrusted ?? this.runtime?.isProjectTrusted ?? false);
  }
  applyChanges(isProjectTrusted: boolean | undefined, approved: delivery.ApprovedApplyTarget): { ok: boolean; appliedFiles: string[]; unrestorableFiles?: string[]; error?: string } {
    if (!delivery.isValidApprovedTarget(approved)) return { ok: false, appliedFiles: [], error: "写回已拦截：缺少有效的写回批准对象，禁止未经确认直接写回。" };
    this.refreshIdleRun();
    if (!this.run) return { ok: false, appliedFiles: [], error: "当前项目没有可应用的任务计划。" };
    return store.withRunLock(this.run.cwd, () => {
      this.refreshIdleRun();
      const cur = this.run;
      if (!cur) return { ok: false, appliedFiles: [], error: "当前项目没有可应用的任务计划。" };
      if (this.activeTasks.size === 0 && store.isActivelyOwnedElsewhere(cur)) return { ok: false, appliedFiles: [], error: `当前计划 (${cur.runId}) 正由另一会话运行或校验中，请稍后再试。` };
      const res = delivery.executeRunApply(cur, isProjectTrusted ?? this.runtime?.isProjectTrusted ?? false, () => { this.persist(); }, approved);
      if (res.ok || cur.status === "apply_failed") this.persist();
      return res;
    });
  }
  undoLastApply(cwd?: string): RestoreUndoResult {
    const lockRoot = this.run?.cwd ?? inspectGitRepo(cwd ?? process.cwd()).root;
    return store.withRunLock(lockRoot, () => {
      if (this.activeTasks.size === 0 && !this.run && cwd) this.hydrate(cwd); else this.refreshIdleRun();
      const res = delivery.executeRunUndo(this.run, cwd);
      if (res.ok && this.run) this.persist();
      return res;
    });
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
  private skipActiveSteps(steps: readonly StepState[]): void {
    for (const step of steps) {
      if (!isStepActive(step)) continue;
      Object.assign(step, skippedStepOutcome(step, Date.now()));
      this.controllers.get(step.id)?.abort();
    }
  }
  private readySteps(run: RunState): StepState[] {
    store.markUnsatisfiableRunSteps(run);
    const ready = findReadySteps(run.steps).filter(step => {
      const blocker = blockingReceipt(run.steps, step);
      return !blocker || !this.controllers.has(blocker.id);
    });
    if (!ready.length || !store.applyBudgetExceededPause(run)) return ready;
    this.persist({ background: true });
    return [];
  }
  private kickSchedule(run = this.run): void | Promise<void> {
    if (this.scheduling || !run || this.run !== run || !this.runtime) return;
    this.scheduling = true;
    try {
      const ready = this.readySteps(run);
      if (ready.length) {
        const running = run.steps.filter((s) => s.status === "running").length;
        const availableSlots = Math.max(0, MAX_CONCURRENT_LANES - running);
        if (availableSlots === 0) return;
        const linear = this.activeTasks.size === 0 && running === 0 && ready.length === 1 && isLinearPlan(run.steps);
        for (const step of ready.slice(0, availableSlots)) {
          if (step.status === "pending" && this.run === run) this.launchLane(run, step, linear);
        }
        return;
      }
    } finally { this.scheduling = false; }
    return this.finalizeIfSettled();
  }

  private launchLane(run: RunState, first: StepState, linear: boolean): void {
    first.status = "running";
    if (!linear || !first.startedAt) first.startedAt = Date.now();
    if (!this.persist({ background: true })) return;
    const laneWork = async (lane?: AgentLaneCallbacks): Promise<string> => {
      let current: StepState | undefined = first.status === "running" ? first : undefined;
      try {
        while (this.run === run && current) {
          await this.executeStep(current, lane);
          if (!linear || current.status !== "passed" || !isLinearPlan(run.steps)) break;
          current = this.readySteps(run)[0];
        }
      } finally { if (this.run === run) await this.kickSchedule(run); }
      return linear ? store.formatDeliveryReport(run) : store.formatStepLaneDelivery(run, first);
    };
    const agent = first.agent ?? (first.mode === "read" ? "scout" : first.mode === "check" ? "reviewer" : "task");
    if (linear) this.trackLaneTask(agent, run.goal, run.runId, laneWork, run.steps.map(s => s.id));
    else this.trackLaneTask(agent, `${first.title}: ${first.goal}`, first.id, laneWork, [first.id]);
  }

  private trackLaneTask(
    agent: string, assignment: string, label: string, work: (lane?: AgentLaneCallbacks) => Promise<string>, laneKeys: readonly string[],
  ): void {
    const launcher = this.runtime?.launcher, run = this.run;
    let task!: Promise<void>;
    task = (async () => {
      let cancelFn: (() => Promise<void> | void) | undefined;
      try {
        if (launcher) {
          const started = await launcher.launch({ agent, assignment, label }, work);
          if (started.id && run && this.run === run) for (const st of run.steps) if (laneKeys.includes(st.id) && !st.agentHubId) st.agentHubId = started.id;
          cancelFn = started.cancel;
          if (cancelFn) for (const k of laneKeys) this.laneCancels.set(k, cancelFn);
          if (run && (this.run !== run || run.status === "paused" || run.status === "cancelled")) { try { void cancelFn?.(); } catch (e) { void e; } }
          await started.done;
        } else await work(undefined);
      } catch (err) {
        if (err instanceof store.StaleRunStateError) { this.yieldStaleOwnership(); return; }
        if (run && this.run === run) {
          store.failRunningSteps(run, err instanceof Error ? err.message : String(err), laneKeys);
          this.persist({ background: true }); await this.kickSchedule(run);
        }
      } finally {
        if (cancelFn) for (const k of laneKeys) if (this.laneCancels.get(k) === cancelFn) this.laneCancels.delete(k);
        this.activeTasks.delete(task); this.syncLiveOwner();
      }
    })();
    this.activeTasks.set(task, { runningId: laneKeys[0], laneKeys });
    this.syncLiveOwner();
  }

  private async executeStep(step: StepState, lane?: AgentLaneCallbacks): Promise<void> {
    const run = this.run!, runtime = this.runtime!, ctrl = new AbortController();
    this.controllers.set(step.id, ctrl);
    for (const info of this.activeTasks.values()) if (info.laneKeys.includes(step.id)) info.runningId = step.id;
    const signal = lane ? AbortSignal.any([lane.signal, ctrl.signal]) : ctrl.signal;
    step.status = "running"; step.startedAt = step.startedAt ?? Date.now();
    if (lane?.agentHubId) step.agentHubId = lane.agentHubId;
    try {
      if (!this.persist({ background: true })) return;
      const prep = prepareStepWorkDir(run, step);
      if (!prep.ok) { step.status = "failed"; step.conflictFiles = prep.conflictFiles; step.error = prep.error; step.finishedAt = Date.now(); this.persist({ background: true }); return; }
      await runStepPipeline({ run, runtime, step, workDir: prep.workDir, signal, lane, persist: () => { this.persist({ background: true }); } });
    } catch (err) {
      if (err instanceof store.StaleRunStateError) { this.yieldStaleOwnership(); return; }
      const st = step.status as StepState["status"];
      if (st !== "paused" && st !== "cancelled" && st !== "skipped") { step.status = "failed"; step.error = err instanceof Error ? err.message : String(err); step.finishedAt = Date.now(); this.persist({ background: true }); }
    } finally {
      if (this.controllers.get(step.id) === ctrl) this.controllers.delete(step.id);
      for (const info of this.activeTasks.values()) if (info.runningId === step.id) info.runningId = undefined;
    }
  }

  private async finalizeIfSettled(): Promise<void> {
    while (this.finalizing) await this.finalizing;
    const run = this.run;
    if (!run || run.steps.some((s) => s.status === "running")) return;
    if (["paused", "applied", "apply_failed", "cancelled", "completed", "failed"].includes(run.status)) return;
    if (run.steps.some((s) => s.status === "pending")) {
      const next = store.projectSafeRunStatus(run);
      if ((next === "waiting_decision" || next === "paused") && run.status !== next) { run.status = next; this.persist({ background: true }); }
      return;
    }
    const expectedHash = delivery.computeRunVerifyConfigHash(run, this.runtime?.isProjectTrusted ?? false);
    if (run.status === "ready_to_apply" && store.isCandidateVerified(run, expectedHash)) return;
    const task = this.runIntegrateAndVerify(run);
    this.finalizing = task; this.activeTasks.set(task, { laneKeys: [] }); this.syncLiveOwner();
    try { await task; } finally { this.activeTasks.delete(task); if (this.finalizing === task) this.finalizing = null; this.syncLiveOwner(); }
  }

  private async runIntegrateAndVerify(run: RunState): Promise<void> {
    await Promise.resolve(); const isTrusted = this.runtime?.isProjectTrusted ?? false;
    delivery.integrateSettledRun(run, isTrusted);
    if (!this.persist({ background: true }) || this.run !== run) return;
    if (run.status === "verifying" && run.candidateCommit && this.runtime) {
      const expectedCandidate = run.candidateCommit, expectedRev = run.revision, ctrl = new AbortController();
      this.verifyAbort = ctrl;
      try {
        const check = await delivery.verifyIntegratedCandidate(run, { ...this.runtime, signal: ctrl.signal });
        if (ctrl.signal.aborted || this.run !== run || run.status !== "verifying" || run.candidateCommit !== expectedCandidate || run.revision !== expectedRev) return;
        delivery.applyIntegratedVerifyOutcome(run, expectedCandidate, check, isTrusted);
        if (!this.persist({ background: true }) || this.run !== run) return;
      } finally { if (this.verifyAbort === ctrl) this.verifyAbort = null; }
    }
    if (run.status === "ready_to_apply" && run.applyMode === "auto") {
      delivery.tryAutoApplyCandidate(run, isTrusted, () => { this.persist({ background: true }); }, () => this.run === run && !!this.runtime?.canAutoApply?.(run));
    }
  }
}

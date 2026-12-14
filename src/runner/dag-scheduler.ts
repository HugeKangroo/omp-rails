import { randomUUID } from "node:crypto";
import { buildDagSteps, extendDagSteps, findReadySteps, isLinearPlan } from "../core/dag-graph.ts";
import type { ApplyMode, RunState, StepInput, StepState, TemplateName } from "../core/types.ts";
import type { RestoreUndoResult } from "./fs-diff.ts";
import * as delivery from "./run-delivery.ts";
import * as store from "./run-store.ts";
import { prepareStepWorkDir, runStepPipeline, type AgentLaneCallbacks, type AgentLaneLauncher, type SchedulerRuntime } from "./step-pipeline.ts";
import { cleanupRunWorkspaces, ensureRunWorkspaceBaseline, initializeRunWorkspace, probeWorkspace } from "./workspace-driver.ts";

import { inspectGitRepo } from "./worktree.ts";
export type { ApplyPreviewResult, ApprovedApplyTarget } from "./run-delivery.ts";
export { isRunActive, loadActiveRun, runNeedsDeliveryTools, runStateFilePath } from "./run-store.ts";
export type { AgentLaneCallbacks, AgentLaneLauncher, SchedulerRuntime } from "./step-pipeline.ts";

export interface BudgetAnswerOptions { budgetDecision?: "stop" | "continue" | "keep_paused"; newMaxCostUsd?: number; expectedRunId?: string; expectedRevision?: number; allowActionRetry?: boolean; }

export interface StartRunInput {
  cwd: string; launchCwd?: string; scopeDir?: string; goal: string; context?: string;
  acceptance?: readonly string[]; verify?: readonly string[]; template?: TemplateName; humanPrompts?: readonly string[];
  applyMode?: ApplyMode; authorizedSensitive?: readonly string[]; steps: StepInput[]; runtime: SchedulerRuntime;
}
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
  hasOwnedActiveRun(): boolean { return this.activeTasks.size > 0 && Boolean(this.run && (this.run.status === "running" || this.run.status === "verifying" || this.run.status === "applying")); }
  hydrate(cwd: string): RunState | null {
    if (this.activeTasks.size > 0 && this.run) return this.run;
    const loaded = store.loadActiveRun(cwd);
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
  async waitForIdle(): Promise<void> { while (this.activeTasks.size > 0) await Promise.allSettled([...this.activeTasks]); }
  private async waitForStepIdle(stepId: string): Promise<void> {
    while ((this.stepTasks.get(stepId)?.size ?? 0) > 0) await Promise.allSettled([...(this.stepTasks.get(stepId) ?? [])]);
    if (this.run && !this.run.steps.some((s) => s.status === "running")) await this.waitForIdle();
  }
  private persist(options?: { replaceExisting?: boolean; background?: boolean }): boolean {
    if (!this.run) return false;
    this.run.updatedAt = Date.now();
    try { store.saveActiveRun(this.run, options); this.runtime?.onStateChange?.(this.run); return true; }
    catch (err) { if (options?.background && err instanceof store.StaleRunStateError) { this.yieldStaleOwnership(); return false; } throw err; }
  }
  private yieldStaleOwnership(): void {
    const stale = this.run;
    this.run = null; this.verifyAbort?.abort();
    for (const c of this.controllers.values()) c.ctrl.abort();
    this.closeLaneHandles(); if (stale) store.LIVE_RUN_OWNERS.delete(stale.runId);
  }

  startRun(input: StartRunInput): RunState {
    const needsWrite = input.steps.some((s) => s.mode === "write");
    buildDagSteps(input.steps);
    const probe = probeWorkspace(input.cwd, input.scopeDir);
    if (needsWrite && !probe.canWrite) throw new Error(probe.blockReason ?? "当前目录暂不可启用本地隔离写，请切入具体任务子目录或传入 scopeDir。");
    if (input.scopeDir?.trim() && !probe.scopeRel) throw new Error(probe.blockReason ?? `scopeDir "${input.scopeDir}" 无效。`);
    let prior: RunState | null = null;
    const nextRun = store.withRunLock(probe.root, () => {
      this.hydrate(input.cwd); store.assertCanStartNewRun(this.run); prior = this.run;
      const runId = `run-${randomUUID().slice(0, 8)}`, ws = initializeRunWorkspace(probe, runId, needsWrite);
      const created = store.createInitialRunState({
        runId, repoRoot: probe.root, launchCwd: input.launchCwd ?? input.cwd, isGitRepo: probe.isGitRepo,
        scopeDir: probe.scopeRel, ...ws, applyMode: input.applyMode, authorizedSensitive: input.authorizedSensitive, humanPrompts: input.humanPrompts,
        goal: input.goal, context: input.context, acceptance: input.acceptance, verify: input.verify,
        template: input.template, steps: input.steps, settings: input.runtime.settings,
      });
      try { this.runtime = input.runtime; this.run = created; this.persist({ replaceExisting: true }); }
      catch (err) { this.run = prior; store.cleanupPriorRunArtifacts(created); throw err; }
      return created;
    });
    store.cleanupPriorRunArtifacts(prior); this.kickSchedule(); return nextRun;
  }

  extendRun(additions: readonly StepInput[], runtime?: SchedulerRuntime, extraAuthorizedSensitive?: readonly string[], extraHumanPrompts?: readonly string[]): RunState {
    this.refreshIdleRun();
    const run = store.assertRunMutable(this.run, "追加步骤", false);
    this.assertNotOwnedElsewhere(run, "追加步骤");
    if (run.budgetPaused) throw new Error('当前计划因费用上限暂停，请先回答是否继续或停止后再追加步骤。');
    extendDagSteps(run.steps, additions);
    if (additions.some((s) => s.mode === "write")) ensureRunWorkspaceBaseline(run);
    if (runtime) this.runtime = runtime;
    if (extraAuthorizedSensitive?.length) run.authorizedSensitive = [...new Set([...(run.authorizedSensitive ?? []), ...extraAuthorizedSensitive])];
    store.appendExtendedSteps(run, additions, extraHumanPrompts);
    this.persist(); this.verifyAbort?.abort(); this.kickSchedule();
    return run;
  }

  private async resolveBudgetPause(runRef: RunState, trimmed: string, options?: BudgetAnswerOptions): Promise<RunState> {
    if (options?.budgetDecision === "keep_paused") return runRef;
    if (options?.budgetDecision === "stop" || (!options?.budgetDecision && store.isStopAnswer(trimmed))) {
      for (const s of runRef.steps) if (s.status === "running") { s.status = "skipped"; s.finishedAt = Date.now(); this.controllers.get(s.id)?.ctrl.abort(); }
      this.closeLaneHandles(); await this.waitForIdle();
      if (store.isRunTerminalOrStale(this.run, runRef) || !runRef.budgetPaused) throw new Error("等待期间计划状态已变更，回答已取消。");
      runRef.budgetPaused = false; runRef.budgetStopped = true; store.markBudgetStoppedSteps(runRef); runRef.ownerPid = process.pid;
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

  async answerDecision(stepId: string, answerText: string, runtime?: SchedulerRuntime, options?: BudgetAnswerOptions): Promise<RunState> {
    this.refreshIdleRun();
    const runRef = store.assertRunMutable(this.run, "回答拍板");
    if (options?.expectedRunId && (runRef.runId !== options.expectedRunId || (options.expectedRevision !== undefined && (runRef.revision ?? 0) !== options.expectedRevision))) {
      throw new Error("确认期间任务状态或修订已变更，请先查看最新状态。");
    }
    this.assertNotOwnedElsewhere(runRef, "回答拍板");
    if (runtime) this.runtime = runtime;
    const trimmed = answerText.trim();
    const explicitTarget = stepId ? runRef.steps.find((s) => s.id === stepId && s.status === "waiting_decision") : undefined;
    if (runRef.budgetPaused && !explicitTarget) return this.resolveBudgetPause(runRef, trimmed, options);
    const target = explicitTarget ?? store.resolveWaitingDecisionStep(runRef, stepId);
    await this.waitForStepIdle(target.id);
    if (store.isRunTerminalOrStale(this.run, runRef) || target.status !== "waiting_decision") throw new Error("等待期间计划状态已变更，无法应用该拍板。");
    const outcome = store.applyStepDecisionAnswer(runRef, target, trimmed, options?.allowActionRetry);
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
      delivery.cleanupCancelledRunArtifacts(runRef, branches);
      return;
    }
    const staleWts = delivery.detachCancelledStepWorktrees(cancelled);
    if (runRef.status === "failed" || runRef.status === "completed") runRef.summary = store.formatDeliveryReport(runRef);
    this.persist(); delivery.cleanupStepWorktreeHandles(runRef, staleWts);
    await this.advanceAfterStep(runRef);
  }
  pauseRun(stepId?: string): RunState {
    this.refreshIdleRun();
    const run = store.assertRunMutable(this.run, "暂停");
    this.assertNotOwnedElsewhere(run, "暂停");
    if (run.status === "failed") throw new Error("当前计划已处于失败状态，无需暂停（可直接 resume 重试、extend 补修或 cancel 取消）。");
    if (stepId && run.status === "verifying") throw new Error("候选改动正在集成校验中，无法按单个步骤暂停；如需中止请暂停或取消整个计划。");
    const pausingWholeVerify = !stepId && run.status === "verifying", pausedSteps = store.markTargetStepsPaused(run, stepId);
    if (pausedSteps.length === 0 && !pausingWholeVerify) throw new Error("当前计划没有处于运行中或等待中的步骤可暂停。");
    for (const step of pausedSteps) this.controllers.get(step.id)?.ctrl.abort();
    if (pausingWholeVerify) this.verifyAbort?.abort();
    this.closeLaneHandles(stepId);
    run.status = pausingWholeVerify ? "paused" : store.projectSafeRunStatus(run);
    this.persist(); return run;
  }

  async resumeRun(runtime?: SchedulerRuntime, retryFailed = true): Promise<RunState> {
    this.refreshIdleRun();
    const run = store.assertRunMutable(this.run, "恢复");
    if (run.budgetPaused) throw new Error('当前计划因费用上限暂停，请先征得用户确认并调用 dag_control(action="answer", answer=...) 决定继续或停止。');
    this.assertNotOwnedElsewhere(run, "恢复");
    if (runtime) this.runtime = runtime;
    const toWait = run.steps.filter((s) => s.status === "paused" || (retryFailed && (s.status === "failed" || s.status === "skipped")));
    if (run.steps.some((s) => s.status === "running")) { for (const s of toWait) await this.waitForStepIdle(s.id); } else await this.waitForIdle();
    if (store.isRunTerminalOrStale(this.run, run) || run.budgetPaused) throw new Error("等待期间计划状态已变更，无法恢复。");
    const reactivated = store.reactivateStepsForResume(run, retryFailed, new Set([...this.controllers.keys(), ...this.stepTasks.keys()]));
    const hasReadyPending = findReadySteps(run.steps).length > 0;
    const expectedHash = delivery.computeRunVerifyConfigHash(run, this.runtime?.isProjectTrusted ?? false);
    const needsCandidateRebuild = store.needsCandidateVerificationOrRebuild(run, expectedHash);
    if (reactivated === 0 && !hasReadyPending && !needsCandidateRebuild) throw new Error("当前计划没有处于暂停或失败状态的步骤可恢复。");
    run.ownerPid = process.pid; run.error = undefined; run.budgetStopped = false;
    if (reactivated === 0 && !hasReadyPending && needsCandidateRebuild) { run.status = "paused"; await this.finalizeIfSettled(); return run; }
    run.status = "running"; this.persist(); this.kickSchedule();
    return run;
  }

  async cancelRun(stepId?: string): Promise<RunState> {
    this.refreshIdleRun();
    const runRef = store.assertCancellableRun(this.run, stepId);
    this.assertNotOwnedElsewhere(runRef, "取消");
    const changed = store.markTargetStepsCancelled(runRef, stepId);
    for (const step of changed) this.controllers.get(step.id)?.ctrl.abort();
    if (!stepId) {
      runRef.budgetPaused = false; runRef.status = "cancelled";
      this.verifyAbort?.abort(); this.closeLaneHandles(); await this.waitForIdle();
      if (this.run !== runRef) return runRef;
      store.markUnsatisfiableRunSteps(runRef); runRef.status = "cancelled";
      await this.settleAfterStepCancel(runRef, changed);
      return runRef;
    }
    this.closeLaneHandles(stepId); await this.waitForStepIdle(stepId);
    if (this.run !== runRef) return runRef;
    store.markUnsatisfiableRunSteps(runRef); runRef.status = store.projectSafeRunStatus(runRef);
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
  private checkBudgetExceeded(): boolean {
    if (!this.run || !store.applyBudgetExceededPause(this.run)) return false;
    this.persist({ background: true }); return true;
  }
  private async advanceAfterStep(run: RunState): Promise<void> {
    if (this.run !== run) return;
    store.markUnsatisfiableRunSteps(run);
    if (findReadySteps(run.steps).length > 0 && !this.checkBudgetExceeded()) this.kickSchedule();
    else if (!run.steps.some((s) => s.status === "running")) await this.finalizeIfSettled();
  }

  private kickSchedule(): void {
    if (this.scheduling || !this.run || !this.runtime) return;
    this.scheduling = true;
    try {
      store.markUnsatisfiableRunSteps(this.run);
      const ready = findReadySteps(this.run.steps);
      if (ready.length === 0) { if (!this.run.steps.some((s) => s.status === "running")) void this.finalizeIfSettled(); return; }
      if (this.checkBudgetExceeded()) return;
      if (isLinearPlan(this.run.steps) && ready.length === 1 && this.activeTasks.size === 0) { this.launchLinearLane(); return; }
      for (const step of store.selectLaunchableSteps(this.run, ready)) {
        for (const sibId of store.markFirstPassSuperseded(this.run, step)) this.controllers.get(sibId)?.ctrl.abort();
        this.launchSingleStepLane(step);
      }
    } finally { this.scheduling = false; }
  }

  private launchLinearLane(): void {
    const run = this.run!, first = findReadySteps(run.steps)[0];
    if (!first) return;
    first.status = "running"; first.startedAt = first.startedAt ?? Date.now();
    if (!this.persist({ background: true })) return;
    const laneWork = async (lane?: AgentLaneCallbacks): Promise<string> => {
      try {
        let current: StepState | undefined = first;
        while (this.run === run && current && (current.status === "running" || current.status === "pending")) {
          await this.executeStep(current, lane);
          store.markUnsatisfiableRunSteps(run);
          if ((current.status as StepState["status"]) !== "passed" || !isLinearPlan(run.steps)) break;
          const next = findReadySteps(run.steps)[0];
          if (!next || this.checkBudgetExceeded()) break;
          current = next;
        }
      } finally { await this.advanceAfterStep(run); }
      return store.formatDeliveryReport(run);
    };
    this.trackLaneTask(first.agent ?? (first.mode === "read" ? "scout" : "task"), run.goal, run.runId, laneWork, run.steps.map((s) => s.id));
  }

  private launchSingleStepLane(step: StepState): void {
    const run = this.run!;
    step.status = "running"; step.startedAt = Date.now();
    if (!this.persist({ background: true })) return;
    const laneWork = async (lane?: AgentLaneCallbacks): Promise<string> => {
      try { if (step.status === "running") await this.executeStep(step, lane); }
      finally { await this.advanceAfterStep(run); }
      return store.formatStepLaneDelivery(run, step);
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
    agent: string, assignment: string, label: string, work: (lane?: AgentLaneCallbacks) => Promise<string>, targetStepIds?: readonly string[],
  ): void {
    const launcher = this.runtime?.launcher, run = this.run, laneKeys = targetStepIds?.length ? targetStepIds : [label];
    let task!: Promise<void>;
    task = (async () => {
      let cancelFn: (() => Promise<void> | void) | undefined;
      try {
        if (launcher) {
          const started = await launcher.launch({ agent, assignment, label }, (lane) => work(lane));
          if (started.id && run && this.run === run) for (const st of run.steps) if (laneKeys.includes(st.id) && !st.agentHubId) st.agentHubId = started.id;
          cancelFn = started.cancel;
          if (cancelFn) for (const k of laneKeys) this.laneCancels.set(k, cancelFn);
          if (run && (this.run !== run || run.status === "paused" || run.status === "cancelled")) { try { void cancelFn?.(); } catch (e) { void e; } }
          await started.done;
        } else await work(undefined);
      } catch (err) {
        if (err instanceof store.StaleRunStateError) { this.yieldStaleOwnership(); return; }
        if (run && this.run === run) {
          store.failRunningSteps(run, err instanceof Error ? err.message : String(err), targetStepIds);
          this.persist({ background: true }); await this.advanceAfterStep(run);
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
    if (!this.persist({ background: true })) return;
    try {
      const prep = prepareStepWorkDir(run, step);
      if (!prep.ok) { step.status = "failed"; step.conflictFiles = prep.conflictFiles; step.error = prep.error; step.finishedAt = Date.now(); this.persist({ background: true }); return; }
      await runStepPipeline({ run, runtime, step, workDir: prep.workDir, signal: ctrl.signal, lane, persist: () => { this.persist({ background: true }); } });
    } catch (err) {
      if (err instanceof store.StaleRunStateError) { this.yieldStaleOwnership(); return; }
      const st = step.status as StepState["status"];
      if (st !== "paused" && st !== "cancelled" && st !== "skipped") { step.status = "failed"; step.error = err instanceof Error ? err.message : String(err); step.finishedAt = Date.now(); this.persist({ background: true }); }
    } finally {
      lane?.signal.removeEventListener("abort", onLaneAbort);
      if (this.controllers.get(step.id)?.token === token) this.controllers.delete(step.id);
    }
  }

  private async finalizeIfSettled(): Promise<void> {
    while (this.finalizing) await this.finalizing;
    const run = this.run;
    if (!run || run.steps.some((s) => s.status === "running")) return;
    if (["applied", "apply_failed", "cancelled", "completed", "failed"].includes(run.status)) return;
    if (run.steps.some((s) => s.status === "pending")) {
      const next = store.projectSafeRunStatus(run);
      if ((next === "waiting_decision" || next === "paused") && run.status !== next) { run.status = next; this.persist({ background: true }); }
      return;
    }
    const expectedHash = delivery.computeRunVerifyConfigHash(run, this.runtime?.isProjectTrusted ?? false);
    if (run.status === "ready_to_apply" && store.isCandidateVerified(run, expectedHash)) return;
    const task = this.runIntegrateAndVerify(run);
    this.finalizing = task; this.activeTasks.add(task); this.syncLiveOwner();
    try { await task; } finally { this.activeTasks.delete(task); if (this.finalizing === task) this.finalizing = null; this.syncLiveOwner(); }
  }

  private async runIntegrateAndVerify(run: RunState): Promise<void> {
    const isTrusted = this.runtime?.isProjectTrusted ?? false;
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
      delivery.tryAutoApplyCandidate(run, isTrusted, () => { this.persist({ background: true }); }, () => this.run === run);
    }
  }
}

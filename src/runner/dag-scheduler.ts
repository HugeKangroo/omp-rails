import { buildDagSteps, findReadySteps, isAwaitingWinnerSelect, isLinearPlan, stepNeedsIsolation } from "../core/dag-graph.ts";
import { agentRequestsIsolation } from "../core/flow-loader.ts";
import { normalizeSessionId } from "../core/paths.ts";
import { resolveRunLaneCap } from "../core/resource-pool.ts";
import { blockingReceipt } from "../core/receipts.ts";
import { restoreSkippedDependents } from "../core/templates.ts";
import { errText, type RunState, type StepInput, type StepState } from "../core/types.ts";
import type { RestoreUndoResult } from "./fs-diff.ts";
import { applyUserBrief } from "./reports.ts";
import * as delivery from "./run-delivery.ts";
import * as lock from "./run-lock.ts";
import * as store from "./run-store.ts";
import { computeRunVerifyConfigHash, tryRebaseCandidateOntoLiveWorkspace } from "./run-verify.ts";
import { prepareStepWorkDir, runStepPipeline } from "./step-pipeline.ts";
import { StepSteerRegistry, type AgentLaneCallbacks, type LaneIncomingMessage, type SchedulerRuntime, type SteerStepOptions, type SteerStepResult } from "./step-verify.ts";
import { initializeRunWorkspace, probeWorkspace } from "./workspace-driver.ts";
import { inspectGitRepo } from "./worktree.ts";
export type { ApprovedApplyTarget } from "./run-delivery.ts";
export { loadActiveRun, runStateFilePath } from "./run-lock.ts";
export type { SchedulerRuntime };
export interface StartRunInput extends store.StartRunInputBase { runtime: SchedulerRuntime; priorRuns?: readonly RunState[]; evictRunIds?: readonly string[]; }
export interface SchedulerPoolHooks {
  multiSlot?: boolean; allocateSlots: (run: RunState, runningInRun: number, runCap: number) => number;
  onSlotReleased: () => void; disambiguateLabel?: (stepId: string, runId: string) => string;
  activeSessionLanes?: () => number;
}
export class DagScheduler {
  private readonly sessionId?: string; private readonly poolHooks?: SchedulerPoolHooks;
  private run: RunState | null = null;
  private readonly controllers = new Map<string, AbortController>();
  private readonly laneCancels = new Map<string, () => Promise<void> | void>();
  private readonly activeTasks = new Map<Promise<void>, { runningId?: string; laneKeys: readonly string[] }>();
  private readonly steers = new StepSteerRegistry();
  private runtime: SchedulerRuntime | null = null; private scheduling = false;
  private finalizing: Promise<void> | null = null; private verifyAbort: AbortController | null = null; private mutating = 0;
  constructor(sessionId?: string, poolHooks?: SchedulerPoolHooks) { this.sessionId = normalizeSessionId(sessionId); this.poolHooks = poolHooks; }
  getRun(): RunState | null { return this.run; }
  getRuntime(): SchedulerRuntime | null { return this.runtime; }
  bindRun(run: RunState): void { if (!this.activeTasks.size && !this.mutating) this.run = run; }
  runningStepCount(): number { return this.run ? this.run.steps.filter((s) => s.status === "running").length : 0; }
  hasReadyWork(): boolean { return Boolean(this.run?.status === "running" && this.readySteps(this.run).length); }
  wakeSchedule(): void { if (this.run?.status === "running") void this.kickSchedule(this.run); }
  hasOwnedActiveRun(): boolean { return this.mutating > 0 || (this.activeTasks.size > 0 && Boolean(this.run && ["running", "verifying", "applying"].includes(this.run.status))); }
  hydrate(cwd: string): RunState | null {
    if ((this.activeTasks.size || this.mutating) && this.run) return this.run;
    const loaded = this.poolHooks?.multiSlot && this.run ? lock.loadSessionRunById(cwd, this.run.runId, this.sessionId) : lock.loadActiveRun(cwd, this.sessionId);
    return (this.run = loaded ? store.normalizeHydratedRun(loaded) : null);
  }
  private refreshIdleRun(): void { if (this.activeTasks.size === 0 && !this.mutating && this.run) this.hydrate(this.run.cwd); }
  private assertNotOwnedElsewhere(run: RunState, verb: string): void {
    if (this.activeTasks.size === 0 && lock.isActivelyOwnedElsewhere(run)) throw new Error(`当前计划 (${run.runId}) 正由另一执行者运行中，无法在当前窗口${verb}。`);
  }
  private prepareMutableRun(verb: string, options: { blockCompleted?: boolean; allowApplyFailed?: boolean } | boolean = true): RunState {
    this.refreshIdleRun();
    const run = store.assertRunMutable(this.run, verb, options);
    this.assertNotOwnedElsewhere(run, verb);
    return run;
  }
  private syncLiveOwner(): void {
    if (!this.run) return;
    if (this.activeTasks.size > 0) lock.LIVE_RUN_OWNERS.add(this.run.runId); else lock.LIVE_RUN_OWNERS.delete(this.run.runId);
  }
  async waitForIdle(): Promise<void> { while (this.activeTasks.size) await Promise.allSettled(this.activeTasks.keys()); }
  private async waitForStepIdle(stepId: string): Promise<void> {
    for (const [task, info] of this.activeTasks) if (info.runningId === stepId) await Promise.allSettled([task]);
    if (this.run && !this.run.steps.some((s) => s.status === "running")) await this.waitForIdle();
  }
  private persist(options?: { replaceExisting?: boolean; background?: boolean; evictRunIds?: readonly string[] }): boolean {
    if (!this.run) return false;
    if (this.run.applyMode === "auto" && !this.runtime?.canAutoApply?.(this.run)) this.run.applyMode = "confirm";
    this.run.updatedAt = Date.now();
    const saveOpts = this.poolHooks?.multiSlot ? { ...options, multiSlot: true } : options;
    try { lock.saveSessionRun(this.run, saveOpts); this.runtime?.onStateChange?.(this.run); return true; }
    catch (err) { if (options?.background && err instanceof lock.StaleRunStateError) { this.yieldStaleOwnership(); return false; } throw err; }
  }
  private isTrusted(override?: boolean): boolean { return override ?? this.runtime?.isProjectTrusted ?? false; }
  private abortTargets(steps: Iterable<StepState>, abortVerify: boolean, stepId?: string): void {
    for (const step of steps) this.controllers.get(step.id)?.abort();
    if (abortVerify) this.verifyAbort?.abort();
    this.closeLaneHandles(stepId);
  }
  private yieldStaleOwnership(): void {
    const stale = this.run; this.run = null;
    for (const c of this.controllers.values()) c.abort();
    this.abortTargets([], true); this.steers.clear();
    if (stale) lock.LIVE_RUN_OWNERS.delete(stale.runId);
  }
  startRun(input: StartRunInput): RunState {
    const steps = buildDagSteps(input.steps, input.runtime.settings.actionRetry);
    const probe = probeWorkspace(input.cwd, input.scopeDir, input.runtime.pi?.pi?.settings);
    const strictIso = steps.some(stepNeedsIsolation), hasReplan = steps.some((s) => s.kind === "replan");
    const needsWorkspace = strictIso || (probe.canWrite && (hasReplan || steps.some((s) => agentRequestsIsolation(input.launchCwd ?? input.cwd, s.agent, input.runtime.isProjectTrusted))));
    if (!probe.canWrite && (strictIso || Boolean(input.verify?.length) || input.scopeDir?.trim())) throw new Error(probe.blockReason ?? "无法隔离执行，请切入项目子目录或指定 scopeDir。");
    let prior: RunState | null = null;
    const nextRun = lock.withRunLock(probe.root, () => {
      if (!this.poolHooks?.multiSlot) { this.hydrate(input.cwd); store.assertCanStartNewRun(this.run); }
      prior = this.run;
      const carrySource = this.poolHooks?.multiSlot ? (input.priorRuns?.at(-1) ?? prior) : prior;
      const created = store.createInitialRunState({
        ...input, sessionId: this.sessionId, hostCtx: input.runtime.hostCtx, steps, repoRoot: probe.root, launchCwd: input.launchCwd ?? input.cwd,
        isGitRepo: probe.isGitRepo, scopeDir: probe.scopeRel, settings: input.runtime.settings, priorRun: carrySource,
      });
      Object.assign(created, initializeRunWorkspace(probe, created.runId, needsWorkspace, input.runtime.isProjectTrusted));
      try { this.runtime = input.runtime; this.run = created; this.persist({ replaceExisting: !this.poolHooks?.multiSlot, evictRunIds: input.evictRunIds }); }
      catch (err) { this.run = prior; store.cleanupPriorRunArtifacts(created); throw err; }
      return created;
    }, this.sessionId);
    const evicted = this.poolHooks?.multiSlot ? (input.priorRuns ?? []).filter((r) => input.evictRunIds?.includes(r.runId)) : prior;
    store.cleanupAfterRunStart(evicted, nextRun);
    this.kickSchedule();
    return nextRun;
  }
  extendRun(additions: readonly StepInput[], runtime?: SchedulerRuntime, restrictMode?: "confirm", extraHumanPrompts?: readonly string[]): RunState {
    const run = this.prepareMutableRun("追加步骤", false);
    const eff = runtime ?? this.runtime;
    store.appendExtendedSteps(run, additions, extraHumanPrompts, eff?.settings.actionRetry, eff?.isProjectTrusted ?? false, eff?.pi?.pi?.settings);
    if (runtime) this.runtime = runtime;
    if (restrictMode === "confirm") run.applyMode = "confirm";
    this.persist(); this.verifyAbort?.abort(); this.kickSchedule();
    return run;
  }
  async steerStep(stepId: string | undefined, message: string, options?: SteerStepOptions): Promise<SteerStepResult> {
    const run = this.prepareMutableRun("发送纠偏");
    return this.steers.deliver(run, stepId, message, options, () => { this.persist({ background: true }); });
  }
  async answerDecision(stepId: string, answerText: string, runtime?: SchedulerRuntime, options?: store.DecisionAnswerOptions): Promise<RunState> {
    this.refreshIdleRun();
    if (options?.expectedRunId && (!this.run || this.run.runId !== options.expectedRunId || (options.expectedRevision !== undefined && (this.run.revision ?? 0) !== options.expectedRevision))) {
      throw new Error("确认期间任务状态或修订已变更，请先查看最新状态。");
    }
    const runRef = store.assertRunMutable(this.run, "回答拍板");
    this.assertNotOwnedElsewhere(runRef, "回答拍板");
    if (runtime) this.runtime = runtime;
    const trimmed = answerText.trim();
    const target = store.resolveWaitingDecisionStep(runRef, stepId);
    if (options?.expectedQuestionKey && JSON.stringify([target.id, target.decision]) !== options.expectedQuestionKey) {
      throw new Error("确认期间该步骤问题已变更，请先查看最新状态。");
    }
    const question = target.decision;
    await this.waitForStepIdle(target.id);
    if (store.isRunTerminalOrStale(this.run, runRef) || !question || target.decision !== question) {
      throw new Error("等待期间计划状态已变更，无法应用该拍板。");
    }
    applyUserBrief(runRef, options?.humanPrompts);
    const outcome = store.applyStepDecisionAnswer(runRef, target, trimmed, options?.allowActionRetry, options?.reconciliationDecision, options?.decisionAction);
    if (outcome === "cancel_run") { this.persist(); return this.cancelRun(); }
    if (outcome === "cancelled") { await this.settleAfterStepCancel(runRef, [target]); return runRef; }
    this.persist();
    if (outcome === "resumed") this.kickSchedule();
    return runRef;
  }
  private async settleAfterStepCancel(runRef: RunState, cancelled: readonly StepState[], wholeRun = false, background = false): Promise<void> {
    const wholeCancelled = delivery.settleCancelledStepWorktrees(runRef, cancelled, () => this.persist(background ? { background: true } : undefined), wholeRun);
    if (!wholeCancelled) await this.kickSchedule(runRef);
  }
  pauseRun(stepId?: string, interrupted = false): RunState {
    const run = this.prepareMutableRun("暂停");
    if (run.status === "failed") throw new Error("当前计划已处于失败状态，无需暂停（可直接 resume 重试、extend 补修或 cancel 取消）。");
    if (stepId && run.status === "verifying") throw new Error("候选改动正在集成校验中，无法按单个步骤暂停；如需中止请暂停或取消整个计划。");
    const pausingWholeVerify = !stepId && run.status === "verifying", pausedSteps = store.markTargetStepsPaused(run, stepId);
    if (pausedSteps.length === 0 && !pausingWholeVerify) throw new Error("当前计划没有处于运行中或等待中的步骤可暂停。");
    this.abortTargets(pausedSteps, pausingWholeVerify, stepId);
    run.status = pausingWholeVerify ? "paused" : store.projectSafeRunStatus(run);
    run.interrupted = !stepId && interrupted && run.status === "paused" ? true : undefined;
    this.persist(); return run;
  }
  async resumeRun(runtime?: SchedulerRuntime, retryFailed = true, stepId?: string, humanPrompts?: readonly string[], autoResumedTurn?: number | null): Promise<RunState> {
    const run = this.prepareMutableRun("恢复");
    if (runtime) this.runtime = runtime;
    if (!stepId && isAwaitingWinnerSelect(run)) {
      throw new Error('竞优分支已全部结束，请先调用 dag_control(action="select", stepId="<胜出步骤id>") 选定胜出分支（如需重跑单个失败分支请显式传 stepId），或调用 dag_apply(action="discard") 全部放弃。');
    }
    const toWait = store.resumeTargets(run, retryFailed, stepId);
    if (run.steps.some((s) => s.status === "running")) { for (const s of toWait) await this.waitForStepIdle(s.id); } else await this.waitForIdle();
    if (store.isRunTerminalOrStale(this.run, run)) throw new Error("等待期间计划状态已变更，无法恢复。");
    const activeIds = new Set([...this.controllers.keys(), ...[...this.activeTasks.values()].flatMap(v => v.runningId ? [v.runningId] : [])]);
    const ready = store.resumeTargets(run, retryFailed, stepId).filter(s => toWait.includes(s) && !activeIds.has(s.id));
    if (stepId && !ready.length) throw new Error(`步骤 "${stepId}" 当前不可恢复。`);
    const hasReadyPending = findReadySteps(run.steps).length > 0;
    if (!ready.length && !hasReadyPending && !store.needsCandidateVerificationOrRebuild(run, computeRunVerifyConfigHash(run, this.isTrusted()))) {
      if (run.status === "failed" && run.steps.every((s) => s.status === "passed" || s.status === "skipped")) {
        throw new Error('所有前置步骤均已通过，无可重跑的失败步骤；请调用 dag_control(action="extend") 追加补修步骤。');
      }
      throw new Error("当前计划没有处于暂停或失败状态的步骤可恢复。");
    }
    applyUserBrief(run, humanPrompts);
    ready.forEach(store.resumeStep);
    if (stepId) restoreSkippedDependents(run.steps, new Set([stepId]), "paused");
    if (autoResumedTurn !== undefined) run.autoResumedTurn = autoResumedTurn ?? undefined;
    run.ownerPid = process.pid; run.error = undefined; run.interrupted = undefined; run.status = "running";
    if (!ready.length && !hasReadyPending) await this.finalizeIfSettled();
    else { this.persist(); this.kickSchedule(); }
    return run;
  }
  async selectWinner(stepId: string, runtime?: SchedulerRuntime, humanPrompts?: readonly string[]): Promise<RunState> {
    const run = this.prepareMutableRun("选定胜出分支");
    if (runtime) this.runtime = runtime;
    await this.waitForIdle();
    if (store.isRunTerminalOrStale(this.run, run)) throw new Error("等待期间计划状态已变更，无法选定胜出分支。");
    const winner = store.resolveSelectableWinner(run, stepId);
    applyUserBrief(run, humanPrompts);
    store.clearRunCandidate(run);
    run.selectedWinnerStepId = winner.id; run.ownerPid = process.pid; run.error = undefined; run.status = "running";
    this.persist();
    await this.finalizeIfSettled();
    return run;
  }
  async cancelRun(stepId?: string): Promise<RunState> {
    const runRef = this.prepareMutableRun("取消", { blockCompleted: true, allowApplyFailed: !stepId });
    this.mutating += 1;
    try {
      const changed = store.markTargetStepsCancelled(runRef, stepId);
      if (!stepId) { runRef.interrupted = undefined; runRef.status = "cancelled"; runRef.summary = store.formatDeliveryReport(runRef); }
      this.abortTargets(changed, !stepId, stepId);
      await (stepId ? this.waitForStepIdle(stepId) : this.waitForIdle());
      if (this.run === runRef) await this.settleAfterStepCancel(runRef, changed, !stepId);
      return runRef;
    } finally { this.mutating -= 1; }
  }
  async rebaseForApply(isProjectTrusted?: boolean, ompSettings?: any): Promise<boolean> {
    this.refreshIdleRun();
    if (!this.run || (this.activeTasks.size === 0 && lock.isActivelyOwnedElsewhere(this.run))) return false;
    const trusted = this.isTrusted(isProjectTrusted);
    const res = await tryRebaseCandidateOntoLiveWorkspace(this.run, { ...this.runtime, isProjectTrusted: trusted, ompSettings, allowSameFileMerge: false });
    if (res.rebased) this.persist();
    return res.rebased;
  }
  previewApply(isProjectTrusted?: boolean, options?: { omitPatch?: boolean }): delivery.ApplyPreviewResult {
    this.refreshIdleRun();
    if (!this.run) throw new Error("当前项目没有可预览的任务计划。");
    return delivery.buildRunApplyPreview(this.run, this.isTrusted(isProjectTrusted), options);
  }
  applyChanges(isProjectTrusted: boolean | undefined, approved: delivery.ApprovedApplyTarget): { ok: boolean; appliedFiles: string[]; unrestorableFiles?: string[]; error?: string } {
    if (!delivery.isValidApprovedTarget(approved)) return { ok: false, appliedFiles: [], error: "写回已拦截：缺少有效的写回批准对象，禁止未经确认直接写回。" };
    this.refreshIdleRun();
    if (!this.run) return { ok: false, appliedFiles: [], error: "当前项目没有可应用的任务计划。" };
    return lock.withRunLock(this.run.cwd, () => {
      this.refreshIdleRun();
      const cur = this.run;
      if (!cur) return { ok: false, appliedFiles: [], error: "当前项目没有可应用的任务计划。" };
      if (this.activeTasks.size === 0 && lock.isActivelyOwnedElsewhere(cur)) return { ok: false, appliedFiles: [], error: `当前计划 (${cur.runId}) 正由另一会话运行或校验中，请稍后再试。` };
      const res = delivery.executeRunApply(cur, this.isTrusted(isProjectTrusted), () => { this.persist(); }, approved);
      if (res.ok || cur.status === "apply_failed") this.persist();
      return res;
    });
  }
  undoLastApply(cwd?: string): RestoreUndoResult {
    const lockRoot = this.run?.cwd ?? inspectGitRepo(cwd ?? process.cwd()).root;
    return lock.withRunLock(lockRoot, () => {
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
  private readySteps(run: RunState): StepState[] {
    store.markUnsatisfiableRunSteps(run);
    return findReadySteps(run.steps).filter(step => {
      const blocker = blockingReceipt(run.steps, step);
      return !blocker || !this.controllers.has(blocker.id);
    });
  }
  private kickSchedule(run = this.run, laneSignal?: AbortSignal): void | Promise<void> {
    if (this.scheduling || !run || this.run !== run || !this.runtime) return;
    this.scheduling = true;
    try {
      const ready = this.readySteps(run);
      if (ready.length) {
        const running = run.steps.filter((s) => s.status === "running").length;
        const laneCap = resolveRunLaneCap(this.runtime, run.maxConcurrency);
        const availableSlots = this.poolHooks ? this.poolHooks.allocateSlots(run, running, laneCap) : Math.max(0, laneCap - running);
        if (availableSlots === 0) return;
        const linear = this.activeTasks.size === 0 && running === 0 && ready.length === 1 && isLinearPlan(run.steps);
        for (const step of ready.slice(0, availableSlots)) {
          if (step.status === "pending" && this.run === run) this.launchLane(run, step, linear);
        }
        return;
      }
    } finally { this.scheduling = false; }
    return this.finalizeIfSettled(laneSignal);
  }
  private launchLane(run: RunState, first: StepState, linear: boolean): void {
    first.status = "running";
    if (!linear || !first.startedAt) first.startedAt = Date.now();
    if (!this.persist({ background: true })) return;
    const laneKeys = linear ? run.steps.map(s => s.id) : [first.id];
    const laneWork = async (lane?: AgentLaneCallbacks): Promise<string> => {
      let current: StepState | undefined = first.status === "running" ? first : undefined;
      try {
        while (this.run === run && current) {
          await this.executeStep(current, lane);
          if (current.status === "cancelled") {
            delivery.cleanupStepWorktreeHandles(run, delivery.detachCancelledStepWorktrees([current]));
            store.markUnsatisfiableRunSteps(run);
            this.persist({ background: true });
          }
          if (!linear || current.status !== "passed" || !isLinearPlan(run.steps)) break;
          const next = this.readySteps(run)[0];
          current = next && laneKeys.includes(next.id) ? next : undefined;
        }
      } finally { if (this.run === run) await this.kickSchedule(run, lane?.signal); }
      return linear && !run.steps.some((s) => s.status === "running" || s.status === "pending") ? store.formatDeliveryReport(run) : store.formatStepLaneDelivery(run, first);
    };
    const agent = first.agent ?? (first.mode === "read" ? "scout" : first.mode === "check" ? "reviewer" : "task");
    const onMessage = this.steers.bindLaneMessage(
      () => this.run === run,
      () => [...this.activeTasks.values()].find((v) => v.laneKeys === laneKeys)?.runningId
        ?? laneKeys.find((id) => run.steps.some((s) => s.id === id && s.status === "running")),
      (targetId, text, opts) => this.steerStep(targetId, text, opts),
    );
    const hubLabel = linear ? run.runId : (this.poolHooks?.disambiguateLabel?.(first.id, run.runId) ?? first.id);
    this.trackLaneTask(agent, linear ? run.goal : `${first.title}: ${first.goal}`, hubLabel, laneWork, laneKeys, onMessage);
  }
  private trackLaneTask(
    agent: string, assignment: string, label: string, work: (lane?: AgentLaneCallbacks) => Promise<string>,
    laneKeys: readonly string[], onMessage?: (msg: LaneIncomingMessage) => Promise<void>,
  ): void {
    const launcher = this.runtime?.launcher, run = this.run;
    let task!: Promise<void>;
    task = (async () => {
      let cancelFn: (() => Promise<void> | void) | undefined;
      try {
        if (launcher) {
          const started = await launcher.launch({ agent, assignment, label, onMessage }, work);
          if (started.id && run && this.run === run) for (const st of run.steps) if (laneKeys.includes(st.id) && !st.agentHubId) st.agentHubId = started.id;
          cancelFn = started.cancel;
          if (cancelFn) for (const k of laneKeys) this.laneCancels.set(k, cancelFn);
          const stopped = !run || this.run !== run || run.status === "paused" || run.status === "cancelled"
            || laneKeys.every((k) => { const s = run.steps.find((x) => x.id === k); return Boolean(s && s.status !== "running" && s.status !== "pending"); });
          if (stopped) { try { void cancelFn?.(); } catch (e) { void e; } }
          await started.done;
          const stranded = run && this.run === run ? run.steps.filter((s) => laneKeys.includes(s.id) && s.status === "running") : [];
          if (stranded.length) await this.settleAfterStepCancel(run!, stranded, false, true);
        } else await work(undefined);
      } catch (err) {
        if (err instanceof lock.StaleRunStateError) { this.yieldStaleOwnership(); return; }
        if (run && this.run === run) { store.failRunningSteps(run, errText(err), laneKeys); this.persist({ background: true }); await this.kickSchedule(run); }
      } finally {
        if (cancelFn) for (const k of laneKeys) if (this.laneCancels.get(k) === cancelFn) this.laneCancels.delete(k);
        this.activeTasks.delete(task); this.syncLiveOwner();
        this.poolHooks?.onSlotReleased();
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
      const prep = prepareStepWorkDir(run, step, runtime.isProjectTrusted, runtime.pi?.pi?.settings);
      if (!prep.ok) { step.status = "failed"; step.conflictFiles = prep.conflictFiles; step.error = prep.error; step.finishedAt = Date.now(); this.persist({ background: true }); return; }
      const activeOuterLanes = this.poolHooks?.activeSessionLanes?.() ?? Math.max(1, this.runningStepCount());
      await runStepPipeline({
        run, runtime, step, workDir: prep.workDir, signal, lane, activeOuterLanes,
        steerChannel: this.steers.forStep(step.id, lane?.setActivity), persist: () => { this.persist({ background: true }); },
      });
    } catch (err) {
      if (err instanceof lock.StaleRunStateError) { this.yieldStaleOwnership(); return; }
      const st = step.status as StepState["status"];
      if (st !== "paused" && st !== "cancelled" && st !== "skipped") { step.status = "failed"; step.error = errText(err); step.finishedAt = Date.now(); this.persist({ background: true }); }
    } finally {
      this.steers.clear(step.id);
      if (this.controllers.get(step.id) === ctrl) this.controllers.delete(step.id);
      for (const info of this.activeTasks.values()) if (info.runningId === step.id) info.runningId = undefined;
    }
  }
  private async finalizeIfSettled(laneSignal?: AbortSignal): Promise<void> {
    while (this.finalizing) await this.finalizing;
    const run = this.run;
    if (!run || run.steps.some((s) => s.status === "running")) return;
    if (["paused", "applied", "apply_failed", "cancelled", "completed", "failed"].includes(run.status)) return;
    if (run.steps.some((s) => s.status === "pending")) {
      const next = store.projectSafeRunStatus(run);
      if ((next === "waiting_decision" || next === "paused") && run.status !== next) { run.status = next; this.persist({ background: true }); }
      return;
    }
    if (run.status === "ready_to_apply" && store.isCandidateVerified(run, computeRunVerifyConfigHash(run, this.isTrusted()))) return;
    const task = delivery.finalizeSettledCandidate(run, {
      isTrusted: this.isTrusted(), runtime: this.runtime, isCurrent: () => this.run === run,
      persist: () => this.persist({ background: true }), setVerifyAbort: (ctrl) => { this.verifyAbort = ctrl; }, laneSignal,
    });
    this.finalizing = task; this.activeTasks.set(task, { laneKeys: [] }); this.syncLiveOwner();
    try {
      await task;
      if (this.finalizing === task) this.finalizing = null;
      if (this.run === run && run.status === "running") void this.kickSchedule(run);
    } finally {
      this.activeTasks.delete(task);
      if (this.finalizing === task) this.finalizing = null;
      this.syncLiveOwner();
    }
  }
}

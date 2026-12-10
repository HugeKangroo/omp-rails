import { randomUUID } from "node:crypto";
import {
  buildDagSteps, extendDagSteps,
  findReadySteps, findSupersededSiblings, isLinearPlan, isStepUnsatisfiable, projectRunStatus,
} from "../core/dag-graph.ts";
import type { RunState, StepInput, StepState, TemplateName } from "../core/types.ts";
import {
  buildRunApplyPreview, collectRunBranches, executeRunApply, executeRunUndo, formatDeliveryReport,
  formatStepLaneDelivery, integrateSettledRun, isRunActive, loadActiveRun, saveActiveRun,
  type ApplyPreviewResult,
} from "./run-store.ts";
import {
  prepareStepWorkDir, runStepPipeline,
  type AgentLaneCallbacks, type AgentLaneLauncher, type SchedulerRuntime,
} from "./step-pipeline.ts";
import { cleanupRunWorktrees, inspectGitRepo } from "./worktree.ts";

export { isRunActive, loadActiveRun, runStateFilePath, type ApplyPreviewResult } from "./run-store.ts";
export type { AgentLaneCallbacks, AgentLaneLauncher, SchedulerRuntime } from "./step-pipeline.ts";

export class DagScheduler {
  private run: RunState | null = null;
  private readonly controllers = new Map<string, AbortController>();
  private readonly activeTasks = new Set<Promise<void>>();
  private runtime: SchedulerRuntime | null = null;
  private scheduling = false;

  getRun(): RunState | null {
    return this.run;
  }

  hydrate(cwd: string): RunState | null {
    if (!this.run) this.run = loadActiveRun(cwd);
    return this.run;
  }

  async waitForIdle(): Promise<void> {
    while (this.activeTasks.size > 0) {
      await Promise.allSettled([...this.activeTasks]);
    }
  }

  private persist(): void {
    if (!this.run) return;
    this.run.updatedAt = Date.now();
    saveActiveRun(this.run);
    this.runtime?.onStateChange?.(this.run);
  }

  startRun(input: {
    cwd: string;
    goal: string;
    context?: string;
    template?: TemplateName;
    steps: StepInput[];
    runtime: SchedulerRuntime;
  }): RunState {
    this.hydrate(input.cwd);
    if (isRunActive(this.run)) {
      throw new Error(`当前项目已有进行中的任务计划 (${this.run!.runId})，请先查看、回答或取消后再启动新计划。`);
    }
    const repo = inspectGitRepo(input.cwd);
    const steps = buildDagSteps(input.steps);
    const runId = `run-${randomUUID().slice(0, 8)}`;
    this.runtime = input.runtime;
    this.run = {
      runId,
      cwd: repo.root,
      goal: input.goal.trim(),
      ...(input.context?.trim() ? { context: input.context.trim() } : {}),
      ...(input.template ? { template: input.template } : {}),
      isGitRepo: Boolean(repo.isGit && repo.headSha),
      ...(repo.headSha ? { baseCommit: repo.headSha } : {}),
      status: "running",
      steps,
      spentUsd: 0,
      maxCostUsd: input.runtime.settings.maxCostUsd,
      rigor: input.runtime.settings.rigor,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.persist();
    this.kickSchedule();
    return this.run;
  }

  extendRun(additions: readonly StepInput[], runtime?: SchedulerRuntime): RunState {
    if (!this.run) throw new Error("当前项目没有可追加步骤的任务计划。");
    if (this.run.status === "applied" || this.run.status === "cancelled") {
      throw new Error(`任务计划已处于终态 (${this.run.status})，无法追加步骤。`);
    }
    if (runtime) this.runtime = runtime;
    this.run.steps = extendDagSteps(this.run.steps, additions);
    this.run.candidateCommit = undefined;
    this.run.candidateBranch = undefined;
    this.run.candidateWorktree = undefined;
    this.run.error = undefined;
    this.run.status = "running";
    this.persist();
    this.kickSchedule();
    return this.run;
  }

  answerDecision(stepId: string, answerText: string, runtime?: SchedulerRuntime): RunState {
    if (!this.run) throw new Error("当前项目没有等待拍板的任务计划。");
    const target = stepId
      ? this.run.steps.find((s) => s.id === stepId)
      : this.run.steps.find((s) => s.status === "waiting_decision");
    if (!target || target.status !== "waiting_decision") {
      throw new Error(`未找到等待拍板的步骤 "${stepId || "(default)"}"。`);
    }
    if (runtime) this.runtime = runtime;
    if (this.run.maxCostUsd > 0 && this.run.spentUsd >= this.run.maxCostUsd) {
      this.run.maxCostUsd = this.run.spentUsd + Math.max(this.run.maxCostUsd, 1);
    }
    target.answer = answerText.trim();
    target.decision = undefined;
    target.status = "pending";
    this.run.status = "running";
    this.persist();
    this.kickSchedule();
    return this.run;
  }

  pauseRun(stepId?: string): RunState {
    if (!this.run) throw new Error("当前项目没有可暂停的任务计划。");
    const targets = stepId ? this.run.steps.filter((s) => s.id === stepId) : this.run.steps;
    if (stepId && targets.length === 0) throw new Error(`未找到步骤 "${stepId}"。`);
    for (const step of targets) {
      if (step.status === "running" || step.status === "pending") {
        step.status = "paused";
        this.controllers.get(step.id)?.abort();
      }
    }
    this.run.status = projectRunStatus(this.run.steps);
    this.persist();
    return this.run;
  }

  resumeRun(runtime?: SchedulerRuntime, retryFailed = true): RunState {
    if (!this.run) throw new Error("当前项目没有可恢复的任务计划。");
    if (this.run.status === "applied" || this.run.status === "cancelled") {
      throw new Error(`任务计划已处于终态 (${this.run.status})，无法恢复。`);
    }
    if (runtime) this.runtime = runtime;
    let reactivated = 0;
    const isColdRestart = this.activeTasks.size === 0;
    for (const step of this.run.steps) {
      if (step.status === "paused" || (isColdRestart && step.status === "running")) {
        step.status = "pending";
        step.error = undefined;
        reactivated += 1;
      } else if (retryFailed && (step.status === "failed" || step.status === "skipped")) {
        step.status = "pending";
        step.error = undefined;
        step.conflictFiles = undefined;
        reactivated += 1;
      }
    }
    if (reactivated === 0) {
      throw new Error("当前计划没有处于暂停或失败状态的步骤可恢复。");
    }
    this.run.error = undefined;
    this.run.status = "running";
    this.persist();
    this.kickSchedule();
    return this.run;
  }

  cancelRun(stepId?: string): RunState {
    if (!this.run) throw new Error("当前项目没有可取消的任务计划。");
    const targets = stepId ? this.run.steps.filter((s) => s.id === stepId) : this.run.steps;
    if (stepId && targets.length === 0) throw new Error(`未找到步骤 "${stepId}"。`);
    for (const step of targets) {
      this.controllers.get(step.id)?.abort();
      if (step.status === "running" || step.status === "pending" || step.status === "paused" || step.status === "waiting_decision") {
        step.status = "cancelled";
        step.finishedAt = Date.now();
      }
    }
    this.markUnsatisfiableSteps();
    this.run.status = projectRunStatus(this.run.steps);
    this.persist();
    return this.run;
  }

  previewApply(): ApplyPreviewResult {
    if (!this.run) throw new Error("当前项目没有可预览的任务计划。");
    return buildRunApplyPreview(this.run, this.runtime?.isProjectTrusted ?? false);
  }

  applyChanges(): { ok: boolean; appliedFiles: string[]; error?: string } {
    if (!this.run) return { ok: false, appliedFiles: [], error: "当前项目没有可应用的任务计划。" };
    const res = executeRunApply(this.run);
    if (res.ok) this.persist();
    return res;
  }

  undoLastApply(cwd?: string): { ok: boolean; restoredFiles: string[]; skippedFiles: string[]; error?: string } {
    const res = executeRunUndo(this.run, cwd);
    if (res.ok && this.run) this.persist();
    return res;
  }

  discardRun(): RunState {
    if (!this.run) throw new Error("当前项目没有可放弃的任务计划。");
    this.cancelRun();
    if (this.run.isGitRepo) {
      cleanupRunWorktrees(this.run.cwd, this.run.runId, collectRunBranches(this.run));
    }
    this.run.status = "cancelled";
    this.run.candidateCommit = undefined;
    this.run.candidateBranch = undefined;
    this.run.candidateWorktree = undefined;
    this.persist();
    return this.run;
  }

  private kickSchedule(): void {
    if (this.scheduling || !this.run || !this.runtime) return;
    this.scheduling = true;
    try {
      this.markUnsatisfiableSteps();
      if (this.checkBudgetExceeded()) return;
      const ready = findReadySteps(this.run.steps);
      if (ready.length === 0) {
        if (!this.run.steps.some((s) => s.status === "running")) this.finalizeIfSettled();
        return;
      }
      if (isLinearPlan(this.run.steps) && ready.length === 1 && this.activeTasks.size === 0) {
        this.launchLinearLane();
        return;
      }
      for (const step of ready) {
        this.cancelSupersededSiblings(step);
        this.launchSingleStepLane(step);
      }
    } finally {
      this.scheduling = false;
    }
  }

  private checkBudgetExceeded(): boolean {
    if (!this.run || this.run.maxCostUsd <= 0 || this.run.spentUsd < this.run.maxCostUsd) return false;
    for (const s of this.run.steps) {
      if (s.status === "pending") {
        s.status = "waiting_decision";
        s.decision = {
          question: `本次任务累计费用已达约 $${this.run.spentUsd.toFixed(3)}（上限 $${this.run.maxCostUsd.toFixed(2)}），是否提高预算继续？`,
          options: ["继续执行", "停止并保留已完成结果"],
          askedAt: Date.now(),
        };
      }
    }
    this.run.status = projectRunStatus(this.run.steps);
    this.persist();
    return true;
  }

  private cancelSupersededSiblings(readyStep: StepState): void {
    if (!this.run) return;
    for (const sib of findSupersededSiblings(readyStep, this.run.steps)) {
      sib.status = "skipped";
      sib.finishedAt = Date.now();
      this.controllers.get(sib.id)?.abort();
    }
  }

  private markUnsatisfiableSteps(): void {
    if (!this.run) return;
    const byId = new Map(this.run.steps.map((s) => [s.id, s]));
    let changed = true;
    while (changed) {
      changed = false;
      for (const step of this.run.steps) {
        if (isStepUnsatisfiable(step, byId)) {
          step.status = "skipped";
          step.finishedAt = Date.now();
          changed = true;
        }
      }
    }
  }

  private launchLinearLane(): void {
    const run = this.run!;
    const first = findReadySteps(run.steps)[0];
    if (!first) return;
    const laneWork = async (lane?: AgentLaneCallbacks): Promise<string> => {
      while (this.run === run && isLinearPlan(run.steps)) {
        if (this.checkBudgetExceeded()) break;
        const next = findReadySteps(run.steps)[0];
        if (!next) break;
        await this.executeStep(next, lane);
        this.markUnsatisfiableSteps();
        if (next.status !== "passed") break;
      }
      if (findReadySteps(run.steps).length > 0 && !this.checkBudgetExceeded()) {
        this.kickSchedule();
      } else {
        this.finalizeIfSettled();
      }
      return formatDeliveryReport(run);
    };
    this.trackLaneTask(first.agent ?? (first.mode === "read" ? "scout" : "task"), run.goal, run.runId, laneWork);
  }

  private launchSingleStepLane(step: StepState): void {
    const run = this.run!;
    step.status = "running";
    step.startedAt = Date.now();
    this.persist();
    const laneWork = async (lane?: AgentLaneCallbacks): Promise<string> => {
      await this.executeStep(step, lane);
      this.markUnsatisfiableSteps();
      if (findReadySteps(run.steps).length > 0 && !this.checkBudgetExceeded()) {
        this.kickSchedule();
      } else if (!run.steps.some((s) => s.status === "running")) {
        this.finalizeIfSettled();
      }
      return formatStepLaneDelivery(run, step);
    };
    this.trackLaneTask(step.agent ?? (step.mode === "read" ? "scout" : "task"), `${step.title}: ${step.goal}`, step.id, laneWork);
  }

  private trackLaneTask(
    agent: string,
    assignment: string,
    label: string,
    work: (lane?: AgentLaneCallbacks) => Promise<string>,
  ): void {
    const launcher = this.runtime?.launcher;
    const p: Promise<void> = (async () => {
      if (launcher) {
        const started = await launcher.launch({ agent, assignment, label }, (lane) => work(lane));
        await started.done;
      } else {
        await work(undefined);
      }
    })();
    this.activeTasks.add(p);
    p.finally(() => this.activeTasks.delete(p));
  }

  private async executeStep(step: StepState, lane?: AgentLaneCallbacks): Promise<void> {
    const run = this.run!;
    const runtime = this.runtime!;
    const ctrl = new AbortController();
    this.controllers.set(step.id, ctrl);
    const onLaneAbort = () => ctrl.abort();
    lane?.signal.addEventListener("abort", onLaneAbort, { once: true });

    step.status = "running";
    step.startedAt = step.startedAt ?? Date.now();
    if (lane?.agentHubId) step.agentHubId = lane.agentHubId;
    this.persist();

    try {
      const prep = prepareStepWorkDir(run, step);
      if (!prep.ok) {
        step.status = "failed";
        step.conflictFiles = prep.conflictFiles;
        step.error = prep.error;
        step.finishedAt = Date.now();
        this.persist();
        return;
      }
      await runStepPipeline({
        run, runtime, step, workDir: prep.workDir, signal: ctrl.signal, lane,
        persist: () => this.persist(),
      });
    } finally {
      lane?.signal.removeEventListener("abort", onLaneAbort);
      this.controllers.delete(step.id);
    }
  }

  private finalizeIfSettled(): void {
    const run = this.run;
    if (!run) return;
    integrateSettledRun(run);
    this.persist();
  }
}

import type { ActionRetry, RunStatus, StepInput, StepState } from "./types.ts";

const MAX_STEPS_PER_RUN = 16;
const MAX_FANOUT_PER_WAVE = 4;
const STEP_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;

export const cleanStringList = (raw: unknown): string[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean);
  return out.length > 0 ? out : undefined;
};

export function stepCommands(step: Pick<StepInput, "verify" | "handoff">) {
  const extra = step.handoff?.verify?.filter(command => !step.verify?.includes(command));
  return extra?.length ? [...(step.verify ?? []), ...new Set(extra)] : step.verify;
}

export function toInitialStepState(input: StepInput, retry: ActionRetry = "auto"): StepState {
  if (!input || typeof input !== "object") throw new Error("Each step must be an object.");
  const id = typeof input.id === "string" ? input.id.trim() : "";
  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : id;
  const goal = typeof input.goal === "string" ? input.goal.trim() : "";
  const acceptance = cleanStringList(input.acceptance), verify = cleanStringList(input.verify);
  const handoff = input.handoff && { acceptance: cleanStringList(input.handoff.acceptance), verify: cleanStringList(input.handoff.verify) };
  const retryable = typeof input.retryable === "boolean" ? input.retryable : input.mode === "action" && retry === "auto";
  return {
    id, title, goal, mode: input.mode, dependsOn: [...new Set(cleanStringList(input.dependsOn) ?? [])], join: input.join ?? "all",
    ...(typeof input.agent === "string" && input.agent.trim() ? { agent: input.agent.trim() } : {}),
    ...(typeof input.instructions === "string" && input.instructions.trim() ? { instructions: input.instructions.trim() } : {}),
    ...(typeof input.model === "string" && input.model.trim() ? { model: input.model.trim() } : {}),
    acceptance, verify, handoff, useSkills: cleanStringList(input.useSkills), requiredTools: cleanStringList(input.requiredTools),
    ...(typeof input.review === "boolean" ? { review: input.review } : {}),
    ...(input.mode !== "read" ? { retryable } : {}),
    status: "pending", attempt: 0, changedFiles: [], verifyRuns: [], spentUsd: 0,
  };
}

function validateStepFields(step: StepState): void {
  if (!STEP_ID_RE.test(step.id)) throw new Error(`Invalid step id "${step.id}": use 1-48 alphanumeric, "-" or "_" characters.`);
  if (!step.goal) throw new Error(`Step "${step.id}" must provide a non-empty goal.`);
  if (step.mode !== "read" && step.mode !== "action" && step.mode !== "write") throw new Error(`Step "${step.id}" has invalid mode "${String(step.mode)}"; expected "read", "action", or "write".`);
  if (step.join !== "all" && step.join !== "first_pass") throw new Error(`Step "${step.id}" has invalid join "${String(step.join)}"; expected "all" or "first_pass".`);
  if (step.dependsOn.includes(step.id)) throw new Error(`Step "${step.id}" cannot depend on itself.`);
  const count = stepCommands(step)?.length ?? 0;
  if (count > 5) throw new Error(`Step "${step.id}" has ${count} verify commands (max 5).`);
  if (step.mode === "read" && count) throw new Error(`Read-only step "${step.id}" cannot run shell verify commands; use mode="action" or "write" instead.`);
}

function assertBoundedWaves(steps: readonly StepState[], limit = MAX_FANOUT_PER_WAVE): void {
  const remaining = new Map(steps.map(s => [s.id, s]));
  while (remaining.size) {
    const wave = [...remaining.values()].filter(s => s.dependsOn.every(id => !remaining.has(id)));
    if (!wave.length) throw new Error("Plan steps contain a dependency cycle.");
    if (wave.length > limit) throw new Error(`Parallel wave has ${wave.length} concurrent steps (limit ${limit}).`);
    for (const step of wave) remaining.delete(step.id);
  }
}

const ACTIVE_STEP_STATUSES = new Set<string>(["pending", "running", "paused", "waiting_decision"]);
export const isStepActive = (step: Pick<StepState, "status">): boolean => ACTIVE_STEP_STATUSES.has(step.status);
export const endedWithoutPassing = (step: StepState) => step.status === "failed" || step.status === "cancelled" || step.status === "skipped";
export const isUnfinishedStep = (step: StepState) => !step.supersededByFirstPass && endedWithoutPassing(step);
export const skippedStepOutcome = (step: StepState, finishedAt: number): Partial<StepState> => ({
  status: step.status === "waiting_decision" && !step.supersededByFirstPass ? "cancelled" : "skipped",
  decision: undefined, pausedByBudget: undefined, finishedAt,
});
export const isStepRetryable = (step: Pick<StepState, "mode" | "retryable">): boolean =>
  step.mode !== "read" && step.retryable === true;

export function assertAcyclicAndBounded(steps: readonly StepState[], checkActiveFanoutOnly = false): void {
  if (steps.length === 0) throw new Error("Plan must contain at least 1 step.");
  if (steps.length > MAX_STEPS_PER_RUN) throw new Error(`Plan has ${steps.length} steps, exceeding max ${MAX_STEPS_PER_RUN}.`);
  const byId = new Map<string, StepState>(), byLower = new Set<string>();
  for (const step of steps) {
    validateStepFields(step);
    const lower = step.id.toLowerCase();
    if (byId.has(step.id) || byLower.has(lower)) throw new Error(`Duplicate or case-colliding step id "${step.id}".`);
    byId.set(step.id, step); byLower.add(lower);
  }
  for (const step of steps) for (const dep of step.dependsOn) if (!byId.has(dep)) throw new Error(`Step "${step.id}" depends on unknown step "${dep}".`);
  assertBoundedWaves(steps, checkActiveFanoutOnly ? Infinity : MAX_FANOUT_PER_WAVE);
  if (checkActiveFanoutOnly) assertBoundedWaves(steps.filter(isStepActive));
}

export function buildDagSteps(inputs: readonly StepInput[], retry?: ActionRetry): StepState[] {
  const steps = inputs.map(s => toInitialStepState(s, retry));
  assertAcyclicAndBounded(steps, false);
  return steps;
}

export function extendDagSteps(existing: readonly StepState[], additions: readonly StepInput[], retry?: ActionRetry): StepState[] {
  if (additions.length === 0) throw new Error("extend requires at least 1 new step.");
  const existingById = new Map(existing.map((s) => [s.id, s]));
  const existingLowerIds = new Set(existing.map((s) => s.id.toLowerCase()));
  const added = additions.map(s => toInitialStepState(s, retry));
  for (const step of added) {
    if (existingLowerIds.has(step.id.toLowerCase())) {
      throw new Error(`Cannot overwrite or case-collide with existing step "${step.id}"; extend is append-only.`);
    }
    const existingDeps = dependencies(step, existingById);
    const deadDeps = existingDeps.filter(s => s.supersededByFirstPass || endedWithoutPassing(s));
    if (deadDeps.length > 0) {
      const detail = deadDeps.map((d) => `${d.id}(${d.supersededByFirstPass ? "superseded" : d.status})`).join(", ");
      throw new Error(`Step "${step.id}" cannot depend on unsatisfied/superseded step(s): ${detail}.`);
    }
    if (step.join === "first_pass" && existingDeps.length > 0) {
      const ids = existingDeps.map((d) => d.id).join(", ");
      throw new Error(`Extended step "${step.id}" with join="first_pass" cannot retroactively race pre-existing step(s) (${ids}); declare competing branches together upfront or as new steps.`);
    }
  }
  const merged = [...existing, ...added];
  assertAcyclicAndBounded(merged, true);
  const mergedById = new Map(merged.map((s) => [s.id, s]));
  for (const step of added) {
    if (step.join !== "first_pass" || step.dependsOn.length < 2) continue;
    const branchAncestors = step.dependsOn.map((id) => collectAncestorIds([id], mergedById));
    const atRiskExisting = [...existingById.keys()].filter(id => branchAncestors.some(a => a.has(id)) && !branchAncestors.every(a => a.has(id)));
    if (atRiskExisting.length > 0) {
      throw new Error(`Extended step "${step.id}" with join="first_pass" cannot indirectly supersede pre-existing step(s) (${atRiskExisting.join(", ")}); use join="all" or race only newly added branches.`);
    }
  }
  return merged;
}

const dependencies = (step: StepState, byId: ReadonlyMap<string, StepState>) =>
  step.dependsOn.map(id => byId.get(id)).filter((s): s is StepState => Boolean(s));
const passed = (step: StepState) => step.status === "passed";
function dependenciesSatisfy(step: StepState, byId: ReadonlyMap<string, StepState>, accepts: (dep: StepState) => boolean): boolean {
  const deps = dependencies(step, byId);
  if (deps.length !== step.dependsOn.length) return false;
  return step.join === "first_pass" && deps.length > 0 ? deps.some(accepts) : deps.every(accepts);
}

export function isStepReady(step: StepState, byId: ReadonlyMap<string, StepState>): boolean {
  return step.status === "pending" && !step.supersededByFirstPass && dependenciesSatisfy(step, byId, passed);
}

export function isStepRetired(step: StepState, byId: ReadonlyMap<string, StepState>): boolean {
  if (step.status === "cancelled" || step.supersededByFirstPass) return true;
  return !dependenciesSatisfy(step, byId, dep => !isStepRetired(dep, byId));
}

export function isStepUnsatisfiable(step: StepState, byId: ReadonlyMap<string, StepState>): boolean {
  return (step.status === "pending" || step.status === "paused") && !dependenciesSatisfy(step, byId, dep => passed(dep) || isStepActive(dep));
}

export function findReadySteps(steps: readonly StepState[]): StepState[] {
  const byId = new Map(steps.map((s) => [s.id, s]));
  return steps.filter((s) => isStepReady(s, byId));
}

function selectFirstPassWinner(readyStep: StepState, byId: ReadonlyMap<string, StepState>): StepState | null {
  if (readyStep.join !== "first_pass") return null;
  const candidates = dependencies(readyStep, byId).filter(passed);
  return candidates.find(s => s.id === readyStep.winnerStepId)
    ?? candidates.sort((a, b) => (a.finishedAt ?? Number.MAX_SAFE_INTEGER) - (b.finishedAt ?? Number.MAX_SAFE_INTEGER))[0] ?? null;
}

function ancestorDistances<T>(
  startIds: readonly string[], byId: ReadonlyMap<string, T>, parents: (step: T) => readonly string[],
): Map<string, number> {
  const dist = new Map(startIds.map(id => [id, 0]));
  for (const [id, depth] of dist) {
    const node = byId.get(id);
    if (!node) continue;
    for (const parent of parents(node)) if (!dist.has(parent)) dist.set(parent, depth + 1);
  }
  return dist;
}

export const effectiveDepsOf = (s: StepState): readonly string[] =>
  s.join === "first_pass" && s.winnerStepId ? [s.winnerStepId] : s.dependsOn;
export const collectEffectiveAncestorIds = (ids: readonly string[], byId: ReadonlyMap<string, StepState>) =>
  ancestorDistances(ids, byId, effectiveDepsOf);
export const collectAncestorIds = (ids: readonly string[], byId: ReadonlyMap<string, { dependsOn?: readonly string[] }>) =>
  new Set(ancestorDistances(ids, byId, s => s.dependsOn ?? []).keys());

function firstPassSelection(steps: readonly StepState[], races: readonly StepState[]) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const winners = new Map<StepState, string>();
  const rejected: string[] = [];
  for (const race of races) {
    const winner = selectFirstPassWinner(race, byId);
    if (!winner) continue;
    winners.set(race, winner.id);
    byId.set(race.id, { ...race, winnerStepId: winner.id });
    rejected.push(...race.dependsOn.filter(id => id !== winner.id));
  }
  if (!rejected.length) return { winners, unused: [] };
  const candidates = collectAncestorIds(rejected, byId);
  const viable = new Set(steps.filter(s => !isStepRetired(s, byId)).map(s => s.id));
  const consumers = [...viable].filter(id => !candidates.has(id));
  const needed = ancestorDistances(consumers, byId, s => effectiveDepsOf(s).filter(id => viable.has(id)));
  const unused = steps.filter(s => candidates.has(s.id) && !needed.has(s.id) && !s.supersededByFirstPass);
  return { winners, unused };
}

export const findSupersededSiblings = (race: StepState, steps: readonly StepState[]) => firstPassSelection(steps, [race]).unused;
export function markFirstPassSuperseded(steps: readonly StepState[]): StepState[] {
  const { winners, unused } = firstPassSelection(steps, steps.filter(s => !s.supersededByFirstPass));
  for (const [race, winner] of winners) race.winnerStepId = winner;
  for (const sibling of unused) sibling.supersededByFirstPass = true;
  return unused;
}

function pruneDominatedSteps(candidates: readonly StepState[], byId: ReadonlyMap<string, StepState>): StepState[] {
  if (candidates.length <= 1) return [...candidates];
  const covered = collectEffectiveAncestorIds(candidates.flatMap(effectiveDepsOf), byId);
  return candidates.filter((s) => !covered.has(s.id));
}

export function findTerminalModeIds(steps: ReadonlyArray<{ id: string; mode: string; dependsOn?: readonly string[] }>, modes: ReadonlySet<string>): Set<string> {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const relevant = steps.filter((s) => modes.has(s.mode));
  const ancestors = collectAncestorIds(relevant.flatMap((s) => s.dependsOn ?? []), byId);
  return new Set(relevant.filter((s) => !ancestors.has(s.id)).map((s) => s.id));
}

export function collectUpstreamWriteSteps(step: StepState, steps: readonly StepState[]): StepState[] {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const result: StepState[] = [];
  const seen = new Set<string>();
  const walk = (cur: StepState): void => {
    const winner = selectFirstPassWinner(cur, byId);
    for (const dep of winner ? [winner] : dependencies(cur, byId)) {
      if (!passed(dep) || dep.supersededByFirstPass || seen.has(dep.id)) continue;
      seen.add(dep.id);
      if (dep.commitSha) result.push(dep);
      else walk(dep);
    }
  };
  walk(step);
  return pruneDominatedSteps(result, byId);
}

export function resolveCommonWriteAncestor(
  steps: readonly StepState[], leftSteps: StepState | readonly StepState[], rightStep: StepState,
): { ref?: string; ambiguous?: boolean } {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const leftList = Array.isArray(leftSteps) ? leftSteps : [leftSteps];
  const ancL = collectEffectiveAncestorIds(leftList.map((s) => s.id), byId);
  const ancR = collectEffectiveAncestorIds([rightStep.id], byId);
  const common = steps.filter((s) => ancL.has(s.id) && ancR.has(s.id) && s.status === "passed" && Boolean(s.commitSha) && !s.supersededByFirstPass);
  if (common.length === 0) return {};
  const top = pruneDominatedSteps(common, byId);
  if (top.length > 1) return { ambiguous: true };
  return { ref: top[0]?.commitSha };
}

export function findCommonWriteAncestorRef(
  steps: readonly StepState[], leftSteps: StepState | readonly StepState[], rightStep: StepState,
): string | undefined {
  return resolveCommonWriteAncestor(steps, leftSteps, rightStep).ref;
}

export function collectTerminalWriteSteps(steps: readonly StepState[]): StepState[] {
  const accepted = steps.filter(s => passed(s) && !s.supersededByFirstPass);
  const writes = accepted.filter(s => s.commitSha);
  const { unused } = firstPassSelection(steps, accepted);
  const covered = new Set(writes.flatMap(s => collectUpstreamWriteSteps(s, steps)));
  return writes.filter(s => !covered.has(s) && !unused.includes(s));
}

export function isLinearPlan(steps: readonly StepState[]): boolean {
  if (steps.length <= 1) return true;
  const ids = new Set(steps.map(s => s.id));
  const parents = steps.flatMap(s => s.dependsOn);
  return steps.every(s => s.dependsOn.length <= 1) && parents.every(id => ids.has(id))
    && parents.length === steps.length - 1 && new Set(parents).size === parents.length;
}

export function projectRunStatus(steps: readonly StepState[], budgetPaused = false): RunStatus {
  if (steps.some((s) => s.status === "running")) return "running";
  if (budgetPaused || steps.some((s) => s.status === "waiting_decision")) return "waiting_decision";
  if (steps.some((s) => s.status === "paused")) return "paused";
  if (steps.some((s) => s.status === "pending")) return "running";
  const incomplete = steps.filter(isUnfinishedStep);
  const hasMutations = steps.some((s) => s.status === "passed" && !s.supersededByFirstPass && (Boolean(s.commitSha) || s.changedFiles.length > 0));
  if (incomplete.length) return hasMutations || incomplete.some(s => s.status === "failed") ? "failed" : "cancelled";
  return hasMutations ? "ready_to_apply" : "completed";
}

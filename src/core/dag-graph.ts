import { inferStepModeFromGrant } from "./capability-grant.ts";
import { HARNESS_TOOL_SET, type ActionRetry, type DeliveryPolicy, type JoinPolicy, type RunState, type RunStatus, type StepInput, type StepMode, type StepState } from "./types.ts";
const MAX_STEPS_PER_RUN = 24;
export const MAX_CONCURRENT_LANES = 4;
export const MAX_OUTER_LANES_CEILING = 12;
export const MAX_CONCURRENT_PLANS = 3;
const MAX_VERIFY_COMMAND_CHARS = 500;
const STEP_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;
const STEP_MODES = new Set<StepMode>(["read", "check", "action", "write"]);
const HARNESS_VERIFY_SEG_RE = /^\s*(?:env\s+)?(?:[A-Za-z_]\w*=\S*\s+)*(dag_run|dag_control|dag_apply|project_audit)(?:$|[\s()])/;
export const isValidVerifyCommand = (command: string): boolean =>
  command.length > 0 && command.length <= MAX_VERIFY_COMMAND_CHARS && !/[\x00\r\n]/.test(command);
export function findHarnessToolInVerifyCommand(command: string): string | null {
  for (const seg of command.split(/(?:\n|&&|\|\||[;|])+/)) {
    const hit = HARNESS_VERIFY_SEG_RE.exec(seg)?.[1];
    if (hit) return hit;
  }
  return null;
}
export function assertValidVerifyCommands(commands: readonly string[] | undefined, scopeLabel: string): void {
  for (const cmd of commands ?? []) {
    if (!isValidVerifyCommand(cmd)) {
      throw new Error(`${scopeLabel} has an invalid verify command (must be a single line <= ${MAX_VERIFY_COMMAND_CHARS} chars with no newlines; use ';' or a script file).`);
    }
    const tool = findHarnessToolInVerifyCommand(cmd);
    if (tool) {
      throw new Error(`${scopeLabel} verify command "${cmd}" invokes main-session OMP tool "${tool}" (not a shell command); call ${tool} directly in the main session and keep verify[] strictly to shell commands.`);
    }
  }
}
export const cleanStringList = (raw: unknown): string[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean);
  return out.length > 0 ? out : undefined;
};
export function stepCommands(step: Pick<StepInput, "verify" | "handoff">) {
  const extra = step.handoff?.verify?.filter(command => !step.verify?.includes(command));
  return extra?.length ? [...(step.verify ?? []), ...new Set(extra)] : step.verify;
}
function toInitialStepState(input: StepInput, retry: ActionRetry = "auto"): StepState {
  if (!input || typeof input !== "object") throw new Error("Each step must be an object.");
  const id = typeof input.id === "string" ? input.id.trim() : "";
  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : id;
  const goal = typeof input.goal === "string" ? input.goal.trim() : "";
  const grant = input.grant, mode = (input.mode ?? inferStepModeFromGrant(grant) ?? "") as StepMode;
  const acceptance = cleanStringList(input.acceptance), verify = cleanStringList(input.verify);
  const handoff = input.handoff && { acceptance: cleanStringList(input.handoff.acceptance), verify: cleanStringList(input.handoff.verify) };
  const retryable = grant?.oneShotIrreversible === true
    ? false
    : (typeof input.retryable === "boolean" ? input.retryable : mode === "action" && (grant?.oneShotIrreversible === false || retry === "auto"));
  const join: JoinPolicy = input.join === "settled" ? "settled" : "all";
  return {
    id, title, goal, mode, ...(grant ? { grant } : {}), dependsOn: [...new Set(cleanStringList(input.dependsOn) ?? [])], join,
    ...(typeof input.agent === "string" && input.agent.trim() ? { agent: input.agent.trim() } : {}),
    ...(typeof input.instructions === "string" && input.instructions.trim() ? { instructions: input.instructions.trim() } : {}),
    ...(typeof input.model === "string" && input.model.trim() ? { model: input.model.trim() } : {}),
    acceptance, verify, handoff, useSkills: cleanStringList(input.useSkills), requiredTools: cleanStringList(input.requiredTools),
    ...(typeof input.review === "boolean" ? { review: input.review } : {}),
    ...(mode === "action" ? { retryable } : {}),
    status: "pending", attempt: 0, changedFiles: [], verifyRuns: [], spentUsd: 0,
  };
}
function validateStepFields(step: StepState, steps: readonly StepState[]): void {
  if (!STEP_ID_RE.test(step.id)) throw new Error(`Invalid step id "${step.id}": use 1-48 alphanumeric, "-" or "_" characters.`);
  if (!step.goal) throw new Error(`Step "${step.id}" must provide a non-empty goal.`);
  if (!STEP_MODES.has(step.mode)) throw new Error(`Step "${step.id}" has invalid mode "${String(step.mode)}"; expected "read", "check", "action", or "write".`);
  if (step.dependsOn.includes(step.id)) throw new Error(`Step "${step.id}" cannot depend on itself.`);
  const commands = stepCommands(step) ?? [];
  const count = commands.length;
  if (count > 20) throw new Error(`Step "${step.id}" has ${count} verify commands (max 20).`);
  for (const dep of step.dependsOn) if (!steps.some(s => s.id === dep)) throw new Error(`Step "${step.id}" depends on unknown step "${dep}".`);
  if (step.mode === "read" && count && (!step.grant?.exec || step.grant.exec === "none")) {
    throw new Error(`Read-only step "${step.id}" cannot run verify commands; use mode="check" for isolated local verification.`);
  }
  if (step.join === "settled" && step.mode !== "read") {
    throw new Error(`Step "${step.id}" uses join="settled", which is only supported on mode="read" synthesis/comparison steps.`);
  }
  assertValidVerifyCommands(commands, `Step "${step.id}"`);
  const badTool = step.requiredTools?.find((t) => HARNESS_TOOL_SET.has(t.trim()));
  if (badTool) {
    throw new Error(`Step "${step.id}" lists main-session OMP tool "${badTool}" in requiredTools; call ${badTool} directly in the main session instead of inside dag_run.`);
  }
}
function assertAcyclic(steps: readonly StepState[]): void {
  const remaining = new Map(steps.map(s => [s.id, s]));
  while (remaining.size) {
    const wave = [...remaining.values()].filter(s => s.dependsOn.every(id => !remaining.has(id)));
    if (!wave.length) throw new Error("Plan steps contain a dependency cycle.");
    for (const step of wave) remaining.delete(step.id);
  }
}
const ACTIVE_STEP_STATUSES = new Set<string>(["pending", "running", "paused", "waiting_decision"]);
export const isStepActive = (step: Pick<StepState, "status">): boolean => ACTIVE_STEP_STATUSES.has(step.status);
export const endedWithoutPassing = (step: StepState) => step.status === "failed" || step.status === "cancelled" || step.status === "skipped";
export const isUnfinishedStep = (step: StepState) => endedWithoutPassing(step);
export const skippedStepOutcome = (step: StepState, finishedAt: number): Partial<StepState> => ({
  status: step.status === "waiting_decision" ? "cancelled" : "skipped",
  decision: undefined, finishedAt,
});
export const isStepRetryable = (step: Pick<StepState, "mode" | "retryable">): boolean =>
  step.mode === "action" && step.retryable !== false;
export function assertAcyclicAndBounded(steps: readonly StepState[]): void {
  if (steps.length === 0) throw new Error("Plan must contain at least 1 step.");
  if (steps.length > MAX_STEPS_PER_RUN) throw new Error(`Plan has ${steps.length} steps, exceeding max ${MAX_STEPS_PER_RUN}.`);
  const byLower = new Set<string>();
  for (const step of steps) {
    const lower = step.id.toLowerCase();
    if (byLower.has(lower)) throw new Error(`Duplicate or case-colliding step id "${step.id}".`);
    byLower.add(lower);
    validateStepFields(step, steps);
  }
  assertAcyclic(steps);
}
export function buildDagSteps(inputs: readonly StepInput[], retry?: ActionRetry): StepState[] {
  const steps = inputs.map(s => toInitialStepState(s, retry));
  assertAcyclicAndBounded(steps);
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
    const deadDeps = dependencies(step, existingById).filter(endedWithoutPassing);
    if (deadDeps.length > 0) {
      throw new Error(`Step "${step.id}" cannot depend on unsatisfied step(s): ${deadDeps.map((d) => `${d.id}(${d.status})`).join(", ")}.`);
    }
  }
  const merged = [...existing, ...added];
  assertAcyclicAndBounded(merged);
  return merged;
}
const dependencies = (step: StepState, byId: ReadonlyMap<string, StepState>) =>
  step.dependsOn.map(id => byId.get(id)).filter((s): s is StepState => Boolean(s));
const passed = (step: StepState) => step.status === "passed";
export function isStepReady(step: StepState, byId: ReadonlyMap<string, StepState>): boolean {
  const deps = dependencies(step, byId);
  if (step.status !== "pending" || deps.length !== step.dependsOn.length) return false;
  if (step.join === "settled") return deps.length > 0 && deps.every(d => !isStepActive(d)) && deps.some(passed);
  return deps.every(passed);
}
export function isStepUnsatisfiable(step: StepState, byId: ReadonlyMap<string, StepState>): boolean {
  if (step.status !== "pending" && step.status !== "paused") return false;
  const deps = dependencies(step, byId);
  if (deps.length !== step.dependsOn.length) return true;
  if (step.join === "settled") return !deps.some(isStepActive) && !deps.some(passed);
  return !deps.every(dep => passed(dep) || isStepActive(dep));
}
const indexById = <T extends { id: string }>(steps: readonly T[]): Map<string, T> => new Map(steps.map((s) => [s.id, s]));
export const findReadySteps = (steps: readonly StepState[]): StepState[] => {
  const byId = indexById(steps);
  return steps.filter((s) => isStepReady(s, byId));
};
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
export const collectAncestorDistances = (ids: readonly string[], byId: ReadonlyMap<string, StepState>) =>
  ancestorDistances(ids, byId, s => s.dependsOn);
export const collectAncestorIds = (ids: readonly string[], byId: ReadonlyMap<string, { dependsOn?: readonly string[] }>) =>
  new Set(ancestorDistances(ids, byId, s => s.dependsOn ?? []).keys());
function pruneDominatedSteps(candidates: readonly StepState[], byId: ReadonlyMap<string, StepState>): StepState[] {
  if (candidates.length <= 1) return [...candidates];
  const covered = collectAncestorDistances(candidates.flatMap(s => s.dependsOn), byId);
  return candidates.filter((s) => !covered.has(s.id));
}
export function findTerminalModeIds(steps: ReadonlyArray<{ id: string; mode?: string; dependsOn?: readonly string[] }>, modes: ReadonlySet<string>): Set<string> {
  const relevant = steps.filter((s) => Boolean(s.mode && modes.has(s.mode)));
  const ancestors = collectAncestorIds(relevant.flatMap((s) => s.dependsOn ?? []), indexById(steps));
  return new Set(relevant.filter((s) => !ancestors.has(s.id)).map((s) => s.id));
}
export function collectUpstreamWriteSteps(step: StepState, steps: readonly StepState[]): StepState[] {
  const byId = indexById(steps), result: StepState[] = [], seen = new Set<string>();
  const walk = (cur: StepState): void => {
    for (const dep of dependencies(cur, byId)) {
      if (!passed(dep) || seen.has(dep.id)) continue;
      seen.add(dep.id);
      if (dep.commitSha) result.push(dep); else walk(dep);
    }
  };
  walk(step);
  return pruneDominatedSteps(result, byId);
}
export function resolveCommonWriteAncestor(
  steps: readonly StepState[], leftSteps: StepState | readonly StepState[], rightStep: StepState,
): { ref?: string; ambiguous?: boolean } {
  const byId = indexById(steps), leftList = Array.isArray(leftSteps) ? leftSteps : [leftSteps];
  const ancL = collectAncestorDistances(leftList.map((s) => s.id), byId);
  const ancR = collectAncestorDistances([rightStep.id], byId);
  const common = steps.filter((s) => ancL.has(s.id) && ancR.has(s.id) && s.status === "passed" && Boolean(s.commitSha));
  if (common.length === 0) return {};
  const top = pruneDominatedSteps(common, byId);
  return top.length > 1 ? { ambiguous: true } : { ref: top[0]?.commitSha };
}
export function collectTerminalWriteSteps(steps: readonly StepState[]): StepState[] {
  const writes = steps.filter(s => passed(s) && Boolean(s.commitSha));
  const covered = new Set(writes.flatMap(s => collectUpstreamWriteSteps(s, steps)));
  return writes.filter(s => !covered.has(s));
}
export function resolveDeliverableWriteSteps(run: Pick<RunState, "steps" | "deliveryPolicy" | "selectedWinnerStepId">): StepState[] {
  const terminal = collectTerminalWriteSteps(run.steps);
  if (run.deliveryPolicy !== "select") return terminal;
  if (!run.selectedWinnerStepId) return [];
  return terminal.filter(s => s.id === run.selectedWinnerStepId);
}
export const winnerLineageIds = (steps: readonly StepState[], winnerId: string): Set<string> =>
  collectAncestorIds([winnerId], indexById(steps));
export function isAwaitingWinnerSelect(run: Pick<RunState, "steps" | "deliveryPolicy" | "selectedWinnerStepId">): boolean {
  return run.deliveryPolicy === "select" && !run.selectedWinnerStepId && !run.steps.some(isStepActive) && collectTerminalWriteSteps(run.steps).length > 0;
}
export function isLinearPlan(steps: readonly StepState[]): boolean {
  if (steps.length <= 1) return true;
  const ids = new Set(steps.map(s => s.id));
  const parents = steps.flatMap(s => s.dependsOn);
  return steps.every(s => s.dependsOn.length <= 1) && parents.every(id => ids.has(id))
    && parents.length === steps.length - 1 && new Set(parents).size === parents.length;
}
export function projectRunStatus(steps: readonly StepState[], deliveryPolicy?: DeliveryPolicy, selectedWinnerStepId?: string): RunStatus {
  if (steps.some((s) => s.status === "running")) return "running";
  if (steps.some((s) => s.status === "waiting_decision")) return "waiting_decision";
  if (steps.some((s) => s.status === "paused")) return "paused";
  if (steps.some((s) => s.status === "pending")) return "running";
  if (deliveryPolicy === "select") {
    const candidates = collectTerminalWriteSteps(steps);
    if (!selectedWinnerStepId) {
      if (candidates.length > 0) return "paused";
      if (steps.some(s => s.status === "failed")) return "failed";
      return steps.some(s => s.status === "cancelled") ? "cancelled" : "completed";
    }
    const lineage = winnerLineageIds(steps, selectedWinnerStepId);
    const bad = steps.filter(s => lineage.has(s.id) && isUnfinishedStep(s));
    if (bad.length) return "failed";
    return candidates.some(c => c.id === selectedWinnerStepId) ? "ready_to_apply" : "completed";
  }
  const incomplete = steps.filter(isUnfinishedStep);
  const hasMutations = steps.some((s) => s.status === "passed" && (Boolean(s.commitSha) || s.changedFiles.length > 0));
  if (incomplete.length) return hasMutations || incomplete.some(s => s.status === "failed") ? "failed" : "cancelled";
  return hasMutations ? "ready_to_apply" : "completed";
}

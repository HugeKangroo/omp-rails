import { inferStepModeFromGrant } from "./capability-grant.ts";
import { cleanStringList, parseWorkflowzList } from "./paths.ts";
import { HARNESS_TOOL_SET, type ActionRetry, type DeliveryPolicy, type JoinPolicy, type RunState,
  type RunStatus, type StepInput, type StepMode, type StepState, type StepWhenCondition } from "./types.ts";
const MAX_STEPS_PER_RUN = 24;
export const MAX_REPLANS_PER_RUN = 2;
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
export function stepCommands(step: Pick<StepInput, "verify" | "handoff">) {
  const extra = step.handoff?.verify?.filter(command => !step.verify?.includes(command));
  return extra?.length ? [...(step.verify ?? []), ...new Set(extra)] : step.verify;
}
export function parseWhenCondition(raw: unknown): StepWhenCondition {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error('Invalid step "when" condition: expected an object with non-empty "step".');
  const rec = raw as Record<string, unknown>, step = typeof rec.step === "string" ? rec.step.trim() : "";
  if (!step) throw new Error('Invalid step "when" condition: expected an object with non-empty "step".');
  return {
    step,
    ...(typeof rec.path === "string" && rec.path.trim() ? { path: rec.path.trim() } : {}),
    ...(Object.hasOwn(rec, "equals") ? { equals: rec.equals } : {}),
    ...(Object.hasOwn(rec, "notEquals") ? { notEquals: rec.notEquals } : {}),
    ...(Array.isArray(rec.in) ? { in: rec.in } : {}),
    ...(typeof rec.exists === "boolean" ? { exists: rec.exists } : {}),
  };
}
const trimOpt = (raw: unknown): string | undefined => typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
function toInitialStepState(input: StepInput, retry: ActionRetry = "auto"): StepState {
  if (!input || typeof input !== "object") throw new Error("Each step must be an object.");
  const id = trimOpt(input.id) ?? "", title = trimOpt(input.title) ?? id, goal = trimOpt(input.goal) ?? "";
  const kind = input.kind === "replan" ? "replan" : undefined;
  const grant = input.grant, mode = (input.mode ?? inferStepModeFromGrant(grant) ?? (kind === "replan" ? "read" : "")) as StepMode;
  const when = input.when !== undefined ? parseWhenCondition(input.when) : undefined;
  const depList = cleanStringList(input.dependsOn) ?? [];
  if (when && !depList.includes(when.step)) depList.push(when.step);
  const workflowz = parseWorkflowzList(input.workflowz, input.workflows);
  const agent = trimOpt(input.agent), instructions = trimOpt(input.instructions), model = trimOpt(input.model);
  const handoff = input.handoff && { acceptance: cleanStringList(input.handoff.acceptance), verify: cleanStringList(input.handoff.verify) };
  const retryable = grant?.oneShotIrreversible === true
    ? false
    : (typeof input.retryable === "boolean" ? input.retryable : mode === "action" && (grant?.oneShotIrreversible === false || retry === "auto"));
  const review = typeof input.review === "boolean" ? input.review : (kind === "replan" ? false : undefined);
  const join: JoinPolicy = input.join === "settled" ? "settled" : "all";
  return {
    id, title, goal, mode, ...(kind ? { kind } : {}), ...(when ? { when } : {}), ...(grant ? { grant } : {}),
    ...(input.output !== undefined ? { output: input.output } : {}), ...(workflowz?.length ? { workflowz, workflows: workflowz } : {}),
    dependsOn: [...new Set(depList)], join,
    ...(agent ? { agent } : {}), ...(instructions ? { instructions } : {}), ...(model ? { model } : {}),
    acceptance: cleanStringList(input.acceptance), verify: cleanStringList(input.verify), handoff,
    useSkills: cleanStringList(input.useSkills), requiredTools: cleanStringList(input.requiredTools),
    ...(review !== undefined ? { review } : {}), ...(mode === "action" ? { retryable } : {}),
    status: "pending", attempt: 0, changedFiles: [], verifyRuns: [], spentUsd: 0,
  };
}
export const stepNeedsIsolation = (s: Pick<StepState, "mode" | "grant" | "workflowz" | "workflows">): boolean =>
  s.mode !== "read" || Boolean(s.workflowz?.length || s.workflows?.length)
  || Boolean(s.grant?.exec && s.grant.exec !== "none") || Boolean((s.grant?.delegate?.maxDepth ?? 0) >= 1) || s.grant?.fs === "write";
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
export const isUnfinishedStep = (step: StepState) => step.status === "failed" || step.status === "cancelled" || (step.status === "skipped" && !step.skippedByWhen);
const isWhenSkipped = (step: StepState) => step.status === "skipped" && step.skippedByWhen === true;
export function evaluateStepWhen(when: StepWhenCondition, byId: ReadonlyMap<string, StepState>): "pending" | "true" | "false" {
  const src = byId.get(when.step);
  if (!src) return "false";
  if (isStepActive(src)) return "pending";
  if (src.status !== "passed") return "false";
  let val: unknown = src.structuredOutput;
  if (when.path) {
    for (const seg of when.path.replace(/^\$\.?/, "").split(/[./]/).filter(Boolean)) {
      val = val && typeof val === "object" && Object.hasOwn(val, seg) ? (val as Record<string, unknown>)[seg] : undefined;
    }
  }
  const hasPred = Object.hasOwn(when, "exists") || Object.hasOwn(when, "equals") || Object.hasOwn(when, "notEquals") || Array.isArray(when.in);
  if (!hasPred) return val ? "true" : "false";
  if (Object.hasOwn(when, "exists") && (val !== undefined) !== when.exists) return "false";
  if (Object.hasOwn(when, "equals") && JSON.stringify(val) !== JSON.stringify(when.equals)) return "false";
  if (Object.hasOwn(when, "notEquals") && JSON.stringify(val) === JSON.stringify(when.notEquals)) return "false";
  if (Array.isArray(when.in) && !when.in.some((x) => JSON.stringify(val) === JSON.stringify(x))) return "false";
  return "true";
}
export function isConditionallySkipped(step: StepState, byId: ReadonlyMap<string, StepState>): boolean {
  if (step.when) {
    const src = byId.get(step.when.step);
    if (src && !isStepActive(src) && (passed(src) || isWhenSkipped(src)) && evaluateStepWhen(step.when, byId) === "false") return true;
  }
  const deps = dependencies(step, byId);
  return deps.length > 0 && deps.length === step.dependsOn.length && deps.every(isWhenSkipped);
}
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
const passedOrWhenSkipped = (step: StepState) => passed(step) || isWhenSkipped(step);
export function isStepReady(step: StepState, byId: ReadonlyMap<string, StepState>): boolean {
  const deps = dependencies(step, byId);
  if (step.status !== "pending" || deps.length !== step.dependsOn.length) return false;
  if (step.when && evaluateStepWhen(step.when, byId) !== "true") return false;
  if (step.join === "settled") return deps.length > 0 && deps.every(d => !isStepActive(d)) && deps.some(passed);
  return deps.length === 0 ? true : (deps.some(passed) && deps.every(passedOrWhenSkipped));
}
export function isStepUnsatisfiable(step: StepState, byId: ReadonlyMap<string, StepState>): boolean {
  if (step.status !== "pending" && step.status !== "paused") return false;
  const deps = dependencies(step, byId);
  if (deps.length !== step.dependsOn.length) return true;
  if (step.when && evaluateStepWhen(step.when, byId) === "false") return true;
  if (step.join === "settled") return !deps.some(isStepActive) && !deps.some(passed);
  if (deps.length > 0 && deps.every(isWhenSkipped)) return true;
  return !deps.every(dep => passedOrWhenSkipped(dep) || isStepActive(dep));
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
      if ((!passed(dep) && !isWhenSkipped(dep)) || seen.has(dep.id)) continue;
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
  if (steps.some((s) => s.kind === "replan" || Boolean(s.when))) return false;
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

import type { JoinPolicy, RunStatus, StepInput, StepState } from "./types.ts";

const MAX_STEPS_PER_RUN = 16;
const MAX_FANOUT_PER_WAVE = 4;
const STEP_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;

const cleanStringList = (raw: unknown): string[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean);
  return out.length > 0 ? out : undefined;
};

export function toInitialStepState(input: StepInput): StepState {
  if (!input || typeof input !== "object") throw new Error("Each step must be an object.");
  const id = typeof input.id === "string" ? input.id.trim() : "";
  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : id;
  const goal = typeof input.goal === "string" ? input.goal.trim() : "";
  const acceptance = cleanStringList(input.acceptance);
  const verify = cleanStringList(input.verify);
  return {
    id,
    title,
    goal,
    mode: input.mode,
    dependsOn: [...new Set(cleanStringList(input.dependsOn) ?? [])],
    join: input.join ?? "all",
    ...(typeof input.agent === "string" && input.agent.trim() ? { agent: input.agent.trim() } : {}),
    ...(typeof input.instructions === "string" && input.instructions.trim() ? { instructions: input.instructions.trim() } : {}),
    ...(typeof input.model === "string" && input.model.trim() ? { model: input.model.trim() } : {}),
    ...(acceptance ? { acceptance } : {}),
    ...(verify ? { verify } : {}),
    ...(input.review !== undefined ? { review: input.review } : {}),
    status: "pending",
    attempt: 0,
    changedFiles: [],
    verifyRuns: [],
    spentUsd: 0,
  };
}

function validateStepFields(step: StepState): void {
  if (!STEP_ID_RE.test(step.id)) {
    throw new Error(`Invalid step id "${step.id}": use 1-48 alphanumeric, "-" or "_" characters.`);
  }
  if (!step.goal) {
    throw new Error(`Step "${step.id}" must provide a non-empty goal.`);
  }
  if (step.mode !== "read" && step.mode !== "write") {
    throw new Error(`Step "${step.id}" has invalid mode "${String(step.mode)}"; expected "read" or "write".`);
  }
  if (step.join !== "all" && step.join !== "first_pass") {
    throw new Error(`Step "${step.id}" has invalid join "${String(step.join)}"; expected "all" or "first_pass".`);
  }
  if (step.dependsOn.includes(step.id)) {
    throw new Error(`Step "${step.id}" cannot depend on itself.`);
  }
}

function assertAcyclicAndBounded(steps: readonly StepState[], checkActiveFanoutOnly = false): void {
  if (steps.length === 0) throw new Error("Plan must contain at least 1 step.");
  if (steps.length > MAX_STEPS_PER_RUN) {
    throw new Error(`Plan has ${steps.length} steps, exceeding max ${MAX_STEPS_PER_RUN}.`);
  }
  const byId = new Map<string, StepState>();
  for (const step of steps) {
    validateStepFields(step);
    if (byId.has(step.id)) throw new Error(`Duplicate step id "${step.id}".`);
    byId.set(step.id, step);
  }
  for (const step of steps) {
    for (const dep of step.dependsOn) {
      if (!byId.has(dep)) {
        throw new Error(`Step "${step.id}" depends on unknown step "${dep}".`);
      }
    }
  }
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const step of steps) {
    inDegree.set(step.id, step.dependsOn.length);
    for (const dep of step.dependsOn) {
      const list = children.get(dep) ?? [];
      list.push(step.id);
      children.set(dep, list);
    }
  }
  let wave = steps.filter((s) => (inDegree.get(s.id) ?? 0) === 0).map((s) => s.id);
  let visited = 0;
  const isActiveWaveNode = (id: string) => {
    const st = byId.get(id)?.status;
    return st === "pending" || st === "running" || st === "paused" || st === "waiting_decision";
  };
  while (wave.length > 0) {
    const fanout = checkActiveFanoutOnly ? wave.filter(isActiveWaveNode).length : wave.length;
    if (fanout > MAX_FANOUT_PER_WAVE) {
      throw new Error(`Parallel wave has ${fanout} concurrent steps (limit ${MAX_FANOUT_PER_WAVE}).`);
    }
    const nextWave: string[] = [];
    for (const id of wave) {
      visited += 1;
      for (const child of children.get(id) ?? []) {
        const rem = (inDegree.get(child) ?? 1) - 1;
        inDegree.set(child, rem);
        if (rem === 0) nextWave.push(child);
      }
    }
    wave = nextWave;
  }
  if (visited !== steps.length) {
    throw new Error("Plan steps contain a dependency cycle.");
  }
}

export function buildDagSteps(inputs: readonly StepInput[]): StepState[] {
  const steps = inputs.map(toInitialStepState);
  assertAcyclicAndBounded(steps, false);
  return steps;
}

/**
 * Append-Only DAG expansion: only adds brand-new pending steps without mutating
 * any completed, running, or existing step.
 */
export function extendDagSteps(existing: readonly StepState[], additions: readonly StepInput[]): StepState[] {
  if (additions.length === 0) throw new Error("extend requires at least 1 new step.");
  const existingIds = new Set(existing.map((s) => s.id));
  const added = additions.map(toInitialStepState);
  for (const step of added) {
    if (existingIds.has(step.id)) {
      throw new Error(`Cannot overwrite existing step "${step.id}"; extend is append-only.`);
    }
  }
  const merged = [...existing, ...added];
  assertAcyclicAndBounded(merged, true);
  return merged;
}

export function isStepReady(step: StepState, byId: ReadonlyMap<string, StepState>): boolean {
  if (step.status !== "pending") return false;
  if (step.dependsOn.length === 0) return true;
  const depStates = step.dependsOn.map((id) => byId.get(id)).filter((s): s is StepState => Boolean(s));
  if (depStates.length !== step.dependsOn.length) return false;
  if (step.join === "first_pass") {
    return depStates.some((d) => d.status === "passed");
  }
  return depStates.every((d) => d.status === "passed");
}

export function findReadySteps(steps: readonly StepState[]): StepState[] {
  const byId = new Map(steps.map((s) => [s.id, s]));
  return steps.filter((s) => isStepReady(s, byId));
}

export function selectFirstPassWinner(readyStep: StepState, steps: readonly StepState[]): StepState | null {
  if (readyStep.join !== "first_pass") return null;
  const byId = new Map(steps.map((s) => [s.id, s]));
  if (readyStep.winnerStepId) {
    const pinned = byId.get(readyStep.winnerStepId);
    if (pinned?.status === "passed") return pinned;
  }
  const passed = readyStep.dependsOn
    .map((id) => byId.get(id))
    .filter((d): d is StepState => Boolean(d && d.status === "passed"))
    .sort((a, b) => (a.finishedAt ?? Number.MAX_SAFE_INTEGER) - (b.finishedAt ?? Number.MAX_SAFE_INTEGER));
  return passed[0] ?? null;
}

function collectAncestorIds(startIds: readonly string[], byId: ReadonlyMap<string, StepState>): Set<string> {
  const seen = new Set<string>();
  const stack = [...startIds];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const node = byId.get(id);
    if (node) stack.push(...node.dependsOn);
  }
  return seen;
}

/**
 * For a `join: "first_pass"` step that just became ready, returns all losing sibling
 * branches (direct losing deps and their exclusive ancestors not shared with the winner).
 */
export function findSupersededSiblings(readyStep: StepState, steps: readonly StepState[]): StepState[] {
  const winner = selectFirstPassWinner(readyStep, steps);
  if (!winner) return [];
  const byId = new Map(steps.map((s) => [s.id, s]));
  const winnerAncestors = collectAncestorIds([winner.id], byId);
  const loserRoots = readyStep.dependsOn.filter((id) => id !== winner.id);
  const loserBranch = collectAncestorIds(loserRoots, byId);
  return [...loserBranch]
    .filter((id) => !winnerAncestors.has(id))
    .map((id) => byId.get(id))
    .filter((d): d is StepState => Boolean(d && d.status !== "skipped" && d.status !== "cancelled" && d.status !== "failed"));
}

/**
 * Collects the nearest ancestor write commits feeding a step (walking through read-only
 * ancestors so a write step following a read step still inherits prior commits).
 */
export function collectUpstreamWriteSteps(step: StepState, steps: readonly StepState[]): StepState[] {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const result: StepState[] = [];
  const seen = new Set<string>();
  const walk = (cur: StepState): void => {
    const candidates = cur.join === "first_pass"
      ? (() => {
          const w = selectFirstPassWinner(cur, steps);
          return w ? [w.id] : [];
        })()
      : cur.dependsOn;
    for (const id of candidates) {
      if (seen.has(id)) continue;
      seen.add(id);
      const dep = byId.get(id);
      if (!dep || dep.status !== "passed" || dep.supersededByFirstPass) continue;
      if (dep.commitSha) {
        result.push(dep);
      } else {
        walk(dep);
      }
    }
  };
  walk(step);
  return result;
}

/**
 * Collects terminal write steps (passed non-superseded write steps that no other
 * passed write step supersedes via dependency) for final candidate integration.
 */
export function collectTerminalWriteSteps(steps: readonly StepState[]): StepState[] {
  const passedWrites = steps.filter((s) => s.status === "passed" && Boolean(s.commitSha) && !s.supersededByFirstPass);
  if (passedWrites.length <= 1) return passedWrites;
  const byId = new Map(steps.map((s) => [s.id, s]));
  const covered = new Set<string>();
  for (const step of steps) {
    if (step.status !== "passed") continue;
    if (step.join === "first_pass") {
      const winner = selectFirstPassWinner(step, steps);
      if (winner) {
        const winnerAnc = collectAncestorIds([winner.id], byId);
        const loserAnc = collectAncestorIds(step.dependsOn.filter((id) => id !== winner.id), byId);
        for (const id of loserAnc) if (!winnerAnc.has(id)) covered.add(id);
      }
    }
    if (step.commitSha && !step.supersededByFirstPass) {
      for (const anc of collectUpstreamWriteSteps(step, steps)) covered.add(anc.id);
    }
  }
  return passedWrites.filter((s) => !covered.has(s.id));
}

export function isStepUnsatisfiable(step: StepState, byId: ReadonlyMap<string, StepState>): boolean {
  if (step.status !== "pending" && step.status !== "paused") return false;
  const deps = step.dependsOn.map((id) => byId.get(id)).filter((s): s is StepState => Boolean(s));
  const terminalFail = (s: StepState) => s.status === "failed" || s.status === "cancelled" || s.status === "skipped";
  if (step.join === "first_pass") {
    return deps.length > 0 && deps.every(terminalFail);
  }
  return deps.some(terminalFail);
}

export function isLinearPlan(steps: readonly StepState[]): boolean {
  if (steps.length <= 1) return true;
  const byId = new Map(steps.map((s) => [s.id, s]));
  const childCount = new Map<string, number>();
  let roots = 0;
  for (const s of steps) {
    if (s.dependsOn.length === 0) roots += 1;
    else if (s.dependsOn.length > 1) return false;
    else {
      const parent = s.dependsOn[0]!;
      if (!byId.has(parent)) return false;
      childCount.set(parent, (childCount.get(parent) ?? 0) + 1);
    }
  }
  if (roots !== 1) return false;
  return [...childCount.values()].every((c) => c <= 1);
}

export function projectRunStatus(steps: readonly StepState[], budgetPaused = false): RunStatus {
  if (steps.some((s) => s.status === "running")) return "running";
  if (budgetPaused || steps.some((s) => s.status === "waiting_decision")) return "waiting_decision";
  if (steps.some((s) => s.status === "paused")) return "paused";
  if (steps.some((s) => s.status === "pending")) return "running";
  if (steps.some((s) => s.status === "failed")) return "failed";
  if (steps.some((s) => s.status === "cancelled")) return "cancelled";
  if (steps.every((s) => s.status === "skipped")) return "cancelled";
  const hasMutations = steps.some((s) => s.status === "passed" && !s.supersededByFirstPass && (Boolean(s.commitSha) || s.changedFiles.length > 0));
  return hasMutations ? "ready_to_apply" : "completed";
}

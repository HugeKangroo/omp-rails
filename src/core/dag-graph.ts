import type { JoinPolicy, RunStatus, StepInput, StepState } from "./types.ts";

const MAX_STEPS_PER_RUN = 16;
const MAX_FANOUT_PER_WAVE = 4;
const STEP_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;

export const cleanStringList = (raw: unknown): string[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean);
  return out.length > 0 ? out : undefined;
};

export function toInitialStepState(input: StepInput): StepState {
  if (!input || typeof input !== "object") throw new Error("Each step must be an object.");
  const id = typeof input.id === "string" ? input.id.trim() : "";
  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : id;
  const goal = typeof input.goal === "string" ? input.goal.trim() : "";
  const acceptance = cleanStringList(input.acceptance), verify = cleanStringList(input.verify);
  return {
    id, title, goal, mode: input.mode, dependsOn: [...new Set(cleanStringList(input.dependsOn) ?? [])], join: input.join ?? "all",
    ...(typeof input.agent === "string" && input.agent.trim() ? { agent: input.agent.trim() } : {}),
    ...(typeof input.instructions === "string" && input.instructions.trim() ? { instructions: input.instructions.trim() } : {}),
    ...(typeof input.model === "string" && input.model.trim() ? { model: input.model.trim() } : {}),
    ...(acceptance ? { acceptance } : {}), ...(verify ? { verify } : {}),
    ...(typeof input.review === "boolean" ? { review: input.review } : {}),
    ...(typeof input.retryable === "boolean" && input.mode !== "read" ? { retryable: input.retryable } : {}),
    status: "pending", attempt: 0, changedFiles: [], verifyRuns: [], spentUsd: 0,
  };
}

function validateStepFields(step: StepState): void {
  if (!STEP_ID_RE.test(step.id)) throw new Error(`Invalid step id "${step.id}": use 1-48 alphanumeric, "-" or "_" characters.`);
  if (!step.goal) throw new Error(`Step "${step.id}" must provide a non-empty goal.`);
  if (step.mode !== "read" && step.mode !== "action" && step.mode !== "write") throw new Error(`Step "${step.id}" has invalid mode "${String(step.mode)}"; expected "read", "action", or "write".`);
  if (step.join !== "all" && step.join !== "first_pass") throw new Error(`Step "${step.id}" has invalid join "${String(step.join)}"; expected "all" or "first_pass".`);
  if (step.dependsOn.includes(step.id)) throw new Error(`Step "${step.id}" cannot depend on itself.`);
  if (step.verify && step.verify.length > 5) throw new Error(`Step "${step.id}" has ${step.verify.length} verify commands (max 5).`);
  if (step.mode === "read" && step.verify?.length) throw new Error(`Read-only step "${step.id}" cannot run shell verify commands; use mode="action" or "write" instead.`);
}

function runKahnWaves(nodes: readonly StepState[], depsOf: (step: StepState) => readonly string[], maxFanout?: number): number {
  const inDeg = new Map<string, number>(), children = new Map<string, string[]>();
  for (const s of nodes) {
    const deps = depsOf(s);
    inDeg.set(s.id, deps.length);
    for (const d of deps) { const list = children.get(d) ?? []; list.push(s.id); children.set(d, list); }
  }
  let wave = nodes.filter((s) => (inDeg.get(s.id) ?? 0) === 0).map((s) => s.id), visited = 0;
  while (wave.length > 0) {
    if (maxFanout !== undefined && wave.length > maxFanout) throw new Error(`Parallel wave has ${wave.length} concurrent steps (limit ${maxFanout}).`);
    const next: string[] = [];
    for (const id of wave) {
      visited += 1;
      for (const ch of children.get(id) ?? []) { const rem = (inDeg.get(ch) ?? 1) - 1; inDeg.set(ch, rem); if (rem === 0) next.push(ch); }
    }
    wave = next;
  }
  return visited;
}

const ACTIVE_STEP_STATUSES = new Set<string>(["pending", "running", "paused", "waiting_decision"]);
export const isStepActive = (step: Pick<StepState, "status">): boolean => ACTIVE_STEP_STATUSES.has(step.status);
export const isStepRetryable = (step: Pick<StepState, "mode" | "retryable">): boolean =>
  step.mode === "action" ? step.retryable !== false : step.retryable === true;

function assertAcyclicAndBounded(steps: readonly StepState[], checkActiveFanoutOnly = false): void {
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
  if (runKahnWaves(steps, (s) => s.dependsOn, checkActiveFanoutOnly ? undefined : MAX_FANOUT_PER_WAVE) !== steps.length) throw new Error("Plan steps contain a dependency cycle.");
  if (checkActiveFanoutOnly) {
    const active = steps.filter(isStepActive);
    const activeSet = new Set(active.map((s) => s.id));
    runKahnWaves(active, (s) => s.dependsOn.filter((d) => activeSet.has(d)), MAX_FANOUT_PER_WAVE);
  }
}

export function buildDagSteps(inputs: readonly StepInput[]): StepState[] {
  const steps = inputs.map(toInitialStepState);
  assertAcyclicAndBounded(steps, false);
  return steps;
}

export function extendDagSteps(existing: readonly StepState[], additions: readonly StepInput[]): StepState[] {
  if (additions.length === 0) throw new Error("extend requires at least 1 new step.");
  const existingById = new Map(existing.map((s) => [s.id, s]));
  const existingLowerIds = new Set(existing.map((s) => s.id.toLowerCase()));
  const added = additions.map(toInitialStepState);
  const isDeadDep = (s: StepState): boolean =>
    s.status === "failed" || s.status === "cancelled" || s.status === "skipped" || s.supersededByFirstPass === true;
  for (const step of added) {
    if (existingLowerIds.has(step.id.toLowerCase())) {
      throw new Error(`Cannot overwrite or case-collide with existing step "${step.id}"; extend is append-only.`);
    }
    const existingDeps = step.dependsOn.map((id) => existingById.get(id)).filter((s): s is StepState => Boolean(s));
    const deadDeps = existingDeps.filter(isDeadDep);
    if (deadDeps.length > 0) {
      const detail = deadDeps.map((d) => `${d.id}(${d.supersededByFirstPass ? "superseded" : d.status})`).join(", ");
      throw new Error(`Step "${step.id}" cannot depend on unsatisfied/superseded step(s): ${detail}.`);
    }
    if (step.join === "first_pass" && existingDeps.length > 0) {
      const ids = existingDeps.map((d) => d.id).join(", ");
      throw new Error(`Extended step "${step.id}" with join="first_pass" cannot retroactively race pre-existing step(s) (${ids}); declare competing branches together upfront or as new steps.`);
    }
  }
  const existingIds = new Set(existing.map((s) => s.id));
  const merged = [...existing, ...added];
  assertAcyclicAndBounded(merged, true);
  const mergedById = new Map(merged.map((s) => [s.id, s]));
  for (const step of added) {
    if (step.join !== "first_pass" || step.dependsOn.length < 2) continue;
    const branchAncestors = step.dependsOn.map((id) => collectAncestorIds([id], mergedById));
    const shared = new Set([...branchAncestors[0]!].filter((id) => branchAncestors.every((set) => set.has(id))));
    const atRiskExisting = [...new Set(branchAncestors.flatMap((set) => [...set].filter((id) => !shared.has(id) && existingIds.has(id))))];
    if (atRiskExisting.length > 0) {
      throw new Error(`Extended step "${step.id}" with join="first_pass" cannot indirectly supersede pre-existing step(s) (${atRiskExisting.join(", ")}); use join="all" or race only newly added branches.`);
    }
  }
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

export function collectAncestorIds(startIds: readonly string[], byId: ReadonlyMap<string, StepState>): Set<string> {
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

export function collectEffectiveAncestorIds(startIds: readonly string[], byId: ReadonlyMap<string, StepState>): Map<string, number> {
  const dist = new Map<string, number>();
  const queue: { id: string; depth: number }[] = startIds.map((id) => ({ id, depth: 0 }));
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (dist.has(cur.id)) continue;
    dist.set(cur.id, cur.depth);
    const node = byId.get(cur.id);
    if (!node) continue;
    const deps = node.join === "first_pass" && node.winnerStepId ? [node.winnerStepId] : node.dependsOn;
    for (const d of deps) if (!dist.has(d)) queue.push({ id: d, depth: cur.depth + 1 });
  }
  return dist;
}

function collectNeededByOthers(
  readyStepId: string,
  loserBranch: ReadonlySet<string>,
  steps: readonly StepState[],
  byId: ReadonlyMap<string, StepState>,
): Set<string> {
  const roots = steps
    .filter((s) => s.id !== readyStepId && !loserBranch.has(s.id) && !s.supersededByFirstPass && s.status !== "cancelled")
    .map((s) => s.id);
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id) || id === readyStepId) continue;
    seen.add(id);
    const node = byId.get(id);
    if (!node) continue;
    const deps = node.join === "first_pass" && node.winnerStepId ? [node.winnerStepId] : node.dependsOn;
    for (const d of deps) if (d !== readyStepId) stack.push(d);
  }
  return seen;
}

export function findSupersededSiblings(readyStep: StepState, steps: readonly StepState[]): StepState[] {
  const winner = selectFirstPassWinner(readyStep, steps);
  if (!winner) return [];
  const byId = new Map(steps.map((s) => [s.id, s]));
  const winnerAncestors = collectAncestorIds([winner.id], byId);
  const loserBranch = collectAncestorIds(readyStep.dependsOn.filter((id) => id !== winner.id), byId);
  const neededByOthers = collectNeededByOthers(readyStep.id, loserBranch, steps, byId);
  return [...loserBranch]
    .filter((id) => !winnerAncestors.has(id) && !neededByOthers.has(id))
    .map((id) => byId.get(id))
    .filter((d): d is StepState => Boolean(d && !d.supersededByFirstPass && d.status !== "skipped"));
}

const effectiveDepsOf = (s: StepState): readonly string[] =>
  s.join === "first_pass" && s.winnerStepId ? [s.winnerStepId] : s.dependsOn;

function pruneDominatedSteps(candidates: readonly StepState[], byId: ReadonlyMap<string, StepState>): StepState[] {
  if (candidates.length <= 1) return [...candidates];
  const covered = new Set<string>();
  for (const s of candidates) {
    const anc = collectEffectiveAncestorIds(effectiveDepsOf(s), byId);
    for (const other of candidates) if (other.id !== s.id && anc.has(other.id)) covered.add(other.id);
  }
  return candidates.filter((s) => !covered.has(s.id));
}

export function findTerminalModeIds(steps: ReadonlyArray<{ id: string; mode: string; dependsOn?: readonly string[] }>, modes: ReadonlySet<string>): Set<string> {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const hasDesc = new Set<string>();
  for (const s of steps) {
    if (!modes.has(s.mode)) continue;
    const seen = new Set<string>(), stack = [...(s.dependsOn ?? [])];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id); hasDesc.add(id);
      const node = byId.get(id);
      if (node?.dependsOn?.length) stack.push(...node.dependsOn);
    }
  }
  return new Set(steps.filter((s) => modes.has(s.mode) && !hasDesc.has(s.id)).map((s) => s.id));
}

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
  const ancL = new Map<string, number>();
  for (const s of leftList) {
    ancL.set(s.id, 0);
    for (const [id, d] of collectEffectiveAncestorIds(effectiveDepsOf(s), byId)) {
      if (!ancL.has(id) || d < ancL.get(id)!) ancL.set(id, d);
    }
  }
  const ancR = collectEffectiveAncestorIds(effectiveDepsOf(rightStep), byId);
  ancR.set(rightStep.id, 0);
  const common = steps.filter((s) => ancL.has(s.id) && ancR.has(s.id) && s.status === "passed" && Boolean(s.commitSha) && !s.supersededByFirstPass);
  if (common.length === 0) return {};
  const top = pruneDominatedSteps(common, byId)
    .sort((a, b) => ((ancL.get(a.id)! + ancR.get(a.id)!) - (ancL.get(b.id)! + ancR.get(b.id)!)) || a.id.localeCompare(b.id));
  if (top.length > 1) return { ambiguous: true };
  return { ref: top[0]?.commitSha };
}

export function findCommonWriteAncestorRef(
  steps: readonly StepState[], leftSteps: StepState | readonly StepState[], rightStep: StepState,
): string | undefined {
  const res = resolveCommonWriteAncestor(steps, leftSteps, rightStep);
  return res.ambiguous ? undefined : res.ref;
}

export function collectTerminalWriteSteps(steps: readonly StepState[]): StepState[] {
  const passedWrites = steps.filter((s) => s.status === "passed" && Boolean(s.commitSha) && !s.supersededByFirstPass);
  if (passedWrites.length === 0) return [];
  const covered = new Set<string>();
  for (const step of steps) {
    if (step.status !== "passed" || step.supersededByFirstPass) continue;
    if (step.join === "first_pass") {
      for (const sup of findSupersededSiblings(step, steps)) covered.add(sup.id);
    }
    if (step.commitSha) {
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
  const recoveredIds = new Set<string>();
  for (const s of steps) {
    if (s.status === "passed" && !s.supersededByFirstPass && s.join === "first_pass") {
      for (const sup of findSupersededSiblings(s, steps)) recoveredIds.add(sup.id);
    }
  }
  if (steps.some((s) => s.status === "failed" && !s.supersededByFirstPass && !recoveredIds.has(s.id))) return "failed";
  const hasMutations = steps.some((s) => s.status === "passed" && !s.supersededByFirstPass && (Boolean(s.commitSha) || s.changedFiles.length > 0));
  if (hasMutations) return "ready_to_apply";
  if (steps.some((s) => s.status === "cancelled" && !s.supersededByFirstPass && !recoveredIds.has(s.id))) return "cancelled";
  if (steps.every((s) => s.status === "skipped")) return "cancelled";
  return "completed";
}

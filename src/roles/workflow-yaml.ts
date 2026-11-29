import type {
  HumanNodeMode,
  HumanOptionAction,
  RoleWorkflowExitGateSpec,
  RoleWorkflowPhaseSpec,
  RoleWorkflowSpec,
} from "../core/graph-types.ts";
import {
  applyPhasePermissions,
  resolveGateRepairTargetPhase,
  resolveTopologicalWorkflowPhases,
  resolveWorkflowDeliveryPhaseIds,
} from "../core/scope.ts";
import type { EvidenceContractSpec, ExpectedCoverageSpec, RoleSpec } from "../core/types.ts";

const PHASE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const WORKFLOW_KEYS: Record<string, true> = {
  session: true, repair_entry: true, delivery_phase: true, max_repair_rounds: true, phases: true,
};
const PHASE_KEYS: Record<string, true> = {
  id: true, title: true, kind: true, depends_on: true, tools: true, writable: true,
  lock_protected: true, exit_artifacts: true, required_checks: true, exit_gate: true, repair_target: true, prompt: true, brief: true,
  options: true, allow_free_text: true, mode: true, option_actions: true,
  max_attempts: true, fallback_models: true,
};
const GATE_KEYS: Record<string, true> = { command: true, timeout_sec: true, expect_exit_code: true, parse_json_metrics_path: true };
const HUMAN_ACTIONS = new Set<HumanOptionAction>(["proceed", "hold", "cancel"]);

function parseOptionActions(raw: unknown, field: string, filePath: string): Record<string, HumanOptionAction> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${field} must be an object mapping option label to proceed|hold|cancel in ${filePath}`);
  }
  const out: Record<string, HumanOptionAction> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k.trim() || typeof v !== "string" || !HUMAN_ACTIONS.has(v as HumanOptionAction)) {
      throw new Error(`${field}["${k}"] must be "proceed", "hold", or "cancel" in ${filePath}`);
    }
    out[k.trim()] = v as HumanOptionAction;
  }
  return out;
}

function assertAllowed(obj: Record<string, unknown>, allowed: Record<string, true>, scope: string, filePath: string): void {
  for (const key of Object.keys(obj)) if (!allowed[key]) throw new Error(`Unknown ${scope} field "${key}" in ${filePath}`);
}
function readStr(val: unknown, field: string, filePath: string): string {
  if (typeof val !== "string" || !val.trim()) throw new Error(`${field} must be a non-empty string in ${filePath}`);
  return val.trim();
}
function readStrList(val: unknown, field: string, filePath: string): string[] {
  if (!Array.isArray(val) || val.some((x) => typeof x !== "string" || !x.trim())) throw new Error(`${field} must be an array of non-empty strings in ${filePath}`);
  return (val as string[]).map((s) => s.trim());
}

function parseExitGate(raw: unknown, field: string, filePath: string): RoleWorkflowExitGateSpec {
  if (typeof raw === "string" && raw.trim()) return { command: raw.trim() };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${field} must be an object or command string in ${filePath}`);
  const g = raw as Record<string, unknown>;
  assertAllowed(g, GATE_KEYS, field, filePath);
  const command = readStr(g.command, `${field}.command`, filePath);
  if (g.timeout_sec !== undefined && (typeof g.timeout_sec !== "number" || g.timeout_sec <= 0)) throw new Error(`${field}.timeout_sec must be a positive number in ${filePath}`);
  if (g.expect_exit_code !== undefined && !Number.isInteger(g.expect_exit_code)) throw new Error(`${field}.expect_exit_code must be an integer in ${filePath}`);
  return {
    command,
    ...(typeof g.timeout_sec === "number" ? { timeoutSec: g.timeout_sec } : {}),
    ...(typeof g.expect_exit_code === "number" ? { expectExitCode: g.expect_exit_code } : {}),
    ...(g.parse_json_metrics_path !== undefined ? { parseJsonMetricsPath: readStr(g.parse_json_metrics_path, `${field}.parse_json_metrics_path`, filePath) } : {}),
  };
}

export function parseRoleWorkflowYaml(raw: unknown, baseRole: RoleSpec, filePath: string): RoleWorkflowSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`workflow must be an object in ${filePath}`);
  const wf = raw as Record<string, unknown>;
  assertAllowed(wf, WORKFLOW_KEYS, "workflow", filePath);
  let session: "reuse" | "fresh" | undefined;
  if (wf.session !== undefined) {
    if (wf.session !== "reuse" && wf.session !== "fresh") throw new Error(`workflow.session must be "reuse" or "fresh" in ${filePath}`);
    session = wf.session;
  }
  let maxRepairRounds: number | undefined;
  if (wf.max_repair_rounds !== undefined) {
    if (typeof wf.max_repair_rounds !== "number" || !Number.isInteger(wf.max_repair_rounds) || wf.max_repair_rounds < 0) {
      throw new Error(`workflow.max_repair_rounds must be a non-negative integer in ${filePath}`);
    }
    maxRepairRounds = wf.max_repair_rounds;
  }
  if (!Array.isArray(wf.phases) || wf.phases.length === 0) throw new Error(`workflow.phases must be a non-empty array in ${filePath}`);

  const seenIds = new Set<string>(), phases: RoleWorkflowPhaseSpec[] = [];
  for (let i = 0; i < wf.phases.length; i++) {
    const rawPhase = wf.phases[i];
    if (!rawPhase || typeof rawPhase !== "object" || Array.isArray(rawPhase)) throw new Error(`workflow.phases[${i}] must be an object in ${filePath}`);
    const p = rawPhase as Record<string, unknown>;
    assertAllowed(p, PHASE_KEYS, `workflow.phases[${i}]`, filePath);
    const id = readStr(p.id, `workflow.phases[${i}].id`, filePath);
    if (!PHASE_ID_RE.test(id)) throw new Error(`Invalid phase id "${id}" in ${filePath}`);
    if (seenIds.has(id)) throw new Error(`Duplicate phase id "${id}" in ${filePath}`);
    seenIds.add(id);
    const kind = (p.kind ?? "role") as RoleWorkflowPhaseSpec["kind"];
    if (kind !== "role" && kind !== "gate" && kind !== "human") throw new Error(`workflow.phases[${i}].kind must be "role", "gate", or "human" in ${filePath}`);
    if (kind === "human" && p.prompt === undefined && p.brief === undefined) throw new Error(`Human phase "${id}" requires prompt or brief in ${filePath}`);
    if (kind === "gate" && p.exit_gate === undefined) throw new Error(`Gate phase "${id}" requires exit_gate in ${filePath}`);
    let mode: HumanNodeMode | undefined;
    if (p.mode !== undefined) {
      if (p.mode !== "approval" && p.mode !== "input") {
        throw new Error(`workflow.phases[${i}].mode must be "approval" or "input" in ${filePath}`);
      }
      mode = p.mode;
    }
    if (p.allow_free_text !== undefined && typeof p.allow_free_text !== "boolean") {
      throw new Error(`workflow.phases[${i}].allow_free_text must be a boolean in ${filePath}`);
    }
    phases.push({
      id, kind,
      ...(p.title !== undefined ? { title: readStr(p.title, `workflow.phases[${i}].title`, filePath) } : {}),
      ...(p.depends_on !== undefined ? { dependsOn: readStrList(p.depends_on, `workflow.phases[${i}].depends_on`, filePath) } : {}),
      ...(p.tools !== undefined ? { tools: readStrList(p.tools, `workflow.phases[${i}].tools`, filePath) } : {}),
      ...(p.writable !== undefined ? { writable: readStrList(p.writable, `workflow.phases[${i}].writable`, filePath) } : {}),
      ...(p.lock_protected !== undefined ? { lockProtected: readStrList(p.lock_protected, `workflow.phases[${i}].lock_protected`, filePath) } : {}),
      ...(p.exit_artifacts !== undefined ? { exitArtifacts: readStrList(p.exit_artifacts, `workflow.phases[${i}].exit_artifacts`, filePath) } : {}),
      ...(p.required_checks !== undefined ? { requiredChecks: readStrList(p.required_checks, `workflow.phases[${i}].required_checks`, filePath) } : {}),
      ...(p.exit_gate !== undefined ? { exitGate: parseExitGate(p.exit_gate, `workflow.phases[${i}].exit_gate`, filePath) } : {}),
      ...(p.repair_target !== undefined ? { repairTarget: readStr(p.repair_target, `workflow.phases[${i}].repair_target`, filePath) } : {}),
      ...(p.prompt !== undefined ? { prompt: readStr(p.prompt, `workflow.phases[${i}].prompt`, filePath) } : {}),
      ...(p.brief !== undefined ? { brief: readStr(p.brief, `workflow.phases[${i}].brief`, filePath) } : {}),
      ...(p.options !== undefined ? { options: readStrList(p.options, `workflow.phases[${i}].options`, filePath) } : {}),
      ...(p.allow_free_text !== undefined ? { allowFreeText: p.allow_free_text } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(p.option_actions !== undefined ? { optionActions: parseOptionActions(p.option_actions, `workflow.phases[${i}].option_actions`, filePath) } : {}),
      ...(typeof p.max_attempts === "number" ? { maxAttempts: p.max_attempts } : {}),
      ...(p.fallback_models !== undefined ? { fallbackModels: readStrList(p.fallback_models, `workflow.phases[${i}].fallback_models`, filePath) } : {}),
    });
  }

  let repairEntry: string | undefined;
  if (wf.repair_entry !== undefined) {
    repairEntry = readStr(wf.repair_entry, "workflow.repair_entry", filePath);
    if (!seenIds.has(repairEntry)) throw new Error(`workflow.repair_entry "${repairEntry}" not found in phases in ${filePath}`);
  }
  let deliveryPhase: string | undefined;
  if (wf.delivery_phase !== undefined) {
    deliveryPhase = readStr(wf.delivery_phase, "workflow.delivery_phase", filePath);
    if (!seenIds.has(deliveryPhase)) throw new Error(`workflow.delivery_phase "${deliveryPhase}" not found in phases in ${filePath}`);
  }

  const depMap = new Map<string, string[]>();
  phases.forEach((ph, idx) => {
    const deps = ph.dependsOn ?? (idx === 0 ? [] : [phases[idx - 1]!.id]);
    for (const d of deps) {
      if (!seenIds.has(d)) throw new Error(`Phase "${ph.id}" depends_on unknown phase "${d}" in ${filePath}`);
      if (d === ph.id) throw new Error(`Phase "${ph.id}" cannot depend on itself in ${filePath}`);
    }
    depMap.set(ph.id, deps);
  });
  const visiting = new Set<string>(), visited = new Set<string>();
  const dfs = (id: string): void => {
    if (visiting.has(id)) throw new Error(`Cycle detected in workflow.phases involving "${id}" in ${filePath}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const d of depMap.get(id) ?? []) dfs(d);
    visiting.delete(id); visited.add(id);
  };
  for (const ph of phases) dfs(ph.id);

  const topo = resolveTopologicalWorkflowPhases(phases);
  const phaseKindById = new Map(phases.map((p) => [p.id, p.kind ?? "role"]));
  const hasRoleExitContract = Boolean(
    baseRole.exit.requiredArtifacts?.length || baseRole.exit.requiredChecks?.length ||
    baseRole.exit.expectedCoverage?.length || baseRole.exit.evidenceContracts?.length ||
    baseRole.exit.requireAlgoDeliverables,
  );
  const deliveryCheck = resolveWorkflowDeliveryPhaseIds({ phases, deliveryPhase }, topo, hasRoleExitContract);
  if (!deliveryCheck.ok) throw new Error(`Invalid workflow in ${filePath}: ${deliveryCheck.reason}`);
  for (const ph of topo.ordered) {
    if ((ph.kind ?? "role") === "gate") {
      const targetCheck = resolveGateRepairTargetPhase(ph, topo, phaseKindById);
      if (!targetCheck.ok) throw new Error(`Invalid workflow in ${filePath}: ${targetCheck.reason}`);
    }
  }
  const locksAfter = new Map<string, string[]>();
  for (const ph of topo.ordered) {
    const deps = topo.depsById.get(ph.id) ?? [];
    const inherited = [...new Set(deps.flatMap((d) => locksAfter.get(d) ?? []))];
    if ((ph.kind ?? "role") === "role") {
      const checked = applyPhasePermissions(baseRole, ph, inherited, deliveryCheck.deliveryPhaseIds.has(ph.id));
      if (!checked.ok) throw new Error(`Invalid workflow in ${filePath}: ${checked.reason}`);
      locksAfter.set(ph.id, checked.nextCumulativeProtected);
    } else {
      locksAfter.set(ph.id, inherited);
    }
  }
  return {
    ...(session ? { session } : {}),
    ...(repairEntry ? { repairEntry } : {}),
    ...(deliveryPhase ? { deliveryPhase } : {}),
    ...(maxRepairRounds !== undefined ? { maxRepairRounds } : {}),
    phases,
  };
}

export function serializeRoleWorkflowYaml(workflow: RoleWorkflowSpec): string[] {
  const arr = (xs: readonly string[]) => `[${xs.map((s) => JSON.stringify(s)).join(", ")}]`;
  const lines = ["workflow:"];
  if (workflow.session !== undefined) lines.push(`  session: ${workflow.session}`);
  if (workflow.repairEntry !== undefined) lines.push(`  repair_entry: ${JSON.stringify(workflow.repairEntry)}`);
  if (workflow.deliveryPhase !== undefined) lines.push(`  delivery_phase: ${JSON.stringify(workflow.deliveryPhase)}`);
  if (workflow.maxRepairRounds !== undefined) lines.push(`  max_repair_rounds: ${workflow.maxRepairRounds}`);
  lines.push("  phases:");
  for (const ph of workflow.phases) {
    lines.push(`    - id: ${JSON.stringify(ph.id)}`);
    if (ph.title !== undefined) lines.push(`      title: ${JSON.stringify(ph.title)}`);
    if (ph.kind && ph.kind !== "role") lines.push(`      kind: ${ph.kind}`);
    if (ph.dependsOn !== undefined) lines.push(`      depends_on: ${arr(ph.dependsOn)}`);
    if (ph.tools !== undefined) lines.push(`      tools: ${arr(ph.tools)}`);
    if (ph.writable !== undefined) lines.push(`      writable: ${arr(ph.writable)}`);
    if (ph.lockProtected !== undefined) lines.push(`      lock_protected: ${arr(ph.lockProtected)}`);
    if (ph.exitArtifacts !== undefined) lines.push(`      exit_artifacts: ${arr(ph.exitArtifacts)}`);
    if (ph.requiredChecks !== undefined) lines.push(`      required_checks: ${arr(ph.requiredChecks)}`);
    if (ph.exitGate) {
      lines.push("      exit_gate:", `        command: ${JSON.stringify(ph.exitGate.command)}`);
      if (ph.exitGate.timeoutSec !== undefined) lines.push(`        timeout_sec: ${ph.exitGate.timeoutSec}`);
      if (ph.exitGate.expectExitCode !== undefined) lines.push(`        expect_exit_code: ${ph.exitGate.expectExitCode}`);
      if (ph.exitGate.parseJsonMetricsPath !== undefined) lines.push(`        parse_json_metrics_path: ${JSON.stringify(ph.exitGate.parseJsonMetricsPath)}`);
    }
    if (ph.repairTarget !== undefined) lines.push(`      repair_target: ${JSON.stringify(ph.repairTarget)}`);
    if (ph.prompt !== undefined) lines.push(`      prompt: ${JSON.stringify(ph.prompt)}`);
    if (ph.brief !== undefined) lines.push(`      brief: ${JSON.stringify(ph.brief)}`);
    if (ph.options !== undefined) lines.push(`      options: ${arr(ph.options)}`);
    if (ph.allowFreeText !== undefined) lines.push(`      allow_free_text: ${ph.allowFreeText}`);
    if (ph.mode !== undefined) lines.push(`      mode: ${ph.mode}`);
    if (ph.optionActions && Object.keys(ph.optionActions).length > 0) {
      lines.push("      option_actions:");
      for (const [k, v] of Object.entries(ph.optionActions)) {
        lines.push(`        ${JSON.stringify(k)}: ${v}`);
      }
    }
    if (ph.maxAttempts !== undefined) lines.push(`      max_attempts: ${ph.maxAttempts}`);
    if (ph.fallbackModels !== undefined) lines.push(`      fallback_models: ${arr(ph.fallbackModels)}`);
  }
  return lines;
}

const COV_KEYS: Record<string, true> = { file_path: true, array_path: true, key_field: true, required_keys: true, label: true };
const EC_KEYS: Record<string, true> = {
  file_path: true, expected_count_field: true, actual_count_field: true, cursor_field: true,
  has_more_field: true, check_status_field: true, incomplete_status_values: true, missing_array_field: true,
};

export function parseExitExpectedCoverageYaml(raw: unknown, filePath: string): ExpectedCoverageSpec[] {
  if (!Array.isArray(raw)) throw new Error(`exit.expected_coverage must be an array in ${filePath}`);
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`exit.expected_coverage[${idx}] must be an object in ${filePath}`);
    const r = item as Record<string, unknown>;
    assertAllowed(r, COV_KEYS, `exit.expected_coverage[${idx}]`, filePath);
    const filePathStr = readStr(r.file_path, `exit.expected_coverage[${idx}].file_path`, filePath);
    const keyField = readStr(r.key_field, `exit.expected_coverage[${idx}].key_field`, filePath);
    if (!Array.isArray(r.required_keys) || r.required_keys.length === 0 || r.required_keys.some((k) => (typeof k !== "string" && typeof k !== "number") || (typeof k === "string" && !k.trim()) || (typeof k === "number" && !Number.isFinite(k)))) {
      throw new Error(`exit.expected_coverage[${idx}].required_keys must be a non-empty array of strings/numbers in ${filePath}`);
    }
    return {
      filePath: filePathStr, keyField, requiredKeys: [...(r.required_keys as Array<string | number>)],
      ...(r.array_path !== undefined ? { arrayPath: readStr(r.array_path, `exit.expected_coverage[${idx}].array_path`, filePath) } : {}),
      ...(r.label !== undefined ? { label: readStr(r.label, `exit.expected_coverage[${idx}].label`, filePath) } : {}),
    };
  });
}

export function parseExitEvidenceContractsYaml(raw: unknown, filePath: string): EvidenceContractSpec[] {
  if (!Array.isArray(raw)) throw new Error(`exit.evidence_contracts must be an array in ${filePath}`);
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`exit.evidence_contracts[${idx}] must be an object in ${filePath}`);
    const r = item as Record<string, unknown>;
    assertAllowed(r, EC_KEYS, `exit.evidence_contracts[${idx}]`, filePath);
    const opt = (k: string) => (r[k] !== undefined ? readStr(r[k], `exit.evidence_contracts[${idx}].${k}`, filePath) : undefined);
    const vals = r.incomplete_status_values !== undefined ? readStrList(r.incomplete_status_values, `exit.evidence_contracts[${idx}].incomplete_status_values`, filePath) : undefined;
    const spec: EvidenceContractSpec = {
      ...(opt("file_path") ? { filePath: opt("file_path") } : {}),
      ...(opt("expected_count_field") ? { expectedCountField: opt("expected_count_field") } : {}),
      ...(opt("actual_count_field") ? { actualCountField: opt("actual_count_field") } : {}),
      ...(opt("cursor_field") ? { cursorField: opt("cursor_field") } : {}),
      ...(opt("has_more_field") ? { hasMoreField: opt("has_more_field") } : {}),
      ...(opt("check_status_field") ? { checkStatusField: opt("check_status_field") } : {}),
      ...(vals ? { incompleteStatusValues: vals } : {}),
      ...(opt("missing_array_field") ? { missingArrayField: opt("missing_array_field") } : {}),
    };
    if (Object.keys(spec).length === 0) throw new Error(`exit.evidence_contracts[${idx}] must specify at least one field in ${filePath}`);
    return spec;
  });
}

export function serializeExitContractsYaml(
  expectedCoverage?: readonly ExpectedCoverageSpec[],
  evidenceContracts?: readonly EvidenceContractSpec[],
): string[] {
  const lines: string[] = [];
  if (expectedCoverage?.length) {
    lines.push("  expected_coverage:");
    for (const c of expectedCoverage) {
      lines.push(`    - file_path: ${JSON.stringify(c.filePath)}`);
      if (c.arrayPath !== undefined) lines.push(`      array_path: ${JSON.stringify(c.arrayPath)}`);
      lines.push(`      key_field: ${JSON.stringify(c.keyField)}`);
      lines.push(`      required_keys: [${c.requiredKeys.map((k) => JSON.stringify(k)).join(", ")}]`);
      if (c.label !== undefined) lines.push(`      label: ${JSON.stringify(c.label)}`);
    }
  }
  if (evidenceContracts?.length) {
    lines.push("  evidence_contracts:");
    for (const ec of evidenceContracts) {
      const pairs: Array<[string, string]> = [];
      if (ec.filePath !== undefined) pairs.push(["file_path", JSON.stringify(ec.filePath)]);
      if (ec.expectedCountField !== undefined) pairs.push(["expected_count_field", JSON.stringify(ec.expectedCountField)]);
      if (ec.actualCountField !== undefined) pairs.push(["actual_count_field", JSON.stringify(ec.actualCountField)]);
      if (ec.cursorField !== undefined) pairs.push(["cursor_field", JSON.stringify(ec.cursorField)]);
      if (ec.hasMoreField !== undefined) pairs.push(["has_more_field", JSON.stringify(ec.hasMoreField)]);
      if (ec.checkStatusField !== undefined) pairs.push(["check_status_field", JSON.stringify(ec.checkStatusField)]);
      if (ec.incompleteStatusValues !== undefined) pairs.push(["incomplete_status_values", `[${ec.incompleteStatusValues.map((v) => JSON.stringify(v)).join(", ")}]`]);
      if (ec.missingArrayField !== undefined) pairs.push(["missing_array_field", JSON.stringify(ec.missingArrayField)]);
      pairs.forEach(([k, v], i) => lines.push(`${i === 0 ? "    - " : "      "}${k}: ${v}`));
    }
  }
  return lines;
}

import { parseCheckAssertionsInput } from "../core/assertions.ts";
import type { CheckAssertionSpec, HumanNodeMode, HumanOptionAction, RoleWorkflowExitGateSpec, RoleWorkflowPhaseSpec, RoleWorkflowSpec } from "../core/graph-types.ts";
import { applyPhasePermissions, hasHardExitContract, resolveGateRepairTargetPhase, resolveTopologicalWorkflowPhases, resolveWorkflowDeliveryPhaseIds } from "../core/scope.ts";
import type { EvidenceContractSpec, ExpectedCoverageSpec, RoleSpec } from "../core/types.ts";

const PHASE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const WORKFLOW_KEYS: Record<string, true> = { session: true, repair_entry: true, delivery_phase: true, max_repair_rounds: true, phases: true };
const PHASE_KEYS: Record<string, true> = {
  id: true, title: true, kind: true, depends_on: true, tools: true, writable: true, lock_protected: true, exit_artifacts: true,
  required_checks: true, exit_gate: true, repair_target: true, prompt: true, brief: true, options: true, allow_free_text: true,
  check_assertions: true, expected_coverage: true, evidence_contracts: true,
  mode: true, option_actions: true, max_attempts: true, fallback_models: true,
};
const GATE_KEYS: Record<string, true> = { command: true, timeout_sec: true, expect_exit_code: true, parse_json_metrics_path: true, check_assertions: true };
const HUMAN_ACTIONS = new Set<HumanOptionAction>(["proceed", "hold", "cancel"]);

function parseOptionActions(raw: unknown, field: string, filePath: string): Record<string, HumanOptionAction> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${field} must be an object mapping option label to proceed|hold|cancel in ${filePath}`);
  const out: Record<string, HumanOptionAction> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k.trim() || typeof v !== "string" || !HUMAN_ACTIONS.has(v as HumanOptionAction)) throw new Error(`${field}["${k}"] must be "proceed", "hold", or "cancel" in ${filePath}`);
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
    ...(g.check_assertions !== undefined
      ? { assertions: parseCheckAssertionsInput(g.check_assertions, `${filePath} ${field}.check_assertions`, true) } : {}),
    ...(g.parse_json_metrics_path !== undefined ? { parseJsonMetricsPath: readStr(g.parse_json_metrics_path, `${field}.parse_json_metrics_path`, filePath) } : {}),
  };
}

export function parseRoleWorkflowYaml(raw: unknown, baseRole: RoleSpec, filePath: string): RoleWorkflowSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`workflow must be an object in ${filePath}`);
  const wf = raw as Record<string, unknown>;
  assertAllowed(wf, WORKFLOW_KEYS, "workflow", filePath);
  let session: "reuse" | "fresh" | undefined, maxRepairRounds: number | undefined;
  if (wf.session !== undefined) { if (wf.session !== "reuse" && wf.session !== "fresh") throw new Error(`workflow.session must be "reuse" or "fresh" in ${filePath}`); session = wf.session; }
  if (wf.max_repair_rounds !== undefined) {
    if (typeof wf.max_repair_rounds !== "number" || !Number.isInteger(wf.max_repair_rounds) || wf.max_repair_rounds < 0) throw new Error(`workflow.max_repair_rounds must be a non-negative integer in ${filePath}`);
    maxRepairRounds = wf.max_repair_rounds;
  }
  if (!Array.isArray(wf.phases) || wf.phases.length === 0) throw new Error(`workflow.phases must be a non-empty array in ${filePath}`);
  const seenIds = new Set<string>(), phases: RoleWorkflowPhaseSpec[] = [];
  for (let i = 0; i < wf.phases.length; i++) {
    const rawPhase = wf.phases[i];
    if (!rawPhase || typeof rawPhase !== "object" || Array.isArray(rawPhase)) throw new Error(`workflow.phases[${i}] must be an object in ${filePath}`);
    const p = rawPhase as Record<string, unknown>, pfx = `workflow.phases[${i}]`;
    assertAllowed(p, PHASE_KEYS, pfx, filePath);
    const id = readStr(p.id, `${pfx}.id`, filePath);
    if (!PHASE_ID_RE.test(id)) throw new Error(`Invalid phase id "${id}" in ${filePath}`);
    if (seenIds.has(id)) throw new Error(`Duplicate phase id "${id}" in ${filePath}`);
    seenIds.add(id);
    const kind = (p.kind ?? "role") as RoleWorkflowPhaseSpec["kind"];
    if (kind !== "role" && kind !== "gate" && kind !== "human") throw new Error(`${pfx}.kind must be "role", "gate", or "human" in ${filePath}`);
    if (kind === "human" && p.prompt === undefined && p.brief === undefined) throw new Error(`Human phase "${id}" requires prompt or brief in ${filePath}`);
    if (kind === "gate" && p.exit_gate === undefined) throw new Error(`Gate phase "${id}" requires exit_gate in ${filePath}`);
    let mode: HumanNodeMode | undefined;
    if (p.mode !== undefined) { if (p.mode !== "approval" && p.mode !== "input") throw new Error(`${pfx}.mode must be "approval" or "input" in ${filePath}`); mode = p.mode; }
    if (p.allow_free_text !== undefined && typeof p.allow_free_text !== "boolean") throw new Error(`${pfx}.allow_free_text must be a boolean in ${filePath}`);
    if (p.max_attempts !== undefined && (typeof p.max_attempts !== "number" || !Number.isSafeInteger(p.max_attempts) || p.max_attempts < 1)) {
      throw new Error(`${pfx}.max_attempts must be a positive integer in ${filePath}`);
    }
    if (kind !== "role" && (p.expected_coverage !== undefined || p.evidence_contracts !== undefined || (kind === "human" && p.check_assertions !== undefined))) {
      throw new Error(`${pfx} includes a verification contract unsupported by a ${kind} phase in ${filePath}`);
    }
    phases.push({
      ...parseExitContractsYaml(p, pfx, filePath),
      id, kind, ...(p.title !== undefined ? { title: readStr(p.title, `${pfx}.title`, filePath) } : {}), ...(p.depends_on !== undefined ? { dependsOn: readStrList(p.depends_on, `${pfx}.depends_on`, filePath) } : {}),
      ...(p.tools !== undefined ? { tools: readStrList(p.tools, `${pfx}.tools`, filePath) } : {}), ...(p.writable !== undefined ? { writable: readStrList(p.writable, `${pfx}.writable`, filePath) } : {}),
      ...(p.lock_protected !== undefined ? { lockProtected: readStrList(p.lock_protected, `${pfx}.lock_protected`, filePath) } : {}), ...(p.exit_artifacts !== undefined ? { exitArtifacts: readStrList(p.exit_artifacts, `${pfx}.exit_artifacts`, filePath) } : {}),
      ...(p.required_checks !== undefined ? { requiredChecks: readStrList(p.required_checks, `${pfx}.required_checks`, filePath) } : {}), ...(p.exit_gate !== undefined ? { exitGate: parseExitGate(p.exit_gate, `${pfx}.exit_gate`, filePath) } : {}),
      ...(p.repair_target !== undefined ? { repairTarget: readStr(p.repair_target, `${pfx}.repair_target`, filePath) } : {}), ...(p.prompt !== undefined ? { prompt: readStr(p.prompt, `${pfx}.prompt`, filePath) } : {}),
      ...(p.brief !== undefined ? { brief: readStr(p.brief, `${pfx}.brief`, filePath) } : {}), ...(p.options !== undefined ? { options: readStrList(p.options, `${pfx}.options`, filePath) } : {}),
      ...(p.allow_free_text !== undefined ? { allowFreeText: p.allow_free_text } : {}), ...(mode !== undefined ? { mode } : {}), ...(p.option_actions !== undefined ? { optionActions: parseOptionActions(p.option_actions, `${pfx}.option_actions`, filePath) } : {}),
      ...(typeof p.max_attempts === "number" ? { maxAttempts: p.max_attempts } : {}), ...(p.fallback_models !== undefined ? { fallbackModels: readStrList(p.fallback_models, `${pfx}.fallback_models`, filePath) } : {}),
    });
  }
  const repairEntry = wf.repair_entry !== undefined ? readStr(wf.repair_entry, "workflow.repair_entry", filePath) : undefined;
  if (repairEntry && !seenIds.has(repairEntry)) throw new Error(`workflow.repair_entry "${repairEntry}" not found in phases in ${filePath}`);
  const deliveryPhase = wf.delivery_phase !== undefined ? readStr(wf.delivery_phase, "workflow.delivery_phase", filePath) : undefined;
  if (deliveryPhase && !seenIds.has(deliveryPhase)) throw new Error(`workflow.delivery_phase "${deliveryPhase}" not found in phases in ${filePath}`);
  const depMap = new Map<string, string[]>();
  phases.forEach((ph, idx) => {
    const deps = ph.dependsOn ?? (idx === 0 ? [] : [phases[idx - 1]!.id]);
    for (const d of deps) { if (!seenIds.has(d)) throw new Error(`Phase "${ph.id}" depends_on unknown phase "${d}" in ${filePath}`); if (d === ph.id) throw new Error(`Phase "${ph.id}" cannot depend on itself in ${filePath}`); }
    depMap.set(ph.id, deps);
  });
  const visiting = new Set<string>(), visited = new Set<string>();
  const dfs = (id: string): void => {
    if (visiting.has(id)) throw new Error(`Cycle detected in workflow.phases involving "${id}" in ${filePath}`);
    if (visited.has(id)) return;
    visiting.add(id); for (const d of depMap.get(id) ?? []) dfs(d); visiting.delete(id); visited.add(id);
  };
  for (const ph of phases) dfs(ph.id);
  const topo = resolveTopologicalWorkflowPhases(phases), phaseKindById = new Map(phases.map((p) => [p.id, p.kind ?? "role"]));
  const hasRoleExitContract = hasHardExitContract(baseRole.exit);
  const deliveryCheck = resolveWorkflowDeliveryPhaseIds({ phases, deliveryPhase }, topo, hasRoleExitContract);
  if (!deliveryCheck.ok) throw new Error(`Invalid workflow in ${filePath}: ${deliveryCheck.reason}`);
  for (const ph of topo.ordered) if ((ph.kind ?? "role") === "gate") { const tc = resolveGateRepairTargetPhase(ph, topo, phaseKindById); if (!tc.ok) throw new Error(`Invalid workflow in ${filePath}: ${tc.reason}`); }
  const locksAfter = new Map<string, string[]>();
  for (const ph of topo.ordered) {
    const inherited = [...new Set((topo.depsById.get(ph.id) ?? []).flatMap((d) => locksAfter.get(d) ?? []))];
    if ((ph.kind ?? "role") === "role") {
      const checked = applyPhasePermissions(baseRole, ph, inherited, deliveryCheck.deliveryPhaseIds.has(ph.id));
      if (!checked.ok) throw new Error(`Invalid workflow in ${filePath}: ${checked.reason}`);
      locksAfter.set(ph.id, checked.nextCumulativeProtected);
    } else locksAfter.set(ph.id, inherited);
  }
  return { ...(session ? { session } : {}), ...(repairEntry ? { repairEntry } : {}), ...(deliveryPhase ? { deliveryPhase } : {}), ...(maxRepairRounds !== undefined ? { maxRepairRounds } : {}), phases };
}

export function serializeRoleWorkflowYaml(workflow: RoleWorkflowSpec): string[] {
  const arr = (xs: readonly string[]) => `[${xs.map((s) => JSON.stringify(s)).join(", ")}]`, lines = ["workflow:"];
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
    lines.push(...serializeExitContractsYaml(ph).map(line => "    " + line));
    if (ph.exitGate) {
      lines.push("      exit_gate:", `        command: ${JSON.stringify(ph.exitGate.command)}`);
      lines.push(...serializeExitContractsYaml({ checkAssertions: ph.exitGate.assertions }).map(line => "      " + line));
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
      lines.push("      option_actions:", ...Object.entries(ph.optionActions).map(([k, v]) => `        ${JSON.stringify(k)}: ${v}`));
    }
    if (ph.maxAttempts !== undefined) lines.push(`      max_attempts: ${ph.maxAttempts}`);
    if (ph.fallbackModels !== undefined) lines.push(`      fallback_models: ${arr(ph.fallbackModels)}`);
  }
  return lines;
}

const COV_KEYS: Record<string, true> = { file_path: true, array_path: true, key_field: true, required_keys: true, label: true };
const EC_KEYS: Record<string, true> = { file_path: true, expected_count_field: true, actual_count_field: true, cursor_field: true, has_more_field: true, check_status_field: true, incomplete_status_values: true, missing_array_field: true };

function parseExitExpectedCoverageYaml(raw: unknown, filePath: string, scope: string): ExpectedCoverageSpec[] {
  if (!Array.isArray(raw)) throw new Error(`${scope}.expected_coverage must be an array in ${filePath}`);
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${scope}.expected_coverage[${idx}] must be an object in ${filePath}`);
    const r = item as Record<string, unknown>, pfx = `${scope}.expected_coverage[${idx}]`;
    assertAllowed(r, COV_KEYS, pfx, filePath);
    const filePathStr = readStr(r.file_path, `${pfx}.file_path`, filePath), keyField = readStr(r.key_field, `${pfx}.key_field`, filePath);
    if (!Array.isArray(r.required_keys) || r.required_keys.length === 0 || r.required_keys.some((k) => (typeof k !== "string" && typeof k !== "number") || (typeof k === "string" && !k.trim()) || (typeof k === "number" && !Number.isFinite(k)))) throw new Error(`${pfx}.required_keys must be a non-empty array of strings/numbers in ${filePath}`);
    return { filePath: filePathStr, keyField, requiredKeys: [...(r.required_keys as Array<string | number>)], ...(r.array_path !== undefined ? { arrayPath: readStr(r.array_path, `${pfx}.array_path`, filePath) } : {}), ...(r.label !== undefined ? { label: readStr(r.label, `${pfx}.label`, filePath) } : {}) };
  });
}

function parseExitEvidenceContractsYaml(raw: unknown, filePath: string, scope: string): EvidenceContractSpec[] {
  if (!Array.isArray(raw)) throw new Error(`${scope}.evidence_contracts must be an array in ${filePath}`);
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${scope}.evidence_contracts[${idx}] must be an object in ${filePath}`);
    const r = item as Record<string, unknown>, pfx = `${scope}.evidence_contracts[${idx}]`;
    assertAllowed(r, EC_KEYS, pfx, filePath);
    const opt = (k: string) => (r[k] !== undefined ? readStr(r[k], `${pfx}.${k}`, filePath) : undefined);
    const vals = r.incomplete_status_values !== undefined ? readStrList(r.incomplete_status_values, `${pfx}.incomplete_status_values`, filePath) : undefined;
    const spec: EvidenceContractSpec = {
      ...(opt("file_path") ? { filePath: opt("file_path") } : {}), ...(opt("expected_count_field") ? { expectedCountField: opt("expected_count_field") } : {}),
      ...(opt("actual_count_field") ? { actualCountField: opt("actual_count_field") } : {}), ...(opt("cursor_field") ? { cursorField: opt("cursor_field") } : {}),
      ...(opt("has_more_field") ? { hasMoreField: opt("has_more_field") } : {}), ...(opt("check_status_field") ? { checkStatusField: opt("check_status_field") } : {}),
      ...(vals ? { incompleteStatusValues: vals } : {}), ...(opt("missing_array_field") ? { missingArrayField: opt("missing_array_field") } : {}),
    };
    if (Object.keys(spec).length === 0) throw new Error(`${pfx} must specify at least one field in ${filePath}`);
    return spec;
  });
}

type Contracts = Pick<RoleWorkflowPhaseSpec, "expectedCoverage" | "evidenceContracts" | "checkAssertions">;

export function parseExitContractsYaml(r: Record<string, unknown>, scope: string, filePath: string): Contracts {
  return {
    ...(r.expected_coverage !== undefined ? { expectedCoverage: parseExitExpectedCoverageYaml(r.expected_coverage, filePath, scope) } : {}),
    ...(r.evidence_contracts !== undefined ? { evidenceContracts: parseExitEvidenceContractsYaml(r.evidence_contracts, filePath, scope) } : {}),
    ...(r.check_assertions !== undefined ? { checkAssertions: parseCheckAssertionsInput(r.check_assertions, `${filePath} ${scope}.check_assertions`, true) } : {}),
  };
}

export function serializeExitContractsYaml({ expectedCoverage, evidenceContracts, checkAssertions }: Contracts): string[] {
  const lines: string[] = [];
  if (checkAssertions) {
    lines.push(checkAssertions.length ? "  check_assertions:" : "  check_assertions: []");
    for (const a of checkAssertions) {
      lines.push(`    - id: ${JSON.stringify(a.id)}`);
      for (const key of ["label", "command", "filePath", "field", "op", "value", "required"] as const satisfies readonly (keyof CheckAssertionSpec)[]) {
        if (a[key] !== undefined) lines.push(`      ${key === "filePath" ? "file_path" : key}: ${JSON.stringify(a[key])}`);
      }
    }
  }
  if (expectedCoverage?.length === 0) lines.push("  expected_coverage: []");
  if (evidenceContracts?.length === 0) lines.push("  evidence_contracts: []");
  if (expectedCoverage?.length) {
    lines.push("  expected_coverage:");
    for (const c of expectedCoverage) {
      lines.push(`    - file_path: ${JSON.stringify(c.filePath)}`);
      if (c.arrayPath !== undefined) lines.push(`      array_path: ${JSON.stringify(c.arrayPath)}`);
      lines.push(`      key_field: ${JSON.stringify(c.keyField)}`, `      required_keys: [${c.requiredKeys.map((k) => JSON.stringify(k)).join(", ")}]`);
      if (c.label !== undefined) lines.push(`      label: ${JSON.stringify(c.label)}`);
    }
  }
  if (evidenceContracts?.length) {
    lines.push("  evidence_contracts:");
    for (const ec of evidenceContracts) {
      const pairs: Array<[string, string]> = [];
      for (const [k, v] of [["file_path", ec.filePath], ["expected_count_field", ec.expectedCountField], ["actual_count_field", ec.actualCountField], ["cursor_field", ec.cursorField], ["has_more_field", ec.hasMoreField], ["check_status_field", ec.checkStatusField], ["missing_array_field", ec.missingArrayField]] as const) {
        if (v !== undefined) pairs.push([k, JSON.stringify(v)]);
      }
      if (ec.incompleteStatusValues !== undefined) pairs.push(["incomplete_status_values", `[${ec.incompleteStatusValues.map((v) => JSON.stringify(v)).join(", ")}]`]);
      pairs.forEach(([k, v], i) => lines.push(`${i === 0 ? "    - " : "      "}${k}: ${v}`));
    }
  }
  return lines;
}

import { buildAndValidateStartGraph } from "../../../../src/omp/graph-dispatch.ts";
import { exercise, goal, nodes, roles } from "./graph-probe.ts";
import type { Fixture } from "./common.ts";

export async function preset(f: Fixture, mode: "preset" | "explicit" | "presetPlain") {
  const gate = { id: "gate", command: "true", ...(mode === "presetPlain" ? {} : { parseJsonMetricsPath: "missing-metrics.json" }) };
  const params = mode === "explicit" ? { nodes: nodes(gate) } : {
    preset: "fan_out_join",
    shards: [{ id: "a", role: "a", brief: "check A" }, { id: "b", role: "b", brief: "check B" }],
    gate, joinRole: { id: "summary", role: "summary" },
  };
  // This replay expects support for the advertised metrics option. An intentional
  // explicit rejection of unsupported options is safe but requires updating the
  // fixture to assert that exact diagnostic, never accepting arbitrary failures.
  const { spec, validation } = buildAndValidateStartGraph({ params, goal, cwd: f.cwd, rolesMap: roles, defaultMaxRepairRounds: 0 });
  if (!validation.ok) throw new Error(JSON.stringify(validation.issues));
  const compiled = spec.nodes.find(n => n.id === "gate")?.gate;
  f.check(compiled?.parseJsonMetricsPath === gate.parseJsonMetricsPath, "Preserve the metrics requirement during compilation");
  return { compiled, ...await exercise(f, mode, spec) };
}

// Run with Bun, passing the omp-enhance checkout path, or run from that checkout.
import path from "node:path";
import { pathToFileURL } from "node:url";
const cwd = path.resolve(process.argv[2] ?? process.cwd());
const load = (name: string) => import(pathToFileURL(path.join(cwd, "src", name)).href);
const { discoverRoles } = await load("roles/loader.ts");
const { normalizePolicies, validateFlowGraph } = await load("flow/graph.ts");
const { createInitialFlowState, transitionFlow } = await load("flow/machine.ts");
const { applyLivePatchOnState } = await load("flow/executor-gate.ts");
const roles = discoverRoles({ cwd, globalRolesDir: path.join(cwd, ".no-external-roles") });
const nowIso = "2026-12-02T00:00:00Z";

function simulate(mode: "static" | "dynamic-ready" | "dynamic-pending") {
  const nodes = ["scan", "verify", "publish"].map((id) => ({
    id, role: "reviewer", kind: "role",
    dependsOn: id === "publish"
      ? mode === "static" ? ["verify"] : mode === "dynamic-pending" ? ["scan"] : []
      : [],
  }));
  const spec = { version: 1, goal: "Publish the verified figure.", preset: "custom", nodes,
    policies: normalizePolicies({ maxConcurrency: 2 }) };
  const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
  if (!validation.ok) throw Error(JSON.stringify(validation.issues));
  const flowId = "example", mandateId = "mandate", isRoleReadOnly = () => true;
  const initial = createInitialFlowState({ flowId, mandateId, cwd, spec, validation, nowIso });
  let state = transitionFlow(initial, { type: "FLOW_START" }, nowIso, { isRoleReadOnly }).state;
  const beforePatch = state.nodes.publish.status;
  if (mode !== "static") {
    const change = applyLivePatchOnState({ state, flowId, cwd, baseRoles: roles, isGitRepo: false,
      isRoleReadOnly, nowIso, patch: { rewireDeps: [{ nodeId: "publish", dependsOn: ["verify"] }] } });
    if (!change.result.patched) throw Error(JSON.stringify(change.result));
    state = change.nextState;
  }
  const receipt = { id: "scan-result", fromRole: "reviewer", nodeId: "scan", toTarget: "user",
    mandateId, mandateRev: 1, parentHandoffId: null, verdict: "ready", summary: "Scan done.",
    artifacts: [], verifiedFacts: [], openRisks: [], feedbackForUpstream: null, observedUsage: null, createdAt: nowIso };
  const released = transitionFlow(state, { type: "NODE_SUCCEEDED", nodeId: "scan", handoff: receipt }, nowIso, { isRoleReadOnly });
  const dispatched = released.commands.filter((cmd: { type: string }) => cmd.type === "DISPATCH_ROLE_NODE")
    .map((cmd: { nodeId: string }) => cmd.nodeId);
  return { mode, beforePatch, finalDependencies: released.state.spec.nodes.find((n: { id: string }) => n.id === "publish").dependsOn,
    verificationStatus: released.state.nodes.verify.status, publisherStatus: released.state.nodes.publish.status,
    dispatched, respectedNewDependency: !dispatched.includes("publish") };
}
const cases = [simulate("dynamic-ready"), simulate("static"), simulate("dynamic-pending")];
console.log(JSON.stringify(cases, null, 2));
if (cases.some(row => !row.respectedNewDependency)) process.exitCode = 1;

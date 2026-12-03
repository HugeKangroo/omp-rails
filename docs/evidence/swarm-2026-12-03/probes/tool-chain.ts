// Combines the original erase.test.ts and wait.test.ts probes. Only the OMP
// session and read events are scripted. Use the actual handoff tool and graph.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_ENHANCE_SETTINGS } from "../../../../src/core/settings.ts";
import type { FlowGraphSpec } from "../../../../src/core/graph-types.ts";
import type { RoleSpec } from "../../../../src/core/types.ts";
import { executeFlowGraph } from "../../../../src/flow/executor.ts";
import { normalizePolicies, validateFlowGraph } from "../../../../src/flow/graph.ts";
import { createOmpRoleSessionRunner } from "../../../../src/omp/session.ts";
import { parseRoleYaml } from "../../../../src/roles/loader.ts";
import { states, type Fixture } from "./common.ts";

export async function toolChain(f: Fixture, mode: "erase" | "wait" | "block") {
  const { cwd, store, signal, check, onStateChange } = f;
  const erase = mode === "erase";
  writeFileSync(join(cwd, "goods.txt"), "8 crates\n");
  writeFileSync(join(cwd, "carriers.txt"), "4 slots\n");
  const packcheck = parseRoleYaml(`id: packcheck
name: Pack Check
description: Shipment check
stance: Verify goods then carriers
method: [Check goods.txt and carriers.txt]
permissions:
  tools: [read]
  writable: []
  protected: ["**"]
exit:
  require_tool_evidence: true
  criteria: [Both goods and carriers verified]
` + (erase ? "" : `workflow:
  phases:
    - id: goods
      brief: Check goods.txt
    - id: carriers
      brief: Check carriers.txt
      depends_on: [goods]
`), "project", join(cwd, ".omp/roles/packcheck.yaml"));
  const dev: RoleSpec = {
    id: "dev", name: "Developer", description: "Implements changes", source: "builtin", filePath: "<builtin>", contentSha256: "test-dev",
    stance: "Implement accurately.", method: ["Edit files", "Verify"],
    permissions: { tools: ["read", "write", "edit", "grep", "glob", "bash"] },
    exit: { requireToolEvidence: true, criteria: ["Done"] },
  };
  const roles = new Map<string, RoleSpec>([["dev", dev], ["packcheck", packcheck]]);
  const flowId = "flow-wp-test";
  const mandate = store.upsertMandate({ goal: "Check both goods and carriers independently", flowId });
  const spec: FlowGraphSpec = {
    version: 1, goal: mandate.goal, preset: "custom",
    nodes: [{ id: "dev", kind: "role", role: "dev", dependsOn: [] }],
    policies: normalizePolicies({ maxConcurrency: 1 }),
  };
  const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
  if (!validation.ok) throw new Error(JSON.stringify(validation.issues));
  const executed: string[] = [], replies: unknown[] = [];
  let requested = "";
  const fakePi = {
    getAllTools: () => [{ name: "read" }, { name: "write" }, { name: "bash" }],
    pi: { createAgentSession: async (cfg: any) => {
      const tool = cfg.customTools.find((t: any) => t.name === "enhance_handoff");
      const handlers: Record<string, Function[]> = {};
      const childPi = { on: (ev: string, fn: Function) => { (handlers[ev] ??= []).push(fn); } };
      for (const ext of cfg.preloadedPreparedExtensions ?? []) ext.factory(childPi);
      return { session: {
        messages: [], getLastAssistantText: () => "done", dispose: async () => {},
        prompt: async (text: string) => {
          const owner = text.startsWith("Role: dev ");
          const carrier = erase ? requested === "carriers" : text.startsWith("Role: packcheck__carriers ");
          const name = owner ? "owner" : carrier ? "carriers" : "goods";
          executed.push(name);
          for (const fn of handlers.tool_execution_end ?? [])
            fn({ toolCallId: name + "-read", toolName: "read", args: { path: carrier && !owner ? "carriers.txt" : "goods.txt" }, isError: false });
          if (owner) {
            for (const item of erase ? ["goods", "carriers"] : ["goods and carriers"]) {
              requested = item;
              const res = await tool.execute("h-" + item, { toTarget: "packcheck", delegateNow: true,
                delegationMode: "work_package", verdict: "ready", summary: "check " + item, workPackageAcceptance: ["Confirm " + item] });
              const payload = JSON.parse(res.content[0].text);
              replies.push({ item, status: payload.delegated?.status, error: payload.error });
            }
            await tool.execute("h-fin", { verdict: "ready", summary: "Dev reports ready" });
          } else if (carrier) {
            await tool.execute("h-pc2", { verdict: "ready", summary: "Carriers verified", artifactPaths: ["carriers.txt"] });
          } else {
            await tool.execute("h-pc1", mode === "wait"
              ? { verdict: "needs_input", summary: "Need warehouse", questionsForUser: ["Which warehouse?"] }
              : { verdict: "blocked", summary: "Goods not countable" });
          }
        },
      } };
    } },
  };
  const runner = createOmpRoleSessionRunner(fakePi, { cwd }, DEFAULT_ENHANCE_SETTINGS, roles);
  const res = await executeFlowGraph({ cwd, store, flowId, mandate, spec, validation, roles, runner, signal, onStateChange });
  check(executed.includes("goods"), "The first package ran");
  const nodes = Object.values(res.finalState.nodes);
  if (erase) {
    check(nodes.some(n => n.lastHandoff?.summary === "Carriers verified"), "The unrelated package ran successfully");
    check(nodes.some(n => n.lastHandoff?.summary === "Goods not countable" && n.status !== "skipped"), "Retain unresolved goods failure");
  } else check(!executed.includes("carriers"), "Dependent phase stays pending");
  if (mode === "wait") check(res.status === "waiting_input", "Expose the delegated question");
  else check(["blocked", "failed", "violation"].includes(res.status), "Missing goods evidence prevents completion");
  return { executed, replies, status: res.status, nodes: states(res.finalState) };
}

export interface SchemaKitLike {
  str: () => unknown; num: () => unknown; bool: () => unknown; arr: (item: unknown) => unknown;
  en: (values: readonly string[]) => unknown; anyOf?: (variants: readonly unknown[]) => unknown;
  rec?: (value: unknown) => unknown; obj: (props: Record<string, unknown>, req: string[]) => unknown;
}

export function buildFlowToolParameters(kit: SchemaKitLike): unknown {
  const briefObj = kit.obj({ owns: kit.str(), nonGoals: kit.arr(kit.str()), acceptance: kit.arr(kit.str()), contextRefs: kit.arr(kit.str()) }, ["owns", "acceptance"]);
  const brief = kit.anyOf ? kit.anyOf([kit.str(), briefObj]) : kit.str();
  const landingEnum = kit.en(["apply", "branch_preview"]), conflictEnum = kit.en(["ask_human", "fail"]), wsEnum = kit.en(["inherit", "worktree"]);
  const checkAssertionSchema = kit.obj({ id: kit.str(), label: kit.str(), command: kit.str(), filePath: kit.str(), field: kit.str(), op: kit.en(["eq", "ne", "gt", "gte", "lt", "lte", "contains", "regex"]), value: kit.anyOf ? kit.anyOf([kit.num(), kit.str(), kit.bool()]) : kit.str(), required: kit.bool() }, ["id", "op", "value"]);
  const gateCfg = kit.obj({ id: kit.str(), command: kit.str(), cwd: kit.str(), timeoutSec: kit.num(), expectExitCode: kit.num(), parseJsonMetricsPath: kit.str(), repairTargetNodeId: kit.str(), assertions: kit.arr(checkAssertionSchema), optional: kit.bool() }, ["command"]);
  const mergeProps = { id: kit.str(), sourceNodeIds: kit.arr(kit.str()), landingMode: landingEnum, conflictPolicy: conflictEnum };
  const nodeMergeCfg = kit.obj(mergeProps, ["sourceNodeIds"]), presetMergeCfg = kit.obj(mergeProps, []);
  const humanCfg = kit.obj({ prompt: kit.str(), options: kit.arr(kit.str()), allowFreeText: kit.bool(), mode: kit.en(["approval", "input"]), ...(kit.rec ? { optionActions: kit.rec(kit.en(["proceed", "hold", "cancel"])) } : {}) }, ["prompt"]);
  const coverageSchema = kit.obj({ filePath: kit.str(), arrayPath: kit.str(), keyField: kit.str(), requiredKeys: kit.arr(kit.anyOf ? kit.anyOf([kit.str(), kit.num()]) : kit.str()), label: kit.str() }, ["filePath", "keyField", "requiredKeys"]);
  const evidenceContractSchema = kit.obj({ filePath: kit.str(), expectedCountField: kit.str(), actualCountField: kit.str(), cursorField: kit.str(), hasMoreField: kit.str(), checkStatusField: kit.str(), incompleteStatusValues: kit.arr(kit.str()), missingArrayField: kit.str() }, []);
  const nodeSchema = kit.obj({
    id: kit.str(), title: kit.str(), kind: kit.en(["role", "gate", "merge", "human"]), role: kit.str(),
    dependsOn: kit.arr(kit.str()), join: kit.en(["all", "any"]), brief, tools: kit.arr(kit.str()),
    writableScope: kit.arr(kit.str()), requiredChecks: kit.arr(kit.str()), expectedCoverage: kit.arr(coverageSchema),
    evidenceContracts: kit.arr(evidenceContractSchema), checkAssertions: kit.arr(checkAssertionSchema), workspace: wsEnum, sessionMode: kit.en(["fresh", "reuse"]),
    sessionGroup: kit.str(), fallbackModels: kit.arr(kit.str()), repairTargetNodeId: kit.str(), maxAttempts: kit.num(),
    stallTimeoutSec: kit.num(), skipOnUpstreamFail: kit.bool(), gate: gateCfg, merge: nodeMergeCfg, human: humanCfg,
  }, ["id"]);
  const shardSchema = kit.obj({ id: kit.str(), title: kit.str(), role: kit.str(), brief, tools: kit.arr(kit.str()), writableScope: kit.arr(kit.str()), workspace: wsEnum, fallbackModels: kit.arr(kit.str()) }, ["role", "brief"]);
  const policiesSchema = kit.obj({
    maxConcurrency: kit.num(), maxRepairRounds: kit.num(),
    workspaceStrategy: kit.en(["auto_worktree", "strict_scope", "inherit_only"]),
    pauseOnWaitingInput: kit.en(["branch_only", "whole_flow"]),
    enableSessionReuse: kit.bool(), maxCostUsd: kit.num(), maxWallClockSec: kit.num(),
  }, []);
  const patchSchema = kit.obj({ addNodes: kit.arr(nodeSchema), skipNodeIds: kit.arr(kit.str()), rewireDeps: kit.arr(kit.obj({ nodeId: kit.str(), dependsOn: kit.arr(kit.str()) }, ["nodeId", "dependsOn"])) }, []);
  const contractSchema = kit.obj({ id: kit.str(), role: kit.str(), brief, writableScope: kit.arr(kit.str()) }, ["brief"]);
  const joinRoleSchema = kit.obj({ id: kit.str(), role: kit.str(), title: kit.str(), brief }, ["role"]);
  return kit.obj({
    action: kit.en(["start", "status", "list", "steer", "pause", "cancel", "resume", "patch"]), steerMode: kit.en(["supplement", "revise"]),
    steerSource: kit.en(["user", "coordinator"]), evidenceRef: kit.str(),
    cwd: kit.str(), flowId: kit.str(), mandateId: kit.str(), verifyFromFlowId: kit.str(), supersedesFlowId: kit.str(), nodeId: kit.str(), roles: kit.arr(kit.str()), goal: kit.str(),
    constraints: kit.arr(kit.str()), acceptance: kit.arr(kit.str()), nonGoals: kit.arr(kit.str()), expectedCoverage: kit.arr(coverageSchema), evidenceContracts: kit.arr(evidenceContractSchema), checkAssertions: kit.arr(checkAssertionSchema),
    requestId: kit.str(), idempotencyKey: kit.str(), steerId: kit.str(), baseRev: kit.num(), sourceMessageId: kit.str(),
    reuseNodeIds: kit.arr(kit.str()), reuseReason: kit.str(),
    basedOnFlowId: kit.str(), basedOnRev: kit.num(), triggerUserMessageId: kit.str(), questionKey: kit.str(),
    preset: kit.en(["linear", "fan_out_join", "contract_parallel_verify", "experiment_loop", "interrogate", "custom"]), deliveryNodeId: kit.str(),
    nodes: kit.arr(nodeSchema), policies: policiesSchema, patch: patchSchema, shards: kit.arr(shardSchema), workers: kit.arr(shardSchema),
    adversaries: kit.arr(shardSchema), verifierRole: kit.str(),
    contract: contractSchema, merge: presetMergeCfg, gate: gateCfg, joinRole: joinRoleSchema, landingMode: landingEnum,
    gateCommand: kit.str(), reviewerRole: kit.str(), scorerCommand: kit.str(), workerRole: kit.str(), workerBrief: brief, metricsPath: kit.str(),
    message: kit.str(), maxRepairRounds: kit.num(), initialHandoffId: kit.str(), wait: kit.bool(), confirmed: kit.bool(),
  }, []);
}

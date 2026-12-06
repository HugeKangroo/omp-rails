import { PROXY_BASES } from "../core/graph-types.ts";
import { ASSERTION_OPS } from "../core/assertions.ts";

export interface SchemaKitLike {
  str: () => unknown;
  num: () => unknown;
  bool: () => unknown;
  arr: (item: unknown) => unknown;
  en: (values: readonly string[]) => unknown;
  anyOf?: (variants: readonly unknown[]) => unknown;
  rec?: (value: unknown) => unknown;
  obj: (props: Record<string, unknown>, req: string[]) => unknown;
}

function buildBriefSchema(kit: SchemaKitLike): unknown {
  const briefObj = kit.obj(
    { owns: kit.str(), nonGoals: kit.arr(kit.str()), acceptance: kit.arr(kit.str()), contextRefs: kit.arr(kit.str()) },
    ["owns", "acceptance"],
  );
  return kit.anyOf ? kit.anyOf([kit.str(), briefObj]) : kit.str();
}

export function buildSharedCheckSchemas(kit: SchemaKitLike) {
  const checkAssertionSchema = kit.obj(
    {
      id: kit.str(),
      label: kit.str(),
      command: kit.str(),
      filePath: kit.str(),
      field: kit.str(),
      op: kit.en(ASSERTION_OPS),
      value: kit.anyOf ? kit.anyOf([kit.num(), kit.str(), kit.bool()]) : kit.str(),
      required: kit.bool(),
    },
    ["id", "op", "value"],
  );
  const coverageSchema = kit.obj(
    {
      filePath: kit.str(),
      arrayPath: kit.str(),
      keyField: kit.str(),
      requiredKeys: kit.arr(kit.anyOf ? kit.anyOf([kit.str(), kit.num()]) : kit.str()),
      label: kit.str(),
    },
    ["filePath", "keyField", "requiredKeys"],
  );
  const evidenceContractSchema = kit.obj(
    {
      filePath: kit.str(),
      expectedCountField: kit.str(),
      actualCountField: kit.str(),
      cursorField: kit.str(),
      hasMoreField: kit.str(),
      checkStatusField: kit.str(),
      incompleteStatusValues: kit.arr(kit.str()),
      missingArrayField: kit.str(),
    },
    [],
  );
  return { checkAssertionSchema, coverageSchema, evidenceContractSchema };
}

function buildGraphSchemas(kit: SchemaKitLike) {
  const brief = buildBriefSchema(kit);
  const checks = buildSharedCheckSchemas(kit);
  const landingEnum = kit.en(["apply", "branch_preview"]);
  const wsEnum = kit.en(["inherit", "worktree"]);
  const gateCfg = kit.obj(
    {
      id: kit.str(),
      command: kit.str(),
      cwd: kit.str(),
      timeoutSec: kit.num(),
      expectExitCode: kit.num(),
      parseJsonMetricsPath: kit.str(),
      repairTargetNodeId: kit.str(),
      assertions: kit.arr(checks.checkAssertionSchema),
      optional: kit.bool(),
    },
    ["command"],
  );
  const mergeProps = {
    id: kit.str(),
    sourceNodeIds: kit.arr(kit.str()),
    landingMode: landingEnum,
    conflictPolicy: kit.en(["ask_human", "fail", "spawn_resolver"]),
    resolverRoleId: kit.str(),
  };
  const humanCfg = kit.obj(
    {
      prompt: kit.str(),
      options: kit.arr(kit.str()),
      allowFreeText: kit.bool(),
      mode: kit.en(["approval", "input"]),
      ...(kit.rec ? { optionActions: kit.rec(kit.en(["proceed", "hold", "cancel"])) } : {}),
    },
    ["prompt"],
  );
  const nodeSchema = kit.obj(
    {
      id: kit.str(),
      title: kit.str(),
      kind: kit.en(["role", "gate", "merge", "human"]),
      role: kit.str(),
      dependsOn: kit.arr(kit.str()),
      join: kit.en(["all", "any"]),
      brief,
      tools: kit.arr(kit.str()),
      writableScope: kit.arr(kit.str()),
      requiredChecks: kit.arr(kit.str()),
      expectedCoverage: kit.arr(checks.coverageSchema),
      evidenceContracts: kit.arr(checks.evidenceContractSchema),
      checkAssertions: kit.arr(checks.checkAssertionSchema),
      workspace: wsEnum,
      sessionMode: kit.en(["fresh", "reuse"]),
      sessionGroup: kit.str(),
      fallbackModels: kit.arr(kit.str()),
      repairTargetNodeId: kit.str(),
      maxAttempts: kit.num(),
      stallTimeoutSec: kit.num(),
      skipOnUpstreamFail: kit.bool(),
      gate: gateCfg,
      merge: kit.obj(mergeProps, ["sourceNodeIds"]),
      human: humanCfg,
    },
    ["id"],
  );
  return { brief, checks, landingEnum, wsEnum, gateCfg, mergeProps, nodeSchema };
}

export function buildFlowStartParameters(kit: SchemaKitLike): unknown {
  const { brief, checks, landingEnum, wsEnum, gateCfg, mergeProps, nodeSchema } = buildGraphSchemas(kit);
  const shardSchema = kit.obj(
    {
      id: kit.str(),
      title: kit.str(),
      role: kit.str(),
      brief,
      tools: kit.arr(kit.str()),
      writableScope: kit.arr(kit.str()),
      workspace: wsEnum,
    },
    ["role", "brief"],
  );
  const policiesSchema = kit.obj(
    {
      maxConcurrency: kit.num(),
      maxRepairRounds: kit.num(),
      workspaceStrategy: kit.en(["auto_worktree", "strict_scope", "inherit_only"]),
      pauseOnWaitingInput: kit.en(["branch_only", "whole_flow"]),
      enableSessionReuse: kit.bool(),
      maxCostUsd: kit.num(),
      maxWallClockSec: kit.num(),
    },
    [],
  );
  return kit.obj(
    {
      goal: kit.str(),
      cwd: kit.str(),
      roles: kit.arr(kit.str()),
      preset: kit.en(["linear", "fan_out_join", "contract_parallel_verify", "experiment_loop", "interrogate", "custom"]),
      nodes: kit.arr(nodeSchema),
      shards: kit.arr(shardSchema),
      workers: kit.arr(shardSchema),
      adversaries: kit.arr(shardSchema),
      verifierRole: kit.str(),
      contract: kit.obj({ id: kit.str(), role: kit.str(), brief: kit.str(), writableScope: kit.arr(kit.str()) }, ["brief"]),
      merge: kit.obj(mergeProps, []),
      gate: gateCfg,
      joinRole: kit.obj({ id: kit.str(), role: kit.str(), title: kit.str(), brief: kit.str() }, ["role"]),
      landingMode: landingEnum,
      gateCommand: kit.str(),
      reviewerRole: kit.str(),
      scorerCommand: kit.str(),
      workerRole: kit.str(),
      workerBrief: kit.str(),
      metricsPath: kit.str(),
      deliveryNodeId: kit.str(),
      constraints: kit.arr(kit.str()),
      acceptance: kit.arr(kit.str()),
      nonGoals: kit.arr(kit.str()),
      expectedCoverage: kit.arr(checks.coverageSchema),
      evidenceContracts: kit.arr(checks.evidenceContractSchema),
      checkAssertions: kit.arr(checks.checkAssertionSchema),
      policies: policiesSchema,
      maxRepairRounds: kit.num(),
      verifyFromFlowId: kit.str(),
      supersedesFlowId: kit.str(),
      basedOnFlowId: kit.str(),
      basedOnRev: kit.num(),
      initialHandoffId: kit.str(),
      wait: kit.bool(),
      confirmed: kit.bool(),
    },
    [],
  );
}

export function buildFlowStatusParameters(kit: SchemaKitLike): unknown {
  return kit.obj({
    flowId: kit.str(), cwd: kit.str(), list: kit.bool(), transcriptStageId: kit.str(),
    transcriptQuery: kit.str(), transcriptOffset: kit.num(), transcriptLimit: kit.num(),
  }, []);
}

export function buildFlowSteerParameters(kit: SchemaKitLike): unknown {
  const checks = buildSharedCheckSchemas(kit);
  return kit.obj(
    {
      flowId: kit.str(),
      cwd: kit.str(),
      message: kit.str(),
      steerMode: kit.en(["supplement", "revise"]),
      steerSource: kit.en(["user", "coordinator"]),
      evidenceRef: kit.str(),
      goal: kit.str(),
      constraints: kit.arr(kit.str()),
      acceptance: kit.arr(kit.str()),
      nonGoals: kit.arr(kit.str()),
      expectedCoverage: kit.arr(checks.coverageSchema),
      evidenceContracts: kit.arr(checks.evidenceContractSchema),
      checkAssertions: kit.arr(checks.checkAssertionSchema),
      reuseNodeIds: kit.arr(kit.str()),
      reuseReason: kit.str(),
      requestId: kit.str(),
      idempotencyKey: kit.str(),
      steerId: kit.str(),
      baseRev: kit.num(),
      sourceMessageId: kit.str(),
      wait: kit.bool(),
    },
    [],
  );
}

export function buildFlowControlParameters(kit: SchemaKitLike): unknown {
  const { nodeSchema: patchNodeSchema } = buildGraphSchemas(kit);
  const patchSchema = kit.obj(
    {
      addNodes: kit.arr(patchNodeSchema),
      skipNodeIds: kit.arr(kit.str()),
      rewireDeps: kit.arr(kit.obj({ nodeId: kit.str(), dependsOn: kit.arr(kit.str()) }, ["nodeId", "dependsOn"])),
    },
    [],
  );
  return kit.obj(
    {
      action: kit.en(["pause", "resume", "cancel", "patch"]),
      flowId: kit.str(),
      cwd: kit.str(),
      nodeId: kit.str(),
      message: kit.str(),
      questionKey: kit.str(),
      proxyBasis: kit.en(PROXY_BASES),
      evidenceRef: kit.str(),
      patch: patchSchema,
      wait: kit.bool(),
    },
    ["action"],
  );
}

import { PROXY_BASES } from "../core/graph-types.ts";
import { ASSERTION_OPS } from "../core/assertions.ts";

export interface SchemaKitLike {
  str: (desc?: string) => unknown;
  num: (desc?: string) => unknown;
  bool: (desc?: string) => unknown;
  arr: (item: unknown, desc?: string) => unknown;
  en: (values: readonly string[], desc?: string) => unknown;
  anyOf?: (variants: readonly unknown[], desc?: string) => unknown;
  rec?: (value: unknown, desc?: string) => unknown;
  obj: (props: Record<string, unknown>, req: string[], desc?: string) => unknown;
}

function buildBriefSchema(kit: SchemaKitLike): unknown {
  const briefObj = kit.obj(
    {
      owns: kit.str("What this node/shard is solely responsible for producing or verifying"),
      nonGoals: kit.arr(kit.str(), "Explicit out-of-scope items this node must NOT touch"),
      acceptance: kit.arr(kit.str(), "Measurable definition-of-done criteria for this node"),
      contextRefs: kit.arr(kit.str(), "Relevant workspace file paths or symbols to inspect first"),
    },
    ["owns", "acceptance"],
  );
  return kit.anyOf
    ? kit.anyOf([kit.str(), briefObj], "Node brief string or structured { owns, acceptance, nonGoals?, contextRefs? }")
    : kit.str("Node assignment brief");
}

export function buildSharedCheckSchemas(kit: SchemaKitLike) {
  const checkAssertionSchema = kit.obj(
    {
      id: kit.str("Stable assertion identifier"),
      label: kit.str("Human-readable label"),
      command: kit.str("Shell command whose JSON stdout is evaluated"),
      filePath: kit.str("Workspace JSON file path to evaluate"),
      field: kit.str("Dotted JSON field path to compare"),
      op: kit.en(ASSERTION_OPS, "Comparison operator"),
      value: kit.anyOf ? kit.anyOf([kit.num(), kit.str(), kit.bool()], "Expected target value") : kit.str("Expected target value"),
      required: kit.bool("Fail handoff/gate if assertion does not hold (default true)"),
    },
    ["id", "op", "value"],
  );
  const coverageSchema = kit.obj(
    {
      filePath: kit.str("Workspace JSON deliverable path to verify"),
      arrayPath: kit.str("Optional dotted path to target array inside JSON"),
      keyField: kit.str("Object property holding each item key"),
      requiredKeys: kit.arr(kit.anyOf ? kit.anyOf([kit.str(), kit.num()]) : kit.str(), "All keys that must be present in the array"),
      label: kit.str("Optional coverage group label"),
    },
    ["filePath", "keyField", "requiredKeys"],
  );
  const evidenceContractSchema = kit.obj(
    {
      filePath: kit.str("Optional target JSON file path this contract applies to"),
      expectedCountField: kit.str("Field name containing expected total count"),
      actualCountField: kit.str("Field name containing actually checked/completed count"),
      cursorField: kit.str("Pagination cursor field name"),
      hasMoreField: kit.str("Boolean pagination has_more field name"),
      checkStatusField: kit.str("Verification/import status field name"),
      incompleteStatusValues: kit.arr(kit.str(), "Status values treated as incomplete"),
      missingArrayField: kit.str("Field name listing missing/unverified items"),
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
      expectedCoverage: kit.arr(checks.coverageSchema, "Required key coverage checks on JSON deliverables"),
      evidenceContracts: kit.arr(checks.evidenceContractSchema, "Structured JSON completeness contracts"),
      checkAssertions: kit.arr(checks.checkAssertionSchema, "Host-measured deterministic assertions"),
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
      goal: kit.str("Clear, verifiable task goal for the current project (required unless resuming/verifying from an existing mandate)"),
      roles: kit.arr(kit.str(), "Simple linear specialist chain, e.g. ['worker'] or ['worker','verifier'] (mutually exclusive with preset/nodes)"),
      preset: kit.en(
        ["linear", "fan_out_join", "contract_parallel_verify", "experiment_loop", "interrogate", "custom"],
        "High-level DAG topology preset (omit for simple linear roles=[...])",
      ),
      nodes: kit.arr(nodeSchema, "Explicit custom DAG nodes (mutually exclusive with roles)"),
      shards: kit.arr(shardSchema, "Parallel fan_out_join worker shards"),
      workers: kit.arr(shardSchema, "Parallel contract_parallel_verify worker shards"),
      adversaries: kit.arr(shardSchema, "Blind read-only adversary shards for preset='interrogate'"),
      verifierRole: kit.str("Empirical verifier role id (e.g. 'verifier' or 'qa') for interrogate/verify presets"),
      contract: kit.obj(
        { id: kit.str(), role: kit.str(), brief: kit.str(), writableScope: kit.arr(kit.str()) },
        ["brief"],
        "Upfront contract node for contract_parallel_verify",
      ),
      merge: kit.obj(mergeProps, [], "Merge node policy for parallel worktree branches"),
      gate: gateCfg,
      joinRole: kit.obj({ id: kit.str(), role: kit.str(), title: kit.str(), brief: kit.str() }, ["role"], "Final join/synthesis role for fan_out_join"),
      landingMode: landingEnum,
      gateCommand: kit.str("Deterministic verification shell command for gate node"),
      reviewerRole: kit.str("Reviewer role id for post-gate audit"),
      scorerCommand: kit.str("Deterministic scorer command for experiment_loop"),
      workerRole: kit.str("Executor role id for experiment_loop"),
      workerBrief: kit.str("Task brief for experiment_loop worker"),
      metricsPath: kit.str("JSON metrics output path for experiment_loop"),
      deliveryNodeId: kit.str("Explicit node id owning the final delivered handoff"),
      constraints: kit.arr(kit.str(), "Hard constraints and boundaries specialists must obey"),
      acceptance: kit.arr(kit.str(), "Observable acceptance criteria and expected deliverable file paths"),
      nonGoals: kit.arr(kit.str(), "Explicit non-goals / files or changes to avoid"),
      expectedCoverage: kit.arr(checks.coverageSchema, "Required key coverage checks on JSON deliverables"),
      evidenceContracts: kit.arr(checks.evidenceContractSchema, "Structured JSON completeness contracts"),
      checkAssertions: kit.arr(checks.checkAssertionSchema, "Host-measured deterministic assertions"),
      policies: policiesSchema,
      maxRepairRounds: kit.num("Maximum automatic rejection repair rounds (default from settings, typically 2)"),
      verifyFromFlowId: kit.str("Prior flowId whose pending_verification items this Flow explicitly verifies"),
      supersedesFlowId: kit.str("Prior flowId whose deliverables/checks this Flow explicitly supersedes"),
      basedOnFlowId: kit.str("Prior flowId to reference as baseline context"),
      basedOnRev: kit.num("Expected mandate revision of basedOnFlowId"),
      initialHandoffId: kit.str("Optional prior handoffId seeded as upstream input"),
      wait: kit.bool("False/omit runs asynchronously in interactive chat (default); set true ONLY when caller must block until settlement"),
      confirmed: kit.bool("Explicit user confirmation flag when flowRoutingMode='ask' without interactive UI"),
    },
    [],
  );
}

export function buildFlowStatusParameters(kit: SchemaKitLike): unknown {
  return kit.obj({
    flowId: kit.str("Target flowId to inspect (omit for current project's active/latest Flow)"),
    list: kit.bool("Set true to list recent Flows in the current project"),
    transcriptStageId: kit.str("Stage id (or 'list') to read archived L2 stage transcript lines"),
    transcriptQuery: kit.str("Optional case-insensitive filter substring for stage transcript search"),
    transcriptOffset: kit.num("Zero-based line offset for transcript pagination"),
    transcriptLimit: kit.num("Max transcript lines per page"),
  }, []);
}

export function buildFlowSteerParameters(kit: SchemaKitLike): unknown {
  const checks = buildSharedCheckSchemas(kit);
  return kit.obj(
    {
      flowId: kit.str("Target active flowId (omit to auto-bind current project's active Flow)"),
      message: kit.str("User supplement or revision instruction to deliver to the Flow"),
      steerMode: kit.en(["supplement", "revise"], "'supplement' adds clarifying detail without changing goal; 'revise' bumps mandate rev and reconciles scope"),
      steerSource: kit.en(
        ["user", "coordinator"],
        "Attribution: 'user' for direct user instruction, 'coordinator' for coordinator feedback (never user approval)",
      ),
      evidenceRef: kit.str("Optional workspace path or artifact reference supporting coordinator feedback"),
      goal: kit.str("Updated goal when steerMode='revise'"),
      constraints: kit.arr(kit.str(), "Updated constraints when steerMode='revise'"),
      acceptance: kit.arr(kit.str(), "Updated acceptance criteria when steerMode='revise'"),
      nonGoals: kit.arr(kit.str(), "Updated non-goals when steerMode='revise'"),
      expectedCoverage: kit.arr(checks.coverageSchema, "Updated JSON coverage specs"),
      evidenceContracts: kit.arr(checks.evidenceContractSchema, "Updated JSON evidence contracts"),
      checkAssertions: kit.arr(checks.checkAssertionSchema, "Updated host-measured assertions"),
      reuseNodeIds: kit.arr(kit.str(), "Completed upstream node ids safe to reuse without re-running on formatting-only revisions"),
      reuseReason: kit.str("Concrete reason why reuseNodeIds remain valid for the new revision"),
      requestId: kit.str("pendingInputId or idempotency token linking this steer to a recorded user input"),
      idempotencyKey: kit.str("Deduplication key preventing duplicate revision bumps"),
      steerId: kit.str("Optional explicit steer identifier"),
      baseRev: kit.num("Expected current mandate revision for optimistic concurrency check"),
      sourceMessageId: kit.str("Optional host message id"),
      wait: kit.bool("Wait synchronously for settlement after steering"),
    },
    [],
  );
}

export function buildFlowControlParameters(kit: SchemaKitLike): unknown {
  const { nodeSchema: patchNodeSchema } = buildGraphSchemas(kit);
  const patchSchema = kit.obj(
    {
      addNodes: kit.arr(patchNodeSchema, "New DAG nodes to append while Flow is active"),
      skipNodeIds: kit.arr(kit.str(), "Pending node ids to skip"),
      rewireDeps: kit.arr(kit.obj({ nodeId: kit.str(), dependsOn: kit.arr(kit.str()) }, ["nodeId", "dependsOn"]), "Updated dependency edges"),
    },
    [],
  );
  return kit.obj(
    {
      action: kit.en(
        ["pause", "resume", "cancel", "patch"],
        "'pause' interrupts running Flow; 'resume' continues interrupted/waiting Flow; 'cancel' aborts; 'patch' edits live DAG",
      ),
      flowId: kit.str("Target flowId (omit to auto-resolve current project's active/resumable Flow)"),
      nodeId: kit.str("Optional specific waiting node id when answering one branch"),
      message: kit.str("User reply (or coordinator proxy answer with proxyBasis+evidenceRef) when resuming a waiting_input Flow"),
      questionKey: kit.str("Exact questionKey from the waiting_input notification to prevent answering a stale question"),
      proxyBasis: kit.en(PROXY_BASES, "REQUIRED for coordinator proxy answer: 'user_mandate' | 'workspace_file' | 'prior_handoff'"),
      evidenceRef: kit.str("REQUIRED with proxyBasis: verbatim quote field, workspace path[:line], or handoffId proving the proxy answer"),
      patch: patchSchema,
      wait: kit.bool("False/omit resumes asynchronously in interactive UI; set true to wait synchronously"),
    },
    ["action"],
  );
}

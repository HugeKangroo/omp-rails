import type { FlowGraphNodeView, FlowStageTrace } from "./types.ts";

// The first label is the short display name. Also index the built-in name
// for old archives that retain only role_chain and have no stage snapshots.
const FRIENDLY_ROLE_NAMES: Readonly<Record<string, readonly string[]>> = {
  dev: ["开发专员", "工程开发与分析工程师"],
  qa: ["测试专员", "独立测试与证伪工程师"],
  reviewer: ["审查专员", "独立只读审查与盲审员"],
  planner: ["规划专员", "探查与规划专员"],
  algo: ["算法专员", "引导型有监督算法优化专家"],
  vision: ["视觉诊断", "视觉与图表诊断专员"],
  worker: ["执行专员", "通用执行专员"],
  verifier: ["核验专员", "通用独立实证核验专员"],
  coordinator: ["总秘书", "总协调官 / SuperAgent 总秘书"],
  optimizer: ["优化专员", "通用评分闭环优化专员"],
  supervisor: ["巡检专员", "运行期巡检与止损监控员"],
};

export const normalizeFlowSearch = (text: string) => text.trim().normalize("NFC").toLowerCase().normalize("NFC");

export function friendlyRoleLabel(roleId: string, roleName?: string): string {
  const cleanName = roleName?.trim();
  if (cleanName && cleanName.toLowerCase() !== roleId.toLowerCase()) return cleanName;
  return FRIENDLY_ROLE_NAMES[roleId.toLowerCase()]?.[0] ?? roleId;
}

export function expandSearchRoleTokens(query: string): string[] {
  const q = normalizeFlowSearch(query);
  return q ? Object.keys(FRIENDLY_ROLE_NAMES).filter(id =>
    [id, ...FRIENDLY_ROLE_NAMES[id]!].some(label => normalizeFlowSearch(label).includes(q)),
  ) : [];
}

export interface SearchableFlow {
  flowId: string | null;
  goal: string;
  status: string;
  roleChain: readonly string[];
  stages?: readonly FlowStageTrace[];
  graphSnapshot?: { nodes: readonly FlowGraphNodeView[] } | null;
}

// Resolve stage identity and repeated-role labels once, so searching for
// the exact label visible on a live row also finds the same archived row.
export function describeSpecialistStages(stages: readonly FlowStageTrace[], nodes: readonly FlowGraphNodeView[]) {
  const byId = new Map(nodes.map(n => [n.nodeId, n]));
  const byStage = new Map(nodes.filter(n => n.activeStageId).map(n => [n.activeStageId, n]));
  const roles = new Map<string, { rounds: Set<number>; total: number; seen: number }>();
  for (const stage of stages) {
    const role = roles.get(stage.roleId) ?? { rounds: new Set<number>(), total: 0, seen: 0 };
    role.rounds.add(stage.round);
    role.total++;
    roles.set(stage.roleId, role);
  }
  return stages.map(stage => {
    const nodeId = stage.nodeId ?? stage.envelope?.nodeId;
    const matched = byStage.get(stage.stageId) ?? (nodeId ? byId.get(nodeId) : byId.get(stage.stageId)
      ?? nodes.find(n => n.status !== "pending" && stage.stageId?.startsWith(`${n.nodeId}-`)));
    const role = roles.get(stage.roleId)!;
    role.seen++;
    const suffix = role.total === 1 || matched?.spawnedByNodeId ? ""
      : role.rounds.size === role.total ? `（第${stage.round + 1}轮）` : `（第${role.seen}次）`;
    return { stage, matched, label: friendlyRoleLabel(stage.roleId, stage.roleName) + suffix };
  });
}

export function createFlowSearch(query: string) {
  const q = normalizeFlowSearch(query), roles = new Set(expandSearchRoleTokens(q));
  const contains = (value?: string | null) => Boolean(value && normalizeFlowSearch(value).includes(q));
  const matchesRole = (id?: string) => contains(id) || Boolean(id && roles.has(normalizeFlowSearch(id)));
  return {
    contains,
    matches: (s: SearchableFlow): boolean => !q || contains(s.goal) || contains(s.flowId) || contains(s.status)
      || s.roleChain.some(matchesRole) || contains(s.roleChain.join(" "))
      || Boolean(s.graphSnapshot?.nodes?.some(n => matchesRole(n.role ?? n.nodeId)))
      || describeSpecialistStages(s.stages ?? [], s.graphSnapshot?.nodes ?? [])
        .some(({ stage, label }) => matchesRole(stage.roleId) || contains(label)),
  };
}

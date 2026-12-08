import type { FlowGraphNodeView } from "../core/graph-types.ts";
import type { FlowRoomSnapshot } from "../flow/state.ts";

type FlowStageState = FlowRoomSnapshot["stages"][number];

export interface FlowTaskEntry {
  readonly pendingItems: readonly string[];
  key: string;
  kind: "task" | "specialist" | "new_goal";
  cwd: string;
  projectLabel: string;
  isCurrentProject: boolean;
  snap?: FlowRoomSnapshot;
  targetIdx?: number;
  stage?: FlowStageState;
  node?: FlowGraphNodeView;
  specialistLabel?: string;
  isLastChild?: boolean;
  depth?: number;
  parentHasMoreSiblings?: boolean;
  parentTaskKey?: string;
}

export type FlowDetailTab = "overview" | "timeline" | "trail";

export interface FlowStatusDescriptor {
  text: string;
  short: string;
  color: string;
  nextAction: string;
}

export function isCoordinatorOnlyWaiting(
  snap: Pick<FlowRoomSnapshot, "status" | "stages" | "graphSnapshot">,
): boolean {
  if (snap.status !== "waiting_input") return false;
  const waitingNodes = (snap.graphSnapshot?.nodes ?? []).filter((n) => n.status === "waiting_input");
  if (waitingNodes.length > 0) {
    return waitingNodes.every((n) => n.escalationTarget === "coordinator" && !n.humanOptions?.length);
  }
  const waitingStages = snap.stages.filter(
    (s) => (s.status as string) === "waiting_input" || s.status === "needs_input" || s.envelope?.verdict === "needs_input",
  );
  return waitingStages.length > 0 && waitingStages.every((s) => s.envelope?.escalationTarget === "coordinator");
}

export function describeFlowStatusAndAction(input: {
  status: string;
  resumable?: boolean;
  rejectedAudit?: boolean;
  coordinatorOnlyWaiting?: boolean;
  pendingVerification?: readonly string[];
  questionsForUser?: readonly string[];
  remoteOwnerPid?: number | null;
}): FlowStatusDescriptor {
  const s = input.status;
  const pending = input.pendingVerification ?? [];
  const qs = input.questionsForUser ?? [];
  if (s === "completed" && input.rejectedAudit) {
    return { text: "✓ 审查完成（发现阻断项）", short: "审查阻断", color: "warning", nextAction: "审查发现阻断项，待主会话处理" };
  }
  if (s === "completed" && pending.length > 0) {
    return { text: "◐ 已完成（待验证）", short: "待验证", color: "warning", nextAction: `已完成（待验证: ${pending[0]}）` };
  }
  if (s === "running") {
    return {
      text: input.remoteOwnerPid ? `● 执行中 (pid=${input.remoteOwnerPid})` : "● 执行中",
      short: input.remoteOwnerPid ? "外窗运行" : "运行中",
      color: "accent",
      nextAction: input.remoteOwnerPid ? `在另一窗口运行 (pid=${input.remoteOwnerPid})` : "后台执行中",
    };
  }
  if (s === "waiting_input") {
    if (input.coordinatorOnlyWaiting) {
      return { text: "? 待主控确认", short: "主控确认", color: "accent", nextAction: qs[0] ?? "等待总秘书确认" };
    }
    return { text: "? 待你确认", short: "待确认", color: "warning", nextAction: qs[0] ?? "等待主会话回复" };
  }
  if (s === "interrupted") {
    return {
      text: "⏸ 中断可续跑",
      short: "中断",
      color: "warning",
      nextAction: input.resumable !== false ? "已中断，可续跑或取消" : "已中断",
    };
  }
  if (s === "completed") return { text: "✓ 已完成", short: "已完成", color: "success", nextAction: "已完成" };
  if (s === "violation") return { text: "✕ 越界拦截", short: "越界", color: "error", nextAction: "越界已拦截，请检查修改范围" };
  if (s === "blocked" || s === "rejected_max_rounds" || s === "stagnated" || s === "aborted_by_supervisor") {
    return {
      text: "! 需你介入",
      short: "需介入",
      color: "warning",
      nextAction: input.resumable ? "已暂停，可续跑或调整" : "已中止，需调整后重试",
    };
  }
  if (s === "failed") {
    return {
      text: "✕ 异常中止",
      short: "异常",
      color: "error",
      nextAction: input.resumable ? "异常中止，可续跑或取消" : "异常中止",
    };
  }
  if (s === "cancelled") {
    return {
      text: "⏹ 已取消",
      short: "已取消",
      color: "muted",
      nextAction: input.resumable ? "已取消，可重新发起或续跑" : "已取消",
    };
  }
  return { text: "○ 空闲", short: "空闲", color: "muted", nextAction: "待命" };
}

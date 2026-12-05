import { projectDeadCheckpointAsInterrupted } from "../core/store.ts";
import type { PersistedFlowCheckpoint } from "../core/types.ts";
import { isInternalRole, isRoleReadOnly } from "../core/policy.ts";
import { budgetDecision } from "../flow/budget-pause.ts";
import { planFlowChanges } from "../flow/flow-changes.ts";
import { evaluateHumanReply } from "../flow/human-policy.ts";
import { isCheckpointResumable, snapshotFromCheckpoint } from "../flow/state.ts";
import type { FlowDrawerAction, FlowDrawerModel } from "../ui/flow-action-drawer.ts";
import type { FlowTaskEntry } from "../ui/flow-graph-view.ts";
import { readCheckpointMachine } from "./budget-authority.ts";
import { logActions } from "./flow-log-tail.ts";
import { resumeFlow } from "./flow-resume.ts";
import { executeStartFlowTool } from "./flow-tool-start.ts";
import { resolveVerifyFollowupContext } from "./hub-helpers.ts";
import type { WorkspaceHub } from "./hub.ts";
import type { ManagedWorkspace } from "./workspace.ts";

function checkpoint(ws: ManagedWorkspace, id: string) {
  const raw = ws.store.getFlowCheckpoint(id);
  return raw?.status === "running" ? projectDeadCheckpointAsInterrupted(raw) : raw;
}

// Hold the exact target while the user reads the impact, even if selection,
// workspace order, question or candidate changes in the meantime.
function bindChange(ws: ManagedWorkspace, id: string, cp: PersistedFlowCheckpoint | null) {
  const stamp = (c: PersistedFlowCheckpoint | null) => c && JSON.stringify([
    c.status, c.stateVersion, c.updatedAt, c.waitingQuestionKey, c.machineStateJson, c.mandateId, ws.store.getMandate(c.mandateId)?.rev,
  ]);
  const expected = stamp(cp);
  return () => {
    if (ws.store.isClosed() || stamp(checkpoint(ws, id)) !== expected) throw new Error("任务已变化，请重新打开操作并确认。");
  };
}

const rawResult = (value: unknown) => value;
function outcome(value: unknown, action: "started" | "resumed") {
  const r = value as Record<string, unknown>;
  if (r?.held && r.decision === "hold") return `已记录回复，任务仍在等待。 ${r.reason ?? ""}`;
  if (r?.[action] !== true) {
    const detail = [...new Set([r?.error ?? r?.reason, r?.suggestion].filter(Boolean))].join("\n");
    throw new Error((detail || "未确认已启动，请查看任务状态。") + (r?.savedReply ? " 回复已保存。" : ""));
  }
  return `${action === "started" ? "已启动关联补验" : "已提交续跑"} · ${r.flowId}。执行结果请查看任务状态。`;
}

function verifier(ws: ManagedWorkspace) {
  return ["verifier", "qa", "reviewer"].map(id => ws.roles.get(id))
    .find(role => role && !isInternalRole(role) && isRoleReadOnly(role));
}

export function flowDrawerReader(hub: WorkspaceHub, originWs: ManagedWorkspace, ctx: any) {
  return async (item: FlowTaskEntry): Promise<FlowDrawerModel> => {
    const ws = hub.listWorkspaces().find(w => w.cwd === item.cwd);
    const id = item.snap?.flowId;
    if (!ws || !id || ws.store.isClosed()) throw new Error("找不到所选任务，请刷新。");
    const cp = checkpoint(ws, id);
    const snapshot = () => {
      const live = ws.room.getSnapshot();
      if (live.flowId === id && ws.room.hasActiveLeaseOwnership()) return live;
      const c = checkpoint(ws, id);
      if (!c) throw new Error("任务检查点不可用。");
      return snapshotFromCheckpoint(c, ws.cwd);
    };
    const snap = snapshot();
    if (snap.status !== item.snap?.status) throw new Error("任务状态已更新，请重新选择。");
    const scope = `${ws.cwd} · ${id}`, lines = [snap.goal, scope, snap.status];
    const actions: FlowDrawerAction[] = [];
    const assertCurrent = bindChange(ws, id, cp);
    const machine = readCheckpointMachine(cp);
    const reason = snap.reason || machine?.reason;
    if (reason) lines.push(reason);
    for (const node of Object.values(machine?.nodes ?? {})) {
      if (node.lastError && node.lastError !== reason && ["failed", "blocked", "waiting_input"].includes(node.status)) lines.push(node.lastError);
    }
    const resume = async (text?: string, nodeId?: string) => {
      assertCurrent();
      if (ws.room.hasActiveLeaseOwnership()) throw new Error("当前项目仍有任务在运行。");
      const value = await resumeFlow({
        hub, originWs, ctx, activeRole: null, source: { kind: "drawer", version: cp?.stateVersion }, toolResult: rawResult,
        params: { cwd: ws.cwd, flowId: id, nodeId, message: text, questionKey: cp?.waitingQuestionKey },
      });
      return outcome(value, "resumed");
    };
    if (snap.status === "waiting_input" && isCheckpointResumable(cp)) {
      const waiting = snap.graphSnapshot?.nodes.filter(n => n.status === "waiting_input") ?? [];
      const ids = waiting.length ? waiting.map(n => n.nodeId) : machine?.nodeOrder.filter(k => machine.nodes[k]?.status === "waiting_input") ?? [];
      for (const nodeId of ids.length ? ids : [undefined]) {
        const node = waiting.find(n => n.nodeId === nodeId);
        const spec = machine?.spec.nodes.find(n => n.id === nodeId);
        const rt = nodeId ? machine?.nodes[nodeId] : undefined;
        const source = [node?.title ?? spec?.title ?? node?.role ?? spec?.role, nodeId].filter(Boolean).join(" · ") || snap.activeStageId || "任务";
        const question = (node?.questionsForUser ?? rt?.questionsForUser ?? []).join("\n") || spec?.human?.prompt || reason || "等待你的回复";
        const detail = `${scope}\n${source} 提问 · ${question}\n继续执行可能消耗预算并修改项目。`;
        const impact = (text: string) => {
          const budget = machine && budgetDecision(machine, text, nodeId);
          if (budget === "cancel") return "取消整个任务，已产生的费用与外部副作用不会撤销。";
          if (budget === "approve") return "批准继续使用预算，开始新的计费段。";
          if (budget === "revise") return "将修订要求交给任务处理，可能重新执行。";
          if (budget === "unclear") return "预算意图不明确，任务将保持暂停。";
          const decision = spec?.human && evaluateHumanReply(spec.human, text).decision;
          if (decision === "invalid") return "回复不符合此问题的选项，任务将继续等待。";
          if (decision === "cancel") return "取消此决策节点，可能终止依赖它的任务。";
          if (decision === "hold") return "记录回复并保持等待。";
          return "提交回复并尝试继续。";
        };
        lines.push(`${source} · ${question}`);
        for (const [index, option] of (node?.humanOptions ?? spec?.human?.options ?? []).entries()) {
          actions.push({ id: `option:${nodeId}:${index}`, kind: "write", label: `${option} · ${source}`,
            detail: `${impact(option)}\n${detail}`, run: () => resume(option, nodeId) });
        }
        actions.push({ id: `reply:${nodeId}`, kind: "write", label: `输入回复 · ${source}`, detail, input: true,
          confirmDetail: text => `${impact(text)}\n${detail}`, run: text => resume(text, nodeId) });
      }
    } else if (["interrupted", "failed", "blocked"].includes(snap.status)) {
      if (isCheckpointResumable(cp)) actions.push({
        id: "resume", kind: "write", label: "从检查点续跑", detail: `${scope}\n${reason ?? snap.status}\n将重试未完成工作，可能消耗预算并修改项目。`,
        run: () => resume(),
      });
      else lines.push("此检查点无法安全续跑。请检查失败原因、修复轮次或检查点完整性。");
    }
    let recovering = false;
    if (["completed", "interrupted", "failed", "blocked", "waiting_input", "cancelled"].includes(snap.status)) {
      try {
        const plan = planFlowChanges(ws.cwd, id, cp, ws.store);
        recovering = !!plan.undo && (plan.undo.phase !== "applied" || snap.status !== "completed");
        if (recovering) {
          actions.length = 0;
          lines.push("任务保留了工作区写入记录，请先检查变更并恢复。");
        }
        if (plan.undo || !["waiting_input", "cancelled"].includes(snap.status)) {
          actions.push({ id: "diff", kind: "view", label: "查看变更 diff", detail: scope, run: async () => plan.diff() });
        }
        for (const key of ["apply", "undo"] as const) {
          const change = plan[key];
          if (change) actions.push({
            id: key, kind: "write", label: key === "apply" ? "应用候选到主工作区" : recovering ? "恢复写入前的工作区" : "撤回已写入的变更",
            detail: `${scope}\n${change.detail}`, async run() { assertCurrent(); return change.run(); },
          });
        }
      } catch (error) { lines.push(`无法查看 Git 变更 · ${String(error)}`); }
    }
    if (snap.status === "completed" && !recovering) {
      const { pendingVerification: pending, reportedRisks } = resolveVerifyFollowupContext(ws, id);
      if (pending.length) {
        lines.push("待验清单", ...pending.map((p, i) => `${i + 1}. ${p}`));
        if (reportedRisks.length) lines.push("交接时记录的风险", ...reportedRisks.map(risk => "· " + risk));
        const role = verifier(ws);
        if (!role) lines.push("未找到可执行补验的只读专员。");
        else {
          const frozen = JSON.stringify(role);
          actions.push({
            id: "verify", kind: "write", label: `发起关联补验 · ${role.name}`,
            detail: `${scope}\n由 ${role.id} 在当前主工作区启动独立补验，可能执行核验命令并消耗预算。未应用的预览不在主工作区。\n${pending.join("\n")}`,
            async run() {
              ws.refresh(ctx);
              assertCurrent();
              const undo = planFlowChanges(ws.cwd, id, cp, ws.store).undo;
              if (undo && undo.phase !== "applied") throw new Error("请先恢复未完成的工作区写入。");
              if (JSON.stringify(verifier(ws)) !== frozen || JSON.stringify(resolveVerifyFollowupContext(ws, id).pendingVerification) !== JSON.stringify(pending)) {
                throw new Error("专员或待验内容已变化，请重新确认。");
              }
              return outcome(await executeStartFlowTool({
                hub, originWs, ctx, activeRole: null, reqCwd: ws.cwd, params: { roles: [role.id], verifyFromFlowId: id },
                confirmedPlan: { cwd: ws.cwd, role: role.id, sourceFlowId: id }, toolResult: rawResult,
              }), "started");
            },
          });
        }
      }
    }
    actions.push(...logActions(ws, snapshot, item.stage?.stageId));
    return { lines, actions };
  };
}

export async function runChangeCommand(hub: WorkspaceHub, origin: ManagedWorkspace, ctx: any, kind: "diff" | "apply" | "undo", requested?: string) {
  const ws = requested ? hub.findWorkspaceByFlowId(requested, ctx) ?? origin : origin;
  const current = ws.room.getSnapshot().flowId ?? ws.store.listFlowCheckpoints(1)[0]?.flowId;
  const id = requested ?? (kind === "undo" ? planFlowChanges(ws.cwd).flowId : current);
  if (kind === "apply" && !id) throw new Error("请指定要应用的任务。");
  const cp = id ? checkpoint(ws, id) : null;
  const plan = planFlowChanges(ws.cwd, id || undefined, cp, ws.store);
  const scope = `Project: ${ws.cwd} · Flow: ${plan.flowId}`;
  if (kind === "diff") return `${scope}\n${plan.diff()}`;
  const change = plan[kind];
  if (!change) return `当前没有可${kind === "apply" ? "应用" : "撤回"}的变更。请核对任务和快照。
${plan.diff()}`;
  const assertCurrent = bindChange(ws, plan.flowId, id ? cp : checkpoint(ws, plan.flowId));
  const title = kind === "apply" ? "应用候选到主工作区？" : "撤回主工作区变更？";
  if (typeof ctx?.ui?.confirm !== "function" || await ctx.ui.confirm(title, `${scope}\n${change.detail}`) !== true) return "未确认，已放弃。";
  assertCurrent();
  return change.run();
}

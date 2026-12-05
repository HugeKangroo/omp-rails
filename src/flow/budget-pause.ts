import type { BudgetPause, FlowEvent, FlowMachineState } from "../core/graph-types.ts";
import type { HandoffEnvelope } from "../core/types.ts";
import { usageKeys } from "./usage-ledger.ts";

export type BudgetReply = "approve" | "cancel" | "revise" | "unclear";

// Authorize only complete commands. A positive verb embedded in a refusal,
// question, condition or competing instruction is not authorization.
const uncertain = [
  /\?|等一等|等等|稍等|暂缓|暂时|先等|先别|再说|考虑|犹豫|可能|也许|如果|要是|是否|还是|或者|吗|么|能否|可否|可以不|如何|为何|为什么|再确认|再考虑|暂且|待定|先问|先看看/,
  /多少|多久|何时|哪[个里种些]|啥|尚未|再决定|再确定|要不要|需不需要/,
  /\b(?:wait|hold|later|maybe|perhaps|if|unless|whether|either|or|could|would|should|can|why|how|what|when|which)\b/,
];
const denial = [
  /不|别|勿|无需|无须|免谈|作罢|算了|拒绝|禁止|未同意|没批准|停支|停止花钱|停止支付|暂停|先停|省钱|免付|免费|零成本|零花费|禁止付费/,
  /(?:^|[^0-9])0+(?![0-9])|零/,
  /\b(?:no|not|nothing|none|zero|never|without|avoid|refuse|deny|pause|stop spending|stop paying|only|free|pending|unsure)\b|n['’]t\b/,
];
const cancel = /^(?:(?:算了|请|请帮我|直接)\s*,?\s*)?(?:取消|停止|停掉|中止|终止|放弃)(?:当前)?(?:任务|流程|执行)?(?:吧|了)?$/;
const cancelEnglish = /^(?:no, *)?(?:please )?(?:cancel|abort|stop)(?: (?:the )?(?:task|flow))?$/;
const approve = [
  /^(?:好(?:的)?|行|可以|同意|批准|确认|放行|没问题|ok(?:ay)?|yes|y)$/,
  /^(?:同意|批准|确认)?继续(?:执行|盲评|评审|审核|审查|跑)?(?:吧)?$/,
  /^(?:往下(?:走|跑|继续)|开始(?:盲评|评审|审核))$/,
  /^(?:continue|proceed|resume)(?: (?:with )?(?:the )?(?:blind )?(?:critique|review|flow|task))?$/,
  /^approve(?:d)?(?: (?:continuing|proceeding|(?:the |additional )?budget(?: and finish (?:the )?review)?))?$/,
  /^go ahead(?: and (?:continue|proceed|review|critique))?$/,
];
const revision = /^(?:改成|换成|改为|换为|改用|换用|加上|补充|增加|删除|修改|重写|重做|调整|(?:change|modify|add|remove|rewrite|redo|revise) )\s*\S/;
// Free-form revision objects can contain a second spending instruction.
// A financial qualifier needs a separate decision even without punctuation.
const spending = /\p{Sc}|元|预算|花钱|花费|开支|支出|付费|付钱|付款|费用|报价|扣费|代币|令牌|tokens?|\b(?:budget|spend(?:ing)?|pay(?:ing)?|charge|costs?|price)\b/u;
const competing = /取消|停止|停掉|中止|终止|放弃|但是|不过|除非|只要|先问|再决定|批准|同意|追加预算|\b(?:cancel|abort|stop|but|instead|however|except|approve)\b/;
const prefix = /^(?:(?:好(?:的)?|行|可以|嗯|没问题|ok(?:ay)?|yes|yeah|yep|sure|alright|got it|sounds good|fine)(?: *, *| +)|please +|请)/;
const suffix = /(?: *, *| +)(?:谢谢|感谢|thanks|thank you|please)$/;

export function classifyBudgetPauseReply(text: string): BudgetReply {
  let command = text.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ").replace(/[。!.]+$/, "").trim();
  if (!command || uncertain.some(rule => rule.test(command))) return "unclear";
  command = command.replace(suffix, "");
  // A standalone refusal of more spending may introduce a separate stop
  // command after a comma. Negation attached to the verb never matches.
  if (cancel.test(command) || cancelEnglish.test(command)) return "cancel";
  if (denial.some(rule => rule.test(command))) return "unclear";
  while (prefix.test(command)) command = command.replace(prefix, "");
  if (approve.some(rule => rule.test(command))) return "approve";
  if (spending.test(command) || competing.test(command) || /[,;。!]/.test(command)) return "unclear";
  return revision.test(command) ? "revise" : "unclear";
}

// Before schema 32 only the critique flag and these two generated checkpoint
// messages identified budget pauses. Translate at the boundary, then discard
// the legacy flag so only pendingBudgetPause participates in transitions.
export function getBudgetPause(state: FlowMachineState): BudgetPause | undefined {
  if (state.pendingBudgetPause) return state.pendingBudgetPause;
  if (state.status !== "waiting_input") return;
  const ids = (state.nodeOrder ?? []).filter(id => state.nodes[id]?.status === "waiting_input");
  const critique = ids.find(id => {
    const rt = state.nodes[id]!;
    return "pendingCritiqueBudgetPause" in rt && rt.pendingCritiqueBudgetPause === true;
  });
  if (critique) return { kind: "critique", nodeId: critique };
  const nodeId = ids.find(id => state.nodes[id]?.questionsForUser?.includes(state.reason ?? ""));
  if (state.reason?.startsWith("Flow reached wall-clock limit (")) return { kind: "flow_wall_clock", nodeId };
  if (state.reason?.startsWith("Flow reached cost budget ($")) return { kind: "flow_cost", nodeId };
}

export function migrateBudgetPause(state: FlowMachineState): void {
  const pause = getBudgetPause(state);
  if (pause) state.pendingBudgetPause = pause;
  for (const rt of Object.values(state.nodes)) {
    if ("pendingCritiqueBudgetPause" in rt) delete rt.pendingCritiqueBudgetPause;
  }
}

export function beginApprovedSegment(state: FlowMachineState, nowIso: string): void {
  delete state.pendingBudgetPause;
  state.segmentStartedAt = nowIso;
  state.budgetBaselineCostUsd = state.totalUsage?.costUsd ?? 0;
}

export function budgetDecision(state: FlowMachineState, reply?: string, targetNodeId?: string): BudgetReply | undefined {
  const pause = getBudgetPause(state);
  if (!pause) return;
  if (targetNodeId && targetNodeId !== pause.nodeId) return "unclear";
  return classifyBudgetPauseReply(reply ?? "");
}

type BudgetEvent = Extract<FlowEvent, { type: "FLOW_BUDGET_PAUSE" }>;

export function costBudgetPause(
  state: FlowMachineState,
  critique?: { stageId: string; nodeId: string; handoff: HandoffEnvelope; handoffWorkspaceFingerprint: string },
): BudgetEvent | undefined {
  const limit = state.spec.policies.maxCostUsd;
  if (!limit || limit <= 0 || state.status !== "running") return;
  let total = state.totalUsage?.costUsd ?? 0;
  const h = critique?.handoff;
  if (h && !usageKeys(h.stageId, h.id).some(key => state.countedUsageKeys?.includes(key))) {
    total += h.observedUsage?.costUsd ?? 0;
  }
  if (total - (state.budgetBaselineCostUsd ?? 0) < limit) return;
  const where = critique ? " before independent blind critique" : "";
  return {
    type: "FLOW_BUDGET_PAUSE", kind: critique ? "critique" : "flow_cost", ...critique,
    reason: `Flow reached cost budget ($${total.toFixed(4)} / segment limit $${limit.toFixed(4)})${where}. Reply to approve continuing or cancel.`,
  };
}

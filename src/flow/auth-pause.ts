import { applyAuthorizationGrants } from "../core/authority.ts";
import type { AuthorizationGrant, AuthorizationPause, FlowCommand, FlowMachineState } from "../core/graph-types.ts";
import type { RoleSpec } from "../core/types.ts";
import { getBudgetPause } from "./budget-pause.ts";
import { suspendRunningNodes } from "./machine-helpers.ts";

export type AuthorizationReply = "approve" | "decline_suggest" | "cancel" | "unclear";

export const AUTH_PAUSE_OPTIONS = ["放行本次操作", "仅给建议不执行", "取消任务"] as const;

// Authorize only unambiguous decisions. Questions, conditions, hesitations,
// or competing instructions must fail closed as "unclear".
const UNCERTAIN_RE = [
  /\?|？|等一等|等等|稍等|暂缓|暂时|先等|先别|再说|考虑|犹豫|可能|也许|如果|要是|是否|还是|或者|吗|么|能否|可否|可以不|如何|为何|为什么|再确认|再考虑|暂且|待定|先问|先看看/,
  /多少|多久|何时|哪[个里种些]|啥|尚未|再决定|再确定|要不要|需不需要|但是|不过|除非|只要/,
  /\b(?:wait|hold|later|maybe|perhaps|if|unless|whether|either|or|could|would|should|can|why|how|what|when|which|but|however|except)\b/,
];

const CANCEL_RE = [
  /^(?:(?:算了|请|请帮我|直接)\s*,?\s*)?(?:取消|停止|停掉|中止|终止|放弃)(?:当前)?(?:任务|流程|执行)?(?:吧|了)?$/,
  /^(?:no, *)?(?:please )?(?:cancel|abort|stop)(?: (?:the )?(?:task|flow))?$/,
];

const DECLINE_SUGGEST_RE = [
  /^(?:仅|只)?(?:给|提|提供|输出)?建议(?:不执行|不改|不修改|即可|就行|吧)?$/,
  /^(?:不要|别|不)(?:改|修改|写|执行|放行|提权)(?:[，, ]*(?:仅|只)?(?:给|提|输出)?建议(?:就行|即可|吧)?)?$/,
  /^(?:拒绝|不同意|不放行|不授权|不批准)(?:[，, ]*(?:仅|只)?(?:给|提|输出)?建议(?:就行|即可|吧)?)?$/,
  /^(?:decline|deny|reject|read[- ]?only|suggest(?:ions?)? only|do not (?:edit|write|modify|execute))(?:,? (?:just )?(?:give |provide )?suggest(?:ions?)?(?: only)?)?$/,
];

const DENIAL_RE = [
  /不|别|勿|无需|无须|免谈|作罢|算了|拒绝|禁止|未同意|没批准|暂停|先停/,
  /\b(?:no|not|never|refuse|deny|reject|decline|pause|stop|without|only)\b|n['’]t\b/,
];

const APPROVE_RE = [
  /^(?:好(?:的)?|行|可以|同意|批准|确认|放行|授权|允许|没问题|ok(?:ay)?|yes|y)$/,
  /^(?:同意|批准|确认|允许)?(?:放行|授权)(?:本次(?:操作|修改|写入|提权))?(?:并继续)?(?:吧)?$/,
  /^(?:放行|允许|同意)(?:修改|写入|执行|提权|继续)(?:吧)?$/,
  /^(?:approve|allow|grant|permit|proceed|continue)(?: (?:this|once|temporary|the)? ?(?:action|operation|write|edit|elevation|permission|authorization))?$/,
  /^go ahead(?: and (?:edit|write|modify|proceed|continue))?$/,
];

const PREFIX_RE = /^(?:(?:好(?:的)?|行|可以|嗯|没问题|ok(?:ay)?|yes|yeah|yep|sure|alright|got it|fine)(?: *, *| +)|please +|请)/;
const SUFFIX_RE = /(?: *, *| +)(?:谢谢|感谢|thanks|thank you|please)$/;

export function classifyAuthorizationReply(text: string): AuthorizationReply {
  let command = text.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ").replace(/[。!.]+$/, "").trim();
  if (!command || UNCERTAIN_RE.some((re) => re.test(command))) return "unclear";
  command = command.replace(SUFFIX_RE, "");
  if (CANCEL_RE.some((re) => re.test(command))) return "cancel";
  if (DECLINE_SUGGEST_RE.some((re) => re.test(command))) return "decline_suggest";
  if (DENIAL_RE.some((re) => re.test(command))) return "unclear";
  while (PREFIX_RE.test(command)) command = command.replace(PREFIX_RE, "");
  if (APPROVE_RE.some((re) => re.test(command))) return "approve";
  return "unclear";
}

export function authorizationDecision(
  state: FlowMachineState,
  reply?: string,
  targetNodeId?: string,
): AuthorizationReply | undefined {
  const pause = state.pendingAuthorization;
  if (!pause) return undefined;
  if (targetNodeId && targetNodeId !== pause.nodeId) return "unclear";
  return classifyAuthorizationReply(reply ?? "");
}

export function formatAuthorizationQuestion(req: AuthorizationPause): string {
  const targets = req.targetPaths?.length ? `（目标路径: ${req.targetPaths.join(", ")}）` : "";
  const label = req.category === "protected_path"
    ? `专员 ${req.roleId} 请求修改受保护路径${targets}`
    : req.category === "writable_scope"
      ? `专员 ${req.roleId} 请求写入当前作用域外路径${targets}`
      : `专员 ${req.roleId} 请求临时启用工具 "${req.toolName}"${targets}`;
  return `${label}，已暂停并保留现场。请回复：「放行本次操作」、「仅给建议不执行」或「取消任务」。原因：${req.reason}`;
}

export function buildGrantFromAuthorization(req: AuthorizationPause, nowIso: string): AuthorizationGrant {
  return {
    nodeId: req.nodeId,
    roleId: req.roleId,
    category: req.category,
    toolName: req.toolName,
    ...(req.targetPaths?.length ? { paths: [...req.targetPaths] } : {}),
    grantedAt: nowIso,
  };
}

export function applyAuthorizationPause(
  next: FlowMachineState,
  req: AuthorizationPause,
  commands: FlowCommand[],
  questions: readonly string[],
): void {
  const question = questions[0]?.trim() || formatAuthorizationQuestion(req);
  suspendRunningNodes(next, commands, question, req.nodeId);
  const rt = next.nodes[req.nodeId];
  if (rt) {
    rt.status = "waiting_input";
    rt.activeStageId = null;
    rt.escalationTarget = "user";
    rt.questionsForUser = questions.length > 0 ? [...questions] : [question];
  }
  next.pendingAuthorization = {
    ...req,
    ...(req.targetPaths ? { targetPaths: [...req.targetPaths] } : {}),
    options: req.options.length > 0 ? [...req.options] : [...AUTH_PAUSE_OPTIONS],
  };
  next.status = "waiting_input";
  next.reason = question;
  commands.push({
    type: "APPEND_BOARD",
    entry: { nodeId: req.nodeId, kind: "system", speaker: "flow", target: "user", text: `⏸ 需要授权: ${question}` },
  });
  commands.push({ type: "WAKE_COORDINATOR", kind: "needs_input", summary: question, nodeId: req.nodeId });
}

export function proxyHumanOnlyReason(machine: FlowMachineState | null | undefined, targetIds?: readonly string[]): string | null {
  if (!machine || machine.status !== "waiting_input") return "没有可核对的待答专员节点";
  if (getBudgetPause(machine)) return "预算暂停需用户授权";
  if (machine.pendingAuthorization) return "外部授权暂停需主会话真人拍板";
  if (machine.pendingInputHeld) return "需先处理用户已提交的待判输入";
  const waiting = machine.nodeOrder.filter((id) => machine.nodes[id]?.status === "waiting_input");
  if (machine.spec.nodes.some((n) => n.kind === "human" && waiting.includes(n.id))) return "显式人工审批或决策需用户回复";
  if (waiting.some((id) => machine.nodes[id]?.pendingConflict || machine.nodes[id]?.resolution)) return "合并冲突需用户裁定";
  const targets = targetIds ?? waiting;
  if (!targets.length || targets.some((id) => !waiting.includes(id) || machine.spec.nodes.find((n) => n.id === id)?.kind !== "role")) {
    return "只可代答正在等待的普通专员";
  }
  return targets.some((id) => (machine.nodes[id]?.proxyAnswerCount ?? 0) >= 1) ? "该专员在总控代答后再次提问，需用户回复" : null;
}

export function applyNodeTemporaryGrants(role: RoleSpec, state: FlowMachineState, nodeId: string): RoleSpec {
  const grants = state.temporaryGrants?.filter((g) => g.nodeId === nodeId && !g.consumedAt);
  return grants?.length ? applyAuthorizationGrants(role, grants) : role;
}

export function consumeTemporaryGrants(state: FlowMachineState, nowIso: string, nodeId?: string): void {
  if (!state.temporaryGrants?.length) return;
  for (const g of state.temporaryGrants) {
    if (!g.consumedAt && (nodeId === undefined || g.nodeId === nodeId)) {
      g.consumedAt = nowIso;
    }
  }
}

export function applyAuthorizationDecision(
  next: FlowMachineState,
  decision: Exclude<AuthorizationReply, "cancel" | "unclear">,
  nowIso: string,
  commands: FlowCommand[],
): string {
  const pause = next.pendingAuthorization!;
  delete next.pendingAuthorization;
  if (decision === "approve") {
    const grant = buildGrantFromAuthorization(pause, nowIso);
    next.temporaryGrants = [...(next.temporaryGrants ?? []), grant];
    const scope = grant.paths?.length ? ` on [${grant.paths.join(", ")}]` : "";
    commands.push({
      type: "APPEND_BOARD",
      entry: {
        nodeId: pause.nodeId, kind: "system", speaker: "user", target: pause.nodeId,
        text: `✓ 用户已授权临时许可 (${pause.category}: ${pause.toolName}${scope})，原地续跑。`,
      },
    });
    return `User approved temporary authorization (${pause.category}) for tool "${pause.toolName}"${scope}. Retry the approved operation now and complete your handoff.`;
  }
  commands.push({
    type: "APPEND_BOARD",
    entry: {
      nodeId: pause.nodeId, kind: "system", speaker: "user", target: pause.nodeId,
      text: `⊘ 用户拒绝提权 (${pause.category}: ${pause.toolName})，要求仅给建议不修改受限路径。`,
    },
  });
  const scope = pause.targetPaths?.length ? ` (${pause.targetPaths.join(", ")})` : "";
  return `User declined temporary authorization for "${pause.toolName}"${scope}. Do NOT attempt that restricted edit/tool again; keep workspace unchanged and submit your final suggestions via enhance_handoff.`;
}

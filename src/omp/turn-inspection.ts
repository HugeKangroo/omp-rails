import { isToolBlock, sliceMessagesAfterLastUser, visibleText } from "./turn-origin.ts";

export function turnFailedOrAborted(event: any): boolean {
  if (event?.stopReason === "error" || event?.stopReason === "aborted" || Boolean(event?.error)) return true;
  const msgs = Array.isArray(event?.messages) ? event.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m?.role === "assistant" || m?.stopReason) {
      return m.stopReason === "error" || m.stopReason === "aborted" || Boolean(m.errorMessage);
    }
  }
  return false;
}

// Advisory only. A statement of intent can keep an ambiguous request open,
// but it never grants permission or counts as an executed control action.
const englishIntent = /^(?:i|we)(?:['’]ll| will|['’]m going to| am going to| are going to)\s+(?:(?:now|first|immediately|then|go ahead and|start by)\s+)*/i;
const englishAction = /^(?:run|start|launch|dispatch|delegate|use|call|invoke|check|inspect|read|write|edit|update|fix|implement|test|verify|cancel|stop|pause|resume|apply|commit|send|execute|do)\b/i;
const chineseIntent = /^(?:我(?:们)?|接下来|马上|现在|这就|立即)(?:(?:我|会|将|要|打算|现在|马上|立刻|立即|这就|接下来|先|再|就|直接|去|来|为你|帮你)\s*)*/;
const chineseAction = new RegExp(
  "^(?:调用|使用|执行|运行|启动|派发|派单|派出|调度|安排|开始|继续|处理|落实|检查|查看|看看|读取|查|核实|核对|搜索|" +
  "修复|修改|更新|写入|提交|实现|验证|测试|跑|重试|暂停|停止|中止|恢复|取消|打开|创建|做|" +
  "把(?![^，,。！？!?]{0,12}(?:说明|解释|介绍|总结|汇总|列出|汇报|整理成说明)))",
);
const CLARIFICATION_PROMPT_RE = new RegExp(
  [
    "[?？]\\s*$",
    "请问|请确认|请选择|请告诉我|你希望|您希望|你想|您想",
    "还是.{1,16}[?？]?$",
    "选项\\s*[12A]",
    "which\\s+(?:one|option)|please\\s+(?:clarify|confirm|choose|specify)",
  ].join("|"),
  "i",
);

function asksClarificationQuestion(text: string): boolean {
  const clean = text.replace(/```[\s\S]*?```/g, "").trim();
  if (!clean) return false;
  const tail = clean.split(/\n+/).map((l) => l.trim()).filter(Boolean).slice(-4).join("\n");
  return CLARIFICATION_PROMPT_RE.test(tail);
}

function promisesAction(text: string): boolean {
  const prose = text.replace(/```[\s\S]*?```/g, "");
  return prose.split(/[。！!；;\n]|\.\s+/).some(sentence => {
    if (/[?？]$/.test(sentence.trim()) || /(?:如果|假如|等你|待你|\b(?:if|once|unless)\b)/i.test(sentence)) return false;
    return sentence.split(/[，,]/).some(part => {
      const clause = part.trim().replace(/^(?:[-*]\s+|\*\*)/, "");
      const en = englishIntent.exec(clause), zh = chineseIntent.exec(clause);
      if (en) return englishAction.test(clause.slice(en[0].length));
      if (!zh) return false;
      const action = clause.slice(zh[0].length).trim();
      return chineseAction.test(action) && !/^.{0,8}了/.test(action);
    });
  });
}

export interface ForegroundTurnInspection {
  failedOrAborted: boolean;
  emptyThinkingOnly: boolean;
  truncatedLength: boolean;
  hasVisibleText: boolean;
  hasFlowMutation: boolean;
  stoppedWithoutTools: boolean;
  asksClarification: boolean;
  unfulfilledAction: boolean;
  notice?: string;
}

export function inspectForegroundTurnEnd(event: any): ForegroundTurnInspection {
  const turnMsgs = sliceMessagesAfterLastUser(event?.messages ?? []);
  const failedOrAborted = turnFailedOrAborted({ ...event, messages: turnMsgs });
  const lastEntryMsg = turnMsgs.at(-1);
  const mutatesFlow = (name: unknown) =>
    name === "enhance_flow_control" || name === "enhance_flow_steer" || name === "enhance_flow_start" || name === "enhance_mandate";
  let hasFlowMutation = false, sawTool = false;
  const hostAutoContinuing = lastEntryMsg?.role === "developer" || event?.willContinue === true;

  let lastAsst: any = null;
  let lastSyntheticCutIdx = -1;
  let lastRealToolExecIdx = -1;
  for (let i = 0; i < turnMsgs.length; i++) {
    const m = turnMsgs[i];
    if (m.role === "toolResult" && mutatesFlow(m.toolName ?? m.name)) hasFlowMutation = true;
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const part of m.content) {
        if (!isToolBlock(part)) continue;
        sawTool = true;
        if (mutatesFlow(part.name ?? part.toolName)) hasFlowMutation = true;
      }
    }
    if (m.role === "toolResult") {
      if (m.details?.__synthetic === true || m.details?.executed === false) lastSyntheticCutIdx = i;
      else lastRealToolExecIdx = i;
    }
    if (m.role === "assistant" || m.stopReason) lastAsst = m;
  }
  const stopReason = String(lastAsst?.stopReason ?? event?.stopReason ?? "");
  const sawUnrecoveredSyntheticCut = lastSyntheticCutIdx >= 0 && lastSyntheticCutIdx > lastRealToolExecIdx;
  const truncatedLength = !hostAutoContinuing && (stopReason === "length" || event?.stopReason === "length" || sawUnrecoveredSyntheticCut);
  const lastText = visibleText(lastAsst);
  const hasVisibleText = Boolean(lastText);
  const hasToolCall = Array.isArray(lastAsst?.content) && lastAsst.content.some(isToolBlock);
  const emptyThinkingOnly = Boolean(!failedOrAborted && !truncatedLength && !hostAutoContinuing && lastAsst
    && stopReason === "stop" && !hasVisibleText && !hasToolCall);
  const stoppedWithoutTools = !failedOrAborted && !truncatedLength && !hostAutoContinuing
    && stopReason === "stop" && !sawTool && lastRealToolExecIdx < 0;
  const asksClarification = !failedOrAborted && !truncatedLength && !hostAutoContinuing
    && !hasFlowMutation && hasVisibleText && asksClarificationQuestion(lastText);
  const unfulfilledAction = stoppedWithoutTools && !asksClarification && promisesAction(lastText);
  const notice = truncatedLength
    ? "本轮输出因长度上限被截断（未执行被截断的工具调用），任务尚未推进；请直接继续发消息要求续跑或重试。"
    : emptyThinkingOnly
      ? "本轮模型未产生可见正文或有效工具调用（仅思考后结束），原任务尚未推进；请直接发消息继续推进任务。"
      : unfulfilledAction
        ? "本轮未执行工具调用。回复提到了后续操作，但没有执行记录。请发消息继续或查看 /flow。"
        : undefined;
  return {
    failedOrAborted, emptyThinkingOnly, truncatedLength, hasVisibleText, hasFlowMutation,
    stoppedWithoutTools, asksClarification, unfulfilledAction, ...(notice ? { notice } : {}),
  };
}

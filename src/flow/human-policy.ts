import type { HumanNodeConfig, HumanNodeMode, HumanOptionAction } from "../core/graph-types.ts";

export interface HumanReplyEvaluation {
  decision: "proceed" | "hold" | "cancel" | "invalid";
  mode: HumanNodeMode;
  matchedOption?: string;
  reason?: string;
}

const APPROVAL_PROMPT_RE =
  /(?:是否(?:批准|同意|确认|通过|继续|执行|放行|合并|应用|发布|部署|启动)|批准.{0,8}[？?]?$|确认是否|确定(?:清理|删除|执行|继续|发布|合并)|继续.{0,6}(?:吗|？|\?)|approve|proceed\?|confirm\s+(?:whether|if|to)\b|go\s+ahead)/i;
const INPUT_PROMPT_RE =
  /(?:指标|阈值|延迟|预算|格式|方案|偏好|参数|约束|目标|范围|metric|latency|threshold|budget|format|preference|parameter)/i;
const STATUS_QUERY_RE =
  /(?:(?:现在|目前|当前)?(?:进度|进展|状态|情况)(?:怎么样|如何|是什么|吗|呢)?[？?。!！\s]*$|做到哪|卡在哪|还要多久|做完了吗|跑完了吗|怎么样了[？?。!！\s]*$|^(?:status|progress|any\s+update|how(?:'s|\s+is)\s+it\s+going|where\s+are\s+we|what(?:'s|\s+is)\s+the\s+status)[?.\s!]*$)/i;
const QUESTION_END_RE = /(?:[?？]|(?:吗|呢|么)[？?。!！\s]*)$/;

const DEFAULT_HOLD_OPTION_RE =
  /^(?:暂缓|暂停|稍后|稍等|等等|延后|搁置|先等等|待定|hold|defer|pause|later|wait)$/i;
const DEFAULT_CANCEL_OPTION_RE =
  /^(?:否|不|不行|不要|不执行|不通过|取消|拒绝|终止|中止|停止|不同意|不批准|驳回|否决|放弃|cancel|reject|abort|deny|stop|no|false|n)$/i;
const DEFAULT_PROCEED_OPTION_RE =
  /^(?:是|好|好的|行|可以|同意|批准|通过|确认|继续|执行|放行|合并|应用|发布|部署|启动|采用|采纳|接受|yes|y|ok|okay|approve|approved|confirm|confirmed|proceed|continue|agree|accept|go|go\s+ahead|lgtm|true)$/i;
const PURE_HOLD_RE =
  /^(?:暂缓|暂停|稍等|等等|再看看|再看|还没决定|尚未决定|先等等(?:再定|再说|吧)?|先别急|等我看看|等我确认|还要看|还需确认|另等通知|hold\s*on|wait\s+a\s+moment|not\s+yet|defer|later)[。！？.!?\s]*$/i;
const PURE_CANCEL_RE = new RegExp(
  [
    "^(?:取消|算了|停止|中止|终止|不做了|放弃|不同意|不批准|拒绝|驳回|cancel|abort|stop|reject|deny)[。！？.!?\\s]*$",
    "(?:取消(?:任务|流程|执行|本次)|终止(?:任务|流程)|算了不做)",
  ].join("|"),
  "i",
);
const PURE_NEGATION_HOLD_RE =
  /^(?:否|不|不行|不要|不可以|不能|不合适|不对|no|nope|false|n)[。！？.!?\s]*$/i;
const APPROVAL_HOLD_RE =
  /(?:暂缓|暂停|稍等|等等|再看看|再看|还没|尚未|先不(?:要)?(?:批准|同意|确认|通过|放行|继续|执行)?|先别|别(?:再|继续|批准|同意|通过|放行)|等我|还要看|还需|hold\s*on|wait\b|not\s+yet|defer|later)/i;
const APPROVAL_CONDITIONAL_RE =
  /(?:但是|但|不过|除非|前提是?|条件是?|只有(?:在|当)|仅当|这周别|本周别|今天别|今日别|别(?:发|发布|合并|上线|部署|执行|动|删|跑|提交|推送)|不要(?:发|发布|合并|上线|部署|删)|下周(?:再|才)|明天(?:再|才)|改天|回头再|之后再|晚点再|晚些再|等[^。！？.!?\n]{0,14}(?:再|后|审批|批准|确认|签字|通过|review|ok)|让[^。！？.!?\n]{0,10}(?:审批|批准|确认|签字|看)|换[^。！？.!?\n]{0,8}审|\b(?:but|however|except|unless|provided\s+that|only\s+if|not\s+(?:today|now|this\s+week|yet)|next\s+week|tomorrow|hold\s+off|wait\s+for)\b)/i;
const APPROVAL_CANCEL_RE =
  /^(?:否|取消|拒绝|不同意|不批准|不通过|驳回|否决|算了|放弃|cancel|reject|deny|abort|no|n)$|(?:明确|坚决)?(?:拒绝|取消|驳回|否决)(?:本次|此|该|执行|发布|交付|合并|任务|流程)?|不(?:同意|批准|通过|确认|放行)(?:执行|发布|交付|合并)?$/i;
const APPROVAL_NEGATION_RE =
  /(?:不要(?:批准|同意|确认|通过|放行|继续|执行|合并|发布)?|不能(?:批准|同意|确认|通过|放行|继续|执行|合并|发布|启动)?|不可(?:以)?(?:批准|同意|继续|执行|合并|发布)?|不行|不批|没批|未批|不予批准|不批准|不同意|不确认|不通过|别批准|别继续|禁止|反对|cannot\s+(?:approve|proceed|run|execute|merge|deploy)|not\s+approved|don'?t\s+(?:approve|proceed|run|execute|merge|deploy)|do\s+not\s+(?:approve|proceed|run|execute|merge|deploy))/i;
const APPROVAL_TENTATIVE_RE = new RegExp(
  [
    "先(?:看看|看下|查一下|核对一下|确认一下|了解一下)",
    "(?:确认|核对|核实|查看|看)一下",
    "通过率",
    "check\\s+(?:the\\s+)?(?:impact|risk|pass\\s*rate|first)",
    "let\\s+me\\s+(?:check|review|confirm)",
  ].join("|"),
  "i",
);
const APPROVAL_PROCEED_RE = new RegExp(
  "^(?:是|好|好的|行|可以|ok|okay|yes|y|lgtm|sure|true|go|approved?|confirmed?)$"
  + "|(?:同意|批准|(?<![不未没])通过(?!率)|(?<![再待未没])确认(?!一下|下|是否|有没有|影响|风险)"
  + "|放行|准予|没问题|继续(?:执行|推进)?|可以(?:执行|继续|发布|合并|启动|推进)|执行吧|合并吧|发布吧"
  + "|\\b(?:approve|approved|proceed|go\\s+ahead|confirm|confirmed|lgtm|looks\\s+good)\\b)",
  "i",
);

function hasExplicitApprovalProceed(clean: string): boolean {
  if (APPROVAL_TENTATIVE_RE.test(clean)) return false;
  return APPROVAL_PROCEED_RE.test(clean);
}
const NUMBERED_OPTION_RE = /^(?:(?:选|选择|选项|第|option\s*|#)\s*)?(\d+)(?:\s*(?:个|项|号|[.)、]))?$/i;

function normalizeOptionToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/^[（(「【"'\s]+|[）)」】"'\s。.!！?？]+$/g, "");
}

export function matchNumberedOption(raw: string, options: readonly string[]): string | undefined {
  if (options.length === 0) return undefined;
  const norm = raw.normalize("NFKC").trim();
  const m = NUMBERED_OPTION_RE.exec(norm);
  if (!m) return undefined;
  const idx = Number(m[1]) - 1;
  return Number.isInteger(idx) && idx >= 0 && idx < options.length ? options[idx] : undefined;
}

export function inferHumanNodeMode(config: HumanNodeConfig): HumanNodeMode {
  if (config.mode === "approval" || config.mode === "input") return config.mode;
  if (APPROVAL_PROMPT_RE.test(config.prompt)) return "approval";
  if (INPUT_PROMPT_RE.test(config.prompt)) return "input";
  if (config.options && config.options.length > 0) return "approval";
  return "input";
}

export function resolveHumanOptionAction(
  config: HumanNodeConfig,
  matchedOption: string,
): HumanOptionAction | "ambiguous" {
  const actions = config.optionActions;
  if (actions) {
    if (actions[matchedOption]) return actions[matchedOption]!;
    const targetNorm = normalizeOptionToken(matchedOption);
    for (const [k, v] of Object.entries(actions)) {
      if (normalizeOptionToken(k) === targetNorm) return v;
    }
  }
  const norm = normalizeOptionToken(matchedOption);
  if (DEFAULT_HOLD_OPTION_RE.test(norm)) return "hold";
  if (DEFAULT_CANCEL_OPTION_RE.test(norm)) return "cancel";
  if (DEFAULT_PROCEED_OPTION_RE.test(norm)) return "proceed";
  return "ambiguous";
}

export function findAmbiguousApprovalOptions(config: HumanNodeConfig): string[] {
  if (inferHumanNodeMode(config) !== "approval") return [];
  const options = config.options?.map((o) => o.trim()).filter(Boolean) ?? [];
  return options.filter((opt) => resolveHumanOptionAction(config, opt) === "ambiguous");
}

export function evaluateHumanReply(config: HumanNodeConfig, rawReply: string): HumanReplyEvaluation {
  const mode = inferHumanNodeMode(config);
  const clean = rawReply.trim();
  if (!clean) {
    return { decision: "invalid", mode, reason: "User reply is empty; human gate remains paused." };
  }

  const options = config.options?.map((o) => o.trim()).filter(Boolean) ?? [];
  if (options.length > 0) {
    const cleanNorm = normalizeOptionToken(clean);
    const matched = options.find((opt) => normalizeOptionToken(opt) === cleanNorm) ?? matchNumberedOption(clean, options);
    if (matched) {
      const action = resolveHumanOptionAction(config, matched);
      if (action === "hold") {
        return { decision: "hold", mode, matchedOption: matched, reason: `User selected hold option "${matched}"; node remains waiting_input.` };
      }
      if (action === "cancel") {
        return { decision: "cancel", mode, matchedOption: matched, reason: `User selected cancel option "${matched}"; stopping downstream execution.` };
      }
      if (action === "ambiguous" && mode === "approval") {
        return {
          decision: "hold",
          mode,
          matchedOption: matched,
          reason: `Approval option "${matched}" has no explicit optionActions mapping; keeping node paused instead of proceeding automatically.`,
        };
      }
      return { decision: "proceed", mode, matchedOption: matched };
    }
    if (config.allowFreeText === false) {
      return {
        decision: "invalid",
        mode,
        reason: `Reply "${clean}" is not one of the allowed options (${options.join(" / ")}) and free text is disabled.`,
      };
    }
  }

  if (QUESTION_END_RE.test(clean) || STATUS_QUERY_RE.test(clean)) {
    return {
      decision: "invalid",
      mode,
      reason: "User message is a question or status/progress query rather than a decision or answer; human gate remains paused.",
    };
  }

  if (mode === "approval") {
    if (APPROVAL_HOLD_RE.test(clean)) {
      return { decision: "hold", mode, reason: `Approval deferred by user ("${clean}"); node remains waiting_input.` };
    }
    if (APPROVAL_CANCEL_RE.test(clean)) {
      return { decision: "cancel", mode, reason: `Approval rejected/cancelled by user ("${clean}").` };
    }
    if (APPROVAL_NEGATION_RE.test(clean)) {
      return { decision: "hold", mode, reason: `Negative or non-approving reply ("${clean}"); approval gate remains paused.` };
    }
    if (APPROVAL_CONDITIONAL_RE.test(clean)) {
      return {
        decision: "hold",
        mode,
        reason: `Conditional, deferred, or delegated approval reply ("${clean}") retained as constraint; approval gate remains paused until unconditional confirmation.`,
      };
    }
    if (!hasExplicitApprovalProceed(clean)) {
      return {
        decision: "hold",
        mode,
        reason: `Reply ("${clean}") is not an explicit approval; approval gate remains paused (reply e.g. 同意/批准 to proceed, or 暂缓/取消).`,
      };
    }
    return { decision: "proceed", mode };
  }

  // mode === "input": accept domain constraints including negations (e.g. "不要优化均值，以 P99 延迟为准").
  if (PURE_HOLD_RE.test(clean) || PURE_NEGATION_HOLD_RE.test(clean)) {
    return { decision: "hold", mode, reason: `Input deferred or declined by user ("${clean}"); node remains waiting_input.` };
  }
  if (PURE_CANCEL_RE.test(clean)) {
    return { decision: "cancel", mode, reason: `Input gate cancelled by user ("${clean}").` };
  }
  return { decision: "proceed", mode };
}

export function isStatusOrProgressQuery(text: string, config?: HumanNodeConfig): boolean {
  return evaluateHumanReply(config ?? { prompt: "是否批准继续？", mode: "approval" }, text).decision !== "proceed";
}

import type { StepState } from "./types.ts";
import { requiresExternalConfirmation } from "./receipts.ts";

export type ReconciliationDecision = "confirmed" | "failed" | "retry" | "cancel_run" | "keep_paused";

const CANCEL_COMMAND_RE = /^(?:请)?(?:停止|停下|取消|终止|stop|cancel|abort)[。.!！]?$/i;
const WHOLE_RUN_CANCEL_RE = /^(?:请|还是|那|那就|干脆)?(?:取消(?:本次|整个|全部|当前)?任务|取消整个计划|停止(?:本次|整个|当前)?任务|全部取消|cancel\s+(?:the\s+)?(?:whole\s+)?(?:run|plan|task)|abort\s+(?:run|plan|task))[。.!！]?$/i;
const ONLY_STEP_CANCEL_RE = /^(?:请)?(?:仅取消(?:此|该|本)步骤|只取消(?:这|此|该|本)一步|cancel\s+(?:this\s+)?step\s+only)[。.!！]?$/i;
const CONFIRMED_FAILED_RE = /^(?:已确认未成功|确认失败|未成功)[。.!！]?$/i;
const QUESTION_RE = /[?？]\s*$|^(?:请问|能否|能不能|可否|可以吗)[^。!！\n]*$|[吗][。.!！]?\s*$/i;
const PAUSE_RE = /^(?:请)?(?:先)?(?:暂停|保持暂停|稍后|稍等|先等|等等|等我|挂起|先不选|(?:仍然|暂时)?无法核实|(?:pause|hold|wait))[。.!！]?\s*$|(?:稍后定|（保持暂停）)[。.!！]?\s*$/i;
const EXPLICIT_CONFIRMED_RE = /^(?:已人工核实完成|已核实完成|已确认完成|确认完成|已完成|confirmed(?:\s+complete)?|verified(?:\s+complete)?)[。.!！]?$/i;
const OPT_MARKER_RE = /^(?:[（(]\s*([a-z]|\d+)\s*[）)]|([a-z]|\d+)\s*(?:[.)、:：,，\-—]|\s+))\s*/i;

const INTERROGATIVE_LEAD_RE = /^(?:请问|能否|能不能|可否|可以吗|为什么|怎么|是不是|是否)/i;
export const isConfirmedFailed = (text: string): boolean => CONFIRMED_FAILED_RE.test(text.trim());
function isCompoundOrdinaryAnswer(text: string): boolean {
  const clauses = text.split(/[,，;；。\n]+/).map((c) => c.trim()).filter(Boolean);
  if (clauses.length < 2) return false;
  const lead = clauses[0]!;
  return !PAUSE_RE.test(lead) && !QUESTION_RE.test(lead) && !INTERROGATIVE_LEAD_RE.test(lead);
}
export const isPauseOrQuestion = (text: string, allowCompound = false): boolean => {
  const s = text.trim();
  if (!s || PAUSE_RE.test(s)) return true;
  if (!QUESTION_RE.test(s)) return false;
  return !allowCompound || !isCompoundOrdinaryAnswer(s);
};
export function cancelsRun(text: string): boolean {
  return CANCEL_COMMAND_RE.test(text.trim()) || text.split(/[,，;；。\n]/).some((part) => WHOLE_RUN_CANCEL_RE.test(part.trim()));
}

function parseOption(raw: string): { full: string; marker?: string; body: string } {
  const full = raw.trim().replace(/\s+/g, " ").toLowerCase();
  const m = OPT_MARKER_RE.exec(full);
  if (!m) return { full, body: full };
  const body = full.slice(m[0].length).trim();
  return body ? { full, marker: (m[1] ?? m[2])!.toLowerCase(), body } : { full, body: full };
}

export function resolveOptionIndex(answer: string, opts?: readonly string[]): { text?: string; meaning?: string; outOfRange?: boolean } | undefined {
  if (!opts?.length) return undefined;
  const text = answer.trim();
  const rawToken = text.replace(/[。.!！]+$/, "").replace(/\s+/g, " ");
  const pref = /^(?:请|那就|我|就)?(?:选(?:择|项)?|用|走|采纳)?\s*(?:方案|选项|option|choice)?\s*([a-z]|\d+)(?:(?:\s*[:：,，.—\-]\s*|\s+)(.+))?$/i.exec(rawToken);
  const value = (pref && !pref[2] ? pref[1]! : rawToken).toLowerCase();
  const parsed = opts.map(parseOption);
  const exact = parsed.findIndex((p) => p.full === value || p.body === value || (pref?.[2] ? p.body === pref[2].trim().toLowerCase() : false));
  if (exact >= 0) return { text: opts[exact]!.trim(), meaning: opts[exact]!.trim() };
  if (/^\d+$/.test(value)) {
    const picked = opts[Number(value) - 1]?.trim();
    return picked ? { text: picked, meaning: picked } : { outOfRange: true };
  }
  if (/^[a-z]$/.test(value)) {
    const byMarker = parsed.flatMap((p, i) => (p.marker === value ? [i] : []));
    const hasLetterMarkers = parsed.some((p) => Boolean(p.marker && /^[a-z]$/.test(p.marker)));
    const idx = byMarker.length === 1 ? byMarker[0]! : (hasLetterMarkers ? -1 : value.charCodeAt(0) - 97);
    const picked = opts[idx]?.trim();
    return picked ? { text: picked, meaning: picked } : { outOfRange: true };
  }
  return undefined;
}

function interpretVerifiedReconciliation(verified: ReconciliationDecision) {
  if (verified === "keep_paused") return undefined;
  if (verified === "cancel_run") return { text: "取消本次任务", action: "cancel_run" } as const;
  if (verified === "confirmed") return { text: "已人工核实完成", action: "accept", held: true, confirmed: true, failed: false } as const;
  const text = verified === "retry" ? "已确认未成功，允许重新执行" : "已确认未成功";
  return { text, action: "accept", held: true, confirmed: false, failed: true } as const;
}

export function interpretDecision(step: StepState, answer: string, retry = false, verified?: ReconciliationDecision) {
  if (verified) return interpretVerifiedReconciliation(verified);
  const raw = answer.trim();
  const held = requiresExternalConfirmation(step);
  if (!raw || (held && isPauseOrQuestion(raw))) return undefined;
  const resolved = resolveOptionIndex(raw, step.decision?.options);
  if (resolved?.outOfRange) return undefined;
  const meaning = resolved?.meaning ?? raw;
  if (isPauseOrQuestion(meaning, !held)) return undefined;
  const failed = held && CONFIRMED_FAILED_RE.test(meaning);
  if (cancelsRun(meaning) || (failed && !retry)) return { text: meaning, action: "cancel_run" } as const;
  if (ONLY_STEP_CANCEL_RE.test(meaning)) return { text: meaning, action: "cancel_step" } as const;
  const confirmed = held && EXPLICIT_CONFIRMED_RE.test(meaning);
  if (held && !retry && !confirmed && !failed) return undefined;
  return { text: resolved?.text ?? raw, action: "accept", held, confirmed, failed } as const;
}

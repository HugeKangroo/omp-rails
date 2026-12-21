import { sanitizeReceiptText } from "../core/tool-observation.ts";
import type { AgentLaneCallbacks, AgentLaneLauncher, LaneIncomingMessage, SteerStepResult } from "../runner/step-verify.ts";

interface StartAgentCtxLike { id?: string; signal?: AbortSignal; setActivity?: (label: string) => void; append?: (msg: unknown) => void; }
const HUB_TOOL_RESULT_CAP = 12_000;

function isAppendableMessage(msg: unknown): boolean {
  if (!msg || typeof msg !== "object") return false;
  const rec = msg as { role?: unknown; content?: unknown };
  return rec.role === "assistant" ? Array.isArray(rec.content) : (rec.role === "user" || rec.role === "toolResult");
}

export function compactMessageForHub(msg: unknown): unknown {
  if (!msg || typeof msg !== "object" || (msg as { role?: unknown }).role !== "toolResult") return msg;
  const rec = msg as { content?: unknown };
  if (typeof rec.content === "string") {
    return rec.content.length > HUB_TOOL_RESULT_CAP ? { ...rec, content: sanitizeReceiptText(rec.content, HUB_TOOL_RESULT_CAP) } : msg;
  }
  if (!Array.isArray(rec.content)) return msg;
  let changed = false;
  const content = rec.content.map((p: any) => (p?.type === "text" && typeof p.text === "string" && p.text.length > HUB_TOOL_RESULT_CAP
    ? (changed = true, { ...p, text: sanitizeReceiptText(p.text, HUB_TOOL_RESULT_CAP) })
    : p));
  return changed ? { ...rec, content } : msg;
}

export function formatSteerHeading(res: SteerStepResult, deliverAs?: string): string {
  const verb = deliverAs === "followUp" ? "排队" : "实时";
  const parts: string[] = [];
  if (res.live.length) parts.push(`已${verb}投递至运行中子会话（${res.live.join(", ")}）`);
  if (res.queued.length) parts.push(`已排队至校验后消化（${res.queued.join(", ")}）`);
  return `${parts.join("；")}，并同步更新盲审口径。`;
}

export function createSubagentBridge(hostCtx: any): AgentLaneLauncher {
  return {
    async launch(opts, work) {
      if (typeof hostCtx?.startAgent === "function") {
        let startedRunFn = false, cancelledBeforeStart = false;
        const { promise: done, resolve: settleOk, reject: settleErr } = Promise.withResolvers<void>();
        done.catch(() => undefined);
        const fallbackCtrl = new AbortController();
        const onMessage = opts.onMessage
          ? (msg: LaneIncomingMessage) => opts.onMessage!({
              from: String(msg?.from ?? "user"), text: String(msg?.text ?? ""),
              ...(msg?.operator ? { operator: true } : {}), ...(msg?.broadcast ? { broadcast: true } : {}),
            })
          : undefined;
        const handle = await hostCtx.startAgent(
          { agent: opts.agent, name: opts.label, description: opts.label, task: opts.assignment, ...(onMessage ? { onMessage } : {}) },
          async (agentCtx: StartAgentCtxLike) => {
            startedRunFn = true;
            if (cancelledBeforeStart) { settleOk(); return ""; }
            const callbacks: AgentLaneCallbacks = {
              agentHubId: agentCtx?.id, signal: agentCtx?.signal ?? fallbackCtrl.signal,
              setActivity: (label) => { try { agentCtx?.setActivity?.(label); } catch (err) { void err; } },
              appendMessage: (msg) => { if (isAppendableMessage(msg)) { try { agentCtx?.append?.(compactMessageForHub(msg)); } catch (err) { void err; } } },
            };
            try { const report = await work(callbacks); settleOk(); return typeof report === "string" ? report : String(report ?? ""); }
            catch (err) { settleErr(err); throw err; }
          },
        );
        const handleDone = handle?.done ?? handle?.closed ?? handle?.wait;
        if (handleDone && typeof handleDone.then === "function") {
          Promise.resolve(handleDone).then(
            () => { if (!startedRunFn) settleOk(); },
            (err) => { if (!startedRunFn) (cancelledBeforeStart ? settleOk() : settleErr(err)); },
          );
        }
        const cancel = async () => {
          cancelledBeforeStart = !startedRunFn; fallbackCtrl.abort();
          try { await Promise.resolve(handle?.close?.()); } catch (err) { void err; }
          if (!startedRunFn) settleOk();
        };
        return { id: String(handle?.id ?? opts.label), done, cancel };
      }
      const ctrl = new AbortController();
      const callbacks: AgentLaneCallbacks = { signal: ctrl.signal, setActivity: () => undefined, appendMessage: () => undefined };
      return { id: opts.label, done: work(callbacks).then(() => undefined), cancel: () => ctrl.abort() };
    },
  };
}

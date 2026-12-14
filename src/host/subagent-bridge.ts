import type { AgentLaneCallbacks, AgentLaneLauncher } from "../runner/dag-scheduler.ts";

interface StartAgentCtxLike { id?: string; signal?: AbortSignal; setActivity?: (label: string) => void; append?: (msg: unknown) => void; }

function isAppendableMessage(msg: unknown): boolean {
  if (!msg || typeof msg !== "object") return false;
  const rec = msg as { role?: unknown; content?: unknown };
  return rec.role === "assistant" ? Array.isArray(rec.content) : (rec.role === "user" || rec.role === "toolResult");
}

export function createSubagentBridge(hostCtx: any): AgentLaneLauncher {
  return {
    async launch(opts, work) {
      if (typeof hostCtx?.startAgent === "function") {
        let settled = false, startedRunFn = false, cancelledBeforeStart = false;
        let resolveDone!: () => void, rejectDone!: (err: unknown) => void;
        const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
        done.catch(() => undefined);
        const settleOk = () => { if (!settled) { settled = true; resolveDone(); } };
        const settleErr = (err: unknown) => { if (!settled) { settled = true; rejectDone(err); } };
        const fallbackCtrl = new AbortController();
        const handle = await hostCtx.startAgent(
          { agent: opts.agent, name: opts.label, description: opts.label, task: opts.assignment },
          async (agentCtx: StartAgentCtxLike) => {
            startedRunFn = true;
            if (cancelledBeforeStart) { settleOk(); return ""; }
            const callbacks: AgentLaneCallbacks = {
              agentHubId: agentCtx?.id, signal: agentCtx?.signal ?? fallbackCtrl.signal,
              setActivity: (label) => { try { agentCtx?.setActivity?.(label); } catch (err) { void err; } },
              appendMessage: (msg) => { if (isAppendableMessage(msg)) { try { agentCtx?.append?.(msg); } catch (err) { void err; } } },
            };
            try { const report = await work(callbacks); settleOk(); return typeof report === "string" ? report : String(report ?? ""); }
            catch (err) { settleErr(err); throw err; }
          },
        );
        const handleDone = handle?.done ?? handle?.closed ?? handle?.wait;
        if (handleDone && typeof handleDone.then === "function") {
          Promise.resolve(handleDone).catch(() => undefined).finally(() => { if (!startedRunFn) settleOk(); });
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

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
        let startedRunFn = false, cancelledBeforeStart = false;
        const { promise: done, resolve: settleOk, reject: settleErr } = Promise.withResolvers<void>();
        done.catch(() => undefined);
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

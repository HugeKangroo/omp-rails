import type { AgentLaneCallbacks, AgentLaneLauncher } from "../runner/dag-scheduler.ts";

interface StartAgentCtxLike {
  id?: string;
  signal?: AbortSignal;
  setActivity?: (label: string) => void;
  append?: (msg: unknown) => void;
}

function isAppendableMessage(msg: unknown): boolean {
  if (!msg || typeof msg !== "object") return false;
  const role = (msg as { role?: unknown }).role;
  return role === "user" || role === "assistant" || role === "toolResult";
}

/**
 * Bridges DAG lanes onto OMP 19.4.9's native `ctx.startAgent(...)` so every running
 * workflow / parallel branch appears directly in Agent Hub (Alt+A), Subagent HUD,
 * and `agent://` transcripts with native cancellation support.
 */
export function createSubagentBridge(hostCtx: any): AgentLaneLauncher {
  return {
    async launch(opts, work) {
      if (typeof hostCtx?.startAgent === "function") {
        let resolveDone!: () => void;
        const done = new Promise<void>((resolve) => { resolveDone = resolve; });
        const handle = await hostCtx.startAgent(
          { agent: opts.agent, assignment: opts.assignment, label: opts.label },
          async (agentCtx: StartAgentCtxLike) => {
            const fallbackCtrl = new AbortController();
            const callbacks: AgentLaneCallbacks = {
              agentHubId: agentCtx?.id,
              signal: agentCtx?.signal ?? fallbackCtrl.signal,
              setActivity: (label) => {
                try { agentCtx?.setActivity?.(label); } catch (err) { void err; }
              },
              appendMessage: (msg) => {
                if (!isAppendableMessage(msg)) return;
                try { agentCtx?.append?.(msg); } catch (err) { void err; }
              },
            };
            try {
              const report = await work(callbacks);
              return typeof report === "string" ? report : String(report ?? "");
            } finally {
              resolveDone();
            }
          },
        );
        return { id: String(handle?.id ?? opts.label), done };
      }

      const ctrl = new AbortController();
      const callbacks: AgentLaneCallbacks = {
        signal: ctrl.signal,
        setActivity: () => undefined,
        appendMessage: () => undefined,
      };
      const done = work(callbacks).then(() => undefined);
      return { id: opts.label, done };
    },
  };
}

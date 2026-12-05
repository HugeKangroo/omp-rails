import type { BackgroundJob, ObservedToolCall } from "./types.ts";

type Observation = Pick<ObservedToolCall, "toolName" | "isBackgroundLaunch" | "executionOutcome" | "exitCode">;

// Legacy handoffs may omit outcome. Auditing a recorded execution additionally
// requires an explicit outcome, exit status and matching stage/tree identities.
export function isCommandObservation(call: Observation) {
  return (call.toolName === "bash" || call.toolName === "enhance_job") && !call.isBackgroundLaunch && call.exitCode !== null
    && (call.executionOutcome === undefined || call.executionOutcome === "ok" || call.executionOutcome === "error");
}

export function commandSucceeded(call: ObservedToolCall) {
  return isCommandObservation(call) && !call.isError && call.executionOutcome !== "error" && (call.exitCode === undefined || call.exitCode === 0);
}

export function jobTestedTree(job: Pick<BackgroundJob, "executionTreeFingerprint" | "terminalTreeFingerprint">) {
  // Older jobs can only attest the original launch tree.
  return job.executionTreeFingerprint && (job.terminalTreeFingerprint ?? job.executionTreeFingerprint);
}

// Decode before clipping tool output. Keep only the durable job identity on
// the observation so a later audit can check the actual row even for long jobs.
export function jobResult(text?: string) {
  if (!text?.trimStart().startsWith("{")) return;
  try {
    const root = JSON.parse(text);
    const job: Record<string, unknown> = root.job ?? root;
    return {
      jobId: typeof job.jobId === "string" ? job.jobId : undefined,
      testedTreeFingerprint: jobTestedTree({
        executionTreeFingerprint: typeof job.executionTreeFingerprint === "string" ? job.executionTreeFingerprint : undefined,
        terminalTreeFingerprint: typeof job.terminalTreeFingerprint === "string" ? job.terminalTreeFingerprint : undefined,
      }),
      command: typeof job.command === "string" ? job.command : undefined,
      status: typeof job.status === "string" ? job.status : undefined,
      exitCode: typeof job.exitCode === "number" ? job.exitCode : undefined,
    };
  } catch { return; }
}

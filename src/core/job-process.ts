import { readFileSync } from "node:fs";
import { computeWorkspaceFingerprint } from "./fs.ts";
import { isProcessAliveWithToken } from "./store-schema.ts";
import type { BackgroundJob } from "./types.ts";

// Jobs launch detached with the wrapper as group leader. A different live
// leader is evidence of PID reuse. An absent leader can still have children.
export function jobSignalTarget(job: BackgroundJob): number | null {
  const { pid, pgid, processStartToken } = job;
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return null;
  const alive = isProcessAliveWithToken(pid);
  if (alive && !isProcessAliveWithToken(pid, processStartToken)) return null;
  if (pgid === pid) {
    try { process.kill(-pgid, 0); return -pgid; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return -pgid;
    }
  }
  return alive ? pid : null;
}

// Written by the detached wrapper before it publishes its exit. Reconciliation may
// happen in another host much later, and must never sample the workspace then.
if (import.meta.main) {
  const [id, cwd, code] = process.argv.slice(2);
  if (!id || !cwd || code === undefined) throw new Error("Missing job exit arguments.");
  const receipt = { jobId: id, exitCode: Number(code), terminalTreeFingerprint: computeWorkspaceFingerprint(cwd), endedAt: new Date().toISOString() };
  process.stdout.write(JSON.stringify(receipt));
}

export interface JobExit { exitCode: number; terminalTreeFingerprint?: string; endedAt?: string }

export function readJobExit(job: Pick<BackgroundJob, "jobId" | "exitFilePath">): JobExit | undefined {
  try {
    const text = readFileSync(job.exitFilePath, "utf8").trim();
    if (/^-?\d+$/.test(text)) {
      const exitCode = Number(text);
      return Number.isSafeInteger(exitCode) ? { exitCode } : undefined;
    }
    const value = JSON.parse(text);
    if (value?.jobId !== job.jobId || !Number.isSafeInteger(value.exitCode)
        || typeof value.terminalTreeFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.terminalTreeFingerprint)
        || typeof value.endedAt !== "string" || !Number.isFinite(Date.parse(value.endedAt))) return;
    return { exitCode: value.exitCode, terminalTreeFingerprint: value.terminalTreeFingerprint, endedAt: value.endedAt };
  } catch { return; }
}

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

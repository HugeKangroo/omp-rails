import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import path from "node:path";
import { recordDiagnostic } from "../core/diagnostics.ts";
import { resolveGitRootSync } from "../core/git-files.ts";
import { managedCheckout, ownsGitCheckout } from "../core/git-layout.ts";
import { jobSignalTarget } from "../core/job-process.ts";
import type { EnhanceStore } from "../core/store.ts";
import type { BackgroundJob } from "../core/types.ts";

function signal(target: number, name: NodeJS.Signals) {
  try { process.kill(target, name); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") recordDiagnostic("job:signal", `Cannot send ${name} to ${target}`, { error });
  }
}

// A synchronous caller can keep its already-exited wrapper unreaped until
// the next event-loop tick. Require positive evidence that only zombies remain.
function onlyExited(target: number) {
  const ps = spawnSync("ps", ["-axo", "pid=,pgid=,stat="], { encoding: "utf8", timeout: 400 });
  if (ps.status !== 0) return false;
  const members = ps.stdout.trim().split("\n").map(row => row.trim().split(/\s+/))
    .filter(([pid, group]) => target < 0 ? Number(group) === -target : Number(pid) === target);
  return members.length > 0 && members.every(([, , status]) => status?.startsWith("Z"));
}

function confirm(store: EnhanceStore, job: BackgroundJob) {
  const result = store.transitionJobStatus(job.jobId, ["cancelling"], {
    status: "cancelled", endedAt: new Date().toISOString(),
  }) ?? job;
  if (result.status === "cancelled") pruneJobFiles(store);
  return result;
}

export function reconcileCancellation(store: EnhanceStore, job: BackgroundJob) {
  const target = jobSignalTarget(job);
  if (!target || onlyExited(target)) return confirm(store, job);
  // A restart can interrupt the original caller between TERM and escalation.
  if (Date.now() - Date.parse(job.cancelRequestedAt ?? job.startedAt) >= 300) signal(target, "SIGKILL");
  return job;
}

// Both the synchronous compatibility API and the asynchronous host drive this
// same state transition. Check identity again at escalation and before receipt.
export function* stopJob(store: EnhanceStore, current: BackgroundJob, graceMs = 200): Generator<number, BackgroundJob> {
  if (current.status !== "running" && current.status !== "cancelling") return current;
  const job = store.transitionJobStatus(current.jobId, ["running"], {
    status: "cancelling", endedAt: null, cancelRequestedAt: new Date().toISOString(),
  }) ?? current;
  if (job.status !== "cancelling") return job;
  const start = performance.now(), grace = Math.min(250, Math.max(0, graceMs));
  let sentKill = false, sentTerm = false;
  for (;;) {
    const target = jobSignalTarget(job);
    if (!target) return confirm(store, job);
    const elapsed = performance.now() - start;
    if (!sentTerm) { signal(target, "SIGTERM"); sentTerm = true; }
    else if (!sentKill && elapsed >= grace) { signal(target, "SIGKILL"); sentKill = true; }
    if (sentKill && elapsed >= grace + 10 && onlyExited(target)) return confirm(store, job);
    if (elapsed >= 300) return store.getJob(job.jobId) ?? job;
    yield 10;
  }
}

// Preserve DB history, active jobs and unrelated files. Never traverse a
// redirected jobs directory or trust a free-form log path from an old record.
export function pruneJobFiles(store: EnhanceStore, keep = 50) {
  // Resolve external aliases once per sweep. A missing checkout is normal
  // after cleanup, and cannot be used as proof of ownership.
  const roots = new Map<string, string | undefined>();
  const canonical = (dir: string) => {
    if (!roots.has(dir)) {
      try { roots.set(dir, realpathSync(dir)); }
      catch { roots.set(dir, undefined); }
    }
    return roots.get(dir);
  };
  const parent = path.dirname(path.resolve(store.dbPath));
  const workspace = canonical(path.basename(parent) === ".omp-enhance" ? path.dirname(parent) : parent);
  if (!workspace) return;
  const byRoot = new Map<string, BackgroundJob[]>();
  for (const job of store.listJobs(undefined, 0)) {
    if (!job.endedAt || !["completed", "failed", "cancelled"].includes(job.status)) continue;
    const root = canonical(job.cwd);
    if (!root) continue;
    const list = byRoot.get(root) ?? [];
    list.push(job);
    byRoot.set(root, list);
  }
  for (const [cwd, jobs] of byRoot) {
    if (jobs.length <= keep) continue;
    const base = path.join(cwd, ".omp-enhance"), dir = path.join(base, "jobs");
    try {
      const repo = cwd === workspace ? null : resolveGitRootSync(workspace);
      const root = repo ?? workspace;
      if (cwd !== workspace) {
        if (repo ? !ownsGitCheckout(repo, workspace, cwd) : !managedCheckout(root, workspace, cwd) || resolveGitRootSync(cwd)) continue;
      }
      let current = root;
      const owned = path.relative(root, dir).split(path.sep).every(segment => {
        if (!segment || segment === "..") return false;
        current = path.join(current, segment);
        return lstatSync(current, { throwIfNoEntry: false })?.isDirectory() === true;
      });
      if (!owned) continue;
      const files = new Set(readdirSync(dir));
      jobs.sort((a, b) => b.endedAt!.localeCompare(a.endedAt!));
      for (const job of jobs.slice(keep)) {
        for (const [ext, recorded] of [["log", job.logPath], ["exit", job.exitFilePath]] as const) {
          const name = `${job.jobId}.${ext}`, file = path.join(dir, name);
          if (!files.has(name) || path.basename(recorded) !== name || canonical(path.dirname(recorded)) !== dir) continue;
          if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
          try { unlinkSync(file); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") recordDiagnostic("job:gc", `Cannot prune ${name}`, { cwd, error });
          }
        }
      }
    } catch (error) { recordDiagnostic("job:gc", "Cannot inspect job files", { cwd, error }); }
  }
}

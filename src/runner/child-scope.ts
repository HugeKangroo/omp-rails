import type { CapabilityGrant, CapabilityGrantOverride, StepMode } from "../core/types.ts";
import type { ExecuteStepTurnInput, ExecuteStepTurnResult } from "./step-prompt.ts";
export interface StepSessionHandle {
  readonly readOnlyRepair: boolean; modelFallbackNote?: string;
  promptTurn: (promptText: string, hooks: ExecuteStepTurnInput) => Promise<ExecuteStepTurnResult>;
  dispose: () => Promise<void>;
}
export interface StepSessionSlot { handle?: StepSessionHandle; }
export async function disposeSessionSlot(slot?: StepSessionSlot): Promise<void> {
  const cur = slot?.handle;
  if (slot) slot.handle = undefined;
  await cur?.dispose();
}
const CHILD_REENTRY_ENV = "OMP_RAILS_V2_CHILD";
export const CHILD_JOB_REAP_MS = 1_200;
let activeChildCreates = 0, savedChildReentryEnv: string | undefined;
export function isRailsManagedChild(rawPi: any): boolean {
  if (activeChildCreates > 0 || process.env[CHILD_REENTRY_ENV] === "1") return true;
  const agentId = typeof rawPi?.agentId === "string" ? rawPi.agentId : (typeof rawPi?.pi?.agentId === "string" ? rawPi.pi.agentId : "");
  return agentId.startsWith("rails-v2-") && !agentId.includes(".");
}
export const isRecursiveExtensionReentry = (rawPi: any): boolean =>
  isRailsManagedChild(rawPi) || (typeof rawPi?.taskDepth === "number" && rawPi.taskDepth > 0);
export async function withChildReentryGuard<T>(fn: () => Promise<T>): Promise<T> {
  if (activeChildCreates === 0) savedChildReentryEnv = process.env[CHILD_REENTRY_ENV];
  activeChildCreates += 1;
  process.env[CHILD_REENTRY_ENV] = "1";
  try { return await fn(); } finally {
    if ((activeChildCreates -= 1) === 0) {
      if (savedChildReentryEnv === undefined) delete process.env[CHILD_REENTRY_ENV];
      else process.env[CHILD_REENTRY_ENV] = savedChildReentryEnv;
      savedChildReentryEnv = undefined;
    }
  }
}
export interface ActiveChildScope {
  stepMode: StepMode; workDir: string; immutablePaths?: readonly string[];
  readOnlyRepair: boolean; readOnlyAgents?: ReadonlySet<string>;
  grant?: CapabilityGrant; explicitExternalMutating?: boolean;
  agentGrants?: ReadonlyMap<string, CapabilityGrantOverride>; allowedReadRoots?: readonly string[];
}
const activeChildScopes = new Map<string, ActiveChildScope>();
let activeInnerSubagents = 0;
export const getActiveInnerSubagentCount = (): number => activeInnerSubagents;
export const registerActiveChildScope = (agentId: string, scope: ActiveChildScope): void => { activeChildScopes.set(agentId, scope); };
export const clearActiveChildScope = (agentId: string): void => { activeChildScopes.delete(agentId); };
export function lookupActiveChildScope(ctx: any): ActiveChildScope | undefined {
  for (const raw of [ctx?.agent?.parentId, ctx?.agent?.id]) {
    if (typeof raw !== "string" || !raw.startsWith("rails-v2-")) continue;
    const hit = activeChildScopes.get(raw) ?? activeChildScopes.get(raw.split(".")[0]!);
    if (hit) return hit;
  }
  return undefined;
}
export function trackInnerLease(leases: Map<string, number>, key: string, count: number): void {
  leases.set(key, count);
  activeInnerSubagents += count;
}
export function releaseInnerLease(leases: Map<string, number> | undefined, callId?: string): void {
  if (!leases?.size) return;
  const key = callId && leases.has(callId) ? callId : (!callId ? leases.keys().next().value : undefined);
  if (!key) return;
  activeInnerSubagents = Math.max(0, activeInnerSubagents - (leases.get(key) ?? 0));
  leases.delete(key);
}
export function drainInnerLeases(leases: Map<string, number>): void {
  for (const n of leases.values()) activeInnerSubagents = Math.max(0, activeInnerSubagents - n);
  leases.clear();
}
function waitWithAbort(promise: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise.then(() => undefined);
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => { signal.removeEventListener("abort", onAbort); resolve(); },
      (err) => { signal.removeEventListener("abort", onAbort); if (signal.aborted) resolve(); else reject(err); },
    );
  });
}
export async function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); timer.unref?.(); });
  try { await Promise.race([promise.then(() => undefined, () => undefined), guard]); }
  finally { clearTimeout(timer); }
}
export function isRunHoldingJob(ajm: any, job: any): boolean {
  if (!job || typeof job !== "object" || job.holdsRun === false) return false;
  if (typeof job.status === "string" && job.status !== "running") return false;
  return !(typeof job.id === "string" && ajm?.isDeliverySuppressed?.(job.id) === true);
}
function listRunHoldingJobs(ajm: any, ownerId: string): any[] {
  const raw = ajm?.getRunningJobs?.({ ownerId });
  return Array.isArray(raw) ? raw.filter((j) => isRunHoldingJob(ajm, j)) : [];
}
const jobSetKey = (jobs: readonly any[]): string => jobs.map((j) => `${String(j?.id ?? "")}:${String(j?.generation ?? "")}`).join("|");
export async function settleChildSession(childSession: any, signal?: AbortSignal, shouldStop?: () => boolean): Promise<void> {
  while (!signal?.aborted && !shouldStop?.()) {
    if (typeof childSession?.waitForIdle === "function") await waitWithAbort(Promise.resolve(childSession.waitForIdle()), signal);
    if (signal?.aborted || shouldStop?.()) break;
    const ownerId = childSession?.getAgentId?.(), ajm = childSession?.asyncJobManager;
    const holding = ownerId ? listRunHoldingJobs(ajm, ownerId) : [];
    if (holding.length > 0 && typeof ajm?.waitForOwnerJobs === "function") {
      const before = jobSetKey(holding);
      await waitWithAbort(Promise.resolve(ajm.waitForOwnerJobs(ownerId, { excludeSuppressed: true })), signal);
      if (signal?.aborted || shouldStop?.()) break;
      const after = listRunHoldingJobs(ajm, ownerId);
      if (after.length === 0 || jobSetKey(after) !== before) continue;
    }
    if (typeof childSession?.drainAsyncJobDeliveriesForAcp === "function" && await childSession.drainAsyncJobDeliveriesForAcp()) continue;
    break;
  }
}
export function collectDescendantAgentEntries(reg: any, rootOwnerId: string): any[] {
  const list: any[] = Array.isArray(reg?.list?.()) ? reg.list() : [];
  const byId = new Map(list.filter((e) => typeof e?.id === "string").map((e) => [e.id, e]));
  const prefix = `${rootOwnerId}.`;
  return list.filter((entry) => {
    const id = typeof entry?.id === "string" ? entry.id : "";
    if (!id || id === rootOwnerId) return false;
    if (id.startsWith(prefix)) return true;
    const seen = new Set<string>([id]);
    for (let cur = entry?.parentId; typeof cur === "string" && !seen.has(cur); cur = byId.get(cur)?.parentId) {
      if (cur === rootOwnerId || cur.startsWith(prefix)) return true;
      seen.add(cur);
    }
    return false;
  });
}
async function reapOwnerJobs(ajm: any, ownerId: string, deadlineAt: number): Promise<void> {
  try {
    if (typeof ajm?.cancelAndReapOwnerJobs === "function") {
      const res = await ajm.cancelAndReapOwnerJobs(ownerId, deadlineAt);
      if (res?.settled === false && res.completion) await waitWithTimeout(Promise.resolve(res.completion), Math.max(0, deadlineAt - Date.now()));
    } else if (typeof ajm?.cancel === "function" && typeof ajm?.getRunningJobs === "function") {
      for (const job of ajm.getRunningJobs({ ownerId }) ?? []) if (job?.id) ajm.cancel(job.id);
    }
  } catch (err) { void err; }
}
export async function reapChildExecutionTree(childSession: any, pi?: any, disposeDescendants = false, timeoutMs = CHILD_JOB_REAP_MS): Promise<void> {
  const ownerId = typeof childSession?.getAgentId === "function" ? childSession.getAgentId() : undefined;
  if (!ownerId) return;
  const reg = childSession?.agentRegistry ?? pi?.pi?.AgentRegistry?.global?.();
  const descendants = collectDescendantAgentEntries(reg, ownerId), ajm = childSession?.asyncJobManager, deadlineAt = Date.now() + Math.max(50, timeoutMs);
  if (ajm) await Promise.allSettled([ownerId, ...descendants.map((d) => String(d.id))].map((id) => reapOwnerJobs(ajm, id, deadlineAt)));
  if (!disposeDescendants || !descendants.length) return;
  await Promise.allSettled([...descendants].reverse().map(async (entry) => {
    try { if (entry?.session?.dispose) await waitWithTimeout(Promise.resolve(entry.session.dispose()), Math.max(50, deadlineAt - Date.now())); }
    catch (err) { void err; }
    try { reg?.unregister?.(entry.id, entry); } catch (err) { void err; }
  }));
}

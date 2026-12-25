import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os, { homedir } from "node:os";
import path from "node:path";
import { MAX_CONCURRENT_LANES, MAX_OUTER_LANES_CEILING } from "./dag-graph.ts";
import { getOmpSettings, modelIdentity } from "./settings.ts";
import type { ParallelismMode } from "./types.ts";

export type PoolSharePct = "25%" | "50%" | "75%" | "100%";
export const POOL_SHARE_OPTIONS: readonly PoolSharePct[] = ["25%", "50%", "75%", "100%"];
export const MAX_INNER_SUBAGENTS_CEILING = 12;
const MAX_POOL_CEILING = 32;
const SHARE_RATIOS: Readonly<Record<PoolSharePct, number>> = { "25%": 0.25, "50%": 0.5, "75%": 0.75, "100%": 1 };
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

export interface HardwareInput {
  cpus?: number; totalMemGb?: number; hostMaxConcurrency?: number; providerMaxConcurrency?: number; loadAvg1m?: number;
}
export interface AutoPoolBaseline {
  cpus: number; totalMemGb: number; hostCap: number; machineSig: string;
  outer100: number; pool100: number; defaultAutoShare: PoolSharePct;
}
export interface CalibrationRecord {
  machineSig: string; modelId: string; calibratedAt: number;
  localOuter100: number; apiPool100: number; recommendedShare: PoolSharePct;
  waveLatenciesMs?: Record<string, number>;
}
export interface PoolBudget {
  mode: ParallelismMode; effectiveShare: PoolSharePct; source: "auto" | "calibrated" | "override";
  outer100: number; pool100: number; maxOuterLanes: number; totalSubagentPool: number; loadThrottled: boolean;
}
export interface LaneRuntimeLike { pi?: any; settings?: { parallelism?: ParallelismMode }; hostCtx?: { model?: unknown }; }
const LOAD_CACHE_MS = 5_000, LOAD_HIGH_RATIO = 1.6, LOAD_LOW_RATIO = 1.2;
let calCache: { key: string; record: CalibrationRecord | null } | null = null;
let loadState = { throttled: false, sampledAt: 0 };
export function resetPoolLoadState(): void { loadState = { throttled: false, sampledAt: 0 }; calCache = null; }
function updateLoadHysteresis(load1m: number, cpus: number): boolean {
  if (!loadState.throttled && load1m > cpus * LOAD_HIGH_RATIO) loadState.throttled = true;
  else if (loadState.throttled && load1m < cpus * LOAD_LOW_RATIO) loadState.throttled = false;
  return loadState.throttled;
}
function checkLoadThrottled(cpus: number, input?: HardwareInput): boolean {
  if (input?.loadAvg1m !== undefined) return updateLoadHysteresis(input.loadAvg1m, cpus);
  if (input) return false;
  const now = Date.now();
  if (now - loadState.sampledAt >= LOAD_CACHE_MS) {
    loadState.sampledAt = now;
    return updateLoadHysteresis(os.loadavg()[0]!, cpus);
  }
  return loadState.throttled;
}
const calibrationPath = () => process.env.OMP_RAILS_CALIBRATION_PATH?.trim() || path.join(homedir(), ".omp", "rails-calibration.json");
export function readHostConcurrencyCaps(pi: any, modelId?: string): { hostMaxConcurrency?: number; providerMaxConcurrency?: number } {
  const global = getOmpSettings(pi)?.getGlobalSettings?.();
  if (!global || typeof global !== "object") return {};
  const taskCap = Number(global.task?.maxConcurrency);
  const provider = modelId?.includes("/") ? modelId.split("/")[0]?.trim() : "";
  const provRaw = provider ? Number(global.providers?.[provider]?.maxConcurrency) : NaN;
  return {
    hostMaxConcurrency: Number.isFinite(taskCap) && taskCap >= 1 ? Math.floor(taskCap) : undefined,
    providerMaxConcurrency: Number.isFinite(provRaw) && provRaw > 0 ? Math.floor(provRaw) : undefined,
  };
}
export function computeAutoPoolBaseline(input?: HardwareInput): AutoPoolBaseline {
  const detectedCpus = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  const cpus = Math.max(1, Math.floor(input?.cpus ?? detectedCpus));
  const totalMemGb = Math.max(1, input?.totalMemGb ?? os.totalmem() / 1024 ** 3);
  const hostRaw = input?.providerMaxConcurrency && input.providerMaxConcurrency > 0
    ? Math.min(input.hostMaxConcurrency ?? MAX_POOL_CEILING, input.providerMaxConcurrency)
    : (input?.hostMaxConcurrency ?? MAX_POOL_CEILING);
  const hostCap = clamp(Math.floor(hostRaw), 2, 64);
  const outer100 = clamp(Math.min(Math.max(2, Math.floor(cpus * 0.75)), Math.max(2, Math.floor(Math.max(1, totalMemGb - 2.5) / 2.5)), hostCap, MAX_OUTER_LANES_CEILING), 2, MAX_OUTER_LANES_CEILING);
  const pool100 = clamp(Math.min(hostCap, cpus * 2, Math.max(outer100, Math.floor(totalMemGb * 1.5))), outer100, MAX_POOL_CEILING);
  return {
    cpus, totalMemGb: Number(totalMemGb.toFixed(1)), hostCap, machineSig: `${cpus}c-${Math.round(totalMemGb)}g`,
    outer100, pool100, defaultAutoShare: cpus >= 8 && totalMemGb >= 24 ? "75%" : "50%",
  };
}
export function loadCalibrationRecord(machineSig?: string): CalibrationRecord | null {
  const file = calibrationPath();
  const st = statSync(file, { throwIfNoEntry: false });
  if (!st) { calCache = null; return null; }
  const key = `${file}:${st.mtimeMs}:${st.size}`;
  let record: CalibrationRecord | null;
  if (calCache?.key === key) record = calCache.record;
  else {
    record = null;
    try {
      const r = JSON.parse(readFileSync(file, "utf8")) as Partial<CalibrationRecord>;
      if (r && typeof r.machineSig === "string" && typeof r.localOuter100 === "number" && typeof r.apiPool100 === "number"
        && r.recommendedShare && POOL_SHARE_OPTIONS.includes(r.recommendedShare)) {
        record = {
          machineSig: r.machineSig, modelId: typeof r.modelId === "string" ? r.modelId : "",
          calibratedAt: typeof r.calibratedAt === "number" ? r.calibratedAt : 0,
          localOuter100: Math.floor(r.localOuter100), apiPool100: Math.floor(r.apiPool100), recommendedShare: r.recommendedShare,
          ...(r.waveLatenciesMs && typeof r.waveLatenciesMs === "object" ? { waveLatenciesMs: r.waveLatenciesMs } : {}),
        };
      }
    } catch (err) { void err; }
    calCache = { key, record };
  }
  return record && (!machineSig || record.machineSig === machineSig) ? record : null;
}
export function saveCalibrationRecord(record: CalibrationRecord): string {
  const file = calibrationPath(), tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(tmpFile, JSON.stringify(record, null, 2) + "\n", "utf8");
  renameSync(tmpFile, file);
  const st = statSync(file, { throwIfNoEntry: false });
  calCache = st ? { key: `${file}:${st.mtimeMs}:${st.size}`, record } : null;
  return file;
}
export const computeInnerSubagentQuota = (
  budget: Pick<PoolBudget, "totalSubagentPool">, activeOuterSteps: number, activeInnerInFlight = 0,
): number => {
  const outer = Math.max(1, Math.floor(activeOuterSteps));
  const avail = Math.max(0, budget.totalSubagentPool - outer - Math.max(0, Math.floor(activeInnerInFlight)));
  return clamp(Math.floor(avail / outer), 1, MAX_INNER_SUBAGENTS_CEILING);
};
export const buildTierPreviewTable = (outer100: number, pool100: number) =>
  POOL_SHARE_OPTIONS.map((share) => {
    const ratio = SHARE_RATIOS[share];
    const outerLanes = clamp(Math.round(outer100 * ratio), 1, outer100);
    const totalPool = clamp(Math.round(pool100 * ratio), outerLanes, pool100);
    return {
      share, outerLanes, totalPool,
      singleStepInner: computeInnerSubagentQuota({ totalSubagentPool: totalPool }, 1),
      fourStepInner: computeInnerSubagentQuota({ totalSubagentPool: totalPool }, Math.min(4, outerLanes)),
    };
  });
export function resolvePoolBudget(input: {
  parallelism?: ParallelismMode; pi?: any; modelId?: string; hardware?: HardwareInput;
  calibration?: CalibrationRecord | null; ignoreLoad?: boolean;
} = {}): PoolBudget {
  const mode: ParallelismMode = input.parallelism ?? "auto";
  const auto = computeAutoPoolBaseline({ ...(input.pi ? readHostConcurrencyCaps(input.pi, input.modelId) : {}), ...input.hardware });
  const rec = input.calibration !== undefined ? input.calibration : loadCalibrationRecord(auto.machineSig);
  const localMatch = Boolean(rec && rec.machineSig === auto.machineSig);
  const modelMatch = Boolean(localMatch && rec && (!input.modelId || !rec.modelId || rec.modelId === input.modelId));
  const outer100 = localMatch && rec ? clamp(Math.min(auto.outer100, rec.localOuter100), 2, MAX_OUTER_LANES_CEILING) : auto.outer100;
  const pool100 = modelMatch && rec ? clamp(Math.min(auto.pool100, rec.apiPool100), outer100, MAX_POOL_CEILING) : auto.pool100;
  const isOverride = mode !== "auto" && mode !== "calibrate";
  const effectiveShare: PoolSharePct = isOverride ? mode : (modelMatch && rec ? rec.recommendedShare : auto.defaultAutoShare);
  const ratio = SHARE_RATIOS[effectiveShare];
  let maxOuterLanes = clamp(Math.round(outer100 * ratio), 1, outer100);
  const totalSubagentPool = clamp(Math.round(pool100 * ratio), maxOuterLanes, pool100);
  const loadThrottled = !input.ignoreLoad && checkLoadThrottled(auto.cpus, input.hardware);
  if (loadThrottled) maxOuterLanes = Math.max(1, Math.ceil(maxOuterLanes * 0.5));
  return { mode, effectiveShare, source: isOverride ? "override" : (modelMatch ? "calibrated" : "auto"), outer100, pool100, maxOuterLanes, totalSubagentPool, loadThrottled };
}
export const resolveHostPoolBudget = (
  pi: any, parallelism: ParallelismMode | undefined, model: unknown, options?: { ignoreLoad?: boolean },
): PoolBudget => resolvePoolBudget({ parallelism, pi, modelId: modelIdentity(model), ignoreLoad: options?.ignoreLoad });
export function resolveRunLaneCap(
  runtime?: LaneRuntimeLike | null, maxConcurrency?: number, options?: { ignoreLoad?: boolean },
): number {
  const poolCap = runtime?.pi
    ? resolveHostPoolBudget(runtime.pi, runtime.settings?.parallelism, runtime.hostCtx?.model, options).maxOuterLanes
    : MAX_CONCURRENT_LANES;
  return maxConcurrency ? Math.min(poolCap, Math.max(1, maxConcurrency)) : poolCap;
}

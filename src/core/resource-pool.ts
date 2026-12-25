import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os, { homedir } from "node:os";
import path from "node:path";
import { MAX_OUTER_LANES_CEILING } from "./dag-graph.ts";
import { getOmpSettings, modelIdentity } from "./settings.ts";
import type { ParallelismMode } from "./types.ts";

export type PoolSharePct = "25%" | "50%" | "75%" | "100%";
export const POOL_SHARE_OPTIONS: readonly PoolSharePct[] = ["25%", "50%", "75%", "100%"];
export const MAX_INNER_SUBAGENTS_CEILING = 12;
const MAX_POOL_CEILING = 32;
const SHARE_RATIOS: Readonly<Record<PoolSharePct, number>> = { "25%": 0.25, "50%": 0.5, "75%": 0.75, "100%": 1 };
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

export interface HardwareInput {
  cpus?: number; totalMemGb?: number; hostMaxConcurrency?: number; providerMaxConcurrency?: number;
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
  outer100: number; pool100: number; maxOuterLanes: number; totalSubagentPool: number;
  throttleFactor: number; loadThrottled: boolean;
}
let throttleFactor = 1;
export const notePoolRateLimit = (): number => (throttleFactor = Math.max(0.25, throttleFactor * 0.5));
export const notePoolTurnSuccess = (): number => (throttleFactor = Math.min(1, throttleFactor + 0.125));
export const resetPoolBackpressure = (): void => { throttleFactor = 1; };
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
  if (!existsSync(file)) return null;
  try {
    const r = JSON.parse(readFileSync(file, "utf8")) as Partial<CalibrationRecord>;
    if (!r || typeof r.machineSig !== "string" || typeof r.localOuter100 !== "number" || typeof r.apiPool100 !== "number") return null;
    if (!r.recommendedShare || !POOL_SHARE_OPTIONS.includes(r.recommendedShare) || (machineSig && r.machineSig !== machineSig)) return null;
    return {
      machineSig: r.machineSig, modelId: typeof r.modelId === "string" ? r.modelId : "",
      calibratedAt: typeof r.calibratedAt === "number" ? r.calibratedAt : 0,
      localOuter100: Math.floor(r.localOuter100), apiPool100: Math.floor(r.apiPool100), recommendedShare: r.recommendedShare,
      ...(r.waveLatenciesMs && typeof r.waveLatenciesMs === "object" ? { waveLatenciesMs: r.waveLatenciesMs } : {}),
    };
  } catch { return null; }
}
export function saveCalibrationRecord(record: CalibrationRecord): string {
  const file = calibrationPath(), tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(tmpFile, JSON.stringify(record, null, 2) + "\n", "utf8");
  renameSync(tmpFile, file);
  return file;
}
export const computeInnerSubagentQuota = (budget: Pick<PoolBudget, "totalSubagentPool">, activeOuterSteps: number): number =>
  clamp(Math.floor((budget.totalSubagentPool - Math.max(1, Math.floor(activeOuterSteps))) / Math.max(1, Math.floor(activeOuterSteps))), 1, MAX_INNER_SUBAGENTS_CEILING);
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
  calibration?: CalibrationRecord | null; ignoreThrottle?: boolean;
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
  const ratio = SHARE_RATIOS[effectiveShare], throttle = input.ignoreThrottle ? 1 : throttleFactor;
  let maxOuterLanes = clamp(Math.round(outer100 * ratio * throttle), 1, outer100);
  const totalSubagentPool = clamp(Math.round(pool100 * ratio * throttle), maxOuterLanes, pool100);
  const loadThrottled = !input.hardware && !input.ignoreThrottle && os.loadavg()[0]! > auto.cpus * 1.6;
  if (loadThrottled) maxOuterLanes = Math.max(1, Math.ceil(maxOuterLanes * 0.5));
  return { mode, effectiveShare, source: isOverride ? "override" : (modelMatch ? "calibrated" : "auto"), outer100, pool100, maxOuterLanes, totalSubagentPool, throttleFactor: throttle, loadThrottled };
}
export const resolveHostPoolBudget = (pi: any, parallelism: ParallelismMode | undefined, model: unknown): PoolBudget =>
  resolvePoolBudget({ parallelism, pi, modelId: modelIdentity(model) });

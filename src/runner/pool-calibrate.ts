import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildTierPreviewTable, computeAutoPoolBaseline, readHostConcurrencyCaps,
  saveCalibrationRecord, type CalibrationRecord, type PoolSharePct,
} from "../core/resource-pool.ts";
import { loadRailsSettings, modelIdentity, persistParallelismSetting } from "../core/settings.ts";
import { inspectOvnfsReadiness } from "./ovnfs-iso.ts";
import { withChildReentryGuard } from "./step-executor.ts";

interface WaveStats { wave: number; p90Ms: number; medMs: number; errors: number; rateLimited: boolean; }
interface ProbeItem { ok: boolean; ms: number; rateLimited?: boolean; }
export interface CalibrationOutcome { record: CalibrationRecord; localWaves: WaveStats[]; apiWaves: WaveStats[]; usedOvnfs: boolean; }
const WAVE_TIMEOUT_MS = 8_000, LOCAL_TIMEOUT_MS = 5_000;
const RATE_LIMIT_RE = /429|rate[_\s-]limit|too many requests|overloaded/i;
const CALIBRATION_SYSTEM_PROMPT = "You are an isolated engineering worker calibrating concurrent token throughput.\n"
  + Array.from({ length: 96 }, (_, i) => `Module-${i + 1}: verify interface contracts, error boundaries, and deterministic outputs before returning.`).join("\n")
  + "\nReply with exactly: OK";

const pctile = (vals: readonly number[], p: number): number => {
  if (!vals.length) return 0;
  const s = [...vals].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)]!;
};
const toWaveStats = (wave: number, items: readonly ProbeItem[]): WaveStats => {
  const okMs = items.filter((x) => x.ok).map((x) => x.ms);
  return { wave, medMs: pctile(okMs, 0.5), p90Ms: pctile(okMs, 0.9), errors: items.filter((x) => !x.ok).length, rateLimited: items.some((x) => x.rateLimited) };
};
const uniqueWaves = (cap: number, targets: readonly number[]): number[] =>
  [...new Set(targets.map((n) => Math.max(1, Math.min(cap, n))))].sort((a, b) => a - b);
function runProcAsync(bin: string, args: readonly string[], cwd?: string, timeoutMs = LOCAL_TIMEOUT_MS) {
  const t0 = performance.now();
  return new Promise<{ ok: boolean; stdout: string; ms: number }>((resolve) => {
    const child = spawn(bin, [...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", done = false;
    const finish = (ok: boolean) => { if (!done) { done = true; clearTimeout(timer); resolve({ ok, stdout, ms: Math.round(performance.now() - t0) }); } };
    const timer = setTimeout(() => { try { child.kill("SIGTERM"); } catch (err) { void err; } finish(false); }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));
  });
}
async function ovnfsJson(bin: string, args: readonly string[]) {
  const res = await runProcAsync(bin, ["--color", "never", "--json", ...args]);
  if (!res.ok) return null;
  try { return JSON.parse(res.stdout); } catch { return null; }
}
async function runOvnfsLocalProbe(bin: string, waves: readonly number[]): Promise<WaveStats[]> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omp-rails-cal-")));
  const baseName = `rails-cal-base-${process.pid}-${Date.now()}`;
  let baseSnapId = "";
  try {
    writeFileSync(path.join(dir, "sample.txt"), "calibrate\n", "utf8");
    if (!await ovnfsJson(bin, ["new", dir, "--name", baseName])) return [];
    baseSnapId = String((await ovnfsJson(bin, ["snap", baseName, "-m", "base"]))?.snapshot?.id ?? "");
    if (!baseSnapId) return [];
    const stats: WaveStats[] = [];
    for (const wave of waves) {
      const items = await Promise.all(Array.from({ length: wave }, async (_, i): Promise<ProbeItem> => {
        const co = `rails-cal-w${wave}-${i}-${process.pid}-${Date.now()}`, t0 = performance.now();
        let snapId = "";
        try {
          const nw = await ovnfsJson(bin, ["new", "--from", baseSnapId, "--name", co]);
          if (!nw?.checkout?.path) return { ok: false, ms: Math.round(performance.now() - t0) };
          writeFileSync(path.join(String(nw.checkout.path), `p-${i}.txt`), `w=${wave}\n`, "utf8");
          snapId = String((await ovnfsJson(bin, ["snap", co, "-m", "p"]))?.snapshot?.id ?? "");
          const df = snapId ? await ovnfsJson(bin, ["diff", co, baseSnapId]) : null;
          return { ok: Boolean(df), ms: Math.round(performance.now() - t0) };
        } finally {
          await runProcAsync(bin, ["--color", "never", "rm", "--force", co]);
          if (snapId) await runProcAsync(bin, ["--color", "never", "drop", "--if-unused", snapId]);
        }
      }));
      stats.push(toWaveStats(wave, items));
    }
    return stats;
  } finally {
    await runProcAsync(bin, ["--color", "never", "rm", "--force", baseName]);
    if (baseSnapId) await runProcAsync(bin, ["--color", "never", "drop", "--if-unused", baseSnapId]);
    await runProcAsync(bin, ["--color", "never", "prune", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
}
async function runApiProbe(pi: any, hostCtx: any, cwd: string, waves: readonly number[]): Promise<WaveStats[]> {
  if (typeof pi?.pi?.createAgentSession !== "function" || !hostCtx?.model) return [];
  const stats: WaveStats[] = [];
  for (const wave of waves) {
    const items = await withChildReentryGuard(() => Promise.all(Array.from({ length: wave }, async (): Promise<ProbeItem> => {
      const t0 = performance.now();
      let sess: any, timer: ReturnType<typeof setTimeout> | undefined;
      try {
        sess = (await pi.pi.createAgentSession({
          cwd, model: hostCtx.model, modelRegistry: hostCtx.modelRegistry,
          hasUI: false, autoApprove: true, memoryEnabled: false, noContextFiles: true,
          disableExtensionDiscovery: true, enableMCP: false, enableLsp: false,
          skills: [], promptTemplates: [], slashCommands: [], tools: [], systemPrompt: CALIBRATION_SYSTEM_PROMPT,
        }))?.session;
        if (typeof sess?.setActiveToolsByName === "function") await sess.setActiveToolsByName([]);
        await Promise.race([
          (async () => { await sess.prompt("Reply with exactly: OK"); await sess.waitForIdle?.(); })(),
          new Promise<never>((_, rej) => {
            timer = setTimeout(() => { try { sess?.abort?.(); } catch (err) { void err; } rej(new Error("timeout")); }, WAVE_TIMEOUT_MS);
          }),
        ]);
        const last = [...(sess?.messages ?? [])].reverse().find((m: any) => m?.role === "assistant");
        const err = last?.stopReason === "error" ? String(last?.errorMessage ?? "error") : "";
        return { ok: !err, rateLimited: RATE_LIMIT_RE.test(err), ms: Math.round(performance.now() - t0) };
      } catch (err) {
        return { ok: false, rateLimited: RATE_LIMIT_RE.test(err instanceof Error ? err.message : String(err)), ms: Math.round(performance.now() - t0) };
      } finally {
        if (timer) clearTimeout(timer);
        try { await sess?.dispose?.(); } catch (err) { void err; }
      }
    })));
    const row = toWaveStats(wave, items);
    stats.push(row);
    if (row.rateLimited || row.errors > 0) break;
  }
  return stats;
}
function selectCalibratedCaps(localWaves: readonly WaveStats[], apiWaves: readonly WaveStats[], auto: ReturnType<typeof computeAutoPoolBaseline>) {
  const locBase = localWaves[0]?.medMs || 50;
  let localOuter100 = localWaves.length ? 2 : auto.outer100;
  for (const s of localWaves) if (s.errors === 0 && s.p90Ms <= Math.max(locBase * 2.8, locBase + 900)) localOuter100 = Math.max(localOuter100, s.wave);
  localOuter100 = Math.max(2, Math.min(auto.outer100, localOuter100));
  if (!apiWaves.length) return { localOuter100, apiPool100: auto.pool100, recommendedShare: auto.defaultAutoShare };
  const apiBase = apiWaves[0]!.medMs || 600, top = apiWaves.at(-1)!;
  let best = 0;
  for (const s of apiWaves) if (s.errors === 0 && !s.rateLimited && s.p90Ms <= apiBase * 2.5) best = s.wave;
  const flatTop = top.errors === 0 && !top.rateLimited && top.p90Ms <= apiBase * 1.8;
  const apiPool100 = Math.min(auto.pool100, best === top.wave && flatTop ? auto.pool100 : Math.max(localOuter100, best || localOuter100));
  const kneeRatio = apiPool100 / Math.max(1, auto.pool100);
  const recommendedShare: PoolSharePct = apiWaves.some((w) => w.wave <= 2 && (w.rateLimited || w.errors > 0)) ? "25%"
    : (apiWaves.some((w) => w.rateLimited) || kneeRatio <= 0.5 || auto.totalMemGb < 12 ? "50%"
      : (auto.cpus >= 12 && auto.totalMemGb >= 32 ? "75%" : "50%"));
  return { localOuter100, apiPool100, recommendedShare };
}
export async function runPoolCalibration(input: { pi: any; hostCtx: any; cwd: string }): Promise<CalibrationOutcome> {
  const modelId = modelIdentity(input.hostCtx?.model);
  const auto = computeAutoPoolBaseline(readHostConcurrencyCaps(input.pi, modelId));
  const ovnfsBin = inspectOvnfsReadiness(input.pi?.pi?.settings).resolvedBin;
  const locTargets = uniqueWaves(auto.outer100, [2, 6, auto.outer100]);
  const apiTargets = uniqueWaves(auto.pool100, [2, 8, Math.min(12, auto.pool100)]);
  const localWaves = ovnfsBin
    ? await runOvnfsLocalProbe(ovnfsBin, locTargets)
    : await Promise.all(locTargets.map(async (w) => toWaveStats(w, await Promise.all(Array.from({ length: w }, () => runProcAsync("git", ["--version"], undefined, 3_000))))));
  const apiWaves = await runApiProbe(input.pi, input.hostCtx, input.cwd, apiTargets);
  const { localOuter100, apiPool100, recommendedShare } = selectCalibratedCaps(localWaves, apiWaves, auto);
  const waveLatenciesMs = Object.fromEntries([...localWaves.map((w) => [`local:${w.wave}`, w.p90Ms]), ...apiWaves.map((w) => [`api:${w.wave}`, w.p90Ms])]);
  const record: CalibrationRecord = { machineSig: auto.machineSig, modelId, calibratedAt: Date.now(), localOuter100, apiPool100, recommendedShare, waveLatenciesMs };
  saveCalibrationRecord(record);
  return { record, localWaves, apiWaves, usedOvnfs: Boolean(ovnfsBin) };
}
const fmtWaves = (ws: readonly WaveStats[]) => ws.map((w) => `${w.wave}路:${w.p90Ms}ms${w.rateLimited ? "(429)" : w.errors ? `(${w.errors}错)` : ""}`).join(" / ") || "跳过";
export async function promptAndApplyCalibrationUi(input: {
  pi: any; hostCtx: any; cwd: string; pluginLockPath?: string;
}): Promise<{ chosen: "auto" | PoolSharePct; summary: string }> {
  const ui = input.hostCtx?.ui;
  try { ui?.setStatus?.("omp-rails", "正在测速本机隔离与模型并发拐点..."); } catch (err) { void err; }
  const { record, localWaves, apiWaves, usedOvnfs } = await runPoolCalibration(input);
  const tiers = buildTierPreviewTable(record.localOuter100, record.apiPool100);
  const recTier = tiers.find((t) => t.share === record.recommendedShare) ?? tiers[1]!;
  const ordered = [recTier, ...tiers.filter((t) => t.share !== recTier.share).reverse()];
  const options = [
    ...ordered.map((t) => `${t.share === record.recommendedShare ? "(推荐) " : ""}${t.share} — 外层 N=${t.outerLanes} · 总池 B=${t.totalPool}（单步内层 M=${t.singleStepInner}）`),
    `auto — 自动跟随测速推荐（当前 ${record.recommendedShare}）并按系统负载自适应`,
  ];
  let chosen: "auto" | PoolSharePct = record.recommendedShare;
  if (input.hostCtx?.hasUI === true && typeof ui?.select === "function") {
    try {
      const text = String((await ui.select(`并发资源池校准完成（满载 N=${record.localOuter100} / B=${record.apiPool100}），请选择档位：`, options)) ?? "").trim();
      const match = /(?:^|[^\d])(25%|50%|75%|100%)(?=$|[^\d%])/.exec(text)?.[1] as PoolSharePct | undefined;
      chosen = text.startsWith("auto") ? "auto" : (match ?? record.recommendedShare);
    } catch (err) { void err; }
  }
  const savedLock = persistParallelismSetting(chosen, { pluginLockPath: input.pluginLockPath });
  let verified = loadRailsSettings({ cwd: input.cwd, pluginLockPath: savedLock, isProjectTrusted: false }).parallelism;
  if (verified === "calibrate") {
    persistParallelismSetting(chosen, { pluginLockPath: savedLock });
    verified = loadRailsSettings({ cwd: input.cwd, pluginLockPath: savedLock, isProjectTrusted: false }).parallelism;
  }
  const warnNote = verified === "calibrate" ? "（警告：回读仍为 calibrate，请检查全局或项目覆盖配置）" : "";
  const summary = `并发测速完成 [${record.machineSig}${record.modelId ? ` · ${record.modelId}` : ""}]：`
    + `${usedOvnfs ? "ovnfs" : "本机"} [${fmtWaves(localWaves)}] · API [${fmtWaves(apiWaves)}] `
    + `→ 满载基线 N=${record.localOuter100} / B=${record.apiPool100}，推荐 ${record.recommendedShare} · 已保存 parallelism="${chosen}"${warnNote}`;
  try { ui?.notify?.(summary, "info"); } catch (err) { void err; }
  return { chosen, summary };
}

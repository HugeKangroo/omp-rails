import { appendFileSync, lstatSync, realpathSync, renameSync } from "node:fs";
import path from "node:path";

export interface DiagnosticEntry {
  timestamp: string;
  scope: string;
  message: string;
  error?: string;
  cwd?: string;
}

const MAX_BUFFER_ENTRIES = 200;
const MAX_LOG_FILE_BYTES = 512 * 1024;
const recentDiagnostics: DiagnosticEntry[] = [];

function formatErrorText(err: unknown): string | undefined {
  if (err === undefined || err === null) return undefined;
  if (err instanceof Error) return err.stack || err.message;
  return String(err);
}

/**
 * Records non-fatal internal warnings/errors in an in-memory ring buffer and,
 * if `<cwd>/.omp-enhance` already exists, appends to `diagnostics.log` with rotation.
 * Never creates `.omp-enhance` on an untouched read-only directory.
 */
export function recordDiagnostic(
  scope: string,
  message: string,
  opts?: { cwd?: string; error?: unknown; persist?: boolean },
): DiagnosticEntry {
  const errText = formatErrorText(opts?.error);
  const entry: DiagnosticEntry = {
    timestamp: new Date().toISOString(),
    scope,
    message,
    ...(errText ? { error: errText } : {}),
    ...(opts?.cwd ? { cwd: opts.cwd } : {}),
  };
  recentDiagnostics.push(entry);
  if (recentDiagnostics.length > MAX_BUFFER_ENTRIES) {
    recentDiagnostics.splice(0, recentDiagnostics.length - MAX_BUFFER_ENTRIES);
  }
  if (opts?.cwd && opts.persist !== false) {
    try {
      const realCwd = realpathSync(opts.cwd);
      const enhanceDir = path.join(realCwd, ".omp-enhance");
      const dirStat = lstatSync(enhanceDir, { throwIfNoEntry: false });
      if (dirStat?.isDirectory() && realpathSync(enhanceDir) === enhanceDir) {
        const logPath = path.join(enhanceDir, "diagnostics.log");
        const logStat = lstatSync(logPath, { throwIfNoEntry: false });
        if (!logStat || logStat.isFile()) {
          if (logStat && logStat.size >= MAX_LOG_FILE_BYTES) {
            renameSync(logPath, `${logPath}.1`);
          }
          appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf8");
        }
      }
    } catch {
      // Last-resort logger must never throw into host hooks.
    }
  }
  return entry;
}

export function getRecentDiagnostics(opts?: { cwd?: string; limit?: number }): DiagnosticEntry[] {
  const filtered = opts?.cwd
    ? recentDiagnostics.filter((e) => !e.cwd || e.cwd === opts.cwd)
    : recentDiagnostics;
  const limit = opts?.limit ?? 50;
  return filtered.slice(-limit);
}

export interface DiagnosticSummary {
  count: number;
  recent: Array<{ scope: string; message: string; timestamp: string }>;
}

export function summarizeRecentDiagnostics(opts?: { cwd?: string; limit?: number }): DiagnosticSummary | undefined {
  const all = opts?.cwd
    ? recentDiagnostics.filter((e) => e.cwd === opts.cwd)
    : recentDiagnostics;
  if (all.length === 0) return undefined;
  const limit = Math.max(1, opts?.limit ?? 5);
  return {
    count: all.length,
    recent: all.slice(-limit).map((e) => ({
      scope: e.scope,
      message: e.message.length > 240 ? `${e.message.slice(0, 239)}…` : e.message,
      timestamp: e.timestamp,
    })),
  };
}

export function runWithDiagnostic<T>(scope: string, message: string, fn: () => T, cwd?: string): T | undefined {
  try { return fn(); }
  catch (error) { recordDiagnostic(scope, message, { ...(cwd ? { cwd } : {}), error }); return undefined; }
}

export async function runAsyncWithDiagnostic<T>(scope: string, message: string, fn: () => Promise<T>, cwd?: string): Promise<T | undefined> {
  try { return await fn(); }
  catch (error) { recordDiagnostic(scope, message, { ...(cwd ? { cwd } : {}), error }); return undefined; }
}

export function clearDiagnosticsForTest(): void {
  recentDiagnostics.length = 0;
}

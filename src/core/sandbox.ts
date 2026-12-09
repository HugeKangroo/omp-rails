import { spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { runWithDiagnostic } from "./diagnostics.ts";

const SANDBOX_EXEC_BIN = "/usr/bin/sandbox-exec";
let cachedSandboxExecAvailable: boolean | null = null;

function escapeSbplString(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Probes once per process whether macOS `/usr/bin/sandbox-exec` is available
 * and permitted in the current execution environment (handles nested sandboxes cleanly).
 */
export function isMacOsSandboxExecAvailable(): boolean {
  if (cachedSandboxExecAvailable !== null) return cachedSandboxExecAvailable;
  if (process.platform !== "darwin" || !existsSync(SANDBOX_EXEC_BIN)) {
    cachedSandboxExecAvailable = false;
    return false;
  }
  try {
    const res = spawnSync(SANDBOX_EXEC_BIN, ["-p", "(version 1)(allow default)", "/usr/bin/true"], {
      stdio: "ignore",
      timeout: 2_000,
    });
    cachedSandboxExecAvailable = res.status === 0;
  } catch {
    cachedSandboxExecAvailable = false;
  }
  return cachedSandboxExecAvailable;
}

export type ReadOnlyIsolationMode = "kernel_sandbox_exec" | "post_turn_snapshot";

export function getReadOnlyIsolationMode(): ReadOnlyIsolationMode {
  return isMacOsSandboxExecAvailable() ? "kernel_sandbox_exec" : "post_turn_snapshot";
}

export function buildReadOnlySandboxProfile(writableTempDirs: readonly string[]): string {
  const allowedSubpaths = new Set<string>();
  for (const raw of writableTempDirs) {
    if (!raw?.trim()) continue;
    const resolved = path.resolve(raw);
    allowedSubpaths.add(resolved);
    runWithDiagnostic("sandbox:realpath", `Failed resolving realpath for ${resolved}`, () => allowedSubpaths.add(realpathSync(resolved)));
  }
  const subpathClauses = [...allowedSubpaths]
    .map((p) => `(subpath "${escapeSbplString(p)}")`)
    .join(" ");
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper")${subpathClauses ? ` ${subpathClauses}` : ""})`,
  ].join("\n");
}

export interface ReadOnlyBashExecInput {
  command: string;
  cwd: string;
  stageTempDir: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ReadOnlyBashExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  output: string;
  sandboxed: boolean;
  timedOut?: boolean;
}

const MAX_OUTPUT_BYTES = 128 * 1024;

export function execReadOnlySandboxedBash(input: ReadOnlyBashExecInput): Promise<ReadOnlyBashExecResult> {
  const useSandbox = isMacOsSandboxExecAvailable();
  const bin = useSandbox ? SANDBOX_EXEC_BIN : "/bin/bash";
  const args = useSandbox
    ? ["-p", buildReadOnlySandboxProfile([input.stageTempDir]), "/bin/bash", "-lc", input.command]
    : ["-lc", input.command];
  const timeoutMs = Math.max(1_000, input.timeoutMs ?? 120_000);

  return new Promise<ReadOnlyBashExecResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const child = spawn(bin, args, {
      cwd: input.cwd,
      env: {
        ...process.env,
        TMPDIR: input.stageTempDir,
      },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const killGroup = (): void => {
      if (child.pid && child.pid > 0) {
        runWithDiagnostic("sandbox:kill", "SIGTERM process group failed", () => process.kill(-child.pid!, "SIGTERM"));
        runWithDiagnostic("sandbox:kill", "SIGTERM child failed", () => child.kill("SIGTERM"));
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = (): void => { killGroup(); };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    });

    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      const outTrim = stdout.slice(0, MAX_OUTPUT_BYTES);
      const errTrim = stderr.slice(0, MAX_OUTPUT_BYTES);
      const combined = [outTrim, errTrim].filter(Boolean).join(outTrim && errTrim && !outTrim.endsWith("\n") ? "\n" : "");
      resolve({
        exitCode: timedOut ? 124 : exitCode,
        stdout: outTrim,
        stderr: errTrim,
        output: timedOut ? `${combined}\n[Command timed out after ${Math.round(timeoutMs / 1000)}s]`.trim() : combined,
        sandboxed: useSandbox,
        ...(timedOut ? { timedOut: true } : {}),
      });
    };

    child.on("error", (err) => {
      stderr += `\n${err.message}`;
      finish(1);
    });
    child.on("close", (code) => {
      finish(typeof code === "number" ? code : 1);
    });
  });
}

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

async function run(cwd: string, mode: string, code: number) {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "phase74-settlement-process.ts"), cwd, mode], {
    env: { ...process.env, HOME: cwd, OMP_ENHANCE_HOME: path.join(cwd, ".plugin-home") }, stdout: "pipe", stderr: "pipe",
  });
  const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(exit, err).toBe(code);
  return out.trim() ? JSON.parse(out) : null;
}

for (const [mode, code, results] of [["before-reserve", 72, 0], ["before-return", 73, 0],
  ["before-confirm", 74, 1], ["after-confirm", 75, 1]] as const) {
  test("reopen reconciles a synchronous result after process exit " + mode, async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "sync-settlement-"));
    try {
      await run(cwd, mode, code);
      expect(await run(cwd, "reopen", 0)).toEqual({ results, notifications: 1 - results, replayed: 1 - results, repeated: 0, pending: 0 });
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
}

test("ephemeral host observation suppresses a repeat in memory and retains recovery across process exit", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "ephemeral-settlement-"));
  try {
    expect(await run(cwd, "ephemeral", 76)).toEqual({ replayed: 0, notifications: 0, pending: 1 });
    expect(await run(cwd, "reopen", 0)).toEqual({ results: 0, notifications: 1, replayed: 1, repeated: 0, pending: 0 });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

for (const mode of ["queued-crash", "registered-crash"] as const) {
  test("an asynchronous report recovered on a sibling branch after SIGKILL " + mode, async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "async-settlement-"));
    try {
      await run(cwd, "before-reserve", 72);
      await run(cwd, mode, 137);
      const reopened = await run(cwd, "sibling", 0);
      expect(reopened).toEqual({ results: 0, notifications: Number(mode === "queued-crash"), replayed: 1, repeated: 0, pending: 0 });
      expect(await run(cwd, "reopen", 0)).toEqual({ results: 0, notifications: 0, replayed: 0, repeated: 0, pending: 0 });
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
}

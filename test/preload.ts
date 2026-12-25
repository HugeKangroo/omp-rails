import { afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

if (!process.env.OMP_RAILS_SKIP_MODEL_TAG_SYNC) {
  process.env.OMP_RAILS_SKIP_MODEL_TAG_SYNC = "1";
}
function findOvnfsBin(): string | undefined {
  const onPath = Bun.which("ovnfs");
  if (onPath) return onPath;
  const fallback = path.join(homedir(), ".local", "bin", "ovnfs");
  return existsSync(fallback) ? fallback : undefined;
}
const realTmp = realpathSync(tmpdir());
const initialCheckouts = new Set<string>();
try {
  const bin = findOvnfsBin();
  if (bin) {
    const listed = spawnSync(bin, ["--color", "never", "--json", "ls"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (listed.status === 0 && listed.stdout) {
      for (const item of JSON.parse(listed.stdout)?.checkouts ?? []) {
        if (typeof item?.name === "string" && item.name.startsWith("rails-")) initialCheckouts.add(item.name);
      }
    }
  }
} catch { /* ignore */ }
async function runBatched(bin: string, cmds: string[][], concurrency = 16): Promise<void> {
  for (let i = 0; i < cmds.length; i += concurrency) {
    await Promise.all(cmds.slice(i, i + concurrency).map(async (args) => {
      try {
        const proc = Bun.spawn([bin, "--color", "never", ...args], { stdout: "ignore", stderr: "ignore" });
        await proc.exited;
      } catch { /* ignore */ }
    }));
  }
}
async function cleanupTempOvnfs(): Promise<void> {
  try {
    const bin = findOvnfsBin();
    if (!bin) return;
    const listed = spawnSync(bin, ["--color", "never", "--json", "ls"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (listed.status !== 0 || !listed.stdout) return;
    const parsed = JSON.parse(listed.stdout);
    const removedCos = new Set<string>();
    const rmCmds: string[][] = [];
    for (const item of parsed?.checkouts ?? []) {
      if (typeof item?.name === "string" && item.name.startsWith("rails-") && !initialCheckouts.has(item.name) && typeof item?.source === "string" && (item.source.startsWith(realTmp) || item.source.startsWith(tmpdir()))) {
        rmCmds.push(["rm", "--force", item.name]);
        removedCos.add(item.name);
      }
    }
    await runBatched(bin, rmCmds);
    const dropCmds: string[][] = [];
    for (const snap of parsed?.snapshots ?? []) {
      if (typeof snap?.id === "string" && typeof snap?.checkout === "string" && !initialCheckouts.has(snap.checkout) && (removedCos.has(snap.checkout) || (snap.orphan && snap.checkout.startsWith("rails-")))) {
        dropCmds.push(["drop", "--if-unused", snap.id]);
      }
    }
    await runBatched(bin, dropCmds);
  } catch { /* ignore */ }
}
afterAll(async () => { await cleanupTempOvnfs(); });
if (!process.env.OMP_RAILS_WORKSPACE_CACHE_DIR) {
  const dir = mkdtempSync(path.join(tmpdir(), "omp-rails-test-cache-"));
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = dir;
  if (!process.env.OMP_RAILS_FALLBACK_LOG_PATH) {
    process.env.OMP_RAILS_FALLBACK_LOG_PATH = path.join(dir, "rails-fallback.jsonl");
  }
  process.on("exit", () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
}

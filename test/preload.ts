import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

if (!process.env.OMP_RAILS_WORKSPACE_CACHE_DIR) {
  const dir = mkdtempSync(path.join(tmpdir(), "omp-rails-test-cache-"));
  process.env.OMP_RAILS_WORKSPACE_CACHE_DIR = dir;
  process.on("exit", () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
}

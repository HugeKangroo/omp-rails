import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { probeWorkspace } from "../../src/runner/workspace-driver.ts";
import { DagScheduler } from "../../src/runner/dag-scheduler.ts";
import { DEFAULT_SETTINGS } from "../../src/core/settings.ts";

for (const git of [false, true]) {
  test("explicit current directory preserves scope, git=" + git, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "rails-scope-"));
    try {
      for (const sub of ["child", ".omp", ".omp-rails"]) mkdirSync(join(cwd, sub));
      symlinkSync(cwd, join(cwd, "loop"));
      if (git) {
        execFileSync("git", ["init", "-q"], { cwd });
        execFileSync("git", ["-c", "user.email=t@example.org", "-c", "user.name=test", "commit", "--allow-empty", "-qm", "test"], { cwd });
      }
      for (const alias of [".", "./", "", cwd, realpathSync(cwd)]) {
        expect(probeWorkspace(cwd, alias)).toEqual(probeWorkspace(cwd));
      }
      for (const invalid of ["..", "missing", ".git", ".omp", ".omp-rails", "loop"]) {
        expect(probeWorkspace(cwd, invalid).canWrite).toBe(false);
      }
      expect(probeWorkspace(cwd, "child").scopeRel).toBe("child");
      if (git) expect(probeWorkspace(join(cwd, "child"), ".").scopeRel).toBe("child");

      const scheduler = new DagScheduler();
      scheduler.startRun({
        cwd, scopeDir: ".", goal: "check",
        steps: [{ id: "r", title: "inspect", mode: "read", goal: "read" }],
        runtime: {
          settings: DEFAULT_SETTINGS, isProjectTrusted: true,
          async executeTurn() {
            return { outcome: "done", assistantText: "done", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
          },
        },
      });
      await scheduler.waitForIdle();
      expect(scheduler.getRun()?.status).toBe("completed");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

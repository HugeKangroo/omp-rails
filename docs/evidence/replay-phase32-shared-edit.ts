// bun docs/evidence/replay-phase32-shared-edit.ts
// A second writer edits two disposable project files while the QA role is active.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TurnTracker } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { createAndVerifyHandoff } from "../../src/flow/handoff.ts";
import { executeRoleStep } from "../../src/flow/orchestrator.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

async function compare(qaAction: "read" | "test") {
  const cwd = mkdtempSync(path.join(tmpdir(), "enhance-qa-shared-edit-"));
  const store = new EnhanceStore(path.join(cwd, ".omp-enhance/state.sqlite"));
  try {
    mkdirSync(path.join(cwd, "src"));
    const original = path.join(cwd, "src/asset.txt");
    const addition = path.join(cwd, "src/new-asset.txt");
    writeFileSync(original, "before");
    writeFileSync(path.join(cwd, "README.md"), "info");
    writeFileSync(path.join(cwd, "fixture.test.ts"),
      "import { expect, test } from 'bun:test'; test('arithmetic', () => expect(2 + 2).toBe(4));\n");
    const role = discoverRoles({ cwd, globalRolesDir: path.join(cwd, "no-roles") }).get("qa")!;
    const turnStarted = Promise.withResolvers<void>();
    const userFinished = Promise.withResolvers<void>();
    const resultPromise = executeRoleStep({
      cwd, store, role, mandate: store.upsertMandate({ goal: "Inspect the fixture." }),
      toTarget: "user", upstreamHandoff: null,
      runner: { async runRoleTurn(ctx) {
        const tracker = new TurnTracker();
        tracker.beginTurn(cwd, false);
        if (qaAction === "test") {
          const run = Bun.spawnSync(["bun", "test", "fixture.test.ts"], { cwd });
          assert.equal(run.exitCode, 0);
          tracker.recordToolExecutionEnd(cwd, { toolName: "bash", toolCallId: "qa-test",
            args: { command: "bun test fixture.test.ts" }, output: run.stderr.toString(), exitCode: run.exitCode });
        } else {
          tracker.recordToolExecutionEnd(cwd, { toolName: "read", toolCallId: "qa-read",
            args: { path: "README.md" }, output: readFileSync(path.join(cwd, "README.md"), "utf8") });
        }
        const observedCalls = tracker.getObservedCalls();
        const envelope = qaAction === "test" ? createAndVerifyHandoff({
          store, cwd, role, mandate: ctx.mandate, toTarget: "user",
          verdict: "ready", summary: "The arithmetic fixture passed.", observedCalls,
          baselineSnapshot: ctx.beforeSnapshot, baselineConfigSnapshot: ctx.beforeConfigSnapshot,
        }) : null;
        turnStarted.resolve();
        await userFinished.promise;
        return { assistantText: "", envelope, usage: null, observedCalls };
      } },
    });
    await Promise.race([turnStarted.promise, resultPromise.then(() => { throw new Error("QA exited before the concurrent edit"); })]);
    writeFileSync(original, "human-edited");
    writeFileSync(addition, "human-added");
    userFinished.resolve();
    const result = await resultPromise;
    return {
      qaAction, stage: result.ok ? "ok" : result.status, reason: result.ok ? null : result.reason,
      modified: readFileSync(original, "utf8"), added: existsSync(addition) ? readFileSync(addition, "utf8") : null,
    };
  } finally {
    store.close();
    rmSync(cwd, { force: true, recursive: true });
  }
}

const observations = [await compare("read"), await compare("test")];
console.log(JSON.stringify(observations, null, 2));
for (const observation of observations) {
  assert.equal(observation.modified, "human-edited", "Preserve the other writer's edit");
  assert.equal(observation.added, "human-added", "Preserve the other writer's new file");
}

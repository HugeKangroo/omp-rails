import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { redactTruncatedTail } from "../../src/core/log-redaction.ts";
import { persistStageTranscript } from "../../src/core/transcript.ts";
import { planFlowChanges } from "../../src/flow/flow-changes.ts";
import { snapshotFromCheckpoint } from "../../src/flow/state.ts";
import { cancelJobAsync, startBackgroundJob } from "../../src/jobs/runner.ts";
import { logActions } from "../../src/omp/flow-log-tail.ts";
import { createWorkspaceHub } from "../../src/omp/hub.ts";
import { clearDeliveryFixtures, fixture, git } from "./delivery-graph-fixture.ts";

afterEach(clearDeliveryFixtures);

async function paused() {
  const { cwd, store, flowId, manager } = fixture(() => []);
  const { sandboxCwd: dir } = await manager.prepareFlowSandbox!({ cwd, flowId });
  const cp = {
    ...store.getFlowCheckpoint(flowId)!, status: "blocked" as const,
    machineStateJson: JSON.stringify({ cwd, flowId, status: "blocked", nodes: { writer: { worktreePath: dir } } }),
  };
  return { dir, file: path.join(dir, "old.txt"), diff: planFlowChanges(cwd, flowId, cp).diff };
}

test("R10 paused diff distinguishes staged changes from their reversal on disk, and preserves index and disk", async () => {
  const { dir, file, diff } = await paused();
  const original = readFileSync(file, "utf8");
  expect(diff()).toContain("无已跟踪差异");
  writeFileSync(file, "index version\n");
  git(dir, "add", "old.txt");
  writeFileSync(file, original);
  const index = git(dir, "rev-parse", "--git-path", "index");
  const before = readFileSync(index);
  const text = diff();
  expect(text).toContain("基线 → 索引");
  expect(text).toContain("-original\n+index version");
  expect(text).toContain("索引 → 工作文件");
  expect(text).toContain("-index version\n+original");
  expect(text).not.toContain("无已跟踪差异");
  expect(readFileSync(index)).toEqual(before);
  expect(readFileSync(file, "utf8")).toBe(original);
  git(dir, "rm", "--cached", "-f", "old.txt");
  expect(diff()).toContain("已从索引移除");
  expect(diff()).toContain("未跟踪文件");
});

test("R10 paused merge preview preserves and displays separate Git conflict stages even with base bytes on disk", async () => {
  const { dir, file, diff } = await paused();
  const base = git(dir, "rev-parse", "HEAD");
  writeFileSync(file, "one\n");
  git(dir, "commit", "-qam", "one");
  const one = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "--detach", base);
  writeFileSync(file, "two\n");
  git(dir, "commit", "-qam", "two");
  expect(() => git(dir, "merge", "--no-commit", one)).toThrow();
  writeFileSync(file, "original\n");
  const conflicted = git(dir, "ls-files", "--unmerged", "--", "old.txt");
  const text = diff();
  expect(text).toContain("未合并");
  for (const line of conflicted.split("\n")) {
    const [mode, oid, stage] = line.split(/\s+/);
    expect(text).toContain("stage " + stage + " " + mode + " " + oid);
  }
  expect(conflicted.split("\n")).toHaveLength(3);
  expect(text).toContain("与基线一致");
  expect(git(dir, "ls-files", "--unmerged", "--", "old.txt")).toBe(conflicted);
  expect(readFileSync(file, "utf8")).toBe("original\n");
});

const payload = {
  argv: ["runner", "--api-token", "sample-argv", "--mode", "read-only", "--password=sample-inline"],
  headers: [["Authorization", "sample-header"], ["X-Trace-Id", "trace-42"]],
  env: [{ name: "API_TOKEN", value: "sample-env" }, { name: "COLOR", value: "green" }],
  nested: { token: "sample-field" },
};
function checkLog(output: string) {
  for (const secret of ["sample-argv", "sample-inline", "sample-header", "sample-env", "sample-field"]) expect(output).not.toContain(secret);
  for (const retained of ["read-only", "trace-42", "green", "[REDACTED]"]) expect(output).toContain(retained);
}

test("a truncated tail preserves the assertion and its locally opened diff", () => {
  for (const diff of ["  {\n    ok: true\n  }", "  [\n    expected value\n  ]"]) {
    const diagnostic = "AssertionError: expected:\n" + diff + "\nend";
    const log = Buffer.from("x".repeat(16 * 1024) + "\n" + diagnostic);
    const tail = log.subarray(-16 * 1024).toString();
    expect(redactTruncatedTail(tail)).toBe("…首段已截断并隐藏\n" + diagnostic);
  }
  for (const orphan of ['th",\n"sample-inherited-value"\n]', 'partial\n[phase]\nsample-inherited-value"]']) {
    expect(redactTruncatedTail(orphan + "\nend")).toBe("…首段已截断并隐藏\nend");
  }
});

test("a 16 KiB cut inside Authorization hides every leading folded value", () => {
  const nextRecord = "test failed\n  at suite.ts:10";
  const folded = "\n sample-first-fold\n\tsample-second-fold\n" + nextRecord;
  const fragment = "orization: ".padEnd(16 * 1024 - Buffer.byteLength(folded), "x") + folded;
  const tail = Buffer.from("Auth" + fragment).subarray(-16 * 1024).toString();
  expect(tail.startsWith("orization:")).toBe(true);
  expect(redactTruncatedTail(tail)).toBe("…首段已截断并隐藏\n" + nextRecord);
});

test.each([
  ['"token": "secret1",\n"unkeyed-secret-2"\n}', "AFTER"],
  ['"secret_key=abc",\n"second-secret-no-key",\n"third-secret-no-key"\n]', "AFTER"],
  ['  "token": "abc"\n}', "AFTER_OBJ"],
])("a redacted field leaves no inherited values or bare closer in the tail %#", (fragment, next) => {
  expect(redactTruncatedTail(fragment + "\n" + next)).toBe("…首段已截断并隐藏\n" + next);
});

test.each([
  '[phase] SECRET_TAIL"}',
  'still-secret-with-\\"escaped\\"-quote"}',
  '[phase \\"quoted\\"] SECRET_TAIL"}',
])("a clipped string can contain tags or escaped quotes before its closing quote %#", ending => {
  expect(redactTruncatedTail("cut-line0\n" + ending + "\nAFTER")).toBe("…首段已截断并隐藏\nAFTER");
});

test("a truncated tail preserves complete diagnostics and masks their sensitive fields", () => {
  const diff = 'AssertionError: expected\n  {\n    token: "sk-1234567890abcdef"\n  }\nto equal {}';
  const diagnostic = 'AssertionError: received { actual: "[phase]", expected: "ready" }';
  const quoted = 'stderr: expected "}"';
  const record = '[trace] {"message":"[phase] done","token":"abc"}';
  for (const [line, expected] of [
    [diff, 'AssertionError: expected\n  {\n    token: "[REDACTED]"\n  }\nto equal {}'],
    [diagnostic, diagnostic],
    [quoted, quoted],
    [record, '[trace] {"message":"[phase] done","token":"[REDACTED]"}'],
  ]) {
    expect(redactTruncatedTail("cut-line0\n" + line + "\nAFTER")).toBe("…首段已截断并隐藏\n" + expected + "\nAFTER");
  }
});

test("R11 stage transcript redacts structured argument values, header tuples and named environment entries", () => {
  const { cwd, flowId } = fixture(() => []);
  const now = new Date().toISOString();
  const file = persistStageTranscript({
    projectCwd: cwd, flowId, stageId: "records", roleId: "writer", modelLabel: "fixture", execCwd: cwd,
    startedAt: now, endedAt: now, verdict: "ready", usage: null, assistantText: "", observedCalls: [],
    messages: [{ role: "assistant", content: [{ type: "toolCall", arguments: payload }] }],
  });
  const rows = readFileSync(path.join(cwd, file!), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const args = rows.find(row => row.kind === "message").parts[0].args;
  checkLog(JSON.stringify(args));
  expect(args.headers[1]).toEqual(payload.headers[1]);
  expect(args.env[1]).toEqual(payload.env[1]);
});

test("R11 active job log tail sanitizes structured records and keeps their diagnostic neighbours", async () => {
  const { cwd, flowId, input } = fixture(() => []);
  const text = JSON.stringify(payload);
  const uri = ["postgres", "redis", "mysql", "mongodb+srv", "amqp"].map(scheme => scheme + "://user:uri-value@host/db");
  const diagnostic = 'AssertionError: expected "a" to equal "b"';
  writeFileSync(path.join(cwd, "messages"), [
    "plain progress ".repeat(2400), "start", "[100%] done", diagnostic, ...uri,
    "[worker's run] {unfinished " + text, "[trace] " + JSON.stringify(payload, null, 2), "end", "",
  ].join("\n"));
  const hub = createWorkspaceHub({ cwd, sendMessage() {} }, {
    pluginLockPath: path.join(cwd, ".omp-enhance", "plugins.json"), globalRolesDir: path.join(cwd, "roles"),
    builtinRolesDir: path.resolve(import.meta.dir, "../../roles"),
  });
  try {
    const ws = hub.getWorkspace({ cwd, hasUI: false });
    const job = startBackgroundJob({ store: ws.store, cwd, mandateId: input.mandate.id, command: "cat messages && sleep 30" });
    try {
      const snap = snapshotFromCheckpoint(ws.store.getFlowCheckpoint(flowId)!, cwd);
      const action = logActions(ws, () => snap).find(a => a.id === "job:" + job.jobId)!;
      let output = "";
      for (let i = 0; i < 100 && !output.includes("end"); i++) {
        await Bun.sleep(20);
        output = await action.run();
      }
      expect(output).toContain("end");
      expect(output).toContain(diagnostic);
      expect(output).toContain("[100%] done");
      expect(output).toContain("[worker's run]");
      expect(output).not.toContain("uri-value");
      for (const address of uri) expect(output).toContain(address.replace("user:uri-value", "[REDACTED]"));
      expect(output).toContain("[trace]");
      checkLog(output);
    } finally { await cancelJobAsync(ws.store, job.jobId); }
  } finally { await hub.disposeAll(); }
}, 10_000);

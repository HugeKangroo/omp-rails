// Run with bun docs/evidence/phase37/acceptance-and-packs.probe.ts (requires python3).
// Exit 0 means data collection succeeded. Compare observations with the review criteria.
// No model, live OMP session, external service, or user project is involved.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { computeSnapshotFingerprint, snapshotWorkspace } from "../../../src/core/fs.ts";
import { EnhanceStore } from "../../../src/core/store.ts";
import { executeFlowGraph } from "../../../src/flow/executor.ts";
import { compileLinearChain, validateFlowGraph } from "../../../src/flow/graph.ts";
import { createAndVerifyHandoff } from "../../../src/flow/handoff.ts";
import { renderConditioningBlock } from "../../../src/roles/conditioning.ts";
import { discoverRolesWithDiagnostics, listDefaultActiveRoles } from "../../../src/roles/loader.ts";

const root = mkdtempSync(join(tmpdir(), "omp-phase37-"));
const load = (cwd: string) => discoverRolesWithDiagnostics({
  cwd, isProjectTrusted: true, globalRolesDir: join(root, "empty-global"),
  builtinRolesDir: resolve(import.meta.dir, "../../../roles"),
});
const acceptance = "运行 python3 verify_stock.py 返回 0 且 total=100";

// Use real Python output, a synthesized tool record, and an intentionally unconditional
// ready request. Exercise the actual handoff gate, graph executor and SQLite store.
async function inventory(id: string, qty: number, assertTotal: boolean) {
  const cwd = join(root, id);
  mkdirSync(cwd);
  writeFileSync(join(cwd, "stock.csv"), `sku,qty\nA1,40\nB2,${qty}\n`);
  writeFileSync(join(cwd, "verify_stock.py"), [
    "import csv", "with open('stock.csv') as f:",
    "    total=sum(int(row['qty']) for row in csv.DictReader(f))",
    "print(f'total={total}')", assertTotal ? "assert total == 100" : "", "",
  ].join("\n"));
  const { roles } = load(cwd);
  const store = new EnhanceStore(join(cwd, ".omp-enhance/state.sqlite"));
  try {
    const mandate = store.upsertMandate({
      goal: "核对仓库 stock.csv 总库存是否严格等于 100", constraints: ["只读核验"], acceptance: [acceptance],
    });
    const spec = compileLinearChain([roles.get("verifier")!], mandate.goal, { maxRepairRounds: 0 });
    const validation = validateFlowGraph({ spec, roles, isGitRepo: false });
    const observations: { stdout: string; exit: number; predicateSatisfied: boolean }[] = [];
    const flow = await executeFlowGraph({
      flowId: id, cwd, store, roles, mandate, spec, validation,
      runner: {
        async runRoleTurn(ctx) {
          const p = spawnSync("python3", ["verify_stock.py"], {
            cwd, encoding: "utf8", env: { ...process.env, PYTHONOPTIMIZE: "0" },
          });
          if (p.error || p.status === null || !/^total=\d+$/.test(p.stdout.trim())) {
            throw p.error ?? new Error(`Unexpected fixture execution: ${p.stderr}`);
          }
          const stdout = p.stdout.trim();
          observations.push({ stdout, exit: p.status, predicateSatisfied: p.status === 0 && stdout === "total=100" });
          const observedCalls = [{
            toolCallId: "c-check", toolName: "bash", command: "python3 verify_stock.py",
            summary: "bash python3 verify_stock.py", exitCode: p.status, outputSnippet: p.stdout + p.stderr,
            isError: p.status !== 0, touchedPaths: [], stageId: ctx.stageId, timestamp: new Date().toISOString(),
            testedTreeFingerprint: computeSnapshotFingerprint(snapshotWorkspace(cwd)),
          }];
          const envelope = createAndVerifyHandoff({
            store, cwd, mandate, role: ctx.role, stageId: ctx.stageId, observedCalls,
            baselineSnapshot: ctx.beforeSnapshot, isFinalContractStage: ctx.isFinalContractStage,
            verdict: "ready", summary: "Checked inventory total",
          });
          return { envelope, observedCalls, assistantText: "done", usage: null };
        },
      },
    });
    if (!observations.length) throw new Error(`No inventory observation for ${id}: ${flow.reason}`);
    return { id, assertTotal, observations, flowStatus: flow.status, reason: flow.reason ?? null };
  } finally {
    store.close();
  }
}

// Count rendered role rows, not casual references or optional pack summaries.
// These observations describe catalog visibility, not runtime authorization or model choices.
function catalog(topLevel: number) {
  const cwd = join(root, `catalog-${topLevel}`);
  const dir = join(cwd, ".omp", "roles");
  const nested = join(dir, "packs", "education");
  mkdirSync(nested, { recursive: true });
  const add = (folder: string, id: string) => writeFileSync(join(folder, id + ".yaml"),
    `id: ${id}\npack: education\nname: 数学诊断\ndescription: 查找某一种数学错因\nstance: 核实独立解答\nmethod: [先问学生]\n`);
  add(nested, "nested-tutor");
  for (let i = 0; i < topLevel; i++) add(dir, `tutor${i}`);
  const { roles, diagnostics } = load(cwd);
  const availableRoles = [...roles.values()];
  const prompt = (id: string) => renderConditioningBlock({ role: roles.get(id)!, availableRoles, enabledPacks: [] });
  const coordinator = prompt("coordinator");
  const worker = prompt("worker");
  const rows = (text: string) => new Set([...text.matchAll(/^- ([\w-]+)(?: \[pack:[^\]]+\])? \(/gm)].map(m => m[1]!));
  const workerRows = rows(worker);
  return {
    topLevel, nestedDiscovered: roles.has("nested-tutor"), diagnosticCount: diagnostics.length,
    activeProjectRoles: listDefaultActiveRoles(roles, []).filter(r => r.source === "project").length,
    coordinatorUtf16Units: coordinator.length,
    coordinatorTopLevelRows: [...rows(coordinator)].filter(id => /^tutor\d+$/.test(id)).length,
    workerTopLevelRows: [...workerRows].filter(id => /^tutor\d+$/.test(id)).length,
    workerBuiltinPackRows: availableRoles.filter(r => r.source === "builtin" && r.pack && workerRows.has(r.id))
      .map(r => r.id).sort(),
  };
}

try {
  console.log(JSON.stringify({
    acceptance, scriptedVerdict: "ready",
    inventory: [
      await inventory("exact", 60, false), await inventory("short", 55, false),
      await inventory("short-with-assert", 55, true),
    ],
    enabledPacks: [], trustedProject: [catalog(0), catalog(24)],
  }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}

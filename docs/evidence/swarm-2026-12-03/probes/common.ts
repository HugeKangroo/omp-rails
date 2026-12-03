// All fixtures use temporary projects and real SQLite. Only the role turns are scripted.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnhanceStore } from "../../../../src/core/store.ts";
import type { FlowMachineState } from "../../../../src/core/graph-types.ts";

export function states(state?: FlowMachineState) {
  return Object.fromEntries(Object.entries(state?.nodes ?? {}).map(([id, n]) =>
    [id, n.status + (n.parkedForWorkPackage ? " (parked)" : "")]));
}

export interface Fixture {
  cwd: string;
  store: EnhanceStore;
  signal: AbortSignal;
  onStateChange: (s: FlowMachineState) => void;
  check: (ok: unknown, expectation: string) => void;
}
export type Probe = (fixture: Fixture) => Promise<unknown>;

const counts = { passed: 0, failed: 0, errors: 0 };
export async function run(name: string, probe: Probe) {
  const cwd = mkdtempSync(join(tmpdir(), "swarm-"));
  const failures: string[] = [];
  let store: EnhanceStore | undefined;
  let last: FlowMachineState | undefined;
  const ac = new AbortController();
  const timeout = setTimeout(() => {
    failures.push("No settlement within 2500 ms. Probe abort requested. " + JSON.stringify(states(last)));
    ac.abort();
  }, 2500);
  try {
    store = new EnhanceStore(join(cwd, ".omp-enhance", "state.sqlite"));
    const observed = await probe({ cwd, store, signal: ac.signal,
      onStateChange: s => { last = s; },
      check: (ok, expectation) => { if (!ok) failures.push(expectation); },
    });
    const result = failures.length ? "failed" : "passed";
    counts[result]++;
    console.log(JSON.stringify({ name, result, failures, observed }));
  } catch (error) {
    counts.errors++;
    console.log(JSON.stringify({ name, result: "error", failures, error: String(error) }));
  } finally {
    clearTimeout(timeout);
    store?.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}

export function finish() {
  console.log(JSON.stringify({ summary: counts }));
  process.exitCode = counts.errors ? 2 : counts.failed ? 1 : 0;
}

---
name: benchmark-check
description: Vet performance numbers, latency/throughput claims, or algorithm/data metric improvements with a 7-point check and frozen-harness hillclimb discipline before reporting or adopting results.
---

# Benchmark Check & Metric Hillclimb

Use whenever measuring or reporting a speedup, regression, throughput/latency delta, or algorithm/data metric gain. Answer from real runs, never code intuition. For a quick ballpark the user asked for, run at least checks **#4** and **#7** and label it a single-run ballpark; option comparisons are never ballparks.

## 1. Before Running
- Write down the exact claim to test (e.g., *"export p50 drops 30% on 60k rows with identical output"*).
- Inspect the benchmark/eval script: note what it times, counts, warms up, and ignores; freeze the harness before tuning so metrics cannot drift.

## 2. Seven-Point Verification
1. **Why not double? (Limiter)**: Identify the actual bottleneck via profiling/timing (CPU, I/O, lock, GC, or the load generator itself). If a change didn't move the needle, the limiter explains why.
2. **Was every side tuned?**: Run production-equivalent builds, flags, batching, indices, and realistic cold/warm cache states on identical data and versions — don't compare an untuned default against a tuned candidate.
3. **Did it break physical/Amdahl limits?**: Sanity-check against bandwidth, cores, and the fraction of runtime actually touched (removing a 10% stage yields at most ~11% total speedup). Numbers past limits mean you measured a cache hit, no-op, or bug.
4. **Did it error or alter output?**: Count failures/timeouts and assert exact output/metric correctness — fast errors look like speedups.
5. **Does it reproduce?**: Scale trial counts to runtime: run at least **5 alternating trials** (`A, B, A, B, ...`) for fast (`< 5s`) checks, or **2–3 alternating runs** plus per-stage timing breakdown for multi-minute pipelines; report **median + min–max range**. A gap inside run-to-run variance is `no measurable difference`.
6. **Does it matter end-to-end?**: Pair any micro-benchmark with end-to-end impact at realistic data size and concurrency.
7. **Did the work actually happen?**: Confirm results were materialized, consumed, written, or served inside the timed window (beware lazy iterators, unawaited promises, dead-code elimination, or cached hits).

## 3. Hillclimb Loop Discipline (Iterative Optimization)
Measurement and vetting (Sections 1–2) stay read-only. When optimizing a metric over multiple rounds: freeze the evaluation script + baseline first; execute code iterations inside an isolated `dag_run` worktree (or get explicit user confirmation before editing/reverting workspace files); test **one hypothesis per iteration**; keep only changes that beat baseline cleanly across repeat runs with zero correctness regressions; discard or revert everything else cleanly.

## 4. Verdict Format
Lead with one explicit verdict: **`FASTER / BETTER`**, **`SLOWER / WORSE`**, **`NO MEASURABLE DIFFERENCE`**, or **`INCONCLUSIVE`** (mandatory whenever #4/#7 were unchecked, a side was untuned, or the limiter is unknown). Report unit, trial count, median + range, limiter, and any gap.

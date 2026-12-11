---
name: interrogate
description: Run empirical adversarial review via omp-rails dag_run — blind parallel read-only reviewers plus an independent verifier reporting only command-proven findings.
disable-model-invocation: true
---

# Interrogate (Empirical Adversarial Review)

Explicit opt-in adversarial audit. **Zero code edits** — prove defects empirically or drop them.

## Protocol

1. **Lock Stated Intent & Scope**: Identify the target diff, module, or workflow and its intended contract.
2. **Dispatch Adversarial DAG**: Invoke `dag_run` with 2–3 parallel read-only reviewer steps (`mode="read"`, distinct adversarial `instructions`) feeding a final synthesis step (`dependsOn: [...]`, `mode="read"`).
   - Each parallel reviewer works in a fresh, isolated read-only context (static inspection tools only, no `bash` execution) and surfaces concrete `file:line` findings.
   - For performance or metric claims, audit whether before/after conditions match (same scope, data, config, cold vs warm cache, repeat variance) and whether output correctness still holds; for retry, timeout, or concurrent flows, explicitly search for state-transition counterexamples.
   - The downstream synthesis step deduplicates shared root causes and drops any speculative claim not directly backed by source code or user-run verification commands.
   - If a finding requires running a reproduction command, execute the read-only verification command in the main session (or ask the user to run it) before reporting it as repro-confirmed.
3. **Strict Delivery Format**:
   - **Intent**: One-line summary of the audited target and contract.
   - **Verified Findings**: Only evidence-confirmed findings with severity, `file:line`, and concrete code trace or exact repro command with observed vs expected output.
   - **Dropped**: Count of unverified/non-reproducible claims dropped and brief reason.

---
name: interrogate
description: Run empirical adversarial review via omp-enhance dag_run — blind parallel read-only reviewers plus an independent verifier reporting only command-proven findings.
disable-model-invocation: true
---

# Interrogate (Empirical Adversarial Review)

Explicit opt-in adversarial audit. **Zero code edits** — prove defects empirically or drop them.

## Protocol

1. **Lock Stated Intent & Scope**: Identify the target diff, module, or workflow and its intended contract.
2. **Dispatch Empirical DAG**: Invoke `dag_run` with 2–3 parallel read-only reviewer steps (`mode="read"`, distinct adversarial `instructions`) feeding a final synthesis/verification step (`dependsOn: [...]`, `mode="read"`).
   - Each parallel reviewer works in a fresh, isolated read-only context and surfaces concrete `file:line` findings.
   - The downstream synthesis step deduplicates shared root causes and drops any unverified or speculative claim.
3. **Strict Delivery Format**:
   - **Intent**: One-line summary of the audited target and contract.
   - **Verified Findings**: Only repro-confirmed findings with severity, `file:line`, exact repro command, and observed vs expected output.
   - **Dropped**: Count of unverified/non-reproducible claims dropped and brief reason.

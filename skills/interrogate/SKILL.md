---
name: interrogate
description: Run empirical adversarial review via omp-enhance preset="interrogate" — blind parallel adversaries plus an independent repro verifier reporting only command-proven findings.
disable-model-invocation: true
---

# Interrogate (Empirical Adversarial Review)

Explicit opt-in adversarial audit. **Zero code edits** — prove defects empirically or drop them.

## Protocol

1. **Lock Stated Intent & Scope**: Identify the target diff, module, or workflow and its intended contract.
2. **Dispatch Empirical Preset**: Invoke `enhance_flow(action="start", preset="interrogate", goal="<target & stated intent>", wait=true)` (optionally passing custom `adversaries` or `verifierRole`).
   - Parallel adversaries (`dependsOn: []`) are blind-isolated on the flow board and restricted to read-only workspace scope with command execution (`bash`).
   - The downstream `verifier` re-runs every claimed repro command independently, merges shared root causes, and drops any finding without observed execution proof.
3. **Strict Delivery Format**:
   - **Intent**: One-line summary of the audited target and contract.
   - **Verified Findings**: Only repro-confirmed findings with severity, `file:line`, exact repro command, and observed vs expected output.
   - **Dropped**: Count of unverified/non-reproducible claims dropped and brief reason.

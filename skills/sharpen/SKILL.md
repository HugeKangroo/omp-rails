---
name: sharpen
description: Turn a vague idea or rough goal into a concrete, verifiable specification (goal, non-goals, invariants, acceptance criteria, and edge cases) ready for execution.
disable-model-invocation: true
---

# Sharpen (Intent-to-Contract Spec)

Explicit opt-in specification workshop. Stay **read-only** until the user confirms the contract.

## Protocol

1. **Ground in Repo Reality First**: Read the relevant files, schemas, or tests first. Never ask the user a question that the repository already answers.
2. **Bridge Domain Concepts & Surface Hidden Boundaries**: When the user describes an unfamiliar domain in rough everyday words, briefly name the underlying concept in plain language (never unexplained jargon) and use it to expose hidden boundaries (e.g., idempotency keys, retry/timeout/concurrency edges, rollback semantics, compatibility guarantees).
3. **Restate & Resolve Only High-Blast-Radius Ambiguities**: Briefly restate understanding separating **Confirmed Facts** vs **Tentative Assumptions** vs **Success Criteria**. If 1–2 genuine forks remain that change observable behavior, ask concisely with a `(Recommended)` default.
4. **Emit a Crisp Executable Contract**:
   - **Goal**: One measurable outcome sentence.
   - **Non-Goals**: Explicit out-of-scope boundaries and rejected branches.
   - **Invariants & Guardrails**: Rules that must never break (especially correctness/compatibility guardrails when pairing aggressive exploration like big speedups or rewrites).
   - **Acceptance Criteria**: Observable checks (plus exact verification commands, inputs, and expected outputs where applicable).
   - **Edge Cases & Failure Modes**: Concrete boundary conditions to test.
5. **Ready-to-Dispatch Handoff**: Once confirmed, pass the sharpened `goal`, `context`, `acceptance` criteria, and `verify` commands directly into `dag_run`.

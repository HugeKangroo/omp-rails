---
name: sharpen
description: Turn a vague idea or rough goal into a concrete, verifiable specification (goal, non-goals, invariants, acceptance criteria, and edge cases) ready for execution.
disable-model-invocation: true
---

# Sharpen (Intent-to-Contract Spec)

Explicit opt-in specification workshop. Stay **read-only** until the user confirms the contract.

## Protocol

1. **Ground in Repo Reality First**: Read the relevant files, schemas, or tests first. Never ask the user a question that the repository already answers.
2. **Resolve Only High-Blast-Radius Ambiguities**: If 1–2 genuine design forks remain that change observable behavior, ask them concisely with a recommended default.
3. **Emit a Crisp Executable Contract**:
   - **Goal**: One measurable outcome sentence.
   - **Non-Goals**: Explicit out-of-scope boundaries and rejected branches.
   - **Invariants**: Rules that must never break (backward compatibility, security, LOC/perf budgets).
   - **Acceptance Criteria**: Observable checks with exact commands, inputs, and expected outputs.
   - **Edge Cases & Failure Modes**: Concrete boundary conditions to test.
4. **Ready-to-Dispatch Handoff**: Once confirmed, map the contract directly into `enhance_flow(action="start", goal=..., constraints=[...], acceptance=[...], nonGoals=[...])`.

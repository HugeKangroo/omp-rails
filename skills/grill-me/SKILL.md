---
name: grill-me
description: Interview the user one focused decision at a time to resolve design trade-offs before implementation, giving a recommended choice on each turn.
disable-model-invocation: true
---

# Grill-Me (Structured Decision Interview)

Explicit opt-in interactive alignment interview. Stay **100% read-only** — zero file edits or `dag_run` dispatches until the decision tree is resolved and confirmed.

## Protocol

1. **Audit Before Asking**: Inspect the codebase first to eliminate every factual question you can answer yourself.
2. **One Decision Per Turn**: Ask **at most 1 focused decision question per message** (never dump a wall of 5–10 questions).
3. **Concrete Options + Plain-Language Concept Bridge**: Present 2–3 crisp options, put your recommended choice first marked `(Recommended)`, and state the concrete trade-off in one line. When a fork hinges on an unfamiliar technical or domain concept, explain it in one plain sentence so the user decides with full clarity rather than guessing.
4. **Walk Down the Tree & Lock Decisions**: Use each answer to prune downstream branches. Once all critical branches are resolved, output a compact **Design Decision Summary** (confirmed facts, locked trade-offs, and observable `acceptance` criteria ready for `dag_run`) and wait for explicit go-ahead before executing.

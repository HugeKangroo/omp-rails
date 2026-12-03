---
name: unslop
description: Audit and tighten prose, docs, or summaries to strip AI filler, hedge padding, and generic hype while preserving exact facts, numbers, paths, and boundaries.
disable-model-invocation: true
---

# Unslop (Bilingual CN/EN Factual-Density Audit)

Explicit opt-in writing audit and rewrite. Preserve every real file path, metric, command, error code, and verification boundary; strip hollow prose.

## Defect Taxonomy (Stable IDs)

- **U1 · Filler & Cheerleading**: Empty openings/closings ("Great question!", "Certainly!", "这是一个非常棒的问题", "让我们深入剖析").
- **U2 · Hollow Hype & Inflated Significance**: Buzzword inflation without mechanism ("全面赋能", "革命性提升", "delves into the rich tapestry", "game-changing paradigm").
- **U3 · Negative-Parallelism Clichés**: Formulaic contrast padding ("It's not just X — it's Y", "不仅仅是…更是…", "不是简单的…而是深度的…").
- **U4 · Vague Quantifiers**: Hand-waving adjectives ("significantly faster", "大幅优化", "多个关键模块") where exact counts, file paths, or command results exist.
- **U5 · Redundant Recap Loops**: Repeating the same conclusion in intro, body, and outro without adding new information.

## Protocol

1. Scan the target text and tag concrete defects by ID (`U1`–`U5`).
2. Rewrite directly at high factual density: lead with conclusions, cite exact paths/numbers/commands, state open risks or unverified boundaries plainly, and cut all filler.

---
name: skill-distill
description: Periodically deduplicate, merge, and route ~/.omp/agent/managed-skills into clean global skills plus lossless cold archives (zero deletions without backup).
disable-model-invocation: true
---

# Managed Skills Distillation & Deduplication

Use this workflow when `~/.omp/agent/managed-skills/` has accumulated duplicate, oversized, one-off, or project-specific skills and needs lossless distillation.

## Hard Rules (Zero Data Loss)
1. **Backup first, never hard-delete.** Always snapshot `~/.omp/agent/managed-skills/` into `~/.omp/agent/managed-skills-archive/backup-<stamp>/` before modifying or moving any skill.
2. **Never silently edit unrelated project repos.** Move project-specific skills into `~/.omp/agent/managed-skills-archive/<stamp>-by-project/<project>/` (with an `INDEX.md`) unless the user explicitly asks to write them into a specific project's `docs/`.
3. **Preserve every real pitfall & verified command when merging.** Distillation compresses duplication and removes fluff — it must NOT discard verified commands, failure signatures, or non-obvious workarounds from merged source skills.
4. **Keep global skills lean.** Target `<= 15` crisp, non-overlapping cross-project skills in `~/.omp/agent/managed-skills/`, each `<= 120` lines with valid YAML frontmatter (`name` matching folder name, crisp `description`, `x-omp-provenance` optional).

## Protocol

### Step 1 · Deterministic Backup & Scan
Run the bundled helper script located at `scripts/scan-and-archive.ts` inside this skill's directory (typically `~/.omp/plugins/node_modules/omp-rails/skills/skill-distill/scripts/scan-and-archive.ts`; do NOT manually count skills):
```sh
bun ~/.omp/plugins/node_modules/omp-rails/skills/skill-distill/scripts/scan-and-archive.ts --backup --scan
```

### Step 2 · Classify Every Skill into 4 Buckets
Inspect each cluster and singleton from the scan output and assign every skill to exactly one bucket:
1. **Merge → Global Canonical (`managed-skills/<canonical-name>/SKILL.md`)**: Recurring cross-project workflow with 2+ near-duplicate skills. Read ALL source skills in the cluster before writing the single canonical merged `SKILL.md`, then move superseded originals into `~/.omp/agent/managed-skills-archive/<stamp>-superseded/`.
2. **Keep Global (as-is or trimmed <= 120L)**: High-value, genuinely cross-project recurring SOP with no overlap.
3. **Route → Project Archive (`managed-skills-archive/<stamp>-by-project/<project>/`)**: Skills tightly coupled to a single repo/environment (e.g., a specific VPS, single commute/rental project, single stock/travel/video project). If a project bucket has 2+ overlapping skills, optionally write a concise merged `SUMMARY.md` inside that project's archive folder while keeping originals intact.
4. **Cold Archive (`managed-skills-archive/<stamp>-one-off/`)**: One-off historical tasks unlikely to recur globally.

### Step 3 · Human Alignment (Unless User Pre-Approved Autonomous Execution)
Present a compact summary table (before/after counts, merge groups, kept global skills, project archive buckets) before moving files, unless the user explicitly asked to execute end-to-end with backup protection.

### Step 4 · Execute & Verify
1. Write each canonical merged `SKILL.md` cleanly (`name` = folder name, clear trigger `description`, concise structured steps/pitfalls, `<= 120` lines).
2. Move superseded, project-scoped, and one-off skill directories out of `~/.omp/agent/managed-skills/` into `~/.omp/agent/managed-skills-archive/<stamp>-*/` (preserving full contents) and write `~/.omp/agent/managed-skills-archive/<stamp>-INDEX.md`.
3. Run deterministic verification:
```sh
bun ~/.omp/plugins/node_modules/omp-rails/skills/skill-distill/scripts/scan-and-archive.ts --verify --scan
```
4. Report exact **before vs after** counts, estimated per-turn token savings, the list of kept/merged global skills, the archive index path, and the one-line clean rollback command (`rm -rf ~/.omp/agent/managed-skills && cp -a <backup> ~/.omp/agent/managed-skills`).

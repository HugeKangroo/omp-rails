---
name: doc-sync
description: Align repository documentation with an accepted delivery, or propose evidence-backed changes to AGENTS.md and CLAUDE.md for explicit user approval.
disable-model-invocation: true
---

# Doc Sync

Start from the accepted Git diff or delivered and deleted artifacts for the specific Flow and revision. Treat `docDrift` as a lead to check.
Use `enhance_flow_status` to locate the delivery evidence. From a specialist stage, use `enhance_mandate(action="read_transcript")` to check a specific archived observation when needed.
Keep unrelated working-tree changes outside the task.

## Mode A · Repo Docs Sync

1. Read the relevant passages in `README.md` or `docs/**`. Identify the command, interface or documented behavior that changed and its evidence.
   If the text already agrees, report that finding and finish.
2. When dispatching a specialist, limit `writableScope` to the exact ordinary document paths and retain inherited protected paths.
   Exclude source, tests, root and nested `AGENTS.md` and `CLAUDE.md`, and paths matching `approvalRequiredDocs`.
3. Make the smallest factual edit. Compare the diff with the accepted delivery and verify changed examples or references. Report the edited paths and their supporting evidence.

## Mode B · Instruction File Proposal

Use proposal-only review for every `AGENTS.md` or `CLAUDE.md`, including copies under `docs/`.
Propose an instruction only when it applies across future tasks and a current code path or verified command supports it.
Revise or merge an existing instruction first. Keep one-off findings in the task report.

Present the smallest unified diff in chat. For each change, identify the file, its intended scope and the supporting code or command result.
Wait for the user to explicitly approve the shown changes before writing or dispatching a writer. Then apply only the approved diff, within the existing permissions.
Use the same proposal and confirmation step for other targets in `approvalRequiredDocs`, including ordinary documents marked `requireApproval: true`.

import type { FileHandle } from "node:fs/promises";
import { redactStructuredValue } from "./log-redaction.ts";
import { listFlowTranscriptFiles, readRegisteredTranscript } from "./transcript-storage.ts";

type Row = Record<string, unknown>;
interface Query {
  flowId: string; stageId: string; query?: string; offset?: number; limit?: number; maxChars?: number;
}
interface TranscriptEntry {
  entryIndex: number; kind: string; role?: string; toolName?: string; text: string;
}

function isTranscriptId(id: string): boolean {
  return Boolean(id.trim()) && id !== "." && id !== ".." && !/[/\\\x00-\x1f\x7f]/.test(id);
}

function checkedId(id: string): string {
  if (!isTranscriptId(id)) throw new Error("Expected a transcript identifier, not a path");
  return id;
}

function numberOption(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value)) throw new Error("Transcript paging requires integer parameters");
  return Math.max(min, Math.min(value, max));
}

const str = (value: unknown) => typeof value === "string" ? value : undefined;

async function* readRows(file: FileHandle): AsyncGenerator<Row> {
  for await (const line of file.readLines({ autoClose: false })) {
    if (!line.trim()) continue;
    try {
      const row: unknown = JSON.parse(line);
      if (row && typeof row === "object" && !Array.isArray(row)) { yield row as Row; continue; }
    } catch { /* Never echo an unredacted malformed record in the tool error. */ }
    throw new Error("Invalid stage transcript record");
  }
}

export async function listRegisteredFlowStages(projectCwd: string, flowId: string) {
  const stages = [];
  for (const file of listFlowTranscriptFiles(projectCwd, checkedId(flowId))) {
    if (!isTranscriptId(file.stageId)) continue;
    const stage = await readRegisteredTranscript(projectCwd, flowId, file.stageId, async handle => {
      let lineCount = 0, roleId: string | null = null, nodeId: string | null = null, verdict: string | null = null;
      for await (const row of readRows(handle)) {
        lineCount++;
        if (row.kind === "stage_meta") {
          roleId = str(redactStructuredValue(row.roleId)) ?? null;
          nodeId = str(redactStructuredValue(row.nodeId)) ?? null;
        } else if (row.kind === "stage_outcome") verdict = str(redactStructuredValue(row.verdict)) ?? null;
      }
      return { stageId: file.stageId, roleId, nodeId, verdict, lineCount };
    }).catch(() => undefined); // A corrupt or changed stage does not invalidate its siblings.
    if (stage) stages.push(stage);
  }
  return stages;
}

function compactEntry(row: Row, entryIndex: number): TranscriptEntry {
  const kind = str(row.kind) ?? "unknown", role = str(row.role), toolName = str(row.toolName);
  let text = str(row.text) ?? str(row.output);
  if (Array.isArray(row.parts)) {
    text = row.parts.map(part => {
      if (typeof part?.text === "string") return part.text;
      if (part?.type === "toolCall") return `${part.name}(${JSON.stringify(part.args ?? {})})`;
      return `[${str(part?.type) ?? "attachment"}]`;
    }).join("\n");
  } else if (kind === "tool_call") text = [row.command, row.summary, row.outputSnippet].filter(Boolean).join("\n");
  else if (kind === "stage_outcome") text = [row.verdict, row.assistantText, row.error].filter(Boolean).join("\n");
  return { entryIndex, kind, ...(role ? { role } : {}), ...(toolName ? { toolName } : {}), text: text ?? JSON.stringify(row) };
}

const wireChars = (text: string) => JSON.stringify(text).length - 2;

function fitText(text: string, budget: number, fromEnd = false): string {
  // Work on code points so neither edge can split a surrogate pair.
  const points = Array.from(text);
  if (fromEnd) points.reverse();
  let count = 0;
  for (const point of points) {
    budget -= wireChars(point);
    if (budget < 0) break;
    count++;
  }
  const selected = points.slice(0, count);
  return (fromEnd ? selected.reverse() : selected).join("");
}

interface Candidate {
  entry: TranscriptEntry; matchStart: number; matchLength: number;
}

function fitEntry({ entry, matchStart, matchLength }: Candidate, budget: number): TranscriptEntry | undefined {
  const room = budget - JSON.stringify({ ...entry, text: "" }).length;
  if (room < 0) return;
  const hit = entry.text.slice(matchStart, matchStart + matchLength);
  // Show the whole hit whenever it fits, then spend up to a third of the room on preceding context.
  const leftRoom = Math.max(0, Math.min(Math.floor(room / 3), room - wireChars(hit)));
  const before = fitText(entry.text.slice(0, matchStart), leftRoom, true);
  return { ...entry, text: before + fitText(entry.text.slice(matchStart), room - wireChars(before)) };
}

export async function queryStageTranscript(projectCwd: string, options: Query) {
  const flowId = checkedId(options.flowId), stageId = checkedId(options.stageId);
  const offset = numberOption(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = numberOption(options.limit, 30, 1, 80), maxChars = numberOption(options.maxChars, 8000, 1, 16000);
  const needle = options.query?.trim();
  // A literal Unicode match yields offsets in the original text even when lowercasing would expand a character.
  const search = needle ? new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu") : undefined;
  return readRegisteredTranscript(projectCwd, flowId, stageId, async file => {
    const candidates: Candidate[] = [];
    let totalEntries = 0, totalMatched = 0, candidateChars = 0;
    for await (const row of readRows(file)) {
      const entry = compactEntry(redactStructuredValue(row) as Row, totalEntries++);
      const metadataHit = search && [entry.kind, entry.role, entry.toolName].some(value => value && search.test(value));
      const hit = metadataHit ? null : search?.exec(entry.text);
      if (search && !metadataHit && !hit) continue;
      if (totalMatched++ < offset || candidates.length >= limit || candidateChars >= maxChars) continue;
      // Count matches to EOF, retaining at most a page and one potentially oversized entry.
      const hitAt = hit?.index ?? 0;
      let start = Math.max(0, hitAt - maxChars), end = Math.min(entry.text.length, hitAt + maxChars + 1);
      if (start && /[\uDC00-\uDFFF]/.test(entry.text.charAt(start))) start--;
      if (end < entry.text.length && /[\uDC00-\uDFFF]/.test(entry.text.charAt(end))) end++;
      entry.text = entry.text.slice(start, end);
      candidates.push({ entry, matchStart: hitAt - start, matchLength: hit?.[0].length ?? 0 });
      candidateChars += JSON.stringify(entry).length + 1;
    }
    const entries: TranscriptEntry[] = [];
    const page = { flowId, stageId, totalEntries, totalMatched, offset, returned: candidates.length, hasMore: false, truncated: false, entries };
    // Both tool adapters emit compact {transcript: page}. Include the envelope, array
    // separators, escaped content and counts; the final returned count can only shrink.
    let remaining = maxChars - JSON.stringify({ transcript: page }).length;
    if (remaining < 0) throw new Error("Transcript character budget too small for page metadata");
    for (const candidate of candidates) {
      const { entry } = candidate;
      if (entries.length) remaining--;
      const size = JSON.stringify(entry).length;
      if (size > remaining) {
        page.truncated = true;
        if (!entries.length) {
          const first = fitEntry(candidate, remaining);
          if (!first) throw new Error("Transcript character budget too small for an entry");
          entries.push(first);
        }
        break;
      }
      entries.push(entry);
      remaining -= size;
    }
    page.returned = entries.length;
    page.hasMore = offset + page.returned < totalMatched;
    return page;
  });
}

export async function readFlowTranscript(projectCwd: string, options: Query) {
  return options.stageId === "list"
    ? { flowId: options.flowId, stages: await listRegisteredFlowStages(projectCwd, options.flowId) }
    : queryStageTranscript(projectCwd, options);
}

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

export interface ReadRange { first: number; last: number; total: number }
export interface ReadRangeMeta { shownLineStart?: number; shownLineEnd?: number; totalLines?: number }

export function validReadRange({ first, last, total }: ReadRange): boolean {
  return [first, last, total].every(Number.isSafeInteger) && first >= 1 && last >= first && total >= last;
}

const pageMarker = /^\[?Showing lines (\d+)[-–](\d+) of (\d+)(?:\. Use .+ to continue)?\]?$/i;
const moreMarker = /^\[(\d+) more lines? in file\. Use .+?:(\d+)- to continue\]$/i;

function displayedPage(output: string, meta: ReadRangeMeta) {
  const lines = output.replaceAll("\r\n", "\n").split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  const header = pageMarker.exec(lines[0]!);
  const footer = pageMarker.exec(lines.at(-1)!), more = moreMarker.exec(lines.at(-1)!);
  const bounds = header ?? footer;
  let start = meta.shownLineStart, end = meta.shownLineEnd, total = meta.totalLines;
  if (header) lines.shift();
  if (footer || more) {
    lines.pop();
    if (lines.at(-1) === "") lines.pop(); // OMP separates its footer with a blank line.
  }
  if (!lines.length) return;
  if (bounds || more) {
    const last = bounds ? Number(bounds[2]) : Number(more![2]) - 1;
    const first = bounds ? Number(bounds[1]) : last - lines.length + 1;
    const size = bounds ? Number(bounds[3]) : last + Number(more![1]);
    if ((start !== undefined && first !== start) || (total !== undefined && size !== total)
        || (end !== undefined && last !== Math.min(end, size))) return;
    start = first;
    end = last;
    total = size;
  }
  const first = start ?? 1, last = first + lines.length - 1;
  if (!Number.isSafeInteger(first) || first < 1 || (end !== undefined && last !== Math.min(end, total ?? end))) return;
  return { first, last, total, whole: start === undefined && end === undefined && !total, lines };
}

function pageMatches(bytes: Buffer, lines: string[], first: number) {
  // Reject undecodable data. Only line endings and an exact sequence of known
  // host prefixes are presentation. Whitespace within each line is content.
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes).replaceAll("\r\n", "\n");
  const actual = text.split("\n");
  if (actual.length > 1 && actual.at(-1) === "") actual.pop();
  if (actual.length !== lines.length) return false;
  if (actual.every((line, i) => line === lines[i])) return true;
  return [":", ": ", "|"].some(sep => actual.every((line, i) => lines[i] === String(first + i) + sep + line));
}

const MAX_READ_COVERAGE_BYTES = 16 * 1024 * 1024;

// Compare the shown page and hash the complete raw file on the same descriptor.
// A historical result without a start event can establish precisely the bytes it shows.
export function verifyReadRange(file: string, version: string, byteSize: number, output: string, meta: ReadRangeMeta): ReadRange | undefined {
  if (byteSize > MAX_READ_COVERAGE_BYTES) return;
  const shown = displayedPage(output, meta);
  if (!shown) return;
  const { first, last } = shown;
  const pageLimit = Buffer.byteLength(output) + shown.lines.length + 2;
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const page: Buffer[] = [];
  let fd: number | undefined, line = 1, bytesRead = 0, pageBytes = 0, lastByte = -1;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== byteSize) return;
    for (let size; (size = readSync(fd, buffer, 0, buffer.length, null)) > 0;) {
      bytesRead += size;
      if (bytesRead > byteSize) return;
      const chunk = buffer.subarray(0, size);
      hash.update(chunk);
      lastByte = chunk[size - 1]!;
      let pos = 0, spanStart = -1, spanEnd = -1;
      while (pos < size) {
        const lf = chunk.indexOf(10, pos);
        const end = lf < 0 ? size : lf + 1;
        if (line >= first && line <= last) {
          pageBytes += end - pos;
          if (pageBytes > pageLimit) return;
          if (spanStart < 0) spanStart = pos;
          spanEnd = end;
        }
        if (lf >= 0) line++;
        pos = end;
      }
      if (spanStart >= 0 && spanEnd > spanStart) page.push(Buffer.from(chunk.subarray(spanStart, spanEnd)));
    }
    const actualTotal = lastByte === 10 || lastByte === -1 ? line - 1 : line;
    const range = { first, last, total: actualTotal };
    if (!validReadRange(range) || (shown.total !== undefined && actualTotal !== shown.total) || (shown.whole && last !== actualTotal)
        || hash.digest("hex") !== version) return;
    if (pageMatches(Buffer.concat(page, pageBytes), shown.lines, first)) return range;
  } catch { /* Unavailable content cannot establish coverage. */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function coversAllLines(ranges: ReadRange[]): boolean {
  const first = ranges[0];
  if (!first || ranges.some(range => range.total !== first.total || !validReadRange(range))) return false;
  ranges.sort((a, b) => a.first - b.first);
  let covered = 0;
  for (const range of ranges) {
    if (range.first > covered + 1) return false;
    covered = Math.max(covered, range.last);
  }
  return covered === first.total;
}

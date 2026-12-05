import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

export interface ReadRange { first: number; last: number; total: number }
export interface ReadRangeMeta { shownLineStart?: number; shownLineEnd?: number; totalLines?: number }

export function validReadRange({ first, last, total }: ReadRange): boolean {
  return [first, last, total].every(Number.isSafeInteger) && first >= 1 && last >= first && total >= last;
}

// Compare the returned page to the corresponding bytes, checking the version
// and the physical line count in the same pass. Memory is bounded by the tool result.
export function verifyReadRange(file: string, version: string, byteSize: number, output: string, meta: ReadRangeMeta): ReadRange | undefined {
  const { shownLineStart: first, shownLineEnd: last, totalLines: total } = meta;
  if (first === undefined || last === undefined || total === undefined) return;
  const range = { first, last, total };
  if (!validReadRange(range)) return;
  const expected = Buffer.from(output);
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
      let pos = 0;
      while (pos < size) {
        const lf = chunk.indexOf(10, pos);
        const end = lf < 0 ? size : lf + 1;
        if (line >= first && line <= last) {
          pageBytes += end - pos;
          if (pageBytes > expected.length + 2) return;
          page.push(Buffer.from(chunk.subarray(pos, end)));
        }
        if (lf >= 0) line++;
        pos = end;
      }
    }
    const actualTotal = lastByte === 10 || lastByte === -1 ? line - 1 : line;
    if (actualTotal !== total || hash.digest("hex") !== version) return;
    let bytes = Buffer.concat(page, pageBytes);
    if (bytes.equals(expected)) return range;
    if (bytes.at(-1) === 10) {
      bytes = bytes.subarray(0, -1);
      if (bytes.equals(expected) || (bytes.at(-1) === 13 && bytes.subarray(0, -1).equals(expected))) return range;
    }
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

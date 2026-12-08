import { open, type FileHandle } from "node:fs/promises";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  type BigIntStats, constants, lstatSync, mkdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { recordDiagnostic } from "./diagnostics.ts";
import { CURRENT_SCHEMA_VERSION, MAX_ARCHIVED_FLOW_RUNS, TRANSCRIPT_FILES_SCHEMA_TABLE } from "./store-schema.ts";

function segment(id: string): string {
  if (/^[a-zA-Z0-9._-]{1,96}$/.test(id) && id !== "." && id !== "..") return id;
  return "~" + createHash("sha256").update(id).digest("hex");
}

export function resolveStageTranscriptRelPath(flowId: string, stageId: string): string {
  return path.posix.join(".omp-enhance", "transcripts", segment(flowId), segment(stageId) + ".jsonl");
}

function directory(dir: string, create = false) {
  if (create) {
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const stat = lstatSync(dir, { bigint: true });
  if (!stat.isDirectory() || realpathSync(dir) !== dir) throw new Error("Transcript directory ownership changed");
  return [stat.dev, stat.ino, stat.birthtimeNs].join("/");
}

function fileIdentity(file: string): string | undefined {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  return privateFileIdentity(stat);
}

function privateFileIdentity(stat: BigIntStats): string {
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Expected a private regular file");
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.size].join("/");
}

export function validateTranscriptRead(cwd: string, file: string): string {
  const root = path.join(realpathSync(cwd), ".omp-enhance", "transcripts");
  const lexical = path.resolve(cwd, ".omp-enhance", "transcripts"), absolute = path.resolve(cwd, file);
  const relative = path.relative(absolute.startsWith(lexical + path.sep) ? lexical : root, absolute);
  const [flow, name, ...extra] = relative.split(path.sep);
  if (!flow || flow === ".." || !name?.endsWith(".jsonl") || extra.length) throw new Error("Invalid transcript path");
  directory(path.dirname(root));
  directory(root);
  directory(path.join(root, flow));
  const full = path.join(root, flow, name);
  if (!fileIdentity(full)) throw new Error("Transcript unavailable");
  return full;
}

type Entry = { flow: string; stage: string; directory_id: string; file_id: string; created_dir: number };

function withRegistry<T>(cwd: string, mode: "write" | "prune" | "read", run: (db: Database, root: string, owner: string) => T): T {
  const create = mode === "write";
  const project = realpathSync(cwd);
  const enhance = path.join(project, ".omp-enhance");
  directory(enhance, create);
  const root = path.join(enhance, "transcripts");
  const owner = JSON.stringify([project, directory(root, create)]);
  const ignore = path.join(enhance, ".gitignore");
  if (!fileIdentity(ignore) && create) {
    try { writeFileSync(ignore, "*\n", { flag: "wx", mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !fileIdentity(ignore)) throw error; }
  }
  const databasePath = path.join(enhance, "state.sqlite");
  const existing = fileIdentity(databasePath);
  if (mode === "read" && !existing) throw Object.assign(new Error("Missing transcript registry"), { code: "ENOENT" });
  for (const suffix of ["-journal", "-wal", "-shm"]) fileIdentity(databasePath + suffix);
  const db = new Database(databasePath, mode === "read" ? { readonly: true } : { readwrite: true, create });
  try {
    db.exec("PRAGMA busy_timeout = 500");
    const transaction = db.transaction(() => {
      const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
      if (version.user_version > CURRENT_SCHEMA_VERSION) throw new Error("Unsupported transcript registry version");
      if (mode !== "read") db.exec(TRANSCRIPT_FILES_SCHEMA_TABLE);
      return run(db, root, owner);
    });
    return mode === "read" ? transaction.deferred() : transaction.immediate();
  } finally { db.close(); }
}

function registeredPath(cwd: string, row: Entry): string {
  const file = validateTranscriptRead(cwd, resolveStageTranscriptRelPath(row.flow, row.stage));
  if (directory(path.dirname(file)) !== row.directory_id || fileIdentity(file) !== row.file_id) {
    throw new Error("Transcript registration no longer matches its file");
  }
  return file;
}

export function listFlowTranscriptFiles(cwd: string, flow: string): { stageId: string; path: string }[] {
  try {
    return withRegistry(cwd, "read", (db, _root, owner) => {
      if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='transcript_files'").get()) return [];
      const rows = db.query<Entry, [string, string]>("SELECT * FROM transcript_files WHERE owner=? AND flow=? ORDER BY stage").all(owner, flow);
      return rows.flatMap(row => {
        try {
          registeredPath(cwd, row);
          return [{ stageId: row.stage, path: resolveStageTranscriptRelPath(flow, row.stage) }];
        } catch { return []; } // Stale or replaced stages are unavailable.
      });
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function readRegisteredTranscript<T>(cwd: string, flow: string, stage: string, read: (file: FileHandle) => Promise<T>): Promise<T> {
  const row = withRegistry(cwd, "read", (db, _root, owner) => {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='transcript_files'").get()) return null;
    return db.query<Entry, [string, string, string]>("SELECT * FROM transcript_files WHERE owner=? AND flow=? AND stage=?").get(owner, flow, stage);
  });
  if (!row) throw new Error("Stage transcript is not registered for this Flow");
  const file = await open(registeredPath(cwd, row), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const check = async () => {
      if (privateFileIdentity(await file.stat({ bigint: true })) !== row.file_id) throw new Error("Transcript changed during read");
    };
    await check();
    const result = await read(file);
    await check();
    return result;
  } finally { await file.close(); }
}

type PruneBatch = { dir: string; dirId: string; createdDir: number; files: Array<{ file: string; fileId: string }> };

function collectPruneBatches(db: Database, root: string, owner: string, keepFlowId: string, limit: number): PruneBatch[] {
  if (!Number.isSafeInteger(limit) || limit < 1) return [];
  const flows = db.query<{ flow: string }, [string]>(
    "SELECT flow FROM transcript_files WHERE owner=? GROUP BY flow ORDER BY MAX(rowid) DESC",
  ).all(owner);
  const others = flows.filter(row => row.flow !== keepFlowId);
  const slots = flows.length - others.length;
  const batches: PruneBatch[] = [];
  for (const { flow } of others.slice(limit - slots)) {
    const rows = db.query<Entry, [string, string]>("SELECT * FROM transcript_files WHERE owner=? AND flow=?").all(owner, flow);
    const dir = path.join(root, segment(flow));
    if (rows[0]) {
      batches.push({
        dir, dirId: rows[0].directory_id, createdDir: rows[0].created_dir,
        files: rows.map(row => ({ file: path.join(dir, segment(row.stage) + ".jsonl"), fileId: row.file_id })),
      });
    }
    db.run("DELETE FROM transcript_files WHERE owner=? AND flow=?", [owner, flow]);
  }
  return batches;
}

function unlinkPruneBatches(batches: readonly PruneBatch[]): number {
  let removed = 0;
  for (const b of batches) {
    for (const item of b.files) {
      try {
        if (directory(b.dir) === b.dirId && fileIdentity(item.file) === item.fileId) unlinkSync(item.file);
      } catch { /* Missing or externally changed files are left alone. */ }
    }
    try {
      if (b.createdDir && directory(b.dir) === b.dirId) { rmdirSync(b.dir); removed++; }
    } catch { /* An unregistered entry keeps its directory. */ }
  }
  return removed;
}

export function pruneArchivedTranscriptDirs(cwd: string, keep: string, limit = MAX_ARCHIVED_FLOW_RUNS): number {
  try {
    const batches = withRegistry(cwd, "prune", (db, root, owner) => collectPruneBatches(db, root, owner, keep, limit));
    return unlinkPruneBatches(batches);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      recordDiagnostic("transcript:prune", `Failed to prune archived transcripts (keep=${keep}).`, { cwd, error });
    }
    return 0;
  }
}

export function writeStageTranscript(cwd: string, flow: string, stage: string, content: string, limit = MAX_ARCHIVED_FLOW_RUNS) {
  const project = realpathSync(cwd);
  const enhance = path.join(project, ".omp-enhance");
  directory(enhance, true);
  const root = path.join(enhance, "transcripts");
  directory(root, true);
  const dir = path.join(root, segment(flow));
  const createdBefore = !lstatSync(dir, { throwIfNoEntry: false });
  const dirId = directory(dir, createdBefore);
  // Write the JSONL payload to a private temp file BEFORE taking SQLite's IMMEDIATE lock.
  const temp = path.join(dir, "." + randomUUID() + ".tmp");
  writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
  let moved = false;
  let batches: PruneBatch[] = [];
  try {
    const rel = withRegistry(cwd, "write", (db, regRoot, owner) => {
      const regDir = path.join(regRoot, segment(flow));
      const prior = db.query<Entry, [string, string]>("SELECT * FROM transcript_files WHERE owner=? AND flow=? LIMIT 1").get(owner, flow);
      if (prior && prior.directory_id !== dirId) throw new Error("Transcript flow directory was replaced");
      const destination = path.join(regDir, segment(stage) + ".jsonl");
      const existing = fileIdentity(destination);
      const row = db.query<Entry, [string, string, string]>(
        "SELECT * FROM transcript_files WHERE owner=? AND flow=? AND stage=?",
      ).get(owner, flow, stage);
      if (existing && existing !== row?.file_id) throw new Error("Unregistered or modified transcript");
      renameSync(temp, destination);
      moved = true;
      db.run("INSERT OR REPLACE INTO transcript_files(owner,flow,stage,directory_id,file_id,created_dir) VALUES(?,?,?,?,?,?)",
        [owner, flow, stage, dirId, fileIdentity(destination)!, prior?.created_dir ?? Number(createdBefore)]);
      batches = collectPruneBatches(db, regRoot, owner, flow, limit);
      return resolveStageTranscriptRelPath(flow, stage);
    });
    if (batches.length) unlinkPruneBatches(batches);
    return rel;
  } finally {
    if (!moved) {
      try { unlinkSync(temp); }
      catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          recordDiagnostic("transcript:cleanup_temp", `Failed to remove temporary transcript "${temp}".`, { cwd, error });
        }
      }
    }
  }
}

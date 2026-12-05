import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync, mkdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { CURRENT_SCHEMA_VERSION, MAX_ARCHIVED_FLOW_RUNS } from "./store-schema.ts";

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
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Expected a private regular file");
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.size].join("/");
}

export function transcriptDirectory(cwd: string, flowId: string): string {
  const enhance = path.join(realpathSync(cwd), ".omp-enhance");
  directory(enhance);
  const root = path.join(enhance, "transcripts");
  directory(root);
  const flow = path.join(root, segment(flowId));
  directory(flow);
  return flow;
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

function withRegistry<T>(cwd: string, create: boolean, run: (db: Database, root: string, owner: string) => T): T {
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
  for (const suffix of ["", "-journal", "-wal", "-shm"]) fileIdentity(databasePath + suffix);
  const db = new Database(databasePath, { readwrite: true, create });
  try {
    db.exec("PRAGMA busy_timeout = 500");
    return db.transaction(() => {
      const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
      if (version.user_version > CURRENT_SCHEMA_VERSION) throw new Error("Unsupported transcript registry version");
      db.exec(`CREATE TABLE IF NOT EXISTS transcript_files (
        owner TEXT NOT NULL, flow TEXT NOT NULL, stage TEXT NOT NULL, directory_id TEXT NOT NULL,
        file_id TEXT NOT NULL, created_dir INTEGER NOT NULL, PRIMARY KEY(owner, flow, stage))`);
      return run(db, root, owner);
    }).immediate();
  } finally { db.close(); }
}

function prune(db: Database, root: string, owner: string, keepFlowId: string, limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1) return 0;
  const flows = db.query<{ flow: string }, [string]>(
    "SELECT flow FROM transcript_files WHERE owner=? GROUP BY flow ORDER BY MAX(rowid) DESC",
  ).all(owner);
  const others = flows.filter(row => row.flow !== keepFlowId);
  const slots = flows.length - others.length;
  let removed = 0;
  for (const { flow } of others.slice(limit - slots)) {
    const rows = db.query<Entry, [string, string]>("SELECT * FROM transcript_files WHERE owner=? AND flow=?").all(owner, flow);
    const dir = path.join(root, segment(flow));
    for (const row of rows) {
      try {
        const file = path.join(dir, segment(row.stage) + ".jsonl");
        if (directory(dir) === row.directory_id && fileIdentity(file) === row.file_id) unlinkSync(file);
      } catch { /* Missing or externally changed files are left alone. */ }
    }
    const first = rows[0];
    try {
      if (first?.created_dir && directory(dir) === first.directory_id) { rmdirSync(dir); removed++; }
    } catch { /* An unregistered entry keeps its directory. */ }
    db.run("DELETE FROM transcript_files WHERE owner=? AND flow=?", [owner, flow]);
  }
  return removed;
}

export function pruneArchivedTranscriptDirs(cwd: string, keep: string, limit = MAX_ARCHIVED_FLOW_RUNS): number {
  try { return withRegistry(cwd, false, (db, root, owner) => prune(db, root, owner, keep, limit)); }
  catch { return 0; }
}

export function writeStageTranscript(cwd: string, flow: string, stage: string, content: string, limit = MAX_ARCHIVED_FLOW_RUNS) {
  return withRegistry(cwd, true, (db, root, owner) => {
    const dir = path.join(root, segment(flow));
    const prior = db.query<Entry, [string, string]>("SELECT * FROM transcript_files WHERE owner=? AND flow=? LIMIT 1").get(owner, flow);
    const created = !lstatSync(dir, { throwIfNoEntry: false });
    const dirId = directory(dir, created);
    if (prior && prior.directory_id !== dirId) throw new Error("Transcript flow directory was replaced");
    const destination = path.join(dir, segment(stage) + ".jsonl");
    const existing = fileIdentity(destination);
    const row = db.query<Entry, [string, string, string]>(
      "SELECT * FROM transcript_files WHERE owner=? AND flow=? AND stage=?",
    ).get(owner, flow, stage);
    if (existing && existing !== row?.file_id) throw new Error("Unregistered or modified transcript");
    if (existing) {
      const temp = path.join(dir, "." + randomUUID() + ".tmp");
      writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
      try { renameSync(temp, destination); } catch (error) { unlinkSync(temp); throw error; }
    } else writeFileSync(destination, content, { flag: "wx", mode: 0o600 });
    db.run("INSERT OR REPLACE INTO transcript_files(owner,flow,stage,directory_id,file_id,created_dir) VALUES(?,?,?,?,?,?)",
      [owner, flow, stage, dirId, fileIdentity(destination)!, prior?.created_dir ?? Number(created)]);
    prune(db, root, owner, flow, limit);
    return resolveStageTranscriptRelPath(flow, stage);
  });
}

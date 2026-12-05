import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { managedCheckout } from "../core/git-layout.ts";
import { safeToken } from "../flow/change-refs.ts";
import { redactTranscriptSecrets, redactTruncatedTail } from "../core/log-redaction.ts";
import { resolveStageTranscriptRelPath } from "../core/transcript.ts";
import type { BackgroundJob } from "../core/types.ts";
import type { FlowRoomSnapshot } from "../flow/state.ts";
import type { FlowDrawerAction } from "../ui/flow-action-drawer.ts";
import type { ManagedWorkspace } from "./workspace.ts";

const BYTES = 16 * 1024, LINES = 40;
function clean(text: string, truncated = false) {
  if (text.length > BYTES) { text = text.slice(-BYTES); truncated = true; }
  const safe = (truncated ? redactTruncatedTail(text) : redactTranscriptSecrets(text))
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, " ").split("\n").slice(-LINES).join("\n");
  const bytes = Buffer.from(safe);
  let start = Math.max(0, bytes.length - BYTES);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.toString("utf8", start);
}

// A copied checkpoint must not turn a log preview into an arbitrary file reader.
async function logRoot(project: string, base: string, flowId: string) {
  if (base === project) return project;
  // A project may be a subdirectory of the repository. Its detached checkout
  // must mirror that subdirectory under this exact Flow, not a sibling project.
  let root = project;
  while (!await lstat(path.join(root, ".git")).catch(() => null)) {
    if (path.dirname(root) === root) throw new Error("日志不属于当前项目。");
    root = path.dirname(root);
  }
  if (!managedCheckout(root, project, base, safeToken(flowId))) throw new Error("日志不属于当前任务的工作树。");
  return root;
}

async function readTail(project: string, cwd: string, flowId: string, relative: string): Promise<string> {
  const base = await realpath(cwd), root = await logRoot(await realpath(project), base, flowId);
  let file = root;
  for (const segment of path.join(path.relative(root, base), relative).split(path.sep)) {
    if (segment === "..") throw new Error("日志路径越界。");
    file = path.join(file, segment);
    if ((await lstat(file)).isSymbolicLink()) throw new Error("不能沿符号链接读取日志。");
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("仅可预览普通日志文件。");
    const buffer = Buffer.alloc(Math.min(BYTES, stat.size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, stat.size - buffer.length);
    return clean(buffer.toString("utf8", 0, bytesRead), stat.size > buffer.length);
  } finally { await handle.close(); }
}

function linked(job: BackgroundJob, snap: FlowRoomSnapshot) {
  return Boolean(snap.mandateId && job.mandateId === snap.mandateId && ["running", "cancelling"].includes(job.status));
}

export function logActions(ws: ManagedWorkspace, snapshot: () => FlowRoomSnapshot, stageId?: string): FlowDrawerAction[] {
  const snap = snapshot(), actions: FlowDrawerAction[] = [];
  const detail = "按需刷新最近输出，每个文件最多读取 16 KiB，显示末尾 40 行。返回即停止刷新。";
  for (const stage of snap.stages.filter(s => stageId ? s.stageId === stageId : s.status === "running")) {
    const id = stage.stageId;
    actions.push({
      id: `stage:${id}`, label: `阶段日志 · ${stage.roleName} · ${id}`, detail, kind: "log",
      async run() {
        const latest = snapshot().stages.find(s => s.stageId === id);
        if (!latest || !snap.flowId) throw new Error("该阶段已不可用。");
        const live = [latest.activeTool, ...latest.calls.slice(-12).map(c => [c.toolName, c.summary, c.outputSnippet].filter(Boolean).join(" ")),
          ...latest.notes.slice(-4), latest.assistantText].filter(Boolean).join("\n");
        const relative = resolveStageTranscriptRelPath(snap.flowId, id);
        let text = "";
        try { text = await readTail(ws.cwd, ws.cwd, snap.flowId, relative); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        return clean([text, live].filter(Boolean).join("\n")) || "阶段暂无可预览的输出。";
      },
    });
  }
  const active = [...ws.store.listJobs("running", 0), ...ws.store.listJobs("cancelling", 0)];
  for (const job of active.filter(j => linked(j, snap))) {
    const id = job.jobId;
    actions.push({
      id: `job:${id}`, label: `后台作业日志 · ${id}`, detail, kind: "log",
      async run() {
        const current = ws.store.getJob(id);
        if (!current || current.mandateId !== snap.mandateId || current.logPath !== job.logPath || current.cwd !== job.cwd) {
          throw new Error("作业关联已变化，请重新打开。");
        }
        const relative = path.join(".omp-enhance", "jobs", `${id}.log`);
        if (path.basename(id) !== id || path.resolve(current.logPath) !== path.resolve(current.cwd, relative)) throw new Error("作业日志路径不匹配。");
        return await readTail(ws.cwd, current.cwd, snap.flowId!, relative) || "作业暂无输出。";
      },
    });
  }
  return actions;
}

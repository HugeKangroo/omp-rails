import { realpathSync } from "node:fs";
import path from "node:path";
import type { FlowMachineState } from "../core/graph-types.ts";
import type { PersistedFlowCheckpoint } from "../core/types.ts";
import { checkPreview, readUndo, safeToken, sameUndo } from "./change-refs.ts";
import { collectDeliveryExpectations, verifyCandidateObjects, verifyWorkspaceDelivery } from "./delivery-verify.ts";
import { pausedDiff, rangeDiff } from "./flow-read-diff.ts";
import { describeCommitDiff, resolveGitLayout, runGit } from "./git-delivery.ts";
import { verifyPreviewAuthority } from "./publication-authority.ts";
import type { EnhanceStore } from "../core/store.ts";
import { createGitWorktreeManager, undoFlowChanges } from "./worktree.ts";

interface WritePlan { detail: string; run: () => string; phase?: import("./change-refs.ts").UndoPair["phase"] }
export interface FlowChangePlan { flowId: string; diff: () => string; apply?: WritePlan; undo?: WritePlan }

const unavailable = (flowId: string, reason: string): FlowChangePlan => ({ flowId, diff: () => reason });
function impact(cwd: string, from: string, to: string) {
  const labels = { added: "新增", modified: "修改", deleted: "删除" };
  const { gitRoot, relSubdir } = resolveGitLayout(cwd);
  if (path.join(gitRoot, relSubdir) !== cwd) throw new Error("Git 工作区与目标目录不符");
  const changes = describeCommitDiff({ cwd, baseRef: from, commitSha: to });
  if (!changes.length) return;
  const names = changes.slice(0, 24).map(c => `${labels[c.kind]} ${JSON.stringify(c.path)}`);
  if (changes.length > names.length) names.push(`… 完整路径见 git diff --name-status ${from} ${to}`);
  return [`${changes.length} 个文件，保留暂存区，不创建提交。`, ...names, from + " → " + to].join("\n");
}

export function planFlowChanges(cwd: string, flowId?: string, cp?: PersistedFlowCheckpoint | null, store?: EnhanceStore): FlowChangePlan {
  let id = flowId ?? cp?.flowId ?? "";
  try {
    const project = realpathSync(cwd);
    const state: FlowMachineState | undefined = cp?.machineStateJson ? JSON.parse(cp.machineStateJson) : undefined;
    if ((id && id !== safeToken(id)) || (cp && (id !== cp.flowId || (cp.cwd && realpathSync(cp.cwd) !== project)))
        || (state && (state.flowId !== id || realpathSync(state.cwd) !== project))) {
      return unavailable(id, "任务或工作区不匹配，已拒绝操作。");
    }
    const undo = readUndo(project, id);
    const recovery = undo && undo.phase !== "applied";
    if (!undo && cp && cp.status !== "completed") {
      return state ? { flowId: id, diff: () => pausedDiff(project, state) } : unavailable(id, "没有可核对的现场记录。");
    }
    if (!undo && state && state.status !== "completed") return unavailable(id, "检查点状态不一致，请刷新。");

    if (undo) {
      id = undo.flowId;
      const completed = cp?.status === "completed" && state?.status === "completed";
      const guard = () => {
        if (realpathSync(cwd) !== project || !sameUndo(readUndo(project, id), undo)
            || (!recovery && completed && state?.mergedCommitSha !== undo.after)
            || (!recovery && completed && state?.mergedRef && !state.previewBase)
            || (!recovery && completed && state?.previewBase && (state.previewBase.base !== undo.before || state.previewBase.index !== undo.index))) {
          throw new Error("撤回对象已变化或不匹配，请重新核对");
        }
      };
      guard();
      if (!runGit(project, ["merge-base", "--is-ancestor", undo.before, undo.after]).ok) throw new Error("撤回版本与原基线不相关");
      const detail = impact(project, undo.after, undo.before);
      const plan: FlowChangePlan = { flowId: id, diff: () => { guard(); return rangeDiff(project, undo.before, undo.after); } };
      if (detail) plan.undo = {
        phase: undo.phase,
        detail: (recovery ? "上次写入未完成。仅恢复可核对的文件，发现其他版本会停止。\n" : "") + `撤回 ${id} 已写入 ${project} 的变更。\n${detail}`,
        run: () => {
          guard();
          const result = undoFlowChanges(project, id, undo);
          if (!result.ok) throw new Error(result.error);
          return `已撤回 ${project} 中 ${id} 的变更（${result.restoredFiles?.length ?? 0} 个文件）。`;
        },
      };
      return plan;
    }

    if (!state?.mergedRef || !state.mergedCommitSha) return unavailable(id, "没有可核对的预览或已落地快照。");
    const { mergedRef: branch, mergedCommitSha: tip, previewBase: frozen } = state;
    if (!frozen) return unavailable(id, "旧预览缺少冻结的工作区或暂存区基线，不能安全应用。");
    const guard = () => {
      if (realpathSync(cwd) !== project || readUndo(project, id)) throw new Error("工作区或撤回快照已变化，请刷新");
      checkPreview(project, id, branch, tip, frozen);
    };
    guard();
    if (!runGit(project, ["merge-base", "--is-ancestor", frozen.base, tip]).ok) throw new Error("候选与原基线不相关");
    const detail = impact(project, frozen.base, tip);
    const plan: FlowChangePlan = { flowId: id, diff: () => { guard(); return rangeDiff(project, frozen.base, tip); } };
    if (!cp) return plan;
    if (store) {
      try { verifyPreviewAuthority(store, cp, state); }
      catch (err) {
        const diff = plan.diff;
        return { flowId: id, diff: () => String(err) + "\n" + diff() };
      }
    }
    if (detail) plan.apply = {
      detail: `将 ${id} 的预览 ${branch} 写入 ${project}，保留预览分支并记录撤回快照。\n${detail}`,
      run: () => {
        guard();
        const manager = createGitWorktreeManager(), expected = collectDeliveryExpectations(state);
        verifyCandidateObjects({ cwd: project, baseRef: frozen.base, candidateCommitSha: tip, worktreeManager: manager, ...expected });
        const authorize = (db: EnhanceStore) => {
          checkPreview(project, id, branch, tip, frozen);
          verifyPreviewAuthority(db, cp, state);
        };
        const result = manager.applyVerifiedCommitToMain({
          cwd: project, flowId: id, landingBaseRef: frozen.base, commitSha: tip, baseIndexSha: frozen.index, authorize,
          ...(store && !store.isClosed() ? { store } : {}),
          checkUnchanged: changed => {
            checkPreview(project, id, branch, tip, frozen);
            verifyWorkspaceDelivery(project, expected, changed);
          },
        });
        if (!result.ok) throw new Error(`${result.mainWorkspaceModified ? "工作区可能已修改，请核对。" : ""}${result.error}`);
        return `已应用 ${id} 的预览 ${branch}，可通过 /flow undo ${id} 撤回。`;
      },
    };
    return plan;
  } catch (error) { return unavailable(id, `无法核对变更，已停用写操作。\n${String(error)}`); }
}

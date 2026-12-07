import { type Actions } from "./overlay-actions.ts";
import {
  createUiPen, describeToolCallPlain, formatCostUsd, formatDurationChinese, formatLocalClock, formatLocalDateTime,
  formatRelativeAge, formatSilenceHint, formatToolCallCountLabel, friendlyRoleLabel, resolveSpecialistBadge,
  summarizeSnapshotMetrics,
} from "./flow-formatters.ts";
import {
  describeFlowStatusAndAction, isCoordinatorOnlyWaiting, type FlowTaskEntry,
} from "./flow-graph-view.ts";
import { truncateDisplay, wrapPlainText } from "./kit.ts";

function buildSpecialistPreviewLines(
  item: FlowTaskEntry, width: number, opts?: { inDetail?: boolean; multiProject?: boolean; actions?: Actions; theme?: any },
): string[] {
  const pen = createUiPen(opts?.theme);
  const snap = item.snap!, st = item.stage, node = item.node;
  const label = item.specialistLabel ?? friendlyRoleLabel(st?.roleId ?? node?.role ?? "专员", st?.roleName);
  const badge = resolveSpecialistBadge(snap, st, node);
  const { rawStatus, isCoordNode, isHistorical, isCancelledUnanswered } = badge;
  const dur = st ? formatDurationChinese(st.startedAt, st.endedAt) : "";
  const startClock = formatLocalDateTime(st?.startedAt);
  const endClock = st?.endedAt ? formatLocalClock(st.endedAt) : "";
  const cost = st?.envelope?.observedUsage?.costUsd ? formatCostUsd(st.envelope.observedUsage.costUsd) : "";
  const qs = st?.envelope?.questionsForUser?.length ? st.envelope.questionsForUser : (node?.questionsForUser ?? []);
  const timeMeta = [
    dur ? `${rawStatus === "running" ? "已耗时" : "耗时"} ${dur}` : "",
    startClock ? `${startClock} 开始` : "",
    endClock ? `${endClock} 结束` : "",
  ].filter(Boolean).join(pen.sep);
  const subMeta = [
    item.projectLabel,
    ...(st?.modelLabel ? [st.modelLabel] : []),
    ...(cost ? [cost] : []),
    ...(node?.spawnedByNodeId ? [`子兵 ← ${node.spawnedByNodeId}`] : []),
  ].join(pen.sep);
  const out: string[] = [
    `${pen.fg(badge.color, badge.glyph)} ${pen.bold(truncateDisplay(label, Math.max(8, width - 3)))}`,
    `${pen.fg(badge.color, badge.label)}${timeMeta ? `${pen.dimSep}${pen.dim(timeMeta)}` : ""}`,
    pen.dim(truncateDisplay(subMeta, width)),
    ...wrapPlainText(`所属任务: ${item.pendingItems.length ? "[待验证] " : ""}${snap.goal || "(未命名任务)"}`, width, 2).map((l) => pen.muted(l)),
  ];

  if (st?.activeTool) {
    out.push("", pen.section("当前正在"), ...wrapPlainText(`⚙ ${st.activeTool}`, width, 2).map((l) => pen.fg("accent", l)));
  }
  if (st?.hostError) {
    out.push("", pen.strong("error", "异常说明"), ...wrapPlainText(st.hostError, width, 3).map((l) => pen.fg("error", l)));
  }
  if (qs.length > 0 && isCancelledUnanswered) {
    out.push("", pen.muted("中止前未答复的问题"));
    for (const q of qs.slice(0, 4)) out.push(...wrapPlainText(`  • ${q}`, width, 3).map((l) => pen.dim(l)));
  } else if (qs.length > 0 && isHistorical) {
    out.push("", pen.muted(isCoordNode ? "历史向总秘书确认（已答复）" : "历史确认问题（已答复）"));
    for (const q of qs.slice(0, 4)) out.push(...wrapPlainText(`  • ${q}`, width, 3).map((l) => pen.dim(l)));
  } else if (qs.length > 0 && isCoordNode) {
    out.push("", pen.strong("accent", "待总秘书确认"));
    for (const q of qs.slice(0, 4)) out.push(...wrapPlainText(`  ? ${q}`, width, 3));
  } else if (qs.length > 0) {
    out.push("", `${pen.strong("warning", "待你拍板")} ${pen.dim("(主会话答复)")}`);
    for (const q of qs.slice(0, 4)) out.push(...wrapPlainText(`  ? ${q}`, width, 3));
    if (node?.humanOptions?.length) {
      out.push(...wrapPlainText(`  选项: ${node.humanOptions.join(" / ")}`, width, 2).map((l) => pen.muted(l)));
    }
  }

  const calls = st?.calls ?? [];
  out.push("", pen.section(`最近活动 (${formatToolCallCountLabel(calls)})`));
  if (calls.length === 0) {
    out.push(pen.dim(rawStatus === "pending" ? "  排队等待上游交付" : "  暂无工具调用"));
  } else {
    for (const c of calls.slice(opts?.inDetail ? -12 : -6)) {
      const clk = formatLocalClock(c.timestamp);
      const line = `${clk ? `${pen.dim(clk)}  ` : ""}${describeToolCallPlain(c)}`;
      out.push(...wrapPlainText(line, width, 2));
    }
  }
  const artifacts = st?.envelope?.artifacts?.map((a) => a.path) ?? [];
  if (artifacts.length > 0) {
    out.push("", pen.section("产出文件"), ...artifacts.slice(-6).map((p) => pen.muted(`  • ${truncateDisplay(p, Math.max(8, width - 4))}`)));
  }
  if (st?.envelope?.deletedFiles?.length) {
    out.push("", pen.strong("warning", "删除文件"), ...st.envelope.deletedFiles.slice(-4).map((p) => pen.fg("warning", `  • ${truncateDisplay(p, Math.max(8, width - 4))}`)));
  }
  const summary = st?.envelope?.summary ?? st?.envelope?.feedbackForUpstream ?? node?.summary ?? st?.assistantText;
  if (summary) out.push("", pen.section("阶段小结"), ...wrapPlainText(summary, width, opts?.inDetail ? 8 : 4));
  return out;
}

export function buildTaskPreviewLines(
  item: FlowTaskEntry | undefined, rightW: number,
  opts?: { inDetail?: boolean; multiProject?: boolean; actions?: Actions; theme?: any },
): string[] {
  const pen = createUiPen(opts?.theme);
  const pendingItems = item?.pendingItems ?? [];
  const w = Math.max(16, rightW);
  if (!item || !item.snap) {
    return [
      pen.bold("暂无协作任务"),
      pen.dim("当前范围内还没有后台任务。"),
      "",
      pen.muted("在主对话中安排任务后，进度与时间线会实时显示在此处。"),
    ];
  }
  if (item.kind === "specialist") return buildSpecialistPreviewLines(item, w, opts);
  const snap = item.snap, coordOnlyWait = isCoordinatorOnlyWaiting(snap);
  const isWaiting = snap.status === "waiting_input";
  const waitingNodes = isWaiting ? (snap.graphSnapshot?.nodes ?? []).filter((n) => n.status === "waiting_input") : [];
  const userNodes = waitingNodes.filter((n) => !(n.escalationTarget === "coordinator" && !n.humanOptions?.length));
  const userQs = !isWaiting ? [] : waitingNodes.length > 0
    ? userNodes.flatMap((n) => n.questionsForUser ?? [])
    : (!coordOnlyWait ? (snap.stages.at(-1)?.envelope?.questionsForUser ?? []) : []);
  const userOpts = [...new Set(userNodes.flatMap((n) => n.humanOptions ?? []))];
  const coordQs = !isWaiting ? [] : waitingNodes.length > 0
    ? waitingNodes.filter((n) => n.escalationTarget === "coordinator" && !n.humanOptions?.length).flatMap((n) => n.questionsForUser ?? [])
    : (coordOnlyWait ? (snap.stages.at(-1)?.envelope?.questionsForUser ?? []) : []);
  const desc = describeFlowStatusAndAction({
    status: snap.status, coordinatorOnlyWaiting: coordOnlyWait,
    resumable: ["waiting_input", "interrupted", "failed"].includes(snap.status),
    rejectedAudit: snap.status === "completed" && snap.stages.at(-1)?.envelope?.verdict === "rejected",
    pendingVerification: pendingItems, questionsForUser: userQs.length > 0 ? userQs : coordQs,
    remoteOwnerPid: snap.remoteOwnerPid,
  });
  const dur = formatDurationChinese(snap.startedAt, snap.endedAt);
  const startClock = formatLocalDateTime(snap.startedAt);
  const updateAge = formatRelativeAge(snap.updatedAt ?? snap.endedAt ?? snap.startedAt);
  const silenceTag = formatSilenceHint(snap.updatedAt, snap.status);
  const metrics = summarizeSnapshotMetrics(snap);
  const cost = formatCostUsd(metrics.costUsd);
  const curStage = snap.stages.find((s) => s.stageId === snap.activeStageId) ?? snap.stages.at(-1);

  const timeLine = [
    dur ? `${snap.status === "running" ? "已运行" : "耗时"} ${dur}` : "",
    startClock ? `${startClock} 开始` : "",
    updateAge ? `更新于 ${updateAge}` : "",
  ].filter(Boolean).join(pen.sep);
  const metaLine = [
    item.projectLabel,
    `${metrics.executedCalls} 步`,
    ...(cost ? [cost] : []),
    ...(curStage?.modelLabel ? [curStage.modelLabel] : []),
  ].join(pen.sep);

  const out: string[] = [
    ...wrapPlainText(snap.goal || "(未填写目标)", w, 2).map((l) => pen.bold(l)),
    `${pen.fg(desc.color, desc.text)}${timeLine ? `${pen.dimSep}${pen.dim(timeLine)}` : ""}${silenceTag ? pen.dim(silenceTag) : ""}`,
    pen.dim(truncateDisplay(metaLine, w)),
  ];
  if (snap.remoteOwnerPid) {
    out.push(pen.fg("warning", truncateDisplay(`在另一窗口运行 · pid=${snap.remoteOwnerPid}（仅只读观察）`, w)));
  }

  if (curStage?.activeTool) {
    const roleLbl = friendlyRoleLabel(curStage.roleId, curStage.roleName);
    out.push("", pen.section("当前正在"), ...wrapPlainText(`⚙ ${roleLbl} · ${curStage.activeTool}`, w, 2).map((l) => pen.fg("accent", l)));
  }

  if (userQs.length > 0) {
    out.push("", `${pen.strong("warning", "待你拍板")} ${pen.dim("(主会话答复)")}`);
    for (const q of userQs.slice(0, 3)) out.push(...wrapPlainText(`  ? ${q}`, w, 3));
    if (userOpts.length > 0) out.push(...wrapPlainText(`  选项: ${userOpts.join(" / ")}`, w, 2).map((l) => pen.muted(l)));
  } else if (coordQs.length > 0) {
    out.push("", pen.strong("accent", "待总秘书确认"));
    for (const q of coordQs.slice(0, 3)) out.push(...wrapPlainText(`  ? ${q}`, w, 3));
  }

  if (pendingItems.length > 0) {
    out.push("", pen.strong("warning", `待验证项 (${pendingItems.length})`));
    for (const p of pendingItems.slice(0, opts?.inDetail ? 8 : 3)) out.push(...wrapPlainText(`  • ${p}`, w, 2).map((l) => pen.fg("warning", l)));
  }

  if (snap.reason && snap.status !== "waiting_input") {
    out.push("", pen.section("说明"), ...wrapPlainText(snap.reason, w, 3));
  }

  if (snap.stages.length > 0 || snap.roleChain.length > 0) {
    out.push("", pen.section("专员进度"));
    if (snap.stages.length > 0) {
      for (const s of snap.stages.slice(-(opts?.inDetail ? 8 : 4))) {
        const b = resolveSpecialistBadge(snap, s);
        const sDur = formatDurationChinese(s.startedAt, s.endedAt);
        const row = `  ${pen.fg(b.color, b.glyph)} ${friendlyRoleLabel(s.roleId, s.roleName)}  ${pen.fg(b.color, b.label)}${pen.dimSep}${pen.dim(formatToolCallCountLabel(s.calls))}${sDur ? `${pen.dimSep}${pen.dim(sDur)}` : ""}`;
        out.push(truncateDisplay(row, w));
      }
    } else {
      out.push(pen.muted(`  ${snap.roleChain.map((r) => friendlyRoleLabel(r)).join(" → ")}`));
    }
  }

  const recentCalls = snap.stages.flatMap((s) => s.calls.map((c) => ({ call: c })));
  if (recentCalls.length > 0) {
    out.push("", pen.section("最近活动"));
    for (const { call } of recentCalls.slice(-(opts?.inDetail ? 10 : 5)).reverse()) {
      const clk = formatLocalClock(call.timestamp);
      const line = `  ${clk ? `${pen.dim(clk)}  ` : ""}${describeToolCallPlain(call)}`;
      out.push(...wrapPlainText(line, w, 2));
    }
  } else if (snap.entries.length > 0) {
    out.push("", pen.section("最近活动"));
    for (const e of snap.entries.slice(-3).reverse()) {
      const clk = formatLocalClock(e.timestamp);
      out.push(...wrapPlainText(`  ${clk ? `${pen.dim(clk)}  ` : ""}${e.speaker}: ${e.text}`, w, 2));
    }
  }

  const artifacts = [...new Set(snap.stages.flatMap((s) => s.envelope?.artifacts?.map((a) => a.path) ?? []))];
  if (artifacts.length > 0) {
    out.push("", pen.section("产出文件"), ...artifacts.slice(-(opts?.inDetail ? 8 : 4)).map((p) => pen.muted(`  • ${truncateDisplay(p, Math.max(8, w - 4))}`)));
  }

  return out;
}

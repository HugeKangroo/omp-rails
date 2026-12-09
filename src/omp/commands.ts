import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { recordDiagnostic, runWithDiagnostic } from "../core/diagnostics.ts";
import { canRoleDispatch, isInternalRole } from "../core/policy.ts";
import { auditProjectKnowledge, formatKnowledgeAuditReport } from "../core/knowledge-audit.ts";
import { getReadOnlyIsolationMode } from "../core/sandbox.ts";
import { formatStageTranscriptPreview, listFlowTranscriptFiles } from "../core/transcript.ts";
import { auditDecisionTrail, formatDecisionTrail, getDecisionTrailPath } from "../flow/decision-trail.ts";
import { flowDrawerReader, runChangeCommand } from "./flow-actions.ts";
import { reconcileJobs } from "../jobs/runner.ts";
import { cloneRoleSpec, deleteCustomRole, discoverRoles, hasBuiltinRole, listUserVisibleRoles, scaffoldRoleFile, serializeRoleYaml } from "../roles/loader.ts";
import { describeFlowStatusAndAction } from "../ui/flow-graph-view.ts";
import { openFlowRoomOverlay } from "../ui/flow-room.ts";
import { roleDefinitions } from "../roles/role-files.ts";
import { studioRoleWrites, studioPackSettings } from "./studio-settings.ts";
import { openRoleEditor, openRoleStudioHome, roleGroupBadge, type RoleStudioDeps } from "../ui/role-studio.ts";
import { executeCancelFlow, executePauseFlow } from "./flow-control.ts";
import type { WorkspaceHub } from "./hub.ts";
import { defaultRoleId, type ManagedWorkspace } from "./workspace.ts";

const BUNDLED_SKILLS_DIR = path.resolve(import.meta.dir, "..", "..", "skills");
interface BundledSkillDoc { name: string; description: string; disableModelInvocation: boolean; body: string; filePath: string }

export function listBundledSkills(skillsDir = BUNDLED_SKILLS_DIR): BundledSkillDoc[] {
  if (!existsSync(skillsDir)) return [];
  const out: BundledSkillDoc[] = [];
  try {
    for (const ent of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const filePath = path.join(skillsDir, ent.name, "SKILL.md");
      if (!existsSync(filePath)) continue;
      const raw = readFileSync(filePath, "utf8");
      const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
      const meta = fm?.[1] ?? "", body = (fm?.[2] ?? raw).trim();
      const name = meta.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "") || ent.name;
      const description = meta.match(/^description:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "") || "";
      const disableModelInvocation = /^disable-model-invocation:\s*true\b/im.test(meta);
      out.push({ name, description, disableModelInvocation, body, filePath });
    }
  } catch (error) { recordDiagnostic("commands:skills", `Failed reading bundled skills from ${skillsDir}`, { error }); }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function sendInteractiveTurnMessage(pi: any, ws: ManagedWorkspace, ctx: any, customType: string, content: string): void {
  if (typeof pi?.sendMessage === "function") {
    pi.sendMessage(
      { customType, content, display: true },
      { triggerTurn: true, ...(ctx?.isIdle?.() === false ? { deliverAs: "followUp" } : {}) },
    );
    return;
  }
  ws.emitMessage(ctx, content);
}

const KNOWN_CREATE_FLAGS = new Set(["--project", "--readonly", "--overwrite"]), KNOWN_COPY_FLAGS = new Set(["--project", "--overwrite"]);
const splitHeadAndRest = (raw: string): { head: string; rest: string } => {
  const trimmed = raw.trim(), idx = trimmed.search(/\s/);
  return idx < 0 ? { head: trimmed, rest: "" } : { head: trimmed.slice(0, idx), rest: trimmed.slice(idx).trim() };
};

function detectHostModel(pi: any, ctx: any): { known: boolean; label: string | null } {
  const raw = ctx?.model ?? (typeof pi?.getModel === "function" ? pi.getModel() : undefined);
  if (raw && typeof raw === "object") {
    const id = typeof raw.id === "string" ? raw.id : typeof raw.name === "string" ? raw.name : "", provider = typeof raw.provider === "string" ? raw.provider : "";
    if (id) return { known: true, label: provider && !id.includes("/") ? `${provider}/${id}` : id };
  }
  if (typeof raw === "string" && raw.trim()) return { known: true, label: raw.trim() };
  return { known: Boolean(ctx?.hasUI === true || (ctx && "model" in ctx) || typeof pi?.getModel === "function"), label: null };
}

function routingSourceLabel(ws: ManagedWorkspace): { short: string; detail: string } {
  const src = ws.settingSources?.flowRoutingMode;
  if (src?.layer === "project") {
    const rel = src.filePath ? (path.relative(ws.cwd, src.filePath) || src.filePath) : ".omp/plugin-overrides.json";
    return { short: "[项目覆盖]", detail: `[项目覆盖: ${rel}]` };
  }
  if (src?.layer === "global") return { short: "[全局]", detail: "[全局]" };
  return { short: "[默认]", detail: "[默认]" };
}

const nextActionHint = (s: { status: string; resumable: boolean; questionsForUser?: string[]; remoteOwnerPid?: number | null; deliveryState?: "verified" | "pending_verification"; pendingVerification?: string[] }): string =>
  describeFlowStatusAndAction({
    status: s.status, resumable: s.resumable, questionsForUser: s.questionsForUser, remoteOwnerPid: s.remoteOwnerPid,
    pendingVerification: s.deliveryState === "pending_verification" ? (s.pendingVerification?.length ? s.pendingVerification : ["待验证"]) : [],
  }).nextAction;

function renderMultiProjectFlowStatus(hub: WorkspaceHub, primaryWs: ManagedWorkspace): string {
  hub.getMonitorTargets(primaryWs);
  const summaries = hub.getAllFlowSummaries().filter((s) => s.cwd === primaryWs.cwd);
  const lines = ["项目后台专员状态 (/flow status)"];
  for (const s of summaries) {
    const chain = s.roleChain.length > 0 ? s.roleChain.join(" → ") : "待命";
    const stageInfo = s.graphProgress ? ` · 节点 ${s.graphProgress.done}/${s.graphProgress.total}` : (s.roleChain.length > 0 ? ` · 阶段 ${s.currentIndex + 1}/${s.roleChain.length}` : "");
    const statusLabel = s.status === "completed" && s.deliveryState === "pending_verification" ? "completed (pending_verification)" : s.status;
    lines.push(`• ${s.cwd}${s.goal ? ` · ${s.goal}` : ""}｜${nextActionHint(s)}`);
    lines.push(`  状态: ${statusLabel}${s.resumable ? " (可续跑)" : ""}${s.remoteOwnerPid ? ` [另一窗口 pid=${s.remoteOwnerPid}]` : ""} · Flow: ${s.flowId ?? "无"} · 专员链: ${chain}${stageInfo}${s.updatedAt ? ` · 更新: ${s.updatedAt}` : ""}`);
    if (s.pendingVerification?.length) {
      const followTag = s.pendingFollowUp ? "[待跟进验收] " : "";
      lines.push(`  ${followTag}待验证项: ${s.pendingVerification.join("；")}（环境就绪后可在 /coord 说“继续验这个资产”发起关联复核）`);
    }
    if (s.mergedRef) lines.push(`  交付引用: ${s.mergedRef}${s.mergedCommitSha ? ` (${s.mergedCommitSha.slice(0, 12)})` : ""}`);
    if (s.reason) lines.push(`  说明: ${s.reason}`);
  }
  lines.push("提示: 派发、续跑或补验请敲 /coord 用自然语言吩咐总秘书 · 紧急停止敲 /flow cancel [flowId]");
  return lines.join("\n");
}

function renderCoordStatusCard(
  pi: any, hub: WorkspaceHub, ws: ManagedWorkspace, ctx: any,
): { uiText: string; cmdOutText: string } {
  const activeId = ws.getSessionRoleId(ctx);
  const visible = listUserVisibleRoles(ws.roles);
  const s = ws.settings;
  const targets = hub.getMonitorTargets(ws);
  const modelInfo = detectHostModel(pi, ctx);
  const uiProjects: string[] = [];
  const metaProjects: string[] = [];
  const summaryByCwd = new Map<string, ReturnType<WorkspaceHub["getAllFlowSummaries"]>[number]>();
  for (const item of hub.getAllFlowSummaries()) if (!summaryByCwd.has(item.cwd)) summaryByCwd.set(item.cwd, item);

  for (const t of targets) {
    const w = hub.getWorkspace(t.cwd, ctx);
    if (!w.store.isClosed()) runWithDiagnostic("commands:reconcile", "Reconcile jobs", () => reconcileJobs(w.store), w.cwd);
    const snap = hub.getEffectiveSnapshot(w);
    const summary = summaryByCwd.get(w.cwd);
    const pendingTag = summary?.deliveryState === "pending_verification" ? " [待验证]" : "";
    const jobs = !w.store.isClosed() ? w.store.listJobs() : [];
    const runningJobs = jobs.filter((j) => j.status === "running" || j.status === "cancelling").length;
    const remoteTag = snap.remoteOwnerPid ? ` · 另一窗口 pid=${snap.remoteOwnerPid}` : "";
    const flowDetail = snap.flowId ? `${snap.status}${pendingTag}${remoteTag} (${snap.roleChain.join(" → ")})${snap.goal ? ` · ${snap.goal}` : ""}` : snap.status;
    const trustTag = w.isTrusted ? "trusted" : "untrusted";
    uiProjects.push(`  - ${w.cwd} [${w.isTrusted ? "已信任" : "待信任"}] · 协作流=${flowDetail}${snap.updatedAt ? ` · 更新=${snap.updatedAt}` : ""} · 后台任务=${runningJobs}/${jobs.length}`);
    metaProjects.push(`- ${w.cwd} [${trustTag}] · flow=${snap.flowId ? `${snap.status}${pendingTag} (${snap.flowId}: ${snap.roleChain.join("→")})` : snap.status}${snap.remoteOwnerPid ? ` remotePid=${snap.remoteOwnerPid}` : ""} · jobs=${runningJobs}/${jobs.length}`);
  }

  const modeDesc = activeId === "coordinator" ? "总秘书运行中 (coordinator)" : activeId ? `前台覆写角色 (${activeId})` : "标准原生 OMP (off)";
  const effectiveDefault = defaultRoleId(ws.roles, s, ctx) ?? "off", supUi = s.supervisorEnabled ? `${s.supervisorModel} (${s.supervisorThinking})` : "已关闭";
  const brainLabel = s.brainModel?.trim() || "inherit", workerLabel = s.workerModel?.trim() || "inherit";
  const escThreshold = s.escalateToBrainAfterFailures ?? 2;
  const escUi = s.brainModel?.trim() && escThreshold > 0 ? `连续失败 ${escThreshold} 次自动升级大脑` : "未启用";
  const rSrc = routingSourceLabel(ws), packsUi = s.enabledPacks?.length ? s.enabledPacks.join(",") : "无(纯通用默认)";
  const roIso = getReadOnlyIsolationMode();
  const roIsoUi = roIso === "kernel_sandbox_exec" ? "kernel_sandbox_exec (macOS sandbox-exec)" : "post_turn_snapshot (快照兜底)";
  const limits = `flowMaxCostUsd=${s.flowMaxCostUsd}, flowMaxWallClockSec=${s.flowMaxWallClockSec}`;
  const runtime = `soloBlindCritiqueMode=${s.soloBlindCritiqueMode}, inheritSafeExtensions=${s.inheritSafeExtensions}, `
    + `supervisorInitialDelaySec=${s.supervisorInitialDelaySec}, showStatusBar=${s.showStatusBar}, escalateToBrainAfterFailures=${escThreshold}`;
  const uiText = [
    "SuperAgent 总控状态", `• 当前模式: ${modeDesc}`,
    ...(modelInfo.known ? [`• 当前模型: ${modelInfo.label ?? "未配置（请先执行 /login 登录或 /model 选择模型）"}`] : []),
    `• 双模型协作: 大脑=${brainLabel} · 执行=${workerLabel} · 卡壳升级=${escUi}`,
    `• 可用编制: ${visible.length} 个角色 (${visible.map((r) => r.id).join(", ")})`,
    `• 运行设置: 默认模式=${effectiveDefault} · 严格度=${s.rigor ?? "balanced"} · 督导=${supUi} · 最大返修=${s.flowMaxRepairRounds}轮 · 派单确认=${s.flowRoutingMode}${rSrc.detail} · 特化包=${packsUi}`,
    `• 预算护栏（费用或时间为 0 时不限）  ${limits}`,
    `• 盲审、继承与运行设置  ${runtime}`,
    `• 安全隔离: 只读专员=${roIsoUi}`,
    "• 当前项目:", ...uiProjects,
    "提示: /coord 开启总秘书 · /coord skill 显式思考技能 · /coord btw 不打断顺便问 · /coord trust 授权当前项目 · /role 配置专员 · /flow 监控/trail 审计",
  ].join("\n");
  const packsSummary = s.enabledPacks?.length ? s.enabledPacks.join(",") : "none";
  const settingsLine = `Settings: defaultRole=${effectiveDefault}, rigor=${s.rigor ?? "balanced"}, supervisorEnabled=${s.supervisorEnabled}, supervisorModel=${s.supervisorModel}, `
    + `supervisorThinking=${s.supervisorThinking}, flowMaxRepairRounds=${s.flowMaxRepairRounds}, `
    + `flowRoutingMode=${s.flowRoutingMode} (${ws.settingSources?.flowRoutingMode?.layer ?? "default"}), `
    + `brainModel=${brainLabel}, workerModel=${workerLabel}, escalateToBrainAfterFailures=${escThreshold}, `
    + `enabledPacks=${packsSummary}, readOnlyIsolation=${roIso}`;
  const cmdOutText = [
    uiText, `Active role: ${activeId ?? "off"}`, `Visible roles: ${visible.length} (${visible.map((r) => r.id).join(", ")})`,
    settingsLine, "Projects:", ...metaProjects,
  ].join("\n");
  return { uiText, cmdOutText };
}

export function registerEnhanceCommands(
  pi: any,
  hub: WorkspaceHub,
  options: { globalRolesDir: string; builtinRolesDir?: string; pluginLockPath?: string; onRoleChanged?: (sessionId: string) => void },
): void {
  const notifyRoleChanged = (ws: ManagedWorkspace, ctx: any): void => {
    options.onRoleChanged?.(ws.getSessionId(ctx));
  };
  let roleCompleteCache: { key: string; at: number; roles: Map<string, import("../core/types.ts").RoleSpec> } | null = null;
  const completeRoleIds = (prefix: string, extras: readonly string[] = []) => {
    try {
      const baseCwd = path.resolve(pi?.cwd ?? process.cwd()), curWs = hub.listWorkspaces().find((w) => w.cwd === baseCwd);
      const targetCwd = curWs?.cwd ?? baseCwd;
      const cacheKey = `${targetCwd}\0${curWs ? String(curWs.isTrusted) : ""}`;
      const now = Date.now();
      let roles: Map<string, import("../core/types.ts").RoleSpec>;
      if (roleCompleteCache && roleCompleteCache.key === cacheKey && now - roleCompleteCache.at < 2_000) {
        roles = roleCompleteCache.roles;
      } else {
        roles = discoverRoles({
          cwd: targetCwd,
          globalRolesDir: options.globalRolesDir,
          builtinRolesDir: options.builtinRolesDir,
          ...(curWs ? { isProjectTrusted: curWs.isTrusted } : {}),
        });
        roleCompleteCache = { key: cacheKey, at: now, roles };
      }
      const q = prefix.trim().toLowerCase();
      return [
        ...extras.map((v) => ({ value: v, label: v })),
        ...listUserVisibleRoles(roles).map((r) => ({ value: r.id, label: r.id, description: `[${r.source}] ${r.description || r.name}` })),
      ].filter((item) => !q || item.value.toLowerCase().startsWith(q));
    } catch { return []; }
  };

  pi.registerCommand("coord", {
    description: "开启或退出 SuperAgent 总秘书模式 (/coord, /coord off, /coord status, /coord audit, /coord skill, /coord btw, /coord trust).",
    getArgumentCompletions: (prefix: string) => {
      if (/^(?:trust|untrust)\s+/i.test(prefix)) {
        const head = prefix.match(/^(?:trust|untrust)\s+/i)![0];
        const q = prefix.slice(head.length).trim().toLowerCase();
        const baseCwd = path.resolve(pi?.cwd ?? process.cwd());
        const curWs = hub.listWorkspaces().find((w) => w.cwd === baseCwd) ?? hub.listWorkspaces()[0];
        return curWs && (!q || curWs.cwd.toLowerCase().includes(q))
          ? [{ value: `${head}${curWs.cwd}`, label: curWs.cwd, description: curWs.isTrusted ? "trusted" : "untrusted" }]
          : [];
      }
      if (/^skill\s+/i.test(prefix)) {
        const head = prefix.match(/^skill\s+/i)![0], q = prefix.slice(head.length).trim().toLowerCase();
        return [{ value: `${head}list`, label: "list", description: "列出全部显式思考技能" }, ...listBundledSkills().map((sk) => ({ value: `${head}${sk.name}`, label: sk.name, description: sk.description }))]
          .filter((item) => !q || item.label.toLowerCase().startsWith(q));
      }
      const q = prefix.trim().toLowerCase();
      const base = q ? ["on", "off", "status", "toggle", "audit", "trust ", "untrust ", "skill ", "btw "] : ["on", "off", "status", "toggle"];
      return base
        .filter((v) => !q || v.startsWith(q))
        .map((v) => ({ value: v, label: v.trim() }));
    },
    handler: async (args: string, ctx: any) => {
      try {
        const ws = hub.getWorkspace(ctx);
        ws.refresh(ctx);
        const { head, rest } = splitHeadAndRest(args);
        const sub = head.toLowerCase();
        if (sub === "status") {
          await ws.syncActiveRole(ctx);
          const { uiText, cmdOutText } = renderCoordStatusCard(pi, hub, ws, ctx);
          return ws.emitMessage(ctx, uiText, { cmdOutText });
        }
        if (sub === "audit") {
          const report = auditProjectKnowledge(ws.cwd);
          return ws.emitMessage(ctx, formatKnowledgeAuditReport(report));
        }
        if (sub === "skill") {
          const skills = listBundledSkills();
          const { head: skillNameRaw, rest: topic } = splitHeadAndRest(rest), skillName = skillNameRaw.toLowerCase();
          if (!skillName || skillName === "list") {
            const lines = [`显式思考技能 (${skills.length}, 全部显式触发/零默认污染):`, ...skills.map((sk) => `- ${sk.name}${sk.disableModelInvocation ? " [opt-in]" : ""} — ${sk.description}`), "用法: /coord skill <name> [topic]"];
            return ws.emitMessage(ctx, lines.join("\n"));
          }
          const matched = skills.find((sk) => sk.name.toLowerCase() === skillName);
          if (!matched) return ws.emitMessage(ctx, `未找到内置技能 "${skillNameRaw}"。可用技能: ${skills.map((sk) => sk.name).join(", ") || "无"}`);
          const prompt = [`[Explicit Opt-In Skill: ${matched.name}]`, matched.body, ...(topic ? ["", `Target / Topic: ${topic}`] : [])].join("\n");
          sendInteractiveTurnMessage(pi, ws, ctx, "omp-enhance-skill", prompt);
          return;
        }
        if (sub === "btw") {
          if (!rest) return ws.emitMessage(ctx, "用法: /coord btw <顺便问一句> — 通过主会话 followUp 发起单轮工具级只读侧问（硬拦截所有写操作与改流动作；如需独立侧栏上下文请用原生 /btw）。");
          const snap = hub.getEffectiveSnapshot(ws);
          const activeNote = snap.flowId && snap.status === "running"
            ? `Active Flow (READ-ONLY — do NOT pause, cancel, steer, revise, or re-dispatch): ${snap.flowId} [${snap.status}${snap.remoteOwnerPid ? ` · remote pid=${snap.remoteOwnerPid}` : ""}] · ${snap.goal}`
            : "Read-only side query — do NOT edit files, run mutating commands, or start/modify any Flow.";
          const prompt = ["[BTW · Non-Disruptive Side Query (tool-enforced read-only followUp)]", activeNote, `Question: ${rest}`, "Answer concisely and directly, then let any background work continue untouched."].join("\n");
          sendInteractiveTurnMessage(pi, ws, ctx, "omp-enhance-btw", prompt);
          return;
        }
        if (sub === "trust" || sub === "untrust") {
          const isTrust = sub === "trust", targetWs = isTrust ? hub.grantProjectTrust(rest || undefined, ws, ctx) : hub.revokeProjectTrust(rest || undefined, ws, ctx);
          await ws.syncActiveRole(ctx); hub.syncGlobalUi(ctx, ws);
          const uiText = isTrust ? `✓ 已信任项目目录: ${targetWs.cwd}（已启用项目级 .omp/* 角色与设置覆盖）` : `○ 已撤销项目目录信任: ${targetWs.cwd}（仅使用内置与全局角色及设置）`;
          return ws.emitMessage(ctx, uiText, { cmdOutText: `${uiText}\n${isTrust ? "Trusted" : "Untrusted"} project: ${targetWs.cwd}` });
        }
        const curRoleId = ws.getSessionRoleId(ctx);
        if (sub === "off" || (sub === "toggle" && curRoleId === "coordinator")) {
          await ws.applyActiveRole(null, ctx, true);
          notifyRoleChanged(ws, ctx);
          const uiText = "○ 已关闭总秘书模式，退回标准原生 OMP。";
          return ws.emitMessage(ctx, uiText, { cmdOutText: `${uiText}\nActive role: off` });
        }
        if (!sub || sub === "on" || sub === "toggle") {
          const coord = ws.roles.get("coordinator");
          if (!coord) return ws.emitMessage(ctx, '未找到内置角色 "coordinator"。');
          const modelInfo = detectHostModel(pi, ctx), noModelWarn = modelInfo.known && !modelInfo.label ? "（⚠ 当前尚未配置默认模型，请先在 OMP 中执行 /login 登录或 /model 选择模型后再发送需求）" : "";
          if (curRoleId === coord.id) {
            await ws.syncActiveRole(ctx);
            const uiText = noModelWarn ? `✓ 总秘书模式已在运行中${noModelWarn}（输入 /coord off 退回标准 OMP）。` : "✓ 总秘书模式已在运行中 — 直接用自然语言吩咐任务即可（输入 /coord off 退回标准 OMP）。";
            return ws.emitMessage(ctx, uiText, { cmdOutText: `${uiText}\nActive role: ${coord.id} [${coord.source}]` });
          }
          await ws.applyActiveRole(coord.id, ctx, true);
          notifyRoleChanged(ws, ctx);
          const manualNote = ws.settings.flowRoutingMode === "manual" ? `；注意：当前派单模式为 manual${routingSourceLabel(ws).detail}，不会自动派发后台专员` : "，方案确认后自动派发后台专员";
          const uiText = noModelWarn ? `✓ 总秘书模式已开启${noModelWarn}（输入 /coord off 退回标准 OMP）。` : `✓ 总秘书模式已开启 — 直接用自然语言描述需求${manualNote}（输入 /coord off 退回标准 OMP）。`;
          return ws.emitMessage(ctx, uiText, { cmdOutText: `${uiText}\nActive role: ${coord.id} [${coord.source}]` });
        }
        return ws.emitMessage(ctx, "用法: /coord | /coord off | /coord status | /coord audit | /coord skill [list|<name> [topic]] | /coord btw <question> | /coord trust | /coord untrust");
      } catch (err) {
        hub.getWorkspace(ctx).emitMessage(ctx, err instanceof Error ? err.message : String(err));
      }
    },
  });

  pi.registerCommand("role", {
    description: "打开专员配置工作台 (/role)，或创建、拷贝、删除、查看角色编制.",
    getArgumentCompletions: (prefix: string) => {
      if (/^(?:show|edit|copy)\s+/i.test(prefix)) {
        const head = prefix.match(/^(?:show|edit|copy)\s+/i)![0];
        const rest = prefix.slice(head.length);
        if (rest.includes(" ")) return [];
        return completeRoleIds(rest).map((c) => ({ ...c, value: `${head}${c.value}` }));
      }
      if (/^delete\s+/i.test(prefix)) {
        const head = prefix.match(/^delete\s+/i)![0];
        return completeRoleIds(prefix.slice(head.length))
          .filter((c) => !hasBuiltinRole(c.value, options.builtinRolesDir))
          .map((c) => ({ ...c, value: `${head}${c.value}` }));
      }
      return completeRoleIds(prefix, ["off", "list", "studio", "edit ", "copy ", "delete ", "show ", "create "]);
    },
    handler: async (args: string, ctx: any) => {
      try {
        const ws = hub.getWorkspace(ctx);
        ws.refresh(ctx);
        const studioDeps = (): RoleStudioDeps => ({
          writes: studioRoleWrites, packs: studioPackSettings(ws, ctx, options.pluginLockPath),
          cwd: ws.cwd, get globalRolesDir() { return ws.globalRolesDir; }, builtinRolesDir: ws.builtinRolesDir, pi, ctx,
          get isProjectTrusted() { return ws.isTrusted; },
          getRoles: () => ws.roles, refreshRoles: () => ws.refresh(ctx), getSettings: () => ws.settings,
          getActiveRoleId: () => ws.getSessionRoleId(ctx), activateRole: async (id) => { notifyRoleChanged(ws, ctx); await ws.applyActiveRole(id, ctx, true); },
          syncActiveRole: () => ws.syncActiveRole(ctx),
        });
        const { head, rest } = splitHeadAndRest(args), trimmed = args.trim();
        if (ctx?.hasUI && (!trimmed || head === "studio")) return await openRoleStudioHome(studioDeps());
        if (head === "edit") {
          if (!ctx?.hasUI) return ws.emitMessage(ctx, "Interactive UI required for /role edit.");
          const candidate = rest ? ws.roles.get(rest) : undefined;
          if (rest && (rest === "supervisor" || isInternalRole(candidate))) {
            return ws.emitMessage(ctx, '角色 "supervisor" 为内部督导组件，请在 /settings → Plugins → omp-enhance（调节 rigor）或 .omp/plugin-overrides.json 中配置。');
          }
          return await (candidate ? openRoleEditor(rest, studioDeps()) : openRoleStudioHome(studioDeps()));
        }
        if (!trimmed || head === "list") {
          const activeId = ws.getSessionRoleId(ctx), visible = listUserVisibleRoles(ws.roles);
          const packsNote = ws.settings.enabledPacks?.length ? ` · 已启特化包: ${ws.settings.enabledPacks.join(", ")}` : " · 默认池: 纯通用底座";
          const lines = [`专员与总控编制 (${visible.length}) · 当前前台: ${activeId ?? "off"}${packsNote}`];
          for (const r of visible) lines.push(`${activeId === r.id ? "*" : " "} ${r.id} ${roleGroupBadge(r, ws.builtinRolesDir)} [${r.source}]${r.model ? ` (${r.model})` : ""} — ${r.description || r.name}`.trimEnd());
          return ws.emitMessage(ctx, lines.join("\n"));
        }
        if (head === "show") {
          const r = ws.roles.get(rest);
          if (rest === "supervisor" || (r && isInternalRole(r))) {
            return ws.emitMessage(ctx, '角色 "supervisor" 为内部督导组件，不可直接查看或激活；请在 /settings → Plugins → omp-enhance（调节 rigor）或 .omp/plugin-overrides.json 中配置。');
          }
          if (!r) return ws.emitMessage(ctx, `Unknown role "${rest}".`);
          return ws.emitMessage(ctx, `# Role: ${r.id} [${r.source}] (${r.filePath})\n${serializeRoleYaml(r).trimEnd()}`);
        }
        if (head === "create") {
          const tokens = rest.split(/\s+/).filter(Boolean), flags = new Set(tokens.filter((t) => KNOWN_CREATE_FLAGS.has(t)));
          const [roleId, ...desc] = tokens.filter((t) => !KNOWN_CREATE_FLAGS.has(t));
          if (!roleId || desc.length === 0) return ws.emitMessage(ctx, "Usage: /role create <id> [--project] [--readonly] <description>");
          if (roleId === "supervisor") return ws.emitMessage(ctx, 'Role id "supervisor" is reserved for the internal supervisor.');
          try {
            const targetDir = flags.has("--project") ? path.join(ws.cwd, ".omp", "roles") : ws.globalRolesDir;
            const guard = studioRoleWrites.bindRoleWrite(studioDeps(), flags.has("--project") ? "project" : "global");
            const created = scaffoldRoleFile({
              id: roleId, description: desc.join(" "), targetDir, globalRolesDir: ws.globalRolesDir,
              readOnly: flags.has("--readonly"), overwrite: flags.has("--overwrite"), guard,
            });
            ws.refresh(ctx);
            const untrustedWarn = flags.has("--project") && !ws.isTrusted
              ? `\n⚠ 当前项目目录尚未信任，项目级角色暂未生效；请先执行 /coord trust ${ws.cwd}。` : "";
            return ws.emitMessage(ctx, `Created role "${created.role.id}" [${created.source}] at ${created.filePath}${untrustedWarn}`);
          } catch (err) { return ws.emitMessage(ctx, err instanceof Error ? err.message : String(err)); }
        }
        if (head === "copy") {
          const tokens = rest.split(/\s+/).filter(Boolean), flags = new Set(tokens.filter((t) => KNOWN_COPY_FLAGS.has(t)));
          const [srcId, newId, ...desc] = tokens.filter((t) => !KNOWN_COPY_FLAGS.has(t));
          if (!srcId || !newId) return ws.emitMessage(ctx, "Usage: /role copy <sourceId> <newId> [--project] [description]");
          const srcRole = ws.roles.get(srcId);
          if (!srcRole || isInternalRole(srcRole)) return ws.emitMessage(ctx, `Unknown source role "${srcId}".`);
          try {
            const targetDir = flags.has("--project") ? path.join(ws.cwd, ".omp", "roles") : ws.globalRolesDir;
            const guard = studioRoleWrites.bindRoleWrite(studioDeps(), flags.has("--project") ? "project" : "global", srcRole);
            const cloned = cloneRoleSpec({
              sourceRole: srcRole, newId, description: desc.join(" "), targetDir, globalRolesDir: ws.globalRolesDir,
              overwrite: flags.has("--overwrite"), guard,
            });
            ws.refresh(ctx);
            const untrustedWarn = flags.has("--project") && !ws.isTrusted
              ? `\n⚠ 当前项目目录尚未信任，项目级角色暂未生效；请先执行 /coord trust ${ws.cwd}。` : "";
            return ws.emitMessage(ctx, `Copied "${srcId}" to "${cloned.role.id}" [${cloned.source}] at ${cloned.filePath}${untrustedWarn}`);
          } catch (err) { return ws.emitMessage(ctx, err instanceof Error ? err.message : String(err)); }
        }
        if (head === "delete") {
          const toks = rest.split(/\s+/).filter(Boolean);
          const delScope: "project" | "global" | undefined = toks.includes("--project") ? "project" : toks.includes("--global") ? "global" : undefined;
          const delId = toks.find((t) => !t.startsWith("--")) ?? "";
          if (!delId) return ws.emitMessage(ctx, "Usage: /role delete [--project|--global] <customRoleId>");
          try {
            const role = ws.roles.get(delId);
            const local = path.join(ws.cwd, ".omp", "roles");
            const scope = delScope ?? (roleDefinitions(local, delId).length ? "project" : "global");
            const guard = studioRoleWrites.bindRoleWrite(studioDeps(), scope, role);
            const removed = deleteCustomRole({
              id: delId, cwd: ws.cwd, globalRolesDir: ws.globalRolesDir, builtinRolesDir: ws.builtinRolesDir, scope, guard,
            });
            ws.refresh(ctx); await ws.syncActiveRole(ctx);
            const fb = ws.roles.get(delId);
            return ws.emitMessage(ctx, `Deleted custom role "${delId}" (${removed.join(", ")})${fb ? `; now using [${fb.source}]` : ""}.`);
          } catch (err) { return ws.emitMessage(ctx, err instanceof Error ? err.message : String(err)); }
        }
        if (head === "off") {
          notifyRoleChanged(ws, ctx);
          await ws.applyActiveRole(null, ctx, true);
          const uiText = "○ 已关闭总秘书模式，退回标准原生 OMP。";
          return ws.emitMessage(ctx, uiText, { cmdOutText: `${uiText}\nActive role: off` });
        }

        const rawTokens = trimmed.split(/\s+/).filter(Boolean), forceForeground = rawTokens.includes("--foreground");
        const roleIdToken = rawTokens.find((t) => t !== "--foreground") ?? "", role = ws.roles.get(roleIdToken);
        if (roleIdToken === "supervisor" || (role && isInternalRole(role))) {
          return ws.emitMessage(ctx, '角色 "supervisor" 为内部督导组件，不可直接激活；请在 /settings → Plugins → omp-enhance（调节 rigor）或 .omp/plugin-overrides.json 中配置。');
        }
        if (!role) return ws.emitMessage(ctx, `Unknown role "${roleIdToken}". Use /role list.`);

        if (!canRoleDispatch(role) && !forceForeground) {
          if (ctx?.hasUI && typeof ctx?.ui?.select === "function") return await openRoleEditor(role.id, studioDeps());
          return ws.emitMessage(ctx, [`# Role: ${role.id} [${role.source}] — ${role.description || role.name}`, `模型=${role.model ?? "inherit"} · 推理=${role.thinking ?? "inherit"}`, "提示: 后台专员由 /coord 总秘书自动调度，不会接管当前前台会话；如需定制模型请在 /role 面板配置。"].join("\n"));
        }
        notifyRoleChanged(ws, ctx);
        await ws.applyActiveRole(role.id, ctx, true);
        if (canRoleDispatch(role)) {
          const manualNote = ws.settings.flowRoutingMode === "manual"
            ? `；注意：当前派单模式为 manual${routingSourceLabel(ws).detail}，不会自动派发后台专员`
            : "，方案确认后自动派发后台专员";
          const uiText = `✓ 总秘书模式已开启 — 直接用自然语言描述需求${manualNote}（输入 /coord off 退回标准 OMP）。`;
          return ws.emitMessage(ctx, uiText, { cmdOutText: `${uiText}\nActive role: ${role.id} [${role.source}]` });
        }
        ws.emitMessage(ctx, `Active role: ${role.id} [${role.source}]`);
      } catch (err) { hub.getWorkspace(ctx).emitMessage(ctx, err instanceof Error ? err.message : String(err)); }
    },
  });

  pi.registerCommand("flow", {
    description: "打开全屏任务台 (/flow)、查看进度 (/flow status)、暂停 (/flow pause)、变更对比 (/flow diff)、确认应用或撤回 (/flow apply、/flow undo)、专员日志 (/flow logs)、审计轨迹 (/flow trail) 或紧急停止 (/flow cancel).",
    getArgumentCompletions: (prefix: string) => {
      if (/^(?:pause|cancel|trail|diff|apply|undo|logs)\s+/i.test(prefix)) {
        const head = prefix.match(/^(?:pause|cancel|trail|diff|apply|undo|logs)\s+/i)![0], q = prefix.slice(head.length).trim().toLowerCase();
        const isCancel = /^cancel\s+/i.test(head), isPause = /^pause\s+/i.test(head);
        return hub.getAllFlowSummaries()
          .filter((s) => (isPause ? s.status === "running" : (!isCancel || s.status === "running" || s.resumable)) && s.flowId && (!q || s.flowId.toLowerCase().startsWith(q)))
          .map((s) => ({ value: `${head}${s.flowId}`, label: s.flowId!, description: `${s.cwd} [${s.status}]` }));
      }
      const q = prefix.trim().toLowerCase();
      const base = q ? ["status", "pause", "cancel", "diff", "apply", "undo", "logs", "trail"] : ["status", "cancel"];
      return base.filter((v) => !q || v.startsWith(q)).map((v) => ({ value: v, label: v }));
    },
    handler: async (args: string, ctx: any) => {
      try {
        const ws = hub.getWorkspace(ctx); ws.refresh(ctx);
        const { head: first, rest: restRaw } = splitHeadAndRest(args);
        if (!first || first === "hub" || first === "room" || first === "monitor") {
          return ctx?.hasUI ? openFlowRoomOverlay({ ctx, getTargets: () => hub.getMonitorTargets(ws), getActions: flowDrawerReader(hub, ws, ctx) }) : ws.emitMessage(ctx, renderMultiProjectFlowStatus(hub, ws));
        }
        if (first === "status") return ws.emitMessage(ctx, renderMultiProjectFlowStatus(hub, ws));
        if (first === "diff" || first === "apply" || first === "undo") {
          return ws.emitMessage(ctx, await runChangeCommand(hub, ws, ctx, first, restRaw.trim() || undefined));
        }
        if (first === "logs" || first === "transcript") {
          const parts = restRaw.split(/\s+/).filter(Boolean);
          const reqId = parts[0], stageFilter = parts[1];
          const localId = ws.room.getSnapshot().flowId || (!ws.store.isClosed() ? ws.store.listFlowCheckpoints(1)[0]?.flowId : undefined);
          const targetId = reqId || localId;
          const targetWs = reqId ? (hub.findWorkspaceByFlowId(reqId, ctx) ?? ws) : ws;
          if (!targetId) return ws.emitMessage(ctx, "当前受管项目暂无可查看的专员对话记录。");
          const files = listFlowTranscriptFiles(targetWs.cwd, targetId).filter((f) => !stageFilter || f.includes(stageFilter));
          if (files.length === 0) return ws.emitMessage(ctx, `未找到 Flow "${targetId}" 的落盘专员对话记录 (.omp-enhance/transcripts/)。`);
          const rendered = files.flatMap((f) => [`# ${f}`, ...formatStageTranscriptPreview(targetWs.cwd, f, 30), ""]);
          return ws.emitMessage(ctx, rendered.join("\n").trim());
        }
        if (first === "trail") {
          const reqId = restRaw.trim() || undefined;
          const localId = ws.room.getSnapshot().flowId || (!ws.store.isClosed() ? ws.store.listFlowCheckpoints(1)[0]?.flowId : undefined);
          let targetId = reqId || localId;
          let targetWs = ws;
          if (reqId) {
            targetWs = hub.findWorkspaceByFlowId(reqId, ctx)
              ?? hub.hydrateTrackedWorkspaces(ws, ctx).find((w) => existsSync(getDecisionTrailPath(w.cwd, reqId)))
              ?? ws;
          } else if (!targetId) {
            const anySummary = hub.getAllFlowSummaries().find((s) => s.flowId);
            if (anySummary?.flowId) { targetId = anySummary.flowId; targetWs = hub.getWorkspace(anySummary.cwd, ctx); }
          }
          if (!targetId) return ws.emitMessage(ctx, "当前受管项目暂无可审计的协作 Flow 轨迹。");
          const audit = auditDecisionTrail(targetWs.cwd, targetId, targetWs.store);
          return ws.emitMessage(ctx, `Project: ${targetWs.cwd} · Flow: ${targetId}\n${formatDecisionTrail(audit)}`);
        }
        if (first === "pause") {
          const res = await executePauseFlow(hub, ws, { flowId: restRaw || undefined, message: "Paused via /flow pause" }, ctx);
          return ws.emitMessage(ctx, res.paused ? `⏸ 已暂停项目 ${res.cwd} 的协作 Flow (${res.flowId ?? "flow"})（按 F5 或在 /flow 中按 r/F5 可续跑）。` : (res.reason ?? "当前没有正在运行的协作 Flow。"));
        }
        if (first === "cancel" || first === "stop") {
          const res = await executeCancelFlow(hub, ws, { flowId: restRaw || undefined }, ctx);
          return ws.emitMessage(ctx, res.cancelled ? `已中止项目 ${res.cwd} 的协作 Flow (${res.flowId ?? "flow"})。` : (res.reason ?? "当前没有正在运行的协作 Flow。"));
        }
        return ws.emitMessage(ctx, "用法: /flow | /flow status | /flow pause [flowId] | /flow diff [flowId] | /flow apply [flowId] | /flow undo [flowId] | /flow logs [flowId] | /flow trail [flowId] | /flow cancel [flowId]");
      } catch (err) { hub.getWorkspace(ctx).emitMessage(ctx, err instanceof Error ? err.message : String(err)); }
    },
  });
}

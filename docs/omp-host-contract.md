# OMP 宿主能力边界真源（`omp >= 19.8.14`）

本文档定义 **Oh My Pi（OMP）宿主原生能力** 与 **`omp-rails` 插件** 的职责边界，所有条目均以已安装的 `omp/19.8.14` 运行时与上游源码核实结果为准。

- [开发规范](../AGENTS.md) · [使用说明](../README.md) · [运行架构](architecture.md) · [OMP 推荐配置](omp-recommended-config.md) · [架构演进规划](plan-agent-flow-workflowz-2026-12-29.md)

## 核心定位：交互式 OMP 的衍生 + 加强

用户已经在按 OMP 自己的权限、配置、模型角色与工具生态运行。`omp-rails` **不是**独立重建的第二套 Agent 框架、通用权限引擎或 Shell 解析器，而是贴在交互式 OMP 之上的极薄质量与安全增强层。

---

## 1. OMP 原生已接管的地盘（插件禁止再造）

| 能力域 | OMP 原生机制（`omp/19.8.14` 实测） | `omp-rails` 约束 |
| --- | --- | --- |
| **通用工具权限与审批 UI** | `ExtensionToolWrapper.execute` + 工具声明 `approval(args)`（`read` / `write` / `exec` + `allow` / `deny` / `prompt`）+ `formatApprovalDetails(args)` + `tools.approvalMode` + `tools.approval.<tool>` + `tools.restrictedFolders` + 原生停靠审批栏（支持拒绝并附纠偏说明） | 禁止在插件层重建通用权限模型或通用确认框架；插件注册的 4 个工具必须声明准确的 `approval` 级别与详情摘要，顺从用户既有的 OMP 权限设置；通用安全规则沉淀在 [OMP 推荐配置](omp-recommended-config.md) 并由 `/audit` 做只读基线检查。 |
| **Shell 命令准入与危险命令拦截** | Rust 内置 `crates/shell` + `bash.patterns`（逐段匹配，`deny` 在 `yolo` 下仍强制生效，支持 `prompt` / 路径作用域）+ 内置 critical pattern 检测 + `bash.gitGuard` + `bashInterceptor.patterns`（`cat`/`grep`/`find`/`sed -i`/`echo >` 路由至专用工具）+ `toolInterceptor.rules`（防 `eval` 绕过） | **禁止在插件中维护手写 JS Shell 词法解析器、通用命令白名单、灾难命令正则表或 `git push` 自定义弹窗**。主会话与子会话共同继承 `pi.pi.settings` 中的 OMP 原生权限与拦截规则。 |
| **模型角色选择、重试与思考上限** | `/model` 原生选择器（`modelTags` + `modelRoles`，终端与 Tern 统一支持项目/全局作用域）+ `AgentSession.retry`（指数退避处理 `429`/`5xx`/瞬时断网）+ `task.capEffortAtParent` | 插件仅幂等补全 `rails-brain` / `rails-worker` 标签并动态查询 `getModelRole`（不硬编码角色白名单，不再在 `package.json` 维护模型下拉项）；单模型瞬时波动交给 OMP 原生 `retry`，插件仅保留跨角色模型回退与全模型不可用时的非破坏性断点暂停。 |
| **子代理身份、监控、资源与实时通信** | `ctx.agent`（`{ kind: "main" \| "sub", id, name, depth, parentId? }`）、`ctx.startAgent`（Agent Hub `Alt+A` + `onMessage` 实时纠偏通道）、`pi.pi.subagentLspWritethroughSettings`（遵循 `task.enableLsp`）、`before_subagent_spawn` | 身份判定优先使用 `ctx.agent.kind`；监控、日志、取消与中途 `steer` 100% 复用原生 `ctx.startAgent`（含 `onMessage` → `childSession.steer`/`followUp`）；并行子会话遵循 `subagentLspWritethroughSettings` 并按模式/挂载收口 LSP 与 MCP，不重造 TUI。 |
| **长期记忆、上下文计量、压缩与技能管理** | `mnemopi` / `sharpshooter` / `autolearn` / `MEMORY_OFF_SETTINGS` / `statusLine.contextLine` / `compaction.supersedeReads` / `read.summarize` / `manage_skill` | 后台子会话复用 `pi.pi.MEMORY_OFF_SETTINGS` 关闭记忆与自动学习（隔离副本同时清空 `workspace.additionalDirectories`），保持主会话为唯一沉淀出口；插件不再在主会话维护自建 `[context: ...]` 计数器，空闲回合对 OMP 消息流零侵入。 |
| **原生 Handoff、URI 寻址与 `eval` `workflowz` 编排底座** | `local://<name>`（持久化会话落盘 `<sessionArtifactsDir>/local/`，子会话经 `adoptArtifactManager` 跨隔离目录零拷贝共享）+ `agent://<id>`（含 `/key/index` JSON 路径）+ `eval` `output(*ids, { format, query, offset, limit })` / `agent()` / `workpool()` / `judgeBatch()` / `%load` + `history://<id>?detail=brief&budget=...&turns=...`（及 `archive.transcript`）+ `YieldTool`（增量分段 `yield` + JTD/JSON `output` schema + `finalizeSubprocessOutput`）+ `read` 原生 `:start-end` / `:raw` / 代码声明大纲 / `?q=<jq>` + 会话内 `propose` / `/prewalk` / `checkpoint`+`rewind` / `/handoff`（注：实测 `ctx.startAgent` 仅为 Agent Hub UI/消息句柄，不自动发布 `agent://<id>` 输出槽） | 已统一收敛至 OMP 原生 `local://rails/<runId>/` + `YieldTool`（结构化盲审与 `replan`）+ `agent://` + `history://`（不再维护自造报告目录与正则裁决解析器）；插件仅薄补只读活契约 `contract.md`、未截断脱敏客观回执 `.receipts.jsonl` 与 `ui-verify/` 视觉归档。 |

---

## 2. OMP 演进中的能力（插件冻结扩张、持续跟踪）

| 能力域 | `omp/19.8.14` 现状与实测缺口 | `omp-rails` 当前策略 |
| --- | --- | --- |
| **底层工作区隔离（`ovnfs` + `crates/iso` + `task.isolation`）** | OMP 已在 `isolation.backend: "auto"` + `ovnfs.path` 下原生集成 `ovnfs` 与 `crates/iso` PAL，但：① `omp/19.8.14` 尚未通过 `pi.pi` 向扩展暴露 `ovnfsWorkspace` / `crates/iso` API；② `task/worktree.ts` 仍强依赖 Git 仓库且不支持 DAG 多父节点合并；③ `task.isolation.apply` 无写前指纹备份/一键撤回与受保护文件预览确认闭环。 | 已整体移除自研 `native-cow`/`cow-manifest`/`cow-merge` 与手写 `cp -cRP` OS CoW 克隆栈：插件遵循 OMP 的 `isolation.backend` 与 `ovnfs.path`（兜底 `~/.local/bin/ovnfs`），首选通过极薄 `ovnfs-iso.ts` 复用 `ovnfs`（Git/非 Git/`scopeDir` 全覆盖、毫秒级隔离、自动带入 `.env`/`.venv`/`node_modules`），未装 `ovnfs` 时 Git 仓回退极薄私有 worktree；待 OMP 经 `pi.pi` 暴露隔离原语后再直接替换该薄层。 |
| **原生子代理并发、主会话工具分层与提示词治理（`task` / `eval` / `isReadOnlyAgent` / `before_agent_start`）** | 原生 `task` 支持 batch 并发与 `before_subagent_spawn`，但不自带零历史盲审、受保护文件隔离预览与写前指纹撤回闭环；`pi.pi.discoverAgents`、`pi.pi.isReadOnlyAgent`、`SPECIAL_TOOL_NAMES`、`HIDDEN_TOOLS` 与 `pi.getAllTools()` 提供工具与专员能力分类真源；OMP 原生主提示词含手敲 `ovnfs`、`# Delegation`、`⁂ Workflow` 与 `<critical>` 直推段，与协调主会话正面冲突。 | `mode` 提供 3 项直白选项：`rails`（默认，兼容旧 `assist`）、`native_prompt`（100% 保留 OMP 原生系统提示词不改一字 + 启用 Rails 工具与护栏）、`off`（纯原生 OMP），内部保留 `strict_coordinator` 作测试接口。`rails` 在 `before_agent_start` 通过 `reconcileHostSystemPrompt` 保留 OMP 宿主底座、原地折叠冲突的主会话语气（`# Tone`）与直做/无条件推进段并附极简 `<omp-rails-playbook>`（由 `check:omp` 机械守卫锚点）；主会话复用 OMP 原生分类保留本地具体文件 `read`、宿主元工具、`dag_*`、纯本地 Git `bash` 与只读 `task(scout)`，将全仓与联网搜索（`glob`/`find`/`grep`/`ast_grep`/`web_search`）、目录与远程网页/PDF 读取 `read(目录|http/https)` 归口 `scout`（深度多源调研走 `dag_run`），可写/执行/MCP 统一路由 `dag_run`。Worker 子会话完整继承 OMP 原生工作流不裁剪。 |

---

## 3. `omp-rails` 专注做稳的 4 项极薄核心

凡不属于以下 4 项的新增代码，默认视为越界：

1. **零历史独立盲审与确定性 `fastVerify` 闭环**：在干净封存快照中执行机械校验、反例证伪核查与收敛感知返修（弥补 OMP `advisor` 共享主上下文的盲区）。
2. **受保护治理文件硬边界与分层确认**：对 `AGENTS.md`、`CLAUDE.md`、`SPEC.md`、`docs/SPEC.md`、`docs/spec/**`、`.omp/agents/**`、`.omp/skills/**`、`.omp/flows/**`、`.omp/workflowz/**`（兼容 `.omp/workflows/**`）、`.omp/model-instructions/**`、`.omp/plugin-overrides.json` 及项目 `requireApproval`（含软链）禁止直写，强制经 `dag_run` 隔离修改与独立盲审（弥补 `tools.restrictedFolders` 仅支持目录且阻断只读的缺口）；未授权夹带在后台校验驳回返修，仅三类确定性物理红线（可执行/指令配置与自定义 `requireApproval`、越界或规则别名软链、超限不可撤回文件）须经 `dag_apply(preview)` 并在真人回合弹出确定性事实确认框（唤醒回合禁调 `apply`、零 LLM 自写 `summary`），普通 `applyMode="confirm"` 对话确认后零二次弹窗，其余明确计划改动经盲审后自动写回并披露规则变化。
3. **写前指纹备份、基线漂移阻断与一键撤回**：写回前完整备份原件指纹、写后校验一致性、活跃任务期间保护内部状态与主仓基线、随时支持一键安全撤回。
4. **一次性不可逆外部操作防重放账本**：对 `mode="action"` 且 `retryable: false` 的不可逆外部变更追踪三态生命周期，仅在断流/崩溃丢回执（`inFlight`/`unmatched`）或 Agent 显式上报已发请求超时不明时暂停并携带实际中断调用/目标交由对话单通道核实（`confirmed_done` 直接标完成不重跑、`retry_once` 重跑一次，废除对话后再弹 `ctx.ui.select` 的双重确认）；常规退出码、普通 `need_decision` 与 `write` 步骤不触发误锁。

---

## 4. 协作 Agent 开发准入闸门

在 `omp-rails` 中新增任何 `tool_call` 拦截逻辑、命令解析代码、确认弹窗、设置项或子会话包装前，必须先完成三问自查：

1. **查 `omp config list` 与本文第 1 节**：OMP 原生是否已有对应配置、工具审批或拦截器？（有 → 写进 [OMP 推荐配置](omp-recommended-config.md) 或 `/audit` 只读检查，严禁在 `src/` 重复实现。）
2. **核对第 3 节 4 项核心**：该改动是否直接服务于盲审、受保护文件、写前备份撤回或一次性外部防重放？（否 → 停止并先与负责人确认。）
3. **验证宿主协议复用**：能否直接复用 `approval(args)`、`formatApprovalDetails`、`ctx.agent`、`pi.pi.settings` 或 `/model` 角色，而不是手写旁路？
4. **持续监控上游变动**：本地升级 OMP 后跑 `bun run check:omp -- --notes` 核验 34 项宿主 API、`pi.pi` 全量导出、`BUNDLED_AGENTS` 与 7/7 提示词锚点；上游新版本与源码变动由 `bun run watch:omp` 及 `.github/workflows/watch-omp-upstream.yml`（每日自动拉取最新 `omp-linux-x64` 实跑 `check:omp` 并去重开/更新 `omp-upstream` 跟踪 Issue）持续守卫；用户侧升级 OMP 导致锚点失效时由 `detectHostPromptAnchorDrift` 自动安全降级并通过一次性提示与 `/audit` 暴露诊断。

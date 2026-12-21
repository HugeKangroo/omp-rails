# OMP 宿主能力边界真源（`omp >= 19.8.6`）

本文档定义 **Oh My Pi（OMP）宿主原生能力** 与 **`omp-rails` 插件** 的职责边界，所有条目均以已安装的 `omp/19.8.6` 运行时与上游源码核实结果为准。

- [开发规范](../AGENTS.md) · [使用说明](../README.md) · [运行架构](architecture.md) · [OMP 推荐配置](omp-recommended-config.md)

## 核心定位：交互式 OMP 的衍生 + 加强

用户已经在按 OMP 自己的权限、配置、模型角色与工具生态运行。`omp-rails` **不是**独立重建的第二套 Agent 框架、通用权限引擎或 Shell 解析器，而是贴在交互式 OMP 之上的极薄质量与安全增强层。

---

## 1. OMP 原生已接管的地盘（插件禁止再造）

| 能力域 | OMP 原生机制（`omp/19.8.6` 实测） | `omp-rails` 约束 |
| --- | --- | --- |
| **通用工具权限与审批 UI** | `ExtensionToolWrapper.execute` + 工具声明 `approval(args)`（`read` / `write` / `exec` + `allow` / `deny` / `prompt`）+ `formatApprovalDetails(args)` + `tools.approvalMode` + `tools.approval.<tool>` + `tools.restrictedFolders` + 原生停靠审批栏（支持拒绝并附纠偏说明） | 禁止在插件层重建通用权限模型或通用确认框架；插件注册的 4 个工具必须声明准确的 `approval` 级别与详情摘要，顺从用户既有的 OMP 权限设置；通用安全规则沉淀在 [OMP 推荐配置](omp-recommended-config.md) 并由 `/audit` 做只读基线检查。 |
| **Shell 命令准入与危险命令拦截** | Rust 内置 `crates/shell` + `bash.patterns`（逐段匹配，`deny` 在 `yolo` 下仍强制生效，支持 `prompt` / 路径作用域）+ 内置 critical pattern 检测 + `bash.gitGuard` + `bashInterceptor.patterns`（`cat`/`grep`/`find`/`sed -i`/`echo >` 路由至专用工具）+ `toolInterceptor.rules`（防 `eval` 绕过） | **禁止在插件中维护手写 JS Shell 词法解析器、通用命令白名单、灾难命令正则表或 `git push` 自定义弹窗**。主会话与子会话共同继承 `pi.pi.settings` 中的 OMP 原生权限与拦截规则。 |
| **模型角色选择与思考上限** | `/model` 原生选择器（`modelTags` + `modelRoles`，终端与 Tern 统一支持项目/全局作用域）+ `task.capEffortAtParent` | 插件仅幂等补全 `rails-brain` / `rails-worker` 标签并读取 `getModelRole`，不再在 `package.json` 维护模型枚举下拉项或私有选择命令。 |
| **子代理身份、监控与路由钩子** | `ctx.agent`（`{ kind: "main" \| "sub", id, name, depth, parentId? }`，覆盖 `task`、`eval agent()`、`/tan` 与 `advisor`）、`ctx.startAgent`（Agent Hub `Alt+A`）、`before_subagent_spawn` | 身份判定优先使用 `ctx.agent.kind`；监控、日志与取消 100% 复用原生 Agent Hub，不重造 TUI。 |
| **长期记忆、压缩与技能管理** | `mnemopi` / `sharpshooter` / `autolearn` / `compaction` / `manage_skill` | 后台子会话统一关闭 `memory` / `autolearn` / `advisor` / `todo.reminders`，保持主会话为唯一沉淀出口。 |

---

## 2. OMP 演进中的能力（插件冻结扩张、持续跟踪）

| 能力域 | `omp/19.8.6` 现状与实测缺口 | `omp-rails` 当前策略 |
| --- | --- | --- |
| **底层工作区隔离（`crates/iso` + `task.isolation`）** | `crates/iso` 已提供 APFS / Btrfs / ZFS / OverlayFS / Reflink / ProjFS / `Rcopy`，但：① `task/isolation-runner.ts` 强依赖 Git 仓库（非 Git 目录直接抛错）；② `crates/iso` 尚未通过 `pi.pi` 暴露为稳定扩展 API；③ `task.isolation.apply` 默认关闭且无写前指纹备份/一键撤回与受保护文件预览确认闭环。 | **冻结 `native_cow` / `worktree` 双栈功能扩张**（仅修已复现的真实数据安全缺陷），持续跟踪 OMP 上游扩展 API 化进展，作为后续进一步瘦身的演进方向。 |
| **原生子代理并发（`task` / `eval`）** | 原生 `task` 支持 batch 并发与 `before_subagent_spawn`，但不自带零历史盲审、受保护文件隔离预览与写前指纹撤回闭环。 | 阶段 1 保持 `assist` 分层隐藏直接写工具与原始 `task`/`eval` 以守住默认隔离交付；后续视实盘体验再评估放开只读探索通道。 |

---

## 3. `omp-rails` 专注做稳的 4 项极薄核心

凡不属于以下 4 项的新增代码，默认视为越界：

1. **零历史独立盲审与确定性 `fastVerify` 闭环**：在干净封存快照中执行机械校验、反例证伪核查与收敛感知返修（弥补 OMP `advisor` 共享主上下文的盲区）。
2. **受保护治理文件硬边界与预览确认**：对 `AGENTS.md`、`CLAUDE.md`、`SPEC.md`、`docs/SPEC.md`、`docs/spec/**`、`.omp/agents/**`、`.omp/skills/**`、`.omp/plugin-overrides.json` 及项目 `requireApproval`（含软链）禁止直写，强制经 `dag_run` 隔离修改 → `dag_apply(preview)` 差异核对 → 宿主确认写回（弥补 `tools.restrictedFolders` 仅支持目录且阻断只读的缺口）。
3. **写前指纹备份、基线漂移阻断与一键撤回**：写回前完整备份原件指纹、写后校验一致性、活跃任务期间保护内部状态与主仓基线、随时支持一键安全撤回。
4. **一次性不可逆外部操作防重放账本**：对 `mode="action"` 且 `retryable: false` 的不可逆外部变更追踪三态生命周期，回执缺失或异常时锁定只读补证并交由人工核实，绝不自动重放。

---

## 4. 协作 Agent 开发准入闸门

在 `omp-rails` 中新增任何 `tool_call` 拦截逻辑、命令解析代码、确认弹窗、设置项或子会话包装前，必须先完成三问自查：

1. **查 `omp config list` 与本文第 1 节**：OMP 原生是否已有对应配置、工具审批或拦截器？（有 → 写进 [OMP 推荐配置](omp-recommended-config.md) 或 `/audit` 只读检查，严禁在 `src/` 重复实现。）
2. **核对第 3 节 4 项核心**：该改动是否直接服务于盲审、受保护文件、写前备份撤回或一次性外部防重放？（否 → 停止并先与负责人确认。）
3. **验证宿主协议复用**：能否直接复用 `approval(args)`、`formatApprovalDetails`、`ctx.agent`、`pi.pi.settings` 或 `/model` 角色，而不是手写旁路？

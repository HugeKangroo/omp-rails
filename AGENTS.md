# omp-rails 开发规范（v2 Thin Harness）

适用于本仓库的开发者和协作 Agent。先读本页，再按改动范围查源码、测试与下表真源文档。旧版 v1（4.1 万行 Form B）完整封存于 Git tag `archive/v1-form-b`。

| 要解决的问题 | 去哪里看 |
| --- | --- |
| 用户怎么安装、配置和用自然语言驱动任务 | [使用说明](README.md) |
| v2 3 层架构、DAG 调度、worktree 隔离、Agent Hub 桥接与边界 | [运行架构](docs/architecture.md) |
| 模型无关 Harness 哲学、知识沉淀阶梯与 OMP 治理边界 | [知识与执行治理](docs/knowledge-and-execution-governance.md) |

**区分约定和事实。** 现状以对应版本代码、配置与可复现验证为准；未满足项须标明缺口。

## 1. 产品原则与不可逾越的红线

1. **自然对话优先，拒绝黑话自造词。** 用户只需在 OMP 主会话说自然语言，不强迫背 `/命令`；前台总 Agent 对用户禁吐 DAG / worktree / commit hash / rigor 等内部术语。
2. **在 OMP 上做极薄加法，绝不重造宿主。** 节点监控、日志与单点取消 100% 复用 `omp`（`>= 19.4.9`）原生 `ctx.startAgent`（Agent Hub `Alt+A`）与 `pi.pi.discoverAgents`（`.omp/agents/*.md`）；不重造全屏 TUI、不建跨窗 SQLite Outbox、不恢复私有 `roles/*.yaml` 与 `.omp/enhance.yaml`。
3. **控制流交给确定性代码，安全划清真实边界。** DAG 拓扑（单步 / 模板 / 自由 DAG / Swarm `join`）、Append-Only `extend`、统一 `WorkspaceDriver` 隔离（Git 仓走 `git worktree`，非 Git 目录走 OS 原生 CoW 隔离且零 `.git` 污染，仅根目录/家目录/超限大目录 fail-closed 提示传 `scopeDir`）、文本三路合并与二进制哈希冲突拦截、`assist` 模式多文件/重操作确定性硬切、`fastVerifyCommands` 真实 `exitCode`、防空转（`loop-guard`）、零历史盲审与安全自动落盘均由确定性代码执行。不在 JS 层造假沙箱（防误改靠隔离工作区 + 通过校验与盲审且无漂移/全量可撤回/未擅动未约定受保护文件时自动落盘 + 指纹安全撤回，触发安全例外、显式 `applyMode="confirm"` 或无 UI 时经宿主交互确认 `dag_apply`；因后台子会话非交互且 `autoApprove=true`，OS 对抗安全须依赖 OMP `tools.approval.*` 拒绝策略或外部容器/沙箱）。
4. **零热会话复用，主会话零污染，完整继承 OMP 执行能力。** 每个子步骤每次尝试都是干净短命 `createAgentSession`（受信任普通步骤默认继承 OMP 原生 `eval`/浏览器、MCP、LSP、Skills 与其他已启用扩展，零历史盲审与不可信项目保持精简隔离；所有子步骤通过原生 `createSubagentSettings` / `overlay` 强制关闭 `memory`/`autolearn`/`advisor` 保持主会话唯一沉淀出口，严禁递归加载 `omp-rails` 自身）；工具返回严守紧凑 L1 摘要，前台每轮最多注入 1 块 `<omp-rails-playbook>`。
5. **项目知识治理优先脚本与单一真源文档。** `AGENTS.md` 保持瘦地图与触发指针（通过 No-Op Test）；任何触及 `AGENTS.md`、`CLAUDE.md`、`SPEC.md`、`docs/SPEC.md`、`docs/spec/**`、`.omp/agents/**`、`.omp/skills/**` 或 `.omp/plugin-overrides.json` 的改动，若用户未在事前提示中显式点名授权（或经软链间接触及、或命中自定义 `requireApproval` 规则），自动落盘会强制拦截并暂存隔离区，必须在 `dag_apply(preview)` 高亮提醒并经真人同意；用户事前明确点名要求的更新经隔离校验与盲审后可安全自动落盘并支持一键撤回；禁止后台或主 Agent 未经同意偷偷持久化野 Skill 或野 Agent。
6. **面向用户的设置只留极简 5 项意图控件。** 以 [package.json](package.json) 的 `omp.settings` 为准（`mode`、`rigor`、`brainModel`、`workerModel`、`maxCostUsd`），新增设置须过[知识与执行治理](docs/knowledge-and-execution-governance.md)三问闸门。

## 2. 工程约束与提交前门禁

- **3 层单向依赖与零循环**：`src/core/` → `src/runner/` → `src/host/` → `src/entry.ts`（`src/` 禁止引入外部 npm 运行时依赖，保持插件包零依赖自包含）。
- **静态与质量棘轮**：由 `scripts/check-loc.ts` 与 `scripts/check-quality.ts` 强制拦截：
  - 总行数 `<= 8,000` LOC、单文件 `<= 450` LOC、超长行（`> 200` 字符）`<= 40`；
  - `0` 高压文件（`>= 420` 行）、`0` 巨型函数（`> 120` 行）、高分支函数（`> 25` 分支）`<= 5`、`0` 空 `catch {}`、`0` `src/` 注释（AST 强制拦截，意图靠命名/类型/回归测试表达）、`0` 运行时循环依赖（AST Tarjan SCC）、内置 Skill 总数 `<= 8`（自动触发 `<= 4`、单文件 `<= 80` 行、自动描述 `<= 220` 字符）；
  - 禁止在 `src/` 与 `skills/` 中重新引入已废弃的 v1 `enhance_*` 工具名或私有 `@oh-my-pi/*/*` 子路径。
- **提交前必跑门禁**：
  1. `bun run check`（`typecheck` + `check:loc` + `check:quality` + `test/unit`）
  2. `bun run check:e2e`（零 API 费用真实 `omp` RPC 11 场景门禁，含 Git 与非 Git CoW 隔离写、路线 A 硬切、受保护文件未授权拦截与事前授权自动落盘、安全自动落盘/宿主确认/防漂移一键撤回、集成复验、跨进程崩溃续跑与 `bun pm pack` 洁净室零断链自动发现）
- **保护工作区**：严禁修改、删除或 `git add -A` 混入 `docs/` 下已有的未跟踪历史评审与证据文件；打包前用 `bun pm pack --dry-run --ignore-scripts` 核对文件清单；未经用户明确要求不推送、不执行破坏性 Git 操作。

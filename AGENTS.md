# omp-rails 开发规范（v2 Thin Harness）

适用于本仓库的开发者和协作 Agent。先读本页，再按改动范围查源码、测试与下表真源文档。旧版 v1（4.1 万行 Form B）完整封存于 Git tag `archive/v1-form-b`。

| 要解决的问题 | 去哪里看 |
| --- | --- |
| 用户怎么安装、配置和用自然语言驱动任务 | [使用说明](README.md) · [OMP 推荐配置](docs/omp-recommended-config.md) |
| OMP 原生能力与 `omp-rails` 极薄边界真源（改前必读） | [OMP 宿主能力边界](docs/omp-host-contract.md) |
| v2 3 层架构、DAG 调度、worktree 隔离、Agent Hub 桥接与边界 | [运行架构](docs/architecture.md) |
| 模型无关 Harness 哲学、知识沉淀阶梯与 OMP 治理边界 | [知识与执行治理](docs/knowledge-and-execution-governance.md) |
| 下一代外层受控动态 Flow Graph + 内层原生 `Workflowz`、分层单调权限与防退化清单（重构必读） | [架构演进与完整性规划](docs/plan-agent-flow-workflowz-2026-12-29.md) |

**区分约定和事实。** 现状以对应版本代码、配置与可复现验证为准；未满足项须标明缺口。

## 1. 产品原则与不可逾越的红线

1. **自然对话优先，拒绝黑话自造词。** 用户只需在 OMP 主会话说自然语言，不强迫背 `/命令`；前台总 Agent 对用户禁吐 `omp-rails` 内部术语（`DAG` / `dag_run` / `ovnfs` / `rigor` / `ActorCell` 等），项目真实路径、`.gitignore` 与 Git 提交/分支等通用事实直说，禁造代称。
2. **在交互式 OMP 上做极薄衍生与加强，绝不重造宿主。** 用户已在按 OMP 自身的权限、配置、模型与工具运行；节点监控与取消 100% 复用 `omp`（`>= 19.4.9`）原生 `ctx.startAgent`（Agent Hub `Alt+A`）、`pi.pi.discoverAgents`（`.omp/agents/*.md`）、`ctx.agent` 与工具 `approval(args)`；通用工具权限、危险命令拦截与审批 UI 归属 OMP 原生（`tools.approval` / `bash.patterns` / `bashInterceptor` / `toolInterceptor`），**禁止**在插件中维护手写通用 Shell 解析器、通用权限引擎或重复 TUI，详见[OMP 宿主能力边界](docs/omp-host-contract.md)。
3. **专注 4 项极薄核心：隔离交付、独立盲审、受保护文件与防重放。** `mode` 面向用户提供 3 个直白选项：`rails`（默认，向后兼容旧 `assist`）、`native_prompt`（100% 保留 OMP 原生系统提示词不改一字、零 `<omp-rails-playbook>` 覆写，同时保留 `dag_run` 隔离交付与全部护栏）、`off`（完全关闭），内部另保留测试与护栏验证专用的 `strict_coordinator`。`rails` 模式在 `before_agent_start` 通过 `reconcileHostSystemPrompt` 保留 OMP 宿主底座、原地折叠冲突的主会话语气（`# Tone`）与直做编码/无条件推进段并附极简 `<omp-rails-playbook>`（与 `dag_run` schema 单真源零复述，KV Cache 跨回合恒等，且 `check:omp` 机械守卫原生锚点）。`rails`/`native_prompt` 共用 OMP 原生分类收口主会话可见工具面：采用纯事件驱动零阻塞模型（隐藏并拦截主会话 `wait`，派发只读 `scout` 或 `dag_run` 后即停轮等自动唤醒），保留无次数/字数截断的具体文件 `read`（文件/图片/报告/`skill://`/`proc://`）、宿主会话元工具、`dag_*`、纯本地 Git `bash` 与只读专员 `task`（如 `scout`，禁 `isolated`/自定义 `tools`，仅需对齐取舍或决定并行拆分时先探路）；将全仓与联网搜索（`glob`/`find`/`grep`/`ast_grep`/`web_search`）、目录与远程网页/PDF 读取（`read(目录|http/https)`）及 `git ls-files`/`ls-tree`/`grep` 归口只读 `scout`（深度多源调研走 `dag_run`），并将可写 `task`、非 Git 命令、改文件工具、`eval`/`lsp`/`debug`、浏览器与 MCP/第三方非只读工具路由至 `dag_run`（同目标 2+ 独立轨道拆并行 `steps[]`，同目标续补/重叠写范围走 `extend`/`steer`，无关且写集不重叠的独立任务可在单会话内并开最多 `3` 个 `dag_run` 共享自适应公平车道，配 5 条按指纹独立撤回栈）。命中隔离或写回故障时自动回退原生普通工具（受保护文件仍禁直写，无模型主动申请绕过入口；完全关闭使用 `mode="off"`）。单计划只允许追加步骤。主会话纯读可直接答复，插件不自动补派或覆写回复。具体策略见[运行架构](docs/architecture.md)。
   - **隔离**。遵循 OMP 的 `isolation.backend`（`auto`）与 `ovnfs.path`（兜底 `~/.local/bin/ovnfs`），首选 `ovnfs` 驱动覆盖整仓 Git（干净/脏/无提交仓）、非 Git 目录与 `scopeDir` 子目录：毫秒级零拷贝并统一隔离项目文件（排除 `.omp-rails/`、`.ompignore`、不可信项目秘钥与工具链缓存如 `node_modules`/`.venv`/`__pycache__`/`*_cache`），普通与 `.gitignore` 产出均走通快照、校验、盲审、`undo` 备份与写回；未装 `ovnfs` 时整仓 Git 回退外部私有裸仓 + detached worktree + 轻量环境桥接（仅交付非 `.gitignore` 文件），非 Git 与 `scopeDir` 写步骤提示安装 `ovnfs` 或 `git init`。外层图调度支持 `when` 条件边（`skippedByWhen` 收敛）、`Brain` `kind: "replan"` / `dag_run(replan: true)`（最多 2 次）与声明式 `.omp/flows/*.md`；内层节点经 `workflows` 挂载 `.omp/workflows/*.js|py`（`%load`）。无法隔离时立即拒绝 `write`/`action`/`check`（`investigate` 退化为纯静态 `read`）。Git 三路合并，二进制与非 Git 同文件冲突须拦截。工作区隔离不提供系统级沙箱。
   - **盲审**。后台 `balanced` 必审最终交付（多步写入合并单次复核），`strict` 每步必审（线性串行已逐段通过时不重复集成重审）；盲审通过 OMP 原生 `YieldTool` 提交结构化裁决（`verdict: "pass" | "revise" | "fail"`、`findings[]`、`unverified[]`、`summary`），`Reviewer` 天然 `fs: "read"` 并按授权开放只读本地探针与外部/MCP/SSH/视觉观测。整单复验、盲审首次驳回或 Git 双路纯文本合并冲突时自动追加 1 轮 `integrate-fix-1` 补修后再报主会话。内建及可信项目自定义保护文件始终必审，`review: false` 不能跳过。
   - **写回**。可信交互会话中的普通文件（含启动前未提交改动，写前字节级备份；执行期并发漂移则阻断）、`.omp/skills/**`、`.omp/agents/**`、`.omp/flows/**`、`.omp/workflows/**` 以及在本轮目标和写步骤均已显式点名（或经 `authorizedProtectedPaths` 授权）的 `AGENTS.md`/`CLAUDE.md`/`SPEC.md`（含 `docs/SPEC.md`、`docs/spec/**`）改动在校验、独立盲审通过、基线未变且已完整备份后默认自动写回（规则/需求文件自动写回时须在回复开头逐项说清规则与默认假设变化；存在未核验/待目检备注时如实提示，底层保留字节级备份支持撤回）。`.omp/plugin-overrides.json`、`.omp/model-instructions/**`、项目自定义 `requireApproval: true`、软链别名、未声明夹带的规范改动、超出备份上限或显式 `applyMode="confirm"` 时须先预览再由宿主弹窗确认（未传 `summary` 时自动从步骤摘要回退）。基线变化须重验，无 UI 不写回，撤回前后核对指纹。
   - **外部操作**。一次性不可逆外部操作须独立成步并设 `retryable: false`（或 `actionRetry: "hold"` / `grant.oneShotIrreversible: true`）；仅此类操作在回执缺失或调用异常时暂停人工核实，不得自动重放。默认可重试查询/探针与本地 `write` 步骤不触发外部重放锁。
4. **跨节点/跨任务零会话复用，节点内有界热收敛，单调正交 `CapabilityGrant` 委托。** 跨步骤与跨 Run 绝不复用子会话；单步骤内采用有界 ActorCell（局部 `revise` 与实时 `steer` 保活热唤醒做增量修订，遇 `fail`、停滞或模型升级即冷重启 `createAgentSession`）。交接统一复用 OMP 原生 `local://rails/<runId>/`（`adoptArtifactManager` 跨隔离区零拷贝共享，含调度器只写的活契约 `contract.md`、JSONL 客观回执底账 `.receipts.jsonl` 与 `ui-verify/` 视觉归档）。权限经 5 维 `CapabilityGrant` 单调交集严格维持 `ConfigCeiling ⊇ FlowGrant ⊇ AgentGrant ⊇ SubagentGrant`（物理 `ovnfs`/Git 封存 Diff 兜底校验 `writablePaths` + `immutablePaths`）；受信任节点开放受控 1 层 `task`/`wait` 与 `eval` `workflowz` 子编排（`task.maxRecursionDepth=2`，异步子任务经 `asyncJobManager` 收口）；`rails`/`native_prompt` 后台隔离节点折叠冲突的 `ovnfs`/`Hand-off`/`commit` 提示（`native_prompt` 主会话系统提示词仍原封不动）；零历史盲审默认隐藏 `task`/`wait`（自定义 `reviewer.md` 显式声明 `grant.delegate.maxDepth >= 1` 可开只读委派）；所有子步骤关闭 `memory`/`autolearn`/`advisor`，严禁递归加载 `omp-rails` 后台调度器；前台每轮最多注入 1 块 `<omp-rails-playbook>`。
5. **项目知识治理优先脚本与单一真源文档。** `AGENTS.md` 保持瘦地图与触发指针（通过 No-Op Test）；直接或经软链触及 `AGENTS.md`、`CLAUDE.md`、`SPEC.md`、`docs/SPEC.md`、`docs/spec/**`、`.omp/agents/**`、`.omp/skills/**`、`.omp/flows/**`、`.omp/workflows/**`、`.omp/model-instructions/**`、`.omp/plugin-overrides.json` 及自定义 `requireApproval` 规则的改动一律禁止直接覆写（含原生 `task` 子代理）且始终强制独立盲审（规则/需求文件盲审须拦截未经确认擅自写入的硬规则，未拍板分叉须标 `[待确认]`）。其中 `.omp/plugin-overrides.json`、`.omp/model-instructions/**`、`requireApproval: true`、软链别名及未声明夹带的规范改动一律禁止自动写回，须先 `dag_apply(action="preview")` 再 `dag_apply(action="apply", summary="...")` 弹窗确认（无 UI 自动阻断）。`.omp/skills/**`、`.omp/agents/**`、`.omp/flows/**`、`.omp/workflows/**` 及明确计划的规则/需求文件改动经校验与盲审通过后自动写回并在回复开头披露规则与假设变化。`immutablePaths` 在执行期与 `verify` 前强制禁写。禁止未经同意偷偷持久化野 Skill 或野 Agent。
6. **面向用户的设置保持极简 4 项意图控件，模型选择归位 OMP 原生 `/model`。** 以 [package.json](package.json) 的 `omp.settings` 为准（`mode`、`rigor`、`actionRetry`、`parallelism`），新增设置须过[知识与执行治理](docs/knowledge-and-execution-governance.md)三问闸门；`parallelism`（`auto` / `25%` / `50%` / `75%` / `100%` / `calibrate`）按自动/实测满载基线缩放外层重车道 `N` 与反比内层子代理配额 `M_i`，选 `calibrate` 弹出原生选择框推荐并自动回写配置；后台脑/执行模型由插件自动注册 OMP 原生 `modelTags`（`rails-brain` / `rails-worker`），用户在 `/model` 中直接指派，未绑定时兼容旧版 `brainModel`/`workerModel` 并回退继承主会话活跃模型。

## 2. 开发纪律与投入重心（硬性红线）

1. **拒绝考虑不清的补丁行为（先收敛单一真源，后写代码）。** 禁止“见一个反例就在调用点加一个 `if`”的堆砌式修法。改代码前必须先核查该判断（授权范围、交付完整性、验证证据、外部副作用）在全仓有几处实现，优先收敛为单一真源纯函数并删除其余重复分支（统一判定逻辑不等于省去确认时与动手前不同时间点的重新读盘复核）；每次改动须说清根因、影响面与正反回归，避免修一处撞坏另一处。现有共享原语清单见[运行架构](docs/architecture.md)第 3 节，新调用点先复用并直接导入真源模块，不经中间模块转手导出。
   - **Agent 第一性与规则/正则/穷举收益代价评估**：严禁靠穷举词表或行业后缀、手写自然语言/Shell 字符串正则、堆砌启发式 `if` 去猜意图、抠结论或拼伪沙箱。引入或保留任何枚举、字符匹配、正则或硬规则前必须过四问：① 能否用结构化契约（`YieldTool` schema、显式参数、原生 `ctx.ui.select`）或宿主原生元数据（`tool.approval`、`annotations.readOnlyHint`、`isReadOnlyAgent`）替代文本解析？② 能否靠物理事实（`ovnfs` 封存快照真实 Diff、字节指纹、退出态）在出口确定性兜底？③ 误伤率与打补丁维护熵增是否高于收益？④ 是否属四条不可逆物理底线（不可逆外部副作用、受保护治理文件失控篡改、主工作区未备份污染、无限循环烧钱）；其余可逆路径交由清晰契约 + Agent 实证 + 独立 `Reviewer` 证伪。
2. **保持可读性与模块适度。** 第二阶段 `src/` 达到 10,100 行时，复审改动价值、净增量及已删重复项。严禁为通过门禁而挤压多条语句、堆叠三元表达式、缩短语义变量名或拆碎同一判断；同时避免单个文件、接口或函数过重，也避免过度抽象拆散成一堆微文件。合理去重后仍超预算，须停下并将净增量与已删重复项交负责人拍板。
3. **投入重心严格按价值排序，杜绝过度防御跑偏。** 工程精力必须按以下顺序分配，不得倒置：
   - **第一重心（交付质量与低打扰体验）**：任务理解与对齐、独立盲审准确度、自然顺滑流（长期设计取向为普通文件以隔离校验 + 独立盲审 + 真备份一键撤回为主兜底，不靠全量弹窗转嫁逐行审核负担）。
   - **第二重心（关键文件硬边界与高发真缺陷）**：守住关键文件/文件夹（内建受保护路径 + 项目自定义 `requireApproval`）的前后台一致强审批，以及真实使用中会导致丢编辑、交草稿、重复提交的高发缺陷。
   - **第三重心（真实模型与真实任务验证）**：优先用真实云端模型与日常任务（代码、运维/脚本、调研方案、文档素材）的实盘对照结果指导取舍与删改，而非仅凭理论推演迭代。
   - **明确停止线（极端边缘防御）**：对人为构造的多进程精确交错、极低概率目录破坏等极端理论竞态，做到清晰报错或保守降级即止，禁止陷入无休止的纯对抗边缘探针加固循环（已复现会静默丢编辑、漏交成品或重复外部提交的缺陷不在豁免内，须先阻断）。
4. **默认产品口径与哲学不变量防退化红线。** 任何改变默认用户体感或风险/摩擦边界的策略切换（默认走 DAG 极性、普通文件默认写回方式、外部操作默认重试策略、受保护路径范围、增删用户设置），必须经负责人明确批准后才可改动，禁止在缺陷修复或重构中单方面悄悄改写默认口径。`test/unit/philosophy-invariants.test.ts` 锁死了 7 条不可退化的行为与提示词契约底线（含 `INV-7` 角色心智、禁词与体积棘轮），严禁为让重构通过而静默删改或放松其中的断言；凡策略/提示词改动须使用非前沿快模型（`bun run eval:live`，默认 `deepseek/deepseek-flash`）做实盘回归验证，防止强模型掩盖代码护栏漏洞。凡执行架构或模块级重构（含向 [架构演进与完整性规划](docs/plan-agent-flow-workflowz-2026-12-29.md) 定义的「主会话总秘书 + `Brain`/`Worker` 算力分层 + 外层受控动态 Flow Graph（演进 DAG） + 内层原生 `Workflowz` + 自顶向下单调权限委托 + 只读全观测 `Reviewer` + OMP 原生 `local://`/`YieldTool` Handoff」演进），动手前与每阶段合入前必须逐项核对该规划文档末尾的 `P-01..P-16` 提示词契约表与 `F-01..F-22` 功能护栏表，先补齐等价正反回归测试再删旧实现，严禁在重构中静默偏移或丢失既有能力。

## 3. 工程约束与提交前门禁

- **3 层单向依赖与零循环**：`src/core/` → `src/runner/` → `src/host/` → `src/entry.ts`（`src/` 禁止引入外部 npm 运行时依赖，保持插件包零依赖自包含）。
- **静态与质量棘轮**：由 `scripts/check-loc.ts` 与 `scripts/check-quality.ts` 强制拦截：
  - 第二阶段 `src/` 总行数 `<= 12,000` LOC（`10,500` 行复审预警，负责人已批准同会话多计划并发池、百分比自适应 `(N, M)` 资源池 + UI 校准、整单有界自动补修、v0.15.0 权限/提示词/交接闭环加固、v0.15.1 四层子任务生命周期收口、v0.15.2 `ovnfs` 命名/单次失败续跑/分层 `apply` 治理，以及 Phase 2–4 `CapabilityGrant` 单调权限 + 受控动态 Flow Graph 演进）、单文件 `<= 420` LOC（`>= 380` 行预警）、超长行（`> 200` 字符）`<= 40`、微文件（`< 40` 行）`<= 3`。
  - `0` 高压文件（`>= 420` 行）、`0` 巨型函数（`> 100` 行）、高分支函数（`> 25` 分支）`<= 3`、`0` 空 `catch {}`、`0` `src/` 注释（AST 强制拦截，意图靠命名/类型/回归测试表达）、`0` 运行时循环依赖（AST Tarjan SCC）、内置 Skill 总数 `<= 8`（自动触发 `<= 4`、单文件 `<= 80` 行、自动描述 `<= 220` 字符）；
  - 禁止在 `src/` 与 `skills/` 中重新引入已废弃的 v1 `enhance_*` 工具名或私有 `@oh-my-pi/*/*` 子路径。
- **提交前必跑门禁**：
  1. `bun run check`（`typecheck` + `check:loc` + `check:quality` + `test/unit`）
  2. `bun run check:e2e`（先跑 `check:omp` 核对当前 OMP 宿主 API 契约、`pi.pi` 全量导出、`BUNDLED_AGENTS`、原生工具分类及完整 `before_agent_start` `systemPrompt` 7/7 锚点漂移，可用 `bun run check:omp -- --notes` / `--update`；上游变动雷达用 `bun run watch:omp`，配合 `.github/workflows/watch-omp-upstream.yml` 每日自动实测上游最新 `omp-linux-x64` 并开/更新跟踪 Issue；再跑真实 OMP RPC 与本地模拟模型，零 API 费用）。`scripts/verify-release-gate.ts` 覆盖 16 组场景，包括模式与审核、主会话答复、隔离写入、未提交改动叠加与撤回、受保护文件确认、故障恢复、专员与技能复用、三态生命周期回滚与本地 `check` 核验以及安装验证。
- **保护工作区**：严禁修改、删除或 `git add -A` 混入 `docs/` 下已有的未跟踪历史评审与证据文件；打包前用 `bun pm pack --dry-run --ignore-scripts` 核对文件清单；未经用户明确要求不推送、不执行破坏性 Git 操作。

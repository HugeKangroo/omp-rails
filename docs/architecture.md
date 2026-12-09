# omp-enhance 架构与运行边界

本文说明模块怎样协作、状态由谁持有、失败后可以相信哪些证据。行为说明以 2026-12-09 动态 DAG 收口基线为准。文中“应”表示验收目标，已知限制单独列出。实际部署还取决于宿主版本、角色、设置和项目环境。

- [使用入口与命令](../README.md)
- [开发环境、回归场景和验收方法](development.md)
- [角色、交接字段与存储协议](protocol-and-roles.md)
- [算法任务与报告](algo-workflow-and-report.md)
- [形态选择的历史讨论及顶部决策更新](architecture-omp-reuse-and-product-shape-2026-12-04.md)

## 0. 核心目标与设计哲学

`omp-enhance` 的核心目标是：**让用户在一个原生 Oh My Pi（`omp`）对话窗口内，用自然语言专注指挥当前项目的长周期、多专员协作任务**——保持单窗单项目单主线（零上下文污染），平时不打扰原生体验，任务进行中可随时插话、改意、暂停/续跑、查看真实证据与接续历史任务。

整套架构围绕五条正交原则展开：

1. **默认零侵入（Zero-Intrusion Default）**：未激活角色且无在途任务/待投通知时，不注入角色指令、不改原生工具与 `@file` 补全；需要受管分工时再平滑切入 `/coord`。
2. **形态 B 清晰分层（OMP 对话宿主 + Enhance 任务内核 + 单一 SDK 通道）**：OMP 负责会话、模型路由、原生工具、重试与原生 Advisor；Enhance 持有单项目内跨回合/跨窗口的任务契约（`Mandate`）、图状态机、权限边界、持久化检查点与证据验收（单会话仅服务当前目录项目，最多保持 1 个未收口活跃 Flow）；所有受管专员统一走公开 `createAgentSession` 通道。
3. **模型无关的单兵/军队统一内核（Model-Agnostic Harness）**：将 LLM 视为可替换推理内核，不用刚性瀑布流程限制强模型发挥，也不因模型强弱放松交付底线。约束落在**入口隔离（作用域/Worktree/只读沙箱）+ 按需局部 Swarm（扇出 `<=3`、深度 `<=1`）+ 出口机械证据与风险自适应干净上下文盲审 + 运行期督导**上；单专员与多专员共用同一 `FlowGraphSpec` / `executeFlowGraph` 引擎，外层已有独立验收时自动去重单兵盲审。
4. **角色立场与领域方法正交解耦（`Role × Project Context/Skills`）**：`RoleSpec`（YAML）只承载可复用的工作立场、模型偏好、工具/路径权限与准出门禁；项目规范、构建测试命令与领域知识由目标项目的 `AGENTS.md` / `Skills` 承载。
5. **严格单入口汇报与真相可追溯（Single-Entry Reporting & Verifiable Truth）**：总控模式下按 `子兵 → 负责专员 → 总秘书 → 用户` 逐级汇报；人类主权（目标、预算、暂停、取消）、三类审核（原生 Advisor / Supervisor / 独立盲审）、工具承诺与实际执行、预览与实际写回，全部以持久化事实与内容摘要为唯一裁决依据。

## 1. 为什么保留 OMP 入口和独立任务状态

当前采用形态 B。用户在 OMP 正常对话，宿主负责模型路由、消息分支、工具协议和基础 Agent 循环。Enhance 通过 Extension 接入，受管专员通过宿主 `createAgentSession` 执行。Enhance 负责当前项目内跨回合、跨会话重开的任务语义；多项目通过独立 OMP 窗口或标签页物理隔离。当前不另建常驻调度进程，不维护第二套模型执行通道，不迁移到上游 Pi。

一个例子是用户在当前项目对话里派专员在后台修改代码，随后要求先暂停或重开终端继续。OMP 知道当前会话的消息、重试和工具调用顺序。Enhance 还需要知道哪项任务正在运行、谁持有执行权、哪版要求有效、哪些文件已经写回。用户关闭监控面板或前台答复结束，均不足以判断后台任务已经结束。

**能力归属的判断方法。** 先比较 OMP 原生路径能否满足同一用户目标。普通命令、短时后台任务优先沿用宿主。若需要跨重启识别已有作业、跨窗口交接或将验收绑定到目标修订，插件可以增加相应控制。新增重叠实现时，写明具体缺口、用户收益、故障与恢复行为、版本兼容和维护成本。用相同任务比较结果、延迟、费用和可诊断性。原生能力补齐时，重新评估能否收回适配代码。仓库外的历史建议需另行决定是否采用。

### 入口与协作方式

- **普通前台。** `defaultRole` 默认 `off`，也可自动启用总秘书或自定义角色。判断当前模式要看生效角色、在途任务和待投通知。无生效角色且无待处理工作时，应保留原生对话、工具和 `@file` 补全体验。插件仍注册命令、工具和事件监听，切换时会同步工具可见性。验证需比较未装插件、已装关闭、启用后再关闭三种情况。
- **总秘书。** 内置 `coordinator` 用自然语言澄清目标、分派任务、处理插话并汇报。其 `dispatch` 权限和工具限制阻止直接写文件、执行 Shell、提交专员交接或启动长作业。简单查询可以直接回答。需要受管执行时再选择单专员、分阶段或并行图。命令提供明确控制和诊断。
- **角色与项目。** `RoleSpec` 表达工作立场、模型偏好和权限。项目说明、Skills 和领域规则随实际执行目录及继承配置加载。角色定义、运行实例、图节点和可复用会话是不同对象。同一角色的两次并行工作需要分别跟踪输入、产物和费用。

## 2. 从一条请求到真实交付

下图是受管任务的主要运行路径。箭头表示工作或事件流向。静态依赖见第 6 节。

```mermaid
flowchart TD
    User[用户与 OMP 前台] --> Hub[WorkspaceHub 选择目标项目]
    Hub --> Plan[Mandate 与 FlowGraphSpec]
    Plan --> Run[执行器与节点状态机]
    Run --> Session[OMP 专员会话]
    Session --> Evidence[交接与证据核验]
    Evidence -->|需返修或修订| Run
    Evidence -->|需答复| Wait[检查点与待决问题]
    Wait -->|核实答复与恢复条件| Run
    Evidence -->|符合阶段条件| Delivery[核对最终契约与交付目标]
    Delivery -->|预览或应用结果| Result[任务结算与待验证事项]
    Run -->|失败或中断| Result
    Wait --> Notify[持久化通知与前台唤醒]
    Result --> Notify
    Notify --> User
```

1. **定位和确认。** 用目标 `cwd`、`flowId`、`mandateId` 和 `rev` 绑定任务。多个候选时先消歧。查询进度、补充信息、改变目标、另开任务、暂停和取消具有不同效果。改变交付目标或验收条件要记录新修订，并判断旧节点、证据和预算中哪些仍有效。
2. **编译与执行。** `FlowGraphSpec` 描述 `role` / `gate` / `merge` / `human` 节点、依赖与汇聚策略，单专员、线性链与复杂并行图共用同一 `executeFlowGraph` 动态 DAG 引擎。运行期支持两种清晰分离的动态协作：① **轻量只读同步咨询**（不落图，适合 `@vision` 等短咨询）；② **统一动态 `SubgraphPatch` 扩图**（单节点 `work_package` 与 `enhance_spawn_subagents` 1~3 节点局部 Swarm 共用同一准入、工作树继承、`join="all" | "any" | "judge"` 落选分支清理、结算与取消机制，深度 `<= 1`、扇出 `<= 3`）。运行中亦支持通过 `enhance_flow_control(action="patch")` 动态增删/重连图节点并同步刷新共享工作区并发同行白名单与待判用户输入状态。
3. **交接。** 专员通过 `enhance_handoff` 提交结构化结果。下游需要当前目标和限制、用户答复、可核对的事实与出处、产物标识、执行证据及未决风险。只传必要上下文，避免复制长篇试错对话。模型自述、看板摘要、工具出现在清单中都不足以证明执行成功。
4. **验收和写回。** 分别核对阶段结果、有效目标版本、审查结论、待验项与目标位置。预览应返回可检查的候选版本。应用应核对实际项目中的结果。应明确区分未写回、已写回、部分写回和无法确认。失败返回值本身不能证明主目录未改变。
5. **展示。** 用户应能看出当前任务、执行者、最近有证据的动作、阻塞原因、是否需要本人处理和下一步。将“打算调用”“已发起”“已执行”“被拒绝或截断”“结果已验证”分开展示。缺少目标环境时保留“已完成（待验证）”及具体清单。关闭 `/flow` 只退出界面。中止是另一个需确认的动作。

### 长回合中的任务约束与证据

OMP 原生压缩完成后，前台在系统提示尾部追加当前 Mandate，以及受管项目里仍在运行、等答或待补验的 Flow 摘要。专员从当前阶段绑定与 SQLite 重建权限范围、退出契约、局部清单和未决事项，紧接最近一条压缩摘要投影 `<omp-enhance-task-anchor>`。任务状态相同时锚点字节稳定，修订后替换旧锚点。未压缩时沿用原来的提示；角色关闭且没有在途任务或待投通知时，前台保持原生体验。[任务锚点](../src/omp/task-anchor.ts)

下游默认读取 L1 交接。需要原始上下文时，前台和专员通过现有工具分页查阅本 Flow 登记的 L2 阶段轨迹。专员的 `tool_result` 钩子在工具返回时标明截断、分页和薄内容；执行台账使用同一检测逻辑，供交接与 Supervisor 核对。[归档查询](../src/core/transcript-query.ts) · [完整性观测](../src/core/tool-observation.ts)

### 三种审核与监督机制

| 机制 | 职责及限制 |
| --- | --- |
| OMP 原生 Advisor | 由宿主决定何时评议和续答。其意见可供分析，不能代替用户批准取消、改变目标或追加预算。之后的真实用户输入仍应独立生效 |
| Enhance Supervisor | `supervisorEnabled` 控制运行期巡检。内部角色默认使用 `@advisor` 模型别名，独立轻量会话读取工具活动、作业、进展和既往决定，可继续观察、引导或请求中止。检查器出错时通常继续执行并退避。当前还需覆盖新工具持续运行、上一个错误仍在摘要末尾的情况。应核实错误所属工具和时刻，不能仅据耗时或旧错误中止正在推进的工作 |
| 交付盲评 | 针对适用的可写交付，在独立上下文审核。默认 `auto` 按风险触发，评审缺席或异常等路径可携带风险说明降级。适用的 `always` 路径无法完成评审时应阻断或等待。另有 `off` 和委托下游独立验收的路径。记录实际触发、委托、跳过或未完成原因，避免把跳过写成通过 |

三者不能互相替代。排查中断时同时查看宿主事件、插件控制调用结果、任务检查点和实际进程状态。单看最后出现的审核文本容易误判。

## 3. 哪份状态能回答哪个问题

| 问题 | 首先核对 | 容易混淆的情况 |
| --- | --- | --- |
| 这次输入来自谁，允许做什么 | 宿主消息分支、当前输入及续轮关联、对应任务与待答事项 | 历史 Advisor、后台完成通知、当前人类请求的自动补答可能同时在历史中 |
| 当前目标和验收条件是什么 | `mandates`、`mandate_revisions`，结合阶段草稿与交接所指修订 | 草稿、提示词或旧摘要不自动改变生效目标 |
| 谁能推进和保存 | `project_leases` 的作用域、持有身份和令牌，配合 `flow_runs` 的版本与检查点 | PID 存活、窗口仍开或内存中有快照都不足以证明仍持权 |
| 输入有没有被执行 | `flow_pending_inputs` 的逐条裁定、`flow_steers` 的送达记录、实际工具和阶段结果 | 收到、分类、保存、送达、采纳及最终落实是不同事件 |
| 文件和验证是否仍有效 | `handoffs`、`artifacts`、核验台账、关联修订及实际文件或 Git 提交 | 文件存在、单次工具成功或某个节点通过均不足以证明最终交付 |
| 任务是否结束，用户是否已知晓 | 活跃时看运行控制与实时事件，重开后看检查点与外部副作用。另查 `flow_settlement_outbox` 和收件会话记录 | 结算、入队、发送、确认、用户答复分别可能失败 |
| 长作业是否仍在运行 | `jobs`、PID 与启动指纹、输出和退出证据 | 作业存活、可重新观察与能恢复原专员会话是不同能力 |

每个目标项目使用 `.omp-enhance/state.sqlite`。当前有 16 张业务表，含上表之外的 `epistemic_items`、`flow_board_events`、`flow_settlements`、`flow_workspace_baselines`、`flow_settlement_waiters` 和 `transcript_files`。表结构、迁移和索引以 `src/core/store*.ts` 及 `src/core/transcript-storage.ts` 为准。进程中的 Hub、房间、会话池和 UI 缓存服务于协调与展示。重启后需重新核对持久化状态和真实副作用。

### 插话、等待与恢复

- 用户可在任务运行时继续聊天。潜在目标变更应暂缓最终交付，直到该输入得到裁定。按输入 ID 关联处理结果。宿主的 `willContinue`、`developer` 补答提示、模型是否产生可见答复和用户要求是否实际落实，要分别判断。
- 交互派工和续跑默认立即返回主会话。显式等待可由真人插话解除，任务继续运行。结算事件可唤醒总控并在主会话提示。`/flow` 展示问题原文，所有问答在主会话进行。
- 对普通 `needs_input`，宿主核验回合来源、等待节点和证据后，以绑定检查点的恢复操作提交代答。租约、待派发的答复、节点的 `proxyAnswerCount` 和两份审计记录在同一事务提交。进程中断后恢复该答复，同节点再次提问须真人答复，真人回复或成功后清零。预算、显式审批和待裁定的合并冲突始终由真人决定。
- `waiting_input` 保存问题并等待恢复，通常释放执行租约，避免专员持续空转。其他活动任务、前台会话或尚未结束的外部作业仍可能产生费用。恢复时核对目标、问题、角色可用性、租约、工作区与检查点。热会话可以丢失，不能据此承诺原上下文完整恢复。
- `host_error`、`missing_handoff`、`violation`、`blocked` 分别指向宿主或模型异常、缺少有效交接、违反边界和权限/能力受阻（含子会话连续 3 次策略拦截触发熔断）。区分这些原因和用户主动暂停、取消、验收阻断。依据当前检查点和可恢复条件决定后续操作。子会话创建前、创建后首个请求前、模型运行中都可能收到取消。检查是否还有迟到请求、会话是否退出、作业进程组是否清理以及文件是否已改变。
- 预算以已观测用量为依据。热会话按本轮增量归账，目标升版、返修、失败、中止和取消均应保留已发生用量且每次只计一次。分段额度恢复只影响对应范围。回答含否定、疑问或附加条件时，无法确认意图就保留草稿并继续等待，避免重派、取消或追加费用。

### 多窗口、消息与作业

- **执行租约。** 区分读、隔离 worktree 写和项目独占等作用域。检查点写入时支持核对预期 `lease_token`、`state_version`，释放时核对相应持有条件。不同 API 的保护参数有差别，改动时沿实际调用链确认传参。遇 `LeaseLostError` 应停止旧持有者写入并重读。心跳过期后接管还要检查旧进程及外部副作用。
- **跨窗留言。** 通过追加记录传给持有者，避免另一窗口用旧快照覆盖任务。区分 `saved_pending_delivery` 与 `delivered_to_stage`。持有者拉取、消费并记录位置，重启或竞争时需复验是否遗漏或重复。
- **结算通知。** 显式等待当前轮结算的会话登记为一次性收件人，结算入队时消费登记。同步工具按运行租约取得结果并确认本会话的收件。检查点已前移时返回本轮已存报告，插话脱身后由 Outbox 投递。Outbox 持久化待投结果，Hub 按收件会话领取、发送并确认，尝试利用分支 `details.eventIds` 去重。前台忙、发送失败、释放争锁、确认失败、分支变化与重开需分别验证。缺少收件证据时仍可能漏发或重复，不能承诺严格一次送达。
- **长作业。** 常规命令和短异步工作优先走原生工具。需要跨进程追踪时，`enhance_job` 先预登记，派生等待子进程，记录 PID 与启动指纹，再经标准输入发送 `GO` 放行。相容请求可用 `idempotencyKey` 复用。检查握手失败、结果回收和进程组清理。外部进程可独立存活，所有前台退出后没有常驻 Flow 调度保证。

## 4. 项目信任、执行隔离与证据强度

**先定位目标，再决定读取什么。** [信任判断](../src/omp/trust.ts)按目标路径优先处理显式不信任，再处理显式信任。没有本地记录时，来源项目可查询宿主信任，缺少对应接口时当前默认允许。外部项目须具有针对目标路径的信任依据，例如宿主带路径的信任检查，或用户通过 `/coord trust <dir>` 授权。来源项目的信任不能直接传给外部项目。该判断保护插件的项目级角色和覆盖配置，不能外推为宿主所有上下文读取的统一授权。

插件设置以 [package.json 的 omp.settings](../package.json) 定义，经 OMP 设置及受信任的 `.omp/plugin-overrides.json` 解析。旧 `.omp/enhance.yaml` 已退役。角色按受信任项目 `.omp/roles/`、全局角色目录（默认 `~/.omp/enhance/roles/`）、内置 [roles](../roles/) 的优先级发现。通用角色与 [领域角色包](../roles/packs/) 分开。内部 Supervisor 和普通专员使用不同继承策略。

| 手段 | 启用条件与能提供的证据 | 限制和处理 |
| --- | --- | --- |
| 会话继承 | 普通阶段以实际 `stepCtx.cwd` 建立受限工具会话，按角色与信任选择能力。安全扩展继承需显式开启并满足条件。Supervisor 禁用项目上下文文件 | 核实实际目录、模型、工具和项目规则。工具被发现不代表能在子会话执行 |
| 编辑与 Shell 边界 | 对已识别的编辑工具检查真实路径和 `writable`、`protected`。只读 Shell 适配在可用时使用 macOS `sandbox-exec` | `post_turn_snapshot` 只能事后发现部分变化。要求系统级全程只读时，应确认隔离条件，无法满足就暂停或改用合适环境 |
| 工作区 | 有 Git HEAD、采用 `auto_worktree`、含可写节点且没有独立 worktree 或合并节点等条件满足时，可走统一 Flow 沙箱。并行图可使用节点 worktree 和预览分支 | 其他路径可能直接在目标目录执行。沙箱基线可包含已有工作区变化及未被忽略的未跟踪文件，需区分原有内容与本轮变化。Git 隔离不能撤销网络或外部命令副作用 |
| 文件指纹 | 常规快照对不超过 512 MiB 的普通文件分块计算 SHA-256，更大文件记录 `stat_fingerprint`。增量检查利用 Git 路径与缓存 | 元数据不能证明字节相同，不能与 SHA-256 直接比较。全量与增量都需覆盖已跟踪文件的变化，包含后来匹配忽略规则的文件 |
| 角色验收 | 要求执行测试的角色核对当轮回执与 `testedTreeFingerprint`。启用算法交付约束时另验 `algo_work/REPORT.md`、`algo_work/runs/**/metrics.json` 与实验来源。显式复用基线需能追溯来源 | 证据要绑定有效版本及观察范围。未运行的环境验证保留待办。只读审查、独立盲评和自动检查各自说明覆盖面 |

## 5. 怎样检查跨模块改动

最容易漏掉的是一项工作跨过模块边界后，两个地方给出了不同答案。沿上面的项目 A、B 示例，先读 A 的最新用户输入和宿主事件，确认 B 的当前修订仍对应这次要求。再核对 B 的处置记录、租约、子进程和实际文件。最后回到 A 检查通知与界面。若用户要求暂停，能看到一条“收到”只证明前台作了回复。

对照三种情况检查同一条路径。正常输入应继续生效，旧事件或过期修订不得获得新的权限，执行失败后要能看出哪里停住、哪些副作用已经发生。基线中发现的具体反例、应保留的对照和复验办法集中在[开发与验证](development.md)。

## 6. 源码导航与静态边界

下表按**来源层可以导入哪些层**阅读。各层还可导入本层。根入口负责装配。运行期回调可把结果送回上层，保持源码依赖方向不变。

| 来源 | 可导入的其他层 | 主要职责 |
| --- | --- | --- |
| [core](../src/core/) | 无 | 契约、权限、存储与基础能力 |
| [roles](../src/roles/) | core | 角色发现、配置和提示词 |
| [jobs](../src/jobs/) | core | 长作业与巡检 |
| [flow](../src/flow/) | core、roles、jobs | 图、状态、执行、验收和交付 |
| [ui](../src/ui/) | core、roles、flow | TUI、键盘及配置交互 |
| [omp](../src/omp/) | core、roles、jobs、flow、ui | 宿主集成、项目协调与会话 |
| [entry.ts](../src/entry.ts) | 装配上述各层 | 注册事件、命令、工具与渲染器，防止子会话递归加载 |

各层模块不得反向依赖根入口。宿主兼容差异优先收拢至 [host-adapter.ts](../src/omp/host-adapter.ts)。当前入口、工作区和会话仍有直接 SDK 调用。升级时还要检查这些调用者和真实事件形状。

[静态脚本](../scripts/check-loc.ts)用 TypeScript AST + Tarjan SCC 扫描 `src/**/*.ts`，强制 6 层单向依赖、全仓零运行时循环依赖（`SCCs > 1` 为 0）、单一权限内核入口、领域校验外壳隔离、内置角色 YAML 可满足性与文件/行长上限；配套 [质量与品味门禁](../scripts/check-quality.ts) 以棘轮约束总行数、高压文件、超大函数、高分支函数、空 `catch {}` 与胖类数量（只降不升）。私有 SDK 子路径、动态依赖、可读性和版本兼容仍需人工审查。

### 按改动定位模块

以下路径相对 `src/`，模块名省略 `.ts`。按变更触及的生命周期选读。

| 改动 | 从哪里追踪 |
| --- | --- |
| 数据契约、能力和日志 | `core/types`、`graph-types`、`capabilities`、`settings`、`doc-drift`、`doc-approval`、`external-sources`、`diagnostics`、`transcript`、`transcript-storage`、`log-redaction`。对话记录需考虑脱敏、登记归属、保留范围和清理 |
| 权限、路径和只读执行 | `core/authority`（统一权限编译内核、出口可满足性证明与静态防绕过入口）、`core/policy` 的工具筛选及 `TurnTracker`，结合 `scope`、`fs`、`git-files` 和 `sandbox` |
| 检查点、租约和持久化 | `core/store` 调用 `store-schema`、`store-board`、`store-mandate`、`store-jobs`、`store-outbox`、`store-publication`、`store-settlements`、`store-cancel`。连同迁移、旧库读取与并发写入一起验证 |
| 角色及流程配置 | `roles/loader`、`serializer`、`workflow-yaml`、`conditioning`，结合 `ui/role-studio` 检查读写往返 |
| 图的构造和调度 | `flow/graph`、`graph-presets`、`workflow`、`work-packages`（统一 `SubgraphPatch` 准入）、`swarm-batch`、`swarm-selection`（统一 `join="any"` 落选判定与胜者选择）、`swarm-workspace`、`machine`、`machine-handlers`、`machine-helpers`。实际执行看 `executor`、`orchestrator` |
| 运行态与裁定 | `flow/state`、`state-settlement`、`state-helpers`、`outcome-projection`（状态/待验/排序单一投影真源）、`execution-tier`（轻重执行分流）、`tracker`、`board`、`human-policy`、`decision-trail` |
| 交接、审核、写回 | `flow/handoff`、`handoff-verify`、`handoff-coverage`、`domain-verifiers`（可插拔领域校验外壳）、`blind-critique`、`settle-handoff`、`executor-gate`、`worktree`、`delivery`、`delivery-verify`、`delivery-target`、`publication`、`flow-changes`。核验证据看 `evidence`、`check-assertions`、`verification-ledger`、`fast-verify`、`media-check`、`algo-evidence` |
| 长作业与监督 | `jobs/runner`、`job-lifecycle`、`supervisor`。宿主会话中的进展采样、策略拦截熔断和取消联动见 `omp/session` |
| 宿主命令和工具 | `omp/commands`、`tools`、`flow-tool`、`flow-tool-start`、`flow-resume`、`flow-control`、`flow-preflight`（派前目录/信任/能力核对）、`flow-actions`、`flow-log-tail`、`flow-schema`、`graph-dispatch`、`workflow-fg`。四个 Flow 工具分别是 `enhance_flow_start`、`enhance_flow_status`、`enhance_flow_steer`、`enhance_flow_control` |
| 工作区与会话 | `omp/hub`、`hub-helpers`、`hub-outbox`、`workspace`、`trust`、`session`、`session-pool`、`session-delegation`、`agent-inheritance` |
| 输入、投递与关联复验 | `omp/flow-input-sync`、`omp/proxy-answer`（待答门禁与引用核验）、`flow-delivery`、`settlement-context`、`settlement-receipts`、`delivery-projection`、`delivery-inventory`、`flow-scope-sync`、`cross-flow-lineage`（仅显式 `supersedesFlowId` 继承） |
| 面板、状态与按键 | `ui/flow-room`、`flow-action-drawer`、`flow-graph-view`、`flow-cards`、`flow-formatters`、`keymap`、`overlay-actions`、`overlay-hints`、`kit`。同时检查宿主键位解析、宽字符排版与终端实际输入 |

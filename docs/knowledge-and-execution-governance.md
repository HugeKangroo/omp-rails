# 设计哲学、知识沉淀阶梯与 OMP 治理边界

本页记录 `omp-rails` 在**模型无关 Harness 架构**、**极简用户配置边界**、**项目级知识/文档治理**上的第一性哲学、外部参考取舍、与 OMP 原生能力（`manage_skill` / `memory` / `autolearn`）的边界拆分，以及当前实现与已知缺口。下一代演进蓝图见 [架构演进规划](plan-agent-flow-workflowz-2026-12-29.md)。

> **区分约定与事实。** 第 1–4 节为设计规范与后续改动约束；第 5 节标明当前版本的已落地能力与未满足缺口。

---

## 1. 宏观定位：模型无关的统一 Harness 与用户模型选择自由

1. **同一套架构服务所有模型，不造“弱模型特供分支”。**
   强模型与次级模型（如 Flash / Mini 档）在长任务中面临**同性质的结构性失误**：长上下文漏项、同会话自我肯定盲点、跳过实跑验证、报错循环绕圈、在多份文档里无序堆砌重复或未核实信息。`omp-rails` 的目标不是“用奇技淫巧把次级模型改造成强模型”，而是用一套统一的确定性底座（入口能力与审批隔离、过程防空转、出口实盘证据与按需干净上下文复核、知识防腐），让**任意模型都在各自能力上限内稳定、可验证、不破坏项目**。
2. **用户的模型选择完全自由。**
   架构不假定用户必须持有强评审模型，也不强制绑定某种大小模型搭配：单模型（含全次级模型）默认零配置继承 OMP 当前会话模型即可运行；需要分工时直接在 OMP 原生 `/model` 中为 `Rails Brain` / `Rails Worker` 选模型，最终模型组合完全由用户自主决定。
3. **极简意图配置与防参数膨胀铁律。**
   用户只表达**意图与风险偏好**，不手工调内部引擎旋钮。面向用户的设置面应收口为极少数一眼看懂的意图控件（如默认启用开关、通用严格档位 `rigor: fast | balanced | strict`、可选模型角色覆盖与一次性外部重试偏好），金额预算完全交由人工与渠道侧掌控；由单一策略表派生内部盲审/返修/督导参数，历史细分工程键仅作底层 JSON 兼容忽略。
   - **新增设置项三问闸门**：① 不能由现有 `rigor` 档位或上下文自动推导吗？② 不能做成项目内可复现脚本解决吗？③ 超过 20% 普通用户能用一句话说清改它有什么后果吗？**任一答“否”，禁止进入面向用户的设置面板。**
   - **项目级配置免手写**：`fastVerifyCommands`、`docSyncRules` 等项目事实优先由受控扫描提案生成、真人确认落盘，不要求用户背诵 JSON 结构。

---

## 2. 第一性原理：项目沉淀优先「可复现脚本 + 真源文档」，而非默认造 Skill

日常工作以**项目（目录）**为单位，但具体业务跨度很大（软件工程、数据处理、文档方案、脚本自动化、音视频/视觉创作、运维调研等）。模型在跨任务协作中最常见的退化不是“记不住”，而是**无治理堆积**：在多份文档里重复写过期信息、在未对齐事实时把猜测写成“项目真理”、或把本该确定性执行的步骤写成几百行自然语言提示词。

从第一性原理看，项目内可复用知识按**可靠性与上下文代价**严格分为 4 个层级，沉淀时**从高到低优先**，绝不倒置：

| 优先级 | 沉淀载体 | 适用什么 | 核心约束 |
| --- | --- | --- | --- |
| **1（最高）** | **可复现脚本 / 声明式流程 / 配置 / 机械校验器**（如 `scripts/`、`.omp/flows/*.md`、`.omp/workflows/*.js|py`、`.omp/plugin-overrides.json` 的 `fastVerifyCommands` 与 `docSyncRules`） | 一切能确定性执行、编排、转换、核验或兜底的逻辑（格式检查、多步流程拓扑与权限上限、内层批处理脚本、静态门禁等） | 必须有明确输入/输出与可失败反例；不依赖模型“自觉遵守”，Flash 类次级模型也能 100% 稳定复跑 |
| **2** | **单一真源文档（统一两层渐进结构）**（`SPEC.md` / `docs/SPEC.md` 需求真源；`README.md` 与 `docs/` 技术/架构文档） | **需求真源**只记人机共识的「目标 / 非目标 / 可观察功能与验收标准 / 全局约束 / 状态标记（已验收 vs 计划中）+ 末尾 3–5 条关键变更决策」（不写实现 `How`、版本靠 Git 历史）；**技术文档**记架构口径、术语表与验证边界 | 全部活文档统一遵循**两层渐进**：初期单文件不过度预拆，超行数预算后拆为「第 1 层薄总纲/索引 → 第 2 层按需子文档（如 `docs/spec/<domain>.md`、`docs/<topic>.md`，绝不拆第 3 层）」且按需只读相关子文档；唯一区分仅在修改权（`SPEC.md`/`docs/SPEC.md`/`docs/spec/**` 属人主权强审批，绝不私自修改） |
| **3** | **极简 `AGENTS.md`（瘦地图 + 强指针）** | 跨任务通用硬边界、禁区、项目入口命令，以及**触发指针表**（“做 X 事之前必须先读 Y 文档 / 跑 Z 脚本”） | 每轮常驻上下文（高 Context Load），必须设行数预算；每句话须通过 **No-Op Test**（删掉不改变模型行为就删） |
| **4（最谨慎，默认不建）** | **按需加载的交互/决策 SOP（Skill）** | **仅限**同时满足以下条件的流程：① 高频重复；② 无法脚本化（需要多步人机对齐、追问节奏或主观评审）；③ 写入 `AGENTS.md` 会严重污染常驻上下文 | 须带精准触发描述、受控体量（超长参考拆分）、写前去重与真人审批；单次任务结论与确定性逻辑一律不得写成 Skill |

**核心判断**：对于绝大多数项目，真正可复现、长期产生复利的资产是**有验证意义的脚本 + 单一真源文档 + 精简 `AGENTS.md` 路由指针**。自然语言 Skill 只是脚本与静态文档都无法承载时的最后一种按需 SOP 载体，绝不是默认首选。

---

## 3. 对 OMP 原生 `manage_skill` / `memory` 的审慎态度与职责拆分

实测 OMP（`>= 19.4.9`）已内置 `manage_skill`、`learn`、`retain`、`recall`、`reflect`、`memory_edit`、`context_notes`、`autolearn.enabled` 与 `~/.omp/agent/managed-skills/`。这套机制方便，但**缺乏治理时本身就是熵增陷阱**：

1. **全局命名空间污染与近亲复制**：模型完成相似任务时倾向于随手新建略微改名的全局 Skill（例如同一类主题出现多个名称近似、内容重叠的副本），无合并、无淘汰。
2. **自然语言配方无失效检测**：CLI 参数、接口或目录结构变化后，脚本会立刻报错暴露，而散文式 Skill 会静默继续误导后续会话。
3. **常驻 Context Load 膨胀**：每个全局 Skill 的描述都会持续参与路由与上下文竞争，稀释真正相关的项目约束，对 Flash 类弱模型尤甚。
4. **未对齐事实被私自固化**：后台或中途试错得出的片面结论一旦写入全局记忆或 Skill，会在后续无关项目里反复触发错误行为。

按根目录 `AGENTS.md` 的复用原则，**不重造 OMP 已有基础设施，但把“项目级治理与防污染边界”收归 `omp-rails`**：

| 能力域 | 归 **OMP 原生** 负责 | 归 **`omp-rails`** 负责 |
| --- | --- | --- |
| **个人跨项目软记忆**（个人偏好、通用习惯） | 原生 `retain`、`recall`、`memory_edit` 与 `~/.omp/agent/memories/` | 个人记忆由宿主管理。后台专员应关闭记忆和自动学习，禁止将试错内容写入全局状态。当前执行限制见第 5 节。 |
| **Skill 扫描与按需加载** | OMP 原生发现与加载机制 | 默认不生成新 Skill。后台专员不得自行调用 `manage_skill` 等工具写入全局内容。`.omp/skills/**` 受项目审批保护，体检检查缺失的头部信息、过长内容和近似重复。 |
| **项目级事实底座**（`AGENTS.md`、项目文档、快检与漂移规则） | OMP 原生只负责读取注入 `AGENTS.md` | 负责全生命周期治理：初始化对齐、目录落位约定、漂移检测、反膨胀/反死链/反重复体检，以及**证据化最小 diff 的真人审批闸门** |
| **踩坑后的经验沉淀** | 原生 `learn` 偏自由文本自动写全局 | 按第 2 节 4 级阶梯沉淀：先锁脚本/配置/校验器，再修单一真源文档，最后才以提案 diff 更新 `AGENTS.md` 或用户明确要求的极少数项目 SOP——**绝不未经对齐静默落盘** |

---

## 4. 外部生态参考（吸收什么，明确拒绝什么）

1. **Matt Pocock — `mattpocock/skills`**（重点参考 `writing-for-agents`、`grill-with-docs`、`write-a-skill`、`setup-matt-pocock-skills`）
   - **吸收**：
     - **Context Load vs Cognitive Load**：区分每轮必载的常驻上下文成本与人的组织成本，激进修剪 `AGENTS.md` 冗余叙述；
     - **强触发 Context Pointers**：用清晰前置触发词告诉模型“遇到什么场景必须打开哪份文档/跑哪个脚本”，减少漏读方差；
     - **No-Op Test**：不能改变模型默认行为的句子直接删除；
     - **先访谈对齐再落盘（`grill-with-docs`）**：先通过聚焦问答对齐目标、边界、术语表（Glossary）与关键决策（ADR），经人确认后再生成文档。
   - **明确拒绝**：不给普通项目默认铺装大量通用 Skill；不允许模型跳过真人 diff 审批直接修改 `AGENTS.md` / `CLAUDE.md`。

2. **Lauren Tan (`@poteto`) — `pstack`**（`cursor/plugins/tree/main/pstack`，衔接仓库历史笔记 `docs/pstack-tools-harness2-architecture-2026-12-01.md`）
   - **吸收**：
     - **`/correct` 沉淀阶梯**：消除重复错误时按「结构/边界 → 类型/配置 → 确定性静态检查/脚本 → 最小反例测试 → 文档最后」逐级固化，并要求新校验能实际拦截历史反例；
     - **`principle-build-the-lever`**：先在真实样本上跑通小样，再提炼最小可复跑脚本并验证其能区分正反例；
     - **`principle-attack-the-premise`**：同一报错跨修改反复出现时，停止盲目打补丁，构造判别性观察去证伪前提；
     - **反 AI Slop**：拒绝无依据的过度抽象、空洞套话和未实测的“看起来正确”。
   - **明确拒绝**：不靠纯提示词软约定替代宿主权限与交接证据校验；不默认把简单单域任务强制升级为重型多 Agent 编排。

3. **Harness² 历史对照实证**（见仓库历史笔记 `docs/pstack-tools-harness2-architecture-2026-12-01.md`）
   - **吸收**：区分“本次获选继续”“本次已验收”与“跨任务值得复用”；只在对照实测证明净收益（含时间与费用、不掩盖逐题倒退）时才升级为默认行为；目录检索优先于长列表截断。

---

## 5. 现状与已识别缺口（v2 Thin Harness 基线）

### 已落地能力
- **后台子会话**。[会话执行器](../src/runner/step-executor.ts) 每次尝试新建会话，传入 `memoryEnabled: false`，并通过可用的宿主设置接口请求关闭记忆后端、自动学习和 Advisor。工具可用性取决于宿主挂载、步骤模式和专员声明。第 3 节关于全局写入的要求仍需宿主能力配合，不能据此假定插件已逐一拦截所有相关工具。
- **规范文件与需求核对**。[治理检查](../src/core/doc-governance.ts) 识别内建保护路径（含 `.omp/flows/**`、`.omp/workflows/**`）、软链映射和项目自定义审批项。受保护改动禁止直接覆写（含原生 `task` 子代理）且必经独立盲审；未授权夹带改动在后台 `step-verify`/`run-verify` 直接驳回返修；`.omp/skills/**`、`.omp/agents/**`、`.omp/flows/**`、`.omp/workflowz/**`（含仓内同域软链）及显式计划（含中文规范/需求意图与文件名）的 `AGENTS.md`/`CLAUDE.md`/`SPEC.md` 经校验与盲审通过后自动写回并在回复开头披露规则变化。仅 `.omp/plugin-overrides.json`、`.omp/model-instructions/**`、`requireApproval: true`、越界或规则别名软链及超限不可撤回文件须先 `preview` 并在真人回合经确定性事实宿主弹窗确认（无 UI 自动拒绝、唤醒回合禁调 `apply`）。写回前在锁内重核规则与映射。
- **文档同步规则**。`docSyncRules` 的 `when` 匹配本次变更且没有任何 `docs` 路径随之变更时，提示检查文档。`requireApproval: true` 将 `docs` 匹配的路径列入强审批，即使这次没有改动 `when` 指定的源码。可信项目的自定义保护文件也必须复核。审批与复核均不能单独证明文档内容已经更新。
- **需求文档**。已有 `SPEC.md` 或 `docs/SPEC.md` 时，主会话获得路径提示。[独立评审](../src/runner/blind-review.ts) 启动后，提示词要求在影响项目目标或用户行为时读取相关条款。仅存在需求文件不会强制启动盲审，系统也没有逐条核验评审是否实际读过这些条款。
- **零成本项目知识库确定性体检**：[knowledge-audit.ts](../src/core/knowledge-audit.ts) 提供零 LLM 成本只读体检（`project_audit` 工具与 `/audit` 命令），检查 `AGENTS.md` 缺失/行数膨胀、统一的活文档两层渐进防膨胀（`doc_oversized`：`SPEC.md`/`docs/SPEC.md > 300` 行、`README.md`/`docs/spec/** > 400` 行、其余非归档活文档 `> 500` 行，自动跳过 `archive/`、`adr/` 与带日期历史快照）、Markdown 相对路径死链与越界链接（含根目录 `SPEC.md`）、根目录散落野文档、`.omp/skills/` 与 `.omp/agents/` 卫生，以及外层声明式 `Agent Flow` `.omp/flows/*.md`（schema、权限上限、并行写集重叠且豁免互斥 `when` 分支）和 `Agent` 层 `.omp/workflowz/*`（兼容 `.omp/workflows/*`）脚本引用/行数检查。
- **内置 SOP 克制原则与预算棘轮**：`skills/` 下严格收口为 **7 个**内置技能（由仓库门禁 `scripts/check-quality.ts` 机械锁死上限：总数 `<= 8`、自动触发 `<= 4`、单文件 `<= 80` 行、自动描述 `<= 220` 字符）：
  - **3 个自动按需触发**（自然语言直达，零日常干扰）：`interrogate`（只读：影响面 5 级安全证明 + Git 历史 `why` 考古 + 对抗审计 + SPEC 漂移核对）、`benchmark-check`（评测只读：性能/算法指标 7 连拷问；迭代爬山优化须走隔离 `dag_run` 或人工确认）、`product-ui-ux`（跨端美学与 UX 设计工作流：面向非设计师的产品参照系翻译、单屏小样竞优、审美克制与 UX 五态底线、Web/桌面/移动/TUI/图表实染看图自检与 `@vision` 盲审衔接）；
  - **4 个低频手动触发**（`disable-model-invocation: true`，0 常驻上下文）：`sharpen`（深度需求打磨与先对齐工作坊）、`doc-sync`（含重复错归类与红灯证伪转检查）、`skill-distill`、`unslop`。
- **极薄确定性 Harness 与原生复用**：遵循 [OMP 宿主能力边界](omp-host-contract.md)（通用权限与命令拦截归位 OMP 原生），4 主工具声明 OMP 原生 `approval(args)` 与 TypeBox 契约（[tools.ts](../src/host/tools.ts)）、宿主可核实确认写回与外部核实（[approval.ts](../src/host/approval.ts)）、原生 `ctx.startAgent` 接入 Agent Hub 并兼容原生 `wait`（[subagent-bridge.ts](../src/host/subagent-bridge.ts)）、通用冷启动 `<project-orientation>`（[orientation.ts](../src/core/orientation.ts)）、结构化 `acceptance` 与超长报告磁盘外置（[reports.ts](../src/runner/reports.ts)）、基于宿主 `approval` 元信息的工具能力分类（[tool-observation.ts](../src/core/tool-observation.ts)）、角色模型不可用回退与非破坏性断点封存（[step-executor.ts](../src/runner/step-executor.ts)、[step-verify.ts](../src/runner/step-verify.ts)）、复用 OMP 原生 `toolCallLoopGuard` 防循环、受信任项目 `fastVerifyCommands`（[fast-verify.ts](../src/runner/fast-verify.ts)）、统一只追加 DAG 调度与首选 `ovnfs` 全目录毫秒级零拷贝隔离、外部私有 Git worktree 自动降级（[ovnfs-iso.ts](../src/runner/ovnfs-iso.ts)、[workspace-driver.ts](../src/runner/workspace-driver.ts)、[dag-scheduler.ts](../src/runner/dag-scheduler.ts)）、v2 严格 AST 质量门禁（含 0 `src/` 注释与 Skill 预算棘轮，`scripts/check-quality.ts`）与实机 OMP RPC 发布门禁（`scripts/verify-release-gate.ts`）。
- **极简意图设置与原生模型角色**。[插件配置](../package.json) 仅公开 `mode`、`rigor`、`actionRetry`、`parallelism` 四项意图控件（其中 `parallelism` 支持自适应 `(N, M)` 并发池与 `/dag calibrate` 测速校准），后台脑/执行模型直接归位 OMP 原生 `/model` 的 `Rails Brain`（`rails-brain`）与 `Rails Worker`（`rails-worker`）角色（自动注册缺失标签，未绑定则兼容旧版 `brainModel`/`workerModel` 并回退继承主会话活跃模型）。`mode` 面向用户提供 `rails`（默认，兼容旧 `assist`：Rails 第一性提示词 + 护栏）、`native_prompt`（100% 保留 OMP 原生系统提示词 + Rails 护栏）与 `off`（纯原生 OMP），内部保留 `strict_coordinator` 作为自动化测试与护栏验证接口。`rigor` 决定返修轮次、盲审策略和失败升级阈值。
- **双闸门调研纪律（成熟先例优先 + 第一性原理过筛）**：禁止凭参数记忆闭门盲猜，同时避免对常规本地改动加戏——① **开局选路闸门（Gate A，主会话 + 调研模板）**：仅当仓内信息少且涉及开放架构/技术选型、算法与指标、UI/UX 范式或版本敏感外部 SDK/协议时，先经 `scout` 或 `dag_run(template="investigate"|"swarm_explore")` 查业界成熟先例与已知踩坑（主会话不直接调 `web_search` 或 `read(http/https)`），结合当前项目约束过筛（无契合先例时回到第一性原理）；`swarm_explore` 默认双路对比「业界成熟先例 / 主流基线」与「第一性原理 / 轻量化定制」；② **执行期卡点破局闸门（Gate B，后台节点 + 返修唤醒点）**：普通语法/类型/路径/调用方报错直接修；遇陌生外部依赖/平台黑盒行为或同类问题反复失败时，按「本地已安装依赖源码/锁文件与 `<5s` 最小探针 → 官方文档/规范/已知 Issue（`web_search` 或已挂载文档 MCP）→ 就地修通，仅在原路线被证实不可行时带证据调 `need_decision`」升级取证，阻止隧道视野空转。
- **一次性外部操作与重试偏好**。`actionRetry` 默认 `auto`，允许普通查询与可重试外部操作自由执行而不冻结；`hold`（或步骤显式设置 `retryable: false`）将该 `action` 步骤标记为一次性不可逆外部操作，在回执缺失或调用报错时暂停进入 `unconfirmed_action` 由真人核实，已执行外部调用后的说明返修自动锁定只读补证模式，绝不自动重放。

### 验证现状与缺口

- **执行边界**。纯读可由主会话直接回答。后台保留评审和失败记录，前台回复由 OMP 原样发送。`balanced` 必审文件写入交付与终点一次性不可逆外部操作（无 `acceptance` 的普通 `read`/`check` 免审），`strict` 必审每步，受保护改动不能免审。写入、本地核验（`check`）和外部操作（`action`）在创建或追加任务时检查能否建立隔离副本。启动前已有未提交编辑的普通文件在完整备份后默认自动写回（撤回精确还原写前内容）；启动后原件发生并发变化仍阻止覆盖。
- **本地验证**。单测与 16 组 OMP RPC 场景使用本地可控响应，覆盖权限、各档评审、拒绝后停止、主会话回复保留、脏 Git 叠加修改的自动写回与无损撤回、三态工具生命周期回滚与本地 `check` 核验。这些测试验证机制，不能证明真实模型的推理质量。
- **云端实测**。2026-12-16 在 OMP 19.6.1 上用 DeepSeek Flash、GLM 5.3 和 Qwen3.8 27B 分轮测试。此前模式对照共 81 次，覆盖三种入口与三档审核，估算约 2.01 美元。末轮严格总控加严格审核的三份开发候选均通过独立复跑，但三份回归测试都漏掉同一边界错误。另有一次伴随模式因隔离范围过窄超时，未交付。逐次数据见仓库中的 `docs/evidence/rails-modes-2026-12-16/mode-contracts.md`，证据目录不随插件分发。
- **后续抽检**。另用 `261c405` 做 3 次开发基线，修正不可隔离提示和 CoW 预览后做 12 次云端任务。修后严格总控加严格审核的 3 份开发候选各通过 512 组行为对照，所附测试仍全部漏检同一边界。脏 Git 严格组 2 次经受控 RPC 确认写回并撤回，1 次自拟校验失败后超时。伴随组出现一次主会话已直接编辑却称仍待确认。逐次结果见仓库中的 `docs/evidence/rails-delivery-261c405-2026-12-16/README.md`。
- **同题复测**。仓库中的 `docs/evidence/rails-review-retest-2026-12-16/README.md` 记录三模型的严格组与补充试验。相对 `3d1e53d`，最终版启动拒绝从 18/35 降到 2/14，完整交付仍为 8/12。七次对显式复核报告的追加审核累计 91.07 秒、约 0.039 美元。固定正反例盲审从 11/12 变为 10/12，未证明可安全取消终点复核。
- **证据局限**。此前 81 次样本早于终点必审、主会话回复保留和工作区修正。本次抽检没有重跑完整矩阵，各轮不能合并推断成功率。后台复核范围、主会话汇报准确性、跨领域交付质量和返修成本须分别核对。
- **补证和评审记录**。执行通过、独立评审通过和无未核验项分别判断。纯静态补查用 `read`（不允许 `verify`），需要运行本地测试、脚本或复算用隔离的 `check` 步骤（机械禁用写文件、MCP 与外部工具，不受上游未核验项阻塞）。可重试不代表没有副作用，存在缺口时不自动启动依赖它的外部操作（`action`）。新计划可明确引用上一份完整报告，按原件指纹核对。修复前后的同题结果、费用和盲审反例见仓库中的 `docs/evidence/rails-evidence-followup-2026-12-16/README.md`。
- **跨行业动态审核标准（Rubric）与两层对称编排（外层 `Agent Flow` + Agent 层 `Workflowz`）已落地**。代码、远端运维、3D/游戏资产、影视生成与深度调研等任务已通过统一的事前/事前验尸 Rubric 推导（机器可证伪项与真人主观 `unverified[]` 分离）、只读全观测 `Reviewer`（`YieldTool` 结构化裁决）、5 维单调 `CapabilityGrant`、原生 `local://rails/<runId>/` 交接，以及可沉淀至第 1 层的外层 `Agent Flow` `.omp/flows/*.md`（`when` 条件边 + `Brain` `kind: "replan"`）与 `Agent` 层 `.omp/workflowz/*.{js,ts,py}`（`%load`，兼容 `.omp/workflows`）完整闭环；完整对照见 [架构演进规划](plan-agent-flow-workflowz-2026-12-29.md)。

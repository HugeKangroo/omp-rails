# 设计哲学、知识沉淀阶梯与 OMP 治理边界

本页记录 `omp-rails` 在**模型无关 Harness 架构**、**极简用户配置边界**、**项目级知识/文档治理**上的第一性哲学、外部参考取舍、与 OMP 原生能力（`manage_skill` / `memory` / `autolearn`）的边界拆分，以及当前实现与已知缺口。

> **区分约定与事实。** 第 1–4 节为设计规范与后续改动约束；第 5 节标明当前版本的已落地能力与未满足缺口。

---

## 1. 宏观定位：模型无关的统一 Harness 与用户模型选择自由

1. **同一套架构服务所有模型，不造“弱模型特供分支”。**
   强模型与次级模型（如 Flash / Mini 档）在长任务中面临**同性质的结构性失误**：长上下文漏项、同会话自我肯定盲点、跳过实跑验证、报错循环绕圈、在多份文档里无序堆砌重复或未核实信息。`omp-rails` 的目标不是“用奇技淫巧把次级模型改造成强模型”，而是用一套统一的确定性底座（入口能力与审批隔离、过程防空转、出口实盘证据与按需干净上下文复核、知识防腐），让**任意模型都在各自能力上限内稳定、可验证、不破坏项目**。
2. **用户的模型选择完全自由。**
   架构不假定用户必须持有强 `brainModel`，也不强制绑定某种大小模型搭配：单模型（含全次级模型）默认零配置继承 OMP 当前会话模型即可运行；说明文档只提供客观参考与取舍提示，最终模型组合完全由用户自主决定。
3. **极简意图配置与防参数膨胀铁律。**
   用户只表达**意图与风险偏好**，不手工调内部引擎旋钮。面向用户的设置面应收口为极少数一眼看懂的意图控件（如默认启用开关、通用严格档位 `rigor: fast | balanced | strict`、可选模型覆盖与可选预算上限），由单一策略表派生内部盲审/返修/督导参数；历史细分工程键仅作底层 JSON 兼容覆盖保留。
   - **新增设置项三问闸门**：① 不能由现有 `rigor` 档位或上下文自动推导吗？② 不能做成项目内可复现脚本解决吗？③ 超过 20% 普通用户能用一句话说清改它有什么后果吗？**任一答“否”，禁止进入面向用户的设置面板。**
   - **项目级配置免手写**：`fastVerifyCommands`、`docSyncRules` 等项目事实优先由受控扫描提案生成、真人确认落盘，不要求用户背诵 JSON 结构。

---

## 2. 第一性原理：项目沉淀优先「可复现脚本 + 真源文档」，而非默认造 Skill

日常工作以**项目（目录）**为单位，但具体业务跨度很大（软件工程、数据处理、文档方案、脚本自动化、音视频/视觉创作、运维调研等）。模型在跨任务协作中最常见的退化不是“记不住”，而是**无治理堆积**：在多份文档里重复写过期信息、在未对齐事实时把猜测写成“项目真理”、或把本该确定性执行的步骤写成几百行自然语言提示词。

从第一性原理看，项目内可复用知识按**可靠性与上下文代价**严格分为 4 个层级，沉淀时**从高到低优先**，绝不倒置：

| 优先级 | 沉淀载体 | 适用什么 | 核心约束 |
| --- | --- | --- | --- |
| **1（最高）** | **可复现脚本 / 配置 / 机械校验器**（如 `scripts/`、`.omp/plugin-overrides.json` 的 `fastVerifyCommands` 与 `docSyncRules`） | 一切能确定性执行、转换、核验或兜底的逻辑（格式检查、数据清洗、构建、静态门禁、样本断言等） | 必须有明确输入/输出与可失败反例；不依赖模型“自觉遵守”，Flash 类次级模型也能 100% 稳定复跑 |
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
| **个人跨项目软记忆**（个人偏好、通用习惯） | 原生 `retain`/`recall`/`memory_edit` 与 `~/.omp/agent/memories/` | 不建第二套个人记忆库；受管后台专员强制 `memory=off`、`autolearn=off` 且禁止直调 `manage_skill`/`learn`/`memory_edit`/`retain`，避免中途半成品与幻觉回流污染个人记忆 |
| **Skill 扫描与按需加载** | OMP 原生自动发现与按需加载机制 | 不重造加载器、**默认不自动生成新 Skill**；对 OMP 原生 Skill 做**兼容读取 + 防守性治理**：① 原生模式（设置 `mode="off"`）不干扰宿主；② 受管后台阶段默认屏蔽 `state_mutate`（`manage_skill`/`learn`/`memory_edit`/`retain`），阻止后台偷偷向全局写 Skill；③ 把 `.omp/skills/**` 纳入强审批边界并支持零成本只读防腐体检（防缺头、超长、近亲重复） |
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
- **后台防污染隔离**：所有子步骤短命会话强制 `advisor=false`、`memory=off`、`autolearn=off`，并统一屏蔽 `manage_skill`/`learn`/`memory_edit`/`retain`/`context_notes`/`new_context`（见 [step-executor.ts](../src/runner/step-executor.ts)），彻底杜绝中途试错回流污染全局记忆或 Skill。
- **规范文件、需求真源与自定义 Agent/Skill 分层审批边界**：[doc-governance.ts](../src/core/doc-governance.ts) 识别 `AGENTS.md`、`CLAUDE.md`、`SPEC.md`、`docs/SPEC.md`、`docs/spec/**`（不区分大小写，含符号链接解析）、`.omp/agents/**`、`.omp/skills/**` 与 `.omp/plugin-overrides.json` 以及 `docSyncRules` 漂移；前台直接编辑与后台写回复用 `requireApproval` 规则。受保护改动先在 `dag_apply(preview)` 高亮，等用户下一轮明确同意后再由宿主确认。锁内重核规则与软链指向，按需发出 `SPEC.md` 同步/沉淀轻提醒，前台每轮为已有 `SPEC.md` 的项目注入 1 行路径指针，且默认触发零历史盲审（[blind-review.ts](../src/runner/blind-review.ts) 亦自动对照 `SPEC.md` 核查），配套 [doc-sync](../skills/doc-sync/SKILL.md)、[sharpen](../skills/sharpen/SKILL.md) 与 [interrogate](../skills/interrogate/SKILL.md) 闭环执行。
- **零成本项目知识库确定性体检**：[knowledge-audit.ts](../src/core/knowledge-audit.ts) 提供零 LLM 成本只读体检（`project_audit` 工具与 `/audit` 命令），检查 `AGENTS.md` 缺失/行数膨胀、统一的活文档两层渐进防膨胀（`doc_oversized`：`SPEC.md`/`docs/SPEC.md > 300` 行、`README.md`/`docs/spec/** > 400` 行、其余非归档活文档 `> 500` 行，自动跳过 `archive/`、`adr/` 与带日期历史快照）、Markdown 相对路径死链与越界链接（含根目录 `SPEC.md`）、根目录散落野文档，以及 `.omp/skills/` 与 `.omp/agents/` 的纯防守只读卫生检查（缺 frontmatter、超长、近亲重复）。
- **内置 SOP 克制原则与预算棘轮**：`skills/` 下严格收口为 **6 个**内置技能（由仓库门禁 `scripts/check-quality.ts` 机械锁死上限：总数 `<= 8`、自动触发 `<= 4`、单文件 `<= 80` 行、自动描述 `<= 220` 字符）：
  - **3 个自动按需触发**（自然语言直达）：`sharpen`（只读：概念重构 + 逐题访谈 + 可执行契约 3 合 1）、`interrogate`（只读：对抗审计 + 影响面 5 级安全证明 + Git 历史 `why` 考古）、`benchmark-check`（评测只读：性能/算法指标 7 连拷问；迭代爬山优化须走隔离 `dag_run` 或人工确认）；
  - **3 个低频手动触发**（`disable-model-invocation: true`，0 常驻上下文）：`doc-sync`（含重复错归类与红灯证伪转检查）、`skill-distill`、`unslop`。
- **极薄确定性 Harness 与原生复用**：4 主工具 TypeBox 契约（[tools.ts](../src/host/tools.ts)）、宿主可核实确认写回与显式预算续批（[approval.ts](../src/host/approval.ts)）、原生 `ctx.startAgent` 接入 Agent Hub（[subagent-bridge.ts](../src/host/subagent-bridge.ts)）、通用冷启动 `<project-orientation>`（[orientation.ts](../src/core/orientation.ts)）、结构化 `acceptance` 与超长报告磁盘外置（[run-store.ts](../src/runner/run-store.ts)）、同构子工具边界（只读按 `isHostReadOnlyTool` 白名单收口，写步骤继承完整 OMP 原生工具并屏蔽全局状态污染与递归工具）、确定性空转熔断（[loop-guard.ts](../src/core/loop-guard.ts)）、受信任项目 `fastVerifyCommands`（[fast-verify.ts](../src/runner/fast-verify.ts)）、统一只追加 DAG / Swarm 调度与真实 Git worktree 隔离合并（[dag-scheduler.ts](../src/runner/dag-scheduler.ts)、[worktree.ts](../src/runner/worktree.ts)）、v2 严格 AST 质量门禁（含 0 `src/` 注释与 Skill 预算棘轮，`scripts/check-quality.ts`）与实机 OMP RPC 发布门禁（`scripts/verify-release-gate.ts`）。
- **极简意图设置**：[package.json](../package.json) 面向用户仅暴露 6 项意图级全局设置（`mode`、`rigor`、`brainModel`、`workerModel`、`maxCostUsd`、`actionRetry`），`mode` 默认 `"assist"` 并支持 `"off"`（零侵入）与 `"strict_coordinator"`（严格只读总控），`rigor` 统一派生返修轮次、盲审策略与空转灵敏度。
- **查询失败偏好**。`actionRetry` 默认为 `auto`，查询失败可重试，设为 `hold` 时暂停核实。缺回执、可能已提交或成功后又失败时，两档都不自动重放。补证须由独立盲审对照原话与回执判断。它决定是否再次调用外部工具，与复核严格度独立，项目脚本无法统一控制宿主的工具调用。两种偏好都禁止为了返修报告而重复已成功的提交。用户能否准确预判这两种行为仍需实测。

### 明确缺口（后续按优先级补齐，当前不得宣称已具备）
1. **真实云端多档模型实测尚缺**：现有全量单测与 11 场景 `check:e2e` 均为零 API 费用的确定性本地/RPC 门禁；不同档位真实云端模型（含纯 Flash 次级模型与强模型）在 `fast` / `balanced` / `strict` 档位下的实际交付率、返工次数与 Token 成本对比尚待用户授权计费后执行实盘对照评测。

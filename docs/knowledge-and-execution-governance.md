# 设计哲学、知识沉淀阶梯与 OMP 治理边界

本页记录 `omp-enhance` 在**模型执行能力**与**项目级知识/文档治理**上的第一性哲学、外部参考取舍、与 OMP 原生能力（`manage_skill` / `memory` / `autolearn`）的边界拆分，以及当前实现与已知缺口。

> **区分约定与事实。** 第 1–3 节为设计规范与后续改动约束；第 4 节标明当前版本的已落地能力与未满足缺口。

---

## 1. 第一性原理：项目沉淀优先「可复现脚本 + 真源文档」，而非默认造 Skill

日常工作以**项目（目录）**为单位，但具体业务跨度很大（软件工程、数据处理、文档方案、脚本自动化、音视频/视觉创作、运维调研等）。模型在跨任务协作中最常见的退化不是“记不住”，而是**无治理堆积**：在多份文档里重复写过期信息、在未对齐事实时把猜测写成“项目真理”、或把本该确定性执行的步骤写成几百行自然语言提示词。

从第一性原理看，项目内可复用知识按**可靠性与上下文代价**严格分为 4 个层级，沉淀时**从高到低优先**，绝不倒置：

| 优先级 | 沉淀载体 | 适用什么 | 核心约束 |
| --- | --- | --- | --- |
| **1（最高）** | **可复现脚本 / 配置 / 机械校验器**（如 `scripts/`、`.omp/plugin-overrides.json` 的 `fastVerifyCommands` 与 `docSyncRules`） | 一切能确定性执行、转换、核验或兜底的逻辑（格式检查、数据清洗、构建、静态门禁、样本断言等） | 必须有明确输入/输出与可失败反例；不依赖模型“自觉遵守”，Flash 类次级模型也能 100% 稳定复跑 |
| **2** | **单一真源文档**（`docs/` 或项目约定的规范目录） | 架构/业务口径、术语表（Glossary）、关键决策记录（ADR）、接口契约、验证边界与已知缺口 | 每个主题只允许 1 份权威落位；区分「设计约定」与「实测事实」；严禁把单次排查过程日志堆进长期文档 |
| **3** | **极简 `AGENTS.md`（瘦地图 + 强指针）** | 跨任务通用硬边界、禁区、项目入口命令，以及**触发指针表**（“做 X 事之前必须先读 Y 文档 / 跑 Z 脚本”） | 每轮常驻上下文（高 Context Load），必须设行数预算；每句话须通过 **No-Op Test**（删掉不改变模型行为就删） |
| **4（最谨慎，默认不建）** | **按需加载的交互/决策 SOP（Skill）** | **仅限**同时满足以下条件的流程：① 高频重复；② 无法脚本化（需要多步人机对齐、追问节奏或主观评审）；③ 写入 `AGENTS.md` 会严重污染常驻上下文 | 须带精准触发描述、受控体量（超长参考拆分）、写前去重与真人审批；单次任务结论与确定性逻辑一律不得写成 Skill |

**核心判断**：对于绝大多数项目，真正可复现、长期产生复利的资产是**有验证意义的脚本 + 单一真源文档 + 精简 `AGENTS.md` 路由指针**。自然语言 Skill 只是脚本与静态文档都无法承载时的最后一种按需 SOP 载体，绝不是默认首选。

---

## 2. 对 OMP 原生 `manage_skill` / `memory` 的审慎态度与职责拆分

实测 OMP `19.4.9` 已内置 `manage_skill`、`learn`、`retain`、`recall`、`reflect`、`memory_edit`、`context_notes`、`autolearn.enabled` 与 `~/.omp/agent/managed-skills/`。这套机制方便，但**缺乏治理时本身就是熵增陷阱**：

1. **全局命名空间污染与近亲复制**：模型完成相似任务时倾向于随手新建略微改名的全局 Skill（例如同一类主题出现多个名称近似、内容重叠的副本），无合并、无淘汰。
2. **自然语言配方无失效检测**：CLI 参数、接口或目录结构变化后，脚本会立刻报错暴露，而散文式 Skill 会静默继续误导后续会话。
3. **常驻 Context Load 膨胀**：每个全局 Skill 的描述都会持续参与路由与上下文竞争，稀释真正相关的项目约束，对 Flash 类弱模型尤甚。
4. **未对齐事实被私自固化**：后台或中途试错得出的片面结论一旦写入全局记忆或 Skill，会在后续无关项目里反复触发错误行为。

按根目录 `AGENTS.md` 的复用原则，**不重造 OMP 已有基础设施，但把“项目级治理与防污染边界”收归 `omp-enhance`**：

| 能力域 | 归 **OMP 原生** 负责 | 归 **`omp-enhance`** 负责 |
| --- | --- | --- |
| **个人跨项目软记忆**（个人偏好、通用习惯） | 原生 `retain`/`recall`/`memory_edit` 与 `~/.omp/agent/memories/` | 不建第二套个人记忆库；受管后台专员强制 `memory=off`、`autolearn=off` 且禁止直调 `manage_skill`/`learn`/`memory_edit`/`retain`，避免中途半成品与幻觉回流污染个人记忆 |
| **Skill 扫描与按需加载** | OMP 原生自动发现与按需加载机制 | 不重造加载器；内置 `skills/` 严格限定为非确定性人机 SOP 且默认 `disable-model-invocation: true`（须用户显式调用），项目内优先脚本与文档而非鼓励滥建 Skill |
| **项目级事实底座**（`AGENTS.md`、项目文档、快检与漂移规则） | OMP 原生只负责读取注入 `AGENTS.md` | 负责全生命周期治理：初始化对齐、目录落位约定、漂移检测、反膨胀/反死链/反重复体检，以及**证据化最小 diff 的真人审批闸门** |
| **踩坑后的经验沉淀** | 原生 `learn` 偏自由文本自动写全局 | 按第 1 节 4 级阶梯沉淀：先锁脚本/配置/校验器，再修单一真源文档，最后才以提案 diff 更新 `AGENTS.md` 或极少数项目 SOP——**绝不未经对齐静默落盘** |

---

## 3. 外部生态参考（吸收什么，明确拒绝什么）

1. **Matt Pocock — `mattpocock/skills`**（重点参考 `writing-for-agents`、`grill-with-docs`、`write-a-skill`、`setup-matt-pocock-skills`）
   - **吸收**：
     - **Context Load vs Cognitive Load**：区分每轮必载的常驻上下文成本与人的组织成本，激进修剪 `AGENTS.md` 冗余叙述；
     - **强触发 Context Pointers**：用清晰前置触发词告诉模型“遇到什么场景必须打开哪份文档/跑哪个脚本”，减少漏读方差；
     - **No-Op Test**：不能改变模型默认行为的句子直接删除；
     - **先访谈对齐再落盘（`grill-with-docs`）**：先通过聚焦问答对齐目标、边界、术语表（Glossary）与关键决策（ADR），经人确认后再生成文档。
   - **明确拒绝**：不给普通项目默认铺装大量通用 Skill；不允许模型跳过真人 diff 审批直接修改 `AGENTS.md` / `CLAUDE.md`。

2. **Lauren Tan (`@poteto`) — `pstack`**（`cursor/plugins/tree/main/pstack`，衔接 [2026-12-01 笔记](pstack-tools-harness2-architecture-2026-12-01.md)）
   - **吸收**：
     - **`/correct` 沉淀阶梯**：消除重复错误时按「结构/边界 → 类型/配置 → 确定性静态检查/脚本 → 最小反例测试 → 文档最后」逐级固化，并要求新校验能实际拦截历史反例；
     - **`principle-build-the-lever`**：先在真实样本上跑通小样，再提炼最小可复跑脚本并验证其能区分正反例；
     - **`principle-attack-the-premise`**：同一报错跨修改反复出现时，停止盲目打补丁，构造判别性观察去证伪前提；
     - **反 AI Slop**：拒绝无依据的过度抽象、空洞套话和未实测的“看起来正确”。
   - **明确拒绝**：不靠纯提示词软约定替代宿主权限与交接证据校验；不默认把简单单域任务强制升级为重型多 Agent 编排。

3. **Harness² 历史对照实证**（见 [pstack-tools-harness2-architecture-2026-12-01.md](pstack-tools-harness2-architecture-2026-12-01.md)）
   - **吸收**：区分“本次获选继续”“本次已验收”与“跨任务值得复用”；只在对照实测证明净收益（含时间与费用、不掩盖逐题倒退）时才升级为默认行为；目录检索优先于长列表截断。

---

## 4. 现状与已识别缺口（2026-12-09 基线 `601f14b`）

### 已落地能力
- **后台防污染隔离**：受管专员会话强制 `advisor=false`、`memory=off`、`autolearn=off`（[session-pool.ts](../src/omp/session-pool.ts)），并将 `manage_skill`/`learn`/`memory_edit`/`retain`/`context_notes`/`new_context` 纳入受控写工具（[policy.ts](../src/core/policy.ts)、[capabilities.ts](../src/core/capabilities.ts)）。
- **指令文件真人审批与漂移提示**：[doc-approval.ts](../src/core/doc-approval.ts) 与 [doc-drift.ts](../src/core/doc-drift.ts) 将 `AGENTS.md`、`CLAUDE.md`（不区分大小写，含符号链接/花括号展开防绕过）与 `requireApproval: true` 文档强制划入人工审批，交付后提示非阻断 `docDrift`，配套 [doc-sync](../skills/doc-sync/SKILL.md) 执行证据化同步。
- **内置 SOP 克制原则**：`skills/` 下 6 个内置技能（`doc-sync`、`grill-me`、`interrogate`、`reframe`、`sharpen`、`unslop`）全部为无法脚本化的人机思考/交互 SOP，且均声明 `disable-model-invocation: true`。
- **执行可靠性基座（Batch 1–2）**：工具 Schema 完整字段说明（TypeBox 实盘验证）、通用冷启动 `<project-orientation>`（[orientation.ts](../src/core/orientation.ts)）、盲审新文件/非 Git 预览（[blind-critique.ts](../src/flow/blind-critique.ts)）、可恢复交接纠偏（[flow-payload.ts](../src/omp/flow-payload.ts)）、确定性空转检测与提前 `brainModel` 热升档（[loop-guard.ts](../src/core/loop-guard.ts)），以及已信任项目按需 `fastVerifyCommands`（[fast-verify.ts](../src/flow/fast-verify.ts)）。

### 明确缺口（后续按优先级补齐，当前不得宣称已具备）
1. **真实云端 Flash 次级模型基线实测缺失**：现有 1,037 个单测与 5 场景 `check:e2e` 为确定性本地/RPC 门禁；真实 Flash 档模型在单 Agent `auto_by_risk` 阈值（当前 `<2` 文件且 `<40` 行或纯文档跳过盲审）、总控降级服从率与工具一次正确率上的实测数据尚缺。
2. **项目级 `.omp/skills/**` 尚未默认并入强审批边界**：当前仅默认强制保护 `AGENTS.md` / `CLAUDE.md` 与 `docSyncRules` 标记项，尚未对项目内 `.omp/skills/**` 及文档新建落位施加同等强审批。
3. **缺少零成本的项目知识库确定性体检器**：尚未提供确定性脚本/工具扫描 `AGENTS.md` 行数膨胀、文档内路径死链、规则外野文档散落、以及项目/全局 Skill 的名称与触发词近亲重复。
4. **缺少面向任意业务项目的受控规范初始化与主动维护提案**：当前 `doc-sync` 仅覆盖交付后的被动手动同步，尚未提供“扫描项目 → 聚焦对齐 1 轮 → 优先沉淀脚本与单一真源文档 → 生成极简 `AGENTS.md` 地图与 `.omp/plugin-overrides.json` → 真人审批落盘”的完整闭环，也未在交付收口时按需主动弹出 1 句短选项询问是否同步规范。

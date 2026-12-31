# omp-rails 下一代架构演进与完整性规划（外层受控动态 `Agent Flow` + Agent 层原生 `Workflowz`）

> **状态说明（区分约定与事实）**：本文为 **架构演进规划与防退化总账**。
> - **重构前基线**：`omp-rails@0.16.3`（`8bd2f48`）。
> - **已发布状态（v0.17.0 – v0.17.5）**：Phase 1（`d6162c1` 原生 `local://` Handoff + `YieldTool` 盲审 + 去正则清理）、Phase 2（`cd1f22b` 5 维单调 `CapabilityGrant` + 物理 Diff 越界校验 + 只读全观测 `Reviewer`）、Phase 3（`33a99e2` 外层受控动态 `Agent Flow` `when`/`Brain` `replan`/`.omp/flows/*.md` + `Agent` 层 `%load` `Workflowz` + 体检扩展）、Phase 4（`fe24b05` 活文档同步与 `P-01..P-16`/`F-01..F-22` 核销）、收口补齐（`cfcec98`）、`v0.17.1`（两层对称定名 `Agent Flow` + `Workflowz` `.omp/workflowz/`、打通只读专员 `Workflowz` 隔离编排与 `StepMode` 预设合并修复）及 `v0.17.2`–`v0.17.5`（`read` 节点默认只读 `scout` 并发扇出、`native_prompt` 后台隔离节点提示词收敛与全链路单调 `CapabilityGrant` 加固）已全部发布；当前运行行为以 [运行架构](architecture.md)、[OMP 宿主边界](omp-host-contract.md)、[使用说明](../README.md) 及 `src/` 为准。
> - **重构铁律**：任一阶段动代码前与合入前，必须逐项核对第 1.5 节 **Agent 第一性收益代价标尺** 与第 8 节 **`P-01..P-16` 提示词契约表**、`F-01..F-22` 功能护栏表，先补齐等价正反回归测试再删旧实现，严禁静默偏移或丢失既有能力。

相关真源：[AGENTS.md](../AGENTS.md) · [运行架构](architecture.md) · [OMP 宿主边界](omp-host-contract.md) · [知识与执行治理](knowledge-and-execution-governance.md) · [OMP 推荐配置](omp-recommended-config.md) · [README.md](../README.md)

---

## 1. 定位、背景与第一性问题诊断（`v0.16.3` 基线 vs 待纠偏痛点）

`v0.16.3` 已经把隔离交付、盲审闭环、受保护文件硬边界、并发池和确认弹窗人话化做稳，但从第一性原理复盘，实现层仍存在 4 个结构性偏离：

1. **僵化的 4 格互斥 `StepMode` 替代了正交能力与分层授权**
   - 现状用 `read / check / action / write` 四个互斥盒子硬切工具面，导致跨模态或远端执行场景里 `Reviewer` 陷入两难：走 `read` 则缺只读探针/远端状态查验能力，走 `check` 则被禁用外部只读 MCP/SSH 工具，无法在不重跑副作用操作的前提下完成独立证伪。
2. **外层 DAG 缺少动态控制流原语，且缺少配置化编排复用入口**
   - 现状外层靠静态无条件 `steps[]` DAG 列表（仅支持被动 `extend` 追加），无法声明式表达“先探测后 `if/switch` 条件分流”、探测后自动唤醒 `Brain` 展开子图、以及 `.omp/flows/*.md` 与内层 `.omp/workflows/*.js|py` 的配置化复用。
3. **算力角色（`Brain` / `Worker`）与节点定义（`Agent`）混在一起**
   - 现状 `rails-brain` 仅用于只读/盲审/升级返修，当主会话选用偏弱或高速模型时，缺少由 `Brain` 承担复杂任务 Flow 规划与探测后 `replan` 的独立层；同时用户容易疑惑“为什么有 `Worker` 又有自定义 `Agent`”。
4. **Handoff 存在自造轮子，局部确定性代码越界猜语义**
   - 现状在 [reports.ts](../src/runner/reports.ts)、[context-economy.ts](../src/core/context-economy.ts)、[deliverable.ts](../src/core/deliverable.ts)、[agent-method.ts](../src/runner/agent-method.ts) 与 [blind-review.ts](../src/runner/blind-review.ts) 里重复实现了 600 字硬切割、`.omp-rails/reports/` 落盘、手写 Markdown TOC 提取、事后 `JSON.parse` 和 80 行正则解析 `VERDICT: PASS/REVISE/FAIL`，而 OMP `19.8.14` 原生已经完整提供了 `local://`、`agent://`、`output()`、`history://` 与增量 `YieldTool`。
   - 同时部分硬编码启发式（如非不可逆查询误锁 `lastExternalFailed`、中文文档别名正则、文本抠后缀与词表正则）越过了“确定性底座只守物理事实”的边界。

### 1.5 Agent 第一性、事前交互准则与「穷举 / 字符匹配 / 正则 / 硬规则」收益代价评估总则

#### 1.5.1 交互第一性准则（事前对齐、事中免盯屏自治、不转嫁普通文件审批）
- **询问集中在事前**：获取关键背景、核对需求边界、暴露冲突与协商验收/审核标准（Rubric）全部放在开工前一次性对齐。
- **事中默认全自治免盯屏**：任务启动后，除事前约定的 `Human Checkpoint` 与不可逆外部操作未知回执（`unconfirmed_action`）两类情况外，节点内工具能查清的事实或可逆技术分叉一律由 Agent 自主实证解决并在契约/交接中记录默认假设，严禁半途频繁 `need_decision` 让用户盯屏。
- **不转嫁普通文件逐个审批负担**：用户没有精力也没必要逐个判断 Agent 基于输入生成的普通文件能不能写——普通文件一律靠「`ovnfs` 隔离校验 + 独立盲审 + 5 层字节指纹一键撤回」免确认自动写回；必须真人拍板的治理/配置变更弹窗必须一眼看懂「为什么需要我确认 + 实际改了什么 + 点 Yes/No 的后果」。

#### 1.5.2 穷举、字符匹配、正则与硬规则的四问收益/代价标尺
**实现铁律**：引入或保留任何枚举表、字符串匹配、正则表达式或硬编码 `if` 规则前，必须逐项评估收益与代价：
1. **结构化协议优先**：能否用显式结构化契约（`YieldTool` schema、显式工具参数、原生 `ctx.ui.select` 返回值）或宿主原生元信息（`tool.approval`、`annotations.readOnlyHint`、`isReadOnlyAgent`）替代自由文本解析？
2. **物理出口对账优先**：能否靠底层物理事实（`ovnfs` 封存快照真实文件 Diff、字节指纹、进程退出码）在出口 100% 确定性兜底，而不是在入口猜 `bash`/`eval` 命令字符串？
3. **误伤率与维护熵增**：穷举行业后缀、同义词或 CLI 命令名往往“拦漏真越权、误伤正常行动、每遇反例就堆补丁”——若误伤与维护代价高于收益，直接删掉交给契约与独立 `Reviewer`。
4. **硬规则只守 4 条不可逆物理底线**：**① 不可逆外部副作用、② 受保护治理文件失控篡改、③ 主工作区未备份污染、④ 无限循环烧钱**；其余可逆路径与跨领域判断交由清晰契约 + Agent 自主实证 + 独立 `Reviewer` 证伪。

#### 1.5.3 存量代码「穷举 / 字符匹配 / 正则 / 启发式规则」逐项清理与替代对照表（6 项）

| 存量模块与问题代码 | 当前做法（高代价/易误伤） | 演进决策与替代方案 |
| --- | --- | --- |
| [blind-review.ts](../src/runner/blind-review.ts) | ~80 行中英文 `VERDICT` / `UNVERIFIED` / `0 fail` 正则解析自由文本 | **删除**：改为 OMP 原生 `YieldTool` 增量结构化 schema（`verdict`、`findings[]`、`unverified[]`、`summary`） |
| [decisions.ts](../src/core/decisions.ts) | 词表正则猜用户自然语言复合句是反问、暂缓还是取消 | **删除自然语言猜意图正则**：高危核实走原生 `ctx.ui.select`/`confirm` 确定性返回值；普通问答由主会话理解后传显式结构化控制动作 |
| [doc-governance.ts](../src/core/doc-governance.ts) | `RULE_DOC_ALIAS_RE` / `SPEC_DOC_ALIAS_RE` 中文别名正则猜用户是否授权改规范 | **删除中文别名正则**：改由启动契约显式结构化字段（如 `authorizedProtectedPaths`）或精确路径声明；未显式声明统一走 `preview -> apply(summary)` |
| [deliverable.ts](../src/core/deliverable.ts) · [context-economy.ts](../src/core/context-economy.ts) | `MEDIA_3D_EXTS` 20+ 后缀穷举、`BARE_MEDIA_PATH_RE`、`SUMMARY_HEADING_RE`、`WRITE_SCOPE_PATH_RE` | **删除文本抠后缀与标题切割正则**：改为工作区真实文件 Diff + `YieldTool` 结构化 `artifacts[]` + OMP 原生图像/MIME 能力判断 + 结构化 `writablePaths` |
| [policy.ts](../src/core/policy.ts) | 后台 `BASH_FS_MUTATORS` 命令名穷举与 `sed -i` / `perl -i` 字符串猜测 | **后台隔离节点删除命令名穷举**：通用命令安全归位 OMP 原生 Rust `crates/shell` + `bash.patterns`；写边界靠结构化路径快拦 + **`ovnfs` 封存快照真实文件 Diff 物理对账**（主会话仅保留极薄纯本地 `git` 前缀分流与受保护路径硬边界） |
| [settings.ts](../src/core/settings.ts) | `MODEL_INFRA_ERROR_RE` 穷举供应商报错文案 | **收敛**：优先读取错误对象结构化状态码/错误码字段，仅对无结构纯文本保留极简 HTTP 状态码/网络错误码兜底，禁穷举各家文案 |

---

## 2. 全局角色、算力分层与自顶向下四层拓扑

```mermaid
flowchart TB
    User["用户 (自然语言目标与确认)"] <--> Main["OMP 主会话 (总秘书 Secretary)"]
    Main -->|"对齐契约 / Rubric / 确认点"| BrainPlan["Brain 规划器 (rails-brain != 主会话模型时触发; 同模型零开销坍缩)"]
    BrainPlan -->|"生成或加载声明式 Flow Plan (.omp/flows/*.md)"| Flow["外层受控持久化 Flow Graph (演进 DAG + 条件边 + replan)"]
    Main -.->|"同模型直接生成"| Flow

    Flow -->|"FlowGrant ∩ AgentGrant"| W["通用 Worker (rails-worker 默认算力)"]
    Flow -->|"FlowGrant ∩ AgentGrant"| A["定制 Agent (.omp/agents/*.md)"]
    Flow -->|"fs=read + 全只读观测"| R["零历史 Reviewer (rails-brain 证伪)"]
    Flow -->|"多路对照"| J["Judge (rails-brain / judgeBatch)"]
    Flow -->|"关键分叉或不可逆操作"| HC["Human Checkpoint (回到主会话)"]

    W -->|"内层 Agent Plan + OMP eval workflowz (M_i)"| SubW["Tier 2 Subagents (agent / workpool / task)"]
    A -->|"内层 Agent Plan + OMP eval workflowz (M_i)"| SubA["Tier 2 Subagents (agent / workpool / task)"]
    R -->|"仅 allowedAgents=read_only"| SubR["只读 Subagents (scout 等)"]
```

### 职责边界一览

| 角色 / 层级 | 核心定位 | 负责什么 | 不负责什么 |
| --- | --- | --- | --- |
| **主会话（总秘书 Secretary）** | 对话入口与上下文守门人 | 保持低熵上下文；仓内事实先派 `scout`/`read`；事前对齐目标、边界、事前验尸风险与验收/审核标准（Rubric）；事中免打扰，仅在 `Human Checkpoint` 或不可逆外部核实处打断；事后自明人话交付 | 不做大范围代码/文件编辑、跑重测、长篇调研或重复核验 |
| **`Rails Brain`（`rails-brain` 算力层）** | 规划与证伪大脑 | ① 当 `rails-brain` 与主会话活跃模型不同时，负责生成初始 Flow 图与探测后的 `replan` 动态子图展开；② 承担零历史独立 `Reviewer`、`Judge` 及多次失败后的升级破局。与主会话同模型时规划层零额外调用坍缩 | 不承担日常批量机械执行 |
| **`Rails Worker`（`rails-worker` 算力层）** | 默认执行算力底座 | ① 未指定定制 `Agent` 时，直接作为通用 `Worker` 执行节点；② 指定定制 `Agent` 时作为其默认执行模型（专员 frontmatter 显式声明 `model` 时优先用专员模型） | 不代替独立盲审自证清白 |
| **定制 `Agent`（`.omp/agents/*.md`）** | 可复用的节点行为模板 | 在 `Worker` 或 `Brain` 算力之上定制专属提示词、Skills、`.omp/workflowz/*.{js,ts,py}`（兼容 `.omp/workflows/`）`Agent` 层 `Workflowz` 脚本、默认权限请求与驱动原生 `YieldTool` 的 `output` schema | 不可突破配置文件上限或上级动态收窄的授权 |

---

## 3. 两层对称协同编排：外层受控动态 `Agent Flow` + Agent 层复用 OMP `eval` `Workflowz`

**关键区分**：概念上两层都是 **`Plan`（意图、Rubric、事前验尸风险）+ 编排**，但**运行时载体刻意分层**——**外层绝不用 OMP `eval` 直接取代受控持久化 DAG**。

### 3.1 外层编排载体选型对比（为什么外层必须独立受控）

| 核心工程维度 | 路线 A：直接用 OMP `eval` 脚本取代外层 DAG | 路线 B：维持现有纯静态 `steps[]` DAG（`v0.16.3`） | 路线 C（采用）：**外层独立受控 Flow Graph（演进 DAG）+ 内层 100% 复用 OMP `eval` `workflowz`** |
| --- | --- | --- | --- |
| **断点持久化与崩溃恢复**（`F5` / `--restore` / `need_decision` 挂起） | **致命短板**：OMP `eval` 运行在内存态 Bun/Python 子内核（宿主明写 `Kernel-loss notice means reload setup`），进程退出或跨轮挂起时局部变量与调用栈无法落盘续跑 | **强**：每步原子落盘 `.omp-rails/runs/<sessionId>.json`，已过分支绝不重跑 | **强**：外层保持**可 JSON 序列化的持久化状态图**，节点、条件路由、返修轮次全部原子落盘，100% 保留断点续跑 |
| **`ovnfs` 多分支隔离、三路合并与 5 层指纹 `undo`** | **不满足**：`agent({ isolated: true })` 不支持多父写分支三路合并、写前字节备份、独立撤回栈及受保护文件签名屏障；主会话开 `eval` 还会被 `Bun.$`/`sh` 刺穿隔离 | **强**：`WorkspaceDriver` 完整掌控快照、三路合并、漂移阻断与 5 层 `undo` | **强**：外层独占管理 `ovnfs` 生命周期、合并与写回屏障；内层在已建好的隔离副本内自由跑原生 `eval` |
| **单调权限硬兜底与防弱模型跑偏** | **脆弱**：若外层是模型现场写的图灵完备 JS/Py 脚本，快模型易写出 `try/catch` 吞错、漏调盲审、死循环或绕过收窄授权 | **稳但死板**：宿主代码硬卡必审门禁与收敛上限，但锁死在 4 个互斥模式里 | **既稳又活**：模型只生成受控图结构与条件；**权限交集、必审门禁、收敛早停上限**由外层确定性引擎硬执行 |
| **动态编排表达力** | **极强**：原生代码表达力无上限 | **弱**：无条件边、无探测后自动重规划、节点角色与权限耦合 | **分层各司其职**：外层用 4 个轻量声明式原语解决跨节点路由/重规划/竞优/证伪环；节点内部批处理、临时校验器、`workpool`/`judgeBatch` **直接用原生 `eval` `workflowz`** |
| **全局 `(N, M)` 车道与门禁期实时 `steer`** | **割裂**：`eval` 子内核不感知同会话 3 计划公平车道，无法中断过期盲审并唤醒保活 Worker | **强**：`SessionPlanPool` + `StepSteerRegistry` 全局统筹 `N` 与 `M_i` | **强**：外层统筹全局车道与门禁实时中断，把 `M_i` 动态配额注入节点内层 OMP `eval` / `task` |
| **配置化定制与 `/audit` 可审性** | 自由脚本难以静态审计写集冲突、死环与权限越界 | 仅 TS 内置 5 个 `template`，用户不可扩展 | 外层 `.omp/flows/<name>.md` 为**结构化声明配置**（可做 Schema 校验与 `/audit` 零成本体检）；内层 `.omp/workflows/*.js|py` 为原生 `%load` 脚本 |

### 3.2 复用 / 借鉴 / 独立设计的清晰切分

1. **100% 直接复用 OMP 原生（零重复造轮子）**：
   - **内层 Agent 层编排**：在单个已隔离、已赋权限闭包的 Tier 1 节点内部（通用 `Worker`、定制 `Agent`、需并发查证的只读 `Reviewer`），直接开启并复用 OMP 原生 `eval` `workflowz`（`phase`、`agent()`、`workpool()`、`judgeBatch()`、`output()`、`wait()`、`%load .omp/workflows/*`）与 `task`；
   - **跨层 Handoff**：直接复用 OMP 原生 `local://`（`adoptArtifactManager`）、增量 `YieldTool`、`agent://`、`history://` 与 `read` 分段/`jq`（详见第 6 节）。
2. **独立设计并保留（演进现有 [dag-graph.ts](../src/core/dag-graph.ts) + [dag-scheduler.ts](../src/runner/dag-scheduler.ts)）**：
   - 外层持久化 `FlowScheduler`（演进 `DagScheduler`），独占掌控原子状态落盘、`ovnfs` 分支隔离与三路合并、5 层指纹 `undo`、`CapabilityGrant` 单调交集硬门禁、`SessionPlanPool` 公平并发车道、全阶段实时 `steer` 门禁中断、必审规则与宿主确认弹窗屏障。
3. **借鉴 `workflowz` 语义向外层 Flow Graph 轻量扩展 4 个声明式原语**：
   - **结构化条件边（`when` 谓词路由）**：读取上游节点经原生 `YieldTool` 产出的结构化 JSON 字段（如 `when: { step: "probe", path: "needsMigration", equals: true }`），不满足的支路自动标 `skipped`，安全实现 `if / switch` 分流而无需执行任意脚本；
   - **探测后动态重规划节点（`kind: "replan"`）**：前序探测/验证节点收口后自动唤醒 `Brain`（同模型则走主规划逻辑）读取最新 `local://` 证据与回执，向图尾安全追加（Append-Only）后续子图，把被动 `extend` 升级为 Flow 一等公民；
   - **节点「角色 + 正交权限 + 验证/Rubric」三元解耦**：外层节点不再写死 4 个互斥 `mode`，而是独立声明 `agent`（默认 `Worker` 或 `.omp/agents/<name>.md`）、`grant`（`CapabilityGrant` 单调交集）、以及 `verify` / `Reviewer` Rubric / `output` schema；有界 `Worker ⇄ 只读 Reviewer` 证伪循环仍内置为一等公民；
   - **声明式 `.omp/flows/<name>.md` 配置模板**：用 YAML frontmatter（参数、默认权限上限、节点拓扑、`when` 条件边、Rubric）+ Markdown（阶段意图）沉淀可复用业务流，保留 5 套内置领域中立预设（`implement`、`refactor`、`investigate`、`action`、`swarm_explore`），并支持 `/audit` 静态体检无环、写集不冲突与权限不越界。

---

## 4. 自顶向下单调权限委托模型（含细粒度路径 / URI / 工具规则）

用 5 维正交能力集 **`CapabilityGrant`** 取代僵化的 4 格互斥 `StepMode`，并在运行时强制执行单调交集不变量：

`OMP 宿主原生规则 ∩ ConfigCeiling ⊇ FlowGrant ⊇ AgentGrant ⊇ SubagentGrant`

```ts
interface CapabilityGrant {
  fs: "none" | "read" | "write";
  writablePaths?: string[];
  immutablePaths?: string[];
  deniedPaths?: string[];
  externalPaths?: { read?: string[]; write?: string[] };
  uris?: {
    local?: "read_shared" | "write_flow";
    ssh?: { read?: string[]; write?: string[] };
  };
  exec: "none" | "probe_or_verify" | "full";
  external: "none" | "read_only" | "mutating";
  oneShotIrreversible?: boolean;
  tools?: {
    allow?: string[];
    deny?: string[];
    mcpServers?: string[];
    allowMutatingMcp?: boolean;
  };
  delegate?: {
    maxDepth: 0 | 1 | 2;
    maxConcurrency?: number;
    allowedAgents?: string[] | "read_only" | "*";
  };
}
```

### 4.1 细粒度路径与工具权限的 5 条硬规则

1. **宿主全局配置硬天花板 + 后台 `autoApprove` 护栏**：
   - 顶层上限永远是 `OMP 宿主原生规则（tools.approval / deny / restrictedFolders / bash.patterns） ∩ .omp/plugin-overrides.json (ConfigCeiling)`，插件永远只收窄不放宽。
   - 后台子会话为免盯屏开启了 `autoApprove: true`（OMP 原生 `deny` 仍强制生效，但 `prompt` 级如 `git push *` 会被自动放行）；因此对宿主标为 `prompt` 的高危外部动作，节点未获显式 `external: "mutating"` + 目标授权时必须拦截或转 `Human Checkpoint`。
2. **四类路径 / URI 权限与 `ovnfs` 物理 Diff 兜底**：
   - **仓内路径（`writablePaths` / `immutablePaths`）**：结构化工具在调用前做快速拦截；**出口一律以 `ovnfs` 封存快照真实文件 Diff 做 100% 物理对账**（任何经 `bash`/`eval` 越出 `writablePaths` 或触碰 `immutablePaths` 的真实改动直接阻断并回滚，无需手写复杂 Shell 命令名解析器）；
   - **敏感禁读路径（`deniedPaths`）**：衔接 OMP 原生 `tools.restrictedFolders`，联网或处理外部不可信输入的节点可禁止读取 `.env*`、秘钥或隐私数据目录，防注入后外带；
   - **仓外大文件/素材目录（`externalPaths`）**：解决 3D、影视生成、游戏资产或多仓联调需读外部素材盘/导出成品到指定目录的需求——默认全禁，仅在项目配置或事前对齐契约显式声明时按只读/可写精细挂载；
   - **URI 命名空间分级（修正现有 `policy.ts` 一刀切禁写 URI）**：`local://rails/<runId>/contract.md` 与 `*.receipts.jsonl` 仅调度器可写、全体 Agent/`Reviewer` 严格只读（防篡改验收标准与伪造回执）；`local://flow/...` 开放节点交接读写；`ssh://host/<pathPrefix>` 区分获批远端写专员与仅只读（`read`/`grep`）的 `Reviewer`。
3. **读写同体工具元数据分级（零工具名正则猜测）+ `eval`/`task` 闭包防穿透**：
   - MCP、浏览器、LSP/Debug 优先依据 OMP 原生工具元数据（`approval === "read"`、MCP `annotations.readOnlyHint`、`LSP_READONLY_ACTIONS`、`DEBUG_READONLY_ACTIONS`）及配置显式覆盖区分 `read_only` vs `mutating`（配合 `allowMutatingMcp` 开关），让只读 `Reviewer` 能安全调用只读 MCP 查验远端状态；
   - 内层 `eval`（`tool.<name>()` / `agent()`）与 `task` 孙代理强制继承父节点当前 `CapabilityGrant` 交集（含 `writablePaths` 子集下传），杜绝父节点借道子代理或 `eval` 越权提权。
4. **新增编排配置目录纳入受保护治理路径**：
   - **`.omp/flows/**`**（外层声明式 `Agent Flow` 与默认权限）与 **`.omp/workflowz/**`**（兼容 `.omp/workflows/**`，`Agent` 层可执行 `Workflowz` 脚本）与 `.omp/agents/**`、`.omp/plugin-overrides.json` 一样列入受保护治理路径：全角色（含回退模式与子代理）禁直写，修改必经隔离盲审与披露/确认，防止执行期改流程自举提权。
5. **最小配置文件 Schema 草案（统一字段口径）**：
   ```jsonc
   // .omp/plugin-overrides.json（项目权限天花板与路径边界）
   {
     "settings": {
       "omp-rails": {
         "immutablePaths": ["scripts/eval/**", "bench/fixtures/**"],
         "externalPaths": { "read": ["/Volumes/Assets/ref-clips"] },
         "ceiling": { "external": "read_only", "tools": { "allowMutatingMcp": false } }
       }
     }
   }
   ```
   ```yaml
   # .omp/flows/remote-release.md（外层声明式 Flow 模板，支持 /audit 静态校验）
   ---
   name: remote-release
   description: 远端变更与只读复核标准流
   grant: { fs: read, external: mutating, tools: { mcpServers: ["ssh"] } }
   nodes:
     - id: probe
       agent: ops-scout
       grant: { external: read_only }
       output: { properties: { needsMigration: { type: boolean } } }
     - id: apply
       dependsOn: [probe]
       when: { step: probe, path: needsMigration, equals: true }
       grant: { external: mutating, oneShotIrreversible: true }
     - id: verify
       dependsOn: [apply]
       agent: reviewer
       grant: { fs: read, exec: probe_or_verify, external: read_only, delegate: { maxDepth: 1, allowedAgents: read_only } }
   ---
   阶段意图说明与默认验收 Rubric 补充。
   ```
   ```yaml
   # .omp/agents/asset-qa.md（Agent 层定制四要素）
   ---
   name: asset-qa
   description: 3D/影视资产只读技术质检专员
   grant: { fs: read, exec: probe_or_verify, externalPaths: { read: ["/Volumes/Assets"] } }
   workflowz: [".omp/workflowz/mesh_check.py"]
   output:
     properties:
       verdict: { enum: ["pass", "revise", "fail"] }
       summary: { type: string }
     optionalProperties:
       findings: { elements: { properties: { title: { type: string }, detail: { type: string } } } }
       unverified: { elements: { type: string } }
   ---
   专员指令、停止边界与质检规范。
   ```

### 4.2 旧 4 模式平滑兼容与 `Reviewer` 只读全观测

1. **旧 4 模式平滑映射（零破坏兼容）**：
   - `read` → `{ fs: "read", exec: "none", external: "none", delegate: { maxDepth: 1, allowedAgents: "read_only" } }`（只读补证返修时 `maxDepth: 0`）
   - `check` → `{ fs: "read", exec: "probe_or_verify", external: "none", delegate: { maxDepth: 1, allowedAgents: "read_only" } }`
   - `action` → `{ fs: "read", exec: "full", external: "mutating", delegate: { maxDepth: 1, allowedAgents: "read_only" } }`
   - `write` → `{ fs: "write", exec: "full", external: "mutating", delegate: { maxDepth: 1, allowedAgents: "*" } }`
2. **不可信项目强制安全上限**：锁死只读、禁扩展发现、禁外部与 `externalPaths`。
3. **`Reviewer` 的天然只读全观测定位（彻底解决远端执行评审死局）**：固定 `fs: "read"`（干净快照副本禁本地写/改/删），同时按交集开放 `exec: "probe_or_verify"`（`<5s` 本地探针）、`external: "read_only"`（远端 SSH/API/MCP 只读状态查验、`@vision` 图片/PDF/视频帧解码读取）与 `delegate: { maxDepth: 1, allowedAgents: "read_only" }`（并发派只读 `scout`）。

---

## 5. Agent 行为定制与跨行业动态审核标准（Rubric）

### 5.1 `.omp/agents/<name>.md` 定制四要素

复用 OMP 原生发现机制（`pi.pi.discoverAgents`），单个自定义 Agent 定义收敛为 4 个清晰维度：
1. **角色指令与停止边界**：stance、工作方法、禁止事项与完成判据；
2. **方法引用**：受控 `skills` / `autoloadSkills` 白名单，以及可在 `Agent` 层 `eval` 中 `%load` 的 `.omp/workflowz/*`（兼容 `.omp/workflows/*`）脚本；
3. **默认 `CapabilityGrant` 与模型角色**：声明所需最小权限与默认算力（留空继承 `rails-worker` 或 `rails-brain`）；
4. **结构化 `output` schema（JTD / JSON Schema）**：直接驱动 OMP 原生 `YieldTool` 增量分段提交与校验（同时供外层 `when` 条件边引用）。

### 5.2 跨行业通用审核标准（事前协商 + 事前验尸推导）

面向代码、远端运维、3D 资产、影视分镜生成、游戏制作与深度调研等不同工作，拒绝“硬编码行业角色爆炸”：
- **事前协商对齐（主会话）**：面对开放目标、跨模态产出或高风险交付，事前与用户对齐验收 Rubric，显式切分两类标准：
  - **机器可证伪项**：几何拓扑/面数/法线、文件格式与码率、帧率/时长、脚本退出码、无裁切渲染截图、远端只读状态回执、引文与数值交叉核对 → 交由确定性校验脚本与只读 `Reviewer` 核实；
  - **真人主观签收项**：画风审美、镜头节奏、实机手感、文案调性 → 明确归入结构化 `unverified[]` 坦诚提醒用户签收，既不假装机器已审，也不把机器能查的检查甩锅给用户。
- **自主推导兜底**：用户未提供细则时，由 `Brain` / `Reviewer` 依据任务模态与**事前验尸（Pre-Mortem）**视角自动推导 3–5 条最关键的可证伪标准，写入活任务契约。

---

## 6. Handoff 架构（100% 复用 OMP `19.8.14` 原生机制 + 3 项极薄增量）

经本机 `omp/19.8.14` 实盘探针验证，OMP 原生已具备完整的「URI 寻址 + 渐进式披露 + 增量结构化 `yield`」Handoff 体系：

### 6.1 直接复用的 OMP 原生机制（实测事实）

| 原生机制 | 实测行为（`omp/19.8.14`） | `omp-rails` 复用方式 |
| --- | --- | --- |
| **`local://<name>` + `adoptArtifactManager`** | 持久化会话中落盘 `<sessionArtifactsDir>/local/<name>`（`--no-session` 落临时目录）；子会话执行 `childSm.adoptArtifactManager(parentSm.getArtifactManager())` 后**跨 `ovnfs` 隔离工作区零拷贝读写同一 `local://` 空间**，零项目目录污染 | 替换 `.omp-rails/reports/<runId>/`，统一存放契约、长材料、脚本与回执 |
| **`YieldTool` + `finalizeSubprocessOutput`** | 声明 `output` schema 后自动挂载 `yield`，支持增量分段提交（如逐条 `yield({ type: ["findings"], data })`）及空闲自动组装；字段非法或漏调自动报错并给最多 3 次修正机会 | 替换事后 `JSON.parse` 与 80 行 `parseBlindReviewVerdict` 正则猜测，并直接供外层 `when` 条件边路由 |
| **`agent://<id>` + `eval` `output()`** | 产出超 `INLINE_OUTPUT_CHARS`（`11,500`）自动托管为 artifact；支持 `read("agent://<id>/findings/0")` 与 `await output(id, { format, query, offset, limit })` 按字段/分页查询 | 内层 `eval` `workflowz` 直接以 `agent://<id>` 串联上下游（注：实测 `ctx.startAgent` 仅作 Agent Hub UI/消息桥接，**不会**自动发布 `agent://<id>` 输出槽） |
| **`history://<id>` + `archive.transcript()`** | 支持 `?detail=brief&budget=4000&turns=-1` 多粒度折叠连续调用，需要细节时按 `turns` 与 `detail={ call: "full", result: "normal" }` 无损回溯原文 | 取代自定义截断摘要，实现“先浓缩交接、按需回溯原文” |
| **`read` 原生选择器 + 会话内换手** | 支持 `path:start-end`、`:raw`、代码声明大纲、JSON/JSONL `?q=<jq>`、多模态图片/PDF/视频解码；会话内有 `propose`、`/prewalk`、`checkpoint`+`rewind`、`/handoff` | 删除手写 Markdown TOC 提取与重复路径教学 |

### 6.2 `omp-rails` 仅需薄补的 3 个护栏事实

OMP 原生 `task` 明确标注：`completed` 仅表示子代理已 `yield`，声称的产物未经核实。因此只在原生 `local://` 上薄补 3 件事实：

1. **活任务契约单真源 `local://rails/<runId>/contract.md`**：仅调度器可写、全体节点只读，统一记录目标、用户原话、协商/推导的 Rubric、事前验尸风险点、中途 `steer` 与真人拍板记录。
2. **未截断客观工具回执底账 `local://rails/<runId>/<nodeId>.receipts.jsonl`**：仅调度器可写、全体节点只读，宿主 `tool_result` 钩子采集脱敏后的原始参数、退出码与输出（区分「Worker 自述 `yield`」与「宿主真实工具回执」），只读 `Reviewer` 直接用 `read("local://...receipts.jsonl?q=<jq>")` 核对证据。
3. **视觉预览暂存桥接**：继续约定临时渲染截图写入 `.omp-rails/ui-verify/`，封存时归档至 `local://rails/<runId>/ui-verify/<nodeId>/` 供 `@vision` `Reviewer` 与主会话直接 `read`。

---

## 7. 模块增删改演进蓝图与四阶段实施路径

严守 3 层单向依赖（`core -> runner -> host -> entry`）、零循环、零外部 npm 运行时依赖、单文件 `<= 420` 行、0 `src/` 注释、`src/` 总行数 `<= 12,000` LOC（负责人已批准 Phase 2–4 `CapabilityGrant` + 受控动态 Flow Graph 演进上限）：

| 动作 | 目标模块 | 变更要点 |
| --- | --- | --- |
| **删减/瘦身** | `src/runner/reports.ts`、`src/core/context-economy.ts`、`src/core/deliverable.ts` | 移除 `.omp-rails/reports/` 自定义落盘与 GC、600 字硬截断、手写 `extractMarkdownToc`、后缀穷举 `MEDIA_3D_EXTS`/`BARE_MEDIA_PATH_RE`/`SUMMARY_HEADING_RE`/`WRITE_SCOPE_PATH_RE` 与死板祖先距离裁剪 |
| **删减/替换** | `src/runner/agent-method.ts`、`src/runner/blind-review.ts` | 移除事后 `JSON.parse` 版 `outputMismatch` 与 80 行 `parseBlindReviewVerdict` 正则，改为原生 `YieldTool` 增量 schema（`verdict: pass/revise/fail`、`findings[]`、`unverified[]`、`summary`） |
| **去正则收敛** | `src/core/decisions.ts`、`src/core/doc-governance.ts`、`src/core/settings.ts` | 删除自然语言反问/取消词表正则与中文文档别名正则（改用原生 `ctx.ui.select` 与契约显式授权字段）；`.omp/flows/**` 与 `.omp/workflows/**` 纳入受保护路径；`MODEL_INFRA_ERROR_RE` 优先读结构化状态码 |
| **收敛修正** | `src/core/receipts.ts`、`src/runner/step-pipeline.ts` | 客观工具回执改写 `local://...receipts.jsonl`；仅 `oneShotIrreversible: true` 启用防重放锁定，消除普通查询因 `exitCode !== 0` 被误锁 |
| **重构升级** | `src/core/policy.ts`、`src/core/types.ts`、`src/runner/step-executor.ts` | 引入完整 `CapabilityGrant`（含四类路径/URI、`tools` 元数据分级、`delegate` 闭包）与 `intersectCapabilityGrants(parent, child)`；删后台 `BASH_FS_MUTATORS` 命令穷举，靠 `ovnfs` 封存 Diff 物理对账；子会话挂载 `adoptArtifactManager` 并开放 `Reviewer` 只读全观测 |
| **轻量演进** | `src/core/dag-graph.ts`、`src/runner/dag-scheduler.ts`、`src/core/templates.ts` | **保留持久化外层图调度底座**，增量加入 `when` 结构化条件边、`kind: "replan"`（唤醒 `Brain` 动态追加子图）、节点三元解耦与声明式 `.omp/flows/*.md` 加载器（**不**建外层 `eval` 脚本运行时，内层 100% 复用 OMP `eval` `workflowz`） |

### 四阶段实施顺序（每阶段独立闭环验证）

1. **Phase 1 — 原生 Handoff + `YieldTool` 换底瘦身**：接通 `adoptArtifactManager` 共享 `local://`、`contract.md`、`.receipts.jsonl` 与结构化盲审 `YieldTool`，同步删除报告落盘/TOC/后缀穷举/正则裁决与自然语言猜测正则，回归全部既有测试。
2. **Phase 2 — 单调正交权限 + 路径/工具细则 + 只读全观测 `Reviewer`**：落地完整 `CapabilityGrant`（含四类路径/URI、元数据读写分级、`eval`/`task` 闭包下传、`ovnfs` 封存 Diff 越界对账、`.omp/flows` & `.omp/workflows` 保护、后台 `prompt` 护栏）与旧 4 模式预设映射；打通远端只读观测盲审与解除普通查询误锁。
3. **Phase 3 — `Brain` 规划/重规划 + 受控动态 Flow Graph（演进 DAG）**：在 `dag-graph.ts` / `dag-scheduler.ts` 上增量加入 `when` 条件边、`replan` 节点（`rails-brain != 主会话` 时触发 `Brain`，同模型走主规划逻辑）、声明式 `.omp/flows/*.md` 模板加载，并接通节点内层 `%load .omp/workflows/*.js|py`。
4. **Phase 4 — 跨行业 Rubric 闭环 + 实盘快模型回归**：补齐多模态/远端/3D/调研代表性样例验证，运行 `bun run eval:live`（`deepseek/deepseek-flash`）做跨任务回归与费用/耗时对照，确保不倒退。

---

## 8. 提示词与功能完整性防偏移核对清单（已落地核销）

Phase 1（`d6162c1`）、Phase 2（`cd1f22b`）、Phase 3（`33a99e2`）与 Phase 4 已完成逐行核对与实测核销（所有项均已有源码承接位置与通过门禁证据；`eval:live` 结果见阶段收尾汇报）。

### 8.1 表 A：提示词契约完整性核对表（`P-01` 至 `P-16`）

| 编号 | 提示词契约与关键细节（不可偏移项） | 当前真源（`v0.16.3`） | 守卫测试 / 门禁 | 演进承接与验证状态 |
| --- | --- | --- | --- | --- |
| `P-01` | **主会话总秘书身份与零黑话自明沟通**：禁吐插件内部术语/工具/字段名（如 `DAG`/`dag_run`/`ovnfs`/`rigor`/`ActorCell`）；直说真实路径、`.gitignore`、Git 提交/分支禁造代称；言简意赅、说清楚不压缩、不人为限条数/行数/题数 | [playbook.ts](../src/host/playbook.ts)（`# Tone`, `CORE_MODEL`, `ALIGN_AND_REPORT_GUIDE`） | `INV-6`, `INV-7` | **已落地**：保留于 [playbook.ts](../src/host/playbook.ts)，`INV-6`/`INV-7` 通过 |
| `P-02` | **宿主系统提示词 7/7 原地折叠锚点 + `native_prompt` 零侵入 + 漂移降级告警**：保留 OMP `# Engineering` / `# Escalation` / `⁂ Delivery`，原地折叠 `# Tone`、目录 `read`、`# Separate checkouts`、`# Delegation`、`⁂ Workflow`、`⁂ Critical`、尾 `<critical>`；`native_prompt` 一字不改；锚点失配只告警一次并安全降级 | [playbook.ts](../src/host/playbook.ts)（`HOST_PROMPT_PATCH_RULES`, `detectHostPromptAnchorDrift`）· [check-omp-compat.ts](../scripts/check-omp-compat.ts) | `check:omp`, `INV-6` | **已落地**：`check:omp` 7/7 锚点与 `INV-6` 通过（`omp/19.8.14`） |
| `P-03` | **KV Cache 动静分离**：`before_agent_start` 仅注入会话恒定 `<=950` 字静态 `<omp-rails-playbook>`；易变状态封装瞬态 `<omp-rails-state>` 走 `context` 尾块（兼容唤醒 `role: "custom"`），空闲普通对话零改写 | [playbook.ts](../src/host/playbook.ts) · [entry.ts](../src/entry.ts) | `INV-6`, `INV-7` | **已落地**：恒定前缀与预算棘轮 `INV-6`/`INV-7` 通过 |
| `P-04` | **事前对齐、开局选路调研（Gate A）、事前验尸、Rubric 协商与 `ask` 铺垫**：仓内事实先查（禁问工具能查的事）；仓内少且涉开放选型时先查成熟先例再按约束过筛（无先例走第一性）；先复述目标/计划/验收标准/事前验尸风险；调 `ask` 前正文先铺背景与取舍（禁零铺垫甩表单），选项写清后果与唯一推荐理由，纯知会与待拍板分节 | [playbook.ts](../src/host/playbook.ts) | `INV-7`, `eval:live` | **已落地**：[playbook.ts](../src/host/playbook.ts) + [blind-review.ts](../src/runner/blind-review.ts) 事前验尸 Rubric，`INV-7` 通过 |
| `P-05` | **纯事件驱动与三路并行拆解指引**：派 `scout` 或后台即停轮等自动唤醒；禁轮询 `status`、禁 `wait`、禁 `proc://.../kill`、禁重叠 `scout + dag_run`；同目标独立写集并行拆步、续补/重叠走 `extend`/`steer`、无关不重叠并开限 3 | [playbook.ts](../src/host/playbook.ts) · [tools.ts](../src/host/tools.ts) | `INV-1`, `INV-7` | **已落地**：[dag-graph.ts](../src/core/dag-graph.ts) + [tool-apply.ts](../src/host/tool-apply.ts) 支持 `when`/`replan`/`flow`，事件驱动不变 |
| `P-06` | **全状态阶段规程与交付披露提示词**：`waiting_decision` 防唤醒自答；`unconfirmed_action` 正文直述禁二次弹窗；`ready_to_apply` 先 `preview` 再同轮 `apply(summary)` 且 `rejected_by_user` 立停禁绕过；`failed` 首段先交可用成果且自动重试限 1 次；改 `AGENTS.md`/`CLAUDE.md`/`SPEC.md` 自动写回后开头逐项披露规则与默认假设变化 | [playbook.ts](../src/host/playbook.ts) · [run-store.ts](../src/runner/run-store.ts) | `host-tools-and-playbook.test.ts`, `INV-7` | **已落地**：全状态阶段规程保留，`host-tools-and-playbook.test.ts` 与 `INV-7` 通过 |
| `P-07` | **子节点宿主底座冲突折叠**：隔离副本内禁手敲 `ovnfs` / `git worktree`，禁私自 `commit.draft()` / `git commit`，适配 `native_prompt` | [step-prompt.ts](../src/runner/step-prompt.ts)（`reconcileChildSystemPrompt`） | 单元测试 | **已落地**：[step-prompt.ts](../src/runner/step-prompt.ts) 适配 `YieldTool` 盲审与 `rails`/`native_prompt` |
| `P-08` | **子节点执行契约与宿主路径禁改令**：`HOST_PATH_GUARD` 禁改 `~/.local/bin` / 全局配置 / 软链 / 全局技能与记忆；冷启动 `<project-orientation>`；明确唯一交付介质（文件变更 vs 回复正文）；`need_decision(now\|batch)` 规则 | [step-prompt.ts](../src/runner/step-prompt.ts) | 单元测试 | **已落地**：叠加 `CapabilityGrant`（`writablePaths`/`immutablePaths`）与 `contractUri` 动态提示 |
| `P-09` | **内层并发配额 `M` 与内层 OMP `eval` `workflowz` 指引**：注入 `M` 预算；简单任务直做不滥开子代理；独立多目录/叶子分片用 `task` 或 `eval`（`agent`/`workpool`/`judgeBatch`/`%load .omp/workflows/*`），首用前 `read help://eval/*` | [step-prompt.ts](../src/runner/step-prompt.ts) | 单元测试 | **已落地**：`buildWorkflowzPromptBlock` 独立注入 `%load .omp/workflows/*`（`flow-graph-and-replan.test.ts` 通过） |
| `P-10` | **执行期卡点破局调研（Gate B）与负知识历史**：明确本地 bug 直修；陌生 SDK/平台或反复失败先查本地源码/锁文件与 `<5s` 探针 → 官方文档/Issue → 攻击并证伪前提；注入 `Previous failed attempts` 防重复踩坑 | [step-prompt.ts](../src/runner/step-prompt.ts) · [repair-policy.ts](../src/core/repair-policy.ts) | 单元测试 | **已落地**：完整保留于 [step-prompt.ts](../src/runner/step-prompt.ts) 与 [repair-policy.ts](../src/core/repair-policy.ts) |
| `P-11` | **停止条件与交接前 4 项自检**：存在性查询权威入口封顶防反编译漫游；首句直答、引用行号/退出码真实、范围准确限定、完整交付在有效介质 | [step-prompt.ts](../src/runner/step-prompt.ts) | 单元测试 | **已落地**：完整保留于 [step-prompt.ts](../src/runner/step-prompt.ts) |
| `P-12` | **保活热修订增量提示词**：`DELTA_LEAD`（`steer`/`verify`/`review`）与 `buildDeltaReviewPrompt` 要求只修驳回项或新纠偏，完整保留已核实成果不推倒重来 | [step-prompt.ts](../src/runner/step-prompt.ts) · [blind-review.ts](../src/runner/blind-review.ts) | `actor-cell-and-convergence.test.ts` | **已落地**：已适配 `YieldTool` 增量复核，`actor-cell-and-convergence.test.ts` 通过 |
| `P-13` | **独立盲审证伪灵魂**：四维核查（事实数值/推论一致/验收覆盖/差异与视觉媒体）；测试反退化 `<5s` 只读探针；改 `AGENTS.md`/`CLAUDE.md`/`SPEC.md` 拦截未确认硬规则须标 `[待确认]`；无清单时事前验尸推导 3–5 条 Rubric；`UNVERIFIED` 严守人机边界禁甩锅源码/脚本检查；隔离快照提交不误判；已成功一次性外部操作不因措辞打回 | [blind-review.ts](../src/runner/blind-review.ts) | 单元测试, `eval:live` | **已落地**：全量迁入只读全观测 `Reviewer` + `BLIND_REVIEW_OUTPUT_SCHEMA`（`flow-graph-and-replan.test.ts` 核验跨行业 Rubric） |
| `P-14` | **5 套领域中立编排预设提示词**：`implement`、`refactor`（事前验尸分析）、`investigate`（先例+第一性过筛）、`action`、`swarm_explore`（先例 vs 第一性双路对照及竞优中立裁判表） | [templates.ts](../src/core/templates.ts) | 单元测试 | **已落地**：保留 5 套内置预设并与 `.omp/flows/*.md` 声明式加载统一经 `resolveDagLaunchPlan` 入口 |
| `P-15` | **工具契约描述与自明确认弹窗文案**：`dag_run` 描述 `<=1500` 字棘轮；`formatApprovalDetails`、`verifyHostApplyApproval`、`verifyHostActionRetryApproval`、`verifyHostExternalReconciliation` 用人话讲清确认原因、变更要点、可否撤回及 Yes/No 后果（无粉红大象禁用词） | [tools.ts](../src/host/tools.ts) · [approval.ts](../src/host/approval.ts) | `INV-7`, `host-tools-and-playbook.test.ts` | **已落地**：新增 `flow`/`replan`/`when`/`workflows`/`grant` schema（`kit.any()` 适配 TypeBox），`INV-7` 与 `check:e2e` 通过 |
| `P-16` | **7 个内置按需/手动 Skills**：自动触发 `interrogate`、`benchmark-check`、`product-ui-ux`；手动触发 `sharpen`、`doc-sync`、`skill-distill`、`unslop`（`<=8` 总数 / `<=4` 自动 / `<=80` 行 / `<=220` 字描述棘轮） | [skills/](../skills/) · [check-quality.ts](../scripts/check-quality.ts) | `check:quality` | **已落地**：7/8 总数、3/4 自动、`check:quality` 通过 |

### 8.2 表 B：功能与工程护栏完整性核对表（`F-01` 至 `F-22`）

| 编号 | 功能 / 护栏能力（不可丢失项） | 当前真源（`v0.16.3`） | 守卫测试 / 门禁 | 演进承接与验证状态 |
| --- | --- | --- | --- | --- |
| `F-01` | 极简 4 项意图设置（`mode`/`rigor`/`actionRetry`/`parallelism`）+ `/model` 原生 `rails-brain`/`rails-worker` 自动注册与旧 `brainModel`/`workerModel` 兼容 | [package.json](../package.json) · [settings.ts](../src/core/settings.ts) | `core-settings-and-governance.test.ts` | **已落地**：保持 4 项极简设置不变 |
| `F-02` | 主会话白名单工具面收口、无限具体文件/URI `read`、只读 `scout` 窄口 `task`、纯本地 Git `bash`（自动写 `.git/info/exclude`）与防绕过拦截 | [policy.ts](../src/core/policy.ts) · [entry.ts](../src/entry.ts) | `INV-1`, `policy.test.ts` | **已落地**：统一与 [capability-grant.ts](../src/core/capability-grant.ts) 对齐，`INV-1` 通过 |
| `F-03` | 无模型主动逃生门、仅可信 UI 会话真实隔离/写回故障被动自动回退并记 `~/.omp/rails-fallback.jsonl` | [approval.ts](../src/host/approval.ts) · [tools.ts](../src/host/tools.ts) | `INV-2` | **已落地**：完整保留，`INV-2` 通过 |
| `F-04` | 受保护文件全角色（含 `sub` 子代理与回退模式）硬拦截 + 分层写回（明确计划的规则文档与 `.omp/skills`/`.omp/agents`/`.omp/flows`/`.omp/workflows` 盲审后自动写回并披露；`plugin-overrides.json`、`model-instructions`、`requireApproval: true`、软链与未声明夹带强制 `preview -> apply(summary)` 签名屏障 + 弹窗确认 + 确认前后双查漂移） | [doc-governance.ts](../src/core/doc-governance.ts) · [policy.ts](../src/core/policy.ts) · [approval.ts](../src/host/approval.ts) | `INV-3`, `extended-preview.test.ts` | **已落地**：已纳入 `.omp/flows/**` 与 `.omp/workflows/**`；删除中文别名正则改为显式点名或 `authorizedProtectedPaths` |
| `F-05` | `immutablePaths` 冻结只读路径（项目配置 + 单次任务）执行期写拦截与 `verify`/写回前改动集双闸门 | [doc-governance.ts](../src/core/doc-governance.ts) · [policy.ts](../src/core/policy.ts) · [step-verify.ts](../src/runner/step-verify.ts) · [run-verify.ts](../src/runner/run-verify.ts) | 单元测试 | **已落地**：已并入 `CapabilityGrant.immutablePaths` + `collectStepPathViolations`（`capability-grant.test.ts` 通过） |
| `F-06` | `ovnfs` 首选隔离驱动（Git 干净/脏/无提交仓、非 Git 目录、`scopeDir`、`.gitignore` 任务产出全闭环）+ 外部私有裸仓 Git worktree 降级 + `ovnfs` 故障显式告警 + 只读清理摩擦不误杀已通过步骤 | [ovnfs-iso.ts](../src/runner/ovnfs-iso.ts) · [workspace-driver.ts](../src/runner/workspace-driver.ts) · [paths.ts](../src/core/paths.ts) | `INV-5`, `check:e2e` | **已落地**：原样保留，`INV-5` 与 `check:e2e` 16/16 通过 |
| `F-07` | 并行多分支三路合并、同文件/二进制冲突保留补修与 `balanced`/`strict` 整单首次驳回或纯文本冲突的 `integrate-fix-1` 有界自动补修 | [run-verify.ts](../src/runner/run-verify.ts) · [workspace-driver.ts](../src/runner/workspace-driver.ts) | `runner-worktree-and-dag.test.ts` | **已落地**：保留在外层持久化 Flow Graph 中，单测通过 |
| `F-08` | 多方案竞优模式（`deliveryPolicy="select"` / `join="settled"` 容错裁判 / `select` 晋升唯一冠军并清理淘汰工作树 / `discard` 全部放弃） | [dag-graph.ts](../src/core/dag-graph.ts) · [run-store.ts](../src/runner/run-store.ts) | 单元测试 | **已落地**：与 `when` 条件边与 `skippedByWhen` 收敛共存 |
| `F-09` | 启动前脏工作区普通文件免弹窗叠加自动写回、执行期原件并发漂移阻断、写前字节级备份与 5 条按指纹校验独立撤回栈（`undo`，超大未备份文件提前明示） | [fs-diff.ts](../src/runner/fs-diff.ts) · [run-delivery.ts](../src/runner/run-delivery.ts) · [plan-pool.ts](../src/runner/plan-pool.ts) | `check:e2e` | **已落地**：原样保留，`check:e2e` 通过 |
| `F-10` | 有界 `ActorCell` 保活增量修审（`revise`/`verify`/`steer` 热唤醒，`fail`/停滞/振荡/模型升级冷重启）与 `CONVERGENCE_GRACE_ROUNDS` 收敛宽限及早停 | [step-pipeline.ts](../src/runner/step-pipeline.ts) · [repair-policy.ts](../src/core/repair-policy.ts) · [child-scope.ts](../src/runner/child-scope.ts) | `actor-cell-and-convergence.test.ts` | **已落地**：对接 `YieldTool` 与有界 `MAX_REPLANS_PER_RUN=2`（单测通过） |
| `F-11` | 全阶段正交实时纠偏（`StepSteerRegistry`：运行期 `steer`/`followUp`、门禁期 `steer` 立即中断过期复核、Agent Hub 聚焦会话用户直发消息同步进验收契约） | [step-verify.ts](../src/runner/step-verify.ts) · [subagent-bridge.ts](../src/host/subagent-bridge.ts) | `steer-and-resource-control.test.ts` | **已落地**：纠偏统一同步进 `local://rails/<runId>/contract.md` |
| `F-12` | 一次性不可逆外部操作三态生命周期（`start`/`result`/`unexecuted`）防重放账本、`ctx.ui.select` 真人核实、只读补证锁与 `allowActionRetry` 二次授权（并修正普通查询 `exitCode !== 0` 误锁） | [receipts.ts](../src/core/receipts.ts) · [step-pipeline.ts](../src/runner/step-pipeline.ts) · [approval.ts](../src/host/approval.ts) | `check:e2e` | **已落地**：`externalIssue`/`requiresReconciliation` 严格绑定 `isOneShotIrreversible`（`capability-grant.test.ts` + `check:e2e` 通过） |
| `F-13` | 视觉（图片/PDF）与 3D/音视频/游戏资产管道（`ui-verify` 归档、`@vision` 自动路由、核查 `Reviewer` `readPaths` 防假审自动补记 `unverified`） | [reports.ts](../src/runner/reports.ts) · [blind-review.ts](../src/runner/blind-review.ts) | 单元测试 | **已落地**：归档迁至 `local://rails/<runId>/ui-verify/`；淘汰后缀穷举 |
| `F-14` | 用户原话交接（最近 6 条、`briefTurns`、同轮失败重开复用、跨话题隔离）与真人答复资格门控（捕获原生 `ask`、拦截唤醒回合自答） | [entry.ts](../src/entry.ts) · [tools.ts](../src/host/tools.ts) | `host-tools-and-playbook.test.ts` | **已落地**：同步写入 `local://rails/<runId>/contract.md` |
| `F-15` | 同会话多独立计划并发池（`SessionPlanPool` 3 槽位 + 饥饿优先公平车道 + 显式 `runId` 路由）与百分比自适应 `(N, M)` 资源池、5s 负载滞回降载及 `/dag calibrate` UI 测速回写 | [plan-pool.ts](../src/runner/plan-pool.ts) · [resource-pool.ts](../src/core/resource-pool.ts) · [pool-calibrate.ts](../src/runner/pool-calibrate.ts) | `steer-and-resource-control.test.ts` | **已落地**：完整保留，单测通过 |
| `F-16` | 四层子任务生命周期收口（`holdsRun` 异步子作业等待、跨轮/销毁级联回收、Agent Hub `parentAgentId`/`rootSessionId` 层级树与线性计划单句柄折叠） | [child-scope.ts](../src/runner/child-scope.ts) · [subagent-bridge.ts](../src/host/subagent-bridge.ts) | `actor-cell-and-convergence.test.ts` | **已落地**：`isLinearPlan` 排除 `when`/`replan` 防止误折叠（`flow-graph-and-replan.test.ts` 通过） |
| `F-17` | 角色模型故障 60s 冷却回退主会话模型 + 全模型不可用/进程退出非破坏性断点封存（`paused`/`interrupted: true`，支持 `F5`/`Alt+R`、`omp --restore`、`/dag resume`、自然语言「继续」无损续审续跑） | [settings.ts](../src/core/settings.ts) · [step-executor.ts](../src/runner/step-executor.ts) · [status-ui.ts](../src/host/status-ui.ts) | `check:e2e` | **已落地**：完整保留，`check:e2e` 通过 |
| `F-18` | 跨单近期交付锚点（`recentDeliveries` 保留最近 2 次已完成交付摘要供跨任务与 `/compact` 后承上启下） | [context-economy.ts](../src/core/context-economy.ts) · [playbook.ts](../src/host/playbook.ts) | 单元测试 | **已落地**：`reportDir` 统一引用会话级 `local://rails/<runId>/` |
| `F-19` | 零成本项目知识库体检（`project_audit` 与 `/audit`：活文档两层行数预算、死链、根目录野文档、`.omp/skills` 与 `.omp/agents` 卫生、宿主权限基线/`ovnfs`/`rails-brain`/提示词锚点只读诊断） | [knowledge-audit.ts](../src/core/knowledge-audit.ts) · [flow-loader.ts](../src/core/flow-loader.ts) | `core-settings-and-governance.test.ts`, `flow-graph-and-replan.test.ts` | **已落地**：扩查 `.omp/flows/*.md`（schema、权限上限、并行写重叠且豁免互斥 `when`）与 `.omp/workflows/*` |
| `F-20` | 工程静态与发布门禁（3 层单向零循环、零外部 npm 运行时依赖、单文件 `<=420` 行、总行数 `<=12,000`、0 `src/` 注释、0 空 `catch`、`INV-1..7`、`check:omp` + `watch:omp`、16 组 `check:e2e`、`eval:live`） | [check-loc.ts](../scripts/check-loc.ts) · [check-quality.ts](../scripts/check-quality.ts) · [verify-release-gate.ts](../scripts/verify-release-gate.ts) · [eval-live.ts](../scripts/eval-live.ts) | `check`, `check:e2e`, `eval:live` | **已落地**：`12,000/12,000` LOC、0 循环、0 注释、16/16 E2E 通过（含双通道确定性弹窗与 `(N, P, M)` 自动规划） |
| `F-21` | **细粒度路径 / URI / 工具权限闭包与物理对账**：宿主 `config.yml` 天花板交集与后台 `prompt` 动作护栏；仓内 `writablePaths`/`immutablePaths` + `ovnfs` 封存真实 Diff 越界阻断；`deniedPaths` 衔接 `restrictedFolders`；仓外 `externalPaths` 按契约显式放行；`local://`（契约/回执只读）与 `ssh://` 分级；MCP/浏览器/LSP/Debug 元数据级 `read_only`/`mutating` 切分；`eval`/`task` 孙代理权限交集下传 | [capability-grant.ts](../src/core/capability-grant.ts) · [policy.ts](../src/core/policy.ts) · [child-scope.ts](../src/runner/child-scope.ts) · [step-executor.ts](../src/runner/step-executor.ts) | `capability-grant.test.ts`, `check:e2e` | **已落地**：Phase 2（`cd1f22b`）全维度闭环通过 |
| `F-22` | **Agent 第一性反穷举 / 反正则退化门禁**：按第 1.5 节四问收益代价标尺逐项清除存量猜测正则/命令与后缀穷举；禁止后续新增自然语言/Shell 字符串猜测正则或行业后缀穷举表 | [AGENTS.md](../AGENTS.md) §2.1 · [tool-observation.ts](../src/core/tool-observation.ts) · [doc-governance.ts](../src/core/doc-governance.ts) · [blind-review.ts](../src/runner/blind-review.ts) | `check:quality`, `eval:live` | **已落地**：已删除 `BASH_FS_MUTATORS`、正则裁决解析、中文文档别名正则等存量猜测表 |

### 8.3 重构防偏移四条硬规程

1. **先映射后动刀**：每个 Phase 在提交说明中列出涉及的 `P-*` 与 `F-*` 编号及其新承接模块，并说明删除了哪些存量穷举/猜测正则。
2. **先测试后删旧**：替换任何旧轮子（如 `.omp-rails/reports` 落盘、`parseBlindReviewVerdict`、`BASH_FS_MUTATORS`、`decisions.ts`/`doc-governance.ts` 正则）前，先写好覆盖原有正反边界的新回归测试并跑通，再删旧实现。
3. **不变量变动必请示**：凡触碰 `test/unit/philosophy-invariants.test.ts`（`INV-1..7`）任一断言，立即停下向负责人说明原因并获批准，严禁静默放松。
4. **阶段门禁全通过**：每阶段结束必须通过 `bun run check`、`bun run check:e2e`、`auditProjectKnowledge` 零问题；凡涉及提示词、编排或权限策略改动，加跑 `bun run eval:live`（默认 `deepseek/deepseek-flash`）防止强模型掩盖护栏缺陷。

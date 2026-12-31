# omp-rails v2 运行架构与边界

本文说明 `omp-rails` v2（Thin Code-Driven Harness）的模块职责、执行流、复用边界与已知限制。旧版 v1（Form B 4.1 万行重状态机）完整封存于 Git tag `archive/v1-form-b`。

- [OMP 宿主边界](omp-host-contract.md) · [使用说明](../README.md) · [知识与执行治理](knowledge-and-execution-governance.md) · [开发规范](../AGENTS.md) · [架构演进规划](plan-agent-flow-workflowz-2026-12-29.md)

---

## 1. 宿主与插件的职责

OMP 提供会话、原生专员发现和 Agent Hub。插件负责把用户的要求交给执行者，调度依赖、记录证据，并在写回前核对交付条件。

1. **调度**。主会话通过 `dag_run`、`dag_control`、`dag_apply` 和 `project_audit` 协调任务。代码管理依赖、受控并发（自适应并发车道，单次任务可通过 `maxConcurrency` 下调至 `1..12`）、多分支合并或竞优择一（`deliveryPolicy: "merge" | "select"`）、命令校验、自动返修及基础设施异常下的模型回退与断点封存暂停；单会话工具循环检测直接复用 OMP 原生 `model.toolCallLoopGuard`。
2. **工作区**。`write`、`check` 和 `action` 复用 `WorkspaceDriver`。默认遵循 OMP 的 `isolation.backend`（`auto`）与 `ovnfs.path`（兜底 `~/.local/bin/ovnfs`），首选极薄 `ovnfs` 驱动覆盖整仓 Git（干净/脏/初始仓）、非 Git 目录与 `scopeDir` 子目录：毫秒级零拷贝并统一隔离所有项目文件（仅排除 `.omp-rails/`、`.ompignore`、不可信项目秘钥与固定工具链缓存/虚拟环境如 `node_modules`/`.venv`/`__pycache__`/`*_cache`），普通与 `.gitignore` 任务产出均完整走通快照、干净副本校验、盲审、备份与写回（Git 仓并行合并同时执行 Git 三路合并与非追踪 `source` 文件级合并）。未安装 `ovnfs`（或用户把 `isolation.backend` 设为非 `auto`）时，Git 仓自动回退外部 Run 私有裸仓（`~/.omp/rails-workspaces/<hash>/<runId>/repo.git`）+ detached worktree + 轻量环境桥接（零主仓分支污染，仅交付非 `.gitignore` 文件）；非 Git 目录与 `scopeDir` 的写步骤明确提示安装 `ovnfs` 或 `git init`。只有 `write` 产生文件候选，验收后才可写回，受保护文件另需先预览再经宿主确认框写回。
3. **上下文与有界 `ActorCell` 保活收敛**。节点执行期在 `runStepPipeline` 内维护有界 `ActorCell` 会话槽位：Worker 与零历史独立盲审（Brain）首次启动均为干净 `createAgentSession`，本轮结束后保持休眠保活；当 `fastVerify` 失败或盲审经 `YieldTool` 返回结构化 `verdict: "revise"` 且问题严格收敛、模型未切换时，直接唤醒保活会话做 `O(Δ)` 增量修订与增量复核；一旦盲审返回 `verdict: "fail"`、检测到同类问题重复或零改动停滞（`repeatedIssues` / `zeroChange`），或跨越 `rigor` 模型升级阈值，立即彻底销毁双会话冷重启换前提重攻，节点收口时确定性 `dispose`。子会话经 `adoptArtifactManager` 共享 `local://rails/<runId>/` 空间并受 5 维 `CapabilityGrant` 单调闭包约束（见第 4 节）。
4. **过程可见性、层级树与全阶段正交纠偏**。通过 `ctx.startAgent` 挂接原生 Agent Hub（含 `onMessage` 回调），同时向所有 Worker 与盲审子会话的 `createAgentSession` 透传 `parentAgentId`（指向所属 DAG 泳道 ID，多路集成盲审挂于主会话）、`rootSessionId` 与 `agentDisplayName`，使 OMP Agent Hub 树视图（`t`）与 Activity 子树过滤（`s`）完整呈现 `Main → DAG 泳道 → Worker / 盲审 → 孙 Agent` 自顶向下层级并准确归属当前会话树；`StepSteerRegistry` 按活跃阶段正交处理控制信号：Worker 运行期实时调用 `steer` / `followUp`；校验或盲审期收到默认 `steer` 时立即 `abort` 正在运行的过期门禁并唤醒保活 Worker 落实新要求后重审，显式 `deliverAs="followUp"` 则不打断当前门禁、待本轮复核跑完后再唤醒 Worker 接续，所有纠偏同步写入 `userBrief` 供盲审验收。
5. **交付证据与唯一产出载体**。`write` 的唯一交付物是隔离工作区文件变更（Diff）；`read`、`check` 与 `action` 的唯一交付物是最终助手回复正文（`check` 在进入干净校验快照前确定性拦截仅写于临时副本却在正文中引用的驻留文件）。`check` 与 `action` 均采集脱敏命令/调用与真实退出码回执至 `receiptPath` 供盲审直接核对底账，但仅不可重试的一次性 `action`（`retryable: false` / `actionRetry="hold"`）启用防重放锁，`check` 绝不触发 `unconfirmed_action`。需要人工决定时，可通过 `need_decision` 暂停相应分支。

---

## 2. 执行主路径

```mermaid
flowchart TB
    User["用户（自然语言）"] <--> Main["OMP 主会话（总 Agent + 精简无黑话手册）"]
    Main -->|"dag_run / dag_control / dag_apply / project_audit"| Sched["DagScheduler（Append-Only DAG + 原子 JSON）"]
    Sched -->|"ctx.startAgent"| Hub["OMP 原生 Agent Hub / HUD / agent://"]
    Sched -->|"mode=read"| Read["纯静态只读分析，有上游写入时读取集成副本"]
    Sched -->|"mode=check"| Chk["一次性隔离副本内运行本地验证/复算（禁用写文件/MCP/外部工具）"]
    Chk --> DGate
    Sched -->|"mode=action"| Act["隔离副本内执行外部操作，保留回执"]
    Act --> DGate
    Sched -->|"mode=write"| Wt["独立隔离工作区（首选 ovnfs / 回退私有 Git worktree）+ 短命同构写会话（全套 OMP 原生工具 + need_decision）"]
    Read --> DGate["只读查证 / 干净快照校验 → 按需盲审"]
    Wt --> Gate["封存改动 → 执行适用的校验 → 按需独立盲审"]
    Gate -->|"合并分支，阻断未解决的冲突"| Cand["最终候选与整单验收"]
    Cand -->|"普通文件通过全部检查后自动写回 / 受保护改动预览确认 / 指纹核对后撤回"| Repo["项目真实工作区"]
```

### 关键执行规则

- **进度与交付**。[步骤统计](../src/core/deliverable.ts)由状态栏、通知、工具、主会话和交付报告共用。分数表示通过步骤数与计划总步数。每步只计一次，`pending` 复用调度器的前置条件判定，区分「待启动」和「等待前序步骤」。待答问题单独决定何时提醒，不能作为新步骤重复计数。集成校验、待确认和写回属于计划阶段，步骤全部通过也不能据此声称已写回。
- **主会话与只读交付**。主会话自主选择直接答复、澄清或调用 `dag_run`。读文件和生成文本都不会自动创建任务。需要独立核查时可选择 `investigate`（可隔离目录默认 `mode="check"`，不可隔离目录自动退化为 `mode="read"`）或自定义计划。即使开启 `strict_coordinator`，主会话也可直接回答纯读问题。该模式限制前台可执行的操作，后台是否必须审核另由 `rigor` 和步骤要求决定。
- **核查结论**。后台通过任务记录保存步骤状态、复核结果、报告路径和失败原因。主会话负责向用户解释，插件不改写 `assistant_message`。后台复核只覆盖实际送审的结果，不能据此保证主会话转述准确。
- **调度入口**。单步、模板和自定义步骤共用 `DagScheduler`（单计划最多 24 步，单波并行按 `maxConcurrency` 限流，默认上限 4 路）。模板包括 `implement`、`action`、`investigate`、`refactor`、`swarm_explore`。最后一种支持 2 到 4 路只读、本地核验（`check`）、外部操作或竞优写入（`branchMode="write"` 自动开启 `deliveryPolicy="select"` 并为 `synthesize` 启用 `join="settled"`）分支，最后由只读步骤汇总。自定义步骤通过 `dependsOn` 声明依赖：`join="all"`（默认）等待前序全部通过；`join="settled"`（仅限 `mode="read"` 汇总/裁判步骤）待全部前序终结且至少 1 路通过即启动，并把失败/跳过支路以简洁状态摘要送入裁判。未指定模板和步骤时默认使用 `implement`。启动和追加含 `write`、`check` 或 `action` 的计划前先准备隔离基线；不能建立副本时同步返回原因，不登记新任务或消耗待交接的原话。
- **任务分流与极薄业务策略层（交互式 OMP 衍生 + 加强，单一真源 [policy.ts](../src/core/policy.ts)，宿主边界见 [omp-host-contract.md](omp-host-contract.md)）**。目标有歧义、涉及多模块取舍或不可逆操作前先对齐验收条件和操作边界（开局选路与执行期卡点破局双闸门调研纪律见[知识与执行治理](knowledge-and-execution-governance.md)）。某支路受阻时，其余独立支路仍可继续。插件**不再维护自造通用 Shell 解析器与通用权限引擎**——通用命令准入、危险命令 `deny`、`git push` 原生审批与专用工具引导全部归位 OMP 原生（`tools.approval` / `bash.patterns` / `bashInterceptor` / `toolInterceptor`），插件的 4 个注册工具声明准确的 OMP 原生 `approval(args)` 级别与 `formatApprovalDetails`，并统一以 `ctx.agent.kind` 区分主会话与子代理；[policy.ts](../src/core/policy.ts) 仅保留极窄业务红线：
  - **主会话职责白名单与防绕过护栏（100% 复用 OMP 原生分类）**：`assist` 不再维护手写黑名单，也不设读次数/字数截断预算，而是复用 OMP 原生 `discoverAgents`、`isReadOnlyAgent`、`SPECIAL_TOOL_NAMES`、`HIDDEN_TOOLS` 与 `getAllTools()` 描述符：主会话默认保留无次数限制的本地具体文件 `read`（支持已知本地文件、图片预览、报告与 `skill://`/`proc://`/`agent://`）、非 MCP 只读扩展、宿主会话元工具（`learn`/`manage_skill`/`goal`/`propose`/`update_notes` 等）、`dag_*`、纯本地 Git 窄口 `bash`（复用 `GIT_CMD_PREFIX`/`stripGitHeredocLines` 拒绝管道/重定向/命令替换及非 Git 命令，危险 Git 仍归 OMP 原生 `bash.patterns`/`bash.gitGuard`；执行 `git add`/`commit` 时若存在 `.omp-rails/` 自动确保 `.git/info/exclude` 排除内部目录）以及**只读专员窄口 `task`**（机械校验 `discoverAgents` + `isReadOnlyAgent` 且禁止 `isolated`/自定义 `tools`，如内置 `scout`）。将 5 个搜索工具（`glob`/`find`/`grep`/`ast_grep`/`web_search`）与目录/远程网页/PDF 读取 `read(目录|http/https)` 归口至只读 `scout` 并发侦察汇总（深度多源调研走 `dag_run`）；可写/省略 `agent` 的 `task`、所有文件编辑、`eval`/`lsp`/`debug`、浏览器、MCP 与非只读扩展工具默认隐藏或拦截并路由 `dag_run`（领域中立：凡含 2+ 互不依赖子目标、维度或独立产出文件，引导拆为无互依并行 `steps`）。`strict_coordinator` 保持严格测试接口定位，隐藏并拦截全部 `task`/`bash`/`wait`；
  - **受保护治理文件硬边界（全角色/全模式）**：内建受保护文件（`AGENTS.md`/`CLAUDE.md`/`SPEC.md`/`docs/spec/**`/`.omp/agents/**`/`.omp/skills/**`/`.omp/flows/**`/`.omp/workflows/**`/`.omp/model-instructions/**`/`.omp/plugin-overrides.json`）及项目自定义 `requireApproval` 路径（含软链）无论通过结构化工具还是 `bash` 显式写/删，在任何模式（含 `direct` 回退与 `ctx.agent.kind === "sub"` 子代理）一律拦截并强制经 `dag_run` 隔离复核；
  - **活跃任务隔离与基线防漂移**：存在活跃未收口后台任务时，拦截主会话窃读/篡改 `.omp-rails/runs`、改写/复制隔离工作区，以及在主仓执行会改变工作区基线的 Git 写操作；
  - **后台步骤契约**：Worker 仅守住步骤模式边界（`write` 越出副本拦截、`action`/`check` 禁本地编辑、`check` 禁外部工具、`write`/`check` 禁 `git push`、一次性外部动作返修锁只读，以及项目 `.omp/plugin-overrides.json` 与单次 `dag_run` 声明的 `immutablePaths` 冻结只读路径——除调用前工具守卫外，步骤封存后、执行 `verify` 前再做确定性改动集拦截并在集成校验与写回前兜底复核，防止评测/基准脚本遭篡改后伪造校验通过）；
  - **异常自动回退与严格模式**：主会话不再提供供模型主动申请的 `direct` 绕过入口；若在可信交互会话中遇到 `dag_run` 隔离/启动异常或写回 `apply_failed`，自动回退原生普通工具（保留受保护文件红线）并向 `~/.omp/rails-fallback.jsonl` 追加溯源日志，新开会话后自动恢复隔离（想完全关闭保护请直接在设置中切 `mode="off"`）。需要无回退、纯只读主会话时使用 `strict_coordinator`。
- **Prompt Cache 保护（动静分离）**。`before_agent_start` 仅向 `systemPrompt` 注入整场会话字节恒定的静态 `<omp-rails-playbook>`；易变的近期交付索引、活跃任务锚点、阶段规程与临时直通说明封装为瞬态 `<omp-rails-state>`，仅在存在上述动态状态时经 `context` 钩子附在最新一条消息尾部（兼容异步唤醒 `role: "custom"`），避免任务状态切换打穿前缀 KV 缓存；空闲普通聊天回合直接返回 `undefined`，对 OMP 消息流零改写（主会话上下文展示与读取折叠由 OMP 原生接管）。
- **隔离区只读透视与防越权**。主会话禁止直接读写 `.omp-rails/runs` 与 `active-run.json` 内部状态，也禁止对 `.omp-rails/worktrees` 或 `~/.omp/rails-workspaces` 执行改写或 shell 复制，但允许主会话用原生只读工具（`read`、`grep`、`glob` 等）直接查看隔离工作区中的候选文件与预览产物。前台保护拦截与后台写入边界共用[文件目标解析](../src/core/tool-observation.ts)。
- **交接原话**。同会话、同工作目录暂存最近 6 条未交接的用户原话，避免 `input` 和 `before_agent_start` 重复记入。`dag_run`、`extend`、`resume` 和 `answer` 省略 `briefTurns` 时取全部。显式值必须为正整数，只取最后 N 条。超过现有条数时使用全部，零条可用时仍能启动。参数非法时保留原话，成功交接后消费整份快照。裁剪只影响本次输入，已记入任务的要求继续保留，后续澄清优先。
- **记录范围**。切换会话或会话分支、在其他目录接收输入、收到非用户启动的前置事件，以及成功取消整单、写回、撤回或放弃后清空待交接内容。另在当前会话内存保留上次派工选中的原话。仅同轮、同目录、同一前序任务失败或取消后重开时可复用，异步唤醒不会授予答复权限。新用户输入、换会话、切目录或放弃交付后失效。任务原话首次超过 1,200 字符时保存至原生会话 `local://rails/<runId>/_user-brief.md`（并同步至活契约 `local://rails/<runId>/contract.md`），修订后按内容另存，提要保留首尾。执行者和评审共用原话，它本身不授予写回权限。
- **提问时机**。子会话无交互界面，通过 `need_decision` 提交问题并结束本次尝试。主会话负责向用户提问。默认 `timing="batch"`，独立分支运行期间等自然交互或收尾合并提问。执行者可为人工检查点、高代价返工等指定 `now`。若某项成为待执行 `join="all"` 步骤唯一未满足的依赖，调度时会重新判断并提示及时询问。盲审仍用未核验项报告缺口。
- **答复范围与风险分层**。主会话按任务、步骤、问题快照与提问时间核对答复资格：本轮必须有真人聊天发言或有效原生 `ask` 提交（超时/取消不计入），且发生在提问之后，杜绝唤醒回合自答；同时代码自动把真人原话经 `userBrief` 透传给子步骤和盲审。`dag_control(action="answer")` 统一支持显式结构化 `decisionAction`（`accept` / `confirmed_done` / `retry_once` / `keep_paused` / `cancel_step` / `cancel_run`）及自然语言/序号匹配，废除对话确认后再弹 `ctx.ui.select`/`ctx.ui.confirm` 的双重确认；`confirmed_done` 直接把步骤标为 `passed` 并放行下游而不假重跑。
- **权限与原话**。当次主 Agent 处理结束（`agent_end`）即收回答复资格，唤醒回合不可自答。`check`、`replan` 与盲审不挂载 `need_decision`；`write`/`action` 已派工目标不再中途请示重批，仅保留给显式用户选择步骤、缺私有凭据/权限、硬需求物理冲突或已发不可逆调用超时不明。
- **报告与原生 `local://` 产物**。通过 `adoptArtifactManager` 让主会话与跨 `ovnfs` 隔离工作区的子会话零拷贝共享 `local://rails/<runId>/`：调度器维护只读活契约 `contract.md`（目标、验收、冻结路径、动态展开步骤、纠偏与真人拍板）与未截断脱敏工具回执 JSONL `<stepId>.receipts.jsonl`（支持 `?q=<jq>` 查询）；步骤输出超过 1,200 字符时原子落盘至 `local://rails/<runId>/<stepId>.md`（返工轮次启动前清理旧稿，按模型动态窗口内联或外置）。最近已完成任务目录自动保留若干份，会话级交付锚点最多保留最近 2 次已完成交付索引。下游可读取上游报告、回执索引，以及 `visual`（图片/PDF）和 `media3d` 产物清单。
- **独立评审与人机核实边界**。`strict` 逐步复核（线性串行写步骤已逐段通过校验与盲审时不重复触发多余的集成重审；并行写合并后仍执行集成复核）。`balanced` 强制复核文件写入交付与终点一次性不可逆外部操作（多步写入含各步 `acceptance` 统一合并为一次集成盲审，后置纯汇总 `read` 不再重复触发盲审；普通无 `acceptance` 的 `read`/`check`/可重试 `action` 免审，显式 `review: true`、带 `acceptance` 或 `handoff.acceptance` 及受保护文件仍复核）。必审交付不能靠 `review: false` 跳过；内建保护文件和可信项目的自定义保护文件始终触发复核。盲审未显式配置思考后缀时将继承自高档主会话（`high`/`xhigh`/`max`）的思考预算封顶为 `medium`，引导单轮并行读取核查并单次 `yield` 裁决（局部缺漏优先判 `revise` 走保活增量修审）。`write` 与 `check` 盲审（含合并候选集成盲审）在一次性干净封存快照副本中以 `mode="check"` 运行（直接复用干净 `verifyDir` 生成 Diff 避免重复临时 checkout）；`read` 与 `action` 盲审保持纯静态只读（`mode="read"`），防止触发外部副作用。`UNVERIFIED` 严格收口为人类真正能目检或受限外部环境的事项，不把内部源码/脚本检查转嫁给用户；已成功产生外部回执的 `retryable: false` 一次性动作不因措辞偏好触发无意义重跑。
- **评审记录、原生模型角色与模型回退**。通过的 `read`、`check`、`action`、`write` 分开显示执行状态与实际评审结论。没有独立结论时，显式免审显示 `skipped`，其余显示 `not_run`。汇合评审单列；合并后的集成复核完成后，自动收口替代上游并行写分支合并前的过时未核验提示并去重。主会话启动时插件幂等补全 OMP 原生 `modelTags`（`rails-brain` / `rails-worker`，不覆写用户自定义），并动态查询 `getModelRole` 支持任意用户自定义角色标签；解析顺序统一为 OMP `/model` 原生绑定（`rails-brain` / `rails-worker`）> 旧版 `brainModel` / `workerModel` > 继承当前主会话活跃模型。单模型瞬时限流与网络抖动直接交由 OMP 原生 `AgentSession.retry` 指数退避处理；当所配角色模型不可用或配额耗尽且与当前主会话模型不同时，自动回退至主会话模型并在短期冷却窗口内复用回退，记录透明回退说明；全模型不可用时保留已封存快照并进入 `paused` 断点（不记为内容驳回，也不销毁已完成进度）。`formatDeliveryOutcome` 作为单真源覆盖全部 11 种 `RunStatus`。
- **视觉核对**。盲审经 OMP 原生 `YieldTool`（`BLIND_REVIEW_OUTPUT_SCHEMA`）提交结构化裁决：`verdict: "pass" | "revise" | "fail"`、`summary`、可选 `findings[]` 与 `unverified[]`（彻底取代正则解析 `PASS`/`FAIL` 文本）。步骤内临时视觉验证截图约定写入 `.omp-rails/ui-verify/`（天然被 Git/`ovnfs` 排除且不污染主目录），封存校验时归档至 `local://rails/<runId>/ui-verify/<stepId>/` 并挂入 `artifacts.visual`，供只读全观测 `@vision` 盲审与主会话直接 `read`。存在视觉产物时，仅在主评审模型明确不支持图像且 `@vision` 可解析并支持图像时切换；明确缺少图像能力或盲审未实际 `read` 读取该视觉文件时自动补记为未核验。
- **能力边界、本地核验与外部操作**。工具能力由 [tool-observation.ts](../src/core/tool-observation.ts) 的单真源分类器分为 `control`、`read_only`、`local_compute`（内置 `bash`/`eval`/`lsp`/`debug`/`python`）、`local_file_mutate` 与 `external`（MCP、浏览器、fetch 与未知非只读工具）。`read` 为纯静态只读，不允许 `verify`。`check` 在一次性隔离副本内仅开放 `read_only` 与 `local_compute`，机械禁用写文件、MCP、浏览器与扩展发现，声明的 `verify` 在干净封存快照上确定性执行；`check` 不受上游未核验项阻塞，不启用外部回执账本。`action` 面向外部系统；仅当 `mode="action"` 且不可重试（`retryable: false` 或 `actionRetry="hold"`）时启用一次性外部回执锁定与人工核实（`unconfirmed_action`），普通可重试 `action` 与本地 `write` 步骤不冻结外部重试锁。
- **外部操作前后的检查**。`check`、`write` 与 `action` 的 `verify` 与 `handoff.verify` 都在该步执行后运行（每步最多 20 条命令）。若发布前必须检查多路合并结果或独立跑测，让一个无外部副作用的 `check` 步骤依赖全部输入，再让发布步骤依赖检查通过。
- **工具生命周期与一次性回执**。`action` 步骤执行观测追踪 `start`（采集脱敏目标参数 `target`）/ `result` / `unexecuted` 三态生命周期：仅真实非合成 `tool_result` 计为已执行；进入 `execute()` 前被钩子阻止或参数校验失败的 `tool_execution_end(isError=true)` 自动回滚 `inFlight`。对于 `retryable: false`（或 `actionRetry="hold"` / `grant.oneShotIrreversible: true`）的一次性不可逆操作：仅在调用未返回回执（`inFlight`/`unmatched`）或 Agent 明确上报 `unconfirmedAction: true` 时暂停进入 `unconfirmed_action` 并展示中断调用/目标供单通道人工核实（不再用 `exitCode !== 0` 猜测外部副作用，也不劫持普通 `need_decision`）；已成功执行完外部调用后的盲审/校验报告返修仍锁定只读补证模式，用户明确要求 `retry_once` / `allowActionRetry: true` 时重新开放执行。
- **只追加动态规划（Append-Only `extend`）**：禁止篡改已完成或运行中节点，禁止新步骤依赖已失败/已取消节点，允许在探索/上游步骤完成后通过 `dag_control(action="extend")` 向图尾追加新的下游节点。
- **智能 Agent Hub 粒度**：纯线性计划（如 `implement`、`refactor`）折叠为 **1 个 `ctx.startAgent`**；并行波次按自适应并发上限（`1..12` 路）独立上 Agent Hub，方便单看单杀。工具 L1 状态向主会话暴露 OMP 原生 `agent://<id>` 状态胶囊引用。
- **执行与恢复**。持久化 OMP 会话按会话 ID 独立存盘于 `.omp-rails/runs/<sessionId>.json`（无持久化会话文件时回退 `.omp-rails/active-run.json`），不同会话互不阻塞。同一会话内由 `SessionPlanPool`（`src/runner/plan-pool.ts`）托管最多 **`3` 个未完结独立计划**（`peerRuns` 并行槽位），所有并存计划**共享 `4` 条活跃执行车道**并按“保底 1 道、饥饿优先 + FIFO”公平调度，杜绝大任务饿死小任务；主会话通过瞬态 `<omp-rails-state>` 动态感知槽位水位、活跃车道与各计划写范围（三路分流：同目标并行拆 `steps[]`、同目标续补/重叠写范围走 `extend`/`steer`、无关且写集不重叠任务新开 `dag_run`，并存 2+ 计划时 `dag_control`/`dag_apply` 须显式传 `runId`，单计划或唯一可操作目标仍免传）。实际写回（`apply`）与撤回（`undo`）共享项目级互斥锁与基线漂移检查；`.omp-rails/last-apply-undo.json` 维护最近 **`5` 条**按指纹校验的写回撤回栈，允许在另一计划仍在隔离区运行时按 `runId` 独立撤回已完成交付。`pause` 可重复执行，`resume` 可指定 `stepId` 或整单恢复并保持原写回模式偏好；会话退出或进程中断导致的非主动暂停标记为 `interrupted: true`，支持按 `F5`、`omp --restore` 或在对话中说「继续」无缝续跑。
- **成品验收与默认写回流程**。整单 `verify` 与 `acceptance` 独立保留，单终点写步骤自动合并验收，默认 `deliveryPolicy="merge"` 下的并行写在合并后的快照上集成验收。竞优模式（`deliveryPolicy="select"`）下，跨越多个竞优写分支的下游 `read` 裁判直接基于上游报告与评分对比而不做代码合并；所有分支收口且至少 1 路终点写入通过时（允许淘汰支路失败），任务进入暂停态等待通过 `dag_control(action="select", stepId=...)`（支持传终点写步骤 ID 或其下游已通过评测步骤 ID）晋升唯一冠军、清理其余候选工作树并仅对冠军快照执行验证、独立盲审与写回（都不合格可 `dag_apply(action="discard")` 全部放弃）。可信交互会话的后台写任务默认 `applyMode="auto"`：普通文件在所有应执行的校验与独立盲审通过、基线无漂移且已完整备份时直接自动写回（存在待目检备注时在交付汇报与通知中如实披露，凭真备份支持一键撤回）；用户要求先看时传 `applyMode="confirm"`。无 UI 不写回。
- **受保护文件分层确认与撤回**。所有内建受保护路径（含 `.omp/flows/**`、`.omp/workflows/**`）及自定义 `requireApproval` 规则均禁直写且必经盲审（改动 `AGENTS.md`/`CLAUDE.md`/`SPEC.md` 时盲审核对是否夹带未经拍板的硬规则）。未授权夹带的治理/配置修改在 `step-verify`/`run-verify` 直接驳回返修；`.omp/skills/**`、`.omp/agents/**`、`.omp/flows/**`、`.omp/workflowz/**`（含仓内同域软链）及目标与写步骤均显式点名（或经 `authorizedProtectedPaths` 授权）的 `AGENTS.md`/`CLAUDE.md`/`SPEC.md` 在校验与盲审通过后自动写回，并在回复开头逐项说明规则与默认假设变化。普通 `applyMode="confirm"` 在对话确认后的真人回合直接写回（零二次弹窗），唤醒回合禁止直接调 `apply`。仅三类确定性物理红线（`.omp/plugin-overrides.json`/`.omp/model-instructions/**`/自定义 `requireApproval: true`、越界或规则别名软链、超限 `unrestorableFiles`）须先 `preview` 并在真人回合经 `ctx.ui.confirm` 确认（仅展示从候选快照提取的确定性物理事实，忽略模型自写 `summary`；无 UI 自动拒绝）。写回前备份原件指纹，写后校验目标指纹，底层保留最近 5 条撤回记录。
- **自愈互斥锁**。状态锁采用原子 `linkSync` 发布并记录持有进程 PID 与时间戳；当持有进程已退出，或异常断电遗留超过 2 秒的损坏锁文件时自动安全接管，避免永久锁死仓库。

- **冲突、非 Git 目录与大目录边界**：
  - 默认首选 `ovnfs`：Git 仓（含干净/脏/无提交初始仓）在私有 `.git` 中封存基线并复用原生 `git fetch + merge` 完成并行三路合并；非 Git 目录与 `scopeDir` 同样通过 `ovnfs` 快照隔离，并行修改不同文件自动无冲突合成，修改同一文件直接标明冲突拦截。即使启动前已有未提交编辑，普通文件通过校验与独立盲审后也会在完整备份原件后自动写回；执行期间原件若发生并发变化则停止写回；撤回精确还原到写回前的内容，Git 暂存区保持不变。
  - 无上游写步骤的 `read` 直接读任务目录。`check`、`action` 与 `write` 共用隔离基线，各步骤独立执行。
  - 并行写发生冲突时保留分支快照与冲突来源；追加依赖冲突来源的写步骤可在带冲突标记的工作区中完成合并并重新验收。
  - 未安装 `ovnfs` 时：整仓 Git 自动回退外部私有裸仓 + detached worktree + 轻量 `.env`/`.venv`/`node_modules` 桥接；非 Git 目录与 `scopeDir` 拒写并提示安装 `ovnfs` 或 `git init`（纯只读步骤不受影响）。
- **项目治理**。前台直接编辑（含原生 `task` 子代理）和后台写回复用同一套内建保护路径、软链映射和项目 `docSyncRules` 规则。需求文档提示及其限制见[知识与执行治理](knowledge-and-execution-governance.md)。

---

## 3. 源码分层与静态边界（3 层单向，零循环）

全仓由仓库门禁脚本 `scripts/check-loc.ts` 与 `scripts/check-quality.ts` 强制守护（第二阶段 `src/` 达到 10,500 行复审预警，上限 `<= 12,000`、单文件上限 `<= 420`、`>= 380` 行预警、微文件 `< 40` 行 `<= 3`、超长行 `<= 40`、0 高压文件 `>= 420`、0 巨型函数 `> 100`、高分支函数 `<= 3`、0 空 `catch {}`、0 `src/` 注释、AST Tarjan SCC 0 运行时循环依赖、零外部 npm 运行时依赖，以及内置 Skill 总数 `<= 8` / 自动触发 `<= 4` / 单文件 `<= 80` 行 / 自动描述 `<= 220` 字符）：

| 层级 | 允许导入 | 模块与职责 |
| --- | --- | --- |
| `src/core/` | `core` | `types`（唯一数据契约）、`paths`（安全 realpath、glob、越界判定、`local://` 解析、YAML frontmatter/记录/字符串列表共用原语、可选文本读取、有序目录枚举、安全删目录）、`capability-grant`（5 维正交 `CapabilityGrant` 单调交集、宿主天花板、`resolveReviewerGrant`、确认级护栏与路径/URI 校验）、`flow-loader`（`REPLAN_OUTPUT_SCHEMA`、动态步骤规范化、`.omp/flows/*.md` 加载与 flow/workflow 卫生体检）、`policy`（极薄业务红线策略与 harness 工具识别：受保护文件禁直写、活跃任务隔离与基线保护、后台步骤模式边界与 `immutablePaths` 执行期写拦截；通用命令权限归位 OMP 原生）、`settings`（4 项意图设置 + `persistParallelismSetting` + OMP 原生 `rails-brain`/`rails-worker` 角色标签注册与模型解析 + 用量累加 + 多模态与基础设施故障分类）、`resource-pool`（按硬件/宿主自动与实测基线缩放 `N`、反比分配 `M_i` 与 5s 负载滞回）、`context-economy`（瞬态尾块、动态窗口内联预算、结论蒸馏、差异过滤与交付锚点）、`deliverable`（交付证据、问题与渐进摘要）、`decisions`（答复解析与取消判定）、`receipts`（仅对 `oneShotIrreversible` 启用防重放与人工核实）、`templates`（5 套领域中立模板）、`dag-graph`（拓扑/防环/Append-Only/`when` 条件边/`skippedByWhen` 收敛、`join="settled"` 与 `deliveryPolicy="select"`）、`tool-observation`（基于宿主 `approval` 与 `readOnlyHint` 元信息的工具能力分级、生命周期追踪、文件目标与回执脱敏）、`orientation`（零子进程冷启动定向）、`doc-governance`（规范受保护文件、软链、`SPEC` 提醒、`writablePaths` 与 `immutablePaths` 物理路径差集校验）、`knowledge-audit`（零成本知识库体检，含文档/技能/专员/流程与工作流脚本） |
| `src/runner/` | `core`, `runner` | `plan-pool` 托管同会话多独立计划池（3 槽位 + 自适应公平共享车道 + 可选 `runId` 路由 + 按计划撤回），`pool-calibrate` 负责 `ovnfs`/API 并发拐点微基准测速、`ctx.ui.select` 百分比推荐与配置回写，`dag-scheduler` 负责单计划依赖与并发调度。工作区、执行和交付模块按下表分工。 |
| `src/host/` | `core`, `runner`, `host` | `approval`（唯一宿主确认原语 `promptHostConfirm`，供三类物理红线写回确认共用；受保护文件 preview 签名校验与原生回退控制）、`subagent-bridge`（桥接 `ctx.startAgent`）、`playbook`（`reconcileHostSystemPrompt` 原地折叠 OMP 冲突直做段、极简 `<omp-rails-playbook>`、`native_prompt` 零侵入透传与瞬态 `<omp-rails-state>` 动态状态块）、`status-ui`（事中免打扰状态栏、自动落盘 Toast、`/dag` 摘要与 `/audit` 宿主权限基线只读检查）、`tool-apply`（`dag_apply` 预览/确认写回/撤回/放弃，声明 OMP 原生 `approval`）、`tools`（`dag_run` / `dag_control` / `project_audit` 注册、原生 `approval` 声明与回合门控） |
| `src/entry.ts` | 装配以上三层 | 防内部子会话递归加载、以 `ctx.agent.kind` 识别主会话与子代理并接入极薄 `evaluateToolPolicy`（无读次数/字数截断，全仓搜索与目录列举归口只读 `scout`）、注册 4 工具与 `/dag`、`/audit`、原生 `ask` 提交捕获、经 `before_agent_start` 按 `mode`（`rails`/`native_prompt`/`off`）原地治理提示词或零侵入透传、经原生 `context` 钩子仅在有动态状态时挂载瞬态 `<omp-rails-state>`（空闲零侵入）、按 OMP 原生分类同步主会话白名单工具可见性 |

| 执行环节 | 主要模块 |
| --- | --- |
| 工作区与合并 | `ovnfs-iso` 提供首选 `ovnfs` 隔离驱动（对齐 OMP `isolation.backend` 与 `ovnfs.path`，支持 Git/非 Git/`scopeDir`、快照封存、并行合并、基线漂移检查与孤儿 checkout 回收）；`iso-clone` 提供 `ovnfs` 探测、安全原子写删、外部缓存校验与回退期轻量环境桥接；`git-iso` + `worktree` 管理无 `ovnfs` 时的外部私有裸仓、detached worktree 与 Git 合并/补丁；`workspace-driver` 统一双路调度并保障非致命收尾清理。依赖严格单向无循环。 |
| 单步执行 | `child-scope` 统一托管子会话重入隔离、孙代理作用域/配额租约、基于宿主 `holdsRun` 语义的回合收口与跨轮/销毁时的作业及孙会话级联回收；`step-prompt` 向执行与复核提供同一份要求，`agent-method` 即时解析并预载 OMP 专员与技能，`step-executor` 创建短期会话并观测调用，`step-pipeline` 记录回执并管理自动返修（含长度截断自愈）。 |
| 证据与验收 | `reports` 经单一原子落盘函数持久化长报告、差异、返工草稿与用户原话，并追踪补充输入变化；`fast-verify` 执行命令；`blind-review` 独立复核，并统一负责超长差异外置、计费与模型回退记录。`step-verify` 处理步骤验收，`run-verify` 负责最终候选的整单校验、单次集成盲审（透传分支长报告路径）与 `balanced`/`strict` 首次驳回/Git 双路纯文本合并冲突的有界 1 轮自动补修（`integrate-fix-1` 单次复核直通），两者只保留各自的状态转换。 |
| 状态与交付 | `run-lock` 管理自愈文件锁、修订与任务记录读写，`run-store` 应用恢复和答复决定并生成报告。`run-delivery` 负责集成和写回，`fs-diff` 负责指纹、备份与撤回。 |

**共享原语以单一真源为准**。新增调用点先复用下列实现，不在调用处另写一份；调用方直接导入真源模块，不经中间模块转手导出。

| 判断或操作 | 唯一实现 |
| --- | --- |
| 5 维单调权限交集、宿主天花板、确认级护栏与 `Reviewer` 授权 | `core/capability-grant` |
| 声明式流程加载、动态步骤规范化与 flow/workflow 卫生检查 | `core/flow-loader` |
| 业务红线策略、受保护文件守卫与 harness 工具识别 | `core/policy` |
| 工具能力分类、文件目标提取、消息正文提取 | `core/tool-observation` |
| 路径越界、可选文本读取、有序目录枚举、临时空文件、安全删除目录 | `core/paths` |
| 插件配置段读取、用量累加、OMP 原生角色注册与模型解析（`ensureRailsModelTags` / `resolveRailsRoleModelSpec`） | `core/settings` |
| 内联预算扣减（有落盘副本时按预算、无副本时强制内联） | `core/context-economy` |
| 宿主确认弹窗（无 UI、拒批、异常三种结果） | `host/approval` |
| 报告与差异原子落盘 | `runner/reports` |
| 盲审前的超长差异外置与模型回退记录 | `runner/blind-review` |
| 释放内部候选工作区 | `runner/workspace-driver` |

---

## 4. 明确边界与待验证项

1. **宿主与隔离**。插件读取 OMP 报告的项目信任状态。可信项目中的普通子会话默认启用宿主扩展、MCP、Skills 和 LSP。`check` 步骤关闭 MCP 与扩展发现，保留只读与本地计算/检验工具（含 LSP）及预载 Skills。盲审和不可信项目的子会话关闭 MCP、扩展发现及 Skills。盲审跳过普通上下文文件，可采用可信项目或用户级的自定义 `reviewer.md`。不可信项目不加载项目设置、校验规则和项目专员。
   - **分工与做法**。普通执行者按 OMP 专员的 `skills` 筛选目录，按 `autoloadSkills` 和本步显式 `useSkills`（含手动技能）即时预载正文。专员显式声明 `structured: true` 和 `output` 时，正文交给 OMP `finalizeSubprocessOutput` 校验。
   - **工具、一层 `workflowz` 编排与安全边界**。插件设置 `memoryEnabled: false`，复用 `pi.pi.MEMORY_OFF_SETTINGS` 与 `pi.pi.subagentLspWritethroughSettings` 并经 `createSubagentSettings` / `overlay` 关闭记忆后端、自动学习、Advisor、`todo.reminders` 与默认按写触发的并行 LSP 写透诊断（遵循用户 OMP `task.enableLsp` 配置；隔离副本与盲审子会话同时置空 `workspace.additionalDirectories` 防止穿透宿主机附加目录）。对可信项目的非只读补证执行节点（`read` 默认开放只读 `scout` 层的 `task`/`wait` 并发扇出；`check` / `action` / `write` 及显式声明 `workflowz` 或 `grant.exec` 的隔离 `read` 节点同时开放 OMP `eval` `workflowz` 编排能力：`"task.maxRecursionDepth": 2`、`"task.isolation.enabled": false`，并由 `settleChildSession` 完整等待 `asyncJobManager` 异步子任务及其唤醒回合收口；第 3 层由 OMP 原生 `spawnDenial` 硬阻断），严格执行权限向下闭包（`childCap ⊆ parentStepCap`：非 `write` 节点的 `spawns` 与 `task` 策略收口为经 `isReadOnlyAgent` 验证的只读专员如 `scout`，`write` 孙代理锚定在节点隔离 `workDir` 内且禁传 `isolated: true`；只读补证返修、盲审默认态与不可信项目隐藏 `task`/`wait` 并保持 `spawns: ""` 与默认深度 `1`）。子会话提示词遵循模式切换：`rails` 与 `native_prompt` 的后台隔离节点均通过 `reconcileChildSystemPrompt` 采纳 OMP 原生 `# Delegation` 并按步骤权限原地折叠冲突的 `# Separate checkouts`、`eval commit`、`# 2. Hand-off` 与尾部 `<critical>`（`native_prompt` 仅主会话系统提示词保持原封不动；`off` 不改写子会话底座）。`read` 模式及宿主零 MCP 挂载时跳过 `enableMCP`，`read`/`action` 无显式声明时不启 `enableLsp`，所有子会话跳过 `promptTemplates`/`slashCommands` 加载并对转发给 Agent Hub 的超大 `toolResult` 镜像做轻量首尾摘要，避免并行内存膨胀。同时继承宿主 `pi.pi.settings` 中的用户原生权限与 `bash.patterns` 规则。后台子会话使用 `autoApprove: true`（OMP 原生 `deny` 规则在 `autoApprove` 下仍强制生效），由 `evaluateToolPolicy` 补充极窄步骤模式边界（拦截越出隔离副本的直接文件写入、`action`/`check` 禁止本地编辑、`write`/`check` 禁止 `git push`、一次性外部动作只读补证锁）；通用命令拦截归属 OMP 原生，处理不可信代码仍须使用宿主拒绝策略或外部容器隔离环境。
2. **暂停复用 worktree 的极窄跨进程迟滞写入窗口**：当单步因 `pause` / `need_decision` 保留原 worktree，且旧进程中存在未响应终止信号的孤儿异步子进程延迟写盘时，重开续跑复用该 worktree 仍可能看到该迟滞改动；可通过先 `discard` 再重启新计划避免。
3. **验证范围**。单测覆盖本地状态、文件与调度逻辑。`check:e2e` 的 16 个场景用真实 OMP RPC 和本地模拟模型检查宿主集成。云端模型的需求理解、补证质量、完成率与成本需要单独实测。
4. **外部操作边界**。回执仅保留有限长度的脱敏摘要和日志。服务端已受理时工具仍可能报错，明确返回超时错误也可能触发重试。写文件步骤中的 Bash 命令可能访问外部系统，调度器无法可靠识别这类提交。一次性操作须拆为独立的 `action` 并设 `retryable: false`。`hold` 和 `retryable: false` 限制调度器重试，无法阻止执行者在同一轮内重复调用。需要防重复提交时，应结合服务端幂等键或查询实际结果。
5. **主会话的可见内容**。OMP 19.6.1 本地实验中，修改最终消息可更正存档和下一轮历史，早先的流式文字已经显示。当前无法保证首次显示前审核。若要保证这一点，宿主需在普通对话和后台唤醒两条路径上都能暂存待发内容，核准后再统一显示、存档和加入历史。代价是首字等待更长。当前的答复检查也不能证明用户看过每道题，或确认模型把不同分句交给了正确的问题。可信项目中第三方扩展可能提供独立界面。

---

## 5. 已落地的下一代架构五大支柱

完整设计动机与防退化核对清单见 [plan-agent-flow-workflowz-2026-12-29.md](plan-agent-flow-workflowz-2026-12-29.md)（现已分 Phase 1–4 全部落地）：

1. **主会话总秘书 + `Brain`/`Worker` 算力分层**：`rails-brain` 承担复杂任务动态规划/重规划（与主会话同模型时零额外调用坍缩为默认模板）及零历史证伪裁决；`rails-worker` 作为默认执行算力底座，定制 `.omp/agents/*.md` 在其上声明 `grant`、`workflowz`（兼容 `workflows`）与结构化 `output`。
2. **两层对称编排（外层受控动态 `Agent Flow` + Agent 层原生 `Workflowz`）**：外层保留并升级持久化图调度底座，支持 `when` 条件边（`skippedByWhen` 收敛）、`kind: "replan"`（最多 2 次、`contract.md` 实时同步展开步骤）与声明式 `.omp/flows/*.md` 模板（`dag_run(flow="...")`）；`Agent` 层节点（含隔离运行的只读分析专员）100% 复用 OMP 原生 `eval` `workflowz` 与 `.omp/workflowz/*.{js,ts,py}`（`%load`，兼容 `.omp/workflows`）。
3. **自顶向下单调正交权限委托**：以 5 维 `CapabilityGrant` 经 `intersectCapabilityGrants` 强制维持 `ConfigCeiling ⊇ FlowGrant ⊇ AgentGrant ⊇ SubagentGrant`（旧 `read/check/action/write` 作预设映射），物理封存 Diff 校验 `writablePaths` + `immutablePaths`；`Reviewer` 天然 `fs: "read"` 并开放只读本地探针与外部/MCP/SSH/视觉观测（默认隐藏 `task`/`wait`，自定义 `reviewer.md` 显式授权 `grant.delegate.maxDepth >= 1` 可开只读委派）。
4. **100% 复用 OMP 原生 Handoff**：已移除自造 `.omp-rails/reports/` 落盘与正则裁决，统一走共享 `local://rails/<runId>/`（`adoptArtifactManager`）、增量 `YieldTool`（`BLIND_REVIEW_OUTPUT_SCHEMA`）、`agent://<id>` + `output()` 与 `history://` 回溯；插件仅薄补只读活契约 `contract.md`、`.receipts.jsonl` 客观工具回执底账与 `ui-verify/` 视觉归档。
5. **跨行业 Rubric + 防偏移硬门禁**：无显式 `acceptance` 时按事前验尸自动推导 3–5 条可证伪 Rubric，`unverified[]` 严守人机核实边界；全部 `P-01..P-16` 提示词契约与 `F-01..F-22` 功能护栏已由单测、`INV-1..7`、`check:e2e` 与 `eval:live` 逐项核销。

# omp-rails v2 运行架构与边界

本文说明 `omp-rails` v2（Thin Code-Driven Harness）的模块职责、执行流、复用边界与已知限制。旧版 v1（Form B 4.1 万行重状态机）完整封存于 Git tag `archive/v1-form-b`。

- [使用说明](../README.md) · [知识与执行治理](knowledge-and-execution-governance.md) · [开发规范](../AGENTS.md)

---

## 1. 第一性设计取舍（为什么瘦身 ~90%）

OMP `>= 19.4.9` 已经原生具备 Subagent 扩展桥接（`ctx.startAgent` / Agent Hub / HUD / `agent://` 轨迹）、原生后台作业（`ctx.startAsyncJob`）、原生 `.omp/agents/*.md` 发现、`--approval-mode`、`--restore` 与 `omp ps`。因此 v2 遵循**“做 OMP 没做好的确定性 Harness，彻底卸载与宿主重叠及错误层级的复杂度”**：

1. **把控制流还给确定性代码**：DAG 拓扑、依赖合并、机械脚本校验、自动修复轮次、空转熔断与预算上限全部由极简 TypeScript 代码刚性执行；主 Agent 只用自然语言与用户沟通并调用 4 个极简工具。
2. **用真实 Git worktree 取代 JS 伪沙箱**：所有 `write` 步骤各自独占一个干净 Git worktree，主工作区在人工确认 `dag_apply(action="apply")` 前零修改；`read` 步骤使用 OMP 原生只读工具白名单。后台写子会话以非交互 `autoApprove: true` 运行，OS 级对抗隔离归 OMP `tools.approval.*` 拒绝策略或外部容器/沙箱，不在 JS 层造假沙箱。
3. **彻底零热会话复用**：每个步骤每次尝试都是全新的短命 `createAgentSession`（通过 OMP 原生 `createSubagentSettings` / `settings.overlay` 强制 `memoryEnabled: false`、`memory.backend: "off"`、`autolearn.enabled: false`、`advisor.enabled: false`，并屏蔽 `manage_skill`/`learn`/`memory_edit`/`retain`），靠磁盘真实 commit + 极短结构化摘要接力，根治上下文爆炸与压缩失步。
4. **原生复用 Agent Hub (`Alt+A`)**：每个执行通道经 `ctx.startAgent` 挂载到 OMP 原生 Subagent 体系，自动获得实时日志、HUD 与单点取消，不再维护数千行自研全屏 TUI 与跨窗 Outbox。
5. **彻底取消 `enhance_handoff`**：子代理不再需要填写复杂 JSON 交接表；`read` 步骤直接输出报告，`write` 步骤由确定性代码直接核查 `git diff` 与 `fastVerify` 真实 `exitCode`，仅保留 1 个极简逃生工具 `need_decision` 供遇到人工拍板时暂停保留现场。

---

## 2. 执行主路径

```mermaid
flowchart TB
    User["用户（自然语言）"] <--> Main["OMP 主会话（总 Agent + 精简无黑话手册）"]
    Main -->|"dag_run / dag_control / dag_apply / project_audit"| Sched["DagScheduler（Append-Only DAG + 原子 JSON）"]
    Sched -->|"ctx.startAgent"| Hub["OMP 原生 Agent Hub / HUD / agent://"]
    Sched -->|"mode=read / action"| Read["短命非写会话（read: 静态只读 / action: 完整 OMP 外部工具 + 禁本地写，支持非 Git 与 need_decision）"]
    Sched -->|"mode=write"| Wt["独立 Git Worktree + 短命同构写会话（全套 OMP 原生工具含 eval/browser + loop-guard + need_decision）"]
    Read --> DGate["通用交付物门禁：action 显式 verify（read 禁 Shell verify）+ 按 rigor/acceptance/review 零历史盲审 + 外部副作用后只读补救"]
    Wt --> Gate["确定性门禁：git commit → 干净候选 fastVerify(exitCode, 90s/600s) → 零历史交付物盲审(diff+报告+上下文+acceptance)"]
    Gate -->|"单/多分支确定性 git merge"| Cand["唯一候选 Commit"]
    Cand -->|"dag_apply(preview → 宿主交互确认 → apply / 安全 undo)"| Repo["项目真实工作区"]
```

### 关键执行规则

- **统一图抽象**：单 Agent（1 step）、预设模板（`implement` / `action` / `investigate` / `refactor` / `swarm_explore`，其中 `swarm_explore` 支持 2–4 路分支、`branchMode: "read" | "action"` 与中立汇合，模板均不再硬编码软件工程专属 `agent: "scout"`，顶层与步骤级 `acceptance`/`verify` 合并保留而非丢弃，非 Git 目录缺省模板自动落到 `action`）、自主 DAG 与 Swarm（多路并行 + `join: "all" | "first_pass"`）共用同一 `DagScheduler`。
- **主会话协调定位、事前验尸、渐进交付物信封与多模态三态盲审**：主会话聚焦需求对齐、验收标准（Rubric）共创与高风险任务轻事前验尸（Pre-Mortem：清晰任务自主推导、主观/视觉/高成本或不可逆任务先 1 轮对齐标准与头号翻车点）、轻摸底、派工编排与拍板收口（`assist` 模式单轮直改 `>= 2` 文件或连调 `>= 6` 次实质工具时触发一次性轻提醒，不强拦；硬限制请切 `strict_coordinator`）。超长步骤输出（`> 600` 字符）自动落盘为 L2 全文（落盘失败则明确失败，绝不以截断摘要冒充交付）并生成确定性 L1 Markdown 目录（精确行号 `Lstart-Lend`）与全量分类产物清单（`visual` 预览图/PDF vs `media3d` 3D/音视频/游戏工程资产）；整单目标、背景约束、合并后的验收标准与上游交付索引（含 `reportPath`/`reportToc`/`artifacts`/`unverified`/`decisionHistory`）同步透传给下游步骤与零历史盲审。零历史盲审支持无 `acceptance` 时自主推导审核维度（含事前验尸反例）、三态结论（`PASS` / `FAIL` + 可选 `UNVERIFIED` 诚实披露未目检/主观项，绝不伪造通过，且对视觉产物确定性核对评审是否真实 `read` 过对应路径），当存在 `visual` 产物且默认 `brainModel` 无图像输入能力时自动路由至 OMP `@vision`；`mode: "read"` 禁止执行 Shell `verify` 命令，`mode: "action"` 一旦触发非只读外部工具即持久化回执并在返修轮次锁定只读补救模式（剥离非只读工具，防止重复外部提交）；`mode: "write"` 若产生新增 `.gitignore` 文件则在 `step.commitSha` 的干净临时 worktree 上执行 `fastVerify` 与盲审，避免被忽略文件掩盖真实交付缺陷。
- **只追加动态规划（Append-Only `extend`）**：禁止篡改已完成或运行中节点，禁止新步骤依赖已失败/已取消节点，且追加无关节点不会清除已有失败步骤的失败状态；允许在探索/上游步骤完成后通过 `dag_control(action="extend")` 向图尾追加新的下游节点。
- **智能 Agent Hub 粒度**：纯线性计划（如 `implement`、`refactor`）折叠为 **1 个 `ctx.startAgent`**（阶段变化通过 `setActivity` 实时呈现，结束或阻塞时精确唤醒主会话 1 次）；并行波次每路分支独立上 Agent Hub，方便单看单杀。
- **软暂停、重启续跑、报告外置、宿主可核实确认与指纹安全撤回**：`dag_control` 支持 `pause` / `resume`（终态 run 或终态步骤禁止再取消重开；关闭会话 `session_shutdown` 也会软暂停并保留 `.omp-rails/active-run.json` 与 worktree，重开即可原地续跑；`active-run.json` 采用 `schemaVersion: 3` 并绑定校验配置哈希 `verifiedConfigHash`，旧版本记录或变更 `fastVerifyCommands` 后自动触发重验）；超长步骤输出（`> 600` 字符）自动落盘至 `.omp-rails/reports/<runId>/<stepId>.md` 并在状态与交付摘要中保留绝对 `reportPath` 指针（下次新计划启动时自动清理）；步骤可选 `acceptance` 验收清单同时透传给 worker 与零历史盲审，跨轮反复失败（`attempt >= 3`）自动注入前提证伪提醒；`dag_apply(action="apply")` 经 OMP 宿主可核实交互确认（`ctx.ui.confirm`）强绑定当次候选指纹后才写回（无 UI 或拒绝均 fail-closed），预算超限时亦须经显式交互确认新的总上限才续跑；写回前先落盘 `applying` 状态并记录写前/写后指纹（超大文件比对 Git 对象原字节，保留字面反斜杠文件名；进程硬中断重启时自动归一为 `apply_failed` 阻止重复写回），写回成功后落盘 `.omp-rails/last-apply-undo.json`，`dag_apply(action="undo")` 撤回前核验无人工二次改动、撤回后二次核对目标工作区与写前指纹完全一致才清理备份记录。
- **只读完结与写回分离**：纯只读或零文件改动计划完结时落入 `completed` 终态（自动清空状态栏，不再催促 `dag_apply(preview)`，仍支持 `extend` 追加写步骤）；产生文件改动的计划落入 `ready_to_apply`，等待人工预览并在宿主交互确认后落盘。
- **冲突与非 Git 目录边界**：
  - 并行写分支在汇合时执行真实 `git merge --no-ff`；遇冲突立即 `git merge --abort` 保留上游分支并回报冲突文件列表，绝不静默覆盖；当通过 `extend` 追加依赖冲突分支的写步骤时，自动启用 `allowConflictWorktree` 把带冲突标记的工作树交给专员显式解决并经 `fastVerify` 验证。
  - 非 Git（或尚无首个提交的 Git）目录完整支持静态只读调研（`mode: "read"`）、不改本地文件的完整 OMP 外部/浏览器/MCP 任务（`mode: "action"`，支持 `need_decision` 与报告外置）与知识库体检；涉及修改本地文件的后台计划（`mode: "write"`）会明确阻断，绝不静默 `git init` 也不在原目录无隔离写入，而是提示先征得用户同意（体检大文件/`.env`/嵌套 `.git` 后初始化首个提交，或在主会话直接用原生工具修改）。
- **治理高亮、两层活文档防膨胀、需求真源引导与防污染**：`dag_apply(action="preview")` 自动经 `inspectChangedGovernance` 检查是否触及 `AGENTS.md`、`CLAUDE.md`、`SPEC.md`、`docs/SPEC.md`、`docs/spec/**`、`.omp/agents/**`、`.omp/skills/**`、`.omp/plugin-overrides.json` 及 `docSyncRules` 漂移，要求人工明确同意后才写回；若项目存在 `SPEC.md` / `docs/SPEC.md`，前台每轮自动附带 1 行路径指针（零全文灌入、索引型文档按需只读相关 `docs/spec/*.md`）、零历史盲审自动对照该需求真源核查，代码改动未同步更新时预览自动提醒（尚无该文档且多文件改动时轻提示按需沉淀初稿）；`project_audit` 统一按两层渐进阈值监控 `AGENTS.md` / `SPEC.md` / 活文档膨胀（自动跳过归档与历史日期快照）。

---

## 3. 源码分层与静态边界（3 层单向，零循环）

全仓由仓库门禁脚本 `scripts/check-loc.ts` 与 `scripts/check-quality.ts` 强制守护（总行数上限 `<= 7,000`、单文件上限 `<= 450`、超长行 `<= 40`、0 高压文件 `>= 420`、0 巨型函数 `> 120`、高分支函数 `<= 5`、0 空 `catch {}`、0 `src/` 注释、AST Tarjan SCC 0 运行时循环依赖、零外部 npm 运行时依赖，以及内置 Skill 总数 `<= 8` / 自动触发 `<= 4` / 单文件 `<= 80` 行 / 自动描述 `<= 220` 字符）：

| 层级 | 允许导入 | 模块与职责 |
| --- | --- | --- |
| `src/core/` | `core` | `types`（唯一数据契约）、`paths`（安全 realpath 与 glob）、`settings`（5 项意图设置 + `rigor` + 模型多模态能力探测）、`deliverable`（L1/L2 渐进交付物 TOC 与多模态产物清单）、`templates`（5 套领域中立模板）、`dag-graph`（拓扑/防环/Append-Only/join）、`tool-observation`、`loop-guard`（防空转熔断含 `eval`/MCP 重复调用）、`orientation`（冷启动定向）、`doc-governance`（规范敏感文件、漂移与代码仓 `SPEC` 轻提示）、`knowledge-audit`（零成本知识库体检，含 `.omp/agents/`） |
| `src/runner/` | `core`, `runner` | `worktree`（Git worktree 与独立内部校验副本隔离/合并/预览/应用/清理）、`fs-diff`（写前备份 + 写后指纹校验与防漂移 `last-apply-undo.json` 安全撤回）、`fast-verify`（真实脚本验证与不可变规则快照）、`step-prompt`（领域中立系统/用户提示词、只读补救提示与 L1 渐进回读渲染）、`step-executor`（短命同构子会话 + 原生 `.omp/agents/*.md` 加载 + `need_decision` + 外部副作用回执捕获 + 防递归）、`blind-review`（零历史独立多模态复核 + `@vision` 自动路由 + 三态结论与格式独立重试）、`step-verify`（单步冲突/校验/盲审门禁）、`step-pipeline`（单步工作树/重试/多跳上游交接/副作用持久化闭环）、`run-lock`（文件锁、修订 CAS 与活体归属判定）、`run-store`（状态归一化、投影与 L2 摘要外置/TOC 生成）、`run-delivery`（干净候选集成复验、集成盲审、`applying` 落盘与安全撤回）、`dag-scheduler`（确定性并行/线性 DAG 调度、非 Git 写阻断与软暂停/续跑） |
| `src/host/` | `core`, `runner`, `host` | `approval`（宿主可核实 `ctx.ui.confirm`/`select` 写回与预算授权）、`subagent-bridge`（桥接 `ctx.startAgent`）、`playbook`（精简无黑话手册 + Rubric 共创 + `strict_coordinator` 工具集）、`status-ui`（原生状态栏进度 + `/dag` 摘要）、`tool-apply`（`dag_apply` 预览/确认写回/撤回/放弃）、`tools`（`dag_run` / `dag_control` / `project_audit` 注册与 L1 状态格式化） |
| `src/entry.ts` | 装配以上三层 | 防子会话递归加载、注册 4 工具与 `/dag` `/audit`、同步工具可见性与单块 `<omp-rails-playbook>` |

---

## 4. 明确边界与待验证项

1. **安全与宿主信任边界**：Git worktree 隔离与 `mode: "action"` 移除/拦截本地 `write`/`edit` 工具能防止模型误改主目录，但不构成对抗恶意 Shell/`eval` 命令的 OS 沙箱；因后台子会话在无 UI 下启用了 `autoApprove: true`，交互式 `--approval-mode` 弹窗不会拦停后台子步骤的工具调用，且实测 OMP `19.4.9`–`19.5.1` 宿主 `ctx.isProjectTrusted()` 目前恒返回 `true`。处理不可信代码时**必须**依赖 OMP `tools.approval.*` 显式拒绝策略或外部 OS 容器/沙箱。受信任项目下的普通执行子步骤默认继承 OMP 原生执行能力（`eval`/浏览器、MCP、LSP、Skills 与其他已启用扩展，仅保留关闭 `memory`/`autolearn`/`advisor` 与 `omp-rails` 自身防重入）；零历史盲审（`blind-review`）以及 `isProjectTrusted === false` 时按 fail-closed 原则保持精简隔离（关闭 MCP、扩展发现与 Skills，并跳过 `.omp/plugin-overrides.json`、`fastVerifyCommands` 与项目级 `.omp/agents/*.md`）。
2. **暂停复用 worktree 的极窄跨进程迟滞写入窗口**：当单步因 `pause` / `need_decision` 保留原 worktree，且旧进程中存在未响应终止信号的孤儿异步子进程延迟写盘时，重开续跑复用该 worktree 仍可能看到该迟滞改动；可通过先 `discard` 再重启新计划避免。
3. **实盘云端评测尚缺**：当前单测与 `check:e2e` 10 场景真实 OMP RPC 门禁均使用本地确定性回环模型（零 API 费用）；不同云端真实模型（含纯 Flash 次级模型）在 `fast`/`balanced`/`strict` 下的实际完成率与费用仍需用户授权计费后对照实测。

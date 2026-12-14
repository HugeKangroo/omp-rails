# omp-rails v2 运行架构与边界

本文说明 `omp-rails` v2（Thin Code-Driven Harness）的模块职责、执行流、复用边界与已知限制。旧版 v1（Form B 4.1 万行重状态机）完整封存于 Git tag `archive/v1-form-b`。

- [使用说明](../README.md) · [知识与执行治理](knowledge-and-execution-governance.md) · [开发规范](../AGENTS.md)

---

## 1. 第一性设计取舍（为什么瘦身 ~90%）

OMP `>= 19.4.9` 已经原生具备 Subagent 扩展桥接（`ctx.startAgent` / Agent Hub / HUD / `agent://` 轨迹）、原生后台作业（`ctx.startAsyncJob`）、原生 `.omp/agents/*.md` 发现、`--approval-mode`、`--restore` 与 `omp ps`。因此 v2 遵循**“做 OMP 没做好的确定性 Harness，彻底卸载与宿主重叠及错误层级的复杂度”**：

1. **把控制流还给确定性代码**：DAG 拓扑、依赖合并、机械脚本校验、自动修复轮次、空转熔断与预算上限全部由极简 TypeScript 代码刚性执行；主 Agent 只用自然语言与用户沟通并调用 4 个极简工具。
2. **用真实工作区隔离（`WorkspaceDriver`）取代 JS 伪沙箱**：所有 `write` 步骤按目录类型自动路由隔离后端——有效 Git 仓库走独立 `git worktree`，非 Git / 空仓或指定 `scopeDir` 的目录走 OS 原生 CoW 隔离（macOS APFS `clonefile` / Linux Btrfs·XFS `reflink` / 预留 Windows ReFS Dev Drive，无 CoW 卷退化为受控复制，隔离副本外置同卷缓存零 `.git` 污染），主工作区在候选通过校验与盲审并满足 6 项安全自动落盘门禁（或安全例外经宿主交互确认 `dag_apply(action="apply")`）前零修改；`read` 步骤使用 OMP 原生只读工具白名单。后台写子会话以非交互 `autoApprove: true` 运行，OS 级对抗隔离归 OMP `tools.approval.*` 拒绝策略或外部容器/沙箱，不在 JS 层造假沙箱。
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
    Sched -->|"mode=write"| Wt["独立隔离工作区（Git worktree / OS 原生 CoW）+ 短命同构写会话（全套 OMP 原生工具含 eval/browser + loop-guard + need_decision）"]
    Read --> DGate["通用交付物门禁：action 显式 verify（read 禁 Shell verify）+ 按 rigor/acceptance/review 零历史盲审 + 外部副作用后只读补救"]
    Wt --> Gate["确定性门禁：隔离快照封存 → 干净候选 fastVerify(exitCode, 90s/600s) → 零历史交付物盲审(diff+报告+上下文+acceptance)"]
    Gate -->|"单/多分支确定性三路合并 + 二进制哈希冲突拦截"| Cand["唯一候选快照"]
    Cand -->|"6项安全门禁全过则自动落盘 / 异常经 preview+宿主确认 + 指纹安全 undo"| Repo["项目真实工作区"]
```

### 关键执行规则

- **统一图抽象**：单 Agent（1 step）、预设模板（`implement` / `action` / `investigate` / `refactor` / `swarm_explore`，其中 `swarm_explore` 支持 2–4 路分支、`branchMode: "read" | "action"` 与中立汇合，模板均不再硬编码软件工程专属 `agent: "scout"`，顶层与步骤级 `acceptance`/`verify` 合并保留而非丢弃，支持隔离写的 Git 与非 Git 目录缺省模板均可直达 `implement`，仅受护栏限制目录回退 `action`）、自主 DAG 与 Swarm（多路并行 + `join: "all" | "first_pass"`）共用同一 `DagScheduler`。
- **事前唯一交互窗口、事中免打扰、路线 A 确定性硬切、渐进交付物信封与多模态三态盲审**：主会话践行「事前一次对齐，事中全程免打扰，事后自动落盘 + 一键撤回」——清晰低风险任务直接开工，模糊/高成本/有冲突/不可逆任务在派工前 1 轮把信息、事前验尸头号风险、验收标准（Rubric）与不可逆边界一次对齐；后台子代理对可逆细节自主选最优默认并记录假设，并行分支有兄弟仍在运行时状态栏与单通道交付（`status-ui` / `formatStepLaneDelivery`）保持静默不提前打断，仅待全部可做分支收尾后一次性汇总。`assist` 模式采用路线 A 确定性硬切（`assist-guard.ts`）：纯只读永不拦、单文件微调与前 3 次轻探测放行、第 4 次非只读实质调用预告、企图直改第 2 个本地文件或第 6 次非只读实质调用时在 `tool_call` 硬拦截强制切入 `dag_run`（受护栏拒写目录自动退化为软提醒防死锁；从第 1 处写起即强制隔离请切 `strict_coordinator`）。超长步骤输出（`> 600` 字符）自动落盘为 L2 全文（落盘失败则明确失败，绝不以截断摘要冒充交付）并生成确定性 L1 Markdown 目录（精确行号 `Lstart-Lend`）与全量分类产物清单（`visual` 预览图/PDF vs `media3d` 3D/音视频/游戏工程资产）；宿主捕获的真实人类原话（含 `extend` 追加补充，`<= 1,200` 字符直传、超长自动落盘 `.omp-rails/reports/<runId>/user-brief.md` 并在内联保留头尾防丢最新修正）、整单目标、背景约束、合并后的验收标准与上游交付索引（含 `reportPath`/`reportToc`/`receiptPath`/`artifacts`/`unverified`/`decisionHistory`）同步透传给下游步骤与零历史盲审（防主 Agent 转述遗漏约束，支持随时 `read` 原文与原始工具回执）。零历史盲审支持无 `acceptance` 时自主推导审核维度（含事前验尸反例）、三态结论（`PASS` / `FAIL` + 可选 `UNVERIFIED` 诚实披露未目检/主观项，绝不伪造通过，且对视觉产物确定性核对评审是否真实 `read` 过对应路径），当存在 `visual` 产物且默认 `brainModel` 无图像输入能力时自动路由至 OMP `@vision`；`mode: "read"` 禁止执行 Shell `verify` 命令，`mode: "action"` **默认可重试**（`retryable !== false`，诊断/查询/脚本在退出码非零或盲审打回时自动重试，不半途冻结；工具失败直接短路重试不白烧盲审），**仅显式设 `retryable: false` 的一次性不可逆外部提交**在触发外部工具后持久化回执并锁定只读补救模式（须用户明确确认或 `allowActionRetry: true` 解锁，失败/未知结果时普通 `verify` 不能代替人工核实）；`mode: "write"` 中的 MCP/浏览器等非 bash 外部工具默认保持防重放锁定（`retryable === true` 才放行），返修轮次禁止重放外部写但放行本地编辑与 bash；等待拍板时纯数字答复按当次选项列表解释，明确“取消本次任务 / 只取消这一步”对所有等待中的决定生效，存在多笔待核调用时自由文本不能一次清空；回执超长时保留头尾并显式标注截断；下游只读核对步骤始终读取上游封存快照，集成盲审汇集有效祖先步骤中的用户决定、报告指针与未核实项，终点零改动写步骤在 `balanced`/`strict` 下交由盲审核对（`fast` 下标为未核实）；`mode: "write"` 若产生新增 `.gitignore` 文件则在干净临时隔离区上执行 `fastVerify` 与盲审，避免被忽略文件掩盖真实交付缺陷。
- **只追加动态规划（Append-Only `extend`）**：禁止篡改已完成或运行中节点，禁止新步骤依赖已失败/已取消节点，且追加无关节点不会清除已有失败步骤的失败状态；允许在探索/上游步骤完成后通过 `dag_control(action="extend")` 向图尾追加新的下游节点。
- **智能 Agent Hub 粒度**：纯线性计划（如 `implement`、`refactor`）折叠为 **1 个 `ctx.startAgent`**（阶段变化通过 `setActivity` 实时呈现，结束或阻塞时精确唤醒主会话 1 次）；并行波次每路分支独立上 Agent Hub，方便单看单杀。
- **软暂停、重启续跑、报告外置、6 项门禁安全自动落盘与大文件指纹安全撤回**：`dag_control` 支持 `pause` / `resume`（终态 run 或终态步骤禁止再取消重开；关闭会话 `session_shutdown` 也会软暂停并保留 `.omp-rails/active-run.json` 与隔离区，重开即可原地续跑；`active-run.json` 采用 `schemaVersion: 4` 并绑定校验配置哈希 `verifiedConfigHash`，旧版本记录或变更 `fastVerifyCommands` 后自动触发重验）；超长步骤输出（`> 600` 字符）自动落盘至 `.omp-rails/reports/<runId>/<stepId>.md` 并在状态与交付摘要中保留绝对 `reportPath` 指针（下次新计划启动时自动清理）；步骤可选 `acceptance` 验收清单同时透传给 worker 与零历史盲审，跨轮反复失败（`attempt >= 3`）自动注入前提证伪提醒。交互式受信任会话下 `dag_run` 缺省 `applyMode="auto"`（无 UI `--no-ui` 或显式 `applyMode="confirm"` 保持 `"confirm"`），集成校验与盲审通过进入 `ready_to_apply` 后立即在项目锁内执行 `tryAutoApplyCandidate`，严格核验 6 项硬门禁：① `applyMode === "auto"`；② 候选已通过校验与盲审（`isCandidateVerified`）；③ 宿主基线零并发漂移；④ 全部改动文件 100% 可备份还原（无 `unrestorableFiles`）；⑤ 未触及任何未事前授权的受保护文件、受保护软链或自定义 `requireApproval` 规则（事前授权集合 `authorizedSensitive` 由宿主 `input` / `before_agent_start` 钩子仅从真实人类提示文本解析，模型不可伪造，且每次 `dag_run`/`extend` 消费后即清空，严禁跨任务泄漏）；⑥ 锁内复核版本/基线/候选并构造内部 `ApprovedApplyTarget` 复用 `executeRunApply` 落盘，并仅在实时状态跃迁时发送 1 条信息 Toast（冷重启不重复提示）。任一门禁不满足则安全停留在 `ready_to_apply` 并记录 `autoApplyHoldReason`，须经 `dag_apply(action="preview")` 与 OMP 宿主可核实交互确认（`ctx.ui.confirm`）后再落盘（无 UI 或拒绝均 fail-closed；预览后候选变化须重新预览；项目状态锁以完整临时文件 + `linkSync` 原子发布，死锁回收采用改名核对式删除，活进程持有的锁不按年龄驱逐），预算超限时亦须经显式交互确认新的总上限才续跑；写回前先落盘 `applying` 状态并记录写前/写后流式 SHA-256 指纹（CoW 卷上 `> 2 MB` 大文件零拷贝备份至同卷 `undo-blobs` 支持一键还原，进程硬中断重启时自动归一为 `apply_failed` 阻止重复写回），写回成功后落盘 `.omp-rails/last-apply-undo.json`，`dag_apply(action="undo")` 撤回前核验无人工二次改动、撤回后二次核对目标工作区与写前指纹完全一致才清理备份记录。
- **只读完结、自动落盘与异常暂存分离**：纯只读或零文件改动计划完结时落入 `completed` 终态（自动清空状态栏，不再催促 `dag_apply(preview)`，仍支持 `extend` 追加写步骤；注：若 CoW 计划中历史写步骤的快照已随零净改动回收，追加新写步骤时会明确提示启动新计划）；预算上限（`maxCostUsd`）在步骤/盲审回合边界软停并经宿主确认加额（单个子会话内部的多轮工具调用按返回后结算，非上游计费硬熔断）；产生文件改动的计划在满足 6 项安全自动落盘门禁时直接落入 `applied`（`autoApplied: true`）并附带一键撤回记录，触发安全红线或 `applyMode="confirm"` 时落入 `ready_to_apply`，等待独立预览副本审阅并在宿主交互确认后落盘。
- **冲突、非 Git 目录与大目录边界**：
  - 并行写分支在汇合时执行确定性合并（Git 驱动走 `git merge --no-ff`，NativeCoW 驱动文本走无仓 `git merge-file`、二进制按内容哈希严格拦截冲突）；遇冲突立即中止保留上游分支/快照并回报冲突文件列表，绝不静默覆盖；当通过 `extend` 追加依赖冲突分支的写步骤时，自动启用 `allowConflictWorktree` 把带冲突标记的工作树交给专员显式解决并经 `fastVerify` 验证。
  - 非 Git（或尚无首个提交的 Git）目录完整支持 `read`、`action` 与 `write` 隔离流水线（通过 `NativeCowDriver` 在同卷外部缓存 `$HOME/.omp/rails-workspaces/` 中运行，绝不静默 `git init`）；仅对系统根目录 `/`、用户家目录 `$HOME` 或超出文件数/非 CoW 复制体积上限的超大目录 fail-closed，并支持通过 `dag_run(scopeDir=...)` 将隔离工作区收敛至指定子目录（校验阶段仅非递归隔离复制项目根及祖先层常规配置文件供项目级规则读取，不复制兄弟目录，零外部符号链接、无写穿透风险；若规则依赖其他兄弟目录请扩大 `scopeDir`）。
- **治理高亮（Option A 事前显式授权 vs 未授权强拦）、两层活文档防膨胀、需求真源引导与防污染**：`inspectChangedGovernance` 检查所有触及 `AGENTS.md`、`CLAUDE.md`、`SPEC.md`、`docs/SPEC.md`、`docs/spec/**`、`.omp/agents/**`、`.omp/skills/**`、`.omp/plugin-overrides.json` 及 `docSyncRules` 漂移的改动；未经用户事前点名授权的受保护文件改动、任何经软链间接触及或命中自定义 `requireApproval` 规则的改动一律禁止自动落盘，必须在 `dag_apply(action="preview")` 高亮提醒并经真人明确同意后才写回；若项目存在 `SPEC.md` / `docs/SPEC.md`，前台每轮自动附带 1 行路径指针（零全文灌入、索引型文档按需只读相关 `docs/spec/*.md`）、零历史盲审自动对照该需求真源核查，代码改动未同步更新时自动提醒（尚无该文档且多文件改动时轻提示按需沉淀初稿）；`project_audit` 统一按两层渐进阈值监控 `AGENTS.md` / `SPEC.md` / 活文档膨胀（自动跳过归档与历史日期快照）。

---

## 3. 源码分层与静态边界（3 层单向，零循环）

全仓由仓库门禁脚本 `scripts/check-loc.ts` 与 `scripts/check-quality.ts` 强制守护（总行数上限 `<= 8,000`、单文件上限 `<= 450`、超长行 `<= 40`、0 高压文件 `>= 420`、0 巨型函数 `> 120`、高分支函数 `<= 5`、0 空 `catch {}`、0 `src/` 注释、AST Tarjan SCC 0 运行时循环依赖、零外部 npm 运行时依赖，以及内置 Skill 总数 `<= 8` / 自动触发 `<= 4` / 单文件 `<= 80` 行 / 自动描述 `<= 220` 字符）：

| 层级 | 允许导入 | 模块与职责 |
| --- | --- | --- |
| `src/core/` | `core` | `types`（唯一数据契约）、`paths`（安全 realpath 与 glob）、`settings`（5 项意图设置 + `rigor` + 模型多模态能力探测）、`deliverable`（L1/L2 渐进交付物 TOC 与多模态产物清单）、`templates`（5 套领域中立模板）、`dag-graph`（拓扑/防环/Append-Only/join/默认可重试判定）、`tool-observation`、`assist-guard`（路线 A 伴随模式确定性硬切）、`loop-guard`（防空转熔断含 `eval`/MCP 重复调用）、`orientation`（冷启动定向）、`doc-governance`（规范敏感文件、Option A 事前授权范围解析、漂移与代码仓 `SPEC` 轻提示）、`knowledge-audit`（零成本知识库体检，含 `.omp/agents/`） |
| `src/runner/` | `core`, `runner` | `worktree`（Git worktree 隔离驱动）、`cow-manifest`（纯 TS 清单/流式 SHA-256/二进制识别/预览/防漂移与护栏）、`native-cow`（OS 原生 CoW 隔离驱动：macOS APFS/Linux reflink/Windows ReFS 预留、无仓三路合并与原子写回）、`workspace-driver`（统一驱动路由门面）、`fs-diff`（写前备份含 CoW 大文件零拷贝备份 + 写后流式指纹校验与防漂移 `last-apply-undo.json` 安全撤回）、`fast-verify`（真实脚本验证与不可变规则快照）、`step-prompt`（领域中立免打扰提示词、只读补救提示与 L1 渐进回读渲染）、`step-executor`（短命同构子会话 + 原生 `.omp/agents/*.md` 加载 + `need_decision` + 外部副作用回执捕获 + 防递归）、`blind-review`（零历史独立多模态复核 + `@vision` 自动路由 + 三态结论与格式独立重试）、`step-verify`（单步冲突/校验/盲审门禁与可重试快速短路）、`step-pipeline`（单步隔离区/重试/多跳上游交接/副作用持久化闭环）、`run-lock`（文件锁、修订 CAS 与活体归属判定）、`run-store`（状态归一化、静默通道渲染与 L2 摘要外置/TOC 生成）、`run-delivery`（干净候选集成复验、集成盲审、6 项门禁安全自动落盘 `tryAutoApplyCandidate`、`applying` 落盘与安全撤回）、`dag-scheduler`（确定性并行/线性 DAG 调度、驱动探测与软暂停/续跑） |
| `src/host/` | `core`, `runner`, `host` | `approval`（宿主可核实 `ctx.ui.confirm`/`select` 写回与预算授权）、`subagent-bridge`（桥接 `ctx.startAgent`）、`playbook`（事前唯一交互窗口/事中免打扰/事后自动落盘手册 + Rubric 共创 + `strict_coordinator` 工具集）、`status-ui`（事中免打扰状态栏、实时单次自动落盘 Toast 与 `/dag` 摘要）、`tool-apply`（`dag_apply` 预览/确认写回/一键撤回/放弃）、`tools`（`dag_run` / `dag_control` / `project_audit` 注册、`applyMode` 判定与 L1 状态格式化） |
| `src/entry.ts` | 装配以上三层 | 防子会话递归加载、注册 4 工具与 `/dag` `/audit`、捕获真实人类提示供 Option A 授权并按派工清空、同步工具可见性与单块 `<omp-rails-playbook>` |

---

## 4. 明确边界与待验证项

1. **安全与宿主信任边界**：Git worktree 隔离与 `mode: "action"` 移除/拦截本地 `write`/`edit` 工具能防止模型误改主目录，但不构成对抗恶意 Shell/`eval` 命令的 OS 沙箱；因后台子会话在无 UI 下启用了 `autoApprove: true`，交互式 `--approval-mode` 弹窗不会拦停后台子步骤的工具调用，且实测 OMP `19.4.9`–`19.5.1` 宿主 `ctx.isProjectTrusted()` 目前恒返回 `true`。处理不可信代码时**必须**依赖 OMP `tools.approval.*` 显式拒绝策略或外部 OS 容器/沙箱。受信任项目下的普通执行子步骤默认继承 OMP 原生执行能力（`eval`/浏览器、MCP、LSP、Skills 与其他已启用扩展，仅保留关闭 `memory`/`autolearn`/`advisor` 与 `omp-rails` 自身防重入）；零历史盲审（`blind-review`）以及 `isProjectTrusted === false` 时按 fail-closed 原则保持精简隔离（关闭 MCP、扩展发现与 Skills，并跳过 `.omp/plugin-overrides.json`、`fastVerifyCommands` 与项目级 `.omp/agents/*.md`）。
2. **暂停复用 worktree 的极窄跨进程迟滞写入窗口**：当单步因 `pause` / `need_decision` 保留原 worktree，且旧进程中存在未响应终止信号的孤儿异步子进程延迟写盘时，重开续跑复用该 worktree 仍可能看到该迟滞改动；可通过先 `discard` 再重启新计划避免。
3. **实盘云端评测尚缺**：当前单测与 `check:e2e` 11 场景真实 OMP RPC 门禁均使用本地确定性回环模型（零 API 费用）；不同云端真实模型（含纯 Flash 次级模型）在 `fast`/`balanced`/`strict` 下的实际完成率与费用仍需用户授权计费后对照实测。
4. **外部副作用的已知残余风险**：`mode: "write"` 步骤内经 bash 发起的外部提交无法在 JS 层识别，盲审打回后的自动返修仍可能重放，一次性不可逆外部提交应拆成单独的 `mode: "action"` 并显式设 `retryable: false`，硬边界依赖 OMP `tools.approval.*` 或外部沙箱；默认可重试的 `action` 步骤（`retryable !== false`）中“失败后另一条无关命令成功”仍会放行，由盲审对照回执把关。

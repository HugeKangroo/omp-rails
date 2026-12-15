# omp-rails v2 运行架构与边界

本文说明 `omp-rails` v2（Thin Code-Driven Harness）的模块职责、执行流、复用边界与已知限制。旧版 v1（Form B 4.1 万行重状态机）完整封存于 Git tag `archive/v1-form-b`。

- [使用说明](../README.md) · [知识与执行治理](knowledge-and-execution-governance.md) · [开发规范](../AGENTS.md)

---

## 1. 第一性设计取舍（为什么瘦身 ~90%）

OMP `>= 19.4.9` 已经原生具备 Subagent 扩展桥接（`ctx.startAgent` / Agent Hub / HUD / `agent://` 轨迹）、原生后台作业（`ctx.startAsyncJob`）、原生 `.omp/agents/*.md` 发现、`--approval-mode`、`--restore` 与 `omp ps`。因此 v2 遵循**“做 OMP 没做好的确定性 Harness，彻底卸载与宿主重叠及错误层级的复杂度”**：

1. **把控制流还给确定性代码**：DAG 拓扑、依赖合并、机械脚本校验、自动修复轮次、空转熔断与预算上限全部由极简 TypeScript 代码刚性执行；主 Agent 只用自然语言与用户沟通并调用 4 个极简工具。
2. **用真实工作区隔离（`WorkspaceDriver`）取代 JS 伪沙箱**：所有 `write` 步骤按目录类型自动路由隔离后端——有效 Git 仓库走独立 `git worktree`，非 Git / 空仓或指定 `scopeDir` 的目录走 OS 原生 CoW 隔离（macOS APFS `clonefile` / Linux Btrfs·XFS `reflink` / 预留 Windows ReFS Dev Drive，无 CoW 卷退化为受控复制，隔离副本外置同卷缓存零 `.git` 污染），普通文件默认在验收通过且可完整撤回时自动写回，受保护改动始终需要预览和确认。`read` 步骤使用 OMP 原生只读工具白名单。后台写子会话以非交互 `autoApprove: true` 运行，OS 级对抗隔离归 OMP `tools.approval.*` 拒绝策略或外部容器/沙箱，不在 JS 层造假沙箱。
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
    Cand -->|"普通文件通过全部检查后自动写回 / 受保护改动预览确认 / 指纹核对后撤回"| Repo["项目真实工作区"]
```

### 关键执行规则

- **统一图抽象**：单 Agent（1 step）、预设模板（`implement` / `action` / `investigate` / `refactor` / `swarm_explore`，其中 `swarm_explore` 支持 2–4 路分支、`branchMode: "read" | "action"` 与中立汇合，模板均不再硬编码软件工程专属 `agent: "scout"`，顶层与步骤级 `acceptance`/`verify` 合并保留而非丢弃，支持隔离写的 Git 与非 Git 目录缺省模板均可直达 `implement`，仅受护栏限制目录回退 `action`）、自主 DAG 与 Swarm（多路并行 + `join: "all" | "first_pass"`）共用同一 `DagScheduler`。
- **需求与调度**。针对模糊、高成本或不可逆工作，在派工前先对齐目标、验收条件和不可逆边界。其他分支仍可执行时保留受阻分支的现场，待可做部分完成再汇总。`assist` 模式采用路线 A 确定性硬切（`assist-guard.ts`）：纯只读永不拦、单文件微调与前 3 次轻探测放行、第 4 次非只读实质调用预告、企图直改第 2 个本地文件或第 6 次非只读实质调用时在 `tool_call` 硬拦截强制切入 `dag_run`（受护栏拒写目录自动退化为软提醒防死锁；从第 1 处写起即强制隔离请切 `strict_coordinator`）。超长步骤输出（`> 600` 字符）自动落盘为 L2 全文（落盘失败则明确失败，绝不以截断摘要冒充交付）并生成确定性 L1 Markdown 目录（精确行号 `Lstart-Lend`）与全量分类产物清单（`visual` 预览图/PDF vs `media3d` 3D/音视频/游戏工程资产）；宿主暂存当前会话、同一工作目录最近 6 条未交接的用户原话，按输入事件去重。多条待选时，总 Agent 通过 `briefTurns` 指明当前委托覆盖末尾几条，例如需求加一次澄清选 2，前文无关选 1。漏传或越界会提示 Agent 自行重试，不启动任务。`dag_run`、`extend`、步骤 `answer` 成功后消费快照，执行与盲审共用所选原话。切换会话、分支或后台唤醒时清空待选内容。超过 1,200 字符的原文保存到 `.omp-rails/reports/<runId>/_user-brief.md`，文件名与合法步骤 ID 分开，提要内联保留首尾。原文不授予写回权限。下游同时获得整单目标、约束、验收条件、上游报告和回执索引。
- **独立评审**。零历史盲审支持无 `acceptance` 时自主推导审核维度（含事前验尸反例）、三态结论（`PASS` / `FAIL` + 可选 `UNVERIFIED` 诚实披露未目检/主观项，绝不伪造通过，且对视觉产物确定性核对评审是否真实 `read` 过对应路径），当存在 `visual` 产物且默认 `brainModel` 无图像输入能力时自动路由至 OMP `@vision`。
- **外部操作**。只读步骤禁止 Shell 校验。新建和追加 `action` 步骤时，显式 `retryable` 优先，其次是适用模板的显式值、可信项目的 `actionRetry`、全局设置，最后是内置 `auto`。建图时把结果固定为布尔值。既有步骤不重算，旧档缺字段按 false 恢复，`write` 不继承查询重试偏好。
- **回执与评审**。用工具和调用 ID 配对，保留失败记录。调度、恢复与校验共用 `externalIssue`。可重试的外部步骤只有明确失败回执时才进入自动重试。支持的证据包括宿主认定只读的查询与 MCP、简单的单条 curl GET/HEAD、fetch GET/HEAD，以及非 Bash 工具返回结构化限流拒绝（错误回执带 `details.statusCode = 429`）。工具名或 `query` 参数单独不能证明只读。成功后又失败、效果可能已发生或回执不完整时不自动重放。普通答复保留已成功调用的账本。URL 目标提示保留来源、路径与去掉常见凭证字段后的查询串指纹，指纹只能帮助识别参数变化，不能证明业务等价。发生失败后又取得成功回执时，独立评审必须核对原始目标、指定方法与时效，普通命令成功不能代替这项判断。补证缺独立评审、回执缺失或错配、提交结果不明时暂停核实。提交成功后只读修正报告。上游带未核验项时可继续只读汇总，依赖它的 `action` 不启动。等待拍板时纯数字答复按当次选项列表解释，明确“取消本次任务 / 只取消这一步”对所有等待中的决定生效，存在多笔待核调用时自由文本不能一次清空；回执超长时保留头尾并显式标注截断；下游只读核对步骤始终读取上游封存快照，集成盲审汇集有效祖先步骤中的用户决定、报告指针与未核实项，终点零改动写步骤在 `balanced`/`strict` 下交由盲审核对（`fast` 下标为未核实）；`mode: "write"` 若产生新增 `.gitignore` 文件则在干净临时隔离区上执行 `fastVerify` 与盲审，避免被忽略文件掩盖真实交付缺陷。
- **只追加动态规划（Append-Only `extend`）**：禁止篡改已完成或运行中节点，禁止新步骤依赖已失败/已取消节点，且追加无关节点不会清除已有失败步骤的失败状态；允许在探索/上游步骤完成后通过 `dag_control(action="extend")` 向图尾追加新的下游节点。
- **智能 Agent Hub 粒度**：纯线性计划（如 `implement`、`refactor`）折叠为 **1 个 `ctx.startAgent`**（阶段变化通过 `setActivity` 实时呈现，结束或阻塞时精确唤醒主会话 1 次）；并行波次每路分支独立上 Agent Hub，方便单看单杀。
- **执行与恢复**。`dag_control` 支持 `pause` 和 `resume`，会话关闭时保留 `.omp-rails/active-run.json` 与隔离区。费用上限在步骤和盲审回合边界生效，在途请求可能产生费用。加额须宿主确认。停止预算或取消步骤导致工作未完成时，保留已完成步骤的快照并阻断部分写回，`first_pass` 已被胜出分支替代的步骤除外。
- **成品验收**。整单 `verify` 与 `acceptance` 独立保留。线性计划将条件下发给相应末步，并行写在合并后的快照上验收。写步骤自身的 `verify` 也用于成品复验，因此不要在这里要求最后会删掉的草稿仍存在。命令摘要保留顺序和重复次数，还包括信任、项目规则与作用域输入。只复用与候选及校验配置一致的结果。`fast` 或 `review: false` 跳过的检查须如实披露。
- **默认写回流程**。可信交互会话的后台写任务默认 `applyMode="auto"`，无需开工弹窗。所有应执行的校验必须有匹配的成功记录，成品须通过独立复核，无未核验项，原件无漂移并已完整备份。条件不足则保留候选，主会话说明原因。用户要求先看时由总 Agent 传 `applyMode="confirm"`。手动确认绑定计划、修订、基线、候选、校验摘要、文件清单、受保护路径及软链映射和不可撤回项。无 UI 不写回。
- **写回范围与会话**。保存任务偏好和会话标识，写回时重核当前界面、启动目录、信任和会话。询问进度与普通 `answer` 保留原偏好。用户改为先看或答复扩大范围时，主会话须在 `answer` 传 `applyMode="confirm"`。恢复、换会话或只读转写需要确认。`extend` 不能打开自动写回。追加写步骤须直接依赖原终点写步骤、目标相同且原候选已就绪，才可沿用原偏好。记录首次追加前的候选文件清单，最终差异不能超出该范围，整单重新验收。
- **备份与撤回**。预览读取封存版本。写入前在锁内重新核对敏感分类、原件指纹及 Git 分支引用或 detached 状态和提交，含指定子目录的 CoW 路径。写后只接受候选预期指纹，撤回不得覆盖外部编辑。多文件操作不保证原子性，部分写入或状态不明时保留备份并报告受影响路径。`applying` 中断后重开进入 `apply_failed`，先核对现场，禁止重复写入。手动确认可以接受预览明确披露的不可撤回项。
- **互斥与异常恢复**。完整临时文件用 `linkSync` 发布。仅记录完整且能确认进程已退出的主锁可自动回收。遇到损坏的锁或遗留的失效 `.reap` 时停止写入。先退出写入同一项目的所有会话，包括旧版进程，再核对报错路径、进程和磁盘状态，由人处理残留锁。不可仅凭锁的年龄判断。

- **冲突、非 Git 目录与大目录边界**：
  - 并行写发生冲突时保留分支快照，记录冲突来源。追加的合并步骤须依赖对应来源，才可处理带标记的工作区。若原终点步骤在准备工作区时受阻，解决冲突后重新调度原步骤和受阻后继，保留原目标与验收。合并成功本身不能证明原成品已完成。
  - 非 Git（或尚无首个提交的 Git）目录完整支持 `read`、`action` 与 `write` 隔离流水线（通过 `NativeCowDriver` 在同卷外部缓存 `$HOME/.omp/rails-workspaces/` 中运行，绝不静默 `git init`）；仅对系统根目录 `/`、用户家目录 `$HOME` 或超出文件数/非 CoW 复制体积上限的超大目录 fail-closed，并支持通过 `dag_run(scopeDir=...)` 将隔离工作区收敛至指定子目录（校验阶段仅非递归隔离复制项目根及祖先层常规配置文件供项目级规则读取，不复制兄弟目录，零外部符号链接、无写穿透风险；若规则依赖其他兄弟目录请扩大 `scopeDir`）。
- **治理高亮、两层活文档防膨胀、需求真源引导与防污染**：`inspectChangedGovernance` 检查所有触及 `AGENTS.md`、`CLAUDE.md`、`SPEC.md`、`docs/SPEC.md`、`docs/spec/**`、`.omp/agents/**`、`.omp/skills/**`、`.omp/plugin-overrides.json` 及 `docSyncRules` 漂移的改动；所有受保护文件改动、任何经软链间接触及或命中自定义 `requireApproval` 规则的改动一律禁止自动落盘，前台 `assist` 直接编辑和后台写回复用审批规则。须在 `dag_apply(action="preview")` 高亮，下一轮经用户明确同意并由宿主确认后再写回；若项目存在 `SPEC.md` / `docs/SPEC.md`，前台每轮自动附带 1 行路径指针（零全文灌入、索引型文档按需只读相关 `docs/spec/*.md`）、零历史盲审自动对照该需求真源核查，代码改动未同步更新时自动提醒（尚无该文档且多文件改动时轻提示按需沉淀初稿）；`project_audit` 统一按两层渐进阈值监控 `AGENTS.md` / `SPEC.md` / 活文档膨胀（自动跳过归档与历史日期快照）。

---

## 3. 源码分层与静态边界（3 层单向，零循环）

全仓由仓库门禁脚本 `scripts/check-loc.ts` 与 `scripts/check-quality.ts` 强制守护（总行数上限 `<= 8,000`、单文件上限 `<= 450`、超长行 `<= 40`、0 高压文件 `>= 420`、0 巨型函数 `> 120`、高分支函数 `<= 5`、0 空 `catch {}`、0 `src/` 注释、AST Tarjan SCC 0 运行时循环依赖、零外部 npm 运行时依赖，以及内置 Skill 总数 `<= 8` / 自动触发 `<= 4` / 单文件 `<= 80` 行 / 自动描述 `<= 220` 字符）：

| 层级 | 允许导入 | 模块与职责 |
| --- | --- | --- |
| `src/core/` | `core` | `types`（唯一数据契约）、`paths`（安全 realpath 与 glob）、`settings`（6 项意图设置 + 模型多模态能力探测）、`deliverable`（L1/L2 渐进交付物 TOC 与多模态产物清单）、`templates`（5 套领域中立模板）、`dag-graph`（拓扑/防环/Append-Only/join/显式可重试判定）、`tool-observation`、`assist-guard`（路线 A 伴随模式确定性硬切）、`loop-guard`（防空转熔断含 `eval`/MCP 重复调用）、`orientation`（冷启动定向）、`doc-governance`（规范敏感文件、漂移与代码仓 `SPEC` 轻提示）、`knowledge-audit`（零成本知识库体检，含 `.omp/agents/`） |
| `src/runner/` | `core`, `runner` | `worktree`（Git worktree 隔离驱动）、`cow-manifest`（纯 TS 清单/流式 SHA-256/二进制识别/预览/防漂移与护栏）、`native-cow`（OS 原生 CoW 隔离驱动：macOS APFS/Linux reflink/Windows ReFS 预留、无仓三路合并与原子写回）、`workspace-driver`（统一驱动路由门面）、`fs-diff`（写前备份含 CoW 大文件零拷贝备份 + 写后流式指纹校验与防漂移 `last-apply-undo.json` 安全撤回）、`fast-verify`（真实脚本验证与不可变规则快照）、`step-prompt`（领域中立免打扰提示词、只读补救提示与 L1 渐进回读渲染）、`step-executor`（短命同构子会话 + 原生 `.omp/agents/*.md` 加载 + `need_decision` + 外部副作用回执捕获 + 防递归）、`blind-review`（零历史独立多模态复核 + `@vision` 自动路由 + 三态结论与格式独立重试）、`step-verify`（单步冲突/校验/盲审门禁与可重试快速短路）、`step-pipeline`（单步隔离区/重试/多跳上游交接/副作用持久化闭环）、`run-lock`（文件锁、修订 CAS 与活体归属判定）、`run-store`（状态归一化、静默通道渲染与 L2 摘要外置/TOC 生成）、`run-delivery`（干净候选集成复验、集成盲审、受控自动写回 `tryAutoApplyCandidate`、`applying` 落盘与安全撤回）、`dag-scheduler`（确定性并行/线性 DAG 调度、驱动探测与软暂停/续跑） |
| `src/host/` | `core`, `runner`, `host` | `approval`（宿主可核实 `ctx.ui.confirm`/`select` 写回与预算授权）、`subagent-bridge`（桥接 `ctx.startAgent`）、`playbook`（事前对齐、普通文件受控自动写回与受保护路径确认 + Rubric 共创 + `strict_coordinator` 工具集）、`status-ui`（事中免打扰状态栏、实时单次自动落盘 Toast 与 `/dag` 摘要）、`tool-apply`（`dag_apply` 预览/确认写回/一键撤回/放弃）、`tools`（`dag_run` / `dag_control` / `project_audit` 注册、`applyMode` 判定与 L1 状态格式化） |
| `src/entry.ts` | 装配以上三层 | 防子会话递归加载、注册 4 工具与 `/dag` `/audit`、按当前委托传递原话、同步工具可见性与单块 `<omp-rails-playbook>` |

---

## 4. 明确边界与待验证项

1. **安全与宿主信任边界**：Git worktree 隔离与 `mode: "action"` 移除/拦截本地 `write`/`edit` 工具能防止模型误改主目录，但不构成对抗恶意 Shell/`eval` 命令的 OS 沙箱；因后台子会话在无 UI 下启用了 `autoApprove: true`，交互式 `--approval-mode` 弹窗不会拦停后台子步骤的工具调用，且实测 OMP `19.4.9`–`19.5.1` 宿主 `ctx.isProjectTrusted()` 目前恒返回 `true`。处理不可信代码时**必须**依赖 OMP `tools.approval.*` 显式拒绝策略或外部 OS 容器/沙箱。受信任项目下的普通执行子步骤默认继承 OMP 原生执行能力（`eval`/浏览器、MCP、LSP、Skills 与其他已启用扩展，仅保留关闭 `memory`/`autolearn`/`advisor` 与 `omp-rails` 自身防重入）；零历史盲审（`blind-review`）以及 `isProjectTrusted === false` 时按 fail-closed 原则保持精简隔离（关闭 MCP、扩展发现与 Skills，并跳过 `.omp/plugin-overrides.json`、`fastVerifyCommands` 与项目级 `.omp/agents/*.md`）。
2. **暂停复用 worktree 的极窄跨进程迟滞写入窗口**：当单步因 `pause` / `need_decision` 保留原 worktree，且旧进程中存在未响应终止信号的孤儿异步子进程延迟写盘时，重开续跑复用该 worktree 仍可能看到该迟滞改动；可通过先 `discard` 再重启新计划避免。
3. **实盘云端评测尚缺**：当前单测与 `check:e2e` 11 场景真实 OMP RPC 门禁均使用本地确定性回环模型（零 API 费用）；不同云端真实模型（含纯 Flash 次级模型）在 `fast`/`balanced`/`strict` 下的实际完成率与费用仍需用户授权计费后对照实测。
4. **外部操作边界**。工具名、回执和命令分类不能单独证明业务目标成立，评审仍可能误判。回执仅保留有限长度的脱敏摘要和日志，证据缺失时应暂停核实。`write` 内通过 Bash 发起的提交无法由 JS 层可靠识别。一次性操作应拆为单独的 `action` 步骤并显式设 `retryable: false`。

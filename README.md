# omp-rails

`omp-rails` 是 Oh My Pi（`omp >= 19.4.9`）的执行与复核插件。你在主会话用自然语言说明目标，复杂任务可以在后台分步执行。后台文件改动先放在独立工作区，通过校验和独立复核后再按写回规则交付。按 `Alt+A` 可以在 OMP 原生 Agent Hub 查看进度、日志或取消执行。

[OMP 宿主边界](docs/omp-host-contract.md) · [运行架构](docs/architecture.md) · [OMP 推荐配置](docs/omp-recommended-config.md) · [知识与执行治理](docs/knowledge-and-execution-governance.md) · [架构演进规划](docs/plan-agent-flow-workflowz-2026-12-29.md) · [开发规范](AGENTS.md)

---

## 1. 一分钟安装与启用

```sh
# 1. 安装 ovnfs（完整功能必需：毫秒级零拷贝隔离，支持非 Git 与子目录隔离；未安装时仅整仓 Git 可自动回退私有 worktree）
curl -fsSL https://stencil.so/ovnfs.sh | sh     # Windows: irm https://stencil.so/ovnfs.ps1 | iex

# 2. 在 omp-rails 仓库目录挂载为原生 OMP 插件
cd /path/to/omp-rails
omp plugin link .
omp plugin doctor      # 确认 0 errors

# 3. 切到你的业务项目启动 omp
cd /path/to/your-project
omp
```

> **给协助安装的 Agent 的提示**：帮用户完成 `omp plugin link` 与 `omp plugin doctor` 后，请只读检查两点：① 本机是否已安装 `ovnfs`（未装时说明收益并**征求用户同意后再执行安装**，切勿静默下载二进制）；② 对照 [OMP 推荐配置](docs/omp-recommended-config.md) 只读核对用户的 `~/.omp/agent/config.yml`（含 `isolation.backend: auto` / 桌面端可选 `ovnfs.path`、中文多语言记忆模型、状态栏与命令防错基线），列出差异项并经用户确认后再修改，切勿静默覆盖全局配置。

默认使用 **`rails` 模式**（兼容旧 `assist`）。

- `rails` 作为交互式 OMP 的衍生与加强，**尊重并直接运行在你的 OMP 原生权限与配置之上**（通用命令准入、危险命令拦截与 `git push` 审批均统一由 OMP 原生 `tools.approval` / `bash.patterns` / `bashInterceptor` / `toolInterceptor` 接管）；主会话保留无次数/字数截断的具体文件 `read`（支持具体文件、图片预览、报告与 `skill://`/`proc://`）、只读专员窄口 `task`（如内置 `scout`，经 `discoverAgents` + `isReadOnlyAgent` 机械校验并禁 `isolated`/自定义 `tools`）、宿主元工具与本地 Git `bash`，将全仓与联网搜索工具（`glob`/`find`/`grep`/`ast_grep`/`web_search`）及目录/远程网页/PDF 读取 `read(目录|http/https)` 归口至只读 `scout` 侦察汇总（深度多源调研走 `dag_run`），并隐藏或拦截直接落盘写工具（`write`/`edit`/`ast_edit`/`patch`、可写 `task`、`eval`、`lsp`/`debug`/MCP 与非 Git 命令），引导改写、多路独立任务并行编排（不限于代码，含文档/调研/运维/分析）与深度交付走 `dag_run` 拿隔离、独立盲审与备份一键撤回，同时在全模式守住受保护治理文件、活跃任务基线漂移与一次性外部防重放四条核心红线。`strict_coordinator` 保持严格全隐藏，作为测试与护栏验证接口。
- **隔离后端默认首选 `ovnfs`（完整功能前置依赖，对齐 OMP `isolation.backend: auto` 与 `ovnfs.path`）**：安装 `ovnfs` 后，无论干净/脏/无提交的 Git 仓、非 Git 目录还是 `scopeDir` 子目录，均以毫秒级写时复制虚拟 checkout 统一隔离所有项目文件（仅排除 `.omp-rails/`、`.ompignore`、不可信项目秘钥与固定工具链缓存/虚拟环境如 `node_modules`/`.venv`/`__pycache__`/`*_cache`），普通改动与 `.gitignore` 任务产出均完整走通快照、干净副本校验、盲审、`undo` 备份与写回。未安装 `ovnfs` 时，整仓 Git 自动回退到外部私有裸仓 + detached worktree + 轻量环境桥接（仅交付非 `.gitignore` 文件）；非 Git 目录与 `scopeDir` 写步骤会提示安装 `ovnfs` 或先 `git init`（纯只读步骤不受影响）。**若已安装或配置了 `ovnfs` 但二进制损坏或守护进程启动失败，系统不会静默掩盖**：Git 仓临时降级的同时会立刻弹出宿主 `warning` 通知，并在 `dag_run`、`/dag`、交付汇报与 `/audit` 中显式展示具体报错与路径。即使工作区已有未提交编辑，通过校验与独立盲审的普通文件改动也会在完整备份写前原件后自动写回（任务执行期间原件若发生并发变化则停止写回防覆盖）；撤回会精确还原到写回前的未提交内容，Git 暂存区保持原样。
- 若遇到隔离启动或写回异常，系统会自动回退到原生普通工具模式（**直接修改的文件不在后台备份和撤回范围内**；如需完全关闭保护请在设置中选择 `mode="off"`）；无论何种模式（含原生回退及子代理），受保护文件（`AGENTS.md`、`CLAUDE.md`、`SPEC.md`、`.omp/skills/**`、`.omp/agents/**`、`.omp/flows/**`、`.omp/workflowz/**`、`.omp/workflows/**`、`.omp/model-instructions/**`、`.omp/plugin-overrides.json` 及项目 `requireApproval` 路径）均禁止直写，必须经 `dag_run` 隔离修改并强制盲审。未在请求中点名的夹带修改会在后台校验直接驳回返修；`.omp/skills/**`、`.omp/agents/**`、`.omp/flows/**`、`.omp/workflowz/**`（含仓内软链）及明确计划的 `AGENTS.md`/`CLAUDE.md`/`SPEC.md` 在校验与盲审通过后自动写回。仅三类物理红线弹出确定性事实确认框（配置/规则键与校验命令、行数或超大文件 MB 体积，不展示模型自拟摘要）：`.omp/plugin-overrides.json` / `.omp/model-instructions/**` / 自定义 `requireApproval: true`、越界或规则别名软链、以及超出备份上限的大文件。普通 `applyMode="confirm"` 在你在对话确认后直接写回，不再二次弹窗。已有后台计划不会把主会话切成纯只读，仍可直接核查资料。
- 希望从第一次修改就使用后台隔离，可以在 `/settings → Plugins → omp-rails` 选择 `strict_coordinator`。工具列表在下一轮对话时同步。若同步失败，主会话会提示并在下一轮重试。即使写入工具仍暂时可见，严格模式也会在调用时拦截。选择 `off` 会关闭新任务入口和手册注入，仍需收尾的已有任务会保留控制和交付工具。
- 主会话读完资料可以直接回答，也可以先向你澄清。两种启用模式都不会因为读过文件就自动开一个后台任务。需要独立复核时可以直说“请交给后台核查并独立复核”。后台完成后由主会话汇报，插件保留原始回复和故障说明。审核结果以后台记录为准。
- `strict_coordinator` 管主会话权限，`rigor=strict` 管后台审核。两者同时开启也允许主会话直接回答纯读问题。直接回答、主会话改写和多步汇总不能仅凭设置视为已审。

---

## 2. 日常怎么用（全程自然语言）

- **怎么看进度**

  例如「后台步骤 2/4 已通过 · 1 进行中 · 1 等待前序步骤」表示总共 4 步，2 步已通过，1 步在执行，最后一步要等前面的工作通过才能启动。这里数的是步骤，一个 Agent 可以接连执行多步。前置条件已满足但还没开始的步骤显示为「待启动」。暂停、待答复、失败、取消和跳过会分别列出。

  可以直接问“还剩哪一步，在等什么？”需要你决定时，问题会回到主会话，其他独立工作可继续。并行选优时可能有分支被跳过。是否需要确认写回，请看单独的交付提示。

- **普通文件默认自动保存，也可以要求先看**

  后台在独立隔离工作区处理文件：默认遵循 OMP 配置自动使用 `ovnfs`（覆盖 Git / 非 Git / `scopeDir`），未装 `ovnfs` 时 Git 仓自动回退外部私有 worktree，超大目录可用 `scopeDir` 缩小范围。可信交互会话中，普通文件开工前不会弹窗。所有应做的校验和独立复核都通过、执行期间原件与分支未发生并发变化且写前原件已完整备份时，普通文件（含启动前已有的未提交编辑）会自动保存；若存在待人工目检项会在回复与通知中如实列出，且随时可一键撤回。总 Agent 会说明改了什么、做过哪些检查、还有什么需要你核对。

  > “帮我修一下登录超时重连的 bug，顺便补全边界测试。改完先给我看。”

  说“先给我看”时，总 Agent 应选择 `applyMode="confirm"`。你可以先查看差异，在 OMP 弹窗确认后写回，也可以放弃。图片、PDF 或 3D 资产会附上可预览的路径，主会话也可直接只读查看隔离工作区中的候选文件。缺少复核（包括部分 `fast` 任务）或超出备份范围时，结果会留在隔离目录等待确认；普通文件校验与独立盲审全部通过、且完整备份可一键撤回时直接自动写回，并把待目检项如实列在回复里提醒查看。没有交互界面时不会写回。暂停或取消必要步骤时，部分成果不会当成成品写入。

  询问进度、恢复暂停步骤或追加普通步骤时保持原写回偏好（若用户要求先看可收紧为 `confirm`）。项目规范、受保护目录、指向这些文件的软链和项目指定需审批的文件始终禁止自动写回，必须先执行 `dag_apply(action="preview")` 查看并说明差异，随后在交互终端中调用 `dag_apply(action="apply")` 由宿主确认弹窗拍板写回。

  写回后可说“撤回刚才的改动”（保留最近 5 次写回记录，支持指定撤回某一次互不重叠的改动）。撤回会先核对文件有没有被再次编辑。若预览时已提示某些文件超出备份范围，手工确认后这些文件无法一键恢复。备份过程中发生读写错误会直接阻止写回。

- **补充要求和切换话题**

  > “按每单算，含税。前面那段讨论和这次任务无关。”

  在同一会话和目录内，总 Agent 派工、追加步骤或转交答复时，默认带上最近最多 6 条尚未交接的用户原话。执行者和评审都能看到这些要求。前文无关时，总 Agent 可以只选最后几条。同一轮里任务失败或取消后立即重开，可继续使用上次选中的原话。新消息会结束这次复用，先前的授权不会自动转移。“新任务”是给总 Agent 的提示，系统不会按关键词自动清空历史。

- **并行拆解与动态追加**

  同一目标下互不依赖的多条轨道会在单次后台计划内自动并行执行；对进行中目标的补充或修改重叠文件会自动追加或实时转达；若后台已有计划在跑时你插入一件无关且写范围不重叠的新任务，同一会话最多可并存 **3 个未完结计划**（共享 **4 条公平调度车道**），并可按任务单独撤回。

  > “先调研一下这两个模块的耦合点，给我结论，先别改。” → 看完结论后接着说：“好，按方案 B 分成两路并行改，改完合并验证。”

  需要你选方案、补材料或确认时，直接在主会话回答即可。关键问题会优先提，普通问题尽量合并，互不依赖的工作继续。你可以只回答其中一项，其余问题继续等。无需切换到后台逐个找人。

  你可以按步骤精确控制范围，例如说“只恢复本地分析，先别导出”。若所配可选角色模型（OMP `/model` 中的 `Rails Brain` / `Rails Worker` 或旧版 `brainModel` / `workerModel`）配额耗尽或服务异常，插件会自动回退到当前主会话活跃模型完成执行或独立复核；若连主会话模型也暂时断网或无可用额度，已完成步骤和待复核快照会原地封存为暂停状态，恢复网络或切换可用模型后继续即可直接从断点补审或续跑，不会作废已完成成果。

  并行执行的分支可在 Agent Hub 查看。默认合并模式（`deliveryPolicy="merge"`）发生冲突时保留分支快照和冲突文件清单，解决后还需重新验收。做多方案实验或算法调优时，可按竞优模式（`deliveryPolicy="select"` 或 `swarm_explore` 传 `branchMode="write"`）并行改同一批文件、允许部分失败支路不影响汇总（裁判 `read` 步骤用 `join="settled"`），对比实测后调用 `dag_control(action="select")` 仅晋升唯一冠军并自动丢弃其余分支（也可 `discard` 全部放弃）。内存或算力紧张的任务可通过 `maxConcurrency`（`1..12`）限制并发数；评测脚本、基准数据等需防执行期篡改的路径可通过项目 `.omp/plugin-overrides.json` 或单次 `dag_run(immutablePaths: [...])` 设为冻结只读（调用期与校验前双闸门阻断）。

- **一次性外部操作与重试**

  > “查不到可以换个来源核实。登记只做一次，超时先查状态，别自动重发。”

  一条支路受阻时，其他独立支路可以继续。普通外部查询与脚本步骤（默认 `actionRetry="auto"`）可自由重试而不冻结。发送、扣款、登记等一次性不可逆操作应由总 Agent 单独安排为 `mode="action"` 并设置 `retryable: false`（或将 `actionRetry` 设为 `hold`）：此类一次性操作在回执缺失或调用报错时会暂停等待人工核实，已执行过外部调用后返修轮次自动锁定只读补证模式，绝不自动重放。

- **项目文档检查**

  > “帮我体检一下这个项目的文档和规范有没有漂移或堆积。” / “按我们刚聊的起草一份精简版 `docs/SPEC.md`。”

  本地体检会查找失效的相对链接、过长文档和重复技能。若已有 `SPEC.md` 或 `docs/SPEC.md`，主会话会收到路径提示。已触发的独立评审会被要求在影响用户目标或行为时读取相关内容。仅存在需求文件不会让每次任务都自动接受盲审。

  受保护范围包括 `AGENTS.md`、`CLAUDE.md`、`SPEC.md`、`docs/SPEC.md`、`docs/spec/**`、`.omp/agents/**`、`.omp/skills/**`、`.omp/flows/**`、`.omp/workflowz/**`（及 `.omp/workflows/**`）、`.omp/model-instructions/**`、`.omp/plugin-overrides.json`、指向这些文件的软链和项目另行指定的文件（全部禁直写且必审；其中 `.omp/plugin-overrides.json`、`.omp/model-instructions/**`、自定义 `requireApproval: true`、软链别名及未声明夹带的规范改动须预览并弹窗确认，`.omp/skills/**`、`.omp/agents/**`、`.omp/flows/**`、`.omp/workflowz/**` 及明确计划的 `AGENTS.md`/`CLAUDE.md`/`SPEC.md` 经盲审后自动写回并清晰披露规则变化）。

### 日常沟通 5 个顺手习惯（少返工、让各类模型都更稳）

不需要背提示词模板，对话里带出下面几句就够用（想走深度引导时也可显式调用内置技能）：

1. **把“愿望”说成可观察的完成标准 + 底线**：别只说“更可靠/优化下”，顺口补一句“怎么算做完 + 不能改坏什么”（例：“重试同一请求不能重复写库，原有接口签名不能变”）。
2. **陌生领域先让它帮你“点概念、照盲区”**：拿不准专业边界或有多个设计分歧时，直接说“这块我不太熟，先帮我理清概念、逐个拍板再定方案”，或显式调用 `/skill:sharpen` 走完整需求对齐工作坊再派工（查 Bug 时也建议先别急着抛个人猜想，让它先查事实防锚定）。
3. **长对话或大改动前让它先复述，切无关话题说一声“新任务”**：聊了很多轮后让它先复述“已确定事实 / 暂定假设 / 成功标准”（清晰小改不用）；同窗口切无关问题时明确说“新任务，先只读查一下”。
4. **激进探索一定成对锁死正确性底线**：想跳出旧框架时，说“先测瓶颈，看看有没有数量级简化或提速空间，底线是输出完全正确；达不到就说明卡点在哪”。
5. **盯紧“证据四问”与“人话进度卡”**：宣称“修好了 / 安全 / 快了 40%”时，要求交代验证深度与同条件基线（提问“改这里会不会搞炸别处 / 为什么当初这么写”会自动加载 `interrogate`，对比性能或算法指标会自动加载 `benchmark-check`，做界面或交互设计开发会自动加载 `product-ui-ux`）；切走回来随时说“用人话汇报下当前成果、取舍和待我拍板的事”。

---

## 3. 自定义专员（两层按需）

可以分别指定谁做、怎么做。例如“先在样片上标出疑似切点，遇到闪光再请专员复查。必须保留两帧短镜头，算法由你选”。也可以指定“用项目里的去闪光方法，后续怎么分工由你判断”。

1. **临时视角**。例如只在这一步请执行者审查 SQL 慢查询。总 Agent 可以直接写入步骤的 `instructions`，无需创建专员定义文件。任务状态可能在本地 `.omp-rails/` 保存步骤指令和用户原话，较长的原话会单独存为报告。
2. **长期专员**。使用 OMP 原生的 `.omp/agents/<name>.md`（项目级）或 `~/.omp/agent/agents/<name>.md`（用户级）。可信项目或用户全局均可配置 `reviewer.md` 定制独立评审。创建或修改项目专员（`.omp/agents/**`）禁止直写且强制经过隔离校验与独立盲审，通过后自动写回并在回复中说明变更；修改 `.omp/plugin-overrides.json` 或 `.omp/model-instructions/**` 则须先预览再经弹窗确认。
3. **复用已有方法**。在可信项目中，专员用 OMP 的 `skills` 限定可发现的技能，用 `autoloadSkills` 指定预载正文。总 Agent 也可以在自定义步骤中通过 `useSkills` 显式选用技能（含手动技能），通过 `requiredTools` 声明不可替代的工具。只给目标时，执行者可以自行查找合适的方法。
4. **分清中间要求和交付要求**。例如“编辑接手前要有草稿，交付时只保留正式稿和出处”。草稿检查放在起草步骤的 `handoff.verify`，需要人或模型判断的交接条件放在 `handoff.acceptance`。出处要一直保留，沿用写步骤的 `verify` 或整单验收。`template="investigate"` 在可隔离目录默认以 `mode="check"` 运行（可在隔离副本内跑本地只读探针/脚本并访问 `.gitignore` 数据，无法隔离时自动退化为纯静态 `read`）。上游仍有未核验缺口时，后续外部操作（`action`）会阻断，允许重试也不代表允许盲目外发。
5. **两层对称编排（外层 `Agent Flow` + Agent 层 `Workflowz`）与原生交接产物**。可信项目可在 `.omp/flows/<name>.md` 编写外层 `Agent Flow` 声明式流程（支持 `when` 条件边、`kind: "replan"` 与顶层 `grant` 权限上限，通过 `dag_run(flow="<name>")` 启动；支持 `replan: true` 在 `Rails Brain` 与主模型不同时先做动态探测拆解），在 `.omp/workflowz/*.{js,ts,py}`（向后兼容 `.omp/workflows/`）编写 `Agent` 层 `Workflowz` 脚本（在节点或 `.omp/agents/<name>.md` 的 `workflowz` 字段声明后通过 `eval` `%load` 复用，含在隔离副本内运行的只读分析专员），并按 `grant` 声明单调收敛的 5 维权限边界。任务活契约、长报告、客观工具回执（`.receipts.jsonl`）与视觉预览统一存放在 OMP 原生会话 `local://rails/<runId>/` 空间下，跨隔离工作区零拷贝共享，避免污染项目目录。新计划不会自动继承上一份任务的原话或授权。

每次尝试按当前专员定义与技能清单即时装配，结构化 `output` 交给 OMP 原生 `finalizeSubprocessOutput` 校验。正文可能保存在本地任务记录里，请勿放入密钥。

---

## 4. 极简设置与可选诊断命令

在 OMP 的 **`/settings → Plugins → omp-rails`** 设置 4 项全局意图偏好，在 OMP 原生 **`/model`** 选择器中按需为 **`Rails Brain`**（只读分析、独立盲审与升级返修）和 **`Rails Worker`**（文件修改、本地核验与外部操作）绑定模型（插件启动时自动注册这两个原生角色标签，未绑定则自动继承当前主会话活跃模型，无需手改配置；已有的旧版 `brainModel`/`workerModel` 覆盖仍自动向后兼容）。可信项目可以通过 `.omp/plugin-overrides.json` 的 `settings["omp-rails"]` 覆盖这些偏好，并声明 `fastVerifyCommands`、`docSyncRules`、`requireApproval` 与 `immutablePaths`（执行期冻结只读路径）。

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `mode` | `"rails"` | 3 项直白模式：`rails`（默认，兼容旧 `assist`：采用梳理后的 Rails 第一性主提示词消除与原生 OMP 冲突 + `scout` 侦察 + `dag_run` 隔离并行交付、独立盲审与受保护文件护栏，异常自动回退原生并记录 `~/.omp/rails-fallback.jsonl`）；`native_prompt`（100% 保留 OMP 原生系统提示词一字不改 + 启用 `dag_run` 隔离交付、盲审与受保护文件护栏）；`off`（完全关闭，纯原生 OMP）。（内部测试用 `strict_coordinator` 仍可通过项目配置启用。） |
| `rigor` | `"balanced"` | `fast`、`balanced`、`strict` 分别最多自动返修 1、2、3 轮。`balanced` 强制复核文件改写交付与一次性不可逆外部操作（无验收清单的普通只读查询/核验免审，显式要求复核或带验收清单仍审）。`strict` 强制逐步复核。受保护文件始终要审。 |
| `actionRetry` | `"auto"` | 外部步骤仅收到匹配的失败回执时允许重试。`hold` 遇错暂停。显式的步骤设置优先，修改偏好不会改变已创建的步骤。 |
| `parallelism` | `"auto"` | 并发资源池百分比：`auto`（自动按本机 CPU/内存与宿主上限算 `100%` 基线，或跟随实测推荐并按系统负载自适应滞回）、`25%`/`50%`/`75%`/`100%`（缩放外层重车道 `N` 并动态反比分配节点内层子代理配额 `M`；基线在主会话提示词与启动回执中稳定可见），或 `calibrate`（以 2k-token 负载测速本机隔离与当前模型并发拐点，弹出原生选择器推荐并回写校验）。 |

可选诊断命令（日常无需记忆）：
- **`Alt+A`**：OMP 原生 Agent Hub（查看每个后台子代理实时输出或单点中止）
- **`/dag`**：打印当前会话后台任务计划的只读进度摘要；支持 `/dag resume` 恢复暂停/失败任务，以及 `/dag calibrate` 测速并推荐并发百分比；若因退出或中断暂停，重新进入会话后按 **`F5`** 或在对话中说「继续」即可从保留现场无缝恢复（崩溃后以 `omp --restore` 重启会自动接续，不同 OMP 会话各自隔离状态）
- **`/audit`**：立即执行一次零费用项目知识库只读体检
- **OMP 宿主推荐配置**：设备迁移或首次搭配使用时，参见 [OMP 推荐配置](docs/omp-recommended-config.md)（含 `mnemopi` 多语言检索、`sharpshooter` 中文短指令阈值与异家族盲审角色分工建议）。
- **`/skill:sharpen`** / **`/skill:doc-sync`** / **`/skill:unslop`** / **`/skill:skill-distill`**：4 个手动维护技能（0 常驻上下文；分别用于动手前深度需求对齐、证据化文档同步与重复错转检查、文章去水润色、以及无损蒸馏 `~/.omp/agent/managed-skills/`）；另有 3 个自动按需技能（`interrogate` 只读影响面实证与历史考古、`benchmark-check` 指标 7 连拷问及隔离爬山纪律、`product-ui-ux` 跨端美学与 UX 设计翻译、单屏竞优与实染看图自检），自然对话即可命中。

---

## 5. 安全边界与不可信仓库说明

- **面向受信任项目设计**：`omp-rails` 用独立工作区（默认 `ovnfs` 写时复制 checkout，未装时 Git 仓回退外部私有 worktree 并轻量桥接 `.gitignore` 环境）防止模型误改主工作区，但它**不是操作系统级安全沙箱**。
- 通用命令权限与危险命令拦截统一交由 OMP 原生 `tools.approval`、`bash.patterns`、`bashInterceptor` 与 `toolInterceptor` 管控（参见 [OMP 推荐配置](docs/omp-recommended-config.md) 与 [OMP 宿主边界](docs/omp-host-contract.md)）；`omp-rails` 的 [policy.ts](src/core/policy.ts) 仅保留极窄的业务红线（受保护文件禁直写、活跃任务隔离与基线保护、后台步骤模式边界），定位为**业务防错护栏而非操作系统级安全沙箱**。
- **宿主信任**。插件按 OMP 返回的项目受信任状态决定是否加载项目规则。早期在 OMP `19.4.9` 和 `19.5.0` 的测试中，宿主报告了信任，未弹出项目确认。因此请先检查陌生仓库内的自动校验命令及项目专员。后台会话使用 `autoApprove: true`，文件写回确认不会阻止已发出的外部请求。
- **不可信仓库使用建议**：如果要在**来源不明的陌生仓库**里执行代码修改或自动化验证，请放入 **Docker / 容器 / 虚拟机** 等外部隔离环境，或通过 OMP 的 `tools.approval.*` 显式拒绝规则约束命令权限；若仅在宿主机上临时看陌生代码，建议只做只读问答或先将 `mode` 设为 `off`。

---

## 6. 开发与验证

源码开发需要 Bun 1.4.0 或以上、Git 和可执行的 `omp`。新检出先运行 `bun install --frozen-lockfile`。以下检查使用本地测试和模拟模型，不会验证真实云端模型的完成率。

```sh
bun run check          # typecheck + check:loc（3 层单向/零循环）+ check:quality + test/unit
bun pm pack --dry-run --ignore-scripts
bun run check:e2e      # 16 个本地 OMP RPC 场景，含重度 strict 逐步盲审、方法升级与复用、专员预载技能、并行提问与答复、本地 check 核验、自动保存、预览确认、撤回和洁净安装
```

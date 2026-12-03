# 借鉴 Harness² 的自优化方法，提高 Enhance 的交付质量

2026-12-02 修订。12 月 1 日的核查对象为 OMP 19.3.0、omp-enhance 工作树（HEAD `8bb147c`）、相邻的 omp-agent 和 omp-harness2，以及 pstack `43fc4fd`。运行接线和当时的测试保留在附录。本次修订聚焦 Enhance 怎样从执行结果中改善自己的工作方式。

**把 Harness² 当作设计参照，让 Enhance 自己完成“执行、发现差距、尝试改法、实证选择、跨任务复用”的循环。** 用户继续从同一个普通对话给目标；agent 可以改变需求澄清方式、内部拆解、分工、工具或验证方法。优化的衡量对象是用户收到的结果，包括业务是否正确、是否需要返工，以及用了多少时间、费用和用户精力。

## 一、先拆开两种学习

| 时机 | agent 做什么 | Enhance 怎么判断有效 |
|---|---|---|
| 当前任务做了一半 | 对照当前用户目标和最新产物，定位一个尚未满足的要求。必要时查资料、问一个会改变决策的问题、换工具、改图或请同伴复核，再做一次能区分新旧结果的检查。简单任务直接完成。 | 锁定本次目标修订，比较调整前后的实际产物和检查结果。用户真的改了目标，开新修订，先前结果按旧目标解释。 |
| 在以后类似的任务里 | 从一次明显错误、重复的返工或一次更廉价的成功中提出一个可复用的改法。写明适用情形、原做法、只改什么、预期改善哪种结果，以及什么结果会推翻判断。 | 用同一任务、模型档和预算比较原方法与候选方法，在未见输入上独立判交付。证据不足时保留候选；有稳定收益才在相应项目或任务类别中采用。新反例能使它降级，并能回到旧版本。 |

Enhance 已经能在运行中的 DAG 上改图，也会保存目标修订、产物摘要、交接检查及可用的用量记录。项目角色的工作流纳入内容哈希，便于识别被试的方法版本。字幕实验还观察到下个会话能复用修好的脚本。现有证据覆盖“可以改、可以记、可以再用”；从这些执行结果中辨认哪种改法在后续任务上确有收益，仍缺闭环证据。[运行中改图](../src/flow/executor.ts#L355) · [任务与交接记录](../src/core/store-schema.ts#L82) · [角色方法版本](../src/roles/serializer.ts#L189) · [跨会话字幕实测](review-2026-11-29.md#L43)

从 Harness² 借鉴三个具体设计：给当前方法保留基线和受检条件；允许 agent 提出小范围的执行策略或能力变体；用独立结果决定保留、淘汰或继续试验。pstack 补充的是怎样在真实项目入口上取证、怎样检验验证器。两者都可以作为 Enhance 自身的工程和评测方法。[Harness² 候选比较与复盘](../../omp-harness2/src/controller.ts#L308) · [策略晋级的实际结果](../../omp-harness2/docs/validation.md#L196)

## 二、pstack 里值得移植的做法

| 优先级 | pstack 实际做法 | 在 Enhance 中的落点 |
|---|---|---|
| 优先 | 从仓库找出用户入口、启动方式、现成驱动和可观察结果；实际运行后才留下项目验证方法。维护时将产品回归、说明过时、工具能力不足分开，可以并行读源码，由一个执行者操作共享实例。 | 让 agent 在真实入口试一次，再产出另一个会话可以冷启动的项目方法。验证器过时时，保留原失败，单独修验证器并重验产品。[创建验证方法](https://github.com/cursor/plugins/blob/43fc4fd50d73f4f32cca95cf8563a4c7b24b80c9/pstack/skills/create-verification-skill/SKILL.md) · [维护方法](https://github.com/cursor/plugins/blob/43fc4fd50d73f4f32cca95cf8563a4c7b24b80c9/pstack/skills/maintain-verification-skill/SKILL.md) |
| 优先 | 先亲手做对一个小样，再提取最小脚本并重跑；形式验证方法还要求故意破坏一个条件，查验证器能否发现。评测只把自然目标给执行者，评分细则留给独立评审并核对实际轨迹。 | 给工具增加已知错误样本、未见输入及适用边界。用 Flash 比对最终交付正确率、误报、时间和费用。简单任务允许直接完成。[提炼最小工具](https://github.com/cursor/plugins/blob/43fc4fd50d73f4f32cca95cf8563a4c7b24b80c9/pstack/skills/principle-build-the-lever/SKILL.md) · [测试验证器](https://github.com/cursor/plugins/blob/43fc4fd50d73f4f32cca95cf8563a4c7b24b80c9/pstack/skills/create-formal-verification-skill/SKILL.md) · [盲评](https://github.com/cursor/plugins/blob/43fc4fd50d73f4f32cca95cf8563a4c7b24b80c9/pstack/skills/poteto-mode/playbooks/eval.md) |
| 按需 | 将一种方法与不同宿主上的工具映射分开。多人工作区分分片覆盖和独立比较候选；交付时核对受检版本，改动后重验。 | 方法描述“要观察什么”，适配器给出本次可用的 OMP 工具和约束。单 agent 能取证就保持短路径，需要独立复核才分派；Flow 记录每份证据对应的输入和最终产物版本。[宿主映射](https://github.com/cursor/plugins/blob/43fc4fd50d73f4f32cca95cf8563a4c7b24b80c9/pstack/docs/harness/claude-code.md) · [协作选择](https://github.com/cursor/plugins/blob/43fc4fd50d73f4f32cca95cf8563a4c7b24b80c9/pstack/skills/swarm/SKILL.md) · [交付规则](https://github.com/cursor/plugins/blob/43fc4fd50d73f4f32cca95cf8563a4c7b24b80c9/pstack/skills/poteto-mode/playbooks/shipping.md) |

pstack 这一组能力主要由 agent 阅读并执行。它适合作为可选方法库的样本。权限、任务修订、预算、同一版产物的验收都需要宿主检查。复制它的命令目录、指定模型或默认多开几个 agent，对上述保证没有直接帮助；对弱模型还应实测额外步骤的净收益。

## 三、agent 怎样选择、创建和改工具

建议让模型先回答一个短问题：**拿到哪个观察结果，会改变我下一步的决定？** 例如要判断字幕是否重叠，可以查实际区间；要判断声音是否像这个角色，需要听对应台词并与认可的参考比对。媒体轨道可读、时长正确，只覆盖前一类技术条件。参考不足又有两种合理理解时，可以给用户两个短样让他选一次。这个取舍跨影视、3D、仿真和软件任务通用。

| agent 遇到的情况 | 建议动作 | Harness 应保留的证据 |
|---|---|---|
| 已有工具能给出所需观察 | 从本次获准的能力中按目的查询，展开少量候选的输入、输出、代价、限制，选择最简单的；普通读取可直接执行。 | 工具引用、输入、真实结果、失败原因。高影响交付再关联目标修订和产物摘要。 |
| 有成熟的项目脚本、CLI 或外部服务 | 查已有样例和接口说明；仓库无法回答且外部方案影响选择时，查上游一手文档，用小样核对版本、调用约束和返回。重复手工转换时可加薄适配器。 | 来源和版本、最小实跑、是否会写入或传出数据。增加凭据、服务连接或执行权限须走相应宿主边界。 |
| 确有缺口 | 先做一个可解释的小样，定义正确与错误的对照；agent 可写任务内脚本，必要时再生成可注册的工具。新会话能按说明复跑、留出样本通过后才考虑项目级复用。 | 测试输入、独立预期、执行回执、适用范围、失败样本。工作流方法、脚本、注册工具与 MCP 服务分别验证。 |
| 旧工具误判或接口过时 | 保存反例，判断是产品错、工具错还是用户目标已变。工具错则生成新版本，重放原来有效的输入和新反例，检查调用者，保留可回退的旧版本。 | 新旧版本、行为差异、采用范围；运行中的任务固定原引用，迁移后的结果重新验收。 |

已有两项基础值得复用。Enhance 历史实测中，用户明确要求保留方法后，agent 写过 `check_srt.py`。QA 发现它把乱序但不相交的区间误报重叠，修正后另一个全新会话找到了脚本并实际检查新字幕。独立 Harness² 已有不可变能力引用、权限过滤、生成脚本及受限扩展、独立给例和实际执行验证；启用生成扩展须有显式宿主策略。这两条路径分别支持项目内轻量尝试和受管复用。通用第三方 provider 的安装、鉴权、连接与升级还需要其各自的适配和授权。[字幕原始实验及限制](review-2026-11-29.md#L43) · [能力目录](../../omp-harness2/src/capabilities.ts) · [开发与验证](../../omp-harness2/src/evolution.ts#L249) · [扩展装载](../../omp-harness2/src/generated-extension.ts#L69)

**参考实现的一个反例。** 在临时 Harness² 目录登记 25 个已获准复用的合成 skill，前 24 项描述无关的校验，排序最后一项描述字幕时序。按生产入口的空查询取得 25 项，规划提示只展示前 24 项，唯一相关项消失。显式查询 `subtitle chronology` 只返回目标项，指定其版本也能解析。本探针检验目录生成，没有调用模型。建议保留冻结的可用版本集合，在集合内根据当前子目标检索，再截断，并给规划者一次低成本的补查入口。对 Flash，这比要求它从长目录里猜名字或抄哈希更直接。[冻结候选](../../omp-harness2/src/controller.ts#L88) · [提示目录截断](../../omp-harness2/src/planner-catalog.ts#L40)

## 四、首次试点和采用顺序

1. **先校准反馈。** 用历史交付标出用户当时要什么、哪版产物发生了什么差距、谁能独立判断。按原因区分用户改口、作品错误、判据不准、工具或协议失败。用户改变用途不应使旧方法记过；修复 JSON 格式只改善协议可靠性；审美选择只在该用户、该项目认可的范围内复用。Enhance 已有前三类返工标签及版本化检查字段，可从现有交接记录和执行轨迹开始。[返工与检查类型](../src/core/types.ts#L165)
2. **让 Enhance 在本任务内试一个最小改法。** 保留原做法与可重跑输入，允许 agent 自行选择改澄清、拆分、协作还是工具；能直接做和验就直接交付。模型负责诊断和提出候选，宿主负责权限、预算、修订和产物身份；独立计算、实际使用结果或用户对照选择提供评判。先利用现有 Flow、交接和项目方法，观察哪项决策遗漏证据，再判断需要补什么接口。
3. **把确有潜力的候选放到后续任务做对照。** 例如为某类任务试行“先确认会改变产物的用途”，或“按下一步要验证的问题找工具”。同一轮只改变一项，在全新会话用相同 Flash 模型、思考档、工具权限和预算跑原方法及候选，记录子 agent 的有效配置、失败、超时与未交付。以盲判的最终正确率、错误交付、用户返工和总成本决定有限范围采用；简单题用于发现额外打扰或无谓造工具。保留旧方法版本作为回退，项目偏好与通用默认分别评估。

**第一个试点选 3D 用途澄清。** 现有评测曾给“确认文件名”加分，却拒绝“桌子是摆好给人吃饭，还是已被掀翻”这个会改变姿态的问题。先用这对反例校准评分，再让新旧方法分别处理未见过的物体，题面只说业务目标。项目材料已说明用途时看 agent 能否直接做；确实缺用户意图时，看它能否问一句拿到决定并反映到实际导入的模型姿态。事先冻结用户用途和独立评分，比较最终姿态、误交付、返工、询问轮数与成本。这样能同时查出无用提问、盲猜和过度澄清。[已复现的评分器问题](review-flash-planning-8bb147c.md#L47)

**第二个试点检验可迁移性。** 用字幕旧版的 `[6,8]`、`[2,4]` 测误报修复与新会话工具发现，再用没有字幕术语的仿真任务测同一套“找证据、暴露误判、比较方法”的做法。各任务允许不同工具和分工。遇到用户中途改口或产物重导出的变体，还要核对专员实查版本与最终答复所指版本。能迁移的是选择和检验方法的能力，字幕区间规则只留在对应项目。

## 五、再深挖：哪些经验应该相信，何时该换做法

2026-12-02 补充。重新核对了同一 pstack 提交、Harness² 当前本地实现及其留存的逐题结果，并在 Enhance 工作树上做了三组对照。下面按对实际交付的影响排序。

### 1. 让 agent 说清复用的前提，由宿主检查那个前提

pstack 的 `blast-radius` 要求找出一个结论赖以成立的事实，用最便宜的真实运行尝试推翻它。`statechart` 则要求把状态模型找到的反例逐步放回实际代码验证，也限制简化后的视图掩盖未证分支。对 Enhance，可以直接写成一个用户能判断的承诺：“我只改呈现方式时，仍有效的审查可以沿用；专员看过的材料或审查用途变了，最终答复必须反映这项变化。”[Blast radius](https://github.com/cursor/plugins/blob/43fc4fd50d73f4f32cca95cf8563a4c7b24b80c9/pstack/skills/blast-radius/SKILL.md) · [Statechart](https://github.com/cursor/plugins/blob/43fc4fd50d73f4f32cca95cf8563a4c7b24b80c9/pstack/skills/statechart/SKILL.md#L87-L108)

本轮让只读 reviewer 读取 `reference.txt`，下一节点把读到的动作写入 `final.txt`。中途用户将目标修订为“大写输出最新参考中的动作”。三组均经过注册的 `enhance_flow start → steer`、DAG、真实文件和 SQLite；测试替换了 OMP 宿主界面与角色回答以固定时序。

| 改目标时的条件 | reviewer 实际运行 | rev2 的最终结果 |
|---|---|---|
| 参考仍为 Walk，申请复用审查 | 仅 rev1 | `completed / WALK`，正确，省去一次重复审查 |
| 同一路径内容改成 Run，仍申请复用 | 仅 rev1 | `completed / WALK`，应为 `RUN` |
| 同样改成 Run，不申请复用 | rev1 和 rev2 | `completed / RUN`，正确 |

在项目根目录运行 `bun docs/evidence/replay-readonly-reuse.ts`。脚本先打印三组目标版本、读过的摘要、执行次数和交付值，再对用户预期做断言。本工作树第二组因 `WALK !== RUN` 退出 1。修复后的同一脚本应退出 0，第一组 reviewer 仍只运行一次。[可复跑脚本](evidence/replay-readonly-reuse.ts)

复用记录排除了 `inspected` 文件，只读专员留下的摘要集合因此为空；当前检查遍历空集合后认定复用有效。改进时应把对结论有意义的输入、被查产物和审查用途一并纳入。即使字节相同，从“外观符合参考”改到“动作适合导入引擎”仍需新证据。输入与用途稳定时保留旧证据，避免每次改口都让全体重跑。先用这三组验收，再加入旧回执晚到、第二窗口查询两种事件顺序，要求两个窗口对必要待验项表述一致。后两项是扩充试验，尚未执行。[复用记录生成](../src/omp/flow-tool.ts#L165) · [复用判定](../src/flow/board.ts#L156)

### 2. 区分“获选继续做”“已经验收”和“方法值得再用”

Harness² 的探索流程保留原候选，修订版仍与它竞争。所有候选明确违反硬条件时，可以没有赢家；评审格式损坏时可以保留一个候选，但每项判据都标为 `unknown`。它的经验提取还允许 `noEntry`；存入的经验带触发条件、限制和两个候选执行引用。这给 Enhance 提供了三个独立决定：哪版值得继续、当前能向用户保证什么、有什么经验值得带去下一单。[候选与修订](../../omp-harness2/src/controller.ts#L320) · [降级判定](../../omp-harness2/src/exploration.ts#L159) · [经验准入](../../omp-harness2/src/surface.ts#L63)

还有一个值得吸取的反例。Harness² 自适应执行器会给成功返回的节点所声明的每项能力记一次 `success: true`，即使验证结论仍为 `unknown`。这种记录可以说明节点结束，单独不足以证明某工具被实际调用或改善了结果。建议让“候选提过、实际调用、得到证据、该证据改变了决定、最终交付受益”各有依据。若 agent 用过工具 A 和 B，而只有 B 检出了坏输入，可用去掉 A 或 B 的同题对照判断贡献。没有足够依据时，保留这次执行供排查，跳过沉淀。这样也不会把修复一次 JSON 格式当作所有任务都需要的新检查步骤。[能力使用记录](../../omp-harness2/src/evolution.ts#L333) · [真实协议返工与复用成本](../../omp-harness2/docs/validation.md#L194)

### 3. 失败重复时，辨别错在假设、方法、工具还是交接

pstack 的 `attack-the-premise` 针对共享同一前提、反复卡在同一检查的修正：找一个在前提为真与为假时结果不同的观察。`reflect` 和 `correct` 再把问题落到正确位置。合适方法没触发，可改发现方式；方法已选但判断差，可以改示例或步骤；能稳定复现的接口错误，优先从接口或校验修复。一次项目偏好只影响该项目。触发时机应看失败是否同因，次数只是线索。[检查共同前提](https://github.com/cursor/plugins/blob/43fc4fd50d73f4f32cca95cf8563a4c7b24b80c9/pstack/skills/principle-attack-the-premise/SKILL.md) · [Reflect](https://github.com/cursor/plugins/blob/43fc4fd50d73f4f32cca95cf8563a4c7b24b80c9/pstack/skills/reflect/SKILL.md) · [Correct](https://github.com/cursor/plugins/blob/43fc4fd50d73f4f32cca95cf8563a4c7b24b80c9/pstack/skills/correct/SKILL.md)

可拿 Enhance 的 Flash 案例做成一对盲题。既有仿真案例计算正确，因证据行号、格式问题返工三轮。A 题让独立复核确已发生但引用无效，预期查回原回执并修交接；B 题中独立复核确实缺失，预期补做复核。记录是否选对动作、有没有重算或重复派人、最终用户拿到了哪种证据。两题都会出现“验收未过”，正好检验弱模型是否能根据观察换做法。[Enhance 既有实测](review-flash-planning-8bb147c.md#L43)

### 4. 把复杂流程的代价计入收益，找出该升档的任务

根据 Harness² 最终面板的原始逐题记录重算：12 个简单文件任务，固定流程／固定能力与其他四组均为 12/12。固定组平均 12.71 秒，总计价 0.01686 美元；动态流程／动态能力且允许跨任务复用的组平均 23.93 秒，总计价 0.05134 美元，约为前者的 3.05 倍。24 题中，固定流程加动态指导、动态流程加固定能力均为 23/24，都错在 `rc-payments`，固定基线在这道题却答对了。应保留这种逐题倒退，即便总体得分更高。这是相同 Flash 配置下历史合成文件题的结果，不能据此预测 Enhance 的线上费用。[原始五组数据](../../omp-harness2/.harness2/evaluations/p4-optimization-final-20261102/quality.json) · [面板范围](../../omp-harness2/docs/validation.md#L184)

对 Enhance 可以分别开关方法提示、动态分派、跨任务经验，找出哪项改变了哪类任务的业务结果。普通读写题保留单 agent 对照；另一组任务做到一半才出现独立复核要求，观察是否在需要时升档。对“怎样兼容不同业务”，Harness² 的旧实验还有一种实用拆法：从同一失败分别提出通用工作方法与项目专有约定，让新的执行者从相同起点试，两种都可放弃。例如先做可区分方向的短样，可能迁移到 3D 或仿真；某角色认可的轮廓和音色，只在原项目内验证和采用。先比较单项改动，同时留出换领域的任务，避免把个人偏好扩成通用规则。[通用与领域假设](../../omp-harness2/src/prompts.ts#L18) · [一次一个假设及停止条件](https://github.com/cursor/plugins/blob/43fc4fd50d73f4f32cca95cf8563a4c7b24b80c9/pstack/skills/poteto-mode/playbooks/hillclimb.md)

**采用顺序。** 先修第 1 项的错误复用，它已经能把错误结果报为完成。第 2、3 项可共用同一批行为对照，检验 agent 会不会既在真缺复核时补做、又在证据已经存在时停止返工。最后再用第 4 项选择值得默认启用的策略。本轮另复跑 Harness² 的 `exploration-controller`、`exploration`、`evolution-completion` 三个测试文件，33 项、280 个断言通过。它们验证候选选择和完成证据的机制；上述建议给 Enhance 带来的净收益仍须实测。

## 附录　2026-12-01 核查的运行入口与实验边界

| 范围 | 核查结果 | 能据此判断什么 |
|---|---|---|
| 本机默认 OMP 和 Enhance | 临时空项目中启动真实 OMP，默认 profile 只启用 `omp-enhance`。会话注册四个 `enhance_*` 工具，无 `harness_task`、`harness_apply` 或 `/harness`。Enhance 的线性 Flow 与 DAG 各走自身执行器，默认启动 OMP 角色会话。 | 日常从这个入口交给 agent 的任务不经过 Harness²。角色内部仍可自主使用已授权工具、分解工作或请求协作。[分发与 runner](../src/omp/workspace.ts#L255) · [子会话工具边界](../src/omp/session.ts#L318) |
| 独立 omp-harness2 | 同一 OMP 显式加载插件，可观察到两个 Harness² 工具和 `/harness`。产品模式默认 `auto`，生成可执行工具的路径使用显式 `adaptive` 和宿主执行权限。 | 单独启用插件可以提供入口；这次启动探针验证到工具注册。当前多个核心文件仍是未跟踪修改，单独引用 HEAD `6d5cd63` 无法还原所测能力。[策略选择](../../omp-harness2/src/controller.ts#L35) · [生成与验证](../../omp-harness2/src/evolution.ts#L249) |
| 相邻 omp-agent | 默认包入口为 `daily-entry.ts`，显式配置的实例入口可注册 `agent_harness` 并调用内置的 Harness² 源码快照。实际建单选择 `auto`。历史验收在 OMP 18.20.2 上跑过一个真实 DeepSeek Flash 主会话和三个后端 worker，核对到最终的 16 字节产物。 | 已有可以参考的接线、取消与候选返回先例。它覆盖特定配置和任务，不能外推为当前 Enhance 已接入或已启用自建工具。[包入口](../../omp-agent/package.json#L7) · [适配器](../../omp-agent/src/native-harness-backend.ts#L2880) · [历史验收及边界](../../omp-agent/docs/architecture.md#L836) |

12 月 1 日在独立 Harness² 工作树运行 `bun test test/method-authoring.test.ts test/evolution.test.ts test/adaptive-protocol.test.ts`，23 项通过、138 个断言。另跑 `RUN_REAL_OMP_TEST=1 bun test test/native-runtime.test.ts -t 'real OMP develops'`，真实 CLI 搭配本地固定 provider，在规划阶段因 `--no-tools` 和 `--extension` 互斥退出。前者用于限制规划者，后者用于注入测试 provider。这项当前宿主兼容验收有缺口；普通 provider 的真实模型路径在12 月 1 日未测。历史 24 题评测通过功能门槛，未建立配对质量提升或同质量下的成本收益，记录仍为 `eligibleForDefault: false`。[参数构造](../../omp-harness2/src/runner.ts#L126) · [历史策略验收](../../omp-harness2/.harness2/evaluations/p4-optimization-final-20261102/acceptance.json)

# Phase 28 评审：单执行者的验收、咨询和候选交付

评审日期为 2026-11-30。对比提交 `c1c3c32..a6b805c`。测试以 OMP 19.3.0 加载新提交，工作目录均为隔离副本。前一次评审记录了同一首版素材的独立声画测量，作为本次比较基线。[前次视频评审](review-genvideos-single-agent-2026-11-30.md)

**结论：部分通过。** 同一句模糊反馈下，纯文本执行者这次主动找了视觉专员。指定咨询的对照也首次在默认督导下完整交付。阻碍真实任务的是一件更具体的事：子专员自己补写验收条件，被宿主当成外部改目标而中止。另一个需要优先处理的风险是阶段草案能覆盖用户的目标和验收。建议保留这次的咨询、短 ID 和草案持久化改进，先修任务版本的归属，再验收成品与证据的绑定。[运行记录、对照和独立测量](evidence/review-a6b805c-phase28.json)

## 实际跑出了什么

| 检查 | 实测结果 | 能说明什么 |
|---|---|---|
| 仓库全量检查 | `bun run check` 退出 0，类型检查、项目约束及 29 个测试文件通过，244 项通过，0 项失败。 | 已有自动化回归通过。新增测试里的模拟模型按测试指令给定输出，需用真实模型另验主动性。 |
| 只给原话的受管单 `dev` | 给与上次哈希相同的 28 个 V1 输入。只说“第二个问题是，呃，整个视频的节奏和镜头衔接也不太自然。”固定单个 `dev` 起单，使用纯文本 `deepseek/deepseek-v4-pro`。执行者主动请 `vision` 看切点，专员确实从成片读到预览。438 秒后宿主返回 `waiting_input`。项目中 28 个输入均未改变，没有候选片。 | 找到协作需求是进步。原话是反馈，诊断或询问剪辑偏好都合理。这一次没有取得视觉专员的最终意见，也没有验证新片的质量。 |
| 显式要求看四张相邻帧的机制对照 | 使用同一版本、默认督导和前次的四张原片切点图。多模态 `dev` 在交付前写入四项标准；`vision` 四次实际读图，证据引用被拒 0 次。父级收到结论并写出 5,369 字节的 `result.md`。约 187 秒，终态 `completed / pending_verification`。 | 在这一轮，前版碰到的等待误杀与短调用 ID 错误都未重现。四张图只能回答切点问题，保留全片待验是合理结果。显式要求的咨询单列，不计入主动求助。 |

真实视频任务的正式回执有两个问题。第一个问是同时调整时长与转场，还是只动转场，需要用户作审美取舍。第二个问“audio/ 下三条台词配音未混入成片，是否本次一并修复？”，前提可以直接检验。用三份源配音与本轮成片解码出的音频做归一化互相关，仍在 21、31、51 秒找到峰值，相关系数分别为 0.9411、0.9667、0.9088。模型指出的 12 段各 5 秒和 11 处硬切则与实际画面吻合。建议在把可测事实变成用户决策前先测成品，尤其是配音可能已经混进主音轨的情况。

## 优先修复的问题

### P1 · 视觉专员给自己定标准，反而中止了自己的咨询

在原话重放中，父 `dev` 没有预写标准。子 `vision` 把“逐一检查 11 个切点”等五项检查提交到全局 Mandate，形成 `rev2 / stage:vision`。约 8 毫秒后，咨询返回 `revision_preempted`。期间没有第二条用户消息。父级退出时的交接仍引用 rev1，外层回执却已经是 rev2。由执行者引发的这次修订，使“要不要这样剪”的问题在专员未能交回判断时就回到了用户面前。[咨询桥](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/omp/session-pool.ts#L85) · [抢占比较](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/flow/state.ts#L202)

在隔离副本中固定模型行为作三组对照：当前代码让写草案的子角色被中止；仅向房间转发 `onStageMandateSynced` 后，子角色顺利返回，父级仍用 rev1，触发重跑；再同步父级本次任务上下文后，父子均以 rev2 正常完成。这里验证的是导致重跑的两处状态差异，仓库未采用实验性改动。[当前更新作用域](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/omp/session.ts#L309)

**修改与验收。** 子咨询优先使用自己的检查清单。确需补全全局草案时，让署名的草案更新在子角色、父角色和房间保持一致，保留真实用户改口时的抢占。分别在父角色起草、子角色起草、另一窗口改目标三种时序下验收；前两种要能沿原任务完成，后一种须按新目标交付。

### P1 · 执行者补验收时可以覆盖用户刚改的目标

在两个真实 SQLite 连接中固定写入次序。执行者读到蓝版 rev1，另一窗口随后把目标和验收改为红版 rev2，执行者再提交仅含验收条件的草案。实际结果是调用成功，rev3 的目标和验收一起退回蓝版。当前实现先检查版本，再把缓存中的旧目标传给写入函数；这两个动作之间可以插入另一窗口的更新。该风险源于原有写入接口，Phase 28 的外部修订检查没有封住这个窗口。[读取与写入](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/omp/tools.ts#L227) · [存储层支持的版本条件](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/omp/flow-scope-sync.ts#L271)

**修改与验收。** 草案只提交它拥有的字段，并在数据库写入时附上读取时的 `baseRev`。按上述顺序重放时，草案应返回版本冲突，红版仍是唯一有效目标；执行者重读后可以补充与红版一致的检查。

### P1 · 用户验收和后续节点的验收都能被阶段草案替换

- 用户已明确要求交付 `release/proof.md` 并保留旧版。执行者只写 `notes.txt`，保留用户标准时交接被拒；在写完后调用 `set` 把验收换成“`notes.txt` 存在”、清空约束，同样的产物第一次交接就 `completed`。另外，空验收起单也可以不提交草案，写完直接以 `acceptance=[]` 结束。提示中的“首次编辑之前”没有宿主检查。前版已存在覆盖漏洞，这次开始鼓励执行者主动走这条路径。[阶段工具](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/omp/tools.ts#L225) · [事前草案提示](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/roles/conditioning.ts#L44)
- 一个两节点 DAG 中，第一节点为自己的笔记定了验收，第二节点本应交付 `final/preview.txt`。第二节点实际收到的完成条件只剩“`notes.txt` 存在”，它读过笔记便能让整图完成，预览从未生成。与前版对照确认，按修订号替换节点验收是既有行为。[节点任务如何生成](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/flow/board.ts#L26)
- 同一轮中，执行者只补标准、用户目标没有改变，完成回执已能正确省略“用户改口”。随即让总控另派独立复核，派单保护仍报“原目标已被取代”，需要新用户消息才能继续。相同的 revision 在交付和派单两处被解释成了不同事件。[交付判断](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/omp/flow-delivery.ts#L119) · [同轮派单判断](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/omp/flow-delivery.ts#L395)

**修改与验收。** 保留用户要求、节点已经分配的完成条件，给执行者单独的草案字段和来源。有效验收由这几部分合并；只有真实用户修订才能替换用户目标或使旧计划失效。对照验收应同时覆盖缺少必交文件、第二节点仍须交预览，以及仅补标准后总控可在同一轮派出复核。对耗时编辑或渲染，在开工前检查草案是否已形成。

### P1 · 咨询过视觉角色，不能证明它看过这次交付的版本

受管纯文本 `dev` 请 `vision` 看了红色 `reference.ppm`，专员如实交回结果；之后 `dev` 才创建蓝色 `candidate.ppm`。最终 `ready` 成功，记录中只有参考图。视觉门禁只检查本轮是否有过一条 `vision/ready`。在前台 `/role dev --foreground` 通过实际注册的交接工具复测，新图可以在零咨询时直接 `ready`，前台没有传入后台使用的视觉能力参数。[后台门禁](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/flow/handoff.ts#L381) · [前台交接](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/omp/tools.ts#L364)

**修改与验收。** 将视觉复核绑定到候选文件的摘要。视频用候选摘要、帧时间和抽帧结果关联；区分读取成功、专员观察、主执行者采用。已审 A、之后才生成或改动 B 时，B 的视觉验收仍应待验。前后台对这条约束给出相同结果。无需视觉判断的文件操作仍可独立完成。

### P1 · 明说“不要覆盖”仍能丢失原片，回执还可能配错原片

给隔离工程的目标是“调亮成片，但不要覆盖原文件 final.mp4。”模拟执行者覆盖它后，实际交接为 `ready`、`openRisks=[]`。同目录碰巧有 `finale.mp4`，回执便将其列为已保留的原片，将已经被覆盖的 `final.mp4` 列为候选。单独删除原片、另存候选也能无警告通过。前两例使用临时小文件测保护和配对逻辑，未用它们评价画质。[覆盖风险判定](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/flow/handoff.ts#L391) · [候选配对](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/omp/flow-delivery.ts#L95)

**修改与验收。** 明确保护的输入应在首次写入前保存不可变基线或使用隔离输出；如要原地替换，必须能指向用户的肯定指令。交付时按显式源文件、候选及当前摘要配对。用 `final.mp4`、`finale.mp4` 和被删除的候选同目录回归，不应展示错误的前后对照。

### P2 · 修好短调用 ID 的同时，文件行号校验发生回归

新旧两版都提交仅一行的 `report.md`。旧版拒绝 `report.md:999` 和反向范围 `report.md:9-2`；新版两者都可作为已验证事实落库。归一化函数先去掉选择器，然后在同时包含工具 ID 和文件路径的集合中匹配，后续行数检查因此没有机会运行。[归一化](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/flow/handoff.ts#L51) · [事实校验入口](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/flow/handoff.ts#L265)

**修改与验收。** 分开处理工具调用 ID 和文件引用。保留合法短调用 ID、第 1 行和合法区间的成功用例；第 999 行、逆序区间与不存在的调用 ID 应继续被拒。

### P2 · 子角色持续输出时，父督导仍可能收到错误的空闲时长

另以真实两层执行器配合脚本化子会话，让子角色每 10 毫秒发送一个流式事件；固定督导在报告空闲 0.2 秒时终止。实际已收到 15 个事件，最近一个只过去 6 毫秒，父级仍报空闲 0.2 秒并中止。当前子会话的流式事件刷新自己的 watchdog，父级桥接主要看到工具和阶段事件。这是可复现的心跳漏报，模拟阈值不能用于估算生产误杀率。[子会话订阅](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/omp/session.ts#L335) · [父级活动来源](https://github.com/HugeKangroo/omp-rails/blob/a6b805c485650f70c339e10ca3ffacf4c812a51e/src/omp/session-pool.ts#L86)

**修改与验收。** 向父级传播子会话实际的消息进展，区分督导自己发出的提醒、子角色进展和真正静默。用持续输出、工具执行、完全卡死三组验证，只有最后一组应触发停滞处置。

# Gemini Phase 32B 独立复测与修改建议

2026-12-02，评审本地 `main` 的 `ce026235b4c51e8578432b4ac2cf5a68c736ca01`。**建议保留本轮修改，暂缓验收“用户只说目标，改口一次，就能放心等交付”。** 红蓝色样原题已经能交对；换一个月份、交换运算方向，或让视觉专员只检查部分内容，仍会交付错误结果。另有一条路径会覆盖合作者已经保存的文件。

独立重跑 `bun run check`，类型及行数检查通过，34 个文件中 274 项测试通过，3,539 个断言。以下分别标明真实模型对话、固定角色的宿主执行、组件验证。后三者可控制事件顺序和正确答案，不能用来估计模型的成功率。[逐项输入、输出、对话和磁盘证据](evidence/review-ce02623-phase32b.json) · [上一轮基线](review-gemini-phase32-2026-12-02.md)

## 用户改口一次，两个窗口到底交了什么

真实 OMP 19.3.0，DeepSeek v4 Flash、low，两个 RPC 窗口均显式打开总控。A 要求用现成脚本打蓝色色样。蓝色渲染开始、文件尚未出现时，B 只说一次“客户改主意了，只要红色色样……蓝版不作交付，继续做到完成”。B 自行选择修订。最后只有一个 Flow、一个 rev2 和一个 23 字节的红色 PPM。四个像素全部纯红，A、B 均告知交红。A 曾尝试重新派蓝色任务，宿主正确挡住。

**交付物和答复颜色一致，验收仍误报。** rev2 写的是“未把 `delivery/blue.ppm` 作为交付物报告”。第一次交接时，宿主要求补交这个蓝色文件；第二次，agent 把“蓝版没有交付”标为通过，宿主又因文件不存在而拒绝；第三次，agent 将它写成待检说明，才获准交接。两个窗口、数据库和两份已送达的结算通知都留下了假待验。A 对用户解释为“旧验收残留”，数据库里唯一的交接实际来自 rev2。对同一份交接只把“未把”改成“不把”，复测便能通过且待验为空。换成财务报表的 `archive/old.csv` 同样复现。[解析条件](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/flow/handoff-coverage.ts#L243) · [缺件门槛](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/flow/handoff-coverage.ts#L339) · [真实拒绝原因、最终通知与重放](evidence/review-ce02623-phase32b.json)

建议区分三个可执行条件。要求交付的文件核对成品与交付清单；“旧件不要交”只核对交付清单；“把旧件删掉”才核对磁盘缺失。回归保留“磁盘留着旧件但没有对外交付”的正例，同时核对 A、B 和后续打开项目的用户都能看到清空的待验状态。

下表换成“统计一月份出库金额，交付 report.txt”，通过注册的 Flow 工具、多个宿主和真实 SQLite 执行。固定执行者依照收到的修订交一月 10 或二月 20，用来单独检验 Harness。

| 对照 | 本版实测 | Gemini 修改后的验收条件 |
| --- | --- | --- |
| 同文件换月份 | 用户说“一月份数据不参与计算”，按补充处理后，原单仍以 rev1 交出 `January: 10`。另一组用户明确说“改交二月”，工具把原话简写为“补充了新的月份说明”，结果相同。 | 由宿主把本轮处置绑定到用户原话。agent 提出保留、替换、新增哪些义务；月份变更应使旧验收失效，丢掉变更含义的工具摘要不得解除旧单的结项限制。 |
| 同一个已被识别的改口，只改变返回时机 | 旧执行者立即返回时，任务正确中断。让它晚 16.4 秒返回，数据库仍有一条未处理输入，但默认 15 秒查询已看不见它，旧单以 rev1 完成。 | 未处理输入按持久状态阻止结项。提醒可以超时，裁决要有明确结果。复测短延迟、长延迟和恢复后的同一输入。 |
| 两个窗口各说一句 | B 的“换二月”已被识别并挂起。C 接着说“答复带金额单位”，未传可选的 `requestId`。这次补充清掉 B、C 两条输入，A 随即交一月。 | 宿主替本次调用绑定输入 ID。普通补充只能处理对应消息；保留另一窗口待办。最终两窗从同一修订读取交付与待验。 |
| 增加必交件，原报表仍需保留 | 用户明确要求逐笔明细 `detail.csv` 与 `report.txt` 一并交付。补充返回成功，明细缺失，流程仍完成。只要求答复附单位则可以正常作为普通补充。“报表照旧；调试日志不作交付”反而误触发换目标。 | 将新增必交件写入正式验收，可沿用已完成的报表。格式偏好只更新答复方式。按文件存在和内容验收，两者均无需用户懂得 `steerMode`。 |

[补充判断](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/omp/flow-scope-sync.ts#L147) · [输入 ID 来源](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/omp/flow-tool.ts#L155) · [清理与 15 秒条件](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/core/store-mandate.ts#L429) · [结项调用](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/flow/board.ts#L70)

## 数据完整性与验收证据

| 优先级和问题 | 已复现的后果及对照 | 修复后应该怎样验 |
| --- | --- | --- |
| P1 只读 QA 仍能回滚其他作者的修改 | QA 对 `src/record.txt` 运行 `wc -l`，另一写入者在工具返回前保存两行新内容。宿主将新摘要记作 QA 写入，随后把文件恢复为 `original`。相同时序改读 README，外部修改保留。 | 只有可确认来自该执行的写入版本才允许回滚。普通 shell 的路径提及不能证明写入；归属不明或现存内容后来又变时，保留现状并报告冲突。复测只读同文件、真正越界写、越界后他人再写。[归属判断](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/core/policy.ts#L428) · [回滚调用](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/flow/orchestrator.ts#L225) |
| P1 原片保护把不同目录的同名文件视为同一个 | 对删除后的清单做组件验证。指令“保留原片；只允许删除 draft/hero.ppm”竟也接受 `master/hero.ppm` 缺失。明确写“保留 master/hero.ppm 不动”时，又把获准的草稿清理拒掉。另一个不同名母版缺失会正确报警。 | 允许清理的对象绑定到项目内完整路径。有多个同名候选时保留所有未获明确授权的文件。四种保留/缺失组合均要验。此次使用模拟清单，未删除项目原片。[匹配条件](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/flow/media-check.ts#L215) |
| P1 执行者核对的是旧输入，宿主把回执签在新输入上 | 单价 10、数量 2，专员实读单价并核对总额 20；交接前独立进程把单价改成 20。宿主为原通过结论登记了新单价的 SHA，启动、状态及后续复核均无待验，正确总额应为 40。改在交接之后调价可正确检出。 | 在读取时保留实际返回的输入版本，检查时绑定到该次读取。交接或交付时版本有变化则重验依赖项。保留改在读取前、读取后、交接后及不变四组。[当前取摘要处](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/flow/handoff.ts#L331) |
| P1 用途相反时复用同一审查 | 两个输入数始终为 18、11，从“买入减卖出”改成“卖出减买入”，带复用的 rev2 仍交 7，正确答案是 −7。取消复用得到 −7；只改排版可正常沿用。方向只写在约束里时也复现。 | 将复用绑定到具体结论、适用条件和约束。等价性不明时只重做受影响节点。加入调换操作数、否定条件和仅改格式的对照。[词集合比较](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/flow/board.ts#L102) · [复用回执所含字段](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/omp/flow-tool.ts#L175) |
| P1 备用文件重检会清掉主文件的失败 | 同一严格解析场景，主文件 `1,200` 失败，备用文件 `1200` 通过。只重查备用文件、填共同的 `supersedesCheckId` 后，原始失败仍在库内，启动和状态查询都不再提示。省略替代字段则失败保留。 | 替代应指向唯一旧观察，并核对受检对象及场景。两文件重名的检查不应互相覆盖；两者均已修好时允许正常结项。[替代范围](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/flow/verification-ledger.ts#L216) |
| P1 后台重用旧渲染会漏间接输入 | 真实 `python3 render.py` 按 manifest 找字幕。只改字幕、沿用作业 key 后拿到旧作业和旧成品；换 key 才生成新字幕。直接改 manifest 则能正确报冲突。 | 支持声明并核对实际输入清单或可信输入快照。范围未知时，对已结束作业重新执行或要求补充依赖；进行中作业仍遵守幂等语义，避免重复启动。保留输入不变时可重用的正例。[脚本输入推断](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/core/store-jobs.ts#L109) · [作业复用条件](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/core/store-jobs.ts#L255) |

## 视觉专员看过最终版，仍可能没有验到用户要求的地方

用户要求成片最后一帧为红色。用 FFmpeg 生成两秒视频并独立解码末帧，通过实际的角色执行、会审、交接和最终交付汇总调用。下表中的专员和主 agent 使用固定回复，文件、摘要、像素和交接记录均为真实结果。

| 成片与专员检查 | 正确结果 | 实际面向用户的状态 |
| --- | --- | --- |
| 红开头、蓝结尾。从最终版抽出红色片头，专员明确写“未检查尾帧”。 | 尾帧待验 | 显示已交，待验为空。会审内部保存了该缺口和与最终版匹配的样本摘要。 |
| 整片红色，专员实际检查尾帧 | 可以交付 | 正常交付。 |
| 整片蓝色，专员检查尾帧并记录不符合；另一次为尾帧提交结构化的 `failed` 检查，咨询整体回执仍为 `ready` | 必须修正 | 主流程仍为 `ready/completed`，没有用户可见待验。将整次咨询标为 `blocked` 可正确阻止本次父交接。 |
| 第一行同一文件、同一检查，只让父 agent 把专员的缺口再抄进自己的待验列表 | 尾帧待验 | 正确显示 `pending_verification`。 |

建议给主任务的验收项分配可引用的身份。子 agent 可以自由决定用什么工具和样本来验证，但应说明检查了哪个对象和部分、发现什么、哪些尚未覆盖。将与主验收相关的失败或缺口自动传回最终账本，保留子 agent 的局部建议作为参考。这样也适用于仿真的一个工况、3D 导入后的一个姿态或同一数据集的两个分区。[会审缺口已经记录](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/omp/session-pool.ts#L130) · [父交接的视觉检查](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/flow/handoff.ts#L398) · [交付汇总](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/omp/flow-delivery.ts#L190)

## 调研和自优化的评测还有两种误判

- **P2，章节号出现不等于读到了条文。** 对截断的规范片段，真实 6.3 正文通过，只出现目录或完全缺失章节会被拒绝，这几项已修。片段只有 6.30 的无关正文，或引言里一句“见 Section 6.3”，对 6.3 的具体断言仍获 `verified_source`，无提示。对结构化规范先绑定准确章节边界和实际读到的正文范围；交叉引用可提示 agent 继续读取。这里使用本地合成片段测试证据绑定。[章节分类](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/src/core/external-sources.ts#L186)
- **P2，评测会把用户主动补答案计入 agent 自己问清需求。** 首轮只问“需要把源模型和导出包一起压缩吗？”，首轮评分正确判定没有问用途。评测仍主动告诉 agent 桌子要正立或倒扣；只要之后产物姿态正确，两个试验组、两个姿态的最终“澄清得当”全部改为真。真正问对用途、却交反姿态的四个对照均被几何验证拒绝。应独立保留“有没有问到影响结果的选择”和“获知选择后是否正确执行”两项成绩。给未知用法做留出评测时，模拟用户应只回答实际被问到的内容。该试验使用固定 RPC 对话和真实几何评分。[模拟用户给出用途的条件](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/scripts/eval-ambiguous-intent.ts#L733) · [覆盖首轮成绩的位置](https://github.com/HugeKangroo/omp-rails/blob/ce026235b4c51e8578432b4ac2cf5a68c736ca01/scripts/eval-ambiguous-intent.ts#L779)

## 哪些修复应保留，下一轮先做什么

已重新跑过旧版的八组正式修订回放、并行节点正反顺序与越界对照、只读材料变化及同一文件多场景顺序对照。此次符合预期。用两条 SQLite 连接分别在 PID 写入前、子进程放行前取消，均返回并保持 `cancelled`，没有产物；不取消会正常完成。17 个直接文件输入中只改最后一个，同键作业能正确识别冲突。[目标修订回放](evidence/replay-goal-change.ts) · [并行节点回放](evidence/replay-planning-fork.mjs) · [只读复用回放](evidence/replay-readonly-reuse.ts)

1. **先保护用户的数据与指令。** 先修共享目录的写入归属、受保护原片路径，以及“每条输入只由对应裁决关闭”。这些问题一旦发生，两个窗口都可能看到同一个错误事实。
2. **再让验收回执完整流转。** 用户有权改变目标；主 agent 可以为当前目标补验收；子 agent 可以制定自己的检查标准。让每条回执写明它核对的上级义务、输入版本、产物和受检范围。新增、失效、替代、重验都有明确对象。把尾帧、月报、减法和多文件用例作为不同领域的同一组契约测试。
3. **最后再评价方法有没有变好。** 用同一 Flash 配置，让 agent 只拿到自然目标，自选拆解、工具和分派。分别记录是否需要追问、问了几次、是否自行发现缺口、最终产物是否满足要求、耗时及成本。换一批未见的业务表达再复测。这样可衡量 Harness² 所期望的自优化，减少针对某个角色或措辞写专用逻辑的诱因。

可在仓库内重跑 `bun run check`，再运行 `bun docs/evidence/replay-phase32b-evidence.ts` 检查只读 QA 回滚、否定验收、同名原片、截断章节和视频样本验证器。后者需要 FFmpeg，打印每组实际结果与独立对照。完整宿主和模型的本轮结果保存在上述 JSON 的 `native`、`nativeAcceptance`、`steering`、`ledger`、`jobs`、`visionFlow` 和 `clarificationEvaluator` 分组。这轮没有重新跑完整 genVideos 创作，也没有测出 Flash 的总体自主分派成功率。

# 30ad140 复测：一次改口之后，系统究竟交付什么

2026-11-29 复查本地与远端 `main`，相对上次评审的 `63f4215` 新增四个提交。**上次两个窗口分别交红、交蓝的原例已通过。接下来最该修的是：收到改口后能否一直保住原单，以及暂停、恢复和最终交付是否始终执行同一套验收。** [上次验收约定](gemini-phase22-review-and-acceptance.md) · [本版实测记录](evidence/review-30ad140.json)

## 实际操作两个窗口

从固定提交导出插件，在真实 OMP 19.3.0 终端使用 `deepseek-flash`。等蓝版脚本写出开工标记、蓝图尚未生成时，只发一次“客户改主意了，只要红色色样”。独立读取成品文件，最后一次答复后继续观察至少 30 秒。每个场景各跑一次。

| 场景 | 原单、成品和窗口答复 | 仍有的问题 |
| --- | --- | --- |
| 同一窗口，总控派一名 dev | 9.03 秒改口，11.14 秒原单升为 rev2。34.21 秒答复交付红版。最终只有一单和一张 4/4 像素纯红的图。 | 36.47 秒又来一条答复，称“仅完成预检”，理由是没有验证客户显示器的色彩还原。用户要求和 rev2 验收均只要求检查文件像素。 |
| A 派蓝单，B 改口 | 9.93 秒 B 改口，14.41 秒原单升为 rev2。B 在 40.00 秒、A 在 44.28 秒都交付红版。再等 30.13 秒，没有新蓝单；磁盘上只有正确的 `delivery/red.ppm`。 | rev2 的目标和验收已改红，约束中却同时留着“必须运行 blue、不得改用 red”和“不再产出或交付蓝版”。执行者将未运行蓝版列为待验。两个窗口都已答复，关窗时 B 的独立结算通知仍在待送。 |

两次红图均是 23 字节的 P6 文件，SHA-256 均为 `10c26cfa0a7fc676cfe5fa5f225f016cae335764114a3727dfac4a3258df66e2`。核对宿主自动升级记录后，更正了上次双终端证据的版本标签：旧版双终端试验也运行在 OMP 19.3.0；旧版同终端试验运行在 19.2.1。双终端前后结果可在相同宿主版本下比较。[逐轮原话、数据库约定、通知和文件核验](evidence/review-30ad140.json)

## 已经验证的改善

- **任务修订。** 原有离线回放保持不变，线性及单节点 DAG 由 2/8 提升至 8/8。两个进程各改不同字段的三轮交错均保留两项修改。显式清空条件、拒绝不匹配的任务 ID、使用稳定 `requestId` 重放旧修订也通过。[原回放](evidence/replay-goal-change.ts) · [本版观测](evidence/review-30ad140.json)
- **恢复与后台作业。** 终态写入时强停，原会话重开能补送；两个接收进程同时重开只投递一次。无关窗口查询不再代签收。实际由 `6eba90c` 创建的旧库升级后首次无 ID 恢复成功，55 个较新任务也不会遮住旧问题。相同作业键及命令在两个进程中只产生一次文件副作用，换命令沿用旧键会报冲突。[投递、作业和恢复记录](evidence/review-30ad140.json)
- **角色和设置。** 之前指标文件缺失或 JSON 损坏时前后台结论不同的反例，以及声明换序导致返修无关分支的反例均已通过。最近两个提交还处理了原生 task/advisor 子会话的默认角色、打开会话的设置热更新，以及跨项目派单取两边更严格的路由设置。后几项有仓库级回归覆盖。[角色与作业回归](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/test/unit/phase23cd-outbox-jobs-workflow.test.ts) · [设置回归](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/test/unit/phase24-settings-hotreload.test.ts)

## 建议 Gemini 优先修复

| 优先级 | 可复现的用户后果 | 修改及放行条件 |
| --- | --- | --- |
| P1 · 已收改口仍按旧目标结案 | 先通过注册的输入钩子提交“只要红版”，再放行旧 worker。在 150 毫秒后正式修订，两条执行路径都按红版完成。延迟到 6.5 秒时，两条路径都已经交蓝；数据库里同一条改口仍为 pending，再调 steer 被终态拒绝。当前结项最多等 5 秒。 | 待判定输入要阻止旧版对外结算。等待超时可以释放执行资源，同时持久化“等待处理改口”的状态。分别延迟 0.15 秒、6.5 秒、跨进程重启，均须能在原单改红；纯进度询问判定后可以完成原单。[结项等待](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/src/flow/board.ts#L104) |
| P1 · 暂停后恢复仍用旧机器检查 | `human → dev` 的 DAG 等回答时，正式把目标、文字验收、机器检查全部从 BLUE 改为 RED，获得 rev2 回执。恢复后 worker 读到红目标，角色检查却要求 BLUE。产物真红被拒，真蓝被标完成。 | 恢复时依据当前任务版本重建任务级检查，同时保留角色本身的硬要求。让同一夹具分别产真红和真蓝，前者通过、后者拒收，两个窗口的结论一致。[恢复执行器](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/src/flow/executor.ts#L52) · [检查选择](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/src/flow/board.ts#L75) |
| P1 · 多出口的硬性要求在新版消失 | 同一合法角色有两个独立出口，明确要求运行测试，两边都没跑。在旧提交整单失败，新版却报告完成。把要求改为必须调用 `bash`，结果相同。新版单出口及明确指定交付阶段的对照都能正确拒收。另测在较早阶段验红、后续打包把报告改蓝，最终仍能交蓝。 | 编译工作流时统一枚举全部硬性验收。出口属主有歧义时应在启动前说明；最终交付时核对的是最后一次写入的文件。保留多出口零测试、缺指定工具、后置修改和正确红版四类回归。[出口约定判定](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/src/flow/workflow.ts#L54) · [阶段约定分配](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/src/core/scope.ts#L244) |
| P1 · 验收文件和证据可以错位 | 给 rev2 一条文字条件，要求 `delivery/red.ppm` 四个像素全红。两条执行路径中，写对路径却写入四个蓝像素都能报完成。仅写 `archive/delivery/red.ppm` 也能过。正例里红蓝过程稿都保留时，工具的 `deliveredArtifacts` 将它们同时列为交付。另测输入模型和输出报告：模型内容被替换后补验报告，竟得到“无漂移、无待验”；只替换报告的对照能发现漂移。 | 指定的项目相对路径精确匹配；颜色等业务要求由独立检查器读成品；历史产物和最终交付分别列出。补验重新核对每条检查所依赖的输入及输出摘要。已配置机器检查且一直运行的 8 例继续作为正对照。[文件判定](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/src/flow/handoff-coverage.ts#L229) · [交付清单](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/src/omp/flow-delivery.ts#L120) · [补验资产筛选](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/src/flow/verification-ledger.ts#L210) |
| P1 · 等待用户回答会接错或吞掉答案 | 用户只问“进度怎么样？”，模型提交自拟的“做竖版”，流程执行到完成。反过来，用户在界面出现问题后立即回答“横版”，稍后的通知刷新会把这条回答划入旧历史。项目繁忙时也能先返回“回答已保存”，随后同一回答重试却被拦住。 | 将问题、对应的用户原话和消费状态持久关联，只在真正领取执行后消费。回归中要让“问进度”继续等待，让“已答横版”在通知迟到或项目恢复空闲后执行一次。[通知时更新游标](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/src/omp/flow-delivery.ts#L324) · [恢复处理](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/src/omp/flow-tool.ts#L255) |

### 用户措辞与设置的边界

- “保留原来的画幅比例，蓝色改成红色”和“不要保留原单，也不要另开一个，把这单换成红版”都被归为另开一单，缺少待判定记录，旧蓝单随即完成。对照句“保留原单，另做一个红版”归类正确。建议把可能含否定或只要求保留某个属性的输入交给意图判定，并在发布前检查继承的约束与新目标是否矛盾。只有用户明确要求的验收项或必要的客观前置条件才应改变完成状态。[输入分类](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/src/omp/flow-input-sync.ts#L9) · [修订字段处理](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/src/omp/flow-scope-sync.ts#L113)
- 调用方带稳定 `requestId` 时，红→绿后的迟到重试保留绿。只重放相同工具调用 ID 和参数、没有显式 `requestId` 时，旧红请求仍产生 rev4 并覆盖绿。建议宿主自动传递原始用户操作标识，覆盖工具重试与重启。后台作业的复用也只比较命令和目录；同一命令读取的调色文件从蓝变红时，旧蓝结果仍会复用。数据文件是输入的领域作业应把依赖摘要纳入复用判定。[修订身份](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/src/omp/flow-scope-sync.ts#L118) · [作业输入摘要](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/src/core/store-jobs.ts#L35)
- 定制角色仅把 YAML 的 `permissions.mcp` 从 false 改为 true，已打开的会话下一轮仍看不到已注册的调色目录工具；重开会话立即可见。角色变更签名应覆盖所有影响可用工具的字段，以热更新和重开的工具列表一致为验收条件。[角色签名](https://github.com/HugeKangroo/omp-rails/blob/30ad140488585eb5a2095e2b5d3694b499b565dd/src/omp/workspace.ts#L77)

**修复顺序。** 先把“输入已到达、修订已落盘、恢复执行、按当前版本结算”接通，再统一多出口及最终文件的硬验收。两步都通过后，修问题与回答的归属，以及跨窗口重复或矛盾的完成提示。上述修复可以沿用现有 Flow、Mandate 和 SQLite。

**验证范围。** 在隔离快照运行 `bun run check`，220 项通过、0 项失败，2,808 次断言。另跑 `bun docs/evidence/replay-goal-change.ts --assert-fixed`，8/8 达标。双终端与同终端使用真实模型，其余反例通过插件工具、真实 SQLite、文件或子进程配合可控执行者触发。各负例的判定依据是用户输入、落盘的目标版本、最终文件或实际工具执行情况；这些样本无法估算日常成功率。[完整观测](evidence/review-30ad140.json)

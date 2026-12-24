# omp-rails v2 开发与验证

先读[项目规范](../AGENTS.md)。[使用说明](../README.md)面向使用者，[运行架构](architecture.md)说明调度、隔离、复核和交付，[知识与执行治理](knowledge-and-execution-governance.md)说明项目规则与宿主能力的边界。本页只说明如何复现和验证改动。

## 1. 在源码检出中运行

准备 Bun 1.4.0 或以上、Git、`sh`、`tar` 和 OMP 19.4.9 或以上。新检出先安装开发依赖。若可执行文件名不是 `omp`，可通过环境变量 `OMP_COMMAND` 向 RPC 脚本指定路径。

```sh
bun install --frozen-lockfile
bun run check
bun pm pack --dry-run --ignore-scripts
bun run check:e2e
```

| 检查 | 核对内容 | 证据边界 |
| --- | --- | --- |
| `bun run check` | 按 [package.json](../package.json) 顺序执行类型检查、[分层与依赖检查](../scripts/check-loc.ts)、[质量检查](../scripts/check-quality.ts)和 [test/unit](../test/unit) | 静态扫描不能覆盖动态拼接的加载路径。测试中既有模拟事件，也有真实 Git、文件系统和子进程操作。 |
| `bun pm pack --dry-run --ignore-scripts` | 比对包清单与 `package.json` 的 `files`。只随包分发 README、AGENTS、架构和治理四份说明，以及源码、内置技能和包元数据。 | 仓库有文件不代表安装包里也有。从随包文档链接其他材料时，检查解包后能否访问。 |
| `bun run check:e2e` | [发布脚本](../scripts/verify-release-gate.ts) 在临时项目中启动真实 OMP RPC，使用本地模拟模型覆盖 16 个场景。含专员预载技能、并行提问、单项恢复、工作区隔离、审批、撤回、恢复、洁净安装、执行前钩子回滚与本地 `check` 核验，以及严格总控加严格审核的重度组合。运行前先由 `check:omp` 核对宿主接口、工具分类与基础提示词漂移。 | 不调用云端模型。成功只说明这些宿主路径能按给定输入工作，无法据此判断模型理解需求、识别一次性操作或独立评审的准确率。 |

第 5 场确认线性任务把问题和选项一起交给主会话，并核对用户实际看见的提问。第 8 场覆盖严格模式切换会话后恢复原生工具，以及关闭和重新开启插件。

第 12 场使用[本地合成帧](../scripts/cut-marker-fixture.ts)做切镜标记。主会话先读取样片信息，一条独立分析支路故意延迟。核对关键问题先出现、进度查询未代答、普通问题合并、旧答复和重复答复被拦截。逐次比对流式文字、最终消息和下一轮历史，检查工具调用、独立读取复核、实际落盘、切点跳转和修订。另跑只回答单位的变体，等主会话结束再让后台唤醒，尝试用“只在本机处理”回答文件名。要求答复被拦、文件名仍待确认、实现未启动，同一批次只提醒一次。

[镜头边界检测综述](https://www.mdpi.com/1099-4300/20/4/214)指出光照突变可能造成误切。样例要求忽略短暂闪光，同时保留第 5、8 帧两个切点。用本地脚本模拟页面控件，不上传影片，也不依赖外网。此例只检验工作流和指定样片，无法推断真实影片上的检测准确率。

第 13 场开启真实 OMP 技能发现。临时项目的切镜专员从预载正文读取阈值，实际读取样片后给出切点。复核者独立读样片并对照标注。执行者缺少正文时不能靠重试获得阈值。手动技能不应自动出现，复核者不应收到作者的预载正文。

临时方法案例见 [字幕检查](../test/unit/handoff-checks.test.ts)。本地回调扮演作者，首次将相邻字幕误判为重叠。真实脚本应在反例上失败，返修后才可交接，换一组时间戳再验证。候选只交付结果，不保留检查脚本。

第 14 场用两个 OMP 进程处理先后两批任务日志。第一批按目录发现并读取方法，验证同一任务先失败后恢复、重复报错两种情况。更新失败标记后，第二批通过 `useSkills` 选用新版，检查新结果和独立复核。模型选择由本地回调控制，未衡量云端模型自主挑选方法的准确率。

[分工和方法的组合测试](../test/unit/method-autonomy.test.ts)复用同一批样片并加入两帧短镜头，比较预排与追加、指定与自选两种算法。另用真实校验命令复算基线。将校验放在产生证据的步骤，让调参只依赖这一步，格式调研可并行。缺少记录、样片或参数不符、命令失败时，调参均不得启动。此处只证明校验时的输入匹配。数据在验证后仍可能变化时，实际调参脚本应读取同一份快照或在使用前重核。

要单独查看第 12 场预期交付的页面，可在仓库根目录执行以下命令，然后用浏览器打开打印的路径。该命令只生成并检查样例，完整的主会话交互仍由 `check:e2e` 验证。

```sh
outdir=$(mktemp -d)
bun -e 'import { clips, localViewer, checkViewer } from "./scripts/cut-marker-fixture.ts";
const dir = process.argv[1];
await Bun.write(dir + "/cuts.html", localViewer(clips[1]));
await Bun.write(dir + "/verify.mjs", checkViewer);' "$outdir"
(cd "$outdir" && bun verify.mjs)
printf '%s\n' "$outdir/cuts.html"
```

## 2. 从用户结果选择回归

先固定原始要求、触发顺序、预期结果和实际结果。复现失败后，在负责该判断的模块修正，并保留相邻的成功对照。可先运行针对性测试，再按项目规范完成全量检查。

| 修改范围 | 优先运行 | 观察结果 |
| --- | --- | --- |
| 原话交接 | [task-brief](../test/unit/task-brief.test.ts) | 省略 `briefTurns` 时需求与澄清同时进入执行和评审。显式选择排除无关前文。非法选择不消费输入。 |
| 专员、方法与工具 | [adopted-method](../test/unit/adopted-method.test.ts)、[method-context](../test/unit/method-context.test.ts)、[method-autonomy](../test/unit/method-autonomy.test.ts) | 先对照五种模板的执行与复核材料，再比较固定和自主选择。提问期间升级方法，换实例后应沿用原版，新任务可选新版。撤权、取消和缺少必需工具时检查模型实际启动次数。 |
| 分步验收与依据变化 | [handoff-checks](../test/unit/handoff-checks.test.ts)、[step-evidence](../test/unit/step-evidence.test.ts) | 草稿缺失时禁止交接，成品无需保留草稿。预算恢复时对照只加额和同时修改参数。接手者和评审能看到原话修订、已读来源变化及校验摘录。 |
| 预算与交付 | [sealed-review-resume](../test/unit/sealed-review-resume.test.ts)、[scheduler-settlement](../test/unit/scheduler-settlement.test.ts) | 对照连续、加额、冷启动及旧档，核对原样返修、改索引未补件、真实补件、部分完成、旧档缺证和实际调用次数。 |
| 分支与外部操作 | [superseded-action](../test/unit/superseded-action.test.ts) | 缺失或错配回执、超时和部分成功不会随备选分支胜出而消失。依赖动作和自动写回受阻，独立动作继续。冷启动后核实原操作，只恢复受其阻塞的合法下游。 |
| 重试和恢复 | [evidence-recovery](../test/unit/evidence-recovery.test.ts)、[decision-outcome](../test/unit/decision-outcome.test.ts) | 记录工具调用次数、成功和失败回执、评审收到的原始目标与重启后的权限。补证不能抹掉失败，一次性提交遇错只调用一次。 |
| 授权和自动写回 | [host-delivery-policy](../test/unit/host-delivery-policy.test.ts)、[apply-governance](../test/unit/apply-governance.test.ts)、[apply-session](../test/unit/apply-session.test.ts) | 比较合格普通文件、显式先看、受保护路径、无 UI 和会话变化。核对主目录文件，不只看状态字段。 |
| 工作区与撤回 | [runner-ovnfs-and-isolation](../test/unit/runner-ovnfs-and-isolation.test.ts)、[backup-delivery](../test/unit/backup-delivery.test.ts)、[concurrent-apply](../test/unit/concurrent-apply.test.ts) | 分别核对 Git 与非 Git 路径的基线、备份、写后指纹，以及写回前或撤回前发生编辑时原件是否保留。 |
| 调度和成品复验 | [conflict-recovery](../test/unit/conflict-recovery.test.ts)、[preview-verify-baseline](../test/unit/preview-verify-baseline.test.ts)、[delivery-review-regressions](../test/unit/delivery-review-regressions.test.ts) | 合并后对最终候选重新检查整单要求。发生冲突时，保留原任务目标，验证受阻后继能继续完成。 |

验证 MCP 传递时，可在临时项目启动两个不同名的本地服务，各提供同名的只读工具。确认主会话可见两项，专员通过 `mcp` 只选择其中一项。在 `action` 步骤中将这项工具列入 `requiredTools`，分别检查直接展示和经 Bash 暴露的命令。要求专员能实际调用指定服务并得到可辨认的结果，另一项不出现在可用工具中。仅检查顶层工具名会漏掉可用命令。

例如只验证交接和重试可运行以下命令。

```sh
bun test test/unit/task-brief.test.ts test/unit/evidence-recovery.test.ts test/unit/decision-outcome.test.ts
```

## 3. 核对项目规则

可信项目可在 `.omp/plugin-overrides.json` 的 `settings["omp-rails"]` 下声明规则。下面是一个独立示例，假设项目需要保证使用说明存在，并对发布说明的修改要求确认。该文件受保护，修改前按[项目规范](../AGENTS.md)预览并取得同意。

```json
{
  "settings": {
    "omp-rails": {
      "actionRetry": "hold",
      "fastVerifyCommands": [
        { "id": "readme", "when": ["src/**"], "command": "test -s README.md" }
      ],
      "docSyncRules": [
        { "when": ["src/**"], "docs": ["docs/release.md"], "requireApproval": true }
      ]
    }
  }
}
```

- 修改 `src/` 时，[校验器](../src/runner/fast-verify.ts)检查 `README.md` 是否非空。命令退出码不能证明文档内容正确。
- 只改源码而未同步 `docs/release.md` 时，[治理检查](../src/core/doc-governance.ts)提示检查发布说明。单独修改发布说明也需要审批。该规则不会把整个 `src/` 设为受保护目录。
- 新增外部操作默认遇错暂停。模板和自定义步骤的参数位置见[运行架构](architecture.md)。`retryable: false` 限制调度器重试，业务系统仍需自行提供幂等或状态查询。

## 4. 交付和历史资料

说明运行过的命令、宿主版本、结果、失败和未测平台。只有在获得相应预算与授权后，才使用真实供应商测量任务完成率、返工次数和费用。提交前检查暂存区和未跟踪文件，保留现场与历史证据。

旧版 YAML 角色、SQLite 流程和跨窗口交接属于 Git 标签 `archive/v1-form-b`。可用 `git show archive/v1-form-b:docs/development.md` 查阅旧开发指南。当前命令以 [package.json](../package.json) 为准。

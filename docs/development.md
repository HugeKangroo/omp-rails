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
| `bun run check:e2e` | [发布脚本](../scripts/verify-release-gate.ts) 在临时项目中启动真实 OMP RPC，使用本地模拟模型覆盖 11 个场景。含工作区隔离、审批、撤回、恢复和洁净安装。 | 不调用云端模型。成功只说明这些宿主路径能按给定输入工作，无法据此判断模型理解需求、识别一次性操作或独立评审的准确率。 |

## 2. 从用户结果选择回归

先固定原始要求、触发顺序、预期结果和实际结果。复现失败后，在负责该判断的模块修正，并保留相邻的成功对照。可先运行针对性测试，再按项目规范完成全量检查。

| 修改范围 | 优先运行 | 观察结果 |
| --- | --- | --- |
| 原话交接 | [task-brief](../test/unit/task-brief.test.ts) | 省略 `briefTurns` 时需求与澄清同时进入执行和评审。显式选择排除无关前文。非法选择不消费输入。 |
| 重试和恢复 | [evidence-recovery](../test/unit/evidence-recovery.test.ts)、[decision-outcome](../test/unit/decision-outcome.test.ts) | 记录工具调用次数、成功和失败回执、评审收到的原始目标与重启后的权限。补证不能抹掉失败，一次性提交遇错只调用一次。 |
| 授权和自动写回 | [host-delivery-policy](../test/unit/host-delivery-policy.test.ts)、[apply-governance](../test/unit/apply-governance.test.ts)、[apply-session](../test/unit/apply-session.test.ts) | 比较合格普通文件、显式先看、受保护路径、无 UI 和会话变化。核对主目录文件，不只看状态字段。 |
| 工作区与撤回 | [runner-native-cow](../test/unit/runner-native-cow.test.ts)、[backup-delivery](../test/unit/backup-delivery.test.ts)、[concurrent-apply](../test/unit/concurrent-apply.test.ts) | 分别核对 Git 与非 Git 路径的基线、备份、写后指纹，以及写回前或撤回前发生编辑时原件是否保留。 |
| 调度和成品复验 | [conflict-recovery](../test/unit/conflict-recovery.test.ts)、[preview-verify-baseline](../test/unit/preview-verify-baseline.test.ts)、[delivery-review-regressions](../test/unit/delivery-review-regressions.test.ts) | 合并后对最终候选重新检查整单要求。发生冲突时，保留原任务目标，验证受阻后继能继续完成。 |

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

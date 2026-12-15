# v1 归档 · 交接协议与 YAML 角色编写指南

> **历史指南，仅适用于 v1。** v2 使用 OMP 原生 `.omp/agents/*.md` 和步骤 `instructions`，不再加载这里的 YAML 角色或交接协议。请查阅[当前使用说明](../README.md)、[步骤与回执](architecture.md)和[项目规则示例](development.md)。下文源码链接固定在 `archive/v1-form-b`。

本页供角色作者和维护交接协议的开发者使用。角色定义工作立场、允许的能力和准出条件。项目约定放在目标项目的 `AGENTS.md` 或 Skills。运行时职责和降级路径见[架构说明](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/docs/architecture.md)。

下文区分期望规则与当前实现的限制。排查具体任务时，同时核对生效角色、目标修订、实际工具事件、交接记录和最终文件。

---

## 1. 纯 YAML 角色规范 (`RoleSpec`)

每个角色对应一个 YAML 文件。[解析器](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/roles/serializer.ts)使用 Bun YAML，拒绝未知字段。文件名去掉扩展名后必须与 `id` 完全一致，包括大小写。同目录同名时优先读取 `.yaml`，通过角色编辑器保存时会清理旧 `.yml`。

### 1.1 常用字段

以下示例演示如何约束 QA 专员，内置版本见 [qa.yaml](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/roles/packs/software/qa.yaml)。

```yaml
# 必填。1 至 64 个字符，以英文字母或数字开头，其余还可用连字符和下划线。
id: qa

# 可选。省略 name 时使用 id。
name: 独立测试与证伪工程师
description: 基于原始需求独立构造正常、边界与异常测试，证伪上游实现
tier: worker

# model 支持 OMP 模型别名、provider/model-id 或 inherit。
# thinking 可选 inherit、off、minimal、low、medium、high、xhigh、max、auto。
model: "@slow"
thinking: high

# internal 默认为 false。内部角色从用户角色选择器隐藏。
internal: false

# stance 和 method 必填。method 至少包含一项非空步骤。
stance: |2
  独立核对原始需求。用真实测试和最小反例检查上游结论。
method:
  - 对照原始 Mandate 独立列出正常、边界与异常测试点
  - 编写或补充测试代码并真实执行，获取退出码与输出证据
  - 发现缺陷时附最小复现命令并提交 rejected。满足准出条件后提交 ready。

# 可选。省略时仍受宿主、信任状态和阶段策略限制。
permissions:
  tools: [read, grep, glob, find, lsp, edit, write, apply_patch, bash, task, wait]
  # 相对路径 glob 支持花括号。writable 为空数组表示只读。
  writable: ["test/**", "tests/**", "**/*.test.*", "**/*.spec.*"]
  protected: ["src/**"]
  dispatch: false

# 普通交接声明 ready 时，按角色配置检查所需工具、产物和执行回执。
# needs_input 或 blocked 可以在材料未齐时提交，仍需遵守权限边界。
exit:
  # 默认 false。启用后要求有效工具执行证据。
  require_tool_evidence: true
  required_tools: ["bash"]
  # 要求可识别的测试或检查命令完成且退出码为 0。仅启动后台作业不够。
  require_test_execution: true
  required_artifacts: []
  require_algo_deliverables: false
  # criteria 给角色逐条核对。需要程序验证的条件应另配对应字段。
  criteria:
    - 核心验收条件均有本轮真实测试运行记录支撑
    - 受保护目录 src/** 未发生任何字节变动
```

普通角色优先用显式指定的模型。省略或选择 `inherit` 时还会查看 `tier` 对应的 `brainModel` 或 `workerModel`。推理档位优先取显式值，其次为模型角色配置中的后缀，最后沿用当前会话。督导有独立配置。见[设置解析](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/settings.ts)。

按需使用的其他字段见 [RoleSpec](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/types.ts) 和 [工作流 YAML 解析](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/roles/workflow-yaml.ts)。

- `pack` 用于角色分组，`tier` 可取 `brain` 或 `worker`，`independent_verification` 标记独立验证角色。模型档位和角色分组本身不授予写权限。
- `permissions` 还可配置 `capabilities`、`deny_tools` 和 `mcp`。实际可用工具由宿主和[权限策略](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/policy.ts)共同决定。内置 `coordinator` 启用 `dispatch`，负责派单和管理任务，禁止直接写文件、执行 Shell、提交阶段交接或启动长作业。
- `exit.require_command_verification` 用于命令验证。`required_checks`、`expected_coverage` 和 `evidence_contracts` 可细化检查项与证据要求。`require_algo_deliverables` 对应[算法交付规范](algo-workflow-and-report.md)。`workflow` 描述角色的工作流。

**权限边界。** 对可识别路径的编辑工具，插件会在执行前检查写入范围。开放 Shell 后还要结合实际隔离级别、观察到的调用和阶段前后快照判断。快照有遗漏路径和无法发现中途修改后还原的限制。若要求命令执行期间源码始终只读，应先确认有效的隔离或只读挂载。

### 1.2 自定义文档专员示例

需要独立立场、模型偏好或权限边界时再增加角色。普通阶段允许 OMP 从实际执行目录加载项目上下文，督导关闭上下文文件继承。跨目录、worktree 或特殊启动参数下，先核对专员收到的规范版本。见[会话继承策略](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/omp/agent-inheritance.ts)。

```yaml
id: docs-writer
description: 只读源码核实契约，仅允许修改 README.md 和 docs 目录的文档专员
stance: |2
  文档中的每个配置项、命令与参数必须与真实源码逐一核对，绝不凭印象编造未实现特性。
method:
  - 使用只读工具核对目标源码中的真实接口、默认值与错误提示
  - 在 docs/** 与 README.md 范围内完成精确更新
  - 调用 enhance_handoff 提交变更产物与核实依据
permissions:
  tools: [read, grep, glob, find, ls, lsp, edit, write, apply_patch]
  writable: ["README.md", "docs/**"]
  protected: ["src/**", "test/**"]
exit:
  require_tool_evidence: true
  required_artifacts: ["README.md"]
```

### 1.3 发现顺序、角色包与目标信任

[加载器](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/roles/loader.ts)按内置、全局、受信任项目的顺序加载。同一 ID 以后加载的有效定义为准。每层先读目录根部，再读其 `packs/<包名>/` 子目录。内置文件错误或开启严格模式时可能中止加载，其他单文件错误通常进入诊断。

| 来源 | 默认位置 | 说明 |
| --- | --- | --- |
| 内置 | [roles](https://github.com/HugeKangroo/omp-rails/tree/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/roles) | 总控 `coordinator`、通用专员 `planner`、`worker`、`reviewer`、`verifier`、`vision`，以及隐藏的 `supervisor` |
| 全局 | `~/.omp/enhance/roles/` | `/role create` 默认保存到全局目录。环境变量可覆盖路径，存在对应 profile 目录时也可按 profile 隔离 |
| 项目 | `<目标工作区>/.omp/roles/` | 用 `/role create <id> --project <描述>` 创建。加载取决于目标项目的信任判定 |

[内置角色包](https://github.com/HugeKangroo/omp-rails/tree/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/roles/packs)提供 `software` 的 `dev`、`qa`，`ml-algo` 的 `algo`，以及 `optimizer` 的同名专员。发现一个角色和把它放进默认候选池是两步，后者受 `enabledPacks` 控制。默认 `defaultRole=off`，可用 `/coord` 启用总控。排查时查看 `/coord status` 和 `/role list`。

[信任判定](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/omp/trust.ts)针对每个目标目录独立执行，决定是否加载项目级角色和插件覆盖。当前顺序如下。

1. 显式拒绝优先，其次为显式信任。用 `/coord trust <目录>` 或 `/coord untrust <目录>` 设置，默认记入 `~/.omp/enhance/trusted-projects.json`。
2. 无显式记录时，发起目录使用宿主提供的信任函数。没有该函数时，当前实现默认信任发起目录。
3. 外部目标可由接受路径参数的宿主函数单独授信。只有无参函数或缺少目标判定时，默认跳过外部项目的角色与设置覆盖，可由用户显式授信。发起目录的信任不会自动传给外部目标。

项目配置授信、工具写权限和用户对某次任务变更的批准分别判定。

### 1.4 督导、原生审核与交付盲评

[supervisor](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/roles/supervisor.yaml) 是内部无工具巡检角色，默认配置引用 `@advisor`。它根据 `SupervisorPulse` 中的进度、活跃工具、异步任务、历史决定和不可信日志片段输出 `continue`、`steer` 或 `abort`。[巡检逻辑](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/jobs/supervisor.ts)再判断是否执行。诊断中止时核对错误时间和正在运行的工具。

OMP 原生 Advisor 的会话意见、上述巡检决定、[独立盲评](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/flow/blind-critique.ts)分别记录和解释。模型别名相同不代表权限相同。盲评可能委托下游独立验收，`auto` 在部分缺少评审能力或评审异常的场景允许降级。报告应标明实际是否完成审核及未核验范围。

---

## 2. 标准交接包 (`HandoffEnvelope`)

专员通过 `enhance_handoff` 汇报，宿主结合工具观察、工作区和目标修订生成交接记录。以下是常用字段。完整定义见[共享类型](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/types.ts)，具体校验见[交接实现](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/flow/handoff.ts)。

| 字段 | 含义与核对方法 |
| --- | --- |
| `id`、`createdAt`、`nodeId` | 交接标识、时间和可选节点标识。图内也可能有程序生成的门禁交接 |
| `mandateId`、`mandateRev`、`parentHandoffId` | 绑定目标、版本与可选上游交接。多分支依赖还需查看图和节点记录 |
| `fromRole`、`toTarget`、`summary` | 来源、接收目标和阶段结论 |
| `verdict` | `ready` 表示本阶段按配置提交就绪，`needs_input` 请求答复，`rejected` 报告不满足要求，`blocked` 表示前置条件受阻 |
| `questionsForUser`、`escalationTarget` | 请示原文及首选接收方，默认 `user`。缺问题时以摘要兜底。`escalationTarget` 用于路由，代答须另行核验 |
| `feedbackForUpstream`、`reworkCategory` | 拒绝时必须给出具体复现或偏差信息。可另标记目标修订、产物修复或验收标准调整 |
| `artifacts`、`deletedFiles` | 路径、指纹、大小和用途，以及相对基线的删除记录。仅查阅的产物可标为 `inspected` |
| `verifiedFacts`、`externalSources` | 每项事实带 `claim`、`evidenceRef`。可标明观察依据或执行者推断。引用需符合可用工具回执、文件、咨询或来源规则。引用文件行号时，应满足 `1 <= start <= end <= 实际总行数`。引用存在仍需判断内容是否支持结论 |
| `verificationEvidence` | 测试或命令核验记录含 `command`、`exitCode`、`outputSnippet`、`toolCallId` 和 `testedTreeFingerprint` 等。需比对受测版本与交付版本 |
| `verificationScope`、`consultations`、`openRisks` | 核验范围、待验项、环境缺口、咨询依据与剩余风险。保留未验证事项直至有证据关闭 |
| `observedUsage`、`transcriptPath` | 可用时记录输入与输出 token、估算费用和轨迹路径。缺失用量不能按零花费解释 |

**答复与恢复。** 交互派工和恢复默认回到主会话，显式 `wait: true` 时仍可插话。对 `waiting_input` 的回复须调用 `enhance_flow_control(action="resume", message=...)`，有多个不同问题时指定 `nodeId`。真人在主会话回复即可。专员和审计记录使用该轮真人原文，即使工具转述省略了日期、单位或限定条件。工作区繁忙时，回复连同待答节点和本次提问一起保存。重试只取该问题的原文，开头的 `@名字` 也按正文保留。

普通专员询问已有事实时，总控可随回复提交 `proxyBasis` 和 `evidenceRef`。用 `user_mandate` 引用目标、约束、验收或真人消息中的实质原文，用 `workspace_file` 引用目标工作区内实际存在的文件或目录，用 `prior_handoff` 引用本任务的交接 ID、阶段 ID 或已记录的产物路径。有调度权限的总控须携带本次通知的 `questionKey` 代答。引用已被替换的要求、或旧通知缺少问题键时，在主会话询问真人。真人回复可在关闭角色后继续使用。跨窗或在同一会话切换分支后，先核对当前分支上真人回复与提问的时间。通知晚到仍保留提问后的有效回复；时间无法区分时，以本题在当前分支的回执游标确认先后。
代答受理前与恢复派发前均复核上游工作区。在可变工作区中按各路径最后一次成功交接的摘要或删除记录核对实物，漂移时显示需重跑的节点。专员收到注明来源的答复，受理记录保留发起代答的主会话。进程退出后，该会话重开可补收依据回执。用户要求引文记录核验时的 Mandate 修订与命中字段。

同一节点代答后再次提问，或问题涉及预算、显式人工审批、待裁定的合并冲突时，须在主会话询问真人。Advisor、`btw` 和来源未知的回合均无代答权限。引用缺失、无法核验或需要新的业务取舍时，保留待答状态。

**按需回查阶段轨迹。** L1 交接包保留结论和证据引用。需要核对上游细节时，前台调用 `enhance_flow_status(flowId=…, transcriptStageId="list")`，从清单选取 `stageId`。把该 ID 传给 `transcriptStageId`，可用 `transcriptQuery`、`transcriptOffset`、`transcriptLimit` 筛选和翻页。专员调用 `enhance_mandate(action="read_transcript")` 列出本 Flow 的阶段，指定 `stageId`、`query`、`offset`、`limit` 读取片段。worktree 阶段使用 Flow 所属主项目的登记记录。独立盲审阶段及其派生专员关闭此归档入口，以保持独立评估。两种入口均返回 `transcript`。[归档查询](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/transcript-query.ts)

清单列出阶段、角色、节点、结论和记录数。查询先对每条 JSONL 记录脱敏，再做大小写不敏感匹配。`entryIndex` 是从 0 起的归档条目序号，`offset` 是匹配结果中的偏移。每页默认 30 条、最多 80 条，面向模型的紧凑 JSON 默认限 8,000 个 UTF-16 代码单元，含元数据、引号和转义，查询器硬上限为 16,000。单条正文过长时，关键词查询优先返回命中处的片段。`hasMore` 表示仍有匹配条目，`truncated` 表示字符预算限制了本页内容。查询只接受登记的阶段标识，文件身份不符时拒绝读取。[登记与读取校验](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/transcript-storage.ts)

**工具结果的完整性。** 专员工具报告输出截断、明确的后续页或过短的外部页面时，宿主保留原始输出，并为下一次模型请求追加一行提醒。`ObservedToolCall.observationSignals` 记录对应的 `truncated_output`、`partial_pagination` 或 `thin_external_fetch`，Supervisor 脉搏带上最近一次有信号的调用所记录的代码。专员据此选择补读范围、获取下一页或缩小结论。显式工具错误沿用原有处理流程。[工具观测](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/tool-observation.ts)

**交接与最终交付。** 拒绝后的去向由图策略、可写返修节点和剩余轮次决定。纯只读审计即使正常结束也可以给出否定结论。普通阶段的 `ready` 只覆盖该阶段已执行的检查。中途咨询、盲评、最终验收及 Git 写回各有独立结果。宣告完成前，核对实际目标目录或预览提交、增删改路径、适用的审核版本和待验项。

**指纹限制。** [快照](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/fs.ts)默认对不超过 512 MiB 的常规文件分块计算 SHA-256。更大的文件可能把 `stat:<大小>:<修改时间>` 存入兼容字段 `sha256`，同时标记 `digestKind: stat_fingerprint`。这种元数据只能辅助识别变化。若需要内容一致性而缺少可比摘要，保留待验并说明原因。交付与证据核验按 `digestKind` 区分比较，避免混用元数据指纹与内容摘要；在 Git 仓库中，全量与增量快照均结合 [Git 文件清单](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/git-files.ts) 核对已跟踪文件，避免忽略规则掩盖已跟踪源码改动。参见[测试证据核验](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/flow/evidence.ts)和[交付检查](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/flow/executor-gate.ts)。

### 文档同步提示

Flow 到达 `completed` 且交付了新增、修改或删除的文件时，宿主按路径核对文档。命中时交付摘要附上 `docDrift`，完成通知也会显示一行提示。这个检查不调用模型，也不阻断交付。

新结算用 `netChangedFiles` 记录交付相对启动基线的净增删改。README 改后还原时仍按其他净变更判断是否提示，临时文件先增后删不会触发提示。分支预览按固定提交中的文档判断。直接写入工作区的任务在暂停和重启期间保留启动基线。

`triggers` 列出触发核对的变更路径，`suggestedDocs` 列出建议核对的普通文档，`approvalRequiredDocs` 列出需用户确认的目标。

默认规则关注 `package.json`、角色、技能和 CLI 等契约入口，仅提示项目中已有的 `README.md` 或 `docs/`。本次交付已修改普通文档时，默认提示自动消音。以下示例在受信任项目的 `.omp/plugin-overrides.json` 中分别设置命令说明和仓库指令的核对条件。

```json
{
  "settings": {
    "omp-enhance": {
      "docSyncRules": [
        { "when": ["bin/**", "src/cli/**"], "docs": ["docs/cli.md"], "label": "命令说明" },
        { "when": ["scripts/check-*.ts"], "docs": ["AGENTS.md"], "requireApproval": true }
      ]
    }
  }
}
```

`when` 与 `docs` 都是非空数组，只接受工作区相对路径或 glob。同一次交付命中某条规则的任一目标文档，就消音该条规则。多个项目覆盖文件给出数组时，以较近的为准；显式配置空数组 `"docSyncRules": []` 可清空上级规则并关闭文档同步提示，未配置、全部规则无效或未信任项目时仍回退上级或默认规则。

若多条生效规则指向同一目标，包括通配符或项目内的符号链接别名，审批优先；`AGENTS.md`、`CLAUDE.md` 的文件名匹配不区分大小写，防止在大小写不敏感文件系统上绕过确认。可展开的花括号备选路径分别归类，无法确定范围的目标需要确认。

显式运行 `/coord skill doc-sync` 后，普通文档按已验收的 diff 更新，专员的 `writableScope` 限于具体文档。涉及任意层的 `AGENTS.md`、`CLAUDE.md` 或标为 `requireApproval: true` 的目标时，先列出最小 diff 和逐条依据，待用户明确确认后才写入。[doc-sync 技能协议](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/skills/doc-sync/SKILL.md)

### 项目快速自检命令（`fastVerifyCommands`）

已信任项目可按需在 `.omp/plugin-overrides.json` 中声明 `fastVerifyCommands`，让具备 Shell 权限的可写专员在提交 `enhance_handoff(verdict="ready")` 前自动执行命中变更文件的轻量检查，失败时把退出码与输出尾部直接返还热会话原地修复（[实现](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/flow/fast-verify.ts)）：

```json
{
  "settings": {
    "omp-enhance": {
      "fastVerifyCommands": [
        { "id": "typecheck", "when": ["**/*.ts"], "command": "bun run typecheck", "timeoutSec": 45 }
      ]
    }
  }
}
```

- **默认关闭且仅限已信任项目。** 未配置、未信任项目、非 `ready` 交接、咨询子阶段、只读角色或未授予 `bash` 权限的角色均直接跳过；文档、调研或媒体等未命中 `when` glob 的改动不执行任何命令。
- **自动去重。** 若专员在最近一次文件改动之后已经运行并通过同一命令（含 `&&` 串联），直接复用当轮观察结果而不重复执行；若之后又有新改动或未知命令，则自动失效重跑。每项目最多生效 5 条，单条超时限定在 `5..120` 秒，显式配置 `"fastVerifyCommands": []` 可清空上级规则。

---

## 3. 原生设置与项目持久化

[package.json](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/package.json) 的 `omp.settings` 面向用户仅暴露 5 项意图级全局设置（由 OMP 的 `/settings → Plugins → omp-enhance` 管理）：`defaultRole`（默认 `off`）、`rigor`（`fast` / `balanced` / `strict`，默认 `balanced`）、可选 `brainModel` / `workerModel`（默认留空即继承当前 OMP 模型）与 `flowMaxCostUsd`（默认 `0` 不限）。其中 `rigor` 由单一策略表派生默认盲审、返修上限、督导延迟与卡壳升档阈值（`fast` → `auto` / 1 轮 / 45s；`balanced` → `auto` / 2 轮 / 30s；`strict` → `always` / 3 轮 / 20s / 更紧的 `StageLoopGuard`）。历史细粒度工程键（`soloBlindCritiqueMode`、`flowMaxRepairRounds`、`supervisor*`、`flowRoutingMode`、`enabledPacks`、`flowMaxWallClockSec`、`inheritSafeExtensions`、`escalateToBrainAfterFailures`、`showStatusBar`）仍可在 `omp-plugins.lock.json` 或受信任项目的 `.omp/plugin-overrides.json` 中作为显式高级覆盖兼容生效，显式键值优先于同层 `rigor` 派生值。[设置加载器](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/settings.ts)按默认 → 全局锁文件 → 受信任项目 `.omp/plugin-overrides.json`（发现边界内由外向内，较近优先）合并。旧 `.omp/enhance.yaml` 和 `.yml` 已停用。项目信任记录默认保存在 `~/.omp/enhance/trusted-projects.json`（单会话仅服务当前目录项目，不维护跨项目索引）。

每个项目按需创建 `.omp-enhance/state.sqlite`，启用 WAL 和外键。[存储实现](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/store.ts)区分常规等待与部分交互路径的短等待。读状态时注意当前进程内存、持久化检查点和跨窗通知可能处在不同阶段。

当前有 16 张业务表，基础字段与迁移见[存储结构](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/store-schema.ts)，另见[目标修订](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/store-mandate.ts)、[看板](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/store-board.ts)、[通知](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/store-outbox.ts)、[结算回执](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/store-settlements.ts)和[轨迹登记](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/core/transcript-storage.ts)。

| 表 | 用途 |
| --- | --- |
| `mandates` | 目标、约束、验收标准、版本、状态以及会话或 Flow 作用域 |
| `mandate_revisions` | 目标修订记录、变更字段、请求及来源信息 |
| `epistemic_items` | 事实、假设、问题与决定。事实须附证据引用 |
| `artifacts` | 目标下的文件路径、版本指纹及指纹种类 |
| `handoffs` | 阶段结论、证据、问题、风险、用量与关联信息 |
| `jobs` | 跨会话长作业、进程身份、状态与幂等键 |
| `flow_runs` | 各 Flow 检查点、执行游标、租约令牌和状态版本 |
| `flow_workspace_baselines` | Flow 启动时的工作区基线与净变更比对依据 |
| `project_leases` | 执行与发布作用域、持有进程、令牌、心跳和到期信息 |
| `flow_steers` | 跨窗口追加的留言、目标角色及消费记录 |
| `flow_pending_inputs` | 用户在途输入、分类与裁定状态 |
| `flow_board_events` | 共享看板事件 |
| `flow_settlement_waiters` | 显式等待本轮结算的一次性收件会话登记 |
| `flow_settlement_outbox` | 每次运行的结算通知、冻结的提问摘要和各收件会话的送达状态。前台预留过期可被接管，原窗口须再次取得展示权才可返回完整报告。任务已取消或已开始下一轮时，先前的问题只展示历史摘要。 |
| `flow_settlements` | 持久化任务结算回执、对应检查点版本与有序恢复依据 |
| `transcript_files` | 登记本项目拥有的阶段轨迹文件与目录身份，限定保留清理和防重定向读取边界 |

前台显式等待与后台通知共用同一个结算事件和收件会话。前台先领取，再根据宿主已登记的工具结果确认。若领取时数据库忙或该事件已由另一窗口领取，工具返回 `deliveryState: "settlement_notification"`，完整报告走通知渠道。重开时按原事件核对回执，补发未送达的结果。临时会话（`--no-session`）中的内存回执只用于本次会话去重，数据库仍保留可重放记录。

后台通知进入宿主队列后仍保留领取记录。收件会话持久化同一结算事件后才确认送达。强杀重开时核对该会话所有分支的回执，补发缺失的报告。真人答复的授权仍取当前分支。 对需要回复的结算，宿主队列保存带工作区和收件会话的通知。总控实际读取上下文时再核对对应工作区的当前结算，只有仍在等答的同一问题会展开提问和恢复指令。

排查恢复和重复操作时，分别核对以下记录。

- **执行权。** 检查点写回要核对适用的 `lease_token` 和 `state_version`。租约键可能为 `active_flow`、`read:<flowId>`、`worktree:<flowId>` 或 `publication` / `publication/<op>`，检查时要覆盖适用作用域。超时接管后先确认原执行者及外部副作用，再决定可否重做。
- **用户输入与通知。** 对照用户消息、输入 ID、实际工具结果和检查点。待判表中的 `resolved` 本身不足以证明暂停或取消成功。通知已领取也可能尚未送达。遇到写锁或重启时，还要核对释放、确认和接收分支中的事件标识。
- **长作业。** [启动器](https://github.com/HugeKangroo/omp-rails/blob/251c2fa0f6a4a271024b87e665f6a3c67bc5accc/src/jobs/runner.ts)先以 `pid=0` 登记，再派生等待中的进程、写回实际进程身份，最后通过标准输入发送 `GO`。重试前核实进程身份、幂等键和实际产物。恢复 Flow 与重新接管仍存活的作业需要分别验证。

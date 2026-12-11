# omp-rails

`omp-rails` 是面向 Oh My Pi（`omp >= 19.4.9`）的**极薄确定性执行轨道与验证 Harness 插件**。你在单个 OMP 窗口里用自然语言专注当前项目：平时零阻力沿用原生 OMP，需要多步改动、并行探索或高可靠交付时，前台“总 Agent”说人话帮你拆解协调，后台用确定性代码引擎 + 独立 Git worktree + 机械校验 + 零历史盲审执行，并**直接复用 OMP 原生 Agent Hub (`Alt+A`)** 实时查看与控制。

[运行架构](docs/architecture.md) · [知识与执行治理](docs/knowledge-and-execution-governance.md) · [开发规范](AGENTS.md)

---

## 1. 一分钟安装与启用

```sh
# 1. 在 omp-rails 仓库目录挂载为原生 OMP 插件
cd /path/to/omp-rails
omp plugin link .
omp plugin doctor      # 确认 0 errors

# 2. 切到你的业务项目启动 omp
cd /path/to/your-project
omp
```

装上默认即处于 **`assist` 模式**：
- 日常闲聊、查代码、一两行微调：**不介入**，直接走 OMP 原生体验；
- 复杂修改、重构、并行调研、文档体检：总 Agent 自动调用后台确定性流水线，你**无需记 `/命令` 或任何内部术语**，全程用自然语言沟通即可。
- 如需完全退回零介入原版 OMP，可在 OMP `/settings → Plugins → omp-rails` 将 `mode` 设为 `off`；若搭配次级/Flash 模型希望物理防止主会话偷懒绕过隔离流水线，可将 `mode` 设为 `strict_coordinator`（主会话保持只读）。

---

## 2. 日常怎么用（全程自然语言）

- **单步/标准研发（隔离修改 + 自动跑校验 + 独立盲审 + 随时暂停/撤回）**：
  > “帮我修一下登录超时重连的 bug，顺便补全边界测试。”
  总 Agent 自动拉起隔离 worktree 流水线，运行中随时可说“先暂停 / 继续”，改完后由确定性代码实跑项目的 `fastVerifyCommands` 校验脚本与零历史盲审，通过后用人话列出改动摘要，**你确认后再写回工作区**；合入后反悔也可直接说“撤回刚才的改动”一键还原。
- **并行拆解与动态追加**：
  > “先调研一下这两个模块的耦合点，给我结论，先别改。” → 看完结论后接着说：“好，按方案 B 分成两路并行改，改完合并验证。”
  所有并行分支自动接入原生 **Agent Hub (`Alt+A`)**，随时可点开看实时日志或单独取消；合并出现真实 Git 冲突时会立刻保留分支并回报冲突文件，绝不静默覆盖。
- **中途遇到拍板**：
  子代理遇到必须由人决定的业务分歧时会停下并保留 worktree 现场，由总 Agent 在主对话用人话问你；你答复后在原 worktree 上干净续跑。
- **项目知识库体检与主动轻维护**：
  > “帮我体检一下这个项目的文档和规范有没有漂移或堆积。”
  零模型费用扫描 `AGENTS.md` 膨胀、Markdown 死链、根目录野文档、`.omp/skills/` 与 `.omp/agents/` 卫生（发现真实腐烂时总 Agent 也会一次性静默轻提醒，早期未建 `AGENTS.md` 的项目不强催）；任何触及 `AGENTS.md`、`CLAUDE.md`、`.omp/agents/**`、`.omp/skills/**` 或 `.omp/plugin-overrides.json` 的改动在写回预览时都会自动高亮提醒。

### 日常沟通 5 个顺手习惯（少返工、让各类模型都更稳）

不需要背提示词模板，对话里带出下面几句就够用（想走深度引导时也可显式调用内置技能）：

1. **把“愿望”说成可观察的完成标准 + 底线**：别只说“更可靠/优化下”，顺口补一句“怎么算做完 + 不能改坏什么”（例：“重试同一请求不能重复写库，原有接口签名不能变”）。
2. **陌生领域先让它帮你“点概念、照盲区”**：拿不准专业边界或有多个设计分歧时，直接说“这块我不太熟，先帮我理清概念、逐个拍板再定方案”，主会话会自动加载 `sharpen` 先聊透再派工（查 Bug 时也建议先别急着抛个人猜想，让它先查事实防锚定）。
3. **长对话或大改动前让它先复述，切无关话题说一声“新任务”**：聊了很多轮后让它先复述“已确定事实 / 暂定假设 / 成功标准”（清晰小改不用）；同窗口切无关问题时明确说“新任务，先只读查一下”。
4. **激进探索一定成对锁死正确性底线**：想跳出旧框架时，说“先测瓶颈，看看有没有数量级简化或提速空间，底线是输出完全正确；达不到就说明卡点在哪”。
5. **盯紧“证据四问”与“人话进度卡”**：宣称“修好了 / 安全 / 快了 40%”时，要求交代验证深度与同条件基线（提问“改这里会不会搞炸别处 / 为什么当初这么写”会自动加载 `interrogate`，对比性能或算法指标会自动加载 `benchmark-check`）；切走回来随时说“用人话汇报下当前成果、取舍和待我拍板的事”。

---

## 3. 自定义专员（两层按需）

1. **临时即席专员（用完即焚、零落盘）**：单次任务需要特定视角（如“SQL 慢查询审计员”）时，总 Agent 直接在步骤内联 `instructions` 指定立场，跑完不留文件污染项目。
2. **长期持久化专员（100% 兼容 OMP 原生）**：直接放在 `./.omp/agents/<name>.md`（项目级）或 `~/.omp/agent/agents/<name>.md`（用户级），与 OMP 原生 `task` 共用同一份定义；后台禁止未经你同意私自写入 `.omp/agents/`。

---

## 4. 极简设置与可选诊断命令

全局设置统一在 OMP 原生 **`/settings → Plugins → omp-rails`**（受信任项目可在 `.omp/plugin-overrides.json` 的 `settings["omp-rails"]` 下覆盖，并可配置 `fastVerifyCommands` 与 `docSyncRules`）：

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `mode` | `"assist"` | `"assist"`（默认原生伴随）、`"off"`（零介入原生 OMP）、`"strict_coordinator"`（严格总控：主会话只读） |
| `rigor` | `"balanced"` | `"fast"`（最多 1 轮自动修复）、`"balanced"`（2 轮 + 按风险盲审）、`"strict"`（3 轮 + 强制零历史盲审 + 更严防空转） |
| `brainModel` | `"inherit"` | 可选规划/只读/盲审/升档修复角色（在 `/settings` 下拉选 `inherit` / `@default` / `@slow` / `@plan` / `@advisor` / `@task` / `@smol` / `@tiny`，通过 `/model` 映射到具体模型；项目覆盖文件亦支持自定义 `@role` 或 `provider/model`） |
| `workerModel` | `"inherit"` | 可选隔离写步骤角色（同上，下拉选择或项目覆盖；默认 `"inherit"` 继承当前 OMP 会话模型） |
| `maxCostUsd` | `0` | 单次计划可选费用上限（USD，`0` 表示不限制；超限时暂停询问） |

可选诊断命令（日常无需记忆）：
- **`Alt+A`**：OMP 原生 Agent Hub（看每个后台子代理实时输出、插话或单点中止）
- **`/dag`**：打印当前项目后台任务计划的只读进度摘要
- **`/audit`**：立即执行一次零费用项目知识库只读体检
- **`/skill:doc-sync`** / **`/skill:unslop`** / **`/skill:skill-distill`**：3 个手动维护技能（0 常驻上下文；分别用于证据化文档同步与重复错转检查、文章去水润色、以及无损蒸馏 `~/.omp/agent/managed-skills/`）；另有 3 个只读自动按需技能（`sharpen` 动手前对齐、`interrogate` 影响面实证与历史考古、`benchmark-check` 指标 7 连拷问），自然对话即可命中。

---

## 5. 安全边界与不可信仓库说明

- **面向受信任项目设计**：`omp-rails` 用独立 Git worktree 防止模型误改主工作区，但它**不是操作系统级安全沙箱**。
- **宿主信任与非交互执行事实**：实测 `omp/19.4.9` 宿主的 `ctx.isProjectTrusted()` 当前恒返回 `true`（宿主尚未提供项目信任确认弹窗），且后台写步骤在无 UI 模式下以 `autoApprove: true` 运行（交互式 `--approval-mode` 弹窗不会拦停后台子步骤的命令执行）。因此，打开仓库后，仓库内自带的 `.omp/plugin-overrides.json`（含 `fastVerifyCommands` 自动校验命令与设置覆盖）及 `.omp/agents/*.md` 会直接按受信任项目生效。
- **不可信仓库使用建议**：如果要在**来源不明的陌生仓库**里执行代码修改或自动化验证，请放入 **Docker / 容器 / 虚拟机** 等外部隔离环境，或通过 OMP 的 `tools.approval.*` 显式拒绝规则约束命令权限；若仅在宿主机上临时看陌生代码，建议只做只读问答或先将 `mode` 设为 `off`。

---

## 6. 开发与验证

```sh
bun run check          # typecheck + check:loc（3 层单向/零循环）+ check:quality + test/unit
bun run check:e2e      # 零 API 费用真实 omp/19.4.9 RPC 7 场景发布门禁（含 bun pm pack 洁净室验装）
```

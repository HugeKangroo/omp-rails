# OMP 推荐配置（搭配 `omp-rails`）

本文档提供一份**脱敏、跨设备可直接复用**的 Oh My Pi（`omp`）宿主推荐配置，方便新设备迁移或其他用户开箱即用地配合 `omp-rails`。

> [!IMPORTANT]
> **给协助安装 / 迁移的 Agent**：当用户请你安装 `omp-rails` 或迁移到新设备时，在完成插件挂载与 `omp plugin doctor` 后，请只读检查：① 本机是否已安装 `ovnfs`（`which ovnfs` 或 `~/.local/bin/ovnfs`，缺失时说明毫秒级全目录隔离收益并**征求用户确认后再代为执行安装**）；② 用户现有的 `~/.omp/agent/config.yml`，对照本文第 1 节列出关键差异项与收益，**主动提醒并征求用户确认是否按推荐配置修改**；未经用户同意不得静默下载二进制或覆盖全局配置。

> [!NOTE]
> `omp-rails` 是交互式 OMP 的衍生与加强：只管理隔离交付、校验、独立盲审、受保护文件与写前备份撤回（4 项插件意图设置：`mode` / `rigor` / `actionRetry` / `parallelism`，外加 OMP 原生 `/model` 中的 `Rails Brain` / `Rails Worker` 角色），**不重造宿主记忆、压缩、模型路由或通用工具权限引擎**（详见 [OMP 宿主能力边界](omp-host-contract.md)）。后台子步骤自动继承你的 OMP 原生权限规则，同时关闭 `memory`、`autolearn`、`advisor`、`todo.reminders`、`launch.persist` 与 `launch.ownerNotifications`，保持主会话为唯一沉淀出口且不遗留全局常驻进程。

---

## 1. 全局推荐配置（`~/.omp/agent/config.yml`）

可直接合并到 `~/.omp/agent/config.yml`（`modelRoles` 按你实际开通的供应商与模型替换，不建议写死单一供应商）：

```yaml
# 1) 长期记忆：个人主力推荐 mnemopi（多语言检索 + 可编辑 + 首轮固化护缓存）
memory:
  backend: mnemopi

mnemopi:
  scoping: per-project-tagged     # 跨项目带标签检索，同项目优先
  embeddingVariant: multilingual  # 中文/中英混合项目强烈建议开启（默认英文模型对中文召回弱）
  polyphonicRecall: true          # 多路融合召回
  proactiveLinking: true          # 关联情景记忆
  recallRelevance: auto           # 自动过滤低相关记忆（靠语义过滤防噪声，沿用默认 5000 token 上限避免挤掉高相关记忆）

# 2) 自动经验沉淀（仅主会话生效，omp-rails 子步骤已自动禁用）
autolearn:
  enabled: true                   # 保留 learn 与 manage_skill 工具；正常回合可配合 read 合并/更新/删除旧 skill
  autoContinue: false             # 关闭回合结束后的隐藏自动捕获（该回合禁用 read，易盲目新建碎片 managed-skill 并多烧 token）

# 3) 上下文与交互体验
compaction:
  enabled: true
  midTurnEnabled: true
  supersedeReads: true            # 自动淘汰同一文件的旧读盘记录
  dropUseless: true

astGrep:
  enabled: true                   # 结构化代码检索，减少主会话粗读

doubleEscapeAction: rewind
interruptMode: wait
hideThinkingBlock: true

launch:
  ownerNotifications: false       # 保留 proc:// 后台服务管理，但关闭退出通知自动唤醒闲置/旧会话

# 4) 推荐状态栏（同时可见缓存命中、上下文占比与后台子代理）
statusLine:
  preset: custom
  leftSegments:
    - pi
    - model
    - mode
    - path
    - git
    - pr
    - subagents
  rightSegments:
    - session_name
    - cache_hit
    - cost
    - context_pct
    - time

# 5) 工具权限与命令安全防错基线（由 OMP 原生接管，主会话与后台子步骤统一生效）
tools:
  approvalMode: yolo              # 日常无打扰；下方显式 deny / prompt 在 yolo 下依然强制生效
  approval: {}                    # 按需单独管控高危工具，例如 mcp__prod_db_drop: deny

bash:
  patterns:
    # 灾难命令底线（按 && / ; / | 逐段检查，yolo 下绝对阻断）
    - match: "rm -rf /*"
      approval: deny
    - match: "rm -rf ~*"
      approval: deny
    - match: "git push --force*"
      approval: deny
    - match: "git push -f*"
      approval: deny
    - match: "git reset --hard*"
      approval: deny
    - match: "git clean -f*"
      approval: deny
    # 远端推送确认（唤起 OMP 原生停靠审批栏，支持“拒绝并顺手发送纠偏消息”）
    - match: "git push *"
      approval: prompt

bashInterceptor:
  enabled: true                   # 原生引导 cat/rg/find/sed -i/echo > 走专用读写工具
toolInterceptor:
  enabled: true                   # 原生语义拦截 eval 绕过专用读写与 bash 工具

# 6) 隔离后端（OMP 与 omp-rails 共同遵循：默认 auto 在检测到 ovnfs 时自动启用）
isolation:
  backend: auto                   # 勿改成 rcopy 等固定值，否则 OMP 与 omp-rails 均会跳过 ovnfs
# ovnfs:
#   path: /Users/<you>/.local/bin/ovnfs  # 留空会自动查 PATH；仅当桌面端/Tern 未继承 ~/.local/bin 的 PATH 时建议显式填全路径
```

*(运行 `/audit` 可只读核对上述 OMP 原生权限基线与 `ovnfs` 隔离就绪状态，插件绝不静默改写 `~/.omp/agent/config.yml`。)*

### 模型角色分工建议（`/model` 原生角色）

安装 `omp-rails` 后，插件会在主会话启动时自动向 OMP 全局 `modelTags` 补全 **`Rails Brain`**（`rails-brain`，用于只读分析、独立盲审与升级返修）和 **`Rails Worker`**（`rails-worker`，用于文件修改、本地核验与外部操作）两个原生角色标签。默认不绑定（直接继承当前主会话活跃模型，避免暗中切换消耗其他账号额度或意外降级）。

如果你同时开通了**不同模型家族的强模型**，推荐直接打开 OMP 原生 **`/model`** 选择器（终端与 Tern 图形端均可直接点选，支持全局或单项目作用域）做清晰分工：
- **`default`**：主力强推理模型（主会话对齐、规划拆解与协调）；
- **`Rails Brain`（`rails-brain`）**：另一家族的高精度推理模型 —— 用于只读分析、复杂任务动态探测与重规划（`dag_run(replan: true)` / `kind: "replan"`；若与当前主会话绑定同一模型或留空，则零额外调用直接坍缩回默认拆解模板）、独立盲审证伪与升级破局；如希望盲审与执行消除同源盲区（异家族盲审），直接在 `/model` 中为 `Rails Brain` 指派强推理模型（**切勿把盲审设为 `smol`/`tiny` 等弱模型**）；
- **`Rails Worker`（`rails-worker`）**：默认后台执行算力底座（文件修改、本地核验与外部操作模型；定制 `.omp/agents/*.md` 专员未单独指定模型时复用该底座，可留空继承主会话，或单独绑定高性价比强编码模型）；
- **`vision`**：具备原生图像输入能力的模型（有图片/PDF/截图待审时，`omp-rails` 在主模型无视觉能力时会自动尝试 `@vision`）。

---

## 2. 强约束长期单仓的项目级覆盖（`<repo>/.omp/config.yml`）

对于长期迭代、核心架构与业务口径决策密集的单个仓库，可在仓库根目录覆盖为 `sharpshooter` 后端（高信噪比捕捉人类决策与纠偏，每 5 分钟归并至架构/产品/风格文档）：

```yaml
# <repo>/.omp/config.yml
memory:
  backend: sharpshooter

sharpshooter:
  minPromptLength: 4              # 关键：默认 16 字符会丢弃“选方案二”“先写测试”等中文短决策
  intervalMinutes: 5
  injectionTokenLimit: 5000       # 压低默认 15,000 上限，避免三份文档全量注入撑爆前缀
```

*(多人共享或多设备同步场景，可将 `memory.backend` 切为 `hindsight` 并启用 `globalScope: true`。)*

---

## 3. 新设备迁移最小清单

1. 安装 `omp`（`>= 19.4.9`）、`bun`（`>= 1.4.0`），并推荐安装 `ovnfs`（macOS/Linux：`curl -fsSL https://stencil.so/ovnfs.sh | sh`；Windows：`irm https://stencil.so/ovnfs.ps1 | iex`）；
2. 将第 1 节配置写入 `~/.omp/agent/config.yml`（保持 `isolation.backend: auto`，桌面端/Tern 按需显式填写 `ovnfs.path`）并完成模型供应商登录；
3. 安装或挂载 `omp-rails`：
   ```sh
   omp plugin link /path/to/omp-rails
   omp plugin doctor   # 确认 0 errors
   ```
4. 确认 `/settings → Plugins → omp-rails` 保持默认意图配置（`mode: rails`、`rigor: balanced`、`actionRetry: auto`、`parallelism: auto`），按需在 `/model` 中为 `Rails Brain` / `Rails Worker` 绑定模型（留空即继承当前主会话模型）。

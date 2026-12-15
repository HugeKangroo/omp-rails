# 跨平台无 Git 工作区隔离架构设计（`WorkspaceDriver`）

> **历史设计提案。** 本页保留引入非 Git 隔离之前的问题、候选设计和当时的实施计划。文中的接口草案、体量预算和性能预期不代表现行承诺。当前行为见[运行架构](architecture.md)，验证方法见[开发指南](development.md)。
>
> **当前实现**。具备有效提交且未指定子目录的 Git 项目使用独立工作区。非 Git、空仓和显式指定 `scopeDir` 的任务已支持隔离写入，按文件系统能力选择写时复制或受控复制。普通文件符合条件时自动写回，受保护改动须预览和确认。路由、容量限制、写回与撤回分别见 [workspace-driver](../src/runner/workspace-driver.ts)、[cow-manifest](../src/runner/cow-manifest.ts)、[run-delivery](../src/runner/run-delivery.ts) 和 [fs-diff](../src/runner/fs-diff.ts)。Windows 行为仍需实机验证。

---

## 1. 提案背景

### 1.1 引入非 Git 隔离前的限制

1. **隔离强绑定 Git**：`src/runner/worktree.ts` 直接基于 `git worktree`、`git merge --no-ff`、`git diff --binary`、`git apply` 实现步骤隔离、多分支合并与候选取样；`run.steps` 与 `run-delivery.ts` 全链路传递 `commitSha`。
2. **非 Git 目录写任务被阻断**：非 Git 目录或尚无首个提交的空 Git 仓仅允许 `mode: "read"` 与不改本地文件的 `mode: "action"`；涉及修改本地文件的 `mode: "write"` 会直接 fail-closed 阻断。
3. **大文件撤回存在上限**：`src/runner/fs-diff.ts` 当前将 `<= 2 MB` 的覆盖前原件以 base64 存入 `.omp-rails/last-apply-undo.json`，`2–32 MB` 依赖 Git 基线对象还原，`> 32 MB` 或非 Git 大文件无法一键撤回。
4. **当时的代码规模**：`v0.2.1` 发布时 `src/` 为 `6,922 / 7,000` LOC（由 `scripts/check-loc.ts` 与 `scripts/check-quality.ts` 守护），后续落地驱动抽离时须同步评估重构空间与 LOC 上限。

### 1.2 第一性产品原则

- **Git 是隔离的一种实现细节，不是产品前提。** 无论用户在代码仓库、个人签证/文档目录（如 PDF/扫描件整理）、空白目录，还是 3D/影视/游戏大二进制资产目录中工作，都应享有完全一致的 DAG 调度、并行隔离、冲突拦截、零历史盲审、`dag_apply` 交互确认落盘与防漂移撤回能力。
- **不以牺牲宿主能力为代价**：隔离方案必须保留宿主机 OMP 完整执行能力（浏览器、MCP、本机 App/CLI 工具链），不能把所有任务塞进与宿主机割裂的 Linux VM。
- **零目录污染、零额外设置膨胀**：不向用户项目目录静默塞入 `.git/` 或 `.jj/`；不突破现有 5 项极简用户设置（`mode`、`rigor`、`brainModel`、`workerModel`、`maxCostUsd`）。

### 1.3 外部原生工具调研结论（为什么不直接绑定第三方二进制）

| 调研对象 | 结论与取舍理由 |
| --- | --- |
| **Turso `AgentFS`** | 理念最接近（SQLite CoW overlay + macOS localhost NFS + `sandbox-exec` 免 kext），但目前处于早期 alpha、需安装独立 Rust 二进制、缺少内置多分支 3-way `merge`/`apply` 闭环，且改动大二进制文件需经本地 NFS 整份写入 SQLite `.db`，`sandbox-exec` 也已被 Apple 标记废弃。**保留为未来可选驱动位，不做当前硬依赖。** |
| **`LayerFS`** | 原生面向多 Agent 分支与冲突阻断，理念契合；但 macOS 依赖 Apple Container / Lima / Docker VM，会割断宿主机浏览器与本机工具链，与核心原则冲突。 |
| **`Jujutsu (jj)`** | 自动快照与一等公民冲突体验优秀，但本质仍是代码仓库范式（需独立安装、建 `.jj/`、默认 Git 对象后端压不动大二进制媒体资产）。 |
| **Apple `container` / `FSKit`** | `container` 走 Linux micro-VM 同样断联宿主机环境；`FSKit` 是 Apple 取代 macFUSE 的官方方向但目前仍早期，暂无成熟的任意目录 OverlayFS CLI。 |
| **OS 原生 CoW + 无仓合并原语（选定方案）** | 操作系统自带写时复制文件克隆（macOS APFS `clonefile` / Linux Btrfs·XFS `reflink` / Windows 11 ReFS Block Cloning）+ 纯 TS 轻量基线清单 diff + 无仓 `git merge-file` 文本三路合并 + 哈希级二进制冲突拦截。**零外部安装、零目录污染、零 VM 割裂、10 GB 级大二进制毫秒级隔离。** |

---

## 2. 目标架构：`WorkspaceDriver` 极薄抽象

将“隔离、快照、合并、预览、落盘、撤回、清理”收口到统一的 `WorkspaceDriver` 接口，把 Git 的 `commitSha` 语义泛化为驱动无关的 **`SnapshotRef`**，上层 `DagScheduler`、`StepPipeline`、`StepVerify`、`RunDelivery` 不再直接假设存在 `.git`。

```mermaid
flowchart TB
    Sched["DagScheduler / StepPipeline / RunDelivery（零 Git 假设）"] --> Driver["WorkspaceDriver 接口"]
    Driver -->|"已有 .git + 有效 HEAD"| GitD["GitWorktreeDriver（现有能力重构复用）"]
    Driver -->|"非 Git / 无 HEAD 目录"| CowD["NativeCowDriver（OS 原生 CoW + 清单 Diff）"]
    Driver -.->|"未来成熟后可选扩展"| ExtD["AgentFS / FSKit Driver（预留槽位）"]
    CowD --> Mac["macOS: APFS clonefile (P0)"]
    CowD --> Lin["Linux: Btrfs/XFS reflink / ext4 受控复制 (P0/P1)"]
    CowD --> Win["Windows: ReFS Dev Drive Block Cloning / NTFS 受控复制 (P2)"]
```

### 2.1 核心契约草案

| 能力 | 现有 `worktree.ts` 概念 | 泛化后的 `WorkspaceDriver` 契约 |
| --- | --- | --- |
| 驱动探测 | `inspectGitRepo(cwd)` | `probe(cwd): DriverProbe`（返回驱动类型、项目根、`isCowVolume`、卷标识、不可用原因） |
| 基线建立 | `headSha` | `captureBaseline(root, runId): SnapshotRef`（Git 为 `HEAD` SHA；NativeCoW 为基线 `Manifest` 句柄） |
| 创建隔离区 | `createStepWorktree` / `createInternalWorktree` | `createWorkspace(root, runId, kind, id, baseRef): WorkspaceHandle` |
| 封存单步产出 | `commitStepChanges` | `sealStepChanges(handle, stepId, title, baseRef): { snapshotRef?: string; changedFiles: string[]; isMerge?: boolean }` |
| 多上游合并 | `mergeCommitsIntoWorktree` | `mergeSnapshots(targetHandle, baseRef, parentRefs, { keepConflicts? }): MergeResult` |
| 冲突检测 | `findUnresolvedConflictFiles` | `findUnresolvedConflicts(handle, files, baseRef): string[]` |
| 候选预览 | `buildCandidatePreview` | `buildPreview(root, baseRef, candidateRef): CandidatePreview`（二进制展示体积/哈希变化，不吐乱码） |
| 防漂移写回 | `prepareApplyCandidate` + `applyPreparedPatch` | `prepareApply(root, baseRef, candidateRef)` + `applyPrepared(root, prepared)` |
| 安全撤回 | `fs-diff.ts`（依赖 `2 MB` base64 / `32 MB` Git blob） | 统一指纹双验 + CoW 零拷贝大文件原件备份（突破 2/32 MB 限制） |
| 清理回收 | `removeStepWorktree` / `cleanupRunWorktrees` | `removeWorkspace(handle)` / `cleanupRun(root, runId, refs)` |

### 2.2 驱动自动路由（零新增用户设置）

1. **有效 Git 仓库（含有效 `HEAD` 提交）** → 默认自动选择 **`GitWorktreeDriver`**，保留 `.gitignore` 语义、增量对象复用与现有全套回归验证行为。
2. **非 Git 目录，或刚 `git init` 尚无首个提交的仓库** → 自动选择 **`NativeCowDriver`**，不再阻断 `mode: "write"`，也绝不静默执行 `git init`。
3. **跨驱动一致性不变量**：两种驱动向上层暴露完全相同的 `changedFiles`、三态盲审输入、`dag_apply(preview -> confirm -> apply -> undo)` 契约与冲突解决流程（`allowConflictWorkspace` + `extend`）。

---

## 3. 跨平台隔离矩阵（macOS / Linux 优先，Windows 完整预留）

| 平台与文件系统 | 隔离克隆机制 | 性能与空间 | 优先级 |
| --- | --- | --- | --- |
| **macOS (APFS)** | 原生 `clonefile(2)`（目录级 `cp -cR` 或逐文件 `COPYFILE_FICLONE`） | 毫秒级完成，初始占 **0 字节**额外空间，修改按块写时复制 | **P0（首期落地）** |
| **Linux (Btrfs / XFS)** | 原生 `ioctl(FICLONE)`（`cp -a --reflink=auto` / `COPYFILE_FICLONE`） | 毫秒级完成，初始占 **0 字节**额外空间 | **P0（首期顺带）** |
| **Linux (ext4 / 跨挂载点)** | 无内核 reflink → 自动退化为**受控增量复制**（带忽略表 + 体积/文件数护栏） | 与实际复制体积成正比 | **P1** |
| **Windows 11 (ReFS / Dev Drive)** | 原生 **ReFS Block Cloning**（Win32 `CopyFile2` / `COPYFILE_FICLONE` 自动触发块级写时复制） | 毫秒级完成，初始占 **0 字节**额外空间，微软官方原生免第三方驱动 | **P2（预留方案）** |
| **Windows (普通 NTFS)** | 无原生块克隆 → 自动退化为**受控增量复制**（跳过忽略项 + 体积/文件数护栏；小中型目录直接跑，超大媒体目录显式拦截并提示迁至 Dev Drive 或缩小子目录范围） | 与实际复制体积成正比 | **P2（预留方案）** |

### Windows 路径的两条明确禁区

1. **严禁用 NTFS 硬链接（hardlink）伪装 CoW**：任何编辑器或命令行工具做原地覆写（in-place write）都会直接穿透修改原文件，破坏“人工确认前主目录零修改”的硬红线。
2. **暂不引入 `ProjFS`（Windows Projected File System）**：虽可虚拟化超大型文件树，但需管理员开启 `PrjFlt.sys` 内核过滤驱动并维护原生 C/Rust 绑定，违背极薄零外部依赖原则。Windows 大目录场景的官方低成本解法是系统自带的 **Dev Drive (ReFS)**。

---

## 4. `NativeCowDriver` 关键工程设计

### 4.1 同卷外部放置原则（防污染 + 保证 CoW 命中）

- **绝不把副本建在项目目录内部**：避免复制/扫描递归污染用户目录，且非 Git 目录没有 `.git/info/exclude` 可屏蔽噪声。
- **必须与项目根同卷/同盘符**：APFS `clonefile`、Linux `FICLONE` 与 Windows ReFS Block Cloning 均要求源目录与目标目录位于同一物理文件系统卷（`stat.dev` / 盘符一致）：
  - **macOS / Linux**：优先置于 `$HOME/.omp/rails-workspaces/<projectHash>/<runId>/`；启动前通过 `statSync(root).dev === statSync(cacheParent).dev` 验证同卷；若项目在外置盘或独立挂载点导致跨卷，则记录 `isCowVolume: false` 并触发受控复制护栏（或优先选用该卷上的临时目录）。
  - **Windows（P2 预留）**：项目位于非系统盘（如 `D:\projects\foo` 的 Dev Drive）时，不能无脑放到 `C:\Users\...\AppData\Local\Temp`（跨盘符会导致 ReFS Block Cloning 失效），而应优先探测同盘符可写缓存目录（如 `<drive>:\.omp-rails-cache\<projectHash>\<runId>\`），仅在无权限时退化并显式提示。

### 4.2 纯 TS 轻量基线清单与精确变更探测（零平台差异）

不依赖任何平台特定 `diff` 工具，采用两阶段清单扫描：

1. **基线快照 `Manifest`**：记录每个受管路径的 `{ relPath, kind: "file" | "symlink" | "dir", size, mtimeMs, mode, symlinkTarget?, sha256? }`。
2. **变更检测（`sealStepChanges`）**：
   - 先做元数据快速对比（`kind` / `size` / `mtimeMs` / `symlinkTarget`）；
   - 仅对元数据变化或可疑路径按需计算内容哈希（对 `> 64 MB` 大文件使用流式分块 SHA-256，避免 `readFileSync` 峰值内存爆掉）；
   - 精确产出 `added`、`modified`、`deleted` 与类型变更列表，并生成不可变步骤快照（通过再次 CoW 克隆到只读快照槽位，或仅保存变更文件 + 删除白名单 `delta`）。
3. **默认排除项**：扫描与克隆阶段统一跳过 `.omp-rails/`、`.git/` 与常见可再生重型缓存目录（如 `node_modules/`、`__pycache__/`、`.pytest_cache/`、`.cache/`），避免十万级缓存小文件拖慢元数据扫描。

### 4.3 多分支并行三路合并与二进制冲突策略

当 DAG 并行分支（如 `step-a` 与 `step-b`）在同一基线 `baseRef` 上并发修改并汇合时：

1. **路径不重叠**：直接合并新增、修改与删除（含白名单删除语义）。
2. **单路径同时改动 — 文本文件**：
   - 优先调用无仓 **`git merge-file -p -L ours -L base -L theirs <ours> <base> <theirs>`**（该命令纯按路径工作，**不需要 `.git` 目录**，三端装有 Git 即可白嫖工业级三路合并算法）；
   - 退出码 `0` 表示自动无冲突合并成功；退出码 `> 0` 表示真实行级冲突，保留标准冲突标记（在 `keepConflicts: true` 时交由 `extend` 追加的专员步骤解决，否则中止并汇报冲突文件清单）；
   - 若宿主机连 `git` 二进制都未安装，则采取保守确定性退化：两路内容哈希一致直接通过，不一致直接报冲突，绝不静默覆盖。
3. **单路径同时改动 — 二进制文件 / 类型变更（如 PDF、图片、`.blend`、音视频）**：
   - 通过前 8 KB 是否含 NUL 字节及已知二进制扩展名识别二进制文件；
   - 两路改同一二进制且哈希不同 → 直接判定冲突并中止汇合，交由真人或下游决策处理，**绝不做文本三路合并**。
4. **预览生成（`buildPreview`）**：
   - 文本变更优先用无仓 `git diff --no-index` 生成标准 unified diff（无 `git` 时输出简洁变更清单）；
   - 二进制变更展示 `added / modified / deleted`、写前/写后体积与短哈希，不向上下文灌入二进制乱码。

### 4.4 防漂移写回与大文件安全撤回

1. **写回前基线漂移拦截（`prepareApply`）**：
   - 对候选结果涉及的每个 `relPath`，核验宿主机当前文件指纹是否仍与 `baseRef` 基线清单一致；
   - 若用户在后台执行期间手工编辑/新增/删除了同一文件，直接 fail-closed 阻断写回并列出冲突路径（与当前 `GitWorktreeDriver` 的脏工作区保护语义完全等价）。
2. **大文件一键撤回（升级 `fs-diff.ts`）**：
   - `<= 2 MB` 文件可延续现有 JSON 备份；
   - `> 2 MB` 的原有文件在写回覆盖前，直接用 `COPYFILE_FICLONE`（CoW 卷 0 字节秒克隆，非 CoW 卷在护栏内复制）备份至同卷撤回存储区，并在 `last-apply-undo.json` 记录备份指针与写前/写后完整指纹；
   - `dag_apply(action="undo")` 仍坚持双校验：撤回前核验目标文件未在写回后被人工二次编辑，撤回后核验目标指纹与写前原件完全一致再清理备份。

### 4.5 目录与体积护栏（防误拷与防爆盘）

为避免用户在根目录、家目录或挂载几十万小文件的媒体盘误触发全量克隆，设置明确 fail-closed 护栏：

| 检查项 | 真 CoW 卷（APFS / Btrfs / XFS / ReFS） | 退化普通复制（ext4 / NTFS / 跨卷） |
| --- | --- | --- |
| 禁止根目录 / 家目录直跑 | 强制阻断（`/`、`$HOME`、驱动器根如 `C:\`），提示切入具体任务目录 | 同左 |
| 最大受管文件数 | 默认上限 `50,000`（防止海量小文件元数据遍历耗时过长） | 默认上限 `10,000` |
| 最大总拷贝体积 | **不限制物理体积**（20 GB 视频/3D 资产 0 字节 CoW 秒克隆） | 默认上限 `512 MB`（超限诚实拦截，提示改用 CoW 卷或缩小工作目录范围） |
| 符号链接安全 | 保持 `lstat` 与 `parentEscapesWorkspace` 检查，绝不跟随指向工作区外的符号链接写入 | 同左 |

### 4.6 安全边界诚实声明

与现有 `GitWorktreeDriver` 一致，`NativeCowDriver` 解决的是**防误改主目录、并行隔离、可核验预览落盘与防漂移安全撤回**，不构成对抗恶意 Shell/`eval` 命令的 OS 强沙箱。后台子会话在无交互 UI 下以 `autoApprove: true` 运行，处理不可信项目时的 OS 级隔离仍必须依赖 OMP `tools.approval.*` 拒绝策略或外部容器/沙箱。

---

## 5. 提案时的联动设计与实施顺序

结合真实非 Git 会话日志实证（`honymoon` 日志 `L744`–`L1326`：模型先主动调用 `dag_run` 被非 Git 检查拒绝产生“习得性无助”，随后在 `assist` 软提醒下通过增量 `bash`/`edit` 连续绕过 25 次），已将以下 3 项关联设计统一对齐：

1. **`assist` 升级为“轻放行 + 确定性硬切”（路线 A，作为默认模式终态）**：
   - **前提**：必须与 `NativeCowDriver` 同步或在其之后启用（否则非 Git 目录硬拦主会话直改会与非 Git 写阻断形成死锁）。
   - **轻操作放行**：纯只读（`read`/`grep`/`glob` 等）永不拦截；单轮修改第 1 个普通文件与前 3–4 次轻探测 `bash` 放行，保留日常 80% 轻交互的零延迟体感。
   - **超阈确定性拦截**：单轮企图直接修改第 2 个本地文件，或连续非只读实质调用（含 `bash` / 外部写入，防止绕过 `edit`/`write`）越过硬阈时，在 `tool_call` 层返回 `{ block: true }` 强制转入 `dag_run`，用代码护栏取代不断加码的提示词提醒，并反向给 `<omp-rails-playbook>` 减脂。
   - **三档定位收敛**：`off`（零介入）/ `assist`（默认：轻放行 + 重活硬切）/ `strict_coordinator`（前台仅保留只读工具与调度工具，从第 1 处写起 100% 强制隔离；盲审强度仍独立由 `rigor`、`acceptance` 与受保护敏感文件规则决定）。
2. **超大素材目录的隔离范围控制（零写穿透风险）**：
   - **P0**：内置重型可再生缓存排除表（`.git`、`.omp-rails`、`node_modules`、`Library/`、`Intermediate/`、`Saved/`、`DerivedData/`、`target/`、`dist/`、`__pycache__`、`.venv` 等，并尊重已有 `.gitignore`/`.ompignore`）过滤无关小文件；
   - **超限逃生口**：绝不用指向工作区外的符号链接拼装“半隔离”目录（防子脚本写穿透原目录）；当受管文件仍超 `50,000` 上限时，fail-closed 提示并支持 `dag_run` 传入可选 `scopeDir`，将整个隔离工作区收敛到目标子目录本身。
3. **实施推进顺序与预算衔接**：
   - **第一步**：先核验并单独收口当前工作区已有的 12 个未提交改动（`retryable`、`allowActionRetry`、同轮自问自答拦截、`wait` 轮询拦截与 `assist` 提醒升级），不与架构重构混入同一提交；
   - **第二步**：再围绕 `WorkspaceDriver`（`GitWorktreeDriver` + `NativeCowDriver`）与路线 A 确定性硬切做统一 `/plan` 并落地；同步拆分偏胖的 `src/runner/dag-scheduler.ts`（当前 `416` 行）并将 `src/` 总行数棘轮合理放宽一档（如 `7,000 -> 7,800`），避免为凑行数牺牲可读性。

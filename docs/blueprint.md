# dsh-exoskeleton（DSH 外骨骼工作台）架构蓝图（第一性原理 · 局部能量最低点终版）

> **最后修订**：2026-12-10（收敛为 16 个零耦合核心零件 + 开放自描述 MCP/伴侣协议）  
> **定位**：面向中文开源社区的 DeepSeek Harness（DSH）多 Agent 协作插件——DSH 外骨骼工作台（`dsh-exoskeleton`，内部宿主插件 ID `dsh-workbench-v2`）（零第三方运行时依赖，纯 Node 24 + TypeScript + `esbuild`）。  
> **核心哲学**：**「小模型的支撑骨架，大模型的外挂工具箱，不限死任何东西」**——向 DSH 原生能力做减法、不造第二宿主、不养影子模拟世界。内核只保留 **16 个零耦合通用工程零件**、**4 大核心角色**（`coordinator`、`worker.dev`、`worker.research`、`qa.blackbox`）、**纯净 `/preview` 同源沙盘**（零前置自定义 Header 门槛）与 **3 条真底线**（禁未经人类批准杀进程、禁 Worker/QA 弹窗打扰人类、黑盒 QA 零放水），其余扩展能力一律通过 `dropin-parts` 单文件热插拔自由生长。

---

## 一、开源零教程术语表（全面采用软件工程通用词）

所有 UI 标签、工具名、文档与错误提示严格禁止 V1 内部黑话，新用户见名知意：

| 统一术语（中文） | 统一术语（English） | 一句话含义 |
|---|---|---|
| **面板抽屉 / 自由布局** | Panel Drawer / Overlay Layout | 覆盖在 DSH 原生对话界面之上的透明图层，4 块核心浮窗按需拖出/缩放/钉住/收起 |
| **主控代理** | Coordinator | 与人类对话、记草稿、定蓝图、甩快单或蓝图单并盯进度的路由层代理 |
| **执行代理** | Worker | 领取单张工单、在独立隔离工作区或持久 Python 中按最小能力面施工的并行代理 |
| **QA 验收代理** | QA Reviewer | 按工程常驻、物理禁读源码的黑盒体验测试代理，对着真实运行产物输出长文报告 |
| **能力封闭** | Capability Confinement | 经 DSH `tools.restrict` 物理剥夺越界工具，而非堆砌禁止提示词 |
| **静态壳与内核热切** | Bootloader & Hot Swap | 不可变静态外壳托管根上下文工具与 LLM 适配器 + 无状态内核原子热切与 <200ms 回滚 |
| **原型沙盘** | Prototype Preview | 展示目标成果的多模态可交互原件（经安全只读 `/preview` 内嵌渲染），支持切换版本与定稿 |
| **蓝图 / 草稿本** | Blueprint / Scratchpad | 草稿本缓冲未定型想法；定稿蓝图按「形状·图景·功能」三面正向锁死复杂工程目标 |
| **双轨工单** | Dual-Track Tickets | **轻量快单**（`quick`，1 步直派中小改造）+ **蓝图工单**（`dispatch`，大工程零转述机械装配） |
| **项目时间轴** | Project Timeline (`timeline.jsonl`) | 单工程唯一追加式事件脊柱，承载草稿、决策、跨代理 `wb_sync`、工单动态与验收教训 |
| **任务看板** | Task Board | 四列现算看板（待派 `Backlog` / 施工中 `In Progress` / 待验收 `In Review` / 已完成 `Done`） |
| **实时事件流** | Activity Stream | 直接投影自当前工程 `timeline.jsonl` 与 SSE 的透明动态窗 |
| **实时干预** | Direct Intervene | 在看板选中工单插话：经统一 `/tool` 先写 `[用户追加 | 时间]` 入 `ticket.md`，再 `steer` 推执行会话 |
| **持久 Python 运行时** | Persistent Python Runtime | 吸收 `Mei` 范式的单工具 `wb_python`：变量跨轮持久、`show_image` 看图、16 KiB 自动溢写 |
| **自组装零件插槽** | Self-Assembling Part Slots | 零件挂载时直接把工具、状态切片、HTTP 路由与宿主钩子长进活插件，停用即 0 残留注销 |

---

## 二、注意力预算与三层显隐铁律（绝不塞满桌面）

| 注意力层级 | 包含内容 | 桌面呈现纪律 |
|---|---|---|
| **Tier 0 · 后台静默层** | 按工程分核路由、跨代理 `wb_sync` 尾挂、Worktree 准备与安全合入、一刀切防误杀拦截、内核安全热切 | **桌面 0 按钮、0 徽标、0 像素占用**。全由引擎静默完成，仅记入事件流。 |
| **Tier 1 · 桌面唯一常驻点** | 右下角半透明 `🦾 外骨骼` 小胶囊 | **原生 DSH 顶栏、侧栏、输入框零侵入、零新增按钮**；未呼出浮窗时与未装插件 100% 一致。 |
| **Tier 2 · 动态按需呈递层** | 抽屉核心 4 块（原型沙盘 / 蓝图与草稿本 / 任务看板 / 实时事件流）+ 第三方面板 + 原生「设置 → 外骨骼工作台」 | Overlay 挂载即连 SSE 并跟随当前工程；主控调 `wb_surface` 立刻避让摆窗，话题结束自动收起未「📌 钉住」的临时浮窗。 |

---

## 三、向 DSH 原生能力做减法：宿主 vs. 工作台精确边界

经过对 DSH `app.asar`（338 个 `@deepseek-ai/*` 原生包）的实核与真机全链路推演，确立一条总原则：**凡是 DSH 原生已经做得很好的基础能力，工作台一律退让复用，绝不重复造第二宿主导致双轨冲突。**

| 能力领域 | DSH 原生已有能力（直接复用，不重造） | 工作台真正不可替代的职责（只做这部分） |
|---|---|---|
| **时间上下文** | `dsh-time-context`（每轮尾部原生报时与间隔） | `temporal-pulse` **去掉重复报时**；挂 DSH 原生 `tools/post-execute`（`additionalContexts`），**仅在有新 `wb_sync` 跨代理消息时尾挂 2 行增量，平时 0 字节** |
| **上下文压缩与长对话** | `dsh-compaction-basic` + `dsh-token-meter`（原生原地压缩，不断裂聊天窗） | 彻底删除冗余 `session-rotation`，交由 `dsh-compaction-basic` 与 `session-orchestrator` 按需从磁盘真值恢复，并支持 `reuseFrom` 槽位锚定热复用 |
| **防死循环与输出溢写** | `dsh-repeat-tool-reminder` + `dsh-spill-policy` | `execution-guard` **去掉重复计数与步数熔断**，只守真实宿主审批拦截杀进程、QA 禁读源码防火墙与写前真语法检查（`ELECTRON_RUN_AS_NODE=1`）；`worktree-isolation` 专注隔离与先合后结 |
| **多代理编排与权限** | `sessionController`、`tools.restrict`、`systemPrompt.section`、`ctx.llm.registerAdapter` | 角色边界树（含禁 Worker/QA 弹窗打扰人类）、双轨工单（`quick` + `dispatch`）、Worktree 先验后合、黑盒 QA 验收门禁、免 API 外部 CLI 路由与 MCP 反哺 |
| **桌面呈现与个人外骨** | `shell.overlay`、`settings.section`、`webServer` | 4 块真数据浮窗 + 实时干预 + 虚拟光标、单文件热收录（`dropin-parts`）、持久 Python（`wb_python`）、纯文本可检索知识库（`wb_vault`） |

---

## 四、总体架构：按工程分核 + 零件自组装插槽

### 1. 废除全局单例 `activeWorkspaceDir`：按工程分核（Per-Workspace Kernel）

> **修正的真机隐患**：旧版 `loader/index.js` 全桌面共用 1 个全局 `activeWorkspaceDir` 和 1 个内核实例，多工程并行会串台，且 Worker 在 `.worktrees/<id>` 触发 `agent/created` 时会反向劫持主工作区。

- **按工程分核**：`loader/index.js` 维护 `workspaceKernels: Map<mainWorkspaceDir, Kernel>` 与 `sessionToWorkspace: Map<sessionId, mainWorkspaceDir>`。
- **Worktree 永不劫持主工程**：`session-orchestrator` 拉起隔离 Worker 前预先登记 `pendingSpawnContext = { roleId, mainWorkspaceDir }`；即使 Worker 的 `cwd` 是 `.worktrees/T-0002`，其所有 `wb_submit` / `wb_sync` / 看板事件仍归属主工程，绝不覆写任何工作区路径。
- **桌面浮窗严格跟随当前会话**：前端按当前 DSH 会话请求 `/api/workbench-v2/state?sessionId=...`（或 `workspaceDir=...`），切哪个工程就看哪个工程的真实蓝图、工单、预览与事件流。

### 2. 零件自组装生命周期插槽（消灭「单测全绿、宿主 0 调用」的孤岛）

> **修正的真机隐患**：旧版 `core/contracts.ts` 只定义了 Provider 注册口（只画了插头），没定义宿主消费口（没画插座），导致 `worktree-isolation`、`knowledge-vault`、`temporal-pulse` 等成为 0 调用孤岛；同时 `core/entry.ts` 硬编码 `/state` 漏掉了 `tickets`/`blueprint`/`previews`。

底板（`core/contracts.ts` + `loader/index.js`）一次性桥接以下 **5 个通用宿主插槽**，每个零件挂载时自己长进活插件、停用时随 `AbortSignal` 干净退场（零手工胶水）：

```ts
export interface WorkbenchChassis {
  readonly signal: AbortSignal;
  readonly timeline: TimelineReaderWriter;

  // 既有声明面（工具 / 面板 / 角色 / 外部驱动 / 隔离 / 知识）
  registerTool: (tool: WorkbenchToolDef) => void;
  registerPanel: (panel: PanelProvider) => void;
  registerRole: (role: RoleProvider) => void;
  registerRuntime?: (driver: AgentRuntimeDriver) => void;
  registerIsolation: (driver: IsolationDriver) => void;
  registerKnowledge: (source: KnowledgeSource) => void;

  // 新增自组装生命期插槽（让能力直接长在活 DSH 插件上）
  contributeState: (key: string, provider: () => unknown) => void;
  registerRoute: (suffix: string, handler: (req: any, res: any) => unknown) => void;
  registerRoleToolGrant?: (grant: RoleToolGrant) => void;
  unregisterRoleToolGrant?: (grantId: string) => void;
  getRoleToolGrants?: () => RoleToolGrant[];
  onToolResult: (hook: (ctx: { sessionId: string; toolName: string; role?: string }) => string | null) => void;
  onPrepareWorker: (hook: (ctx: { ticketId: string; role: RoleProvider; mainWorkspaceDir: string }) => Promise<{ workDir: string; cleanup?: () => Promise<void>; merge?: () => Promise<{ ok: boolean; conflict?: string }> } | null>) => void;
  emit: (event: string, payload: unknown) => void;
  on: (event: string, listener: (payload: unknown) => void) => () => void;
}
```

- **`blueprint-board`** 挂载即通过 `contributeState("tickets" / "blueprint" / "previews", ...)` 自报磁盘真值，并通过 `registerRoute("/preview", ...)` 提供安全只读的本地沙盘静态流（仅允许工程内已登记的预览文件，防目录穿越）。
- **`knowledge-vault`** 挂载即注册原生工具 `wb_vault`（`search` + `write`），装上即查 `USER.md` / `wiki/*.md` / 本地科研资料 FTS5，停用即注销。
- **`temporal-pulse`** 挂载即通过 `onToolResult` 接入 DSH 原生 `tools/post-execute`（`additionalContexts`），只在有未读 `wb_sync` 时附带 2 行增量同步。
- **`worktree-isolation`** 挂载即通过 `onPrepareWorker` 接入 `session-orchestrator` 的 Worker 派发与 QA 通过后的安全合入。
- **彻底删除 `tools/ui-harness/` 假世界**：不再维护独立模拟后端；运行中的真实 DSH 插件（`~/.dsh/workbench-v2/runtime-endpoint.json`）+ 内核 `<100ms` 原子热切就是唯一开发与验收环境。

### 3. 架构拓扑与目录边界

```mermaid
flowchart LR
    subgraph UI["1. DSH 原生叠层（shell.overlay + settings.section）"]
        Chat["原生对话区（按会话归属主工程）"]
        Overlay["右下角抽屉 + 4 块真数据浮窗 + 语义锚点光标\n挂载即连 SSE · 实时干预走 /tool"]
    end

    subgraph Boot["2. 不可变外壳 + 按工程分核热切引擎"]
        Shell["静态外壳 loader/index.js\n根上下文工具 & LLM 适配 · 按工程分核 · 64ms 回滚"]
        Kernel["无状态工程内核 dist/releases/vN/kernel.mjs\n自组装插槽 + 零横向耦合零件箱"]
        Truth[("磁盘唯一真值\n.workbench/blueprint.json + timeline.jsonl\n+ .workbench/tickets/ + 纯文本知识库")]
    end

    subgraph Agents["3. 能力封闭的 4 大核心角色协作"]
        Coord["主控路由 coordinator（DSH 原生或免 API 外部 CLI）\nwb_ticket(quick/dispatch) / wb_plan / wb_surface / wb_sync / wb_vault"]
        Work["并行执行代理 Worker（worker.dev / worker.research）\n槽位隔离 worktree(.worktrees/slot-N) + reuseFrom 热复用 · 出口 wb_submit"]
        QA["黑盒 QA 验收代理 qa.blackbox\n禁读源码 · 验 worktree/候选真产物 + 判滑坡缺口 + 写 wb_vault · 出口 wb_review"]
    end

    UI <-->|"真值 /state + /preview + /tool + 全量 SSE"| Shell
    Shell ==>|"active.json 原子热切"| Kernel
    Kernel <--> Truth
    Coord <-->|"原生或 MCP 桥"| Shell
    Shell ==>|"1 步快单 / 零转述蓝图单"| Work
    Work ==>|"wb_submit → in-review/"| QA
    QA ==>|"pass → 干跑无冲突合入主仓"| Truth
```

---

## 五、双轨派单与 Worktree「先验后合」防撞协议

### 1. 双轨派单：消除小中任务的能量倒挂

| 轨道 | 入口 | 适用场景 | 流程与约束 |
|---|---|---|---|
| **轻量快单（Quick Track）** | `wb_ticket({ action: "quick", title, goal, roleId, verifyHint?, reuseFrom? })` | 80% 日常中小改动、修 Bug、单模块脚本/数据分析 | **1 步直派**，无需先走 `draft → preview → approve → commit` 四道仪式；直接落盘 `.workbench/tickets/backlog/<id>/` 并按槽位并发调度（支持 `reuseFrom` 复用热上下文 Worker） |
| **大工程蓝图单（Blueprint Track）** | `wb_plan(draft → preview → commit)` + `wb_ticket({ action: "dispatch", nodeId, roleId, reuseFrom? })` | 复杂多模块工程、界面重构、需要人类先拍板视觉原型 | 锁死「形状 / 图景 / 功能」三面正向边界 + 定稿原型直链，引擎从磁盘零转述机械装配进工单 |

> **关键分权**：无论哪种轨道，主控只锁**外部可观测目标与边界（What）**，不替现场 Worker 瞎写内部实现（How）；Worker 发现前提不合理可通过 `wb_sync` 反提案。

### 2. Worktree 隔离与真机黑盒 QA 的「先验后合」协议

彻底解决「Worker 改在 worktree 里，QA 到底验旧代码还是污染主仓」及「并行单合入冲突」两大物理悖论：

1. **普通代码工程（95% 场景）**：
   - 并行 Worker 各自在槽位锚定工作区 `.worktrees/slot-<N>` 施工（支持 `reuseFrom` 重挂载复用热 Worker 上下文），并在 `usage-guide.md` 中写明**该 worktree 下的真实启动/运行验证入口**；
   - 黑盒 QA 直接对着该 worktree 的真实运行产物验真（**既测到最新改动，又 0 污染主仓**），对照蓝图核查是否滑坡降级及缺口，并将跨单经验写入 `wb_vault`；
   - QA 判 `pass` 后，`blackbox-qa` 通过 `onFinalizeTicket` 先同步执行串行合入锁 + `git merge --no-commit --no-ff` **干跑冲突检测**：
     - **无冲突** → 原子提交合入主仓并清理 `.worktrees/slot-<N>`，确认合入成功后再归档 `.workbench/tickets/done/<id>/`（并唤醒队列下一单）；
     - **有冲突** → 立即 `git merge --abort` 回退主仓保持 100% 干净，保留现场与 `in-review/<id>/` 状态并在时间轴记录冲突清单推回主控处理。
2. **自举修改工作台自身 / DSH 插件（高敏场景）**：
   - Worker 在 `.worktrees/<ticketId>` 修改源码并运行完整测试与构建校验（**正式移除旧版 `candidate-<id>` 双内核共驻机制**，避免双内核状态分裂与孤儿实例）；
   - 黑盒 QA 验收通过且主仓干跑无冲突后，原子合入主仓并重建单一 `dist/kernel.mjs`（若活体加载异常，64ms 内自动回滚 `prev`）。

---

## 六、极简工具面与前端 4 块真数据浮窗

### 1. 工具面（严格按零件开关动态注册/注销，0 残留）

| 工具名 | 所属零件 | 可见角色 | 职责 |
|---|---|---|---|
| `wb_surface` | `overlay-drawer` | 主控 | 语义呈递/聚焦/钉住/收起浮窗；按真实 SSE 客户端数诚实回报 `rendered: true/false` |
| `wb_plan` | `blueprint-board` | 主控 | 大工程设计真值：`draft`（草稿本）、`commit`（三面定稿蓝图）、`preview`（原型版本登记与定稿） |
| `wb_ticket` | `blueprint-board` | 主控 | `quick`（1 步轻量快单）、`dispatch`（蓝图零转述派单）、`start`、`rework`、`intervene`（实时干预）、`snapshot` |
| `wb_sync` | `temporal-pulse` | 主控 / 执行 / QA | 定向（`@coordinator` / `@qa` / `@worker.<role>` / `@T-xxxx` / `@human`）或 `@all` 广播，支持 `ticketId`/`urgent`/`needDecision`/`options`，空闲自动唤醒、忙碌退避 `<sync-pulse>` |
| `wb_vault` | `knowledge-vault` | 主控 / 执行 / QA | 双账本纯文本知识库（长期 `USER.md`/`wiki`/按工作区隔离的 `journal.jsonl` + `mtime` 增量 FTS5 自动重建 + `ttlHours` 短期临时便签） |
| `wb_submit` | `blueprint-board` | 执行 | 执行代理唯一交卷出口：写黑盒 `usage-guide.md` 移入 `in-review/` 并懒唤醒 QA |
| `wb_review` | `blackbox-qa` | QA | QA 唯一验收出口：2 行机读头 + 完整黑盒体验长文（硬拦 `missingBlocks` / 自建考场 / 替身签 `pass`） |
| `wb_python` | `python-runtime` | 执行 / 主控 | `Mei` 范式持久 Python 3（跨轮留变量、`show_image` 看图、>16 KiB 自动溢写） |

### 2. 前端 4 块浮窗、沙盘安全探针与全息光标编队

1. **挂载即连 SSE + 全量事件监听**：`Overlay` 挂载时立即建立 `EventSource(/events)` 并监听真实状态事件（`surface.changed`、`agent.cursor`、`agent.sync`、`ticket.intervene`、`qa.reviewed`、`mobile.updated`、`session.bound`、`session.spawned`、`session.failed`；**已正式移除 `ticket.draft.field` 假打字动画**），确保主控调 `wb_surface` 无需先点胶囊即可即时弹窗、`rendered: true`。
2. **4 块浮窗直连磁盘真值（0 空壳）与纯净 `/preview` 同源沙盘**：
   - **原型沙盘**：读取 `state.previews` 版本列表，支持版本切换 + 真同源内嵌 `<iframe src="/api/workbench-v2/preview?...">`（含 `<video>` `.mp4` `206` Range 流式播放）；`/preview` 仅拦截 `.env` / `.git` / `.workbench` 敏感路径与目录穿越（`403`），不注入 `CSP: sandbox` 或额外探针脚本，原生支持 ES Modules、`localStorage` 与 iframe 内虚拟光标落点；本地桥接路由保持回环 + 同源校验，取消 `X-Workbench-*` 前置自定义 Header 门槛；
   - **蓝图与草稿本**：读取 `state.blueprint.nodes`（展示三面原文）与 `state.blueprint.scratchpad`；
   - **任务看板**：读取 `state.tickets` 四列真值（支持 `RoleProvider.skipQa` / `skipQa: true` 免 QA 快速结单直入 `done/`），点选工单后点「发送」直接调真实 `POST /api/workbench-v2/tool`（`wb_ticket.intervene`），同步写 `ticket.md` 并 `steer` 在跑的 Worker；
   - **实时事件流**：首次打开即加载 `state.timelineTail`，随后实时追加 SSE 推送事件。
3. **真实语义 DOM 锚点与半圆扇形防叠编队**：所有浮窗容器、看板四列、工单卡片均挂 `data-cursor-anchor="..."`，多把光标间距 `< 28px` 时由 `applyCursorFlocking` 自动按半圆扇形展开（保留原始锚框边界），不再重叠堆积。

---

## 七、六条硬红线与生态热插拔扩展（含 3 条真底线）

1. **【真底线 1】一刀切防误杀用户软件红线（`execution-guard` + `external-router` 双重物理生效）**：任何代理（含主控与外部 CLI）执行 `Stop-Process / taskkill / tskill / kill / pkill / killall / wmic process delete` 一律物理拦截，**必须上报人类本人当场确认**；在外部 `agy` CLI 侧同步由 `permissions.deny`（优先级 `Deny > Ask > Allow`）强制兜底。
2. **【真底线 2】保护人类注意力（`role-confinement`）**：Worker 与 QA 物理拔掉 `ask_user_question` / `ask_user` / `ask_question` / `user_questions`；遇缺工具或阻塞只向主控上报。
3. **【真底线 3】黑盒 QA 零放水铁律（`blackbox-qa`）**：① 考生不得自建考场；② 替身环境永不签发最终 `pass`（未真机验真项必写 `missingBlocks`）；③ 实测出现静默丢失或并发孤儿资源一律禁判 `pass`。
4. **跨会话 `steer` 推单 + 跨进程锁（`session-orchestrator`）**：默认 `steer` 插入投递（空闲回退 `queue`），`send` 成功后才落账去重，写 `sessions.json` 必须持 `.lock` 并兼容 Windows `EPERM`；同时保留按角色实时峰谷工单闸门与跨谷无损续跑。
5. **运行期零编译热长零件（`dropin-parts`）**：往 `.workbench/parts/`（或全局 `~/.dsh/workbench-v2/parts/`）放单文件 `.mjs/.ts` 或带 `# @wb-part` 声明头的 `.py`，零编译热升格为原生工具/角色/路由并入「设置 → 外骨骼工作台」逐件开关。
6. **免海外 API 门槛的通用 ACP 外部路由插槽（`external-router`，USB-C 标准直连）**：
   - **放弃脆弱的私有 CLI 纯文本 `stream-json` 转发**，原地升级为约 **250 行零外部依赖的标准 JSON-RPC 2.0 ACP Client 插槽**（已实测本机官方 `agy.exe acp --stdio` 可用，同时天然通吃 `gemini --acp`、`qwen --acp`、`opencode acp`、`claude-agent-acp`、`codex-acp` 等全部支持 ACP 的订阅/本地 CLI）：
     - **零第三方 OAuth 插件、零凭据接触**：只经本地 `stdio` 拉起用户本机已登录的官方 CLI，工作台源码完全透明且碰不到账号 Cookie/Token；
     - **能力自协商 + 真多模态贴图**：`initialize` 握手读取 `promptCapabilities.image`，向 DSH 声明 `inputModalities: ["text", "image"]`，经标准 ACP `image` ContentBlock 无损传图（根治「当前模型不支持图片」）；
     - **真白盒实时思维链与工具进度**：监听 `session/update`，把 `agent_thought_chunk` 与 `tool_call` / `tool_call_update`（搜索/读文件/调 MCP）实时流式映射到 DSH 原生 `reasoning` 折叠块，告别黑盒干等；
     - **原生审批透传 + 精准中断**：监听 `session/request_permission` 对接 DSH 原生 `user-approval`（`approval/request`）内联弹窗卡片（杀进程类高危命令必须经人类点允许），DSH 点击停止联动发送 `session/cancel`；
     - **零配置动态注入工作台 MCP**：通过 ACP `session/new` 原生自带的 `mcpServers` 字段在建会话时按需注入 `dsh-workbench-v2`（[mcp-bridge.mjs](../scripts/mcp-bridge.mjs)）；`mcp-bridge.mjs` 从 `/state` 动态读取 `state.tools` 与 `state.roles`（支持 `extends` 继承与 `.workbench/parts/*` 热插拔自定义工具），**不再修改用户全局 `~/.gemini/config/mcp_config.json` 或 `~/.gemini/antigravity-cli/settings.json`**；
   - **已核实 `app.asar` 的 DSH 挂载点校正**：DSH 的 `ctx.agents` 仅支持单一 `AgentFactory`（由 `dsh-agent-loop` 独占），不能强占 `ctx.agents`（否则会破坏原生 Flash Max Worker/QA）；正确共存挂载点仍是绑定到常驻根上下文的 `ctx.root.get("llm").registerAdapter(...)`，**并且不向 `dsh-agent-loop` 吐 DSH `tool-call` 块**（把 ACP 内部工具过程映射为只读 `reasoning` 流展示，避免 DSH 抢跑外部工具）；
   - **消息与角色边界**：严格按 DSH `source.kind` 过滤 `dsh-time-context` 等系统块，只放行人类正文与工作台高价值终态回执；显式绑定工程主控时可选只读源码防主控越俎代庖。

### 生态扩展：`dropin-parts` 标准单文件热插拔伴侣零件与开放自描述协议

内核 `remote-commander` 保持纯文本远控、`/remote/command`、`/remote/ui`、`dsh-im`、开放 Webhook（支持公网及局域网/私网地址），并新增 **`GET /remote/skill.md`**（`?token=` / Bearer / 回环免密）、**Streamable HTTP `POST /remote/mcp`** 与桌面 UI **「📋 复制 AI 接入引导卡」** 极简自描述协议；无线局域网伴侣网关与外勤副屏能力通过随仓提供的标准单文件零件 [`examples/parts/mobile-companion.mjs`](../examples/parts/mobile-companion.mjs) 按需或零点击热插拔：

- **生态扩展 · 无线伴侣零件**（`examples/parts/mobile-companion.mjs`）：支持点击安装或首次访问 `/remote/mobile/*` **零点击懒挂载**（`ensureCompanionMounted`），热挂载**多工作区共享 `:8952` 多租户网关**（`EADDRINUSE` 自动顺延 `8955..8962 -> 0` 并暴露 `lanFallbackFrom`、`GET /remote/ping` 报告 `workspaceCount`、`POST /remote/mobile/{poll,result,artifact}`）、**对 `builtin: true` 核心角色（`coordinator` / `worker.*` / `qa.blackbox`）动态放行的 `wb_mobile` 工具**（`registerPreview: true` 自动透传 `includeScreenshot: true`）与 `skipQa: true` 的 `worker.errand` 角色，兼容任意无线移动伴侣客户端（如 `ShellMind` 等）。同时内置 **`:8953` + UDP `:8954`（`DSH_EXOSKELETON_FIND_HUB`）+ RFC 6762/6763 mDNS `_dsh-exoskeleton._tcp.local.` 免防火墙自动发现与反向伴侣协议**（`POST /remote/mobile/discover` 统一返回 `{ found, phoneHost, pairError, devices }`，支持 Tailscale `100.64.0.0/10`、真实子网掩码广播与 ADB `127.0.0.1:18953`；配对吸收 `/companion/manifest` 并在 `/state`、`wb_remote(guide)` 与 `wb_orchestrator(status)` 透出 `companionSummary`）；`/remote/state` 暴露真实局域网 `lanMobileUiUrl`，前端内置纯 ES5 ISO 18004 SVG 二维码（`37-a-qr-svg.js`）；`remote-commander` 原生支持 `急单：xxx`（豁免峰谷限流）、`草稿：xxx`（直落蓝图草稿本）与 `GET /remote/state?sinceSeq=<n>` 增量事件流。
- **双账本 `wb_vault`、KV Cache 零锁死与强模型慢回合通道**：`knowledge-vault` 支持 `ttlHours` 短期便签（不污染冻结 `USER.md`）、`mtime` 增量 FTS5 自动重建与按工作区隔离的 `qa.reviewed` 教训；`loader/index.js` 首轮预热竞态不再永久锁死 `""` 空缓存；`session-orchestrator` 默认并发 `maxConcurrentWorkers: 4`、`turnTimeoutMs` 与 `spawnTimeoutMs`（15s）解耦，并支持 ACP `driver.stop()` 与全宿主多工作区空闲静默重启；前端在场光标叠加 `Micro-drift` 与双向能量光束脉冲。
- **透明动作表盘与确定性终态回执（`core/session-activity.ts` + `turn-receipt.ts` + `slot-recycle.ts`）**：
  - **`SessionActivityTracker`（`core/session-activity.ts`）**：结合工具起止钩子与宿主 `getHostSessionTurnState` 实时投影 `/state.sessionActivity` 并广播 `session.activity` SSE；当执行代理停轮却未调用 `wb_submit` 且无待裁决提问时，标出 `turnState: "idle_unsubmitted"`（星图/气泡亮起 `⏸️ 已停轮次·未交单`）。
  - **确定性终态回执（`coordinator-wake.ts` + `parts/session-orchestrator/turn-receipt.ts`）**：不加超时断头台；Worker 失败时 `wakeCoordinatorOnSessionFailure` 发射 `session.failed` 并真实唤醒主控，`checkWorkerUnsubmittedIdle` 核对 4 项确定性事实后唤醒主控。
  - **单槽位保留 Worktree 重拉（`parts/session-orchestrator/slot-recycle.ts`）**：`POST /api/workbench-v2/sessions/recycle` 与 `wb_orchestrator(action="recycle")` 中止卡住的执行/QA 会话（拒绝 `coordinator`），完整保留隔离工作区及未提交改动，并把 `git status`/`diff --stat` 注入新会话原地续跑。
- **双向协作对话总线（`DialogueRouter` + `/api/workbench-v2/dialogue`）**：
  - **HTTP 气泡通道**：`session-orchestrator` 注册精确路由 `GET /api/workbench-v2/dialogue`（按 `target`/`ticketId`/`limit` 过滤历史对话）与 `POST /api/workbench-v2/dialogue`（写 `timeline.jsonl` `dialogue.chat` 并广播 `agent.sync`），支撑前端 `34-role-chat.js` 点击编队星图节点、虚拟光标或工单即开 **`💬 双向对话`** 气泡窗。
  - **主动寻址与忙闲自适应（`dialogue-router.ts`）**：支持 `@coordinator`、`@qa`、`@worker.<role>`、`@T-xxxx`、`@human`、`@all` 寻址；目标空闲时通过 `driver.send` 自动唤醒（必要时按角色拉起会话）并将 `res.reply` 自动捕获为 `dialogue.reply` 回传气泡；忙碌时默认不打断（转 `<sync-pulse>` 尾部增量送达），传入 `urgent: true` 或人类发话则立即 `steer` 推送（失败回退 `queue`）。
  - **4 轮防乒乓熔断器**：`DialogueRouter` 对同一对代理与主题/工单作用域限制最多连续 `MAX_CONSECUTIVE_HOPS = 4` 轮自动互醒（10 分钟窗口），超限后发射 `dialogue.circuit_breaker` 事件交回主控/人类接管（人类发言或工单流转时重置计数）。
  - **`needDecision` → `questions.json` 裁决回流桥**：`wb_sync(needDecision: true, options?)` 触发 `blueprint-board` 的 `handleSyncQuestionEvent` 自动调用 `deferQuestion` 写入 `questions.json` 待裁决队列；当人类或主控调用 `resolve_question` 后，`session-orchestrator` 通过 `handleQuestionResolved` → `dialogue.pushQuestionResolution` 自动把裁决结果推回原工单对应的 Worker。
- **角色级实时峰谷工单闸门与非自锁热切**：`session-orchestrator` 按角色模型计价属性实时抓取 DeepSeek 峰谷时段与当年法定节假日（`new-only` / `checkpoint` 两档），仅拦分时计价 Worker，ACP 主控/QA 不受阻且支持看板「⚡ 急单」豁免；`loader/bootloader.js` 对 `wb_reload` 免计入 `inFlight` 并发计数，消除 `wb_reload(hot)` 触发 `swapTo() -> drainInFlight()` 时的自等待死锁。

---

## 八、实机收敛现状与演进路线（16 个零耦合核心零件 + 开放热插拔底座）

已完成按工程分核、自组装插槽、减法瘦身（保留 **16 个零耦合正交核心零件**）与通用 ACP/MCP 互联实机收敛，当前真机闭环状态如下：

### 第 1 阶段（已收敛）：按工程分核 + 删假世界 + 桌面 4 块浮窗与干预闭环
1. 已删除 `tools/ui-harness/` 假后端，运行中的真实 DSH 插件（`~/.dsh/workbench-v2/runtime-endpoint.json`）即唯一开发验收真值；
2. `loader/index.js` 按工程分核（`workspaceKernels` + `sessionToWorkspace` + 禁止 Worktree Worker 劫持主工程）；
3. `core/contracts.ts` + `overlay-drawer` 提供 `contributeState` & `registerRoute` 自组装插槽，`blueprint-board` 自报 `tickets` / `blueprint` / `previews` 并挂纯净同源 `/preview` 沙盘；
4. 前端停靠坞挂载即连 SSE 并监听全事件，4 块浮窗直连磁盘真值，实时干预直走 `/tool`（同步 `steer` Worker）并补齐 `data-cursor-anchor` 与半圆扇形防叠编队。

### 第 2 阶段（已收敛）：16 个正交核心零件 + 动态权限放行 + 开放自描述跨端底座
1. 稳定保持 **16 个零耦合核心零件**（`worktree-isolation`、`python-runtime`、`knowledge-vault`、`temporal-pulse`、`role-confinement`、`blueprint-board`、`blackbox-qa`、`session-orchestrator`、`dropin-parts`、`execution-guard`、`overlay-drawer`、`virtual-cursors`、`external-router`、`client-bridge`、`host-reloader`、`remote-commander`），非测试源码均 `<= 350` 行；
2. `role-confinement` + `kernel` + `dropin-parts` 提供零硬编码通用 `RoleToolGrant` 授权插槽（`chassis.registerRoleToolGrant` / `DropinModule.roleToolGrants` / `config.roleToolGrants`），支持精确工具名与尾部 `*` 前缀模式（`tools.deny` 红线永远不可绕过），并对 `builtin: true` 核心角色及未自定 `tools.allow` 的继承派生角色通过 `matchingRegisteredTools` 自动放行热插拔工具（如 `wb_mobile`），同步打通 `loader/host-bridge.js`、`scripts/mcp-bridge.mjs` 与 `remote-commander/self-describe.ts`；
3. `remote-commander` + `examples/parts/mobile-companion.mjs` 落成开放自描述跨端闭环：`GET /remote/skill.md`、Streamable HTTP `POST /remote/mcp`、「📋 复制 AI 接入引导卡」、`/remote/mobile/*` 零点击懒挂载、`:8952 -> 8955..8962 -> 0` 顺延、UDP `:8954` + mDNS `_dsh-exoskeleton._tcp.local.`、`:8953` 反向伴侣中继、`manifest` + `companionSummary`、`includeScreenshot: true` 实拍直达沙盘、`lanMobileUiUrl` 与纯 ES5 SVG 二维码（`37-a-qr-svg.js`）。

### 第 3 阶段（已收敛）：通用 ACP Client 插槽与全宿主静默重启自愈
1. `parts/external-router/` 为零依赖标准 JSON-RPC 2.0 ACP Client（支持 `initialize` 图像模态协商、`session/new.mcpServers` 零污染注入、`acp-models.json`、`session/update` 白盒思考/工具流、`session/request_permission` 原生审批卡片与 `driver.stop()` 中断）；
2. `parts/host-reloader/` 支持内核/前端 `0.1s` 原地热换芯与 Windows 全宿主双空闲静默重启接回，配合 `node scripts/wb.mjs doctor` 14 项焊点自检。

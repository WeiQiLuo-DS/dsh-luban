# dsh-workbench-v2

<p>
  <a href="README.md"><strong>简体中文</strong></a> ·
  <a href="README.en.md">English</a> ·
  <a href="parts-manifest.json">机读零件清单 (parts-manifest.json)</a> ·
  <a href="docs/blueprint.md">架构摘要</a>
</p>

> **面向 DeepSeek Harness（DSH）的开源多 Agent 协作工作台插件。**
> 日常聊天零打扰；遇到需要分工推进的复杂项目，才在桌面按需展开悬浮面板，把活交给分工明确的多代理团队自动协作与黑盒验收。

---

## 一、这是什么？

平时用 AI 聊天窗口做简单问答很顺手，但一旦开始做一个完整项目（写一个多模块软件、整理一套实验数据、做一套带界面的工具），单窗口聊天很快就会变乱：需求聊着聊着忘了、多个改动互相覆盖、AI 改完代码自己说「好了」结果一跑就崩。

**`dsh-workbench-v2`** 是装在 **DeepSeek Harness（DSH）** 里的原生插件（零第三方运行时依赖，仅使用 DSH 自带的 Node 24）。它把这件事拆成了两副面孔：

- **日常小事时**：它在界面上几乎隐形——DSH 原生顶栏、侧栏、输入框 **一个按钮都不加**，只在屏幕右下角留一枚半透明的「抽屉」小胶囊。
- **做复杂大项目时**：工作台把任务交给 **三类分工明确的 AI 角色** 接力完成，并按对话需要自动把相关面板（原型预览、蓝图、任务看板、实时动态）浮在桌面供你随时查看与插话。

---

## 二、先认清工作台里的「三类角色」

理解本插件只需要先记住这三个分工——就像一个小工程团队里的项目经理、工程师和测试员：

| 角色 | 它负责什么 | 它**物理上做不到**什么 |
|---|---|---|
| **主控代理（Coordinator）** | 坐在你对面聊天：帮你把模糊想法理清、记下讨论草稿、定好蓝图、把大工程拆成工单派出去并盯进度。 | **没有修改工程源码的工具**——不能自己偷偷下场乱改代码，必须走工单。 |
| **执行代理（Worker，可并行多个）** | 每人领一张工单干具体活：写代码的代理关在各自的独立目录副本里并行施工，互不覆盖；做科研/数据分析的代理则只用 1 个持久 Python 环境算数据、画图看图。干完写好使用说明提交。 | **摸不到主仓库和其他人的施工目录**，也改不了工作台的进度账本。 |
| **QA 验收代理（QA Reviewer）** | 专门负责「挑刺」：像真实用户一样按使用说明从头到尾操作一遍，写出不限字数的完整体验报告。只要核心流程还有没测到的地方，系统禁止它标「通过」。 | **物理上没有读取源码的权限**——逼它用真用户视角黑盒体验，而不是看一眼代码就糊弄过关。 |

---

## 三、从你的视角看：一次完整使用是什么体验？

### 1. 平时聊天：零打扰
像没装插件一样正常用 DSH 聊天。只有当你点开右下角「抽屉」小胶囊，或者聊到复杂工程时，面板才会按需浮现。

### 2. 聊方案与定稿：草稿本 → 原型 → 蓝图
- **随手记草稿**：讨论刚开始，很多想法还没拍板。主控代理会随手把临时想法记进「草稿本」，既防止聊久了被忘掉，也不会把半成品混进正式设计。
- **看原型、定蓝图**：涉及界面或可视化结果时，先在「原型沙盘」里切换版本看真实效果，满意后由你确认定稿。定稿后的蓝图里，每个模块都用**三条直白描述**锁死目标：
  1. **形状（Form）**：做出来的东西长什么样、挂在哪个模块或接口下、对应哪版定稿原型；
  2. **图景（Scenario）**：真实用户坐下来从头到尾怎么操作、看到什么反馈、如何收尾；
  3. **功能（Capability）**：必须真能完成哪些动作、产生什么真实的数据或状态变化。

### 3. 派单、实时可见与中途插话
- **系统直接装配工单（不靠模型转述）**：主控派单时只需选「哪个蓝图模块 + 交给哪种角色」。还支持先用 `hold: true` 攒进待派池，等人类在看板或对话确认后一键 **▶ 全部开闸（`release`）**，并用 `dependsOn` 声明前置依赖（前序合入 `done/` 后自动解锁启动）。
- **看板实时状态灯与随开随关「工单实时小窗」**：四目录任务看板支持「四列 / 按蓝图分组」切换，并绑定真实工具执行光标动作灯；点击任意工单卡可在当前对话上方原地弹出可拖拽小窗（`实时动态` / `工单正文` / `使用说明` / `验收报告`），按 `Esc` 秒关，无需切换会话。
- **带前缀实时干预**：直接在小窗或看板底栏选择快捷前缀（`用户追加` / `紧急纠偏` / `范围调整` / `验收补充`）或填写自定义前缀，回车即可按 `[前缀 | 时间]` 原文追加进 `ticket.md` 并实时 `steer` 推送给在跑执行代理。

### 4. 黑盒验收、做梦记忆回流与自动推进
- **做梦素材包与教训入库**：执行代理调 `wb_submit` 交卷后，引擎自动将本单追加要求、时间轴决策以及主控会话的人类近期纠偏增量打包推送给常驻 QA；QA 先在隔离区黑盒实测，再把通用避坑写进 `wb_review(lesson)`（自动入库 `wb_vault` FTS5），同时对照定稿蓝图核查是否滑坡。
- **自动唤醒与待人类裁决**：无论 QA 判 `pass`（自动合入主分支、解锁下游 `dependsOn` 工单）还是 `fail`/合入冲突，编排器都会以 `queue` 模式自动向空闲主控发送紧凑三段式回执（结论 / 摘要 / 蓝图与看板全局进度）驱动连续推进；遇到需求歧义则调 `wb_ticket(defer)` 暂存进看板 **🔔 待人类裁决** 条，待人类批复后再继续。
- **会话级冻结记忆保护 KV Cache**：已沉淀进 `wb_vault` 的规则与教训在新会话/新 Worker/QA 启动时一次性冻结装入上下文，长会话中途前缀字节 100% 稳定，保住大模型 KV Cache 命中率。
- **原型沙盘并排对比与一键拍板**：当原型存在多个版本时，沙盘支持「单版 / 对比」双 `<iframe>` 并排预览，确认后点击 **「✓ 拍板定稿」** 即可定稿版本并同步知会主控。

---

## 四、为什么便宜快速的 Flash 模型也能跑得稳？

很多多 Agent 框架必须靠最贵的旗舰模型才能勉强不出错，换上便宜快速的 Flash 级模型就开始漏步、乱改文件、忘记上下文。本工作台用 4 条结构设计解决这个问题：

1. **物理限定工具面，而不是靠长篇提示词「求模型别犯错」**：前面表格里的三角色边界是通过 DSH 底层工具权限物理生效的——主控手里压根没有改源码的按钮，QA 手里压根没有读源码的按钮，越界错误在结构上就发不出来。
2. **三面蓝图 + 机械装配工单**：用「形状 / 图景 / 功能」三个正向维度围死交付物，并由程序直接从磁盘装配给执行代理，把最容易出错的「口头传话」步骤归零。
3. **不破坏缓存的同步脉冲与槽位热复用**：
   - 开局系统设定与个人记忆冻结不动，确保大模型前缀缓存（KV Cache）高命中、省钱且响应快；
   - 多个并行代理之间通过 `wb_sync` 共享一条追加式项目时间轴（`timeline.jsonl`），未读跨代理消息仅在最新一轮工具回执末尾附带轻量 `<sync-pulse>`（静默 0 字节，时钟与上下文压缩直接复用 DSH 原生能力）；
   - 按独立 Worktree 槽位（`.worktrees/slot-<n>`）并行派单并支持在 `config.json` / 设置页配置并发上限（`maxConcurrentWorkers`）；追加相关新功能时，主控可通过 `wb_ticket(..., reuseFrom: "T-0001" | "last")` 把新分支重挂载回原执行代理的同一槽位，保留全部热上下文实现零冷启动续单。
4. **单工具持久 Python（适合科研、化学与数据分析）**：参考 `Mei` 的思路，科研/分析类角色不需要往上下文塞几十个零碎工具，只用 1 个持久 Python 解释器（`wb_python`）：变量与工作目录跨轮保留、代码报错不杀进程、内置 `show_image(path)` 直接把图片喂给多模态模型看、超过 16 KiB 的大日志自动存盘只返回文件路径，永不撑爆上下文。

- **无海外 API 门槛的通用 ACP USB-C 外源路由槽（中文社区专属兼容特色）**：  
  中文社区用户往往难以直接购买海外官方 API，但每个人手里都有不同的现成订阅客户端或支持 ACP（Agent Client Protocol）的本地代理 CLI（如 `agy acp --stdio`、任意自定义 `xxx acp`）。本工作台允许**执行层与黑盒 QA 继续原生跑便宜快速的 DeepSeek Flash（零桥接摩擦）**，而低频高智商的**主控路由层**通过零依赖原生 JSON-RPC 2.0 ACP Client 接入 DSH 原生模型下拉框（`ctx.llm.registerAdapter`）：支持原生图片多模态看图、白盒思考与工具进度流式写入 DSH 折叠区、按会话 `session/new.mcpServers` 零污染动态注入 `wb_*` 工具、以及将 `session/request_permission` 桥接到 DSH 原生审批卡片（并叠加一刀切防误杀红线）。
- **不放水的真机黑盒验收铁律**：  
  ① **考生不得自建考场**（已彻底删除旧模拟后端 `tools/ui-harness/`，只以真实宿主插件作为唯一验证面）；② **替身环境永不签发最终 `pass`**（仅用 Mock 跑通最高算逻辑自检，未在真实宿主/真实下游验真的链路必须显式挂起待真机复核）。

> **真实检验**：本仓库全部 13 个零耦合零件、通用 ACP USB-C 多模态外源路由槽、按工作区隔离内核与四块真实数据浮窗面板，均已在真实 DSH 桌面端与本机 ACP CLI / DeepSeek 宿主上跑通端到端实测。

---

## 五、「一切皆零件」：既能整套用、也能单文件热加、也能只拆走 1 块

受到开源社区「一切皆零件」理念的启发，本仓库没有把所有功能焊死在一个大文件里，而是拆成**「极薄底板 + 13 个零横向耦合的独立零件」**（通过 `npm run check:parts` 门禁硬性保证：`parts/A` 绝不直接引用 `parts/B`）：

- **整装使用 + 人类一键开关**：默认全套开箱即用；打开 DSH 原生 **「设置 → 工作台」** 或右下角抽屉 `⚙ 设置与零件`，人随时可以逐个启停任意零件，关掉的零件会**立刻从 DSH 原生工具表注销（0 工具残留、0 token 消耗）**；
- **单文件扔进即成原生零件（Drop-in）**：想加自己的新能力，不需要改核心代码或重新编译——往 `.workbench/parts/` 扔 1 个 `.mjs`/`.ts` 或带 3 行 `# @wb-part` 声明头的 `.py` 文件（槽内自带 15 行样板），立刻自动成为原生工具并出现在设置页开关；
- **单件拆走**：如果你（或你自己的 AI Agent）只想借用其中的某 1 个能力，直接读根目录 [`parts-manifest.json`](parts-manifest.json)，把对应的那 1 个文件夹拷走就能独立用。

### 13 个标准零件总览

| 零件 ID | 目录 | 做什么用 | 外部环境要求 |
|---|---|---|---|
| `worktree-isolation` | [`parts/worktree-isolation/`](parts/worktree-isolation/) | `git-worktree` / 影子目录 / 共享目录隔离驱动，挂接 `onPrepareWorker` 槽位挂载与 QA `pass` 先合后结（`git merge --no-commit --no-ff` 冲突安全中止） | 无（Git 仓自动启用 worktree） |
| `python-runtime` | [`parts/python-runtime/`](parts/python-runtime/) | 按会话与工作区隔离的持久 Python 运行时（`boot.py`）：变量持久、超时自愈、`show_image` 看图、16 KiB 溢写 | `python`（未装则静默跳过） |
| `knowledge-vault` | [`parts/knowledge-vault/`](parts/knowledge-vault/) | 纯文本记忆（`USER.md` / `wiki/*.md` / `journal.jsonl`）+ Node 24 原生 FTS5 全文检索 + 原生 `wb_vault` 工具 | 无（Node 24 内置 `node:sqlite`） |
| `temporal-pulse` | [`parts/temporal-pulse/`](parts/temporal-pulse/) | 挂接 DSH `tools/post-execute` 按独立会话游标仅在有未读 `wb_sync` 跨代理消息时尾部追加 `<sync-pulse>`（静默 0 字节，时钟交由 DSH 原生 `dsh-time-context`） | 无 |
| `role-confinement` | [`parts/role-confinement/`](parts/role-confinement/) | 4 个中文内置角色 + `extends` 继承树 + DSH `tools.restrict` 正向白名单物理封工具（禁止执行层/QA 直接弹窗打扰人类） | 无 |
| `blueprint-board` | [`parts/blueprint-board/`](parts/blueprint-board/) | 三面蓝图、草稿本、原型版本 + 安全只读 `/preview` 路由、四目录看板、零转述正式派单与一步轻快单（`quick` + `reuseFrom`）、实时干预与 `wb_submit` | 无 |
| `blackbox-qa` | [`parts/blackbox-qa/`](parts/blackbox-qa/) | 常驻黑盒 QA `wb_review` 出口、防替身签 `pass` 硬门禁、蓝图滑坡/缺口核查与教训入库、先合入后归档 `done/` | 无 |
| `session-orchestrator` | [`parts/session-orchestrator/`](parts/session-orchestrator/) | 宿主会话绑定与恢复、槽位锚定并行 Worktree 与 `reuseFrom` 热复用、可配并发上限、事件直驱派单与懒启动黑盒 QA | 无 |
| `dropin-parts` | [`parts/dropin-parts/`](parts/dropin-parts/) | 单文件热收录零件槽：自动监听发现 `.workbench/parts/` 下 `.mjs/.ts` 与带声明头的 `.py`（经 `stdin` 传参）升格为原生工具 | 无（`.py` 需本机 `python`） |
| `execution-guard` | [`parts/execution-guard/`](parts/execution-guard/) | 零官僚机械防线：真实宿主审批卡片拦截杀进程（必报人类）、QA 禁读源码防火墙、写前真语法检查（通用重复提醒交由 DSH 原生 `dsh-repeat-tool-reminder`） | 无 |
| `overlay-drawer` | [`parts/overlay-drawer/`](parts/overlay-drawer/) | `wb_surface` 动态避让摆面板、钉住主权前后端同步、按工作区路由的 DSH `webServer` 桥接与诚实渲染回执 | 无 |
| `virtual-cursors` | [`parts/virtual-cursors/`](parts/virtual-cursors/) | 300px 右下角抽屉、挂即连 SSE、四块真实数据毛玻璃浮窗（含交互式 `<iframe>` 预览、全量工单滚动看板与真实 `/tool` 干预）、语义光标锚点与原生设置页 | 无 |
| `external-router` | [`parts/external-router/`](parts/external-router/) | 零依赖通用 ACP JSON-RPC 2.0 over stdio 外源路由槽（零后台轮询、按会话落盘模型目录 `acp-models.json`）：支持原生看图、白盒思考/工具进度、按会话零污染 MCP 注入与原生审批桥 | 本机已登录对应 ACP CLI（未装则静默跳过） |

---

## 六、架构深览（面向开发者与扩展作者）

```mermaid
flowchart LR
    subgraph UI["1. DSH 原生叠加层（shell.overlay · 零独立页面）"]
        Chat["原生对话区（默认零侵入）"]
        Drawer["右下角抽屉胶囊（按需摆面板 + SVG 虚拟光标）"]
    end

    subgraph Boot["2. 静态保护壳 + 无状态可热切内核"]
        Shell["静态外壳 loader/index.js\n根上下文稳定注册 · 在途排队 · 200ms 崩溃回滚"]
        Kernel["无状态内核 dist/releases/vN/kernel.mjs\n5 大正交接口 + 事件总线 + 13 个独立零件"]
        Truth[("磁盘唯一真值\n.workbench/blueprint.json + timeline.jsonl\n+ .workbench/tickets/ + 个人纯文本")]
    end

    subgraph Agents["3. 物理能力封闭的三角色会话"]
        Coord["主控代理 Coordinator\nwb_surface / wb_plan / wb_ticket / wb_sync"]
        Work["执行代理 Worker × N\n隔离施工或 wb_python · 出口 wb_submit"]
        QA["QA 验收代理 QA Reviewer\n按工程常驻 · 禁读源码 · 出口 wb_review"]
    end

    UI <-->|"JSON + SSE 实时桥"| Kernel
    Shell ==>|"active.json 原子指针"| Kernel
    Kernel <--> Truth
    Coord <-->|"4 原语"| Shell
    Shell ==>|"零转述装配"| Work
    Work ==>|"提交入待验"| QA
    QA ==>|"长文报告回推"| Coord
```

### 1. 为什么用工作台改工作台本身也不会热重载断链？
DSH 插件如果直接热重载，宿主会先卸载旧插件，导致所有工具句柄短暂消失、正在跑的代理报错断链。本插件把运行时拆成两层来根治这个问题：
- **外层静态保护壳（`loader/index.js`）**：只在 DSH 启动时把工具入口注册一次到宿主根上下文（`ctx.root.get("tools")`），内部只做请求转发，平时不需要改动或卸载；
- **内层无状态内核（`dist/releases/v*/kernel.mjs`）**：所有状态都在磁盘（`.workbench/blueprint.json` + `.workbench/timeline.jsonl` + 四目录 `.workbench/tickets/`），内存无不可再生数据。升级工作台本身时，执行代理只在独立 `git-worktree` 里改代码和测试；验证通过后，保护壳等待在途调用归零再原子切换内核指针——如果新版加载异常，**200ms 内自动回滚到上一稳定版 `prev`**，工具一毫秒都不会消失。

### 2. 五大正交开放接口（`core/contracts.ts`）
内置零件与第三方插件完全平等，只围绕 4 个接口扩展：
- **`PanelProvider`**：往抽屉里挂新面板，写明 `whenToShow` 语义即可让主控按需呈递；
- **`RoleProvider`**：定义新角色或用 `extends` 继承已有角色，声明工具范围、知识挂载与隔离方式；
- **`AgentRuntimeDriver`**：统一的代理运行时驱动（内置 `dsh.session`，也可经 `chassis.registerRuntime` 接入 ACP / CLI / 远程代理）；
- **`IsolationDriver`**：接入新的隔离环境（内置 `git-worktree` / `shadow-dir` / `none`，可扩展 Docker / ACP）；
- **`KnowledgeSource`**：接入个人纯文本记忆、本地资料目录 FTS5、外部向量 RAG 或文献库。

### 3. 8 个工作台原生工具速查

| 工具名 | 可见角色 | 用途 |
|---|---|---|
| `wb_surface` | 主控 | 动态呈递、聚焦、钉住、收起面板或读取已注册面板目录 |
| `wb_plan` | 主控 | `draft`（记草稿）、`commit`（定稿入蓝图）、`preview`（管理原型版本，安全 `/preview` 路由直出交互渲染） |
| `wb_ticket` | 主控 | `dispatch`（正式单）、`quick`（一步快单）、`hold`/`dependsOn`、**`release`**（待派开闸）、`start`、`rework`、`intervene`（支持自定义前缀追加与 `steer`）、**`defer` / `resolve_question`**（待人类裁决）、`snapshot` |
| `wb_sync` | 主控 / 执行 / QA | 向共享时间轴写入定向或广播同步脉冲，经 DSH `tools/post-execute` 增量送达（静默 0 字节） |
| `wb_vault` | 主控 / 执行 / QA | `search`（SQLite FTS5 检索纯文本记忆与挂载语料库）、`write`（追加日志并增量重建索引）、`index` |
| `wb_submit` | 执行 | 执行代理唯一交验出口：写黑盒 `usage-guide.md` 并移入 `in-review/` |
| `wb_review` | QA | QA 唯一验收出口：写 2 行机读头 + 完整体验长文（`pass` 触发安全先验后合并并归档 `done/`） |
| `wb_python` | 执行 / 主控 | 持久 Python 3 解释器（跨轮留变量、`show_image` 看图、>16 KiB 自动存盘） |

---

## 七、快速开始

### 方式 1：0 秒体验界面（无需安装任何东西）
直接用浏览器打开仓库里的零依赖单文件交互沙盘：
```text
sandbox/tabletop-v2-sandbox.html
```
可以直接动手试玩右下角抽屉、自由拖拽缩放钉住浮窗、角色工坊、蓝图/草稿本双标签、实时填单与虚拟光标。

### 方式 2：本地构建与全量验证（需 Node.js >= 24）
```bash
npm install
npm run verify
```
约 5–8 秒内自动跑完四步门禁：`tsc --noEmit` 类型检查 → `check:parts` 零横向耦合与行数检查 → `vitest run`（16 个测试套件 / 139 项测试）→ `esbuild` 打包产出 `dist/`、`client/index.js` 与 `parts-manifest.json`。

### 方式 3：作为原生插件挂入 DSH
- **无头命令行试用（不改动你现有 DSH 配置）**：新建一个临时 patch 文件：
  ```yaml
  - insert:
      - id: dsh-workbench-v2
        name: "file:///你的绝对路径/dsh-workbench-v2/loader/index.js"
        inject: [tools]
        config:
          workspaceDir: "你的工作区绝对路径"
  ```
  执行 `dsh --profile headless --patch ./your-patch.yml ...` 即可直接调用全部工作台工具。
- **桌面端 / Web 端安装**：将本仓库作为本地插件装入目标 DSH Profile（如 `dsh plugin --profile <name> add <本仓库路径>`），DSH 会自动读取 [`package.json`](package.json) 与 [`cordis.patch.yml`](cordis.patch.yml)，加载宿主入口 `loader/index.js` 与前端悬浮层 `client/index.js`。

---

## 八、目录一览

```text
dsh-workbench-v2/
├── loader/index.js              # 静态保护壳（根上下文稳定注册 + 原子热切 + 自动回滚）
├── core/                        # 极薄底板（4 大接口契约、timeline.jsonl 脊柱、内核装配与端到端测试）
├── parts/                       # 13 个零横向耦合独立零件（可整装、可开关、可单件拆走）
├── client/index.js              # 构建输出的 DSH 原生 shell.overlay 前端悬浮层
├── parts-manifest.json          # 构建自动生成的机读零件与工具总表
├── scripts/                     # esbuild 打包脚本与零件零耦合门禁检查器
├── sandbox/                     # 零依赖单文件交互原型沙盘
├── cordis.patch.yml             # DSH Cordis 装载声明
└── docs/blueprint.md            # 架构设计摘要
```

---

## 九、灵感与致谢

- **DeepSeek Harness (DSH)**：一切皆插件的 Cordis 宿主架构与原生 `tools.restrict` / `shell.overlay` 能力。
- **[2youg1/sprawling-agents](https://github.com/2youg1/sprawling-agents)（`Mei` & `Sprawling`）**：单工具持久 Python 运行时（`boot.py` / `show_image` / 16 KiB 溢写）、追加式 Ledger 思路与纯文本记忆理念。
- **[mashanglinyu/luanyujia-workbench](https://github.com/mashanglinyu/luanyujia-workbench)**：「一切皆零件」可拆装工作台理念与外壳/热更新分离实践。
- **Sakana AI · Continuous Thought Machines (CTM)**：将时间节拍与跨单元同步引入推理过程的启发。

## License

MIT

# dsh-workbench-v2 架构蓝图（第一性原理极简终版）

> **定位**：面向开源社区的 DSH 多 Agent 协作工作台插件（全新干净工程，不继承旧版 6.8 万行补丁代码）。
> **目标规模**：全栈 TypeScript + `esbuild`，约 **14–16 个核心模块**，总计 **2,500 – 3,800 行**（单文件 ≤ 350 行）。
> **核心理念**：日常轻任务零干扰；复杂工程按需拼装面板；用**物理能力封闭**与**确定性唯一真值**取代堆叠提示词，让便宜快速的 Flash 模型也难以出错；自举修改工作台自身时**永不热重载断链**。

---

## 一、开源零教程术语表（全面采用软件工程通用词）

所有 UI 标签、工具名、文档与错误提示严格禁止自造黑话，新用户见名知意：

| 统一术语（中文） | 统一术语（English） | 一句话含义 |
|---|---|---|
| **面板抽屉 / 自由布局** | Panel Drawer / Overlay Layout | 覆盖在 DSH 原生对话界面之上的透明图层，面板按需拖出/缩放/收起 |
| **主控代理** | Coordinator | 负责讨论方案、维护蓝图、派发工单的对话代理（无直接改工程源码权限） |
| **执行代理** | Worker | 领取单张工单、在独立隔离环境按最小能力面施工的并行代理 |
| **QA 验收代理** | QA Reviewer | 按工程常驻、物理禁读源码的黑盒体验测试代理，输出完整体验长文 |
| **能力封闭** | Capability Confinement | 每个代理仅获工作台授予的最小必要能力，越界动作在工具空间中物理不存在 |
| **静态壳与内核热切** | Bootloader & Hot Swap | ~60 行永不重载外壳托管工具句柄 + 无状态内核原子切流与 200ms 崩溃回滚 |
| **原型沙盘** | Prototype Preview | 展示目标成果的多模态可交互原件，支持「切换版本」与「确认定稿」 |
| **蓝图** | Blueprint | 经用户确认定稿的结构化设计树，按「形状·图景·功能」三面正向锁死交付目标 |
| **草稿本** | Scratchpad | 蓝图面板内的未定型缓冲区（实时投影自项目时间轴 `draft` 事件），定稿一键迁入蓝图 |
| **项目时间轴** | Project Timeline (`timeline.jsonl`) | 单工程唯一追加式事件脊柱，统一承载草稿、决策演化、跨代理同步、转生交接与事件流 |
| **任务看板** | Task Board | 四列状态现算看板（待派 `Backlog` / 施工中 `In Progress` / 待验收 `In Review` / 已完成 `Done`） |
| **实时事件流** | Activity Stream | 直接投影自项目时间轴的代理与引擎实时流式视图 |
| **实时干预窗口** | Direct Intervene | 从看板点选工单发起插话：先机械写入工单追加记录，再向执行会话投递 `steer` |
| **角色与角色工坊** | Role & Role Studio | 支持继承的统一角色树：封装定位、工具白/黑名单、知识挂载、隔离驱动与可选固定步骤 |
| **实时填单与虚拟光标** | Live Drafting & Agent Cursors | 真实事件驱动的活表格逐栏填写与 Figma 式 DOM 锚点虚拟光标，收起即零开销 |
| **持久 Python 运行时** | Persistent Python Runtime | 吸收 `Mei` 范式的单工具执行器：状态跨轮持久、`show_image` 看图、16 KiB 自动溢写文件 |
| **会话转生** | Session Rotation | 切工程、蓝图定稿或上下文达水位时，由磁盘真值冷启新干净会话并原子切换指针 |

---

## 二、注意力预算与三层显隐铁律（绝不塞满桌面）

| 注意力层级 | 包含内容 | 桌面呈现纪律 |
|---|---|---|
| **Tier 0 · 后台静默层** | 启动环境探测、自动会话转生、前置硬检、机械交验、Worktree 合并、尾挂脉冲、内核安全热切 | **桌面 0 按钮、0 徽标、0 像素占用**。全由引擎静默完成，仅记入事件流；绝不给自动化流程配前台按钮。 |
| **Tier 1 · 桌面唯一常驻点** | 右下角半透明「抽屉」小胶囊 | **原生 DSH 顶栏、侧栏、输入框零侵入、零新增按钮**；未拖出面板时，全屏除右下角 1 枚轻胶囊外与未装插件 100% 一致。 |
| **Tier 2 · 动态按需呈递层** | 抽屉核心 4 块（原型沙盘 / 蓝图 / 任务看板 / 事件流）+ 任意第三方插件面板 + 底角 `⚙` 设置 | 由主控按当下思维链与提问语义，实时从已注册面板中挑出最对口的 1–2 块带聚焦参数自动避让摆上台面；话题结束自动收起未「📌 钉住」的临时面板。卡片平时安静一行，悬停/点开才显操作。 |

---

## 三、总体架构、五大正交核心接口与「一切皆零件」目录结构

经第一性原理收敛，系统由 **5 个互不重叠的正交接口**（人看什么 / 谁来干 / 用什么引擎跑 / 在哪隔离干 / 查什么知识）+ **1 套向上开放的标准控制面（HTTP / 可选 MCP 桥）** 构成，内置能力与第三方/外源扩展地位完全平等；同时借鉴社区「**一切皆零件**」理念（参考 `luanyujia-workbench`），将整个仓库物理组织为**「极薄装配底板 + 零横向耦合零件箱」**——既方便本机 Agent 从网上提炼外部思路/源码做成小零件装进来，也让其他用户或外部 Agent 逛到本仓库时**无需安装整套工作台，可按目录精准只拆走某 1 块零件装进自己家工作台**。

### 1. 双向可拆装的零件箱结构（零横向耦合铁律）

```text
dsh-workbench-v2/
├── parts-manifest.json           # 【人+机双可读零件总表】由构建直接从各零件自述声明自动生成
├── loader/index.js               # 【底板 1】永不重载静态外壳（根上下文稳定注册 + 热切 + 200ms 自动回滚）
├── core/                         # 【底板 2】极薄装配底板（5 大接口契约 + timeline.jsonl + 角色工具鉴权）
├── parts/                        # 【标准零件箱】铁律：parts/A 绝不直接 import parts/B，仅经 core/ 通信
│   ├── overlay-drawer/           # 零件 1：DSH 零侵入透明悬浮抽屉 + 动态摆面板 + webServer JSON/SSE/控制面桥
│   ├── virtual-cursors/          # 零件 2：纯 DOM + SVG 语义锚点虚拟光标 + 实时填单 + 多模态预览注册表
│   ├── blueprint-board/          # 零件 3：三面蓝图 + 草稿本投影 + 原型版本 + 四目录任务看板 + 实时干预
│   ├── role-confinement/         # 零件 4：可继承角色树 + tools.restrict 物理能力封闭 + Role Studio
│   ├── worktree-isolation/       # 零件 5：git-worktree / shadow-dir 施工隔离 + 16 KiB 自动溢写捕获
│   ├── python-runtime/           # 零件 6：Mei 范式持久 Python 运行时（boot.py + show_image + 16 KiB 溢写）
│   ├── temporal-pulse/           # 零件 7：CTM 尾挂时间节拍脉冲 + wb_sync 跨代理时间轴同步
│   ├── blackbox-qa/              # 零件 8：按工程常驻黑盒 QA 验收管道 + 完整体验长文报告
│   ├── session-rotation/         # 零件 9：水位/定稿/切工程自动转生流水线
│   ├── knowledge-vault/          # 零件 10：纯文本个人底座（USER.md/wiki/journal）+ Node 24 原生 FTS5 + RAG 桥
│   └── session-orchestrator/     # 零件 11：零配置按 sessionId 自动拉起与绑定三角色 + 内置 dsh.session 驱动
├── scripts/mcp-bridge.mjs        # 【可选外源入口】~50 行通用 MCP stdio 转发器，供任意外部 Agent 接管任意角色
└── sandbox/                      # 零依赖单文件交互沙盘（双击即看）
```

- **一份源头四处直出（零两张皮，无额外说明书）**：每个 `parts/<name>/` 顶部导出极薄的结构化自述对象（`id / name / summary / requires / provides`），同时作为设置页 UI 展示、主控回答「怎么用」的直读源、外部 Agent 拆件指南与运行时就绪条件——代码即说明、永不漂移；`config.json` 支持按需开关零件（关闭则零内存、零 Token 税）。
- **底板零外设依赖 + 正向形制边界**：底板仅依赖宿主 DSH 自带的 Node 24（含内置 `node:sqlite` FTS5，零第三方编译依赖）；需要 Git 或 Python 的能力归独立零件，各自 1 行正向 `isReady()` 自决挂不挂载，底板不写防御性兜底分支；能力边界靠「工具表里压根不存在越界项 + 内核按 `tool.roles` 鉴权」实现，不写防御黑名单与穷举拦截话术。
- **对 Flash 维护极其友好**：后续迭代任意零件时，Worker 只需读取 `core/contracts.ts` + 当前单个零件目录（< 400 行），彻底杜绝牵一发动全身的耦合适配灾难。

### 2. 系统拓扑、五大正交接口与双向外源接入

```mermaid
flowchart LR
    subgraph UI["1. DSH 原生叠加层（shell.overlay · 零独立页面）"]
        Chat["原生对话区（默认零侵入）"]
        Drawer["右下角抽屉（PanelProvider 开放注册）"]
    end

    subgraph Boot["2. 永不重载外壳 + 原子热切内核"]
        Shell["静态外壳 loader/index.js\n（~60行 · 工具句柄永不断链 · 200ms回滚）"]
        Kernel["无状态内核 dist/releases/vN/kernel.cjs\n（流转管道 + 转生机 + 事件总线）"]
        Truth[("唯一真值磁盘\nblueprint.json + timeline.jsonl\n+ 四目录 tickets + 个人纯文本")]
    end

    subgraph Ext["四大正交开放接口"]
        I1["PanelProvider\nUI 面板与预览渲染"]
        I2["RoleProvider\n可继承角色与能力边界"]
        I3["IsolationDriver\n物理隔离驱动"]
        I4["KnowledgeSource\n记忆 / RAG / 能力目录统一源"]
    end

    subgraph Agents["3. 能力封闭的三角色会话"]
        Coord["主控代理 Coordinator\n4 原语 · 无工程源码写权"]
        Work["执行代理 Worker × N\n隔离施工或 Mei 持久 Python · 唯一出口 wb_submit"]
        QA["QA 验收代理 QA Reviewer\n按工程常驻 · 物理禁读源码 · 唯一出口 wb_review"]
    end

    UI <-->|"事件订阅 + 直接操作"| Kernel
    Ext -.->|"插件/社区注册"| Kernel
    Shell ==>|"active.json 指针"| Kernel
    Kernel <--> Truth
    Coord <-->|"4 个强约束原语"| Shell
    Shell ==>|"自动配环境/注上下文"| Work
    Work ==>|"前置硬检全绿自动交验"| QA
    QA ==>|"完整体验长文自动回推"| Coord
```

```ts
// 1. UI 面板接口（多模态预览渲染器收归内置原型沙盘面板的 MIME 子注册表）
export interface PanelProvider {
  id: string;
  title: string;
  group: "core" | "plugin" | "settings";
  icon: string;
  whenToShow: string;                   // 语义触发说明，供主控动态呈递
  focusSchema?: Record<string, string>; // 支持带参直达某工单 / 版本 / Tab
  defaultSize: { w: number; h: number };
  minSize?: { w: number; h: number };
  render: (ctx: PanelContext) => React.ReactElement;
}

// 2. 统一可继承角色与能力封闭接口（融合原场景配置、特化工作流与工具边界）
export interface RoleProvider {
  id: string;                           // 如 "worker.dev" / "worker.chem.nmr"
  extends?: string;                     // 继承父角色（大类管通用环境，子类叠加专职流）
  category: "coordinator" | "worker" | "qa";
  name: string;
  icon: string;
  color: string;                        // 虚拟光标与事件流色标
  promptInjection: string;
  tools: { allow?: string[]; deny?: string[]; pythonRuntime?: boolean }; // 经 tools.restrict 物理生效
  knowledgeMounts?: string[];           // 按需挂载的 KnowledgeSource id 列表
  runtime: {
    driver?: string;                    // AgentRuntimeDriver id，默认 "dsh.session"（可换外部 ACP / CLI / HTTP 驱动）
    preset?: string;                    // 可选映射本机 DSH preset
    model?: { provider?: string; model: string; reasoningEffort?: string }; // 可选透传给 DSH selectModel，默认继承全局
    isolation: string;                  // IsolationDriver id
    preCheck?: string[];                // 交验前确定性检查命令
  };
  workflowSteps?: string[];             // 可选：高重复性特化角色的固定步骤流
  rules: string[];                      // 跨任务铁律（上限 8 条）
  qaHint: string;                       // 给 QA 的黑盒测试指引
}

// 3. 通用 Agent 运行时驱动接口（向下驱动任意执行引擎：DSH 内置会话、ACP 子代理如 Mei、CLI 或远程 Agent）
export interface AgentRuntimeDriver {
  id: string;                           // 内置唯一默认驱动 "dsh.session"；外源按需扩展，核心不替外部写适配
  name: string;
  isAvailable: () => Promise<boolean> | boolean;
  spawn: (opts: {
    roleId: string;
    title: string;
    cwd: string;
    systemPrompt?: string;
    model?: { provider?: string; model: string; reasoningEffort?: string };
    tools?: { allow?: string[]; deny?: string[] };
  }) => Promise<{ sessionId: string; driverId: string; roleId: string; meta?: Record<string, unknown> }>;
  send: (sessionId: string, content: string, mode?: "queue" | "steer") => Promise<{ accepted: boolean; reply?: string }>;
  subscribe?: (sessionId: string, onEvent: (ev: { type: string; payload: unknown }) => void) => () => void;
  stop: (sessionId: string) => Promise<void>;
}

// 4. 物理隔离驱动接口（内置 git-worktree / shadow-dir / none，可扩展 Docker）
export interface IsolationDriver {
  id: string;
  isAvailable: (workspaceDir: string) => Promise<boolean>;
  prepare: (ticketId: string, workspaceDir: string) => Promise<{ workDir: string; meta: Record<string, unknown> }>;
  diff: (workDir: string) => Promise<string>;
  merge: (workDir: string, workspaceDir: string) => Promise<void>;
  cleanup: (workDir: string) => Promise<void>;
}

// 5. 统一知识与检索源接口（三合一承载：个人纯文本记忆 / 本地与外部领域 RAG / 自动扫描的能力目录）
export interface KnowledgeSource {
  id: string;                           // 如 "builtin.memory" / "builtin.capabilities" / "rag.chem-local"
  name: string;
  kind: "memory" | "corpus" | "capability";
  getIndex?: () => Promise<string>;     // 可选极薄目录/摘要（按需读，绝不盲目塞爆前缀）
  query: (q: string, opts?: { topK?: number; asOf?: string; filter?: Record<string, unknown> }) =>
    Promise<Array<{ snippet: string; source: string; locator?: string; validFrom?: string; score?: number }>>;
}
```

### 3. 零配置三角色编排与双向外源接入（不改一行 `cordis.patch.yml`）
- **新用户 0 配置自动拉起三角色（`parts/session-orchestrator`）**：
  - 彻底废除修改用户 `cordis.patch.yml` 注入自定义预设的脆弱做法；平时普通会话零干扰；
  - 开启工程时，通过内置 `dsh.session` 驱动调 DSH 原生 `sessionController.create / selectModel / rename / prompt` 自动拉起主控会话并把 `sessionId -> role` 写入 `.workbench/projects/<id>/sessions.json`；`agent/created` 钩子按 `sessionId` 查表即刻物理封闭权限并经 `systemPrompt.section` 注入极薄职责段；
  - 执行代理在派单时自动创建，QA 验收代理在第一张工单 `wb_submit` 进入 `in-review/` 时**自动懒拉起**，默认全部继承用户 DSH 当前默认模型（进阶用户可在 `⚙` 设置下拉框按角色单独切换模型）。
- **向上开放标准控制面（允许任意外部 Agent 接管路由层或任意角色）**：
  - 在已有的 DSH `webServer` 网桥上开放通用写口 `POST /api/workbench-v2/tool`（`{ tool, args, actor, role }`，内核严格校验 `tool.roles.includes(role)`）配合既有 `GET /api/workbench-v2/events` SSE 实时流，并提供 ~50 行通用 `scripts/mcp-bridge.mjs`（MCP stdio 转发器）；
  - 任何外部客户端（Antigravity、Claude Code、Cursor、OpenClaw 或自写脚本）均可直接连入担任主控/执行/QA，而工作台核心不写任何特定外源产品的专属代码。

---

## 四、能力封闭、`Mei` 范式融合与自举防炸架构

### 1. 最小能力封闭原则（Capability Confinement）
防错的第一性原理不是堆砌禁止清单，而是**在物理工具层剥夺越界能力**——所有工作台派出的代理只能通过工作台按需授予的最小能力面干活：

| 角色 | 物理赋予的唯一能力面 | 物理上「没能力」犯的错 |
|---|---|---|
| **主控代理（Coordinator）** | `wb_surface` / `wb_plan` / `wb_ticket` / `wb_sync` + 只读查文档与知识源（可选受控只读 Python 查 RAG） | 没权限直接改工程源码，必须走工单；没权限跳过 `draft` 篡改定稿蓝图 |
| **开发类执行代理（Worker · Dev）** | 仅限禁闭在 `workDir`（worktree）内的读写构建工具 + `wb_submit`（并行时加 `wb_sync`） | 摸不到主仓、摸不到活体插件目录、摸不到 `.workbench/` 状态文件 |
| **科研 / 数据执行代理（Worker · Research）** | **纯 `Mei` 模式**：仅 **1 个持久 `python` 工具**（`show_image` + 16 KiB 自动溢写 + 只读挂接指定 RAG/数据 + 独立输出目录）+ `wb_submit` | 零 MCP/工具 Schema 爆炸、零日志炸窗、碰不到工程代码 |
| **QA 验收代理（QA Reviewer）** | 仅黑盒运行/浏览器/预览/看图工具 + `wb_review`（+ `wb_sync`） | 物理无源码读权限、无裸 Python，不可能偷看代码作弊 |

### 2. 直接吸收 `Mei` 的两大实战机制
1. **单工具持久 Python 运行时（复刻 `Mei/src/boot.py` ~150 行模式）**：
   - 将「探索/科研/化学/本地 RAG 检索媒介」与「软件交付源码」彻底解耦：给科研/数据/检索类任务提供 1 个持久 Python 解释器（变量与 `cwd` 跨轮保留、异常打印 traceback 不中断会话、内置 `show_image(path)` 直接返回视觉多模态图片、直接调用本地 SQLite FTS5 / 向量库 / 专业软件 CLI），彻底消灭往上下文塞 20 个零散 MCP 工具 Schema 的税；未来也可经 ACP 协议直接挂载本机安装的 `Mei`。
   - 软件开发类 Worker 交付产品代码仍受原生工程树与 `preCheck` 门禁约束，不许把外挂 `.py` 塞进源码树。
2. **全引擎 16 KiB 输出自动溢写捕获（Spill-to-File Capture）**：
   - 执行代理命令、`preCheck` 日志、持久 Python 输出与检索返回：≤ 16 KiB UTF-8 直接内联；超过 16 KiB 或非 UTF-8 自动落盘 `.workbench/captures/<run-id>.log`，**只返回 2 行提示与完整路径**（绝不做粗暴头尾截断，彻底防止一条构建日志炸掉半个上下文窗口）。

### 3. 自举防炸三层架构（用工作台改工作台本身永不崩）
解决「所有代理依赖工作台工具 → 改工作台热重载瞬间工具全炸」的自举死锁：
1. **开发态与运行态物理分离**：修改工作台源码的工单强制走独立 `git-worktree`，开发、编译、单测与影子 QA 验收全程**绝不碰活体插件目录、零触发热重载**。
2. **~60 行永不重载静态外壳 + 可热替换无状态内核**：
   - **静态外壳 `loader/index.js`（受 `preCheck` 锁定，禁止代理自动修改）**：只在 DSH 启动时向 Cordis 注册一次固定插件身份与 `wb_*` 工具代理，内部仅做转发；维护在途调用计数器 `inFlightCount` 与统一 `AbortController`（接管内核所有事件监听与文件 `watch`）。
   - **无状态内核 `dist/releases/v<ts>/kernel.cjs`**：全部真值均在磁盘（`blueprint.json` + `timeline.jsonl` + 四目录 `tickets/`），内存无不可再生状态。
   - **空闲边界原子热切**：验收全绿后写入新版内核并更新指针文件 `dist/active.json`；外壳等待 `inFlightCount === 0`（期间新调用排队不报错）→ 一键 `abort()` 清空旧内核监听 → 加载新版内核并从磁盘水合 → 放行排队请求。**Cordis 插件本身无需卸载重建，所有会话里的工作台工具一毫秒都不会消失。**
3. **200ms 崩溃自动回滚**：若新版内核在真实活体加载或初始化时抛异常，外壳 `try/catch` 当场捕获并在 **200ms 内自动切回 `prev` 完好版本**，所有工具原地复活，同时将崩溃堆栈写入 `timeline.jsonl` 汇报主控派返工单，绝不「锯断自己坐着的树枝」。

---

## 五、唯一真值存储、贯穿时间轴与开放式语义记忆层

彻底消灭多副本同步账：工程侧收口为「蓝图 + 唯一时间轴脊柱」，个人侧保持人类可直接用编辑器/Obsidian 阅改的纯文本文件。

### 1. 极简磁盘结构（零双源）

```text
~/.dsh/workbench/                          # 本机全局配置与知识层（人类直接可读可改）
├── config.json                            # 本机探测环境、Preset 映射、本地 RAG 目录、转生阈值
├── roles/*.json                           # 可继承角色树（内置 Coordinator / Dev / Research / QA 基座）
└── memory/                                # 个人纯文本知识底座
    ├── USER.md                            # 【冻结启动 ≤900t】用户画像、偏好禁忌 + wiki/ 单行路标地图
    ├── wiki/<topic>.md                    # 【启动 0t·按需读】长期专题框架（如第一性原理/化学规范）、
    │                                      #   活跃避坑记录（lessons.md）、能力备注（capabilities.md 含哈希）
    ├── journal.jsonl                      # 【启动仅冻结近 48h ≤600t】全局双时间追加流（Pre-Flush 落盘）
    └── index.sqlite                       # 【纯派生缓存·删了秒重建】零依赖 FTS5 索引（覆盖 wiki + 本地 RAG 目录）

<workspace>/.workbench/projects/<proj-id>/ # 仅大工程创建（日常轻任务零目录、零仪式）
├── blueprint.json                         # 已定稿分节设计树（仅存三面真值，不存 status，进度由看板现算）
├── timeline.jsonl                         # 【全工程唯一追加式脊柱】统一承载 5 类事件行：
│                                          #   draft(草稿本) | decision(蓝图演化/supersedes) |
│                                          #   sync(跨代理同步/分歧) | handoff(转生交接) | ticket(动态与事件流)
├── preview/                               # 原型沙盘多版本原件 + versions.json
├── captures/                              # 超过 16 KiB 的工具/日志溢写文件
└── tickets/                               # 四目录位置即状态（零冗余 status 字段）
    ├── backlog/<ticket-id>/               # 待派（每单仅 ticket.md / meta.json / usage-guide.md / review.md）
    ├── in-progress/<ticket-id>/           # 施工中
    ├── in-review/<ticket-id>/             # 待验收（已过前置硬检）
    └── done/<ticket-id>/                  # 已完成
```

### 2. 核心特色：CTM 启发的外挂式时间节拍脉冲（`<temporal-pulse>`）与共享时间轴同步（`wb_sync`）
受 Sakana AI **CTM（连续思考机）** 引入时间维度与跨单元同步的启发，同时对齐 `Mei/src/steer.rs` 的尾挂零缓存损失机制：
- **双时间因果脊柱（`timeline.jsonl`）**：关键决策与变更均携带 `{ seq, recordedAt, validFrom, validUntil?, topic, summary, supersedes?, whyChanged? }`。平时读取的 `blueprint.json` 与 `USER.md` / `wiki/` 仅是 $t = \text{NOW}$ 上的干净切面（零新旧冲突），溯源时沿 `supersedes` 链即可无损还原完整演化史；**前端草稿本 Tab、事件流面板、转生交接与跨代理同步全部直接投影自同一份 `timeline.jsonl`**。
- **尾挂时间节拍脉冲（`<temporal-pulse>`，不炸前缀 KV 缓存）**：静态前缀严格逐字节冻结；引擎仅在 `timeline.jsonl` 存在未读新增 `seq` 或出现明显时间跨度时，在**当前最新一条消息或 `tool_result` 尾部**自动附带 ~80–150 token 的节拍块（含真实时钟与静默跨度 `now/idle`、其他代理自上一拍以来的增量动作与 `@` 脉冲、悬置草稿轻提醒；无变化则缩至单行时间锚或 0 字节）。
- **彻底取代旧协作板的共享时间轴同步（`wb_sync`）**：
  - 并行代理或主控与 QA 沟通分歧，只需调用极轻的 `wb_sync({ to: "@peer" | "@qa" | "broadcast", topic, message })` 写入 `timeline.jsonl`；
  - 收件侧 **100% 机械尾挂送达**（无需轮询、无需主动查收件箱、无需手动 `ack`）；被点名代理空闲时单发 `steer` 唤醒；所有脉冲自然汇入「事件流」面板并在虚拟光标间轻闪连线，**零新增面板**。

### 3. 个人记忆底座稳态 vs. 强语义整理层解耦（不写死一刀切方案）
记忆本身高度庞杂且强语义依赖，不存在一种简单规则通杀所有场景。因此 v2 严格把**确定性底座**与**强语义提纯策略**分层解耦：
- **底座层（v2 锁定，100% 确定且无损）**：
  - 纯文本人可读存储（`USER.md` + `wiki/*.md` + `journal.jsonl`）+ 派生 `index.sqlite` FTS5 检索 + `KnowledgeSource` 统一接口（零代码桥接外部向量 RAG / 化学文献库）；
  - 启动前缀严格冻结 `USER.md` + 近 48h `journal.jsonl`（合计 ≤ 1,500t），会话中绝不篡改前缀；
  - 压缩或自动转生前仅做 ~3 秒静默 **Pre-Flush**（纯追加关键事实到 `journal.jsonl`，绝不静默覆盖 `USER.md`）。
- **上层语义整理层（显式留白，可插拔持续演进）**：
  - 如何把庞杂的 `journal.jsonl` 与项目 `lesson` 脉冲提纯进 `USER.md` / `wiki/`（如人工直接编辑、辅助生成修订建议、按主题交由更强模型深度综合、或外接专用语义记忆插件），不强行硬编码单一「自动做梦」黑盒，保持 `KnowledgeSource` 开放演进，待后续实践打磨更佳语义解法。

---

## 六、极简工具面、核心工作流与零说明书上手

### 1. 极简常驻工具面（由 12 个砍半收口，极低 Schema 税）
砍掉 `wb_help`（主控直接读各零件自述声明）、`wb_doctor`（零件各自 1 行 `isReady()` 自检）、`wb_ask_qa`（并入 `wb_sync`）、`wb_retrospective`（QA 发现共性坑直接发 `lesson` 脉冲入轴）、`wb_preview`（并入 `wb_plan`）：
- **主控代理（4 个原语，总计 ~450 tokens）**：
  1. `wb_surface`：按语义动态呈递/聚焦/收起任意已注册面板（核心 4 块 + 第三方插件面板），尊重用户「📌 钉住」主权。
  2. `wb_plan`：统一管理项目设计真值——`draft`（无阻力随手写入时间轴草稿本，防压缩遗忘）、`commit`（经用户确认后带依据迁入 `blueprint.json` 正式三面节点）、`preview`（挂载/切换原型沙盘版本，定稿由用户触发）。
  3. `wb_ticket`：选定已定稿蓝图节点与角色进行零转述派单、或按 `ticketId` 主键打回返工（建单不设验收判据）。
  4. `wb_sync`：向 `@qa` / `@worker` / `broadcast` 投递时间轴同步脉冲（涵盖并行协调与 QA 分歧沟通）。
- **执行代理**：角色限定的最小工具（或 `Mei` 持久 Python 运行时）+ **唯一硬出口 `wb_submit({ ticketId, usageGuide })`**（先跑确定性 `preCheck`，红灯原地打回，全绿移入 `in-review/` 机械推 QA）+ 并行时 `wb_sync`。
- **QA 验收代理**：黑盒观测工具（物理禁源码）+ **唯一硬出口 `wb_review({ ticketId, verdict, missingBlocks, report })`**（顶部 2 行机读头 + 正文不限字数真实用户视角长散文；未真跑核心路径只能标 `blocked` 禁放 `pass`）+ `wb_sync`。

### 2. 实时填单、虚拟光标、实时干预与角色工坊
- **实时填单活表单 & 语义锚点虚拟光标**：零重型画布依赖（纯 DOM + SVG 光标 + CSS 弹簧曲线），后端发 `ticket.draft.field` 与 `agent.cursor` 语义锚点事件，前端按 `[data-cursor-anchor]` 实时测算位置平滑飞行，缩放拖拽永不错位；主控拟单时可亲眼盯着逐栏填表、发现写偏当场叫停；面板收起则开销归零。
- **实时干预窗口（`panel_intervene({ ticketId, text })`）**：仅从看板点选工单触发，原子执行「机械写 `[用户追加 | 时间] 原话` 到 `ticket.md` → `steer` 投递执行会话 → 同步时间轴」，QA 收单逐条核对。
- **角色工坊（Role Studio）**：收在底角 `⚙` 设置里，支持选继承基类 + 勾选能力/知识挂载 + 可选固定步骤，且支持对话框一句话让主控代写合法角色 JSON 落盘 `~/.dsh/workbench/roles/`。

### 3. 零说明书上手体系（Self-Contained UX）
- **空状态即 10 秒微说明书**：空面板显示 2 句大白话 + 1 个轻量示例入口，有真实数据后自动消失；
- **一次性轻提示（JIT Hints）**：日常小活零提示；首次触达沙盘/看板出现单条顶部轻提示，确认后永久不再出现；
- **动词化渐进披露**：新用户第一周只接触右下角抽屉与核心 4 块；高级配置全收在底角 `⚙`；
- **单一声明即自述**：每个零件代码顶部的自述对象直接驱动设置页、主控回答「怎么用」与外部 Agent 拆件，零额外说明书，永不过期。

---

## 七、自动转生与防「历史与现状冲突」硬防线

### 1. 主控与 QA 的自动转生（Auto Session Rotation）
- **三类空闲边界触发**：切换工程 / 订阅 DSH 原生 `contextPressure` 数据信号达阈值（默认主控 ≥ 65%、QA ≥ 75%，**不重绘重复的水位 UI**） / 蓝图定稿或手动刷新、返工熔断。
- **四步原子流水线**：
  1. 向旧会话发起限时 30s 离场归档，追加一条 `handoff` 记录到项目 `timeline.jsonl` + 追加 `Pre-Flush` 干货到个人 `journal.jsonl`（旧会话爆窗或超时则安全跳过，绝不阻塞）；
  2. 机械装配角色专属 Bootstrap Pack（主控：定稿 `blueprint.json` + 未定稿 `draft` 草稿 + 看板四列快照 + 生效避坑 + 最新 `handoff`；QA：定稿蓝图 + 原型直链 + 近期验收脉络 + 最新 `handoff`，**严格零源码**）；
  3. 创建新干净会话 → 立即应用 `tools.restrict` 锁死能力边界 → 注入冻结前缀与 Bootstrap Pack；
  4. 原子切换工程会话指针，前端台面与干预窗口无感重绑。

### 2. 防历史冲突三大硬防线
1. **零派生静态抄本**：不生成 `蓝图v7.md`、`tasks.json` 等易过时副本；看板四列、蓝图进度、草稿本、事件流全部由磁盘真值与 `timeline.jsonl` 实时投影。
2. **前缀逐字节冻结 + 尾部 `<temporal-pulse>`**：确保 Prefix KV Cache 接近 100% 命中，同时利用序列末端强近因注意力让模型每轮感知最新真值与跨代理同步。
3. **指针现读 + 能力备注哈希校验**：工单仅持 `nodeId` / `previewRef` 指针现读最新正文；`wiki/capabilities.md` 备注绑定扫描出的 `capabilityId + entryHash`，插件卸载即自动隐藏，接口变动即标 `[已变更·待核实]`。

---

## 八、Flash 模型防滑坡的四道结构防线（仅大工程启用）

默认用户使用便宜快速的 Flash 模型作主控与主力执行，靠结构而非换贵模型或堆反例黑名单防错：

1. **「形状 · 图景 · 功能」三面正向围剿（只锁外边界 What/Boundary，严禁弱路由层瞎写内部实现 HOW）**：
   - 大工程蓝图节点用三条正交正向维度交集锁死唯一合法交付，拒绝不可穷尽的反例黑名单——**形状（Form）**（归属哪个原生插槽/接口边界、绑定哪版定稿原型）、**图景（Scenario）**（真实用户从头到尾怎么操作与收尾）、**功能（Capability）**（必须真完成的可观察动作与数据状态变化）。
   - **关键分权（防弱路由层外行指挥内行）**：当主控由推理较弱的 Flash 担任时，主控与用户只负责锁定上述「外部可观测契约」，**绝不替 Worker 凭空指定内部类名、函数签名或具体代码写法**；文件拆分、数据结构、平台兼容与单测策略全部交给身在代码现场的 Worker 自主探索决定。
   - **执行层现场反提案（Worker Counter-Proposal）**：若 Worker 进场读完真实代码后发现主控给的前置约束不合理或存在更优实现，允许在动工前通过 `wb_sync({ to: "@coordinator", topic: "proposal", message })` 提出反提案协商修正，而不是硬撞南墙；复杂工程拆单前亦可先派只读侦查 Worker 摸清地基再定蓝图。
2. **零转述机械装配（Zero-Translation Compilation）**：消灭 Flash 凭记忆把蓝图重写成工单的高熵环节；主控派单只选 `nodeId` + `roleId` + 可选 1–2 句前提，引擎直接从磁盘机械装配三面原文、迁入依据、原型直链与角色避坑交给 Worker。
3. **定稿即净脑转生（Fresh-Mind Dispatch）**：蓝图定稿后、批量派单前静默轻量转生，甩掉讨论阶段几十轮废案串味，让 Flash 在 ~10% 纯净水位下清晰派单。
4. **防「最低阻力旁路逃逸（Sidecar / Wrapper Escape）」**：通过「超薄模块化（单文件 ≤ 350 行）+ 4 个填空式接口 + 零破窗新仓 + 开发角色 `preCheck` 拦截 `src/` 下自建异构外挂脚本 + 0.5 秒 `esbuild`/`vitest` 毫秒验证」，反转能量差，让走原生正路比写外挂补丁更省事。

> **注**：常规蓝图单因已具备「零转述装配 + 定稿净脑转生」，不再默认叠加一次 QA 预审往返；**常驻 QA 2 秒前置快筛**降级为仅在「无蓝图节点的自由文本工单」或用户显式开启时按需触发，避免重复叠税。

---

## 九、分阶段施工路线图

1. **Step 1 · 沙盘验证与第一性原理减法收口（✅ 已完成）**：完成可交互 HTML 沙盘首版、吸收 `Mei` 范式与自举防炸架构，完成接口/工具/存储全面减法，锁定极简终版蓝图。
2. **Step 2 · 底板 + 零件箱骨架 + 自举外壳 + 首批核心零件**：搭建 `dsh-workbench-v2` TypeScript + `esbuild` + `vitest` 工程与 `parts-manifest.json`；落地 `loader/` 60 行静态外壳（含原子热切与 200ms 自动回滚）、`core/` 4 大接口与 `timeline.jsonl` 脊柱、以及首批独立零件（`overlay-drawer` / `worktree-isolation` / `knowledge-vault`）与静态检查门禁（含禁止零件横向 import 规则）。
3. **Step 3 · 设计流与执行闭环（4 原语 + 实时填单/虚拟光标 + 实时干预 + 持久 Python 运行时）**：打通「蓝图/草稿本 → 零转述派单 → 隔离施工 / `Mei` 持久 Python → 前置硬检 → 自动推 QA」与尾挂 `<temporal-pulse>` / `wb_sync` 同步通道。
4. **Step 4 · 常驻黑盒 QA + 自动转生引擎 + 外部项目首飞**：验证水位/定稿自动转生、黑盒长散文体验闭环与自举热切压测，拿一个真实外部项目完整跑通首轮端到端验收。

---

## 十、实战摩擦复盘后的六条「消相界面」铁律（已落地代码）

经过真实 DSH 桌面端部署与三层无偏 Flash 自举对照实验，把所有外接与内生摩擦统一收敛为「**消除非均相界面导致的信息传递损失**」，并增补以下 6 条硬设计：

1. **跨会话投递默认走 `steer` 插入指令**：避免 DSH `queue` 模式下消息卡在队列里干等人类手动触发下一轮；且仅在 `send` 真正成功后才落账去重，失败自动保留重试，跨进程共享 `.workbench/sessions.json.lock` 杜绝双开竞态与 Windows `EPERM`。
2. **保护人类注意力：Worker / QA 物理禁直达人类提问窗**：`role-confinement` 显式封死 `ask_user_question` / `ask_user` / `ask_question` / `user_questions`；执行层遇到缺工具或阻塞**只向路由层（主控）上报**，主控能拍板直接消化，决不了再翻译成人话找用户。
3. **黑盒 QA 零放水通用铁律（与具体任务无关）**：
   - **考生不得自建考场**：Worker 可写开发单测，但 QA 严禁直接复用 Worker 自编的 Mock 后端或假夹具作为验收环境；
   - **替身永不出最终 `pass`（No-Mock-Pass）**：模拟环境跑通最高只能算逻辑自检，只有把产物放进真实最终运行态/真实下游链路跑通才配签发 `pass`；凡受限于条件未能真机验真的边界，必须显式写入 `missingBlocks` 标为待真机/人工复核；
   - **零容忍静默丢失与竞态**：实测发现任何静默数据/通知丢失或并发孤儿资源，一律判 `fail` / `blocked`。
4. **运行期彻底零件化（单文件 Drop-in 热收录槽 `parts/dropin-parts/`）与一刀切防误杀机械防线（`parts/execution-guard/`）**：
   - 支持把 1 个 `.mjs`/`.ts` 或带 3 行 `# @wb-part` 声明头的 `.py` 直接扔进 `.workbench/parts/`（自带 15 行样板），零编译即升格为工作台原生工具并出现在人类设置页；
   - `parts/execution-guard/` 吸收旧 `dsh-workflow-guard` 的 4 条无填表真金机械防线（**一刀切防误杀用户软件——任何代理含路由层杀任何软件进程必报人类本人决定**、重复同参写调用熔断、只读空转熔断、写前真语法检查与重启中断续接），彻底淘汰写前零件库填表审计。
5. **人机同面与动态工具注销**：全中文开源社区主文档（`README.md` 中文主视角）+ DSH 原生 `settings.section` 与 `shell.overlay` 双入口人类控制台；人关掉某个零件时，`loader/index.js` 立刻调用 DSH `tools.register()` 注销句柄从原生工具表撤下对应工具（0 残留）；`wb_surface` 按前端 SSE 活跃连接数诚实回报 `rendered: true/false`。
6. **面向中文社区无 API 门槛的异构可插拔路由层（核心兼容性特色）**：
   - 考虑到中文开源社区用户往往难以购买海外官方 API，但手里持有各不相同的本地订阅客户端、CLI 或 SDK（如 Antigravity SDK/CLI、Claude Code、Codex、本地模型等）：**执行层与 QA 继续原生跑便宜快速的 DeepSeek Flash Max（零桥接摩擦），路由层（低频高智商）则可通过统一 `AgentRuntimeDriver`（含 `mcpEndpoint` 把 DSH 自定义插件反哺给外部 Harness）或 DSH 原生 `ctx.llm.registerAdapter` 自由插拔任意外部强代理/模型**，按需配齐、不锁死任何厂商。

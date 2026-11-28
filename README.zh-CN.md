# dsh-workbench-v2

<p>
  <a href="README.zh-CN.md"><strong>简体中文</strong></a> ·
  <a href="README.md">English</a> ·
  <a href="parts-manifest.json">机读零件清单 (parts-manifest.json)</a> ·
  <a href="docs/blueprint.md">架构摘要</a>
</p>

> **面向 DeepSeek Harness（DSH）的开源多 Agent 协作工作台插件：日常轻任务零干扰，复杂大工程按需拼装面板；用「极薄底板 + 10 个零横向耦合零件」与「物理能力封闭」，让便宜快速的 Flash 模型也能稳定交付。**

---

## 一、我们具体是做什么的？解决什么痛点？

很多多 Agent 工作台用久了都会滑向三个坑：
1. **桌面变成「飞机驾驶舱」**：顶栏、侧栏、输入框塞满按钮，平时只想问一句小问题也要面对一堆面板和开关。
2. **提示词越叠越厚，便宜模型（如 Flash 档）照样飘**：靠几十条「不要 X / 不许 Y」去防错，结果上下文一长就忘、改完代码爱写外挂脚本、验收漏测核心路径、重开会话直接失忆。
3. **插件越长越像大泥球，而且改自己必炸**：模块互相缠绕，别的开发者想借用其中一个功能无从下手；更麻烦的是，用工作台去修改工作台本身时，热重载一瞬间所有工具句柄注销，正在干活的代理集体断链。

**`dsh-workbench-v2` 是用第一性原理从零重写的轻量插件**（全仓生产代码 ~4,300 行、**零第三方运行时依赖**，仅依赖宿主 DSH 自带的 Node 24），专门用来把一个单对话窗口变成**可按需伸缩的多代理工程工作台**：

- **平时隐形，大工程才现身**：原生 DSH 顶栏、侧栏、输入框 **0 按钮侵入**；全屏只在右下角留 1 枚半透明「抽屉」轻胶囊。聊天时主控代理按当下语义自动把最对口的 1–2 块面板递到眼前，用完自动收起（用户手动「📌 钉住」的面板绝不误关）。
- **让便宜的 Flash 模型也能稳稳干活**：不靠写几百条防御黑名单，而是用 **「形状 · 图景 · 功能」三面正向锁死蓝图** + **零转述机械装配工单** + **物理能力封闭**（主控没有改源码工具、开发代理关在独立 `git-worktree`、QA 物理禁读源码）。本仓库全部 10 个业务零件本身就是用真实 DSH + DeepSeek V4.1-Flash Max 按这套派单规则并行跑出来的。
- **「一切皆零件」双向可拆装**：所有功能拆成 10 个互不直接 `import` 的独立零件目录（自动门禁硬校验）。你既可以整装运行、按需开关任意零件；外部开发者或其他 AI Agent 逛到本仓库，也可以直接读 [`parts-manifest.json`](parts-manifest.json)，**只拆走自己需要的某 1 块零件**装进自己的工作台。
- **自举改自己不炸**：核心拆成「永不重载的静态外壳 `loader/index.js`（固定持有 DSH 根上下文工具句柄）+ 无状态可原子热替换内核 `kernel.mjs`」，切换等待在途调用归零、新版本崩溃 **200ms 内自动回滚上一稳定版 `prev`**。

---

## 二、总体架构与工作流

```mermaid
flowchart LR
    subgraph UI["1. DSH 原生叠加层（shell.overlay · 零独立页面）"]
        Chat["原生对话区（默认零侵入）"]
        Drawer["右下角抽屉胶囊（按需动态摆面板 + SVG 虚拟光标）"]
    end

    subgraph Boot["2. 永不重载外壳 + 原子热切内核"]
        Shell["静态外壳 loader/index.js\n根上下文稳定注册 · 零丢单排队 · 200ms 崩溃回滚"]
        Kernel["无状态内核 dist/releases/vN/kernel.mjs\n底板 4 大接口 + 事件总线 + 10 个零耦合零件"]
        Truth[("唯一真值磁盘\nblueprint.json + timeline.jsonl\n+ 四目录 tickets/ + 个人纯文本")]
    end

    subgraph Agents["3. 物理能力封闭的三角色协作"]
        Coord["主控代理 Coordinator\nwb_surface / wb_plan / wb_ticket / wb_sync\n（无工程源码写权）"]
        Work["执行代理 Worker × N\n隔离施工或单工具持久 Python · 唯一出口 wb_submit"]
        QA["QA 验收代理 QA Reviewer\n按工程常驻 · 物理禁读源码 · 唯一出口 wb_review"]
    end

    UI <-->|"JSON + SSE 实时桥"| Kernel
    Shell ==>|"active.json 原子指针"| Kernel
    Kernel <--> Truth
    Coord <-->|"4 个强约束原语"| Shell
    Shell ==>|"零转述装配 + 独立隔离"| Work
    Work ==>|"提交使用说明自动入待验"| QA
    QA ==>|"完整用户视角体验长文回推"| Coord
```

### 一条大工程任务的完整闭环
1. **讨论与定稿（草稿本 → 蓝图 & 原型沙盘）**：讨论中未定型的想法随手用 `wb_plan(action="draft")` 记进 `timeline.jsonl`（投影在蓝图面板的「草稿本」Tab，防上下文压缩遗忘且不污染蓝图）；原型预览确认定稿后，用 `wb_plan(action="commit")` 按 **形状（Form）/ 图景（Scenario）/ 功能（Capability）** 三面正向落入 `blueprint.json`。
2. **零转述派单与实时可见**：主控调 `wb_ticket(action="dispatch")` 只需选定 `nodeId + roleId`，引擎从磁盘机械拼装三面原文与原型直链生成 `tickets/backlog/<id>/ticket.md`，同时向前端推送实时填单字段与 Figma 式 DOM 锚点虚拟光标，发现写偏可当场叫停。
3. **隔离施工 + 中途实时干预**：开发类角色在独立 `git-worktree`（或影子目录）施工；科研/数据分析类角色可只挂 1 个 `Mei` 范式持久 Python 工具 `wb_python`（支持跨轮保留变量、`show_image` 视觉看图、超过 16 KiB 自动溢写文件）；用户随时可在任务看板点选工单发「实时干预」，后端先机械追加 `[用户追加 | 时间] 原话` 到 `ticket.md` 再投递给执行代理。
4. **常驻黑盒 QA 验收**：Worker 调 `wb_submit` 交出黑盒 `usage-guide.md` 进入 `tickets/in-review/`；按工程常驻且物理禁读源码的 QA 体验后调 `wb_review` 输出「2 行机读头 + 不限字数真实体验长散文」（存在未测核心路径时物理禁止放行 `pass`）；通过则自动归档至 `tickets/done/`，并可将跨任务避坑经验以 `lesson` 脉冲写入时间轴。
5. **零炸缓存的时间轴脉冲与自动转生**：静态前缀严格冻结保护 Prompt KV Cache；跨代理通信（`wb_sync`）与真实时间跨度只在最新消息尾部附带极薄的 `<temporal-pulse>`；切工程、蓝图定稿或上下文水位达阈值时，由磁盘真值冷启新干净会话并原子切换指针（旧会话超时/爆窗也不阻塞）。

---

## 三、四大正交核心接口（`core/contracts.ts`）

所有内置能力与第三方扩展地位完全平等，仅围绕 4 个互不重叠的原语构建：

| 接口 | 回答的问题 | 内置实现 | 扩展方向 |
|---|---|---|---|
| **`PanelProvider`** | 人类在界面上看什么、怎么交互 | 原型沙盘 / 蓝图与草稿本 / 任务看板 / 事件流 / 虚拟光标 | 任意第三方 DSH 插件一行挂进抽屉并声明 `whenToShow` |
| **`RoleProvider`** | 谁来干活、拥有哪些最小能力面 | `coordinator` / `worker.dev` / `worker.research` / `qa.blackbox` | 通过 `extends` 继承自定义专职角色（如化学谱图核对员） |
| **`IsolationDriver`** | 执行代理在哪隔离施工不打架 | `git-worktree` / `shadow-dir` / `none` | 可扩展 Docker 容器或外部 ACP 子代理 |
| **`KnowledgeSource`** | 代理如何索引与检索外部知识 | `builtin.memory`（个人纯文本 + Node 24 FTS5）+ 本地资料目录 | 零代码桥接外部向量 RAG、PDF 文献库或 MCP 检索源 |

---

## 四、10 个零横向耦合标准零件（可整装，也可单件拆走）

根目录 [`parts-manifest.json`](parts-manifest.json) 由构建脚本直接从零件顶部的自述对象自动生成（代码即说明，绝不两张皮）。每个零件目录均可独立开关或直接拷贝给其他 DSH 工作台复用：

| 零件 ID | 路径 | 职责与核心能力 | 外部环境依赖 |
|---|---|---|---|
| `worktree-isolation` | [`parts/worktree-isolation/`](parts/worktree-isolation/) | `git-worktree` / `shadow-dir` / `none` 隔离驱动 + 16 KiB 严格 UTF-8 自动溢写捕获 | 无（有 Git 自动启用 worktree） |
| `python-runtime` | [`parts/python-runtime/`](parts/python-runtime/) | `Mei` 范式单工具持久 Python 运行时（`boot.py`）：变量/cwd 持久、异常恢复、`show_image` 看图、16 KiB 溢写 | `python`（未装则静默不挂载） |
| `knowledge-vault` | [`parts/knowledge-vault/`](parts/knowledge-vault/) | 人类可读纯文本记忆底座（`USER.md` / `wiki/*.md` / `journal.jsonl`）+ Node 24 原生 `node:sqlite` FTS5 可重建索引 | 无（Node 24 内置） |
| `temporal-pulse` | [`parts/temporal-pulse/`](parts/temporal-pulse/) | 保护前缀缓存的尾挂 `<temporal-pulse>` 游标 + `wb_sync` 定向/广播跨代理时间轴同步 + 悬置草稿提醒 | 无 |
| `role-confinement` | [`parts/role-confinement/`](parts/role-confinement/) | 4 基座角色 + `extends` 继承树（上限 8 条铁律）+ 对齐 DSH `tools.restrict` 精确交集封闭 | 无 |
| `blueprint-board` | [`parts/blueprint-board/`](parts/blueprint-board/) | 三面蓝图（`blueprint.json`）、草稿本、原型版本、四目录任务看板、零转述装配、实时干预与 `wb_submit` | 无 |
| `blackbox-qa` | [`parts/blackbox-qa/`](parts/blackbox-qa/) | 常驻黑盒 QA `wb_review` 出口、2 行机读头 + 长散文无损往返、未测核心路径禁放 `pass`、`done/` 自动归档 | 无 |
| `session-rotation` | [`parts/session-rotation/`](parts/session-rotation/) | 订阅原生 `contextPressure` 水位判定、4 步原子转生、旧会话超时/崩溃降级兜底、QA 零源码 Bootstrap 包 | 无 |
| `overlay-drawer` | [`parts/overlay-drawer/`](parts/overlay-drawer/) | `wb_surface` 动态避让呈递、钉住主权、以及对齐 DSH `webServer` 的 JSON + SSE 实时通道 | 无 |
| `virtual-cursors` | [`parts/virtual-cursors/`](parts/virtual-cursors/) | 多模态预览注册表（HTML/图片/Markdown）、光标与流式填单状态机、DSH 原生 `shell.overlay` 客户端叠加层 | 无 |

---

## 五、工作台原生工具速查（物理按角色隔离）

| 工具名 | 所属角色 | 作用 |
|---|---|---|
| `wb_surface` | 主控 | 按语义动态呈递、聚焦、钉住或收起桌面面板（`present` / `dismiss` / `pin` / `catalog`） |
| `wb_plan` | 主控 | 随手记草稿（`draft`）、确认定稿入蓝图（`commit`）、管理原型沙盘版本（`preview`） |
| `wb_ticket` | 主控 | 零转述派单（`dispatch`）、开工（`start`）、返工（`rework`）、实时干预（`intervene`）、现算看板（`snapshot`） |
| `wb_sync` | 主控 / 执行 / QA | 向共享时间轴发送定向（`@peer` / `@qa`）或广播（`broadcast`）同步脉冲 |
| `wb_submit` | 执行 | 执行代理唯一交验出口：写黑盒 `usage-guide.md` 并将工单原子移入 `in-review/` |
| `wb_review` | QA | QA 唯一验收出口：提交 2 行机读头 + 完整用户视角长散文（`pass` 自动归档 `done/`） |
| `wb_python` | 执行 / 主控（科研/数据） | 单工具持久 Python 解释器（变量跨轮持久、`show_image` 视觉附件、>16 KiB 自动溢写文件） |

---

## 六、快速开始

### 方式 1：0 秒体验交互界面（无需安装任何依赖）
直接用浏览器双击打开仓库里的单文件交互沙盘：
```text
sandbox/tabletop-v2-sandbox.html
```
可完整体验零侵入右下角抽屉、多窗口拖拽缩放钉住、角色工坊、蓝图/草稿本切换、实时填单活表单与虚拟光标。

### 方式 2：本地构建与全量验证（需要 Node.js >= 24）
```bash
npm install
npm run verify
```
`npm run verify` 会在约 5 秒内依次执行：
1. `tsc --noEmit`（严格 TypeScript 类型检查）
2. `node scripts/check-parts.mjs`（校验零跨零件引用与单文件 ≤ 350 行红线）
3. `vitest run`（全套 12 个测试文件 / 107 项测试，含真实 Git Worktree、真实 Python 持久进程、Node 24 FTS5、热切与自动回滚及端到端闭环）
4. `node scripts/build.mjs`（产出 `dist/releases/v*/kernel.mjs`、`dist/active.json`、`client/index.js` 与自动生成的 `parts-manifest.json`）

### 方式 3：作为原生插件挂入 DSH
本插件已自带标准 [`package.json`](package.json)（声明 `dsh.bundle.patch` 与 `dsh.client`）与 [`cordis.patch.yml`](cordis.patch.yml)。

- **命令行无头试跑（零侵入现有配置）**：在临时 patch 文件中声明：
  ```yaml
  - insert:
      - id: dsh-workbench-v2
        name: "file:///你的绝对路径/dsh-workbench-v2/loader/index.js"
        inject: [tools]
        config:
          workspaceDir: "你的工作区绝对路径"
  ```
  运行 `dsh --profile headless --patch ./your-patch.yml ...` 即可直接调起全部工作台原生工具。
- **桌面端 / Web 端安装**：将本仓库目录作为本地插件包安装到目标 DSH Profile（如 `dsh plugin --profile <name> add <本仓库路径>`），DSH 会自动加载服务端入口 `loader/index.js` 与前端透明悬浮层 `client/index.js`。

---

## 七、目录一览

```text
dsh-workbench-v2/
├── loader/index.js              # 永不重载静态外壳（根上下文稳定注册 + 原子热切 + 自动回滚）
├── core/                        # 极薄底板（4 大接口契约、timeline.jsonl 脊柱、内核装配与端到端测试）
├── parts/                       # 10 个零横向耦合标准零件（可整装、可开关、可单件拆走）
├── client/index.js              # 构建生成的 DSH 原生 shell.overlay 客户端悬浮层
├── parts-manifest.json          # 构建自动生成的机读零件与工具总表
├── scripts/                     # esbuild 打包脚本与零件零耦合门禁检查器
├── sandbox/                     # 零依赖单文件交互原型沙盘
├── cordis.patch.yml             # DSH Cordis 装载声明
└── docs/blueprint.md            # 架构设计摘要
```

---

## 八、灵感与致谢

本项目的设计融合并受益于以下优秀开源工作与研究思路：
- **DeepSeek Harness (DSH)**：一切皆插件的 Cordis 架构与原生 `tools.restrict` / `shell.overlay` 能力底座。
- **[2youg1/sprawling-agents](https://github.com/2youg1/sprawling-agents)（`Mei` & `Sprawling`）**：单工具持久 Python 解释器（`boot.py` / `show_image` / 16 KiB 自动溢写）、追加式 Ledger 思维与极简纯文本记忆哲学。
- **[mashanglinyu/luanyujia-workbench](https://github.com/mashanglinyu/luanyujia-workbench)**：「一切皆零件」可拆装工作台理念与外壳/热更新分离实践。
- **Sakana AI · Continuous Thought Machines (CTM)**：将时间轴与跨单元同步引入推理节奏的启发。

## License

MIT

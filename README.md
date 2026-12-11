# dsh-exoskeleton（DSH 外骨骼工作台）

<p>
  <a href="https://weiqiluo-hias.github.io/dsh-exoskeleton/"><strong>▶ 在线交互体验</strong></a> ·
  <a href="README.md"><strong>简体中文</strong></a> ·
  <a href="README.en.md">English</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#常见问题qa">常见问题 Q&A</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="docs/blueprint.md">架构摘要</a> ·
  <a href="docs/HOST-SEAMS.md">宿主焊点与自愈</a>
</p>

> **`dsh-exoskeleton`（DSH 外骨骼工作台 · 简称「外骨骼 / DSH-Exo」）是装在电脑端 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 上的开源多 Agent 协作工作台插件**（支持 Windows / macOS / Linux，零第三方运行时依赖，仅使用 DSH 自带的 Node 24；装好后也支持用手机远程遥控电脑干活）。
>
> **核心定位：「小模型的支撑骨架，大模型的外挂工具箱，不限死任何东西」**——日常聊天只在右下角留一枚小胶囊；遇到复杂工程，就在右侧展开不遮挡对话流的灵动停靠坞与编队星图，给便宜快速的小模型套上隔离沙盒与黑盒 QA 支撑骨架，同时给强模型留足自由同源沙盘、一行 `curl` 极简桥接与热插拔外挂工具箱通道。

![dsh-exoskeleton 界面预览](docs/assets/preview.png)

*界面预览（基于真实前端包渲染）：左侧保持原生对话流，右侧灵动停靠坞同屏展示活蓝图、任务看板、神经关联光束与全息战术光标。想直接在浏览器点着体验（含手机端适配与「关于与安装」卡片），请打开 **[在线交互体验页](https://weiqiluo-hias.github.io/dsh-exoskeleton/)**。*

---

## 快速开始

### 前置条件：先准备电脑端宿主

本插件运行在 **[DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness)** 之上（Windows / macOS / Linux 均可，桌面端或运行 `npx @deepseek-ai/dsh web` 启动的本地网页宿主均可）。

### 方式 1 · 一句话让电脑上的 AI 帮你装（推荐新手）

如果你电脑上已经装好 DSH（或任意电脑端 AI 编程工具，如 Claude Code、Antigravity、Codex 等），直接把下面这句话发给它：

```text
帮我把 https://github.com/WeiQiLuo-HIAS/dsh-exoskeleton 安装成 DeepSeek Harness (DSH) 插件，装完后帮我运行 node scripts/wb.mjs doctor 检查是否全部 PASS。
```

### 方式 2 · 安装到电脑端 DSH（桌面版直粘 / Web CLI 两行）

仓库已随附稳定的预编译内核与前端包（`dist/kernel.mjs`、`client/index.js`），无需安装构建依赖即可开箱使用：

- **DSH 桌面端（无需命令行，推荐）**：打开 DSH 侧栏 **「插件 → 添加插件」**，直接粘贴 `https://github.com/WeiQiLuo-HIAS/dsh-exoskeleton` 并点击 **安装**（或已在内置市场刷新后搜 `WeiQiLuo-HIAS/dsh-exoskeleton` 一键安装）。*注：`desktop` profile 由桌面端独占，请勿在命令行跑 `dsh plugin --profile desktop`。*
- **DSH Web 端 / CLI**：

```bash
dsh plugin --profile web install WeiQiLuo-HIAS/dsh-exoskeleton
# 或先克隆本地再挂载：
git clone https://github.com/WeiQiLuo-HIAS/dsh-exoskeleton.git
dsh plugin --profile web add <本仓库本地路径>
```

> **装好后一键配齐模型与谷价守卫**：在 DSH 中打开 **设置 → 外骨骼工作台 → 角色模型分工**，所有已就绪渠道（DSH 原生账号、DeepSeek API、外部 ACP 客户端）都会自动聚合成按渠道分组的下拉选项，不必手敲模型代号；同页下方还可开启 **「🌙 角色级实时峰谷工单闸门」**（只拦分时计价 Worker，主控/QA 不受阻，支持跨峰谷无损续跑与看板急单豁免）。如果想让 AI 帮你扫描本机可用的外部模型与环境变量，点右上角 **「📋 复制 AI 检索引导词」** 发给当前对话即可。

### 先看界面再决定

- **在线直接试玩（桌面 / 手机都能打开）**：访问 **[https://weiqiluo-hias.github.io/dsh-exoskeleton/](https://weiqiluo-hias.github.io/dsh-exoskeleton/)**，直接加载仓库真实前端界面，支持切换「双栏协作」「编队星图」、体验工单小窗与「✨ 演练流转」，右上角点击 **「关于与安装」** 随时查看说明。
- **早期历史原型（本地打开）**：仓库内的 [`sandbox/tabletop-v2-sandbox.html`](sandbox/tabletop-v2-sandbox.html) 是早期独立浮窗设计原型，**请克隆或下载仓库后在本地双击用浏览器打开**（在 GitHub 网页直接点击会看到 HTML 源码）。

---

## 30 秒读懂它

平时用 AI 聊天做简单问答很顺，但一开始做完整项目（多模块软件、一套实验数据、带界面的工具），单窗口很快就乱：需求聊着聊着忘了、多个改动互相覆盖、AI 改完自己说「好了」结果一跑就崩。

**`dsh-exoskeleton`**（DSH 外骨骼工作台 · 简称「外骨骼 / DSH-Exo」，内部包名 / DSH 插件 ID：`dsh-workbench-v2`）的核心设计哲学是：**「小模型的支撑骨架，大模型的外挂工具箱，不限死任何东西」**——内核只保留 **16 个零耦合通用工程零件**、**4 大核心角色**（`coordinator`、`worker.dev`、`worker.research`、`qa.blackbox`）、**纯净 `/preview` 同源沙盘**（取消多余 Header 前置门槛）与 **3 条真底线**（防误杀人类审批、物理禁弹窗打扰人类、黑盒 QA 零放水），同时完整保留**角色级实时峰谷工单闸门**与**多光标半圆扇形防叠编队**，把体验拆成两副面孔：

- **日常小事**：界面上几乎隐形——DSH 原生顶栏、侧栏、输入框**一个按钮都不加**，只在右下角留一枚半透明「🦾 外骨骼」胶囊。
- **复杂工程**：工作台按对话需要，在右侧展开不遮挡主对话流的**灵动停靠坞**与 **3 层协作可视化**（活蓝图、任务看板、原型沙盘、编队星图与全息战术光标），并把工程拆成互不覆盖的切片工单交给分工明确的代理团队。

它为什么能让强大脑与便宜快速的 Flash 模型稳定配合？因为**给小模型提供物理能力封闭与黑盒验收支撑骨架，同时给大模型留足自由同源 `/preview` 与热插拔外挂工具箱通道，不限死任何扩展空间**。

## 六大设计原则

| # | 原则 | 一句话 | 落到产品上是什么样 |
|---|---|---|---|
| 1 | **能量最低点与状态大于动作** | 真值全落在 `.workbench/` 纯文本里，台面只是实时显影 | 不靠聊天记录硬扛记忆；换主控或 `♻️ 主控转生` 后零丢档接棒；工单由程序机械装配 |
| 2 | **沙盘 / 活蓝图 / 看板三层分离** | 图景先行：没完成图景的拆单只会产出一堆互不咬合的零件 | 原型沙盘管「终态长什么样」、活蓝图管「为什么这样做」、看板管「分几步改什么」，互不转述 |
| 3 | **大脑与手彻底分离，物理能力封闭** | 主控只强思考与派单、执行只干活、QA 只从住户视角验真 | 物理封闭越权工具：主控手里没有改源码的按钮，QA 手里没有读源码的按钮 |
| 4 | **黑盒 QA 两步判滑坡 + 先验后合** | 先测真机可用性，再对照定稿蓝图判有没有降级 | 唯一的验收出口；核心路径没测到就不许判通过；通过后先在主仓空跑合入再结单 |
| 5 | **做梦沉淀 + 前缀缓存冻结保护** | 教训入库，只在新会话启动时一次性注入 | 会话启动时一次性冻结注入记忆以保护前缀缓存，长会话中途提示词字节 100% 稳定 |
| 6 | **一切皆零件，向宿主做减法** | 装上即自己长出工具/面板/接口，停用即零残留退场 | 零横向引用的独立零件架构：16 个零件各自独立，单文件严控 `≤ 350` 行，停用即注销 |

## 一、活体工程导览：这个仓库自己就是教科书

我们用 `dsh-exoskeleton`（内部包名 `dsh-workbench-v2`）自己建了自己。所以整个建设过程**原样冻结在仓库里**，把仓库克隆下来、在 DSH 里打开这个工程目录，就能亲眼看到它是怎么从零长出来的。

| 你想看什么 | 打开哪里 | 你会看到 |
|---|---|---|
| 在线前端交互体验 | [GitHub Pages 在线预览](https://weiqiluo-hias.github.io/dsh-exoskeleton/) | 直接基于 `client/index.js` 运行的右侧停靠坞、编队星图、神经光束与工单小窗 |
| 完整设计真值 | `.workbench/blueprint.json`（**6 章 20 节**） | 从 6 条总纲红线逐层拆到 20 个小节，含真实甲方原话批注 |
| 真实切片工单 | `.workbench/tickets/done/`（T-0001 … 逐张排列） | 每张工单的正文、`usage-guide.md` 使用说明、`review.md` 黑盒验收长文 |
| 早期历史原型 | [`sandbox/tabletop-v2-sandbox.html`](sandbox/tabletop-v2-sandbox.html) | 早期独立浮窗概念原型（请克隆或下载后在本地双击用浏览器打开） |
| 排障的接缝真值 | [`docs/HOST-SEAMS.md`](docs/HOST-SEAMS.md) | 与 DSH 咬合的 7 个焊点、典型报错与自愈 SOP |

这些资产不是手写样板，而是**真实研发历程的脱敏副本**：瞬态运行锁、游标与 `evidence/` 取证截图已由忽略规则排除，只把核心真值版本化，脱敏由确定性脚本完成：

```bash
node scripts/curate-showcase.mjs --dry-run   # 先看会改哪些
node scripts/curate-showcase.mjs             # 本机绝对路径 → <workspace>，主目录 → ~
```

**台面导览（右侧不遮挡灵动停靠坞 + 3 层协作可视化）**：
- **右侧不遮挡停靠坞（Right-Side Studio Dock）**：多个工作台面板打开时自动合流进右侧边栏标签页（`🏔 沙盘` / `📐 蓝图` / `📋 看板` / `⚡ 动态`），切换标签保持后台 iframe 与输入草稿不丢失，绝不遮挡左侧主对话流；支持 `⊟` 上下双栏同屏、`⇥` 贴边收起为 `38px` 指示窄条、`⧉` 或拖拽拆出独立浮窗与一键归位；窄栏看板自动折叠 `0` 工单空列并全宽展示在场工单。
- **第 1 层 · `🕸️ 编队星图`**：实时事件流内置 1:1 像素级自适应深空星图，直观呈现「人类/远控 → 主控编排 → 执行/科研 → 黑盒 QA → 沙盘/合入」全链路状态，支持 **`✨ 演练流转`** 零 Token 走位预演，看板顶部同步附带紧凑迷你星图条。
- **第 2 层 · 跨面板神经关联光束**：蓝图章节与看板工单、主控与执行代理之间实时绘制贝塞尔能量连线与脉冲粒子。
- **第 3 层 · 自由同源 `/preview` 沙盘与多光标半圆扇形编队**：
  - **真同源 `/preview` 原型沙盘**：`/preview` 仅对 `.env`/`.git`/`.workbench` 等敏感路径与目录穿越返回 `403`，**不注 `CSP: sandbox` 与探针脚本**——原生支持外链 CDN、**ES Modules**、**`localStorage`**、**`.mp4` `206` Range 流式拖动**、父页直读 DOM 以及**沙盘 iframe 内虚拟光标落点**；本地桥接路由保留回环 + 同源保护，**取消多余 `X-Workbench-*` 自定义头门槛**，本机一行 `curl` 即可直接调 `/state` 或 `/tool`。
  - **全息战术光标 2.0 & `Micro-drift` / 双向光束 / 半圆扇形编队**：带四角锁定框、卡片右下角避让锚点（不遮挡标题）与双行律动意图铭牌，在场光标叠加 **`Micro-drift` 微漂移**与**双向能量光束脉冲**（默认并发 `maxConcurrentWorkers: 4`），点击铭牌即可**原地插话**；多光标聚集（间距 `< 28px`）时由 `applyCursorFlocking` 按**半圆扇形防叠展开**。

## 二、新手与进阶教程：快单、谷价省钱、热插拔扩展与主控转生

### 1. 日常一步快单（最轻）

单点修补、临时小任务走 `quick`，零前置仪式：

```text
wb_ticket  action: "quick"
           title: "把 README 的安装命令补上 Windows 版本"
           goal:  "写清 pwsh 下的等价命令，并实测能跑通"
```

它直接生成一张工单、拉起执行代理、交卷后自动进黑盒 QA。做完了想继续在原上下文里追加，就带 `reuseFrom: "T-0001"`（或 `"last"`）重挂回同一槽位，**保留全部热上下文**，零冷启动。

### 2. 复杂工程：同源 `/preview` 沙盘 → 活蓝图 → 切片派单

```text
① 聊方案      → wb_plan(draft)      随手把还没拍板的想法记进草稿本（不污染正式设计）
② 看同源沙盘  → wb_plan(preview)    注册/切换原型版本；自由加载外链 CDN，父页与人可直接交互直读 DOM
③ 拍板定稿    → 你在沙盘点「✓ 拍板定稿」，蓝图里每个模块锁死「形状 / 图景 / 功能」三条描述
④ 拆单派发    → wb_ticket(dispatch) 选「哪个蓝图模块 + 交给哪种角色」，引擎从磁盘零转述装配工单
⑤ 盯进度      → 看板四列 + 半圆扇形光标；需要纠偏就 wb_ticket(intervene) 带前缀原文追加并 steer 推送
```

派单支持 `hold: true` 攒进待派池，等你在看板确认后一键 `release` 全部开闸；`dependsOn` 声明前置依赖，前序合入 `done/` 后自动解锁。**工单正文由程序装配，模型只负责选模块与角色**——把最容易出错的「口头传话」归零。

### 3. 🌙 实时谷价抓取与错峰省钱发车教程

工作台内置**角色级实时峰谷工单闸门**（零硬编码过期日历，全部运行时实时抓取）：

1. **开启入口**：在 DSH 打开 **设置 → 外骨骼工作台 → 🌙 角色级实时峰谷工单闸门**，点 **「🔄 立即刷新实时数据」** 即可实时抓取 DeepSeek 官方峰谷时段与当年法定节假日。
2. **两档守卫策略**：
   - **`仅新单等谷价（new-only，推荐）`**：已经在跑的工单稳妥做完再停，新单排队等待入谷（自动加 `+5s` 防漂移缓冲后开闸）；
   - **`全守卫跨谷续跑（checkpoint）`**：峰前 `5 分钟` 自动向运行中 Worker 推送存档提醒把进度写入 `ticket.md`、`1 分钟` 避开合入安全停机，下个谷价到来时自动从原工作树槽位 `reuseFrom` 无损续跑。
3. **不卡主控与急单豁免**：只拦配置了分时计价模型（如 `deepseek*`）的 Worker；外部 ACP 主控、黑盒 QA 与原型沟通白天照常推进；看板待派卡片随时可点 **「⚡ 急单」** 单单立即放行。

### 4. `♻️ 主控转生`、`wb_vault` 双账本记忆与 KV Cache 零锁死保护

- **`♻️ 主控转生`**：长会话对话变慢或上下文变重时，可在设置页点击 **「♻️ 主控转生」**、直接在对话/手机端发送 **「主控转生」**（或跑 `node scripts/wb.mjs reincarnate`）：工作台会自动新建一个干净的主控会话，并从磁盘自动注入 `blueprint.json`、工单队列与知识库摘要，桌面端收到 `coordinator.reincarnated` 后自动跟跳，零记忆丢失继续协作。
- **`wb_vault` 双账本与零首轮锁死保护**：支持长期账本（`USER.md` / `wiki` / 按工作区隔离的 `journal.jsonl` 教训沉淀，检索时基于 **`mtime` 增量自动重建** SQLite FTS5 索引）与短期项目便签（`ttlHours` / `scope:"transient"`，自动过期归档不污染冻结 `USER.md`）；`loader/index.js` 首轮记忆预热竞态不再把空串 `""` 永久锁进 `sessionFrozenMemory`，确保新会话 KV Cache 前缀稳定命中。

### 5. 🧩 热插拔生态扩展教程（以 `mobile-companion.mjs` 多工作区跨端闭环为例）

往工作区 `.workbench/parts/` 或全局 `~/.dsh/workbench-v2/parts/` 丢入单文件 `.mjs` / `.ts` 或带 3 行 `# @wb-part` 头的 `.py`，**无需改动内核、无需重新编译**，工作台即刻热长出新工具、角色与 HTTP 路由，并同步出现在「设置 → 外骨骼工作台」开关及 `scripts/mcp-bridge.mjs`（动态读取 `/state`）中；`builtin: true` 核心角色（`coordinator` / `worker.*` / `qa.blackbox`）会自动按角色类别动态放行热插拔工具（如 `wb_mobile`），无需修改宿主硬编码名单。

以随仓官方零件 **[`examples/parts/mobile-companion.mjs`](examples/parts/mobile-companion.mjs)** 为例，实现电脑 ↔ 手机（兼容 `ShellMind` 等任意无线移动伴侣端）多工作区跨端闭环：

1. **零点击懒挂载 / 一键热装入**：在「📱 手机遥控」点 **「🧩 一键装入无线移动伴侣扩展零件」**，或首次请求任意 `/remote/mobile/*` 路由时由前缀代理零点击自动播种并热挂载（也可手动复制到 `~/.dsh/workbench-v2/parts/mobile-companion.mjs`）。
2. **免重启长出多租户网关、自描述协议与开放工具**：`dropin-parts` 热加载后，免改内核长出**多工作区共享 `:8952` 多租户网关**（`GET /remote/ping` 报告 `workspaceCount`、`POST /remote/mobile/{poll,result,artifact}`）、**对 `coordinator` / `worker` / `qa` 全开放的 `wb_mobile` 工具**、以及 **`skipQa: true` 的 `worker.errand`（外勤轻骑）角色**；同时内置 **`GET /remote/skill.md`**（支持 `?token=` / `Bearer` / 回环免密）与 **Streamable HTTP `POST /remote/mcp`**，点 **「📋 复制 AI 接入引导卡」** 即可把自描述说明书、MCP 地址与伴侣能力清单一键交给任意 AI 客户端。
3. **伴侣 `manifest` 吸收与跨端实拍直达沙盘**：配对时自动吸收 `/companion/manifest` 并在 `/state`、`wb_remote(guide)` 与 `wb_orchestrator(status)` 透出 `companionSummary` 与 `manifest`（`ops` / `savedRecipes` / `recentApps`）；调用 `wb_mobile` 传入 `registerPreview: true` 时自动透传 `includeScreenshot: true`，将手机端实拍图直接落盘注册到同源 **原型沙盘** 并唤醒工单；同时支持 **`急单：xxx`**（豁免峰谷）、**`草稿：xxx`**（直落草稿本）与 **`GET /remote/state?sinceSeq=<n>`**。
4. **📡 `:8953` + UDP `:8954` + mDNS `_dsh-exoskeleton._tcp.local.` 自动发现与 `:8952` 顺延**：当 `:8952` 遇到 `EADDRINUSE` 端口占用时自动顺延 `8955..8962 -> 0` 并报告 `lanFallbackFrom`；UDP `:8954` 应答 `DSH_EXOSKELETON_FIND_HUB` 且同步开启 RFC 6762/6763 **mDNS `_dsh-exoskeleton._tcp.local.`** 应答器；点 **「🔍 扫描局域网手机」**（`POST /remote/mobile/discover` 统一返回 `found` / `phoneHost` / `pairError` / `devices`）支持 **Tailscale `100.64.0.0/10`**、真实子网掩码广播、**ADB 回环隧道**（`127.0.0.1:18953`）与 **DHCP 换 IP 自愈**。
5. **📱 零依赖纯 ES5 SVG 二维码直连 + `lanMobileUiUrl`**：前端内置纯 ES5 ISO 18004 SVG 二维码生成器（`37-a-qr-svg.js`），直接对 `candidateUrls` 与 `/remote/state` 暴露的 `lanMobileUiUrl`（真实局域网 `/remote/ui`）生成高清矢量二维码，手机扫码即连兼容伴侣客户端或自带遥控网页。
6. **🔌 零硬编码 `RoleToolGrant` + `/preview` 第三方领域插件生态**：任何第三方领域插件（例如计算化学/科研工具集或自定义 MCP 服务器）只需通过单文件外挂的 `roleToolGrants`（或 `chassis.registerRoleToolGrant` / `config.roleToolGrants`）声明精确工具名或前缀 `*` 授权，即可在不改内核任何代码的前提下接入各角色权限与 `/preview` 同源沙盘（`tools.deny` 红线永远不可绕过）。外部科研插件参考示例：[ChemSmith](https://github.com/WeiQiLuo-HIAS/chemsmith)。

### 6. 💬 人类↔任意角色 & 跨角色双向协作对话通道

除了单向干预与尾部同步脉冲，工作台现提供全链路双向对话能力：

- **点击即聊（`💬 双向对话` 气泡小窗）**：点击 `🕸️ 编队星图` 中的任意角色节点（`🧭 主控编排`、`🛠️ Worker`、`🔍 黑盒 QA`）、在场战术光标或看板工单，即可打开 **`💬 双向对话`** 气泡窗，底层直连 `POST /api/workbench-v2/dialogue` 与 `GET /api/workbench-v2/dialogue`。
- **跨角色定向寻址与自动唤醒（`wb_sync`）**：支持 `@coordinator`、`@qa`、`@worker.<role>`、`@T-xxxx`、`@human`、`@all` 定向寻址，并可附带 `ticketId`、`urgent`、`needDecision` 与 `options` 参数。目标代理空闲时自动通过 `driver.send` 唤醒并把回复自动捕获回传至气泡；忙碌时温和退避走 `<sync-pulse>` 尾部送达（传 `urgent: true` 可立即插话唤醒）。
- **4 轮防乒乓熔断与裁决直推**：跨代理连续自动协商内置 **4 轮熔断器**（达上限自动暂停唤醒并交回主控/人类接管）；带 `needDecision: true` 的求助消息会自动登记进 `questions.json` 待裁决问题，一旦人类或主控完成 `resolve_question` 拍板，结论会立即推回等待中的原工单 Worker。

### 7. 🧭 透明动作表盘 · 确定性终态回执 · 单槽位保留现场重拉

不给长耗时工具加粗暴超时断头台，而是把“真在干活还是已经停转”透明照进星图与气泡窗，并在卡死时完整保住半成品代码原地换将：

- **透明动作表盘（`sessionActivity` / `session.activity` SSE）**：编队星图与角色气泡顶部实时展示当前工具与已耗时长（**`🛠️ activeTool · elapsed`**，如 `🛠️ python_exec · 1m12s`）；若执行代理轮次已停但未调用 `wb_submit` 交卷且无未决裁决问题，立即亮起琥珀警示 **`⏸️ 已停轮次·未交单`**。
- **确定性终态回执（零超时误杀）**：支持 ACP **`driver.stop()`** 精准中止与解耦 **`turnTimeoutMs`** 的不限时长慢模型回合（默认并行上限 `maxConcurrentWorkers: 4`）；Worker 失败时通过 `wakeCoordinatorOnSessionFailure` 发射 `session.failed` 并真实唤醒主控；回合结束由 `checkWorkerUnsubmittedIdle` 核对 4 项确定性事实（无活跃工具且宿主 `turnState !== "running"`、工单仍在 `in-progress`、无未决裁决问题、非谷价暂停），精准判别静默停滞并唤醒主控，绝不误杀长耗时慢任务。
- **全宿主双空闲静默重启**：当修改 `loader/*` 外壳需要重启 DSH 时，`host-reloader` 自动检测全宿主多工作区空闲并触发静默重启接回；仅改 `parts/*` / `core/*` / `client/index.js` 则直接热更新生效。
- **单槽位保留现场重拉（`🔄 重拉工位`）**：点星图 / 气泡窗 / 浮窗上的 **「🔄 重拉工位」**，或调用 **`POST /api/workbench-v2/sessions/recycle`** / **`wb_orchestrator(action="recycle")`**，即可安全中止卡住的 Worker/QA 会话、完整保留隔离 Worktree 目录与未提交改动，并把 `git status` / `diff --stat` 摘要注入新会话原地从断点续跑（禁止对 `coordinator` 主控使用）。

## 三、跨端与远程互联：自由跨模型配队

`dsh-exoskeleton` 不绑死单一模型厂商：你可以把强模型请上主控与独立黑盒 QA 座位，把高频并发施工交给便宜快速的 DeepSeek Flash，全部在 **设置 → 外骨骼工作台 → 角色模型分工** 里按渠道分组勾选。

### ① 内接模式：把本机外部强模型接成主控 / QA（ACP，免海外 API）

如果手里有支持 **ACP（Agent Client Protocol）** 的本地客户端（如 `agy acp --stdio`、任意 `xxx acp`），工作台内置**零依赖通用 ACP JSON-RPC 2.0 over stdio 路由槽**，直接把它挂进 DSH 模型下拉框：支持原生看图、白盒思考流式输出、按 `session/new.mcpServers` 零污染注入 `wb_*` 工具以及原生审批卡片拦截。

### ② 外接主控标准样板：让任意外部客户端驱动 DSH 车间

习惯用 Antigravity / Claude Code / Codex / OpenCode 当主控，只想把 DSH 当隔离施工队？

- **路线 A · 一键发放门铃（🔌 跨端大脑触手，推荐）**：调 `wb_bridge(action:"link", targetId:"antigravity" | "claude-code" | "codex-cli" | "opencode" | "workspace-agents")`，把一段约 15 行的休眠门铃 `SKILL.md` 写进对应客户端官方技能目录，唤醒时自动读取「活说明书」，拔除按托管指纹校验零误删。
- **路线 B · 命令行直驱**：

```bash
node scripts/wb.mjs bind                         # 把当前工作区绑成主控（外部身份）
node scripts/wb.mjs plan overview --title "..."  # 写总纲红线
node scripts/wb.mjs dispatch <nodeId> worker.dev # 从蓝图节点切出执行工单
node scripts/wb.mjs watch --timeout 1800         # 阻塞式等里程碑（SSE + 游标防丢）
node scripts/wb.mjs status                       # 四列看板 + 待裁决问题
node scripts/wb.mjs doctor                       # 宿主 7 大焊点体检
```

### ③ 手机远程遥控（自描述网关 + `mobile-companion.mjs` 无线伴侣生态）

- **极简核心远程网关与自描述 MCP（`remote-commander`）**：内置 `POST /api/workbench-v2/remote/command`、`GET /remote/state?sinceSeq=<n>`、`remote.notify`（SSE / 可选 HMAC Webhook）、免插件网页 `GET /api/workbench-v2/remote/ui`、`wb_remote(action:"guide")`（对接 `dsh-im`），以及 **`GET /remote/skill.md`**（`?token=` / Bearer / 回环免密）+ **Streamable HTTP `POST /remote/mcp`** + UI 一键 **「📋 复制 AI 接入引导卡」**；对着未绑定主控的新工程发远程需求时自动拉起主控会话并转达。
- **热插拔无线伴侣零件 [`examples/parts/mobile-companion.mjs`](examples/parts/mobile-companion.mjs)**：支持点击安装或访问 `/remote/mobile/*` **零点击懒挂载**，免改内核热长出 `:8952` 局域网/热点 HTTP 网关（`GET /remote/ping`、`POST /remote/mobile/{poll,result,artifact}`）、**`:8953` + UDP `:8954` + mDNS `_dsh-exoskeleton._tcp.local.` 免防火墙主动发现与双向反连协议**、`manifest` 吸收与 `companionSummary` 透出、`wb_mobile` 工具（对 `@coordinator` / `@worker.*` / `@qa.blackbox` 动态放行，且 `registerPreview: true` 自动透传 `includeScreenshot: true`）与 `skipQa: true` 的 `worker.errand` 外勤角色。

## 四、16 个零耦合零件

有自动化架构门禁（`npm run check:parts`）硬性保证：**16 个零件零横向互相引用、非测试源文件严格 `≤ 350` 行、零第三方运行时 npm 依赖**。

| 零件 ID | 做什么用 | 外部环境要求 |
|---|---|---|
| `worktree-isolation` | 三种隔离驱动（独立工作树 / 影子目录 / 共享目录），槽位重挂载 + 先验后合冲突中止护栏 | 无（Git 仓自动启用） |
| `python-runtime` | 按会话与工作区隔离的常驻 Python 解释器：变量跨轮持久、超时自愈、直接看图、大日志自动落盘 | `python` |
| `knowledge-vault` | 纯文本知识库（笔记 / 日志 / 个人偏好）+ Node 24 内置 SQLite FTS5 全文检索 | 无 |
| `temporal-pulse` | 贴近宿主工具流程，仅在有未读跨代理消息时尾部追加轻量同步脉冲（静默严格 0 字节） | 无 |
| `role-confinement` | 可继承角色体系 + 物理封闭提问与越权工具（执行层无法弹窗打扰人类） | 无 |
| `blueprint-board` | 三面蓝图、草稿本、原型版本与并排对比、四目录看板、零转述派单与快单、实时干预 | 无 |
| `blackbox-qa` | 常驻黑盒验收出口、防替身判通过硬门禁、滑坡核查、先合后归档 | 无 |
| `session-orchestrator` | 会话绑定、槽位并行与 `reuseFrom` 热复用、并发上限、无人自动开局与 `♻️ 主控转生` | 无 |
| `dropin-parts` | 单文件热收录槽：监听 `.workbench/parts/`（及全局槽）脚本投稿，零编译热长出 | 无（`.py` 需 `python`） |
| `execution-guard` | 机械护栏：防误杀人类审批红线、验收方禁读源码、写前真语法检查 | 无 |
| `overlay-drawer` | 右侧不遮挡停靠避让坐标分配、多端钉住主权同步、按工作区路由的宿主 HTTP 桥接 | 无 |
| `virtual-cursors` | 右侧灵动停靠坞（标签/`⊟`/`⇥`/`⧉`）、3 层编队星图/神经光束/全息光标 2.0 与设置页 | 无 |
| `external-router` | 通用 ACP stdio 外源路由槽：看图、白盒思考、零污染工具注入、审批桥 | 已登录对应 ACP CLI |
| `client-bridge` | 跨端大脑触手：探测外部客户端技能目录，安全插拔 15 行门铃 + `/manual` 活说明书 | 无 |
| `host-reloader` | 双层自更新：99% 改动 `0.1s` 原地热换芯；1% 外壳改动在 Windows 空闲静默自启并接回工程 | 仅 Windows 提供静默自启 |
| `remote-commander` | 手机遥控与远程通知：通用插座、AI 引导接入剧本、单文件样板、免插件手机网页及 `dsh-im` 适配 | 无（可选对接 `dsh-im`） |

三种用法随你：**整装**（设置页逐个启停，关掉即注销且 0 token 消耗）、**热加**（往 `.workbench/parts/` 扔 1 个文件）、**拆走**（读 [`parts-manifest.json`](parts-manifest.json) 单独拷走所需零件）。

## 五、它是怎么跑起来的

- **两层结构，升级不断链**：外层是几乎不变的静态「保护壳」（`loader/index.js`），只在 DSH 启动时把能力入口注册一次；里层是「无状态内核」（`dist/releases/v*/kernel.mjs`），所有真值落在磁盘。升级工作台本身时在新副本校验通过后原子切指针，异常 **200ms** 自动回滚，工具一毫秒都不会消失。
- **Electron CSP 安全 `0.1s` 无感热换芯**：前端热更器在宿主启用严格 CSP（禁用 `eval`）时自动回退至同源 `<script src>` 加载；绝大部分前后端与角色改动构建完即在原地生效，正在输入的草稿与展开的停靠坞原样保留。极少数改到启动保护壳时，Windows 端仅给一条轻提示并在宿主空闲时静默重启接回，其他平台明确提示手动重启。

> 想看它咬合 DSH 的 7 大接口焊点与自愈流程，见 [`docs/HOST-SEAMS.md`](docs/HOST-SEAMS.md)。

## 六、仓库结构与二次开发

```text
dsh-exoskeleton/                 # 内部包名 / DSH 插件 ID：dsh-workbench-v2
├── loader/                      # 静态保护壳（工具代理注册、工作区内核池、热换芯与回滚）
├── core/                        # 极薄底板（5 大正交契约、时间轴与全链路 E2E）
├── parts/                       # 16 个零横向耦合独立零件（非测试源码均 <= 350 行）
├── examples/parts/              # 标准单文件热插拔生态样板（如 mobile-companion.mjs）
├── client/index.js              # 预编译好的 DSH 前端叠层包
├── dist/                        # 预编译内核版本、contracts 与 boot.py
├── docs/demo/index.html         # GitHub Pages 在线交互体验页（直连真实 client/index.js）
├── sandbox/                     # 早期独立浮窗历史原型（请克隆后本地双击打开）
└── scripts/                     # esbuild 打包、架构门禁、脱敏脚本与 doctor 体检工具
```

只有在**修改了插件源码**之后才需要本地构建与全量回归（需 Node.js ≥ 24）：

```bash
cd dsh-exoskeleton
npm install
npm run verify     # 类型检查 + 16 零件零耦合/350行门禁 + 29套/394个单测 + 打包
```

## 七、DSH 版本升级与 Agent 自愈排障

DSH 宿主升级后若出现「面板空白 / 派单没反应 / 审批卡片不弹」这类异常，先运行焊点体检：

```bash
node scripts/wb.mjs doctor          # 输出 14 项检查的 [PASS]/[WARN]/[FAIL] 与焊点编号
node scripts/wb.mjs doctor --json   # 机读 JSON（存在 FAIL 时退出码为 1）
```

按照 ① 跑 `doctor` 定位焊点编号 → ② 对照 [`docs/HOST-SEAMS.md`](docs/HOST-SEAMS.md) 只修该条接缝 → ③ `npm run verify` 后重跑 `doctor` 的三步走纪律，可以直接让你的 Agent 自行诊断修复。

## 常见问题（Q&A）

- **Q：为什么在手机上点开 GitHub 链接只有文字介绍，看不到使用界面？**  
  **A**：GitHub 仓库页本身就是放源码和说明书的站点，不是运行软件的网页。如果你想先看看界面长什么样、点点看板和编队星图，请直接打开 **[在线交互体验页](https://weiqiluo-hias.github.io/dsh-exoskeleton/)**。
- **Q：我手机上下载的那个官方 DeepSeek App（或者网页版 `chat.deepseek.com`）能装这个插件吗？**  
  **A**：**不能。** 手机官方 DeepSeek App 和公开网页版都不开放第三方插件接口，也无法读写你电脑上的项目文件。`dsh-exoskeleton` 需要装在电脑端运行的开源宿主 **[DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness)** 里。
- **Q：那出门不在电脑前的时候，手机还能用来干什么？**  
  **A**：电脑端 DSH 装好 `dsh-exoskeleton` 后，你可以用内置的 **「手机遥控与远程通知」**（免插件网页 `/api/workbench-v2/remote/ui` 或通过 `dsh-im` / Webhook 接进常用聊天软件），在手机上随时给电脑上的开发团队发任务、收进度通知、拍板审核甚至触发 `主控转生`。
- **Q：「把 GitHub 链接发给 AI 帮你装」是发给哪个 AI？**  
  **A**：发给你**电脑上**的 DSH，或者电脑端能操作本机终端与目录的 AI 编程助手（如 Claude Code、Antigravity、Codex 等）。不要发给无法操作你电脑硬盘的手机聊天 App。
- **Q：这套工作台和 Claude Code / Antigravity / Codex 是竞争关系吗？**  
  **A**：不是。`dsh-exoskeleton`（外骨骼 / DSH-Exo）做的是中立的多模型驾驶舱与纯文本磁盘护栏：你可以直接把它们通过 ACP 或 **`🔌 跨端大脑触手`** 请进来当主控大脑或独立黑盒 QA，底层再搭配高性价比的 DeepSeek 执行代理并发写代码与跑实验。

## 八、灵感与致谢

- **DeepSeek Harness (DSH)**：一切皆插件的 Cordis 宿主架构，以及原生工具权限与界面叠加能力。
- **[2youg1/sprawling-agents](https://github.com/2youg1/sprawling-agents)（`Mei` & `Sprawling`）**：单工具持久 Python 运行时、追加式 Ledger 思路与纯文本记忆理念。
- **[mashanglinyu/luanyujia-workbench](https://github.com/mashanglinyu/luanyujia-workbench)**：「一切皆零件」可拆装工作台理念与外壳/热更新分离实践。
- **Sakana AI · Continuous Thought Machines (CTM)**：将时间节拍与跨单元同步引入推理过程的启发。

## License

MIT

# DSH 外骨骼工作台（dsh-exoskeleton）

**👉 免安装在线点开即玩：[https://weiqiluo-hias.github.io/dsh-exoskeleton/](https://weiqiluo-hias.github.io/dsh-exoskeleton/)**（电脑/手机浏览器打开就能直接点界面、体验看板和编队演示） · **简体中文** · [English](README.en.md) · [3 分钟装好](#三3-分钟装好--第一次怎么用) · [开源外骨骼生态](#二我们的开源外骨骼生态) · [常见问题](#四常见问题qa)

**DSH 外骨骼工作台**是装在电脑端 **[DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness)** 上的免费开源插件：它给 AI 装上一套可拆装的「团队协作外骨骼」——**平时聊天几乎隐形（只在右下角留一个小按钮），遇到做网页、写软件或跑实验的大活时，立刻让强模型当总指挥和独立质检员，带着几个便宜快速的模型在各自隔间里并行干活、先让你看效果图拍板再动手、半夜半价时段自动跑重活，出门还能用手机远程遥控。**

![DSH 外骨骼工作台界面预览](docs/assets/preview.png)

*界面效果预览：左边照常和 AI 聊天，右边同屏展开蓝图、看板、编队星图与实时光标；点开上方在线体验页可以直接用鼠标点着玩。*

---

## 一、它能帮你解决哪 6 件烦心事？

1. **强弱模型各司其职，既不跑偏又省钱**：贵而聪明的强模型坐镇当「总指挥」和「独立质检员」，只管拆方案、盯全局和真机验货；便宜快速的模型当「施工员」，关进各自独立隔间里并行写代码或跑数据，互不覆盖，也不允许自己给自己打满分。
2. **先看效果图拍板再动手，点谁都能现场插话**：做界面或改功能前，先在右侧实时沙盘看清样子，你点一下「拍板定稿」才正式拆单；干活过程中点开看板卡片、星图节点或小光标，随时像微信聊天一样给任意成员插话纠偏。
3. **后台卡死亮黄灯，一键原地换人不丢进度**：长任务再也不怕超时被误杀；要是哪个成员真的卡住停转没交卷，面板会立刻亮黄灯提醒，点一下「重拉工位」就能保住已写好的半成品、原地换一个新会话接着干。
4. **半夜半价时段自动发车，急单照样随时插队**：开启「角色级实时峰谷闸门」后，自动避开白天高价时段、等到夜间半价窗口再放行批量重活（白天有急事点一下「急单」也能立刻插队），强模型总指挥和质检员白天照常不停工。
5. **聊太久变慢？「主控转生」零失忆接力**：对话长了模型容易糊涂，点一下「主控转生」就能换上全新干净的总指挥窗口，所有方案、进度和经验笔记自动从硬盘接过来，丝滑续跑不丢记忆。
6. **出门手机扫码遥控，不想要的功能随时关**：手机扫一下二维码就能远程看进度、下指令、拍板审核甚至收实拍图；所有功能零件都能按需逐个开关，关掉就彻底零打扰。

---

## 二、我们的开源「外骨骼」生态

我们把日常做研发与做科研最顺手的工具拆成了三块开源积木——各自能独立使用，合在一起就是一整套从手机随身拍到电脑自动算的完整外骨骼：

| 项目 | 开源地址 | 它负责什么 |
|---|---|---|
| 🖥️ **DSH 外骨骼工作台（`dsh-exoskeleton`）** | [GitHub 仓库](https://github.com/WeiQiLuo-HIAS/dsh-exoskeleton) · [在线体验](https://weiqiluo-hias.github.io/dsh-exoskeleton/) | 电脑端多模型协作指挥舱：负责拆方案、隔间并行施工、独立黑盒验收、峰谷省钱调度与手机远程总控。 |
| 📱 **ShellMind（随身外骨骼）** | [GitHub 仓库](https://github.com/WeiQiLuo-HIAS/ShellMind) | 手机上的随身拍档：出门在外语音/拍照发需求、扫码无线连上电脑工作台、把现场照片或手机画面直接投进电脑沙盘。 |
| 🧪 **ChemSmith（化学科研外挂）** | [GitHub 仓库](https://github.com/WeiQiLuo-HIAS/chemsmith) | 面向化学实验与科研的即插工具箱：配比核算、机理推导与论文级反应图示绘制，插上即被各角色安全调用。 |

- **✨ 三合一真实使用画面**：在实验室里，打开手机上的 **ShellMind** 拍一张手写实验记录照片，无线传回电脑端的 **DSH 外骨骼工作台**；总指挥立刻把计算和画图任务派给搭载 **ChemSmith** 的科研与验收团队，算清当量并把论文级反应图示直接摆进电脑预览沙盘；你在手机上点一下确认，全套结果与文档已经落盘归档。
- **🔓 完全开放，不绑死任何工具**：不只是这三件套——无论你平时用 **Claude Code、Antigravity、Codex、OpenCode** 当总指挥，还是自己写了一个行业专用小脚本或外部工具，都可以随时接进来当大脑或外挂，绝不锁死你的工作流。

---

## 三、3 分钟装好 & 第一次怎么用

> **先不想装？直接点开试玩**：访问 **[https://weiqiluo-hias.github.io/dsh-exoskeleton/](https://weiqiluo-hias.github.io/dsh-exoskeleton/)**，手机和电脑浏览器都能直接点看板、切星图、试「演练流转」。

### 第 1 步：准备电脑端 DeepSeek Harness（DSH）

去 **[DeepSeek Harness 官方仓库](https://github.com/deepseek-ai/deepseek-harness)** 下载并装好电脑端程序（Windows / macOS / Linux 都可以）。*注：手机上下载的官方 DeepSeek App 无法安装插件。*

### 第 2 步：两种零门槛安装方式（任选其一）

- **方法 A · 图形界面一键粘链接（推荐）**：打开电脑端 DSH → 左侧栏点 **插件 → 添加插件** → 粘贴 `https://github.com/WeiQiLuo-HIAS/dsh-exoskeleton` → 点击 **安装** 即可，不用敲任何命令行。
- **方法 B · 复制一句话让电脑里的 AI 帮你装**：如果你电脑上已经开着 DSH 或其他电脑端 AI 助手，把下面这句话直接发给它：

```text
帮我把 https://github.com/WeiQiLuo-HIAS/dsh-exoskeleton 安装成电脑端 DeepSeek Harness (DSH) 插件，并帮我确认已经启用成功。
```

### 第 3 步：第一次怎么用？（直接说人话就行，不用背任何指令）

1. **选好搭档与省钱开关**：打开 DSH 的 **设置 → 外骨骼工作台**，给总指挥、施工员、质检员分别选好你顺手的模型；想省钱可以顺手打开「夜间谷价排队」。
2. **像平时一样用自然语言提需求**：
   - *小改动直接做*：「帮我把导出表格默认加上中文表头兼容性，做完帮我测一遍再交付。」（工作台会自动拉出小工单，做完自测直接合入。）
   - *大工程先看样再干*：「帮我做一个带趋势图的实验数据整理工具，先出预览页面让我确认布局，我拍板后再拆成几块并行开发并做黑盒测试。」（它会先让你看图拍板，再开多路施工并做独立验货。）
3. **出门用手机连上电脑**：点右下角 **`🦾 外骨骼 → 📱 手机遥控`**，用手机浏览器或 **ShellMind** 扫一下屏幕上的二维码，就能在手机上实时看进度、发急单或拍板。

---

## 四、常见问题（Q&A）

- **Q：为什么在手机上点开 GitHub 链接只有文字说明，看不到操作界面？**  
  **A**：GitHub 是存放开源代码和说明书的地方，不是直接运行界面的网址。想立刻点开界面体验，请直接访问 **[在线交互体验页](https://weiqiluo-hias.github.io/dsh-exoskeleton/)**。
- **Q：手机上装的官方 DeepSeek App（或网页版聊天窗口）能直接安装这个插件吗？**  
  **A**：**不能。** 手机 App 和网页版聊天窗口没有插件安装入口，也无法读写你电脑硬盘上的文件；本插件必须装在电脑端的 DeepSeek Harness（DSH）里。
- **Q：那装在电脑上之后，我出门在外用手机还能干嘛？**  
  **A**：电脑端跑起来之后，用手机扫工作台里的二维码打开远程控制页，或者搭配 **ShellMind**，就能在外面随时给电脑团队派发任务、接收完工提醒、拍照回传资料或远程拍板。
- **Q：「把安装那句话发给 AI」是指发给哪个 AI？**  
  **A**：发给你**电脑上**已经装好的 DSH，或者能够操作你电脑文件夹的桌面端 AI 助手（例如 Claude Code、Antigravity、Codex 等），不要发给手机聊天软件。
- **Q：它和 Claude Code、Antigravity、Codex 是竞争替代关系吗？**  
  **A**：**不是竞争，而是搭档。** 外骨骼工作台做的是中立的协作底座：你可以把任意拿手的强模型请进来当「总指挥」或「独立质检员」，再让高性价比模型负责大量并行施工与验真。

---

## 五、进阶原理、外部工具接入与开发者指南

*以下折叠区面向开发者、命令行用户与需要扩展自定义工具的高级玩家，普通用户无需展开。*

<details>
<summary>📦 1. 目录结构、命令行安装、构建校验与自愈体检（开发者向）</summary>

```text
dsh-exoskeleton/                 # 包名 / DSH 插件 ID：dsh-workbench-v2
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

- **DSH Web / CLI 安装**（注：`desktop` profile 由桌面端独占，请勿在命令行跑 `dsh plugin --profile desktop`）：
  ```bash
  dsh plugin --profile web install WeiQiLuo-HIAS/dsh-exoskeleton
  # 或先克隆本地再挂载：
  git clone https://github.com/WeiQiLuo-HIAS/dsh-exoskeleton.git
  dsh plugin --profile web add <本仓库本地路径>
  ```
- **修改源码后的构建、回归与焊点体检**（需 Node.js ≥ 24；更多细节见 [`docs/blueprint.md`](docs/blueprint.md)、[`docs/HOST-SEAMS.md`](docs/HOST-SEAMS.md) 与 [`CHANGELOG.md`](CHANGELOG.md)）：
  ```bash
  npm install
  npm run verify                 # tsc --noEmit + check:parts + vitest run (29套/394测试) + esbuild打包
  node scripts/wb.mjs doctor     # 宿主 7 大焊点 14 项检查（支持 --json）
  node scripts/curate-showcase.mjs --dry-run
  ```

</details>

<details>
<summary>🧩 2. 六大架构原则、双层热更新与 16 个零耦合零件清单</summary>

1. **能量最低点与状态大于动作**：真值落盘于 `.workbench/`（`blueprint.json`、`questions.json`、四列工单与事件日志），支持 `reuseFrom` 热复用槽位与 `skipQa` 直结，主控转生零失忆。
2. **沙盘 / 活蓝图 / 看板三层分离**：纯净同源 `/preview`（无 `CSP: sandbox` 与探针注入，支持 ES Modules / `localStorage` / `.mp4` Range / 父页直读 DOM）、活蓝图三轴锁定与零转述机械装配派单。
3. **大脑与手彻底分离，物理能力封闭**：通过 `tools.restrict` 与 `tools.deny` 物理封闭越权工具（主控无改码权、QA 无源码直读捷径、执行层禁弹窗）。
4. **黑盒 QA 两步判滑坡 + 先验后合**：先测真机可用性再对照定稿蓝图核查滑坡，通过后主仓安全合入再进 `done/`。
5. **双账本记忆 + 前缀缓存冻结保护**：`wb_vault` 区分长期账本（`USER.md` / `wiki` / `journal.jsonl` 按 `mtime` 增量重建 SQLite FTS5）与短期项目便签（`ttlHours`），`loader/index.js` 首轮预热保护 `sessionFrozenMemory` 不锁空串。
6. **一切皆零件，双层热换芯**：外壳 `loader/index.js` + 无状态内核 `dist/releases/v*/kernel.mjs`（异常 `200ms` 自动回滚），`client/index.js` 支持 CSP 安全原地热更新；`host-reloader` 在修改外壳时支持 Windows 全宿主双空闲静默自启；解耦 `turnTimeoutMs` 并发上限与 `checkWorkerUnsubmittedIdle` 确定性四项核查；多光标由 `applyCursorFlocking` 与 `Micro-drift` 实现半圆扇形防叠展开。

| 零件 ID | 职责摘要 | 零件 ID | 职责摘要 |
|---|---|---|---|
| `worktree-isolation` | 三种隔离驱动 + 槽位重挂载 + 安全合入 | `dropin-parts` | 监听 `.workbench/parts/` 热收录单文件零件 |
| `python-runtime` | 会话级常驻 Python、看图与大日志落盘 | `execution-guard` | 防误杀审批红线、QA 源码防火墙、写前语法检 |
| `knowledge-vault` | 纯文本知识库 + Node 24 内置 SQLite FTS5 | `overlay-drawer` | 右侧停靠避让坐标、钉住主权与 HTTP 桥接 |
| `temporal-pulse` | 有未读跨代理消息时尾部追加脉冲（静默 0 字节） | `virtual-cursors` | 灵动停靠坞、星图/光束/战术光标与设置页 |
| `role-confinement` | 可继承角色体系 + 物理封闭与动态授权 | `external-router` | 通用 ACP stdio JSON-RPC 2.0 路由槽 |
| `blueprint-board` | 三面蓝图、草稿本、`/preview` 对比与 `wb_ticket` | `client-bridge` | 跨端大脑触手 `SKILL.md` 门铃 + `/manual` |
| `blackbox-qa` | 常驻黑盒验收出口 `wb_review` 与先合后归档 | `host-reloader` | `0.1s` 热换芯 + Windows 空闲静默重启 |
| `session-orchestrator` | 会话绑定、并发槽位、重拉工位与主控转生 | `remote-commander` | 远程插座、`GET /remote/ui` 与 `wb_remote` |

完整零件元数据见 [`parts-manifest.json`](parts-manifest.json)，早期独立浮窗概念原型见 [`sandbox/tabletop-v2-sandbox.html`](sandbox/tabletop-v2-sandbox.html)。

</details>

<details>
<summary>🔌 3. 外部工具接入协议：ACP、门铃脚本、MCP、无线伴侣与 RoleToolGrant 扩展</summary>

- **ACP 外源路由与 `wb_bridge` 门铃**：支持将本地 `acp --stdio` 模型接入主控/QA 下拉框；也可用 `wb_bridge(action:"link", targetId:"antigravity" | "claude-code" | "codex-cli" | "opencode")` 写入约 15 行 `SKILL.md` 门铃或用 `node scripts/wb.mjs {bind,plan,dispatch,watch,status}` 直驱。
- **自描述远程网关与 Streamable HTTP MCP**：提供 `POST /api/workbench-v2/remote/command`、`GET /remote/state?sinceSeq=<n>`、`GET /remote/skill.md`（支持 `?token=` / `Bearer` / 回环免密）、`POST /remote/mcp`（动态读取 `scripts/mcp-bridge.mjs` 与 `/state`）以及免插件网页 `GET /api/workbench-v2/remote/ui`。
- **热插拔无线伴侣（[`examples/parts/mobile-companion.mjs`](examples/parts/mobile-companion.mjs)）**：支持一键热装入或访问 `/remote/mobile/*` 零点击懒挂载到 `~/.dsh/workbench-v2/parts/`，长出多工作区共享 `:8952` 网关（`EADDRINUSE` 自动顺延 `8955..8962 -> 0` 并报告 `lanFallbackFrom`）、`:8953` + UDP `:8954` + mDNS `_dsh-exoskeleton._tcp.local.` 自动发现（兼容 Tailscale `100.64.0.0/10` 与 ADB `127.0.0.1:18953`）、`wb_mobile` 工具与 `worker.errand`（`skipQa: true`）。
- **零硬编码 `RoleToolGrant` 单文件扩展**：第三方领域插件可通过单文件 `.mjs`/`.ts`/`.py`（丢入 `.workbench/parts/` 或 `~/.dsh/workbench-v2/parts/`）声明 `DropinModule.roleToolGrants`、`chassis.registerRoleToolGrant` 或 `config.roleToolGrants`，按精确工具名或前缀 `*` 授权各角色并无缝对接 `/preview` 同源沙盘（`tools.deny` 红线永远不可绕过）。

</details>

---

## 致谢

- **DeepSeek Harness (DSH)**：插件宿主架构与原生能力底座。
- **[2youg1/sprawling-agents](https://github.com/2youg1/sprawling-agents)**：持久计算环境、追加式账本与纯文本记忆灵感。
- **[mashanglinyu/luanyujia-workbench](https://github.com/mashanglinyu/luanyujia-workbench)**：「一切皆零件」可拆装工作台理念与外壳/热更新分离实践。
- **Sakana AI · Continuous Thought Machines (CTM)**：时间节拍与跨单元同步思路启发。

## License

MIT

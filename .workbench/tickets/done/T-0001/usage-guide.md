# T-0001 使用指南 · 右下角抽屉选单 + 独立毛玻璃浮窗

## 一句话

DSH 桌面上只留右下角「🧰 工作台」轻胶囊；点开是 **300px 选单抽屉**，点哪块才弹哪块的**独立毛玻璃浮窗**（可拖、可缩、可置顶、可 📌、可 ×），多窗自动左右错开；原生「设置 → 工作台」与浮窗设置页共用同一套全中文零件开关。

## 交付物（改了什么）

| 文件 | 作用 |
| --- | --- |
| `parts/virtual-cursors/client/00-core.js` … `60-overlay.js` | 客户端 UI 源片（常量/样式/状态/API/设置/布局/抽屉/面板体/浮窗框/光标/叠层），每片 ≤350 行、零跨零件 import |
| `parts/virtual-cursors/client/bundle.mjs` | 客户端打包单一真值：按名序拼源片 → 零 ESM 单文件，并做「可解析 + 无 import/export」硬断言 |
| `parts/virtual-cursors/client-overlay.js` | 入口片：`slots.inject("shell.overlay", …)` + `settings.section`，导出 `__internals` 供测试 |
| `scripts/build.mjs` | 构建改为调用 `bundle.mjs`，构建期即拒绝 ESM 语法 |
| `client/index.js` | 生成产物（1052 行、零 import/export），DSH 通过 `window.__ModuleLoader__` 加载 |
| `parts/virtual-cursors/index.test.ts` | 协议 + 交互测试：抽屉/单窗/双窗错开/拖缩钉关/存布局还原/SSE 光标/`surface.changed` |
| `tools/ui-harness/` | 黑盒验收 harness：真 React 19 + 无头 Chromium + CDP 真实鼠标 + 截图 |
| `.gitignore` | 忽略 harness 生成物 |

后端 `overlay-drawer`（`wb_surface`、`SurfaceController`、`/api/workbench-v2/*`、`surface.changed`）未改，直接复用。

## 安装与生效

1. 把本仓库作为本地插件装进目标 profile：
   ```bash
   dsh plugin --profile <name> add <本仓库路径>
   ```
2. 构建前端产物：
   ```bash
   npm run build        # 重新生成 client/index.js 与 parts-manifest.json
   ```
3. 让宿主重新加载客户端：按宿主现状重启 DSH，或等待 profile 重组 / 客户端 HMR 生效（本仓库客户端是单文件，改完需重新 build）。

## 日常操作

### 1. 右下角胶囊
- 平时只有半透明「🧰 工作台」胶囊，聊天区完全干净；右上角数字是当前打开的浮窗数。
- 点击 → 在其**正上方**展开抽屉；再点 → 收起。

### 2. 抽屉（300px，绝不遮挡中间聊天区）
- 2×2 四张核心面板卡片：**原型沙盘 / 蓝图与草稿本 / 任务看板 / 实时事件流**；已打开的卡片显示 `●`，未打开显示 `+`。
- 若还有其他零件注册了面板，会多出「外部插件面板」一组。
- 底部：`⚙ 设置与零件` · `存布局` · `还原` · 顶部 `全收起`。
- 点卡片是**开关**：关着就开这块，开着就收回；抽屉不因点击而关闭，方便连开两块。

### 3. 独立毛玻璃浮窗
- 标题栏拖动移动；右下角小三角拖动缩放（最小 280×200，自动钳制在视口内）。
- 点击浮窗任意处 → 置顶（z 轴提升 + 边框/阴影高亮）。
- `📌` 独立钉住：钉住的窗不会被自动呈递收回；未钉住的窗标题旁显示「· 临时呈递」。
- `×` 独立关闭，只关这一块。
- 多窗打开时自动左右错开（左道 x=240 避开 DSH 侧栏，右道贴 18px 视口边），互不覆盖；自动呈递的窗若与已开窗冲突，会本地避让而不是叠上去。

### 4. 存布局 / 还原 / 全收起
- `存布局`：把各窗位置、大小、钉住状态写入 `localStorage["dsh-workbench-v2.layout.v1"]`；拖动/缩放结束也会自动持久化。
- `还原`：一键按上次保存的位置大小重建（全部按钉住恢复）；没有存档时提示「暂无已存布局」。
- `全收起`：关闭所有浮窗（显式操作，含钉住窗）；之后仍可点胶囊重新唤出，无残留。

### 5. 设置与零件（两处同一套 UI）
- 原生入口：DSH **设置 → 工作台**（`settings.section`）。
- 浮窗入口：抽屉底部 `⚙ 设置与零件`。
- 能做什么：
  - 全中文逐零件启停（12 个零件；关闭即从 DSH 原生工具表注销，0 残留）→ `POST /api/workbench-v2/parts/toggle`；
  - `一键绑定当前工程为主控` → `POST /api/workbench-v2/bind`；
  - 角色模型覆盖（主控 / 执行 / 黑盒 QA，留空=沿用 DSH 当前模型）→ `POST /api/workbench-v2/config`；
  - `生成单文件零件样板`、`刷新状态`。

### 6. 自动呈递（给主控/代理用）
- 主控调用 `wb_surface(action="present", panelId, pinned, focus)` 后，前端经 SSE `surface.changed` 收到面板清单：
  - 空闲位置 → 精确采用服务端给的 rect；
  - 会压住已开窗口 → 本地重新分配空位；
  - 未钉住 → 标题显示「· 临时呈递」，可被后续自动呈递/收起回收。
- `wb_surface(action="pin")` 钉住的窗，客户端保持本地 rect 不被服务端覆盖。

## 开发与验收

```bash
npm run verify     # typecheck + check:parts + vitest(137) + build
cd tools/ui-harness && npm install && npm run accept   # 黑盒：16 项断言 + 8 张截图
```

- 黑盒报告：`tools/ui-harness/out/report.md` / `report.json`
- 截图：`01-clean.png`（干净桌面）、`02-drawer.png`（300px 抽屉）、`03-one-panel.png`、`04-two-panels.png`（左右错开）、`05-drag-resize.png`、`06-settings.png`、`07-cursor-surface.png`（彩色光标）、`08-auto-presented.png`（临时呈递）
- 实测环境：HeadlessChrome 157 / Edge 157，视口 1440×900，真实鼠标 `Input.dispatchMouseEvent`；**16/16 通过**。

### 工单能力对照

| 工单要求 | 证据 |
| --- | --- |
| 胶囊只展开 300px 抽屉，不弹居中四宫格，不自动开 4 面板 | 报告第 2/3 项 + `02-drawer.png` + 单测「抽屉打开后 panel 数=0」 |
| 点一块只开一块；再点第二块错开并存 | 报告第 4/5 项：`task-board@240,56` + `blueprint@992,56` 不重叠；单测断言 rect 不相交 |
| 拖拽 / 缩放 / 置顶 / 📌 / × / 存布局 / 还原 / 全收起 | 报告第 6–11 项 + 单测（拖 60/30、缩 60/50、pin 翻转、还原尺寸一致） |
| 原生 settings.section + 浮窗设置页：全中文开关 / 绑定 / 角色模型 | 报告第 12 项 `parts=12 roles=3 toggle=worktree-isolation bind=ok` + `06-settings.png` |
| client/index.js 零 ESM，`__ModuleLoader__` 注册两个 slot，verify 全绿 | 单测断言 + build 期 `assertClassicScript` + `npm run verify` 退出 0（137/137） |

## 已知边界

- harness 是**仿真 DSH host**（真 React + 真 Chromium），不等于真实桌面端；安装进 profile 后建议人工再看一眼字体与 `backdrop-filter` 观感。
- 页面若无 `data-cursor-anchor` 锚点，虚拟光标按设计回落到左上角 (24,24)。
- 300px 抽屉下，卡片副标题会省略号截断（悬停有 title 提示）。
- 本地点选的浮窗不把 rect 写回后端；后端 `allocate` 与本地面板可能各自计算。客户端对「自动呈递」采用「空闲用服务端 rect、冲突本地避让」策略保证不重叠。
- 抽屉与浮窗用注入 `<style>` + DSH 原生 CSS 变量；深色模式覆盖 `html[data-theme=dark]`、`body.dark` 与 `prefers-color-scheme` 之外的宿主自定义主题时，可能需要补一条选择器。

## 排错

| 现象 | 先查 |
| --- | --- |
| 胶囊不出现 | `client/index.js` 是否零 ESM、`window.__ModuleLoader__` 是否在、slot 注册是否报错 |
| 抽屉能开但点卡片没反应 | 浏览器控制台是否有异常；`/api/workbench-v2/state` 是否 200（离线也会用内置 4 面板兜底） |
| 零件开关点了不变 | `/api/workbench-v2/parts/toggle` 是否 200、返回 `parts` 数组；后端 `attachWebServer(extra.togglePart)` 是否注入 |
| 绑定工程无反应 | `/api/workbench-v2/bind` 返回是否 `{ok:true, sessionId}` |
| 布局还原不对 | `localStorage["dsh-workbench-v2.layout.v1"]` 是否存在；窗口是否被视口钳制 |
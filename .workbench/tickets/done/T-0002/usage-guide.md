# T-0002 使用指南 · 浮窗自适应铺满 / 一键放大还原 / 胶囊缩放贴边 / 沙盘版本同步

## 一句话

沙盘 iframe（含双版对比）与看板四列**不再写死 260px**，随浮窗与窗口撑满到底；每个浮窗标题栏和工单实时小窗都多了 `⤢/⤡` **一键铺满↔还原**（双击标题栏同效）；主窗口放大/最大化时右下角「🧰 工作台」胶囊**贴着原边缘跟随**、已铺满浮窗自动跟随新视口；后端切换原型版本时沙盘**自动切到最新 `currentVersionId`**。

## 交付物（改了什么）

| 文件 | 作用 |
| --- | --- |
| `parts/virtual-cursors/client/00-core.js` | 新增 `maximizedRect()`（铺满矩形 16 / 52 / vw-32 / vh-68）、`anchorCapsulePos()`、`resolveCapsulePos()`；`saveCapsulePos()` 在保留 `{x,y}` 的同时持久化边缘锚定 `{anchorX,dx,anchorY,dy,vw,vh}` 并回传该记录；`loadCapsulePos()` 载入时恢复锚定字段 |
| `parts/virtual-cursors/client/25-layout.js` | 新增 `toggleMaximizePanel(id)`（记录 `prevRect`、标记 `maximized:true`，再点还原）与 `syncViewport()`（重算胶囊、拉伸所有 `maximized` 浮窗、其余 `clampRect`）；`setPanelRect()` 在手动拖拽/缩放时自动清除铺满标记；`pinPanel/focusPanel/applySurface/openPanel` 改为基于原对象合并，铺满状态不再被丢弃 |
| `parts/virtual-cursors/client/40-panel.js` | 标题栏 `📌` 左侧新增 `⤢/⤡` 按钮（`data-dsh-maximize={id}`、`data-maximized`），标题栏 `onDoubleClick` 切换；面板根加 `data-maximized` |
| `parts/virtual-cursors/client/36-ticket-mini.js` | 工单实时小窗标题栏新增 `⤢/⤡`（`data-mini-maximize="true"`）；铺满时小窗 `data-maximized="true"` 且内联 `left:16px/top:52px/width:calc(100vw-32px)/height:calc(100vh-68px)/max-height:none`，`startDragMini` 在铺满态不再拖动 |
| `parts/virtual-cursors/client/05-style.js` | 新增 `.wb-preview-body{display:flex;flex-direction:column;flex:1;min-height:0;height:100%;gap:8px}`、`.wb-board-body{…同上}`、`.wb-compare-cell`；`.wb-preview-frame`/`.wb-compare-grid`/`.wb-compare-cell` 改为 `flex:1;min-height:220px;height:100%`；`.wb-preview-img` 改 `flex:1;width:100%;height:100%;max-height:none;object-fit:contain`；`.wb-board` 加 `flex:1;min-height:0;height:100%`；`.wb-col` **删掉 `max-height:260px`** 改 `flex:1;min-height:0`；新增 `.wb-mini[data-maximized=true]` 与小窗 body `flex:1;max-height:none` |
| `parts/virtual-cursors/client/35-bodies.js` | `previewBody` 根容器挂 `.wb-preview-body`、对比两列挂 `.wb-compare-cell`、`boardBody` 根容器挂 `.wb-board-body`（去掉原有 `display:grid` 内联样式） |
| `parts/virtual-cursors/client/60-overlay.js` | 新增 `useEffect` 监听 `window.addEventListener("resize")` → `syncViewport()`（含清理函数）；胶囊定位从 `clampCapsulePos` 改为 `resolveCapsulePos` |
| `parts/virtual-cursors/client/15-api.js` | `loadState()`：首次选择默认版本改为**优先 `currentVersionId`**，再回退 `approvedVersionId`、最后一版；并当后端 `currentVersionId` 相对上次发生变化时自动改写 `selectedPreviewId`（用户在版本未变时的手动点选不被抢占） |
| `parts/virtual-cursors/client-overlay.js` | `__internals` 暴露 `toggleMaximizePanel / syncViewport / maximizedRect / resolveCapsulePos / anchorCapsulePos / saveCapsulePos / loadCapsulePos / clampCapsulePos` 供测试驱动 |
| `parts/virtual-cursors/index.test.ts` | 新增 `describe("viewport polish…")` 5 个用例（弹性几何字符串、一键铺满/还原/双击/拖拽清除、小窗铺满、胶囊锚定+resize 跟随、版本同步与手动选择保护）；测试基建 `loadOverlay` 支持注入可变更的 `fetch` 状态载荷并回传 `windowObj` |
| `client/index.js` | 由 `npm run build` 重新生成（源片按名序拼接、零 ESM），已 `node --check` 通过 |

## 安装与生效

1. 装进目标 profile（若尚未装）：
   ```bash
   dsh plugin --profile <name> add <本仓库路径>
   ```
2. 重新构建前端产物（**必须**，客户端是单文件产物）：
   ```bash
   npm run build      # 重新生成 client/index.js 与 parts-manifest.json
   ```
3. 重启 DSH 或等 profile 重组 / 客户端 HMR 生效后刷新页面。

## 日常操作

### 1. 一键铺满 / 还原（浮窗）
- 任一浮窗标题栏 `📌` 左侧有 `⤢`：点一下铺满视口（左侧 16px、顶部 52px、右侧 16px、底部 16px 均匀留白）。
- 铺满后按钮变 `⤡`，再点即回到**铺满前的原尺寸与位置**（`prevRect`）。
- **双击标题栏**是同一开关；也可用 `data-dsh-maximize` 供自动化/agent 定位。
- 铺满状态下直接拖标题栏或拖右下角缩放 → 自动退出铺满（不会再和指针较劲）。

### 2. 一键铺满（工单实时小窗）
- 小窗标题栏 `⤢` 铺满后，长工单正文/验收报告占满视口，`wb-mini-body` 取消 `max-height:330px` 上限（`flex:1;max-height:none`）；`⤡` 还原，并回到原拖拽位置。

### 3. 沙盘与看板弹性填满
- 打开「🏔 原型沙盘」并拖大浮窗：单版 iframe 撑满剩余高度；「对比」双版时左右两列各占一半并同步撑满。
- 图片原型（png/jpg/svg）改用 `object-fit:contain` 撑满且不溢出。
- 打开「📋 任务看板」并拖大：四列不再被 260px 截断，纵向可一次看到更多工单。

### 4. 窗口放大后胶囊贴边跟随
- 主窗口从 1200×750 拉大到 1920×1080 或最大化：胶囊按**最近边缘**保持原有边距（右下角就还在右下角），不会停在旧坐标半空中。
- 同时：`maximized` 浮窗立刻按新视口重算铺满尺寸；未铺满浮窗被 `clampRect` 收进新视口，不跑到屏幕外。
- 位置仍写入 `localStorage["dsh-workbench-v2.capsule.pos.v1"]`，新结构向后兼容旧 `{x,y}`：`{x,y,anchorX,dx,anchorY,dy,vw,vh}`。

### 5. 沙盘自动跟随后端版本
- 首次加载：默认展示后端**最新** `currentVersionId`（此前是优先 `approvedVersionId`）。
- 后端注册/切换最新版本（如切到 `client-bridge-v1`）后，下一次 `/state` 拉取时沙盘标签**自动切过去**，不用手点；用户在其他版本上的手动选择（后端 `currentVersionId` 未变时）保持不变。

## 开发与验收

### 自动化（已全部通过）

```bash
npm run verify     # tsc --noEmit + check:parts + vitest run + npm run build
```

- 结果：**16 个测试文件 / 146 个用例全绿**；`check:parts` 报 “zero cross-part imports, all modules within LOC limit”；`build` 生成 `client/index.js` 与 kernel release。
- 仅本零件：`npx vitest run parts/virtual-cursors` → **9/9 通过**（原 4 + 新增 5）。
- 产物体检：`node --check client/index.js` 通过；包内 `^\\s*(import|export)\\b` 零命中；`260px` 零命中；`data-dsh-maximize` / `data-mini-maximize` / `data-maximized` 均已出现。
- 行数红线：所有源片 ≤ 350 行（最大 `15-api.js` 333 行，为守住上限把版本同步逻辑压到 +2 行）。

### 黑盒人工步骤（真桌面端）

1. 打开 DSH 桌面端，窗口先调成 1200×750，把「🧰 工作台」胶囊拖到右下角。
2. 点胶囊 → 打开「🏔 原型沙盘」，拖右下角把浮窗拉大：**期望** iframe 高度跟着涨，无大块空白；切「对比」→ 两列同时撑满。
3. 点标题栏 `⤢`：**期望**浮窗铺满（四边 16px、顶部让开 52px 条）；再点 `⤡` 或双击标题栏：**期望**回到步骤 2 的尺寸位置。
4. 铺满状态下拖标题栏：**期望**立刻退出铺满并可自由移动。
5. 打开「📋 任务看板」并拉大：**期望**四列不再被 260px 截断，可纵向滚动看更多工单。
6. 点某张工单弹出实时小窗 → 点 `⤢`：**期望**占满视口读长报告；`⤡` 还原并回到原位。
7. 把主窗口最大化（或从 1200×750 拉到 1920×1080）：**期望**胶囊仍贴在右下角原边距；已铺满的浮窗跟着变大、不越界。
8. 后端侧切换/注册新的 `currentVersionId` 后刷新状态：**期望**沙盘自动落到最新版本标签。

## 工单能力对照

| 工单要求 | 证据 |
| --- | --- |
| 1. `.wb-preview-frame` / `.wb-compare-grid` 去掉固定 260px，随浮窗与铺满填满；`.wb-col` 去掉 `max-height:260px` | 新增用例「geometry ships flex fill…」断言 6 条 CSS 与 `not.toContain("260px")`/`max-height:260px` |
| 2. 每个 `.wb-panel` 有 `data-dsh-maximize` 放大/还原（支持双击标题栏）；`.wb-mini` 有 `data-mini-maximize`；铺满视口、再点还原 prevRect | 用例「one-click maximize…」（按钮→`{16,52,1408,832}`→还原→双击→拖拽清除标记）、「gives the ticket mini-window…」（内联铺满样式与还原位置） |
| 3. `saveCapsulePos` 保留 `{x,y}` 同时存边缘锚定；`window.resize`（1200×750→1920×1080）时胶囊贴原边缘跟随，铺满浮窗自动跟随 | 用例「keeps the capsule on its nearest edge…」：持久化记录含 `anchorX:"right",dx:140,anchorY:"bottom",dy:100,vw,vh`；resize 后胶囊 `1300,800 → 1780,980`、铺满窗 `w=1888,h=1012`、未铺满窗 rect 不变；既有 `savedCapsule.x/y` 与 `anchorEl.props.style` 断言仍绿 |
| 4. `loadState()` 优先 `currentVersionId` 并在后端切换时自动跟随 `selectedPreviewId` | 用例「prefers the backend currentVersionId…」：首次=`currentVersionId`（非 `approvedVersionId`）→ 手动选择在版本未变时保留 → 后端切 v3 后自动跟随且 iframe src 含 `/preview/sandbox-v3/` |
| 5. 新增测试覆盖 4 项行为且 `npm run verify` 全通过 | 上述 5 个用例 + 全量 verify 输出（146/146，退出码 0） |

## 已知边界

- 本次工作在隔离 worktree 内，**本仓无 `tools/ui-harness/`**（T-0001 文档提到的黑盒 harness 未随仓库提交），因此**没有真浏览器的截图证据**；视觉观感（`backdrop-filter`、深色模式、真实字体度量）仍需 QA 在真桌面端按上面第 1–8 步复核。
- `npm run verify` 全量并行跑时，`parts/external-router` 的 `mcp-bridge.mjs` 用例出现过一次**环境性 flake**（子进程 `/state` 请求失败后走了兜底工具表，报 `["wb_plan","wb_ticket","wb_surface","wb_sync","wb_vault","wb_python"]`）。该用例自身 8/8 单跑通过、重跑全量 146/146 通过；与本次改动无交集（本次只改客户端 UI 源片）。
- 「存布局」记录的是**当前 rect**：若在铺满状态下 `存布局`，还原回来的是铺满尺寸（但不带 `maximized` 标记）。这是既有持久化契约，未在本次扩大范围。
- 铺满矩形在极小视口下按 `MIN_W/MIN_H`（280×200）兜底，可能超出可视区，属预期保护。
- 双版对比的两列内部 `select` 仍是固定高度，只有 iframe 走弹性；若列宽极窄，select 文字会截断（悬停原生提示）。

# 执行工单 · 浮窗内容自适应铺满、一键放大还原、悬浮胶囊缩放贴边跟随与沙盘版本同步

- 节点：`ui-viewport-polish`

- 角色：`worker.dev`

## 形状 · Form

修改前端浮窗源码 parts/virtual-cursors/client/（00-core.js、05-style.js、15-api.js、25-layout.js、35-bodies.js、36-ticket-mini.js、40-panel.js、60-overlay.js）及对应单测 parts/virtual-cursors/index.test.ts，重新构建产出零 ESM 语法的 client/index.js，严格遵守 npm run check:parts（零跨零件引用、所有源码文件 ≤ 350 行、classic ES5 语法 var/function）：
1. 原型沙盘与任务看板弹性铺满：05-style.js 与 35-bodies.js 中，将 previewBody 根容器改为 display:flex;flex-direction:column;flex:1;min-height:0;height:100%;gap:8px，.wb-preview-frame 与 .wb-compare-grid（及其两列和内部 iframe）全部改用 flex:1;min-height:220px;height:100% 替代写死的 height:260px，.wb-preview-img 用 flex:1;width:100%;height:100%;max-height:none;object-fit:contain；boardBody 根容器与 .wb-board/.wb-col 改为 flex:1;min-height:0 并去掉 .wb-col 写死的 max-height:260px；
2. 浮窗与工单实时小窗一键铺满/还原：25-layout.js 新增 toggleMaximizePanel(id)（记录 prevRect，铺满至 {x:16,y:52,w:vp.w-32,h:vp.h-68} 并标记 maximized:true，再次点击还原 prevRect；手动拖拽或缩放时自动清除 maximized）；40-panel.js 在标题栏操作区 📌 左侧新增 ⤢/⤡ 按钮（data-dsh-maximize={id}）并支持双击标题栏切换；36-ticket-mini.js 标题栏同样新增 ⤢/⤡ 铺满/还原按钮（data-mini-maximize="true"，铺满时 .wb-mini 占满视口且 .wb-mini-body flex:1;max-height:none）；
3. 悬浮胶囊窗口缩放贴边跟随：00-core.js 的 saveCapsulePos(pos) 保留原有 x/y 字段（兼容现有 virtual-cursors/index.test.ts 断言），同时持久化最近边缘锚定字段 {anchorX:"left"|"right",dx,anchorY:"top"|"bottom",dy,vw,vh}，新增 resolveCapsulePos(pos) 在视口宽高变化时按锚定边缘重新计算坐标并 clampCapsulePos；60-overlay.js 的 useEffect 监听 window.addEventListener("resize", ...)，视口缩放/最大化时实时重算 capsulePos、同步拉伸所有 maximized:true 浮窗、并对非铺满浮窗做 clampRect；
4. 沙盘版本自动同步后端最新 currentVersionId：15-api.js 的 loadState() 初次选择默认版本优先 currentVersionId 再回退 approvedVersionId，且当后端 b.previews.currentVersionId 相对上次 cur.previews.currentVersionId 发生变化时自动同步更新 selectedPreviewId。

## 图景 · Scenario

用户在 DSH 桌面端放大/最大化整个主窗口时，右下角「🧰 工作台」悬浮胶囊稳稳贴在右下角原边距位置，不再停留在小窗旧坐标半空中；用户打开「🏔 原型沙盘」或「📋 任务看板」并拖大浮窗或点击标题栏「⤢ 一键铺满」按钮时，沙盘 iframe（含双版对比模式）与看板四列立刻随窗口撑满到底部、不留大片空白，再点「⤡」或双击标题栏还原原尺寸；点击工单弹出「工单实时小窗」同样可一键铺满阅读长报告；后端切换原型预览版本（如切到 client-bridge-v1）时，沙盘立刻切到最新版本无需手动点标签。

## 功能 · Capability

可验证功能与验收标准：
1. 原型沙盘 .wb-preview-frame 与双版 .wb-compare-grid 去掉固定 260px 高度，随 .wb-panel 缩放与一键铺满自动填满可用高度；任务看板 .wb-col 去掉固定 max-height:260px，拉大看板时可纵向展示更多工单；
2. 每个 .wb-panel 标题栏具备 data-dsh-maximize 一键放大/还原按钮（支持双击标题栏），.wb-mini 具备 data-mini-maximize 一键放大/还原按钮，点击后铺满视口、再点还原 prevRect；
3. saveCapsulePos 保留 {x,y} 同时存边缘锚定，window.resize（如窗口从 1200x750 放大到 1920x1080）时胶囊自动贴原边缘跟随，铺满状态浮窗自动跟随新视口尺寸；
4. loadState() 优先展示后端最新 currentVersionId 并在后端切换版本时自动跟随切换 selectedPreviewId；
5. parts/virtual-cursors/index.test.ts 新增覆盖上述 4 项行为的测试，且完整执行 npm run verify（tsc --noEmit + check:parts + vitest run + npm run build）全部通过。

## 原型直链

- 版本：sandbox-v1
- 直链：sandbox/tabletop-v2-sandbox.html
- 标签：已定稿原型：右下角 300px 抽屉选单 + 独立可拖缩钉住毛玻璃浮窗 + Figma 虚拟光标
- 状态：已定稿

## 前提

特别注意：必须保留 parts/virtual-cursors/index.test.ts 既有测试对 savedCapsule.x / savedCapsule.y 与 anchorEl.props.style 的全部断言；修改完成后必须跑通 npm run verify 并在 usage-guide.md 给出黑盒与自动化验收步骤。


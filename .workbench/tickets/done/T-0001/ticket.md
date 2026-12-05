# Worker Packet · 按定稿沙盘还原右下角抽屉选单与独立毛玻璃浮窗 UI

- 节点：`sandbox-faithful-overlay`

- 角色：`worker.dev`

## 形状 · Form

对齐已定稿原型 sandbox/tabletop-v2-sandbox.html 的 DSH 前端插件（parts/virtual-cursors/ 经 scripts/build.mjs 打包输出零 ESM 语法的 client/index.js）：
- 严禁把 4 块面板塞进一个屏幕正中央的四宫格大弹窗；
- 右下角轻胶囊点击后，仅在右下角上方弹出 300px 宽的精致选单抽屉（列出核心 4 面板卡片 + 底部「⚙ 设置与零件 · 存布局 · 还原 · 全收起」），绝不遮挡中间聊天区域；
- 点击抽屉里任意面板卡片，单独呼出对应的独立毛玻璃浮窗（.wb-panel），支持独立拖拽标题栏、右下角缩放、点击置顶、独立 📌 钉住、独立 × 关闭，多窗同开时自动在左右两侧错开；
- 保留并美化已接入的 DSH 原生 settings.section（「设置 → 工作台」全中文逐零件开关、一键绑定工程、角色模型覆盖），同步在浮窗设置中可用；
- 虚拟光标带彩色名称胶囊与平滑移动动画；视觉配色适配 DSH 原生 CSS 变量；所有源码文件遵守 npm run check:parts（≤350 行、0 跨零件 import）。

## 图景 · Scenario

用户在 DSH 桌面端日常聊天时屏幕保持干净，仅右下角有半透明「🧰 工作台」轻胶囊。点击胶囊只弹出贴在右下角的 300px 小抽屉选单，不挡聊天；点击「蓝图与草稿本」或「任务看板」时，只在屏幕边缘弹出对应的一块独立毛玻璃小浮窗，可自由拖到顺手位置、缩放大小、钉住不自动关、点存布局记住位置并在下次一键还原；打开 DSH 原生「设置 → 工作台」可直接开关任意零件。

## 功能 · Capability

可观察功能（黑盒与视觉验收）：
1. 点击右下角「🧰 工作台」胶囊只展开 300px 右下角抽屉选单，不弹出居中四宫格大框，也不自动打开所有 4 块面板；
2. 抽屉内点击任意 1 块核心面板（原型沙盘 / 蓝图与草稿本 / 任务看板 / 实时事件流 / 设置与零件），只独立弹出那 1 块毛玻璃浮窗；再点第 2 块时两块错开并存、互不合并；
3. 每块浮窗独立支持拖动标题栏移动、拖右下角缩放、点击置顶、📌 独立钉住、× 独立关闭，以及抽屉内「存布局 / 还原 / 全收起」；
4. DSH 原生 settings.section 槽位与浮窗设置页均完整保留全中文零件启停开关（调 /api/workbench-v2/parts/toggle）、一键绑定工程（/bind）与角色模型覆盖（/config）；
5. 打包后的 client/index.js 零 import/export 语法，经 window.__ModuleLoader__ 注册 shell.overlay 与 settings.section（使用 slots.inject(..., () => slots.register(...))），npm run verify 全绿。

## 原型直链

- 版本：sandbox-v1
- 直链：sandbox/tabletop-v2-sandbox.html
- 标签：已定稿原型：右下角 300px 抽屉选单 + 独立可拖缩钉住毛玻璃浮窗 + Figma 虚拟光标
- 状态：已定稿

## 前提

（无额外前提）


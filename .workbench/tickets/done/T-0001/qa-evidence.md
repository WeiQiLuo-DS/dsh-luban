# T-0001 黑盒验收 · 独立证据记录（QA 现场）

> 验收人：黑盒 QA 验收代理（独立于 worker.dev）
> 时间：2026-11-28
> 范围：工单 5 条能力 + usage-guide 对照；本文件只记录我亲自产生的证据，不转抄 worker 自述。
> 结论：**PASS**（核心路径已全部实测；边界见 §6）

## 1. 已实跑的命令与结果

### 1.1 `npm run verify`（仓库根）

- 退出码：0
- typecheck：通过（tsc --noEmit 无输出）
- check:parts：`Parts check passed: zero cross-part imports, all modules within LOC limit.`
- vitest：`Test Files 14 passed (14)` / `Tests 137 passed (137)`，Duration 4.96s
- build：`Built kernel release: releases/v1795852218190/kernel.mjs ... + client/index.js + parts-manifest.json`

### 1.2 `npm run accept`（tools/ui-harness）

- 退出码：0
- 真实浏览器：HeadlessChrome 157（CDP `Input.dispatchMouseEvent` 真鼠标）
- 结果：**16/16 PASS**
- 关键实测输出：
  - 胶囊 `capsule="🧰 工作台"`
  - 抽屉 `width=300 rightGap=18 blur=blur(16px) saturate(1.6)`
  - 单窗 `width=430 blur=blur(18px) saturate(1.55)`
  - 双窗 `task-board@240,56 + blueprint@992,56`（不重叠）
  - 拖动 `x 992->912, y 56->96`
  - 缩放 `430x435 -> 490x485`
  - 置顶 `zIndex 2147483006 < 2147483008`
  - 钉住 `pin off->on`，取消后显示「临时呈递」
  - 独立关闭后剩余 `blueprint`
  - 存/收起/还原 `restored 490x485 @ 912,96`
  - 设置页 `parts=12 roles=3 toggle=worktree-isolation bind=ok`
  - 虚拟光标 `QA 验收代理 · review`，色值 `rgb(245, 63, 63)`
  - 自动呈递 `activity-stream @240,56 w=405 (no overlap)`
  - 无四宫格 `panel widths=405,490`
  - 全收起后 `clean`

### 1.3 独立补测探针（`.workbench/qa/t-0001-probe.mjs`，8/8 PASS）

针对 worker harness 未覆盖的三处，我另写探针复用同一 `server.mjs` 仿真与 CDP 真鼠标：

| 补测项 | 结果 |
| --- | --- |
| 原生 `settings.section` 真实渲染 | 12 个零件开关 + 3 个角色模型输入（coordinator/worker.dev/qa.blackbox）+ 绑定按钮，标题正确 |
| 原生槽位点开关 | 真实发出 `POST /parts/toggle`，body `{"partId":"worktree-isolation","enabled":false}`，行状态翻为「已停用」 |
| 角色模型保存 | 真实发出 `POST /config`，body `{"roleModels":{"coordinator":{"model":"deepseek-probe-model"}}}`；与 `core/entry.ts` 消费的 `.model` 形状一致 |
| 4 块浮窗同开 | 2×2 错开：`blueprint@240,56`、`activity-stream@240,500`、`prototype-preview@967,56`、`task-board@1027,464`；两两不重叠、均在视口内 |
| 再点已开卡片 | 只收回该窗（4→3），抽屉保持打开 |
| 点击浮窗正文 | 非标题栏点击也置顶并聚焦（z `2147483002→2147483006`） |
| 抽屉几何 | `x=1122,y=627,w=300,h=215`；与聊天列 `.chat-inner` 无矩形相交；与输入框容器右缘相交（原型同为 `right:18px` 的 300px 抽屉，属定稿布局） |
| 产物契约 | `client/index.js` 零 import/export，含 `__ModuleLoader__`、`slots.inject("shell.overlay")`、`slots.inject("settings.section")`、`width:300px` |

> 首轮 `/config` 断言写错（期望字符串，实际是 `{model}` 对象）。查 `core/entry.ts:82-89` 确认后端就消费 `roleModels[roleId].model`，是断言错误而非产品缺陷；修正断言后重跑通过。

## 2. 代码级核查（防自证式假通过）

- harness 的 `index.html` 通过 `<script src="/client/index.js">` 加载**构建产物本体**；`bootstrap.js` 只仿真 `window.__ModuleLoader__` 与两个原生 slot host，不替换 UI。
- `drive.mjs` 断言均为 DOM `getBoundingClientRect` / `getComputedStyle` / `localStorage` / 服务端请求日志，且用 CDP 真实鼠标事件；截图由 `Page.captureScreenshot` 现场生成，非预置图。
- `server.mjs` 仅模拟 `/api/workbench-v2/*` 与 SSE，未篡改 client 产物。
- `client/index.js`：1052 行、56652 字节（`git` 视角 1053 行含末尾换行）。
- 源片拆分：11 个 `client/*.js`，均 < 350 行；`npm run check:parts` 已机械确认零跨零件 import。
- 后端契约：`loader/index.js:360-399` 的 `togglePart` / `updateConfig` / `bindProject` 与前端请求形状一致；`core/entry.ts:82-89` 确认角色模型覆盖按 `{model}` 消费。

## 3. 已亲眼核对的截图

worker harness（8 张全看）：

- `01-clean.png`：干净桌面，仅右下角「🧰 工作台」胶囊，无抽屉/无浮窗/无四宫格。
- `02-drawer.png`：300px 抽屉贴右下角，2×2 四张核心卡 + 「⚙ 设置与零件 / 存布局 / 还原」，未弹四宫格、未自动开面板。
- `03-one-panel.png`：点一张卡片只出一块独立毛玻璃窗，抽屉保持打开，计数①。
- `04-two-panels.png`：任务看板左道 240、蓝图右道 992，中间聊天区留空，不重叠。
- `05-drag-resize.png`：拖动/缩放后两窗仍错开，聚焦窗有高亮描边。
- `06-settings.png`：浮窗设置页 12 零件行 + 角色模型覆盖 + 绑定工程，可见「已还原布局」toast。
- `07-cursor-surface.png`：彩色名称胶囊「QA 验收代理 · review」+ SVG 指针。
- `08-auto-presented.png`：`surface.changed` 自动呈递的左道窗带「· 临时呈递」，不压已有窗。

我的独立探针（3 张）：

- `native-settings.png`：原生 settings.section 完整呈现 12 行（含中文名/说明/已启用/停用按钮）+ 3 角色输入 + 绑定/样板/刷新。
- `probe-four-panels.png`：4 窗 2×2 错开，中间聊天区仍可见。
- `probe-drawer-geometry.png`：抽屉几何与聊天列关系。

## 4. 工单 5 条能力对照

| 工单能力 | 证据 | 结论 |
| --- | --- | --- |
| 1. 胶囊只展开 300px 右下抽屉，不弹居中四宫格，不自动开 4 面板 | harness 第 2/3/15 项 + `02-drawer.png` + 单测「抽屉打开后 panel 数=0」 | ✅ |
| 2. 点一块只开一块；再点第二块错开并存、互不合并 | harness 第 4/5 项 + 我的 4 窗同开探针 + `04-two-panels.png` / `probe-four-panels.png` | ✅ |
| 3. 独立拖动/缩放/置顶/📌/× + 存布局/还原/全收起 | harness 第 6–11、16 项 + 单测（拖 60/30、缩 60/50、pin 翻转、还原尺寸一致） | ✅ |
| 4. 原生 settings.section + 浮窗设置页：全中文开关(/parts/toggle)、绑定(/bind)、角色模型(/config) | harness 第 12 项（浮窗 12/3/toggle/bind）+ 我的原生槽位探针（12/3/toggle//config）+ `06-settings.png` / `native-settings.png` | ✅ |
| 5. client/index.js 零 ESM、`__ModuleLoader__` 注册两 slot、verify 全绿 | 探针实测 0 import/export + 两处 inject；137/137、build 退出 0 | ✅ |

## 5. 静默丢失 / 竞态核查

- 布局：`localStorage["dsh-workbench-v2.layout.v1"]` 写入 → 收起 → 还原位置尺寸一致（harness 第 11 项）。
- 自动呈递：`surface.changed` 带 free rect 精确采用；与已开窗冲突时避让（harness 第 14 项 + 单测 `freeRectFor`）。
- 多窗：1→2→4 块逐级打开，两两不重叠，均在视口内；关闭只影响目标窗。
- 零件开关：请求真实发出、行状态即时翻转；无“点了没反应”。
- 未观察到静默数据/通知丢失。

## 6. 已知边界（不影响本单核心路径判定）

1. harness 是**仿真 DSH host**（真 React 19 + 真 Chromium + 真 CDP 鼠标），不是真实桌面端窗口；usage-guide 已把“重启后人工看字体/backdrop-filter”列为边界。
2. 本仓库已 link 进 `desktop` profile 的 bundles（`package.json` 可见 `dsh-workbench-v2`），但当前宿主进程早于本次构建启动；客户端单文件需重启/HMR 才刷新，本轮未重启宿主（避免打断用户会话），故真实桌面端视觉复验仍建议按 usage-guide 执行。
3. 300px 抽屉按定稿沙盘 `right:18px; bottom:18px` 定位，右缘会压住输入框最右侧约 55px；原型 `.drawer-anchor` 同一定位，属定稿布局而非回归。
4. 虚拟光标无锚点时按设计回落左上角 (24,24)，会短暂覆盖侧栏品牌区；usage-guide 已声明。
5. 零件停用后的“从 DSH 工具表注销、0 残留”属后端 loader 行为（本单未改后端），本单只验证了请求与 UI 状态。

## 7. 判定

**PASS**：工单 5 条能力均有我亲自产生的可核验证据；未发现未测核心路径、静默数据丢失或并发竞态孤儿资源。

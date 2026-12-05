# T-0002 黑盒验收 · 独立证据（QA 现场）

> 验收人：黑盒 QA（独立于 worker.dev）
> 时间：2026-12-03
> 对象：隔离 worktree `.worktrees/slot-1`（branch `worktree/T-0002`，HEAD 6b9da81 + 11 个未提交客户端文件）
> 边界：只读 `.workbench/` 工单/蓝图/原型；未阅读任何业务源码；所有结论来自运行效果与用户视角。

## 1. 自动化复跑（worker 自证之外）

### 1.1 `npm run verify`（worktree 内）

- 退出码 **0**
- typecheck 通过；`check:parts` 通过（零跨零件 import、源片 ≤350 行）
- vitest：**16 files / 146 tests 全绿**（其中 `parts/virtual-cursors/index.test.ts` 9/9）
- build：`Built kernel release ... + dist/contracts.js + client/index.js + parts-manifest.json`

### 1.2 产物硬检查

- `node --check .worktrees/slot-1/client/index.js` 退出 0
- `^\s*(import|export)\s` 命中 **0**
- 产物含 `data-dsh-maximize`、`data-mini-maximize`
- 产物 109,274 bytes

## 2. 真机浏览器黑盒（隔离环境，自建临时 harness）

worktree 无 `tools/ui-harness/`（usage-guide 已声明），故在仓库外临时目录搭 harness：

- **客户端**：worktree 的构建产物 `client/index.js`（不是源码替身）
- **宿主**：真实 `window.__ModuleLoader__` + `shell.overlay` / `settings.section` slot 仿真
- **浏览器**：HeadlessChrome 157，CDP `Input.dispatchMouseEvent` 真实鼠标/拖拽/双击，`Page.captureScreenshot` 现场截图
- **数据**：`/api/workbench-v2/state` 与 `/ticket` **只读代理真实后端 127.0.0.1:10977**，保证 `previews / tickets.columns / ticketMd` 等契约与生产一致；另加一个 sandbox-v3 版本用于验证“后端切换版本自动跟随”。toggle/config/bind 用本地 mock（T-0002 未改这些后端）。

结果：**10/10 PASS**（`evidence/report.json`）

## 3. 工单能力逐条对照

| 能力 | 实测结果 |
| --- | --- |
| 1. 沙盘单版 + 双版 + 看板弹性铺满 | 浮窗 405→725px 高时 iframe **253→573px**（初始 220 也远高于旧 260 上限的场景见真实数据），控件 74px、剩余空隙仅 16px；双版两列 iframe 各 **565px / cell 599px，gapBelow=0**；看板四列 **671px 高、`max-height:none`**，四列同高可滚动 |
| 2. `.wb-panel` 一键铺满/还原 + 双击 + 拖拽清除 + 小窗 | 1440×900 下铺满 rect **16,52,1408,832**，再点还原到 **933,56,495,725**；双击同效；铺满后拖标题栏 `data-maximized=false` 且窗口可移动；工单小窗 ⤢ 铺满 16,52,1408,832、`wb-mini-body max-height:none`，长文 **5295 字、scrollH 787 > clientH 681** 可滚动；⤡ 回原 x/y/w |
| 3. 胶囊缩放贴边 + 铺满窗跟随 | 1200×750 → 1920×1080：胶囊 right/bottom 边距 **18/72 → 18/72** 不变，x 1075→1795；铺满窗 **1168×682 → 1888×1012**；手动拖胶囊后 localStorage 记录 `{x:1115,y:697,anchorX:"right",dx:325,anchorY:"bottom",dy:203,vw:1440,vh:900}` |
| 4. 沙盘版本同步 | 真实 state 初始 `currentVersionId=client-bridge-v1`，标签选中“跨端触手原型 v1”、iframe src 含 `client-bridge-v1`；手动点“已定稿”后刷新（current 未变）保持手工选择；后端切 `sandbox-v3` 后自动选中“第三版原型”、iframe src 含 `sandbox-v3` |
| 5. 测试 + verify | 146/146 通过、build 成功、零 ESM、`node --check` 通过（见 §1） |

## 4. 截图亲眼核对（`evidence/`）

- `01-preview-fill.png`：沙盘单版 iframe 随浮窗拉高，底部无大块空白
- `02-preview-compare.png`：双版两列各占一半，iframe 撑满
- `03-maximized.png`：铺满 16/52/1408/832，双版两列撑到底
- `04-board-fill.png`：看板四列纵向铺满（671px），不再 260px 截断
- `05-mini-maximized.png`：工单小窗铺满，长文可滚动阅读
- `06-capsule-1200.png` / `07-capsule-1920.png`：1200/1920 两档胶囊贴边，铺满窗跟随
- `08-version-sync.png`：后端切 v3 后标签与 iframe 自动变为 sandbox-v3

## 5. 发现 / 边界（不阻断）

1. **真桌面端未重启复验**：worktree 未合入主仓、当前 DSH 宿主仍是主仓版本；真实桌面窗口最大化、字体与 `backdrop-filter` 观感需合入并重启后按 usage-guide 8 步人工复看。本轮用 CDP 视口 1200×750→1920×1080 触发真实 `window.resize`，布局行为等价。
2. **临时 harness 未入库**：worktree 无 `tools/ui-harness/`，本轮 harness 在仓库外临时目录；后续同类工单仍缺可复跑的浏览器验收资产（建议作为下游拼图入库）。
3. **铺满浮窗会盖住右下角胶囊**（`07-capsule-1920.png` 中胶囊被全屏面板覆盖）；面板自身 ⤡ 可还原，抽屉打开时层级高于面板。属层级取舍，不影响本单能力。
4. **图片原型 object-fit 未单独实测**：真实 previews 只有 HTML 原型；`wb-preview-img` 的图片路径未出现可测版本（工单能力 1 的字面要求是 frame/compare/看板，已覆盖）。
5. **存布局在铺满态记录当前 rect**：usage-guide 已声明为既有持久化契约，未扩大范围。

## 6. 蓝图核查

- 蓝图节点 `ui-viewport-polish` 与工单 Form/Scenario/Capability 逐条一致，无“减配成固定高度/只做单版/只做面板不做小窗”的滑坡。
- 上游：T-0001 `sandbox-faithful-overlay` 已 done，抽屉/浮窗/设置/光标是本单基线；无缺失上游。
- 下游：合入主仓 → 重建 client → 重启 DSH 真桌面复验；建议补“浏览器验收 harness 入库”拼图。

## 7. 判定

**PASS**：4 项能力 + 测试/构建全部实跑通过；无未测核心路径、无静默数据/通知丢失、无并发孤儿资源。临时 harness 与真桌面视觉边界已如实记录。

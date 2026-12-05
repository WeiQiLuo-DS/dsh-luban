verdict: pass
missing_blocks: []

# T-0002 黑盒验收报告（用户视角）

## 一、结论

**PASS**。在隔离 worktree `.worktrees/slot-1` 上，我用真实构建产物 + 真实 Chromium 真鼠标 + 本机真实后端只读 `/state`、`/ticket` 数据，把工单 4 项能力逐条跑通（10/10 断言），`npm run verify` 146/146 全绿、`node --check` 通过、零 ESM。未发现未测核心路径、静默数据/通知丢失或并发孤儿资源。

## 二、我实际怎么验的（不采信源码自证）

1. **隔离区完整性**：worktree 分支 `worktree/T-0002`，11 个未提交文件全部是工单列出的客户端源片 + 构建产物 + 单测，**无后端改动**。
2. **重跑 worker 自证**：`npm run verify` 退出 0 —— typecheck、`check:parts`（零跨零件 import / 源片 ≤350 行）、vitest **16 files / 146 tests**（virtual-cursors 9/9）、build 成功。
3. **产物硬检查**：`node --check client/index.js` 退出 0；`^\s*(import|export)\s` 命中 0；产物含 `data-dsh-maximize` / `data-mini-maximize`；109,274 bytes。
4. **自建隔离浏览器 harness**（worktree 无 `tools/ui-harness/`，故在仓库外临时目录）：加载 worktree 的 `client/index.js` 本体；仿真 `window.__ModuleLoader__` 与 `shell.overlay`/`settings.section` slot；HeadlessChrome 157 + CDP 真实鼠标拖拽/双击 + 现场截图；`/state` 与 `/ticket` **只读代理本机真实后端 127.0.0.1:10977**，保证 `previews`、`tickets.columns`、`ticketMd` 等契约与生产一致；另在 fixture 里加一个 sandbox-v3 版本以观测“后端切版本自动跟随”。结果 **10/10 PASS**。

## 三、用户实际会看到什么（按工单 4 项）

**1）沙盘与看板不再是 260px 小窗，会跟着浮窗长。**
把「🏔 原型沙盘」浮窗从 405px 拉高到 725px：iframe 从 220/253px 长到 **544/573px**，版本/模式两行控件 74–118px，底部只剩 **5–16px** 空隙，没有大块空白；切「对比」后左右两列各 **565×232**，iframe 撑满各自 cell（gapBelow=0）。「📋 任务看板」拉大后四列各 **671px 高、`max-height:none`**，工单卡不再被 260px 截断。

**2）每个浮窗和工单小窗都能一键铺满/还原。**
1440×900 下点标题栏 `⤢`：浮窗精确铺到 **16,52,1408,832**（四边 16、顶部让 52），按钮变 `⤡`；再点精确回 **933,56,495,725**。双击标题栏同效；铺满后拖标题栏会 `data-maximized=false` 并自由移动。点工单弹出实时小窗：`⤢` 铺满 16/52/1408/832，`wb-mini-body` 的 330px 上限变为 **none**，正文 **5295 字**、scrollH 787 > clientH 681 可滚动阅读；`⤡` 回到原 x/y/w。

**3）主窗口缩放时胶囊贴原边距、铺满窗跟随。**
1200×750 → 1920×1080：胶囊 right/bottom 边距 **18/72 → 18/72** 不变，x 从 1075 跟到 1795；铺满中的浮窗 **1168×682 → 1888×1012**，不越界。手动拖胶囊后 localStorage 记录 `{x:1115,y:697,anchorX:"right",dx:325,anchorY:"bottom",dy:203,vw:1440,vh:900}`，兼容旧 `{x,y}`。

**4）后端切原型版本，沙盘自动跟。**
真实 state 的 `currentVersionId=client-bridge-v1`：首次打开标签选中「跨端触手原型 v1」、iframe src 含 `client-bridge-v1`；手动点「已定稿」后，后端 current 未变时刷新仍保留手工选择（不被抢占）；把后端 current 切到 `sandbox-v3` 后，标签自动变「第三版原型」、iframe src 同步含 `sandbox-v3`。

## 四、截图亲眼核对（`evidence/`，8 张）

- `01-preview-fill.png`：单版 iframe 随浮窗拉高，底部无大块空白
- `02-preview-compare.png`：双版两列各半、iframe 撑满
- `03-maximized.png`：铺满 16/52/1408/832，两版撑到底
- `04-board-fill.png`：看板四列纵向铺满 671px
- `05-mini-maximized.png`：工单小窗铺满，长文可滚动
- `06-capsule-1200.png` / `07-capsule-1920.png`：两档视口胶囊贴边、铺满窗跟随
- `08-version-sync.png`：切 v3 后标签与 iframe 自动变 sandbox-v3

## 五、发现的问题与边界（均不阻断）

1. **真桌面端未重启复验**：worktree 未合入主仓，当前 DSH 宿主仍是主仓客户端；真实桌面窗口最大化、字体与 `backdrop-filter` 观感需合入 + 重启后按 usage-guide 8 步人工复看。本轮用 CDP 视口 1200×750→1920×1080 触发真实 `window.resize`，布局行为等价，但不是真实窗口。
2. **验收 harness 未入库**：worktree 无 `tools/ui-harness/`，本轮 harness 在仓库外临时目录；建议把“真产物 + 真鼠标 + 真实 `/state` 代理”的 harness 作为下游资产入库，否则同类 UI 工单难复跑。
3. **铺满浮窗会盖住右下角胶囊**（`07-capsule-1920.png` 中胶囊被全屏面板覆盖）；面板自身 `⤡` 可还原，抽屉打开时层级高于面板。属层级取舍，若要求胶囊始终可见可后续 polish。
4. **图片原型 object-fit 未单独实测**：真实 previews 只有 HTML 原型，没有 png/jpg/svg 版本；工单能力 1 的字面要求（frame/compare/看板）已覆盖。
5. **铺满态“存布局”记录当前 rect**：usage-guide 已声明为既有持久化契约，未扩大范围。

## 六、判定

4 项能力 + 测试/构建全部实跑通过；**PASS**，`missingBlocks` 为空。合入前建议保留本轮 `qa-evidence.md` 与 `evidence/`，合入后补一次真实桌面窗口复看。

## 蓝图滑坡核查与缺口评估

对照定稿蓝图节点 `ui-viewport-polish`：工单 Form/Scenario/Capability 与该节点逐条一致，未发现滑坡降级。
- 无“回退成固定 260px”：实测沙盘 iframe 随浮窗 405→725px 高从 220/253 长到 544/573px，控件 74–118px、底部空隙仅 5–16px；双版两列 iframe 565×232（cell 599，gapBelow=0）；看板四列 671px、`max-height:none`。
- 无“只做面板不做小窗”：面板与工单小窗都有 ⤢/⤡，铺满 16/52/vw-32/vh-68、还原 prevRect，双击与拖拽清除均实测。
- 无“胶囊只做静态”：1200×750→1920×1080 胶囊 right/bottom 18/72 不变，铺满窗 1168×682→1888×1012 跟随；localStorage 落 7 字段。
- 无“版本同步只改文案”：真实后端 state 的 currentVersionId 初始选中、手动选择保护、后端切版本后自动跟随 iframe src 均实测。
上游：T-0001 `sandbox-faithful-overlay` 已 done，抽屉/浮窗/设置/光标基线存在，无缺失上游。
下游缺口（不阻断本单，但应在合并流程补齐）：
1) worktree 未含 `tools/ui-harness/`，本轮浏览器 harness 在仓库外临时目录，建议把“真产物 + 真鼠标 + 真实 /state 代理”的验收 harness 作为可复用资产入库，否则同类 UI 工单仍无复跑证据。
2) 需合入主仓 → 重建 client → 重启 DSH 后按 usage-guide 8 步做真实桌面窗口最大化、字体与 backdrop-filter 观感复验（本轮用 CDP 视口 resize 等价触发，但不是真实桌面窗口）。
3) 图片原型 `wb-preview-img` 的 object-fit 路径未单独实测（真实 previews 只有 HTML 原型）；属工单 Form 的非核心子项。
4) 铺满浮窗会盖住右下角胶囊（面板自身 ⤡ 可还原，抽屉打开时层级高于面板），属层级取舍；若产品要求胶囊始终可见，可作后续 polish。
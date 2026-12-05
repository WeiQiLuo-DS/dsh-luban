verdict: pass
missing_blocks: []

＃ T-0001 黑盒验收报告（用户视角）

## 一、结论

**PASS**。我以独立黑盒 QA 身份重跑了构建、单测与 worker 的 16 项 UI harness，并另写探针补测 worker 未覆盖的 3 处核心路径；工单 5 条能力全部有可核验证据，未发现未测核心路径、静默数据丢失或并发竞态孤儿资源。

## 二、我是怎么验的（不转抄 worker 自述）

1. **读单**：工单 `tickets/in-review/T-0001/ticket.md` 与 usage-guide，确认 5 条可观察能力与 8 张截图清单。
2. **重跑构建与测试**：`npm run verify` 退出 0 —— typecheck 通过、`check:parts` 通过（零跨零件 import、均 ≤350 行）、vitest **137/137 通过**、build 重新产出 `client/index.js`。
3. **重跑黑盒 harness**：`cd tools/ui-harness && npm run accept` 退出 0，**16/16 PASS**；浏览器为 HeadlessChrome 157，点击/拖动都是 CDP `Input.dispatchMouseEvent` 真实鼠标，截图由 `Page.captureScreenshot` 现场生成。
4. **审 harness 源码防自证**：`index.html` 实际加载的是构建产物 `/client/index.js`（不是源码替身），`bootstrap.js` 只仿真 `window.__ModuleLoader__` 与两个原生 slot host，`server.mjs` 只模拟 `/api/workbench-v2/*` 与 SSE；断言读的是真实 DOM 矩形、计算样式、localStorage 与服务端请求日志。
5. **另写独立探针补测**（`.workbench/qa/t-0001-probe.mjs`，复用同一 server/CDP 模式）：**8/8 PASS**，补上了 harness 没测的原生 settings.section、`/config`、4 窗同开、正文点击置顶、零 ESM 契约。
6. **逐张核对**：worker 的 8 张截图 + 我的 3 张探针截图全部亲眼看过，不是只看断言通过。

## 三、用户实际会看到什么（按工单 5 条）

**1）右下角只留轻胶囊，点开只弹 300px 抽屉。**
干净桌面时只有一个半透明「🧰 工作台」胶囊，聊天区完整；点开后抽屉 300px 宽、距右 18px、停在胶囊正上方，列出 2×2 四张核心面板卡（原型沙盘/蓝图与草稿本/任务看板/实时事件流），底部是「⚙ 设置与零件 / 存布局 / 还原」，头部「全收起」。没有居中四宫格，也没有自动打开任何面板。视觉见 `02-drawer.png`。

**2）点一块才开一块，多块自动错开。**
点「蓝图与草稿本」只出现一块独立毛玻璃窗，抽屉不关、方便连开；再点「任务看板」得到左道 240、右道 992 两块窗，中间聊天区仍留空、互不重叠。我额外连开 4 块：自动排成 2×2（左 240、右 967/1027，上下错层），两两不重叠且都在视口内；再点已开卡片只收回那一块，抽屉保持打开。

**3）每块窗都能独立操作。**
拖标题栏真实位移（992→912、56→96）；拖右下角真实放大（430×435→490×485）；点窗内任意处置顶并高亮（z 由 2147483002 升到 2147483006，正文点击也生效，不只是标题栏）；📌 独立钉住/取消，取消后标题旁出现「· 临时呈递」；× 只关自己，另一块保留；「存布局」写入 localStorage，收起后「还原」回到 490×485@912,96；「全收起」连钉住的窗一起收，之后胶囊仍能重新唤出，无残留。

**4）设置与零件，两处同一套。**
浮窗设置页里是 12 个全中文零件行（名称/说明/已启用/停用按钮）+ 3 个角色模型覆盖（主控/执行/黑盒 QA，留空=沿用）+「一键绑定当前工程为主控 / 生成单文件零件样板 / 刷新状态」。我另外把原生 `settings.section` 槽位真实渲染出来核对：同样 12 行、同样 3 个角色输入、同样绑定按钮；点开关真实发出 `POST /parts/toggle`（body `{partId:"worktree-isolation",enabled:false}`，行状态立即翻「已停用」），改角色模型并保存真实发出 `POST /config`（body `{roleModels:{coordinator:{model:"deepseek-probe-model"}}}`，与后端 `core/entry.ts` 的 `.model` 消费契约一致），绑定走 `/bind` 成功。截图见 `06-settings.png`、`native-settings.png`。

**5）产物契约。**
`client/index.js` 1052 行 / 56,652 字节，经我独立正则确认零 `import/export`，含 `__ModuleLoader__` 注册，使用 `slots.inject("shell.overlay")` 与 `slots.inject("settings.section")`；`npm run verify` 全绿。虚拟光标有彩色名称胶囊「QA 验收代理 · review」、SVG 指针与 `transition: transform .42s cubic-bezier` 平滑动画；`surface.changed` 自动呈递的窗带「· 临时呈递」，与已开窗冲突时本地避让。

## 四、额外补测（worker harness 未覆盖）

- **原生 settings.section 的真实内容**：harness 只把它 mount 到 `display:none` 的 `#dsh-settings-root`，16 项断言只验了浮窗设置页。我把原生槽位显示出来后，确认真有 12 开关 + 3 角色输入，并实测 toggle 与 /config 都真实落网。
- **`/config` 端到端提交**：harness 只断言 3 个输入存在。我实际输入并保存，核对了请求体形状与后端消费点。
- **4 窗同开**：harness 只测 2 窗；我连开 4 窗验证“左右两侧错开”在 3–4 窗时仍成立。
- **正文点击置顶**：harness 只点标题栏；我点正文验证置顶。
- **抽屉几何**：harness 只验宽 300/右距 18/在胶囊上方；我量了与聊天列的矩形关系（无相交）及与输入框容器右缘的关系（相交，见下）。

## 五、发现的问题（均不阻断）

- **P3 文案**：浮窗 × 按钮的 hover tooltip 写的是「收回抽屉」，语义应为「关闭浮窗」。纯文案，不影响操作。
- **P3 布局**：300px 抽屉按定稿沙盘 `right:18px;bottom:18px` 定位，右缘会压住输入框容器最右侧约 55px（沙盘同一定位，属定稿布局而非本轮回归）；抽屉与聊天列本身无矩形相交。
- **P3 光标**：虚拟光标无 `data-cursor-anchor` 时按设计回落左上 (24,24)，会短暂压住侧栏品牌区，usage-guide 已声明。
- **边界（非缺陷）**：本仓库已 link 进 `desktop` profile 的 bundles，但当前宿主进程早于本次构建启动，客户端单文件需重启/HMR 才刷新；我**没有**重启宿主（避免打断用户会话），真实桌面端的字体/backdrop-filter 观感仍建议按 usage-guide 人工复看。真实 Web 入口 12424 对无凭据客户端返回 401，故未冒用用户会话做二次加载。

## 六、判定

工单 5 条能力逐条 verified；**PASS**，`missingBlocks` 为空。建议合并，另开一个纯文案小修把 × 的 tooltip 改成「关闭浮窗」（不阻塞本单）。
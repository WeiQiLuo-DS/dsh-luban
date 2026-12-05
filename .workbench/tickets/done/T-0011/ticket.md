# 执行工单 · 前后端0.1s双热换芯底座：client-bundle原地热更、loader薄壳指纹与wb.mjs跨端口自愈

- 节点：`hot-swap-and-dropin-parts`（所属蓝图：5.1 按工程分核、前后端双热换芯、无感静默自重启与单文件热收录）

- 角色：`worker.dev`

## 全局设计红线

- 懒与局部能量最低点（反信息熵增）：真值每经历一次人工转述、摘要或格式转换就会不可逆地丢失信息。能靠台面实时显影看一眼就知道的事，绝不让人翻聊天记录；能交由确定性程序机械装配的事，绝不靠提示词口头纪律或层层人工审批闸门去防御。最好的纠错是让错误从结构上没有发生的空间。
- 图景先行，三层载体各司其职：没有完成图景的拆单只会产出一堆互不咬合的零件。整体交互终态归「原型沙盘」（像售楼处沙盘一样直观可点），各模块的终态图景、具体设计机制与硬边界归「活蓝图」（防失忆与判滑坡的唯一设计真值，绝不塞源码文件名与函数细节），具体改哪些文件、分几步实施归「任务看板与工单切片」。
- 大脑与手彻底分离，物理能力封闭：主控代理唯一职责是强思考、对齐蓝图与并行派单，物理剥夺直接改写业务源码的能力；执行代理是主控的手，关在独立隔离工作区或持久计算环境里专心干活，物理剥夺向人类弹窗提问的工具；黑盒 QA 站在住户视角独立验真，物理禁止读取业务源码目录。
- 工作流即悬崖，双轨消除摩擦倒挂：用顺畅的单向工作流替代繁琐围墙——80% 日常修补与单点任务走「一步快单」直派，零前置仪式；20% 多模块大工程走「沙盘与活蓝图拆单」，由引擎从磁盘零转述自动把总纲红线、章节正文、甲方批注与原型直链装入工单，兼顾零摩擦与防跑偏。
- 验收工程兜底与保护前缀缓存：把许愿式编程升级为严肃的验收工程——任何工单交卷强制触发常驻黑盒 QA 先测真机可用性、再对照蓝图判滑坡降级，通过后先在主仓干跑无冲突合入再结单；人类纠偏由 QA 做梦提炼进纯文本知识库，仅在新会话启动时一次性冻结注入，绝不在运行中动态改写系统提示词破坏大模型前缀缓存（KV Cache）。
- 一切皆零件，向宿主做减法：凡是 DSH 宿主原生已具备的时间感知、上下文压缩、输出溢写与会话控制能力一律直接复用，绝不造第二宿主或维护脱离真机的假模拟测试台；工作台所有功能拆为彼此零横向引用的独立零件，装上即自己长出工具、面板与接口，停用即零残留退场。

## 所属蓝图章节

【终态图景与典型场景】
呈现四种丝滑的工程级体验：第一，多开工程互不干扰——A 工程跑前端重构与 B 工程做科研分析各自独立运转、绝不串台；第二，工作台前后端双热换芯不断流——99% 改界面样式、虚拟光标、角色边界、宿主适配钩子或新增零件，构建完 0.1 秒内原地无感换芯生效（连正在输入框敲到一半的字与已打开浮窗位置都原样保留，新内核出错也在百毫秒内自动回退上一稳定版）；第三，极少数 1% 真正改到静态启动入口外壳时，不糊全屏倒计时遮罩、不抢走用户正在使用的编辑器/浏览器焦点，仅在角落胶囊旁悄声提示「外壳待更新 · 空闲后静默自启」，等全宿主所有代理空闲且用户手离开键鼠几秒后后台无感重启进程，并自动重绑主控、恢复零件开启状态与引导监控客户端无感续连到新端口；第四，零编译长出新能力——往工程专属零件槽放进单文件 `.mjs / .ts / .py`，不用重启下一秒即可调用。

【具体设计机制】
1. **按工程分核与防工作区劫持**：外层静态保护壳维护「主工程根目录 ↔ 独立内核实例」与「会话 ID ↔ 主工程根目录」双路由表；隔离工作区拉起子会话前通过预登记上下文强行锁死主工程归属，彻底消灭子工作区目录反向覆盖全局活动工程的历史顽疾。
2. **静态壳原子热切 + 前后端双热换芯**：将必须绑定宿主根上下文的长命入口保持极薄，把钩子逻辑与界面主体分别封装为可热更新的内核包与按构建哈希分发的动态客户端脚本；服务端对比运行期外壳指纹与磁盘指纹暴露 `shellDirty`，更新构建时通过 `client.reload` 事件流通知前端原地卸载旧监听、继承已开浮窗与草稿状态无缝换上新界面包；外置监控工具在断线重连时自动重读最新运行时端点实现跨端口无感续连。
3. **双空闲静默自重启与防抢焦点交接（`host-reloader`）**：先从运行期宿主事实生成并校验启动计划（支持官方桌面端与网页端，不合法绝不动进程）；仅当 `shellDirty` 或主控显式请求重启时进入待命态，确认全宿主无活跃代理/后台作业且用户界面静默满窗口期后，写出重启交接文件并拉起独立 Windows 防抢焦点脚本（保留原前台窗口与最小化状态、`SW_SHOWNOACTIVATE`），新进程就绪后自动完成零件恢复、主控重绑与唤醒闭环。
4. **五类自组装插槽、单文件热收录与隐藏控制面**：底板提供状态、路由、工具上下文、工人准备与事件流五类插槽及按需零残留注销；`.workbench/` 隐藏目录承载全部运行态真值，天然免疫宿主源码监听重载风暴。

【排除的坑与硬边界】
• 严禁全桌面共用单个全局工作区变量，或把运行态散落显式源码目录触发重载风暴。
• 严禁弹出全屏遮罩倒计时打断用户对话，严禁重启时强行激活弹窗抢夺用户当前活动窗口焦点。
• 严禁在未校验启动计划前强杀宿主进程，严禁未带本机回环同源与自定义请求头门禁就开放重启 HTTP 接口。

## 本单施工任务

落实蓝图 5.1 的「第 1 层前后端 0.1 秒双热换芯底座」，让 99% 前端浮层样式/交互改动与后端钩子适配改动无需重启 DSH 即可在当前对话中原地无感生效，并让 wb.mjs watch 具备跨端口自愈重连能力。
【代码与边界硬约束】所有 parts/ 非测试 .ts 文件 <= 350 行且零跨 part import；parts/virtual-cursors/client/*.js 与 client-overlay.js 必须严格使用 Classic ES5（仅 var / function，严禁 const/let/=>/模板字符串）。
1. 构建哈希与前端 0.1s 原地热换芯（parts/virtual-cursors/client/bundle.mjs、scripts/build.mjs、parts/virtual-cursors/client/*.js、parts/virtual-cursors/client-overlay.js）：
   - 在 bundle.mjs 计算拼接源码（fragments + client-overlay.js）的 12 位 sha256 哈希，注入生成产物中的 `var CLIENT_BUNDLE_HASH = "...";`，同时保留完整同步代码与 `module.exports.__internals`（确保离线首屏与现有单测零破坏全过）。
   - 在 60-overlay.js / client-overlay.js 增加 `disposeRuntime()`（关闭旧 EventSource、清理光标 TTL 定时器、移除 visibilitychange / keydown / resize / 活动监听）与 `hydrateFromHotSwap(snapshot, prevHostCtx)`（无损继承旧实例 store 的 panels、zTop、capsulePos、drawerOpen、selectedPreviewId、inlinePreviewSections、miniTicket、autoJumpCoordinator、sessionId、workspaceDir 等状态，刷新 `<style id="dsh-workbench-v2-style">` 并重新连接 SSE）；同时被动节流记录 `lastUserActivityAt`（pointerdown/keydown/wheel，供后续双空闲静默判断读取）。
   - `slots.register` 挂载稳定不死的代理组件 `OverlayHost` 与 `SettingsHost`（委托给全局 `window.__DSH_WB_LIVE_RUNTIME__`）；当收到 SSE `client.reload` 携带的新哈希（或 `/state` 返回的 `clientBundleHash` 与当前运行 `CLIENT_BUNDLE_HASH` 不一致）时，自动 fetch `/api/workbench-v2/client-bundle.js?v=<hash>`，通过临时接管 `window.__ModuleLoader__.load` 执行新包 `factory(require)`，先调用旧运行时 `disposeRuntime()`，再调用新运行时 `hydrateFromHotSwap(...)` 并触发宿主代理重绘，实现 0 关窗、0 闪屏、0 丢字的原地换芯。
2. 后端 /client-bundle.js、client.reload SSE 与 loader 薄壳指纹（parts/overlay-drawer/bridge.ts、parts/overlay-drawer/index.ts、core/contracts.ts、core/entry.ts、loader/index.js、loader/host-bridge.js、loader/web-handlers.js）：
   - BRIDGE_EVENTS / ALL_SSE_EVENTS / 15-api.js 新增 `"client.reload"` 与 `"reload.status"` 事件。
   - bridge.ts 新增精确路由 `GET /client-bundle.js`（直接读取磁盘 `<pkgRoot>/client/index.js`，响应头 `Cache-Control: no-store` 与 `Content-Type: application/javascript; charset=utf-8`），并在 `GET /state` 额外返回磁盘实时计算的 `clientBundleHash`。
   - loader/index.js 启动时计算 `loader/*.js` 组合 sha256 作为 `bootShellHash`；`GET /config` 动态重算磁盘 `diskShellHash` 并返回 `{ shellHash: bootShellHash, diskShellHash, shellDirty: bootShellHash !== diskShellHash, clientBundleHash }`；`updateConfig` 与 `togglePart` 在 `pool.reloadAll` 完成后向活跃工作区广播 SSE `"client.reload"`（携带最新 `clientBundleHash` 与 `at`）。
   - loader/index.js 钩子逻辑下沉内核：在 `core/entry.ts`（或相关核辅助）暴露 `buildPreExecuteCursor(ctx)` 与 `wrapToolResultContexts(extras)`，`loader/index.js` 的 `tools/pre-execute` 与 `tools/post-execute` 优先委托内核执行（同时保留 loader 现有 v4 `source: { kind: "workbench-sync-pulse", form: "notice", summary: "sync-pulse" }` 作兜底），确保未来调整钩子或消息格式可随时热更新。
3. scripts/wb.mjs 跨端口自愈重连与 reload 命令行：
   - 修复 watchEvents：每次 `connect()` 重连前重新读取最新 `~/.dsh/workbench-v2/runtime-endpoint.json`（仅在未显式传 `--api` 时），当 DSH 重启换新端口后 `wb.mjs watch` 在 1~2 秒内自动切往新端口、补齐未读时间轴继续守望，不再死守旧端口。
   - 新增 `node scripts/wb.mjs reload [--mode auto|hot|restart|status|cancel] [--json]` 命令行入口（兼容接入工具或 `/reload` 路由）。
4. 单测与自检：
   - 在 parts/virtual-cursors/index.test.ts、parts/overlay-drawer/index.test.ts、loader/web-handlers.test.ts 扩充单测，覆盖：/client-bundle.js 200 无缓存、OverlayHost 原地热换芯保留已开浮窗且旧 dispose 被调用、config 返回 shellDirty 与 reloadAll 广播 client.reload、wb.mjs watch 模拟切换 endpoint 文件端口后自动重连成功。
   - 跑通 `npm run verify` 全绿，写入清晰 usage-guide.md 后调用 `wb_submit` 交卷。

## 原型直链

- 版本：sandbox-v1
- 直链：sandbox/tabletop-v2-sandbox.html
- 标签：已定稿原型：右下角 300px 抽屉选单 + 独立可拖缩钉住毛玻璃浮窗 + Figma 虚拟光标
- 状态：已定稿

## 前提

（无额外前提）


## 返工记录

- [2026-12-05T16:14:34.006Z] QA 实测其余全部能力已通过（/client-bundle.js 200、显式 reload hot 浏览器无刷原地换芯保留浮窗与草稿、wb.mjs 跨端口 3/3、shellDirty 双指纹均通过），仅因以下一条阻断被打回，请精准修复：
【阻断项：磁盘 client/index.js 变更后后端上报的 clientBundleHash 与 x-workbench-client-hash 陈旧未更新】
1. 问题现象：当磁盘上的 client/index.js 被修改（哪怕未重新运行 build.mjs 而直接改动内容），GET /client-bundle.js 返回的 body 已是最新内容，但 `/state.clientBundleHash`、`/config.clientBundleHash`、`/reload status/hot` 以及 `/client-bundle.js` 的响应头 `x-workbench-client-hash` 仍返回旧哈希 `1d6c77677b8c`，导致页面无法通过对比 `/state.clientBundleHash` 自动发现过期并原地换芯。
2. 彻底修法：后端读取 `client/index.js` 时绝不要缓存旧哈希或仅靠正则提取固定常量，而是抽一个共享的规范化哈希函数 `computeClientBundleHash(source)`（仅把 `var CLIENT_BUNDLE_HASH = "...";` 这一行规范化为固定占位符后计算整份文件内容 sha256 前 12 位），同时 `parts/virtual-cursors/client/bundle.mjs` 构建注入 `CLIENT_BUNDLE_HASH` 时也使用完全相同的占位符后 sha256 算法！这样无论通过 `npm run build` 还是直接改写 `client/index.js` 末尾内容，每次请求 `/state`、`/config`、`/reload` 与 `/client-bundle.js` 都能从磁盘实时算出同一份最新权威哈希；并且前端原地换芯拉取新包后，要把服务端响应头 `x-workbench-client-hash`（或触发本次换芯的 targetHash）也同步记为当前已加载哈希，防止刚换完再次死循环重复换芯。
3. 补充回归测试：在 `parts/overlay-drawer/index.test.ts` 与 `parts/virtual-cursors/index.test.ts` 验证“先改磁盘 client/index.js（追加注释），立即请求 `/state`、`/config`、`/client-bundle.js` 均返回全新一致哈希，且浏览器/前端靠 `/state` 对比发现不一致即自动拉包热换芯并终止于同一哈希不死循环”。
4. 重跑 `npm run verify` 全绿，还原任何测试写入保持工作区干净，更新 `usage-guide.md` 后调 `wb_submit` 提交验收。
- [2026-12-05T16:25:01.645Z] 已定位导致「自动换芯后约 3 秒（下一轮 loadState 轮询触发重绘时）批注输入框与输入草稿丢失」的准确根因，请按以下精确方案修复（第 2 次返工）：
1. 【根因】`parts/virtual-cursors/client/60-overlay.js` 第 15–19 行 `HOT_SWAP_STATE_KEYS` 白名单（只有 19 个键）遗漏了 `openNoteSectionId`、`noteDrafts`、`collapsedSections`、`openDraftPopoverId`、`previewFeedbackOpen`、`previewFeedbackText`、`questionDrafts`、`showRoleWorkshop`、`showRoleForm`、`roleForm`、`cursorPop`、`previewMode`、`compareLeftId`、`compareRightId`、`boardGroupBy`、`boardQuestionsOpen`、`manualOpen`、`manualData`、`customSkillDir`、`bridgeCardOpen` 等交互输入与展开态键！当 `hydrateFromHotSwap` 触发 `loadState()` 随后重绘时，新包 store 中这些键仍是初始值 `null` / `{}`，立刻把 `<input data-bp-note-input=...>` 卸载掉。
2. 【精确修法】删除狭隘的白名单 `HOT_SWAP_STATE_KEYS`，在 `60-overlay.js` 的 `hydrateFromHotSwap(snapshot, prevHostCtx)` 改为「保留除极少数瞬态锁以外的 store 全部键」：`var HOT_SWAP_SKIP_KEYS = { busyId: 1, bridgeBusy: 1, manualLoading: 1, capsuleDragging: 1, dragging: 1, resizing: 1 };`，遍历 `Object.keys(snap)` 将所有不在 `HOT_SWAP_SKIP_KEYS` 中且 `snap[k] !== undefined` 的键值整份拷贝到新包 store（同时保留 Classic ES5 `var`/`function` 语法）。确保所有输入草稿与展开状态在热换芯瞬间以及随后多轮 `loadState()` / SSE 刷新中 100% 留存。
3. 【回归单测】在 `parts/virtual-cursors/index.test.ts` 新增回归测试：打开蓝图浮窗并打开某节批注输入框（设 `openNoteSectionId` 与 `noteDrafts[id] = "HOTSWAP_DRAFT"`），执行热换芯后紧接着触发一轮 `loadState()` 异步返回并重绘组件，断言 `[data-bp-note-input]` 依然挂载且 `value === "HOTSWAP_DRAFT"`。
4. 在 `.worktrees/slot-6` 跑通 `npm run verify`（重建 `client/index.js`），更新 `usage-guide.md` 后调用 `wb_submit` 重新交卷。

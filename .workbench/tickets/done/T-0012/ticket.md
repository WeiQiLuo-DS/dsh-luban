# 执行工单 · 第15零件host-reloader：双空闲静默自重启、防抢焦点脚本、交接续连与文档对齐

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

基于 T-0011 打通的前后端双热换芯底座，建设工作台第 15 个零耦合零件 `parts/host-reloader/`，专门解决剩余 1% 静态启动入口改动时的「不糊全屏遮罩、双空闲判定、Windows 不抢焦点静默自重启与交接续连」。
【安全铁律（开发与 QA 必读）】在 T-0012 开发与黑盒 QA 验收过程中，严禁对当前运行中的真机 DSH 宿主进程执行非 dryRun 的真实重启/杀进程（否则会立刻杀死你自己的会话！）。真机环境下必须通过 `dryRun: true`、参数校验、状态流转（status/hot/armed/cancel）、HTTP 门禁拦截与 `-DryRun` 验真；真实进程杀启验证仅允许在隔离单元测试/QA 自起临时子进程中完成。
【代码边界】所有 parts/ 非测试 .ts 文件 <= 350 行且零跨 part import；前端片段严禁使用非 ES5 语法。
1. 新增第 15 个独立零件 `parts/host-reloader/`（index.ts、launch-plan.ts、index.test.ts）并接入 `core/entry.ts` ALL_PARTS：
   - 注册主控工具 `wb_reload`（roles: ["coordinator"]），支持 mode: "auto" | "hot" | "restart" | "status" | "cancel"，可选 quietWindowSec（默认 8）、countdownSec（默认 5）、enableParts?: string[]、dryRun?: boolean。
   - 注册路由 GET /reload/state、POST /reload、POST /reload/cancel、POST /reload/activity；所有写操作路由必须强制门禁（仅限回环地址 127.0.0.1/::1、拒绝带 X-Forwarded-For / X-Real-IP / Forwarded 头、要求自定义请求头 `X-Workbench-Reload: 1`、带 Origin 时须与 Host 同源，否则返回 403）。
   - `launch-plan.ts`：从宿主事实 `getHostFacts()`（由 loader 通过 config 传入 `execPath, argv, cwd, pid, electron, origin, port, profile`）构建并校验 `launch-plan.json`（支持官方桌面端 Electron 与 `dsh web`；校验不通过返回 unsupported-host，绝不杀进程）。
   - 双层调度逻辑：mode="auto" 且 `!shellDirty` 时直接执行第 1 层热换芯（返回 `{ ok: true, tier: "hot" }`，不重启进程）；当 `shellDirty` 或 mode="restart" 时进入 `armed` 仅在非 idle 时运行短定时器，检查「全宿主所有会话/job 均空闲 + 本工作台无 inProgress/inReview + 用户最近 quietWindowSec 秒无界面键鼠输入」同时满足后进入 `counting`，倒计时结束写出无 BOM UTF-8 的 `~/.dsh/workbench-v2/restart-handoff.json`（包含 runId, phase: "starting", workspaceDir, coordinatorSessionId, enableParts, requestedAt）并拉起独立进程执行 `scripts/silent-restart.ps1`（`dryRun: true` 时仅校验与写 dryRun 预览不启动真重启）。
2. 角落胶囊轻提示（严禁全屏遮罩，parts/virtual-cursors/client/30-drawer.js、05-style.js、15-api.js）：
   - 严禁出现任何全屏/半屏倒计时遮罩！仅当 `reloadStatus.phase` 为 `armed` / `counting` / `restarting` 时，在右下角「🧰 工作台」胶囊旁挂一条轻量胶囊副条（显示 `外壳待更新 · 空闲后静默自启` 或 `静默重启 Ns` + `[立即]`/`[取消]` 按钮，点击取消带上 `X-Workbench-Reload: 1` 调 `POST /reload/cancel`）。counting 期间本页产生键鼠事件即节流上报 `/reload/activity` 自动顺延/避让。
3. Windows 防抢焦点脚本 `scripts/silent-restart.ps1` 与启动交接恢复（loader/index.js）：
   - `scripts/silent-restart.ps1`（支持 `-PlanPath`、`-HandoffPath`、`-OwnerPid`、`-DryRun`，无 BOM UTF-8 读写）：先经 Win32 API（`GetForegroundWindow` / `IsIconic`）记录当前前景窗口与旧 DSH 是否最小化/后台，校验计划后精确终止旧实例并按计划拉起新实例——若旧窗口未在前台或已最小化，使用 `SW_SHOWMINNOACTIVE` / `SW_SHOWNOACTIVATE` 启动并在新窗口弹出抢焦点时立刻将焦点归还原前台窗口，真正不打扰用户工作；等待新端点就绪与 `GET /config` 200 后更新 `handoff.phase = "ready"`。
   - `loader/index.js` 启动挂载 `webServer` + `sessionController` 就绪后检查 `restart-handoff.json`：若 `phase === "ready"`（或合法待恢复状态），按 `enableParts` 自动移除 `config.json` 中对应 `disabledParts` 并热载、重绑 `workspaceDir` 与 `coordinatorSessionId`（`force: true`）、向时间轴写入 `host.reloaded` 唤醒事件并标记 `completed`（防止重复触发）。
4. 15 零件全仓与文档体检同步对齐：
   - `scripts/doctor.mjs`：`EXPECTED_PARTS` 扩充至 15 个零件，新增 `shell-freshness`（检查 `config.shellDirty`，true 时给 WARN 提示可调 `wb_reload` 静默更新，false 给 PASS）。
   - 同步更新 `core/doctor.test.ts`、`core/e2e.test.ts`、`package.json`（15 个零耦合零件）、`docs/HOST-SEAMS.md` 及 `README.md`（用通俗人类语言介绍 99% 原地热换芯 + 1% 不抢焦点静默自重启，严禁向人类教程引入底层内部类名/方法名）。
   - 在 `parts/host-reloader/index.test.ts` 全覆盖双层判定、403 门禁、LaunchPlan 校验、dryRun 交接文件读写、handoff 启动恢复、以及 `silent-restart.ps1 -DryRun`；跑通 `npm run verify` 全绿后写清 usage-guide.md 调 `wb_submit`。

## 原型直链

- 版本：sandbox-v1
- 直链：sandbox/tabletop-v2-sandbox.html
- 标签：已定稿原型：右下角 300px 抽屉选单 + 独立可拖缩钉住毛玻璃浮窗 + Figma 虚拟光标
- 状态：已定稿

## 前提

（无额外前提）


## 返工记录

- [2026-12-05T17:17:03.056Z] QA 在真机 App 10988 复验时已通过 24 files / 289 tests、403 门禁、armed→cancel、15 零件 doctor，但在执行 `silent-restart.ps1 -DryRun` 时拦截到一个真实致命缺陷，请精准修复后重新交卷：
1. 【核心缺陷】`parts/host-reloader/launch-plan.ts` 生成 `launch-plan` 时把 `--profile`、`--port` 等非路径命令行参数值当成文件路径做了 `path.resolve(cwd, arg)`，导致实际输出的 `args` 变成 `["...cli.js", "--profile", "C:\...\dsh-workbench-v2\wb-t0012", "--port", "C:\...\dsh-workbench-v2\10988", "--no-open"]`（如果真按此计划重启会彻底起不来新进程！）。并且参考本机 `~/.dsh/plugins/dsh-auto-restart/lib/launch-plan.js`：只有紧跟 `argv[0]` 的入口脚本 `argv[1]`（非 `--` 开头且确实像是脚本路径）才需要按 `cwd` 解析绝对路径，其余 `--profile`、`--port`、`--host` 等全部参数值必须原样保留！
2. 【计划校验拒绝假绿】同时加强 `validateLaunchPlan`（`parts/host-reloader/launch-plan.ts`）与 `scripts/silent-restart.ps1` 的 `-DryRun`/启动前计划校验：若 `--port` 存在但不是纯数字端口（`1..65535`），或 `--profile` 包含路径分隔符（`/`、`\`、`:`），必须判定计划非法并返回失败（`ok: false`、非零退出码），绝不让 `DryRun` 假绿或按错误参数杀进程！
3. 【补充回归测试】在 `parts/host-reloader/index.test.ts` 与 `ps1` 校验测试中增加回归用例：传入包含 `["node", "entry.js", "--profile", "wb-t0012", "--port", "10988", "--no-open"]` 的 `getHostFacts()`，断言生成计划中的 `args` 严格保留 `"wb-t0012"` 与 `"10988"`（不被 resolve 成 cwd 子路径）；再传带路径的 `--port` / `--profile` 给校验与 `silent-restart.ps1 -DryRun`，断言明确拒绝而非放行。
4. 在 `.worktrees/slot-7` 跑通 `npm run verify` 全绿，更新 `usage-guide.md` 说明已修复此问题（提示 QA 后续在可丢弃 temp App 验证），然后调 `wb_submit` 重新交卷。
- [2026-12-05T17:50:15.379Z] QA 实机进程对照排查发现：官方 DSH 桌面端（UtilityProcess 子进程）与 `dsh --profile ... --port ...`（CLI-inside-Electron）的进程结构与重启语义完全不同！已为你轮换全新的 QA 会话准备复验，请按以下精确规格一次性修透（第 2 次返工）：
1. 【loader/index.js + parts/host-reloader/launch-plan.ts】区分官方桌面端 GUI 与 CLI-inside-Electron：
   - `loader/index.js` 的 `hostFacts` 补充传入 `execArgv: Array.isArray(process.execArgv) ? process.execArgv.slice() : []`。
   - `classifyHost` / `buildLaunchPlan`：
     a) 若 `argv[1]` 匹配 `/[\\/](?:cli|bin)\.(?:c|m)?js$/i` 或 `!facts.electron`：归类为 `kind: "web"` 且标记 `cliInsideElectron: Boolean(facts.electron)`；其 `args = [...(facts.execArgv ?? []), ...normalizeLaunchArgs(facts.argv, cwd)]`（若尚无 `"--no-open"` 则追加 `"--no-open"`）；`env = cliInsideElectron ? { ELECTRON_RUN_AS_NODE: "1" } : {}`。
     b) 否则（`facts.electron === true` 且 `argv[1]` 是桌面端 host worker如 `dsh-desktop-host/lib/index.js` 或为空）：归类为官方桌面端 GUI `kind: "electron"`；此时 **`args` 必须为空数组 `[]`**（绝不能把 UtilityProcess 的 `--expose-internals ... index.js` 内部参数传给 `DeepSeek Harness.exe`！）且 `env = { ELECTRON_RUN_AS_NODE: null }`。
   - `validateLaunchPlan`：允许 `kind === "electron"` 时 `args` 为空数组 `[]`；对 `kind === "web"` 校验时，**不要**对位于 `.asar\` 或 `.asar/` 内部的入口脚本调用 `existsSync`（asar 内路径在 Node `existsSync` 返回 false），只需确保 `existsSync(plan.execPath)` 且 `--port`/`--profile` 合法即可！
2. 【scripts/silent-restart.ps1】父进程根 PID 解析、整树结束、按模式重启与就绪探测：
   - 解析 `$targetKillPid`：从 `$OwnerPid` 起，当 `$plan.kind -eq "electron"` 时，用 `Get-CimInstance Win32_Process` 向上追溯 `ParentProcessId`，只要父进程存在且 `ExecutablePath` 等于 `$plan.execPath` 就继续上移（从而把桌面端 host 子进程如 17712 精准溯源到顶层持单实例锁与主窗口的 Electron 根进程 8572！）；记录顶层树上 `MainWindowHandle -ne 0` 的窗口状态（`$oldWasForeground` / `$oldWasMinimized` / `$fgHandle`），并在 `-DryRun` 预览 JSON 输出中新增 `wouldKillRootPid = $targetKillPid`。
   - 停止旧实例（非 DryRun）：使用 `& taskkill.exe /PID $targetKillPid /T /F` 干净结束整棵进程树，并轮询确认 `$targetKillPid` 与 `$OwnerPid` 均已退出，绝不留下僵尸父进程抢占单实例锁。
   - 拉起新实例：当 `$plan.kind -eq "web"` 且 `$plan.cliInsideElectron -eq $true`（或 `$plan.env.ELECTRON_RUN_AS_NODE -eq "1"`）时，设置 `$env:ELECTRON_RUN_AS_NODE = "1"` 并以 `$startArgs.WindowStyle = "Hidden"` 无窗启动；当 `$plan.kind -eq "electron"` 时清除 `ELECTRON_RUN_AS_NODE` / `ELECTRON_NO_ATTACH_CONSOLE`，无额外 worker 参数启动 `$plan.execPath` 并执行不抢焦点的 `SW_SHOWMINNOACTIVE` / `SW_SHOWNOACTIVATE` + `SetForegroundWindow($fgHandle)` 归还。
   - 就绪轮询：当 `$plan.kind -eq "web"` 且 `$plan.port -gt 0` 时直接轮询 `http://127.0.0.1:$($plan.port)/api/workbench-v2/config` 返回 200（兼容隔离 temp `--profile`）；当 `$plan.kind -eq "electron"` 时等待 `runtime-endpoint.json` 刷新（`updatedAt` 更新且 `pid -ne $OwnerPid`）并轮询新 `apiBase/config` 返回 200 后将 handoff 置为 `"ready"`。
3. 【单测覆盖两种真实形态】在 `parts/host-reloader/index.test.ts` 新增测试用例验证：① 官方 Electron 桌面端 worker（含 `execArgv: ["--expose-internals"]` 与 `argv: ["DeepSeek Harness.exe", "...\app.asar\...\dsh-desktop-host\lib\index.js", ...]`）生成 `kind: "electron"`、`args: []` 且 `validateLaunchPlan` 通过；② Electron 内 CLI/Web（`execArgv: ["--expose-internals"]`、`argv: ["DeepSeek Harness.exe", "...\app.asar\...\cli.js", "--profile", "wb-t0012", "--port", "10988"]`）生成 `kind: "web"`、`cliInsideElectron: true`、`args` 完整保留 `--expose-internals` / `cli.js` / `--profile` / `wb-t0012` / `--port` / `10988` / `--no-open` 且校验通过。
4. 在 `.worktrees/slot-7` 跑通 `npm run verify` 全绿，更新 `usage-guide.md` 后调用 `wb_submit` 交卷。
- [2026-12-05T18:12:50.396Z] multi-workspace reload/cancel state split + isolated real-restart QA recipe + README wording

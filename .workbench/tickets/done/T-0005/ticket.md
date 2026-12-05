# 执行工单 · 反馈后「↗ 回到主控」一键跳转与可选自动跳回主控开关

- 节点：`external-acp-and-butler-loop`（所属蓝图：6.1 通用 ACP 外源路由与中立外接主控回传闭环）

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
双向跨端协作在日常使用中严丝合缝：
• **内接模式（在 DSH 里直用外部强模型）**：用户在 DSH 模型下拉框直接选用本机已安装支持标准 ACP 协议的代理模型，像用原生模型一样直接粘贴截图提问、实时展开查看外部模型的白盒思考过程与搜索/读文件工具进度条；若外部模型请求高危操作，DSH 原生审批卡片自动弹出，点停止按钮外部进程即刻中止，且自动获得工作台全套编排工具。
• **外接模式（外部 AI 客户端做主控 + DSH 做台面与车间）**：用户在外部客户端里聊方案，外部主控直接把沙盘原型、活蓝图和切片工单呈递到 DSH 桌面上，唤醒 DSH 内部的 Flash 工人并行干活、黑盒 QA 自动验真；反过来当人类在 DSH 桌面浮窗里点沙盘「提意见」、给蓝图章节「+ 批注」、采纳草稿或把工单「打回返工」时，画面底部轻提示都会如实告知「（主控在线，已实时唤醒）」或「（已落盘暂存，主控重连后自动读取）」——主控在线时毫秒级自动惊醒接球，主控离线重连时哪怕断线空隙人类连点五次按钮也一条不漏地自动补齐唤醒。操作完成后，浮窗直接提供「↗ 回到主控」一键跳转按钮与可选「发反馈后自动跳回主控」开关：无论主控是 DSH 里的另一个会话还是外部独立客户端窗口，点一下就能自动收起遮挡的临时浮窗并把焦点切回主控对话框继续深聊；关掉自动跳回时则可从容批量审阅完一整页蓝图再统一跳回。

【具体设计机制】
1. **标准 JSON-RPC 2.0 ACP 客户端插槽**：经本地标准输入输出拉起用户本机已登录的官方 CLI，握手阶段自动探测多模态图片能力并向宿主声明；建会话时通过协议原生 `mcpServers` 字段按会话零污染注入工作台桥接服务（绝不脏写用户全局客户端配置）；流式接收外部思维链与工具状态并映射为宿主原生只读推理块（不吐宿主工具调用块以防双循环抢跑），并将权限请求与取消信号双向透传宿主。
2. **中立外接主控与零轮询防丢唤醒引擎**：外部主控标识全面采用品牌中立环境变量与参数（彻底解耦特定客户端名称）。人类在界面发起的批注、提意见、打回以及内部定向给 `@coordinator` 的同步消息统一汇入主控唤醒器（内置防自激保护，主控自己调工具绝不误唤醒自己）：对内置主控直接走会话队列推醒；对外部主控通过专用长连接监听端点推送唤醒事件，并在工程隐藏目录维护「单调递增事件序号游标」——每次重连启动先对比磁盘时间轴补齐断线期间错过的全部人类反馈与工单终态，再无缝切入实时流，实现 0 轮询与 0 漏单。
3. **静默在线感知与跨窗跳回锚点**：服务端实时统计活跃的外部主控监听连接（在当前绑定为外部主控时自动忽略历史遗留原生旧会话，杜绝假在线误报）驱动诚实送达提示；同时维护当前主控的归属目标（内置会话 ID 或外部主控登记的窗口进程信息），供前端「↗ 回到主控」动作一键路由切回对应会话或唤醒外部客户端窗口。

【排除的坑与硬边界】
• 严禁在桌面角落胶囊上常驻挂一颗红绿闪烁的“主控在线状态灯”制造无谓注意力噪音（状态只在用户真正发出反馈的瞬间以诚实回执告知）。
• 严禁采用定时轮询刷接口的笨办法等待人类反馈或 QA 结果。
• 严禁为接入工作台而去篡改用户本机其他 AI 客户端的全局 MCP 配置文件。

## 本单施工任务

兑现蓝图 6.1 / 2.2 / 2.1 / 3.1 中人类在浮窗批注、采纳草稿、沙盘提意见或工单打回后一键跳回主控（支持内置 DSH 会话切换与外部主控客户端窗口唤起）及可选自动跳回开关。所有 parts/ 非测试文件 <= 350 行且零跨零件 import；客户端源片严格 ES5。

具体改造：
1. 后端 parts/session-orchestrator/jump-coordinator.ts（<= 140 行）并在 parts/session-orchestrator/index.ts 挂载 chassis.registerRoute("/jump-coordinator", ...)：
   - 支持 POST /api/workbench-v2/jump-coordinator：
     - action === "register"：记录当前工程外部主控登记的 { clientTitle, clientPid, updatedAt }；
     - action === "jump"（默认）：读取 engine.snapshot().hostSessionId（即 coordinatorSessionId）。若未绑定返回 { ok: true, mode: "unbound", coordinatorSessionId: null, activated: false }；若为内置会话（不以 "external:" 开头）返回 { ok: true, mode: "internal", coordinatorSessionId, activated: true }；若为外部主控（"external:*"），按已登记 clientPid / clientTitle 或从 external:<name> 推断窗口名（antigravity -> "Antigravity"、claude -> "Claude"、codex -> "Codex"、cursor -> "Cursor"）在非测试环境下（当 process.env.VITEST 或 config.disableOsWindowFocus 为真时跳过真实 OS 焦点抢占，支持注入 focusFn 单测）调用 Windows WScript.Shell.AppActivate / macOS osascript 激活外部窗口，返回 { ok: true, mode: "external", coordinatorSessionId, activated }。
2. scripts/wb.mjs：在 bind 与 watch 启动时最佳努力向 /jump-coordinator 发送 { action: "register", clientTitle: flags["client-title"] || process.env.WB_CLIENT_WINDOW || inferTitleFromActor(actor), clientPid: process.ppid }（失败静默忽略，兼容旧核）。
3. 前端（严格 ES5）：
   - 00-core.js：URLS.jumpCoordinator = API + "/jump-coordinator"，新增 AUTO_JUMP_KEY = "dsh-workbench-v2.autoJump.v1" 读写助手（默认 false）。
   - 10-store.js：初始状态新增 autoJumpCoordinator: loadAutoJump()。
   - 15-api.js & client-overlay.js：apply(ctx) 调 setHostContext(ctx) 保存前端宿主 ctx 引用。
   - 新增 parts/virtual-cursors/client/17-jump-api.js（<= 120 行）：实现 toggleAutoJumpCoordinator() 与 jumpToCoordinator(opts)——执行时先关闭 miniTicket、收起抽屉、调 postSurface({ action: "dismiss" }) 并清理本地未 pinned 临时面板（保留 📌 钉住面板），再调 POST /jump-coordinator；当返回 mode === "internal" 时依次尝试 hostCtx.get("uiWorkspace")（openSession/selectSession）与 hostCtx.get("sessions")（setActiveSession/selectSession/open）切回 coordinatorSessionId 并聚焦原生对话 textarea，弹出清晰 Toast 回执。
   - 16-ticket-api.js：在 approvePreview、sendPreviewFeedback、reworkTicket、adoptBlueprintDraft、annotateBlueprintNode、resolveQuestion 成功后，若 store.get().autoJumpCoordinator 为真则自动触发 jumpToCoordinator({ fromAuto: true })。
   - UI 挂载：34-blueprint.js（总纲栏右上角提供 ⇄ 自动跳回: 开/关 切换胶囊 data-bp-auto-jump 与 ↗ 回到主控 按钮 data-bp-jump-coordinator；章节批注输入栏在「保存」旁提供「保存并回主控 ↗」按钮）、35-bodies.js（原型沙盘工具栏/意见栏加 ↗ 回到主控 与 ⇄ 自动跳回）、36-ticket-mini.js（工单小窗底栏旁加 ↗ 回到主控 data-mini-jump-coordinator）。
4. 补齐 parts/session-orchestrator/index.test.ts 与 parts/virtual-cursors/index.test.ts 测试，跑通 npm run verify，在 usage-guide.md 附上启动本隔离区新内核实测 /jump-coordinator 与前端交互的完整步骤后调 wb_submit。

## 原型直链

- 版本：sandbox-v1
- 直链：sandbox/tabletop-v2-sandbox.html
- 标签：已定稿原型：右下角 300px 抽屉选单 + 独立可拖缩钉住毛玻璃浮窗 + Figma 虚拟光标
- 状态：已定稿

## 前提

（无额外前提）


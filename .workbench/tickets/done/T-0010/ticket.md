# 执行工单 · 虚拟光标重塑：消幽灵落点、人话双行铭牌、QA点击波纹与点击铭牌原地插话

- 节点：`tabletop-presence-and-cursors`（所属蓝图：1.2 按需语义摆窗、实时事件流与工作面真在场光标）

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
保留按需语义摆窗与「📌」钉住主权：用户对主控说“看看咱们拆好的蓝图和当前进度”，主控自动把「蓝图与草稿本」与「任务看板」左右避让摆到桌面上（标题栏轻标“临时呈递”）；用户想一直盯着看板就点一下「📌」钉住，说“看完了”后未钉住的临时面板自动收起还桌面清净，用户亲手钉住的面板纹丝不动。「实时事件流」浮窗支持按全部/主控/执行/QA/干预筛选并点击直达干预。与此同时，我们将虚拟光标从“贴着鼠标外观的假挂件”升级为工作台管辖画面（活蓝图、任务看板、原型沙盘、真机 QA 界面）内的「多角色真在场与可介入光标底座」：当目标面板未打开或代理仅在后台跑命令行时，主界面 0 悬空假鼠标，只在角落「🧰 工作台」胶囊静默显示在场计数圆点；当面板或沙盘打开时，对应角色的光标（主控蓝/开发紫/科研青/QA琥珀）平滑停靠在正在改写的蓝图小节、工单卡片或被测按钮上，为目标元素套上淡色目标高亮框（Target Halo），QA 或界面操作点击时打出点击波纹（Click Ripple）；双行深色铭牌上行展示「#编号 + 角色身份」，下行展示「阶段 · 人话动作意图」（绝不裸露 job_output 等底层工具名）；人类看见某把光标方向不对，直接点击其铭牌即可原地弹出极简「✋ 插话纠偏」输入框，回车实时推入该代理当前轮次。

【具体设计机制】
桌面叠层在挂载瞬间建立单条 SSE 长连接并随会话自动追踪所属主工程，服务端仅按真实在线画面连接数诚实回报是否渲染上屏，摆窗对用户钉住面板只置顶不改位、自动收起绝不误关。光标层采用「双模可见落点解析」：支持真实坐标 / CSS selector（含同源预览 iframe 内容坐标叠加换算）与 `data-cursor-anchor` 语义锚点（蓝图小节 `node:<id>`、工单 `ticket:<id>`、面板 `panel:<id>`），真实 DOM 下未匹配可见元素严格返回 null 跳过渲染浮空箭头；服务端提供 `POST /cursor` 指针上报入口并过滤 `job_output`/`read`/`pwsh` 等纯后台轮询噪音，将工作台与写操作映射为阶段人话语义；箭头与高亮框保持 `pointer-events: none` 不挡底层交互，仅双行铭牌开启点击展开内联干预条直通 `wb_ticket(intervene)` 与 `wb_plan(annotate)`。

【排除的坑与硬边界】
• 严禁覆盖、挪走或强关用户手动「📌 钉住」的浮窗，严禁前端无连接时向主控谎报面板已展示成功。
• 严禁在目标面板/元素未在屏幕上打开时把光标兜底扔到左上角 (24, 24) 遮挡宿主顶栏菜单。
• 严禁在光标铭牌裸露底层机器工具名（如 job_output / read_file），严禁使用脱离真实事件的假定时器动画，严禁在角落胶囊挂闪烁红绿灯。

## 本单施工任务

对照已升级的蓝图 1.2（tabletop-presence-and-cursors），将「虚拟光标」从无锚点乱飞的假挂件重塑为工作台范围内（蓝图/看板/沙盘/真机QA）的 Concurface 风格真在场可介入光标底座。
【代码与边界硬约束】所有 parts/ 非测试 .ts 文件 <= 350 行且零跨 part import；parts/virtual-cursors/client/*.js 必须严格使用 Classic ES5（仅 var / function，严禁 const/let/=>/模板字符串），修改前端文件后务必运行 npm run build 更新 client-overlay.js 与 client/index.js。
1. 后端状态、/cursor 路由与噪音过滤（parts/virtual-cursors/index.ts、parts/overlay-drawer/bridge.ts、loader/index.js + loader/host-bridge.js）：
   - parts/virtual-cursors/index.ts：CursorEvent / CursorState 扩展可选字段 roleId、badgeNo（如 #01/#02 稳定递增编号）、phase（"presence"|"intent"|"execution"|"review"）、intent、selector、x、y、click、slotId；按角色固定默认主题色（coordinator #3370ff、worker.dev #7b61ff、worker.research #14c9c9、qa/qa.blackbox #ff7d00）；内置 humanizeCursorAction 将底层工具/动作词翻译为人话阶段短语（严禁裸露 job_output/pwsh/read_file），保留 action 字段兼容读取。
   - parts/overlay-drawer/bridge.ts：新增精确路由 POST /cursor，接收指针事件载荷并调用 chassis.emit("agent.cursor", payload) 返回 { ok: true }，供黑盒 QA 真机测试脚本、沙盘预览或外部客户端实时驱动可见指针移动与点击波纹。
   - loader/index.js（可将映射辅助抽到 loader/host-bridge.js 保持精简）：在 tools/pre-execute 中对 job_output、read、read_file、grep、glob、pwsh、bash 等纯后台读取/命令工具不再发射 agent.cursor（仅保留 recordLiveActivity）；仅对有界面/工作台语义的动作发射人话意图与精准锚点（wb_plan -> node:<nodeId> 或 panel:blueprint；wb_ticket/wb_submit/wb_review -> ticket:<ticketId> 或 panel:task-board；wb_role -> panel:workbench.settings；wb_bridge -> panel:client-bridge；wb_surface -> panel:<panelId>；write/edit 仅在有 ticketId 时锚定 ticket:<ticketId>，无 ticketId 不兜底 panel:task-board）。
2. 前端 Classic ES5 真在场光标与原地插话（parts/virtual-cursors/client/*.js）：
   - 34-blueprint.js：为蓝图小节容器 .wb-bp-sec 挂上 "data-cursor-anchor": "node:" + node.id。
   - 00-core.js：保留无 DOM 单测环境（typeof document === "undefined"）下 anchorPoint 的 { x: 24, y: 24 } 兼容回退；新增真实 DOM 下的 resolveCursorTarget(c)——按顺序解析：① 显式数字坐标 c.x/c.y；② c.selector（同时查找主文档与同源 .wb-preview-frame, .wb-bp-inline-frame iframe contentDocument，命中 iframe 内元素时自动叠加 iframe 自身屏幕偏移）；③ [data-cursor-anchor]（兼容 "board" 别名映射到 "panel:task-board"）。在真实浏览器 DOM 下，若目标元素不存在、面板未打开或宽高 <= 0，必须返回 null 跳过渲染该浮动光标，彻底根除飞往左上角 (24,24) 遮挡顶栏菜单的幽灵箭头！
   - 50-cursors.js + 05-style.js + 10-store.js：为命中元素 rect 绘制 pointer-events: none 的淡色目标高亮框 .wb-cursor-halo；当 c.click === true 时在落点绘制扩散点击波纹 .wb-cursor-ripple；箭头 SVG 保持 pointer-events: none，铭牌升级为 Concurface 风格双行深色胶囊 .wb-cursor-badge（pointer-events: auto; cursor: pointer）：上行显示彩色 #01 编号签 + roleName（含可选工单号），下行显示人话阶段与动作意图（客户端同步内置兜底翻译表，任何情况下不展示原始 job_output）；点击带 ticketId（或 nodeId）的 .wb-cursor-badge 在旁侧展开紧凑 .wb-cursor-pop（「✋ 插话纠偏」单行输入框 + 发送 + 关闭），回车/点击发送直接复用 interveneTicket(c.ticketId, text, "紧急纠偏")（或无 ticketId 但有 nodeId 时调 wb_plan annotate），实时 steer 目标代理并给出 Toast 回执；在 window 上暴露轻量 window.__dshWorkbenchCursor = { point: function(p) { ... } } 转发 POST /cursor 方便页面/QA 调用。
   - 30-drawer.js / 60-overlay.js：当存在未过期活跃光标因其目标面板未打开而隐藏（或存在 busy 执行会话）时，在角落「🧰 工作台」胶囊内追加安静不闪烁的在场微标（如静态角色色点 + "N 在场"，严禁做红绿闪烁灯）。
3. 单测与真机自检：更新并扩充 parts/virtual-cursors/index.test.ts 与 parts/overlay-drawer/index.test.ts（覆盖：真实 DOM 模拟下锚点不存在时 0 浮动光标不落 (24,24) 且胶囊有在场提示、目标命中时渲染双行铭牌 + 高亮框 + click:true 波纹、原始 job_output 被过滤/翻译、点击铭牌弹出输入框并触发 wb_ticket(intervene)、POST /cursor 路由广播）；跑通 npm run verify，在 usage-guide.md 写明供黑盒 QA 真机实测 POST /cursor（面板关闭零幽灵光标 + 面板打开飞入高亮波纹 + 点击铭牌插话）的步骤后调 wb_submit。

## 原型直链

- 版本：sandbox-v1
- 直链：sandbox/tabletop-v2-sandbox.html
- 标签：已定稿原型：右下角 300px 抽屉选单 + 独立可拖缩钉住毛玻璃浮窗 + Figma 虚拟光标
- 状态：已定稿

## 前提

（无额外前提）


## 返工记录

- [2026-12-05T15:04:29.255Z] QA 实测其余能力已全部通过，仅被以下两条 1.2 硬边界缺陷打回，请精准修复：
1. 【在场微标只在光标隐藏时显示】检查 30-drawer.js / 60-overlay.js / 50-cursors.js（在渲染周期或共享解析函数中统计 visible vs hidden）：只有「未过期且 resolveCursorTarget(c) === null（即目标面板未打开或找不到可见锚点）」的活跃光标才计入胶囊 [data-dsh-presence=true] 的“N 在场”；当对应面板已打开、光标真实渲染在屏上时，若无其它隐藏光标或未配对忙碌会话，胶囊在场微标必须自动消失（避免与屏幕上可见光标/铭牌并存）。
2. 【15s TTL 自动退场必须触发前端重绘】检查 10-store.js / 50-cursors.js：目前仅靠状态变更才重算，停止发送 15s 后无人触发 store 清理，导致过期光标与 halo 永久留在 DOM 里。请新增轻量按需一次性定时器（仅当 store.cursors 非空时根据最早过期时间 `CURSOR_TTL_MS - (now - seenAt)` 设一次 setTimeout；一旦全部到期清空或关闭，即清理过期项并 store.set 触发重绘，零活跃光标时严格 0 定时器开销，兼容 ES5 `var`/`function`）。若该代理对应的实时冒泡插话框正好已打开，也可同步清理已过期的光标。
3. 在 parts/virtual-cursors/index.test.ts 补充两项回归单测：① 目标面板打开、光标可见渲染时胶囊不显示 `[data-dsh-presence=true]`（仅在目标隐藏/不存在时显示）；② 使用假时钟/timers 验证超过 `CURSOR_TTL_MS`（15s）无新事件后前端自动清零过期光标、halo 与在场微标。
4. 保持 Classic ES5 与 `<= 350` 行约束，跑通 `npm run verify`（确保重建 client/index.js 与 dist/active.json），更新 usage-guide.md 后调 `wb_submit` 重新交卷。

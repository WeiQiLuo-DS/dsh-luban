# 执行工单 · 底盘减法修复：worktree清槽、首屏与/bind保护及QA队列不抢跑

- 节点：`isolated-workers-and-python`（所属蓝图：3.2 双轨装配、槽位隔离并行施工、热上下文复用与持久 Python）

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
车间同时铺设「高速快车道」与「重装蓝图轨道」：用户随口交代“帮我把这份表格清洗成折线图”或“修一下登录按钮错位”，主控一步发出「轻量快单」秒级拉起工人，零冗余手续；推进复杂系统建设时，主控针对活蓝图的某一节拆出多张细粒度「蓝图切片单」，每张单在看板上拥有各自明确的切片标题与聚焦任务，同时底层已自动带齐总纲红线、该节蓝图文案、甲方批注与定稿原型链接，让便宜快速的 Flash 级工人注意力高度聚焦、绝不因上下文过载而跑偏。多张代码单并行开跑时，每个工人都关在各自独立的隔离工作区里改代码、跑测试，互不踩踏主分支；当需要对刚改完的模块紧接着做第二刀微调时，主控指定「热复用上一单槽位」，刚才那位已经把几十个相关文件读进脑子里的工人直接在新分支上无缝接着干，省掉全部重新读盘的算力与等待。而在核磁谱图核对、论文数据统计等科研场景中，研究工人手握单工具「持久 Python 环境」，跨多轮对话保留内存中的大数组与模型对象，画完图直接内联看图自检，哪怕打印十万行矩阵也会自动落盘成文件而绝不撑爆对话窗口。

【具体设计机制】
双轨派单在底层共享同一套并发槽位池与交付验收管线，区别仅在于任务包装配器：`quick` 轨道按最小必填项直装目标与验证提示；`dispatch` 轨道支持同一蓝图节点一对多拆单（单级 `title` + `task` 切片指令），并由程序从磁盘直读蓝图真值零转述拼装成自包含工单。隔离驱动采用「槽位锚定 Git Worktree」（如按并发槽编号复用隔离槽位目录）：拉起工人会话前，编排器预先登记「待创建会话 → 角色与所属主工程」强绑定上下文，确保即使工人的当前工作目录位于深层子工作区，它发出的一切交卷、同步脉冲与看板状态依然 100% 归属主工程内核；启用热复用（`reuseFrom`）时，编排器在确认原工人会话空闲后直接将其工作区重挂载至新工单分支并投递增量任务。持久 Python 零件以每会话独立受控长进程运行，内置图像对象多模态桥接与超 16 KiB 输出自动溢写落盘摘要机制。

【排除的坑与硬边界】
• 严禁让多个并行开发代理在同一个主工作区目录里裸写代码导致互相覆盖或构建锁死。
• 严禁主控在派蓝图单时手抄缩略蓝图内容造成二次信息熵增丢失边界条件。
• 严禁为数据分析角色塞入十几个细碎繁琐的专用计算小工具（一把跨轮留状态的持久 Python 瑞士军刀胜过满屏脆弱胶水工具）。

## 蓝图批注与原话

- [external:antigravity] [减法共识] T-0009 自验证修复：1) wipeSlotDir 用 lstatSync/isSymbolicLink 安全清槽不穿透 Windows node_modules junction；2) /state,/parts 与扩展路由 await startPromise，非 force 的 /bind 不覆盖已有主控也不跨工程触发同步，session.failed 触发 attention 唤醒；3) syncQaReviewTickets 改用 DSH 原生 queue 队列并按 review.md >= usage-guide.md mtime 幂等跳过。

## 本单施工任务

落实“做减法、低能量流向、利用 DSH 原生能力”三项自验证底盘修复。先读取蓝图节点 isolated-workers-and-python 的 notes 与相关源码，严格在自身独占边界内开发：
【严格文件隔离边界（与并发的 T-0006 零重叠）】仅允许改动：parts/worktree-isolation/*、loader/*、parts/session-orchestrator/* 及其各自 *.test.ts。禁止改动 core/*、parts/role-confinement/*、parts/virtual-cursors/*、parts/overlay-drawer/*、client/index.js、parts-manifest.json！同时注意 parts/session-orchestrator/engine.ts 当前已接近 350 行上限，请将新增/抽离的辅助函数放入 coordinator-wake.ts / worker-lifecycle.ts / tickets.ts，确保每个 parts/ 非测试文件 <= 350 行！
【修复 1：worktree 槽位安全清槽（parts/worktree-isolation/git-driver.ts 与 index.ts）】
- 新增 wipeSlotDir(dir) 工具（仅限 .worktrees/ 下路径，校验相对路径防越界）：使用 fs.lstatSync 遍历目录条目，遇到 isSymbolicLink()（含 Windows 目录 junction / NTFS reparsePoint）或目录空壳时直接 fs.unlinkSync 或 fs.rmSync/rmdirSync 移除入口本身，绝不跟随/递归进入 junction 指向的真实仓库 node_modules！
- 在 prepareTargetDir(slotDir)（当目标目录残留或未被 git worktree list 注册时）以及 cleanup() 对 git worktree remove --force 后的残留回退清理中调用 wipeSlotDir。
- 在 parts/worktree-isolation/index.test.ts 添加单测：在临时 .worktrees 槽位内构造未追踪文件 + 指向真实目标目录（含哨兵文件）的 symlink/junction，验证 prepareTargetDir/cleanup 能彻底清空槽位目录且真实目标目录里的哨兵文件毫发无损。
【修复 2：首屏加载等待 + 非 force /bind 保护 + session.failed 唤醒（loader/* 与 parts/session-orchestrator/*）】
- 在 loader/index.js 与 loader/web-handlers.js 中：让 GET /state、GET /parts 以及 kernel 挂载的额外只读路由（如 GET /manual）在 entry.startPromise 未完成时 await entry.startPromise，避免首屏返回空壳状态导致误点。
- 在 loader/web-handlers.js bindProject(body)（及必要的 loader/host-bridge.js / loader/workspace-pool.js 配合）中：若 body.force !== true 且目标 workspaceDir 已存在活跃主控（.workbench/sessions.json 的 hostSessionId 非空且不同于当前请求 sessionId，或无 explicitWs 时请求 session 的 liveCwd 与目标 wsDir 不一致），则作为只读保护直接返回 { ok: false, blocked: true, reason: "already_bound", hostSessionId, workspaceDir }，绝不覆盖 hostSessionId、不调用 setLastHostSessionId/bindSessionWorkspace、也不触发 orch.ensure()！仅当 body.force === true（或尚未绑定/同 session）时执行绑定与同步。
- 在 parts/session-orchestrator/worker-lifecycle.ts + coordinator-wake.ts（由 engine.ts 调用）：当工位 session 发生 session.failed 时，发射 coordinator.wake（urgency: "attention"），带上失败 ticketId 与摘要，确保主控与 wb.mjs watch 即时获知失败而不再静默。
- 补充 loader 与 session-orchestrator 单元测试验证：1) 未传 force 的跨 session /bind 不会覆盖现有 hostSessionId 也不触发 orch.ensure，传 force: true 才允许接管；2) session.failed 会触发 attention 级别的 coordinator wake。
【修复 3：QA 改用 DSH 原生 queue + review.md mtime 幂等防抢跑（parts/session-orchestrator/tickets.ts）】
- 将 syncQaReviewTickets 发送给 qa.blackbox 的模式由 "steer" 改为 DSH 原生 "queue"（或等价支持排队不打断当前审查的机制），确保并发提交 in-review 时不打断正在验收的上一个单子。
- 在扫描 in-review/ 单子时检查该单子的 review.md 与 usage-guide.md 的 mtimeMs：若 review.md 已存在且 review.md.mtimeMs >= usage-guide.md.mtimeMs，则跳过通知（避免 syncLocked 重跑或服务重启对已出具最新结论的 in-review 单子重复派单；当 rework 后重新 wb_submit 覆盖 usage-guide.md 时其 mtime 更新即可重新进入审查）。
- 在 parts/session-orchestrator/ 单元测试覆盖 queue 模式派发参数与 review.md mtime 幂等跳过逻辑（以及 usage-guide.md 更新后重新触发）。
【验证】在自身 worktree 内运行 npm run verify 全部通过；写出清晰 usage-guide.md 并调用 wb_submit 提交验收。

## 原型直链

- 版本：sandbox-v1
- 直链：sandbox/tabletop-v2-sandbox.html
- 标签：已定稿原型：右下角 300px 抽屉选单 + 独立可拖缩钉住毛玻璃浮窗 + Figma 虚拟光标
- 状态：已定稿

## 前提

（无额外前提）


## 补充修复 4：DSH Session Format v4 `additionalContexts` 必须携带 producer-owned `source.kind`

- **故障根因**：`loader/index.js` 第 320 行在 `tools/post-execute` 注入 `<sync-pulse>` 时仅构造了 `{ role: "user", content: [{ type: "text", text }] }`，缺少 `source` 字段；DSH v4 `assertV4MessageSources` 要求所有持久化消息都具备 `{ source: { kind } }`（非空字符串且不为 `"plugin"`），导致写入 `agent/inbox/spliced` 后在回合结束时报 `Cannot read properties of undefined (reading 'kind')` 并令 `.zstd` 会话日志损坏。
- **精确修复（`loader/index.js:320`）**：将注入对象改为：
  ```js
  const injected = extras.map((text) => ({
    role: "user",
    source: { kind: "workbench-sync-pulse", form: "notice", summary: "sync-pulse" },
    content: [{ type: "text", text }],
  }));
  ```
  （符合 DSH 官方 `repeat-tool-reminder` 规范；`parts/external-router/protocol.ts` 也会将其识别为合成注入而非真实人类输入。）
- **测试要求**：
  1. 在 `loader/host-bridge.test.ts` 或新增 `loader/index.test.ts`（确保被 vitest 执行）中验证 `tools/post-execute` 返回的每条 `additionalContexts` 都带有 `role: "user"`、合法且非 `"plugin"` 的 `source.kind` 以及文本内容。
  2. 对修复 1 的 `wipeSlotDir` 单测：同时覆盖 Windows NTFS 目录 junction（win32 下 `fs.symlinkSync(target, link, "junction")`）与普通嵌套未追踪目录（如 `node_modules`），验证清空槽位时 junction 目标目录里的哨兵文件保持完好。

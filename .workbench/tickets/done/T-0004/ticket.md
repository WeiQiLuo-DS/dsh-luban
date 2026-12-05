# 执行工单 · client-bridge 后端零件：外部客户端技能探测、15 行受管门铃发放与活说明书路由

- 节点：`client-bridge`（所属蓝图：6.2 跨端大脑触手与内置活说明书）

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
（本节可直接点击或原地展开 `client-bridge-v1` 原型查看终态交互）新用户把工作台装进 DSH 后，不需要去翻长篇 README 或手动找隐藏文件夹拷脚本：既可从右下角胶囊抽屉的「外部插件面板 → 🔌 跨端大脑触手」呼出独立浮窗，也可在「设置 → 工作台」面板底部看到完全同源的卡片。面板上半区自动探测并列出本机已安装的外部 AI 客户端（如 Antigravity、Claude Code、Codex、OpenCode，同时支持手动指定任意兼容技能目录），每行清楚标明「未接入 / 已接入 vN / 检测到手动修改」及唯一一枚「一键接入 / 一键拔除」操作钮；点下「一键接入」一秒即装好，下方贴心附上可一键复制的唤醒口令（例如去外部客户端直接说：“用 dsh-workbench 接管当前项目并开启后台监听”），想卸载时点「一键拔除」即干干净净恢复原状。面板下半区内置按任务场景折叠的「📖 活说明书」（30 秒看懂工作台、大工程沙盘与活蓝图怎么配合、日常一句话快单怎么甩、跨端外接怎么一键闭环、怎么丢一个单文件给工作台长出新工具），新用户边看边点即可零门槛玩转全套能力。

【具体设计机制】
以独立零耦合零件实现并挂载进底板：通过状态切片实时探测本机常见客户端官方技能根目录（如各客户端用户目录下的公开 `skills` 扩展位），并提供标准工具动作执行「发放触手 / 拔除触手」与只读 `/manual` 活说明书路由；前端同时在抽屉插件区与设置面板渲染双入口视图，共享同一套状态与接口。发放触手时严格只向目标官方技能目录写入两样极轻文件：一份带托管版本与哈希指纹注释头的约 15 行 `SKILL.md`“门铃说明”，加一份零依赖命令行桥接脚本副本——外部客户端日常聊无关话题时该技能处于休眠态、占 0 上下文；一旦用户提及工作台或工程编排，这 15 行门铃立即教会外部代理标准四步闭环（绑定当前工作区 → 对齐沙盘与活蓝图 → 甩快单或按章拆切片单 → 后台挂起带游标监听接住人类反馈与 QA 验收）。执行拔除前必验托管哈希指纹：若文件未被手工改动则连空目录一并无痕清理；若发现用户自己往里加过私货则温柔拦下提示确认，绝不粗暴误删用户心血。

【排除的坑与硬边界】
• 严禁触碰外部客户端的安装程序目录、二进制可执行文件、登录态数据库或系统注册表。
• 严禁把几千字完整手册硬塞进外部客户端每轮必读的全局规则文件里白白烧掉用户的日常 Token。
• 严禁不验指纹直接递归强删目标技能目录。

## 本单施工任务

仅新增 parts/client-bridge/ 并挂载进 core/entry.ts（同步更新 core/e2e.test.ts 与构建生成的 parts-manifest.json），严禁修改 parts/virtual-cursors/* 或 client/index.js（确保与并行前端单 100% 零文件重叠）。所有 parts/ 下非测试文件 <= 350 行且零跨零件 import。

具体改造：
1. parts/client-bridge/targets.ts：
   - 支持通过 env.config.userHomeDir 覆盖 os.homedir()（供单测完全沙盒隔离，严禁单测污染真实用户目录）；解析 pkgRoot 时优先读 env.config.pkgRoot，否则从 import.meta.url 向上逐级（最多 5 层，兼容打包进 dist/releases/vN/kernel.mjs 后的深度）查找含 scripts/wb.mjs 的目录，最后回退 workspaceDir。
   - 内置探测 5 个标准目标：antigravity（检测 .gemini/antigravity 或 .gemini/config，目标 <home>/.gemini/config/skills/dsh-workbench，actor "external:antigravity"）、claude-code（检测 .claude，目标 <home>/.claude/skills/dsh-workbench，actor "external:claude-code"）、codex-cli（检测 .codex，目标 <home>/.codex/skills/dsh-workbench，actor "external:codex"）、opencode（检测 .config/opencode，目标 <home>/.config/opencode/skills/dsh-workbench，actor "external:opencode"）、workspace-agents（始终 detected: true，目标 <workspace>/.agents/skills/dsh-workbench，actor "external:client"），并支持 targetId: "custom" + customDir。
   - 生成约 15 行精炼 SKILL.md（含 YAML frontmatter + 托管指纹注释 <!-- dsh-workbench-v2:managed v=1 sha256=<hex> -->，教会外接主控四步闭环：bind → plan 对齐沙盘蓝图 → quick/dispatch 派单 → 后台挂带游标 watch 接收人类反馈与 QA 验收），并拷贝 scripts/wb.mjs 至 <skillDir>/scripts/wb.mjs。
   - 实现 inspectTargets（状态 "unlinked" | "linked" | "modified"）、linkTarget 与 unlinkTarget：当检测到 "modified"（无托管标记或哈希不匹配）且 force !== true 时拒绝覆盖或删除并返回清晰中文提示；unlinkTarget 校验通过后删除 SKILL.md 与 scripts/wb.mjs 并清理空的 scripts/ 与 dsh-workbench/ 目录（0 残留）。
2. parts/client-bridge/manual.ts：实现 buildLiveManual({ chassis, workspaceDir, apiBase })，动态汇总当前挂载的工具、角色、面板，返回 { ok: true, workspaceDir, apiBase, wakePrompt, sections, markdown }（含 5 个折叠场景说明卡与完整 Markdown 活说明书）。
3. parts/client-bridge/index.ts：导出 clientBridgePart（id: "client-bridge", provides: ["tool:wb_bridge", "panel:client-bridge", "route:/manual"]）：
   - registerPanel 注册 { id: "client-bridge", title: "跨端大脑触手", group: "plugin", icon: "🔌", whenToShow: "一键将工作台接入本机其他 AI 客户端或查阅内置活说明书时", defaultSize: { w: 520, h: 480 }, minSize: { w: 340, h: 280 }, render: (ctx) => ({ panelId: "client-bridge", ctx }) }；
   - contributeState("clientBridge", ...) 暴露 { targets, wakePrompt }；
   - registerRoute("/manual", ...) 支持 GET 返回 JSON（或 ?format=md 返回 text/markdown）；
   - registerTool 注册 wb_bridge（roles: ["coordinator"]，action: "status" | "link" | "unlink" | "manual"，以及 targetId / customDir / force 参数），变更时 emit("bridge.updated", ...)。
4. core/entry.ts & core/e2e.test.ts：将 clientBridgePart 加入 ALL_PARTS（14 个标准零件），BRIDGE_EVENTS 加入 "bridge.updated"，getState().panels 透传 ...(p.defaultSize ? { size: p.defaultSize } : {})；将 core/e2e.test.ts 中断言零件数 13 同步更新为 14。
5. parts/client-bridge/index.test.ts：覆盖探测、接入、篡改防误删、force 重写、0 残留拔除、/manual 路由与停用零件注销工具。

自检：跑通 npm run verify；在 usage-guide.md 中提供用 Node 一行命令在临时端口启动本隔离区 dist/releases/<latest>/kernel.mjs（bootKernel + http.createServer + attachWebServer）实测 /state、/manual 与 wb_bridge 的黑盒复现方法，再调 wb_submit 交卷。

## 原型直链

- 版本：client-bridge-v1
- 直链：.workbench/preview/client-bridge-v1.html
- 标签：跨端触手原型 v1
- 状态：当前版本（未定稿）

## 前提

（无额外前提）


# 执行工单 · 开源示范工程脱敏固化脚本与全流程实战及外接 Harness 指南

- 节点：`open-source-tutorial-showcase`（所属蓝图：6.3 开源示范工程与全流程教学文档）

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
我们用 `dsh-workbench-v2` 自己建设自己的全过程，本身就是开源给社区看的最生动教科书。任何外部开发者或普通用户把本仓库克隆下来、在 DSH 里打开这个工程目录，不需要自己凭空瞎编测试题：直接点开角落胶囊打开「原型沙盘」，就能亲手点按我们建设时定稿的总体台面沙盘与跨端触手原型；打开「蓝图与草稿本」，就能读到眼前这份从总纲红线到 6 大章 20 小节层层拆透的真实活蓝图，以及研发途中留下的真实甲方原话批注；打开「任务看板」与「实时工单小窗」，就能翻看真实切片工单是怎么从蓝图投影出来的、黑盒 QA 又是怎样站在真实用户视角写长文报告挑毛病和签通过的。再配合仓库根目录图文并茂的《从零建设一个复杂工程 & 外接任意 AI 客户端实战指南》，无论是想直接在 DSH 内上手的普通用户，还是想把自己的外部 Harness 接进来的极客开发者，都能照猫画虎、10 分钟跑通自己的第一个多代理大工程。

【具体设计机制】
对仓库 `.gitignore` 与 `.workbench/` 控制面资产做精细化分层治理：将仅与单机瞬态运行绑定的临时文件（如监听游标、会话进程锁、临时运行时快照）继续严格排除在版本控制之外；而将构成完整工程记忆与教学示范的核心真值（`.workbench/blueprint.json` 活蓝图、`.workbench/preview/` 定稿交互沙盘原件集、以及代表性的已完成工单切片与黑盒 QA 验收报告，经脱敏剔除本机隐私绝对路径后）作为开箱自带的活体示范数据随仓库版本化保存。同步编写面向零基础与进阶开发者的双层开源文档体系：上层用真实截图/沙盘流转讲清“为什么按沙盘→蓝图→看板→黑盒 QA 四步走不会翻车”，下层提供外接任意第三方 AI 客户端的标准样板配置、命令速查与自定义角色/单文件零件实战范例。

【排除的坑与硬边界】
• 严禁发版前把 `.workbench` 一键清空导致新用户打开仓库只面对一片苍白的空状态，也严禁脱离真实研发历程去捏造虚假的工单和假 QA 报告。
• 严禁把包含个人机器用户名隐私路径、临时端口令牌或杂乱调试废稿的未清理运行态直接提交进公开历史。

## 本单施工任务

重要边界预警：主工作区的 .workbench/ 当前尚未纳入 git 追踪，本工单在隔离 worktree 内严禁直接创建或 git add .workbench/ 下的文件（否则合入主仓时会触发 Git untracked overwrite 冲突！）。本工单负责交付可测的脱敏固化脚本 scripts/curate-showcase.mjs、对应单测 core/showcase.test.ts、package.json 描述更新（14 个零件）以及完整重写 README.md；合入主仓后由主控执行该脚本把真实全套资产一次性固化入库。

具体改造：
1. 新增 scripts/curate-showcase.mjs（纯 Node 24 ESM，必须通过 node --check）：
   - 导出可被测试调用的纯函数 curateWorkbenchShowcase(workspaceDir, opts) 并在直接执行 node scripts/curate-showcase.mjs 时作用于 process.cwd()：
     - 将 .gitignore 更新为精准分层忽略规则（忽略 node_modules/、dist/、.worktrees/、*.log、.workbench/*，放行 !.workbench/blueprint.json、!.workbench/preview/、!.workbench/tickets/，再忽略 .workbench/tickets/* 并仅放行 !.workbench/tickets/done/，同时忽略 .workbench/tickets/done/*/evidence/ 与 *.tmp）；
     - 扫描 .workbench/blueprint.json、.workbench/preview/versions.json 及 .workbench/tickets/done/*/ 下的 .json / .md 文本文件，将当前工作区绝对路径（含正斜杠、反斜杠及 JSON 双反斜杠转义形式）统一脱敏替换为 <workspace>，将当前用户主目录路径（os.homedir() 及常见 C:\Users\<name> / /Users/<name> / /home/<name> 形式）替换为 ~，做到公开仓库零个人隐私路径残留且 TicketBoard.getSnapshot() 与 /ticket 读取 100% 正常。
2. 新增 core/showcase.test.ts：在临时目录构造含 Windows/POSIX 隐私绝对路径、瞬态 sessions.json/watch-cursor.json、done/T-0001..T-0002 及 evidence/*.png 的模拟工作区，运行 curateWorkbenchShowcase 后断言：所有隐私路径 100% 清零、TicketBoard 仍能完整读出 done 工单与 nodeProgress、git status 仅追踪定稿蓝图/预览/done 文本资产而忽略瞬态文件与 evidence/ 图片。
3. 更新 package.json 描述中的零件数（14 个零耦合零件 + 跨端大脑触手），并全面升级 README.md：
   - 开篇 30 秒讲清定位与六大设计原则（能量最低点、沙盘/活蓝图/看板三层分离、物理能力封闭、黑盒 QA 两步判滑坡 + 先验后合、做梦沉淀与前缀缓存冻结保护、14 零件底板）；
   - 活体工程导览（开源教科书）：指引读者直接在 DSH 打开本仓库，对照 .workbench/preview/、.workbench/blueprint.json（6 章 20 节）与 .workbench/tickets/done/ 亲眼查看本工作台如何从零自举建成；
   - DSH 内上手全流程：日常一步 quick 快单、复杂工程沙盘+活蓝图+切片 dispatch、wb_role 一句话/角色工坊定制专职子角色、.workbench/parts/ 单文件零编译热扩展；
   - 跨端双向互联样板指南：① 内接模式（通用 ACP 免海外 API 直连本机外部强模型）；② 外接主控标准样板（通过 🔌 跨端大脑触手 一键发放 15 行门铃，或使用 node scripts/wb.mjs bind / plan / dispatch / watch 驱动 DSH 车间并接收带游标防丢的人类反馈与 ↗ 回到主控 闭环）。

自检：跑通 npm run verify 后调 wb_submit 交卷。

## 原型直链

- 版本：sandbox-v1
- 直链：sandbox/tabletop-v2-sandbox.html
- 标签：已定稿原型：右下角 300px 抽屉选单 + 独立可拖缩钉住毛玻璃浮窗 + Figma 虚拟光标
- 状态：已定稿

## 前提

（无额外前提）

[自愈地图与体检 | 2026-12-05T14:14:10.043Z] 根据用户最新共识，在原有任务基础上增加以下三项「开源版本演进自愈」轻量交付物（仍严禁把内部实现细节写进人类上手主教程）：
1. 新增 docs/HOST-SEAMS.md（控制在 80～120 行，只记宿主接缝，不抄内部零件业务逻辑，严禁出现任何个人本机绝对路径）：用一张紧凑 Markdown 表格 + 3 步自愈 SOP 列出工作台与 DSH 宿主咬合的 7 个焊点（每条写清：能力名、我方文件、宿主契约假设、官方改版典型报错、核验命令）：
   (1) ctx.on("tools/post-execute") → additionalContexts 注入（loader/index.js）：DSH Session Format v4 要求每条注入消息具备合法 source.kind（非空字符串且 !== "plugin"，当前 { kind: "workbench-sync-pulse", form: "notice", summary: "sync-pulse" }）；缺字段会触发 SessionFormatError / reading 'kind'。
   (2) ctx.inject(["sessionController"]) → 会话创建/投递/取消（loader/host-config.js createDshSessionRuntime）：调用 create、selectModel、prompt({ requestId, sessionId, mode: "steer" | "queue", content, clientTimeZone })、cancel。
   (3) ctx.on("agent/created") & agent.tools.restrict → 角色物理权限封闭（loader/host-bridge.js + parts/role-confinement/index.ts）：基于 tools.view() / tools.restrict(...) 物理剥夺提问与越权工具。
   (4) ctx.inject(["webServer"]) → /api/workbench-v2/* 路由挂载与 runtime-endpoint.json 端口广播（loader/index.js + loader/web-handlers.js + parts/overlay-drawer/bridge.ts）；明确区分静态外壳 loader/*（改后需重启 DSH）与热更内核 dist/active.json（POST /config 热替换）。
   (5) ctx.inject(["llm"]) & 实时审批透传（loader/host-bridge.js）：llm.registerAdapter 外部 ACP 模型桥接与 execution-guard 宿主审批请求转发。
   (6) ctx.inject(["systemPrompt"]) → 角色提示词与冻结记忆段（loader/index.js）：systemPrompt.section({ name: "dsh-workbench-v2", order: 3, text }) 会话级首次冻结注入，保护前缀缓存。
   (7) 前端扩展槽位 shell.overlay & settings.section（client/index.js + parts/virtual-cursors/）：右下角胶囊抽屉浮窗与设置页面板（Classic ES5 片段经 scripts/build.mjs 打包生成 client/index.js）。
2. 在 scripts/wb.mjs 新增 doctor 子命令（node scripts/wb.mjs doctor [--json] [--workspace <dir>]）及帮助说明：
   - 导出可单测的检查函数（或独立模块化），检查本机 ~/.dsh/workbench-v2/runtime-endpoint.json 与真机连通性（探测 GET /config、GET /state、GET /parts、GET /manual）；
   - 核查宿主焊点就绪态：sessionControllerReady === true、llmReady === true、14 个零件列表齐全（若有 disabledParts 标为 WARN 并提示原因，不算 FAIL）、本地 loader/index.js（含 workbench-sync-pulse v4 source 标记）、client/index.js、dist/active.json 存在；
   - 输出可读的 [PASS]/[WARN]/[FAIL] 报告并指向 docs/HOST-SEAMS.md 对应焊点编号；--json 时输出 { ok: boolean, checks: Array<{ id, seam, status, detail }> }；有 FAIL 时 process.exitCode = 1，仅 PASS/WARN 时退出码 0；
   - 在 core/showcase.test.ts（或新增单测）覆盖 doctor 检查逻辑（用本地临时 HTTP mock 服务测试 JSON 输出与 PASS/WARN/FAIL 状态判定）。
3. 在 README.md 末尾新增精炼小节「DSH 版本升级与 Agent 自愈排障」（10～15 行）：说明当未来 DSH 宿主升级导致兼容异常时，用户的 Agent 只需运行 node scripts/wb.mjs doctor --json 定位脱焊点，对照 docs/HOST-SEAMS.md 修改接缝代码并跑通 npm run verify（改 loader/* 或 client/* 后重启一次 DSH，改 parts/* 或 core/* 可直接 POST /config 热更）。
[纳入T-0010收官 | 2026-12-05T14:25:42.757Z] 本单现依赖 T-0007 与 T-0010 全部完成后执行：README.md 的台面导览同步简述升级后的真在场可介入虚拟光标（双行意图铭牌、目标高亮与点击波纹、点击铭牌原地插话），docs/HOST-SEAMS.md 保持 7 大宿主焊点精准一致，脱敏脚本将自动涵盖 done/ 下全部已完成工单。

## 返工记录

- [2026-12-05T15:21:34.900Z] 其余交付物（curate-showcase、wb.mjs doctor、docs/HOST-SEAMS.md、.gitignore 与真实干跑）已全部通过，本轮仅因 README.md 在人类上手主教程里暴露了内部实现细节而打回，请精准修改 README.md 并重跑自检：
1. 清理 README.md 开头「设计原则」（建议顺便统一为「六大设计原则」）、快速开始、架构深览、目录一览里出现的内部实现标识符与宿主接线文件名（包括 tools.restrict、systemPrompt.section、check:parts、wb_vault 等内部调用细节，以及 loader/index.js 等 loader/ 接缝文件名）：
   - 人类视角板块改用大白话表达（如“物理封闭提问与越权工具”、“会话启动时一次性冻结注入记忆以保护前缀缓存”、“零横向引用的独立零件架构”、“纯文本知识库”等概念语言）；
   - 目录一览无需展开底层插件外壳文件名，直接引导“如需排查 DSH 宿主升级或查看底层 7 大接口焊点，请见 `docs/HOST-SEAMS.md`”，让内部实现只留在 docs/HOST-SEAMS.md，人类主教程保持清爽易读。
2. 保持末尾「DSH 版本升级与 Agent 自愈排障」小节精炼指路 `node scripts/wb.mjs doctor --json` + `docs/HOST-SEAMS.md` + `npm run verify`。
3. 修改 README.md 后在 worktree 内重跑 `npm run verify` 全绿，确认 worktree 内仍无 `.workbench/` 文件，更新 `usage-guide.md` 后调用 `wb_submit` 重新交卷。

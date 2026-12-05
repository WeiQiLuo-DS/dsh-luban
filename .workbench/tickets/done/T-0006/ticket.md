# 执行工单 · 角色工坊通电上桌：wb_role 对话建角色工具与设置面板可视化角色树

- 节点：`role-tree-and-confinement`（所属蓝图：3.3 可继承角色树与物理能力封闭）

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
工作台开箱内置「🧭 主控编排 / 💻 开发执行 / 🔬 研究分析 / 🔍 黑盒验收」四位一体基础角色，并支持像沙盘「角色工坊」展示的那样长出层次分明的可继承角色树：顶层大类角色（如“代码开发”、“科研与化学”）只定义通用工具边界、隔离方式与前置硬检命令，不限制具体步骤，给足代理现场发挥空间；而面对日常高频重复的专职活计，用户既可以在设置面板点选，也可以直接在聊天框说一句“帮我建一个论文文献速读员角色，只给文献检索和 PDF 工具，固定走检索→提炼→出对比卡三步”，主控即刻创建继承自父类的专职子角色落盘生效，后续派单直接点名指派。全程没有任何角色会越界乱来：主控绝不会手痒去改业务文件，后台施工的十几个工人绝不会轮番弹出提问框轰炸人类，黑盒 QA 也绝不会偷看一眼源代码来凑数写报告。

【具体设计机制】
角色系统支持基于 `extends` 链的多级属性合并（子角色自动继承父类的工具白名单/黑名单、必挂知识源与运行预设，并可覆盖专属工作流步骤、模型挡位与验收提示；每个角色的文本规则硬性裁剪在 8 条以内，贯彻上下文经济学，只给该角色真正用得上的信息）。最核心的安全感来自宿主底层工具视图裁剪实现的**物理能力封闭**，而非靠提示词反复叮嘱：会话创建瞬间即按所属角色物理剥夺越界工具——主控会话的源码编辑与写文件工具直接从工具表消失；开发与研究工人的向人类提问弹窗工具被物理拔除（阻塞时唯一合法出口是发内部同步脉冲或由主控挂起待裁决）；黑盒 QA 仅开放运行终端、看图与验收提交工具，从物理层杜绝越权空间。自定义角色以独立 JSON 原子存储在工作台角色目录中，热加载即刻可派。

【排除的坑与硬边界】
• 严禁把“不许改代码 / 不许烦用户 / 不许看源码”寄托在冗长的防御性禁止提示词上（模型一旦注意力涣散就会违纪，物理没这把锤子才永远砸不到钉子）。
• 严禁把某一个专职子角色的固定死步骤反向固化进顶层通用角色，束缚常规开发任务的灵活性。

## 本单施工任务

打通蓝图 3.3 与沙盘「🎭 角色工坊」——让主控可一句话调 wb_role 创建/管理可继承特化子角色，同时在设置面板可视化展示角色继承树并支持表单一键新建/删除自定义子角色。所有 parts/ 非测试文件 <= 350 行且零跨零件 import；客户端源片严格 ES5。

具体改造：
1. core/contracts.ts & core/kernel.ts & core/entry.ts：WorkbenchChassis 新增可选 unregisterRole?: (roleId: string) => void；core/entry.ts 的 getState().roles 补充输出 extends、isolation: r.runtime.isolation、preCheck: r.runtime.preCheck ?? []、tools: r.tools、workflowSteps: r.workflowSteps ?? []、knowledgeMounts: r.knowledgeMounts ?? []、qaHint: r.qaHint 与 builtin 布尔标记（对应 BUILTIN_ROLES ID 集合或非自定义判断）；BRIDGE_EVENTS（及 overlay-drawer/bridge.ts 的 ALL_SSE_EVENTS、15-api.js 的 SSE_EVENT_NAMES/STATE_REFRESH_EVENTS）加入 "role.updated"。
2. 新增 parts/role-confinement/role-tool.ts（<= 200 行）并在 parts/role-confinement/index.ts（保持 <= 320 行，provides 增加 "tool:wb_role"）挂载：
   - 启动时同时加载 join(env.homeDir, "roles") 与 join(env.workspaceDir, ".workbench", "roles") 下的自定义角色 JSON；
   - 注册 wb_role（roles: ["coordinator"]，action: "list" | "save" | "delete"）：
     - save：接收角色字段（支持简写参数如 id、name、extends、category、icon、color、allowTools、workflowSteps、promptInjection、qaHint 或完整 role 对象），对 worker/qa 类别强制保底合并 deny: ["ask_user_question", "ask_user", "ask_question", "user_questions"] 守住物理封闭红线，校验继承链无环（resolveRole）后用 saveCustomRole 落盘至 <workspace>/.workbench/roles/（或 scope === "global" 时落盘 <homeDir>/roles/），立即 chassis.registerRole 并 emit("role.updated", ...)；
     - delete：严禁删除 4 个内置基础角色，删除自定义角色文件后调 chassis.unregisterRole 并 emit("role.updated", ...)。
3. 前端（严格 ES5）：
   - 10-store.js & 15-api.js：从 /state 同步 roles: Array.isArray(b.roles) ? b.roles : [] 及角色工坊折叠/表单状态 showRoleWorkshop、showRoleForm、roleForm。
   - 新增 parts/virtual-cursors/client/21-roles.js（<= 180 行）并在 20-settings.js controlsBody 嵌入「🎭 角色工坊（可继承角色树 · 特化子角色）」卡片：展示内置与自定义角色树（子角色缩进显示 继承自 <parent>、隔离方式、工具面、固定步骤流 →），自定义角色带「删除」按钮；点「+ 新建特化角色」展开精简表单（角色名、继承父类 worker.dev / worker.research / 不继承、可选固定工作流步骤 -> 分隔、职责提示），点击保存调 callTool("wb_role", { action: "save", ... }) 立即热生效。
4. 补齐 parts/role-confinement/index.test.ts 与 parts/virtual-cursors/index.test.ts 测试，跑通 npm run verify，在 usage-guide.md 写明独立启动本隔离区内核验证 wb_role 与前端角色工坊的方法后调 wb_submit。

## 原型直链

- 版本：sandbox-v1
- 直链：sandbox/tabletop-v2-sandbox.html
- 标签：已定稿原型：右下角 300px 抽屉选单 + 独立可拖缩钉住毛玻璃浮窗 + Figma 虚拟光标
- 状态：已定稿

## 前提

（无额外前提）


## 返工记录

- [2026-12-05T03:09:07.620Z] QA 在最终验收仅因缺失“文字约束上限 <= 8 行/8 条”而打回，其余 UI 与工具功能均已通过。请在本工位（.worktrees/slot-2）仅做精准补齐：
1. 在 parts/role-confinement/index.ts 中强制落实蓝图 3.3 节上限：promptInjection 按行截断至 <= 8 行，rules 截断至 <= 8 条，workflowSteps 截断至 <= 8 条；返回结果新增 truncated: boolean（任一字段被截断时为 true，否则为 false）；确保 role-tool.ts / wb_role 保存与应用同样受此 <= 8 上限约束并透传 truncated。
2. 在 parts/role-confinement/index.test.ts 补充回归测试：分别验证超限（如 12 条 rules / 12 条 workflowSteps / 12 行 promptInjection）会截断至 <= 8 且 truncated === true，未超限时 truncated === false。
3. 严格边界：禁止修改 loader/*、parts/worktree-isolation/*、parts/session-orchestrator/*（避免与并发单子 T-0009 冲突）。
4. 在 .worktrees/slot-2 内运行 npm run verify 全量通过后，更新 usage-guide.md（明确记录 <= 8 上限与 truncated 行为及实测结果）并通过 wb_submit 提交验收。

## 新工位续作说明

- 上一任 worker 会话因 DSH Session Format v4 对 `<sync-pulse>` 缺少 `source` 字段而中断损坏；系统已为你拉起全新会话并重新挂载原 `worktree/T-0006` 分支。
- 原先通过 QA 功能与 UI 验证的「角色工坊 + `wb_role`」全套修改均已提交在当前分支 `HEAD`（可先执行 `git show --stat HEAD` 查看，不必重做）。
- 请在本单新分配的隔离工作区 `workDir` 内操作（**不要硬编码旧 `slot-2` 路径**），仅精准补齐上方返工要求：
  1. `parts/role-confinement/index.ts`（及 `role-tool.ts`）：强制 `promptInjection <= 8` 行、`rules <= 8` 条、`workflowSteps <= 8` 条，返回 `truncated: boolean`；
  2. `parts/role-confinement/index.test.ts`：补充超限截断（`truncated === true`）与未超限（`truncated === false`）回归测试；
  3. 严禁修改 `loader/*`、`parts/worktree-isolation/*`、`parts/session-orchestrator/*`；
  4. 在分配的工作区内运行 `npm run verify` 全绿、更新 `usage-guide.md` 后调用 `wb_submit` 交卷。

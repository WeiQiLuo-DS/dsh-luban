# 宿主焊点与自愈 SOP（HOST-SEAMS）

工作台不是独立宿主，而是焊在 **DeepSeek Harness（DSH）** 上的 7 个接缝。DSH 外骨骼工作台（`dsh-exoskeleton`）遵循**「小模型的支撑骨架，大模型的外挂工具箱，不限死任何东西」**原则：内核只保留 16 个零耦合通用工程零件、4 大核心角色、纯净 `/preview` 同源沙盘与 3 条真底线。DSH 升级时最先坏的
永远是接缝，且报错往往长得像业务 bug（例如「工单派不出去」其实是会话控制器没注入）。这份
文档只记录**接缝**：能力名、我方文件、对宿主的契约假设、官方改版的典型报错、核验命令。
内部零件业务逻辑不在此抄写；要改某个能力，请直接读对应 `parts/<id>/`。

> 一条铁律：接缝代码只做「请求转发 + 形态对齐」。任何业务判断都不该出现在这一层，否则每次
> 宿主改版都会把业务逻辑一起拖进排障现场。

## 七个焊点

| # | 能力 | 我方文件 | 宿主契约假设 | 官方改版典型报错 | 核验命令 |
|---|---|---|---|---|---|
| 1 | `tools/post-execute` 尾部注入 | `loader/index.js`（`parts/temporal-pulse/`） | 注入消息须带合法 `source`：`kind` 为非空字符串且 `!== "plugin"`，即 `{ kind: "workbench-sync-pulse", form: "notice", summary: "sync-pulse" }` | `SessionFormatError`、`Cannot read properties of undefined (reading 'kind')` | `node scripts/wb.mjs doctor \| grep loader-sync-pulse` |
| 2 | 会话创建 / 投递 / 取消 | `loader/host-config.js`（`createDshSessionRuntime`） | `ctx.inject(["sessionController"])` 提供 `create`、`selectModel`、`prompt({ requestId, sessionId, mode: "steer"\|"queue", content, clientTimeZone })`、`cancel` | `sessionControllerReady=false`、派单后无会话、`prompt is not a function` | `node scripts/wb.mjs doctor \| grep session-controller` |
| 3 | 角色物理权限封闭 | `loader/host-bridge.js` + `parts/role-confinement/index.ts` | `ctx.on("agent/created")` 拿得到 live agent；`agent.tools.view()` / `agent.tools.restrict(...)` 可正向白名单；`builtin: true` 核心角色及其未自定 `tools.allow` 的派生角色（`inheritsBuiltinAllow`）通过 `matchingRegisteredTools` 动态放行匹配工具，叠加通用 `RoleToolGrant` 插槽（`registerRoleToolGrant` / `DropinModule.roleToolGrants`，支持精确名与前缀 `*`，`tools.deny` 红线永远优先） | 执行/QA 代理仍能弹窗提问、`tools.restrict is not a function`、越权工具未注销、热插拔/外置 MCP 工具被误封 | `node scripts/wb.mjs doctor \| grep role-confinement` |
| 4 | HTTP 路由与端口广播 | `loader/index.js` + `loader/web-handlers.js` + `parts/overlay-drawer/bridge.ts` + `parts/remote-commander/{self-describe.ts,companion-lazy.ts}` + `parts/blueprint-board/preview-route.ts` + `parts/session-orchestrator/{dialogue-route.ts,slot-recycle.ts}` | `ctx.inject(["webServer"])` 可挂 `/api/workbench-v2/*`（含 `GET/POST /dialogue`、`POST /sessions/recycle`、`GET /remote/state?sinceSeq=` 含 `lanMobileUiUrl`、`GET /remote/skill.md`、`POST /remote/mcp` 及 `/remote/mobile/*` 零点击懒挂载）；启动写 `~/.dsh/workbench-v2/runtime-endpoint.json`；本地桥接无 `X-Workbench-*` 前置自定义 Header 门槛；`/preview` 为真同源沙盘（无 `CSP: sandbox`/脚本注入，支持 `.mp4` `206` Range，仅拦敏感路径 `403`）；无线伴侣 [`examples/parts/mobile-companion.mjs`](../examples/parts/mobile-companion.mjs) 热挂载多工作区共享 `:8952`（`8955..8962 -> 0` 顺延）、UDP `:8954` + mDNS `_dsh-exoskeleton._tcp.local.` 应答器与 `:8953` 免防火墙反向中继（`/remote/mobile/{discover,pair,artifact}`） | 面板全白、`/state` 404、外部 CLI 报「未检测到运行中的工作台服务端点」 | `node scripts/wb.mjs doctor \| grep -E "endpoint-file\|http-"` |
| 5 | 外部模型桥与审批透传 | `loader/host-bridge.js` + `parts/external-router/` | `ctx.inject(["llm"])` 的 `llm.registerAdapter` 可注册 ACP 适配器（含 `driver.stop()` 中止与 `turnTimeoutMs` 解耦）；宿主审批请求可转发成原生审批卡片 | 模型下拉框无外部条目、`llmReady=false`、审批卡片不出现 | `node scripts/wb.mjs doctor \| grep llm-adapter` |
| 6 | 角色提示词冻结注入 | `loader/index.js` | `ctx.inject(["systemPrompt"])` 的 `systemPrompt.section({ name, order, text })` 在会话首次装配时注入且此后不变；首轮记忆预热未就绪时不把 `""` 永久锁进 `sessionFrozenMemory`，避免 KV Cache 失效 | 角色提示词丢失、每轮前缀抖动导致 KV Cache 全 miss | `node scripts/wb.mjs doctor \| grep loader-system-prompt` |
| 7 | 前端叠层与设置页 | `client/index.js`（经 `scripts/build.mjs` 打包，源在 `parts/virtual-cursors/`） | `shell.overlay` 挂右下角胶囊浮窗；`settings.section` 挂人类可点的零件开关 | 右下角无胶囊、设置页「外骨骼工作台」分区消失、`client/index.js` 未重建 | `node scripts/wb.mjs doctor \| grep -E "client-overlay\|active-kernel"` |

**静态外壳 vs 热更内核**（焊点 4 的附带纪律，最容易被误解）：

- 改 `loader/*`（以及宿主声明 `package.json` / `cordis.patch.yml`）：属于**静态外壳**，必须**重启一次 DSH** 才生效；
- 改 `parts/*`、`core/*` 或前端叠层（`parts/virtual-cursors/client/*` 构建出的 `client/index.js`）：属于**热更内核与热更前端包**，构建后通过 `POST /config` / `wb_reload(hot)` / `client.reload` 在原地原子换新（已正式移除 `candidate-<id>` 双内核共驻机制与 `ticket.draft.field` 假打字动画），工具句柄与页面草稿不断链。
- **`toDshParameters` 数组 `items` 强类型接缝契约**（`loader/host-config.js`）：向 DSH `defineTool` / OpenAI / Gemini 兼容层注册工具 Schema 时，所有 `type: "array"` 参数必须通过 `normalizeArrayItems` 规范化为非空强类型 `items`（缺失、`{}` 或非标准 `type: "json"` 统一回退 `{ type: "string" }`；`type: "object"` 补齐 `additionalProperties: true`；嵌套数组与 `oneOf` 递归规范化），严禁向宿主吐出空 `{}` 或 `{ type: "json" }` 导致模型工具 Schema 校验失败。
- **`wb_reload` 非自锁热切契约**（`loader/bootloader.js`）：`callTool(toolName, ...)` 执行期间仅对非 `wb_reload` 工具递增 `inFlight` 并在 `finally` 唤醒 `drainWaiters`，确保 `wb_reload(hot)` 内部调用 `reload() -> swapTo() -> drainInFlight()` 时不会等待自己退出而产生死锁（仅等待其他真实在途工具排空）。
- **双向对话与裁决桥接契约**（`parts/session-orchestrator/dialogue-router.ts` + `parts/blueprint-board/ticket-questions.ts`）：`wb_sync` 与 `POST /dialogue` 经 `DialogueRouter` 按 `@coordinator`/`@qa`/`@worker.<role>`/`@T-xxxx` 通过 `sessionController` 唤醒空闲目标并捕获回复（忙碌时转 `<sync-pulse>`，`urgent: true` 立即 `steer`），连续跨代理互醒内置 `<= 4` 轮熔断；`needDecision: true` 自动写入 `questions.json`，`resolve_question` 后自动推回原工单 Worker。
- **宿主回合遥测与单槽保代码重拉契约**（`loader/host-bridge.js` + `core/session-activity.ts` + `parts/session-orchestrator/turn-receipt.ts` + `parts/session-orchestrator/slot-recycle.ts`）：`host-bridge.js` 向内核注入 `getHostSessionTurnState` 并转发工具起止，驱动 `SessionActivityTracker` 产出 `session.activity` SSE 与 `/state.sessionActivity`；Worker 结束未交卷时由 `turn-receipt.ts` 核对 4 项确定性事实后唤醒主控（零超时误杀）；`slot-recycle.ts`（`POST /sessions/recycle` + `wb_orchestrator(recycle)`）支持在保留 Worktree 未提交代码的前提下原地热替换 Worker/QA 会话。
- 外部 MCP、自描述接入与动态角色权限发现：`scripts/mcp-bridge.mjs` 通过 `/state` 动态读取 `state.tools`、`state.roles`（含自定义 `extends` 与 `.workbench/parts/*` 热插拔工具）与 `state.roleToolGrants`，同时 `parts/remote-commander/self-describe.ts` 提供 `GET /remote/skill.md` 与 Streamable HTTP `POST /remote/mcp` 零配置自描述入口；`parts/role-confinement/index.ts`（`matchingRegisteredTools` + `matchingRoleToolGrants`）与 `loader/host-bridge.js`（签名含 `getRoleToolGrants()`）对 `builtin: true` 核心角色及其未覆写 `tools.allow` 的派生角色动态放行匹配工具，并通过零硬编码 `RoleToolGrant` 插槽放行插件声明的工具/前缀模式（`tools.deny` 始终不可绕过）；`RoleProvider.skipQa` 支持数据驱动免 QA 快速结单。
- 需要重启时**不要手工强杀进程**：`parts/host-reloader` 会在全宿主多工作区双空闲且用户静默后拉起独立脚本静默自启（保留前台窗口与最小化状态、不抢焦点，且先关闭外层 Electron 根壳再终止子进程以防误弹崩溃框），新进程就绪后自动恢复零件开关、重绑工程与主控。诊断入口是 `doctor` 的 `shell-freshness` 检查。

## 三步自愈 SOP

**第 1 步 · 定位脱焊点。** 先跑体检，不要先读代码：

```bash
node scripts/wb.mjs doctor          # 人类可读：[PASS] / [WARN] / [FAIL] + 焊点编号
node scripts/wb.mjs doctor --json   # 机读：{ ok, checks: [{ id, seam, status, detail }] }
```

`--json` 有 FAIL 时退出码为 1，因此可以直接写进脚本门禁。若本机是旧版本、还没有 `doctor`，
就拿报错原文按上表「典型报错」列做关键字匹配，同样能定位到焊点编号。注意 **WARN 不是故障**：
最常见的是人类在「设置 → 外骨骼工作台」停用了某个零件，报告会直接点名是哪一个。

**第 2 步 · 只改那一条接缝。** 打开上表「我方文件」列指向的文件，按「宿主契约假设」列把形态
对齐即可。判据是「宿主给什么形状、我们就交出什么形状」，**不要顺手重构相邻逻辑**——把改动
面锁死在一条接缝上，下次升级才能靠同一张表再定位一次。

**第 3 步 · 双证验证。** 两件事都要成立才算修好：

```bash
npm run verify                      # 类型 + 零件零耦合 + 单测 + 打包
node scripts/wb.mjs doctor --json   # 期望 ok:true，且没有 FAIL
```

改过 `loader/*` 的，由 `host-reloader` 在双空闲后静默重启 DSH 再验证；只改 `parts/*`、`core/*` 或重新构建 `client/index.js` 的均走原地热替换，无需重启。若 doctor 报 `active-kernel` FAIL，说明既无预置内核也未构建，先跑 `npm run build`。

## 一次真实体检长什么样

在正常运行的机器上，输出应当形如（路径中的 `<state-dir>` 是本机 DSH 状态目录）：

```text
DSH 外骨骼工作台宿主焊点体检（doctor）

[PASS] endpoint-file · 焊点 4 — <state-dir>/workbench-v2/runtime-endpoint.json → http://127.0.0.1:<port>/api/workbench-v2
[PASS] http-config · 焊点 4 — GET /config → 200
[PASS] http-state · 焊点 4 — GET /state → 200
[PASS] http-parts · 焊点 4 — GET /parts → 200
[PASS] http-manual · 焊点 4 — GET /manual → 200
[PASS] session-controller · 焊点 2 — sessionControllerReady = true
[PASS] llm-adapter · 焊点 5 — llmReady = true
[PASS] parts-complete · 焊点 4 — 16 个零件全部就位
[PASS] shell-freshness · 焊点 4 — 静态外壳与磁盘一致（shellDirty=false）
[PASS] loader-sync-pulse · 焊点 1 — 已带 workbench-sync-pulse v4 source 标记（kind + form）
[PASS] loader-system-prompt · 焊点 6 — 已调用 systemPrompt.section 做会话级冻结注入
[PASS] role-confinement · 焊点 3 — parts/role-confinement/index.ts 就位
[PASS] client-overlay · 焊点 7 — client/index.js 存在
[PASS] active-kernel · 焊点 4 — dist/active.json 存在

结论：焊点全部就位（WARN 表示可用但降级，不影响运行）
对照文档：docs/HOST-SEAMS.md
```

## 五种最容易误判的情况

- **把 WARN 当故障**：`parts-complete` 的 WARN 只说明有人停用了零件，链路仍然可用；
- **把「没构建」当成「脱焊」**：`active-kernel` FAIL 通常只是没跑 `npm run build`；
- **改了外壳却没重启**：`loader/*` 的修改在重启前不会生效，容易误判为改错；
- **多开实例抢端口**：端点文件里的端口来自最后一次启动，真实端口以 doctor 打印的 `apiBase` 为准；
- **面板灰着但接口是好的**：`/state` 正常而界面空白，一般是前端静态资源旧了，重启 DSH 即可。

## 升级后的五分钟冒烟

DSH 换了版本、或你自己改完焊点后，按这四步走一遍，比读任何文档都快：

1. `node scripts/wb.mjs doctor` —— 14 条检查里只要没有 FAIL，接缝就是通的；
2. 打开右下角胶囊，逐个点开原型 / 蓝图 / 看板面板 —— 验证焊点 7 与焊点 4 的静态资源；
3. `curl -s <doctor 打印的 apiBase>/state` —— 验证 `/api/workbench-v2/*` 真的挂上了；
4. 派一张一步快单（`wb_ticket quick`）看它能否拉起执行代理 —— 验证焊点 2、3 的完整链路。

任何一步不通，回到「三步自愈 SOP」按 doctor 给出的焊点编号定位即可。

## 自愈改动怎么落盘（避免下次从零再排一遍）

排完一次故障，请把结论写回本表而不是留在聊天记录里：若是**契约形状**变了，直接改表里那
一行的「宿主契约假设」与「典型报错」两列；若是**新增了一条接缝**，才允许加第 8 行——加行之
前先问一句「这条真的不能挂到已有焊点下吗」。同时把这次的经验写成一条 `wb_vault(write)` 教训，
它会在新会话启动时被一次性冻结注入，下次同类报错能被直接想起。

这样做的收益是复利的：焊点表是**唯一**的接缝真值，排障经验沿它累积，而不是散落在无数个会话里。

## 为什么只维护这 7 个焊点

因为工作台对宿主只做三件事：**借它的会话、借它的模型、借它的界面**，外加把结果写回一条追加
式时间轴。凡是宿主原生已有的能力（时钟、上下文压缩、输出溢写、审批卡片、设置页容器），我们
一律直接复用、绝不自建第二套。焊点越少，升级时被砸碎的面就越小——这也是「向宿主做减法」这
条设计红线在工程上的具体形状。

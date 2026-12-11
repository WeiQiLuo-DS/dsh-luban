# 更新日志（CHANGELOG）

每次更新都会在这里用大白话写清楚**新增了什么好用功能、修掉了什么坑、升级要不要重启 DSH**。

---

## 未发布（主分支最新）

- **双层随身主脑（`companion.brain`）+ 外勤跑腿代理（Hydrogen/Flash `worker.errand`）+ 结构化容错闭环**：
  - **随身主脑与单一持久化生活会话（`life-session` + `store` + `external-router`）**：注册专用对话角色 `companion.brain`（随身主脑）；将 `mobile-life-workspace` 收敛为单一持久化会话（`default` / `📱 ShellMind 随身大脑`），切换手机对话自动注入独立话题隔离提示，仅在会话明确不存在时重建、网络瞬断绝不误建重复会话，剥离冗余草稿报错包装；修复 `external-router` 首轮注入判定，避免随身主脑或普通对话误入工程主控模式。
  - **外勤跑腿 `wb_mobile(delegate_errand)` 与自动降级（`mobile-companion.mjs`）**：`worker.errand` 默认启用 `gemini-4-hydrogen-high`，遇到限流或异常自动降级 `deepseek-flash` 并用后自动清理临时跑腿会话与关闭副屏应用（遇登录/验证码通过 `bg_handoff_human` 保留现场）；同步支持 `remote.progress` 与手机 `/companion/progress` 实时进度推送。
  - **工具权限放行、交互式审批与结构化失败回传（`acp-permissions` + `reply-tracker` + `host-config`）**：支持识别 `call_mcp_tool` / `mcp_call` / `MCP Tool wb_*` 封装自动放行工作台工具，新增 `POST /remote/approve`、`POST /remote/life-session/cleanup` 及 `preferFallbackFlash` / `skipMobileTools` / `userApprovedOnce` / `resumeAfterHandoff` 恢复标记；`waitForReply` 识别未回答的工具报错与中断状态，`RemoteReplyTracker` 输出结构化 `failureKind` / `stepReached` / `humanReason` / `handoffPackage` / `approvalId`。
- **手机随身大脑独立会话隔离 & 思考完成自动回传（`life-session` + `reply-tracker` + `mobile-companion`）**：
  - **独立随身生活会话隔离（`parts/remote-commander/life-session.ts` + `store.ts`）**：手机端 `contextMode: "life"` 或来自 `shellmind` 渠道的常规提问自动路由至专属干净目录 `mobile-life-workspace`（零工作台 `.workbench/` 污染、保留全局默认模型并支持 `sc.rename` 标题与最多 20 条会话映射复用），彻底避免日常对话混入电脑端工程主控或改写工程代码；`帮助 / 进度 / 暂停 / 继续 / 新建` 等明确工作台指令依然优先即时响应。
  - **回合完成捕获与「直出 / 拉取 / 主动推送」三路回传（`loader/host-config.js` + `parts/remote-commander/reply-tracker.ts` + `examples/parts/mobile-companion.mjs`）**：静态外壳新增 `getState` 与 `waitForReply`（按最新倒序提取最终助手 Markdown 回复并附带模型来源）；短思考（默认 10 秒内）直接随请求返回完整回答，长思考先返回等待提示并在后台分段监听完成，通过 `remote.reply` 事件主动向手机伴侣 `/companion/reply` 推送（瞬时失败自动重试），同时开放 `GET /api/workbench-v2/remote/replies`（含 `:8952` 局域网网关与反向中继）供按单号拉取；`/remote/mobile/artifact` 同步支持 `audioWavB64` / `mediaBase64` 音频回传。
- **文档与在线演示页全面小白化改版 & 开源「外骨骼」生态展示**：重写中英文 [`README.md`](README.md) 与 [`README.en.md`](README.en.md)，首屏前 5 行直给在线体验网址并用大白话讲清用法，主正文零代码黑话、端口号与测试命令（所有目录结构、命令行安装、6 大原则、16 零件表与 `ACP / MCP / RoleToolGrant` 扩展指南收敛至底部 3 个折叠区）；同步重构 [`docs/demo/index.html`](docs/demo/index.html)「关于与安装」弹窗，集中展示 `dsh-exoskeleton`、`ShellMind（随身外骨骼）` 与 `ChemSmith（化学科研外挂）` 三合一开源外骨骼生态。

---

## v0.3.0（2026-12-11）

> **升级提示**：改动了启动保护壳（`loader/*`）与外部重启脚本，更新后重启一次 DSH 即可生效。

### 🦾 全端品牌统一为「DSH 外骨骼工作台」· DSH 原生插件元数据 · `35-bodies.js` 拆分

- **全端 UI / 移动端 / 活说明书 / 沙盘 / 文档品牌统一**：将桌面胶囊（`🦾 外骨骼`）、设置分区（`设置 → 外骨骼工作台`）、手机遥控页、`/manual` 活说明书、原型沙盘与文档/开源协议统一收敛为 **`DSH 外骨骼工作台（dsh-exoskeleton）`**，确立**「小模型的支撑骨架，大模型的外挂工具箱，不限死任何东西」**定位，内部宿主插件 ID `dsh-workbench-v2` 与路径/端点保持 100% 兼容不变。
- **DSH 原生插件市场与元数据补齐（`assets/icon.svg` + `locale/{zh,en}.json` + `package.json`）**：新增高对比深色外骨骼矢量徽标 `assets/icon.svg`、中英文原生插件元数据 `locale/zh.json` / `locale/en.json`（含 `./locale/*.json` 导出与 `dsh-plugin` / `cordis-plugin` 关键词）、`homepage` 与 `bugs` 字段，正式发版 `0.3.0`。
- **客户端沙盘预览片段拆分（`35-a-preview-body.js` + `35-bodies.js`）**：将沙盘预览辅助函数与 `previewBody` 拆分至纯 ES5 片段 [`parts/virtual-cursors/client/35-a-preview-body.js`](parts/virtual-cursors/client/35-a-preview-body.js)，为后续扩展留出充裕行数裕度并同步纳入架构门禁。

### 🔌 零硬编码 `RoleToolGrant` 通用授权插槽与继承派生角色放行

- **内核与零件 `RoleToolGrant` 通用插槽（`core/contracts.ts` + `core/kernel.ts` + `core/entry.ts` + `parts/dropin-parts/`）**：新增 `RoleToolGrant`（`id` / `roles` / `allow`）与 `chassis.{registerRoleToolGrant,unregisterRoleToolGrant,getRoleToolGrants}`，支持从 `config.roleToolGrants` 预置或由 `DropinModule.roleToolGrants` 在挂载时自动注册、热卸载时自动注销，支持精确工具名与尾部 `*` 前缀模式。
- **全链路物理封闭与发现一致性（`parts/role-confinement/index.ts` + `loader/host-bridge.js` + `scripts/mcp-bridge.mjs` + `parts/remote-commander/self-describe.ts`）**：新增 `matchingRoleToolGrants` 与继承链 `inheritsBuiltinAllow`（对未自定义 `tools.allow` 的内置衍生角色自动放行匹配工具），将 `getRoleToolGrants()` 纳入 `host-bridge.js` 封闭签名与 `/state.roleToolGrants`（供 `mcp-bridge.mjs` 与 `/remote/skill.md`、`/remote/mcp` 同步过滤），`tools.deny` 红线（如 `ask_user` / `wb_ticket`）永远不可被任何授权绕过。单测总计扩展至 `29` 套 / `394` 个。

### 🌐 开放自描述 MCP 协议 · 零点击懒挂载 · 动态角色放行 · 哲学纯化

- **开放自描述接入协议（`GET /remote/skill.md` + Streamable HTTP `POST /remote/mcp` + 「📋 复制 AI 接入引导卡」）**：新增 [`parts/remote-commander/self-describe.ts`](parts/remote-commander/self-describe.ts) 提供 `GET /remote/skill.md`（支持 `?token=` / `Bearer` / 本机回环免密，实时输出工具列表与伴侣 `manifest`）与 Streamable HTTP `POST /remote/mcp`（支持 `initialize`、`notifications/initialized` 202、`tools/list`、`tools/call` 并透传图像多模态块）；桌面「📱 手机遥控」新增 **「📋 复制 AI 接入引导卡」**，一键生成包含 `skill.md`、`/remote/mcp`、Bearer 密钥与伴侣入口的纯正中立接入卡。
- **零点击 `/remote/mobile/*` 懒挂载 + `builtin` 动态角色放行**：新增 [`parts/remote-commander/companion-lazy.ts`](parts/remote-commander/companion-lazy.ts)，首次访问 `/remote/mobile/*` 即可零点击自动播种并热挂载 `mobile-companion.mjs`（尊重手动 `disabled` 状态且并发去重）；`parts/role-confinement/index.ts` 与 `loader/host-bridge.js` 对 `builtin: true` 核心角色（`coordinator` / `worker.*` / `qa.blackbox`）通过 `matchingRegisteredTools` 动态放行匹配其角色/类别的热插拔工具（如 `wb_mobile`），彻底消除硬编码白名单门槛。
- **品牌重塑为 `dsh-exoskeleton`（DSH 外骨骼工作台 · `DSH-Exo`）**：统一更新包仓库链接、UDP `:8954`（`DSH_EXOSKELETON_FIND_HUB` / `DSH_EXOSKELETON_DISCOVER`）、RFC 6762/6763 mDNS（`_dsh-exoskeleton._tcp.local.`）、`/remote/ping`（`service: "dsh-exoskeleton"`）、伴侣配对字段（`hubUrl` / `hubUrls` / `hubToken`）、User-Agent（`dsh-exoskeleton-offpeak/1.0`）、文档、在线交互页与预览截图。
- **伴侣 `manifest` 吸收、`companionSummary` 透出、`includeScreenshot` 透传与 mDNS `_dsh-exoskeleton._tcp.local.`**：[`examples/parts/mobile-companion.mjs`](examples/parts/mobile-companion.mjs) 在配对时吸收 `/companion/manifest`（`ops` / `savedRecipes` / `recentApps`）并在 `/state`、`wb_remote(guide)` 与 `wb_orchestrator(status)` 统一透出 `companionSummary`；调用 `wb_mobile` 传入 `registerPreview: true` 时自动补全 `includeScreenshot: true` 将手机画面直接注册进同源 `/preview` 沙盘；新增 RFC 6762/6763 **mDNS `_dsh-exoskeleton._tcp.local.`** 应答器与纯中立命名/哲学清理（消除特定伴侣硬编码与多余门禁，测试覆盖扩充至 `29` 套 / `392` 个单测）。

### 📡 无线伴侣 `:8952` 端口自愈顺延 · UDP `:8954` Hub 应答 · Tailscale / ADB 自动发现 · 纯 ES5 SVG 二维码

- **`:8952` `EADDRINUSE` 自动顺延与 `lanFallbackFrom`**：[`examples/parts/mobile-companion.mjs`](examples/parts/mobile-companion.mjs) 在 `:8952` 被占用时自动按 `8955..8962 -> 0` 顺延监听并向前端报告 `lanFallbackFrom`，不再因端口冲突导致网关静默离线。
- **UDP `:8954` 桌面 Hub 应答器（`DSH_EXOSKELETON_FIND_HUB`）**：电脑端同步监听 UDP `:8954`，响应局域网/回环内的 `DSH_EXOSKELETON_FIND_HUB` 探测包，返回 `{ ok: true, service: "dsh-exoskeleton", role: "desktop-hub", lanPort, urls }` 供手机端自动发现当前端口。
- **Tailscale `100.64.0.0/10` + 真实子网掩码广播 + ADB 回环 + DHCP 自愈**：`isPrivateOrLoopbackPeer` 放行 Tailscale CGNAT 网段 `100.64.0.0/10`；UDP 发现基于网卡真实子网掩码计算广播地址，串联回环/ADB USB 隧道（`127.0.0.1:18953`）自动发现并支持 DHCP 换 IP 后自动重连自愈。
- **统一 `/remote/mobile/discover` 契约 + `lanMobileUiUrl` + 纯 ES5 SVG 二维码（`37-a-qr-svg.js`）**：`/remote/mobile/discover` 统一返回 `{ found, phoneHost, pairError, devices }`；`/remote/state` 新增 `lanMobileUiUrl`（基于活跃 LAN IP + Hub 端口）；前端新增零依赖纯 ES5 ISO 18004 SVG 二维码模块 [`parts/virtual-cursors/client/37-a-qr-svg.js`](parts/virtual-cursors/client/37-a-qr-svg.js) 供手机扫码直连。

### ✅ 蓝图全量补齐与设计哲学全面审计收官

- **双账本 `wb_vault` + `mtime` 增量索引 + KV Cache 首轮零锁死**：`parts/knowledge-vault/` 新增短期项目便签账本（`ttlHours` / `scope:"transient"`，自动过期不污染冻结 `USER.md`）、`mtime` 增量 FTS5 自动重建与按工作区隔离的 `qa.reviewed` 教训；`loader/index.js` 修复首轮记忆预热竞态不再永久冻结 `""` 空串，保护 Prompt KV Cache 前缀命中。
- **跨端多工作区闭环（`:8952` 多租户 Hub + `wb_mobile` 全面开放 + 实拍直达沙盘）**：`examples/parts/mobile-companion.mjs` 升级为多工作区共享 `:8952` 多租户网关（`HUB_KEY` 无缝移交、`GET /remote/ping` 暴露 `workspaceCount`），`wb_mobile` 对 `coordinator` / `worker` / `qa` 全开放并支持 `registerPreview`；新增 `POST /remote/mobile/artifact` 将手机实拍/截图直接送入同源原型沙盘并唤醒工单；`remote-commander` 补齐 `急单：xxx`（豁免峰谷限流）、`草稿：xxx`（直落蓝图草稿本）与 `GET /remote/state?sinceSeq=` 增量事件流，放开局域网 Webhook 并移除冗余拦路门禁。
- **真同源 `/preview` 沙盘 + 光标微漂移与双向能量脉冲 + 慢模型无限制通道**：`/preview` 原生支持 ES Modules、`localStorage`、`.mp4` `206` Range 流式拖动与 iframe 内虚拟光标落点；全息光标叠加 `Micro-drift` 微漂移与双向能量光束脉冲；`session-orchestrator` 默认 `maxConcurrentWorkers: 4`，`turnTimeoutMs` 与 `spawnTimeoutMs`（15s）解耦并打通 ACP `driver.stop()` 与全宿主多工作区空闲静默重启；`errand.ts` 抽象复用为通用 `fast-track.ts`。
- **架构与隐私门禁全绿**：16 个核心零件零横向引用、非测试源码 `≤ 350` 行、前端 ES5 纯净零 `setInterval(` 且 `≤ 335` 行（`34-role-chat.js ≤ 280` 行）、零个人隐私路径/IP 泄漏。

### 🧭 非监工式透明动作表盘 + 确定性终态回执 + 单槽位保留 Worktree 重拉

- **透明动作表盘（`SessionLiveActivity` + `session.activity` SSE）**：`core/session-activity.ts` 结合宿主 `getHostSessionTurnState` 与工具起止遥测实时投影 `/state.sessionActivity`，编队星图与角色气泡顶部直显 **`🛠️ activeTool · elapsed`** 与 **`⏸️ 已停轮次·未交单`**（`idle_unsubmitted`），并在 [`docs/demo/index.html`](docs/demo/index.html) 同步上线演练；绝不设任意超时断头台误杀慢任务。
- **确定性终态回执（`wakeCoordinatorOnSessionFailure` + `checkWorkerUnsubmittedIdle`）**：Worker/QA 会话失败时通过 `wakeCoordinatorOnSessionFailure` 发射 `session.failed` 并真实队列唤醒主控；回合结束后 `turn-receipt.ts` 核对 4 项确定性事实（无活跃工具/运行中轮次、仍在 `in-progress`、无待裁决提问、非谷价暂停）后自动唤醒主控接管。
- **单槽位保留 Worktree 重拉（`POST /sessions/recycle` + `wb_orchestrator(recycle)` + `🔄 重拉工位`）**：支持从星图、气泡窗、工单浮窗点 **「🔄 重拉工位」** 或调用 `wb_orchestrator(action="recycle")`，中止卡住会话同时完整保留隔离工作树与未提交代码，把 `git status`/`diff --stat` 摘要注入新会话续跑（禁止用于主控）。

### 📡 无线伴侣 `:8953` + UDP `:8954` 免防火墙主动发现与双向中继 + `:8952` 热重载端口平滑移交

- **免防火墙反向伴侣协议（[`examples/parts/mobile-companion.mjs`](examples/parts/mobile-companion.mjs) + `37-companion-pair.js`）**：新增 `POST /api/workbench-v2/remote/mobile/{discover,pair}`，支持 **UDP `:8954` 局域网广播发现**与输入 `<phone-ip>:8953` 一键直连配对，并通过 `/companion/{ping,pair,exec,outbox,inbox}` 与电脑主动双向中继，绕开 Windows 入站防火墙拦截，与原有 `:8952` 网关双模并存。
- **`:8952` 热重载端口平滑移交**：引入全局 `LOCK_KEY` 串行释放/接管 `:8952` 监听句柄，彻底消除 `wb_reload(hot)` 期间偶发的 `EADDRINUSE` 端口冲突。

### 🧭 核心哲学回归与零设卡体验

- **回归「小模型的脚手架，大模型的省事儿通道，不限死任何东西」**：内核收敛为 **16 个零耦合通用工程零件**、**4 大核心角色**（`coordinator`、`worker.dev`、`worker.research`、`qa.blackbox`）与 **3 条真底线**（防误杀人类审批、物理禁弹窗打扰人类、黑盒 QA 零放水）。
- **解放同源 `/preview` 原型沙盘**：`/preview` 仅拦截 `.env`、`.git`、`.workbench` 等敏感路径与目录穿越（`403`），移除强加的 `CSP: sandbox` 与 `postMessage` 探针注入，原生支持外链 CDN 与父页直读 DOM。
- **解放局域网 Webhook 与一行 `curl` 直调**：取消本地桥接与遥控写入路由的 `X-Workbench-*` 前置自定义 Header 门槛（保留回环 + 同源保护，本机命令行一行 `curl` 即可直接调 `/state` 与 `/tool`）；放开局域网/私网地址 Webhook（如本地机器人/内网推送网关）。

### 🧩 热插拔生态底座与官方 `mobile-companion.mjs` 无线伴侣零件

- **标准单文件热插拔伴侣零件 [`examples/parts/mobile-companion.mjs`](examples/parts/mobile-companion.mjs)**：从内核解耦无线伴侣能力，在「📱 手机遥控」点「🧩 一键装入无线移动伴侣扩展零件」或手动放入 `.workbench/parts/` / `~/.dsh/workbench-v2/parts/`，免改内核即刻热挂载 **`:8952` 局域网/热点无线网关**（`GET /remote/ping`、`POST /remote/mobile/{poll,result}`）、开放式 **`wb_mobile`** 工具与 **`skipQa: true` 的 `worker.errand`（外勤轻骑）角色**，可与 `ShellMind` 等移动伴侣端形成电脑↔手机双向闭环。
- **`dropin-parts` 热扩展与 `mcp-bridge.mjs` 动态发现**：热插拔零件长出的工具与 `RoleProvider.skipQa` 角色通过 `/state` 自动暴露给外部 MCP 客户端，无需硬编码清单。
- **架构精简清理**：正式移除 `candidate-<id>` 双内核共驻机制、`ticket.draft.field` 假打字动画以及内核冗余的 `lan-server.ts` / `mobile-hub.ts` / `dual-ledger.ts`。

### 🌙 实时谷价抓取与错峰省钱发车

- **实时抓取 DeepSeek 官方峰谷定价与当年法定节假日**：绝不在源码写死过期日历，支持「`仅新单等谷价`（+5s 防漂移缓冲）」与「`全守卫跨谷续跑`（峰前 `5m` 写 `ticket.md` 存档、`1m` 安全停机、下谷 `reuseFrom` 原槽续跑）」两档策略；仅拦分时计价 Worker，ACP 主控/QA 不受阻，看板支持「⚡ 急单」随时豁免。

### 💬 人类↔任意角色 & 跨角色双向主动对话

- **星图 / 光标 / 工单点击即聊**：点击编队星图角色节点（`🧭 主控编排`、`🛠️ Worker`、`🔍 黑盒 QA`）、在场战术光标或任务看板工单，即可打开 **`💬 双向对话`** 气泡窗，由新增端点 `POST/GET /api/workbench-v2/dialogue` 驱动，并在在线交互演示页 [`docs/demo/index.html`](docs/demo/index.html) 同步上线气泡对话预演。
- **`wb_sync` 跨角色主动唤醒与回复捕获**：支持 `@coordinator`、`@qa`、`@worker.<role>`、`@T-xxxx`、`@human`、`@all` 及 `ticketId`、`urgent`、`needDecision`、`options` 参数；空闲目标通过 `driver.send` 自动唤醒并回传 `dialogue.reply` 气泡，忙碌目标默认温和退避至 `<sync-pulse>`（`urgent: true` 立即 `steer` 插话）。
- **4 轮防乒乓熔断 + `needDecision` 裁决直推**：`DialogueRouter` 限制同对话对连续自动互醒 `≤ 4` 轮（超限自动交由主控/人类接管）；`wb_sync(needDecision: true)` 自动写入 `questions.json` 待裁决队列，`resolve_question` 拍板后自动将结论推回等待中的原工单 Worker。

### 🕸️ 多光标半圆扇形防叠编队

- **全息战术光标 2.0 防叠升级**：当多把战术光标同时停留在同一卡片或区域（间距 `< 28px`）时，由 `applyCursorFlocking` 自动按**半圆扇形防叠展开**，同时保留原始锚框边界与四角锁定动画。

### 🔧 宿主焊点与稳定性关键修复

- **修复 `toDshParameters` 数组参数强类型 Schema**：规范化 `type: "array"` 的 `items` 定义（缺失、`{}` 或非标准 `type: "json"` 统一转 `{ type: "string" }`，`object` 补齐 `additionalProperties: true`，嵌套数组递归规范化），避免宿主模型工具校验报错。
- **修复 `wb_reload(hot)` 自等待死锁**：`loader/bootloader.js` 对 `wb_reload` 免计入 `inFlight` 并发计数，彻底消除 `wb_reload(hot)` 调用 `swapTo() -> drainInFlight()` 时等自己退出的死锁。
- **修复 `scripts/silent-restart.ps1` 关闭顺序**：桌面端静默重启时先关闭外层 Electron 根壳再结束子进程，防止 Electron 误弹 `utility process` 崩溃报错框。

### 🌌 右侧不遮挡灵动停靠坞与 3 层多代理协作星图

- **右侧不遮挡灵动停靠坞（Right-Side Studio Dock）**：多个工作台面板打开时自动合流进右侧边栏标签页（`🏔 沙盘` / `📐 蓝图` / `📋 看板` / `⚡ 动态`），切换标签保持后台 iframe 与输入草稿不丢失，且绝不遮挡左侧主对话流；支持 `⊟` 上下双栏同屏、`⇥` 贴边收起为 `38px` 指示窄条、`⧉` 或拖拽标题栏拆出独立浮窗与一键归位；窄栏看板自动折叠空列并全宽展示在场工单，修复蓝图章节长标题折行重叠问题。
- **3 层多代理协作可视化（1:1 编队星图 + 跨面板神经光束 + 全息战术光标 2.0）**：「实时事件流」内置 1:1 像素级自适应 **「🕸️ 编队星图」**（实时映射人类/远控、主控编排、开发执行、研究分析、黑盒 QA 与沙盘合入流向，支持 `✨ 演练流转` 零 Token 走位预演与看板迷你星图条）；跨蓝图节点与看板工单绘制动态贝塞尔神经关联光束与脉冲粒子；在场光标升级为四角战术锁定框、卡片右下角避让锚点（不挡标题）与律动铭牌。
- **Electron CSP 安全 `0.1s` 免重启热换芯**：前端热更器在宿主启用严格 CSP（禁用 `eval`）时自动回退至同源 `<script src>` 加载，确保纯前端/内核热更新无需重启 DSH。

### ♻️ 主控转生与无人值守远程自动开局

- **一键「♻️ 主控转生」与上下文无损接棒**：对话撑长变慢时，可在工作台设置页点 **「♻️ 主控转生」**、在手机遥控/对话里发 **「主控转生」**（或跑 `node scripts/wb.mjs reincarnate`），工作台会自动拉起一个全新干净的主控会话，并自动注入磁盘里的 `blueprint.json`、工单队列与记忆摘要。
- **远程无主控自动拉起 + 桌面端自动跟跳**：对着尚未绑定过主控的新工程发远程需求时，系统不再干瞪眼报错，而是自动用配置好的主控模型在 DSH 内拉起主控会话并转达需求；桌面端浮层收到 `coordinator.reincarnated` 后自动切入新对话并刷新台面。

### 🛡️ 外部 ACP 主控对齐与减法红线加固

- **ACP 首轮注入与原生主控完全对齐**：接入工作台目录的 ACP 会话在第一轮对话时，会一次性收到与原生 DeepSeek 主控相同的角色纪律、工作台能力路标与 `wb_vault` 冻结启动记忆，后续轮次保持前缀不变（不伤缓存）。
- **主控新增「减法自检」硬规则**：内置主控角色规则补充要求——拆单前先读 `wb_plan(overview)` 对照总纲红线做减法自检，能复用现有底座绝不另造新零件。
- **已绑定 ACP 主控命令行闸门**：主控在工作台内执行非读源码/非 `wb_*` 的本机命令时改为默认需要人类审批确认（无人或策略禁止弹窗时按红线拦截），统一引导走 `wb_ticket` 派给执行代理。

---

## v0.2.1（2026-12-07）

> **升级提示**：本次更新改动了启动保护壳（`loader/*`），更新后**重启一次 DSH** 即可生效。

### ✨ 新增与体验升级

- **角色模型告别手填，全部改成按渠道分组的下拉框**：
  - 在「设置 → 工作台 → 角色模型分工」中，直接勾选本机已就绪的 DSH 原生渠道与 ACP 外部模型，成对保存渠道与模型 ID，不再需要记代号或担心填错。
  - 同时补齐了科研分析代理（`worker.research`）和角色工坊新建的自定义角色下拉配置；已下线或暂未检测到的历史配置会自动标出 `⚠` 提示而不是悄悄清空。
- **不写死厂商名单的 AI 装机模型引导**：
  - 鉴于各家 CLI 工具和模型迭代极快，工作台不在源码里硬编码死名单，而是在设置页加入一键 **「📋 复制 AI 检索引导词」**，并在内置活说明书（`wb_bridge(action="manual")`）新增第 6 节《装机模型引导》——装好插件后直接让当前对话的 AI 帮你扫描本机可用 ACP 客户端和 API Key 环境变量名（绝不泄露密钥明文），自动刷新生成下拉选项并建议主控/施工/质检分工。
- **第三方单文件插件可直接在桌面长出独立面板**：
  - 新增轻薄插件面板画布，外置单文件零件注册的面板可以直接通过沙箱内嵌页或纯文本视图展示交互界面。

### 🛡️ 稳健性与防呆修复

- **模型选错/过期不卡死工单**：派单拉起代理切换模型失败时，工作台会自动记一条警告并优雅回退到当前默认模型继续干活，不会把整张工单卡死。
- **Git 工作树在旧版 Git for Windows 上更安全**：在移除工作树前先安全解除目录链接/联接点，避免旧版 Git（如 2.40.1）误删链接目标目录里的文件。
- **无 Git 仓库的影子沙盒并发冲突防护**：合入前做基线三方对比，发现主目录已被人工改过时原子中止并提醒冲突，绝不悄悄覆盖你的改动；同时保护 `.workbench/` 状态目录不被误删。
- **多开工程防串线与防错序刷新**：同一浏览器里同时切工程、热重连 SSE 时，自动丢弃过期乱序快照、清掉失效面板与遗留选中状态，不再出现跨工程状态串台。
- **中文输入法与手机遥控体验加固**：蓝图批注、悬浮小窗和看板在中文拼音选词按 `Enter` 时不再误提交；手机遥控页面断网发愿望会保留草稿并给出清晰重试提示；派单加 `dependsOn` 前置依赖前先整单校验，不留半截脏目录；角色工坊父类下拉实时同步自定义角色。
- **新手零构建开箱即用**：仓库直接随附稳定预编译内核，克隆下来即可执行 `dsh plugin add` 挂载使用。

---

## v0.2.0（2026-12-07）

### 🎉 `dsh-exoskeleton`（DSH 外骨骼工作台）首次开源发布

- 正式确立 **`dsh-exoskeleton`（DSH 外骨骼工作台 · `DSH-Exo`）** 品牌与开源发布规范（仓库内保留 `dsh-workbench-v2` 包名与路径完全兼容）。
- 完整发布 **极薄底板 + 16 个零横向耦合独立零件**：
  - `worktree-isolation`（多路隔离沙盒与先验后合）、`python-runtime`（跨轮持久 Python 解释器 + 看图）、`knowledge-vault`（纯文本知识库 + FTS5 全文检索）、`temporal-pulse`（零空转跨代理增量同步脉冲）；
  - `role-confinement`（四位一体角色分工与物理能力封闭）、`blueprint-board`（原型沙盘 / 活蓝图 / 四列看板分离）、`blackbox-qa`（防替身黑盒 QA 验收出口）、`session-orchestrator`（并发槽位复用与无人值守唤醒）；
  - `dropin-parts`（单文件 JS/Python 零编译热收录）、`execution-guard`（进程误杀审批红线与黑盒源码防火墙）、`overlay-drawer` & `virtual-cursors`（右下角胶囊抽屉、毛玻璃浮窗与真在场虚拟光标）；
  - `external-router`（通用 ACP stdio 免海外 API 路由槽）、`client-bridge`（15 行受管门铃跨端接入与活说明书）、`host-reloader`（热更不断链与 Windows 双空闲静默自启）、`remote-commander`（手机通用遥控插座与免插件网页界面）。
- 提供全量脱敏脚本 `scripts/curate-showcase.mjs`、宿主 7 大焊点体检工具 `scripts/wb.mjs doctor` 与中英双语文档。

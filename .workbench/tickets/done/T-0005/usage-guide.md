# T-0005 使用指南 · 反馈后「↗ 回到主控」一键跳转与可选自动跳回开关

## 一句话

人类在浮窗里批注、采纳草稿、给沙盘提意见或把工单打回之后，浮窗直接给「↗ 回到主控」——一键收起遮挡的临时浮窗、按主控是**内置 DSH 会话**还是**外部客户端窗口**分别切回或唤起，并把焦点放进对话框；总纲/沙盘/工单小窗三处都带 `⇄ 自动跳回：开/关`，默认关，想连着批十节就关着，想敲完一句立刻回去就开。

## 交付物（改了什么）

| 文件 | 作用 |
| --- | --- |
| `parts/session-orchestrator/jump-coordinator.ts`（新增，140 行） | `createJumpCoordinatorHandler`：`register` 记录 `{clientTitle, clientPid, updatedAt}`；`jump` 读 `engine.snapshot().hostSessionId` → 未绑定 `{mode:"unbound"}` / 内置 `{mode:"internal",activated:true}` / 外部 `external:*` 按登记标题或 `antigravity→Antigravity / claude→Claude / codex→Codex / cursor→Cursor` 推断窗口名并尝试激活；`process.env.VITEST` 或 `config.disableOsWindowFocus` 为真时**跳过真实 OS 抢占**，支持注入 `focusWindow`；非 POST → 405，未知 action → 400 |
| `parts/session-orchestrator/index.ts` | mount 时 `chassis.registerRoute("/jump-coordinator", …, {kind:"exact"})`，`getHostSessionId` 取自 engine，`provides` 增加 `route:/jump-coordinator`，并 re-export |
| `scripts/wb.mjs` | 新增 `inferTitleFromActor()` 与 `registerJumpClient()`；`bind` 与 `watch` 启动时**最佳努力**上报 `{action:"register", clientTitle, clientPid: process.ppid}`（旧核无此路由则静默忽略），`--client-title` / `WB_CLIENT_WINDOW` 可显式指定 |
| `client/00-core.js` | `URLS.jumpCoordinator`、`AUTO_JUMP_KEY="dsh-workbench-v2.autoJump.v1"`、`loadAutoJump()/saveAutoJump()`（默认 false） |
| `client/10-store.js` | 初始状态 `autoJumpCoordinator: loadAutoJump()` |
| `client/15-api.js` + `client-overlay.js` | `setHostContext(ctx)` 保存宿主 ctx；`apply(ctx)` 即调用；`__internals` 导出跳转相关函数 |
| `client/17-jump-api.js`（新增，92 行） | `toggleAutoJumpCoordinator`；`clearTransientSurfaces`（关小窗/收抽屉/清未钉住面板，**保留 📌 钉住**）；`switchHostSession`（依次试 `uiWorkspace` 与 `sessions` 的 setActiveSession/selectSession/openSession/open）；`focusCoordinatorInput`；`jumpToCoordinator`；`maybeAutoJumpCoordinator` |
| `client/16-ticket-api.js` | `resolveQuestion / approvePreview / sendPreviewFeedback / reworkTicket / adoptBlueprintDraft / annotateBlueprintNode` 成功后按开关自动跳回 |
| `client/34-blueprint.js` | 总纲栏 `⇄ 自动跳回：开/关`（`data-bp-auto-jump`）与 `↗ 回到主控`（`data-bp-jump-coordinator`）；章节批注栏「保存并回主控 ↗」（`data-bp-note-save-jump`） |
| `client/35-bodies.js` | 沙盘工具栏 `↗ 回到主控`（`data-preview-jump-coordinator`）与 `⇄ 自动跳回`（`data-preview-auto-jump`） |
| `client/36-ticket-mini.js` | 小窗底栏 `↗ 回到主控`（`data-mini-jump-coordinator`） |
| 测试 | `session-orchestrator/index.test.ts` 新增路由单测（unbound/internal/external 推断/登记标题/405/400/测试环境不抢焦点）；`virtual-cursors/index.test.ts` 新增开关持久化、清理浮窗保留钉住+切会话、unbound 诚实回执与「开关决定是否自动跳回」三例 |

约束遵守：`parts/` 非测试文件均 ≤350 行（`jump-coordinator.ts` 140、`17-jump-api.js` 92、其余 184–290）；零跨零件 import；客户端新代码全部 `var/function`（无 const/let/箭头/模板串）。`parts-manifest.json` 因新增 `route:/jump-coordinator` 由 build 自动更新（内容 diff 2+/1-）。

## 安装与生效

```bash
cd <本 worktree>            # .../dsh-workbench-v2/.worktrees/slot-1
npm run verify              # tsc + check:parts + vitest + build（重建 client/index.js 与 kernel release）
```

装入临时 profile 观察：

```bash
dsh plugin --profile wb-t0005 add <本 worktree 绝对路径>
dsh web --profile wb-t0005  # 或桌面端切到该 profile，刷新页面
```

## 日常操作

1. **手动跳回**：蓝图总纲栏 / 沙盘工具栏 / 工单小窗底栏的「↗ 回到主控」。
   - 会先关掉工单小窗、收起抽屉、清理**未钉住**的临时浮窗（📌 钉住的原地保留），再请求 `POST /api/workbench-v2/jump-coordinator`。
   - 内置主控：切到 `coordinatorSessionId` 并把焦点放进对话框；外部主控：尝试唤起对应客户端窗口；未绑定则提示先绑定工程。
2. **自动跳回开关**：三处 `⇄ 自动跳回：开/关`，状态写 `localStorage["dsh-workbench-v2.autoJump.v1"]`，默认关；开启后上述六类反馈成功即自动跳回，回执会注明「（反馈已发出，自动跳回）」。
3. **批注并立刻回去**：章节「+ 批注」输入框旁「保存并回主控 ↗」= 保存批注 + 立即跳回（与开关无关）。
4. **外部客户端登记**：`wb bind --client-title "Antigravity"`（或 `WB_CLIENT_WINDOW`）会在绑定的同时登记窗口名，之后「回到主控」优先用这个名字激活窗口；不登记则按 `external:<name>` 推断。

## 开发与验收

### 自动化（本次已执行）

```bash
npm run verify     # 17 个测试文件 / 175 用例全绿 + check:parts + build
```

- 本零件前端：`npx vitest run parts/virtual-cursors` → 18/18。
- 后端编排：`npx vitest run parts/session-orchestrator` → 21/21（含新增 3 例路由测试）。

### 端到端实测一：新内核 + 真 HTTP 打 `/jump-coordinator`（8/8 通过）

我把构建产物 `dist/releases/<current>/kernel.mjs` 在仓库外启动，挂上真实 `webBridge` 到 `http.Server`，按三种绑定各起一次内核实测：

```bash
node "$env:TEMP\jump-e2e-t0005.mjs"
```

- 路由已挂载：`/api/workbench-v2/jump-coordinator`
- 未绑定 → `{"ok":true,"mode":"unbound","coordinatorSessionId":null,"activated":false}`
- `register` → `{"ok":true,"registered":{"clientTitle":"Codex 主控窗口","clientPid":4242,...}}`
- GET → 405；未知 action → 400；`/state` 仍 200（无回归）
- 绑定内置 `sess-e2e-internal` → `{"mode":"internal","coordinatorSessionId":"sess-e2e-internal","activated":true}`
- 绑定 `external:antigravity` → `{"mode":"external","clientTitle":"Antigravity","activated":false}`（VITEST 下不抢焦点）；登记标题后 → `clientTitle:"Antigravity 主控"`

> 复现要点：内核级 `/bind` 需要宿主注入 `bindProject`，纯 kernel 会返回「Handler not configured」；绑定主控改用 `bootKernel({ sessionId })`，或走真实宿主。

### 端到端实测二：真 Chrome + 真 React + 真鼠标（6/6 通过）

```bash
node "$env:TEMP\wb-qa-t0005\run-ui.mjs"
```

- 蓝图总纲栏 `data-bp-auto-jump` / `data-bp-jump-coordinator` 存在；点击开关 → 文案「⇄ 自动跳回：开」且 `localStorage` 同步 `true`
- 点「↗ 回到主控」→ 真实发出 `POST /jump-coordinator {"action":"jump"}`，Toast「已请求宿主切回主控会话 sess-qa」
- 沙盘工具栏 `data-preview-jump-coordinator` / `data-preview-auto-jump` 存在
- 工单小窗 `data-mini-jump-coordinator` 存在
- 截图：`%TEMP%\wb-qa-t0005\out\01-blueprint-controls.png`、`02-after-jump.png`、`03-preview-and-mini.png`

### 真机人工复核（建议）

1. 装 profile 后打开「📐 蓝图与草稿本」，点 `⇄ 自动跳回` 使其变「开」。
2. 在任意章节「+ 批注」写一句话保存 → 应自动回到主控会话且输入框获得焦点。
3. 关掉开关，再次批注 → 应留在蓝图（不闪屏）。
4. 打开一个浮窗并 📌 钉住，再点「↗ 回到主控」→ 钉住窗保留、未钉住窗消失。
5. 用 `wb bind --client-title "Antigravity"` 注册后再点「回到主控」→ 外部模式应尝试把 Antigravity 窗口拉到前台（本机若无该窗口则回执如实说明未抢占）。

## 工单能力对照

| 工单要求 | 证据 |
| --- | --- |
| 1. `jump-coordinator.ts` ≤140 行 + `registerRoute`，三种 mode 与窗口推断/登记/测试环境跳过焦点 | 140 行；后端 e2e 8/8；单测 3 例覆盖 unbound/internal/external/register/405/400/不抢焦点 |
| 2. `wb.mjs` bind 与 watch 启动时上报登记（失败静默） | `registerJumpClient` 已接入两处；`--client-title` / `WB_CLIENT_WINDOW` / actor 推断三级回退 |
| 3. 前端 URLS/键/状态/setHostContext/17-jump-api/六处自动跳回/三处 UI | 文件与行号见上表；UI e2e 6/6；单测覆盖开关持久化、清浮窗保留钉住、切会话、自动跳回开关生效 |
| 4. 测试齐全且 `npm run verify` 全绿 | 17 文件 / 175 用例全绿；前端 18/18、后端 21/21 |
| ≤350 行、零跨零件 import、客户端 ES5 | check:parts 通过；最大 290 行；新代码纯 var/function |

## 已知边界

- **未在本机真桌面验证「外部窗口抢前台」**：`activated` 只在非测试环境真实执行 `WScript.Shell.AppActivate` / `osascript`；我用 `VITEST=1` 与注入 `focusWindow` 测了决策与回执分支，真实抢焦点的观感需人工按上面第 5 步确认（本机若没开 Antigravity 会如实返回未抢占）。
- 内核级 `/bind` 依赖宿主注入；纯 kernel 启动时该端点返回「Handler not configured」，这是既有设计，不影响新路由。
- 「回到主控」只清理**未钉住**的临时浮窗（这是刻意的：钉住=人类明确要它留下）；工单小窗与抽屉总会被收起。
- 自动跳回只挂在六类「人类反馈成功」之后（裁决/定稿/沙盘意见/打回/采纳草稿/批注），草稿删除与纯浏览不触发。
- 前端切会话优先走 `hostCtx.get("uiWorkspace")`，其次 `sessions`；宿主若两者都不提供（例如外部主控客户端内嵌页），只做 Toast 回执并由外部窗口激活兜底。
- 外部窗口名推断表只覆盖 antigravity/claude/codex/cursor；其它客户端请用 `--client-title` 显式登记。

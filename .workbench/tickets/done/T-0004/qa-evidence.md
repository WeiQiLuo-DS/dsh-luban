# T-0004 黑盒验收 · 独立证据（QA 现场）

> 验收人：黑盒 QA（独立于 worker.dev）
> 时间：2026-12-03
> 对象：隔离 worktree `.worktrees/slot-2`（branch `worktree/T-0004`，HEAD 98b4bfb + 新增 parts/client-bridge/ + core/entry.ts + core/e2e.test.ts + parts-manifest.json）
> 边界：未阅读业务源码；结论来自真实构建产物、真 HTTP 服务器与真实 DSH Web UI。

## 1. 自动化复跑

### 1.1 `npm run verify`（worktree 内）

- 退出码 **0**
- typecheck 通过；`check:parts` 通过（零跨零件 import、非测试源片 ≤350 行）
- vitest：**17 files / 168 tests 全绿**
- build：`releases/v1796298334395/kernel.mjs` + `dist/contracts.js` + `parts-manifest.json`

### 1.2 新零件静态边界

- `parts/client-bridge/` 六个文件：index.ts 182、targets.ts 294、skill.ts 166、paths.ts 51、manual.ts 228、index.test.ts 359（测试不计上限）
- `parts-manifest.json` parts = **14**，新增 client-bridge 条目（tool:wb_bridge / panel:client-bridge / route:/manual）
- `git status` 仅 core/entry.ts、core/e2e.test.ts、parts-manifest.json + 新目录，无 virtual-cursors/client 改动（与并行前端单零重叠）

## 2. 真实构建产物 + 真 HTTP 黑盒（17/17 PASS）

按 usage-guide 的方式启动 `dist/releases/v1796298334395/kernel.mjs`：真 `http.createServer` + `attachWebServer`，临时 `workspaceDir`/`homeDir`，未污染真实用户目录。

| 项 | 实测 |
| --- | --- |
| A1 `/state` | parts=14；client-bridge 面板 **520×480**；5 个目标在真实 home 目录存在时全部 `detected:true`；`clientBridge` 状态切片存在 |
| A2 `/manual` JSON | ok；5 个场景 **quickstart / blueprint-sandbox / quick-ticket / client-bridge / dropin-part**；tools=9（含 wb_bridge）、roles=4、panels=5；markdown 3479 字；wakePrompt 29 字 |
| A3 `/manual?format=md` | 200 + `text/markdown; charset=utf-8`，正文 3479 字节 |
| A4 非 GET `/manual` | 405 + `Allow: GET` |
| A5 `wb_bridge action=manual` | 同一份 5 场景活说明书（3479 字） |
| A6 工具元数据 | `wb_bridge.roles = ["coordinator"]` |
| B1 `status` | 5 目标全 unlinked；真实 home 下 antigravity/claude-code/codex-cli/opencode/workspace-agents 全部 detected |
| B2 `link workspace-agents` | linked；SKILL.md **恰好 15 行**；含 `<!-- dsh-workbench-v2:managed v=1 sha256=<64hex> -->`；教会 bind/plan/quick|dispatch/watch；`scripts/wb.mjs` 22735B |
| B3 回读 | workspace-agents:linked |
| B4 `unlink` | removed=2；SKILL.md、scripts/wb.mjs、空 scripts/ 与 dsh-workbench/ 全部消失（0 残留） |
| B5 真实 home | 预置 `.claude` 后 claude-code 目标 detected；link 写入 `~/.claude/skills/dsh-workbench`；unlink 0 残留 |
| B6 事件 | 变更发出 `bridge.updated`（本次共 6 条） |
| C1 手工改门铃 | status=modified（哈希失配） |
| C2 未 force 拔除 | 拒绝删除；返回中文原话「检测到非托管内容…绝不覆盖…已温柔拦下，不误删你的心血」；SKILL.md 仍在 |
| C3 force 拔除 | 两样托管文件删除；`private.txt` 保留；`retained` 如实列出；`status=unlinked`；注意 `ok=false`（因为目录未清空，不是操作失败） |
| D1 custom | 自定义目录 link/unlink 成功，目录清理 |
| E1 停用零件 | 启动时 `disabledParts:["client-bridge"]`：面板消失、`/manual` 404、wb_bridge 不可调用；`state.parts` 仍 14 是设置页用的全量目录（非活跃零件数） |

完整机器可读断言：`evidence/bb-report.json`。

## 3. 真实 DSH Web UI（不是替身 harness）

用临时 profile `wb-t0004`（只 link slot-2，不动主 profile）起真实 `dsh --profile wb-t0004 --port 10979`，真实 Chromium 打开并交互：

- 右下角「🧰 工作台」→ 抽屉出现「外部插件面板 → 🔌 跨端大脑触手」卡片，说明文字正确（`02-drawer.png`）。
- 点击卡片：独立浮窗能打开、标题「跨端大脑触手」、插件徽标正确；**正文只有「该外来面板尚未提供前端渲染器，但事件与状态已接入。」**（`03-client-bridge.png`）。
- 「⚙ 设置与零件」浮窗：12+ 零件列表、角色模型、绑定按钮都在；**没有「跨端大脑触手」面板卡片，也没有活说明书入口**（`04-settings.png`）。

## 4. 发现 / 边界

1. **前端并行单缺口（P1，针对蓝图 6.2，不是本单后端缺陷）**：蓝图 6.2 要求「抽屉插件区 + 设置面板双入口，上半区目标列表/一键接入/唤醒口令，下半区五场景活说明书」。本单只交付后端契约（真实 `/state`、`/manual`、`wb_bridge` 全部可用），前端渲染器与设置卡片不在本单文件范围（工单明确要求与并行前端单零文件重叠）。真实 UI 目前点面板只见 fallback，设置页无卡片；**6.2 终态尚不可由人类点按使用**，必须补一单前端。
2. **P3 `force` 语义**：force 拔除在目录仍有私货时返回 `ok:false`（但 `status=unlinked`、`removed=2`、`retained` 正确、中文提示「已收回…但目录中仍有非托管条目」）。行为正确，`ok` 含义是「是否完全清空」而非「是否成功」；建议契约/文案明确，避免 UI 误报失败。
3. **测试路由边界**：`/api/workbench-v2/tool` 是黑盒测试用的直接调用路由，不校验 body 里的 role；真实工具元数据 `roles=["coordinator"]`，agent 级权限由宿主的 role-confinement 承担（不在本单范围）。不是本单缺陷。
4. **停用语义**：`state.parts` 始终返回 14 条目录（设置页需要），停用后活跃面板/路由/tool 消失；若未来要求 `parts` 只返回活跃零件，需另定契约。
5. **真实桌面窗口最大化/暗色主题**未在本单范围（前端单验收时复看）。

## 5. 蓝图核查（6.2 跨端大脑触手）

- 后端机制与蓝图逐条一致：5 个标准目标（含 custom）探测、约 15 行门铃 + 脚本副本、托管版本与 sha256 指纹、modified 拒绝/force 保留私货、`/manual` 五场景活说明书、`wb_bridge`（coordinator）、panel 520×480、14 零件挂载。**无后端滑坡**。
- 硬边界遵守：未触碰外部客户端安装目录/二进制/登录态/注册表；只写目标 skills 下两样文件；未把长手册塞进全局规则；拔除前验指纹。
- 上游 `external-acp-and-butler-loop` 依赖：真实 kernel 启动含 external-router 且无报错；不阻塞本单。
- **下游缺一块拼图**：前端双入口面板内容与设置卡片。没有它，6.2 的「人类从抽屉/设置点点就能接入」终态未达成；本单后端已就绪，建议立即开并行前端单并用本单真实 `/state`、`/manual` 契约做数据源。

## 6. 判定

**PASS（T-0004 后端零件）**：所有本单核心路径均在真实 kernel/HTTP 与真实 DSH UI 上实测通过；`missingBlocks` 为空。蓝图层面的 6.2 前端缺口已在 blueprintCheck 明确列出，不属于本单文件范围的滑坡。

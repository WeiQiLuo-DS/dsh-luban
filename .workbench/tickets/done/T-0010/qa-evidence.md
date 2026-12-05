# T-0010 返工验收 · 独立证据（QA 现场）

> 验收人：黑盒 QA（独立于 worker.dev）
> 时间：2026-12-05
> 对象：隔离 worktree `.worktrees/slot-4`（branch worktree/T-0010，HEAD 1fe3919 + 17 个 cursor/loader/overlay 文件 + client/index.js；本轮返工新增 presence/TTL 回归）
> 环境：真实 DSH Web（temp profile `wb-t0010`，端口 10985）+ 真实 Chromium；真实 `POST /cursor`；temp 工作区 T-QA1（插话只写 temp，不碰用户工单）。

## 1. 全量校验

- `npm run verify` 退出 **0**：**18 个测试文件 / 222 用例全绿**（新增 2 条 presence 可见性 + TTL 回归）。
- `parts-manifest.json` build churn 已 `git checkout --` 还原；工作区仅 T-0010 文件 + client/index.js；ES5 / ≤350 行 / 零跨 part 约束通过。

## 2. 真实 UI 结果：5/5 PASS

### C1 PASS · 面板关闭：/cursor 200、0 幽灵、胶囊 1 在场

- `POST /cursor {anchorId:"panel:task-board", roleId:"qa.blackbox", ...}` → 200 `{ok:true}`。
- `agents=0`、`layerChildren=0`；`elementFromPoint(24,24)` 是宿主 SPAN，无幽灵箭头遮挡顶栏。
- `[data-dsh-presence=true]` 文本「1 在场」，静态无闪烁。
- 证据：`01-ghost-presence.png`、`cursor-report.json` C1。

### C2 PASS · 面板打开：halo/ripple/双行铭牌；胶囊在场消失

- 打开 task-board 后重发 `click:true`：`agent=true, halo=true, ripple=true, badge=true`。
- 铭牌：「#01 QA 验收代理 · T-QA1 / 验收中 · 正在以住户视角黑盒验收」；不含 `job_output/pwsh/read_file`。
- **`presence=false`**：光标已在屏上，胶囊在场微标自动消失（上轮缺陷已修）。
- 证据：`02-halo-badge-ripple.png`、`cursor-report.json` C2。

### C3 PASS · 点铭牌插话，真实写 temp T-QA1

- 点 `[data-cursor-badge]` → `[data-cursor-pop]`「✋ 插话纠偏」输入框；输入唯一文本回车。
- 真实 `POST /tool`：`wb_ticket {action:"intervene", ticketId:"T-QA1", prefix:"紧急纠偏", text:"QA 光标插话测试 …"}`。
- temp `T-QA1/ticket.md` 追加 **+58B**；Toast「已带前缀 [紧急纠偏] 写入 T-QA1（当前无运行中代理可推送）」。
- 边界：temp T-QA1 无运行中代理，所以只落盘不实时 steer；写入/回执正确。
- 证据：`03-intervene.png`、`T-QA1-ticket.md`。

### C4 PASS · 直接坐标：精确落点、无 halo、有 ripple、双行铭牌

- `window.__dshWorkbenchCursor.point({x:640,y:420,click:true,phase:"execution",intent:"正在点击被测按钮"})` 返回 true。
- 出现 `[data-cursor-agent="agent"]`（#02）、双行铭牌、`[data-cursor-ripple]`；无 halo（坐标无目标 rect）。
- 证据：`04-direct-coordinate.png`、`cursor-report.json` C4。

### C5 PASS · 15s TTL 自动退场

- 停止续投 **16.5s** 后：`agents=0, badges=0, halo=0, presence=false, layer=0`。
- 过期光标 / halo / 在场微标全部清空，无残留 DOM；上轮 TTL 缺陷已修。
- 证据：`05-after-ttl.png`、`cursor-report.json` C5。

## 3. 数据安全

- 插话只写 temp T-QA1；用户工单 / 主仓 `.workbench` 未改。
- 光标在 temp 工作区；测试后 temp 已清理。
- 未向用户真实外部目录 / 业务文件写入。

## 4. 蓝图核查（1.2 tabletop-presence-and-cursors）

- **本单切片无滑坡**：`/cursor` 真机 200；面板关闭 0 幽灵 + 胶囊 1 在场；面板打开 halo/ripple/双行铭牌且 presence 自动消失；点铭牌插话真实 `wb_ticket intervene` 写工单；直接坐标落点/无 halo/ripple/#02；15s TTL 自动清零。
- 上轮两条阻断（presence 与光标并存、TTL 不生效）均已闭合；`parts/virtual-cursors/index.test.ts` 新增 2 条回归（目标可见不显示 presence；>15s 自动清空）。
- 上游/下游：T-0003/T-0007 面板与锚点基线在；真实 agent 运行中的实时 steer 未跑（temp T-QA1 无运行代理，只落盘）；iframe 同源偏移、node 锚点、loader 后台噪音过滤由单测覆盖（18 文件/222 用例）。
- 1.2 的按需摆窗/实时事件流属既有基线；本单只验光标底座，不把其它节点算完成。

## 5. 判定

**PASS（T-0010 真在场光标底座）**：C1–C5 5/5 真机通过，presence 与 15s TTL 两条硬边界已闭合；`missingBlocks` 为空。真实运行代理的 steer 与 iframe/node 专项作为边界记录。

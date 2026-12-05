# T-0010 · 虚拟光标重塑（含返工修复：在场微标口径 + 15s TTL 自动退场）

## 一、本次返工修了什么（对应 QA 两条硬边界）

### 缺陷 1：在场微标与屏上可见光标并存

- 根因：`cursorPresence` 把「已命中可见元素」的光标也计入总数，胶囊文案用的是 `total`，且 `capsulePresence` 还允许 busy 会话单独点亮微标。
- 修复：
  - `50-cursors.js` 的共享解析函数 `cursorPresence` 现在**只把 `resolveCursorTarget(c) === null` 的活跃光标计入 hidden**；可见光标单独计入 `rendered`，绝不进入在场数。
  - `30-drawer.js` 的 `capsulePresence` 改为**仅当 `hidden > 0`** 才渲染 `[data-dsh-presence=true]`，文案与色点都只来自隐藏光标（`N 在场` = hidden 数）。移除了 busy 会话兜底，避免「屏上已有铭牌、胶囊再报一次」。
  - 面板打开/关闭都会触发 store 重绘，因此光标从隐藏变可见时微标立即消失，反之立即出现。
- 回归测试：`hides the capsule presence badge whenever the cursor is actually rendered on screen`
  - 1 把可见光标 → 无 `[data-dsh-presence]`、`cursorPresence` 为 `{total:1, rendered:1, hidden:0}`；
  - 再加 1 把锚点未打开的光标 → 微标出现且文案是 `1 在场`（不是 2）。

### 缺陷 2：15s TTL 不触发前端重绘

- 根因：过期只在「下一次状态变更」时被顺带 prune；停止上报后没有任何事件，箭头/halo/铭牌永久留在 DOM。
- 修复（ES5，`10-store.js`）：
  - 新增 `pruneCursors`（模块级）与**单个一次性清扫定时器**：`armCursorExpiry()` 只在 `store.set()` 携带 `cursors` 变更时调用，按最早过期时间 `CURSOR_TTL_MS - (now - seenAt) + 8ms` 设一个 `setTimeout`；
  - `expireCursors()` 到期后 prune 过期项并 `store.set({cursors})` 触发 React 重绘，同时若已打开的插话框 `cursorPop` 属于已过期代理则一并置空；
  - `store.cursors` 为空即 `clearTimeout` 并归零，**零活跃光标时严格 0 定时器**（无轮询、无 setInterval）。
- 回归测试：`sweeps expired cursors, halo and presence after CURSOR_TTL_MS with zero further events`
  - 注入假时钟 + 可控 timers：1 把可见光标（halo/badge/ripple）+ 1 把隐藏光标（在场微标）+ 打开的插话框；
  - 断言此刻只有 1 个清扫定时器；推进 >15s 后：`store.cursors === {}`、`cursorPop === null`、badge/halo/ripple/`[data-dsh-presence]` 全部消失、定时器数为 0。

## 二、这单的整体交付（首轮已通过的能力仍保留）

- **零幽灵落点**：真实 DOM 下锚点不存在、面板未打开或宽高 ≤ 0 严格返回 `null`，不再飞 (24,24)；仅无 DOM 单测环境保留旧 `{x:24,y:24}`。
- **双模解析**：显式坐标 → CSS selector（主文档 + 同源 iframe，叠加偏移）→ `data-cursor-anchor`（`node:/ticket:/panel:`，兼容 `board`）。
- **真在场视觉**：目标高亮框（pointer-events:none）、`click:true` 扩散波纹、Concurface 双行深色铭牌（`#编号 + 角色/工单` / `阶段 · 人话意图`，绝不裸露 `job_output`）。
- **原地插话**：点铭牌展开 `✋ 插话纠偏`，回车/发送走 `wb_ticket(intervene, prefix=紧急纠偏)`；无 ticketId 有 nodeId 时走 `wb_plan annotate`；有 Toast 回执。
- **后端**：`CursorTracker` 扩展 roleId/badgeNo/phase/intent/selector/x/y/click/slotId、角色固定色、稳定编号、`humanizeCursorAction`。
- **噪音过滤**：`job_output / read / read_file / grep / glob / pwsh / bash` 等只写活动流、不发光标。
- **POST /cursor**：字段白名单 + `chassis.emit("agent.cursor")`；`window.__dshWorkbenchCursor.point(payload)` 同源转发。

## 三、改动文件（17 个）

后端：`parts/virtual-cursors/index.ts`、`parts/overlay-drawer/bridge.ts`、`core/entry.ts`、`loader/host-bridge.js`、`loader/index.js`、`loader/web-handlers.js`。

前端（Classic ES5）：`client/00-core.js`、`client/10-store.js`、`client/30-drawer.js`、`client/50-cursors.js`、`client/05-style.js`、`client-overlay.js`、`client/index.js`（build 产物）。

测试：`parts/virtual-cursors/index.test.ts`（+9）、`parts/overlay-drawer/index.test.ts`（+1）、`loader/host-bridge.test.ts`（+3）、`loader/web-handlers.test.ts`（+2）。

## 四、自检结果（本 worktree 已跑通）

```powershell
npm run verify
```

- `tsc --noEmit` 通过；`check:parts` 通过（零跨 part import、parts 模块 ≤350 行）
- `vitest run`：**18 个测试文件 / 222 项全部通过**
- `node scripts/build.mjs`：重建 `client/index.js`、`dist/contracts.js`、kernel release，并更新 **`dist/active.json`**（当前指向最新 `releases/v1796483199878/kernel.mjs`；`dist/` 是 gitignored 本地产物，由 build 机械更新）
- `parts-manifest.json` 的换行噪音已 `git checkout` 还原，工作区零无关改动

## 五、黑盒 QA 真机验收步骤

> 前提：`/cursor` 只在本 worktree 构建被 DSH 加载后存在；旧构建下该路径返回 401（未知路由兜底），不是缺陷。推荐页面同源控制台调用。

设 `$base = "http://127.0.0.1:2023/api/workbench-v2"`（按实际端口调整）。

### 1. 面板关闭：0 幽灵 + 在场微标

```powershell
$body = @{
  agentId="qa.ghost"; roleId="qa.blackbox"; roleName="黑盒验收"
  anchorId="panel:task-board"; action="wb_review"; phase="review"
  intent="正在以住户视角黑盒验收"
} | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "$base/cursor" -ContentType "application/json" -Body $body
```

预期：`{"ok":true}`；无 (24,24) 幽灵箭头；胶囊出现 `[data-dsh-presence=true]` 静态色点 + `1 在场`。

### 2. 面板打开：飞入 + 高亮 + 波纹，且**微标必须消失**

先 `wb_surface present panelId=task-board`，再重发上一步 payload 追加 `click=$true`。

预期：箭头落到看板；`[data-cursor-halo]`、一次 `[data-cursor-ripple]`、双行铭牌出现；**`[data-dsh-presence]` 不存在**（可见光标不再重复计数）。关闭面板后微标应重新出现。

### 3. 双行铭牌 + 原地插话

铭牌上行 `#01 黑盒验收 · <工单号>`、下行 `验收中 · …`；点击弹 `✋ 插话纠偏`，回车后 Network `POST /tool` 含 `"action":"intervene"`、`"prefix":"紧急纠偏"`，工单追加记录 + Toast。

### 4. 15s TTL 自动退场（本轮重点）

- 停止向 `/cursor` 发任何事件（也不再触发其它工具事件），保持面板打开。
- 预期：约 15s 后箭头、halo、铭牌、波纹全部从 DOM 消失，`[data-cursor-layer]` 变空；若之前有隐藏光标，胶囊 `[data-dsh-presence]` 同步消失。
- 在页面里 `performance.now()` 前后对比或用 MutationObserver 观察 `[data-cursor-layer]`，不应有常量级定时器轮询；空闲时无 `setInterval` 记录。

### 5. 后台噪音不产生光标

让执行代理连续跑 `job_output/read/pwsh`：活动流有记录，光标层 0 新增。

### 6. 直接坐标 / iframe

```js
await window.__dshWorkbenchCursor.point({ x: 640, y: 420, click: true, phase: "execution", intent: "正在点击被测按钮" });
```

预期精确落点 + 波纹、无高亮框。同源 iframe 内 selector 命中时自动叠加 iframe 偏移；`sandbox` 无 `allow-same-origin` 时自动降级主文档锚点（预期）。

### DOM 断言锚点

| 选择器 | 含义 |
| --- | --- |
| `[data-cursor-layer]` | 光标根层（全部过期后为空） |
| `[data-cursor-badge="<id>"]` | 双行铭牌 |
| `[data-cursor-halo="<id>"]` | 目标高亮框 |
| `[data-cursor-ripple="<id>"]` | 点击波纹 |
| `[data-cursor-pop="<id>"]` | 原地插话框 |
| `[data-dsh-presence=true]` | 胶囊在场微标（**仅隐藏光标计数时出现**） |

## 六、容易误判

1. POST /cursor 401 = 未加载本构建（未知路由兜底）。
2. sandbox iframe 读不到 `contentDocument` 属预期，会降级主文档锚点。
3. 光标更新有 400ms 节流；15s TTL 到期自动清理，无需人工触发。

## 七、回滚

17 个文件、无跨 part 引用与数据迁移；revert 单个合并提交即可整体回滚。停用 `virtual-cursors` 零件时光标层、在场微标与 TTL 定时器一并退场（无活跃光标时本就 0 定时器）。
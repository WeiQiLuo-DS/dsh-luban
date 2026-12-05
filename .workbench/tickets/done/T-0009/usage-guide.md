# T-0009 使用与验证说明（底盘减法修复）

## 一、本单交付了什么

### 修复 1：worktree 槽位安全清槽（不穿透 Windows junction）
- 新增 `wipeSlotDir(dir)`（`parts/worktree-isolation/git-driver.ts`，并由 `parts/worktree-isolation/index.ts` 导出）：
  - 仅接受严格位于 `.worktrees/` 之下、且不是 `.worktrees` 根目录的路径，否则抛 `拒绝清理非 .worktrees/ 槽位路径（防越界）`。
  - 递归遍历全部使用 `fs.lstatSync`；入口是 symlink / Windows 目录 junction（NTFS reparsePoint）时只删除链接本身（`unlinkSync`，失败回退 `rmdirSync`），**绝不进入链接目标**。
  - 真实子目录与普通文件逐个清理，最后移除槽位目录；锁占用等无法清空的情况会明确报错，不再静默留残留。
- `prepareTargetDir(slotDir)`：目标目录未被 `git worktree list` 注册且位于 `.worktrees/` 时调用 `wipeSlotDir`，清空未追踪文件/嵌套 `node_modules`/junction 后正常挂载。
- `cleanup()`：`git worktree remove --force` 失败或仍有残留时，回退 `wipeSlotDir` 并 `git worktree prune`，最后确认槽位确实消失。

### 修复 2：首屏等待 + 非 force /bind 保护 + session.failed 唤醒
- `loader/web-handlers.js`
  - `GET /state`、`GET /parts` 与 kernel 扩展只读路由（如 `/manual`）都会先 `await entry.startPromise`，首屏不再读到空壳状态。
  - `bindProject(body)` 增加只读保护：`body.force !== true` 且满足以下任一条件时直接返回
    `{ ok: false, blocked: true, reason: "already_bound", hostSessionId, workspaceDir }`：
    - 目标 workspace 的 `.workbench/sessions.json` 已有 `hostSessionId`，且与本次请求 `sessionId` 不同；
    - 未传 `workspaceDir` 时，请求会话的 `liveCwd` 与目标（当前激活）工程不一致。
  - 被拦截时**不会**覆盖 hostSessionId、不会 `setLastHostSessionId`、不会 `bindSessionWorkspace`、不会 `orch.ensure()`，也不会切换激活工程；只有 `force: true` 才允许接管。
  - 同 session 的重复 bind 保持幂等放行。
- `parts/session-orchestrator/coordinator-wake.ts` + `engine.ts`
  - 新增 `wakeCoordinatorOnSessionFailure(failure, ctx)`：`session.failed` 时发射 `coordinator.wake`，`kind: "session.failed"`、`urgency: "attention"`，携带失败 `ticketId` / `roleId` / `phase` / `summary`（`wb.mjs watch` 与协调者面板可即时获知）。
  - 相同失败按 `role+phase+ticket+message` 去重，避免每轮 sync 重复刷屏；原有 `session.failed` timeline 记录保持不变。

### 修复 3：QA 改用 DSH 原生 queue + review.md mtime 幂等
- `parts/session-orchestrator/worker-lifecycle.ts`：`syncQaReviewTickets` 对 qa.blackbox 的首次拉起通知与后续补发通知全部由 `steer` 改为 DSH 原生 `queue`，并发提交 in-review 时不再打断正在进行的上一单验收。
- `parts/session-orchestrator/tickets.ts`：扫描 in-review 时计算 `review.md` 与 `usage-guide.md` 的 `mtimeMs`，当 `review.md` 已存在且不早于 `usage-guide.md` 时标记 `reviewFresh`；`syncQaReviewTickets` 直接跳过这类单子（服务重启 / `syncLocked` 重跑不会重复派单）。返工后 `wb_submit` 覆盖 `usage-guide.md` 使其 mtime 更新，即可重新进入审查。
- `spawn.ts`：新增可选 `notifyMode`，默认仍为 `steer`（worker 行为不变），QA 路径显式传 `queue`。

### 修复 4：DSH Session Format v4 `additionalContexts` 携带 source.kind
- `loader/index.js` 的 `tools/post-execute` 注入改为：
  ```js
  { role: "user", source: { kind: "workbench-sync-pulse", form: "notice", summary: "sync-pulse" }, content: [{ type: "text", text }] }
  ```
  满足 DSH v4 `assertV4MessageSources`（source.kind 非空且不为 `"plugin"`），不再因读取 `undefined.kind` 损坏 `.zstd` 会话日志。

## 二、改动文件（严格在允许边界内）
- `parts/worktree-isolation/git-driver.ts`、`parts/worktree-isolation/index.ts`、`parts/worktree-isolation/index.test.ts`
- `loader/index.js`、`loader/web-handlers.js`、`loader/web-handlers.test.ts`（新增）、`loader/host-bridge.test.ts`
- `parts/session-orchestrator/{coordinator-wake,engine,spawn,tickets,types,worker-lifecycle}.ts`、`parts/session-orchestrator/index.test.ts`
- 未触碰 `core/*`、`parts/role-confinement/*`、`parts/virtual-cursors/*`、`parts/overlay-drawer/*`、`client/index.js`、`parts-manifest.json`。所有 `parts/` 非测试文件 ≤ 350 行。

## 三、如何验证

### 1. 一键全量校验（已在本隔离工作区跑通）
```bash
npm run verify
```
结果：`tsc --noEmit` 通过；`check-parts` 通过（零跨零件引用、LOC 合规）；**18 个测试文件 / 188 个用例全部通过**；build 成功。
> 注意：`npm run build` 会机械重写 `client/index.js` 与 `parts-manifest.json`（仅换行差异）；本单已 `git checkout --` 还原，保证工作区零无关改动。

### 2. 定向用例
```bash
npx vitest run parts/worktree-isolation/index.test.ts      # 12 passed
npx vitest run parts/session-orchestrator/index.test.ts    # 23 passed
npx vitest run loader/web-handlers.test.ts loader/host-bridge.test.ts  # 7 + 4 passed
```
覆盖点：
- `.worktrees/slot` 内构造未追踪文件、嵌套 `node_modules`、Windows `fs.symlinkSync(target, link, "junction")`，验证 `prepare` 清槽成功且 junction 目标里的哨兵文件完好；worktree 内 junction 场景下 `cleanup` 同样不误伤目标目录；非 `.worktrees/` 路径拒绝清理。
- 未传 force 的跨 session `/bind` 返回 `already_bound`，且 `ensure`/`setLastHostSessionId`/`bindSessionWorkspace` 均未触发；同 session 幂等放行；`force:true` 才接管；无 `workspaceDir` 且 `liveCwd` 指向别的工程时拦截。
- `/state`、`/parts`、扩展只读路由在 `startPromise` 未完成时会等待，返回真实内核数据。
- QA 首次拉起与补发均为 `queue`；`review.md` 新于 `usage-guide.md` 时跳过派单；覆盖 `usage-guide.md` 使其变新后重新触发。
- `session.failed` 发射 `coordinator.wake`（`kind=session.failed`、`urgency=attention`、带 ticketId 与摘要），重复相同失败去重。
- `tools/post-execute` 每条 `additionalContexts` 均带 `role:"user"`、非空且非 `"plugin"` 的 `source.kind` 与文本内容，并保留下游已有 context。

### 3. 手工冒烟（真实 DSH Web）
1. 打开工作台页面，强制刷新：首屏 `/state` 与 `/parts` 直接返回完整面板/零件，不再出现“空壳后自愈”。
2. 在另一会话（或 `node scripts/wb.mjs bind --workspace <同一工程>`）不带 `force` 调 `/bind`：应返回 `{ ok:false, blocked:true, reason:"already_bound", hostSessionId, workspaceDir }`，原主控 `.workbench/sessions.json` 不变；带 `"force": true` 再调才会切换。
3. 提交一张工单进入 in-review，再提交第二张：QA 收到的是排队消息（不打断第一张）；对同一张单重启服务后不应被再次派单，返工重新 `wb_submit` 覆盖 `usage-guide.md` 后会重新派单。
4. 让某工位会话失败（如驱动不可用）：SSE 出现 `coordinator.wake`（`urgency=attention`, `kind=session.failed`），`node scripts/wb.mjs watch` 会立即打印，不再静默。
5. 观察会话日志：注入 sync-pulse 的回合结束后不再报 `Cannot read properties of undefined (reading 'kind')`。

## 四、已知语义与注意
- `force:true` 是唯一的主控接管开关；这是有意收紧的只读保护，避免外部 CLI 静默覆盖人类主控。
- `reviewFresh` 的判定是“`review.md` 存在且不早于 `usage-guide.md`”；返工覆盖 usage-guide 即可自然解除，无需手工删 review.md。
- 槽位清空仅限 `.worktrees/` 严格子路径；非该目录仍走原来的“空目录可清理/非空报错”逻辑，避免误删主仓文件。

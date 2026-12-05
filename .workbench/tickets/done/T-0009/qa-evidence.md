# T-0009 黑盒验收 · 独立证据（QA 现场）

> 验收人：黑盒 QA（独立于 worker.dev）
> 时间：2026-12-05
> 对象：隔离 worktree `.worktrees/slot-2`（branch worktree/T-0009，HEAD f057f50 + 13 个 loader/orchestrator/worktree 文件 + 1 个新增测试）
> 环境：真实 `npm run verify`；真实 DSH Web（temp profile `wb-t0009`，端口 10983）；真实 HTTP；真实 FS junction 用例。未触碰 `core/*`、`parts/role-confinement/*`、`parts/virtual-cursors/*`、`parts/overlay-drawer/*`、`client/index.js`、`parts-manifest.json`（build churn 已 `git checkout --` 还原）。

## 1. 全量与定向

- `npm run verify` 退出 **0**：18 个测试文件 / **188 用例全绿**；typecheck、check:parts、build 成功。
- 定向：worktree-isolation **12 passed**；session-orchestrator **23 passed**；loader web-handlers+host-bridge **11 passed**。
- 工作区仅 13 个允许文件 + `loader/web-handlers.test.ts`；无 client/manifest/core/role 等越界改动。

## 2. 真实 DSH Web 首屏与 /bind（真 HTTP）

启动真实 DSH Web（temp profile `wb-t0009`，端口 10983）：

| 请求 | 结果 |
| --- | --- |
| GET `/api/workbench-v2/state` | **200，67,458 bytes**，完整 state |
| GET `/api/workbench-v2/parts` | **200，3,594 bytes**，14 零件 |
| GET `/api/workbench-v2/manual` | **200，6,262 bytes** |

非 force 跨 session `/bind` 保护：

1. 目标 A 的 `.workbench/sessions.json` hostSessionId=`sess-A`；请求 `{workspaceDir:A, sessionId:"sess-QA"}`（无 force）→ 200：
   `{ ok:false, blocked:true, reason:"already_bound", hostSessionId:"sess-A", workspaceDir:A }`
   - 激活工作区仍是原 repo；A 的 sessions.json **原样未变**；未覆盖 hostSessionId。
2. `{force:true}` → 200 `ok:true`；激活工作区切到 A；A 的 hostSessionId 变为 `sess-QA`。
3. `force:true` 到 B → 200 ok；激活 B。
4. 同 session 对 B 再 bind（无 force）→ 200 `ok:true`，幂等 `reused:[{sessionId:"sess-QA"}]`。
5. 不同 session 对 A（无 force，此时 A host=`sess-QA`）→ `blocked/already_bound`，host 保持 `sess-QA`，激活仍 B。
6. `force:true` 对 A 用 `sess-other` → ok；A host 变为 `sess-other`。

机器可读：`evidence/http-report.json`。

## 3. 修复 1：worktree 安全清槽（真实 FS）

`npx vitest run parts/worktree-isolation/index.test.ts` **12 passed**，覆盖：

- `.worktrees/slot` 内未追踪文件 + 嵌套 `node_modules` + Windows `fs.symlinkSync(target, link, "junction")`；
- prepare 清槽后槽位干净，**junction 目标目录的哨兵文件完好**；
- worktree 内 junction 场景 cleanup 不误伤目标；
- 非 `.worktrees/` 路径拒绝清理；
- 残留回退清空/失败明确报错。

这是真实文件系统操作，不是 mock；`wipeSlotDir` / `prepareTargetDir` / `cleanup` 分支均被真实执行。

## 4. 其余修复的测试覆盖

- **首屏 await startPromise**：loader `web-handlers.test.ts` 7 + `host-bridge.test.ts` 4 覆盖；真实 GET /state、/parts、/manual 均 200 完整。
- **非 force /bind 保护**：真实 HTTP 矩阵（见上）+ loader 单测；同 session 幂等、force 接管、跨 session 拦截、liveCwd 分支单测。
- **session.failed 唤醒**：orchestrator 23 用例覆盖 `coordinator.wake`（kind=session.failed、urgency=attention、ticketId/summary、去重）。
- **QA queue + reviewFresh mtime**：orchestrator 23 用例覆盖首次/补发均 `queue`、`review.md` 不早于 `usage-guide.md` 跳过、usage-guide 更新后重新触发。
- **DSH v4 additionalContexts source.kind**：loader 11 用例覆盖每条 `role:"user"` + 非空非 `"plugin"` 的 `source.kind` + 文本 + 保留已有 context。

## 5. 边界与未端到端

1. 多智能体端到端未跑：并发两张 in-review 时不打断上一单、`wb.mjs watch` 收到 session.failed SSE、sync-pulse 注入后会话日志不再报 `undefined.kind`——这三条由真实代码单测覆盖，但未拉真实多会话做端到端（需要真实驱动/并发派单）。
2. worktree 清槽是真实 FS 单测，未通过一次真实 `wb_dispatch` 完整派单来触发 cleanup；但 `prepareTargetDir`/`cleanup` 分支已真实执行。
3. `/bind` 的“未传 workspaceDir + liveCwd 不一致”分支仅单测；真实 HTTP 用了显式 workspaceDir 覆盖主路径。
4. `reviewFresh` 的真实服务重启/磁盘 mtime 场景由单测覆盖，未在真实 in-review 目录做两次重启。
5. T-0006 返工 fix 仍在 slot-1 / in-review，与本单文件严格隔离、互不影响。

## 6. 蓝图核查（3.2 双轨装配、槽位隔离、热复用、持久 Python）

- 本单四条修复与蓝图/批注一致：worktree 清槽不穿透 junction、首屏等待、非 force `/bind` 只读保护、session.failed attention 唤醒、QA queue + review.md mtime 幂等、DSH v4 source.kind。**无本单切片滑坡**。
- 上游 T-0002/T-0003/T-0005 基线在；工作台真实启动、state/parts/manual 完整；`/bind` 保护在主路径真实生效。
- 下游/未端到端：并发 QA 排队与唤醒 SSE、sync-pulse 真回合日志、liveCwd 分支、真实派单 cleanup 需后续多会话冒烟；不阻断本单底盘修复。

## 7. 判定

**PASS（T-0009 底盘修复切片）**：real DSH 首屏与 `/bind` 主路径真机通过；worktree 清槽真实 FS 12 用例通过；loader/orchestrator 23/11 用例覆盖 queue、mtime、wake、source.kind。`missingBlocks` 为空；多会话端到端与 liveCwd/no-workspace 分支作为边界记录。

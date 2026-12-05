verdict: pass
missing_blocks: []

# T-0009 黑盒验收报告（用户视角）

## 一、结论

**PASS（T-0009 底盘修复切片）**。真实 DSH Web 首屏与 `/bind` 主路径真机通过；worktree 安全清槽在真实 FS（含 Windows junction + 哨兵文件）12 用例通过；loader/orchestrator 定向 23/11 用例覆盖 queue、mtime、wake、v4 source.kind。`npm run verify` **18 files / 188 tests 全绿**。

## 二、真实 DSH 首屏与 /bind（真 HTTP）

真实 DSH Web（temp profile `wb-t0009`，端口 10983）：

- GET `/api/workbench-v2/state` → **200 / 67,458 bytes**（完整 state）
- GET `/api/workbench-v2/parts` → **200 / 3,594 bytes**（14 零件）
- GET `/api/workbench-v2/manual` → **200 / 6,262 bytes**
- 首屏不再空壳后自愈。

`/bind` 保护矩阵：

| 场景 | 结果 |
| --- | --- |
| A 已有 hostSessionId=sess-A；请求 sess-QA 无 force | 200 `{ok:false, blocked:true, reason:"already_bound", hostSessionId:"sess-A", workspaceDir:A}`；激活工作区未变、A 的 sessions.json 原样 |
| 同请求 force:true | 200 ok；切到 A；A host 变 sess-QA |
| 同 session 再 bind（无 force） | 200 ok，幂等 `reused:[{sessionId:"sess-QA"}]` |
| 不同 session 对 A 无 force | blocked/already_bound，host 保持 sess-QA，激活仍 B |
| force:true 用 sess-other 对 A | ok，A host 变 sess-other |

## 三、修复 1：worktree 清槽（真实 FS）

`npx vitest run parts/worktree-isolation/index.test.ts` → **12 passed**：

- 槽位内未追踪文件、嵌套 `node_modules`、Windows `fs.symlinkSync(target, link, "junction")`；
- prepare 清槽后槽位干净，**junction 目标目录的哨兵文件毫发无损**；
- worktree 内 junction cleanup 不误伤目标；
- 非 `.worktrees/` 路径拒绝清理；残留回退清空/失败明确报错。

这是真实文件系统操作，不是 mock。

## 四、其余修复测试覆盖

- **首屏 await startPromise**：loader web-handlers 7 + host-bridge 4 用例；真实 GET 三条均完整。
- **非 force /bind 保护**：真实 HTTP 矩阵 + loader 单测；liveCwd 分支单测。
- **session.failed 唤醒**：orchestrator 23 用例覆盖 `coordinator.wake`（kind=session.failed、urgency=attention、ticketId/summary、去重）。
- **QA queue + reviewFresh mtime**：orchestrator 23 用例覆盖 queue、review 新于 usage-guide 跳过、返工更新后重触发。
- **DSH v4 additionalContexts source.kind**：loader 11 用例覆盖每条 `role:"user"`、非空非 `"plugin"` 的 `source.kind`、文本、保留已有 context。

## 五、边界（不阻断）

1. 多智能体端到端未跑：并发两单不打断上一单、`wb.mjs watch` 实收 session.failed SSE、sync-pulse 真回合日志——三条由真实代码单测覆盖，但未拉真实多会话。
2. worktree 清槽为真实 FS 单测，未通过一次真实 `wb_dispatch` 完整派单触发 cleanup；prepare/cleanup 分支已真实执行。
3. `/bind` 的「无 workspaceDir + liveCwd 不一致」分支仅单测；真实 HTTP 用显式 workspaceDir 覆盖主路径。
4. `reviewFresh` 的真实服务重启/磁盘 mtime 场景由单测覆盖，未做两次真实重启。
5. T-0006 返工 fix 仍在 slot-1/in-review，与本单文件严格隔离，互不影响。

## 六、文件与安全

- 仅改 13 个允许文件 + 新增 `loader/web-handlers.test.ts`；未触碰 core/role/virtual-cursors/overlay/client/manifest。
- `npm run build` 对 client/index.js、parts-manifest 的机械重写已 `git checkout --` 还原，工作区零无关改动。
- 测试用临时工作区 A/B，已清理；主仓 `.workbench/sessions.json` 未被改。

## 七、判定

**PASS**。核心用户可见路径（首屏、/bind 保护）真机通过，worktree 清槽真实 FS 通过，内部 queue/mtime/wake/source.kind 由真实代码单测覆盖；多会话端到端作为边界记录，`missingBlocks` 为空。

## 蓝图滑坡核查与缺口评估

对照蓝图 3.2 `isolated-workers-and-python` 与 T-0009 批注：
- **本单切片无滑坡**：四条修复均与蓝图/批注一致——① `wipeSlotDir` 仅限 `.worktrees/` 严格子路径，lstat 遍历、junction/symlink 只删链接本身，prepare/cleanup 回退均接入；真实 FS 12 用例含 junction 目标哨兵完好。② GET /state、/parts、/manual 真实 200 完整；非 force `/bind` 跨 session 返回 `blocked/already_bound` 且 hostSessionId/激活工作区不变，同 session 幂等，force 才接管；session.failed wake 单测。③ QA 改 queue，review.md ≥ usage-guide.md mtime 跳过，返工更新后重触发；单测。④ loader tools/post-execute 的 additionalContexts 带 `source.kind="workbench-sync-pulse"`；单测 11。
- **上游**：T-0002/T-0003/T-0005 基线在；T-0006 返工 fix 在 slot-1 与本单严格隔离、未交叉。
- **下游/未端到端**：并发两张 in-review 实际不打断、`wb.mjs watch` 实收 session.failed SSE、sync-pulse 真回合日志、liveCwd/无 workspaceDir 分支、真实 wb_dispatch 触发的 cleanup 仍需多会话冒烟；本单由真实 HTTP + 真实 FS + 真实代码单测覆盖，不阻断。
- **文件边界**：仅 13 个允许文件 + 1 新增 loader 测试；client/index.js、parts-manifest build churn 已还原，无 core/role/client/overlay 改动；18 文件/188 用例全绿。
# T-0006 返工验收 · 独立证据（QA 现场）

> 验收人：黑盒 QA（独立于 worker.dev）
> 时间：2026-12-05
> 对象：隔离 worktree `.worktrees/slot-1`（branch worktree/T-0006，HEAD `641cba5 fix(T-0006): enforce 8-unit role text budget and report truncation`；仅 `client/index.js` 构建产物未提交）
> 环境：真实 kernel.mjs + 真 HTTP；真实 DSH Web（temp profile `wb-t0006`，端口 10982）+ 真实 Chromium；写角色用临时工作区；用户默认 roles 目录最终为空。

## 1. 全量校验

- `npm run verify` 退出 **0**：**18 个测试文件 / 189 用例全绿**；typecheck、check:parts、build 成功。
- fix 提交只改 `parts/role-confinement/{index.ts,role-tool.ts,index.test.ts}` + `parts-manifest.json`，未改 client/core；`client/index.js` 为构建产物（本单角色工坊客户端必须真机可见）。
- 未触碰 T-0009 的 loader/worktree-isolation/session-orchestrator 并发文件。

## 2. 8 条文本预算（本轮返工核心）：真实 kernel + 真 HTTP

| 场景 | 结果 |
| --- | --- |
| 12 条 rules + 12 个 workflowSteps + 12 行 promptInjection | 200 `truncated:true`；文件 **8/8/8**；state workflowSteps 8；`truncated` 未写进角色 JSON；role.updated 1 |
| 恰好 8 条 | `truncated:false`；文件 8/8/8，不裁剪 |
| 未超限（2 步/1 行） | `truncated:false`；步骤原样 2 |
| 仅 rules=12、其余正常 | `truncated:true`；rules 8、steps 2 |
| 完整 `role` 对象入口超限 | `truncated:true`；文件 8/8/8 |
| global scope 超限 | `truncated:true`；`<home>/roles` 文件 8/8/8 |
| 磁盘直放 12 条真实形状角色后启动 | state 步数 **8**（有效角色被裁剪；磁盘原文件保持 12，属“应用时裁剪”）；删除后文件消失；内置删除仍 400 |

机器可读：`evidence/cap-report.json`（8/8）、`evidence/disk-cap-report.json`（2/2）。

## 3. 上轮核心回归

真实 kernel + 真 HTTP 核心 **8/8**：4 内置角色 + 两落盘目录；save extends=worker.dev/isolation=git-worktree/步骤/文件/role.updated；worker/qa 强制 deny 4 个提问工具；delete 文件与注册同时消失；内置不可删/不可覆盖/未知父类 400；global 落 home 并可删；重启自动加载。机器可读：`evidence/role-report.json`。

## 4. 真实 DSH UI

- **同一 client 代码的完整 4/4**（fix commit 未改 client）：4 内置角色树、无内置删除、表单新建 worker.lit、树即时出现（继承 worker.dev / 禁用 ask_user_* / 隔离 git-worktree / 固定步骤）、临时文件落盘、UI 删除 0 残留、内置仍无删除钮；子角色缩进 14px。证据：`evidence/report.json` + `01-role-tree.png` … `04-after-delete.png`。
- **fix 后真机表单创建**：`worker.lit` 在临时 workspace 的 `.workbench/roles/worker.lit.json` 落盘，行文本与 14px 缩进一致；证据：`evidence/ui-postfix.json`。
- **8 上限的 UI 边界**：表单「职责提示」是单行 `<input>`，浏览器会把换行压成单行，无法从 UI 造 12 行 prompt；8 行 prompt 上限由 `wb_role` 工具入口回归（A1/A5）。UI 可表达的最多 12 个步骤由后端统一截到 8，该规则在 role-tool 入口生效（cap-report 已证；UI 全量 12 步跑时页面首次绑定触发内核重启，state fetch 短断，属测试宿主行为，不是产品缺陷）。

## 5. 数据安全

- 默认 workspace `.workbench/roles` 最终为空；临时 workspace 测试角色已清理；主仓用户数据未留下测试角色。
- 首轮页面内 `/bind` 后客户端 state 仍可能指旧 workspace，测试角色曾写默认目录，已立即删除并复核为空；后续用已就绪的 temp state 验证，temp 文件正确落盘。

## 6. 蓝图核查（3.3 + 1.2 新决策）

- **3.3 角色工坊切片无滑坡**：wb_role/list/save/delete、继承、物理 deny、内置保护、global、落盘/重启、角色树/表单/删除、8 条文本预算（promptInjection ≤8 行、rules ≤8 条、workflowSteps ≤8 条）与 `truncated` 均通过；本轮返工的唯一阻断项已闭合。
- **1.2 新决策（按需语义摆窗 + 真在场光标）是独立蓝图节点**：T-0006 只改 virtual-cursors 的角色工坊 settings/store/overlay `__internals`，不实现 1.2 的 Target Halo/点击波纹/双行铭牌/点击铭牌插话；不在本单范围，需另单验收。未观察到 T-0006 对 1.2 造成回归（本单未改光标落点/摆窗逻辑），但 1.2 的代码级实现仍缺。
- 工单任务清单未显式写 8 条裁剪，但「所属蓝图章节」3.3 明列为硬边界；本轮已按蓝图层补齐。其余下游：自定义角色真实派单、原生 settings.section 槽位、角色树层次 polish。

## 7. 判定

**PASS（T-0006 角色工坊 + 8 条文本预算切片）**：上轮唯一阻断项（20 行 prompt 未裁剪）已修；12/12/12 → 8/8/8 + truncated=true，恰好 8/未超限 false，磁盘加载/global/complete role 均受约束；核心 8/8、UI 同 client 4/4、fix 后 temp 落盘通过。`missingBlocks` 为空；1.2 新光标决策作为独立切片记录。

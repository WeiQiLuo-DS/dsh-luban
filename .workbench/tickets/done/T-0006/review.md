verdict: pass
missing_blocks: []

# T-0006 返工验收报告（用户视角）

## 一、结论

**PASS（T-0006 角色工坊 + 8 条文本预算切片）**。上轮唯一阻断项已修：`wb_role save` 不再接受 20 行 prompt 原样落盘；12 条 rules / 12 个 workflowSteps / 12 行 promptInject 在保存、继承解析、磁盘加载三处统一裁到 **8/8/8** 并返回 `truncated:true`（恰好 8 与未超限返回 false）。`npm run verify` 18 files / 189 tests 全绿；真实 kernel 核心 8/8、8 上限专项 8/8、磁盘加载 2/2；真实 DSH UI 同 client 4/4 + fix 后表单 temp 落盘通过。

## 二、8 条文本预算（本轮核心）

| 场景 | 结果 |
| --- | --- |
| 12 rules + 12 steps + 12 行 prompt | 200 `truncated:true`；文件/state **8/8/8**；`truncated` 不写进角色 JSON |
| 恰好 8 条 | `truncated:false`，不裁剪 |
| 未超限（2 步/1 行） | `truncated:false`，原样 |
| 仅 rules=12 | `truncated:true`，rules=8、steps=2 |
| 完整 `role` 对象超限 | `truncated:true`，8/8/8 |
| global scope 超限 | `truncated:true`，home 文件 8/8/8 |
| 磁盘直放 12 条真实形状后启动 | state 步数=8（应用时裁剪；磁盘原文件保留 12），删除/内置保护正常 |
| 循环继承 / 内置保护 | 仍 400 |

## 三、真实 DSH UI

- **同一 client 代码的完整 4/4**（fix 提交未改 client）：4 内置角色树、无内置删除、表单新建 worker.lit、树即时出现（继承 worker.dev / 禁用 ask_user_* / 隔离 git-worktree / 固定步骤）、临时文件落盘、UI 删除 0 残留、内置仍无删除钮；子角色缩进 14px。
- **fix 后真机表单创建**：worker.lit 落盘到临时 workspace 的 `.workbench/roles/worker.lit.json`，行文本一致。
- **UI 边界**：表单「职责提示」是单行 `<input>`，无法输入多行 prompt；8 行 prompt 上限由 `wb_role` 工具入口回归覆盖。UI 可表达的最多 12 个步骤由后端统一截到 8（role-tool 入口生效，cap-report 已证）。页面首次绑定触发内核短暂重启导致个别 state fetch 短断，属测试宿主行为，不是产品缺陷。

## 四、数据安全

- 默认 workspace `.workbench/roles` 最终为空；临时 workspace 测试角色已清理；主仓用户数据无测试角色残留。
- 首轮页面内 `/bind` 后客户端 state 仍指旧 workspace，测试角色曾写默认目录，已立即删除并复核为空；后续用已就绪 temp state 验证，temp 文件正确落盘。

## 五、1.2 新纠偏的边界

蓝图 1.2「按需语义摆窗 + 真在场光标」是独立节点：T-0006 只改 virtual-cursors 的角色工坊 settings/store/overlay `__internals`，不实现 Target Halo、点击波纹、双行意图铭牌、点击铭牌原地插话；未观察到 T-0006 造成 1.2 回归，但 1.2 的代码级实现仍缺，需另单验收。不要把 T-0006 的 pass 当成 1.2 完成。

## 六、判定

**PASS**。上轮阻断的 8 条文本规则已硬性闭合；核心角色工坊、物理封闭、继承、内置保护、global/重启、UI 树/表单/删除均通过；`missingBlocks` 为空。1.2 新光标作为独立下游切片记录。


## 蓝图滑坡核查与缺口评估

对照蓝图 3.3 与 1.2：
- **3.3 角色工坊切片无滑坡**：wb_role list/save/delete、extends 继承（隔离/工具/知识源）、worker/qa 强制 deny 4 个提问工具、内置不可删/不可覆盖、global、落盘/重启加载、role.updated、设置面板角色树/表单/删除均通过。上轮唯一阻断项已修：`clampRoleLimits` 在保存/继承解析/磁盘加载三处统一强制 `promptInjection ≤8 行、rules ≤8 条、workflowSteps ≤8 条`，`wb_role save` 返回 `truncated`（12/12/12→8/8/8 + true；恰好 8/未超限 false；完整 role 对象/global 同样受约束；`truncated` 不写进角色 JSON）。
- **1.2 新纠偏（按需语义摆窗 + 真在场光标）是独立蓝图节点**：T-0006 只改 virtual-cursors 的角色工坊 settings/store/overlay `__internals`，不实现 1.2 的 Target Halo、点击波纹、双行意图铭牌、点击铭牌原地插话；本单未声称实现 1.2，也未观察到其改动造成 1.2 回归（未改光标落点/摆窗逻辑）。但 1.2 的代码级实现仍是缺口，需另单拆验。
- **上游**：T-0002/T-0003/T-0005/T-0009 基线在；T-0009 已合并且与本单文件零重叠。
- **下游**：自定义角色真实派单会话、原生 `settings.section` 槽位、角色树层次 polish（当前内置末尾 +14px 缩进）、1.2 光标底座。
- **文件边界**：fix 提交只改 role-confinement 3 个文件 + parts-manifest；未改 core/client；`client/index.js` 为构建产物；未触碰 T-0009 并发文件。18 文件/189 用例全绿。
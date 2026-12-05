# T-0007 黑盒验收 · 独立证据（QA 现场）

> 验收人：黑盒 QA（独立于 worker.dev）
> 时间：2026-12-05
> 对象：隔离 worktree `.worktrees/slot-3`（branch worktree/T-0007，HEAD 98b6617 + 10 个 virtual-cursors 文件 + 新增 37-client-bridge.js）
> 环境：真实 DSH Web（temp profile `wb-t0007`，端口 10984）+ 真实 Chromium；真实 `/state`/`/manual`/`/tool`；写目标使用**临时工作区内的 workspace-agents 目标**与临时自定义目录，未写用户真实外部客户端目录。

## 1. 全量校验

- `npm run verify` 退出 **0**：**18 个测试文件 / 208 用例全绿**；typecheck、check:parts、build 成功。
- `parts-manifest.json` 构建后无实质变化，已 `git checkout --` 还原；工作区仅 T-0007 的 virtual-cursors/client 文件 + client/index.js 构建产物。
- 37-client-bridge.js 215 行 ≤240；客户端严格 ES5；未改后端 `parts/client-bridge`。

## 2. 双入口与活说明书（真实 UI）

- 抽屉「外部插件面板 → 🔌 跨端大脑触手」磁贴存在；点开独立浮窗。
- 浮窗 5 个目标卡：Antigravity（本机已检出）、Claude Code（未安装）、Codex CLI（本机已检出）、OpenCode（未安装）、当前工程通用 (.agents/skills)（本机已检出）；每行目录/状态/单按钮；自定义目录输入；唤醒口令条；「📖 内置活说明书 /manual」；三条安全承诺。
- 设置页「⚙ 设置与零件」内嵌折叠卡；展开后目标 id/顺序与浮窗**完全一致**，`data-bridge-compact=true`；独立浮窗 compact=false。
- 活说明书首次展开真实发出 **1 次** `GET /api/workbench-v2/manual`，渲染 5 大场景卡与 Markdown 原文；收起再展开 **0 次**重复请求（缓存生效）。
- 证据：`evidence/bridge-report.json`、`01-bridge-panel.png`、`02-settings-card.png`、`03-manual.png`。

## 3. 接入/拔除安全（真实 UI + 真实 FS，临时目标）

使用临时工作区内的 `workspace-agents` 目标（路径位于 temp，不触用户目录）：

1. 点「一键接入」→ `wb_bridge {action:"link",targetId:"workspace-agents"}`，卡片变 `✓ 已接入 v1`，按钮变「一键拔除」，SKILL.md + scripts 落盘。
2. 手动往 SKILL.md 追加「人类私货行」→ 点「一键拔除」→ 后端返回 `modified`；卡片显示 `⚠ 含手动修改` +「已温柔停手、绝不误删你的心血；确认可覆盖再点『强制覆盖』」，文件保留。
3. 点「强制覆盖」→ 私货行被覆盖、托管链接保留（`linked=true`）。
4. 再正常点「一键拔除」→ 文件与 scripts 0 残留，卡片回「一键接入」。
- 证据：`evidence/bridge-report.json`、`04-modified.png`。

## 4. 自定义目录

- 输入临时自定义目录，点「接入自定义目录」→ 真实 `POST /tool` `wb_bridge {action:"link",targetId:"custom",customDir:...}`；`SKILL.md` + `scripts/wb.mjs` 落盘；载荷正确。
- **边界（P2）**：接入后面板没有自定义目标的「一键拔除」入口（`hasCustomUnlink=false`），只能通过 `wb_bridge` 工具按 customDir 拔除。已知 5 个目标卡均有正常拔除，自定义行只做了接入；任务 3 只要求「输入接入行」，但这使「1 键 0 残留收回」对 custom 不成立，建议后续补。
- 证据：`evidence/bridge-report.json`、`05-custom.png`。

## 5. 设置页减法（真实 UI）

- 当前 internal：无旧「一键绑定当前工程为主控」主按钮；显示「主控：当前对话已接管」；无切换链接。
- 外加强绑 `external:antigravity` 后刷新：出现次要链接「切换回当前对话接管主控」；旧绑定主按钮仍不存在。
- 点击切换链接：真实发出 `POST /bind {workspaceDir:temp, force:true}`；主控回到 internal，链接消失。
- 证据：`evidence/bind-report.json`、`03-settings-external.png`。

## 6. 数据安全

- 未向用户真实外部客户端目录（Antigravity/Claude/Codex/OpenCode）写入任何文件；它们的 state 仍为 unlinked。
- 仅使用 temp workspace 的 `.agents/skills/dsh-workbench` 与 temp custom 目录；测试后已清空。
- 设置外绑/切回均作用于 temp workspace；未改主仓 `sessions.json`。
- 主仓/默认 workspace 无测试残留。

## 7. 蓝图核查（6.2 + 1.2 新决策）

- **6.2 `client-bridge` 切片无滑坡**：T-0004 后端已有 `wb_bridge`/`/manual`/clientBridge state，T-0007 准确接通双入口 UI、5 目标状态、link/unlink/modified 安全、活说明书 5 卡与缓存、安全承诺；设置页减法（去旧绑定主按钮、仅 external 显示 force 切换链接）真机通过。T-0004 当时缺口的前端现在补齐。
- **1.2 新纠偏（真在场光标）是独立蓝图节点**：T-0007 只改 virtual-cursors 的 client-bridge 视图/settings，不实现 Target Halo/点击波纹/双行铭牌/点击铭牌插话；1.2 仍需另单验收，不能把 T-0007 pass 当成 1.2 完成。
- **下游/边界**：custom 目标无 UI 拔除（P2）；真实外部客户端目录的实际 link/unlink 未执行（用 workspace-agents 等价路径 + T-0004 后端真实测试；避免写用户目录）；唤醒口令「一键复制」未做剪贴板真机断言；manual 原文内容为真实 `/manual`；T-0009 后 `/bind` 保护的 force 语义与本单一致。

## 8. 判定

**PASS（T-0007 双入口 UI + 折叠活说明书 + 设置减法切片）**：真实 UI 5/5、设置减法 3/3；双入口同源、manual 按需+缓存、workspace 目标接入/私货拦截/强制覆盖/再拔除、custom 载荷与落盘均通过；`missingBlocks` 为空。custom 无 UI 拔除与真实外部目录未写入作为 P2/边界记录。

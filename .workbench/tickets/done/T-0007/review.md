verdict: pass
missing_blocks: []

# T-0007 黑盒验收报告（用户视角）

## 一、结论

**PASS（T-0007 双入口 UI + 折叠活说明书 + 设置减法切片）**。真实 DSH UI **5/5**、设置减法 **3/3**；`npm run verify` **18 files / 208 tests 全绿**。T-0004 当时缺的 client-bridge 前端现已补齐；未向用户真实外部客户端目录写任何文件。

## 二、双入口与活说明书（真机）

- 右下角「🧰 工作台」抽屉的「外部插件面板」有「🔌 跨端大脑触手」磁贴；点击弹出独立浮窗。
- 浮窗 5 个目标卡顺序：Antigravity（本机已检出）、Claude Code（未安装）、Codex CLI（本机已检出）、OpenCode（未安装）、当前工程通用 (.agents/skills)（本机已检出）；每行有目录/状态/单按钮。
- 自定义客户端 skills 目录输入、唤醒口令条「用 dsh-workbench 接管当前项目并开启后台监听」、一键复制、折叠「📖 内置活说明书 /manual」、三条安全承诺齐全。
- 设置页「⚙ 设置与零件」内嵌折叠卡；展开后 5 个目标 id/顺序与浮窗**完全一致**，compact=true。
- 活说明书首次展开真实发出 1 次 `GET /manual`，渲染 5 大场景速查 + Markdown 原文；收起再展开 **0 次**新请求（缓存生效）。

![独立浮窗 5 目标 + 活说明书](.workbench/tickets/in-review/T-0007/evidence/01-bridge-panel.png)
![双入口同源设置卡](.workbench/tickets/in-review/T-0007/evidence/02-settings-card.png)

## 三、接入/拔除安全（真实 UI + 真实 FS，临时目标）

用临时工作区内的 `workspace-agents` 目标（不碰用户目录）：

1. 点「一键接入」→ 卡片变「✓ 已接入 v1」、按钮变「一键拔除」、SKILL.md + scripts 落盘。
2. 往 SKILL.md 追加「人类私货行」→ 点「一键拔除」→ 后端返回 modified；卡片显示「⚠ 含手动修改 · 已温柔停手、绝不误删你的心血；确认可覆盖再点『强制覆盖』」，文件保留。
3. 点「强制覆盖」→ 私货行被覆盖、托管链接保留（不误删用户文件）。
4. 再正常「一键拔除」→ SKILL.md/scripts 0 残留，卡片回「一键接入」。

![私货拦截与强制覆盖](.workbench/tickets/in-review/T-0007/evidence/04-modified.png)

## 四、自定义目录

- 输入 temp 目录点「接入自定义目录」→ 真实 `POST /tool wb_bridge {action:"link",targetId:"custom",customDir:...}`；SKILL.md + scripts/wb.mjs 落盘，载荷正确。
- **P2 边界**：接入后面板没有自定义目标的「一键拔除」入口，只能走 `wb_bridge` 工具按 customDir 拔除；已知 5 个目标卡均有正常拔除，任务 3 只要求「自定义输入接入行」，但这让「1 键 0 残留收回」对 custom 不成立，建议后续补。

![自定义目录接入](.workbench/tickets/in-review/T-0007/evidence/05-custom.png)

## 五、设置页减法（真机三段）

- internal：旧「一键绑定当前工程为主控」主按钮已移除；显示「主控：当前对话已接管」；无切换链接。
- 外加强绑 `external:antigravity` 后刷新：出现次要链接「切换回当前对话接管主控」；旧绑定主按钮仍不存在。
- 点击切换：真实发出 `POST /bind {workspaceDir:temp, force:true}`；主控回 internal，链接消失。

![external 下的切换链接](.workbench/tickets/in-review/T-0007/evidence/03-settings-external.png)

## 六、数据安全与边界

- 未向用户真实 Antigravity/Claude/Codex/OpenCode 目录写入；它们的 state 仍 unlinked。
- 仅使用 temp workspace 的 `.agents/skills/dsh-workbench` 与 temp custom 目录，测试后已清空；主仓 sessions.json 未改。
- 真实外部客户端目录的 link/unlink 未执行（用 workspace-agents 等价路径 + T-0004 后端真实测试）；唤醒口令「一键复制」未做剪贴板真机断言。
- 1.2 新光标（Target Halo/点击波纹/双行铭牌/插话）是独立节点，本单未实现、未声称；仍需另单验收。

## 七、判定

**PASS**。双入口同源、活说明书按需+缓存、workspace 目标接入/私货拦截/强制覆盖/再拔除、custom 载荷与落盘、设置减法 internal↔external 切换均真机通过；`missingBlocks` 为空。custom 无 UI 拔除、真实外部目录未写入作为 P2/边界记录。

## 蓝图滑坡核查与缺口评估

对照蓝图 6.2 `client-bridge` 与 1.2：
- **6.2 本单切片无滑坡**：T-0004 已有 `wb_bridge`/`/manual`/clientBridge state；T-0007 真实接通「抽屉独立浮窗 + 设置页折叠卡」双入口（目标 id/顺序完全一致，compact=true/false 正确）、5 目标状态与目录、link/unlink/modified 安全、活说明书 5 大场景卡 + `/manual` Markdown、按需首次请求/缓存、三条安全承诺；T-0004 当时缺的前端已补齐。
- **设置页减法对齐**：internal 下旧「一键绑定当前工程为主控」主按钮已移除、显示「主控：当前对话已接管」且无切换链接；强绑 external:antigravity 后出现「切换回当前对话接管主控」，点击真实发 `POST /bind {force:true}` 回 internal，链接消失。与人类实时追加的减法共识一致。
- **1.2 新纠偏是独立节点**：T-0007 只改 virtual-cursors 的 client-bridge 视图与 settings，不实现 Target Halo/点击波纹/双行铭牌/点击铭牌插话；1.2 仍需另单验收，不能把 T-0007 pass 当 1.2 完成。
- **上游**：T-0004 后端、T-0009 bind 保护基线在；T-0009 已合并且与本单文件零重叠。
- **下游/边界**：custom 目标接入载荷/落盘正确，但 UI 没有自定义目标的「一键拔除」入口（P2；可走 wb_bridge 工具）；真实外部客户端目录未执行 link/unlink（用 temp workspace-agents 等价路径 + T-0004 后端真实测试，避免写用户目录）；唤醒口令「一键复制」未做剪贴板真机断言。
- **文件边界**：仅 virtual-cursors/client + client-overlay/index.test + client/index.js；37-client-bridge.js 215 行；parts-manifest build churn 已还原；18 文件/208 用例全绿。
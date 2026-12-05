verdict: pass
missing_blocks: []

# T-0004 黑盒验收报告（用户视角）

## 一、结论

**PASS（T-0004 后端零件）**。我在隔离 worktree `.worktrees/slot-2` 上，用**真实构建产物 `dist/releases/v1796298334395/kernel.mjs` + 真 `http.createServer`** 把 `/state`、`/manual`、`wb_bridge` 的探测/接入/拔除/防篡改/custom/停用全部跑通（17/17）；又用**真实 DSH Web（temp profile + 真 Chromium）** 验证了抽屉入口与面板实际呈现。`npm run verify` 17 files / 168 tests 全绿。

## 二、我实际怎么验的（非替身）

1. **隔离区完整性**：slot-2 只新增 `parts/client-bridge/` 并改 `core/entry.ts`、`core/e2e.test.ts`、`parts-manifest.json`；未改 `parts/virtual-cursors/*` 或 `client/index.js`（与并行前端单零文件重叠）。
2. **复跑 verify**：退出 0；typecheck、check:parts（零跨零件 import、非测试源片 ≤350 行）、vitest 168/168、build 成功。
3. **真实 kernel HTTP 黑盒**：按 usage-guide 启动真 kernel + 真 HTTP，临时 workspace/home（不污染真实用户目录），17 项断言全过。
4. **真实 DSH Web UI**：临时 profile `wb-t0004` link slot-2，起真实 `dsh --profile wb-t0004 --port 10979`，真实 Chromium 打开，处理首启「预览版说明」弹窗后实际操作抽屉/面板/设置。

## 三、用户可用的后端能力（真实 HTTP 实测）

**探测 + 一键接入/拔除**：`/state` 显示 14 零件；client-bridge 面板 520×480；真实 home 预置 `.claude/.codex/.gemini/config/.config/opencode` 后，5 个目标全部 `detected:true`。`wb_bridge status` 显示全部 unlinked；`link workspace-agents` 生成**恰好 15 行** SKILL.md（含 `<!-- dsh-workbench-v2:managed v=1 sha256=<64hex> -->`，教会 bind → plan → quick/dispatch → watch 四步闭环）+ `scripts/wb.mjs` 副本（22,735B）；回读 linked；`unlink` removed=2，文件与空目录全部消失（0 残留）。真实 home 的 `claude-code` 同样 link/unlink 通过。

**防篡改**：手工往 SKILL.md 追加内容后 `status=modified`；`unlink` 未 force 被拒绝，中文原话「检测到非托管内容（托管哈希不匹配…）绝不覆盖…已温柔拦下，不误删你的心血」，文件保留。`force` 后两样托管文件删除、`private.txt` 保留并列入 `retained`，`status=unlinked`；注意此时 `ok=false`（表示目录未清空，不是删除失败）。

**活说明书**：`/manual` JSON 返回 5 个场景（quickstart / blueprint-sandbox / quick-ticket / client-bridge / dropin-part）、tools=9（含 wb_bridge）、roles=4、panels=5、markdown 3479 字、wakePrompt；`?format=md` 返回 200 `text/markdown`；非 GET 返回 405 + `Allow: GET`；`wb_bridge action=manual` 返回同一份。工具元数据 `roles=["coordinator"]`。

**custom 与停用**：`targetId=custom` 自定义目录 link/unlink 成功且目录清理；启动时 `disabledParts:["client-bridge"]` 后面板消失、`/manual` 404、`wb_bridge` 不可调用（`state.parts` 仍 14 是设置页用的全量目录，不是活跃零件数）。

## 四、真实 UI 看到什么（关键缺口）

- 右下角「🧰 工作台」抽屉里确实出现「外部插件面板 → 🔌 跨端大脑触手」卡片，说明文字正确；点击能打开独立浮窗，标题/插件徽标正确。
- **但面板正文只有一句「该外来面板尚未提供前端渲染器，但事件与状态已接入。」**；设置页也没有「跨端大脑触手」卡片或活说明书入口。
- 也就是说：**后端契约已经就绪，但人类目前还不能从 UI 完成目标探测/一键接入/看活说明书**。蓝图 6.2 的终态还缺一块并行前端拼图；本单工单明确把前端划给并行单，故不判本单后端失败，但 6.2 不能算完成。

## 五、发现与边界

1. **P1（蓝图 6.2，非本单后端）**：前端双入口面板内容缺失（targets 列表、一键接入/拔除、唤醒口令、五场景活说明书、设置页卡片）。真实 UI 仅 fallback；需立即补并行前端单，直接复用本单 `/state`/`/manual` 契约。
2. **P3 `force` 语义**：force 保留私货时 `ok=false` 但 `removed=2/status=unlinked/retained` 正确；建议契约/前端提示明确“未完全清空 ≠ 失败”。
3. **测试路由边界**：`/api/workbench-v2/tool` 是黑盒直接调用路由，不校验 body.role；真实工具元数据 `roles=["coordinator"]`，agent 权限由宿主 role-confinement 承担，不是本单缺陷。
4. **未覆盖**：真实桌面窗口最大化/暗色主题属前端单验收；本单无前端改动。

## 六、判定

T-0004 后端零件核心路径全部在真实 kernel/HTTP 与真实 DSH UI 上实测通过；**PASS**，`missingBlocks` 为空。`blueprintCheck` 已把 6.2 缺失的前端并行单列为下游拼图，建议主控立即补单，否则用户仍无法从抽屉/设置点按使用该能力。

## 蓝图滑坡核查与缺口评估

对照蓝图 6.2 `client-bridge`：
- **后端机制无滑坡**：5 个标准目标 + custom 探测；15 行门铃 + scripts/wb.mjs；托管版本/sha256 指纹；modified 拒绝、force 保留私货并 retained；`/manual` 5 场景（quickstart/blueprint-sandbox/quick-ticket/client-bridge/dropin-part）；`wb_bridge` roles=["coordinator"]；panel 520×480；14 零件挂载。真实 kernel/HTTP 17/17 实测通过。
- **硬边界遵守**：只写目标 skills 目录下 SKILL.md + scripts/wb.mjs；未碰安装目录/二进制/登录态/注册表；未把长手册塞进全局规则；拔除前验指纹。
- **上游**：蓝图节点 dependsOn `external-acp-and-butler-loop`；真实 kernel 启动含 external-router，无报错，不阻塞本单。
- **下游缺一块拼图（关键）**：蓝图 6.2 的终态要求「抽屉插件区 + 设置面板双入口；上半区目标列表/一键接入/唤醒口令，下半区五场景折叠活说明书」。本单按工单只交付后端契约（工单明确要求与并行前端单零文件重叠），真实 DSH UI 中抽屉已有「🔌 跨端大脑触手」卡片，但点开只显示「该外来面板尚未提供前端渲染器」，设置页也没有该卡片/活说明书入口。**6.2 目前不是人类可点按可用的终态，必须补一单并行前端**；这不是本单后端滑坡，而是缺失的下游拼图。
- **P3 契约语义**：force 拔除在目录仍有私货时返回 `ok:false`（实际 removed=2、status=unlinked、retained 正确、中文提示「已收回…但目录仍有非托管条目」）；`ok` 更像「是否完全清空」而非「是否成功」，建议前端/契约明确。
- **测试路由边界**：`/api/workbench-v2/tool` 为黑盒直接调用路由，不校验 body.role；真实工具元数据 roles=["coordinator"]，agent 级权限由宿主 role-confinement 承担，不属本单缺陷。
- **停用语义**：`state.parts` 始终返回 14 条设置目录；停用后活跃 panel/tool/`/manual` 均消失（实测 /manual 404、wb_bridge 不可用）。
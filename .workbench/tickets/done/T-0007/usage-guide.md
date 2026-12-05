# T-0007 使用与验证说明 · 跨端大脑触手双入口浮窗与折叠活说明书

## 一、这单做了什么

严格按 `client-bridge-v1.html` 原型与蓝图 6.2，把已有后端零件 `parts/client-bridge`（`wb_bridge` 工具 + `GET /manual` 路由 + `clientBridge` 状态）接通到前端，形成「胶囊抽屉独立浮窗 + 设置页折叠卡片」双入口，并补齐全量测试。

### 改动文件（均在本工单隔离 worktree）

| 文件 | 改动 |
| --- | --- |
| `parts/virtual-cursors/client/00-core.js` | `URLS.manual = API + "/manual"` |
| `parts/virtual-cursors/client/10-store.js` | 新增 `clientBridge{targets,wakePrompt}`、`manualOpen/manualData/manualLoading/manualError`、`customSkillDir`、`bridgeBusy`、`bridgeCardOpen`、`coordinatorSessionId` |
| `parts/virtual-cursors/client/15-api.js` | `loadState` 同步 `b.clientBridge` 与 `b.coordinatorSessionId`；SSE 事件表与自动刷新表加入 `bridge.updated`；`bindCurrentProject(force)` 支持显式 `force:true` |
| `parts/virtual-cursors/client/05-style.js` | 新增 `.wb-bridge-grid`、`.wb-bridge-target[data-linked=true]`、`.wb-manual-drawer`、徽标/路径/警告/口令条/步骤卡等样式与暗色适配 |
| `parts/virtual-cursors/client/37-client-bridge.js` | **新增 215 行**（≤240）：目标卡片网格、状态徽标、一键接入/拔除、modified 安全提示 + 强制覆盖、自定义目录行、唤醒口令复制、折叠活说明书（5 场景卡 + /manual 原文）、三条安全承诺 |
| `parts/virtual-cursors/client/35-bodies.js` | `panelBody` 增加 `if (id === "client-bridge") return clientBridgeBody(state, false)` |
| `parts/virtual-cursors/client/20-settings.js` | `controlsBody` 内嵌 `clientBridgeBody(state, true)` 折叠卡片 |
| `parts/virtual-cursors/client-overlay.js` | `__internals` 暴露 bridge 渲染/动作函数，便于测试与调试 |
| `parts/virtual-cursors/index.test.ts` | 新增 6 组 T-0007 用例（共 +317 行） |
| `client/index.js` | 由 `npm run build` 重新生成的发布产物 |

> 注：`parts-manifest.json` 经构建后内容无实质变化（仅行尾规范化），已 `git checkout` 还原，保持零无关改动。

## 二、双入口怎么用

1. **胶囊抽屉入口**：点右下角「🧰 工作台」→ 展开「外部插件面板」→ 点「🔌 跨端大脑触手」磁贴 → 弹出独立浮窗，可拖动/缩放/钉住，内容与设置页同源。
2. **设置页入口**：「⚙ 设置与零件」→ 底部「🔌 跨端大脑触手」折叠卡片 → 点「展开接入面板」。
3. **一键接入 / 拔除**：每个客户端卡片右侧一枚按钮，调用 `wb_bridge { action: "link" | "unlink", targetId }`；成功后 `bridge.updated` 触发 `/state` 自动刷新徽标。
4. **含手动修改时**：卡片显示 `⚠ 含手动修改` + 橙色安全提示，并额外给出「强制覆盖」按钮（显式 `force: true`），绝不在未确认时覆盖用户私货。
5. **自定义客户端**：填入任意兼容技能目录（绝对路径或工作区相对路径）→ 点「接入自定义目录」，内部以 `targetId:"custom"` + `customDir` 调用。
6. **唤醒口令**：口令条展示内核下发的口令，点「一键复制」写入剪贴板（不可用时回退为直接显示口令，不静默失败）。
7. **活说明书**：点「展开 5 大场景速查」首次按需请求 `GET /manual`，渲染 5 张场景速查卡与 `/manual` Markdown 原文；收起再展开复用缓存，接入/拔除后自动失效或刷新，避免展示过期状态。

## 三、设置页「减法对齐」前提（同单落地）

- 移除顶部独立醒目的「一键绑定当前工程为主控」主按钮。
- 仅当 `state.coordinatorSessionId` 以 `external:` 开头时，展示次要紧凑链接「切换回当前对话接管主控」，点击显式 `{ force: true }` 调用 `POST /bind`。
- 当前对话已接管时只显示状态文案；未绑定时显示「主控：尚未绑定」。

## 四、如何验证

在隔离工作区执行：

```bash
npm run verify
```

本单实测结果（2026-12-05）：

- `npm run typecheck`：通过
- `npm run check:parts`：`Parts check passed: zero cross-part imports, all modules within LOC limit, loader & scripts syntax valid.`
- `npm run test`：**18 个测试文件 / 208 个用例全部通过**
- `npm run build`：成功产出 `client/index.js` 与 `kernel.mjs`

专项用例覆盖（`parts/virtual-cursors/index.test.ts` 末尾 describe）：

1. 抽屉「外部插件面板」渲染 `client-bridge` 磁贴，点击后打开独立浮窗，5 个目标卡顺序与徽标正确（已接入 v1 / 本机已检出 / 未安装 / 含手动修改）。
2. 设置页折叠卡与浮窗**同源渲染**：两处目标 id 集合与顺序完全一致，compact 标记分别为 `true/false`。
3. 首次展开才请求 `/api/workbench-v2/manual`（断言 URL 精确匹配），渲染 5 张场景卡 + Markdown；收起再展开不重复请求。
4. 点接入/拔除/强制覆盖/自定义目录分别断言 `POST /tool` 的 `wb_bridge` 载荷（含 `force:true`、`customDir`），并在成功后清空自定义目录。
5. 绑定减法：`external:antigravity` 显示切换链接并发出 `{force:true}` 的 `/bind`；原生主控只显示状态且不存在「一键绑定」按钮。
6. 源码闸门：`37-client-bridge.js` 严格 ES5（无 `=>`/`const`/`let`/模板字符串）且 ≤240 行；样式与 `/manual`、`bridge.updated` 均已进入最终 bundle。

## 五、已知边界

- 本次为前端接线，未改动后端 `parts/client-bridge`（工具、指纹校验、`/manual` 路由均已存在）。
- 真实磁盘写入/拔除需在装了外部客户端的机器上验证；本单在隔离 worktree 中以假 DOM 驱动真实 bundle 验收，真机可用性由黑盒 QA 复验。
- 活说明书缓存会在接入/拔除成功后失效（展开态则立即重取），以保证状态真值不陈旧。

# `dsh-workbench-v2` 现状与交接文档（Handoff）

> **更新时间**：2026-11-29 01:40（UTC+8）  
> **本地 Git 仓库**：`C:\Users\hp\.gemini\antigravity\scratch\dsh-workbench-v2`（分支 `main`，纯本地离线仓，**严禁推远端**）  
> **已安装并运行中的宿主**：DeepSeek Harness Desktop（`C:\Users\hp\.dsh\profiles\desktop`，Node `v24.22.0`）

---

## 一、30 秒极速现状（三波第一性原理收敛已全部落地）

1. **三波收敛全部交付并绿灯通过 `npm run verify`**（`tsc --noEmit` 0 错、`check:parts` 0 跨零件导入/全部 ≤ 350 行、`vitest` **16 套件 / 154 用例全绿**、`esbuild` 产出最新内核 + `client/index.js` + `parts-manifest.json`）：
   - **Wave 3 · 通用 ACP JSON-RPC 2.0 over stdio USB-C 外源路由槽（`parts/external-router/`）**：
     - 彻底替换旧 `stream-json` 文本转接，实现零依赖原生 ACP Client（`acp-client.ts` + `acp-permissions.ts`），默认自动发现本机 `agy acp --stdio`（27 个模型，全量声明 `inputModalities: ["text", "image"]`），并支持任意自定义 ACP 协议 CLI。
     - **实机验证通过**：① 原生图片多模态（经 DSH `attachments.readImage` 传给 ACP，4×4 红色 PNG 识别为「红色」）；② 按会话 `session/new.mcpServers` 动态注入 `dsh-workbench-v2`（**零污染全局 `~/.gemini/config/mcp_config.json`**），成功调用实机 `wb_surface(catalog)`；③ 白盒思考与工具进度流式输出进 DSH `reasoning-delta` 折叠区；④ `session/request_permission` 桥接至 DSH 原生 `approval.request()`，叠加一刀切防误杀红线 fail-closed 拦截。
   - **Wave 1 · 按工作区隔离内核 + 删影子假环境 + 救活四块桌面真实面板**：
     - **彻底删除 `tools/ui-harness/`** 影子模拟后端，清理 `.gitignore`。
     - 底板新增 4 个自装配生命周期槽（`contributeState` / `registerRoute` / `onToolResult` / `onPrepareWorker`）；`loader/workspace-pool.js` 实现多工作区独立内核池与 `.worktrees/<ticketId>` 路径安全回溯（Worker worktree 永不劫持主工作区）。
     - `blueprint-board` 自注册真实 `tickets` / `blueprint` / `previews` 状态与安全只读 `/preview` 路由（仅允许已注册预览且强校验目录越界 403）。
     - `parts/virtual-cursors/client/*.js` 修复全部 4 处前端断链：`Overlay` 挂即连 SSE + 监听全部 12 类命名事件；原型沙盘真实 `<iframe>`/`<img>` 交互渲染与版本切换；蓝图/草稿本读真实磁盘节点与未关闭草稿；任务看板修复 404 `/intervene` 改为真实 `POST /api/workbench-v2/tool`（`wb_ticket(intervene)` 落盘并 `steer` 直推活跃 Worker）；补齐全部 `data-cursor-anchor` 语义光标锚点。
   - **Wave 2 · 拥抱 DSH 原生能力做减法 + 接活其余 4 个休眠零件**：
     - 新增 1 步轻量快单 `wb_ticket({ action: "quick", title, goal, roleId?, verifyHint? })`。
     - `worktree-isolation` 接入 `onPrepareWorker` 与 `qa.reviewed(pass)` 串行先验后合（`git merge --no-commit --no-ff` 冲突自动 `git merge --abort` 且保留现场通知主控；自动写 `.git/info/exclude` 防止 `.worktrees/` 被误暂存）。
     - `knowledge-vault` 挂出原生 `wb_vault`（`search` / `write` / `index`，写入即重建 SQLite FTS5 索引）。
     - `temporal-pulse` 挂接 DSH 原生 `tools/post-execute`（`additionalContexts`），仅在有未读 `wb_sync` 跨代理消息时尾部追加 `<sync-pulse>`（静默 0 字节，时钟交由 DSH 原生 `dsh-time-context`）。
     - `execution-guard` 在 DSH 宿主内设 `deferRepeatToHost: true`（通用重复提醒交由 DSH 原生 `dsh-repeat-tool-reminder`，保留一刀切防误杀 + 写前真语法检查 + 空转护栏）；`session-rotation` 退位为按需冷启交接包（日常压缩交由 DSH 原生 `dsh-compaction-basic`，绝不擅自切走人类当前对话窗口）。

---

## 二、用户核心设计哲学与已拍板铁律（严禁违背）

1. **沟通风格**：用户具备化学/实验科研背景，偏好第一性原理、直白诚实、零吹捧；面向中文开源社区（`README.md` 中文主文档、`README.en.md` 英文文档）；**严禁任何 V1 黑话**（`管家`、`主人直令`、`归属小窗`、`闲时做梦`、`住户视角`、`资产卡`、`场景卡`、`错误卡`、`走廊`、`手边记账本`、`Auto-Dream`）。
2. **第一性原理主轴**：消除非均相界面信息损耗、消灭影子双轨世界、能借 DSH 原生能力就不自建重复系统。
3. **硬红线**：
   - **一刀切防误杀红线**：任何代理（含主控与 ACP 权限桥）执行杀进程命令必须经人类当场明确批准；仅 `DeepSeek Harness` 具备用户常驻重启授权（启动须用 `Win32_Process.Create` 脱离 runner Job Object）。
   - **零远端推送**：纯本地离线仓 `main` 分支，**严禁 `git push`**。
   - **零跨零件耦合**：`parts/A` 绝不 import `parts/B`，全部非测试源码 ≤ 350 行（`npm run check:parts` 强卡）。
   - **严禁读取/泄露任何 API Key 或凭据文件**；严禁绕过任何权限校验或探测未公开私有接口。

---

## 三、关键文件索引

| 文件 | 作用 |
| :--- | :--- |
| [docs/blueprint.md](./blueprint.md) | 收敛后的单一事实源蓝图（三波架构 + 全部已核实 DSH/ACP 契约） |
| [loader/index.js](../loader/index.js) & [loader/workspace-pool.js](../loader/workspace-pool.js) | 不可变保护壳、多工作区内核池、`.worktrees` 路径安全回溯、`tools/pre-execute` & `tools/post-execute` 桥 |
| [core/contracts.ts](../core/contracts.ts), [core/kernel.ts](../core/kernel.ts), [core/entry.ts](../core/entry.ts) | 5 大正交契约 + 4 个自装配槽 + 14 零件装配与状态汇总 |
| [parts/external-router/](../parts/external-router/) | 零依赖通用 ACP JSON-RPC 2.0 over stdio USB-C 客户端、权限桥、多模态协议与自动发现 |
| [parts/overlay-drawer/](../parts/overlay-drawer/) & [parts/virtual-cursors/client/](../parts/virtual-cursors/client/) | 语义面板布局、动态路由桥、真实数据毛玻璃浮窗与语义光标锚点 |
| [parts/blueprint-board/](../parts/blueprint-board/) | 三面蓝图、安全 `/preview` 路由、正式单 + 一步快单 `quick`、实时干预 |
| [parts/worktree-isolation/](../parts/worktree-isolation/) & [parts/session-orchestrator/](../parts/session-orchestrator/) | 工单隔离准备、实时干预 `steer` 推送、QA `pass` 先验后合与冲突安全中止 |
| [parts/knowledge-vault/](../parts/knowledge-vault/) & [parts/temporal-pulse/](../parts/temporal-pulse/) | 原生 `wb_vault` FTS5 读写工具与零字节静默 `wb_sync` 尾脉冲 |

# `dsh-workbench-v2` 换号无缝交接文档（Handoff）

> **交接时间**：2026-11-28 16:22（UTC+8）  
> **本地 Git 仓库**：`C:\Users\hp\.gemini\antigravity\scratch\dsh-workbench-v2`（分支 `main`，纯本地离线仓，**严禁推远端**）  
> **已安装并运行中的宿主**：DeepSeek Harness Desktop（`C:\Users\hp\.dsh\profiles\desktop`，Node `v24.22.0`）

---

## 一、给新账号的 30 秒极速现状

1. **核心代码与构建全部绿灯**：
   - `dsh-workbench-v2` 现有 **13 个零跨零件耦合模块** + 不可变代理热切壳 `loader/index.js` + 客户端打包 `client/index.js`（已 1:1 还原定稿原型沙盘 `sandbox/tabletop-v2-sandbox.html` 的右下角 300px 抽屉 + 独立可拖缩钉住毛玻璃浮窗 + Figma 虚拟光标 + DSH 原生 `settings.section` 全中文开关页）。
   - `npm run verify`（`tsc --noEmit` + `check:parts` 0 跨零件导入/全部 ≤350 行 + `vitest` 15 文件 / 141 用例 + `esbuild` 构建）全绿；实测热切换在途 0 丢弃、崩溃 **64ms 自动回滚**；动态关闭零件可实时注销 DSH 原生工具表。
2. **本机 DSH Desktop 已清理并上线最新 V2**：
   - 已安全卸载清理旧版 **V1 `dsh-workbench`** 与旧版 **`dsh-workflow-guard`**（备份均保留在 `C:\Users\hp\.dsh\profiles\desktop\package.json.bak-pre-v2`、`package.json.bak-pre-v1-delete`、`package.json.bak-pre-wg-delete`）。
   - `dsh-workbench-v2` 通过 `link:` 挂载进 `desktop` profile，当前已重启并运行中，**13/13 中文零件全部 `active`**，虚拟光标误露为第 5 块核心面板的视觉 Bug 已修复。
3. **本机 DSH 桌面端首次零外部脚本端到端自举已跑通**：
   - 经 `POST /api/workbench-v2/bind` 与 `/tool` 派发 `T-0001`（重构前端按沙盘还原独立浮窗）→ DSH 原生 `sessionController` 在左侧栏自动拉起 `worker.dev` 会话并 `steer` 推单 → Worker 自主施工交卷 `wb_submit` → 0.3 秒后自动懒拉起 `qa.blackbox` 会话完成验收归档至 `tickets/done/T-0001/`。

---

## 二、用户核心设计哲学与已拍板铁律（新账号必读，严禁违背！）

1. **背景与沟通风格**：
   - 用户有**化学/实验科研背景**，偏好线性直白、第一性原理推导、不绕弯子、绝不吹捧；面向**中文开源社区**（根目录 `README.md` 为中文主文档，英文在 `README.en.md`）；**严禁任何 V1 内部黑话**（`管家`、`主人直令`、`归属小窗`、`闲时做梦`、`住户视角`、`资产卡`、`场景卡`、`错误卡`、`走廊`、`手边记账本`、`Auto-Dream`）。
2. **统领全局的架构主轴——「消除非均相界面导致的信息传递损失」**：
   - 所有外接摩擦与内生摩擦的共同根因都是「多相界面 / 影子双轨世界」。
   - **反防御式黑名单、反过程官僚填表、反埋点监控大盘**：不用写 500 条提示词禁令或 5 秒关窗埋点，而是靠**正向结构、物理能力封闭、端到端诚实回执（如 `wb_surface` 0 连接必报 `rendered: false`）与复用 DSH 原生底层能力**解决。
   - **已核实 DSH 安装包内自带的 338 个 `@deepseek-ai/*` 原生插件**：可直接借用 `sessionController`、`tools.register` 注销句柄、`tools.restrict`、`systemPrompt.section`、`settings.section`、`shell.overlay`、`ctx.llm.registerAdapter`、`dsh-agent-loop`、`dsh-acp`、`dsh-agent-team`、`dsh-tool-subagent-control`、`dsh-typert-protocol`，绝不重复造国中之国。
3. **已拍板的 6 条硬红线（已落地代码，后续不可破坏）**：
   - **一刀切防误杀软件红线（`parts/execution-guard/`）**：任何代理（**包含主控路由层**）只要 shell 命令含 `Stop-Process / taskkill / kill / pkill` 等杀进程动作，一律拦截，**必须上报人类本人当场同意**，路由层无权私自放行。
   - **保护人类注意力（`parts/role-confinement/`）**：Worker 与 QA 物理拔掉 `ask_user*` / `user_questions` 弹窗工具；缺工具或阻塞只向路由层汇报，路由层能决就决，决不了再翻译成人话找用户。
   - **跨会话投递禁死排队（`loader/index.js` + `parts/session-orchestrator/`）**：默认走 `steer` 插入投递（空闲回退 `queue`），绝不卡在 `queue` 干等人类点下一轮；`sessionController.prompt` 的 `content` 必须是内容块数组 `[{ type: "text", text }]` + 第二参数 `AbortSignal`；且 `send` 成功后才落账去重，跨进程写 `.workbench/sessions.json` 必须持 `.lock`。
   - **通用黑盒验收铁律（`parts/blackbox-qa/`）**：① **考生不得自建考场**（QA 严禁直接复用 Worker 自编的模拟后端或假夹具）；② **替身环境永不签发最终 `pass`（No-Mock-Pass）**（Mock 跑通仅算逻辑自检，未在真实宿主/真实下游验真的链路必须标 `missingBlocks` 待真机复核）；③ 实测出现静默数据/通知丢失或竞态孤儿资源一律禁判 `pass`。
   - **彻底运行期零件化（`parts/dropin-parts/`）**：`.workbench/parts/` 支持单文件 `.mjs/.ts` 与带 3 行 `# @wb-part` 声明头的 `.py` 零编译热收录成原生工具并进设置页开关，反转能量差，消灭 Flash 写外挂脚本的诱因。
   - **中文社区核心兼容性卖点——无海外 API 门槛的异构可插拔路由层**：执行层与 QA 原生跑便宜快速的 DeepSeek Flash Max，路由层（低频高智商）支持通过通用 `AgentRuntimeDriver`（含 `mcpEndpoint` 把 DSH 自定义插件反哺给外部 Harness）或 `ctx.llm.registerAdapter` 插拔用户手里已有的任何外部 Agent / CLI / SDK / 订阅客户端（如 Antigravity SDK、Claude Code、Codex 等）。
4. **常驻授权与安全约束**：
   - 用户已授予常驻授权：**重启 DSH 进程**（仅限 DSH，其他软件严禁擅杀）；启动 DSH 桌面端须用 `Invoke-CimMethod -ClassName Win32_Process -MethodName Create` 脱离工具 runner 的 Job Object，否则命令结束会连带杀掉 DSH。
   - 严禁读取/打印/泄露 `DEEPSEEK_API_KEY` 或任何凭据文件；严禁破解/探测未公开私有接口；严禁推送任何远端 Git 仓。

---

## 三、关键文件索引（按需即读，不必通读）

| 文件 | 作用 |
| :--- | :--- |
| [README.md](../README.md) / [README.en.md](../README.en.md) | 中文主文档 / 英文文档 |
| [docs/blueprint.md](./blueprint.md) | 完整收敛蓝图（含第十章六条消相铁律） |
| [parts-manifest.json](../parts-manifest.json) | 自动生成的 13 零件 + 工具机读清单 |
| [loader/index.js](../loader/index.js) | 不可变热切外壳（含动态工具注销、`sessionController` 桥、`pendingRole` 封工具、`tools/pre-execute` 机械防线、`systemPrompt.section` 80-token 路标） |
| [core/contracts.ts](../core/contracts.ts) & [core/entry.ts](../core/entry.ts) | 5 大正交接口（含 `AgentRuntimeDriver.spawn.mcpEndpoint`）与 13 零件装配 |
| [parts/execution-guard/index.ts](../parts/execution-guard/index.ts) | 一刀切防误杀 + 重复熔断 + 空转熔断 + 写前语法检查 + 重启续接 |
| [parts/dropin-parts/index.ts](../parts/dropin-parts/index.ts) | `.workbench/parts/` 单文件 JS/TS + Python 热收录槽 |
| [parts/session-orchestrator/](../parts/session-orchestrator/) | 零配置会话绑定、backlog→worker 推单、in-review→QA 懒拉起、跨进程锁 |
| [parts/virtual-cursors/client/](../parts/virtual-cursors/client/) | 沙盘还原的 300px 右下角抽屉 + 独立浮窗 + 原生 `settings.section` |
| [scripts/external-agent-driver.mjs](../scripts/external-agent-driver.mjs) & [scripts/mcp-bridge.mjs](../scripts/mcp-bridge.mjs) | 通用外源 Agent stdio JSONL 驱动 + 通用 MCP 反哺桥 |
| [sandbox/tabletop-v2-sandbox.html](../sandbox/tabletop-v2-sandbox.html) | 用户已定稿的交互原型沙盘 |

---

## 四、下一账号接手后的精确待办清单（按优先级）

- **P0 · 打通「在 DSH 聊天框里直接与外部强路由层（Antigravity 官方 SDK）对话」的首个实测样板**  
  - 上一轮已核实：本机目前只装了 `Antigravity.exe` GUI，尚未安装 `agy` CLI 或 `google-antigravity` Python SDK；用户已同意先试装官方公开 SDK（`pip install google-antigravity`，参考内置技能 `antigravity_guide/references/sdk.md`）做真机验证。
  - 目标：① 安装并核验本机 `google-antigravity` SDK 认证与流式 `Agent.chat()`；② 基于 `scripts/external-agent-driver.mjs`（和/或 DSH 原生 `ctx.llm.registerAdapter`）搭出可插拔桥接，并把 DSH 自定义工具通过 `mcpEndpoint` 反哺进去；③ 实测真实首字延迟、多轮手感与工具联动，给中文社区产出第一个「免海外 API 购买、DSH 原生包裹外部强路由层」可复现样板。
- **P1 · 落实「考生不得自建考场 / 替身禁签 `pass`」到真机验收靶场**  
  - 把 `T-0001` 留下的 `tools/ui-harness/server.mjs` 里手写的假 `PANELS/PARTS` 替换为直接挂载真实打包产物 `dist/active.json` 的 `bootKernel().attachWebServer(...)`，消灭「假后端通过但真机多出第 5 块窗」这类自证漏洞。
- **P2 · 用户真机手感验收与细节打磨**  
  - 核对重启后的 DSH Desktop 4 块核心卡片浮窗 + DSH 原生「设置 → 工作台」开关交互、角色模型覆盖、单文件 Drop-in 零件一键生成与实时生效体验。
- **P3 · 开源发布收尾**  
  - 清理仓库根目录未跟踪的实验运行态文件（如 `tickets/`、`blueprint.json`、`preview/`、`tools/ui-harness/out/`），核对 `.gitignore` 与 `LICENSE`、补充中文开源贡献指南与录屏/截图演示。

---

## 五、换号后直接粘贴的开场提示词

> 请直接读取 `C:\Users\hp\.gemini\antigravity\scratch\dsh-workbench-v2\docs\HANDOFF.md` 接手项目，严格遵守其中的设计哲学与红线（不重复踩坑、不用 V1 黑话、不推远端仓）。读完后向我简要确认现状，然后直接从 **P0（试装官方 `google-antigravity` Python SDK 并打通 DSH 内原生与外部强路由层对话 + 实测延迟与手感）** 开干。

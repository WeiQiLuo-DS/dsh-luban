# T-0003 黑盒验收 · 独立证据（QA 现场）

> 验收人：黑盒 QA（独立于 worker.dev）
> 时间：2026-12-03
> 对象：隔离 worktree `.worktrees/slot-1`（branch `worktree/T-0003`，HEAD 98b4bfb + 6 个客户端源/测试文件 + 重建的 client/index.js）
> 环境：**真实 DSH Web**（temp profile `wb-t0003`，`dsh --profile wb-t0003 --port 10978`，真实 Chromium；非仿真 harness）；真实蓝图数据来自主仓 `.workbench/blueprint.json`（version 49，20 节点，2 个 previews）。

## 1. 自动化复跑

- `npm run verify` 退出 **0**：typecheck、check:parts、vitest **16 files / 159 tests 全绿**、build 成功（release v1796305196162）。
- 产物：`node --check client/index.js` 退出 0；零 `import/export`；含 `toggleInlinePreview` / `resolvePreviewItem` / `data-bp-inline-preview` / `data-bp-open-preview-panel` / `wb-bp-inline-frame`。
- `git status` 仅 6 个客户端/测试文件；`parts-manifest.json` 仅换行 churn，已还原为**零内容变动**（与并行单零文件冲突）。

## 2. 真实 DSH UI 8/8（截图见 evidence/）

| 项 | 实测 |
| --- | --- |
| A1 真实蓝图面板 | 20 个章节、5 个 `data-bp-preview` 胶囊；总纲 + prototype-sandpit + client-bridge 均有 |
| A2 章节内原地展开 | 点 2.1 节胶囊：本节正文上方出现 `.wb-bp-inline-preview`，iframe **280px**、`sandbox="allow-scripts allow-forms"`、src `/api/workbench-v2/preview/sandbox-v1/...`；预览端点 **200 / 87,132 字节 HTML**；**独立原型沙盘面板数量=0**；胶囊变「▾ 收起沙盘：sandbox-v1」且 `data-active=true`；内嵌块紧邻 `.wb-bp-text`（正文上方） |
| A3 再点收起 | 内嵌消失，独立面板仍为 0 |
| A4 ↗ 独立沙盘大窗 | 打开 `prototype-preview` 独立浮窗，版本选中 **sandbox-v1**，iframe src 为该版本 |
| A5 折叠联动 | 折叠 2.1 节后内嵌隐藏；展开后按原状态回来 |
| A6 双节独立 | 同时展开 2.1(sandbox-v1) 与 6.2(client-bridge-v1)：内嵌块 **2 个**、各自 src 正确、独立面板 0、互不影响 |
| A7 总纲 | 总纲胶囊原地展开 `data-bp-inline-preview="__overview__"`，标题「🏔 总纲沙盘：…」，src sandbox-v1，独立面板 0 |
| A8 暗色 | 容器底色 `rgba(51,112,255,.03)`→`.09`、边框 `.28`→`.42`；内嵌容器随主题适配（iframe 内原型自身仍是浅色，属原型自身主题） |
| 运行期 | Runtime/Log errors = **0** |

关键截图：
- `02-inline.png`：2.1 节原地内嵌真实沙盘，正文仍可读，未弹独立窗
- `03-independent.png`：点 ↗ 后才出现独立原型沙盘
- `04-two-inline.png`：2.1 + 6.2 两节各自内嵌
- `05-overview.png`：总纲原地展开
- `06-dark.png`：暗色容器适配

## 3. 发现 / 边界

1. **本单核心路径全部真机通过**：内嵌沙盘不抢焦点/不弹窗、280px、真实原型可加载、沙箱隔离（无 `allow-same-origin` 是有意为之，父页读不到 contentDocument 属正确隔离）、折叠联动、双节独立、总纲、暗色容器。
2. **图片型版本与未加载版本回退**：真实 previews 只有 HTML 原型，未在真机出现图片版本；这两条由单测覆盖，本次未做黑盒。属边界，不阻断。
3. **内嵌高度固定 280px**（工单明确）、开合状态只在内存（刷新回全部收起）、内嵌与独立窗互不同步——usage-guide 已声明为既定边界。
4. **2.2 蓝图章节的其他切片**：蓝图 2.2 还描述「章节悬浮草稿 📝 N / 原地批注 / 一键跳回主控」；本单只交付「章节内原地沙盘」切片（真实 UI 有 + 批注按钮，但草稿/跳回未在本单验）。不要把 2.2 整节标为全完成，建议后续单验收草稿与跳回链路。
5. `dsh plugin` 临时 profile 首次启动时 App 自动落到默认工作区（无蓝图），已用产品自带 `/api/workbench-v2/bind` 绑定主仓后测试；这是测试环境准备步骤，不是 T-0003 缺陷。

## 4. 蓝图核查（2.2 活蓝图）

- 本单交付的「章节内原地沙盘」与蓝图 2.2 描述一致：总纲/章节胶囊、原地展开、不强制弹窗、可再点收起、可切独立大窗、按章节记忆开合、暗色适配。**无本单切片滑坡**。
- 上游 T-0002 浮窗/铺满/预览版本基线已 done；真实蓝图与 previews 数据可用。
- 下游缺口：2.2 的章节悬浮草稿、原地批注推送、一键跳回主控仍需各自验收；图片型原型/缺失版本回退需在支持的版本上补真机验证。

## 5. 判定

**PASS（T-0003 章节内嵌沙盘切片）**：8/8 真实 DSH UI 断言通过，`missingBlocks` 为空。2.2 其他切片与图片/回退边界已在 blueprintCheck 列明。

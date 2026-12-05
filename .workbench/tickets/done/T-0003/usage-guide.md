# T-0003 使用指南 · 活蓝图章节内原地折叠展开关联沙盘预览

## 一句话

活蓝图里凡绑定了原型的章节（以及总纲），标题旁的胶囊改成「🏔 展开沙盘：xxx」——点一下就在**本节正文上方原地推开**内嵌沙盘框，边读本节机制边点按原型；再点「▾ 收起沙盘」即收。想全屏比对时点内嵌框右上「↗ 独立沙盘大窗」才弹独立浮窗，**读蓝图不再被强制弹窗打断**。

## 交付物（改了什么）

| 文件 | 作用 |
| --- | --- |
| `parts/virtual-cursors/client/10-store.js` | 初始状态新增 `inlinePreviewSections: {}`（按章节键记录内嵌沙盘开合） |
| `parts/virtual-cursors/client/05-style.js` | 新增 `.wb-bp-inline-preview`（`display:grid;gap:6px;padding:8px`，圆角边框 + 浅蓝底）与 `.wb-bp-inline-frame`（`width:100%;height:280px;min-height:200px;border-radius:7px;border+背景`）；补两条 `html[data-theme=dark]/body[data-theme=dark]/body.dark` 暗色适配 |
| `parts/virtual-cursors/client/34-blueprint.js` | 新增 `toggleInlinePreview(secKey)`、`resolvePreviewItem(state, verId)`（含未加载时 `{versionId,filePath:"",label:verId}` 回退）、`inlinePreviewBlock(...)`；章节头部 `data-bp-preview` 胶囊改为点击 `toggleInlinePreview(n.id)`，文案 `(inlineOpen ? "▾ 收起沙盘：" : "🏔 展开沙盘：") + versionId`，带 `data-active`；在 `!collapsed && inlineOpen && n.previewVersionId` 时于 summary 上方渲染内嵌块（顶部小栏含原型标题 + `data-bp-open-preview-panel` 的「↗ 独立沙盘大窗」+「收起」按钮，下方 `previewBox(verObj, "wb-bp-inline-frame")`）；总纲头部 `bp.previewVersionId` 同样支持原地展开/收起（`secKey = "__overview__"`） |
| `parts/virtual-cursors/client-overlay.js` | `__internals` 导出 `toggleInlinePreview`、`resolvePreviewItem` |
| `parts/virtual-cursors/index.test.ts` | 新增用例覆盖：默认收起 → 点胶囊原地展开 iframe 且**不弹** `prototype-preview` → 再点收起 → 折叠章节时内嵌块隐藏、展开回来仍在 → `↗` 呼出独立大窗并选中该版本 → 总纲 `__overview__` 同样展开 → 未加载版本的 `resolvePreviewItem` 回退 → 图片型版本内嵌为 `<img>` 而非 iframe |
| `client/index.js` | 由 `npm run build` 重新生成（零 ESM，`node --check` 通过） |

约束遵守：只改前端客户端源片 + 测试 + 构建产物；`core/` 与其他后端零件零改动，`parts-manifest.json` **零内容变动**（build 换行符 churn 已还原）。

## 安装与生效

```bash
cd <本 worktree>          # 例如 .../dsh-workbench-v2/.worktrees/slot-1
npm run verify            # typecheck + check:parts + vitest + build（会重建 client/index.js）
```

装进一个临时 profile 观察（不要覆盖正在用的主 profile）：

```bash
dsh plugin --profile wb-t0003 add <本 worktree 绝对路径>
dsh web --profile wb-t0003      # 或直接打开桌面端并切到 wb-t0003
```

刷新页面后打开右下角「🧰 工作台」→「📐 蓝图与草稿本」。

## 日常操作

1. **章节内原地展开**：章节标题右侧「🏔 展开沙盘：sandbox-v1」→ 本节正文上方出现内嵌沙盘框（固定 280px 高、圆角浅底），胶囊变「▾ 收起沙盘：sandbox-v1」并高亮；**不会再弹独立浮窗**。
2. **原地收起**：再点同一胶囊，或点内嵌框右上「收起」。两种方式等价。
3. **需要全屏时再开大窗**：点内嵌框右上「↗ 独立沙盘大窗」→ 弹出 `原型沙盘` 独立浮窗并自动选中该版本（与「↗」对应的版本一致）。
4. **总纲同款**：总纲头部「🏔 展开沙盘：sandbox-v1」同样原地展开总沙盘，小栏标题显示「🏔 总纲沙盘：…」。
5. **折叠联动**：点章节 `▾` 折叠后内嵌块随之隐藏；再 `▸` 展开，内嵌框按原状态回来（开合状态按章节记在 `inlinePreviewSections`）。
6. **图片型原型**（`.png/.jpg/.svg` 等）内嵌为图片并 `object-fit:contain`，不是 iframe。
7. **暗色主题**下内嵌容器底色与边框自动适配。

## 开发与验收

### 自动化（本次已执行）

```bash
npm run verify     # tsc --noEmit + check:parts + vitest run + npm run build
```

- 结果：**16 个测试文件 / 159 个用例全绿**，`check:parts` 通过（零跨零件引用、全部源片 ≤ 350 行），build 产出 `client/index.js` 与 kernel release。
- 本零件单测：`npx vitest run parts/virtual-cursors` → **15/15 通过**（含新增的原地展开用例）。
- 产物体检：`node --check client/index.js` 通过；零 `import/export`；`toggleInlinePreview` / `resolvePreviewItem` / `data-bp-inline-preview` / `data-bp-open-preview-panel` / `wb-bp-inline-frame` 均已出现在产物中。
- 语法红线：本次改动的三个源片只用 `var`/`function`（无 `const`/`let`/箭头函数/模板字符串）；`34-blueprint.js` 245 行、`05-style.js` 147 行、`10-store.js` 220 行，均在 350 行内。

### 黑盒验证步骤（在隔离 worktree 起浏览器实测）

> 说明：本槽位没有可用的浏览器 harness（仓库未提交 `tools/ui-harness`，本地也没有 React 运行时），因此**我没有在真浏览器里跑过**；下面步骤是给 QA／真机复核用的可复现路径。好消息是**本工程真实蓝图已经带好绑定**，用真数据就能验：总纲 `previewVersionId = sandbox-v1`，章节 `prototype-sandpit` = `sandbox-v1`，章节 `client-bridge` / `cross-harness-and-onboarding` = `client-bridge-v1`（见 `.workbench/blueprint.json`）。

1. 在 worktree 内 `npm run verify`，确认重建出 `client/index.js`。
2. `dsh plugin --profile wb-t0003 add <worktree 绝对路径>`，再 `dsh web --profile wb-t0003`（或桌面端切到该 profile），刷新页面。
3. 打开「🧰 工作台」→「📐 蓝图与草稿本」。**预期**：总纲头部有「🏔 展开沙盘：sandbox-v1」；`prototype-sandpit` 节标题旁有「🏔 展开沙盘：sandbox-v1」；`client-bridge` 节旁是「🏔 展开沙盘：client-bridge-v1」。
4. 点 `prototype-sandpit` 的胶囊。**预期**：本节正文上方原地出现内嵌沙盘框（约 280px 高），蓝图面板**不关闭**、**没有**新弹「原型沙盘」浮窗；胶囊文案变「▾ 收起沙盘：sandbox-v1」且高亮。
5. 在内嵌沙盘里真实点按几下原型，确认可交互（`sandbox="allow-scripts allow-forms"`）。
6. 再点同一胶囊 → 内嵌框收起；点「收起」按钮 → 同样收起。
7. 展开后点「↗ 独立沙盘大窗」。**预期**：弹出「原型沙盘」浮窗，版本标签选中 `sandbox-v1`，并与内嵌框显示同一原型。
8. 滚到 `client-bridge` 节，展开其 `client-bridge-v1` 沙盘；**预期**与第 4 步一致，且与 `prototype-sandpit` 的开合状态互不影响。
9. 点 `prototype-sandpit` 的 `▾` 折叠。**预期**内嵌框隐藏；点 `▸` 展开后内嵌框按原状态回来。
10. 切暗色主题：内嵌容器底色/边框应为深色适配，不出现白底突兀色块。
11. 边界：把后端 `previews` 里的版本临时改名/清空后刷新——内嵌框仍应渲染（回退为以 versionId 作标签），不白屏。

## 工单能力对照

| 工单要求 | 证据 |
| --- | --- |
| 1. `10-store.js` 初始状态加 `inlinePreviewSections: {}` | 已加；测试用例以该键预置展开态验证「挂载即渲染」 |
| 2. `05-style.js` 新增 `.wb-bp-inline-preview` / `.wb-bp-inline-frame`（含暗色） | 样式逐字对齐工单规格（grid/gap 6px/padding 8px/280px/200px/圆角 7px）；两条暗色规则 |
| 3. 胶囊点击原地展开、文案与 `data-active`、`!collapsed && inlineOpen && n.previewVersionId` 才渲染、summary 上方、小栏含标题+`data-bp-open-preview-panel`+收起、`previewBox(verObj,"wb-bp-inline-frame")`、总纲 `__overview__` 同款 | 新用例逐步断言（含「不弹独立面板」与折叠联动）；`find` 断言内嵌 iframe 的 `src` 命中 `/api/workbench-v2/preview/sandbox-v2/`、`className` 为 `wb-bp-inline-frame` |
| 4. `client-overlay.js` 导出 `toggleInlinePreview` | 已导出（并一并导出 `resolvePreviewItem` 便于测试） |
| 5. 测试覆盖展开/收起/独立大窗，且 `npm run verify` 全绿 | 新用例 + 全量 `159/159`；本零件 `15/15` |
| 仅改前端客户端文件、`parts-manifest.json` 零变动 | `git status` 仅 5 个源/测试文件 + 重建的 `client/index.js`；manifest 内容 diff 为空 |

## 已知边界

- **未做真浏览器验收**（原因见上），内嵌框的实际视觉（280px 高度观感、`sandbox` iframe 在你的 DSH 版本里的加载策略、暗色底色）需 QA 真机确认。单测只能证明 vnode 结构与交互状态正确。
- 内嵌框高度按工单固定 280px，不随面板缩放伸缩；需要更大画面请用「↗ 独立沙盘大窗」。
- 开合状态存在内存 store（不落 localStorage），刷新页面后回到全部收起。
- 章节折叠时内嵌块隐藏但开合状态保留，展开回来仍是打开态（这是刻意行为，非缺陷）。
- 同一版本可同时出现在「内嵌」与「独立大窗」，两处互不联动（独立大窗的版本切换不会改内嵌框，反之亦然）。

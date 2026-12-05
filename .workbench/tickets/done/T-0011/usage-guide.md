# T-0011 使用与验证说明：前后端 0.1s 双热换芯底座（第 2 次返工后）

## 〇、本次返工修的是什么（QA 阻断项：换芯后批注草稿丢失）

**现象**：自动换芯后约 3 秒（下一轮 `loadState` 轮询触发重绘时），蓝图批注输入框与已输入草稿消失。

**根因（QA 定位准确）**：`hydrateFromHotSwap` 只搬运了一份手写 19 键白名单，`openNoteSectionId`、`noteDrafts`、`collapsedSections`、`openDraftPopoverId`、`previewFeedbackOpen`、`previewFeedbackText`、`questionDrafts`、`showRoleWorkshop`、`showRoleForm`、`roleForm`、`cursorPop`、`previewMode`、`compareLeftId`、`compareRightId`、`boardGroupBy`、`boardQuestionsOpen`、`manualOpen`、`manualData`、`customSkillDir`、`bridgeCardOpen` 等交互/展开态全部留在旧 store；新 store 仍是初始值，于是 `<input data-bp-note-input=…>`（只在 `openNoteSectionId === 节点 id` 时渲染）被卸载。

**修法（已落地）**：删掉白名单，改为「**除极少数瞬态锁外整份继承**」。
```js
var HOT_SWAP_SKIP_KEYS = { busyId: 1, bridgeBusy: 1, manualLoading: 1, capsuleDragging: 1, dragging: 1, resizing: 1 };
```
`hydrateFromHotSwap` 遍历 `Object.keys(snapshot)`，凡不在 skip 表且值不为 `undefined` 的全部整份拷入新 store；仍然只写「同步拷贝」，控制权交给换芯前，换芯后仍是内核可热更的普通代码。
- 为什么只跳这 6 个：把「忙/拖拽/加载」旧锁带进新实例会让新 UI 卡住，必须丢；其余都是用户在意的状态（开着哪个浮窗、草稿、展开/折叠、弹层、分组方式）。
- 顺带修一个隐患：`toast` 现在也会被继承，但它的定时器属于被销毁的旧实例，所以 hydrate 时为新实例**重新武装** 2400ms 清除计时器，避免提示条永久挂住。
- `70-hotswap.js` 把 `loadState` / `loadParts` 挂到 `window.__DSH_WB_LIVE_RUNTIME__`，让「换芯后由新实例执行的下一轮轮询」与测试都能调到同一份实现。

**回归证据**：`parts/virtual-cursors/index.test.ts` 新增用例——打开蓝图浮窗 → 打开 `node-1` 的批注框并写入 `noteDrafts["node-1"] = "HOTSWAP_DRAFT"` → 真实 SSE `client.reload` 换芯 → 断言换芯瞬间 `[data-bp-note-input="node-1"]` 仍在且 `value === "HOTSWAP_DRAFT"`，`openNoteSectionId / noteDrafts / collapsedSections / openDraftPopoverId / boardGroupBy` 全部继承、`busyId` 未被带过去 → 再连续跑**两轮** `loadState()` 并重绘，输入框与草稿依旧在。该用例在旧白名单实现下必然失败。

## 一、这一单交付了什么

**前端（浏览器内原地换芯）**
- 构建产物自带 `var CLIENT_BUNDLE_HASH = "<12 位内容哈希>";`（内容寻址，见第 2 次返工前的修复）。
- `slots.register` 挂两个稳定不死的宿主组件 `OverlayHost` / `SettingsHost`，每次渲染委托 `window.__DSH_WB_LIVE_RUNTIME__`，不额外加层级、不重复注册插槽。
- 换芯触发：SSE `client.reload`，或 `/state.clientBundleHash` 与当前**已加载哈希**不一致。
- 换芯动作：fetch 新包 → 临时接管 `window.__ModuleLoader__.load` 捕获注册并执行 `factory(require)` → 旧运行时 `disposeRuntime()`（关 EventSource、清光标 TTL/toast 定时器、摘 visibilitychange/keydown/resize/pointerdown/wheel 监听）→ 提升新运行时并**先把服务端权威哈希记为已加载哈希** → `hydrateFromHotSwap` 整份继承 store（见上）→ 刷新 `<style id="dsh-workbench-v2-style">` → 重连 SSE → 重绘宿主。
- 同一哈希最多换一次；瞬时失败重试一次后放弃并写出「界面热更新失败，继续使用当前版本」。
- 被动节流记录 `lastUserActivityAt`（pointerdown / keydown / wheel，500ms），供 T-0012 双空闲自启读取。

**后端（磁盘真值 + 薄壳指纹）**
- `GET /client-bundle.js`：读磁盘 `<pkgRoot>/client/index.js`，`Cache-Control: no-store`、`application/javascript; charset=utf-8`、`x-workbench-client-hash`（内容哈希）；未构建诚实 404。
- `GET /state`：额外返回 `clientBundleHash`（每次请求按磁盘实时算）。
- `GET /config`：`{ shellHash, diskShellHash, shellDirty, clientBundleHash }`，先等内核就绪再取哈希。
- SSE：`client.reload`、`reload.status` 三处白名单齐（BRIDGE_EVENTS / ALL_SSE_EVENTS / 客户端事件表）。
- `POST /reload`：`status` 报告；`hot`（或 `auto` 且外壳不脏）向全部活跃工作区广播并返回 `{ ok, broadcast, reached, at }`；`restart` / `auto`+`shellDirty` 诚实拒绝（`needsHostReloader:true`，重启归 T-0012）；`cancel` 诚实 `ok:false`。
- `updateConfig` / `togglePart` 在 `pool.reloadAll` 后自动广播 `client.reload`（携带最新哈希）。
- 钩子下沉：`buildPreExecuteCursor` / `wrapToolResultContexts` 在内核包（`core/pulse-hooks.ts`），loader 优先委托、保留旧 v4 兜底。

**命令行**
- `node scripts/wb.mjs reload [--mode auto|hot|restart|status|cancel] [--json]`（非 status 若 `ok:false` 退出码 1）。
- `node scripts/wb.mjs watch [--endpoint <file>] [--api <url>]`：每次重连前重读 `runtime-endpoint.json`，换端口后 1~2 秒自动切并补齐未读里程碑；显式 `--api` 钉死。

## 二、怎么用（人类视角）

1. 改 99% 前端界面代码：`npm run build` → 已打开页面 0.1 秒内原地换芯，不关窗、不闪屏、**正在敲的批注/草稿与已开浮窗原样保留**。
2. 看两侧是否同步：`node scripts/wb.mjs reload --mode status`。
3. 手动催热更：`node scripts/wb.mjs reload --mode hot --json`。
4. 只改 `client/index.js` 内容（不 build、不重启）也会被立即发现（内容哈希变了）。
5. 改了 `loader/*.js`：`status` 显示 `shellDirty: true`，热更浏览器包不够，等 T-0012 的静默自启；本单不假装重启。
6. DSH 换端口：在跑的 `wb.mjs watch` 自动跟过去。

## 三、怎么验（机械可复现）

```
npm run verify          # typecheck + check:parts + vitest + build，259 项全绿
```

本轮（第 2 次返工）新增 1 项关键回归：
- `parts/virtual-cursors/index.test.ts`：批注草稿跨换芯 + 跨两轮 `loadState` 重绘仍在（详见第〇节）。

累计覆盖：
- 内容哈希：构建 `clientBundleArtifact().hash` 与后端 `computeClientBundleHash` 逐字节一致；编辑即变；CRLF 不变；磁盘产物内嵌常量 == 内容哈希（实测 `4e1df4e26614`）。
- 过期发现：改磁盘产物后 `/state`、`/config`、`/reload status|hot`、`x-workbench-client-hash` 同一份新哈希（真实内核 + 真实 HTTP 端口探针跑通，还原内容即回原哈希）。
- 不循环：服务端哈希与文件内常量故意不一致时只换一次，`loadedHashNow() === serverHash`，再次 `/state` 不拉包。
- 换芯保状态：浮窗/抽屉/选版/批注草稿/展开态/弹层继承，旧 `disposeRuntime` 真实副作用生效（旧 EventSource 关闭、新连接建立、`<style>` 原地刷新）。
- 路由与事件：`/client-bundle.js` 200/no-store/正确 content-type/哈希头、未构建 404；`/reload` 四种模式；`togglePart`/`updateConfig` 广播。
- CLI：真实子进程跨端口 watch（~1.2s 切换）+ `reload` 退出码语义。
- 内核钩子：pre-execute 决策与 v4 包装。

## 四、边界与已知限制（不糊弄）

- **需要 `unsafe-eval`**：换芯用间接 `eval` 执行新包；严格 CSP 下会失败——界面保持旧版并提示，不会崩。
- **只换浏览器包**：`loader/*.js` 改动只标记 `shellDirty`，不执行进程重启（T-0012）。
- **同哈希一次**：成功后不再重复；失败重试一次即放弃。
- 状态继承是「整份 store 快照」，纯组件局部状态（动画帧、未入库的 DOM 局部值）不继承——但所有会落进 store 的输入草稿都在内。
- 瞬态锁（busy/拖拽/加载中）故意不继承，避免新实例卡在虚假忙碌态。

## 五、改动清单

新增：`core/client-bundle.ts`、`core/pulse-hooks.ts`、`core/pulse-hooks.test.ts`、`parts/virtual-cursors/client/01-live-runtime.js`、`parts/virtual-cursors/client/70-hotswap.js`、`scripts/wb-watch.test.ts`。
修改：`parts/virtual-cursors/client/{bundle.mjs,client-overlay.js,60-overlay.js,15-api.js,10-store.js,00-core.js}`、`parts/overlay-drawer/{bridge.ts,index.test.ts}`、`parts/virtual-cursors/index.test.ts`、`core/entry.ts`、`loader/{index.js,web-handlers.js,host-config.js,workspace-pool.js,web-handlers.test.ts}`、`scripts/wb.mjs`，以及构建产物 `client/index.js` / `parts-manifest.json`。

提交：`5550cb4`（主体）、`6ccaa09`（哈希内容寻址）、`e71a452`（整份 store 继承，本次）。

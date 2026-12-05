# T-0011 返工验收 · 独立证据（QA 现场）

> 验收人：黑盒 QA（独立于 worker.dev）
> 时间：2026-12-06
> 对象：隔离 worktree `.worktrees/slot-6`（HEAD e71a452 整 store 跨热换芯；工作区干净）
> 环境：真实 DSH App（temp profile `wb-t0011`，端口 10987）+ 真实 Chromium；主仓 blueprint 的 temp 副本工作区。

## 1. 全量校验

- `npm run verify` 退出 **0**：**22 个测试文件 / 259 用例全绿**（新增「热换芯后经过一轮 loadState 草稿仍在」回归）。
- `scripts/wb-watch.test.ts` **3 passed**；构建后 worktree 干净。

## 2. hash 真值同步（上上轮阻断已闭合）

改 `client/index.js` 追加 marker 后：

- `/state.clientBundleHash`：旧 `4e1df4e26614` → 新 `f0b4a9d9dab1`；
- `/config`、`/reload status`、`/client-bundle.js` 的 `x-workbench-client-hash` **全部等于新 `f0b4a9d9dab1`**；
- body 191571B，含新 marker；`content-type: application/javascript; charset=utf-8`、`cache-control: no-store`。
- 证据：`backend-hash.txt`、`hotswap-report.json` H2。

## 3. 自动换芯（不显式 reload）与草稿留存（上轮阻断已闭合）

- 页面打开蓝图浮窗、批注输入 `HOTSWAP_DRAFT`；设置 `window.__QA_NO_RELOAD=1`；
- 修改 bundle 后**不发任何 `/reload` 请求**；页面 15s 内靠 `/state` 自动发现并换芯：
  `window.__QA_HOTSWAP_VERSION==="v2"`、`__QA_NO_RELOAD===1`（无整页刷新）、蓝图浮窗仍在、输入 `HOTSWAP_DRAFT` **即时保留**（H3 PASS）。
- **等待 3s（一个 `/state` 轮询周期）后 H4**：`{hotVersion:"v2", panel:true, input:"HOTSWAP_DRAFT", noReload:1}` —— **草稿仍在、无重复换芯**（H4 PASS）。
- 证据：`hotswap-report.json`（4/4）、`02-after-hotswap.png`。

## 4. 其余能力

- 显式 `reload hot/status/restart/cancel` 语义仍正确；`restart` 诚实 `needsHostReloader=true` 不杀进程。
- 改 `loader/index.js` → `shellDirty=true`；restart/auto 均诚实拒绝；恢复后 `false`。
- `wb.mjs reload` 三模式；`wb-watch` 3 项跨端口真实测试通过。

## 5. 蓝图核查（5.1 第一层）

- **已对齐**：content-addressed hash 全链路实时同步；页面靠 `/state` 自动发现并原地换芯；无整页刷新；浮窗与输入草稿在换芯瞬间及随后一轮 `/state` 刷新后都保留；同哈希不死循环。
- **下游**：第 2 层 `host-reloader`（第 15 零件、双空闲静默自启、Windows 不抢焦点、交接续连）不在本单，`reload restart` 诚实指向 T-0012；不能把 5.1 整体算完成。
- **边界**：真实进程静默重启未测（T-0012）；本单只验第一层热换芯。

## 6. 数据安全

- 用主仓 blueprint 的 temp 副本 bind；用户 `.workbench`/工单未改；temp 已清理。
- 测试后 `git checkout -- client/index.js loader/index.js`，worktree 回到 HEAD e71a452 干净。

## 7. 判定

**PASS（T-0011 第一层前后端双热换芯底座）**：hash 同步、自动换芯、浮窗/草稿跨轮询保留、无整页刷新、同哈希不循环均真机通过；`missingBlocks` 为空。第 2 层 host-reloader 归 T-0012。

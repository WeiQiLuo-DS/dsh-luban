verdict: pass
missing_blocks: []

# T-0011 返工验收报告（用户视角）

## 一、结论

**PASS（T-0011 第一层前后端双热换芯底座）**。上两轮阻断均闭合：bundle 变更后 hash 全链路实时同步；页面不点任何按钮靠 `/state` 自动发现并原地换芯；**换芯后经过 3s（一个轮询周期）批注草稿仍在**；无整页刷新、无重复循环。

## 二、真机结果（App 10987 + Chromium）

- `npm run verify`：**22 files / 259 tests 全绿**；`wb-watch` **3 passed**。
- `/client-bundle.js`：200、191571B、`application/javascript; charset=utf-8`、`no-store`、新 hash header。
- **H2 PASS**：改 `client/index.js` 后 `/state`（4e1d…→f0b4…）、`/config`、`/reload status`、header 四处一致等于新包。
- **H3 PASS**：不发 `/reload`，页面 15s 内自动换芯（`__QA_HOTSWAP_VERSION=v2`）；`__QA_NO_RELOAD=1`（无整页刷新）；蓝图浮窗仍在；输入 `HOTSWAP_DRAFT` 保留。
- **H4 PASS**：再等 **3s**（一个 `/state` 轮询周期），`{hotVersion:"v2", panel:true, input:"HOTSWAP_DRAFT", noReload:1}`——草稿仍在、浮窗仍在、**无重复换芯/无循环**。
- 显式 `reload hot/status/restart/cancel` 语义正确；`restart` 诚实 `needsHostReloader=true` 不杀进程；改 loader 后 `shellDirty=true`，restart/auto 均拒绝。

## 三、下游与边界

- 第 2 层 `host-reloader`（第 15 零件、双空闲静默自启、Windows 不抢焦点、交接续连）不在本单，`reload restart` 已诚实指向 T-0012；不能把 5.1 整体算完成。
- 真实进程静默重启未测（T-0012）；本单只验第一层热换芯。
- 测试用主仓 blueprint 的 temp 副本 bind；用户 `.workbench`/工单未改；temp 已清理；测试后 client/loader 已还原，worktree 干净（HEAD e71a452）。

## 四、判定

**PASS**。hash 同步、自动换芯、浮窗/草稿跨轮询保留、无整页刷新、同哈希不循环全部真机通过；`missingBlocks` 为空。第 2 层 host-reloader 归 T-0012。

## 蓝图滑坡核查与缺口评估

对照蓝图 5.1「前后端双热换芯」第一层（commit e71a452）：
- **已对齐**：改 `client/index.js` 后 `/state.clientBundleHash`（4e1d…→f0b4…）、`/config`、`/reload status`、`/client-bundle.js` 的 `x-workbench-client-hash` 全链路同步等于新包；body 191571B 含新 marker，`content-type`/`no-store` 正确。
- **自动换芯已通过**：不显式 POST `/reload`，页面 15s 内靠 `/state` 自动发现并原地换芯（`__QA_HOTSWAP_VERSION=v2`），`__QA_NO_RELOAD=1`（无整页刷新）。
- **0 丢字已闭合**：换芯瞬间浮窗/批注草稿 `HOTSWAP_DRAFT` 保留；等待 3s（一个 `/state` 轮询周期）后 H4 仍为 `input:"HOTSWAP_DRAFT"`、浮窗仍在、**无重复换芯/无循环**。159 项 hash 回归 + 草稿回归单测在 22 文件/259 用例内。
- **其余**：显式 `reload hot/status/restart/cancel` 语义正确；`restart` 诚实 `needsHostReloader=true` 不杀进程；改 loader 后 `shellDirty=true`，restart/auto 均拒绝；`wb-watch` 3 项跨端口真实通过。
- **下游**：第 2 层 `host-reloader`（第 15 零件、双空闲静默自启、Windows 不抢焦点、交接续连）不在本单，`reload restart` 诚实指向 T-0012；不能把 5.1 整体算完成。
- **边界**：真实进程静默重启未测（T-0012）；本单只验第一层前后端热换芯。
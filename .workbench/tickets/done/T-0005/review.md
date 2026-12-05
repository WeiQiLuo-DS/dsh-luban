verdict: pass
missing_blocks: []

# T-0005 黑盒验收报告（用户视角）

## 一、结论

**PASS（T-0005 跳回主控 + 自动跳回切片）**。真实 `kernel.mjs` + 真 HTTP 后端 **8/8**；真实 DSH Web + 真实 Chromium：蓝图总纲 5/5、显式「保存并回主控」1/1、自动跳回 1/1、工单小窗/沙盘工具栏 2/2；`npm run verify` 17 files / 175 tests 全绿。所有跳回均捕获到真实 `POST /api/workbench-v2/jump-coordinator` 与 Toast；批注只写入临时副本，主仓用户蓝图未改。

## 二、真实环境怎么验的

1. 隔离区 `worktree/T-0005`，`npm run verify` 退出 0；build 产出新 kernel。
2. 真 kernel + 真 `http.createServer`，分别以 **unbound / internal(sessionId) / external:antigravity** 启动，测 register/jump/405/400/状态。
3. 真实 DSH Web（temp profile `wb-t0005`，端口 10980）+ 真实 Chromium；用产品 `/bind` 绑主仓读真实蓝图/工单；写批注时绑到主仓 blueprint 的**临时副本工作区**。
4. 用真实鼠标点按钮、真实滚动、真实 Network 捕获 POST，不只看 toast。

## 三、用户实际会看到什么

**手动回到主控**：蓝图总纲「↗ 回到主控」——先收起抽屉、关闭未钉住的 task-board（我先把它的 📌 解除），**钉住的 blueprint 保留**；真实 POST `{action:"jump"}`；Toast「已请求宿主切回主控会话 dsh-human-…」。

**自动跳回开关**：总纲「⇄ 自动跳回：关」点一下变「开」，`localStorage["dsh-workbench-v2.autoJump.v1"]=true`；再点恢复「关/false」。

**保存并回主控**：章节批注输入后点「保存并回主控 ↗」——真实 POST、批注正文写入；Toast「已保存蓝图批注（主控在线，已实时唤醒）」。

**自动跳回**：开关开时点普通「保存」——真实 POST、批注落盘、Toast「已切回主控会话，直接继续对话即可」。

**三处入口**：沙盘工具栏「↗ 回到主控」、工单小窗底栏「↗ 回到主控」都真实发出 POST 并收起相应浮窗/小窗；工单小窗跳回后 mini 消失。

**后端三态**：未绑定→`unbound` 诚实回执；内置会话→`internal` 且 `activated:true`；外部 `external:antigravity`→推断 `Antigravity`、VITEST 下 `activated:false`；register 自定义标题后优先用登记标题；GET 405、未知 action 400、`/state` 200 无回归。

## 四、发现与边界（不阻断）

1. **P3 回执文案**：自动跳回成功的 Toast 没有注明「（反馈已发出，自动跳回）」，只是「已切回主控会话…」；功能正确，建议补文案。
2. **外部窗口真实抢焦点**：VITEST 下跳过；本机没有相应外部客户端窗口，未做真实 `AppActivate`。决策/登记/推断已验证，真实激活需按 usage-guide 第 5 步人工确认。
3. **六类自动动作**：真机只覆盖「批注保存」代表；其余五类共享同一 `maybeAutoJumpCoordinator`，单测覆盖，未逐类真机。
4. **wb.mjs register**：后端 register 路由已测；脚本 bind/watch 的 best-effort 上报未做黑盒（失败静默，不阻塞）。
5. **布局**：批注输入/保存位于长章节底部，抽屉未收起时可能被右下角抽屉遮住；本次测试通过先收抽屉 + `scrollIntoView` 解决，属既有布局取舍，不是 T-0005 新缺陷。

## 五、判定

T-0005 核心路径全部在真实 kernel/HTTP 与真实 DSH UI 上实测通过；**PASS**，`missingBlocks` 为空。外部真实抢焦点、回执文案与其余自动触发类型已在 blueprintCheck 列为边界/建议。

## 蓝图滑坡核查与缺口评估

对照蓝图 6.1（并覆盖 2.2/2.1/3.1 的跳回入口）：
- **本单切片无滑坡**：后端 `/jump-coordinator` 三态（unbound/internal/external）、register 记录 clientTitle/clientPid/updatedAt、external 窗口名推断（Antigravity）、登记标题优先、GET 405、未知 action 400、VITEST 下不抢焦点、/state 无回归，真实 kernel/HTTP 8/8；前端蓝图总纲/沙盘工具栏/工单小窗三处 `↗ 回到主控`、`⇄ 自动跳回`、手动跳回清理未钉住保留钉住、真实 POST + Toast、显式保存并回主控、自动跳回（临时副本批注落盘）均真机通过。
- **上游**：6.1 external-router/butler loop 基线、T-0002 浮窗/T-0003 蓝图内嵌沙盘均在；真实 app 正常加载，无缺失上游。
- **下游缺口/边界**：
  1) 外部客户端窗口**真实抢前台**未在本机实测（VITEST 跳过、无相应窗口；避免抢用户焦点）；决策/登记/推断已过，真实 AppActivate 需按 usage-guide 第 5 步人工确认。
  2) 自动跳回成功后的 Toast 为「已切回主控会话，直接继续对话即可」，未按 usage-guide 注明「（反馈已发出，自动跳回）」——功能正确，仅回执文案 P3。
  3) 六类自动触发（裁决/定稿/沙盘意见/打回/采纳草稿/批注）真机只覆盖「批注」代表；其余共享同一 maybeAutoJumpCoordinator，由单测覆盖，未逐类真机。
  4) `wb.mjs` bind/watch 的 register 上报是 best-effort，后端 register 路由已测，脚本侧未做黑盒。
  5) 批注输入/保存在长章节底部，抽屉未收起时可能被右下角抽屉遮住；属既有布局取舍，用户可收起抽屉/滚动。2.2 的章节悬浮草稿等其它切片仍需单独验收。
- **文件边界**：客户端/后端/脚本/测试共 14 改 + 2 新增；parts-manifest 按 build 预期新增 route:/jump-coordinator（2+/1-）。
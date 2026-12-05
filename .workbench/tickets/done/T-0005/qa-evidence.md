# T-0005 黑盒验收 · 独立证据（QA 现场）

> 验收人：黑盒 QA（独立于 worker.dev）
> 时间：2026-12-03
> 对象：隔离 worktree `.worktrees/slot-1`（branch `worktree/T-0005`，HEAD bf6fb19 + 14 个客户端/后端/脚本/测试文件 + 新增 2 个文件）
> 环境：真实 `kernel.mjs` + 真 `http.createServer`；真实 DSH Web（temp profile `wb-t0005`，端口 10980，真实 Chromium）。写批注的测试使用主仓 `.workbench/blueprint.json` 的**临时副本工作区**，主仓用户数据未被改动。

## 1. 自动化复跑

- `npm run verify` 退出 **0**：typecheck、check:parts、vitest **17 files / 175 tests 全绿**、build 成功（release v1796305923955）。
- `parts-manifest.json` 按工单预期新增 `route:/jump-coordinator`（内容 2+/1-），无意外大改。

## 2. 真实 kernel + 真 HTTP：`/jump-coordinator` 8/8

| 项 | 实测 |
| --- | --- |
| A1 unbound | `{ok:true, mode:"unbound", coordinatorSessionId:null, activated:false}` |
| A2 register | 记录 `clientTitle:"Codex 主控窗口"`、`clientPid:4242`、`updatedAt` |
| A3 非 POST / 未知 action | GET **405**；未知 action **400**（`未知 action：nope`）；路由不破坏 `/state`（200） |
| B1 internal | `bootKernel({sessionId:"sess-e2e-internal"})` → `{mode:"internal", coordinatorSessionId:"sess-e2e-internal", activated:true}` |
| C1 external | `external:antigravity` → `{mode:"external", clientTitle:"Antigravity", activated:false}`（VITEST 跳过真实抢焦点） |
| C2 登记标题 | register「Antigravity 主控」后 jump 优先使用登记标题 |
| C3 | external 下 `/state` 仍 200 |

完整机器可读：`evidence/jump-report.json`。

## 3. 真实 DSH UI：三处入口 + 手动/自动跳回

### 3.1 蓝图总纲栏（5/5）

- `[data-bp-auto-jump]`「⇄ 自动跳回：关」与 `[data-bp-jump-coordinator]`「↗ 回到主控」存在。
- 点开关：关→开（localStorage `dsh-workbench-v2.autoJump.v1=true`），再点开→关（`false`）。
- **手动跳回**：先开 task-board 并解除钉住（`data-pinned=false`），blueprint 保持钉住；点「↗ 回到主控」后：真实发出 **1 次** `POST /jump-coordinator {action:"jump"}`；未钉住 task-board 消失、**钉住 blueprint 保留**、抽屉收起；Toast「已请求宿主切回主控会话 dsh-human-1796305985183」。
- 沙盘工具栏 `[data-preview-jump-coordinator]` / `[data-preview-auto-jump]` 存在；工单小窗 `[data-mini-jump-coordinator]` 存在。
- 截图：`01-blueprint.png`、`02-after-jump.png`、`03-preview-controls.png`、`04-mini-controls.png`。

### 3.2 显式「保存并回主控」（1/1）

在临时副本工作区给 `prototype-sandpit` 写 `QA 显式跳回批注2`，点「保存并回主控 ↗」：

- 真实 `POST /jump-coordinator`（1 次）
- 批注正文**已落盘**到临时 `.workbench/blueprint.json`
- Toast「已保存蓝图批注（主控在线，已实时唤醒）」
- 截图：`05-explicit-jump.png`

### 3.3 自动跳回（1/1）

临时副本工作区、开关开、普通「保存」：

- 真实 `POST /jump-coordinator`（1 次）
- `QA 自动跳回全新页批注` **已落盘**到临时 blueprint
- Toast「已切回主控会话，直接继续对话即可」
- 截图：`06-auto-jump.png`

### 3.4 工单小窗 / 沙盘工具栏跳回（2/2）

- 工单小窗「↗ 回到主控」：真实 POST、mini 关闭、Toast「已切回主控会话…」（`08-mini-jump.png`）。
- 沙盘工具栏「↗ 回到主控」：真实 POST、Toast（`09-preview-jump.png`）。

## 4. 数据安全

- 写批注的两个测试都绑定到**临时副本工作区**（主仓 blueprint 的拷贝）；主仓 `.workbench/blueprint.json` 中未出现测试批注文本，用户数据未被修改。
- 临时 profile / 服务仅测试用；不停/不改用户主 profile。

## 5. 发现 / 边界

1. **P3 回执文案**：自动跳回成功后 Toast 是「已切回主控会话，直接继续对话即可」，未按 usage-guide 注明「（反馈已发出，自动跳回）」。功能正确，仅回执文案差异。
2. **外部窗口真实抢焦点**：VITEST 下 `activated:false`；真实 `WScript.Shell.AppActivate`/osascript 未在本机实测（没有相应外部客户端窗口；也避免抢用户焦点）。决策、登记、推断、405/400 已实测；真实抢焦点需按 usage-guide 第 5 步人工确认。
3. **wb.mjs bind/watch 的 register 上报**：后端 `register` 路由已测；`wb.mjs` 的 best-effort 调用未做黑盒（其失败会静默忽略，不阻塞主路径）。
4. **自动跳回六类动作**：真机黑盒只覆盖「批注保存」这一类代表；其余五类由单测覆盖，共享同一 `maybeAutoJumpCoordinator`。
5. **UI 位置**：批注输入/保存按钮在蓝图长章节底部，若抽屉仍开着可能被右下角抽屉遮住；真实用户可先收起抽屉或滚动。属布局层既有取舍，不是 T-0005 新增缺陷。

## 6. 蓝图核查（6.1 / 2.2 / 2.1 / 3.1 的跳回）

- 后端路由三态（unbound/internal/external）、register、窗口名推断、405/400、测试环境不抢焦点全部与工单一致；前端三处入口（蓝图总纲、沙盘工具栏、工单小窗）与自动开关、清理未钉住保留钉住、真实 POST/Toast 均真机通过。**本单切片无滑坡**。
- 上游 6.1 external-router / butler loop 与 T-0002/T-0003 基线均在；真实 app 正常加载。
- 下游缺口：外部窗口真实激活需人工复核；回执文案的「自动跳回」标注可补；六类自动触发仅一类真机覆盖（其余单测）。2.2 的章节悬浮草稿/一键跳回链路还需各切片分别验收。

## 7. 判定

**PASS（T-0005 跳回主控 + 自动跳回切片）**：本单核心路径在真实 kernel/HTTP 与真实 DSH UI 上通过；`missingBlocks` 为空。外部窗口真实抢焦点与回执文案已作为边界/建议列出。

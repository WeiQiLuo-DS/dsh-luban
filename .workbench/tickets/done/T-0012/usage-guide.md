# T-0012 · 第 15 零件 host-reloader：双空闲静默自重启、防抢焦点脚本、交接续连与文档对齐

## 零、第 3 次返工修复（多工作区共享状态 / 隔离真实重启配方 / README 措辞）

### 1. multi-workspace reload/cancel 状态分裂 → 进程级单一控制器

- 根因：零件按 workspace 内核各建一个 controller，而进程重启是全局的。在 A 工程 arm 后切到 B，B 的 `/reload/state` 显示 `idle`，`/reload/cancel` 也取消不到 A 的重启；热换芯事件同样只发到一个 workspace。
- 修复（`loader/index.js` + `parts/host-reloader/`）：
  - loader 在进程内创建一个共享 `reloadHub`，并随 config 传给每个 workspace 内核；零件 `mount` 时若已有 controller 就复用它（新增 `rebindChassis()` 把 SSE 发射器重绑到最新内核，armed/counting 的定时器跨内核热换存活），否则创建并登记。
  - 因此 `/reload/state`、`POST /reload`、`/reload/cancel`、`/reload/activity` 与 `wb_reload` 在任何 workspace 都读写同一份状态；B 工程可以取消 A 工程 arm 的重启。
  - 新增 `emitWorkbenchEvent`（loader → `pool.emitAll`），`reload.status` / `client.reload` 广播到所有已打开工作区，而不是只到最后一个挂载的内核。
  - 双空闲判定改为**全宿主聚合**：`getBusySnapshot` 汇总所有 workspace 内核的编排器会话，`getTicketBusy` 汇总所有已知 workspace 的 `tickets/in-progress|in-review` 目录，任一工程有活都不重启。
  - 控制器拆出 `chassis.ts`（内核发射器绑定）与 `status.ts`（统一状态视图），保持零件 ≤350 行。
- 回归：两个 fake workspace 共用同一 hub；在 A 调 `wb_reload(mode=restart)` 进入 armed，再用 B 的 `/reload/cancel` 成功取消，A 的 `/reload/state` 同步显示 `idle`；另测 loader 的跨工作区工单聚合被控制器采用。

### 2. isolated real-restart QA recipe（可丢弃环境真实重启）

新增 `scripts/restart-selftest.mjs`（已随 npm 包发布）：

```powershell
node scripts/restart-selftest.mjs
```

它会在临时目录启动一个一次性的 Node “宿主”（监听随机端口并真实提供 `/api/workbench-v2/config`），写出无 BOM 的 launch plan / handoff，然后**真实非 DryRun** 地执行 `silent-restart.ps1`：结束旧进程树、拉起新宿主、等待 `/config` 200、把 handoff 写到 `ready`。脚本断言旧 pid 已死、新 pid 存活、端点 200，最后清理，输出形如：

```json
{"ok":true,"oldPid":27836,"newPid":18300,"port":12134,"phase":"ready"}
```

全程只碰这个一次性假宿主，不接触正在运行的 DSH。该配方已纳入 `parts/host-reloader/index.test.ts`（每次 `npm run verify` 都会真跑一遍）。

### 3. README 措辞

`README.md` 的 host-reloader 行与人类教程段落已改为精确陈述：
- 明确「仅 Windows 提供静默自启」，其他平台**不会擅自重启**、会明确提示手动重启；
- 明确提示是**可随时点「取消」**的胶囊旁轻提示，而不是不可打断的自动行为；
- 去掉「0.1 秒」这类过度承诺，改为「构建完就生效」；仍不出现任何内部类名/方法名/工具名。

## 零点一、第 2 次返工修复（桌面 GUI vs CLI-inside-Electron）

- loader 的 `hostFacts` 增加 `execArgv`。
- CLI-inside-Electron / 普通 web：`kind:"web"`、`cliInsideElectron=Boolean(electron)`，`args=[...execArgv, ...入口脚本与参数]`、缺 `--no-open` 时追加，`env={ELECTRON_RUN_AS_NODE:"1"}`。
- 官方桌面 GUI：`kind:"electron"`、**`args:[]`**、`env={ELECTRON_RUN_AS_NODE:null}`，绝不把 UtilityProcess 的 `--expose-internals host worker` 传给 `DeepSeek Harness.exe`。
- `validateLaunchPlan` 允许 electron 空 args、禁止 electron 带参/未清 env、要求 CLI 模式 env=1；不对 `app.asar` 内入口做 `existsSync`。
- ps1：electron 从 OwnerPid 向上溯源同名 exe 的 GUI 根（遇到 `MainWindowHandle≠0` 停止），`-DryRun` 输出 `wouldKillRootPid`；先无 `/T` 结束 OwnerPid 让脚本自身脱离子树，再对根 `taskkill /T /F`，避免脚本自杀；按 GUI/CLI 模式分别清/设 `ELECTRON_RUN_AS_NODE`，CLI 用 Hidden；就绪探测 web 直连 `<port>/api/workbench-v2/config`，electron 等 `runtime-endpoint.json` 的 `updatedAt` 刷新且 `pid≠OwnerPid` 后再探新 `apiBase/config`。

## 零点二、第 1 次返工修复（flag 取值保真）

- 只有 `argv[1]` 入口脚本按 cwd 绝对化；`--profile wb-t0012`、`--port 10988` 等取值逐字保留。
- `--port` 必须 1..65535 纯数字；`--profile` 不得为空或含 `/ \ :`；`validateLaunchPlan` 与 ps1 双端拒绝，`-DryRun` 不假绿。

## 一、整体交付

- **双层调度**：`auto` 在 `shellDirty=false` 时只广播 `client.reload`（`tier:"hot"`，不碰进程）；仅外壳变更/显式 restart 才 arm。
- **双空闲**：全宿主会话无 busy、后台作业空闲、所有工作区无 in-progress/in-review 工单、用户静默满窗口，才倒计时。
- **交接恢复**：无 BOM handoff；loader 恢复 enableParts、`force:true` 重绑工程/主控、写 `host.reloaded`、标记 completed 防重复。
- **HTTP 门禁**：写路由仅回环、拒代理头、必须 `X-Workbench-Reload:1`、Origin 同源，否则 403。
- **轻提示**：仅 armed/counting/restarting 显示胶囊旁副条，可「立即/取消」，不遮屏。
- **15 零件/文档**：doctor `EXPECTED_PARTS`=15 + `shell-freshness`；README / HOST-SEAMS / package.json 对齐。

## 二、改动文件

新增：`parts/host-reloader/{index,launch-plan,handoff,idle,restart,types,hot,chassis,status}.ts`、`index.test.ts`（31 项）、`parts/virtual-cursors/client/18-reload.js`、`loader/restart-handoff.{js,test.ts}`、`scripts/silent-restart.ps1`、`scripts/restart-selftest.mjs`。

修改：`core/entry.ts`、`parts/overlay-drawer/bridge.ts`、`loader/index.js`（execArgv / reloadHub / 聚合空闲 / 全局广播 / 交接恢复）、前端若干片段、`scripts/doctor.mjs`、`scripts/wb.mjs`、相关测试、`package.json`、`README.md`、`docs/HOST-SEAMS.md`、构建产物。

## 三、本 worktree 自检结果

```powershell
npm run verify
```

- `tsc --noEmit` 通过
- `check:parts` 通过（零跨 part import；非测试 `.ts` 全部 ≤350 行）
- `vitest run`：**24 个测试文件 / 300 项全部通过**
- `node scripts/build.mjs` 成功（15 parts / 11 tools）
- `npm pack --dry-run` 确认 `silent-restart.ps1`、`restart-selftest.mjs`、`restart-handoff.js` 随包发布
- `node scripts/restart-selftest.mjs` 实测：旧 pid 27836 被杀、新 pid 18300 就绪、`phase:"ready"`

## 四、黑盒 QA 验收步骤（安全第一）

> 不在真机触发非 dryRun 重启；「真实重启」只在 `node scripts/restart-selftest.mjs` 的一次性假宿主上做。若要在隔离 App 里验，使用临时 `DSH_HOME` / `DSH_WORKBENCH_HOME` 与独立 profile/port，绝不碰正在使用的真机实例。

### 1. 多工作区状态不再分裂（本轮核心）

1. 在 workspace A 调 `wb_reload {mode:"restart", countdownSec:60, quietWindowSec:0}`（或不设 countdown 但立即进入 armed）。
2. 切到 workspace B（或带 `workspaceDir=B` 调 `GET /reload/state`）——应看到同一 `phase:"armed"` 与 `countingUntil`，而不是 `idle`。
3. 在 B 调 `POST /reload/cancel`（带门禁头）——A 的 `/reload/state` 也应变为 `idle`；A 页面下一次 `/state` 刷新后副条消失。
4. 反向再验一次：B arm、A cancel。
5. 双工作区聚合：在任一 workspace 的 `.workbench/tickets/in-review` 放一张工单，A 的 arm 必须停在 `armed` 且 `busy.inReview>0`。

### 2. 隔离真实重启配方（安全）

```powershell
node scripts/restart-selftest.mjs
```

预期 exit 0，输出 `{"ok":true,"oldPid":...,"newPid":...,"phase":"ready"}`；可在任务管理器确认旧 pid 消失、新 pid 在跑（脚本结束会自行清理）。这一步真实执行了 `taskkill /T /F` + 重新拉起 + 就绪探测，但只针对临时假宿主。

### 3. dryRun 与门禁（真机安全项）

- `wb_reload status` → `ok:true`、`shellDirty`、`hotReady`、`phase:"idle"`；
- `POST /reload {mode:"restart",dryRun:true}` → `ok:true, phase:"dry-run"`，只写 `restart-handoff.dryrun.json`，不写真 handoff、不杀进程；
- 无 `X-Workbench-Reload` → 403；`GET /reload/state` → 200；伪造 `X-Forwarded-For`/跨源 Origin → 403；
- 长倒计时 arm 后点「取消」→ `phase:"idle"`、副条消失、进程不重启。

### 4. README 措辞核对

打开 `README.md` 第四节表与第五节「改界面构建完就生效」段落：应明确「仅 Windows 静默自启 / 可随时取消 / 其他平台提示手动重启」，且不含任何内部 API、方法名或工具名。

### 5. doctor

`node scripts/wb.mjs doctor`：`parts-complete` 15 个；`shell-freshness` 重启前 WARN、重启后 PASS。

## 五、已知边界（如实说明）

- 静默重启仅 Windows；非 win32 诚实返回 `unsupported-platform`。
- 桌面端根 PID 溯源依赖 `ExecutablePath` 可读；权限拒绝时停在可读祖先并以 `/T` 清其子树。
- `jobsBusy` 以会话 busy 为准（后台作业归属于会话）；工单列由 loader 跨工作区聚合。
- 用户静默窗口依赖页面节流上报 `/reload/activity`；页面未连接时按「无输入」处理。

verdict: pass
missing_blocks: []

## 验收环境
- 隔离工作区：.worktrees/slot-7（交付态：28 个改动，含新增 chassis.ts / status.ts / reloader.ts / restart-selftest.mjs）
- 隔离实例：`dsh --profile wb-t0012 --port 10988 --no-open`（profile 直连 slot-7），全程未触碰真机 2023 宿主（PID 17712）
- 浏览器：Edge headless + CDP 真鼠标，1440×900

## 上一轮 fail 的直接复验（本轮核心）
原缺陷：plain 入口 arm 后，胶囊点「取消」副条消失、客户端 cancel 返回 idle，但权威 `GET /reload/state` 仍 armed。
本轮原样重跑：
1. `POST /reload {"mode":"restart","countdownSec":60}`（不带 workspaceDir）→ `phase:"armed"`；
2. 页面右下角副条出现：249×31，文案「外壳待更新 · 空闲后静默自启 [立即][取消]」，elementFromPoint 命中 `button.wb-reload-btn`「取消」；
3. 真鼠标点击后按 250ms 采样 3 秒：**plain / workspaceDir 双视角始终 `idle`，副条消失**。
结论：该缺陷已修复。

## 多工作区状态一致性（本轮新增能力）
- 三视角（plain / workspaceDir=A / workspaceDir=B）同时断言：arm 后 `armed/armed/armed`；B 取消后 `idle/idle/idle`；反向 A arm → plain cancel 同样三处同步 idle。
- `busy.inReview` 在三个视角均为 1，证明工单忙闲已按全宿主/多工作区聚合，而不是只看当前目录。
- 对照 README/使用说明「B 工程可取消 A 工程 arm 的重启」：与实测一致。

## 真实重启闭环（此前仅有单测）
`node scripts/restart-selftest.mjs` 退出码 0，输出 `{"ok":true,"oldPid":40320,"newPid":16956,"port":13136,"phase":"ready"}`：一次性假宿主被真实 `taskkill /T /F` 杀掉 → 新宿主拉起 → `/config` 200 → handoff 写 `ready`，全程不碰真机 DSH。`npm run verify` 内也真跑了一遍该用例（isolated real-restart recipe, 8.8s）。

## 回归项（全部通过）
- `npm run verify`：24 文件 / **300 测试**全绿，build 15 parts / 11 tools。
- doctor：15 零件齐全（temporal-pulse 停用属 WARN），`shell-freshness` PASS（shellDirty=false），焊点全就位。
- dryRun：`phase:"dry-run"`，`kind:"web"`、`cliInsideElectron:true`、`env.ELECTRON_RUN_AS_NODE=1`；args 逐字保留 `--profile wb-t0012 --port 10988 --no-open`（未回退成路径）；handoff `phase:"starting"`。
- 门禁：无 `X-Workbench-Reload` → 403；带 `X-Forwarded-For` → 403；跨源 Origin → 403；同源+头 → 200；`GET /reload/state` → 200。
- 胶囊 UI：仅 armed/counting/restarting 出现，无全屏/半屏倒计时遮罩（全屏命中的是 DSH 自带「预览版说明」欢迎弹窗与透明根层，非本零件）。
- README：host-reloader 行已明确「仅 Windows 提供静默自启 / 其他平台提示手动重启」，人类段落写「构建完就生效」「可随时取消」，`tools.restrict / systemPrompt.section / check:parts / wb_vault / loader/` 计数均为 0。

## 非阻塞观察
- README 第 116 行跨端互联段仍保留 1 处 `ctx.llm.registerAdapter`（内部 API 名），不在本单 host-reloader 叙述范围内，建议后续统一口语化。
- 因当前工作区存在 in-review 工单（busy.inReview=1），真机实例按设计停在 armed，未亲眼观测 counting 倒数；该段由零件单测覆盖。
- 真实 DSH 侧 handoff 恢复（enableParts/force 重绑/host.reloaded/completed 防重）仍为单测+e2e 覆盖，建议后续在一次性 DSH_HOME 环境补一次整机走查。

## 收尾
temp 实例已停，`~/.dsh/workbench-v2/runtime-endpoint.json` 已还原为 2023 / pid 17712，10988 无残留监听；worktree 仅保留交付改动。

## 蓝图滑坡核查与缺口评估

对照 .workbench/blueprint.json 节点 5.1「按工程分核、前后端双热换芯、无感静默自重启与单文件热收录」四条机制复核：

1. 机制 3（host-reloader）——本单主体，**未滑坡，且补齐上轮实锤缺口**：启动计划对官方桌面 GUI 与 CLI-inside-Electron 双形态分别给定 args/env，坏计划双端拒绝；ps1 真实溯根 PID、记录前台/最小化、`SW_SHOWNOACTIVATE` 归还焦点；胶囊仅角落小副条、可随时取消；交接文件字段齐全。上轮指出的“取消不彻底”已由进程级单一 reloadHub 修复：任一 workspace arm，plain/A/B 三视角同步 armed；B 取消后 A 与 plain 同步 idle；plain arm + 真鼠标点「取消」后 plain/ws 双视角持续 3s 均为 idle、副条消失。
2. 机制 2（前后端双热换芯）——`auto`+shellDirty=false 返回 `tier:"hot"` + broadcast，不碰进程，符合蓝图“99% 原地换芯”。
3. 机制 4（零编译热收录）——dropin-parts 测试仍绿，未被破坏。
4. 机制 1（按工程分核与防工作区劫持）——本单新增的是“状态跨工作区统一 + 双空闲按全宿主聚合 + 广播到所有内核”，正向服务该机制；但多工程并行的真机场景（两个真实工程同时跑 A/B）本次仍是用两个 workspaceDir 模拟，未做双实例并跑，属蓝图层面尚未真机闭环的拼图。

缺口/拼图（按蓝图终态衡量）：
- **真实重启闭环**：`scripts/restart-selftest.mjs` 已在一次性假宿主上真实走通“杀旧进程树→拉新宿主→/config 200→handoff ready”（ok:true, oldPid 40320→newPid 16956, phase ready），补齐了上轮缺失的 destructive-flow 证据；但 **真实 DSH 侧的 handoff 恢复**（enableParts 恢复、force 重绑工程/主控、写 host.reloaded、completed 防重）仍只有 loader/restart-handoff 单测与 e2e 覆盖，未在可丢弃真机 App 上完整走一遍。
- **counting 相位**：因当前工作区存在 in-review 工单（busy.inReview=1），真机实例只停在 armed，未亲眼看 counting 倒数；该段由 31 项零件单测覆盖，属“安全优先导致的未观测”，不是缺陷。
- 余项：README 跨端互联段仍出现 1 处 `ctx.llm.registerAdapter`（内部 API 名），不在本单 host-reloader 叙述范围内，属文档小瑕疵；静默重启仅 Windows、页面未连接按无输入处理，均已在 README/已知边界如实声明。
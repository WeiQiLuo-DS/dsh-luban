verdict: pass
missing_blocks: []

# T-0010 返工验收报告（用户视角）

## 一、结论

**PASS（T-0010 真在场光标底座）**。真实 DSH + 真 Chromium **C1–C5 5/5**；`npm run verify` **18 files / 222 tests 全绿**。上轮两条阻断（光标可见时胶囊仍显示 1 在场、15s TTL 失效）均已闭合。

## 二、真机结果

- **C1 PASS**：面板关闭时 `POST /cursor` 返回 200；`agents=0`、layer 空；`elementFromPoint(24,24)` 是宿主 SPAN，无幽灵；胶囊「1 在场」，静态无闪烁。
- **C2 PASS**：打开 task-board 后重发 `click:true`，真实出现 halo、点击 ripple、双行铭牌「#01 QA 验收代理 · T-QA1 / 验收中 · 正在以住户视角黑盒验收」，无裸工具名；**胶囊 presence 立即消失**（上轮缺陷已修）。
- **C3 PASS**：点铭牌弹「✋ 插话纠偏」，回车真实 `wb_ticket intervene` 写 temp T-QA1（+58B）；Toast「已带前缀 [紧急纠偏] 写入 T-QA1（当前无运行中代理可推送）」。
- **C4 PASS**：`window.__dshWorkbenchCursor.point({x:640,y:420,click:true})` 精确落点，出现 #02 铭牌 + ripple，无 halo。
- **C5 PASS**：停止续投 16.5s 后 `agents=0, badges=0, halo=0, presence=false, layer=0`，过期光标/halo/在场微标全部退场。

![halo/铭牌/ripple 出现，胶囊在场消失](.workbench/tickets/in-review/T-0010/evidence/02-halo-badge-ripple.png)
![点铭牌插话写入 temp 工单](.workbench/tickets/in-review/T-0010/evidence/03-intervene.png)
![15s TTL 后全清空](.workbench/tickets/in-review/T-0010/evidence/05-after-ttl.png)

## 三、数据安全与边界

- 插话只写 temp T-QA1，用户工单/主仓未改；temp 已清理。
- temp T-QA1 无运行中代理，Toast 诚实说明只落盘不实时 steer；真实运行代理的 steer 未端到端。
- iframe 同源偏移、node 锚点、loader 后台噪音过滤由单测覆盖；本次真机覆盖 `/cursor`、panel 锚点、直接坐标、插话、TTL。
- 1.2 的按需摆窗/实时事件流属既有基线，本单只验光标底座。

## 四、判定

**PASS**。C1–C5 全绿，presence 与 15s TTL 硬边界闭合；`missingBlocks` 为空。真实运行代理 steer、iframe/node 专项作为边界记录。

## 蓝图滑坡核查与缺口评估

对照蓝图 1.2 `tabletop-presence-and-cursors`：
- **本单切片无滑坡**：`POST /cursor` 真机 200；面板关闭 0 幽灵 + 胶囊「1 在场」；面板打开 halo/ripple/双行铭牌且 presence 自动消失；点铭牌插话真实 `wb_ticket intervene` 写 temp T-QA1（+58B，Toast 成功）；直接坐标落点/无 halo/ripple/#02；16.5s 后 agents/badges/halo/presence/layer 全 0。
- **上轮两条阻断已闭合**：① 光标可见时胶囊在场微标消失；② 15s TTL 触发前端重绘并清空过期光标/halo/铭牌。新增 2 条回归单测，18 文件/222 用例全绿。
- **上游**：T-0003/T-0007 面板/锚点基线在；T-0009 bind 保护；无缺失上游。
- **下游/边界**：真实运行代理的实时 steer 未跑（temp T-QA1 无运行代理，只落盘+Toast 诚实说明）；iframe 同源 selector 偏移、node 锚点、loader 后台噪音过滤由单测覆盖；1.2 的按需摆窗/实时事件流属既有基线，本单只验光标底座，不把其它节点算完成。
- **文件边界**：仅 T-0010 cursor/loader/overlay 文件 + client/index.js；parts-manifest build churn 已还原；ES5/≤350 行/零跨 part 通过。
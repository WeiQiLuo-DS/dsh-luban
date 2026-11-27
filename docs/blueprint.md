# dsh-workbench-v2 架构蓝图（第一性原理极简终版 · 摘要镜像）

> 本文件为 `dsh-workbench-v2` 工程根目录内的同步摘要副本。
> 完整蓝图见：`C:\Users\hp\.gemini\antigravity\brain\67d70921-55df-48ca-842b-8a86ea87594d\dsh-workbench-v2-blueprint.md`。

第一性原理减法收口后的核心架构（目标 **2,500–3,800 行** TypeScript，**极薄底板 + 11 个零横向耦合标准零件**）：
- **「一切皆零件」双向可拆装结构（参考 `luanyujia-workbench`）**：`loader/`（~60 行静态防炸壳）+ `core/`（4 大接口与时间轴总线）+ `parts/*`（11 个零横向 import 的自包含零件，各附 `PART.md` 并登记在 `parts-manifest.json`）——既方便本机 Agent 抽外部源码做成新零件拼进来，也方便开源社区其他 Agent 只拆走某 1 块零件装进自己的工作台。
- **4 个正交核心接口**：`PanelProvider`（UI 面板与预览渲染）、`RoleProvider`（可继承角色与能力边界）、`IsolationDriver`（物理隔离驱动）、`KnowledgeSource`（三合一承载个人纯文本记忆 / 本地与外部 RAG / 自动扫描能力目录）。
- **最小能力封闭 + 自举防炸三层架构**：每个代理物理上只获得角色最小工具面；修改工作台本身强制走独立 `git-worktree`，活体插件拆为「~60 行永不重载静态外壳 `loader/index.js` + 无状态原子热切内核 `kernel.cjs`」，空闲边界无缝切流、崩溃 200ms 自动回滚 `prev`，工具永不断链。
- **吸收 `Mei` 两大实战机制**：科研/化学/数据分析类角色内置单工具**持久 Python 运行时**（状态跨轮持久、`show_image` 视觉看图、直连本地 RAG/CLI，消灭工具 Schema 爆炸）；全引擎落地 **16 KiB 输出自动溢写捕获**（超限自动落盘只返路径）。
- **工程唯一时间轴脊柱 + 开放式语义记忆底座**：工程侧收口为 `blueprint.json` + 唯一追加式 `timeline.jsonl`（统一投影草稿本、决策演化、跨代理 `wb_sync`、转生交接与事件流），辅以尾挂 `<temporal-pulse>` 保 100% 前缀缓存；个人侧锁定纯文本无损底座（`USER.md` + `wiki/*.md` + `journal.jsonl` + 派生 `index.sqlite`），强语义整理策略留作可插拔演进层，不写死一刀切黑盒。
- **极简工具面与 Flash 四道结构防线**：主控 4 原语（`wb_surface` / `wb_plan` / `wb_ticket` / `wb_sync`）、执行唯一出口 `wb_submit`、QA 唯一出口 `wb_review`；配以「形状·图景·功能」三面正向围剿、零转述机械装配、定稿即净脑转生与防旁路逃逸门禁。

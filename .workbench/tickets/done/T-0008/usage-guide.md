# T-0008 使用与验证说明（第 2 轮 · 返工后）

开源示范工程脱敏固化脚本 + 全流程实战文档 + 外接 Harness 指南 + 宿主焊点自愈体系。

## 〇、本轮返工只改了什么

返工原因：README.md 在「人类上手主教程」里暴露了内部实现细节。本轮**只重写 README.md**，
其余交付物（`curate-showcase.mjs`、`wb.mjs doctor`、`docs/HOST-SEAMS.md`、`.gitignore` 与真实干跑）原样未动。

逐处改动（全部去标识符、改大白话）：

| 板块 | 改前（内部实现） | 改后（人类语言） |
|---|---|---|
| 设计原则 | 标题「六条设计原则」；列名「在工程上的具体形状」；出现 `tools.restrict`、`wb_review`、`wb_vault`、`SQLite FTS5`、`systemPrompt.section`、`check:parts` | 标题统一为「**六大设计原则**」；列名改「落到产品上是什么样」；改为「物理封闭提问与越权工具」「会话启动时一次性冻结注入记忆以保护前缀缓存」「零横向引用的独立零件架构」 |
| 14 零件表 | `wb_python` / `wb_vault` / `tools/post-execute` / `tools.restrict` / `wb_submit` / `wb_review` / `wb_surface` / `webServer` / `reuseFrom` / `node:sqlite` | 保留零件 ID（产品名），描述全改概念：「常驻 Python 解释器」「纯文本知识库」「轻量同步脉冲」「面板动态避让摆放」等 |
| 架构深览 | `loader/index.js`、`dist/releases/vN/kernel.mjs`、`active.json`、`core/contracts.ts`、`PanelProvider` 等五大接口类名、10 行 `wb_*` 工具表 | 整节重写为「它是怎么跑起来的」：两层结构/升级不断链、唯一真值在磁盘、能力即零件、给扩展者的五个方向；底部单句指路 `docs/HOST-SEAMS.md` |
| 快速开始 | `tsc --noEmit → check:parts → vitest → esbuild` 步骤枚举；`cordis.patch.yml`、加载 `loader/index.js` 与 `client/index.js` | 「类型检查、零件零耦合门禁、单测与打包一次跑完」；「DSH 会自动读取仓库自带的装载声明，把工具、面板与设置页一并挂上」 |
| 目录一览 | 逐行展开 `loader/`、`core/`、`client/index.js`、`scripts/`、`cordis.patch.yml` | 改「仓库里有什么」：沙盘 / 零件 / 文档 / 底板四块概念说明 + 指路「如需排查 DSH 宿主升级或查看底层 7 大接口焊点，请见 `docs/HOST-SEAMS.md`」 |
| 致谢 | 原生 `tools.restrict` / `shell.overlay` 能力 | 「原生工具权限与界面叠加能力」 |

保持不变（按返工要求保留）：
- 末尾「DSH 版本升级与 Agent 自愈排障」仍为 **13 行**，精确指路 `node scripts/wb.mjs doctor --json` + `docs/HOST-SEAMS.md` + `npm run verify`；
- 第二节的上手流程保留 `wb_ticket` / `wb_plan` / `wb_role`，第三节保留 `node scripts/wb.mjs bind|plan|dispatch|watch`——这些是用户真正要敲的入口，不是内部调用细节。

## 一、交付物清单

| 文件 | 类型 | 作用 |
|---|---|---|
| `scripts/curate-showcase.mjs` | 新增 | 脱敏固化脚本（纯 Node 24 ESM，`node --check` 通过）。导出 `curateWorkbenchShowcase(workspaceDir, opts)`；直接执行时作用于 `process.cwd()` |
| `scripts/doctor.mjs` | 新增 | 宿主焊点体检纯模块（无副作用，可单测） |
| `core/showcase.test.ts` | 新增 | 8 项：隐私清零 / TicketBoard 可读 / git 追踪语义 / 幂等 / dry-run / 目标清单 / 四种路径写法 |
| `core/doctor.test.ts` | 新增 | 9 项：本地 HTTP mock 覆盖 PASS / WARN / FAIL、`--json` 契约、脱焊降级不抛错 |
| `docs/HOST-SEAMS.md` | 新增 | 113 行，7 焊点表格 + 3 步 SOP + 真实体检样例，无任何本机绝对路径 |
| `scripts/wb.mjs` | 改 | 新增 `doctor` 子命令；**刻意置于端点解析之前**，端点缺失时如实报 FAIL 而非崩溃 |
| `.gitignore` | 改 | 已由脚本写成精准分层规则（可直接评审） |
| `package.json` | 改 | 描述改「14 个零耦合零件 + 跨端大脑触手」；`files` 补入 `doctor.mjs`；新增 `npm run doctor` / `npm run curate` |
| `README.md` | 改（本轮） | 人类主教程去内部实现，见第〇节 |

## 二、立即验证

```bash
node --check scripts/curate-showcase.mjs
npm run verify
```

本轮实测：`Test Files 20 passed (20)`、`Tests 239 passed (239)`、`npm run verify` **退出码 0**。
定向复核：`npx vitest run core/showcase.test.ts core/doctor.test.ts` → 17 passed。

标识符审计（本轮专门跑的机械核查）：README 在 `tools.restrict`、`systemPrompt.section`、`check:parts`、
`wb_vault`、`wb_review`、`wb_submit`、`wb_python`、`wb_surface`、`loader/index.js`、`client/index.js`、
`cordis.patch.yml`、`shell.overlay`、`tools/post-execute`、`POST /config`、`active-kernel`、`core/contracts.ts`、
`PanelProvider`、`SQLite`、`FTS5` 上**全部 0 命中**。

## 三、脱敏固化怎么用

```bash
node scripts/curate-showcase.mjs --dry-run --workspace <仓库根>
node scripts/curate-showcase.mjs           --workspace <仓库根>
```

真实主仓 dry-run 实测（未写入）：扫描 68 个文本资产、改写 15 个、替换 31 处隐私路径。

规则：工作区绝对路径（原生反斜杠 / 正斜杠 / JSON 双反斜杠三种写法）→ `<workspace>`；主目录与任意
`C:\Users\<name>` / `/Users/<name>` / `/home/<name>` → `~`；原本合法的 JSON 脱敏后若不再合法则**拒绝写入**并计入
`blockedFiles`（CLI 退出码 1）。

固化范围：`.workbench/blueprint.json`、`.workbench/preview/versions.json`、`.workbench/tickets/done/*/` 下全部 `.json` / `.md`。
`.gitignore` 分层结果：`sessions.json`、`watch-cursor.json`、`timeline.jsonl`、`in-progress/`、`evidence/`（含 png）全部忽略；
`preview/*.html` 与 `done/*/{ticket.md,meta.json,review.md,usage-guide.md}` 全部追踪。

## 四、doctor 怎么用

```bash
node scripts/wb.mjs doctor            # [PASS]/[WARN]/[FAIL] + 焊点编号
node scripts/wb.mjs doctor --json     # { ok, checks: [{ id, seam, status, detail }] }
```

真机实测：`ok: true | checks: 13 | statuses: PASS,WARN | seams: 1,2,3,4,5,6,7`。
`WARN` 来自 `parts-complete`（本机人类停用了 `temporal-pulse`），如实点名而不判 FAIL。有 FAIL 时退出码 1。

## 五、合入主仓后主控需要做的一步

```bash
node scripts/curate-showcase.mjs     # .gitignore 已是新规则，此步只做脱敏（幂等）
node scripts/wb.mjs doctor           # 期望 ok:true
git add .gitignore .workbench/blueprint.json .workbench/preview .workbench/tickets/done
```

## 六、硬边界自证

- worktree 内 `Test-Path .workbench` → **False**：没有创建、也没有 `git add` 任何 `.workbench/` 下的文件，合入不会触发 untracked overwrite 冲突；
- `npm run build` 重写的 `client/index.js`、`parts-manifest.json` 已 `git checkout --` 还原，改动面保持 4 改 5 新；
- `docs/HOST-SEAMS.md` 保持 7 大焊点精准一致，无个人绝对路径。

## 七、已知边界

- `evidence/` 下取证会被就地脱敏（虽已被忽略规则挡在公开历史外）；
- 未做端口令牌脱敏（本单交付范围只含路径）；
- `README.en.md` 未同步 14 零件表述（本单只重写中文 `README.md`）。

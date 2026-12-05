# T-0008 返工验收 · 独立证据（QA 现场）

> 验收人：黑盒 QA（独立于 worker.dev）
> 时间：2026-12-05
> 对象：隔离 worktree `.worktrees/slot-5`（HEAD 2aaaece + README/.gitignore/package/wb.mjs + 新增 5 文件；本轮仅 README 返工，脚本/文档未动）
> 环境：真实 `npm run verify`；真实主仓 dry-run（零写入）；temp 真实 curate；真实 DSH App（temp profile `wb-t0008`，端口 10986）跑 doctor。

## 1. 全量校验

- `npm run verify` 退出 **0**：**20 个测试文件 / 239 用例全绿**；typecheck、check:parts、build 通过。
- `node --check scripts/curate-showcase.mjs / scripts/doctor.mjs / scripts/wb.mjs` 全 0。
- 定向 `core/showcase.test.ts + core/doctor.test.ts` **17 passed**。
- worktree 内 `Test-Path .workbench` = **False**，未创建/未 git add 任何 `.workbench/`。
- build 重写的 `client/index.js`、`parts-manifest.json` 已 `git checkout --` 还原；工作区仅 T-0008 文件。

## 2. 上轮阻断已闭合：README 人类主教程去内部实现

- README 现 **239 行**；开头标题统一为 **「六大设计原则」**。
- 内部标识符计数全部 **0**：
  `tools.restrict=0`、`systemPrompt.section=0`、`check:parts=0`、`wb_vault=0`、`loader/=0`、`loader/index.js=0`。
- 人类语言表述保留：物理工具裁剪/提问封闭、会话启动时一次性冻结注入保护前缀缓存、零横向引用独立零件、纯文本知识库等。
- 「快速开始 / 它是怎么跑起来的 / 仓库里有什么」不再展开宿主插件外壳文件名；改为引导 `docs/HOST-SEAMS.md`（README 内 HOST-SEAMS 引用 10 处）。
- 末尾「DSH 版本升级与 Agent 自愈排障」仍指路 `node scripts/wb.mjs doctor --json` + `docs/HOST-SEAMS.md` + `npm run verify`。
- README 仍覆盖 T-0010 真在场光标：双行意图铭牌、目标高亮、点击波纹、点击铭牌原地插话（关键词齐全）。
- 证据：`readme-internal.txt`。

## 3. curate-showcase：真实主仓 dry-run + temp 真实落盘

- 真实主仓 dry-run：扫描 **68** 资产、改写 **15**、替换 **31** 处；覆盖 done/T-0002..T-0010；**零写入**，主仓 `git status` 无变化。
- temp 真实 curate：4 资产/10 处替换；`~`/`/Users`/`/home` 残留 **0**；`.gitignore` 只追踪 blueprint/preview/done 文本，忽略 sessions/watch-cursor/evidence；二次运行 0 改写（幂等）。
- 证据：`curate-dryrun.txt`、`curate-temp.txt`。

## 4. doctor：真机 13 检查 / 7 焊点 / 退出码 0

真实 DSH App（10986）在跑时：

- `node scripts/wb.mjs doctor`：**12 PASS + 1 WARN**（temporal-pulse 停用）、焊点 1–7 全覆盖、结论「焊点全部就位」、退出码 **0**。
- `--json`：`ok=true`、`checks=13`、`statuses=PASS:12,WARN:1`、`seams=1..7`、退出码 **0**。
- `/config` `/state` `/parts` `/manual` 全 200；端点指向 10986。
- 证据：`doctor-human.txt`、`doctor-json.json`、`tests.json`。

## 5. 文档与仓库治理

- `docs/HOST-SEAMS.md` **113 行**：7 焊点表 + 3 步 SOP + 真实体检 + 五种误判 + 五分钟冒烟；无个人绝对路径；内部实现只在这里。
- `.gitignore` 分层符合工单；`package.json` 14 零件/doctor/curate；README 无个人路径。
- 依赖 T-0007/T-0010 已完成；README 光标描述与 T-0010 实现一致；done/ 下 T-0010 已被 curate 覆盖。

## 6. 数据安全与边界

- 主仓 dry-run 零写入；temp 夹具已清理；用户 `.workbench`/工单未改。
- worktree 无 `.workbench/`，合入无 untracked overwrite 风险。
- README.en 未同步 14 零件（guide 已声明只改中文 README）；端口令牌脱敏不在本单范围；evidence 仍会被 curate 就地脱敏但被 .gitignore 忽略（guide 边界）。

## 7. 蓝图核查（6.3 open-source-tutorial-showcase）

- **本单切片无滑坡**：curate 脱敏固化（真实主仓 dry-run 零写入 + temp 真实落盘/幂等/追踪分层）、doctor 7 焊点 13 检查（真机 12 PASS+1 WARN/exit 0）、HOST-SEAMS 113 行 7 焊点/3 步 SOP、README 人类主教程（239 行/六大原则/无内部实现/含 T-0010 光标）、14 零件/package、无个人路径。
- 上轮唯一阻断（README 内部实现细节）已闭合；内部实现只留在 docs/HOST-SEAMS.md。
- 下游：README.en、端口令牌脱敏按已声明边界另议；无阻断拼图。

## 8. 判定

**PASS（T-0008 开源示范工程脱敏固化 + 全流程指南 + 宿主自愈体系）**：README 内部实现泄露已清；curate/doctor/HOST-SEAMS/.gitignore/真实主仓 dry-run 全通过；`missingBlocks` 为空。

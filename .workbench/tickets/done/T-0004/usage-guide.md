# 跨端大脑触手（client-bridge）使用与验证说明

## 一、这单交付了什么

新增独立零耦合零件 `parts/client-bridge/`，并挂载进 `core/entry.ts`（14 个标准零件），同步更新 `core/e2e.test.ts` 与由 `npm run build` 重新生成的 `parts-manifest.json`。

| 文件 | 行数 | 职责 |
| --- | --- | --- |
| `parts/client-bridge/index.ts` | 182 | 零件定义：注册面板 / 状态切片 / `/manual` 路由 / `wb_bridge` 工具 |
| `parts/client-bridge/targets.ts` | 294 | 目标探测、接入、按指纹安全拔除 |
| `parts/client-bridge/skill.ts` | 166 | 15 行受管门铃生成、指纹校验、目录体检 |
| `parts/client-bridge/paths.ts` | 51 | home / pkgRoot 解析与删除前路径护栏 |
| `parts/client-bridge/manual.ts` | 228 | 按真机动态汇总工具/角色/面板，生成五张场景卡 + Markdown 活说明书 |
| `parts/client-bridge/index.test.ts` | 359 | 10 个单测（测试文件不计 LOC 上限） |

对外契约（`PartsDefinition.provides`）：

- `tool:wb_bridge`（仅 coordinator）
- `panel:client-bridge`（group `plugin`，🔌，默认 520×480，最小 340×280）
- `route:/manual`（实际挂载于 `/api/workbench-v2/manual`）

`getState()` 已透传面板尺寸：`panels[]` 现在带 `size: { w, h }`（此前遗漏，本次按工单补上）。

## 二、用户可用的三件事

### 1. 探测 + 一键接入 / 拔除（`wb_bridge`）

```jsonc
// 探测
{ "action": "status" }
// 接入（等 force 时绝不覆盖手工内容）
{ "action": "link", "targetId": "claude-code" }
// 拔除（校验指纹后 0 残留）
{ "action": "unlink", "targetId": "claude-code" }
// 自定义目录
{ "action": "link", "targetId": "custom", "customDir": "D:/my-client/skills/dsh-workbench" }
// 活说明书
{ "action": "manual" }
```

内置 5 个标准目标：

| targetId | 名称 | actor | 探测路径 | 技能目录 |
| --- | --- | --- | --- | --- |
| `antigravity` | Antigravity | `external:antigravity` | `~/.gemini/antigravity` 或 `~/.gemini/config` | `~/.gemini/config/skills/dsh-workbench` |
| `claude-code` | Claude Code | `external:claude-code` | `~/.claude` | `~/.claude/skills/dsh-workbench` |
| `codex-cli` | Codex CLI | `external:codex` | `~/.codex` | `~/.codex/skills/dsh-workbench` |
| `opencode` | OpenCode | `external:opencode` | `~/.config/opencode` | `~/.config/opencode/skills/dsh-workbench` |
| `workspace-agents` | 当前工程通用 | `external:client` | 始终 detected | `<workspace>/.agents/skills/dsh-workbench` |

### 2. 受管门铃（15 行，平时休眠 0 上下文）

接入只写两样文件：`SKILL.md` + `scripts/wb.mjs` 副本。`SKILL.md` 结构：

```
---
name: dsh-workbench
description: 用 dsh-workbench 接管当前项目：绑定工作区、对齐沙盘与活蓝图、派单，并后台监听人类反馈与 QA 验收。
---
<!-- dsh-workbench-v2:managed v=1 sha256=<64 位 hex> -->
（空行）
# 门铃 · 四步接管本项目
1. bind --workspace <dir>
2. status 对齐沙盘与活蓝图；plan commit 落定
3. quick <标题> <目标> 或 dispatch <章节id> --hold
4. watch --workspace <dir> 后台挂起，仅里程碑/异常/人类拍板时唤醒
……共 15 行
```

- 指纹定义：`sha256(去掉托管标记行之后的全文，LF 归一化)`。因此用户**追加/修改正文**会让哈希失配。
- 状态判定：无 `SKILL.md` → `unlinked`；有文件但无托管标记或哈希不匹配 → `modified`；哈希通过 → `linked`。
- `modified` 且未传 `force: true` 时，`link` / `unlink` 都返回 `ok: false` 并附中文说明，**绝不覆盖或删除**；`force` 也只替换/删除两样受管文件，目录里的其它私货保留并在 `retained` 中如实列出。
- 拔除顺序：删两样文件 → 尝试删除已空的 `scripts/` 与 `dsh-workbench/`（`rmdir` 失败即保留）→ 回读确认。全部为空时目录整体消失，即 0 残留。

### 3. 活说明书（`GET /api/workbench-v2/manual`）

- 默认返回 JSON：`{ ok, workspaceDir, apiBase, wakePrompt, sections[5], tools, roles, panels, markdown, generatedAt }`。
- `?format=md` 返回 `text/markdown; charset=utf-8` 的完整说明书。
- 非 GET 返回 405 并在 `allow` 头声明 `GET`。
- 五个折叠场景：`quickstart`（30 秒看懂）、`blueprint-sandbox`（沙盘与活蓝图）、`quick-ticket`（一句话快单）、`client-bridge`（跨端一键闭环）、`dropin-part`（单文件长出新工具）。
- 工具/角色/面板均为**当前真机实时读取**，不是手写快照；停用零件后自动消失。

## 三、黑盒复现（真实构建产物 + 真 HTTP 服务器）

先构建并取当前 release：

```powershell
cd <隔离工作区>
npm run build
$active = (Get-Content dist/active.json | ConvertFrom-Json).current   # 形如 releases/v1796298223287/kernel.mjs
```

下面这条命令在**临时端口**启动 `dist/releases/<latest>/kernel.mjs`，用真 `http.createServer` + `attachWebServer` 实测 `/state`、`/manual` 与 `wb_bridge`（PowerShell；在 bash 里把 `@'…'@` 换成 `<<'EOF'` 即可）：

```powershell
$code = @'
import http from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { bootKernel } = await import(pathToFileURL(process.argv[1]).href);
const ws = mkdtempSync(join(tmpdir(), 'wb-bb-')), home = mkdtempSync(join(tmpdir(), 'wb-bb-home-'));
const kernel = await bootKernel({ workspaceDir: ws, homeDir: home, config: { userHomeDir: home } });
const routes = [];
kernel.attachWebServer({ register: (r) => { routes.push(r); return () => {}; }, tapIndex() {} });
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const exact = routes.find((r) => r.kind !== 'prefix' && r.path === url.pathname);
  const prefix = routes.filter((r) => r.kind === 'prefix' && url.pathname.startsWith(r.path)).sort((a, b) => b.path.length - a.path.length)[0];
  const hit = exact || prefix;
  if (!hit) { res.statusCode = 404; return res.end('not found'); }
  Promise.resolve(hit.handler(req, res)).catch((e) => { res.statusCode = 500; res.end(String(e)); });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const json = async (p) => JSON.parse(await (await fetch(base + p)).text());
const state = await json('/api/workbench-v2/state');
console.log('parts:', state.parts.length, '| client-bridge panel:', JSON.stringify(state.panels.find((p) => p.id === 'client-bridge')?.size));
console.log('targets:', state.clientBridge.targets.map((t) => `${t.id}:${t.status}`).join(' '));
const manual = await json('/api/workbench-v2/manual');
console.log('manual:', manual.ok, '| sections:', manual.sections.length, '| has wb_bridge:', manual.tools.includes('wb_bridge'));
const md = await fetch(base + '/api/workbench-v2/manual?format=md');
console.log('manual.md:', md.status, md.headers.get('content-type'));
const post = async (b) => (await (await fetch(base + '/api/workbench-v2/tool', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json());
const link = await post({ name: 'wb_bridge', args: { action: 'link', targetId: 'workspace-agents' }, role: 'coordinator' });
console.log('link:', link.data.ok, link.data.status, '| lines:', readFileSync(join(ws, '.agents/skills/dsh-workbench/SKILL.md'), 'utf8').split('\n').length - 1);
const unlink = await post({ name: 'wb_bridge', args: { action: 'unlink', targetId: 'workspace-agents' }, role: 'coordinator' });
console.log('unlink:', unlink.data.ok, '| removed:', unlink.data.removed.length);
server.close(); await kernel.dispose(); process.exit(0);
'@
node --input-type=module -e $code "dist/$active"
```

本机实测输出（2026-12-03，slot-2）：

```
parts: 14 | client-bridge panel: {"w":520,"h":480}
targets: antigravity:unlinked claude-code:unlinked codex-cli:unlinked opencode:unlinked workspace-agents:unlinked
manual: true | sections: 5 | has wb_bridge: true
manual.md: 200 text/markdown; charset=utf-8
link: true linked | lines: 15
unlink: true | removed: 2
```

（`targets` 全为 `unlinked` 是因为脚本把 `homeDir` 指到临时目录，绝不污染真实用户目录；`workspace-agents` 目标在临时工作区里创建，验证后已 0 残留删除。）

## 四、preCheck 证据

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck` | exit 0 |
| 架构闸门 | `npm run check:parts` | 通过：零跨零件 import、非测试文件均 ≤350 行 |
| 全量测试 | `npm test` | 17 文件 / 168 测试全过（含新增 10 个） |
| 构建 | `npm run build` | 产出 `dist/releases/<vN>/kernel.mjs` 并重生成清单 |
| 一键复验 | `npm run verify` | **exit 0** |

新增 10 个单测覆盖：沙盒内 5 目标探测、pkgRoot 向上解析、15 行门铃 + 脚本副本、手写技能拒覆盖、篡改后拒删除、force 重写/收回、0 残留拔除、custom 目录、`/manual` JSON+Markdown+405、`clientBridge` 状态、`bridge.updated` 事件、停用零件后工具/路由/面板全部注销。

## 五、硬边界自查

- 未修改 `parts/virtual-cursors/*`，未修改 `client/index.js`（构建会以相同内容重写该生成文件，已 `git checkout` 还原，与并行前端单 100% 零文件重叠）。
- 改动面仅：`parts/client-bridge/**`（新增）、`core/entry.ts`、`core/e2e.test.ts`、`parts-manifest.json`。
- 零跨零件 import：仅依赖 `core/contracts.ts` 与同目录本地模块。
- 不触碰客户端安装目录、二进制、登录态或注册表；只写用户官方 `skills/` 扩展位。
- 不做递归强删：`force` 也只删两样受管文件，私货永远保留并如实报告。

## 六、已知边界 / 与后续单的衔接

- 本单只做后端零件 + 面板/工具/路由契约；浮窗与设置页双入口 UI 属后续前端单，消费 `getState().clientBridge`（`targets` + `wakePrompt`）与 `panel:client-bridge` 即可，无需读本零件源码。
- `bridge.updated` 已加入 `core/entry.ts` 的 `BRIDGE_EVENTS` 供宿主订阅；overlay 的 SSE 白名单未改（工单限定不得动其它零件），前端如需实时推送可走 `/state` 轮询或后续单补白名单。
- 停用方式：`disabledParts: ["client-bridge"]`（或设置页开关），工具、路由、面板、状态切片一并退场，零残留。
- 若打包目录里没有 `scripts/wb.mjs`，`link` 会返回明确中文错误并提示检查 `pkgRoot`，不会写出半残技能。

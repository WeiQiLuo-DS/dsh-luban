# 角色工坊（wb_role + 可继承角色树）使用与验证说明

## 一、这单交付了什么

打通蓝图 3.3「可继承角色树与物理能力封闭」与沙盘「🎭 角色工坊」：主控可用一句话调 `wb_role` 创建/删除可继承特化子角色，设置面板可视化展示角色继承树并支持表单一键新建/删除。

| 文件 | 行数 | 改动 |
| --- | --- | --- |
| `core/contracts.ts` | — | `WorkbenchChassis` 新增可选 `unregisterRole?: (roleId) => void` |
| `core/kernel.ts` | — | 实现 `unregisterRole`（`roles.delete`） |
| `core/entry.ts` | — | `getState().roles` 补 `extends/isolation/preCheck/tools/workflowSteps/knowledgeMounts/qaHint/builtin`；`BRIDGE_EVENTS` 加 `role.updated` |
| `parts/role-confinement/role-tool.ts` | 177 | **新增** `wb_role`（list / save / delete）；save 统一走 `clampRoleLimits` 并透传 `truncated` |
| `parts/role-confinement/index.ts` | 325 | 挂载 `wb_role`；启动加载两个角色目录；`resolveRole` / 磁盘加载统一执行 8 条文本预算；`provides` 加 `tool:wb_role` |
| `parts/virtual-cursors/client/10-store.js` | — | `roles / rolesLoaded / showRoleWorkshop / showRoleForm / roleForm` 状态 |
| `parts/virtual-cursors/client/15-api.js` | — | `loadState` 同步 `roles`；`SSE_EVENT_NAMES` 与 `STATE_REFRESH_EVENTS` 加 `role.updated` |
| `parts/virtual-cursors/client/21-roles.js` | 160 | **新增** 角色工坊卡片 / 角色树 / 内联表单 / 删除（严格 ES5） |
| `parts/virtual-cursors/client/20-settings.js` | — | `controlsBody` 嵌入「🎭 角色工坊（可继承角色树 · 特化子角色）」 |
| `parts/virtual-cursors/client-overlay.js` | — | `__internals` 暴露角色工坊函数供测试 |
| `parts/overlay-drawer/bridge.ts` | — | `ALL_SSE_EVENTS` 加 `role.updated` |
| `client/index.js` | — | 构建产物，已包含角色工坊与 `role.updated`（本单前端必须真机可见，故保留重建结果） |

## 二、wb_role 怎么用

```jsonc
// 看角色树（内置 + 自定义 + builtin 标记 + 两个落盘目录）
{ "action": "list" }

// 一句话建子角色：继承 worker.dev 的工具边界/隔离方式/知识源，覆盖固定步骤
{ "action": "save", "id": "worker.lit", "name": "论文文献速读员",
  "extends": "worker.dev", "workflowSteps": ["检索","提炼","出对比卡"],
  "promptInjection": "只给文献检索与 PDF 工具" }

// 删除自定义角色（内置 4 角色永远删不掉）
{ "action": "delete", "id": "worker.lit" }
```

- `save` 接受简写字段（id / name / extends / category / icon / color / allowTools / rules / workflowSteps / promptInjection / qaHint / scope）或完整 `role` 对象；`workflowSteps` 支持数组或 `->` 分隔字符串。
- **物理封闭红线**：`category` 为 worker / qa 时，无论传什么都强制合并 `deny: ["ask_user_question","ask_user","ask_question","user_questions"]`——执行层不可能弹窗打扰人类。
- **继承**：父类工具白名单/黑名单、知识源、运行预设由 `resolveRole` 在解析时合并；子角色未写的字段不会被快照，父类后续调整仍然生效。
- **校验**：先 `resolveRole` 校验父类存在且无环，再原子落盘，再热注册，最后 `emit("role.updated")`。
- **落盘**：`scope=workspace`（默认）→ `<workspace>/.workbench/roles/<id>.json`；`scope=global` → `<home>/roles/<id>.json`。
- **保护**：内置 `coordinator / worker.dev / worker.research / qa.blackbox` 不可覆盖、不可删除。

### 8 条文本预算（上下文经济硬上限）

蓝图 3.3 的「文本规则硬性裁剪在 8 条以内」在**三条入口统一执行**，不是只靠提示词纪律：

| 字段 | 上限 | 裁剪方式 |
| --- | --- | --- |
| `promptInjection` | **8 行** | 按 `\n` 切行，保留前 8 行 |
| `rules` | **8 条** | 保留前 8 条 |
| `workflowSteps` | **8 条** | 保留前 8 条 |

- 统一入口：`parts/role-confinement/index.ts` 导出的 `clampRoleLimits(role) -> { role, truncated }`；`resolveRole`（继承链解析）、`loadRolesFromDir`（启动加载磁盘角色）、`wb_role save`（保存）全部经过它。
- `wb_role save` 的返回体在顶层附带 `truncated: boolean`：任一字段被裁剪为 `true`，全部未超限为 `false`。角色对象本身保持原结构（`truncated` 不写进角色 JSON）。
- 裁剪只发生在「应用 / 落盘」时，不会就地修改调用方传入的原对象。
- 超限示例（12 条规则 + 12 个固定步骤 + 12 行职责提示）：

```jsonc
{ "action": "save", "id": "worker.over", "name": "超量角色", "extends": "worker.dev",
  "rules": ["rule1", "…", "rule12"],
  "workflowSteps": ["step1", "…", "step12"],
  "promptInjection": "line1\n…\nline12" }
// 返回：{ "ok": true, "truncated": true, "role": { "workflowSteps": [8 条] }, … }
// 落盘 JSON：rules 8 条 / workflowSteps 8 条 / promptInjection 8 行
```

## 三、前端角色工坊（真机路径）

打开「设置 → 工作台」设置面板，向下滚动可见 **「🎭 角色工坊（可继承角色树 · 特化子角色）」** 卡片：

1. 默认展开：内置 4 个角色在上，自定义子角色缩进显示 `继承自 <parent>`、隔离方式、工具面（白名单 N 项 / 禁用列表）、`固定步骤 → 检索 → 提炼 → 出对比卡`；自定义行右侧有「删除」，内置行没有。
2. 点「+ 新建特化角色」展开精简表单：角色名、角色 id（留空按名字自动生成 `worker.*`）、继承父类（worker.dev / worker.research / 不继承）、固定工作流步骤（`->` 分隔）、职责提示。
3. 点「保存角色并热生效」→ 调 `callTool("wb_role", { action: "save", ... })` → 角色立即出现在树中并可直接派单。
4. 后端 `role.updated` 会经 SSE 触发前端 `loadState()` 自动刷新角色树。

机械验证（无需浏览器）：

```powershell
# 构建产物确实带上了角色工坊与事件名
Select-String -Path client/index.js -Pattern 'data-role-workshop|data-role-delete|role\.updated'
```

单元测试用 `node:vm` 真跑整包 `client/index.js`，模拟 React 渲染设置区，断言卡片标题、继承行、删除按钮、表单提交的 `wb_role` 载荷与 `role.updated` 事件表。

## 四、黑盒复现（真实构建产物 + 真 HTTP）

```powershell
cd <隔离工作区>
npm run build
$active = (Get-Content dist/active.json | ConvertFrom-Json).current
```

PowerShell 下把下面整段贴进去（bash 用 `<<'EOF'` 置换 here-string）：

```powershell
$code = @'
import http from 'node:http';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { bootKernel } = await import(pathToFileURL(process.argv[1]).href);
const ws = mkdtempSync(join(tmpdir(), 'wb-role-')), home = mkdtempSync(join(tmpdir(), 'wb-role-home-'));
const kernel = await bootKernel({ workspaceDir: ws, homeDir: home, config: { autoConfigureMcp: false } });
const events = []; kernel.subscribeBridgeEvents((name, payload) => events.push([name, payload]));
const routes = []; kernel.attachWebServer({ register: (r) => { routes.push(r); return () => {}; }, tapIndex() {} });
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
const getJson = async (p) => JSON.parse(await (await fetch(base + p)).text());
const post = async (b) => { const r = await fetch(base + '/api/workbench-v2/tool', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }); return { status: r.status, body: await r.json() }; };
const save = await post({ name: 'wb_role', role: 'coordinator', args: { action: 'save', id: 'worker.lit', name: '论文文献速读员', extends: 'worker.dev', workflowSteps: ['检索', '提炼', '出对比卡'] } });
console.log('save:', save.status, save.body.data.ok, save.body.data.path);
const state = await getJson('/api/workbench-v2/state');
const lit = state.roles.find((r) => r.id === 'worker.lit');
console.log('state:', lit.extends, '|', lit.isolation, '| builtin', lit.builtin, '|', JSON.stringify(lit.workflowSteps));
console.log('file:', existsSync(join(ws, '.workbench/roles/worker.lit.json')), '| role.updated events:', events.filter((e) => e[0] === 'role.updated').length);
const del = await post({ name: 'wb_role', role: 'coordinator', args: { action: 'delete', id: 'worker.lit' } });
console.log('delete:', del.body.data.ok, '| removed:', del.body.data.removed.length, '| gone:', !existsSync(join(ws, '.workbench/roles/worker.lit.json')));
const bad = await post({ name: 'wb_role', role: 'coordinator', args: { action: 'delete', id: 'qa.blackbox' } });
console.log('builtin delete:', bad.status, String(bad.body.error).slice(0, 18));
server.close(); await kernel.dispose(); process.exit(0);
'@
node --input-type=module -e $code "dist/$active"
```

本机实测输出（2026-12-03，slot-2）：

```
save: 200 true ~\AppData\Local\Temp\wb-role-SfdNoO\.workbench\roles\worker.lit.json
state: worker.dev | git-worktree | builtin false | ["检索","提炼","出对比卡"]
file: true | role.updated events: 1
delete: true | removed: 1 | gone: true
builtin delete: 400 严禁删除内置基础角色「qa.blac
```

### 8 上限真机实测（本轮返工，2026-12-05，slot-1）

同一套真实内核 + 真实 HTTP 工具路由，`wb_role save` 传 12 条规则 / 12 个固定步骤 / 12 行提示：

```
status: 200 | ok: true | truncated: true
file: rules 8 | steps 8 | promptLines 8
state: workflowSteps 8 | extends worker.dev | builtin false
role.updated events: 1
small: truncated false | steps ["检索","提炼"]
```

结论：超限落盘后 `rules/workflowSteps/promptInjection` 均为 8，`/state` 与磁盘文件一致；未超限角色 `truncated === false`。

## 五、preCheck 证据

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck` | exit 0 |
| 架构闸门 | `npm run check:parts` | 通过（零跨零件 import；role-confinement/index.ts 325、role-tool.ts 177、21-roles.js 160 均达标） |
| 全量测试 | `npm test` | **189 / 189 通过**（17 文件） |
| 构建 | `npm run build` | 产出 `dist/releases/<vN>/kernel.mjs` + `client/index.js` + `parts-manifest.json` |
| 一键复验 | `npm run verify` | **exit 0** |

本单累计新增 14 个测试：
- `role-confinement`（10）：双目录加载 + `wb_role` 仅 coordinator、save 落盘并强制 4 个禁问工具、global scope 落 `<home>/roles`、内置覆盖/未知父类/自继承/环/非法类别全部拒绝、delete 只删自定义且文件与注册同时消失；**本轮新增 5 个 8 上限回归**：`clampRoleLimits` 超限截断 + `truncated === true`、恰好 8 条不裁剪 + `truncated === false`、继承链与磁盘加载同样受预算约束、`wb_role save` 超限返回 `truncated: true` 且落盘为 8、未超限 save 返回 `truncated: false`。
- `virtual-cursors`（4）：`/state` 同步 roles、角色树渲染（继承自 / 隔离 / 工具面 / 固定步骤 / 内置 vs 自定义 / 仅自定义有删除）、内联表单提交 `wb_role save` 载荷、删除载荷与 ES5 纯度 + `role.updated` 事件表。

## 六、硬边界与已知取舍

- **不靠提示词防御**：worker/qa 的禁问工具是写进角色 JSON 的 `deny`，由宿主 `tools.restrict` 物理裁剪；即使模型注意力涣散也没有这把锤子。
- **8 条文本预算也是机械拦截**：`promptInjection ≤ 8 行 / rules ≤ 8 条 / workflowSteps ≤ 8 条` 在保存、继承解析、磁盘加载三处共用 `clampRoleLimits`，不存在「某个入口漏裁」；`truncated` 只作如实告知，不改变角色对象结构。
- **内置角色不可删/不可覆盖**：`wb_role` 在 save 与 delete 两处都硬拦，返回中文错误。
- **不反向固化死步骤**：顶层内置角色（coordinator 等）的 `workflowSteps` 未被改动，固定步骤只存在于自定义子角色。
- **`/state.roles.preCheck` 是原始快照**：自定义子角色未写 `preCheck` 时该字段为 `[]`，但真正派单时 `resolveRole` 会继承父类的 preCheck（避免快照导致父类后续调整失效）。前端角色树不展示 preCheck，展示的是隔离方式 / 工具面 / 固定步骤。
- **损坏的角色 JSON 不阻塞启动**：逐目录 try/catch，坏文件发出 `role-confinement:custom-load-error` 事件并跳过，其余角色照常挂载。
- **`scope` 默认 workspace**：避免污染用户主目录；需要跨工程复用时显式传 `scope: "global"`。
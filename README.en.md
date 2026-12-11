# dsh-exoskeleton (DSH Exoskeleton Workbench)

<p>
  <a href="https://weiqiluo-hias.github.io/dsh-exoskeleton/"><strong>▶ Live Interactive Demo</strong></a> ·
  <a href="README.md">简体中文</a> ·
  <a href="README.en.md"><strong>English</strong></a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="docs/blueprint.md">Architecture Summary</a> ·
  <a href="docs/HOST-SEAMS.md">Host Seams &amp; Self-Healing</a>
</p>

> **`dsh-exoskeleton` (DSH Exoskeleton Workbench · short: `DSH-Exo`) is an open-source multi-agent collaboration workbench plugin for desktop [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)** (Windows / macOS / Linux, zero third-party runtime dependencies, powered by Node 24 shipped with DSH, with built-in mobile remote control once installed).
>
> **Core positioning: "An exoskeleton for small models, an external toolbox for frontier models — without locking anything down"** (**「小模型的支撑骨架，大模型的外挂工具箱」**). It stays effectively invisible during everyday chat, and opens a non-occluding Right-Side Studio Dock plus 3-layer collaboration visuals on demand—coordinating frontier models as Coordinator & Black-Box QA with cost-effective DeepSeek workers backed by plain-text `.workbench/` disk truth.

![dsh-exoskeleton UI Preview](docs/assets/preview.png)

*UI preview rendered from the real client bundle (`client/index.js`): left native chat stays unobstructed while the Right-Side Studio Dock splits Blueprint & Task Board with live neural link beams and holographic tactical cursors. Try clicking panels, the Formation Star-Map, and the About/Install modal in the **[Live Interactive Demo](https://weiqiluo-hias.github.io/dsh-exoskeleton/)**.*

---

## Quick Start

### Prerequisite: Desktop Host

Install **[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)** on your computer (Windows / macOS / Linux desktop app, or local web host via `npx @deepseek-ai/dsh web`).

### Option 1: Let Your Desktop AI Install It in One Sentence (Recommended)

Send this prompt to DSH or any desktop AI coding assistant (`Claude Code`, `Antigravity`, `Codex`, etc.):

```text
Install https://github.com/WeiQiLuo-HIAS/dsh-exoskeleton as a DeepSeek Harness (DSH) plugin on my machine, then run node scripts/wb.mjs doctor to verify all checks pass.
```

### Option 2: Install into Desktop or Web DSH (Zero-Build Out of the Box)

Prebuilt kernel and client overlay artifacts (`dist/kernel.mjs`, `client/index.js`) ship directly in the repository:

- **DSH Desktop (zero CLI, recommended)**: Open **Plugins → Add Plugin** in the DSH sidebar, paste `https://github.com/WeiQiLuo-HIAS/dsh-exoskeleton`, and click **Install**. *(Note: the `desktop` profile is exclusively managed by the Electron app, so avoid running `dsh plugin --profile desktop` in a terminal.)*
- **DSH Web / CLI**:

```bash
dsh plugin --profile web install WeiQiLuo-HIAS/dsh-exoskeleton
# Or clone locally first:
git clone https://github.com/WeiQiLuo-HIAS/dsh-exoskeleton.git
dsh plugin --profile web add /ABS/PATH/TO/dsh-exoskeleton
```

- **Instant cross-model team & live off-peak gate setup**: Open **Settings → 外骨骼工作台 (Exoskeleton Workbench)** in DSH to select Coordinator, Worker, Research, and Black-Box QA models from grouped provider dropdowns, and optionally enable the **Role-Aware Live Off-Peak Gate** (fetches DeepSeek pricing & statutory holidays live at runtime—zero hardcoded calendars—deferring peak-billed workers while letting ACP Coordinator/QA keep flowing, with `⚡ Urgent` per-ticket bypass). Click **「📋 复制 AI 检索引导词」** to have your active agent detect local ACP binaries and API key env-var names automatically.

### Preview the UI First

- **Live Online Demo (desktop & mobile friendly)**: Visit **[https://weiqiluo-hias.github.io/dsh-exoskeleton/](https://weiqiluo-hias.github.io/dsh-exoskeleton/)** (loads the repository's real `client/index.js`, includes interactive dock split, Formation Star-Map, ticket mini-windows, and an **About & Install** guide).
- **Early static concept sandbox**: [`sandbox/tabletop-v2-sandbox.html`](sandbox/tabletop-v2-sandbox.html) is an earlier floating-window prototype — **clone or download the repository first and double-click it locally in a browser** (clicking it on GitHub displays raw HTML source).

---

## 1. What Is This?

A single AI chat window works great for quick questions, but falls apart on multi-file projects: decisions vanish across context compaction, parallel edits collide, and the same agent that wrote the code rubber-stamps its own work.

**`dsh-exoskeleton`** (DSH Exoskeleton Workbench · `DSH-Exo`, package / DSH plugin ID: `dsh-workbench-v2`) follows one core philosophy: **"An exoskeleton for small models, an external toolbox for frontier models — without locking anything down"** (**「小模型的支撑骨架，大模型的外挂工具箱，不限死任何东西」**). Its core kernel keeps only **16 zero-coupling engineering parts**, **4 core built-in roles** (`coordinator`, `worker.dev`, `worker.research`, `qa.blackbox`), a **pure same-origin `/preview` sandbox** (with zero custom header threshold on local bridge routes), and **3 true guardrails** (process-kill approval gate, worker/QA human-interruption confinement, honest black-box QA verification), while preserving the **Role-Aware Live Off-Peak Gate** and **multi-cursor semicircle flocking** (`applyCursorFlocking`):

- **For everyday tasks**: Effectively invisible — **0 buttons** added to DSH's native topbar, sidebar, or composer, leaving only a single translucent bottom-right Drawer capsule.
- **For complex projects**: Unfolds a non-occluding **Right-Side Studio Dock** (`🏔 Sandpit` / `📐 Blueprint` / `📋 Task Board` / `⚡ Live Stream`) plus 3-layer multi-agent telemetry—delegating tickets across physically confined Coordinator, isolated Workers, and independent Black-Box QA.

---

## 2. Meet the Roles & Guardrails First

Think of the workbench as a small engineering team backed by plain-text disk state (`State over Action`):

| Role | What It Does | What It **Physically Cannot** Do |
|---|---|---|
| **Coordinator** | Clarifies goals, jots drafts in Scratchpad, locks the 3-axis blueprint, dispatches tickets, and reincarnates cleanly (`♻️`) when sessions grow heavy. | **Has no source-code editing tools** — cannot quietly hack the codebase itself; must dispatch tickets. |
| **Workers (parallel × N)** | Software workers edit inside slot-pinned isolated worktrees (`.worktrees/slot-<n>`); research workers compute and inspect charts inside a persistent Python interpreter (`wb_python`). | **Cannot touch the main repo, other workers' sandboxes, or workbench state files.** |
| **QA Reviewer (Black-Box)** | Independently verifies deliverables (can be paired with a frontier model or fast model) from a real user's perspective and writes an unbounded `review.md`. | **Has no source-reading shortcut tools on source paths** — enforcing honest runtime testing against the approved blueprint. |

---

## 3. Right-Side Studio Dock, 3-Layer Visuals & Workflows

### 1. Non-Occluding Right-Side Studio Dock, Pure `/preview` Sandbox & Semicircle Cursor Flocking
- **Right-Side Studio Dock**: Multiple panels merge cleanly into right-hand dock tabs without blocking the main conversation (preserving background iframes and drafts), with one-click **`⊟` vertical split**, **`⇥` fold-to-edge `38px` rail**, **`⧉` / drag undock** & redock, and smart narrow-column Kanban collapsing empty columns.
- **Layer 1 · `🕸️ 编队星图` (1:1 Formation Star-Map)**: Responsive dark-space SVG topology inside `Live Stream` mapping `Human/Remote → Coordinator → Dev/Research → Black-Box QA → Sandpit/Merge`, complete with zero-token **`✨ 演练流转`** rehearsal and a compact `fleetMiniBar` inside Task Board.
- **Layer 2 · Screen-Space Neural Link Beams**: Dynamic Bezier energy beams and comet flight trails connecting blueprint sections (`node:*`) to Kanban tickets (`ticket:*`) and specialist cursors.
- **Layer 3 · True Same-Origin `/preview` Sandbox, `Micro-drift` & Semicircle Flocking (`applyCursorFlocking`)**:
  - **True Same-Origin `/preview` Sandbox**: `/preview` strictly blocks `.env`/`.git`/`.workbench` & path traversal (`403`) without injecting `CSP: sandbox` or probe scripts—supporting external CDN libraries, **ES Modules**, **`localStorage`**, **`.mp4` `206` Range streaming**, parent `iframe.contentDocument` DOM inspection, and **cursor targets inside the preview iframe**. Local bridge routes enforce loopback + same-origin without custom `X-Workbench-*` header hurdles (one-line `curl` works out of the box), and webhooks support LAN/private URLs.
  - **Holographic Tactical Cursors 2.0**: Four-corner lock-on halos, waveform badges, bottom-right card anchors, subtle **`Micro-drift`** life-motion, **bidirectional energy beam pulses**, `maxConcurrentWorkers: 4` default concurrency, and automatic semicircle fan-out via `applyCursorFlocking` whenever cursors cluster (`< 28px`). Click any badge to steer a running worker mid-turn.

### 2. Planning, Sign-Off & Role-Aware Live Off-Peak Gate (Cost-Saving Dispatch)
- **Scratchpad → Prototype → Blueprint**: Rough ideas go to Scratchpad; compare versions in the same-origin `/preview` sandpit and click **✓ Approve** to lock **Form**, **Scenario**, and **Capability**.
- **Live Off-Peak Gate Tutorial (`🌙 角色级实时峰谷工单闸门`)**:
  1. Open **Settings → 外骨骼工作台 (Exoskeleton Workbench)** and click **「🔄 立即刷新实时数据」** to fetch DeepSeek's live off-peak windows and current-year statutory holidays (zero hardcoded calendars).
  2. Choose **`new-only`** (finish active tickets cleanly, hold new peak-billed tickets until off-peak `+5s` buffer) or **`checkpoint`** (push a progress-save nudge to `ticket.md` 5m before peak, pause cleanly 1m before peak, and auto-resume from the same warm worktree slot via `reuseFrom` at the next off-peak window).
  3. **Zero blockage for frontier brains & urgent fixes**: Only usage-billed Workers (`deepseek*`) wait; external ACP Coordinators and Black-Box QA keep running, and any backlog ticket can be bypassed immediately with **「⚡ 急单」**.

### 3. Dispatch, `RoleProvider.skipQa`, `♻️ Coordinator Reincarnation` & Unattended Flow
- **Zero-translation compilation + `hold` / `dependsOn` / `quick` / `skipQa`**: Dispatch deterministic tickets compiled straight from blueprint truth on disk, or run 1-step `quick` fixes with warm `reuseFrom` slot reuse; roles or tickets with `RoleProvider.skipQa` / `skipQa: true` settle directly into `done/` on `wb_submit` (`ticket.completed`).
- **`♻️ Coordinator Reincarnation`**: When long sessions get heavy, trigger **Coordinator Reincarnation** from Settings, chat/mobile (`主控转生`), or `node scripts/wb.mjs reincarnate` to spin up a fresh coordinator automatically hydrated from `.workbench/` disk truth.
- **QA Dream Context & `wb_vault` Dual-Ledger Memory**: `wb_vault` pairs a long-term ledger (`USER.md` / `wiki` / workspace-scoped `journal.jsonl` lessons with `mtime`-based incremental SQLite FTS5 auto-reindex) with transient project scratch notes (`ttlHours` / `scope: "transient"`) that expire automatically without polluting frozen `USER.md`. First-turn memory warmup race never permanently locks `""` into session prompt cache, keeping Prompt KV Cache prefixes intact.

### 4. Remote Control, Self-Describing MCP & Drop-In Companion Tutorial (`mobile-companion.mjs`)
- **Cross-model lineup via ACP & dynamic MCP / built-in role conformance**: Plug local CLI models (`agy acp --stdio`, etc.) directly into Coordinator or Black-Box QA dropdowns via zero-dependency JSON-RPC 2.0 over stdio (`external-router`), paired with cost-effective DeepSeek workers. `scripts/mcp-bridge.mjs` reads `state.tools` & `state.roles` dynamically from `/state`, while `builtin: true` core roles (`coordinator`, `worker.*`, `qa.blackbox`) automatically allow matching drop-in tools (such as `wb_mobile`) without hardcoded host lists.
- **Self-describing `GET /remote/skill.md`, Streamable HTTP `POST /remote/mcp` & AI Bootstrap Card**: Any desktop or mobile AI client can fetch `GET /remote/skill.md` (`?token=` / `Bearer` / loopback) and invoke tools over Streamable HTTP `POST /remote/mcp`, or click **「📋 复制 AI 接入引导卡」** in the Remote Commander UI to copy endpoints, Bearer header, and companion capabilities in one click.
- **External client bridge (`wb_bridge`)**: Drop a ~15-line doorbell `SKILL.md` into Antigravity, Claude Code, Codex, or OpenCode (`client-bridge`) so external brains drive DSH seamlessly.
- **Drop-In Companion Ecosystem Tutorial ([`examples/parts/mobile-companion.mjs`](examples/parts/mobile-companion.mjs))**:
  1. **Zero-click lazy activation / one-click hot install**: Click **「🧩 一键装入无线移动伴侣扩展零件」** inside **「📱 手机遥控」**, or simply hit any `/remote/mobile/*` route to trigger zero-click lazy seeding and hot-mount (or copy `examples/parts/mobile-companion.mjs` into `~/.dsh/workbench-v2/parts/` or `.workbench/parts/`).
  2. **Multi-workspace `:8952` Hub, `manifest` ingestion & open `wb_mobile`**: `dropin-parts` hot-mounts the **multi-workspace shared `:8952` multi-tenant Hub** (`GET /remote/ping` with `workspaceCount`, `POST /remote/mobile/{poll,result,artifact}`), **`wb_mobile` opened to `@coordinator` / `@worker.*` / `@qa.blackbox`**, and **`skipQa: true` `worker.errand`**. Pairing ingests `/companion/manifest` (`ops` / `savedRecipes` / `recentApps`) and surfaces `companionSummary` in `/state`, `wb_remote(guide)`, and `wb_orchestrator(status)`.
  3. **Cross-device closed loop (`includeScreenshot: true`, `POST /remote/mobile/artifact`, `急单：`, `草稿：`, `?sinceSeq=`)**: Calling `wb_mobile` with `registerPreview: true` automatically forwards `includeScreenshot: true` so phone photos/screenshots land straight in the same-origin Prototype Sandbox and wake tickets; remote commands support `急单：` (bypasses peak gate), `草稿：` (writes directly to Blueprint Scratchpad), and `GET /remote/state?sinceSeq=<n>`.
  4. **📡 `:8953` + UDP `:8954` + mDNS `_dsh-exoskeleton._tcp.local.` Discovery & `:8952` Auto-Fallback**: If `:8952` hits `EADDRINUSE`, the Hub automatically falls back through `8955..8962 -> 0` and reports `lanFallbackFrom`; UDP `:8954` answers `DSH_EXOSKELETON_FIND_HUB` alongside RFC 6762/6763 **mDNS `_dsh-exoskeleton._tcp.local.`** queries. `POST /remote/mobile/discover` returns a unified `{ found, phoneHost, pairError, devices }` contract supporting **Tailscale `100.64.0.0/10`**, real-netmask broadcast, **ADB loopback auto-discovery** (`127.0.0.1:18953`), and **DHCP IP self-healing**.
  5. **📱 Zero-Dependency ES5 SVG QR Code (`37-a-qr-svg.js`) & `lanMobileUiUrl`**: `/remote/state` exposes `lanMobileUiUrl` (real LAN `/remote/ui`, never `127.0.0.1`), and the client renders pure ES5 ISO 18004 SVG QR codes for instant phone scanning into compatible mobile companions (such as **ShellMind**) or the built-in mobile web UI.
  - **Third-Party Domain Plugin Socket (`RoleToolGrant` + `/preview`)**: External domain plugins can declare exact tool names or prefix `*` grants via `DropinModule.roleToolGrants`, `chassis.registerRoleToolGrant`, or `config.roleToolGrants` to wire new tools into role confinement and the same-origin `/preview` sandbox with zero kernel hardcoding (while `tools.deny` red lines remain unbypassable). See [ChemSmith](https://github.com/WeiQiLuo-HIAS/chemsmith) as an external scientific plugin example.

### 5. 💬 Bidirectional Human ↔ Any-Role & Inter-Role Dialogue
- **Click-to-Chat `💬 双向对话` Bubbles**: Click any **Formation Star-Map** role node (`🧭 主控编排`, `🛠️ Worker`, `🔍 黑盒 QA`), holographic tactical cursor, or Kanban ticket to open a live **`💬 双向对话`** chat bubble window backed by `POST /api/workbench-v2/dialogue` & `GET /api/workbench-v2/dialogue`.
- **Active Addressing & Auto-Wake (`wb_sync`)**: Address `@coordinator`, `@qa`, `@worker.<role>`, `@T-xxxx`, `@human`, or `@all` with optional `ticketId`, `urgent`, `needDecision`, and `options`. Idle targets auto-wake via `driver.send` with replies captured right back into the chat bubbles; busy targets gently defer to `<sync-pulse>` unless `urgent: true` forces an immediate steer.
- **4-Turn Anti-Ping-Pong Circuit Breaker & Decision Push-Back**: Consecutive agent-to-agent auto-hops are capped at **4 turns** before escalating back to Coordinator/Human, while `needDecision: true` syncs automatically register into `questions.json` and push `resolve_question` rulings straight back to the waiting worker.

### 6. 🧭 Transparent Action Dial, Deterministic Turn Receipts & Preserve-Worktree Recycle
- **Live Telemetry Dial (`sessionActivity` / `session.activity` SSE)**: Star-Map nodes and chat bubbles display real-time **`🛠️ activeTool · elapsed`** timers (e.g. `🛠️ python_exec · 1m12s`), and flag **`⏸️ 已停轮次·未交单`** (`idle_unsubmitted`) when a worker turn stops without calling `wb_submit` or opening a decision question.
- **Deterministic Terminal Receipts & ACP `driver.stop()`**: Supports ACP **`driver.stop()`** cancellation and decoupled **`turnTimeoutMs`** for unlimited slow-model turns (`maxConcurrentWorkers` defaults to `4`). `wakeCoordinatorOnSessionFailure` emits `session.failed` and wakes the coordinator whenever a worker/QA fails, while `checkWorkerUnsubmittedIdle` checks 4 deterministic facts before waking the coordinator—never killing legitimate long-running tasks. Host-wide idle-aware restart smoothly hands off `loader/*` updates when all workspaces are idle.
- **Single-Slot Preserve-Worktree Recycle (`🔄 重拉工位`)**: Click **「🔄 重拉工位」** in the Star-Map/bubble/ticket window—or call **`POST /api/workbench-v2/sessions/recycle`** / **`wb_orchestrator(action="recycle")`**—to stop a wedged worker/QA session, preserve its isolated worktree and uncommitted edits, and inject `git status`/`diff --stat` into a fresh replacement session (blocked for `coordinator`).

---

## 4. Why Models Stay Reliable Here

1. **Physical capability confinement**: Enforced via DSH `tools.restrict` allowlists rather than fragile prompt nag-lists.
2. **State over Action**: Truth lives in plain-text `.workbench/` files; models swap or reincarnate without losing context.
3. **Cache-friendly deltas & slot-pinned reuse**: `wb_sync` appends only unread `<sync-pulse>` deltas (0 bytes when idle); `reuseFrom` remounts follow-up branches onto warm `slot-<n>` directories.
4. **CSP-safe `0.1s` in-place hot-swap**: Rebuilds swap the stateless kernel atomically (rolling back within `200ms` on load error); the frontend hot-swapper falls back automatically to same-origin `<script src>` when Electron CSP blocks `eval()`, keeping active drafts intact.

---

## 5. "Everything is a Part": 16 Zero-Coupling Parts + Drop-Ins

`npm run check:parts` enforces zero cross-part imports and a hard `≤ 350` LOC limit per non-test source file (`core/` thin chassis + 16 parts + drop-in `.workbench/parts/` `.mjs`/`.ts`/`# @wb-part` `.py` files):

| Part ID | Path | Responsibility | External Requirements |
|---|---|---|---|
| `worktree-isolation` | [`parts/worktree-isolation/`](parts/worktree-isolation/) | `git-worktree` / `shadow-dir` / `none` slot mounts + conflict-aborting safe merge | None (Git auto-detected) |
| `python-runtime` | [`parts/python-runtime/`](parts/python-runtime/) | Session/worktree-isolated persistent Python interpreter (`boot.py`, `show_image`, 16 KiB spill) | `python` |
| `knowledge-vault` | [`parts/knowledge-vault/`](parts/knowledge-vault/) | Plain-text memory + Node 24 built-in SQLite FTS5 index (`wb_vault`) | None |
| `temporal-pulse` | [`parts/temporal-pulse/`](parts/temporal-pulse/) | Session-cursor `<sync-pulse>` deltas in `tools/post-execute` (0 bytes when idle) | None |
| `role-confinement` | [`parts/role-confinement/`](parts/role-confinement/) | Built-in roles + `extends` tree (8-rule cap) + `tools.restrict` allowlist | None |
| `blueprint-board` | [`parts/blueprint-board/`](parts/blueprint-board/) | 3-axis blueprint, scratchpad, `/preview` compare & approve, 4-dir board, `quick` & `dispatch` | None |
| `blackbox-qa` | [`parts/blackbox-qa/`](parts/blackbox-qa/) | Resident `wb_review` exit, blueprint slip check, lesson logging, merge-before-`done/` | None |
| `session-orchestrator` | [`parts/session-orchestrator/`](parts/session-orchestrator/) | Persistent session binding, slot parallelism, `reuseFrom`, unattended spawn & reincarnation | None |
| `dropin-parts` | [`parts/dropin-parts/`](parts/dropin-parts/) | Zero-compile drop-in slot watching `.workbench/parts/` & global parts dir | None (`.py` needs `python`) |
| `execution-guard` | [`parts/execution-guard/`](parts/execution-guard/) | Process-kill approval gate, QA source-read firewall, pre-write real syntax check | None |
| `overlay-drawer` | [`parts/overlay-drawer/`](parts/overlay-drawer/) | Non-occluding right-dock allocator, pin sovereignty, workspace-routed host HTTP bridge | None |
| `virtual-cursors` | [`parts/virtual-cursors/`](parts/virtual-cursors/) | Right-Side Studio Dock, 3-layer Star-Map / Neural Beams / Tactical Cursors 2.0, Settings UI | None |
| `external-router` | [`parts/external-router/`](parts/external-router/) | Generic ACP JSON-RPC 2.0 over stdio USB-C router + `acp-models.json` cache | Local ACP CLI |
| `client-bridge` | [`parts/client-bridge/`](parts/client-bridge/) | Cross-client doorbell `SKILL.md` linker (`Antigravity`/`Claude Code`/`Codex`) + `/manual` | None |
| `host-reloader` | [`parts/host-reloader/`](parts/host-reloader/) | `0.1s` in-place kernel/client hot swap + idle-gated Windows silent restart (`wb_reload`) | Windows for silent restart |
| `remote-commander` | [`parts/remote-commander/`](parts/remote-commander/) | Universal socket, Agent onboarding guide, zero-plugin mobile web UI (`/remote/ui`), `dsh-im` adapter | None |

---

## 6. Developing, Self-Healing (`doctor`), and Repository Layout

Only needed if modifying plugin source (Node.js ≥ 24):

```bash
cd dsh-exoskeleton
npm install
npm run verify     # tsc --noEmit + check:parts + vitest run (29 suites / 394 tests) + esbuild bundle
node scripts/wb.mjs doctor
```

```text
dsh-exoskeleton/                 # package / DSH plugin ID: dsh-workbench-v2
├── loader/                      # Immutable static proxy shell & workspace pool
├── core/                        # Thin chassis (5 contracts, timeline spine, E2E tests)
├── parts/                       # 16 zero-coupling standalone parts (<= 350 LOC each)
├── examples/parts/              # Single-file drop-in ecosystem parts (e.g. mobile-companion.mjs)
├── client/index.js              # Prebuilt DSH shell.overlay client bundle
├── dist/                        # Prebuilt kernel releases, contracts & boot.py
├── docs/demo/index.html         # GitHub Pages live interactive demo (loads real client/index.js)
├── sandbox/                     # Early single-file prototype (clone/download to open locally)
└── scripts/                     # esbuild pipeline, check:parts, curate-showcase, wb.mjs doctor
```

---

## FAQ

- **Q: Why do I only see text/code when opening the GitHub URL on my phone?**  
  **A:** GitHub repository pages host source code and documentation rather than a live web app. Open the **[Live Interactive Demo](https://weiqiluo-hias.github.io/dsh-exoskeleton/)** to explore the UI directly in desktop or mobile browsers.
- **Q: Can I install this into the official mobile DeepSeek App or `chat.deepseek.com`?**  
  **A:** **No.** Neither the mobile DeepSeek App nor the public web chat supports plugins or local filesystem access. `dsh-exoskeleton` installs inside desktop **[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)**.
- **Q: Can I manage tasks from my phone after installing it on my PC?**  
  **A:** **Yes.** Once DSH is running on your computer with `dsh-exoskeleton` enabled, use the built-in mobile remote web UI (`/api/workbench-v2/remote/ui`) or connect Webhook / `dsh-im` to monitor status, nudge workers, approve prototypes, or trigger coordinator reincarnation remotely.
- **Q: Which AI should I send the one-sentence install prompt to?**  
  **A:** Send it to your desktop DSH or a desktop AI coding tool that can run commands on your PC (such as Claude Code, Antigravity, or Codex) — not a phone chat app.
- **Q: Does this compete with Claude Code, Antigravity, or Codex?**  
  **A:** Not at all — `dsh-exoskeleton` (DSH Exoskeleton Workbench) is a neutral cockpit and disk-state guardrail. Plug any frontier coding brain in as Coordinator or Black-Box QA via ACP or `client-bridge`, while routing parallel execution to cost-effective DeepSeek workers.

---

## Inspirations & Credits

- **DeepSeek Harness (DSH)** — Cordis plugin architecture, `tools.restrict`, and `shell.overlay`.
- **[2youg1/sprawling-agents](https://github.com/2youg1/sprawling-agents) (`Mei` & `Sprawling`)** — Persistent `wb_python` interpreter design, append-only ledgers, and plain-text memory.
- **[mashanglinyu/luanyujia-workbench](https://github.com/mashanglinyu/luanyujia-workbench)** — *"Everything is a Part"* philosophy and shell/hot-reload separation.
- **Sakana AI · Continuous Thought Machines (CTM)** — Inspiration for temporal synchronization across collaborating agents.

## License

MIT

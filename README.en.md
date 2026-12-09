# dsh-luban (Luban Workbench)

<p>
  <a href="https://weiqiluo-ds.github.io/dsh-luban/"><strong>▶ Live Interactive Demo</strong></a> ·
  <a href="README.md">简体中文</a> ·
  <a href="README.en.md"><strong>English</strong></a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="docs/blueprint.md">Architecture Summary</a> ·
  <a href="docs/HOST-SEAMS.md">Host Seams &amp; Self-Healing</a>
</p>

> **`dsh-luban` (Luban Workbench) is an open-source multi-agent collaboration workbench plugin for desktop [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)** (Windows / macOS / Linux, zero third-party runtime dependencies, powered by Node 24 shipped with DSH, with built-in mobile remote control once installed).
>
> It stays effectively invisible during everyday chat, and opens a non-occluding Right-Side Studio Dock plus 3-layer collaboration visuals on demand—coordinating frontier models as Coordinator & Black-Box QA with cost-effective DeepSeek workers backed by plain-text `.workbench/` disk truth.

![dsh-luban UI Preview](docs/assets/preview.png)

*UI preview rendered from the real client bundle (`client/index.js`): left native chat stays unobstructed while the Right-Side Studio Dock splits Blueprint & Task Board with live neural link beams and holographic tactical cursors. Try clicking panels, the Formation Star-Map, and the About/Install modal in the **[Live Interactive Demo](https://weiqiluo-ds.github.io/dsh-luban/)**.*

---

## Quick Start

### Prerequisite: Desktop Host

Install **[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)** on your computer (Windows / macOS / Linux desktop app, or local web host via `npx @deepseek-ai/dsh web`).

### Option 1: Let Your Desktop AI Install It in One Sentence (Recommended)

Send this prompt to DSH or any desktop AI coding assistant (`Claude Code`, `Antigravity`, `Codex`, etc.):

```text
Install https://github.com/WeiQiLuo-DS/dsh-luban as a DeepSeek Harness (DSH) plugin on my machine, then run node scripts/wb.mjs doctor to verify all checks pass.
```

### Option 2: Install into Desktop or Web DSH (Zero-Build Out of the Box)

Prebuilt kernel and client overlay artifacts (`dist/kernel.mjs`, `client/index.js`) ship directly in the repository:

- **DSH Desktop (zero CLI, recommended)**: Open **Plugins → Add Plugin** in the DSH sidebar, paste `https://github.com/WeiQiLuo-DS/dsh-luban`, and click **Install**. *(Note: the `desktop` profile is exclusively managed by the Electron app, so avoid running `dsh plugin --profile desktop` in a terminal.)*
- **DSH Web / CLI**:

```bash
dsh plugin --profile web install WeiQiLuo-DS/dsh-luban
# Or clone locally first:
git clone https://github.com/WeiQiLuo-DS/dsh-luban.git
dsh plugin --profile web add /ABS/PATH/TO/dsh-luban
```

- **Instant cross-model team & live off-peak gate setup**: Open **Settings → Workbench** in DSH to select Coordinator, Worker, Research, and Black-Box QA models from grouped provider dropdowns, and optionally enable the **Role-Aware Live Off-Peak Gate** (fetches DeepSeek pricing & statutory holidays live at runtime—zero hardcoded calendars—deferring peak-billed workers while letting ACP Coordinator/QA keep flowing, with `⚡ Urgent` per-ticket bypass). Click **「📋 复制 AI 检索引导词」** to have your active agent detect local ACP binaries and API key env-var names automatically.

### Preview the UI First

- **Live Online Demo (desktop & mobile friendly)**: Visit **[https://weiqiluo-ds.github.io/dsh-luban/](https://weiqiluo-ds.github.io/dsh-luban/)** (loads the repository's real `client/index.js`, includes interactive dock split, Formation Star-Map, ticket mini-windows, and an **About & Install** guide).
- **Early static concept sandbox**: [`sandbox/tabletop-v2-sandbox.html`](sandbox/tabletop-v2-sandbox.html) is an earlier floating-window prototype — **clone or download the repository first and double-click it locally in a browser** (clicking it on GitHub displays raw HTML source).

---

## 1. What Is This?

A single AI chat window works great for quick questions, but falls apart on multi-file projects: decisions vanish across context compaction, parallel edits collide, and the same agent that wrote the code rubber-stamps its own work.

**`dsh-luban`** (package / DSH plugin ID: `dsh-workbench-v2`) presents two faces:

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

### 1. Non-Occluding Right-Side Studio Dock & 3-Layer Collaboration Visuals
- **Right-Side Studio Dock**: Multiple panels merge cleanly into right-hand dock tabs without blocking the main conversation (preserving background iframes and drafts), with one-click **`⊟` vertical split**, **`⇥` fold-to-edge `38px` rail**, **`⧉` / drag undock** & redock, and smart narrow-column Kanban collapsing empty columns.
- **Layer 1 · `🕸️ 编队星图` (1:1 Formation Star-Map)**: Responsive dark-space SVG topology inside `Live Stream` mapping `Human/Remote → Coordinator → Dev/Research → Black-Box QA → Sandpit/Merge`, complete with zero-token **`✨ 演练流转`** rehearsal and a compact `fleetMiniBar` inside Task Board.
- **Layer 2 · Screen-Space Neural Link Beams**: Dynamic Bezier energy beams and comet flight trails connecting blueprint sections (`node:*`) to Kanban tickets (`ticket:*`) and specialist cursors.
- **Layer 3 · Holographic Tactical Cursors 2.0**: Four-corner lock-on halos, waveform badges, bottom-right card anchors that never obscure ticket titles, and **Option 2.3-B sandboxed preview probing** (`/preview` enforces `CSP: sandbox`, blocks `.env`/`.git`/`.workbench` with `403`, and injects the read-only `__wbCursorQuery` `postMessage` probe); overlapping cursors (`< 28px`) automatically fan out in a semicircle via `applyCursorFlocking`. Click any badge to steer a running worker mid-turn (`[prefix | timestamp] <text>`).

### 2. Planning & Sign-Off: Scratchpad → Prototype → Blueprint
- **Rough ideas go to Scratchpad** without polluting the confirmed blueprint or getting lost to compaction.
- **Approve the prototype, lock the blueprint**: Compare versions side by side in the Prototype Sandpit and click **✓ Approve**; every confirmed node locks down **Form**, **Scenario**, and **Capability**.

### 3. Dispatch, `RoleProvider.skipQa`, `♻️ Coordinator Reincarnation` & Unattended Flow
- **Zero-translation compilation + `hold` / `dependsOn` / `quick` / `skipQa`**: Dispatch deterministic tickets compiled straight from blueprint truth on disk, or run 1-step `quick` fixes with warm `reuseFrom` slot reuse; roles or tickets with `RoleProvider.skipQa` / `skipQa: true` settle directly into `done/` on `wb_submit` (`ticket.completed`).
- **`♻️ Coordinator Reincarnation`**: When long sessions get heavy, trigger **Coordinator Reincarnation** from Settings, chat/mobile (`主控转生`), or `node scripts/wb.mjs reincarnate` to spin up a fresh coordinator automatically hydrated from `.workbench/` disk truth.
- **QA Dream Context & `wb_vault` FTS5**: `qa.reviewed` lessons write to `wb_vault` SQLite FTS5 and inject compact frozen snapshots at new session startup to preserve Prompt KV Cache prefix hits.

### 4. Remote Control & Cross-Client Cockpit (`ACP` + `Joint Contract v2` + `🔌 client-bridge`)
- **Cross-model lineup via ACP & dynamic MCP discovery**: Plug local CLI models (`agy acp --stdio`, etc.) directly into Coordinator or Black-Box QA dropdowns via zero-dependency JSON-RPC 2.0 over stdio (`external-router`), paired with cost-effective DeepSeek workers. `scripts/mcp-bridge.mjs` reads `state.tools` & `state.roles` dynamically from `/state` to expose custom roles and hot-swapped `.workbench/parts/*` tools on the fly.
- **External client bridge (`wb_bridge`)**: Drop a ~15-line doorbell `SKILL.md` into Antigravity, Claude Code, Codex, or OpenCode (`client-bridge`) so external brains drive DSH seamlessly.
- **Open `Joint Contract v2` Wireless Companion Gateway (`remote-commander`)**: Vendor-neutral, zero-hardcoding wireless LAN/hotspot gateway (configurable `lanPort`, default `:8952`, `errandRoleId`, private-IP firewall, `loopbackOnly` config, SSRF-blocked webhooks) enabling any compliant companion client (such as **ShellMind**) to connect plug-and-play. Supports `GET /remote/{ping,state?sinceSeq=}`, `POST /remote/command` (`contextMode: "engineering"` no-downgrade & `stripL1DraftAdvice` dual-track anti-anchoring ledger), `POST /remote/mobile/{poll,result}` + `wb_mobile` (`payment_blocked` physical freeze + `readOnly` safe extraction), zero-plugin `/remote/ui`, and optional `dsh-im` 9-channel adapter.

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
cd dsh-luban
npm install
npm run verify     # tsc --noEmit + check:parts + vitest run (26 suites / 335 tests) + esbuild bundle
node scripts/wb.mjs doctor
```

```text
dsh-luban/                       # package / DSH plugin ID: dsh-workbench-v2
├── loader/                      # Immutable static proxy shell & workspace pool
├── core/                        # Thin chassis (5 contracts, timeline spine, E2E tests)
├── parts/                       # 16 zero-coupling standalone parts (<= 350 LOC each)
├── client/index.js              # Prebuilt DSH shell.overlay client bundle
├── dist/                        # Prebuilt kernel releases, contracts & boot.py
├── docs/demo/index.html         # GitHub Pages live interactive demo (loads real client/index.js)
├── sandbox/                     # Early single-file prototype (clone/download to open locally)
└── scripts/                     # esbuild pipeline, check:parts, curate-showcase, wb.mjs doctor
```

---

## FAQ

- **Q: Why do I only see text/code when opening the GitHub URL on my phone?**  
  **A:** GitHub repository pages host source code and documentation rather than a live web app. Open the **[Live Interactive Demo](https://weiqiluo-ds.github.io/dsh-luban/)** to explore the UI directly in desktop or mobile browsers.
- **Q: Can I install this into the official mobile DeepSeek App or `chat.deepseek.com`?**  
  **A:** **No.** Neither the mobile DeepSeek App nor the public web chat supports plugins or local filesystem access. `dsh-luban` installs inside desktop **[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)**.
- **Q: Can I manage tasks from my phone after installing it on my PC?**  
  **A:** **Yes.** Once DSH is running on your computer with `dsh-luban` enabled, use the built-in mobile remote web UI (`/api/workbench-v2/remote/ui`) or connect Webhook / `dsh-im` to monitor status, nudge workers, approve prototypes, or trigger coordinator reincarnation remotely.
- **Q: Which AI should I send the one-sentence install prompt to?**  
  **A:** Send it to your desktop DSH or a desktop AI coding tool that can run commands on your PC (such as Claude Code, Antigravity, or Codex) — not a phone chat app.
- **Q: Does this compete with Claude Code, Antigravity, or Codex?**  
  **A:** Not at all — `dsh-luban` is a neutral cockpit and disk-state guardrail. Plug any frontier coding brain in as Coordinator or Black-Box QA via ACP or `client-bridge`, while routing parallel execution to cost-effective DeepSeek workers.

---

## Inspirations & Credits

- **DeepSeek Harness (DSH)** — Cordis plugin architecture, `tools.restrict`, and `shell.overlay`.
- **[2youg1/sprawling-agents](https://github.com/2youg1/sprawling-agents) (`Mei` & `Sprawling`)** — Persistent `wb_python` interpreter design, append-only ledgers, and plain-text memory.
- **[mashanglinyu/luanyujia-workbench](https://github.com/mashanglinyu/luanyujia-workbench)** — *"Everything is a Part"* philosophy and shell/hot-reload separation.
- **Sakana AI · Continuous Thought Machines (CTM)** — Inspiration for temporal synchronization across collaborating agents.

## License

MIT

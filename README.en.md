# dsh-luban (Luban Workbench)

<p>
  <a href="README.md">简体中文</a> ·
  <a href="README.en.md"><strong>English</strong></a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="parts-manifest.json">Parts Manifest (JSON)</a> ·
  <a href="docs/blueprint.md">Architecture Summary</a> ·
  <a href="docs/HOST-SEAMS.md">Host Seams &amp; Self-Healing</a>
</p>

> **An open-source multi-agent collaboration workbench plugin for DeepSeek Harness (DSH).**
> Stays invisible during everyday chat; expands floating panels on demand when tackling complex projects, delegating work across three clearly separated agent roles with black-box QA.

---

## 1. What Is This?

A single AI chat window works great for quick questions, but falls apart on full multi-file projects: decisions get forgotten after context compaction, parallel edits collide, and the same agent that wrote the code rubber-stamps its own work.

**`dsh-luban`** (package / DSH plugin ID: `dsh-workbench-v2`) is a native plugin for **DeepSeek Harness (DSH)** with **zero third-party runtime dependencies** (running purely on Node 24 shipped with DSH). It presents two faces:

- **For everyday tasks**: Effectively invisible — **0 buttons** added to DSH's native topbar, sidebar, or composer, leaving only a single translucent bottom-right Drawer capsule.
- **For complex projects**: Splits the work across **three distinct agent roles** and surfaces only the relevant floating panels (Prototype Preview, Blueprint, Task Board, Activity Stream) on demand so you can monitor progress and steer at any time.

---

## 2. Meet the Three Roles First

Think of the workbench as a small engineering team — a project lead, builders, and an independent tester:

| Role | What It Does | What It **Physically Cannot** Do |
|---|---|---|
| **Coordinator** | Talks with you to clarify goals, jots down rough drafts, finalizes the blueprint, dispatches tickets, and tracks progress. | **Has no source-code editing tools** — cannot quietly hack the codebase itself; must dispatch tickets. |
| **Workers (parallel × N)** | Each takes one ticket: software workers edit inside their own isolated directory copy so parallel edits never collide; research/data workers run inside a single persistent Python interpreter (`wb_python`) to compute and inspect plots. Submits a usage guide when done. | **Cannot touch the main repo, other workers' sandboxes, or workbench state files.** |
| **QA Reviewer (Black-Box)** | Tests deliverables strictly from a real user's perspective and writes an unbounded prose review report. If any core path was not actually exercised, the engine refuses a `pass` verdict. | **Has no source-reading shortcut tools (`read_file` / `grep` / `glob` on source paths)** — making real runtime verification the path of least resistance (enforced at the agent tool/path layer rather than an OS container). |

---

## 3. What Using It Feels Like (Step by Step)

### 1. Everyday Chat: Zero Clutter
Use DSH exactly as before. Panels only appear when you open the bottom-right Drawer capsule or start a multi-step project.

### 2. Planning & Sign-Off: Scratchpad → Prototype → Blueprint
- **Rough ideas go to Scratchpad**: Unsettled ideas during discussion are captured in the Scratchpad without polluting the confirmed blueprint or getting lost to context compaction.
- **Approve the prototype, lock the blueprint**: Preview interactive versions in the Prototype Preview panel before signing off. Every confirmed blueprint node locks down the deliverable along **three plain-language axes**:
  1. **Form**: What it looks like, which native module/interface it belongs to, and which approved prototype it binds to.
  2. **Scenario**: How a real user uses it end to end, what feedback they see, and how the flow concludes.
  3. **Capability**: Exact actions and real data/state transitions it must perform.

### 3. Dispatch, Live Visibility & Floating Ticket Mini-Window
- **Mechanical zero-translation tickets + Hold & Dependency gating**: Dispatch from a confirmed blueprint node or a 1-step `quick` ticket. Optionally stage batches with `hold: true`, unlock everything with one click (**▶ Release All** / `release`), and sequence chains with `dependsOn` (automatically unblocked once upstream reaches `done/`).
- **Live board lights & instant Ticket Mini-Window**: The Task Board supports `Columns / Blueprint` views with real `pre-execute` tool-activity lights. Click any card to pop a draggable floating **Ticket Mini-Window** directly over your active chat (`Live Feed` / `Ticket` / `Usage Guide` / `Review`, dismiss with `Esc` — no session switching).
- **Prefixed append & live steer**: Pick quick tags (`用户追加`, `紧急纠偏`, `范围调整`, `验收补充`) or type any custom prefix inside the Mini-Window; hitting Enter appends `[prefix | timestamp] <text>` to `ticket.md` and `steer`s the live worker immediately.

### 4. Black-Box QA, Dreaming Loop & Autonomous Progression
- **QA Dream Context & vault capture**: On `wb_submit`, the orchestrator packs ticket appends, timeline decisions, and recent human coordinator corrections into a compact `dreamContext` for Black-Box QA, and `qa.reviewed` lessons write straight into `wb_vault` SQLite FTS5.
- **Unattended coordinator wake & human arbitration**: After QA reviews (pass, fail, or merge conflict), the orchestrator wakes the coordinator via `mode: "queue"` with a compact 3-part summary (verdict, experience/gaps, blueprint alignment + board counts) while unlocking dependent tickets automatically. Ambiguities are queued cleanly via `wb_ticket(defer)` into the board's **Pending Arbitration** bar instead of blocking parallel work.
- **KV-cache-safe frozen boot memory**: Distilled `wb_vault` snapshots freeze once per coordinator session (and inject into newly spawned Worker/QA sessions), preserving long-session prompt prefix KV cache hits.
- **Side-by-side prototype compare & 1-click approve**: Compare any two preview versions side by side and click **✓ Approve** to finalize and notify the coordinator directly from the sandpit.

### 5. Remote Control Anywhere (Universal Socket + Zero-Plugin Mobile UI)
- **Agent-guided setup (`wb_remote(guide)` / `/remote/guide`)**: Instead of forcing one specific chat app, tell your AI how you want to control the workbench remotely; it probes your machine and walks novices through a 2-question setup script.
- **1-in, 1-out universal socket**: External tools only connect to two seams — `POST /api/workbench-v2/remote/command` (status, pause/resume dispatch, approve questions, safe restart, wishes/todos) and `remote.notify` (normalized SSE stream + optional HMAC-signed Webhook).
- **Single-file adapter seeder (`wb_remote(seed_adapter)`)**: Generates `_example-` hot-loadable drop-in templates into `~/.dsh/workbench-v2/parts/`.
- **Zero-plugin mobile web UI & optional `dsh-im`**: Open `GET /api/workbench-v2/remote/ui` (with token auth) directly from your phone browser, or optionally auto-discover local `dsh-im` bots (WeChat / QQ / Feishu) and `/wb` slash commands.

---

## 4. Why Fast, Inexpensive Flash Models Stay Reliable Here

Instead of relying on expensive flagship models or bloated *"do NOT do X"* prompt checklists, the workbench relies on four structural mechanisms:

1. **Physical capability confinement**: Role boundaries are enforced through DSH's native `tools.restrict` — unavailable actions simply do not exist in the agent's tool menu.
2. **Three-axis blueprints + zero-translation compilation**: Removing LLM rewriting between blueprint approval and worker dispatch removes the largest source of drift.
3. **Cache-friendly sync pulses & slot-pinned worker reuse**:
   - System prompts and boot memory stay byte-frozen to maximize Prompt KV Cache hits.
   - Cross-agent messages (`wb_sync`) append strictly at the tail of the latest tool result as `<sync-pulse>` keyed by session cursor (0 bytes when idle; clock and compaction defer cleanly to DSH native `dsh-time-context` & `dsh-compaction-basic`).
   - Parallel workers run inside slot-pinned isolated worktrees (`.worktrees/slot-<n>`) capped by configurable `maxConcurrentWorkers`. Follow-up tickets can pass `reuseFrom` to remount a new branch onto the previous worker's exact `slotDir`, keeping warm KV cache and file paths intact without cold restarts.
4. **Single-tool persistent Python for research & data**: Inspired by `Mei`, research/analysis roles use one persistent `wb_python` interpreter instead of dozens of fragmented tool schemas — keeping variables and `cwd` alive across turns, isolating interpreters per session+worktree, recovering cleanly from timeouts, attaching real multimodal images via DSH `attachments.saveImages`, and spilling outputs over 16 KiB to disk automatically.

> **Dogfooded in production**: All 16 parts in this repository (including the zero-overseas-API `external-router` CLI adapter) and the sandbox-faithful floating overlay UI were verified inside real DSH Desktop with fast worker models and black-box QA.

---

## 5. "Everything is a Part": Use Whole, Hot-Add One File, or Cherry-Pick One

Inspired by the *"Everything is a Part"* philosophy, the repository is organized as a **thin chassis + 16 zero-coupling standalone parts** (`npm run check:parts` enforces zero cross-part imports and a ≤ 350 LOC limit per source file):

- **Use the whole workbench**: Toggle any part on or off live in DSH **Settings → Workbench**; disabled parts dispose their DSH tool/LLM registrations immediately (0 ghost tools, 0 token overhead).
- **Drop-in single-file parts**: Drop a single `.mjs`/`.ts` or `# @wb-part` `.py` file into `.workbench/parts/` for instant zero-compile registration (watched live, passing arguments via `stdin`).
- **Pluggable generic ACP USB-C router (zero overseas API keys)**: Zero-dependency JSON-RPC 2.0 ACP Client over stdio auto-discovers locally authenticated CLIs (`agy acp --stdio` or any custom ACP binary), registering them natively into DSH's model picker via `ctx.llm.registerAdapter` with zero background polling (`acp-models.json` synced on `session/new`), multimodal image input, white-box thought/tool streaming, per-session zero-pollution `session/new.mcpServers` injection, and DSH native `user-approval` permission bridging.
- **Per-workspace kernels & live desktop panels**: Each workspace gets its own isolated kernel (`loader/workspace-pool.js`) with worktree-safe session mapping, safe read-only `/preview` rendering (`<iframe>`/image), real disk-hydrated panels with synchronized pin sovereignty, real `/tool` intervention steering, and semantic cursor anchors.
- **Cherry-pick a single part**: External developers or AI agents can inspect [`parts-manifest.json`](parts-manifest.json) and copy just the one part folder they need straight into their own workbench.

### All 16 Standard Parts

| Part ID | Path | Responsibility | External Requirements |
|---|---|---|---|
| `worktree-isolation` | [`parts/worktree-isolation/`](parts/worktree-isolation/) | `git-worktree` / `shadow-dir` / `none` isolation drivers wired via `onPrepareWorker` slot mounts and `onFinalizeTicket` (`git merge --no-commit --no-ff` conflict abort before archiving `done/`) | None (uses worktree when Git is present) |
| `python-runtime` | [`parts/python-runtime/`](parts/python-runtime/) | Session- & worktree-isolated persistent Python interpreter (`boot.py`): persistent globals/cwd, timeout auto-recovery, `show_image`, 16 KiB spill | `python` (stays cleanly inactive if absent) |
| `knowledge-vault` | [`parts/knowledge-vault/`](parts/knowledge-vault/) | Human-editable plain-text memory (`USER.md`, `wiki/*.md`, `journal.jsonl`), Node 24 FTS5 index, and native `wb_vault` tool (`coordinator`/`worker`/`qa`) | None (Node 24 built-in `node:sqlite`) |
| `temporal-pulse` | [`parts/temporal-pulse/`](parts/temporal-pulse/) | Hooks DSH `tools/post-execute` with per-session cursors to deliver unread `wb_sync` cross-agent deltas only (0 bytes when idle; defers clock to DSH `dsh-time-context`) | None |
| `role-confinement` | [`parts/role-confinement/`](parts/role-confinement/) | 4 built-in Chinese roles, `extends` inheritance tree (8-rule cap), strict DSH `tools.restrict` positive allowlist confinement, and `wb_role` | None |
| `blueprint-board` | [`parts/blueprint-board/`](parts/blueprint-board/) | Three-axis confirmed blueprint, scratchpad, preview versions + safe `/preview` route, 4-directory board, formal `dispatch` + 1-step `quick` tickets (`reuseFrom`), honest intervention receipts | None |
| `blackbox-qa` | [`parts/blackbox-qa/`](parts/blackbox-qa/) | Resident black-box `wb_review` exit with blueprint gap/degradation check, lesson logging, and merge-before-`done/` finalization hooks | None |
| `session-orchestrator` | [`parts/session-orchestrator/`](parts/session-orchestrator/) | Persistent host-session binding, slot-pinned parallel worktree workers (`maxConcurrentWorkers`), `reuseFrom` warm worker reuse, event-driven dispatch/rework, lazy black-box QA | None |
| `dropin-parts` | [`parts/dropin-parts/`](parts/dropin-parts/) | Zero-compile drop-in slot watching `.workbench/parts/` for `.mjs`/`.ts` and `# @wb-part` `.py` files (via `stdin` JSON payload) | None (`.py` needs local `python`) |
| `execution-guard` | [`parts/execution-guard/`](parts/execution-guard/) | Real host approval card gate on process-kill commands, QA black-box source-read firewall, pre-write real syntax check (`ELECTRON_RUN_AS_NODE=1`) | None |
| `overlay-drawer` | [`parts/overlay-drawer/`](parts/overlay-drawer/) | `wb_surface` overlap-avoiding panel layout, synced pin sovereignty, workspace-routed DSH `webServer` bridge | None |
| `virtual-cursors` | [`parts/virtual-cursors/`](parts/virtual-cursors/) | 300px drawer popover, auto-connected SSE (zero polling timers), real disk-hydrated panels, cursor anchors, native settings | None |
| `external-router` | [`parts/external-router/`](parts/external-router/) | Zero-dependency generic ACP JSON-RPC 2.0 over stdio USB-C router with persistent `acp-models.json` cache (zero background polling): multimodal images, live thought/tool stream, per-session MCP, native approval bridge | Locally authenticated ACP CLI (silently skipped if absent) |
| `client-bridge` | [`parts/client-bridge/`](parts/client-bridge/) | Cross-client brain tentacle (`wb_bridge`): detects Antigravity / Claude Code / Codex / OpenCode & `.agents` skill directories, safely links/unlinks ~15-line doorbell `SKILL.md` with managed fingerprints, serves `/manual` live guide | None |
| `host-reloader` | [`parts/host-reloader/`](parts/host-reloader/) | Two-tier self-updater (`wb_reload`): hot-swaps kernel in place for ~99% of edits; on Windows shell edits, waits for host + user idle and triggers focus-safe silent restart (`scripts/silent-restart.ps1`) with state recovery | Silent auto-restart on Windows only |
| `remote-commander` | [`parts/remote-commander/`](parts/remote-commander/) | Universal remote socket (`/remote/command` + `remote.notify` SSE/Webhook), Agent-guided setup (`/remote/guide` + `wb_remote`), single-file `_example-` adapter seeder, zero-plugin mobile web UI (`/remote/ui`), optional `dsh-im` 9-channel reference adapter | None (optional `dsh-im`) |

---

## 6. Architecture Deep Dive (For Developers & Plugin Authors)

```mermaid
flowchart LR
    subgraph UI["1. DSH Native Overlay (shell.overlay · No Separate Page)"]
        Chat["Native Chat Canvas (Zero Intrusion)"]
        Drawer["Bottom-Right Drawer Capsule (Dynamic Panels + SVG Virtual Cursors)"]
    end

    subgraph Boot["2. Static Proxy Shell + Hot-Swappable Kernel"]
        Shell["Static Shell loader/index.js\nRoot-scoped stable tools · Zero-drop swap · 200ms rollback"]
        Kernel["Stateless Kernel dist/releases/vN/kernel.mjs\n5 Orthogonal Contracts + Event Bus + 16 Independent Parts"]
        Truth[("Single Source of Truth on Disk\n.workbench/blueprint.json + timeline.jsonl\n+ .workbench/tickets/ + plain-text memory")]
    end

    subgraph Agents["3. Capability-Confined Roles"]
        Coord["Coordinator\nwb_surface / wb_plan / wb_ticket / wb_sync"]
        Work["Workers × N\nIsolated worktree or wb_python · Exit: wb_submit"]
        QA["Black-Box QA Reviewer\nProject-resident · No source read · Exit: wb_review"]
    end

    UI <-->|"JSON + SSE Bridge"| Kernel
    Shell ==>|"active.json pointer"| Kernel
    Kernel <--> Truth
    Coord <-->|"4 Primitives"| Shell
    Shell ==>|"Zero-Translation Dispatch"| Work
    Work ==>|"Submit -> In Review"| QA
    QA ==>|"Full Prose Review -> Coordinator"| Coord
```

### 1. Safe Self-Modification Without Hot-Reload Disconnects
Normally, editing a live DSH plugin triggers hot reload, tearing down its registered tools mid-flight and breaking active agents. This plugin avoids that with a two-layer split:
- **Immutable static proxy shell (`loader/index.js`)**: Registers stable tool facades once on DSH's root context (`ctx.root.get("tools")`) and forwards calls — never unloaded during routine upgrades.
- **Stateless bundled kernel (`dist/releases/v*/kernel.mjs`)**: All real state lives on disk (`.workbench/blueprint.json`, `.workbench/timeline.jsonl`, `.workbench/tickets/`). Edits to the workbench itself happen inside isolated `git-worktree` sandboxes; once verified, the shell drains in-flight calls and swaps the kernel pointer atomically — rolling back to `prev` within **200ms** if the new bundle throws on load.

### 2. Five Orthogonal Core Interfaces (`core/contracts.ts`)
- **`PanelProvider`**: Register UI panels into the drawer with semantic `whenToShow` descriptions.
- **`RoleProvider`**: Define or extend (`extends`) specialized roles with tool boundaries, knowledge mounts, and isolation drivers.
- **`AgentRuntimeDriver`**: Generic outbound runtime driver (built-in `dsh.session`, or any ACP / CLI / remote agent registered via `chassis.registerRuntime`).
- **`IsolationDriver`**: Plug in execution sandboxes (`git-worktree`, `shadow-dir`, `none`, or future Docker/ACP).
- **`KnowledgeSource`**: Plug in plain-text memory, local FTS5 corpora, vector RAG, or MCP knowledge bases.

### 3. Native Workbench Tools Reference (12 Tools)

| Tool | Roles | Purpose |
|---|---|---|
| `wb_surface` | Coordinator | Present, focus, pin, dismiss, or catalog overlay panels |
| `wb_plan` | Coordinator | `overview`, `draft` (scratchpad), `commit` (confirmed 3-axis blueprint), `remove`, `annotate`, `adopt_draft`, `discard_draft`, `preview` (prototype versions via safe `/preview`) |
| `wb_ticket` | Coordinator | `dispatch`, `quick`, `hold`/`dependsOn`, `release`, `start`, `rework`, `intervene` (prefixed append + live `steer`), `defer` / `resolve_question`, `snapshot` |
| `wb_role` | Coordinator | `list`, `save` (create/update inherited roles with 8-rule cap), `delete` custom roles with hot reload |
| `wb_sync` | Coordinator / Worker / QA | Append directed or `broadcast` sync pulses delivered via DSH `tools/post-execute` (0 bytes when idle) |
| `wb_vault` | Coordinator / Worker / QA | `search` (SQLite FTS5), `write` (append journal + rebuild FTS5), `index` (wiki index & recent snapshot) |
| `wb_submit` | Worker | Sole completion exit: write `usage-guide.md` and move ticket to `in-review/` |
| `wb_review` | QA | Sole review exit: write 2-line machine header + unbounded prose `review.md` (`pass` triggers safe merge & `done/`) |
| `wb_python` | Coordinator / Worker / QA | Persistent Python 3 interpreter with cross-call state, `show_image`, and 16 KiB spill-to-file |
| `wb_bridge` | Coordinator | `status`, `link`, `unlink`, `manual` — manage ~15-line doorbell `SKILL.md` for external AI clients |
| `wb_reload` | Coordinator | `auto` (in-place kernel hot swap or idle-gated silent restart on Windows), `hot`, `restart`, `status`, `cancel` |
| `wb_remote` | Coordinator | `guide`, `seed_adapter`, `status`, `discover`, `configure`, `test`, `bind_chat`, `pause`, `resume`, `command`, `rotate_token` — universal remote socket & Agent-guided setup |

---

## 7. Quick Start

### Option 1: Instant UI Preview (Zero Install)
Open [`sandbox/tabletop-v2-sandbox.html`](sandbox/tabletop-v2-sandbox.html) directly in any browser to try the bottom-right Drawer, draggable/pinnable panels, Role Studio, Blueprint/Scratchpad tabs, live ticket drafting, and SVG virtual cursors.

### Option 2: Mount Inside DeepSeek Harness (DSH · Zero-Build Out of the Box)
Prebuilt stable artifacts (`dist/kernel.mjs` and `client/index.js`) ship directly in the repository, so you can clone and mount without installing dev dependencies or compiling:
```bash
git clone https://github.com/WeiQiLuo-DS/dsh-luban.git
dsh plugin --profile <name> add /ABS/PATH/TO/dsh-luban
```
- **Model onboarding out of the box**: Open **Settings → Workbench** to pick coordinator/worker/QA models directly from auto-populated grouped dropdowns (no manual typing). Click **「📋 复制 AI 检索引导词」** to let your active agent scan local ACP CLIs and API key env-var names dynamically.
- **Desktop / Web profile**: DSH mounts `loader/index.js` on the host and `client/index.js` onto `shell.overlay`.
- **Headless CLI smoke test (zero changes to existing profiles)**:
  ```yaml
  - insert:
      - id: dsh-workbench-v2
        name: "file:///ABS/PATH/TO/dsh-luban/loader/index.js"
        inject: [tools]
        config:
          workspaceDir: "/ABS/PATH/TO/WORKSPACE"
  ```
  Run `dsh --profile headless --patch ./your-patch.yml ...` to invoke native workbench tools immediately.

### Option 3: Developing & Full Verification (Node.js >= 24)
Only needed when modifying source code:
```bash
cd dsh-luban
npm install
npm run verify
```
Runs strict `tsc --noEmit`, `check:parts` (zero cross-part imports + ≤ 350 LOC cap), `vitest run` (25 suites / 312+ tests), and `esbuild` bundling (`dist/`, `client/index.js`, and auto-generated `parts-manifest.json`).

---

## 8. Repository Layout

```text
dsh-luban/                       # package / DSH plugin ID: dsh-workbench-v2
├── loader/index.js              # Immutable proxy shell (root tool registry + hot-swap + rollback)
├── core/                        # Thin chassis (5 contracts, timeline.jsonl spine, kernel assembler, E2E tests)
├── parts/                       # 16 zero-coupling standalone parts
├── client/index.js              # Built DSH native shell.overlay client bundle
├── parts-manifest.json          # Auto-generated machine-readable part & tool catalog
├── scripts/                     # esbuild release pipeline & cross-part architecture checker
├── sandbox/                     # Zero-dependency single-file interactive prototype
├── cordis.patch.yml             # DSH Cordis bundle patch manifest
└── docs/blueprint.md            # Condensed architecture summary
```

---

## 9. Inspirations & Credits

- **DeepSeek Harness (DSH)** — Cordis plugin architecture, `tools.restrict`, and `shell.overlay`.
- **[2youg1/sprawling-agents](https://github.com/2youg1/sprawling-agents) (`Mei` & `Sprawling`)** — Single-tool persistent Python interpreter (`boot.py`, `show_image`, 16 KiB output spill), append-only ledger design, and plain-file memory philosophy.
- **[mashanglinyu/luanyujia-workbench](https://github.com/mashanglinyu/luanyujia-workbench)** — *"Everything is a Part"* composable workbench philosophy and shell/hot-reload separation.
- **Sakana AI · Continuous Thought Machines (CTM)** — Inspiration for temporal synchronization pulses across collaborating agents.

## License

MIT

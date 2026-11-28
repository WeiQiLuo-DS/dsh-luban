# dsh-workbench-v2

<p>
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.md"><strong>English</strong></a> ·
  <a href="parts-manifest.json">Parts Manifest (JSON)</a> ·
  <a href="docs/blueprint.md">Architecture Summary</a>
</p>

> **A composable, zero-clutter multi-agent workbench plugin for DeepSeek Harness (DSH). Invisible for everyday chat, dynamically assembled on demand for complex projects — built on a thin chassis, 10 zero-coupling parts, and physical capability confinement so fast, inexpensive Flash-tier models deliver reliably.**

---

## 1. What Problem Does This Solve?

Multi-agent workbenches routinely collapse into three failure modes:
1. **Cockpit UI bloat**: Dozens of permanent topbar/sidebar/composer buttons hijack attention even when you only want a quick everyday answer.
2. **Prompt bloat & Flash-model drift**: Stacking dozens of defensive *"do NOT do X"* rules wastes context while cheap models still drift, write ad-hoc sidecar scripts, skip real testing, or lose track after context compaction.
3. **Monolithic coupling & self-hosting crashes**: Tightly coupled plugins cannot be cherry-picked by other developers or agents; worse, modifying the workbench itself triggers hot-reload teardown that wipes out live tool handles mid-flight.

**`dsh-workbench-v2` is a clean-slate TypeScript plugin** (~4,300 production LOC, **zero third-party runtime dependencies**, running purely on Node 24 bundled with DSH) designed from first principles:

- **Zero-intrusion desktop**: **0 buttons** added to DSH's native topbar, sidebar, or composer — only a single translucent bottom-right Drawer capsule. During conversation, the Coordinator dynamically surfaces the 1–2 panels matching current intent (`wb_surface`) and dismisses unpinned temporary panels when the topic ends.
- **Reliable on Flash-tier models by structure, not blacklists**: Combines **three-face positive bounding (`Form · Scenario · Capability`)** in confirmed blueprints, **zero-translation mechanical ticket compilation**, and **physical capability confinement** (Coordinator has no code-write tools; Dev Workers are isolated in `git-worktree`; QA is physically barred from reading source code). All 10 parts in this repository were implemented in parallel by real **DSH + DeepSeek V4.1-Flash Max** workers using this exact protocol.
- **Everything is a Part (bidirectional composability)**: Every feature lives in `parts/<id>/` with **zero cross-part imports** (enforced by CI script). Toggle any part off in config, plug in new parts via 4 orthogonal interfaces, or let an external developer/agent read [`parts-manifest.json`](parts-manifest.json) and cherry-pick a single part directory straight into their own workbench.
- **Crash-proof self-hosting bootloader**: Splits the plugin into an immutable static proxy shell (`loader/index.js`, registering stable tool handles once on DSH root context) plus a stateless hot-swappable kernel bundle (`dist/releases/v*/kernel.mjs`) with zero-inflight draining and **automatic 200ms rollback to `prev`** on boot failure.

---

## 2. Architecture & End-to-End Workflow

```mermaid
flowchart LR
    subgraph UI["1. DSH Native Overlay (shell.overlay · No Separate Page)"]
        Chat["Native Chat Canvas (Zero Intrusion)"]
        Drawer["Bottom-Right Drawer Capsule (Dynamic Panels + SVG Virtual Cursors)"]
    end

    subgraph Boot["2. Immutable Bootloader + Hot-Swappable Kernel"]
        Shell["Static Shell loader/index.js\nRoot-scoped stable tools · Zero-drop swap · 200ms rollback"]
        Kernel["Stateless Kernel dist/releases/vN/kernel.mjs\n4 Orthogonal Contracts + Event Bus + 10 Independent Parts"]
        Truth[("Single Source of Truth on Disk\nblueprint.json + timeline.jsonl\n+ 4-dir tickets/ + plain-text memory")]
    end

    subgraph Agents["3. Capability-Confined Multi-Agent Roles"]
        Coord["Coordinator\nwb_surface / wb_plan / wb_ticket / wb_sync\n(No source-code write access)"]
        Work["Workers × N\nIsolated git-worktree or persistent wb_python · Exit: wb_submit"]
        QA["Black-Box QA Reviewer\nProject-resident · No source read · Exit: wb_review"]
    end

    UI <-->|"JSON + SSE Bridge"| Kernel
    Shell ==>|"active.json pointer"| Kernel
    Kernel <--> Truth
    Coord <-->|"4 Constrained Primitives"| Shell
    Shell ==>|"Zero-Translation Dispatch"| Work
    Work ==>|"Submit Usage Guide -> in-review"| QA
    QA ==>|"Full User-Perspective Review -> Coordinator"| Coord
```

### How a Complex Project Flows
1. **Scratchpad → Confirmed Blueprint & Prototype Preview**: Unsettled ideas go effortlessly into `timeline.jsonl` via `wb_plan(action="draft")` (projected as the Scratchpad tab without polluting the confirmed blueprint). Once the user approves a prototype (`wb_plan(action="preview")`), `wb_plan(action="commit")` promotes the design into `blueprint.json` with mandatory **Form / Scenario / Capability** fields.
2. **Zero-Translation Dispatch & Live Visibility**: `wb_ticket(action="dispatch")` takes only `nodeId + roleId`; the engine mechanically compiles the verbatim blueprint node + approved prototype link into `tickets/backlog/<id>/ticket.md`, emitting `ticket.draft.field` and `agent.cursor` events so the user watches live drafting and semantic-anchor virtual cursors in real time.
3. **Isolated Execution & Direct Intervention**: Software workers run inside `git-worktree` (or `shadow-dir`); research/data/chemistry workers can run a single persistent `wb_python` interpreter (`show_image` visual attachments + 16 KiB auto-spill). Users can intervene mid-task via `intervene`, which atomically appends `[用户追加 | timestamp] <exact words>` to `ticket.md` before steering the worker.
4. **Resident Black-Box QA**: Workers finish via `wb_submit`, writing a black-box `usage-guide.md` and moving the ticket into `tickets/in-review/`. The project-resident QA Reviewer (physically blocked from source code) exercises the deliverable and submits `wb_review`: a 2-line machine header (`verdict` + `missing_blocks`) followed by an **unbounded user-perspective prose report**. Non-empty `missingBlocks` physically forbids `pass`; `pass` atomically archives the ticket to `tickets/done/` and can emit cross-ticket `lesson` pulses.
5. **Cache-Preserving Temporal Pulse & Auto Session Rotation**: Static prefixes remain byte-frozen for near-100% KV-cache hits; cross-agent `wb_sync` pulses and real elapsed time are appended strictly at the tail as `<temporal-pulse>`. On project switch, blueprint approval, or DSH native `contextPressure` threshold, `RotationEngine` rotates to a clean session from disk truth (gracefully degrading if the old session times out or crashes).

---

## 3. Four Orthogonal Core Interfaces (`core/contracts.ts`)

| Interface | Concern | Built-in Implementations | Extensibility |
|---|---|---|---|
| **`PanelProvider`** | What humans see & interact with | Prototype Preview, Blueprint/Scratchpad, Task Board, Activity Stream, Virtual Cursors | Any third-party DSH plugin mounts into the drawer with semantic `whenToShow` |
| **`RoleProvider`** | Who executes & their physical tool boundary | `coordinator`, `worker.dev`, `worker.research`, `qa.blackbox` | Inheritable via `extends` for domain-specific roles (e.g., NMR spectrum verifier) |
| **`IsolationDriver`** | Where workers execute without collisions | `git-worktree`, `shadow-dir`, `none` | Extensible to Docker containers or external ACP runtimes |
| **`KnowledgeSource`** | How agents index & query external knowledge | `builtin.memory` (plain Markdown + Node 24 FTS5) + local corpus folders | Bridge external vector RAG, PDF paper libraries, or MCP knowledge servers |

---

## 4. Ten Zero-Coupling Parts (Use Whole or Cherry-Pick One)

[`parts-manifest.json`](parts-manifest.json) is auto-generated at build time straight from each part's self-describing header (single source of truth). `npm run check:parts` enforces zero cross-part imports and a ≤ 350 LOC cap per source module:

| Part ID | Path | Responsibility | External Requirements |
|---|---|---|---|
| `worktree-isolation` | [`parts/worktree-isolation/`](parts/worktree-isolation/) | `git-worktree` / `shadow-dir` / `none` isolation drivers + 16 KiB strict-UTF-8 spill-to-file capture | None (enables worktree when Git is present) |
| `python-runtime` | [`parts/python-runtime/`](parts/python-runtime/) | `Mei`-style single-tool persistent Python interpreter (`boot.py`): persistent state, exception recovery, `show_image`, 16 KiB spill | `python` (stays cleanly inactive if absent) |
| `knowledge-vault` | [`parts/knowledge-vault/`](parts/knowledge-vault/) | Plain-text human-editable memory (`USER.md`, `wiki/*.md`, `journal.jsonl`) + disposable Node 24 `node:sqlite` FTS5 index | None (Node 24 built-in) |
| `temporal-pulse` | [`parts/temporal-pulse/`](parts/temporal-pulse/) | Tail-mounted `<temporal-pulse>` cursor tracker + `wb_sync` directed/broadcast cross-agent sync + stale draft alerts | None |
| `role-confinement` | [`parts/role-confinement/`](parts/role-confinement/) | 4 built-in roles, `extends` inheritance tree (8-rule cap), strict DSH `tools.restrict` intersection confinement | None |
| `blueprint-board` | [`parts/blueprint-board/`](parts/blueprint-board/) | Three-face confirmed blueprint, scratchpad, preview versions, 4-directory ticket board, zero-translation dispatch, intervention | None |
| `blackbox-qa` | [`parts/blackbox-qa/`](parts/blackbox-qa/) | Resident black-box `wb_review`, 2-line header + unbounded prose round-tripping, hard `missingBlocks` pass gate, `done/` archival | None |
| `session-rotation` | [`parts/session-rotation/`](parts/session-rotation/) | Native `contextPressure` check, 4-step atomic rotation, crash/timeout degraded fallback, zero-source QA bootstrap packs | None |
| `overlay-drawer` | [`parts/overlay-drawer/`](parts/overlay-drawer/) | `wb_surface` overlap-avoiding panel layout, pin sovereignty, native DSH `webServer` JSON + SSE bridge | None |
| `virtual-cursors` | [`parts/virtual-cursors/`](parts/virtual-cursors/) | Multimodal preview registry (HTML/image/Markdown), cursor & live-draft state machines, DSH native `shell.overlay` client bundle | None |

---

## 5. Native Workbench Tools (Confined Per Role)

| Tool | Roles | Purpose |
|---|---|---|
| `wb_surface` | Coordinator | Dynamically present, focus, pin, dismiss, or catalog overlay panels (`present` / `dismiss` / `pin` / `catalog`) |
| `wb_plan` | Coordinator | Append scratchpad drafts (`draft`), commit confirmed 3-face blueprint nodes (`commit`), manage prototype versions (`preview`) |
| `wb_ticket` | Coordinator | Zero-translation `dispatch`, `start`, `rework` (by `ticketId`), live `intervene`, live board `snapshot` |
| `wb_sync` | Coordinator / Worker / QA | Append directed (`@peer` / `@qa`) or `broadcast` sync pulses onto `timeline.jsonl` |
| `wb_submit` | Worker | Sole worker completion exit: write `usage-guide.md` and move ticket to `in-review/` |
| `wb_review` | QA | Sole QA exit: write 2-line machine header + unbounded prose `review.md` (`pass` moves to `done/`) |
| `wb_python` | Worker / Coordinator | Persistent Python 3 interpreter with cross-call state, `show_image`, and 16 KiB spill-to-file |

---

## 6. Quick Start

### Option 1: Instant Zero-Dependency UI Preview
Double-click [`sandbox/tabletop-v2-sandbox.html`](sandbox/tabletop-v2-sandbox.html) in any browser to try the zero-clutter drawer, draggable/pinnable floating panels, Role Studio, Blueprint/Scratchpad tabs, live ticket drafting, and SVG virtual cursors.

### Option 2: Local Build & Full Verification (Node.js >= 24)
```bash
npm install
npm run verify
```
Runs strict `tsc --noEmit`, `check:parts` (zero cross-part imports + ≤ 350 LOC cap), `vitest run` (12 suites / 107 tests including real Git worktrees, real persistent Python, Node 24 FTS5, hot-swap rollback, and full E2E), and `esbuild` bundling (`dist/releases/v*/kernel.mjs`, `dist/active.json`, `client/index.js`, and auto-generated `parts-manifest.json`).

### Option 3: Mount Inside DeepSeek Harness (DSH)
- **Headless CLI smoke test (zero touch to existing profiles)**:
  ```yaml
  - insert:
      - id: dsh-workbench-v2
        name: "file:///ABS/PATH/TO/dsh-workbench-v2/loader/index.js"
        inject: [tools]
        config:
          workspaceDir: "/ABS/PATH/TO/WORKSPACE"
  ```
  Run `dsh --profile headless --patch ./your-patch.yml ...` to use all native workbench tools immediately.
- **Desktop / Web profile**: Install this directory as a local DSH plugin (`dsh plugin --profile <name> add <path>`); DSH mounts `loader/index.js` on the host and `client/index.js` onto `shell.overlay`.

---

## 7. Repository Layout

```text
dsh-workbench-v2/
├── loader/index.js              # Immutable Cordis proxy shell (root tool registry + hot-swap + rollback)
├── core/                        # Thin chassis (4 contracts, timeline.jsonl spine, kernel assembler, E2E tests)
├── parts/                       # 10 zero-coupling standalone parts
├── client/index.js              # Built DSH native shell.overlay client bundle
├── parts-manifest.json          # Auto-generated machine-readable part & tool catalog
├── scripts/                     # esbuild release pipeline & cross-part architecture checker
├── sandbox/                     # Zero-dependency single-file interactive prototype
├── cordis.patch.yml             # DSH Cordis bundle patch manifest
└── docs/blueprint.md            # Condensed architecture summary
```

---

## 8. Inspirations & Credits

- **DeepSeek Harness (DSH)** — Cordis plugin architecture, `tools.restrict`, and `shell.overlay`.
- **[2youg1/sprawling-agents](https://github.com/2youg1/sprawling-agents) (`Mei` & `Sprawling`)** — Single-tool persistent Python interpreter (`boot.py`, `show_image`, 16 KiB output spill), append-only ledger design, and plain-file memory philosophy.
- **[mashanglinyu/luanyujia-workbench](https://github.com/mashanglinyu/luanyujia-workbench)** — *"Everything is a Part"* composable workbench philosophy and shell/hot-reload separation.
- **Sakana AI · Continuous Thought Machines (CTM)** — Inspiration for temporal synchronization pulses across collaborating agents.

## License

MIT

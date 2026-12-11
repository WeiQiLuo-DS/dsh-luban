# DSH Exoskeleton Workbench (dsh-exoskeleton)

**👉 Zero-Install Live Interactive Demo: [https://weiqiluo-hias.github.io/dsh-exoskeleton/](https://weiqiluo-hias.github.io/dsh-exoskeleton/)** (open in any desktop or mobile browser to click through the live Task Board, Star-Map, and workflow rehearsal) · [简体中文](README.md) · **English** · [3-Minute Setup](#3-3-minute-setup--first-use) · [Exoskeleton Ecosystem](#2-our-open-source-exoskeleton-ecosystem) · [FAQ](#4-faq)

**DSH Exoskeleton Workbench** is a free, open-source plugin for desktop **[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)** that equips your AI with a modular team-collaboration exoskeleton: **nearly invisible during everyday chat (just a small bottom-right pill), yet ready to spin up frontier models as your Coordinator and independent Black-Box QA alongside fast, low-cost worker models in isolated sandboxes—letting you inspect a live visual preview before building, queue heavy jobs for off-peak half-price hours, and steer everything from your phone.**

![DSH Exoskeleton Workbench UI Preview](docs/assets/preview.png)

*UI preview: chat naturally on the left while the Right-Side Studio Dock displays your blueprint, task board, formation star-map, and live cursors side by side. Open the Live Interactive Demo above to try clicking around directly.*

---

## 1. Six Everyday Headaches It Solves

1. **Pair frontier brains with fast, affordable workers without drift**: Keep strong reasoning models in charge as Coordinator and independent Reviewer, while fast low-cost models work in separate isolated sandboxes so edits never collide and workers never grade their own homework.
2. **See and approve a live preview first—nudge any agent mid-flight**: Inspect interactive prototypes right beside your chat and click **Approve** before any batch work starts; click any board card, star-map node, or live cursor at any moment to chat directly with that specialist.
3. **Spot stuck background jobs instantly and swap cleanly without losing edits**: Long-running jobs are never killed by arbitrary timers. If an agent stops responding without submitting, a yellow indicator alerts you immediately—one click recycles the slot with all half-finished work preserved on disk.
4. **Auto-run heavy batches during off-peak half-price hours (with instant urgent bypass)**: Turn on the live off-peak gate to automatically hold heavy worker tasks until discounted off-peak windows while keeping your Coordinator and Reviewer active—or tap **Urgent** on any card to run it right away.
5. **Fresh-session Coordinator Reincarnation with zero lost context**: When a long chat gets sluggish, trigger **Coordinator Reincarnation** to spin up a clean new Coordinator automatically hydrated from your saved plans, board status, and project notes.
6. **Scan a QR code to steer from your phone—and switch off any feature you don't need**: Monitor progress, send quick commands, or approve previews from your phone while away from your desk; every module can be toggled independently with zero clutter.

---

## 2. Our Open-Source "Exoskeleton" Ecosystem

We built three focused, open-source building blocks that work great on their own and click together into one seamless phone-to-desktop workflow:

| Project | Links | What It Does |
|---|---|---|
| 🖥️ **DSH Exoskeleton Workbench (`dsh-exoskeleton`)** | [GitHub Repo](https://github.com/WeiQiLuo-HIAS/dsh-exoskeleton) · [Live Demo](https://weiqiluo-hias.github.io/dsh-exoskeleton/) | Desktop multi-model cockpit: plans blueprints, coordinates isolated parallel workers, enforces independent QA, schedules off-peak runs, and hosts mobile remote control. |
| 📱 **ShellMind (Pocket Exoskeleton)** | [GitHub Repo](https://github.com/WeiQiLuo-HIAS/ShellMind) | Your mobile companion: capture ideas by voice or camera on the go, scan to link wirelessly to your desktop workbench, and send live photos or phone screens straight into the desktop preview. |
| 🧪 **ChemSmith (Chemistry Research Toolbox)** | [GitHub Repo](https://github.com/WeiQiLuo-HIAS/chemsmith) | Drop-in scientific toolkit for chemistry workflows: stoichiometry calculations, mechanism analysis, and publication-grade reaction schemes wired directly into your agent roles. |

- **✨ Real-world 3-in-1 workflow**: Snap a photo of handwritten lab notes with **ShellMind** on your phone → it flies wirelessly into **DSH Exoskeleton Workbench** on your PC → the Coordinator routes calculation and illustration tasks to researchers equipped with **ChemSmith** → stoichiometry and a publication-grade reaction figure appear inside your desktop preview → tap once on your phone to confirm and archive everything cleanly.
- **🔓 Completely open—never locks you in**: Beyond our three projects, you can plug in **Claude Code, Antigravity, Codex, OpenCode**, or any single-file custom script or industry tool as your Coordinator, Reviewer, or specialist helper.

---

## 3. 3-Minute Setup & First Use

> **Want to see it before installing?** Open **[https://weiqiluo-hias.github.io/dsh-exoskeleton/](https://weiqiluo-hias.github.io/dsh-exoskeleton/)** in any desktop or mobile browser to try the interactive board, star-map, and live rehearsal.

### Step 1: Install Desktop DeepSeek Harness (DSH)

Download and install the desktop **[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)** app (Windows / macOS / Linux). *(Note: the mobile DeepSeek App cannot install desktop plugins.)*

### Step 2: Two Effortless Ways to Install

- **Option A · Paste One URL in the App (Recommended)**: Open desktop DSH → go to **Plugins → Add Plugin** in the sidebar → paste `https://github.com/WeiQiLuo-HIAS/dsh-exoskeleton` → click **Install**. Zero terminal commands required.
- **Option B · Ask Any Desktop AI Assistant to Install It for You**: Send this plain sentence to DSH or another desktop AI coding tool on your PC:

```text
Install https://github.com/WeiQiLuo-HIAS/dsh-exoskeleton as a plugin in my desktop DeepSeek Harness (DSH) and verify that it is enabled and ready to use.
```

### Step 3: Your First Session (Just Talk Naturally—No Commands to Memorize)

1. **Pick your models & optional off-peak gate**: Open **Settings → 外骨骼工作台 (Exoskeleton Workbench)** in DSH, choose your preferred models for Coordinator, Workers, and Reviewer, and optionally enable off-peak queuing.
2. **Describe what you need in plain language**:
   - *For a quick fix*: "Make CSV exports work cleanly in Excel and double-check the output before wrapping up." *(Runs a fast single task with automatic verification.)*
   - *For a larger build*: "Build a lab data analyzer with trend charts—show me an interactive preview layout first, then split the implementation across parallel workers and run black-box checks after I approve." *(Shows a live prototype for your sign-off before parallel execution begins.)*
3. **Connect your phone**: Open **`🦾 Exoskeleton → 📱 Mobile Remote`** from the bottom-right pill and scan the QR code with your phone browser or **ShellMind** to monitor, approve, or send urgent tasks on the go.

---

## 4. FAQ

- **Q: Why do I only see text and folders when opening the GitHub link on my phone?**  
  **A:** GitHub hosts source code and documentation rather than the running interface. Open the **[Live Interactive Demo](https://weiqiluo-hias.github.io/dsh-exoskeleton/)** to explore the UI directly in your phone or desktop browser.
- **Q: Can I install this inside the official mobile DeepSeek App or public web chat?**  
  **A:** **No.** Neither the mobile DeepSeek App nor the public web chat supports third-party plugins or local file access. Install it inside desktop DeepSeek Harness (DSH).
- **Q: What can I do from my phone once it's installed on my PC?**  
  **A:** Scan the QR code inside the workbench to open the mobile remote web view—or pair **ShellMind**—to check progress, send new instructions, upload photos, trigger reincarnation, or approve previews from anywhere.
- **Q: Which AI should I send the Option B install prompt to?**  
  **A:** Send it to desktop DSH or a desktop AI tool that has access to your computer (such as Claude Code, Antigravity, or Codex), not a mobile chat app.
- **Q: Does this compete with Claude Code, Antigravity, or Codex?**  
  **A:** **Not at all—they complement each other.** DSH Exoskeleton Workbench is a neutral orchestration layer where you can bring in any frontier model as Coordinator or Reviewer while offloading parallel execution to fast, affordable workers.

---

## 5. Architecture, Integrations & Developer Guide

*The collapsible sections below are for developers, CLI users, and custom tool authors—everyday users can skip them.*

<details>
<summary>📦 1. Repository Layout, CLI Installation, Verification & Doctor Checks</summary>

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

- **DSH Web / CLI Install** *(the `desktop` profile is exclusively managed by the Electron app—do not run `dsh plugin --profile desktop` in a terminal)*:
  ```bash
  dsh plugin --profile web install WeiQiLuo-HIAS/dsh-exoskeleton
  # Or clone locally first:
  git clone https://github.com/WeiQiLuo-HIAS/dsh-exoskeleton.git
  dsh plugin --profile web add /ABS/PATH/TO/dsh-exoskeleton
  ```
- **Local Build, Full Test Suite & Host Seam Diagnostics** (Node.js ≥ 24; see also [`docs/blueprint.md`](docs/blueprint.md), [`docs/HOST-SEAMS.md`](docs/HOST-SEAMS.md), and [`CHANGELOG.md`](CHANGELOG.md)):
  ```bash
  npm install
  npm run verify                 # tsc --noEmit + check:parts + vitest run (29 suites / 394 tests) + esbuild bundle
  node scripts/wb.mjs doctor     # 14 host seam checks across 7 DSH integration points (--json supported)
  node scripts/curate-showcase.mjs --dry-run
  ```

</details>

<details>
<summary>🧩 2. Six Architecture Principles, Dual-Layer Hot-Swap & 16 Zero-Coupling Parts</summary>

1. **State over Action**: All truth lives in plain-text `.workbench/` files (`blueprint.json`, `questions.json`, 4-column tickets, timeline), supporting `reuseFrom` warm slot reuse, `skipQa` fast-track settlement, and zero-loss Coordinator Reincarnation.
2. **Sandpit / Blueprint / Board Separation**: True same-origin `/preview` (no `CSP: sandbox` or probe injection; supports ES Modules, `localStorage`, `.mp4` Range streaming, parent DOM reads), 3-axis Blueprint lock, and deterministic ticket assembly.
3. **Brain vs. Hand Physical Confinement**: Enforced via `tools.restrict` and unbypassable `tools.deny` red lines (Coordinator cannot edit source; QA cannot shortcut-read source; Workers cannot interrupt the user).
4. **Two-Step Black-Box QA & Merge-After-Verify**: Runtime verification precedes blueprint-slip auditing, followed by safe worktree merge before entering `done/`.
5. **Dual-Ledger Memory & Prompt Cache Protection**: `wb_vault` pairs long-term ledgers (`USER.md` / `wiki` / `journal.jsonl` with `mtime`-incremental SQLite FTS5) with `ttlHours` transient notes; `loader/index.js` prevents `sessionFrozenMemory` from locking empty strings on turn 1.
6. **Everything is a Part & `0.1s` Hot-Swap**: Static `loader/index.js` + stateless `dist/releases/v*/kernel.mjs` (`200ms` rollback) + CSP-safe `client/index.js` hot-swap + Windows `host-reloader` idle restart; decoupled `turnTimeoutMs`, `checkWorkerUnsubmittedIdle` 4-fact receipt check, `applyCursorFlocking` semicircle fan-out, and `Micro-drift`.

| Part ID | Responsibility | Part ID | Responsibility |
|---|---|---|---|
| `worktree-isolation` | Git worktree / shadow-dir / shared isolation + safe merge | `dropin-parts` | Hot-loads single-file drop-ins from `.workbench/parts/` |
| `python-runtime` | Persistent session/worktree Python + inline image inspection | `execution-guard` | Kill approval gate, QA source firewall, pre-write syntax check |
| `knowledge-vault` | Plain-text memory + Node 24 SQLite FTS5 (`wb_vault`) | `overlay-drawer` | Non-occluding dock allocator, pin sovereignty, HTTP bridge |
| `temporal-pulse` | Cursor-based `<sync-pulse>` deltas (0 bytes when idle) | `virtual-cursors` | Right-Side Studio Dock, Star-Map, Neural Beams, Cursors 2.0 |
| `role-confinement` | Inheritable role tree + `tools.restrict` allowlists | `external-router` | Generic ACP JSON-RPC 2.0 over stdio model router |
| `blueprint-board` | 3-axis blueprint, scratchpad, `/preview` compare, `wb_ticket` | `client-bridge` | 15-line doorbell `SKILL.md` linker + `/manual` |
| `blackbox-qa` | Resident `wb_review`, slip audit, lesson log, merge gate | `host-reloader` | `0.1s` kernel/client hot-swap + Windows silent restart |
| `session-orchestrator` | Session binding, concurrency cap, slot recycle & reincarnation | `remote-commander` | Remote gateway, `GET /remote/ui`, `wb_remote` |

Full part metadata lives in [`parts-manifest.json`](parts-manifest.json); the early standalone concept prototype is preserved in [`sandbox/tabletop-v2-sandbox.html`](sandbox/tabletop-v2-sandbox.html).

</details>

<details>
<summary>🔌 3. External Integrations: ACP, Doorbell Bridges, MCP, Mobile Companion & RoleToolGrant</summary>

- **ACP & `wb_bridge` Doorbell**: Plug any local `acp --stdio` CLI into Coordinator/QA dropdowns, or run `wb_bridge(action:"link", targetId:"antigravity" | "claude-code" | "codex-cli" | "opencode")` / `node scripts/wb.mjs {bind,plan,dispatch,watch,status}` to drive DSH from external clients.
- **Self-Describing Remote & Streamable HTTP MCP**: Exposes `POST /api/workbench-v2/remote/command`, `GET /remote/state?sinceSeq=<n>`, `GET /remote/skill.md` (`?token=` / `Bearer` / loopback), `POST /remote/mcp` (synced dynamically via `scripts/mcp-bridge.mjs` & `/state`), and `GET /api/workbench-v2/remote/ui`.
- **Hot-Plug Wireless Companion ([`examples/parts/mobile-companion.mjs`](examples/parts/mobile-companion.mjs))**: One-click install or zero-click lazy mount on `/remote/mobile/*` into `~/.dsh/workbench-v2/parts/`, adding the multi-workspace `:8952` Hub (auto-fallback `8955..8962 -> 0` reporting `lanFallbackFrom`), `:8953` + UDP `:8954` + mDNS `_dsh-exoskeleton._tcp.local.` discovery (Tailscale `100.64.0.0/10` & ADB `127.0.0.1:18953`), `wb_mobile`, and `skipQa: true` `worker.errand`.
- **Zero-Hardcoding `RoleToolGrant` Drop-Ins**: Third-party domain extensions can drop a single `.mjs`/`.ts`/`.py` file into `.workbench/parts/` or `~/.dsh/workbench-v2/parts/` declaring `DropinModule.roleToolGrants`, `chassis.registerRoleToolGrant`, or `config.roleToolGrants` (exact tool names or prefix `*`) to wire domain tools into role confinement and the same-origin `/preview` sandbox without touching kernel code (`tools.deny` red lines remain unbypassable).

</details>

---

## Inspirations & Credits

- **DeepSeek Harness (DSH)** — Plugin host architecture and native tool/overlay capabilities.
- **[2youg1/sprawling-agents](https://github.com/2youg1/sprawling-agents)** — Persistent compute environment, append-only ledger patterns, and plain-text memory ideas.
- **[mashanglinyu/luanyujia-workbench](https://github.com/mashanglinyu/luanyujia-workbench)** — *"Everything is a Part"* modular philosophy and shell/hot-reload separation.
- **Sakana AI · Continuous Thought Machines (CTM)** — Inspiration for temporal synchronization across collaborating agents.

## License

MIT

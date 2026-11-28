# dsh-workbench-v2

Composable, zero-clutter multi-agent workbench plugin for **DeepSeek Harness (DSH)** — built on **4 orthogonal interfaces**, **10 zero-coupling parts**, and a **crash-proof hot-swapping static bootloader**.

## Why v2
- **Zero desktop clutter**: 0 buttons in DSH topbar/composer; only 1 translucent Drawer capsule at bottom-right; panels present on demand by semantic intent (`wb_surface`) and auto-dismiss unless pinned (`📌`).
- **Capability confinement**: Coordinator has 4 workbench primitives (no source-edit tools); Dev Workers run isolated in `git-worktree` with `wb_submit`; Research/Data Workers run a single persistent `wb_python` runtime (`show_image` + 16 KiB auto-spill); QA Reviewer is project-persistent and physically blocked from reading source code.
- **Everything is a Part**: `parts/*` has **zero cross-part imports** (enforced by `npm run check:parts`). Toggle any part off in config, or copy a single part directory straight into your own DSH workbench using `parts-manifest.json`.
- **Self-hosting safe**: `loader/index.js` registers stable tool handles on DSH root context once and swaps the stateless bundled kernel (`dist/releases/v*/kernel.mjs`) at a zero-inflight barrier with automatic rollback to `prev` on crash.

## Quick Start
```bash
npm install
npm run verify   # tsc --noEmit + check:parts + vitest + esbuild bundle + parts-manifest.json
```

Load as a local DSH plugin via `cordis.patch.yml` (points at `loader/index.js` and `client/index.js`), or open `sandbox/tabletop-v2-sandbox.html` directly in a browser for an interactive zero-dependency preview.

## Architecture Layout
- `loader/index.js` — Immutable Cordis proxy shell & atomic kernel hot-swapper
- `core/` — 4 orthogonal interfaces (`PanelProvider`, `RoleProvider`, `IsolationDriver`, `KnowledgeSource`), `timeline.jsonl` spine, kernel assembler
- `parts/` — 10 independent parts (see auto-generated `parts-manifest.json`)
- `client/index.js` — Built DSH native `window.__ModuleLoader__` `shell.overlay` drawer + SVG virtual cursors

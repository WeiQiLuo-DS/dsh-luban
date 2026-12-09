import { mkdtempSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKernel } from "./kernel.ts";
import { TimelineStore } from "./timeline.ts";
import { createBootloader } from "../loader/index.js";
import { resolveMainWorkspace } from "../loader/workspace-pool.js";

const tempDirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-v2-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("TimelineStore (single append-only spine)", () => {
  it("projects open drafts, supersedes chains, and sync messages without duplicate files", () => {
    const dir = makeTemp();
    const store = new TimelineStore(join(dir, "timeline.jsonl"));

    const d1 = store.append({ kind: "draft", topic: "auth", actor: "coordinator", summary: "Use token auth" });
    const d2 = store.append({ kind: "draft", topic: "ui", actor: "coordinator", summary: "Keep drawer minimal" });
    expect(store.getOpenDrafts().map((d) => d.id)).toEqual([d1.id, d2.id]);

    const dec = store.append({
      kind: "decision",
      topic: "auth",
      actor: "coordinator",
      summary: "Confirmed token auth in blueprint",
      supersedes: d1.id,
      whyChanged: "User approved prototype",
    });
    expect(store.getOpenDrafts().map((d) => d.id)).toEqual([d2.id]);
    expect(store.traceHistory(dec.id).map((e) => e.id)).toEqual([dec.id, d1.id]);

    store.append({ kind: "sync", topic: "api", actor: "worker-1", to: "@worker-2", summary: "Port changed to 4010" });
    store.append({ kind: "sync", topic: "all", actor: "worker-1", to: "broadcast", summary: "Schema frozen" });
    expect(store.getSyncMessagesSince(0, "@worker-2")).toHaveLength(2);
    expect(store.getSyncMessagesSince(0, "@worker-3")).toHaveLength(1);
  });
});

describe("createKernel (part assembly & self-describing manifest)", () => {
  it("mounts only ready and enabled parts with zero cross-part coupling", async () => {
    const dir = makeTemp();
    const kernel = await createKernel({
      workspaceDir: dir,
      disabledParts: ["disabled-part"],
      parts: [
        {
          id: "active-part",
          name: "Active",
          summary: "Provides ping tool",
          requires: [],
          provides: ["tool:ping"],
          standalone: true,
          mount(chassis) {
            chassis.registerTool({
              name: "ping",
              description: "Ping",
              roles: ["coordinator"],
              parameters: {},
              async execute() {
                return "pong";
              },
            });
          },
        },
        {
          id: "unready-part",
          name: "Unready",
          summary: "Requires missing runtime",
          requires: ["quantum-cpu"],
          provides: [],
          standalone: true,
          isReady: () => false,
          mount() {
            throw new Error("must not mount");
          },
        },
        {
          id: "disabled-part",
          name: "Disabled",
          summary: "Disabled by config",
          requires: [],
          provides: [],
          standalone: true,
          mount() {
            throw new Error("must not mount");
          },
        },
      ],
    });

    expect(await kernel.handleTool("ping", {}, { role: "coordinator" })).toBe("pong");
    expect(kernel.listParts().map((p) => [p.id, p.status])).toEqual([
      ["active-part", "active"],
      ["unready-part", "not-ready"],
      ["disabled-part", "disabled"],
    ]);
    await kernel.dispose();
  });
});

describe("Bootloader (zero-drop hot swap + 200ms auto-rollback)", () => {
  it("drains in-flight tool calls on swap, aborts old listeners, and rolls back broken releases", async () => {
    const distDir = makeTemp();
    mkdirSync(join(distDir, "releases"), { recursive: true });

    const v1 = join(distDir, "releases", "v1.mjs");
    const v2 = join(distDir, "releases", "v2.mjs");
    const broken = join(distDir, "releases", "v3-broken.mjs");

    writeFileSync(
      v1,
      `export async function bootKernel({ signal }) {
        let aborted = false;
        signal.addEventListener("abort", () => { aborted = true; });
        return {
          async handleTool(name, args) {
            if (name === "slow") {
              await new Promise((r) => setTimeout(r, 40));
              return { version: 1, aborted };
            }
            return { version: 1, name, args };
          },
          async dispose() {},
        };
      }\n`,
    );
    writeFileSync(
      v2,
      `export async function bootKernel() {
        return {
          async handleTool(name) { return { version: 2, name }; },
          async dispose() {},
        };
      }\n`,
    );
    writeFileSync(
      broken,
      `export async function bootKernel() { throw new Error("Simulated v3 crash on boot"); }\n`,
    );
    writeFileSync(join(distDir, "active.json"), JSON.stringify({ current: "releases/v1.mjs", prev: null }));

    const rollbacks: string[] = [];
    const loader = createBootloader({
      distDir,
      onRollback: (err: unknown) => rollbacks.push(String(err)),
    });

    await loader.start();
    expect(await loader.callTool("ping", {})).toEqual({ version: 1, name: "ping", args: {} });

    // Start an in-flight call, trigger hot swap mid-call, and queue a new call during swap
    const slowPromise = loader.callTool("slow", {});
    const swapPromise = loader.swapTo("releases/v2.mjs");
    const queuedPromise = loader.callTool("after", {});

    const [slowRes, swapRes, queuedRes] = await Promise.all([slowPromise, swapPromise, queuedPromise]);
    expect(slowRes).toEqual({ version: 1, aborted: false });
    expect(swapRes).toEqual({ ok: true, rolledBack: false, active: "releases/v2.mjs" });
    expect(queuedRes).toEqual({ version: 2, name: "after" });

    // Attempt to swap to a crashing v3 kernel -> must auto-rollback to v2 with tools intact
    const badRes = await loader.swapTo("releases/v3-broken.mjs");
    expect(badRes.ok).toBe(false);
    expect(badRes.rolledBack).toBe(true);
    expect(badRes.active).toBe("releases/v2.mjs");
    expect(rollbacks[0]).toContain("Simulated v3 crash on boot");
    expect(await loader.callTool("still-alive", {})).toEqual({ version: 2, name: "still-alive" });

    await loader.stop();
  });

  it("does not rewrite active.json mtime on start() or reload() so file-watcher hot reloaders never loop", async () => {
    const distDir = makeTemp();
    mkdirSync(join(distDir, "releases"), { recursive: true });
    writeFileSync(
      join(distDir, "releases", "v1.mjs"),
      `export async function bootKernel() { return { async handleTool() { return "ok"; }, async dispose() {} }; }\n`,
    );
    const activePath = join(distDir, "active.json");
    writeFileSync(activePath, JSON.stringify({ current: "releases/v1.mjs", prev: null }, null, 2) + "\n");
    const fixedTime = new Date("2025-01-01T00:00:00Z");
    utimesSync(activePath, fixedTime, fixedTime);
    const beforeMtime = statSync(activePath).mtimeMs;

    const loader = createBootloader({ distDir });
    await loader.start();
    expect(statSync(activePath).mtimeMs).toBe(beforeMtime);

    await loader.reload({ extra: true });
    expect(statSync(activePath).mtimeMs).toBe(beforeMtime);
    await loader.stop();
  });
});

describe("Per-workspace isolation & self-assembling chassis slots", () => {
  it("resolves .worktrees/<ticket> cwds back to their main workspace root", () => {
    const main = resolveMainWorkspace(join("C:", "proj", "demo"));
    expect(resolveMainWorkspace(join("C:", "proj", "demo", ".worktrees", "T-0001"))).toBe(main);
    expect(resolveMainWorkspace(join("C:", "proj", "demo", ".worktrees", "T-0002", "src"))).toBe(main);
    expect(resolveMainWorkspace(join("C:", "proj", "other"))).toBe(resolveMainWorkspace(join("C:", "proj", "other")));
  });

  it("collects contributeState, registerRoute, onToolResult, and onPrepareWorker slots cleanly", async () => {
    const dir = makeTemp();
    const kernel = await createKernel({
      workspaceDir: dir,
      parts: [
        {
          id: "slot-probe",
          name: "Slot Probe",
          summary: "Exercises all self-assembling chassis slots",
          requires: [],
          provides: [],
          standalone: true,
          mount(chassis) {
            chassis.contributeState?.("customData", () => ({ ready: true }));
            chassis.registerRoute?.("/probe", () => {});
            chassis.onToolResult?.(() => "<sync-delta />");
            chassis.onPrepareWorker?.((inp) => ({ workDir: inp.workspaceDir, driverId: "none" }));
          },
        },
      ],
    });
    const ch = kernel.getChassis();
    expect(ch.getStateContributions?.().customData()).toEqual({ ready: true });
    expect(ch.getRoutes?.().map((r) => r.suffix)).toEqual(["/probe"]);
    expect(ch.getToolResultHooks?.()).toHaveLength(1);
    expect(ch.getWorkerPrepHooks?.()).toHaveLength(1);
    await kernel.dispose();
    expect(ch.getToolResultHooks?.()).toHaveLength(0);
    expect(ch.getWorkerPrepHooks?.()).toHaveLength(0);
  });
});

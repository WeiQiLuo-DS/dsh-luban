import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWebServerHandlers } from "./web-handlers.js";

const temps: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-webh-"));
  temps.push(dir);
  return dir;
};

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

const hostBridgeStub = () => ({
  findLiveAgent: () => null,
  applyConfinementOnce: () => ({ applied: false, alreadyConfined: false, denied: [], skipped: [] }),
  resolveLlmService: () => null,
  getLastLlmSyncErrors: () => [],
});

function handlersFor(pool, extra = {}) {
  return createWebServerHandlers({
    pool,
    config: {},
    configPath: "",
    buildBootOpts: () => ({}),
    resolveApiBase: () => null,
    resolveSessionRuntime: () => null,
    hostBridge: hostBridgeStub(),
    llmAdapterHandles: new Map(),
    getLastHostSessionId: () => "",
    setLastHostSessionId: () => {},
    ...extra,
  });
}

function poolStub(entry, state, primaryEntry = entry) {
  return {
    get primary() { return primaryEntry; },
    resolveEntryForUrl: () => entry,
    resolveEntry: () => entry,
    getActiveWorkspaceDir: () => state.activeWs,
    setActiveWorkspaceDir: (dir) => { state.setActive.push(dir); if (dir) state.activeWs = dir; return state.activeWs; },
    ensureWorkspace: () => entry,
    bindSessionWorkspace: (sid, ws) => { state.bind.push([sid, ws]); },
    listWorkspaces: () => [state.activeWs],
    reloadAll: async () => {},
    setActiveClients: () => {},
    subscribeAllEvents: () => () => {},
  };
}

describe("POST /cursor emission (T-0010)", () => {
  it("emits agent.cursor on the chassis serving the request workspace", () => {
    const emitted: Array<{ event: string; payload: unknown }> = [];
    const entry = {
      workspaceDir: "/ws-cursor",
      loader: {
        getKernel: () => ({
          getChassis: () => ({ emit: (event: string, payload: unknown) => { emitted.push({ event, payload }); } }),
        }),
      },
    };
    const state = { activeWs: "/ws-cursor", setActive: [], bind: [] };
    const handlers = handlersFor(poolStub(entry, state));
    handlers.emitEvent("agent.cursor", { agentId: "qa-1", x: 10 }, new URL("http://x/api/workbench-v2/cursor"));
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ event: "agent.cursor", payload: { agentId: "qa-1", x: 10 } });
  });

  it("stays a no-op when the kernel exposes no chassis", () => {
    const entry = { workspaceDir: "/ws-empty", loader: { getKernel: () => null } };
    const state = { activeWs: "/ws-empty", setActive: [], bind: [] };
    const handlers = handlersFor(poolStub(entry, state));
    expect(() => handlers.emitEvent("agent.cursor", {}, new URL("http://x/"))).not.toThrow();
  });
});

describe("web handlers first-paint readiness", () => {
  it("awaits entry.startPromise before serving /state and /parts", async () => {
    let kernel = null;
    const entry = {
      workspaceDir: "/ws-a",
      loader: { getKernel: () => kernel },
      startPromise: new Promise((resolve) => {
        setTimeout(() => {
          kernel = {
            getState: () => ({ ready: true, panels: ["p"] }),
            listParts: () => [{ id: "worktree-isolation" }],
          };
          resolve(undefined);
        }, 10);
      }),
    };
    const state = { activeWs: "/ws-a", setActive: [], bind: [] };
    const handlers = handlersFor(poolStub(entry, state));

    expect(kernel).toBeNull();
    expect(await handlers.getState(undefined, new URL("http://x/api/workbench-v2/state"))).toEqual({ ready: true, panels: ["p"] });
    expect(await handlers.listParts()).toEqual([{ id: "worktree-isolation" }]);
  });

  it("awaits the target entry's startPromise before serving kernel-owned extra routes", async () => {
    const primaryEntry = {
      workspaceDir: "/ws-p",
      loader: { getKernel: () => ({ getRoutes: () => [{ suffix: "/manual", handler: () => ({ from: "fallback" }) }] }) },
    };
    let targetKernel = null;
    const targetEntry = {
      workspaceDir: "/ws-t",
      loader: { getKernel: () => targetKernel },
      startPromise: new Promise((resolve) => {
        setTimeout(() => {
          targetKernel = { getRoutes: () => [{ suffix: "/manual", handler: () => ({ from: "booted-kernel" }) }] };
          resolve(undefined);
        }, 10);
      }),
    };
    const state = { activeWs: "/ws-t", setActive: [], bind: [] };
    const pool = poolStub(targetEntry, state, primaryEntry);
    const handlers = handlersFor(pool);

    const routes = handlers.extraRoutes();
    expect(routes.map((route) => route.suffix)).toEqual(["/manual"]);
    expect(await routes[0].handler({ url: new URL("http://x/api/workbench-v2/manual") })).toEqual({ from: "booted-kernel" });
  });
});

describe("/bind coordinator protection", () => {
  function bindHarness({ activeWs, liveAgent = null }) {
    const calls = { setActive: [], bind: [], setLast: [], ensure: 0 };
    const kernel = {
      getChassis: () => ({ registerRuntime: () => {} }),
      getOrchestrator: () => ({
        ensure: async (input) => {
          calls.ensure += 1;
          calls.lastEnsureSid = input?.sessionId;
          return { ok: true };
        },
      }),
    };
    const entry = { workspaceDir: activeWs, loader: { getKernel: () => kernel }, startPromise: Promise.resolve() };
    const state = { activeWs, setActive: calls.setActive, bind: calls.bind };
    const hostBridge = {
      ...hostBridgeStub(),
      findLiveAgent: () => liveAgent,
      applyConfinementOnce: () => ({ applied: false, alreadyConfined: false, denied: [], skipped: [] }),
    };
    const handlers = handlersFor(poolStub(entry, state), {
      hostBridge,
      getLastHostSessionId: () => "",
      setLastHostSessionId: (sid) => { calls.setLast.push(sid); },
    });
    return { handlers, calls };
  }

  function workspaceWithBoundHost(hostSessionId) {
    const dir = makeTemp();
    mkdirSync(join(dir, ".workbench"), { recursive: true });
    writeFileSync(
      join(dir, ".workbench", "sessions.json"),
      JSON.stringify({ schemaVersion: 1, hostSessionId, hostAttached: true, sessions: {} }),
      "utf8",
    );
    return dir;
  }

  it("blocks a non-force bind from another session without touching host state or running orch.ensure", async () => {
    const ws = workspaceWithBoundHost("host-old");
    const { handlers, calls } = bindHarness({ boundHost: "host-old", activeWs: ws });

    const out = await handlers.bindProject({ sessionId: "host-new", workspaceDir: ws });
    expect(out).toMatchObject({ ok: false, blocked: true, reason: "already_bound", hostSessionId: "host-old" });
    expect(out.workspaceDir.toLowerCase()).toBe(ws.toLowerCase());
    expect(calls.ensure).toBe(0);
    expect(calls.setLast).toEqual([]);
    expect(calls.bind).toEqual([]);
    expect(calls.setActive).toEqual([]);
  });

  it("allows an idempotent re-bind by the same session", async () => {
    const ws = workspaceWithBoundHost("host-old");
    const { handlers, calls } = bindHarness({ boundHost: "host-old", activeWs: ws });
    const out = await handlers.bindProject({ sessionId: "host-old", workspaceDir: ws });
    expect(out).toMatchObject({ ok: true, sessionId: "host-old" });
    expect(calls.ensure).toBe(1);
    expect(calls.bind).toHaveLength(1);
  });

  it("allows takeover only when force:true is sent", async () => {
    const ws = workspaceWithBoundHost("host-old");
    const { handlers, calls } = bindHarness({ boundHost: "host-old", activeWs: ws });
    const out = await handlers.bindProject({ sessionId: "host-new", workspaceDir: ws, force: true });
    expect(out).toMatchObject({ ok: true, sessionId: "host-new" });
    expect(calls.ensure).toBe(1);
    expect(calls.setLast).toEqual(["host-new"]);
  });

  it("blocks a workspaceDir-less bind whose session liveCwd belongs to another project", async () => {
    const activeWs = makeTemp();
    const otherProject = makeTemp();
    const liveAgent = { session: { id: "host-live", cwd: otherProject } };
    const { handlers, calls } = bindHarness({ activeWs, liveAgent });

    const out = await handlers.bindProject({ sessionId: "host-live" });
    expect(out).toMatchObject({ ok: false, blocked: true, reason: "already_bound", hostSessionId: null });
    expect(calls.ensure).toBe(0);
    expect(calls.setActive).toEqual([]);
  });

  it("allows the bind when the session liveCwd is the active project", async () => {
    const activeWs = makeTemp();
    const liveAgent = { session: { id: "host-live", cwd: join(activeWs, ".worktrees", "slot-1") } };
    const { handlers, calls } = bindHarness({ activeWs, liveAgent });
    const out = await handlers.bindProject({ sessionId: "host-live" });
    expect(out).toMatchObject({ ok: true, sessionId: "host-live" });
    expect(calls.ensure).toBe(1);
  });
});

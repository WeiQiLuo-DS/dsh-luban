import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeShellHash, createDshSessionRuntime } from "./host-config.js";
import { readClientBundleHash } from "../core/client-bundle.ts";
import { createBootloader } from "./bootloader.js";
import { createWorkspacePool } from "./workspace-pool.js";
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
    emitAll: (event: string, payload: unknown) => {
      (state.emits ??= []).push({ event, payload });
      return 1;
    },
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

describe("two-tier hot swap truth (T-0011)", () => {
  const makeLoaderDir = () => {
    const dir = makeTemp();
    writeFileSync(join(dir, "index.js"), "// boot shell\n", "utf8");
    writeFileSync(join(dir, "web-handlers.js"), "// boot handlers\n", "utf8");
    return dir;
  };
  const makeKernel = (hash: string) => ({ listParts: () => [], getClientBundleHash: () => hash });

  it("reports boot vs disk shell fingerprints and the built bundle hash on /config", async () => {
    const loaderDir = makeLoaderDir();
    const bootShellHash = computeShellHash(loaderDir);
    expect(bootShellHash).toMatch(/^[0-9a-f]{12}$/);

    const entry = { workspaceDir: "/ws-shell", loader: { getKernel: () => makeKernel("abc123abc123") } };
    const state = { activeWs: "/ws-shell", setActive: [], bind: [] };
    const handlers = handlersFor(poolStub(entry, state), { loaderDir, bootShellHash, configPath: join(makeTemp(), "config.json") });

    const clean = await handlers.getConfig();
    expect(clean).toMatchObject({
      shellHash: bootShellHash,
      diskShellHash: bootShellHash,
      shellDirty: false,
      clientBundleHash: "abc123abc123",
    });

    // Editing the static shell on disk only becomes visible as "dirty", never as a silent success.
    writeFileSync(join(loaderDir, "index.js"), "// changed shell\n", "utf8");
    const dirty = await handlers.getConfig();
    expect(dirty.diskShellHash).not.toBe(bootShellHash);
    expect(dirty.shellDirty).toBe(true);
    expect(dirty.clientBundleHash).toBe("abc123abc123");
  });

  it("broadcasts client.reload after a part toggle and after a config update", async () => {
    const configPath = join(makeTemp(), "config.json");
    const entry = { workspaceDir: "/ws-emit", loader: { getKernel: () => makeKernel("feedfacecafe") } };
    const state = { activeWs: "/ws-emit", setActive: [], bind: [], emits: [] as Array<{ event: string; payload: Record<string, unknown> }> };
    const handlers = handlersFor(poolStub(entry, state), { configPath });

    await handlers.togglePart({ partId: "virtual-cursors", enabled: false });
    expect(state.emits.map((e) => e.event)).toEqual(["client.reload"]);
    expect(state.emits[0].payload).toMatchObject({
      event: "client.reload",
      clientBundleHash: "feedfacecafe",
      reason: "part-toggle:virtual-cursors",
    });
    expect(typeof state.emits[0].payload.at).toBe("string");

    await handlers.updateConfig({ maxConcurrentWorkers: 3 });
    expect(state.emits.map((e) => e.event)).toEqual(["client.reload", "client.reload"]);
    expect(state.emits[1].payload).toMatchObject({ reason: "config-updated", clientBundleHash: "feedfacecafe" });
  });

  it("hot-swaps on demand but refuses to fake a process restart", async () => {    const loaderDir = makeLoaderDir();
    const bootShellHash = computeShellHash(loaderDir);
    const entry = { workspaceDir: "/ws-reload", loader: { getKernel: () => makeKernel("0011223344ff") } };
    const state = { activeWs: "/ws-reload", setActive: [], bind: [], emits: [] as Array<{ event: string; payload: unknown }> };
    const handlers = handlersFor(poolStub(entry, state), { loaderDir, bootShellHash, configPath: join(makeTemp(), "config.json") });

    const status = await handlers.reloadHost({ mode: "status" });
    expect(status).toMatchObject({ ok: true, mode: "status", clientBundleHash: "0011223344ff", shellDirty: false, hotReady: true });

    const hot = await handlers.reloadHost({ mode: "hot" });
    expect(hot).toMatchObject({ ok: true, mode: "hot", clientBundleHash: "0011223344ff", broadcast: true, reached: 1 });
    expect(state.emits.map((e) => e.event)).toEqual(["reload.status", "client.reload"]);

    const restart = await handlers.reloadHost({ mode: "restart" });
    expect(restart).toMatchObject({ ok: false, mode: "restart", needsHostReloader: true });
    expect(String((restart as Record<string, unknown>).error)).toContain("host-reloader");

    // shellDirty + auto → honest "a restart is needed, and it is not ours to do"
    writeFileSync(join(loaderDir, "web-handlers.js"), "// rebuilt shell\n", "utf8");
    const auto = await handlers.reloadHost({ mode: "auto" });
    expect(auto).toMatchObject({ ok: false, mode: "auto", shellDirty: true, needsHostReloader: true });
    expect(state.emits.filter((e) => e.event === "client.reload")).toHaveLength(1);
  });

  it("never caches the bundle hash: /config and /reload follow a hand-edited client/index.js immediately", async () => {
    const pkgRoot = makeTemp();
    mkdirSync(join(pkgRoot, "client"), { recursive: true });
    const bundleFile = join(pkgRoot, "client", "index.js");
    writeFileSync(bundleFile, 'var CLIENT_BUNDLE_HASH = "aaaaaaaaaaaa";\nwindow.__wb = 1;\n', "utf8");

    const entry = {
      workspaceDir: "/ws-fresh",
      loader: { getKernel: () => ({ listParts: () => [], getClientBundleHash: () => readClientBundleHash(pkgRoot) }) },
    };
    const state = { activeWs: "/ws-fresh", setActive: [], bind: [], emits: [] as Array<{ event: string; payload: Record<string, unknown> }> };
    const handlers = handlersFor(poolStub(entry, state), { configPath: join(makeTemp(), "config.json") });

    const first = await handlers.getConfig();
    expect(first.clientBundleHash).toMatch(/^[0-9a-f]{12}$/);
    expect(first.clientBundleHash).not.toBe("aaaaaaaaaaaa");
    expect(first.clientBundleHash).toBe(readClientBundleHash(pkgRoot));

    // Hand edit on disk, no rebuild, no restart: the very next request must be fresh.
    writeFileSync(bundleFile, `${'var CLIENT_BUNDLE_HASH = "aaaaaaaaaaaa";\nwindow.__wb = 1;\n'}// hand edit\n`, "utf8");
    const second = await handlers.getConfig();
    expect(second.clientBundleHash).not.toBe(first.clientBundleHash);
    expect(second.clientBundleHash).toBe(readClientBundleHash(pkgRoot));

    const status = await handlers.reloadHost({ mode: "status" });
    expect(status).toMatchObject({ ok: true, mode: "status", clientBundleHash: second.clientBundleHash });

    const hot = await handlers.reloadHost({ mode: "hot" });
    expect(hot).toMatchObject({ ok: true, mode: "hot", clientBundleHash: second.clientBundleHash });
    // The broadcast must carry the fresh hash, or the page would swap to the old target.
    const broadcast = state.emits.filter((e) => e.event === "client.reload").pop();
    expect(broadcast?.payload.clientBundleHash).toBe(second.clientBundleHash);
  });
});

describe("multi-workspace session affinity & zero-build fallback (B03 / U01)", () => {
  it("routes bound sessionId to its bound workspace even when stale workspaceDir is present", () => {
    const wsA = makeTemp();
    const wsB = makeTemp();
    const pool = createWorkspacePool({
      primaryWorkspaceDir: wsA,
      createLoaderForWorkspace: () => ({ start: async () => {}, getKernel: () => null, reload: async () => {} }),
    });
    pool.bindSessionWorkspace("sess-B", wsB);
    const resolved = pool.resolveEntry({ sessionId: "sess-B", workspaceDir: wsA });
    expect(resolved.workspaceDir.toLowerCase()).toBe(wsB.toLowerCase());
  });

  it("boots from prebuilt dist/kernel.mjs when dist/active.json is absent", async () => {
    const distDir = makeTemp();
    writeFileSync(
      join(distDir, "kernel.mjs"),
      "export async function bootKernel() { return { handleTool: async () => ({ ok: true }), dispose: async () => {} }; }\n",
      "utf8",
    );
    const loader = createBootloader({ distDir });
    await loader.start();
    expect(await loader.callTool("any", {})).toEqual({ ok: true });
    await loader.stop();
  });

  it("aggregates availableModelGroups across host providers, persists externalRouters, and falls back when selectModel throws", async () => {
    const cfgDir = makeTemp();
    const configPath = join(cfgDir, "config.json");
    let reloaded = 0;
    const entry = {
      workspaceDir: cfgDir,
      loader: {
        getKernel: () => ({ listParts: () => [], getClientBundleHash: () => "abc123def456" }),
        reload: async () => { reloaded += 1; },
      },
      startPromise: Promise.resolve(),
    };
    const pool = {
      ...poolStub(entry, { activeWs: cfgDir, setActive: [], bind: [] }),
      reloadAll: async () => { reloaded += 1; },
    };
    const llmSvc = {
      registerAdapter: () => () => {},
      listProviders: () => [
        { id: "deepseek-official", name: "DeepSeek" },
        { id: "external-agy", name: "Antigravity ACP" },
      ],
      listModels: async (pid: string) => {
        if (pid === "deepseek-official") return [{ id: "deepseek-chat", name: "DeepSeek Chat" }];
        if (pid === "external-agy") return [{ id: "gemini-3-pro", name: "Gemini 3 Pro", badge: { text: "ACP" } }];
        return [];
      },
    };
    const handles = new Map([["external-agy", {}]]);
    const handlers = handlersFor(pool, {
      configPath,
      llmAdapterHandles: handles,
      hostBridge: {
        ...hostBridgeStub(),
        resolveLlmService: () => llmSvc,
      },
    });

    const cfg = await handlers.getConfig();
    expect(cfg.registeredModelsCount).toEqual({ "external-agy": 1 });
    expect(cfg.availableModelGroups).toEqual([
      {
        provider: "deepseek-official",
        providerName: "DeepSeek",
        models: [{ provider: "deepseek-official", id: "deepseek-chat", name: "DeepSeek Chat" }],
      },
      {
        provider: "external-agy",
        providerName: "Antigravity ACP",
        models: [{ provider: "external-agy", id: "gemini-3-pro", name: "Gemini 3 Pro", badge: "ACP" }],
      },
    ]);

    const updated = await handlers.updateConfig({
      externalRouters: [{ id: "external-custom", name: "Custom ACP", binary: "custom-cli" }],
    });
    expect(updated.ok).toBe(true);
    expect(reloaded).toBe(1);
    const refreshedCfg = await handlers.getConfig();
    expect(refreshedCfg.externalRouters).toEqual([{ id: "external-custom", name: "Custom ACP", binary: "custom-cli" }]);

    // createDshSessionRuntime must gracefully fall back to the host default model if selectModel fails
    const rt = createDshSessionRuntime({
      create: async () => ({ sessionId: "sess-fallback-1" }),
      selectModel: async () => { throw new Error("retired model"); },
    })!;
    const spawned = await rt.spawn({
      roleId: "worker.dev",
      title: "dev",
      cwd: cfgDir,
      systemPrompt: "hi",
      model: { provider: "legacy", model: "retired-v1" },
    });
    expect(spawned).toEqual({ sessionId: "sess-fallback-1", driverId: "dsh.session", roleId: "worker.dev" });
  });
});

describe("coordinator spawn & reincarnation (POST /bind spawn=true)", () => {
  it("spawns a fresh coordinator with configured roleModels.coordinator, binds it, broadcasts coordinator.reincarnated, and sends wakeup handoff", async () => {
    const wsDir = makeTemp();
    mkdirSync(join(wsDir, ".workbench"), { recursive: true });
    writeFileSync(
      join(wsDir, ".workbench", "sessions.json"),
      JSON.stringify({ schemaVersion: 1, hostSessionId: "old-coord-1", hostAttached: true, sessions: {} }),
      "utf8",
    );
    const configPath = join(makeTemp(), "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        roleModels: { coordinator: { provider: "external-agy", model: "gemini-4-neon-xhigh" } },
      }),
      "utf8",
    );

    const spawnCalls: Array<Record<string, unknown>> = [];
    const sendCalls: Array<{ sid: string; text: string; mode?: string }> = [];
    const ensureCalls: Array<Record<string, unknown>> = [];
    const emits: Array<{ event: string; payload: unknown }> = [];
    let lastSid = "";

    const kernel = {
      getChassis: () => ({ registerRuntime: () => {} }),
      getOrchestrator: () => ({
        ensure: async (input: Record<string, unknown>) => {
          ensureCalls.push(input);
          return { ok: true, recoverySummary: "蓝图 3 节点 · 看板 1 进行中" };
        },
      }),
    };
    const entry = { workspaceDir: wsDir, loader: { getKernel: () => kernel }, startPromise: Promise.resolve() };
    const state = { activeWs: wsDir, setActive: [] as string[], bind: [] as Array<[string, string]>, emits };
    const handlers = handlersFor(poolStub(entry, state), {
      configPath,
      resolveSessionRuntime: () => ({
        spawn: async (opts: Record<string, unknown>) => {
          spawnCalls.push(opts);
          return { sessionId: "new-coord-2" };
        },
        send: async (sid: string, text: string, mode?: string) => {
          sendCalls.push({ sid, text, mode });
          return { accepted: true };
        },
      }),
      hostBridge: {
        ...hostBridgeStub(),
        findLiveAgent: (sid?: string) => (sid === "new-coord-2" ? { session: { id: "new-coord-2", cwd: wsDir } } : null),
        applyConfinementOnce: () => ({ applied: true, alreadyConfined: false, denied: ["bash"], skipped: [] }),
      },
      setLastHostSessionId: (sid: string) => { lastSid = sid; },
    });

    const out = await handlers.bindProject({ spawn: true, wake: true, workspaceDir: wsDir });
    expect(out).toMatchObject({
      ok: true,
      sessionId: "new-coord-2",
      spawned: true,
      reincarnated: true,
      previousSessionId: "old-coord-1",
      recoverySummary: "蓝图 3 节点 · 看板 1 进行中",
    });
    expect(lastSid).toBe("new-coord-2");
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]).toMatchObject({
      roleId: "coordinator",
      cwd: wsDir,
      model: { provider: "external-agy", model: "gemini-4-neon-xhigh" },
    });
    expect(ensureCalls).toEqual([
      { sessionId: "new-coord-2", model: { provider: "external-agy", model: "gemini-4-neon-xhigh" } },
    ]);
    expect(emits.map((e) => e.event)).toEqual(["coordinator.reincarnated"]);
    expect(emits[0].payload).toMatchObject({
      event: "coordinator.reincarnated",
      sessionId: "new-coord-2",
      previousSessionId: "old-coord-1",
      workspaceDir: wsDir,
      recoverySummary: "蓝图 3 节点 · 看板 1 进行中",
    });
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0].sid).toBe("new-coord-2");
    expect(sendCalls[0].text).toContain("主控转生交接");
  });
});

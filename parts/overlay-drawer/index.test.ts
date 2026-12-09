import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  PanelProvider,
  TimelineReaderWriter,
  WorkbenchChassis,
  WorkbenchToolDef,
} from "../../core/contracts.ts";
import { readClientBundle, readClientBundleHash } from "../../core/client-bundle.ts";
import { API_PREFIX, CORE_PANELS, SurfaceController, mountWebServerBridge, overlayDrawerPart } from "./index.ts";
import { checkLocalBridgeAccess } from "./access.ts";

interface PanelResult {
  panelId: string;
  pinned: boolean;
  focus?: Record<string, unknown>;
  rect: { x: number; y: number; w: number; h: number };
  zIndex: number;
}
interface StateResult {
  panels: PanelResult[];
  cursors: Record<string, Record<string, unknown>>;
  liveDraft: { ticketId: string; field: string; value: unknown; fields: Record<string, unknown> } | null;
}
type Run = (args: Record<string, unknown>) => Promise<unknown>;

const makeChassis = () => {
  const panels = new Map<string, PanelProvider>();
  const tools = new Map<string, WorkbenchToolDef>();
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const emitted: Array<{ event: string; payload: unknown }> = [];
  const now = new Date().toISOString();
  const timeline: TimelineReaderWriter = {
    append: (input) => ({ ...input, id: "e1", seq: 1, recordedAt: now, validFrom: now }),
    readAll: () => [],
    readSince: () => [],
  };
  const chassis: WorkbenchChassis = {
    signal: new AbortController().signal,
    timeline,
    registerPanel: (panel) => { panels.set(panel.id, panel); },
    registerRole: () => {},
    registerIsolation: () => {},
    registerKnowledge: () => {},
    registerTool: (tool) => { tools.set(tool.name, tool); },
    emit: (event, payload) => {
      emitted.push({ event, payload });
      for (const listener of listeners.get(event) ?? []) listener(payload);
    },
    on: (event, listener) => {
      let set = listeners.get(event);
      if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(listener);
      return () => set!.delete(listener);
    },
    getPanels: () => [...panels.values()],
    getRoles: () => [],
    getIsolations: () => [],
    getKnowledgeSources: () => [],
    getTools: () => [...tools.values()],
  };
  return { chassis, panels, tools, emitted };
};

const mountPart = async () => {
  const fake = makeChassis();
  await overlayDrawerPart.mount(fake.chassis, { workspaceDir: "", homeDir: "", config: {} });
  const tool = fake.tools.get("wb_surface");
  if (!tool) throw new Error("wb_surface was not registered");
  const run: Run = (args) => tool.execute(args, { actor: "coordinator", role: "coordinator", workspaceDir: "" });
  return { ...fake, tool, run };
};

const intersects = (a: PanelResult["rect"], b: PanelResult["rect"]): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const lastState = (emitted: Array<{ event: string; payload: unknown }>, event: string): StateResult =>
  emitted.filter((entry) => entry.event === event).pop()!.payload as StateResult;

const pluginPanel: PanelProvider = {
  id: "plugin.chem",
  title: "化学画板",
  group: "plugin",
  icon: "⚗️",
  whenToShow: "用户询问分子结构或需要画化学结构时",
  focusSchema: { smiles: "要展示的 SMILES" },
  defaultSize: { w: 350, h: 280 },
  render: (ctx) => ({ panelId: "plugin.chem", ctx }),
};

afterEach(() => {
  // Every test builds isolated in-memory state; no timers or files to clean up.
});

const diskTemps: string[] = [];
const makeDiskTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-bridge-"));
  diskTemps.push(dir);
  return dir;
};
afterEach(() => {
  while (diskTemps.length > 0) rmSync(diskTemps.pop()!, { recursive: true, force: true });
});

describe("core panels and semantic catalog", () => {
  it("registers exactly the four core panels with show hints, focus schemas, and sizes", async () => {
    const { chassis, run } = await mountPart();
    expect(chassis.getPanels().map((panel) => panel.id)).toEqual([
      "prototype-preview",
      "blueprint",
      "task-board",
      "activity-stream",
    ]);
    for (const panel of CORE_PANELS) {
      expect(panel.group).toBe("core");
      expect(panel.whenToShow.trim().length).toBeGreaterThan(0);
      expect(panel.focusSchema).toBeTruthy();
      expect(panel.defaultSize.w).toBeGreaterThan(0);
      expect(panel.defaultSize.h).toBeGreaterThan(0);
    }
    const catalog = (await run({ action: "catalog" })) as Array<Record<string, unknown>>;
    expect(catalog.map((entry) => entry.id)).toEqual(CORE_PANELS.map((panel) => panel.id));
    expect(catalog[0]).toEqual({
      id: "prototype-preview",
      title: "原型沙盘",
      group: "core",
      whenToShow: CORE_PANELS[0].whenToShow,
      focusSchema: CORE_PANELS[0].focusSchema,
    });
  });

  it("rejects unknown panels and missing ids cleanly", async () => {
    const { run } = await mountPart();
    await expect(run({ action: "present", panelId: "ghost" })).rejects.toThrow(/ghost/);
    await expect(run({ action: "present" })).rejects.toThrow(/panelId/);
    await expect(run({ action: "bogus", panelId: "task-board" })).rejects.toThrow(/bogus/);
  });
});

describe("dynamic surface presentation", () => {
  it("presents one to two panels with alternating non-overlapping rects and focus", async () => {
    const { run } = await mountPart();
    const first = (await run({
      action: "present",
      panelId: "prototype-preview",
      focus: { versionId: "pv-v2" },
    })) as PanelResult;
    const second = (await run({ action: "present", panelId: "task-board" })) as PanelResult;
    const third = (await run({ action: "present", panelId: "activity-stream" })) as PanelResult;

    expect(first.focus).toEqual({ versionId: "pv-v2" });
    expect(first.pinned).toBe(false);
    expect(first.rect).toEqual({ x: 1004, y: 56, w: 420, h: 400 });
    const panels = [first, second, third];
    for (let a = 0; a < panels.length; a += 1) {
      for (let b = a + 1; b < panels.length; b += 1) {
        expect(intersects(panels[a].rect, panels[b].rect)).toBe(false);
      }
      expect(panels[a].rect.x).toBeGreaterThanOrEqual(500);
      expect(panels[a].rect.y).toBeGreaterThanOrEqual(0);
      expect(panels[a].rect.x + panels[a].rect.w).toBeLessThanOrEqual(1440);
      expect(panels[a].rect.y + panels[a].rect.h).toBeLessThanOrEqual(900);
    }
    expect(second.zIndex).toBeGreaterThan(first.zIndex);
    expect(third.zIndex).toBeGreaterThan(second.zIndex);
    expect(third.rect.x).toBe(1440 - 16 - third.rect.w);

    const refocused = (await run({
      action: "present",
      panelId: "prototype-preview",
      focus: { versionId: "pv-v3" },
    })) as PanelResult;
    expect(refocused.focus).toEqual({ versionId: "pv-v3" });
    expect(refocused.rect).toEqual(first.rect);
    expect(refocused.zIndex).toBeGreaterThan(third.zIndex);
  });

  it("keeps pinned panels through every automatic dismiss path", async () => {
    const { run, tool } = await mountPart();
    await run({ action: "present", panelId: "task-board", pinned: true });
    await run({ action: "present", panelId: "blueprint" });
    await run({ action: "present", panelId: "activity-stream" });

    const dismissed = (await run({ action: "dismiss" })) as { closed: string[]; state: StateResult };
    expect(dismissed.closed).toEqual(["blueprint", "activity-stream"]);
    expect(dismissed.state.panels.map((panel) => panel.panelId)).toEqual(["task-board"]);

    const pinnedOnly = (await run({ action: "dismiss", panelId: "task-board" })) as {
      closed: string[];
      state: StateResult;
    };
    expect(pinnedOnly.closed).toEqual([]);
    expect(pinnedOnly.state.panels).toHaveLength(1);

    await run({ action: "pin", panelId: "task-board", pinned: false });
    const cleared = (await run({ action: "dismiss" })) as { closed: string[]; state: StateResult };
    expect(cleared.closed).toEqual(["task-board"]);
    expect(cleared.state.panels).toEqual([]);

    // action: "unpin" + coordinator force-dismiss must NOT close pinned panel, while actor === "ui" force-dismiss DOES close and clear pin
    await run({ action: "present", panelId: "task-board", pinned: true });
    await run({ action: "unpin", panelId: "task-board" });
    expect((await run({ action: "present", panelId: "task-board", pinned: true }) as PanelResult).pinned).toBe(true);
    const coordForce = (await tool.execute(
      { action: "dismiss", panelId: "task-board", force: true, forceDismiss: true },
      { actor: "coordinator", role: "coordinator", workspaceDir: "" },
    )) as { closed: string[]; state: StateResult };
    expect(coordForce.closed).toEqual([]);
    expect(coordForce.state.panels).toHaveLength(1);

    const uiClose = (await tool.execute(
      { action: "dismiss", panelId: "task-board", force: true },
      { actor: "ui", role: "coordinator", workspaceDir: "" },
    )) as { closed: string[]; state: StateResult };
    expect(uiClose.closed).toEqual(["task-board"]);
    expect(uiClose.state.panels).toEqual([]);
    const reopened = (await run({ action: "present", panelId: "task-board" })) as PanelResult;
    expect(reopened.pinned).toBe(false);
  });
});

describe("external panel providers", () => {
  it("presents a third-party provider through wb_surface and catalogs it", async () => {
    const { chassis, run } = await mountPart();
    chassis.registerPanel(pluginPanel);

    const catalog = (await run({ action: "catalog" })) as Array<Record<string, unknown>>;
    expect(catalog).toContainEqual({
      id: "plugin.chem",
      title: "化学画板",
      group: "plugin",
      whenToShow: pluginPanel.whenToShow,
      focusSchema: pluginPanel.focusSchema,
    });

    const core = (await run({ action: "present", panelId: "task-board" })) as PanelResult;
    const external = (await run({
      action: "present",
      panelId: "plugin.chem",
      focus: { smiles: "CCO" },
      pinned: true,
    })) as PanelResult;
    expect(external.panelId).toBe("plugin.chem");
    expect(external.focus).toEqual({ smiles: "CCO" });
    expect(external.pinned).toBe(true);
    expect(intersects(core.rect, external.rect)).toBe(false);

    const pinned = (await run({ action: "dismiss" })) as { closed: string[]; state: StateResult };
    expect(pinned.closed).toEqual(["task-board"]);
    expect(pinned.state.panels.map((panel) => panel.panelId)).toEqual(["plugin.chem"]);
  });
});

describe("live cursors and the draft form", () => {
  it("tracks agent.cursor and accumulates ticket.draft.field until cleared or switched", async () => {
    const { chassis, emitted } = await mountPart();
    chassis.emit("agent.cursor", { agent: "worker.dev", ticketId: "T-0001", action: "typing" });
    const cursorState = lastState(emitted, "surface.cursor");
    expect(cursorState.cursors["worker.dev"]).toMatchObject({ ticketId: "T-0001", action: "typing" });

    chassis.emit("ticket.draft.field", { ticketId: "T-0001", field: "title", value: "Login page" });
    chassis.emit("ticket.draft.field", { ticketId: "T-0001", field: "roleId", value: "worker.dev" });
    const draftState = lastState(emitted, "surface.draft");
    expect(draftState.liveDraft).toMatchObject({
      ticketId: "T-0001",
      field: "roleId",
      value: "worker.dev",
      fields: { title: "Login page", roleId: "worker.dev" },
    });

    chassis.emit("ticket.draft.field", { ticketId: "T-0002", field: "title", value: "Search" });
    expect(lastState(emitted, "surface.draft").liveDraft).toMatchObject({
      ticketId: "T-0002",
      fields: { title: "Search" },
    });

    chassis.emit("agent.cursor", { agent: "worker.dev", cleared: true });
    expect(lastState(emitted, "surface.cursor").cursors["worker.dev"]).toBeUndefined();
  });

  it("supports direct controller pin, move, and idempotent dismissal", () => {
    const emits: string[] = [];
    const controller = new SurfaceController({
      getPanels: () => [pluginPanel],
      emit: (event) => emits.push(event),
    });
    const panel = controller.present("plugin.chem", { focus: { smiles: "CCO" } });
    expect(controller.getState().panels).toHaveLength(1);

    controller.movePanel("plugin.chem", { x: 24, y: 64, w: 360, h: 300 });
    expect(controller.getState().panels[0].rect).toEqual({ x: 24, y: 64, w: 360, h: 300 });

    controller.setPinned("plugin.chem", true);
    expect(controller.dismiss("plugin.chem")).toEqual([]);
    expect(controller.dismiss()).toEqual([]);
    expect(controller.getState().panels[0].panelId).toBe(panel.panelId);

    // Calling setPinned on a closed-on-server (user-opened) registered panel opens/pins cleanly without throwing
    controller.dismiss("plugin.chem", true);
    const pinnedOpen = controller.setPinned("plugin.chem", false);
    expect(pinnedOpen).toMatchObject({ panelId: "plugin.chem", pinned: false });

    expect(() => controller.movePanel("ghost", { x: 0, y: 0, w: 10, h: 10 })).toThrow(/ghost/);
    expect(() => controller.present("ghost")).toThrow(/ghost/);
    expect(emits.filter((event) => event === "surface.changed").length).toBeGreaterThanOrEqual(3);
  });
});

interface MockResponse {
  res: {
    statusCode: number;
    setHeader: (name: string, value: string) => void;
    write: (chunk: string) => boolean;
    end: (chunk?: string) => void;
    on: () => MockResponse["res"];
  };
  chunks: string[];
  headers: Record<string, string>;
  ended: () => boolean;
  body: () => string;
}

const makeResponse = (): MockResponse => {
  const chunks: string[] = [];
  const headers: Record<string, string> = {};
  let finished = false;
  const res: MockResponse["res"] = {
    statusCode: 0,
    setHeader: (name, value) => { headers[name.toLowerCase()] = value; },
    write: (chunk) => { chunks.push(chunk); return true; },
    end: (chunk) => { if (chunk !== undefined) chunks.push(chunk); finished = true; },
    on: () => res,
  };
  return { res, chunks, headers, ended: () => finished, body: () => chunks.join("") };
};

const makeRouteHost = () => {
  const routes = new Map<string, (req: any, res: any) => unknown>();
  const taps: Array<(html: string) => string> = [];
  const registered: Array<{ kind: string; path: string }> = [];
  return {
    routes,
    taps,
    registered,
    server: {
      register: (route: { kind: "exact" | "prefix"; path: string; handler: (req: any, res: any) => unknown }) => {
        registered.push({ kind: route.kind, path: route.path });
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
      tapIndex: (transform: (html: string) => string) => { taps.push(transform); },
    },
  };
};

const makeDeps = (signal: AbortSignal) => {
  const listeners = new Set<(event: string, payload: unknown) => void>();
  return {
    listeners,
    deps: {
      getState: () => ({ panels: [{ panelId: "task-board" }], cursors: {}, liveDraft: null }),
      handleSurface: (body: Record<string, unknown>) => ({
        ok: true,
        action: body.action,
        panelId: body.panelId ?? null,
      }),
      listParts: () => [{ id: "overlay-drawer", status: "active" }],
      onEvent: (listener: (event: string, payload: unknown) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      signal,
    },
  };
};

const request = (method: string, url: string, body?: unknown): Record<string, unknown> => ({ method, url, body });

describe("webServer bridge", () => {
  it("registers exact JSON routes and injects the API pointer into index.html", () => {
    const host = makeRouteHost();
    const bridge = mountWebServerBridge(host.server, makeDeps(new AbortController().signal).deps);
    expect(bridge.paths).toEqual([
      `${API_PREFIX}/state`,
      `${API_PREFIX}/parts`,
      `${API_PREFIX}/surface`,
      `${API_PREFIX}/events`,
      `${API_PREFIX}/parts/toggle`,
      `${API_PREFIX}/config`,
      `${API_PREFIX}/refresh-models`,
      `${API_PREFIX}/bind`,
      `${API_PREFIX}/tool`,
      `${API_PREFIX}/cursor`,
      `${API_PREFIX}/client-bundle.js`,
      `${API_PREFIX}/reload`,
    ]);
    expect(host.registered.every((route) => route.kind === "exact")).toBe(true);
    expect(host.taps).toHaveLength(1);
    const html = host.taps[0]("<html><head><title>x</title></head><body></body></html>");
    expect(html).toContain(`window.__DSH_WORKBENCH_V2_API__ = "${API_PREFIX}"`);
    expect(html.indexOf("<script>")).toBeLessThan(html.indexOf("</head>"));
    const already = "<html><head><script>window.__DSH_WORKBENCH_V2_API__ = \"/x\";</script></head></html>";
    expect(host.taps[0](already)).toBe(already);
    bridge.dispose();
  });

  it("serves GET state/parts and POSTs surface actions as JSON", async () => {
    const host = makeRouteHost();
    const bridge = mountWebServerBridge(host.server, makeDeps(new AbortController().signal).deps);
    const state = makeResponse();
    await host.routes.get(`${API_PREFIX}/state`)!(request("GET", `${API_PREFIX}/state`), state.res);
    expect(state.res.statusCode).toBe(200);
    expect(state.headers["content-type"]).toContain("application/json");
    expect(JSON.parse(state.body())).toEqual({
      panels: [{ panelId: "task-board" }],
      cursors: {},
      liveDraft: null,
      coordinatorWatching: false,
      coordinatorOnline: false,
    });

    const parts = makeResponse();
    await host.routes.get(`${API_PREFIX}/parts`)!(request("GET", `${API_PREFIX}/parts`), parts.res);
    expect(JSON.parse(parts.body())).toEqual([{ id: "overlay-drawer", status: "active" }]);

    const surface = makeResponse();
    await host.routes.get(`${API_PREFIX}/surface`)!(
      request("POST", `${API_PREFIX}/surface`, { action: "present", panelId: "task-board" }),
      surface.res,
    );
    expect(JSON.parse(surface.body())).toEqual({ ok: true, action: "present", panelId: "task-board" });

    const badJson = makeResponse();
    await host.routes.get(`${API_PREFIX}/surface`)!(
      request("POST", `${API_PREFIX}/surface`, "{nope"),
      badJson.res,
    );
    expect(badJson.res.statusCode).toBe(400);
    expect(JSON.parse(badJson.body()).error).toMatch(/Invalid JSON/);

    const wrongMethod = makeResponse();
    await host.routes.get(`${API_PREFIX}/state`)!(request("POST", `${API_PREFIX}/state`), wrongMethod.res);
    expect(wrongMethod.res.statusCode).toBe(405);
    expect(wrongMethod.headers["allow"]).toBe("GET");
    bridge.dispose();
  });

  it("streams SSE events and closes every client automatically on signal.abort()", async () => {
    const host = makeRouteHost();
    const abort = new AbortController();
    const { deps, listeners } = makeDeps(abort.signal);
    const bridge = mountWebServerBridge(host.server, deps);

    const events = makeResponse();
    await host.routes.get(`${API_PREFIX}/events`)!(
      request("GET", `${API_PREFIX}/events`),
      events.res,
    );
    expect(events.headers["content-type"]).toContain("text/event-stream");
    expect(events.body()).toContain("retry:");
    expect(listeners.size).toBe(1);

    for (const listener of listeners) {
      listener("surface.changed", { panels: [{ panelId: "task-board" }] });
      listener("agent.cursor", { agent: "worker.dev" });
    }
    const stream = events.body();
    expect(stream).toContain("event: surface.changed");
    expect(stream).toContain('"panelId":"task-board"');
    expect(stream).toContain("event: agent.cursor");
    expect(events.ended()).toBe(false);

    abort.abort();
    expect(events.ended()).toBe(true);
    expect(listeners.size).toBe(0);
    bridge.dispose();
  });

  it("ends a new SSE connection immediately when the kernel signal is already aborted", async () => {
    const host = makeRouteHost();
    const abort = new AbortController();
    abort.abort();
    const bridge = mountWebServerBridge(host.server, makeDeps(abort.signal).deps);
    const events = makeResponse();
    await host.routes.get(`${API_PREFIX}/events`)!(
      request("GET", `${API_PREFIX}/events`),
      events.res,
    );
    expect(events.ended()).toBe(true);
    bridge.dispose();
  });

  it("accepts POST /cursor, whitelists the pointer payload, and emits agent.cursor", async () => {
    const host = makeRouteHost();
    const emitted: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const bridge = mountWebServerBridge(host.server, {
      ...makeDeps(new AbortController().signal).deps,
      emitEvent: (event, payload) => { emitted.push({ event, payload: payload as Record<string, unknown> }); },
    });

    const res = makeResponse();
    await host.routes.get(`${API_PREFIX}/cursor`)!(
      request("POST", `${API_PREFIX}/cursor`, {
        agentId: "qa-1", roleId: "qa.blackbox", anchorId: "ticket:T-0010", ticketId: "T-0010",
        x: 320, y: 240, click: true, selector: ".wb-btn", evil: "drop-me",
      }),
      res.res,
    );
    expect(res.res.statusCode).toBe(200);
    expect(JSON.parse(res.body())).toEqual({ ok: true });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].event).toBe("agent.cursor");
    expect(emitted[0].payload).toMatchObject({
      agentId: "qa-1", roleId: "qa.blackbox", anchorId: "ticket:T-0010", ticketId: "T-0010",
      x: 320, y: 240, click: true, selector: ".wb-btn", phase: "execution",
    });
    expect(emitted[0].payload.evil).toBeUndefined();
    expect(typeof emitted[0].payload.at).toBe("string");

    // No emitter wired -> honest 200 with ok:false instead of pretending the cursor moved.
    const bareHost = makeRouteHost();
    const bareBridge = mountWebServerBridge(bareHost.server, makeDeps(new AbortController().signal).deps);
    const bareRes = makeResponse();
    await bareHost.routes.get(`${API_PREFIX}/cursor`)!(request("POST", `${API_PREFIX}/cursor`, { x: 1 }), bareRes.res);
    expect(JSON.parse(bareRes.body()).ok).toBe(false);
    bareBridge.dispose();

    const wrongMethod = makeResponse();
    await host.routes.get(`${API_PREFIX}/cursor`)!(request("GET", `${API_PREFIX}/cursor`), wrongMethod.res);
    expect(wrongMethod.res.statusCode).toBe(405);
    expect(wrongMethod.headers["allow"]).toBe("POST");
    bridge.dispose();
  });

  it("supports POST /refresh-models route", async () => {
    const host = makeRouteHost();
    const bridge = mountWebServerBridge(host.server, {
      ...makeDeps(new AbortController().signal).deps,
      refreshModels: async () => ({ ok: true, counts: { "acp.agy": 3 } }),
    });
    const res = makeResponse();
    await host.routes.get(`${API_PREFIX}/refresh-models`)!(
      request("POST", `${API_PREFIX}/refresh-models`, {}),
      res.res,
    );
    expect(res.res.statusCode).toBe(200);
    expect(JSON.parse(res.body())).toEqual({ ok: true, counts: { "acp.agy": 3 } });
    bridge.dispose();
  });

  it("isolates SSE streams by workspaceKey and forwards kind=prefix for extraRoutes", async () => {
    const host = makeRouteHost();
    const abort = new AbortController();
    const listeners = new Set<(ev: string, payload: unknown, wsKey?: string) => void>();
    const bridge = mountWebServerBridge(host.server, {
      ...makeDeps(abort.signal).deps,
      onEvent: (fn: (ev: string, payload: unknown, wsKey?: string) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      resolveWorkspaceKey: (url: URL) => url.searchParams.get("workspaceDir") || "",
      extraRoutes: () => [{ suffix: "/preview", kind: "prefix", handler: () => {} }],
    });

    expect(host.registered.find((r) => r.path === `${API_PREFIX}/preview`)?.kind).toBe("prefix");
    const evA = makeResponse();
    const evB = makeResponse();
    await host.routes.get(`${API_PREFIX}/events`)!(request("GET", `${API_PREFIX}/events?workspaceDir=ws-a`), evA.res);
    await host.routes.get(`${API_PREFIX}/events`)!(request("GET", `${API_PREFIX}/events?workspaceDir=ws-b`), evB.res);

    for (const fn of listeners) fn("surface.changed", { panels: [] }, "ws-a");
    expect(evA.body()).toContain("surface.changed");
    expect(evB.body()).not.toContain("surface.changed");
    abort.abort();
    bridge.dispose();
  });

  it("tracks /events?role=coordinator presence, broadcasts coordinator.presence to UI clients, and keeps external butler client-neutral", async () => {
    const host = makeRouteHost();
    const abort = new AbortController();
    const clientCounts: number[] = [];
    const reqClose: Record<string, Array<() => void>> = { ui: [], coord: [] };
    const bridge = mountWebServerBridge(host.server, {
      ...makeDeps(abort.signal).deps,
      onClientsChanged: (n) => clientCounts.push(n),
    });

    const uiReq = { method: "GET", url: `${API_PREFIX}/events`, on: (_ev: string, fn: () => void) => { reqClose.ui.push(fn); } };
    const coordReq = { method: "GET", url: `${API_PREFIX}/events?role=coordinator`, on: (_ev: string, fn: () => void) => { reqClose.coord.push(fn); } };
    const uiRes = makeResponse();
    const coordRes = makeResponse();

    await host.routes.get(`${API_PREFIX}/events`)!(uiReq, uiRes.res);
    expect(clientCounts.at(-1)).toBe(1);

    await host.routes.get(`${API_PREFIX}/events`)!(coordReq, coordRes.res);
    // Coordinator watcher does NOT inflate active UI browser client count
    expect(clientCounts.at(-1)).toBe(1);
    expect(uiRes.body()).toContain("event: coordinator.presence");
    expect(uiRes.body()).toContain('"coordinatorOnline":true');

    const stOn = makeResponse();
    await host.routes.get(`${API_PREFIX}/state`)!(request("GET", `${API_PREFIX}/state`), stOn.res);
    expect(JSON.parse(stOn.body())).toMatchObject({ coordinatorWatching: true, coordinatorOnline: true });

    reqClose.coord.forEach((fn) => fn());
    expect(uiRes.body()).toContain('"coordinatorOnline":false');
    const stOff = makeResponse();
    await host.routes.get(`${API_PREFIX}/state`)!(request("GET", `${API_PREFIX}/state`), stOff.res);
    expect(JSON.parse(stOff.body())).toMatchObject({ coordinatorWatching: false, coordinatorOnline: false });

    // Stale historical native coordinator entries in sessions must not override an active external coordinatorSessionId
    const staleBridge = mountWebServerBridge(host.server, {
      ...makeDeps(abort.signal).deps,
      getState: () => ({
        coordinatorSessionId: "external:client",
        sessions: { "old-native": { roleId: "coordinator" } },
      }),
    });
    const stExt = makeResponse();
    await host.routes.get(`${API_PREFIX}/state`)!(request("GET", `${API_PREFIX}/state`), stExt.res);
    expect(JSON.parse(stExt.body())).toMatchObject({ coordinatorWatching: false, coordinatorOnline: false });
    staleBridge.dispose();

    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const wbSrc = readFileSync(resolve(process.cwd(), "scripts", "wb.mjs"), "utf8");
    const whSrc = readFileSync(resolve(process.cwd(), "loader", "web-handlers.js"), "utf8");
    expect(wbSrc).toContain('"external:client"');
    expect(wbSrc).not.toContain('"external:antigravity"');
    expect(whSrc).toContain('"external:client"');
    expect(whSrc).not.toContain('"external:antigravity"');

    abort.abort();
    bridge.dispose();
  });
});

describe("two-tier hot swap bridge (T-0011)", () => {
  const BUNDLE = 'var CLIENT_BUNDLE_HASH = "abcdef123456";\nwindow.__x = 1;\n';

  it("serves GET /client-bundle.js as no-store JS and reports the same disk hash on /state", async () => {
    const host = makeRouteHost();
    const bridge = mountWebServerBridge(host.server, {
      ...makeDeps(new AbortController().signal).deps,
      clientBundle: () => ({ source: BUNDLE, hash: "abcdef123456" }),
      getClientBundleHash: () => "abcdef123456",
    });

    const res = makeResponse();
    await host.routes.get(`${API_PREFIX}/client-bundle.js`)!(
      request("GET", `${API_PREFIX}/client-bundle.js`),
      res.res,
    );
    expect(res.res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/javascript; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-workbench-client-hash"]).toBe("abcdef123456");
    expect(res.body()).toContain('var CLIENT_BUNDLE_HASH = "abcdef123456";');
    expect(res.ended()).toBe(true);

    // /state carries the same disk truth so a stale page can notice on its own.
    const state = makeResponse();
    await host.routes.get(`${API_PREFIX}/state`)!(request("GET", `${API_PREFIX}/state`), state.res);
    expect(JSON.parse(state.body())).toMatchObject({ clientBundleHash: "abcdef123456" });

    const wrongMethod = makeResponse();
    await host.routes.get(`${API_PREFIX}/client-bundle.js`)!(
      request("POST", `${API_PREFIX}/client-bundle.js`),
      wrongMethod.res,
    );
    expect(wrongMethod.res.statusCode).toBe(405);
    expect(wrongMethod.headers["allow"]).toBe("GET");
    bridge.dispose();
  });

  it("answers an unbuilt bundle with an honest 404 instead of an empty 200", async () => {
    const host = makeRouteHost();
    const bridge = mountWebServerBridge(host.server, makeDeps(new AbortController().signal).deps);
    const res = makeResponse();
    await host.routes.get(`${API_PREFIX}/client-bundle.js`)!(
      request("GET", `${API_PREFIX}/client-bundle.js`),
      res.res,
    );
    expect(res.res.statusCode).toBe(404);
    expect(JSON.parse(res.body()).error).toMatch(/not built/);

    // Without a hash provider /state simply omits the field — never invents one.
    const state = makeResponse();
    await host.routes.get(`${API_PREFIX}/state`)!(request("GET", `${API_PREFIX}/state`), state.res);
    expect(JSON.parse(state.body()).clientBundleHash).toBeUndefined();
    bridge.dispose();
  });

  it("routes POST /reload to the host entry and streams both reload events", async () => {    const host = makeRouteHost();
    const seen: Array<Record<string, unknown>> = [];
    const names: string[] = [];
    const listeners = new Map<string, (payload: unknown) => void>();
    const bridge = mountWebServerBridge(host.server, {
      ...makeDeps(new AbortController().signal).deps,
      onEvent: (name: string, fn: (payload: unknown) => void) => {
        names.push(name);
        listeners.set(name, fn);
        return () => listeners.delete(name);
      },
      reloadHost: (body) => {
        seen.push(body);
        return { ok: true, mode: body.mode };
      },
    });

    const events = makeResponse();
    await host.routes.get(`${API_PREFIX}/events`)!(request("GET", `${API_PREFIX}/events`), events.res);
    expect(names).toEqual(expect.arrayContaining(["client.reload", "reload.status"]));

    const res = makeResponse();
    await host.routes.get(`${API_PREFIX}/reload`)!(
      request("POST", `${API_PREFIX}/reload`, { mode: "hot" }),
      res.res,
    );
    expect(JSON.parse(res.body())).toEqual({ ok: true, mode: "hot" });
    expect(seen).toEqual([{ mode: "hot" }]);

    listeners.get("client.reload")!({ event: "client.reload", clientBundleHash: "abcdef123456", at: "t0" });
    listeners.get("reload.status")!({ event: "reload.status", shellDirty: false });
    expect(events.body()).toContain("event: client.reload");
    expect(events.body()).toContain('"clientBundleHash":"abcdef123456"');
    expect(events.body()).toContain("event: reload.status");
    bridge.dispose();
  });

  it("lets a part-contributed /reload take over the built-in placeholder (host-reloader owns the gate)", async () => {
    const host = makeRouteHost();
    const builtIn: Array<Record<string, unknown>> = [];
    const partCalls: string[] = [];
    const bridge = mountWebServerBridge(host.server, {
      ...makeDeps(new AbortController().signal).deps,
      reloadHost: (body) => {
        builtIn.push(body);
        return { ok: true, source: "builtin" };
      },
      extraRoutes: () => [
        {
          suffix: "/reload",
          handler: (ctx) => {
            partCalls.push(ctx.url.pathname);
            const res = ctx.res as { statusCode: number; end?: (chunk?: string) => void };
            res.statusCode = 403;
            res.end?.(JSON.stringify({ error: "forbidden" }));
          },
        },
      ],
    });

    const res = makeResponse();
    await host.routes.get(`${API_PREFIX}/reload`)!(
      request("POST", `${API_PREFIX}/reload`, { mode: "restart" }),
      res.res,
    );
    expect(res.res.statusCode).toBe(403);
    expect(JSON.parse(res.body())).toEqual({ error: "forbidden" });
    expect(builtIn).toEqual([]);
    expect(partCalls).toEqual([`${API_PREFIX}/reload`]);
    bridge.dispose();
  });

  it("re-reads client/index.js from disk on every request, so a hand edit changes /state and the served hash", async () => {
    const pkgRoot = makeDiskTemp();
    mkdirSync(join(pkgRoot, "client"), { recursive: true });
    const file = join(pkgRoot, "client", "index.js");
    // A built-looking artifact: the constant is already here, but it is NOT what we report.
    writeFileSync(file, 'var CLIENT_BUNDLE_HASH = "aaaaaaaaaaaa";\nwindow.__wbProbe = 1;\n', "utf8");

    const host = makeRouteHost();
    const bridge = mountWebServerBridge(host.server, {
      ...makeDeps(new AbortController().signal).deps,
      clientBundle: () => readClientBundle(pkgRoot),
      getClientBundleHash: () => readClientBundleHash(pkgRoot),
    });

    const snapshot = async () => {
      const state = makeResponse();
      await host.routes.get(`${API_PREFIX}/state`)!(request("GET", `${API_PREFIX}/state`), state.res);
      const bundle = makeResponse();
      await host.routes.get(`${API_PREFIX}/client-bundle.js`)!(
        request("GET", `${API_PREFIX}/client-bundle.js`),
        bundle.res,
      );
      return {
        stateHash: JSON.parse(state.body()).clientBundleHash as string,
        header: bundle.headers["x-workbench-client-hash"],
        body: bundle.body(),
      };
    };

    const first = await snapshot();
    // The hash is the content digest, not the stale constant baked into the file.
    expect(first.stateHash).toMatch(/^[0-9a-f]{12}$/);
    expect(first.stateHash).not.toBe("aaaaaaaaaaaa");
    expect(first.header).toBe(first.stateHash);
    expect(first.body).toContain("__wbProbe");

    // Hand edit the artifact on disk (no rebuild): every endpoint must agree on the new content.
    writeFileSync(file, `${first.body}\n// hand edit without rebuilding\n`, "utf8");
    const second = await snapshot();
    expect(second.stateHash).not.toBe(first.stateHash);
    expect(second.header).toBe(second.stateHash);
    expect(second.body).toContain("hand edit without rebuilding");

    // Line-ending churn must not look like a content change.
    writeFileSync(file, second.body.replace(/\n/g, "\r\n"), "utf8");
    const third = await snapshot();
    expect(third.stateHash).toBe(second.stateHash);
    expect(third.header).toBe(second.stateHash);
    bridge.dispose();
  });

  it("allows loopback CLI/script GET & POST without Origin or x-workbench-client while blocking cross-origin requests", () => {
    expect(
      checkLocalBridgeAccess(
        { method: "POST", headers: { host: "127.0.0.1:4321" }, socket: { remoteAddress: "127.0.0.1" } },
        { isWrite: true },
      ),
    ).toMatchObject({ ok: true });

    expect(
      checkLocalBridgeAccess(
        {
          method: "POST",
          headers: { host: "127.0.0.1:4321", origin: "http://127.0.0.1:4321" },
          socket: { remoteAddress: "127.0.0.1" },
        },
        { isWrite: true },
      ),
    ).toMatchObject({ ok: true });

    expect(
      checkLocalBridgeAccess(
        {
          method: "POST",
          headers: { host: "127.0.0.1:4321", origin: "http://evil.example" },
          socket: { remoteAddress: "127.0.0.1" },
        },
        { isWrite: true },
      ),
    ).toMatchObject({ ok: false, status: 403 });

    expect(
      checkLocalBridgeAccess(
        {
          method: "POST",
          headers: { host: "127.0.0.1:4321", origin: "null" },
          socket: { remoteAddress: "127.0.0.1" },
        },
        { isWrite: true },
      ),
    ).toMatchObject({ ok: false, status: 403 });

    expect(
      checkLocalBridgeAccess(
        { method: "GET", headers: { host: "127.0.0.1:4321" }, socket: { remoteAddress: "192.168.1.20" } },
        { isWrite: false },
      ),
    ).toMatchObject({ ok: false, status: 403 });
  });

  it("routes dynamically added extraRoutes through the prefix dispatcher without duplicate registration", async () => {
    const host = makeRouteHost();
    const dynamicRoutes: Array<{ suffix: string; kind?: "exact" | "prefix"; handler: (ctx: any) => void }> = [
      { suffix: "/preview", kind: "prefix", handler: ({ res }) => { res.statusCode = 200; res.end("preview-ok"); } },
    ];
    const bridge = mountWebServerBridge(host.server, {
      ...makeDeps(new AbortController().signal).deps,
      extraRoutes: () => dynamicRoutes,
    });

    const prefixEntry = host.registered.find((r) => r.path === `${API_PREFIX}/`);
    expect(prefixEntry?.kind).toBe("prefix");
    expect(host.registered.filter((r) => r.path === `${API_PREFIX}/preview`)).toHaveLength(1);

    // Hot-add a route after mountWebServerBridge has already registered static routes
    dynamicRoutes.push({
      suffix: "/remote/mobile/poll",
      handler: ({ res }) => {
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true, dynamic: true }));
      },
    });

    const dynHandler = host.routes.get(`${API_PREFIX}/`)!;
    const hitRes = makeResponse();
    await dynHandler({ method: "POST", url: `${API_PREFIX}/remote/mobile/poll`, headers: {} }, hitRes.res);
    expect(hitRes.res.statusCode).toBe(200);
    expect(JSON.parse(hitRes.body())).toEqual({ ok: true, dynamic: true });

    const missRes = makeResponse();
    await dynHandler({ method: "GET", url: `${API_PREFIX}/nonexistent`, headers: {} }, missRes.res);
    expect(missRes.res.statusCode).toBe(404);
    bridge.dispose();
  });
});

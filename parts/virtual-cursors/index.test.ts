// REUSE-JUSTIFICATION: 命中项是 dsh-plugin-marketplace 自带的 smoke-tests.mjs（版本比较/Hook 配置断言），与本文件无关；本文件是 dsh-workbench-v2 客户端 bundle 的 vitest 协议+交互测试，断言 DSH 模块协议、抽屉/浮窗/拖缩钉住/存布局行为，需直接驱动本仓库 client 源片。
import { Script, runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { PanelProvider, PartEnv, WorkbenchChassis } from "../../core/contracts.ts";
import { bundleClientSource } from "./client/bundle.mjs";
import {
  CURSOR_TTL_MS,
  CursorTracker,
  LiveDraftReducer,
  PreviewRegistry,
  previewRegistry,
  virtualCursorsPart,
} from "./index.ts";

describe("PreviewRegistry", () => {
  it("resolves the three built-in formats (html CSP iframe, image, markdown)", () => {
    const registry = new PreviewRegistry();
    expect(registry.list().map((renderer) => renderer.id)).toEqual(["html", "image", "markdown"]);

    const html = registry.resolve("preview/index.html");
    expect(html.kind).toBe("html");
    expect(html.component).toBe("iframe");
    expect(html.sandboxed).toBe(true);
    expect(html.csp).toContain("default-src 'none'");
    expect(html.iframe?.sandbox).toContain("allow-scripts");
    expect(html.html).toContain("<iframe");

    for (const [file, mime] of [
      ["shot.PNG", "image/png"],
      ["photo.jpg", "image/jpeg"],
      ["anim.gif", "image/gif"],
      ["logo.webp", "image/webp"],
      ["icon.svg", "image/svg+xml"],
    ] as const) {
      const image = registry.resolve(file);
      expect(image.kind).toBe("image");
      expect(image.component).toBe("img");
      expect(image.mime).toBe(mime);
      expect(image.src).toBe(file);
    }

    expect(registry.resolve("README.md")).toMatchObject({
      kind: "markdown",
      component: "markdown",
      mime: "text/markdown",
    });
    expect(registry.resolve("notes.markdown").kind).toBe("markdown");
    expect(registry.resolve("page.html", "text/markdown").kind).toBe("markdown");
  });

  it("supports third-party renderers by extension or MIME and exposes a fallback", () => {
    const registry = new PreviewRegistry();
    registry.register({
      id: "nmr",
      kind: "nmr",
      component: "custom",
      extensions: [".nmr"],
      mimes: ["application/x-nmr"],
      render: (request) => ({ kind: "nmr", renderer: "nmr", content: request.path, extension: request.extension }),
    });

    const byExt = registry.resolve("sample.NMR");
    expect(byExt).toMatchObject({
      kind: "nmr",
      renderer: "nmr",
      extension: ".nmr",
      content: "sample.NMR",
    });
    expect(registry.resolve("payload.bin", "application/x-nmr; charset=utf-8").kind).toBe("nmr");
    expect(registry.has("sample.nmr")).toBe(true);
    expect(registry.has("sample.unknown")).toBe(false);

    const unknown = registry.resolve("sample.unknown");
    expect(unknown.kind).toBe("unsupported");
    expect(unknown.fallback).toBe(true);
    expect(unknown.message).toContain("sample.unknown");

    registry.unregister("nmr");
    expect(registry.resolve("sample.nmr").kind).toBe("unsupported");
    expect(previewRegistry.list()).toHaveLength(3);
  });
});

describe("CursorTracker", () => {
  it("updates cursors, finds the latest cursor at an anchor, and prunes after 15s", () => {
    const tracker = new CursorTracker();
    expect(tracker.ttlMs).toBe(CURSOR_TTL_MS);

    const first = tracker.update(
      {
        agentId: "worker-1",
        roleName: "执行代理",
        color: "#3370ff",
        anchorId: "ticket-form",
        action: "type",
        ticketId: "T-0001",
      },
      1_000,
    );
    expect(first).toMatchObject({
      agentId: "worker-1",
      roleName: "执行代理",
      anchorId: "ticket-form",
      anchor: "ticket-form",
      action: "type",
      ticketId: "T-0001",
      updatedAt: 1_000,
      lastSeen: 1_000,
    });
    expect(tracker.find("ticket-form", 2_000)?.agentId).toBe("worker-1");

    tracker.update({ agentId: "qa-1", roleName: "QA 验收代理", anchorId: "board", action: "review" }, 10_000);
    const latest = tracker.update({ agentId: "worker-1", anchorId: "ticket-form", action: "click" }, 3_000);
    expect(latest.roleName).toBe("执行代理");
    expect(latest.color).toBe("#3370ff");
    expect(tracker.findByAnchor("ticket-form", 3_500)?.action).toBe("click");
    expect(tracker.list(10_500)).toHaveLength(2);

    expect(tracker.prune(18_001).map((cursor) => cursor.agentId)).toEqual(["qa-1"]);
    expect(tracker.find("ticket-form", 18_001)).toBeUndefined();
    expect(tracker.get("qa-1")?.anchorId).toBe("board");
    tracker.clear();
    expect(tracker.list(18_001)).toEqual([]);
  });
});

describe("LiveDraftReducer", () => {
  it("aggregates streaming ticket.draft.field events and clears one or all drafts", () => {
    const reducer = new LiveDraftReducer();
    reducer.apply({ ticketId: "T-0001", nodeId: "auth", roleId: "worker.dev", field: "title", value: "Token auth" }, 10);
    reducer.apply({ ticketId: "T-0001", field: "form", value: "Sign in" }, 20);
    reducer.apply({ ticketId: "T-0001", fields: { scenario: "Refresh without logout", form: "Overridden" } }, 30);
    reducer.reduce({ ticketId: "T-0002", field: "title", value: "Other" }, 40);

    const draft = reducer.get("T-0001");
    expect(draft).toMatchObject({
      ticketId: "T-0001",
      nodeId: "auth",
      roleId: "worker.dev",
      fields: { title: "Token auth", form: "Overridden", scenario: "Refresh without logout" },
      lastField: "form",
      updatedAt: 30,
    });
    expect(Object.keys(reducer.snapshot())).toEqual(["T-0001", "T-0002"]);
    expect(reducer.list()).toHaveLength(2);
    expect(reducer.getDrafts()["T-0002"].fields.title).toBe("Other");

    reducer.clear("T-0001");
    expect(reducer.get("T-0001")).toBeUndefined();
    expect(reducer.get("T-0002")).toBeDefined();
    reducer.clear();
    expect(reducer.snapshot()).toEqual({});
  });
});

describe("virtualCursorsPart", () => {
  it("mounts a panel and subscribes to both backend event streams", () => {
    const handlers = new Map<string, (payload: unknown) => void>();
    const panels: PanelProvider[] = [];
    const emitted: Array<{ event: string; payload: unknown }> = [];
    const controller = new AbortController();
    const chassis = {
      signal: controller.signal,
      on(event: string, listener: (payload: unknown) => void) {
        handlers.set(event, listener);
        return () => handlers.delete(event);
      },
      emit(event: string, payload: unknown) {
        emitted.push({ event, payload });
      },
      registerPanel(panel: PanelProvider) {
        panels.push(panel);
      },
    } as unknown as WorkbenchChassis;

    virtualCursorsPart.mount(chassis, { workspaceDir: "", homeDir: "", config: {} } as PartEnv);
    expect(handlers.has("agent.cursor")).toBe(true);
    expect(handlers.has("ticket.draft.field")).toBe(true);
    expect(panels[0]).toMatchObject({ id: "virtual-cursors", group: "core" });
    expect(virtualCursorsPart).toMatchObject({ id: "virtual-cursors", standalone: true });

    handlers.get("agent.cursor")!({
      agentId: "worker-1",
      roleName: "执行代理",
      anchorId: "ticket-form",
      action: "type",
    });
    handlers.get("ticket.draft.field")!({ ticketId: "T-0001", field: "title", value: "Token auth" });
    expect(emitted.filter((entry) => entry.event === "virtual-cursors.changed")).toHaveLength(2);
    const rendered = panels[0].render({}) as {
      cursors: Array<{ anchorId: string }>;
      drafts: Record<string, { fields: Record<string, string> }>;
    };
    expect(rendered.cursors[0].anchorId).toBe("ticket-form");
    expect(rendered.drafts["T-0001"].fields.title).toBe("Token auth");

    controller.abort();
    expect(panels[0].render({})).toEqual({ cursors: [], drafts: {} });
  });
});

type VNode = {
  type?: unknown;
  props?: Record<string, unknown>;
  children?: unknown[];
};
type Registration = {
  id: string;
  factory: (require: (name: string) => unknown) => Record<string, unknown>;
};

const childrenOf = (node: VNode): unknown[] => {
  if (Array.isArray(node.children)) return node.children;
  const nested = node.props?.children;
  return Array.isArray(nested) ? nested : nested === undefined ? [] : [nested];
};

const walk = (node: unknown, visit: (value: VNode) => void): void => {
  if (!node || typeof node !== "object") return;
  const vnode = node as VNode;
  visit(vnode);
  for (const child of childrenOf(vnode)) walk(child, visit);
};

const find = (node: unknown, predicate: (value: VNode) => boolean): VNode | undefined => {
  let hit: VNode | undefined;
  walk(node, (value) => {
    if (!hit && predicate(value)) hit = value;
  });
  return hit;
};

const collect = (node: unknown, predicate: (value: VNode) => boolean): VNode[] => {
  const out: VNode[] = [];
  walk(node, (value) => {
    if (predicate(value)) out.push(value);
  });
  return out;
};

const textOf = (node: unknown): string => {
  if (node === null || node === undefined || node === false) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return childrenOf(node as VNode).map(textOf).join("");
};

const rectOf = (node: VNode | undefined): { x: number; y: number; w: number; h: number } => {
  const style = (node?.props?.style ?? {}) as Record<string, string | number>;
  const num = (value: string | number | undefined) =>
    typeof value === "number" ? value : Number.parseFloat(String(value ?? "0")) || 0;
  return { x: num(style.left), y: num(style.top), w: num(style.width), h: num(style.height) };
};

const sortedRects = (tree: unknown) =>
  collect(tree, (node) => node.props?.["data-dsh-workbench-panel"] === "true")
    .map(rectOf)
    .sort((a, b) => a.x - b.x);

const overlaps = (a: { x: number; y: number; w: number; h: number }, b: typeof a) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

type Internals = {
  store: {
    get: () => {
      pressure: number;
      panels: Record<string, { pinned: boolean; rect: { x: number; y: number; w: number; h: number } }>;
      cursors: Record<string, { roleName: string; color: string }>;
    };
    set: (patch: Record<string, unknown>) => void;
  };
  openPanel: (id: string, opts?: Record<string, unknown>) => unknown;
  closePanel: (id: string) => void;
  togglePanel: (id: string) => void;
  pinPanel: (id: string) => void;
  closeAllPanels: () => void;
  saveLayout: () => void;
  restoreLayout: () => void;
  panelSpec: (id: string) => { title: string } | null;
  freeRectFor: (id: string, preferred: { x: number; y: number; w: number; h: number }) => { x: number; y: number; w: number; h: number };
};

const loadOverlay = () => {
  const source = bundleClientSource();
  let registration: Registration | undefined;
  const storage = new Map<string, string>();
  const listeners: Record<string, Array<(payload: unknown) => void>> = {};
  const windowObj: Record<string, unknown> = {
    innerWidth: 1440,
    innerHeight: 900,
    __ModuleLoader__: {
      load(value: Registration) {
        registration = value;
      },
    },
    addEventListener(name: string, fn: (payload: unknown) => void) {
      (listeners[name] ??= []).push(fn);
    },
    removeEventListener(name: string, fn: (payload: unknown) => void) {
      listeners[name] = (listeners[name] ?? []).filter((item) => item !== fn);
    },
  };
  const urls: string[] = [];
  class FakeEventSource {
    static last: FakeEventSource | undefined;
    onmessage: ((message: { data: string }) => void) | undefined;
    addEventListener = vi.fn();
    constructor(url: string) {
      urls.push(url);
      FakeEventSource.last = this;
    }
  }
  const sandbox: Record<string, unknown> = {
    window: windowObj,
    document: { querySelector: () => null },
    localStorage: {
      getItem: (key: string) => (storage.has(key) ? storage.get(key)! : null),
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    },
    EventSource: FakeEventSource,
    console,
    setTimeout: (() => 0) as unknown as typeof setTimeout,
    clearTimeout: (() => undefined) as unknown as typeof clearTimeout,
    setInterval: (() => 0) as unknown as typeof setInterval,
    clearInterval: (() => undefined) as unknown as typeof clearInterval,
  };
  new Script(source);
  runInNewContext(source, sandbox);
  if (!registration) throw new Error("client bundle did not register with __ModuleLoader__");
  return { source, registration, urls, FakeEventSource, storage, listeners };
};

describe("client/index.js bundle (real DSH module protocol + floating-panel UX)", () => {
  it("ships zero ESM syntax, registers both native slots, and never renders the old four-grid modal", () => {
    const { source, registration, urls, FakeEventSource, storage, listeners } = loadOverlay();
    expect(source).not.toMatch(/^\s*(?:import|export)\b/m);
    expect(source).not.toContain("import(");
    expect(registration.id).toBe("dsh-workbench-v2");
    expect(typeof registration.factory).toBe("function");
    expect(source).toContain('inject: ["slots"]');
    expect(source).toContain('slots.inject("shell.overlay"');
    expect(source).toContain('slots.inject("settings.section"');
    expect(source).toContain("var(--dsw-alias-bg-layer-2, #fff)");
    expect(source).toContain("var(--dsw-alias-label-primary, #1f2329)");
    expect(source).toContain("var(--dsw-alias-border-l2, rgba(0,0,0,0.12))");
    expect(source).toContain("var(--dsw-alias-label-link, #3370ff)");
    for (const label of [
      "原型沙盘", "蓝图与草稿本", "任务看板", "实时事件流", "实时干预",
      "⚙ 设置与零件", "存布局", "还原", "全收起", "📌", "🧰 工作台",
    ]) expect(source).toContain(label);

    // The 300px drawer + independent panels replaced the 780px four-grid modal.
    expect(source).toContain("width:300px");
    expect(source).not.toContain("min(780px");
    expect(source).not.toContain("repeat(2, minmax(0, 1fr)) },");
    for (const hook of [
      "data-dsh-workbench-drawer", "data-dsh-workbench-panel", "data-dsh-tile",
      "data-dsh-panel-drag", "data-dsh-pin", "data-dsh-close", "data-dsh-resize",
      "/parts/toggle", "/bind", "/config",
    ]) expect(source).toContain(hook);

    const React = {
      createElement: (type: unknown, props?: Record<string, unknown>, ...children: unknown[]) => ({
        type,
        props: { ...(props ?? {}) },
        children,
      }),
      useState: <T,>(initial: T) => [initial, vi.fn()] as const,
      useEffect: (fn: () => unknown) => {
        fn();
      },
    };
    const mod = registration.factory((name) => {
      expect(name).toBe("react");
      return React;
    });
    expect(mod.name).toBe("dsh-workbench-v2");
    expect(mod.inject).toEqual(["slots"]);
    expect(mod.apply).toBeTypeOf("function");

    const apply = mod.apply as (ctx: Record<string, unknown>) => unknown;
    expect(apply({})).toBeUndefined();
    expect(apply({ slots: { nope: true } })).toBeUndefined();

    const injected: Array<{ slot: string; component: () => VNode }> = [];
    const registered: Array<{ meta: Record<string, unknown>; component: () => VNode }> = [];
    const result = apply({
      slots: {
        register(meta: Record<string, unknown>, component: () => VNode) {
          registered.push({ meta, component });
          return "mounted";
        },
        inject(slot: string, fn: () => unknown) {
          const out = typeof fn === "function" ? fn() : fn;
          const hit = registered[registered.length - 1];
          injected.push({ slot, component: hit ? hit.component : (fn as () => VNode) });
          return out;
        },
      },
      get(name: string) {
        return name === "sessions" ? { contextPressure: 0.42 } : undefined;
      },
    });
    expect(result).toBe("mounted");
    expect(injected.map((entry) => entry.slot)).toEqual(["shell.overlay", "settings.section"]);
    expect(registered[0].meta.name).toBe("shell.overlay");
    expect(registered[1].meta.name).toBe("settings.section");
    expect(urls).toContain("/api/workbench-v2/events");

    const internals = mod.__internals as unknown as Internals;
    expect(internals.store.get().pressure).toBe(0.42);

    const settingsTree = injected[1].component();
    expect(settingsTree.props?.["data-dsh-workbench-settings"]).toBe("true");
    expect(textOf(settingsTree)).toContain("DSH 工作台（V2 可拆装多代理底板）");
    expect(textOf(settingsTree)).toContain("一键绑定当前工程为主控");

    const tree = injected[0].component();
    expect(tree.props?.style).toMatchObject({ position: "fixed", inset: 0, pointerEvents: "none" });
    const capsule = find(tree, (node) => node.props?.["data-dsh-workbench-capsule"] === "true");
    expect(capsule).toBeDefined();
    expect(capsule?.props?.style).toMatchObject({ pointerEvents: "auto", opacity: 0.82 });
    expect(textOf(capsule)).toContain("🧰 工作台");
    // Closed by default: no drawer, no panel — a clean chat surface.
    expect(find(tree, (node) => node.props?.["data-dsh-workbench-drawer"] === "true")).toBeUndefined();
    expect(find(tree, (node) => node.props?.["data-dsh-workbench-panel"] === "true")).toBeUndefined();

    // Clicking the capsule expands only the drawer: no panel may auto-open.
    (capsule!.props!.onClick as () => void)();
    const drawerTree = injected[0].component();
    const drawerNode = find(drawerTree, (node) => node.props?.["data-dsh-workbench-drawer"] === "true");
    expect(drawerNode).toBeDefined();
    expect(find(drawerTree, (node) => node.props?.["data-dsh-workbench-panel"] === "true")).toBeUndefined();
    const tiles = collect(drawerTree, (node) => typeof node.props?.["data-dsh-tile"] === "string");
    expect(tiles.map((tile) => tile.props!["data-dsh-tile"])).toEqual([
      "prototype-preview", "blueprint", "task-board", "activity-stream",
    ]);
    expect(textOf(drawerTree)).toContain("存布局");
    expect(textOf(drawerTree)).toContain("还原");
    expect(textOf(drawerTree)).toContain("全收起");

    // One tile -> exactly one panel.
    (tiles[1].props!.onClick as () => void)();
    let panels = collect(injected[0].component(), (node) => node.props?.["data-dsh-workbench-panel"] === "true");
    expect(panels).toHaveLength(1);
    expect(panels[0].props?.["data-dsh-panel-id"]).toBe("blueprint");
    expect(panels[0].props?.["data-focused"]).toBe("true");

    // Second tile -> two independent panels, staggered left/right, no overlap.
    const tiles2 = collect(injected[0].component(), (node) => typeof node.props?.["data-dsh-tile"] === "string");
    (tiles2[2].props!.onClick as () => void)();
    const twoTree = injected[0].component();
    panels = collect(twoTree, (node) => node.props?.["data-dsh-workbench-panel"] === "true");
    expect(panels).toHaveLength(2);
    expect(panels.map((panel) => panel.props?.["data-dsh-panel-id"]).sort()).toEqual(["blueprint", "task-board"]);
    const rects = sortedRects(twoTree);
    expect(rects).toHaveLength(2);
    expect(overlaps(rects[0], rects[1])).toBe(false);
    expect(rects[0].x).toBe(240); // left lane keeps clear of the DSH sidebar
    expect(Math.round(rects[1].x + rects[1].w)).toBe(1440 - 18); // right lane hugs the viewport edge

    // Independent pin toggle (opened from the drawer => pinned by default).
    const pinOf = (id: string) =>
      find(injected[0].component(), (node) => node.props?.["data-dsh-pin"] === id)?.props?.["data-pinned"];
    expect(pinOf("blueprint")).toBe("true");
    internals.pinPanel("blueprint");
    expect(pinOf("blueprint")).toBe("false");
    internals.pinPanel("blueprint");
    expect(pinOf("blueprint")).toBe("true");

    // Independent close: only that panel disappears.
    (find(injected[0].component(), (node) => node.props?.["data-dsh-close"] === "task-board")!.props!.onClick as () => void)();
    const afterClose = collect(injected[0].component(), (node) => node.props?.["data-dsh-workbench-panel"] === "true");
    expect(afterClose.map((panel) => panel.props?.["data-dsh-panel-id"])).toEqual(["blueprint"]);

    // Drag by title bar moves the panel by the pointer delta.
    const before = rectOf(find(injected[0].component(), (node) => node.props?.["data-dsh-panel-id"] === "blueprint"));
    const header = find(injected[0].component(), (node) => node.props?.["data-dsh-panel-drag"] === "blueprint");
    const stop = { preventDefault: () => undefined, stopPropagation: () => undefined };
    (header!.props!.onPointerDown as (event: unknown) => void)({ clientX: 100, clientY: 100, target: null, ...stop });
    listeners.pointermove.forEach((fn) => fn({ clientX: 40, clientY: 130 }));
    listeners.pointerup.forEach((fn) => fn({}));
    const moved = rectOf(find(injected[0].component(), (node) => node.props?.["data-dsh-panel-id"] === "blueprint"));
    expect(moved.x).toBe(before.x - 60);
    expect(moved.y).toBe(before.y + 30);

    // Corner resize grows width/height by the pointer delta.
    const handle = find(injected[0].component(), (node) => node.props?.["data-dsh-resize"] === "blueprint");
    (handle!.props!.onPointerDown as (event: unknown) => void)({ clientX: 200, clientY: 200, target: null, ...stop });
    listeners.pointermove.forEach((fn) => fn({ clientX: 260, clientY: 250 }));
    listeners.pointerup.forEach((fn) => fn({}));
    const resized = rectOf(find(injected[0].component(), (node) => node.props?.["data-dsh-panel-id"] === "blueprint"));
    expect(resized.w).toBe(moved.w + 60);
    expect(resized.h).toBe(moved.h + 50);

    // Save layout -> close all -> restore brings the same panels back.
    internals.openPanel("task-board", { pinned: true });
    internals.saveLayout();
    internals.closeAllPanels();
    expect(collect(injected[0].component(), (node) => node.props?.["data-dsh-workbench-panel"] === "true")).toHaveLength(0);
    internals.restoreLayout();
    const restored = collect(injected[0].component(), (node) => node.props?.["data-dsh-workbench-panel"] === "true");
    expect(restored.map((panel) => panel.props?.["data-dsh-panel-id"]).sort()).toEqual(["blueprint", "task-board"]);

    // Settings panel is a first-class floating window with the shared part toggles.
    internals.openPanel("workbench.settings", { pinned: true });
    const settingsPanel = find(injected[0].component(), (node) => node.props?.["data-dsh-panel-id"] === "workbench.settings");
    expect(settingsPanel).toBeDefined();
    expect(textOf(settingsPanel)).toContain("角色模型覆盖");
    internals.closePanel("workbench.settings");

    // Virtual cursor: colored name capsule from the SSE stream.
    FakeEventSource.last?.onmessage?.({
      data: JSON.stringify({
        event: "agent.cursor", agentId: "qa-1", roleName: "QA 验收代理",
        anchorId: "board", action: "review", color: "#f53f3f",
      }),
    });
    const cursorTree = injected[0].component();
    const cursor = find(cursorTree, (node) => node.props?.["data-cursor-agent"] === "qa-1");
    expect(cursor).toBeDefined();
    expect(textOf(cursor)).toContain("QA 验收代理 · review");
    expect(find(cursorTree, (node) => node.type === "svg")).toBeDefined();
    expect(internals.store.get().cursors["qa-1"].color).toBe("#f53f3f");

    // Agent-presented panel arrives through surface.changed: a free host rect is honoured
    // exactly, and unpinned windows carry the "临时呈递" tag.
    FakeEventSource.last?.onmessage?.({
      data: JSON.stringify({
        event: "surface.changed",
        panels: [{ panelId: "activity-stream", pinned: false, rect: { x: 1010, y: 600, w: 380, h: 260 }, zIndex: 7 }],
        cursors: {},
        liveDraft: null,
      }),
    });
    const surfaceTree = injected[0].component();
    const streamPanel = find(surfaceTree, (node) => node.props?.["data-dsh-panel-id"] === "activity-stream");
    expect(streamPanel).toBeDefined();
    expect(textOf(streamPanel)).toContain("临时呈递");
    expect(rectOf(streamPanel)).toEqual({ x: 1010, y: 600, w: 380, h: 260 });

    // Conflict rule: a presented rect that would cover an open window is re-placed, never stacked.
    internals.closeAllPanels();
    internals.openPanel("blueprint");
    const occupant = internals.store.get().panels["blueprint"].rect;
    const forced = internals.freeRectFor("activity-stream", occupant);
    expect(overlaps(forced, occupant)).toBe(false);
    const freeSlot = internals.freeRectFor("activity-stream", { x: 1010, y: 600, w: 320, h: 220 });
    expect(freeSlot).toEqual({ x: 1010, y: 600, w: 320, h: 220 });

    // Real disk data rendering: blueprint three faces, interactive preview iframe, task board anchors.
    internals.store.set({
      blueprint: {
        version: 2,
        nodes: [{ id: "node-1", title: "实时蓝图", form: "玻璃浮窗", scenario: "用户查看三面定稿", capability: "读取磁盘真值" }],
        scratchpad: [{ id: "d1", topic: "draft-ux", summary: "保留轻量胶囊", recordedAt: new Date().toISOString() }],
      },
      previews: {
        currentVersionId: "v1",
        approvedVersionId: "v1",
        versions: [{ versionId: "v1", filePath: "preview/v1.html", label: "初版沙盘", registeredAt: new Date().toISOString() }],
      },
      selectedPreviewId: "v1",
      tickets: [{ ticketId: "T-0001", nodeId: "node-1", title: "接通真实面板", roleId: "worker.dev", column: "inProgress" }],
      ticketsSnapshot: {
        columns: { backlog: [], inProgress: [{ ticketId: "T-0001", nodeId: "node-1", title: "接通真实面板", roleId: "worker.dev" }], inReview: [], done: [] },
        nodeProgress: { "node-1": { total: 1, backlog: 0, inProgress: 1, inReview: 0, done: 0, doneRatio: 0 } },
      },
    });
    internals.openPanel("prototype-preview", { pinned: true });
    internals.openPanel("task-board", { pinned: true });
    const dataTree = injected[0].component();
    expect(textOf(dataTree)).toContain("玻璃浮窗");
    expect(textOf(dataTree)).toContain("T-0001");
    expect(find(dataTree, (node) => node.type === "iframe" && String(node.props?.src).includes("/api/workbench-v2/preview?versionId=v1"))).toBeDefined();
    expect(find(dataTree, (node) => node.props?.["data-cursor-anchor"] === "panel:task-board")).toBeDefined();
    expect(find(dataTree, (node) => node.props?.["data-cursor-anchor"] === "ticket:T-0001")).toBeDefined();
    expect(source).not.toContain('"/intervene"');
    expect(source).toContain('"/tool"');

    // Draggable workbench capsule: dragging > 5px moves anchor, saves to localStorage, suppresses accidental toggle, and flips drawer when top-left.
    internals.store.set({ drawerOpen: false });
    const capBtn = find(injected[0].component(), (node) => node.props?.["data-dsh-workbench-capsule"] === "true");
    expect(capBtn?.props?.onPointerDown).toBeTypeOf("function");
    (capBtn!.props!.onPointerDown as (ev: unknown) => void)({
      clientX: 1300,
      clientY: 800,
      button: 0,
      currentTarget: { getBoundingClientRect: () => ({ left: 1320, top: 790 }) },
    });
    listeners.pointermove.forEach((fn) => fn({ clientX: 120, clientY: 90 }));
    listeners.pointerup.forEach((fn) => fn({}));
    const savedCapsuleRaw = storage.get("dsh-workbench-v2.capsule.pos.v1");
    expect(savedCapsuleRaw).toBeTruthy();
    const savedCapsule = JSON.parse(savedCapsuleRaw!);
    expect(savedCapsule.x).toBeLessThan(300);
    expect(savedCapsule.y).toBeLessThan(200);
    // Click right after drag must NOT accidentally pop drawer open
    (capBtn!.props!.onClick as () => void)();
    expect(find(injected[0].component(), (node) => node.props?.["data-dsh-workbench-drawer"] === "true")).toBeUndefined();
    // Opening drawer while top-left flips drawer below & left-aligned
    internals.store.set({ drawerOpen: true });
    const flippedTree = injected[0].component();
    const anchorEl = find(flippedTree, (node) => node.props?.["data-dsh-capsule-anchor"] === "true");
    expect(anchorEl?.props?.style).toMatchObject({ left: `${savedCapsule.x}px`, top: `${savedCapsule.y}px`, right: "auto", bottom: "auto" });
    const flippedDrawer = find(flippedTree, (node) => node.props?.["data-dsh-workbench-drawer"] === "true");
    expect(flippedDrawer?.props?.style).toMatchObject({ top: "calc(100% + 8px)", left: 0 });
  });
});

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Script, runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { PanelProvider, PartEnv, WorkbenchChassis } from "../../core/contracts.ts";
import {
  CURSOR_TTL_MS,
  CursorTracker,
  LiveDraftReducer,
  PreviewRegistry,
  previewRegistry,
  virtualCursorsPart,
} from "./index.ts";

const overlayPath = fileURLToPath(new URL("./client-overlay.js", import.meta.url));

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

const loadOverlay = () => {
  const source = readFileSync(overlayPath, "utf8");
  let registration: Registration | undefined;
  const window = {
    __ModuleLoader__: {
      load(value: Registration) {
        registration = value;
      },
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
    window,
    document: { querySelector: () => null },
    EventSource: FakeEventSource,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  new Script(source);
  runInNewContext(source, sandbox);
  if (!registration) throw new Error("client-overlay.js did not register with __ModuleLoader__");
  return { source, registration, urls, FakeEventSource, sandbox };
};

describe("client-overlay.js (real DSH module protocol)", () => {
  it("has no ESM syntax and registers id dsh-workbench-v2 through __ModuleLoader__", () => {
    const { source, registration } = loadOverlay();
    expect(source).not.toMatch(/^\s*(?:import|export)\b/m);
    expect(source).not.toContain("import(");
    expect(registration.id).toBe("dsh-workbench-v2");
    expect(typeof registration.factory).toBe("function");
    expect(source).toContain('inject: ["slots"]');
    expect(source).toContain('slots.inject("shell.overlay"');
    expect(source).toContain("var(--dsw-alias-bg-layer-2, #fff)");
    expect(source).toContain("var(--dsw-alias-label-primary, #1f2329)");
    expect(source).toContain("var(--dsw-alias-border-l2, rgba(0,0,0,0.12))");
    expect(source).toContain("var(--dsw-alias-label-link, #3370ff)");
    for (const label of ["原型沙盘", "蓝图与草稿本", "任务看板", "实时事件流", "实时干预", "⚙", "📌"]) {
      expect(source).toContain(label);
    }
  });

  it("safely applies without slots and injects a top-level pointer-events:none overlay", () => {
    const { registration, urls, FakeEventSource, sandbox } = loadOverlay();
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
    expect(typeof mod.apply).toBe("function");
    expect(mod.__internals).toBeTypeOf("object");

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
    expect(injected.map((i) => i.slot)).toEqual(["shell.overlay", "settings.section"]);
    expect(registered[0].meta.name).toBe("shell.overlay");
    expect(registered[1].meta.name).toBe("settings.section");
    expect(urls).toContain("/api/workbench-v2/events");

    const settingsTree = injected[1].component();
    expect(settingsTree.props?.["data-dsh-workbench-settings"]).toBe("true");

    const tree = injected[0].component();
    expect(tree.props?.style).toMatchObject({ position: "fixed", inset: 0, pointerEvents: "none" });
    const capsule = find(tree, (node) => node.props?.["data-dsh-workbench-capsule"] === "true");
    expect(capsule).toBeDefined();
    expect(capsule?.props?.style).toMatchObject({ pointerEvents: "auto", opacity: 0.82 });
    expect(capsule?.children).toContain("🧰 工作台");

    const internals = mod.__internals as { store: { get: () => { pressure: number } } };
    expect(internals.store.get().pressure).toBe(0.42);

    FakeEventSource.last?.onmessage?.({
      data: JSON.stringify({
        event: "agent.cursor",
        agentId: "qa-1",
        roleName: "QA 验收代理",
        anchorId: "board",
        action: "review",
        color: "#f53f3f",
      }),
    });
    const cursorState = (mod.__internals as { store: { get: () => { cursors: Record<string, { roleName: string }> } } }).store.get();
    expect(cursorState.cursors["qa-1"].roleName).toBe("QA 验收代理");

    const expanded = (mod.__internals as { store: { set: (patch: Record<string, unknown>) => void } }).store;
    expanded.set({ open: true });
    const expandedTree = injected[0].component();
    expect(find(expandedTree, (node) => node.props?.["data-dsh-workbench-capsule"] === "true")).toBeDefined();
    expect(find(expandedTree, (node) => node.props?.["data-dsh-workbench-panel"] === "true")).toBeDefined();
    expect(find(expandedTree, (node) => node.type === "svg")).toBeDefined();
    expect(find(expandedTree, (node) => node.type === "input")).toBeDefined();
    expect(sandbox.window).toBeDefined();
  });
});

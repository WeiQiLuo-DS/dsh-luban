import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Script, runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { PanelProvider, PartEnv, WorkbenchChassis } from "../../core/contracts.ts";
import { computeClientBundleHash } from "../../core/client-bundle.ts";
import { bundleClientSource, clientBundleArtifact, readBundleHash } from "./client/bundle.mjs";
import {
  CURSOR_TTL_MS,
  CursorTracker,
  LiveDraftReducer,
  virtualCursorsPart,
} from "./index.ts";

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
  it("subscribes to both backend event streams without registering a renderer-less panel", () => {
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
    expect(panels).toHaveLength(0);
    expect(virtualCursorsPart).toMatchObject({ id: "virtual-cursors", standalone: true });

    handlers.get("agent.cursor")!({
      agentId: "worker-1",
      roleName: "执行代理",
      anchorId: "ticket-form",
      action: "type",
    });
    handlers.get("ticket.draft.field")!({ ticketId: "T-0001", field: "title", value: "Token auth" });
    const changes = emitted.filter((entry) => entry.event === "virtual-cursors.changed");
    expect(changes).toHaveLength(2);
    const last = changes[1].payload as {
      cursors: Array<{ anchorId: string }>;
      drafts: Record<string, { fields: Record<string, string> }>;
    };
    expect(last.cursors[0].anchorId).toBe("ticket-form");
    expect(last.drafts["T-0001"].fields.title).toBe("Token auth");

    controller.abort();
    expect(handlers.size).toBe(0);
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

/** Shape of one `clientBridge.targets` entry contributed by parts/client-bridge. */
type BridgeTargetFixture = {
  id: string;
  name: string;
  actor: string;
  detected: boolean;
  skillDir: string;
  status: "linked" | "unlinked" | "modified";
  managed: boolean;
  version?: number;
  files: { skill: boolean; script: boolean };
  extras: string[];
  reason: string;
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
      workspaceDir?: string;
      sessionId?: string;
      pressure: number;
      zTop?: number;
      panels: Record<string, { pinned: boolean; z?: number; maximized?: boolean; rect: { x: number; y: number; w: number; h: number } }>;
      cursors: Record<string, {
        roleName: string; color: string; anchorId?: string; badgeNo?: string; roleId?: string;
        action?: string; phase?: string; intent?: string; click?: boolean; seenAt?: number;
        selector?: string; x?: number; y?: number; ticketId?: string | null; nodeId?: string | null;
      }>;
      cursorPop?: { agentId: string; ticketId?: string; nodeId?: string; text?: string } | null;
      selectedPreviewId?: string | null;
      previewMode?: string;
      previews?: { currentVersionId: string | null; approvedVersionId?: string | null; versions?: Array<{ versionId: string }> };
      activeDockId?: string | null;
      dockSplit?: boolean;
      capsulePos?: { x: number; y: number; anchorX?: string; anchorY?: string; dx?: number; dy?: number; vw?: number; vh?: number } | null;
      miniTicket?: { maximized?: boolean; resizing?: boolean; pos?: { x: number; y: number }; size?: { w: number; h: number } | null; prevSize?: { w: number; h: number } | null } | null;
      remoteCommander?: { enabled?: boolean; webhookUrl?: string; [k: string]: unknown } | null;
      remoteWebhookDraft?: string;
      remoteDevOpen?: boolean;
      remoteQrUrl?: string;
      companionHostDraft?: string;
      companionCodeDraft?: string;
      companionPairError?: string;
      toast?: { id?: number; text?: string } | null;
      events: unknown[];
      coordinatorOnline?: boolean;
      autoJumpCoordinator?: boolean;
      drawerOpen?: boolean;
      notice?: string;
      roles?: unknown[];
      showRoleWorkshop?: boolean;
      showRoleForm?: boolean;
      roleForm?: Record<string, string>;
      coordinatorSessionId?: string;
      mobileCompanion?: Record<string, unknown> | null;
      clientBridge?: { targets: BridgeTargetFixture[]; wakePrompt: string };
      manualOpen?: boolean;
      manualData?: { sections?: Array<{ id: string; title: string; summary: string; steps: string[] }>; markdown?: string } | null;
      manualLoading?: boolean;
      manualError?: string | null;
      customSkillDir?: string;
      bridgeBusy?: string;
      bridgeCardOpen?: boolean;
      roleChatTarget?: unknown;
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
  loadState: () => void;
  loadParts: () => void;
  subscribeSessions: (ctx: Record<string, unknown>) => void;
  setRoleFormField: (field: string, value: string) => void;
  submitRoleForm: () => Promise<unknown>;
  deleteRole: (roleId: string) => Promise<unknown>;
  toggleRoleWorkshop: () => void;
  roleWorkshopCard: (state: Record<string, unknown>) => VNode;
  toggleMaximizePanel: (id: string) => void;
  syncViewport: () => void;
  dockRect: (slotIdx: number, slotTotal: number, customW?: number) => { x: number; y: number; w: number; h: number };
  dockedPanelIds: (state: Record<string, unknown>) => string[];
  selectDockTab: (id: string) => void;
  toggleDockCollapse: (force?: boolean) => void;
  toggleDockSplit: () => void;
  undockPanel: (id: string) => void;
  redockPanel: (id: string) => void;
  buildFleetModel: (state: Record<string, unknown>, rect?: { w: number; h: number }) => Record<string, unknown>;
  runFleetDemo: () => void;
  stopFleetDemo: () => void;
  maximizedRect: () => { x: number; y: number; w: number; h: number };
  resolveCapsulePos: (pos: Record<string, unknown> | null) => { x: number; y: number } | null;
  clampCapsulePos: (pos: { x: number; y: number }) => { x: number; y: number };
  attachRuntimeListeners: () => void;
  anchorCapsulePos: (pos: { x: number; y: number }) => Record<string, number | string>;
  saveCapsulePos: (pos: { x: number; y: number } | null) => Record<string, number | string> | null;
  ensureStyle: () => void;
  anchorPoint: (id: string) => { x: number; y: number } | null;
  resolveCursorTarget: (cursor: Record<string, unknown>) => {
    x: number; y: number; left: number; top: number; w: number; h: number; source: string;
  } | null;
  applyCursorFlocking: (pairs: Array<{ c: Record<string, unknown>; p: Record<string, unknown> }>) => Array<{ c: Record<string, unknown>; p: Record<string, unknown> }>;
  applySurface: (payload: Record<string, unknown>) => void;
  applySurfaceFocus: (payload: Record<string, unknown>) => void;
  safeLinkHref: (raw: string) => string;
  humanizeEventText: (ev: Record<string, unknown>) => string;
  cursorPresence: (state: Record<string, unknown>) => { total: number; rendered: number; hidden: number; colors: string[] };
  cursorLayer: (state: Record<string, unknown>) => VNode | null;
  capsulePresence: (state: Record<string, unknown>) => VNode | null;
  reloadStrip: (state: Record<string, unknown>) => VNode | null;
  applyReloadStatus: (raw: Record<string, unknown>) => unknown;
  reportReloadActivity: () => void;
  cancelSilentRestart: () => void;
  restartNow: () => void;
  humanizeCursorIntent: (action: string, intent?: string) => string;
  humanizeCursorPhase: (phase: string) => string;
  roleThemeColor: (roleId?: string, roleName?: string) => string;
  toggleCursorPop: (cursor: Record<string, unknown>) => void;
  closeCursorPop: () => void;
  submitCursorPop: (cursor: Record<string, unknown>) => void;
  cursorPoint: (payload: Record<string, unknown>) => Promise<unknown>;
  disconnectEvents: () => void;
  CLIENT_BUNDLE_HASH: string;
  disposeRuntime: () => boolean;
  hydrateFromHotSwap: (snapshot: Record<string, unknown> | null, prevHostCtx?: unknown) => boolean;
  needsHotSwap: (hash: string) => boolean;
  requestHotSwap: (hash: string) => Promise<boolean>;
  readUserActivityAt: () => number;
  loadedHashNow: () => string;
  setLoadedHash: (hash: string) => string;
  hotSwapState: { busy: boolean; attempted: Record<string, boolean>; lastError: string; lastSwappedAt: number; loadedHash: string };
  toggleInlinePreview: (secKey: string) => void;
  setHostContext: (ctx: Record<string, unknown>) => void;
  toggleAutoJumpCoordinator: (force?: boolean) => boolean;
  jumpToCoordinator: (opts?: Record<string, unknown>) => void;
  clearTransientSurfaces: () => void;
  maybeAutoJumpCoordinator: () => void;
  approvePreview: (versionId: string) => void;
  resolveQuestion: (questionId: string, answer: string) => void;
  resolvePreviewItem: (
    state: { previews?: { versions?: Array<{ versionId: string; filePath?: string; label?: string }> } },
    verId: string,
  ) => { versionId: string; filePath: string; label: string };
};

/** Date shim backed by an injected clock, so `Date.now()` inside the vm follows the fake timers. */
const makeFakeDate = (nowFn: () => number) => {
  const fake = function (...args: unknown[]) {
    if (args.length === 0) return new Date(nowFn());
    return new (Date as unknown as new (...values: unknown[]) => Date)(...args);
  } as unknown as DateConstructor & (() => Date);
  fake.now = () => nowFn();
  fake.parse = Date.parse;
  fake.UTC = Date.UTC;
  return fake;
};

const loadOverlay = (options: {
  statePayload?: unknown;
  existingStyle?: { id: string; textContent: string };
  fetchImpl?: (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => Promise<unknown>;
  initialStorage?: Record<string, string>;
  dom?: {
    querySelector?: (selector: string) => unknown;
    querySelectorAll?: (selector: string) => unknown[];
  };
  /** Controllable wall clock for TTL tests; defaults to the real Date. */
  now?: () => number;
  /** Controllable timers so the single TTL sweep can be advanced deterministically. */
  timers?: {
    setTimeout?: (fn: () => void, ms?: number) => unknown;
    clearTimeout?: (id: unknown) => void;
  };
  locationOrigin?: string;
  clipboard?: { writeText: (text: string) => Promise<void> };
} = {}) => {
  const source = bundleClientSource();
  const fetchCalls: Array<{ url: string; method: string; body?: string; headers?: Record<string, string> }> = [];
  let registration: Registration | undefined;
  const storage = new Map<string, string>();
  if (options.initialStorage) {
    for (const key of Object.keys(options.initialStorage)) storage.set(key, options.initialStorage[key]);
  }
  const listeners: Record<string, Array<(payload: unknown) => void>> = {};
  const windowObj: Record<string, unknown> = {
    innerWidth: 1440,
    innerHeight: 900,
    location: options.locationOrigin ? { origin: options.locationOrigin } : undefined,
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
    close = vi.fn();
    constructor(url: string) {
      urls.push(url);
      FakeEventSource.last = this;
    }
  }
  const appendedStyles: Array<{ id: string; textContent: string }> = [];
  const docObj = {
    head: {
      appendChild: (tag: { id: string; textContent: string }) => {
        appendedStyles.push(tag);
      },
    },
    getElementById: (id: string) => {
      if (id === "dsh-workbench-v2-style" && options.existingStyle) return options.existingStyle;
      return appendedStyles.find((s) => s.id === id) ?? null;
    },
    createElement: (tag: string) => ({ tagName: tag.toUpperCase(), id: "", textContent: "" }),
    querySelector: options.dom?.querySelector ?? (() => null),
    querySelectorAll: options.dom?.querySelectorAll ?? (() => [] as unknown[]),
  };
  const setIntervalCalls: number[] = [];
  const sandboxDate = options.now ? makeFakeDate(options.now) : Date;
  const sandbox: Record<string, unknown> = {
    window: windowObj,
    document: docObj,
    navigator: options.clipboard ? { clipboard: options.clipboard } : undefined,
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
    Date: sandboxDate,
    setTimeout: (options.timers?.setTimeout ?? (() => 0)) as unknown as typeof setTimeout,
    clearTimeout: (options.timers?.clearTimeout ?? (() => undefined)) as unknown as typeof clearTimeout,
    setInterval: ((_fn: unknown, ms: number) => {
      setIntervalCalls.push(ms);
      return 0;
    }) as unknown as typeof setInterval,
    clearInterval: (() => undefined) as unknown as typeof clearInterval,
    fetch: options.statePayload === undefined && !options.fetchImpl
      ? undefined
      : (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => {
        fetchCalls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body, headers: init?.headers });
        if (options.fetchImpl) return options.fetchImpl(String(url), init) as Promise<unknown>;
        return Promise.resolve({ ok: true, json: () => Promise.resolve(options.statePayload) });
      },
  };
  new Script(source);
  runInNewContext(source, sandbox);
  if (!registration) throw new Error("client bundle did not register with __ModuleLoader__");
  return { source, registration, urls, FakeEventSource, storage, listeners, setIntervalCalls, windowObj, appendedStyles, fetchCalls };
};

describe("feedback → back-to-coordinator jump (T-0005)", () => {
  it("defaults the auto-jump switch off, persists an explicit toggle, and keeps it across reloads", () => {
    const first = mountOverlay();
    expect(first.internals.store.get().autoJumpCoordinator).toBe(false);
    expect(first.internals.toggleAutoJumpCoordinator()).toBe(true);
    expect(first.storage.get("dsh-workbench-v2.autoJump.v1")).toBe("true");
    expect(first.internals.store.get().autoJumpCoordinator).toBe(true);
    expect(first.internals.toggleAutoJumpCoordinator(false)).toBe(false);
    expect(first.storage.get("dsh-workbench-v2.autoJump.v1")).toBe("false");

    first.storage.set("dsh-workbench-v2.autoJump.v1", "true");
    const reloaded = mountOverlay({ initialStorage: { "dsh-workbench-v2.autoJump.v1": "true" } });
    expect(reloaded.internals.store.get().autoJumpCoordinator).toBe(true);
  });

  it("clears occluding surfaces but keeps pinned windows, then switches the built-in session", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const opened: string[] = [];
    const loaded = mountOverlay({
      fetchImpl: (url) => {
        calls.push({ url, method: "POST" });
        if (url.includes("/jump-coordinator")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, mode: "internal", coordinatorSessionId: "sess-42", activated: true }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) });
      },
    });
    const { internals, storage } = loaded;
    internals.setHostContext({
      get: (name: string) => (name === "sessions" ? { setActiveSession: (id: string) => opened.push(id) } : undefined),
    });
    internals.store.set({
      drawerOpen: true,
      panels: {
        "task-board": { rect: { x: 10, y: 60, w: 300, h: 300 }, pinned: false, z: 1, auto: false, origin: "user" },
        blueprint: { rect: { x: 400, y: 60, w: 300, h: 300 }, pinned: true, z: 2, auto: false, origin: "user" },
      },
      miniTicket: { ticketId: "T-0005", tab: "feed", loading: false, data: {}, error: null, pos: { x: 200, y: 120 } },
    });

    internals.jumpToCoordinator({ fromAuto: false });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // transient surfaces went away, the 📌 pinned panel stayed
    expect(Object.keys(internals.store.get().panels)).toEqual(["blueprint"]);
    expect(internals.store.get().miniTicket).toBeNull();
    expect(internals.store.get().drawerOpen).toBe(false);
    expect(calls.some((c) => c.url.includes("/jump-coordinator"))).toBe(true);
    expect(opened).toEqual(["sess-42"]);
    expect(String(internals.store.get().notice || "")).toContain("主控");
    expect(storage).toBeDefined();
  });

  it("reports unbound honestly and auto-jumps after a feedback success only when enabled", async () => {
    const jumpCalls: string[] = [];
    const { internals } = mountOverlay({
      fetchImpl: (url) => {
        if (url.includes("/jump-coordinator")) {
          jumpCalls.push(url);
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, mode: "unbound", coordinatorSessionId: null, activated: false }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, data: {} }) });
      },
    });

    internals.jumpToCoordinator({ fromAuto: false });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(jumpCalls).toHaveLength(1);
    expect(String(internals.store.get().notice || "")).toContain("绑定");

    // switch off → no jump after feedback
    internals.toggleAutoJumpCoordinator(false);
    internals.approvePreview("v1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(jumpCalls).toHaveLength(1);

    // switch on → the same feedback success now jumps
    internals.toggleAutoJumpCoordinator(true);
    internals.resolveQuestion("Q-1", "JWT");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(jumpCalls.length).toBeGreaterThan(1);
  });
});

describe("client/index.js bundle (real DSH module protocol + floating-panel UX)", () => {
  it("ships zero ESM syntax, registers both native slots, and never renders the old four-grid modal", () => {
    const { source, registration, urls, FakeEventSource, storage, listeners, setIntervalCalls } = loadOverlay();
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
      "⚙ 设置与零件", "存布局", "还原", "全收起", "📌", "🦾 外骨骼",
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
    expect(textOf(settingsTree)).toContain("DSH 外骨骼工作台（dsh-exoskeleton · 可拆装多代理底板）");
    // 减法对齐: no prominent bind button in the settings page; only a status line by default.
    expect(textOf(settingsTree)).toContain("主控：尚未绑定");
    expect(find(settingsTree, (node) => node.props?.["data-bind-switch-back"] === "true")).toBeUndefined();
    expect(find(settingsTree, (node) => node.props?.["data-max-concurrent-workers"] === "true")).toBeDefined();
    expect(find(settingsTree, (node) => node.props?.["data-refresh-models"] === "true")).toBeDefined();
    expect(setIntervalCalls).toEqual([]);

    const tree = injected[0].component();
    expect(tree.props?.style).toMatchObject({ position: "fixed", top: 0, left: 0, width: 0, height: 0, overflow: "visible", pointerEvents: "none", zIndex: 850 });
    const capsule = find(tree, (node) => node.props?.["data-dsh-workbench-capsule"] === "true");
    expect(capsule).toBeDefined();
    expect(capsule?.props?.style).toMatchObject({ pointerEvents: "auto", opacity: 0.82 });
    expect(textOf(capsule)).toContain("🦾 外骨骼");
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

    // Second tile -> merges into the non-occluding Right-Side Studio Dock (active tab visible, background hidden).
    const tiles2 = collect(injected[0].component(), (node) => typeof node.props?.["data-dsh-tile"] === "string");
    (tiles2[2].props!.onClick as () => void)();
    const twoTree = injected[0].component();
    panels = collect(twoTree, (node) => node.props?.["data-dsh-workbench-panel"] === "true");
    expect(panels).toHaveLength(2);
    expect(panels.map((panel) => panel.props?.["data-dsh-panel-id"]).sort()).toEqual(["blueprint", "task-board"]);
    const bpInDock = find(twoTree, (node) => node.props?.["data-dsh-panel-id"] === "blueprint");
    const tbInDock = find(twoTree, (node) => node.props?.["data-dsh-panel-id"] === "task-board");
    expect(bpInDock?.props?.["data-docked"]).toBe("true");
    expect(bpInDock?.props?.["data-dock-hidden"]).toBe("true");
    expect(tbInDock?.props?.["data-docked"]).toBe("true");
    expect(tbInDock?.props?.["data-dock-hidden"]).toBe("false");
    const dockWinRect = rectOf(tbInDock);
    expect(dockWinRect.x).toBeGreaterThan(1440 / 2); // never occludes the left/center chat column
    expect(Math.round(dockWinRect.x + dockWinRect.w)).toBe(1440 - 14); // hugs the right viewport margin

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
    expect(textOf(settingsPanel)).toContain("角色模型分工");
    internals.closePanel("workbench.settings");

    // Virtual cursor: this harness has no resolvable DOM target, so the old ghost arrow at (24,24)
    // must be gone — and the capsule honestly reports the hidden presence instead.
    FakeEventSource.last?.onmessage?.({
      data: JSON.stringify({
        event: "agent.cursor", agentId: "qa-1", roleName: "QA 验收代理", roleId: "qa.blackbox",
        anchorId: "board", action: "review", color: "#f53f3f",
      }),
    });
    const cursorTree = injected[0].component();
    expect(find(cursorTree, (node) => node.props?.["data-cursor-agent"] === "qa-1")).toBeUndefined();
    expect(find(cursorTree, (node) => node.props?.["data-cursor-layer"] === "true")).toBeUndefined();
    expect(find(cursorTree, (node) => node.props?.["data-dsh-presence"] === "true")).toBeDefined();
    expect(internals.store.get().cursors["qa-1"].color).toBe("#f53f3f");
    expect(internals.store.get().cursors["qa-1"].anchorId).toBe("board");

    // Agent-presented panel arrives through surface.changed: docks cleanly on the right lane by default
    // (never scattering over mid-screen), while carrying the "临时呈递" tag; undocked:true honors exact rect.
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
    expect(streamPanel?.props?.["data-docked"]).toBe("true");
    expect(textOf(streamPanel)).toContain("临时呈递");
    expect(Math.round(rectOf(streamPanel).x + rectOf(streamPanel).w)).toBe(1440 - 14);

    // Explicitly undocked server payload honors the supplied free rect.
    internals.closeAllPanels();
    FakeEventSource.last?.onmessage?.({
      data: JSON.stringify({
        event: "surface.changed",
        undocked: true,
        panels: [{ panelId: "activity-stream", pinned: false, rect: { x: 1010, y: 600, w: 380, h: 260 }, zIndex: 7 }],
        cursors: {},
        liveDraft: null,
      }),
    });
    const undockedTree = injected[0].component();
    expect(rectOf(find(undockedTree, (node) => node.props?.["data-dsh-panel-id"] === "activity-stream"))).toEqual({ x: 1010, y: 600, w: 380, h: 260 });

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
        versions: [{ versionId: "v1", filePath: ".workbench/preview/v1.html", label: "初版沙盘", registeredAt: new Date().toISOString() }],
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
    expect(find(dataTree, (node) => node.type === "iframe" && String(node.props?.src).includes("/api/workbench-v2/preview/v1/"))).toBeDefined();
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

    // Disabled virtual-cursors part hides cursor overlay; >8 tickets render without truncation; columns use 待派/施工中/待验/已完成
    internals.store.set({
      parts: [{ id: "virtual-cursors", status: "disabled" }],
      tickets: Array.from({ length: 10 }, (_, idx) => ({
        ticketId: `T-${String(idx + 1).padStart(4, "0")}`,
        title: `Task ${idx + 1}`,
        column: "backlog",
      })),
    });
    const disabledCursorTree = injected[0].component();
    expect(find(disabledCursorTree, (node) => node.props?.["data-cursor-layer"] === "true")).toBeUndefined();
    expect(textOf(disabledCursorTree)).toContain("待派 (10)");
    expect(textOf(disabledCursorTree)).toContain("施工中 (0)");
    expect(textOf(disabledCursorTree)).toContain("待验 (0)");
    expect(textOf(disabledCursorTree)).toContain("已完成 (0)");
    expect(textOf(disabledCursorTree)).toContain("T-0010");

    // Stage B UI: floating TicketMiniWindow (4 tabs + prefixed append), preview approve/compare, held release, pending questions.
    // T-0005 sanctions *switching back* to the coordinator session, but creating sessions stays forbidden.
    expect(source).toContain("setActiveSession");
    expect(source).not.toContain("createSession");
    expect(source).not.toContain("startNewSession");
    expect(source).not.toContain("dsh-client-ui-workspace");
    internals.store.set({
      previews: {
        currentVersionId: "v1",
        approvedVersionId: null,
        versions: [
          { versionId: "v1", filePath: ".workbench/preview/v1/index.html", label: "初版" },
          { versionId: "v2", filePath: ".workbench/preview/v2/index.html", label: "次版" },
        ],
      },
      previewMode: "compare",
      questions: [{ questionId: "Q-1", topic: "auth", question: "Cookie or JWT?", options: ["Cookie", "JWT"] }],
      tickets: [
        { ticketId: "T-0001", title: "Held Task", column: "backlog", held: true },
        { ticketId: "T-0002", title: "Dep Task", column: "backlog", unmetDeps: ["T-0001"] },
      ],
      miniTicket: {
        ticketId: "T-0001",
        tab: "feed",
        loading: false,
        data: { ticketId: "T-0001", column: "backlog", meta: { slotId: "slot-1" }, timeline: [], liveFeed: [] },
        error: null,
        prefix: "紧急纠偏",
        customPrefix: "",
        note: "加上超时重试",
        sending: false,
        pos: { x: 200, y: 120 },
      },
    });
    const stageBTree = injected[0].component();
    expect(find(stageBTree, (n) => n.props?.["data-dsh-ticket-mini"] === "true")).toBeDefined();
    expect(find(stageBTree, (n) => n.props?.["data-approve-preview"] === "true")).toBeDefined();
    expect(find(stageBTree, (n) => n.props?.["data-preview-compare"] === "true")).toBeDefined();
    expect(find(stageBTree, (n) => n.props?.["data-release-all"] === "true")).toBeDefined();
    expect(find(stageBTree, (n) => n.props?.["data-questions-bar"] === "true")).toBeDefined();
    const stageBText = textOf(stageBTree);
    expect(stageBText).toContain("实时动态");
    expect(stageBText).toContain("工单正文");
    expect(stageBText).toContain("紧急纠偏");
    expect(stageBText).toContain("▶ 全部开闸 (1)");
    expect(stageBText).toContain("⏳ 等 T-0001");
    expect(stageBText).toContain("Cookie or JWT?");
  });
});

describe("in-place 0.1s bundle hot swap (T-0011)", () => {
  const swapHarness = () => {
    const artifact = clientBundleArtifact();
    const nextHash = "ffffffffffff";
    const nextSource = artifact.source.replace(
      /var CLIENT_BUNDLE_HASH = "[0-9a-f]{12}";/,
      `var CLIENT_BUNDLE_HASH = "${nextHash}";`,
    );
    expect(nextSource).not.toBe(artifact.source);
    const staleStyle = { id: "dsh-workbench-v2-style", textContent: "" };
    const loaded = mountOverlay({
      existingStyle: staleStyle,
      fetchImpl: ((url: string) => {
        if (url.includes("/client-bundle.js")) {
          return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(nextSource) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ workspaceDir: "/ws-hot" }), text: () => Promise.resolve("") });
      }) as never,
    });
    return { loaded, artifact, nextHash, staleStyle };
  };

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("carries a hash that matches its own source and exposes the hot-swap controls", () => {
    const artifact = clientBundleArtifact();
    expect(artifact.hash).toMatch(/^[0-9a-f]{12}$/);
    expect(readBundleHash(artifact.source)).toBe(artifact.hash);
    expect(artifact.source).toContain(`var CLIENT_BUNDLE_HASH = "${artifact.hash}";`);
    // Build and backend must agree byte-for-byte: same normalization, same digest.
    expect(computeClientBundleHash(artifact.source)).toBe(artifact.hash);
    const lfSource = artifact.source.replace(/\r\n/g, "\n");
    expect(computeClientBundleHash(lfSource.replace(/\n/g, "\r\n"))).toBe(artifact.hash);
    expect(computeClientBundleHash(`${artifact.source}\n// hand edit`)).not.toBe(artifact.hash);

    const { loaded } = swapHarness();
    const internals = loaded.internals;
    expect(internals.CLIENT_BUNDLE_HASH).toBe(artifact.hash);
    expect(typeof internals.disposeRuntime).toBe("function");
    expect(typeof internals.hydrateFromHotSwap).toBe("function");
    // the running bundle never swaps to itself
    expect(internals.needsHotSwap(artifact.hash)).toBe(false);
    expect(internals.needsHotSwap("")).toBe(false);
    expect(internals.loadedHashNow()).toBe(artifact.hash);
  });

  it("adopts the server hash on swap, so a stale embedded constant cannot loop", async () => {
    const artifact = clientBundleArtifact();
    const serverHash = "beefcafebabe";
    expect(serverHash).not.toBe(artifact.hash);
    const fetchCalls: string[] = [];
    // The served file still declares the OLD constant, exactly like a hand-edited (unrebuilt) artifact.
    const loaded = mountOverlay({
      fetchImpl: ((url: string) => {
        fetchCalls.push(url);
        if (url.includes("/client-bundle.js")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            headers: { get: (name: string) => (name.toLowerCase() === "x-workbench-client-hash" ? serverHash : null) },
            text: () => Promise.resolve(artifact.source),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ workspaceDir: "/ws-stale", clientBundleHash: serverHash }),
          text: () => Promise.resolve(""),
        });
      }) as never,
    });
    const internals = loaded.internals;

    // /state says the page is stale -> it fetches and swaps itself.
    internals.loadState();
    await flush();
    await flush();

    const live = (loaded.windowObj as Record<string, any>).__DSH_WB_LIVE_RUNTIME__;
    expect(live.hash).toBe(artifact.hash); // the served file's own constant is stale…
    expect(internals.loadedHashNow()).toBe(serverHash); // …but the server hash is what we run
    expect(loaded.windowObj.__DSH_WB_LOADED_HASH__).toBe(serverHash);
    expect(internals.needsHotSwap(serverHash)).toBe(false);
    const bundleFetches = () => fetchCalls.filter((url) => url.includes("/client-bundle.js")).length;
    expect(bundleFetches()).toBe(1);

    // A further /state refresh with the same hash must not fetch or swap again.
    internals.loadState();
    await flush();
    await flush();
    expect(bundleFetches()).toBe(1);
    expect((loaded.windowObj as Record<string, any>).__DSH_WB_LIVE_RUNTIME__).toBe(live);
  });

  it("swaps on a real SSE client.reload: old dispose runs, panels survive, style refreshes, SSE reconnects", async () => {
    const { loaded, nextHash, staleStyle } = swapHarness();
    const internals = loaded.internals;
    internals.openPanel("blueprint", { pinned: true });
    const rect = internals.store.get().panels.blueprint.rect;
    internals.store.set({ drawerOpen: true, selectedPreviewId: "v1" });

    const live = (loaded.windowObj as Record<string, any>).__DSH_WB_LIVE_RUNTIME__;
    expect(live.hash).toBe(internals.CLIENT_BUNDLE_HASH);
    // Wrap the real teardown instead of replacing it: the swap must both call it and let it work.
    const realDispose = live.disposeRuntime;
    const disposeSpy = vi.fn(() => realDispose());
    live.disposeRuntime = disposeSpy;
    const oldEvents = loaded.FakeEventSource.last!;
    const urlsBefore = loaded.urls.length;

    // Simulate a rebuild landing on disk: the backend broadcasts, the page self-heals.
    staleStyle.textContent = "/* stale css */";
    loaded.FakeEventSource.last!.onmessage!({
      data: JSON.stringify({ event: "client.reload", clientBundleHash: nextHash, at: new Date().toISOString() }),
    });
    await flush();
    await flush();

    expect(disposeSpy).toHaveBeenCalledTimes(1);
    const next = (loaded.windowObj as Record<string, any>).__DSH_WB_LIVE_RUNTIME__;
    expect(next).not.toBe(live);
    expect(next.hash).toBe(nextHash);
    // open windows, draft state and preview selection are inherited instead of closed or lost
    expect(next.store.get().panels.blueprint.rect).toEqual(rect);
    expect(next.store.get().panels.blueprint.pinned).toBe(true);
    expect(next.store.get().drawerOpen).toBe(true);
    expect(next.store.get().selectedPreviewId).toBe("v1");
    // stylesheet refreshed in place, old stream closed, new stream opened
    expect(staleStyle.textContent).toContain(".dsh-wb-root{");
    expect(oldEvents.close).toHaveBeenCalled();
    expect(loaded.urls.length).toBeGreaterThan(urlsBefore);
    expect(loaded.fetchCalls.some((call) => call.url.includes("/client-bundle.js?v="))).toBe(true);

    // the stable slot component now renders the new generation through the same tree
    const tree = loaded.tree();
    expect(find(tree, (node) => node.props?.["data-dsh-workbench-panel"] === "true")).toBeDefined();
    expect(internals.hotSwapState.lastSwappedAt).toBeGreaterThan(0);

    // one hash is swapped at most once: a repeated broadcast cannot loop
    expect(internals.needsHotSwap(nextHash)).toBe(false);
    expect((loaded.windowObj as Record<string, any>).__DSH_WB_PENDING_RUNTIME__).toBeNull();
  });

  it("falls back to /state staleness and keeps the old UI when the fetch fails honestly", async () => {
    const artifact = clientBundleArtifact();
    const stateHash = "deadbeefcafe";
    const loaded = mountOverlay({
      fetchImpl: ((url: string) => {
        if (url.includes("/client-bundle.js")) {
          return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve("") });
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ workspaceDir: "/ws", clientBundleHash: stateHash }),
          text: () => Promise.resolve(""),
        });
      }) as never,
    });
    const before = (loaded.windowObj as Record<string, any>).__DSH_WB_LIVE_RUNTIME__;

    loaded.internals.loadState();
    await flush();
    await flush();

    const after = (loaded.windowObj as Record<string, any>).__DSH_WB_LIVE_RUNTIME__;
    expect(after).toBe(before);
    expect(after.hash).toBe(artifact.hash);
    expect(loaded.fetchCalls.some((call) => call.url.includes("/client-bundle.js?v=" + stateHash))).toBe(true);
    expect(String(loaded.internals.store.get().notice || "")).toContain("热更新失败");
    // a transient failure is retried once, then the same hash is given up on instead of spinning
    expect(loaded.internals.needsHotSwap(stateHash)).toBe(true);
    loaded.internals.loadState();
    await flush();
    await flush();
    expect(loaded.internals.needsHotSwap(stateHash)).toBe(false);
    expect(
      loaded.fetchCalls.filter((call) => call.url.includes("/client-bundle.js?v=" + stateHash)),
    ).toHaveLength(2);
  });

  it("keeps an open blueprint note draft across the swap and the following loadState repaint", async () => {
    const { loaded, nextHash } = swapHarness();
    const internals = loaded.internals;
    internals.store.set({
      blueprint: {
        version: 2,
        updatedAt: "",
        title: "返工回归",
        overview: "",
        principles: [],
        previewVersionId: "",
        nodes: [{ id: "node-1", title: "热换芯节点", summary: "批注输入框归属本节" }],
        scratchpad: [],
      },
      openNoteSectionId: "node-1",
      noteDrafts: { "node-1": "HOTSWAP_DRAFT" },
      collapsedSections: { "node-2": true },
      openDraftPopoverId: "node-1",
      boardGroupBy: "node",
    });
    internals.openPanel("blueprint", { pinned: true });

    const inputOf = () => find(loaded.tree(), (node) => node.props?.["data-bp-note-input"] === "node-1");
    expect(inputOf()?.props?.value).toBe("HOTSWAP_DRAFT");

    loaded.FakeEventSource.last!.onmessage!({
      data: JSON.stringify({ event: "client.reload", clientBundleHash: nextHash }),
    });
    await flush();
    await flush();

    const live = (loaded.windowObj as Record<string, any>).__DSH_WB_LIVE_RUNTIME__;
    expect(live.hash).toBe(nextHash);
    // Every user-visible input/expansion key must survive the swap itself…
    expect(live.store.get().openNoteSectionId).toBe("node-1");
    expect(live.store.get().noteDrafts).toEqual({ "node-1": "HOTSWAP_DRAFT" });
    expect(live.store.get().collapsedSections).toEqual({ "node-2": true });
    expect(live.store.get().openDraftPopoverId).toBe("node-1");
    expect(live.store.get().boardGroupBy).toBe("node");
    // …and a stale transient lock must NOT be carried into the new instance.
    expect(live.store.get().busyId).toBeNull();
    expect(inputOf()?.props?.value).toBe("HOTSWAP_DRAFT");

    // The next poll used to repaint from an empty store and unmount the input: it must not.
    live.loadState();
    await flush();
    await flush();
    expect(inputOf()?.props?.value).toBe("HOTSWAP_DRAFT");

    live.loadState();
    await flush();
    await flush();
    const input = inputOf();
    expect(input).toBeDefined();
    expect(input?.props?.value).toBe("HOTSWAP_DRAFT");
    expect(live.store.get().openNoteSectionId).toBe("node-1");
  });

  it("records a throttled passive user-activity clock for the double-idle restart gate", () => {
    const { loaded } = swapHarness();
    const internals = loaded.internals;
    expect(internals.readUserActivityAt()).toBeGreaterThan(0);
    const first = internals.readUserActivityAt();
    loaded.listeners.keydown.forEach((fn) => fn({ key: "a" }));
    expect(internals.readUserActivityAt()).toBeGreaterThanOrEqual(first);
    expect(typeof (loaded.windowObj as Record<string, any>).__DSH_WB_LAST_USER_ACTIVITY_AT__).toBe("number");
  });
});

const mountOverlay = (options: Parameters<typeof loadOverlay>[0] = {}) => {
  const loaded = loadOverlay(options);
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
  const mod = loaded.registration.factory(() => React);
  const registered: Array<{ component: () => VNode }> = [];
  let overlay: (() => VNode) | null = null;
  const apply = mod.apply as (ctx: Record<string, unknown>) => unknown;
  apply({
    slots: {
      register(_meta: Record<string, unknown>, component: () => VNode) {
        registered.push({ component });
        return "mounted";
      },
      inject(slot: string, fn: () => unknown) {
        const out = typeof fn === "function" ? fn() : fn;
        const hit = registered[registered.length - 1];
        if (slot === "shell.overlay" && !overlay) overlay = hit ? hit.component : (fn as () => VNode);
        return out;
      },
    },
  });
  const root = overlay as (() => VNode) | null;
  if (!root) throw new Error("shell.overlay was never injected");
  return {
    ...loaded,
    internals: mod.__internals as unknown as Internals,
    tree: (): VNode => root(),
  };
};

describe("viewport polish: flex fill, one-click maximize, capsule edge anchoring, preview version sync", () => {
  it("geometry ships flex fill instead of the hard-coded 260px preview/column caps", () => {
    const { source } = loadOverlay();
    expect(source).toContain(".wb-preview-body{display:flex;flex-direction:column;flex:1;min-height:0;height:100%;gap:8px}");
    expect(source).toContain(".wb-preview-frame{width:100%;flex:1;min-height:220px;height:100%");
    expect(source).toContain(
      ".wb-compare-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;flex:1;min-height:220px;height:100%}",
    );
    expect(source).toContain(".wb-compare-cell{display:flex;flex-direction:column;gap:4px;flex:1;min-height:220px;height:100%}");
    expect(source).toContain(".wb-preview-img{flex:1;width:100%;height:100%;max-height:none");
    expect(source).toContain(".wb-board-body{display:flex;flex-direction:column;flex:1;min-height:0;height:100%;gap:8px}");
    expect(source).toContain(".wb-board{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:5px;flex:1;min-height:0;height:100%}");
    // no fixed 260px preview height and no board column cap survive
    expect(source).not.toContain("height:260px");
    expect(source).not.toContain("max-height:260px");
    expect(source).toMatch(/\.wb-col\{[^}]*flex:1;min-height:0/);
  });

  it("one-click maximize fills the viewport, restores prevRect, and yields to drag / double-click", () => {
    const { internals, tree, listeners } = mountOverlay();
    internals.openPanel("prototype-preview", { pinned: true });
    const panelOf = () => find(tree(), (node) => node.props?.["data-dsh-panel-id"] === "prototype-preview");
    const before = rectOf(panelOf()!);
    const maxBtn = () => find(tree(), (node) => node.props?.["data-dsh-maximize"] === "prototype-preview");

    expect(maxBtn()).toBeDefined();
    expect(maxBtn()?.props?.["data-maximized"]).toBe("false");
    expect(textOf(maxBtn())).toBe("⤢");
    (maxBtn()!.props!.onClick as () => void)();
    expect(rectOf(panelOf()!)).toEqual({ x: 16, y: 52, w: 1440 - 32, h: 900 - 68 });
    expect(panelOf()?.props?.["data-maximized"]).toBe("true");
    expect(textOf(maxBtn())).toBe("⤡");
    expect(internals.store.get().panels["prototype-preview"].maximized).toBe(true);

    (maxBtn()!.props!.onClick as () => void)();
    expect(rectOf(panelOf()!)).toEqual(before);
    expect(panelOf()?.props?.["data-maximized"]).toBe("false");

    // double-clicking the title bar is the same toggle
    const header = () => find(tree(), (node) => node.props?.["data-dsh-panel-drag"] === "prototype-preview");
    (header()!.props!.onDoubleClick as () => void)();
    expect(rectOf(panelOf()!)).toEqual({ x: 16, y: 52, w: 1440 - 32, h: 900 - 68 });
    (header()!.props!.onDoubleClick as () => void)();
    expect(rectOf(panelOf()!)).toEqual(before);

    // dragging a maximized window clears the flag instead of fighting the pointer
    (maxBtn()!.props!.onClick as () => void)();
    const stop = { preventDefault: () => undefined, stopPropagation: () => undefined };
    (header()!.props!.onPointerDown as (event: unknown) => void)({ clientX: 100, clientY: 100, target: null, ...stop });
    listeners.pointermove.forEach((fn) => fn({ clientX: 130, clientY: 120 }));
    listeners.pointerup.forEach((fn) => fn({}));
    expect(panelOf()?.props?.["data-maximized"]).toBe("false");
    expect(internals.store.get().panels["prototype-preview"].maximized).toBe(false);
    // it stays inside the viewport after the clamp, and is no longer the full-bleed rect
    const dragged = rectOf(panelOf()!);
    expect(dragged.x + dragged.w).toBeLessThanOrEqual(1440 - 12);
    expect(dragged.y + dragged.h).toBeLessThanOrEqual(900 - 16);
    expect(dragged).not.toEqual({ x: 16, y: 52, w: 1440 - 32, h: 900 - 68 });
  });

  it("gives the ticket mini-window its own one-click maximize without losing its drag position", () => {
    const { internals, tree } = mountOverlay();
    internals.store.set({
      miniTicket: {
        ticketId: "T-0002", tab: "feed", loading: false, data: {}, error: null,
        prefix: "用户追加", customPrefix: "", note: "", sending: false,
        pos: { x: 200, y: 120 }, maximized: false,
      },
    });
    const mini = () => find(tree(), (node) => node.props?.["data-dsh-ticket-mini"] === "true");
    const miniBtn = () => find(tree(), (node) => node.props?.["data-mini-maximize"] === "true");
    expect(mini()?.props?.["data-maximized"]).toBe("false");
    expect(miniBtn()).toBeDefined();
    expect(textOf(miniBtn())).toBe("⤢");

    (miniBtn()!.props!.onClick as () => void)();
    expect(mini()?.props?.["data-maximized"]).toBe("true");
    expect(mini()?.props?.style).toMatchObject({
      left: "16px", top: "52px",
      width: "calc(100vw - 32px)", height: "calc(100vh - 68px)", maxHeight: "none",
    });
    expect(textOf(miniBtn())).toBe("⤡");

    (miniBtn()!.props!.onClick as () => void)();
    expect(mini()?.props?.["data-maximized"]).toBe("false");
    expect(mini()?.props?.style).toMatchObject({ left: "200px", top: "120px" });
  });

  it("keeps the capsule on its nearest edge and stretches maximized panels when the viewport grows", () => {
    const { internals, tree, listeners, storage, windowObj } = mountOverlay();
    const key = "dsh-workbench-v2.capsule.pos.v1";
    const record = internals.saveCapsulePos({ x: 1300, y: 800 })!;
    // the legacy {x,y} contract survives alongside the new edge anchor
    expect(record).toMatchObject({ x: 1300, y: 800, anchorX: "right", anchorY: "bottom", dx: 140, dy: 100, vw: 1440, vh: 900 });
    expect(JSON.parse(storage.get(key)!)).toMatchObject({ x: 1300, y: 800, anchorX: "right", anchorY: "bottom", dx: 140, dy: 100 });
    expect(internals.resolveCapsulePos(record)).toEqual({ x: 1300, y: 800 });

    internals.store.set({ capsulePos: record });
    internals.openPanel("prototype-preview", { pinned: true });
    internals.openPanel("task-board", { pinned: true });
    internals.toggleMaximizePanel("prototype-preview");
    const boardBefore = { ...internals.store.get().panels["task-board"].rect };
    tree(); // mount the overlay so the resize listener is wired

    // OS window grows 1440x900 -> 1920x1080 (maximize / monitor change)
    windowObj.innerWidth = 1920;
    windowObj.innerHeight = 1080;
    listeners.resize.forEach((fn) => fn({}));

    expect(internals.store.get().capsulePos).toMatchObject({ x: 1780, y: 980, anchorX: "right", anchorY: "bottom" });
    expect(JSON.parse(storage.get(key)!)).toMatchObject({ x: 1780, y: 980, vw: 1920, vh: 1080 });
    const anchorEl = find(tree(), (node) => node.props?.["data-dsh-capsule-anchor"] === "true");
    expect(anchorEl?.props?.style).toMatchObject({ left: "1780px", top: "980px" });

    const panels = internals.store.get().panels;
    expect(panels["prototype-preview"].rect).toEqual({ x: 16, y: 52, w: 1920 - 32, h: 1080 - 68 });
    expect(panels["task-board"].rect).toEqual(boardBefore);
  });

  it("prefers the backend currentVersionId on first load and follows a live backend switch", async () => {
    const options: { statePayload: unknown } = {
      statePayload: {
        previews: {
          currentVersionId: "sandbox-v2",
          approvedVersionId: "sandbox-v1",
          versions: [
            { versionId: "sandbox-v1", filePath: "sandbox/v1.html", label: "初版" },
            { versionId: "sandbox-v2", filePath: "sandbox/tabletop-v2-sandbox.html", label: "已定稿" },
          ],
        },
      },
    };
    const { internals, tree } = mountOverlay(options);
    internals.loadState();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(internals.store.get().previews?.currentVersionId).toBe("sandbox-v2");
    // currentVersionId wins over approvedVersionId on first paint
    expect(internals.store.get().selectedPreviewId).toBe("sandbox-v2");

    // a manual pick survives loadState while the backend version has not moved
    internals.store.set({ selectedPreviewId: "sandbox-v1" });
    internals.loadState();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(internals.store.get().selectedPreviewId).toBe("sandbox-v1");

    // backend registers a newer current version -> the sandbox follows it
    options.statePayload = {
      previews: {
        currentVersionId: "sandbox-v3",
        approvedVersionId: "sandbox-v2",
        versions: [
          { versionId: "sandbox-v1", filePath: "sandbox/v1.html", label: "初版" },
          { versionId: "sandbox-v2", filePath: "sandbox/tabletop-v2-sandbox.html", label: "已定稿" },
          { versionId: "sandbox-v3", filePath: "sandbox/client-bridge-v1.html", label: "新桥接" },
        ],
      },
    };
    internals.loadState();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(internals.store.get().selectedPreviewId).toBe("sandbox-v3");
    internals.openPanel("prototype-preview", { pinned: true });
    expect(
      find(tree(), (node) => node.type === "iframe" && String(node.props?.src).includes("/api/workbench-v2/preview/sandbox-v3/")),
    ).toBeDefined();
  });

  it("overwrites stale <style id='dsh-workbench-v2-style'> in-place on HMR and closes SSE on disconnectEvents", () => {
    const existingStyle = { id: "dsh-workbench-v2-style", textContent: ".wb-preview-frame{height:260px}" };
    const { internals, FakeEventSource } = mountOverlay({ existingStyle });
    internals.ensureStyle();
    expect(existingStyle.textContent).toContain(".wb-preview-body");
    expect(existingStyle.textContent).not.toContain("height:260px");

    const es = FakeEventSource.last!;
    expect(es).toBeDefined();
    internals.disconnectEvents();
    expect(es.close).toHaveBeenCalledTimes(1);
  });

  it("supports drag-resizing the floating ticket mini-window and double-click maximize", () => {
    const { internals, tree, listeners } = mountOverlay();
    internals.store.set({
      miniTicket: {
        ticketId: "T-0001", tab: "ticket", loading: false, data: {}, error: null,
        prefix: "用户追加", customPrefix: "", note: "", sending: false,
        pos: { x: 200, y: 120 }, size: { w: 520, h: 420 }, maximized: false, resizing: false,
      },
    });
    const mini = () => find(tree(), (node) => node.props?.["data-dsh-ticket-mini"] === "true");
    const resizeHandle = () => find(tree(), (node) => node.props?.["data-mini-resize"] === "true");
    const miniHead = () => find(tree(), (node) => node.props?.className === "wb-mini-head");

    expect(resizeHandle()).toBeDefined();
    (resizeHandle()!.props!.onPointerDown as (e: unknown) => void)({
      clientX: 720, clientY: 540, button: 0, stopPropagation: () => {}, preventDefault: () => {},
    });
    listeners.pointermove.forEach((fn) => fn({ clientX: 900, clientY: 680 }));
    listeners.pointerup.forEach((fn) => fn({}));

    expect(internals.store.get().miniTicket?.size).toEqual({ w: 700, h: 560 });
    expect(internals.store.get().miniTicket?.resizing).toBe(false);
    expect(mini()?.props?.style).toMatchObject({ width: "700px", height: "560px", maxHeight: "none" });

    (miniHead()!.props!.onDoubleClick as () => void)();
    expect(internals.store.get().miniTicket?.maximized).toBe(true);
    (miniHead()!.props!.onDoubleClick as () => void)();
    expect(internals.store.get().miniTicket?.maximized).toBe(false);
  });

  it("subscribes to plan.drafted/blueprint.updated/preview.updated and links blueprint nodes to preview & board groups", async () => {
    const options: { statePayload: unknown } = {
      statePayload: {
        blueprint: {
          version: 4,
          nodes: [{
            id: "bridge-1",
            title: "跨端大脑触手",
            form: "第 14 号独立零件 + 抽屉面板",
            scenario: "在 DSH 一键连通外部客户端",
            capability: "扫描并管理技能目录",
            previewVersionId: "client-bridge-v1",
          }],
          scratchpad: [],
        },
        previews: {
          currentVersionId: "sandbox-v1",
          approvedVersionId: "sandbox-v1",
          versions: [
            { versionId: "sandbox-v1", filePath: "sandbox/v1.html", label: "主桌" },
            { versionId: "client-bridge-v1", filePath: ".workbench/preview/client-bridge-v1.html", label: "触手" },
          ],
        },
        tickets: [
          { ticketId: "T-0003", nodeId: "bridge-1", title: "后端触手扫描", column: "backlog" },
        ],
      },
    };
    const loaded = mountOverlay(options);
    const { FakeEventSource, internals, tree, source } = loaded;
    const es = FakeEventSource.last!;
    const registeredEvents = es.addEventListener.mock.calls.map((call) => call[0]);
    expect(registeredEvents).toContain("plan.drafted");
    expect(registeredEvents).toContain("blueprint.updated");
    expect(registeredEvents).toContain("preview.updated");
    expect(source).toContain('"plan.drafted"');
    expect(source).toContain('"blueprint.updated"');
    expect(source).toContain('"preview.updated"');

    internals.loadState();
    await new Promise((resolve) => setTimeout(resolve, 0));

    internals.openPanel("blueprint", { pinned: true });
    internals.openPanel("task-board", { pinned: true });
    internals.store.set({ boardGroupBy: "blueprint", selectedPreviewId: "sandbox-v1" });

    const bpChip = find(tree(), (n) => n.props?.["data-bp-preview"] === "client-bridge-v1");
    expect(bpChip).toBeDefined();
    expect(textOf(bpChip)).toContain("🏔 展开沙盘：client-bridge-v1");

    // Clicking the section chip expands the sandbox in place first; ↗ is what opens the big window
    (bpChip!.props!.onClick as () => void)();
    expect(find(tree(), (n) => n.props?.["data-bp-inline-preview"] === "bridge-1")).toBeDefined();
    expect(internals.store.get().panels["prototype-preview"]).toBeUndefined();
    (find(tree(), (n) => n.props?.["data-bp-open-preview-panel"] === "bridge-1")!.props!.onClick as () => void)();
    expect(internals.store.get().selectedPreviewId).toBe("client-bridge-v1");
    expect(internals.store.get().panels["prototype-preview"]).toBeDefined();

    // Board grouped by blueprint renders human node title + nodeId
    const groupedText = textOf(tree());
    expect(groupedText).toContain("跨端大脑触手 (bridge-1)");
    expect(groupedText).toContain("后端触手扫描");
  });

  it("renders living sectioned blueprint with in-place floating draft buttons, inline note editor, and simplified board/settings", () => {
    const { internals, tree } = mountOverlay();
    internals.store.set({
      blueprint: {
        version: 5,
        title: "DSH 协作工作台",
        overview: "日常零打扰，复杂项目按蓝图分节推进。",
        principles: ["能量最低点", "蓝图不写源码"],
        previewVersionId: "sandbox-v1",
        nodes: [
          {
            id: "sec-main",
            title: "桌面台面",
            summary: "右下角轻胶囊与独立浮窗。",
            notes: [{ id: "n1", text: "严禁四宫格弹窗", author: "甲方", at: "2026-12-03T00:00:00Z" }],
          },
          {
            id: "sec-child",
            parentId: "sec-main",
            title: "浮窗缩放",
            summary: "拖拽缩放与一键铺满。",
          },
        ],
        scratchpad: [
          { id: "d1", topic: "sec-main", summary: "保留抽屉外部插件区", recordedAt: "2026-12-03T01:00:00Z" },
          { id: "d2", topic: "scratchpad", summary: "未归类新想法：夜间主题微调", recordedAt: "2026-12-03T01:05:00Z" },
        ],
      },
      tickets: [{ ticketId: "T-0001", nodeId: "sec-main", title: "台面落地", column: "done" }],
    });
    internals.openPanel("blueprint", { pinned: true });
    internals.openPanel("task-board", { pinned: true });
    internals.openPanel("workbench.settings", { pinned: true });

    const t1 = tree();
    const allText = textOf(t1);
    expect(allText).toContain("DSH 协作工作台");
    expect(allText).toContain("能量最低点");
    expect(allText).toContain("严禁四宫格弹窗");
    expect(allText).not.toContain("草稿本 ("); // old hidden tab removed

    // Child indentation and per-section floating draft badges (only on sections with drafts + ungrouped)
    expect(find(t1, (n) => n.props?.["data-bp-section"] === "sec-child")?.props?.["data-child"]).toBe("true");
    expect(find(t1, (n) => n.props?.["data-bp-draft-btn"] === "sec-main")).toBeDefined();
    expect(find(t1, (n) => n.props?.["data-bp-draft-btn"] === "sec-child")).toBeUndefined();
    const ungroupedBtn = find(t1, (n) => n.props?.["data-bp-draft-btn"] === "__ungrouped__");
    expect(ungroupedBtn).toBeDefined();

    // Clicking sec-main floating draft badge opens floating popover with merge/note/discard actions
    (find(t1, (n) => n.props?.["data-bp-draft-btn"] === "sec-main")!.props!.onClick as () => void)();
    const popTree = tree();
    expect(find(popTree, (n) => n.props?.["data-bp-draft-popover"] === "sec-main")).toBeDefined();
    expect(find(popTree, (n) => n.props?.["data-draft-adopt-merge"] === "d1")).toBeDefined();
    expect(find(popTree, (n) => n.props?.["data-draft-adopt-note"] === "d1")).toBeDefined();
    expect(find(popTree, (n) => n.props?.["data-draft-discard"] === "d1")).toBeDefined();

    // Clicking ungrouped draft button switches popover and exposes + 建为新节
    (ungroupedBtn!.props!.onClick as () => void)();
    const ungroupedPop = tree();
    expect(find(ungroupedPop, (n) => n.props?.["data-bp-draft-popover"] === "__ungrouped__")).toBeDefined();
    expect(find(ungroupedPop, (n) => n.props?.["data-draft-adopt-new"] === "d2")).toBeDefined();

    // Clicking + 批注 expands inline note input
    (find(tree(), (n) => n.props?.["data-bp-note-btn"] === "sec-child")!.props!.onClick as () => void)();
    expect(find(tree(), (n) => n.props?.["data-bp-note-input"] === "sec-child")).toBeDefined();

    // Duplicate bottom board intervention input is removed; settings has single unified 保存配置 button
    const boardPanel = find(tree(), (n) => n.props?.["data-dsh-panel-id"] === "task-board");
    expect(find(boardPanel, (n) => n.props?.["aria-label"] === "实时干预")).toBeUndefined();
    const settingsPanel = find(tree(), (n) => n.props?.["data-dsh-panel-id"] === "workbench.settings");
    expect(find(settingsPanel, (n) => n.props?.["data-save-config"] === "true")).toBeDefined();
    expect(textOf(settingsPanel)).not.toContain("保存并发数");
  });

  it("expands a section's sandbox in place without popping the preview panel, collapses it again, and jumps out on demand", () => {
    const { internals, tree } = mountOverlay();
    internals.store.set({
      blueprint: {
        version: 6,
        title: "DSH 协作工作台",
        overview: "总纲正文。",
        principles: ["能量最低点"],
        previewVersionId: "sandbox-v1",
        nodes: [{ id: "sec-main", title: "桌面台面", summary: "本节正文。", previewVersionId: "sandbox-v2" }],
        scratchpad: [],
      },
      previews: {
        currentVersionId: "sandbox-v2",
        approvedVersionId: null,
        versions: [
          { versionId: "sandbox-v1", filePath: "sandbox/tabletop-v2-sandbox.html", label: "总沙盘" },
          { versionId: "sandbox-v2", filePath: "sandbox/tabletop-v2-sandbox.html", label: "台面叠层" },
        ],
      },
      inlinePreviewSections: {},
    });
    internals.openPanel("blueprint", { pinned: true });

    const secPill = () => find(tree(), (n) => n.props?.["data-bp-preview"] === "sandbox-v2");
    expect(secPill()?.props?.["data-active"]).toBe("false");
    expect(textOf(secPill())).toContain("🏔 展开沙盘：sandbox-v2");
    // collapsed by default: no embedded surface until the pill is clicked
    expect(find(tree(), (n) => n.props?.["data-bp-inline-preview"] === "sec-main")).toBeUndefined();

    (secPill()!.props!.onClick as () => void)();
    const expanded = tree();
    const inline = find(expanded, (n) => n.props?.["data-bp-inline-preview"] === "sec-main");
    expect(inline).toBeDefined();
    expect(inline?.props?.className).toBe("wb-bp-inline-preview");
    const inlineFrame = find(expanded, (n) => n.type === "iframe" && n.props?.className === "wb-bp-inline-frame");
    expect(inlineFrame).toBeDefined();
    expect(String(inlineFrame?.props?.src)).toContain("/api/workbench-v2/preview/sandbox-v2/");
    // in-place: the independent sandbox panel must NOT be opened
    expect(find(expanded, (n) => n.props?.["data-dsh-panel-id"] === "prototype-preview")).toBeUndefined();
    expect(textOf(secPill())).toContain("▾ 收起沙盘：sandbox-v2");
    expect(secPill()?.props?.["data-active"]).toBe("true");

    // clicking again collapses the embedded surface (and still opens no panel)
    (secPill()!.props!.onClick as () => void)();
    expect(find(tree(), (n) => n.props?.["data-bp-inline-preview"] === "sec-main")).toBeUndefined();
    expect(find(tree(), (n) => n.props?.["data-dsh-panel-id"] === "prototype-preview")).toBeUndefined();
    expect(secPill()?.props?.["data-active"]).toBe("false");

    // collapsing the section hides the embedded frame, and re-expanding brings it back
    (secPill()!.props!.onClick as () => void)();
    expect(find(tree(), (n) => n.props?.["data-bp-inline-preview"] === "sec-main")).toBeDefined();
    (find(tree(), (n) => n.props?.title === "折叠本节")!.props!.onClick as () => void)();
    expect(find(tree(), (n) => n.props?.["data-bp-inline-preview"] === "sec-main")).toBeUndefined();
    (find(tree(), (n) => n.props?.title === "展开本节")!.props!.onClick as () => void)();
    expect(find(tree(), (n) => n.props?.["data-bp-inline-preview"] === "sec-main")).toBeDefined();

    // the ↗ button jumps out to the independent sandbox window on the same version
    (find(tree(), (n) => n.props?.["data-bp-open-preview-panel"] === "sec-main")!.props!.onClick as () => void)();
    expect(find(tree(), (n) => n.props?.["data-dsh-panel-id"] === "prototype-preview")).toBeDefined();
    expect(internals.store.get().selectedPreviewId).toBe("sandbox-v2");

    // the overview header supports the same in-place expand with secKey __overview__
    const headPill = () => find(tree(), (n) => n.props?.["data-bp-preview"] === "sandbox-v1");
    expect(headPill()).toBeDefined();
    (headPill()!.props!.onClick as () => void)();
    const headOpen = tree();
    expect(find(headOpen, (n) => n.props?.["data-bp-inline-preview"] === "__overview__")).toBeDefined();
    expect(textOf(headPill())).toContain("▾ 收起沙盘：sandbox-v1");

    // before /state lands the resolver still yields a usable stub instead of throwing
    const stub = internals.resolvePreviewItem({}, "ghost-v9");
    expect(stub).toEqual({ versionId: "ghost-v9", filePath: "", label: "ghost-v9" });

    // image-format versions embed as <img> (already-open sections render on mount too)
    internals.store.set({
      blueprint: {
        version: 7, title: "图版工程", overview: "", principles: [], previewVersionId: "",
        nodes: [{ id: "sec-img", title: "图版", summary: "截图型原型。", previewVersionId: "shot-v1" }],
        scratchpad: [],
      },
      previews: {
        currentVersionId: "shot-v1", approvedVersionId: null,
        versions: [{ versionId: "shot-v1", filePath: "preview/shot.png", label: "截图" }],
      },
      inlinePreviewSections: { "sec-img": true },
    });
    const imgTree = tree();
    const bpPanel = find(imgTree, (n) => n.props?.["data-dsh-panel-id"] === "blueprint");
    expect(find(bpPanel, (n) => n.props?.["data-bp-inline-preview"] === "sec-img")).toBeDefined();
    expect(find(bpPanel, (n) => n.type === "img" && n.props?.className === "wb-preview-img")).toBeDefined();
    expect(find(bpPanel, (n) => n.type === "iframe")).toBeUndefined();
  });

  it("tracks coordinator.presence silently, toggles preview feedback input, and exposes rework on review/done mini-tickets only", () => {
    const { FakeEventSource, internals, tree } = mountOverlay();
    const beforeEvents = internals.store.get().events.length;
    FakeEventSource.last?.onmessage?.({
      data: JSON.stringify({ event: "coordinator.presence", coordinatorWatching: true, coordinatorOnline: true }),
    });
    expect((internals.store.get() as unknown as { coordinatorOnline?: boolean }).coordinatorOnline).toBe(true);
    expect(internals.store.get().events.length).toBe(beforeEvents);

    internals.store.set({
      previews: {
        currentVersionId: "v1",
        approvedVersionId: "v1",
        versions: [{ versionId: "v1", filePath: ".workbench/preview/v1.html", label: "初版" }],
      },
      selectedPreviewId: "v1",
    });
    internals.openPanel("prototype-preview", { pinned: true });
    const fbBtn = find(tree(), (n) => n.props?.["data-preview-feedback-btn"] === "true");
    expect(fbBtn).toBeDefined();
    expect(find(tree(), (n) => n.props?.["data-preview-feedback-input"] === "true")).toBeUndefined();
    (fbBtn!.props!.onClick as () => void)();
    expect(find(tree(), (n) => n.props?.["data-preview-feedback-input"] === "true")).toBeDefined();

    // Mini window omits rework during in-progress and exposes it on in-review / done
    internals.store.set({
      miniTicket: {
        ticketId: "T-0001", tab: "feed", loading: false,
        data: { ticketId: "T-0001", column: "in-progress", meta: {}, timeline: [], liveFeed: [] },
        error: null, prefix: "用户追加", customPrefix: "", note: "", sending: false,
      },
    });
    expect(find(tree(), (n) => n.props?.["data-mini-rework"] === "true")).toBeUndefined();

    internals.store.set({
      miniTicket: {
        ticketId: "T-0001", tab: "review", loading: false,
        data: { ticketId: "T-0001", column: "in-review", meta: {}, timeline: [], liveFeed: [] },
        error: null, prefix: "用户追加", customPrefix: "", note: "按钮点不动", sending: false,
      },
    });
    expect(find(tree(), (n) => n.props?.["data-mini-rework"] === "true")).toBeDefined();
  });
});

describe("role workshop in the settings section (T-0006)", () => {
  const roleFixtures = [
    {
      id: "coordinator", name: "主控编排", category: "coordinator", icon: "🧭", color: "#3b66f5",
      isolation: "none", tools: { allow: ["wb_plan", "wb_ticket"] }, workflowSteps: ["沙盘对齐"],
      qaHint: "仅规划与派单。", builtin: true,
    },
    {
      id: "worker.lit", name: "论文文献速读员", category: "worker", icon: "📚", color: "#7c3aed",
      extends: "worker.dev", isolation: "git-worktree",
      tools: { allow: ["read", "read_image"], deny: ["ask_user_question"] },
      workflowSteps: ["检索", "提炼", "出对比卡"], qaHint: "核验速读卡与来源。", builtin: false,
    },
  ];

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  const mountSettings = (options: Parameters<typeof loadOverlay>[0] = {}) => {
    const loaded = loadOverlay(options);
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
    const mod = loaded.registration.factory(() => React);
    const components: Record<string, () => VNode> = {};
    const apply = mod.apply as (ctx: Record<string, unknown>) => unknown;
    apply({
      slots: {
        register(meta: Record<string, unknown>, component: () => VNode) {
          components[String(meta.name)] = component;
          return "mounted";
        },
        inject(_slot: string, fn: () => unknown) {
          return typeof fn === "function" ? fn() : fn;
        },
      },
    });
    const settings = components["settings.section"];
    if (!settings) throw new Error("settings.section was never injected");
    return { ...loaded, internals: mod.__internals as unknown as Internals, settings };
  };

  it("syncs roles from /state and renders the inheritable role tree", async () => {
    const loaded = mountSettings({ statePayload: { roles: roleFixtures, parts: [] } });
    loaded.internals.loadState();
    await flush();
    expect(loaded.internals.store.get().roles).toHaveLength(2);

    const tree = loaded.settings();
    const text = textOf(tree);
    expect(text).toContain("🎭 角色工坊（可继承角色树 · 特化子角色）");
    expect(text).toContain("主控编排");
    expect(text).toContain("论文文献速读员");
    expect(text).toContain("继承自 worker.dev");
    expect(text).toContain("固定步骤 → 检索 → 提炼 → 出对比卡");
    expect(text).toContain("· 内置");
    expect(text).toContain("· 自定义");
    expect(text).toContain("隔离 git-worktree");

    const customRow = find(tree, (node) => node.props?.["data-role-id"] === "worker.lit");
    expect(customRow?.props?.["data-role-custom"]).toBe("true");
    expect(find(tree, (node) => node.props?.["data-role-delete"] === "worker.lit")).toBeDefined();
    expect(find(tree, (node) => node.props?.["data-role-delete"] === "coordinator")).toBeUndefined();
  });

  it("creates a specialist role through the inline form and posts wb_role save", async () => {
    const loaded = mountSettings({
      fetchImpl: (url) => {
        if (String(url).includes("/state")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ roles: roleFixtures, parts: [] }) });
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, role: { id: "worker.custom", name: "论文文献速读员", extends: "worker.dev" } }),
        });
      },
    });
    loaded.internals.loadState();
    await flush();

    (find(loaded.settings(), (node) => node.props?.["data-role-new"] === "true")!.props!.onClick as () => void)();
    expect(find(loaded.settings(), (node) => node.props?.["data-role-form"] === "true")).toBeDefined();

    loaded.internals.setRoleFormField("name", "论文文献速读员");
    loaded.internals.setRoleFormField("workflowSteps", "检索 -> 提炼 -> 出对比卡");
    loaded.internals.setRoleFormField("promptInjection", "只给文献检索和 PDF 工具");
    expect(loaded.internals.store.get().roleForm?.name).toBe("论文文献速读员");
    const saved = await loaded.internals.submitRoleForm();
    expect(saved).toBeTruthy();

    const toolCall = loaded.fetchCalls.find((call) => call.url.includes("/tool"));
    expect(toolCall).toBeDefined();
    const payload = JSON.parse(toolCall!.body!) as { name: string; role: string; args: Record<string, unknown> };
    expect(payload.name).toBe("wb_role");
    expect(payload.role).toBe("coordinator");
    expect(payload.args).toMatchObject({
      action: "save",
      name: "论文文献速读员",
      extends: "worker.dev",
      workflowSteps: ["检索", "提炼", "出对比卡"],
      promptInjection: "只给文献检索和 PDF 工具",
      scope: "workspace",
    });
    expect(String(payload.args.id)).toMatch(/^worker\./);
    expect(loaded.internals.store.get().showRoleForm).toBe(false);
    expect(String(loaded.internals.store.get().notice || "")).toContain("已创建角色");
  });

  it("deletes a custom role through wb_role and never renders delete for builtins", async () => {
    const loaded = mountSettings({ statePayload: { roles: roleFixtures, parts: [] } });
    loaded.internals.loadState();
    await flush();

    const del = find(loaded.settings(), (node) => node.props?.["data-role-delete"] === "worker.lit");
    expect(del).toBeDefined();
    (del!.props!.onClick as () => void)();
    await flush();

    const toolCall = loaded.fetchCalls.find((call) => call.url.includes("/tool"));
    expect(toolCall).toBeDefined();
    expect(JSON.parse(toolCall!.body!)).toMatchObject({
      name: "wb_role",
      args: { action: "delete", id: "worker.lit" },
    });
    expect(String(loaded.internals.store.get().notice || "")).toContain("已删除角色");
  });

  it("keeps the role fragment ES5 and wires role.updated into the live event tables", () => {
    const fragment = readFileSync(fileURLToPath(new URL("./client/21-roles.js", import.meta.url)), "utf8");
    expect(fragment).not.toMatch(/=>/);
    expect(fragment).not.toMatch(/\bconst\b/);
    expect(fragment).not.toMatch(/\blet\b/);
    expect(fragment).not.toContain("`");
    expect(fragment).toContain("roleWorkshopCard");

    const { source } = loadOverlay();
    expect((source.match(/"role\.updated"/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(source).toContain("data-role-workshop");
    expect(source).toContain("data-role-delete");
    expect(source).toContain("data-role-field");
  });
});

describe("client bridge dual entry: drawer floating window + settings card (T-0007)", () => {
  const bridgeTargets: BridgeTargetFixture[] = [
    {
      id: "antigravity", name: "Antigravity", actor: "external:antigravity", detected: true,
      skillDir: "C:/Users/demo/.gemini/config/skills/dsh-workbench", status: "linked", managed: true, version: 1,
      files: { skill: true, script: true }, extras: [], reason: "受管门铃完整",
    },
    {
      id: "claude-code", name: "Claude Code", actor: "external:claude-code", detected: true,
      skillDir: "C:/Users/demo/.claude/skills/dsh-workbench", status: "unlinked", managed: false,
      files: { skill: false, script: false }, extras: [], reason: "尚未接入",
    },
    {
      id: "codex-cli", name: "Codex CLI", actor: "external:codex", detected: false,
      skillDir: "C:/Users/demo/.codex/skills/dsh-workbench", status: "unlinked", managed: false,
      files: { skill: false, script: false }, extras: [], reason: "未检测到本机目录",
    },
    {
      id: "opencode", name: "OpenCode", actor: "external:opencode", detected: false,
      skillDir: "C:/Users/demo/.config/opencode/skills/dsh-workbench", status: "unlinked", managed: false,
      files: { skill: false, script: false }, extras: [], reason: "未检测到本机目录",
    },
    {
      id: "workspace-agents", name: "当前工程通用 (.agents/skills)", actor: "external:client", detected: true,
      skillDir: "E:/proj/.agents/skills/dsh-workbench", status: "modified", managed: false,
      files: { skill: false, script: false }, extras: ["my-notes.md"], reason: "目录里存在非托管文件",
    },
  ];

  const manualPayload = {
    ok: true,
    workspaceDir: "E:/proj",
    apiBase: "http://127.0.0.1:10977/api/workbench-v2",
    wakePrompt: "用 dsh-workbench 接管当前项目并开启后台监听",
    sections: [
      { id: "quickstart", title: "30 秒看懂外骨骼工作台", summary: "胶囊抽屉是总入口。", steps: ["点右下角胶囊"] },
      { id: "blueprint-sandbox", title: "大工程：沙盘与活蓝图怎么配合", summary: "终态归沙盘，机制归蓝图。", steps: ["先做原型拍板"] },
      { id: "quick-ticket", title: "日常一句话快单怎么甩", summary: "一句话就是一张单。", steps: ["wb_ticket action=quick"] },
      { id: "client-bridge", title: "跨端外接怎么一键闭环", summary: "写受管门铃即可遥控。", steps: ["wb_bridge action=link"] },
      { id: "dropin-part", title: "怎么丢一个单文件给工作台长出新工具", summary: "丢进 .workbench/parts/ 即可。", steps: ["export default 一个对象"] },
    ],
    tools: ["wb_surface", "wb_ticket"],
    roles: ["coordinator", "worker.dev"],
    panels: ["prototype-preview", "client-bridge"],
    markdown: "# DSH 外骨骼工作台 (dsh-exoskeleton) · 内置活说明书\n\n## 1. 30 秒看懂外骨骼工作台",
    generatedAt: "2026-12-05T03:00:00.000Z",
  };

  const bridgeStatePayload = (coordinatorSessionId: string | null = "external:antigravity") => ({
    panels: [
      { id: "prototype-preview", title: "原型沙盘", group: "core", icon: "🏔" },
      { id: "client-bridge", title: "跨端大脑触手", group: "plugin", icon: "🔌", whenToShow: "一键接入外部客户端", size: { w: 520, h: 480 } },
    ],
    clientBridge: { targets: bridgeTargets, wakePrompt: "用 dsh-workbench 接管当前项目并开启后台监听" },
    coordinatorSessionId,
    roles: [],
    parts: [],
  });

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  const mountBridge = (options: Parameters<typeof loadOverlay>[0] = {}) => {
    const loaded = loadOverlay({ statePayload: bridgeStatePayload(), ...options });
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
    const mod = loaded.registration.factory(() => React);
    const components: Record<string, () => VNode> = {};
    const apply = mod.apply as (ctx: Record<string, unknown>) => unknown;
    apply({
      slots: {
        register(meta: Record<string, unknown>, component: () => VNode) {
          components[String(meta.name)] = component;
          return "mounted";
        },
        inject(_slot: string, fn: () => unknown) {
          return typeof fn === "function" ? fn() : fn;
        },
      },
    });
    const tree = components["shell.overlay"];
    if (!tree) throw new Error("shell.overlay was never injected");
    return { ...loaded, internals: mod.__internals as unknown as Internals, tree, settings: () => components["settings.section"]() };
  };

  const idsOf = (node: unknown) =>
    collect(node, (n) => typeof n.props?.["data-bridge-target"] === "string").map((n) => String(n.props!["data-bridge-target"]));

  it("renders the tile in the drawer's external-plugin group and opens the bridge floating window", async () => {
    const mounted = mountBridge();
    mounted.internals.loadState();
    await flush();
    expect(mounted.internals.store.get().clientBridge?.targets).toHaveLength(5);

    (find(mounted.tree(), (n) => n.props?.["data-dsh-workbench-capsule"] === "true")!.props!.onClick as () => void)();
    const tile = find(mounted.tree(), (n) => n.props?.["data-dsh-tile"] === "client-bridge");
    expect(tile).toBeDefined();
    expect(textOf(tile)).toContain("跨端大脑触手");

    (tile!.props!.onClick as () => void)();
    const panel = find(mounted.tree(), (n) => n.props?.["data-dsh-panel-id"] === "client-bridge");
    expect(panel).toBeDefined();
    expect(panel?.props?.["data-dsh-workbench-panel"]).toBe("true");
    expect(find(panel, (n) => n.props?.["data-bridge-root"] === "true")?.props?.["data-bridge-compact"]).toBe("false");
    expect(idsOf(panel)).toEqual(["antigravity", "claude-code", "codex-cli", "opencode", "workspace-agents"]);

    const text = textOf(panel);
    expect(text).toContain("🔌 跨端大脑触手");
    expect(text).toContain("✓ 已接入 v1");
    expect(text).toContain("本机已检出");
    expect(text).toContain("未安装");
    expect(text).toContain("⚠ 含手动修改");
    expect(text).toContain("C:/Users/demo/.claude/skills/dsh-workbench");
    expect(text).toContain("用 dsh-workbench 接管当前项目并开启后台监听");
    expect(text).toContain("✓ 绝不静默偷写");
    expect(text).toContain("✓ 绝不修改私有配置/二进制");
    expect(text).toContain("✓ 受管标记校验、1 键 0 残留收回");
    expect(find(panel, (n) => n.props?.["data-bridge-target"] === "antigravity")?.props?.["data-linked"]).toBe("true");
    expect(find(panel, (n) => n.props?.["data-bridge-target"] === "workspace-agents")?.props?.["data-modified"]).toBe("true");
    expect(find(panel, (n) => n.props?.["data-bridge-warn"] === "workspace-agents")).toBeDefined();
    expect(find(panel, (n) => n.props?.["data-bridge-force"] === "workspace-agents")).toBeDefined();
    expect(find(panel, (n) => n.props?.["data-bridge-force"] === "antigravity")).toBeUndefined();
  });

  it("renders the same bridge from the settings card and opens it from a collapsed entry", async () => {
    const mounted = mountBridge();
    mounted.internals.loadState();
    await flush();

    const collapsed = mounted.settings();
    const root = find(collapsed, (n) => n.props?.["data-bridge-root"] === "true");
    expect(root?.props?.["data-bridge-compact"]).toBe("true");
    expect(find(collapsed, (n) => n.props?.["data-bridge-grid"] === "true")).toBeUndefined();
    const expand = find(collapsed, (n) => n.props?.["data-bridge-expand"] === "true");
    expect(expand).toBeDefined();

    (expand!.props!.onClick as () => void)();
    const expanded = mounted.settings();
    const settingsGrid = find(expanded, (n) => n.props?.["data-bridge-grid"] === "true");
    expect(settingsGrid).toBeDefined();
    expect(find(expanded, (n) => n.props?.["data-bridge-collapse"] === "true")).toBeDefined();

    mounted.internals.openPanel("client-bridge", { pinned: true });
    const panel = find(mounted.tree(), (n) => n.props?.["data-dsh-panel-id"] === "client-bridge");
    // 双入口同源：两处渲染出完全相同的目标集合与顺序
    expect(idsOf(expanded)).toEqual(idsOf(panel));
  });

  it("loads /manual lazily on first expand and renders five scenario cards plus the markdown", async () => {
    const manualCalls: string[] = [];
    const mounted = mountBridge({
      fetchImpl: (url) => {
        if (String(url).includes("/manual")) {
          manualCalls.push(String(url));
          return Promise.resolve({ ok: true, json: () => Promise.resolve(manualPayload) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(bridgeStatePayload()) });
      },
    });
    mounted.internals.loadState();
    await flush();
    mounted.internals.openPanel("client-bridge", { pinned: true });

    const toggle = () => find(mounted.tree(), (n) => n.props?.["data-bridge-manual-toggle"] === "true")!;
    (toggle().props!.onClick as () => void)();
    expect(mounted.internals.store.get().manualOpen).toBe(true);
    await flush();
    expect(manualCalls).toEqual(["/api/workbench-v2/manual"]);

    const panel = find(mounted.tree(), (n) => n.props?.["data-dsh-panel-id"] === "client-bridge");
    const cards = collect(panel, (n) => typeof n.props?.["data-manual-card"] === "string");
    expect(cards).toHaveLength(5);
    const text = textOf(panel);
    for (const title of [
      "30 秒看懂外骨骼工作台",
      "大工程：沙盘与活蓝图怎么配合",
      "日常一句话快单怎么甩",
      "跨端外接怎么一键闭环",
      "怎么丢一个单文件给工作台长出新工具",
    ]) expect(text).toContain(title);
    expect(textOf(find(panel, (n) => n.props?.["data-bridge-manual-markdown"] === "true"))).toContain("# DSH 外骨骼工作台 (dsh-exoskeleton)");

    // collapse + reopen reuses the cached kernel snapshot: no second /manual round-trip
    (toggle().props!.onClick as () => void)();
    expect(mounted.internals.store.get().manualOpen).toBe(false);
    (toggle().props!.onClick as () => void)();
    await flush();
    expect(manualCalls).toHaveLength(1);
  });

  it("calls wb_bridge link / unlink / force and routes a custom skills directory", async () => {
    const toolPosts: Array<Record<string, unknown>> = [];
    const mounted = mountBridge({
      fetchImpl: (url, init) => {
        if (String(url).includes("/tool")) {
          toolPosts.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, status: "linked", message: "已发放" }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(bridgeStatePayload()) });
      },
    });
    mounted.internals.loadState();
    await flush();
    mounted.internals.openPanel("client-bridge", { pinned: true });
    const click = (predicate: (n: VNode) => boolean) => {
      (find(mounted.tree(), predicate)!.props!.onClick as () => void)();
    };

    click((n) => n.props?.["data-bridge-action"] === "link" && n.props?.["data-bridge-target-id"] === "claude-code");
    await flush();
    expect(toolPosts[0]).toMatchObject({ name: "wb_bridge", role: "coordinator", args: { action: "link", targetId: "claude-code" } });
    expect((toolPosts[0].args as Record<string, unknown>).force).toBeUndefined();

    click((n) => n.props?.["data-bridge-action"] === "unlink" && n.props?.["data-bridge-target-id"] === "antigravity");
    await flush();
    expect(toolPosts[1]).toMatchObject({ args: { action: "unlink", targetId: "antigravity" } });

    click((n) => n.props?.["data-bridge-force"] === "workspace-agents");
    await flush();
    expect(toolPosts[2]).toMatchObject({ args: { action: "link", targetId: "workspace-agents", force: true } });

    mounted.internals.store.set({ customSkillDir: "E:/proj/.agents/skills/dsh-workbench" });
    click((n) => n.props?.["data-bridge-custom-action"] === "link");
    await flush();
    expect(toolPosts[3]).toMatchObject({
      args: { action: "link", targetId: "custom", customDir: "E:/proj/.agents/skills/dsh-workbench" },
    });
    expect(mounted.internals.store.get().customSkillDir).toBe("");
    expect(mounted.fetchCalls.filter((call) => call.url.includes("/tool"))).toHaveLength(4);
  });

  it("offers a forced switch-back only while an external client holds the coordinator seat", async () => {
    const bindPosts: Array<Record<string, unknown>> = [];
    const external = mountBridge({
      fetchImpl: (url, init) => {
        if (String(url).includes("/bind")) {
          bindPosts.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, sessionId: "sess-native" }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(bridgeStatePayload("external:antigravity")) });
      },
    });
    external.internals.loadState();
    await flush();
    expect(textOf(external.settings())).toContain("主控：外部客户端接管（antigravity）");
    expect(textOf(external.settings())).not.toContain("一键绑定当前工程为主控");
    const back = find(external.settings(), (n) => n.props?.["data-bind-switch-back"] === "true");
    expect(back).toBeDefined();
    (back!.props!.onClick as () => void)();
    await flush();
    expect(bindPosts).toHaveLength(1);
    expect(bindPosts[0].force).toBe(true);

    const native = mountBridge({ statePayload: bridgeStatePayload("sess-native-1") });
    native.internals.loadState();
    await flush();
    expect(textOf(native.settings())).toContain("主控：当前对话已接管");
    expect(find(native.settings(), (n) => n.props?.["data-bind-switch-back"] === "true")).toBeUndefined();
    expect(textOf(native.settings())).not.toContain("一键绑定当前工程为主控");
  });

  it("ships the bridge styles, the /manual endpoint, and an ES5 client fragment", () => {
    const fragment = readFileSync(fileURLToPath(new URL("./client/37-client-bridge.js", import.meta.url)), "utf8");
    expect(fragment).not.toMatch(/=>/);
    expect(fragment).not.toMatch(/\bconst\b/);
    expect(fragment).not.toMatch(/\blet\b/);
    expect(fragment).not.toContain("`");
    expect(fragment.split(/\r?\n/).length).toBeLessThanOrEqual(240);
    expect(fragment).toContain("clientBridgeBody");

    const { source } = loadOverlay();
    expect(source).toContain('manual: API + "/manual"');
    expect(source).toContain(".wb-bridge-grid{");
    expect(source).toContain(".wb-bridge-target[data-linked=true]");
    expect(source).toContain(".wb-manual-drawer{");
    expect(String(mountOverlay().appendedStyles[0]?.textContent ?? "")).toContain("html[data-theme=dark] .wb-manual-drawer");
    expect((source.match(/"bridge\.updated"/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(source).toContain('callTool("wb_bridge"');
    expect(source).toContain('if (id === "client-bridge") return clientBridgeBody(state, false)');
  });
});

describe("presence cursors: ghost-free targets, halo/ripple/badge, inline intervention (T-0010)", () => {
  const nodeAt = (left: number, top: number, width: number, height: number) => ({
    getBoundingClientRect: () => ({ left, top, width, height }),
  });

  /** A DOM where only the listed `data-cursor-anchor` values resolve to a visible 200x120 element. */
  const mountWithAnchors = (
    anchors: string[],
    options: Parameters<typeof loadOverlay>[0] = {},
  ) => {
    const anchorNode = nodeAt(400, 300, 200, 120);
    const wanted = anchors.map((anchor) => `[data-cursor-anchor="${anchor}"]`);
    return mountOverlay({
      ...options,
      dom: {
        querySelector: (selector: string) => (wanted.includes(selector) ? anchorNode : null),
        querySelectorAll: () => [],
      },
    });
  };

  const push = (loaded: ReturnType<typeof mountOverlay>, payload: Record<string, unknown>) => {
    loaded.FakeEventSource.last?.onmessage?.({ data: JSON.stringify(payload) });
  };

  it("renders zero floating cursors for an unresolvable anchor and reports honest presence", () => {
    const loaded = mountOverlay({ dom: { querySelector: () => null, querySelectorAll: () => [] } });
    push(loaded, {
      event: "agent.cursor", agentId: "w-1", roleName: "执行代理", roleId: "worker.dev",
      anchorId: "panel:task-board", action: "wb_ticket", phase: "intent",
      intent: "正在把施工切片派给执行代理",
    });

    const tree = loaded.tree();
    expect(find(tree, (node) => node.props?.["data-cursor-agent"] === "w-1")).toBeUndefined();
    expect(find(tree, (node) => node.props?.["data-cursor-halo"] === "w-1")).toBeUndefined();
    expect(loaded.internals.anchorPoint("panel:task-board")).toBeNull();
    expect(loaded.internals.resolveCursorTarget({ anchorId: "panel:nowhere" })).toBeNull();

    const presence = loaded.internals.cursorPresence(
      loaded.internals.store.get() as unknown as Record<string, unknown>,
    );
    expect(presence).toMatchObject({ total: 1, rendered: 0, hidden: 1 });
    expect(find(tree, (node) => node.props?.["data-dsh-presence"] === "true")).toBeDefined();
    expect(textOf(tree)).toContain("1 在场");

    // Explicit coordinates need no DOM element at all (QA scripts / sandbox preview).
    expect(loaded.internals.resolveCursorTarget({ x: 320, y: 240 })).toMatchObject({ x: 320, y: 240, source: "point" });
  });

  it("draws a target halo, a two-line badge and a click ripple on a visible element", () => {
    const loaded = mountWithAnchors(["panel:task-board"]);
    push(loaded, {
      event: "agent.cursor", agentId: "qa-1", roleName: "QA 验收代理", roleId: "qa.blackbox",
      badgeNo: "#07", anchorId: "panel:task-board", action: "wb_review", phase: "review", click: true,
    });

    const tree = loaded.tree();
    const badge = find(tree, (node) => node.props?.["data-cursor-badge"] === "qa-1");
    expect(badge).toBeDefined();
    const badgeText = textOf(badge);
    expect(badgeText).toContain("#07");
    expect(badgeText).toContain("QA 验收代理");
    expect(badgeText).toContain("验收中");
    expect(badgeText).toContain("正在以住户视角黑盒验收");
    // Two distinct lines: identity on top, human phase + intent below.
    const lines = collect(badge, (node) => typeof node.props?.className === "string" && /wb-cursor-badge-(top|sub)/.test(String(node.props.className)));
    expect(lines.map((line) => line.props?.className)).toEqual(["wb-cursor-badge-top", "wb-cursor-badge-sub"]);

    const halo = find(tree, (node) => node.props?.["data-cursor-halo"] === "qa-1");
    expect(halo?.props?.style).toMatchObject({ left: "396px", top: "296px", width: "208px", height: "128px" });
    expect(find(tree, (node) => node.props?.["data-cursor-ripple"] === "qa-1")).toBeDefined();

    const stored = loaded.internals.store.get().cursors["qa-1"];
    expect(stored.color).toBe("#ff7d00"); // fixed QA theme color, not a rotating palette
    expect(stored.badgeNo).toBe("#07");
    expect(stored.phase).toBe("review");

    // No click flag -> no ripple; still halo + badge.
    push(loaded, {
      event: "agent.cursor", agentId: "qa-2", roleName: "QA 验收代理", roleId: "qa.blackbox",
      anchorId: "panel:task-board", action: "wb_review", phase: "review",
    });
    const next = loaded.tree();
    expect(find(next, (node) => node.props?.["data-cursor-badge"] === "qa-2")).toBeDefined();
    expect(find(next, (node) => node.props?.["data-cursor-ripple"] === "qa-2")).toBeUndefined();
    // A payload without badgeNo still gets a stable, monotonic client-side number.
    expect(loaded.internals.store.get().cursors["qa-2"].badgeNo).toBe("#01");
    expect(textOf(find(next, (node) => node.props?.["data-cursor-badge"] === "qa-2"))).toContain("#01");
  });

  it("maps the legacy board alias and resolves same-origin preview iframe coordinates directly", () => {
    const loaded = mountWithAnchors(["panel:task-board"]);
    expect(loaded.internals.resolveCursorTarget({ anchorId: "board" })).toMatchObject({ left: 400, top: 300 });

    const crossOriginFrame = {
      get contentDocument() { throw new Error("SecurityError: blocked cross-origin access"); },
      getBoundingClientRect: () => ({ left: 100, top: 100, width: 200, height: 200 }),
    };
    const sameOriginFrame = {
      contentDocument: {
        querySelector: (sel: string) => {
          if (sel === ".wb-btn") return { getBoundingClientRect: () => ({ left: 20, top: 30, width: 100, height: 50 }) };
          if (sel === ".wb-spoof") return { getBoundingClientRect: () => ({ left: 9999, top: -500, width: 40, height: 20 }) };
          return null;
        },
      },
      getBoundingClientRect: () => ({ left: 500, top: 200, width: 400, height: 300, right: 900, bottom: 500 }),
    };
    const iframeLoaded = mountOverlay({
      dom: {
        querySelector: () => null,
        querySelectorAll: (sel: string) => (sel.includes("wb-preview-frame") ? [crossOriginFrame, sameOriginFrame] : []),
      },
    });
    const hit = iframeLoaded.internals.resolveCursorTarget({ selector: ".wb-btn" });
    expect(hit).toMatchObject({ left: 520, top: 230, w: 100, h: 50, source: "selector" });

    // Out-of-bounds iframe coords are clamped strictly within [frameRect + 8, frameRect - 8].
    const clampedHit = iframeLoaded.internals.resolveCursorTarget({ selector: ".wb-spoof" });
    expect(clampedHit).not.toBeNull();
    expect(clampedHit!.x).toBeLessThanOrEqual(892);
    expect(clampedHit!.y).toBeGreaterThanOrEqual(208);

    // Matched but zero-size (closed/collapsed panel) is a strict miss, not a corner fallback.
    const hidden = mountOverlay({
      dom: {
        querySelector: () => ({ getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }) }),
        querySelectorAll: () => [],
      },
    });
    expect(hidden.internals.resolveCursorTarget({ anchorId: "panel:task-board" })).toBeNull();
    expect(hidden.internals.resolveCursorTarget({ selector: ".wb-gone" })).toBeNull();
  });

  it("never prints a raw background tool name in the badge", () => {
    const loaded = mountWithAnchors(["panel:task-board"]);
    expect(loaded.internals.humanizeCursorIntent("job_output")).toBe("正在推进工作台任务");
    expect(loaded.internals.humanizeCursorIntent("read_file")).toBe("正在推进工作台任务");
    expect(loaded.internals.humanizeCursorIntent("wb_submit")).toBe("正在交卷，等待黑盒 QA 验收");
    expect(loaded.internals.humanizeCursorPhase("execution")).toBe("执行中");

    push(loaded, {
      event: "agent.cursor", agentId: "w-2", roleName: "执行代理", roleId: "worker.dev",
      anchorId: "panel:task-board", action: "job_output", phase: "execution",
    });
    const badge = find(loaded.tree(), (node) => node.props?.["data-cursor-badge"] === "w-2");
    expect(badge).toBeDefined();
    expect(textOf(badge)).not.toContain("job_output");
    expect(textOf(badge)).toContain("执行中");
  });

  it("opens the inline ✋ popover from the badge and steers the agent via wb_ticket(intervene)", async () => {
    const calls: Array<{ url: string; body?: string }> = [];
    const loaded = mountWithAnchors(["ticket:T-0010"], {
      fetchImpl: (url, init) => {
        calls.push({ url, body: init?.body });
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, data: { delivered: true } }) });
      },
    });
    push(loaded, {
      event: "agent.cursor", agentId: "w-3", roleName: "执行代理", roleId: "worker.dev",
      anchorId: "ticket:T-0010", ticketId: "T-0010", action: "wb_ticket", phase: "intent",
      intent: "正在把施工切片派给执行代理",
    });

    const badge = find(loaded.tree(), (node) => node.props?.["data-cursor-badge"] === "w-3");
    expect(badge).toBeDefined();
    (badge!.props!.onClick as () => void)();

    const pop = find(loaded.tree(), (node) => node.props?.["data-cursor-pop"] === "w-3");
    expect(pop).toBeDefined();
    expect(textOf(pop)).toContain("✋ 插话纠偏");
    expect(textOf(pop)).toContain("T-0010");

    const input = find(loaded.tree(), (node) => node.props?.["data-cursor-pop-input"] === "w-3");
    (input!.props!.onInput as (ev: unknown) => void)({ target: { value: "先别改后端，先补测试" } });
    const typed = find(loaded.tree(), (node) => node.props?.["data-cursor-pop-input"] === "w-3");
    expect(typed!.props!.value).toBe("先别改后端，先补测试");
    (typed!.props!.onKeyDown as (ev: Record<string, unknown>) => void)({ key: "Enter", preventDefault: () => undefined });

    await new Promise((resolve) => setTimeout(resolve, 0));
    const intervene = calls.find((call) => String(call.body).includes('"intervene"'));
    expect(intervene).toBeDefined();
    expect(String(intervene!.body)).toContain("T-0010");
    expect(String(intervene!.body)).toContain("紧急纠偏");
    expect(find(loaded.tree(), (node) => node.props?.["data-cursor-pop"] === "w-3")).toBeUndefined();
  });

  it("hides the capsule presence badge whenever the cursor is actually rendered on screen", () => {
    const loaded = mountWithAnchors(["panel:task-board"]);
    push(loaded, {
      event: "agent.cursor", agentId: "w-vis", roleName: "执行代理", roleId: "worker.dev",
      anchorId: "panel:task-board", action: "wb_ticket", phase: "execution",
    });

    let tree = loaded.tree();
    expect(find(tree, (node) => node.props?.["data-cursor-badge"] === "w-vis")).toBeDefined();
    expect(find(tree, (node) => node.props?.["data-dsh-presence"] === "true")).toBeUndefined();
    expect(loaded.internals.cursorPresence(
      loaded.internals.store.get() as unknown as Record<string, unknown>,
    )).toMatchObject({ total: 1, rendered: 1, hidden: 0 });

    // Only the cursor whose panel is closed counts toward presence; the visible one never does.
    push(loaded, {
      event: "agent.cursor", agentId: "w-hidden", roleName: "执行代理", roleId: "worker.dev",
      anchorId: "panel:blueprint", action: "wb_plan", phase: "intent",
    });
    tree = loaded.tree();
    const presence = find(tree, (node) => node.props?.["data-dsh-presence"] === "true");
    expect(presence).toBeDefined();
    expect(textOf(presence)).toContain("1 在场");
    expect(textOf(presence)).not.toContain("2 在场");
    expect(find(tree, (node) => node.props?.["data-cursor-badge"] === "w-vis")).toBeDefined();
  });

  it("sweeps expired cursors, halo and presence after CURSOR_TTL_MS with zero further events", () => {
    let now = 1_000_000;
    let seq = 0;
    const timers = new Map<number, { fn: () => void; at: number }>();
    const clock = {
      setTimeout: (fn: () => void, ms = 0) => {
        seq += 1;
        timers.set(seq, { fn, at: now + Math.max(0, ms) });
        return seq;
      },
      clearTimeout: (id: unknown) => { timers.delete(Number(id)); },
    };
    const advance = (ms: number) => {
      const target = now + ms;
      for (let guard = 0; guard < 20; guard += 1) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = target;
    };

    const loaded = mountWithAnchors(["panel:task-board"], {
      now: () => now,
      timers: { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout },
    });
    push(loaded, {
      event: "agent.cursor", agentId: "w-ttl", roleName: "执行代理", roleId: "worker.dev",
      anchorId: "panel:task-board", action: "wb_ticket", phase: "execution", click: true,
    });
    push(loaded, {
      event: "agent.cursor", agentId: "w-hidden", roleName: "执行代理", roleId: "worker.dev",
      anchorId: "panel:blueprint", action: "wb_plan", phase: "intent",
    });
    const hiddenCursor = loaded.internals.store.get().cursors["w-hidden"] as unknown as Record<string, unknown>;
    loaded.internals.toggleCursorPop(hiddenCursor);

    let tree = loaded.tree();
    expect(find(tree, (node) => node.props?.["data-cursor-halo"] === "w-ttl")).toBeDefined();
    expect(find(tree, (node) => node.props?.["data-dsh-presence"] === "true")).toBeDefined();
    expect(loaded.internals.store.get().cursorPop).not.toBeNull();
    // One single sweep timer covers both cursors (armed at the earliest expiry).
    expect(timers.size).toBe(1);

    advance(CURSOR_TTL_MS + 20);

    tree = loaded.tree();
    expect(loaded.internals.store.get().cursors).toEqual({});
    expect(loaded.internals.store.get().cursorPop).toBeNull();
    expect(find(tree, (node) => node.props?.["data-cursor-badge"] === "w-ttl")).toBeUndefined();
    expect(find(tree, (node) => node.props?.["data-cursor-halo"] === "w-ttl")).toBeUndefined();
    expect(find(tree, (node) => node.props?.["data-cursor-ripple"] === "w-ttl")).toBeUndefined();
    expect(find(tree, (node) => node.props?.["data-dsh-presence"] === "true")).toBeUndefined();
    // Zero live cursors => zero timers (no idle polling).
    expect(timers.size).toBe(0);
  });

  it("exposes window.__dshWorkbenchCursor.point posting to /cursor", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const loaded = mountOverlay({
      fetchImpl: (url, init) => {
        calls.push({ url, method: init?.method, body: init?.body });
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) });
      },
    });
    const api = (loaded.windowObj as Record<string, unknown>).__dshWorkbenchCursor as
      | { point: (payload: Record<string, unknown>) => Promise<unknown> }
      | undefined;
    expect(typeof api?.point).toBe("function");
    await api!.point({ agentId: "qa-1", x: 320, y: 240, click: true, anchorId: "panel:task-board" });
    const call = calls.find((entry) => entry.url.includes("/cursor"));
    expect(call?.method).toBe("POST");
    expect(JSON.parse(String(call!.body))).toMatchObject({
      agentId: "qa-1", x: 320, y: 240, click: true, anchorId: "panel:task-board",
    });
  });
});

describe("host-reloader capsule side-strip (T-0012)", () => {
  it("renders nothing while idle and only a compact span while armed / counting", () => {
    const loaded = mountOverlay();
    expect(loaded.internals.reloadStrip({ reloadStatus: null })).toBeNull();
    expect(loaded.internals.reloadStrip({ reloadStatus: { phase: "idle" } })).toBeNull();
    expect(loaded.internals.reloadStrip({ reloadStatus: { phase: "dry-run" } })).toBeNull();

    const armed = loaded.internals.reloadStrip({ reloadStatus: { phase: "armed", countdownSec: 5 } });
    expect(armed).not.toBeNull();
    expect(armed!.props?.["data-dsh-reload-strip"]).toBe("true");
    expect(String(armed!.type)).toBe("span");
    expect(textOf(armed)).toContain("外壳待更新");
    const armedActions = collect(armed, (node) => typeof node.props?.["data-dsh-reload-action"] === "string")
      .map((node) => node.props?.["data-dsh-reload-action"]);
    expect(armedActions).toEqual(["now", "cancel"]);

    const counting = loaded.internals.reloadStrip({
      reloadStatus: { phase: "counting", countingUntil: new Date(Date.now() + 3000).toISOString(), countdownSec: 5 },
    });
    expect(textOf(counting)).toContain("静默重启");
    expect(String(counting!.type)).toBe("span");

    const restarting = loaded.internals.reloadStrip({ reloadStatus: { phase: "restarting" } });
    expect(textOf(restarting)).toContain("正在静默重启");
    expect(collect(restarting, (node) => typeof node.props?.["data-dsh-reload-action"] === "string")).toEqual([]);
  });

  it("cancel posts to /reload/cancel with the loopback gate header", async () => {
    const calls: Array<{ url: string; init?: { method?: string; headers?: Record<string, string> } }> = [];
    const loaded = mountOverlay({
      fetchImpl: (url, init) => {
        calls.push({ url, init });
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, phase: "idle" }) });
      },
    });
    loaded.internals.cancelSilentRestart();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const call = calls.find((entry) => entry.url.includes("/reload/cancel"));
    expect(call).toBeTruthy();
    expect(call!.init?.method).toBe("POST");
    expect(call!.init?.headers?.["x-workbench-reload"]).toBe("1");
  });

  it("reports local activity only while a restart is armed/counting", () => {
    const calls: Array<{ url: string; init?: { headers?: Record<string, string> } }> = [];
    const loaded = mountOverlay({
      fetchImpl: (url, init) => {
        calls.push({ url, init });
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, phase: "counting" }) });
      },
    });
    loaded.internals.store.set({ reloadStatus: { phase: "idle" } });
    loaded.internals.reportReloadActivity();
    expect(calls.some((entry) => entry.url.includes("/reload/activity"))).toBe(false);

    loaded.internals.store.set({ reloadStatus: { phase: "counting", countingUntil: null } });
    loaded.internals.reportReloadActivity();
    const call = calls.find((entry) => entry.url.includes("/reload/activity"));
    expect(call).toBeTruthy();
    expect(call!.init?.headers?.["x-workbench-reload"]).toBe("1");
  });
});

describe("multi-plugin ecosystem & desktop host compatibility", () => {
  it("uses zero-footprint root/cursor layers and modal-safe z-index < 1000", () => {
    const mounted = mountOverlay();
    const sheet = String(mounted.appendedStyles[0]?.textContent ?? "");
    expect(sheet).toMatch(/\.dsh-wb-root\{[^}]*width:0;height:0;pointer-events:none;overflow:visible;z-index:850\b/);
    expect(sheet).toMatch(/\.wb-cursors\{[^}]*width:0;height:0;pointer-events:none;overflow:visible;z-index:942\b/);
    expect(sheet).not.toContain("2147483000");

    // Hot-swap must rebase legacy high-z open panels down below DSH's modal layer (~1000).
    mounted.internals.hydrateFromHotSwap({
      zTop: 2147483004,
      panels: {
        blueprint: { rect: { x: 20, y: 60, w: 400, h: 320 }, pinned: true, z: 2147483002, auto: false, origin: "user" },
        "task-board": { rect: { x: 80, y: 80, w: 420, h: 340 }, pinned: true, z: 2147483004, auto: false, origin: "user" },
      },
    });
    const st = mounted.internals.store.get();
    expect(st.zTop).toBeLessThanOrEqual(920);
    expect(st.panels.blueprint.z).toBe(861);
    expect(st.panels["task-board"].z).toBe(862);
  });

  it("includes DSH native dark-mode selectors (data-ds-dark-theme & html.dark) in injected CSS", () => {
    const mounted = mountOverlay();
    const sheet = String(mounted.appendedStyles[0]?.textContent ?? "");
    expect(sheet).toContain("body[data-ds-dark-theme] .wb-panel");
    expect(sheet).toContain("html[data-ds-dark-theme] .wb-drawer");
    expect(sheet).toContain("html.dark .wb-mini");
    expect(sheet).toContain("body[data-ds-dark-theme] .wb-input");
  });

  it("clamps capsule & mini-ticket vertical position below Electron frameless titlebar (y >= 44)", () => {
    const mounted = mountOverlay();
    expect(mounted.internals.clampCapsulePos({ x: 300, y: 4 }).y).toBeGreaterThanOrEqual(44);
    mounted.internals.store.set({ miniTicket: { ticketId: "T-1", pos: { x: 100, y: 6 }, tab: "feed" } });
    mounted.internals.syncViewport();
    expect((mounted.internals.store.get().miniTicket as { pos: { y: number } }).pos.y).toBeGreaterThanOrEqual(44);
  });

  it("respects defaultPrevented, IME composing, and open host modals on Escape, then closes workbench layers in order", () => {
    let modalOpen = true;
    const mounted = mountOverlay({
      dom: { querySelector: (sel) => (modalOpen && sel.includes("dialog") ? { nodeType: 1 } : null) },
    });
    expect(mounted.listeners.keydown).toHaveLength(1);
    const onKey = mounted.listeners.keydown[0] as (e: unknown) => void;
    expect(typeof onKey).toBe("function");

    mounted.internals.store.set({
      cursorPop: { agentId: "a1", text: "" },
      miniTicket: { ticketId: "T-1", pos: { x: 120, y: 120 }, tab: "feed" },
      drawerOpen: true,
    });

    // Open host modal keeps workbench Escape silent.
    onKey({ key: "Escape", preventDefault: vi.fn() });
    expect(mounted.internals.store.get().cursorPop).not.toBeNull();

    modalOpen = false;
    // IME composing & already-handled Escape also stay silent.
    onKey({ key: "Escape", isComposing: true, preventDefault: vi.fn() });
    onKey({ key: "Escape", defaultPrevented: true, preventDefault: vi.fn() });
    expect(mounted.internals.store.get().cursorPop).not.toBeNull();

    // Order: cursorPop -> miniTicket -> drawerOpen.
    const prevent = vi.fn();
    onKey({ key: "Escape", preventDefault: prevent });
    expect(mounted.internals.store.get().cursorPop).toBeNull();
    expect(mounted.internals.store.get().miniTicket).not.toBeNull();
    expect(prevent).toHaveBeenCalledTimes(1);

    onKey({ key: "Escape", preventDefault: prevent });
    expect(mounted.internals.store.get().miniTicket).toBeNull();
    expect(mounted.internals.store.get().drawerOpen).toBe(true);

    onKey({ key: "Escape", preventDefault: prevent });
    expect(mounted.internals.store.get().drawerOpen).toBe(false);
  });

  it("resets stale workspace on session switch, prunes disabled panels, renders plugin frames, guards IME Enter, and lists custom parent roles", async () => {
    const flush = () => new Promise((r) => setTimeout(r, 15));
    let subCb: ((v: unknown) => void) | undefined;
    let currentState: Record<string, unknown> = {
      workspaceDir: "/ws-A",
      panels: [
        { id: "blueprint", title: "蓝图", group: "core", icon: "📐", whenToShow: "" },
        { id: "slate", title: "场记台账", group: "plugin", icon: "🎬", whenToShow: "", entryUrl: "/slate-ui" },
      ],
      parts: [{ id: "blueprint-board", status: "active" }],
      roles: [
        { id: "worker.dev", name: "开发执行", category: "worker", builtin: true, tools: {} },
        { id: "worker.video", name: "视频导演", category: "worker", builtin: false, tools: {} },
      ],
      tickets: [{ ticketId: "T-0001", title: "旧工单", column: "backlog" }],
      blueprint: { title: "旧蓝图", overview: "", principles: [], nodes: [{ id: "n1", title: "N1", summary: "s" }], scratchpad: [] },
      questions: [{ questionId: "Q-1", topic: "选音色", question: "选哪个？" }],
    };
    let toolCalls = 0;
    const mounted = mountOverlay({
      fetchImpl: async (url: string) => {
        if (url.includes("/state")) return { ok: true, status: 200, json: async () => currentState };
        if (url.includes("/parts")) return { ok: true, status: 200, json: async () => currentState.parts };
        if (url.includes("/tool")) {
          toolCalls += 1;
          return { ok: false, status: 500, json: async () => ({ error: "server down" }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    mounted.internals.subscribeSessions({
      get(key: string) {
        if (key === "sessions") {
          return {
            activeSessionId: "sess-A",
            subscribe(cb: (v: unknown) => void) { subCb = cb; },
          };
        }
        return null;
      },
    });
    mounted.internals.loadState();
    await flush();
    expect(mounted.internals.store.get().workspaceDir).toBe("/ws-A");

    // Plugin panel with entryUrl renders sandboxed iframe; custom worker appears in role parent select
    mounted.internals.openPanel("slate", { pinned: true });
    mounted.internals.openPanel("workbench.settings", { pinned: true });
    mounted.internals.store.set({ showRoleForm: true });
    const tree1 = mounted.tree();
    const pluginFrame = find(tree1, (n) => n.type === "iframe" && n.props?.["data-plugin-frame"] === "slate");
    expect(pluginFrame).toBeDefined();
    expect(String(pluginFrame!.props?.src)).toContain("/api/workbench-v2/slate-ui");
    expect(find(tree1, (n) => n.type === "option" && n.props?.value === "worker.video")).toBeDefined();

    // IME composing Enter does not fire resolve_question; failed POST keeps draft
    mounted.internals.openPanel("task-board", { pinned: true });
    mounted.internals.store.set({ questionDrafts: { "Q-1": "女声" } });
    const qInput = find(mounted.tree(), (n) => n.type === "input" && n.props?.value === "女声")!;
    (qInput.props!.onKeyDown as (e: unknown) => void)({ key: "Enter", isComposing: true });
    expect(toolCalls).toBe(0);
    (qInput.props!.onKeyDown as (e: unknown) => void)({ key: "Enter", isComposing: false });
    await flush();
    expect(toolCalls).toBe(1);
    expect((mounted.internals.store.get() as any).questionDrafts["Q-1"]).toBe("女声");

    // Switching session resets old workspace & reconnects SSE; disabling panel clears stale blueprint/tickets/panel
    currentState = { panels: [], parts: [], workspaceDir: "/ws-B" };
    subCb!({ activeSessionId: "sess-B" });
    await flush();
    expect(mounted.urls.at(-1)).toContain("sessionId=sess-B");
    expect(mounted.urls.at(-1)).not.toContain("workspaceDir=%2Fws-A");
    expect(mounted.internals.store.get().workspaceDir).toBe("/ws-B");
    expect((mounted.internals.store.get() as any).tickets).toEqual([]);
    expect((mounted.internals.store.get() as any).catalog).toEqual([]);
    expect(mounted.internals.store.get().panels.slate).toBeUndefined();
  });

  it("renders grouped role-model <select> dropdowns for built-in and custom roles, saves provider+model pairs, and preserves unlisted entries", async () => {
    const flush = () => new Promise((r) => setTimeout(r, 15));
    const mounted = mountOverlay({
      fetchImpl: async (url: string) => {
        if (url.includes("/config")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              workspaceDir: "/ws-models",
              roleModels: { "worker.dev": { model: "deepseek-chat" }, "qa.blackbox": { provider: "retired", model: "old-qa" } },
              availableModelGroups: [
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
              ],
            }),
          };
        }
        if (url.includes("/parts")) return { ok: true, status: 200, json: async () => [] };
        if (url.includes("/state")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              workspaceDir: "/ws-models",
              panels: [],
              parts: [],
              roles: [
                { id: "coordinator", name: "主控编排", category: "coordinator", builtin: true, tools: {} },
                { id: "worker.dev", name: "开发执行", category: "worker", builtin: true, tools: {} },
                { id: "worker.research", name: "科研分析", category: "worker", builtin: true, tools: {} },
                { id: "qa.blackbox", name: "黑盒 QA", category: "qa", builtin: true, tools: {} },
                { id: "worker.video", name: "视频导演", category: "worker", builtin: false, extends: "worker.dev", tools: {} },
              ],
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    mounted.internals.loadState();
    mounted.internals.loadParts();
    mounted.internals.openPanel("workbench.settings", { pinned: true });
    await flush();

    const tree = mounted.tree();
    expect(find(tree, (n) => n.props?.["data-copy-model-guide"] === "true")).toBeDefined();
    for (const rid of ["coordinator", "worker.dev", "worker.research", "qa.blackbox", "worker.video"]) {
      const sel = find(tree, (n) => n.type === "select" && n.props?.["data-role-model"] === rid);
      expect(sel).toBeDefined();
    }
    const devSel = find(tree, (n) => n.type === "select" && n.props?.["data-role-model"] === "worker.dev")!;
    expect(devSel.props?.value).toBe("deepseek-official::deepseek-chat");
    expect(find(devSel, (n) => n.type === "optgroup" && n.props?.label === "Antigravity ACP")).toBeDefined();

    // Unlisted legacy/offline selection is preserved with a warning option instead of being silently dropped
    const qaSel = find(tree, (n) => n.type === "select" && n.props?.["data-role-model"] === "qa.blackbox")!;
    expect(qaSel.props?.value).toBe("retired::old-qa");
    expect(textOf(qaSel)).toContain("⚠");

    // Selecting a grouped option stores both provider and model in store.roleModels
    const coordSel = find(tree, (n) => n.type === "select" && n.props?.["data-role-model"] === "coordinator")!;
    (coordSel.props!.onChange as (e: unknown) => void)({ target: { value: "external-agy::gemini-3-pro" } });
    expect((mounted.internals.store.get() as any).roleModels.coordinator).toEqual({
      provider: "external-agy",
      model: "gemini-3-pro",
    });

    // Clicking copy guide button updates notice cleanly even in headless test env
    const copyBtn = find(mounted.tree(), (n) => n.props?.["data-copy-model-guide"] === "true")!;
    (copyBtn.props!.onClick as () => void)();
    expect((mounted.internals.store.get() as any).notice).toContain("wb_bridge");
  });
});

describe("right-side Studio Dock, vertical split, edge peek rail & cursor polish", () => {
  it("merges open panels into a non-occluding right dock with tab switching, 2-row split, edge peek collapse, and undock/redock", () => {
    const mounted = mountOverlay();
    const { internals, tree, listeners } = mounted;
    internals.openPanel("prototype-preview", { pinned: true });
    internals.openPanel("blueprint", { pinned: true });
    internals.openPanel("task-board", { pinned: true });

    // Only the active tab is shown; background panels remain mounted (data-dock-hidden="true")
    let t = tree();
    const dockBar = find(t, (n) => n.props?.["data-dsh-dock-bar"] === "true");
    expect(dockBar).toBeDefined();
    const tabs = collect(dockBar, (n) => typeof n.props?.["data-dock-tab"] === "string");
    expect(tabs).toHaveLength(3);
    expect(find(t, (n) => n.props?.["data-dsh-panel-id"] === "task-board")?.props?.["data-dock-hidden"]).toBe("false");
    expect(find(t, (n) => n.props?.["data-dsh-panel-id"] === "blueprint")?.props?.["data-dock-hidden"]).toBe("true");
    expect(find(t, (n) => n.props?.["data-dsh-panel-id"] === "task-board")?.props?.["data-compact"]).toBe("true");

    // Tab click switches visible panel without popping a second overlapping window
    (tabs[1].props!.onClick as (ev: unknown) => void)({ stopPropagation: () => undefined });
    t = tree();
    expect(find(t, (n) => n.props?.["data-dsh-panel-id"] === "blueprint")?.props?.["data-dock-hidden"]).toBe("false");
    expect(find(t, (n) => n.props?.["data-dsh-panel-id"] === "task-board")?.props?.["data-dock-hidden"]).toBe("true");

    // 1-click vertical split displays top & bottom right-rail panels without overlapping or touching chat column
    internals.toggleDockSplit();
    t = tree();
    const visiblePanels = collect(
      t,
      (n) => n.props?.["data-dsh-workbench-panel"] === "true" && n.props?.["data-dock-hidden"] === "false",
    );
    expect(visiblePanels).toHaveLength(2);
    const r0 = rectOf(visiblePanels[0]);
    const r1 = rectOf(visiblePanels[1]);
    expect(overlaps(r0, r1)).toBe(false);
    expect(r0.x).toBeGreaterThan(1440 / 2);
    expect(r1.x).toBeGreaterThan(1440 / 2);
    internals.toggleDockSplit();

    // 1-click fold to edge renders sleek peek rail; clicking a panel icon restores that panel
    internals.toggleDockCollapse(true);
    t = tree();
    const peek = find(t, (n) => n.props?.["data-dsh-dock-peek"] === "true");
    expect(peek).toBeDefined();
    expect(
      collect(t, (n) => n.props?.["data-dsh-workbench-panel"] === "true" && n.props?.["data-dock-hidden"] === "true"),
    ).toHaveLength(3);
    const peekPreview = find(peek, (n) => n.props?.["data-dock-peek"] === "prototype-preview")!;
    (peekPreview.props!.onClick as () => void)();
    t = tree();
    expect(find(t, (n) => n.props?.["data-dsh-dock-peek"] === "true")).toBeUndefined();
    expect(find(t, (n) => n.props?.["data-dsh-panel-id"] === "prototype-preview")?.props?.["data-dock-hidden"]).toBe("false");

    // Micro-drag (<6px) preserves dock membership; undock/redock moves smoothly between floating and docked
    const header = find(t, (n) => n.props?.["data-dsh-panel-drag"] === "prototype-preview")!;
    const stop = { preventDefault: () => undefined, stopPropagation: () => undefined };
    (header.props!.onPointerDown as (e: unknown) => void)({ clientX: 1200, clientY: 60, target: null, ...stop });
    listeners.pointermove.forEach((fn) => fn({ clientX: 1202, clientY: 62 }));
    listeners.pointerup.forEach((fn) => fn({}));
    expect(find(tree(), (n) => n.props?.["data-dsh-panel-id"] === "prototype-preview")?.props?.["data-docked"]).toBe("true");

    internals.undockPanel("prototype-preview");
    expect(find(tree(), (n) => n.props?.["data-dsh-panel-id"] === "prototype-preview")?.props?.["data-docked"]).toBe("false");
    internals.redockPanel("prototype-preview");
    expect(find(tree(), (n) => n.props?.["data-dsh-panel-id"] === "prototype-preview")?.props?.["data-docked"]).toBe("true");
  });

  it("flips virtual cursor badges on the right dock, resolves background dock-tab anchors, and ships pure ES5 dock fragments", () => {
    const dockNode = { getBoundingClientRect: () => ({ left: 1260, top: 102, width: 84, height: 26 }) };
    const loaded = mountOverlay({
      dom: {
        querySelector: (sel: string) => (sel === '[data-dock-tab="task-board"]' ? dockNode : null),
        querySelectorAll: () => [],
      },
    });
    loaded.FakeEventSource.last?.onmessage?.({
      data: JSON.stringify({
        event: "agent.cursor",
        agentId: "w-right",
        roleName: "执行代理",
        roleId: "worker.dev",
        anchorId: "ticket:T-0009",
        action: "wb_submit",
        phase: "execution",
      }),
    });
    const t = loaded.tree();
    const cursorEl = find(t, (n) => n.props?.["data-cursor-agent"] === "w-right");
    expect(cursorEl).toBeDefined();
    expect(cursorEl?.props?.["data-flip"]).toBe("true");

    for (const fileName of ["06-style-dock.js", "07-style-fleet.js", "22-offpeak.js", "26-dock.js", "39-fleet-graph.js", "41-fleet-demo.js", "52-neural-links.js", "70-hotswap.js"]) {
      const fragment = readFileSync(fileURLToPath(new URL(`./client/${fileName}`, import.meta.url)), "utf8");
      expect(fragment).not.toMatch(/=>/);
      expect(fragment).not.toMatch(/\bconst\b/);
      expect(fragment).not.toMatch(/\blet\b/);
      expect(fragment).not.toContain("`");
    }
    expect(loaded.source).toContain("evaluateBundleViaScript");
  });

  it("renders deep-space formation topology graph, mini pipeline bar, neural tether beams, and tactical cursors 2.0", () => {
    const anchors: Record<string, { left: number; top: number; width: number; height: number }> = {
      '[data-cursor-anchor="node:sec-1"]': { left: 980, top: 140, width: 320, height: 90 },
      '[data-cursor-anchor="ticket:T-0001"]': { left: 1020, top: 520, width: 280, height: 70 },
    };
    const mounted = mountOverlay({
      dom: {
        querySelector: (sel: string) => (anchors[sel] ? { getBoundingClientRect: () => anchors[sel] } : null),
        querySelectorAll: () => [],
      },
    });
    const { internals, tree, setIntervalCalls } = mounted;
    internals.store.set({
      blueprint: { version: 2, title: "星图测试", overview: "", principles: [], nodes: [{ id: "sec-1", title: "交互台面" }], scratchpad: [] },
      tickets: [{ ticketId: "T-0001", nodeId: "sec-1", title: "拓扑渲染", roleId: "worker.dev", column: "inProgress" }],
      events: [{ id: "e-1", actor: "主控编排", summary: "派发工单 T-0001", at: new Date().toISOString() }],
    });
    internals.openPanel("task-board", { pinned: true });
    let t = tree();
    expect(find(t, (n) => n.props?.["data-dsh-fleet-mini"] === "true")).toBeDefined();
    expect(find(t, (n) => n.props?.["data-fleet-open-graph"] === "true")).toBeDefined();

    internals.openPanel("activity-stream", { pinned: true });
    t = tree();
    expect(find(t, (n) => n.props?.["data-dsh-fleet-svg"] === "true")).toBeDefined();
    expect(find(t, (n) => n.type === "animateMotion")).toBeDefined();
    expect(textOf(t)).toContain("在岗角色");
    expect(textOf(t)).toContain("派发工单 T-0001");

    // Emit live multi-agent cursors so neural tether beams + 4-corner reticle + activity waveform render
    mounted.FakeEventSource.last?.onmessage?.({
      data: JSON.stringify({
        event: "agent.cursor",
        agentId: "coordinator",
        roleName: "主控编排",
        roleId: "coordinator",
        anchorId: "node:sec-1",
        action: "wb_plan",
        phase: "intent",
      }),
    });
    mounted.FakeEventSource.last?.onmessage?.({
      data: JSON.stringify({
        event: "agent.cursor",
        agentId: "worker.dev",
        roleName: "执行代理",
        roleId: "worker.dev",
        anchorId: "ticket:T-0001",
        ticketId: "T-0001",
        nodeId: "sec-1",
        action: "edit",
        phase: "execution",
      }),
    });
    t = tree();
    expect(find(t, (n) => n.props?.["data-cursor-neural"] === "true")).toBeDefined();
    const corners = collect(t, (n) => n.props?.className === "wb-halo-c");
    expect(corners.length).toBe(8);
    expect(find(t, (n) => n.props?.className === "wb-cursor-wave")).toBeDefined();
    expect(setIntervalCalls).toEqual([]);

    // 1:1 responsive scaling check: maximized panel renders bounded height & untruncated model IDs
    const modelState = {
      roleModels: {
        coordinator: { model: "gemini-4-neon-xhigh" },
        "qa.blackbox": { model: "gemini-4-carbon-high" },
      },
      roles: [{ id: "worker.dev", name: "开发执行", category: "worker" }],
      tickets: [],
      events: [],
      blueprint: { nodes: [] },
      previews: { versions: [] },
    };
    const wideModel = internals.buildFleetModel(modelState, { w: 1500, h: 820 }) as {
      cw: number; ch: number; wide: boolean; nodes: Array<{ id: string; sub: string }>;
    };
    expect(wideModel.wide).toBe(true);
    expect(wideModel.cw).toBeGreaterThan(1400);
    expect(wideModel.ch).toBeLessThanOrEqual(280);
    expect(wideModel.nodes.find((n) => n.id === "coord")?.sub).toBe("gemini-4-neon-xhigh");
    expect(wideModel.nodes.find((n) => n.id === "qa")?.sub).toBe("gemini-4-carbon-high");

    const dockModel = internals.buildFleetModel(modelState, { w: 388, h: 540 }) as {
      cw: number; ch: number; wide: boolean;
    };
    expect(dockModel.wide).toBe(false);
    expect(dockModel.cw).toBeLessThan(388);
    expect(dockModel.ch).toBeLessThanOrEqual(270);

    // Role-aware off-peak UI: Settings mode selector + refresh, Task Board status chip + backlog urgent bypass (no setInterval)
    internals.store.set({
      offpeak: {
        mode: "new-only",
        status: "peak",
        msUntilSwitch: 5400000,
        deferredCount: 1,
        holidayYear: 2026,
        holidayCount: 28,
        schedule: { windows: [{ label: "09:00-12:00" }, { label: "14:00-18:00" }] },
        errors: [],
      },
      tickets: [{ ticketId: "T-0099", nodeId: "sec-1", title: "峰值待派工单", roleId: "worker.dev", column: "backlog" }],
      ticketsSnapshot: {
        columns: {
          backlog: [{ ticketId: "T-0099", nodeId: "sec-1", title: "峰值待派工单", roleId: "worker.dev" }],
          inProgress: [], inReview: [], done: [],
        },
        nodeProgress: {},
      },
    });
    internals.openPanel("workbench.settings", { pinned: true });
    const settingsTree = tree();
    expect(find(settingsTree, (n) => n.props?.["data-offpeak-mode"] === "true")?.props?.value).toBe("new-only");
    expect(find(settingsTree, (n) => n.props?.["data-offpeak-refresh"] === "true")).toBeDefined();
    expect(textOf(settingsTree)).toContain("09:00-12:00");

    internals.openPanel("task-board", { pinned: true });
    const boardTree = tree();
    expect(find(boardTree, (n) => n.props?.["data-offpeak-board-chip"] === "true")).toBeDefined();
    expect(find(boardTree, (n) => n.props?.["data-urgent-exempt"] === "T-0099")).toBeDefined();
    expect(textOf(boardTree)).toContain("等谷价×1");
    expect(setIntervalCalls).toEqual([]);
  });

  it("fans out clustered cursors in a semicircle, handles surface focus, errand skipQa, dynamic mobileCompanion install, and safe links", async () => {
    const scrolled: unknown[] = [];
    const fetchCalls: Array<{ url: string; method?: string; body?: string }> = [];
    const anchors: Record<string, { left: number; top: number; width: number; height: number }> = {
      '[data-cursor-anchor="ticket:T-0001"]': { left: 600, top: 400, width: 200, height: 60 },
    };
    let installedCompanion = false;
    const mounted = mountOverlay({
      timers: {
        setTimeout: (fn: () => void) => { fn(); return 1; },
        clearTimeout: () => undefined,
      },
      dom: {
        querySelector: (sel: string) => (anchors[sel]
          ? {
            getBoundingClientRect: () => anchors[sel],
            scrollIntoView: (opts: unknown) => scrolled.push(opts),
            style: {},
          }
          : null),
        querySelectorAll: () => [],
      },
      fetchImpl: async (url, init) => {
        fetchCalls.push({ url, method: init?.method, body: init?.body });
        if (url.includes("/remote/seed-adapter")) {
          installedCompanion = true;
          return {
            ok: true,
            json: async () => ({ ok: true, targetDir: "~/.dsh/workbench-v2/parts", nextStep: "已装入 mobile-companion.mjs" }),
          };
        }
        if (url.includes("/state")) {
          return {
            ok: true,
            json: async () => ({
              panels: [{ id: "remote-commander", title: "手机遥控与远程通知", icon: "📱" }],
              parts: [],
              ...(installedCompanion ? {
                mobileCompanion: {
                  lanPort: 8952,
                  lanListening: true,
                  candidateUrls: ["http://192.168.1.5:8952"],
                  mobileDevice: { online: true, deviceName: "Companion-01" },
                },
              } : {}),
            }),
          };
        }
        return { ok: true, json: async () => ({ ok: true }) };
      },
    });
    const { internals, tree, setIntervalCalls } = mounted;

    // 3 cursors on the same target fan out while keeping original halo box
    const clustered = internals.applyCursorFlocking([
      { c: { agentId: "worker.errand" }, p: { x: 700, y: 450, left: 600, top: 400, w: 200, h: 60 } },
      { c: { agentId: "coordinator" }, p: { x: 700, y: 450, left: 600, top: 400, w: 200, h: 60 } },
      { c: { agentId: "worker.dev" }, p: { x: 700, y: 450, left: 600, top: 400, w: 200, h: 60 } },
    ]);
    const coords = clustered.map((item) => `${item.p.x},${item.p.y}`);
    expect(new Set(coords).size).toBe(3);
    expect(clustered[0].p).toMatchObject({ left: 600, top: 400, w: 200, h: 60 });

    // Surface focus applies preview version + fleetView + dedups repeat focus
    internals.applySurface({
      panels: [{ panelId: "prototype-preview", focus: { tab: "compare", previewVersionId: "v2", ticketId: "T-0001" } }],
    });
    expect(internals.store.get().previewMode).toBe("compare");
    expect(internals.store.get().selectedPreviewId).toBe("v2");
    expect(scrolled).toHaveLength(1);
    internals.applySurface({
      panels: [{ panelId: "prototype-preview", focus: { tab: "compare", previewVersionId: "v2", ticketId: "T-0001" } }],
    });
    expect(scrolled).toHaveLength(1);

    // Without mobileCompanion, fallback roles stay general-purpose (no worker.errand) and human node shows local/bridge status
    const baseFleet = internals.buildFleetModel({
      roles: [],
      tickets: [],
      events: [],
      blueprint: { nodes: [] },
      previews: { versions: [] },
      remoteCommander: { enabled: false },
    }, { w: 1200, h: 700 }) as { nodes: Array<{ id: string; sub: string }> };
    expect(baseFleet.nodes.some((n) => n.id === "role-worker.errand")).toBe(false);
    expect(baseFleet.nodes.find((n) => n.id === "human")?.sub).toBe("桌面指令");

    // Fleet model supports worker.errand skipQa direct edge & mobileCompanion.mobileDevice name
    const fleet = internals.buildFleetModel({
      roles: [
        { id: "worker.dev", name: "开发执行", category: "worker", color: "#7b61ff" },
        { id: "worker.errand", name: "外勤轻骑", category: "worker", icon: "🏃", color: "#0ea5e9", skipQa: true },
      ],
      tickets: [{ ticketId: "T-0004", title: "外勤比价", roleId: "worker.errand", column: "inProgress", skipQa: true }],
      events: [],
      blueprint: { nodes: [] },
      previews: { versions: [] },
      remoteCommander: { enabled: true },
      mobileCompanion: { lanListening: true, mobileDevice: { online: true, deviceName: "Pocket Companion" } },
    }, { w: 1200, h: 700 }) as {
      nodes: Array<{ id: string; sub: string }>;
      edges: Array<{ id: string; tag?: string }>;
    };
    expect(fleet.nodes.find((n) => n.id === "human")?.sub).toContain("Pocket Companion");
    expect(fleet.edges.some((e) => e.id === "e-ws-tk-T-0004" && e.tag === "免QA直结")).toBe(true);

    // Remote companion: uninstalled state offers 1-click seed button; click installs template:"companion" and hydrates mobileCompanion
    internals.store.set({
      catalog: [{ id: "remote-commander", title: "手机遥控与远程通知", icon: "📱" }],
      mobileCompanion: null,
      remoteCommander: {
        enabled: true,
        mobileUiUrl: "http://127.0.0.1:8952/ui",
        guideEndpoint: "http://127.0.0.1:8952/guide",
      },
    });
    internals.openPanel("remote-commander", { pinned: true });
    const missingTree = tree();
    expect(textOf(missingTree)).toContain("无线移动伴侣生态零件（未装入）");
    const seedBtn = find(missingTree, (n) => n.props?.["data-seed-companion"] === "true");
    expect(seedBtn).toBeDefined();
    expect(textOf(seedBtn)).toContain("一键装入无线移动伴侣扩展零件");
    (seedBtn!.props!.onClick as () => void)();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const seedCall = fetchCalls.find((c) => c.url.includes("/remote/seed-adapter"));
    expect(seedCall).toBeDefined();
    expect(JSON.parse(String(seedCall!.body))).toEqual({ template: "companion", scope: "global" });
    const rcText = textOf(tree());
    expect(rcText).toContain("无线移动伴侣生态零件（在线）");
    expect(rcText).toContain("Companion-01");
    expect(rcText).toContain("192.168.1.5:8952");
    expect(find(tree(), (n) => n.props?.["data-seed-companion"] === "true")).toBeUndefined();

    expect(internals.safeLinkHref("javascript:alert(1)")).toBe("#");
    expect(internals.safeLinkHref("data:text/html,<script>")).toBe("#");
    expect(internals.safeLinkHref("https://example.com")).toBe("https://example.com");

    const flockingFrag = readFileSync(fileURLToPath(new URL("./client/02-cursor-iframe.js", import.meta.url)), "utf8");
    expect(flockingFrag).not.toContain("postMessage");
    expect(flockingFrag).not.toContain("__wbCursorQuery");
    expect(flockingFrag).not.toContain("disposeIframeCursorBridge");

    for (const fileName of ["00-core.js", "02-cursor-iframe.js", "24-surface-focus.js", "38-remote-commander.js", "39-fleet-graph.js", "36-ticket-mini.js"]) {
      const fragment = readFileSync(fileURLToPath(new URL(`./client/${fileName}`, import.meta.url)), "utf8");
      expect(fragment).not.toMatch(/=>/);
      expect(fragment).not.toMatch(/\bconst\b/);
      expect(fragment).not.toMatch(/\blet\b/);
      expect(fragment).not.toContain("`");
      expect(fragment).not.toContain("setInterval(");
    }
    expect(setIntervalCalls).toEqual([]);
  });

  it("renders bidirectional role & ticket chat bubbles, clickable Star-Map role nodes + sync arcs, clickable cursors, and pure ES5 fragments", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const mounted = mountOverlay({
      dom: {
        querySelector: (sel: string) =>
          sel.includes("panel:blueprint") || sel.includes("ticket:T-0001")
            ? { getBoundingClientRect: () => ({ left: 820, top: 220, width: 240, height: 80 }) }
            : null,
        querySelectorAll: () => [],
      },
      fetchImpl: (url, init) => {
        calls.push({ url, method: init?.method, body: init?.body });
        if (url.includes("/dialogue") && (!init?.method || init.method === "GET")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, items: [] }) });
        }
        if (url.includes("/state")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ workspaceDir: "/ws-chat", timelineTail: [] }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, queued: true, data: {} }) });
      },
    });
    const { internals, tree, FakeEventSource, setIntervalCalls } = mounted;

    internals.store.set({
      tickets: [
        { ticketId: "T-0001", title: "分块解析", roleId: "worker.dev", column: "inProgress" },
        { ticketId: "T-0002", title: "趋势图脚本", roleId: "worker.research", column: "inReview" },
      ],
      questions: [{ questionId: "Q-99", ticketId: "T-0002", topic: "chart", question: "选 1080p 还是 4K？", options: ["1080p", "4K"] }],
      events: [
        {
          id: "ev-sync-1", kind: "sync", topic: "schema-sync", actor: "worker.dev", to: "@T-0002",
          summary: "已输出 Schema", data: { ticketId: "T-0001", roleId: "worker.dev" }, at: "2026-12-09T10:00:00Z",
        },
        {
          id: "ev-sync-2", kind: "sync", topic: "need-decision", actor: "worker.research", to: "@coordinator",
          summary: "趋势图导出分辨率选择？",
          data: { ticketId: "T-0002", roleId: "worker.research", needDecision: true, options: ["1080p", "4K"], questionId: "Q-99" },
          at: "2026-12-09T10:01:00Z",
        },
        {
          id: "ev-sync-3", kind: "sync", topic: "dialogue.chat", actor: "human", to: "@coordinator",
          summary: "主控请跟进 BOM 默认值", data: { fromRole: "human" }, at: "2026-12-09T10:02:00Z",
        },
      ],
    });

    // 1. Star-Map clickable role nodes + sync pulse arcs
    internals.openPanel("activity-stream", { pinned: true });
    let t = tree();
    const coordNode = find(t, (n) => n.props?.["data-fleet-node"] === "coord");
    const qaNode = find(t, (n) => n.props?.["data-fleet-node"] === "qa");
    const tkNode = find(t, (n) => n.props?.["data-fleet-node"] === "tk-T-0001");
    expect(coordNode?.props?.["data-clickable"]).toBe("true");
    expect(qaNode?.props?.["data-clickable"]).toBe("true");
    expect(tkNode?.props?.["data-clickable"]).toBe("true");
    expect(collect(t, (n) => typeof n.props?.["data-fleet-sync-arc"] === "string").length).toBeGreaterThanOrEqual(2);

    // Clicking coord opens Role Floating Chat Window for @coordinator
    (coordNode!.props!.onClick as () => void)();
    t = tree();
    const roleChat = find(t, (n) => n.props?.["data-dsh-role-chat"] === "true");
    expect(roleChat).toBeDefined();
    expect(roleChat?.props?.["data-chat-target"]).toBe("@coordinator");
    const bubbles = collect(roleChat!, (n) => n.props?.["data-chat-msg"] === "true");
    expect(bubbles.some((b) => b.props?.["data-side"] === "right")).toBe(true);
    expect(bubbles.some((b) => b.props?.["data-side"] === "left" && textOf(b).includes("→ @coordinator"))).toBe(true);

    // Quick-decision pill inside bubble calls resolve_question
    const optBtn = find(roleChat!, (n) => n.props?.["data-decision-opt"] === "1080p");
    expect(optBtn).toBeDefined();
    (optBtn!.props!.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.some((c) => c.url.includes("/tool") && String(c.body).includes("resolve_question") && String(c.body).includes("1080p"))).toBe(true);

    // Target switcher + IME guard + POST /dialogue optimistic bubble
    const qaPill = find(tree(), (n) => n.props?.["data-chat-target-pill"] === "@qa.blackbox");
    expect(qaPill).toBeDefined();
    (qaPill!.props!.onClick as () => void)();
    const input = find(tree(), (n) => n.props?.["data-role-chat-input"] === "true");
    (input!.props!.onChange as (e: unknown) => void)({ target: { value: "优先验证大文件流式" } });
    (find(tree(), (n) => n.props?.["data-role-chat-input"] === "true")!.props!.onKeyDown as (e: unknown) => void)({
      key: "Enter", isComposing: true, preventDefault: () => undefined,
    });
    expect(calls.some((c) => c.url.includes("/dialogue") && c.method === "POST")).toBe(false);
    (find(tree(), (n) => n.props?.["data-role-chat-send"] === "true")!.props!.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    const postDial = calls.find((c) => c.url.includes("/dialogue") && c.method === "POST");
    expect(postDial).toBeDefined();
    expect(JSON.parse(String(postDial!.body))).toMatchObject({ target: "@qa.blackbox", message: "优先验证大文件流式", actor: "human" });

    // Close role chat & click ticket node -> opens Ticket Mini-Window straight on 💬 双向对话 tab
    (find(tree(), (n) => n.props?.["data-role-chat-close"] === "true")!.props!.onClick as () => void)();
    expect(internals.store.get().roleChatTarget).toBeNull();
    (tkNode!.props!.onClick as () => void)();
    t = tree();
    expect(find(t, (n) => n.props?.["data-dsh-ticket-mini"] === "true")).toBeDefined();
    expect(find(t, (n) => n.props?.["data-role-chat-view"] === "@T-0001")).toBeDefined();
    expect(textOf(t)).toContain("💬 双向对话");

    // 2. Virtual Cursors: coordinator badge click opens @coordinator chat; worker 💬 pill opens @T-0001 chat
    FakeEventSource.last?.onmessage?.({
      data: JSON.stringify({ event: "agent.cursor", agentId: "coord-c", roleName: "主控编排", roleId: "coordinator", anchorId: "panel:blueprint", action: "wb_plan" }),
    });
    FakeEventSource.last?.onmessage?.({
      data: JSON.stringify({ event: "agent.cursor", agentId: "work-c", roleName: "执行代理", roleId: "worker.dev", anchorId: "ticket:T-0001", ticketId: "T-0001", action: "edit" }),
    });
    const coordBadge = find(tree(), (n) => n.props?.["data-cursor-badge"] === "coord-c");
    (coordBadge!.props!.onClick as (ev: { stopPropagation: () => void }) => void)({ stopPropagation: () => undefined });
    expect((internals.store.get().roleChatTarget as { target: string })?.target).toBe("@coordinator");
    const workerChatPill = find(tree(), (n) => n.props?.["data-cursor-chat"] === "work-c");
    (workerChatPill!.props!.onClick as (ev: { stopPropagation: () => void }) => void)({ stopPropagation: () => undefined });
    expect((internals.store.get().roleChatTarget as { target: string; ticketId: string })).toMatchObject({ target: "@T-0001", ticketId: "T-0001" });

    // 3. ES5 + LOC <= 335 (and 34-role-chat.js <= 280, 51-beam-pulses.js <= 160, 25-layout.js <= 334, 37-a-qr-svg.js <= 250, 38-remote-commander.js <= 334) + zero setInterval(
    const chatSrc = readFileSync(fileURLToPath(new URL("./client/34-role-chat.js", import.meta.url)), "utf8");
    expect(chatSrc.split(/\r?\n/).length).toBeLessThanOrEqual(280);
    const pulseSrc = readFileSync(fileURLToPath(new URL("./client/51-beam-pulses.js", import.meta.url)), "utf8");
    expect(pulseSrc.split(/\r?\n/).length).toBeLessThanOrEqual(160);
    const layoutSrc = readFileSync(fileURLToPath(new URL("./client/25-layout.js", import.meta.url)), "utf8");
    expect(layoutSrc.split(/\r?\n/).length).toBeLessThanOrEqual(334);
    const qrSrc = readFileSync(fileURLToPath(new URL("./client/37-a-qr-svg.js", import.meta.url)), "utf8");
    expect(qrSrc.split(/\r?\n/).length).toBeLessThanOrEqual(250);
    const rcSrc = readFileSync(fileURLToPath(new URL("./client/38-remote-commander.js", import.meta.url)), "utf8");
    expect(rcSrc.split(/\r?\n/).length).toBeLessThanOrEqual(334);
    for (const fileName of ["07-style-fleet.js", "10-store.js", "15-api.js", "16-ticket-api.js", "25-layout.js", "26-dock.js", "33-fleet-telemetry.js", "34-role-chat.js", "35-a-preview-body.js", "35-bodies.js", "36-ticket-mini.js", "37-a-qr-svg.js", "37-companion-pair.js", "38-remote-commander.js", "39-fleet-graph.js", "40-panel.js", "50-cursors.js", "51-beam-pulses.js", "52-neural-links.js", "60-overlay.js", "70-hotswap.js"]) {
      const fragment = readFileSync(fileURLToPath(new URL(`./client/${fileName}`, import.meta.url)), "utf8");
      expect(fragment.split(/\r?\n/).length).toBeLessThanOrEqual(335);
      expect(fragment).not.toMatch(/=>/);
      expect(fragment).not.toMatch(/\bconst\b/);
      expect(fragment).not.toMatch(/\blet\b/);
      expect(fragment).not.toContain("`");
      expect(fragment).not.toContain("setInterval(");
    }
    expect(setIntervalCalls).toEqual([]);
  });

  it("renders Star-Map live tool telemetry dial, worktree-preserving recycle wrench, and :8953 companion pair controls", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    let pairedUrl = "";
    const mounted = mountOverlay({
      timers: {
        setTimeout: (fn: () => void) => { fn(); return 1; },
        clearTimeout: () => undefined,
      },
      dom: { querySelector: () => null, querySelectorAll: () => [] },
      fetchImpl: async (url, init) => {
        calls.push({ url, method: init?.method, body: init?.body });
        if (url.includes("/sessions/recycle")) {
          const b = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
          return {
            ok: true,
            json: async () => ({
              ok: true,
              oldSessionId: b.sessionId || "sess-w2",
              newSessionId: "sess-recycled-99",
              roleId: b.roleId || "worker.research",
              ticketId: b.ticketId,
            }),
          };
        }
        if (url.includes("/remote/mobile/discover")) {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              found: "192.168.1.88:8953",
              candidates: ["192.168.1.88:8953"],
              devices: [{ host: "192.168.1.88:8953", name: "Phone-8953" }],
              pairError: "",
              message: "发现局域网手机 192.168.1.88:8953",
            }),
          };
        }
        if (url.includes("/remote/mobile/pair")) {
          const b = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
          pairedUrl = `http://${String(b.phoneHost || "192.168.1.88:8953")}`;
          return { ok: true, json: async () => ({ ok: true, paired: true, companionUrl: pairedUrl }) };
        }
        if (url.includes("/ticket?")) {
          return {
            ok: true,
            json: async () => ({
              ticketId: "T-0002",
              column: "in-progress",
              meta: { roleId: "worker.research", workerSessionId: "sess-w2" },
              liveFeed: [],
              timeline: [],
            }),
          };
        }
        if (url.includes("/dialogue")) {
          return { ok: true, json: async () => ({ ok: true, items: [] }) };
        }
        if (url.includes("/state")) {
          return {
            ok: true,
            json: async () => ({
              panels: [
                { id: "activity-stream", title: "实时事件流", icon: "⚡" },
                { id: "remote-commander", title: "手机遥控与远程通知", icon: "📱" },
              ],
              parts: [],
              tickets: [
                { ticketId: "T-0001", title: "流式解析", roleId: "worker.dev", column: "inProgress" },
                { ticketId: "T-0002", title: "趋势图脚本", roleId: "worker.research", column: "inProgress" },
              ],
              sessionActivity: {
                "sess-w1": {
                  sessionId: "sess-w1",
                  roleId: "worker.dev",
                  ticketId: "T-0001",
                  activeTool: { name: "run_command", summary: "npm test", startedAt: new Date(Date.now() - 12000).toISOString() },
                  turnState: "running",
                  updatedAt: new Date().toISOString(),
                },
                "sess-w2": {
                  sessionId: "sess-w2",
                  roleId: "worker.research",
                  ticketId: "T-0002",
                  turnState: "idle_unsubmitted",
                  updatedAt: new Date().toISOString(),
                },
              },
              remoteCommander: { enabled: true, mobileUiUrl: "/api/workbench-v2/remote/ui", guideEndpoint: "/api/workbench-v2/remote/guide" },
              mobileCompanion: {
                lanPort: 8952,
                lanListening: true,
                candidateUrls: ["http://192.168.1.5:8952"],
                outbound: pairedUrl ? { active: true, companionUrl: pairedUrl, paired: true, relayedCount: 1 } : { active: false },
                mobileDevice: { online: Boolean(pairedUrl), deviceName: "Phone-8953" },
              },
            }),
          };
        }
        return { ok: true, json: async () => ({ ok: true }) };
      },
    });
    const { internals, tree, FakeEventSource } = mounted;
    internals.loadState();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));

    // 1. Star-Map displays activeTool dial and idle_unsubmitted warning + SSE live update
    internals.openPanel("activity-stream", { pinned: true });
    let t = tree();
    const tk1Node = find(t, (n) => n.props?.["data-fleet-node"] === "tk-T-0001");
    const tk2Node = find(t, (n) => n.props?.["data-fleet-node"] === "tk-T-0002");
    expect(textOf(tk1Node)).toContain("🛠️ run_command");
    expect(textOf(tk2Node)).toContain("⏸️ 已停轮次·未交单");
    expect(tk2Node?.props?.["data-telemetry-tone"]).toBe("warn");

    // SSE session.activity updates QA node telemetry live without polluting events list
    const evCountBefore = (internals.store.get().events as unknown[]).length;
    FakeEventSource.last?.onmessage?.({
      data: JSON.stringify({
        event: "session.activity",
        sessionId: "sess-qa",
        roleId: "qa.blackbox",
        activeTool: { name: "wb_review", summary: "检查沙盘", startedAt: new Date().toISOString() },
        turnState: "running",
        updatedAt: new Date().toISOString(),
      }),
    });
    expect((internals.store.get().events as unknown[]).length).toBe(evCountBefore);
    expect(textOf(find(tree(), (n) => n.props?.["data-fleet-node"] === "qa"))).toContain("🛠️ wb_review");

    // 2. Single-slot recycle wrench in Star-Map, Ticket Mini-Window, and Role Chat (and absent on coordinator)
    const starRecycleBtn = find(tree(), (n) => n.props?.["data-slot-recycle"] === "true" && n.props?.["data-recycle-target"] === "T-0002");
    expect(starRecycleBtn).toBeDefined();
    (starRecycleBtn!.props!.onClick as (ev: { stopPropagation: () => void }) => void)({ stopPropagation: () => undefined });
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.some((c) => c.url.includes("/sessions/recycle") && c.method === "POST" && String(c.body).includes("T-0002"))).toBe(true);

    // Ticket Mini-Window shows telemetry pill + recycle button
    internals.openPanel("task-board", { pinned: true });
    (tk2Node!.props!.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    const miniWin = find(tree(), (n) => n.props?.["data-dsh-ticket-mini"] === "true");
    expect(textOf(miniWin)).toContain("⏸️ 已停轮次·未交单");
    const miniRecycleBtn = find(miniWin!, (n) => n.props?.["data-slot-recycle"] === "true");
    expect(miniRecycleBtn).toBeDefined();
    calls.length = 0;
    (miniRecycleBtn!.props!.onClick as (ev: { stopPropagation: () => void }) => void)({ stopPropagation: () => undefined });
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.some((c) => c.url.includes("/sessions/recycle") && String(c.body).includes("T-0002"))).toBe(true);

    // Role Chat Window: coordinator has NO recycle button, worker/qa DOES
    const coordNode = find(tree(), (n) => n.props?.["data-fleet-node"] === "coord");
    const qaNode = find(tree(), (n) => n.props?.["data-fleet-node"] === "qa");
    (coordNode!.props!.onClick as () => void)();
    expect(find(find(tree(), (n) => n.props?.["data-dsh-role-chat"] === "true")!, (n) => n.props?.["data-slot-recycle"] === "true")).toBeUndefined();
    (qaNode!.props!.onClick as () => void)();
    const roleRecycleBtn = find(find(tree(), (n) => n.props?.["data-dsh-role-chat"] === "true")!, (n) => n.props?.["data-slot-recycle"] === "true");
    expect(roleRecycleBtn).toBeDefined();
    calls.length = 0;
    (roleRecycleBtn!.props!.onClick as (ev: { stopPropagation: () => void }) => void)({ stopPropagation: () => undefined });
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.some((c) => c.url.includes("/sessions/recycle") && String(c.body).includes("qa.blackbox"))).toBe(true);

    // 3. Zero-firewall scan & pair controls in Remote Commander companion card
    internals.openPanel("remote-commander", { pinned: true });
    const discoverBtn = find(tree(), (n) => n.props?.["data-companion-discover"] === "true");
    expect(discoverBtn).toBeDefined();
    expect(textOf(tree())).toContain("📡 自动探测局域网手机 (UDP / 子网 / 本地隧道)");
    (discoverBtn!.props!.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.some((c) => c.url.includes("/remote/mobile/discover") && c.method === "POST")).toBe(true);

    const hostInput = find(tree(), (n) => n.props?.["data-companion-host-input"] === "true");
    const codeInput = find(tree(), (n) => n.props?.["data-companion-code-input"] === "true");
    (hostInput!.props!.onChange as (e: unknown) => void)({ target: { value: "192.168.1.88:8953" } });
    (codeInput!.props!.onChange as (e: unknown) => void)({ target: { value: "654321" } });
    const pairBtn = find(tree(), (n) => n.props?.["data-companion-pair"] === "true");
    (pairBtn!.props!.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    const pairCall = calls.find((c) => c.url.includes("/remote/mobile/pair") && c.method === "POST");
    expect(pairCall).toBeDefined();
    expect(JSON.parse(String(pairCall!.body))).toEqual({ phoneHost: "192.168.1.88:8953", pairingCode: "654321" });
    expect(textOf(tree())).toContain("🟢 免防火墙直连在线");
  });

  it("enforces same-origin sandbox + safeFrameUrl + video preview, split dock tabs, layout pin/focus preservation, micro-drift, bidirectional beam pulses, mini-ticket drag cleanup, webhook clear, and session unsubscribe", async () => {
    let subCb: ((v: unknown) => void) | undefined;
    let fakeNow = 10_000;
    const pendingTimeouts: Array<{ fn: () => void; ms: number }> = [];
    const mounted = mountOverlay({
      now: () => fakeNow,
      timers: {
        setTimeout: (fn: () => void, ms = 0) => {
          pendingTimeouts.push({ fn, ms });
          return pendingTimeouts.length;
        },
        clearTimeout: () => undefined,
      },
      dom: {
        querySelector: (sel: string) => {
          if (sel.includes("panel:blueprint")) return { getBoundingClientRect: () => ({ left: 960, top: 80, width: 280, height: 90 }) };
          if (sel.includes("panel:task-board")) return { getBoundingClientRect: () => ({ left: 960, top: 460, width: 280, height: 90 }) };
          if (sel.includes("dsh-workbench-capsule")) return { getBoundingClientRect: () => ({ left: 1320, top: 820, width: 96, height: 34 }) };
          return null;
        },
        querySelectorAll: () => [],
      },
      fetchImpl: async (url, init) => {
        if (url.includes("/remote/config")) {
          const b = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
          return { ok: true, json: async () => ({ ok: true, state: { enabled: true, webhookUrl: String(b.webhookUrl || "") } }) };
        }
        return { ok: true, json: async () => ({ ok: true, panels: [{ id: "remote-commander", title: "手机遥控与远程通知", icon: "📱" }], parts: [] }) };
      },
    });
    const { internals, tree, listeners, FakeEventSource } = mounted;

    // 1. 35-bodies.js: true same-origin sandbox, safeFrameUrl, external plugin iframe, and <video> preview
    internals.store.set({
      catalog: [
        { id: "prototype-preview", title: "原型沙盘", icon: "🏔" },
        { id: "remote-commander", title: "手机遥控与远程通知", icon: "📱" },
        { id: "ext-ok", title: "外部工具", group: "plugin", entryUrl: "https://plugin.example.com/ui" },
        { id: "ext-bad", title: "危险外链", group: "plugin", entryUrl: "javascript:alert(1)" },
      ],
      previews: {
        currentVersionId: "v-html",
        versions: [
          { versionId: "v-html", filePath: "sandbox/index.html", label: "HTML" },
          { versionId: "v-js", url: "javascript:alert(1)", label: "BadJS" },
          { versionId: "v-data", url: "data:text/html,<script>", label: "BadData" },
          { versionId: "v-mp4", url: "https://cdn.example.com/demo.mp4", label: "MP4" },
        ],
      },
      selectedPreviewId: "v-html",
    });
    internals.openPanel("prototype-preview", { pinned: true });
    const pvIframe = find(tree(), (n) => n.type === "iframe" && String(n.props?.src).includes("/preview/v-html/"));
    expect(pvIframe?.props?.sandbox).toBe("allow-scripts allow-forms allow-same-origin allow-modals allow-popups");

    internals.store.set({ selectedPreviewId: "v-js" });
    expect(find(tree(), (n) => n.type === "iframe" && n.props?.title === "BadJS")?.props?.src).toBe("about:blank");
    internals.store.set({ selectedPreviewId: "v-data" });
    expect(find(tree(), (n) => n.type === "iframe" && n.props?.title === "BadData")?.props?.src).toBe("about:blank");

    internals.store.set({ selectedPreviewId: "v-mp4" });
    const videoEl = find(tree(), (n) => n.type === "video");
    expect(videoEl).toBeDefined();
    expect(videoEl?.props?.controls).toBe(true);
    expect(videoEl?.props?.playsInline).toBe(true);
    expect(videoEl?.props?.src).toBe("https://cdn.example.com/demo.mp4");

    internals.openPanel("ext-ok", { pinned: true });
    const extOkFrame = find(tree(), (n) => n.type === "iframe" && n.props?.["data-plugin-frame"] === "ext-ok");
    expect(extOkFrame?.props?.sandbox).toBe("allow-scripts allow-forms allow-same-origin allow-popups");
    internals.openPanel("ext-bad", { pinned: true });
    expect(find(tree(), (n) => n.type === "iframe" && n.props?.["data-plugin-frame"] === "ext-bad")).toBeUndefined();

    // 2. 26-dock.js + 40-panel.js: split mode keeps compact tab switcher strip visible for panels #3 and #4
    internals.closeAllPanels();
    internals.openPanel("prototype-preview", { pinned: true });
    internals.openPanel("blueprint", { pinned: true });
    internals.openPanel("task-board", { pinned: true });
    internals.openPanel("activity-stream", { pinned: true });
    internals.selectDockTab("blueprint");
    internals.toggleDockSplit();
    const splitTree = tree();
    const splitBar = find(splitTree, (n) => n.props?.["data-dsh-dock-bar"] === "true");
    expect(splitBar).toBeDefined();
    expect(splitBar?.props?.["data-split"]).toBe("true");
    expect(collect(splitBar, (n) => typeof n.props?.["data-dock-tab"] === "string")).toHaveLength(4);

    // 3. 25-layout.js: applySurface preserves activeDockId and manually pinned panels
    internals.pinPanel("prototype-preview"); // unpin -> false
    internals.pinPanel("prototype-preview"); // pin -> true (manualPin)
    internals.applySurface({
      panels: [
        { panelId: "blueprint", pinned: false },
        { panelId: "remote-commander", pinned: false },
      ],
    });
    expect(internals.store.get().activeDockId).toBe("blueprint");
    expect(internals.store.get().panels["prototype-preview"]?.pinned).toBe(true);

    // 4. 50-cursors.js + 52-neural-links.js: micro-drift changes cursor transform smoothly over time, pruneTrailsNow notifies live, IME guard on cursorPop
    const parseTransform = (node: VNode | undefined) => {
      const m = /translate3d\(([-\d.]+)px,([-\d.]+)px,0\)/.exec(String(node?.props?.style && (node.props.style as Record<string, unknown>).transform));
      return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
    };
    FakeEventSource.last?.onmessage?.({
      data: JSON.stringify({ event: "agent.cursor", agentId: "w-drift", roleName: "执行代理", roleId: "worker.dev", anchorId: "panel:blueprint", action: "edit" }),
    });
    const pos0 = parseTransform(find(tree(), (n) => n.props?.["data-cursor-agent"] === "w-drift"));
    fakeNow += 650;
    const pos1 = parseTransform(find(tree(), (n) => n.props?.["data-cursor-agent"] === "w-drift"));
    expect(pos0).not.toBeNull();
    expect(pos1).not.toBeNull();
    expect(Math.hypot(pos1!.x - pos0!.x, pos1!.y - pos0!.y)).toBeGreaterThan(0.5);

    pendingTimeouts.length = 0;
    FakeEventSource.last?.onmessage?.({
      data: JSON.stringify({ event: "agent.cursor", agentId: "w-drift", roleName: "执行代理", roleId: "worker.dev", anchorId: "panel:task-board", action: "edit" }),
    });
    tree();
    let liveNotified = false;
    const unsubLive = (internals as unknown as { attachLiveSub: (fn: () => void) => () => void }).attachLiveSub(() => { liveNotified = true; });
    fakeNow += 2000;
    const sweepTask = pendingTimeouts.find((t) => t.ms >= 1000 && t.ms <= 1300);
    expect(sweepTask).toBeDefined();
    sweepTask!.fn();
    expect(liveNotified).toBe(true);
    unsubLive();

    internals.store.set({
      cursors: {
        "w-pop": { agentId: "w-pop", roleName: "执行代理", roleId: "worker.dev", color: "#7b61ff", anchorId: "panel:task-board", ticketId: "T-0001", seenAt: fakeNow },
      },
      cursorPop: { agentId: "w-pop", ticketId: "T-0001", text: "" },
    });
    const popInput = find(tree(), (n) => n.props?.["data-cursor-pop-input"] === "w-pop")!;
    (popInput.props!.onChange as (e: unknown) => void)({ target: { value: "先补单元测试" } });
    expect(internals.store.get().cursorPop?.text).toBe("先补单元测试");
    (popInput.props!.onKeyDown as (e: unknown) => void)({ key: "Enter", isComposing: true, preventDefault: () => undefined });
    expect(internals.store.get().cursorPop).not.toBeNull();

    // 5. 51-beam-pulses.js: bidirectional outbound & inbound energy projectiles on Star-Map & Neural Links
    internals.openPanel("activity-stream", { pinned: true });
    FakeEventSource.last?.onmessage?.({
      data: JSON.stringify({ event: "remote.updated", actor: "human", summary: "急单：加急处理" }),
    });
    FakeEventSource.last?.onmessage?.({
      data: JSON.stringify({ event: "mobile.updated", direction: "outbound", actor: "qa.blackbox", summary: "验收完成" }),
    });
    const pulseTree = tree();
    expect(find(pulseTree, (n) => n.props?.["data-beam-pulse"] === "remote.updated" && n.props?.["data-pulse-direction"] === "inbound")).toBeDefined();
    expect(find(pulseTree, (n) => n.props?.["data-beam-pulse"] === "mobile.updated" && n.props?.["data-pulse-direction"] === "outbound")).toBeDefined();
    expect(collect(pulseTree, (n) => typeof n.props?.["data-neural-pulse"] === "string").length).toBeGreaterThanOrEqual(2);

    // 6. 36-ticket-mini.js: pointercancel & blur clean up resizing + maximize preserves/restores size
    internals.store.set({
      miniTicket: {
        ticketId: "T-0001", tab: "ticket", loading: false, data: {}, error: null,
        prefix: "用户追加", customPrefix: "", note: "", sending: false,
        pos: { x: 200, y: 120 }, size: { w: 640, h: 500 }, maximized: false, resizing: false,
      },
    });
    const miniResize = find(tree(), (n) => n.props?.["data-mini-resize"] === "true")!;
    (miniResize.props!.onPointerDown as (e: unknown) => void)({ clientX: 840, clientY: 620, button: 0, stopPropagation: () => {}, preventDefault: () => {} });
    expect(internals.store.get().miniTicket?.resizing).toBe(true);
    listeners.pointercancel.forEach((fn) => fn({}));
    expect(internals.store.get().miniTicket?.resizing).toBe(false);

    const maxBtn = find(tree(), (n) => n.props?.["data-mini-maximize"] === "true")!;
    (maxBtn.props!.onClick as () => void)();
    expect(internals.store.get().miniTicket?.maximized).toBe(true);
    (find(tree(), (n) => n.props?.["data-mini-maximize"] === "true")!.props!.onClick as () => void)();
    expect(internals.store.get().miniTicket?.maximized).toBe(false);
    expect(internals.store.get().miniTicket?.size).toEqual({ w: 640, h: 500 });

    // 7. 38-remote-commander.js: clearing remoteWebhookDraft back to "" does not snap back to old webhookUrl
    internals.openPanel("remote-commander", { pinned: true });
    internals.store.set({ remoteDevOpen: true, remoteCommander: { enabled: true, webhookUrl: "https://old.example/hook" } });
    const whInput = find(tree(), (n) => n.props?.["data-remote-webhook-input"] === "true")!;
    (whInput.props!.onChange as (e: unknown) => void)({ target: { value: "" } });
    expect(internals.store.get().remoteWebhookDraft).toBe("");
    expect(find(tree(), (n) => n.props?.["data-remote-webhook-input"] === "true")?.props?.value).toBe("");
    (find(tree(), (n) => n.props?.["data-remote-webhook-save"] === "true")!.props!.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(internals.store.get().remoteCommander?.webhookUrl).toBe("");
    expect(find(tree(), (n) => n.props?.["data-remote-webhook-input"] === "true")?.props?.value).toBe("");

    // 8. 60-overlay.js + 15-api.js: disposeRuntime unsubscribes sessions listener so old bundle never ghost-subscribes
    internals.subscribeSessions({
      get(key: string) {
        return key === "sessions" ? { activeSessionId: "sess-1", subscribe(cb: (v: unknown) => void) { subCb = cb; } } : null;
      },
    });
    expect(internals.store.get().sessionId).toBe("sess-1");
    internals.disposeRuntime();
    subCb!({ activeSessionId: "sess-ghost" });
    expect(internals.store.get().sessionId).toBe("sess-1");
  });

  it("handles real /remote/mobile/discover pairError contract, lanFallbackFrom, LAN UI copy guard, QR SVG toggles, and ISO 18004 QR verification", async () => {
    const copied: string[] = [];
    let discoverCount = 0;
    let mockCompanion: Record<string, unknown> | null = null;
    let mockRc: Record<string, unknown> = { enabled: true, mobileUiUrl: "/api/workbench-v2/remote/ui" };
    const mounted = mountOverlay({
      locationOrigin: "http://127.0.0.1:8080",
      clipboard: {
        writeText: async (txt: string) => {
          copied.push(txt);
        },
      },
      fetchImpl: async (url) => {
        if (url.includes("/remote/mobile/discover")) {
          discoverCount += 1;
          return {
            ok: true,
            json: async () => ({
              ok: true,
              found: "192.168.1.88:8953",
              pairError: "需要输入手机端 6 位配对码",
              candidates: ["192.168.1.88:8953", "192.168.1.99:8953"],
              devices: [{ host: "192.168.1.88:8953", name: "Phone-A" }],
            }),
          };
        }
        if (url.includes("/remote/mobile/pair")) {
          return { ok: true, json: async () => ({ ok: true, paired: true, companionUrl: "http://192.168.1.88:8953" }) };
        }
        return {
          ok: true,
          json: async () => ({
            panels: [{ id: "remote-commander", title: "手机遥控与远程通知", icon: "📱" }],
            parts: [],
            remoteCommander: mockRc,
            mobileCompanion: mockCompanion,
          }),
        };
      },
    });
    const { internals, tree } = mounted;
    internals.loadState();
    await new Promise((r) => setTimeout(r, 0));
    internals.openPanel("remote-commander", { pinned: true });

    // (c1) Without LAN gateway, copying localhost mobile UI warns clearly instead of pretending it works on mobile
    const copyLocalBtn = find(tree(), (n) => n.props?.["data-copy-mobile-ui"] === "true");
    expect(copyLocalBtn).toBeDefined();
    expect(find(tree(), (n) => n.props?.["data-mobile-ui-qr"] === "true")).toBeUndefined();
    (copyLocalBtn!.props!.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(copied.at(-1)).toBe("http://127.0.0.1:8080/api/workbench-v2/remote/ui");
    expect(internals.store.get().toast?.text).toBe("⚠ 当前未监听局域网网关，仅复制了本机回环地址（手机无法直接打开）");

    // (a) Real /remote/mobile/discover contract: overwrites stale draft, surfaces pairError, renders candidate pills, clears on pair
    mockRc = {
      enabled: true,
      mobileUiUrl: "/api/workbench-v2/remote/ui",
      lanMobileUiUrl: "http://192.168.1.5:8955/ui",
    };
    mockCompanion = {
      lanPort: 8955,
      lanFallbackFrom: 8952,
      lanListening: true,
      candidateUrls: ["http://192.168.1.5:8955"],
      outbound: { active: false },
    };
    internals.store.set({
      companionHostDraft: "10.0.0.1:9999",
      remoteCommander: mockRc,
      mobileCompanion: mockCompanion,
    });
    // (b) lanFallbackFrom renders port fallback hint
    expect(textOf(tree())).toContain("端口 8955 监听中（默认 8952 占用，已顺延）");

    const discoverBtn = find(tree(), (n) => n.props?.["data-companion-discover"] === "true")!;
    (discoverBtn.props!.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(discoverCount).toBe(1);
    expect(internals.store.get().companionHostDraft).toBe("192.168.1.88:8953");
    expect(internals.store.get().companionPairError).toBe("需要输入手机端 6 位配对码");
    expect(internals.store.get().toast?.text).toContain("发现手机 192.168.1.88:8953：需要输入手机端 6 位配对码");
    expect(textOf(find(tree(), (n) => n.props?.["data-companion-pair-error"] === "true"))).toContain("需要输入手机端 6 位配对码");
    expect(textOf(tree())).toContain("192.168.1.99:8953");

    const codeInput = find(tree(), (n) => n.props?.["data-companion-code-input"] === "true")!;
    (codeInput.props!.onChange as (e: unknown) => void)({ target: { value: "123456" } });
    (find(tree(), (n) => n.props?.["data-companion-pair"] === "true")!.props!.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(internals.store.get().companionPairError).toBe("");

    // (c2) With lanMobileUiUrl, Copy copies LAN URL (not 127.0.0.1) and QR buttons render valid SVG QR codes
    (find(tree(), (n) => n.props?.["data-copy-mobile-ui"] === "true")!.props!.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(copied.at(-1)).toBe("http://192.168.1.5:8955/ui");

    const lanQrBtn = find(tree(), (n) => n.props?.["data-mobile-ui-qr"] === "true")!;
    (lanQrBtn.props!.onClick as () => void)();
    const qrSvg = find(tree(), (n) => n.type === "svg" && n.props?.["data-qr-svg"] === "true");
    expect(qrSvg).toBeDefined();
    const qrPath = find(qrSvg!, (n) => n.type === "path");
    expect(qrPath).toBeDefined();
    expect(String(qrPath!.props?.d || "")).toContain("h1v1h-1z");

    // Candidate URL QR toggle also works
    const candQrBtn = find(tree(), (n) => n.props?.["data-companion-qr"] === "http://192.168.1.5:8955")!;
    (candQrBtn.props!.onClick as () => void)();
    const candSvg = find(tree(), (n) => n.type === "svg" && n.props?.["data-qr-svg"] === "true");
    expect(candSvg?.props?.["aria-label"]).toBe("http://192.168.1.5:8955");

    // (d) ISO 18004 mathematical QR verification: parse SVG <path> back into matrix, check finder/timing/BCH/RS-ECC & decode UTF-8!
    const qrSource = readFileSync(fileURLToPath(new URL("./client/37-a-qr-svg.js", import.meta.url)), "utf8");
    const qrSandbox: Record<string, unknown> = {
      C: { border: "#ccc", bgSoft: "#eee" },
      h: (type: unknown, props: Record<string, unknown>, ...children: unknown[]) => ({ type, props, children }),
    };
    runInNewContext(qrSource, qrSandbox);
    const qrApi = qrSandbox as unknown as {
      QR_L_SPECS: Array<number[] | null>;
      qrRsEcc: (data: number[], ecLen: number) => number[];
      qrMakeBase: (ver: number) => { n: number; mat: number[][]; fixed: boolean[][] };
      qrMaskCond: (m: number, r: number, c: number) => boolean;
      encodeQrMatrix: (text: string) => number[][];
    };

    const decodeAndVerifyQr = (mat: number[][]) => {
      const n = mat.length;
      const ver = (n - 17) / 4;
      for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
        for (let r = 0; r < 7; r += 1) {
          for (let c = 0; c < 7; c += 1) {
            const exp = r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4) ? 1 : 0;
            expect(mat[r0 + r][c0 + c]).toBe(exp);
          }
        }
      }
      for (let i = 8; i < n - 8; i += 1) {
        expect(mat[6][i]).toBe(i % 2 === 0 ? 1 : 0);
        expect(mat[i][6]).toBe(i % 2 === 0 ? 1 : 0);
      }
      expect(mat[n - 8][8]).toBe(1);
      const c1 = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
      let fmt1 = 0;
      let fmt2 = 0;
      for (let i = 0; i < 15; i += 1) {
        fmt1 = (fmt1 << 1) | mat[c1[i][0]][c1[i][1]];
        fmt2 = (fmt2 << 1) | (i < 7 ? mat[n - 1 - i][8] : mat[8][n - 15 + i]);
      }
      expect(fmt1).toBe(fmt2);
      const unmaskedFmt = fmt1 ^ 0x5412;
      expect((unmaskedFmt >> 13) & 3).toBe(1);
      const mask = (unmaskedFmt >> 10) & 7;
      const base = qrApi.qrMakeBase(ver);
      const bits: number[] = [];
      let dir = -1;
      for (let col = n - 1; col > 0; col -= 2) {
        if (col === 6) col -= 1;
        for (let s = 0; s < n; s += 1) {
          const r = dir === -1 ? n - 1 - s : s;
          for (let d = 0; d < 2; d += 1) {
            const c = col - d;
            if (base.fixed[r][c]) continue;
            bits.push(mat[r][c] ^ (qrApi.qrMaskCond(mask, r, c) ? 1 : 0));
          }
        }
        dir = -dir;
      }
      const spec = qrApi.QR_L_SPECS[ver]!;
      const [, totalData, ecLen, b1, d1, b2, d2] = spec;
      const numBlocks = b1 + b2;
      const rawCw: number[] = [];
      for (let i = 0; i < totalData + ecLen * numBlocks; i += 1) {
        let byte = 0;
        for (let k = 0; k < 8; k += 1) byte = (byte << 1) | bits[i * 8 + k];
        rawCw.push(byte);
      }
      const dataBlocks: number[][] = Array.from({ length: numBlocks }, () => []);
      const eccBlocks: number[][] = Array.from({ length: numBlocks }, () => []);
      let idx = 0;
      for (let c = 0; c < Math.max(d1, d2); c += 1) {
        for (let u = 0; u < numBlocks; u += 1) {
          if (c < (u < b1 ? d1 : d2)) dataBlocks[u].push(rawCw[idx++]);
        }
      }
      for (let e = 0; e < ecLen; e += 1) {
        for (let u = 0; u < numBlocks; u += 1) eccBlocks[u].push(rawCw[idx++]);
      }
      for (let u = 0; u < numBlocks; u += 1) {
        expect(qrApi.qrRsEcc(dataBlocks[u], ecLen)).toEqual(eccBlocks[u]);
      }
      const dataBits: number[] = [];
      for (const byte of dataBlocks.flat()) for (let k = 7; k >= 0; k -= 1) dataBits.push((byte >> k) & 1);
      const readBits = (pos: number, len: number) => {
        let v = 0;
        for (let i = 0; i < len; i += 1) v = (v << 1) | dataBits[pos + i];
        return v;
      };
      expect(readBits(0, 4)).toBe(4);
      const countLen = ver >= 10 ? 16 : 8;
      const byteLen = readBits(4, countLen);
      const outBytes: number[] = [];
      for (let i = 0; i < byteLen; i += 1) outBytes.push(readBits(4 + countLen + i * 8, 8));
      return Buffer.from(outBytes).toString("utf8");
    };

    // Reconstruct rendered SVG matrix directly from the UI VNode <svg> <path>
    const vbMatch = /^0 0 (\d+) (\d+)$/.exec(String(candSvg!.props!.viewBox));
    expect(vbMatch).not.toBeNull();
    const total = Number(vbMatch![1]);
    const nSvg = total - 8;
    const svgMat: number[][] = Array.from({ length: nSvg }, () => Array(nSvg).fill(0));
    for (const m of String(find(candSvg!, (n) => n.type === "path")!.props!.d).matchAll(/M(\d+) (\d+)h1v1h-1z/g)) {
      svgMat[Number(m[2]) - 4][Number(m[1]) - 4] = 1;
    }
    expect(decodeAndVerifyQr(svgMat)).toBe("http://192.168.1.5:8955");

    // Verify Versions 1-L, 3-L, 6-L, 7-L, and 10-L vectors
    for (const vec of [
      "http://1.2.3.4",
      "http://192.168.1.5:8955/ui?token=abc123",
      `https://dsh-exo.test/${"a".repeat(94)}`,
      `https://dsh-exo.test/${"b".repeat(124)}`,
      `https://dsh-exo.test/${"c".repeat(234)}`,
    ]) {
      expect(decodeAndVerifyQr(qrApi.encodeQrMatrix(vec))).toBe(vec);
    }
  });

  it("reveals token and copies vendor-neutral AI bootstrap card with manifest summary", async () => {
    const copied: string[] = [];
    let tokenRevealCalls = 0;
    const mounted = mountOverlay({
      locationOrigin: "http://127.0.0.1:8080",
      clipboard: {
        writeText: async (txt: string) => {
          copied.push(txt);
        },
      },
      fetchImpl: async (url) => {
        if (url.includes("/remote/token")) {
          tokenRevealCalls += 1;
          return { ok: true, json: async () => ({ ok: true, token: "tok_ai_bootstrap_999" }) };
        }
        return {
          ok: true,
          json: async () => ({
            panels: [{ id: "remote-commander", title: "手机遥控与远程通知", icon: "📱" }],
            parts: [],
            remoteCommander: { enabled: true, mobileUiUrl: "/api/workbench-v2/remote/ui" },
            mobileCompanion: {
              lanPort: 8952,
              lanListening: true,
              candidateUrls: ["http://192.168.1.55:8952/api/workbench-v2/remote"],
              outbound: { active: true, paired: true, companionUrl: "http://192.168.1.45:8953" },
              mobileDevice: {
                online: true,
                deviceName: "Pocket Droid",
                companionUrl: "http://192.168.1.45:8953",
                manifest: {
                  name: "Pocket Droid Pro",
                  summary: "Background screen runner",
                  skillPath: "/companion/skill.md",
                  mcpPath: "/companion/mcp",
                  savedRecipes: ["r1", "r2"],
                  ops: ["bg_open", "bg_search", "bg_snapshot"],
                },
              },
            },
          }),
        };
      },
    });
    const { internals, tree } = mounted;
    internals.loadState();
    await new Promise((r) => setTimeout(r, 0));
    internals.openPanel("remote-commander", { pinned: true });

    // Manifest summary renders inside companion outbound controls
    const manifestEl = find(tree(), (n) => n.props?.["data-companion-manifest"] === "true");
    expect(manifestEl).toBeDefined();
    expect(textOf(manifestEl)).toContain("Pocket Droid Pro");
    expect(textOf(manifestEl)).toContain("Background screen runner");
    expect(textOf(manifestEl)).toContain("配方 2 · 操作 3");

    // Clicking "📋 复制 AI 接入引导卡" reveals token and copies clean Markdown card
    const aiCardBtn = find(tree(), (n) => n.props?.["data-remote-ai-card"] === "true");
    expect(aiCardBtn).toBeDefined();
    expect(textOf(aiCardBtn)).toContain("📋 复制 AI 接入引导卡");
    (aiCardBtn!.props!.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));

    expect(tokenRevealCalls).toBe(1);
    expect(internals.store.get().toast?.text).toBe("已复制 AI 接入引导卡");
    const card = copied.at(-1) || "";
    expect(card).toContain("http://192.168.1.55:8952/api/workbench-v2/remote/skill.md?token=tok_ai_bootstrap_999");
    expect(card).toContain("http://192.168.1.55:8952/api/workbench-v2/remote/mcp");
    expect(card).toContain("Bearer tok_ai_bootstrap_999");
    expect(card).toContain("~/.dsh/workbench-v2/runtime-endpoint.json");
    expect(card).toContain("http://192.168.1.45:8953/companion/skill.md");
    expect(card).toContain("http://192.168.1.45:8953/companion/mcp");
    const forbiddenPattern = new RegExp("\\.gemini|\\.claude|[A-Z]:\\\\Users\\\\|" + ["Shell", "Mind"].join(""), "i");
    expect(card).not.toMatch(forbiddenPattern);

    // Second click reuses cached remoteRevealedToken without hitting /remote/token again
    (find(tree(), (n) => n.props?.["data-remote-ai-card"] === "true")!.props!.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(tokenRevealCalls).toBe(1);
  });
});

import type { PanelProvider, PartDefinition, WorkbenchChassis } from "../../core/contracts.ts";

/** Browser bridge prefix shared by the overlay client and the host backend. */
export const API_PREFIX = "/api/workbench-v2";

const VIEWPORT = { w: 1440, h: 900 }, MARGIN = 16, TOP = 56, GAP = 12;
const MIN_SIZE = { w: 240, h: 160 };

type Rect = { x: number; y: number; w: number; h: number };
type OpenPanel = { panelId: string; pinned: boolean; focus?: Record<string, unknown>; rect: Rect; zIndex: number };
type Draft = { ticketId: string; field: string; value: unknown; fields: Record<string, unknown>; updatedAt: string };
type State = { panels: OpenPanel[]; cursors: Record<string, Record<string, unknown>>; liveDraft: Draft | null };
type Host = { getPanels: () => PanelProvider[]; emit: (event: string, payload: unknown) => void };
type Listener = (event: string, payload: unknown) => void;
type Req = any;
type Res = any;
type WebServer = {
  register: (route: { kind: "exact"; path: string; handler: (req: Req, res: Res) => unknown }) => unknown;
  tapIndex?: (transform: (html: string) => string) => unknown;
};
export type BridgeDeps = {
  getState: () => unknown;
  handleSurface: (body: Record<string, unknown>) => unknown | Promise<unknown>;
  listParts: () => unknown;
  onEvent: any;
  signal?: AbortSignal;
  onClientsChanged?: (count: number) => void;
  togglePart?: (body: Record<string, unknown>) => unknown | Promise<unknown>;
  getConfig?: () => unknown | Promise<unknown>;
  updateConfig?: (body: Record<string, unknown>) => unknown | Promise<unknown>;
  bindProject?: (body: Record<string, unknown>) => unknown | Promise<unknown>;
  invokeTool?: (body: Record<string, unknown>) => unknown | Promise<unknown>;
};

const SURFACE_CLIENTS_KEY = Symbol.for("dsh-workbench-v2.surface-clients");
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const overlaps = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const finite = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

/** The drawer's four core panels. External parts may register more at any time. */
export const CORE_PANELS: PanelProvider[] = [
  { id: "prototype-preview", title: "原型沙盘", group: "core", icon: "🏔",
    whenToShow: "查看可交互原型、产物草稿，或对比定稿版本时", focusSchema: { versionId: "预览版本 id", tab: "preview | compare" },
    defaultSize: { w: 455, h: 405 }, minSize: { w: 300, h: 220 }, render: (ctx) => ({ panelId: "prototype-preview", ctx }) },
  { id: "blueprint", title: "蓝图与草稿本", group: "core", icon: "📐",
    whenToShow: "查看正式蓝图、模块拆解，或记录与查看尚未定型的讨论草稿时", focusSchema: { tab: "blueprint | scratchpad", nodeId: "蓝图节点 id" },
    defaultSize: { w: 430, h: 435 }, minSize: { w: 300, h: 240 }, render: (ctx) => ({ panelId: "blueprint", ctx }) },
  { id: "task-board", title: "任务看板", group: "core", icon: "📋",
    whenToShow: "查看任务进度、主控实时填单过程，或中途插话改要求时", focusSchema: { ticketId: "工单 id", expand: "展开层级 0 | 1 | 2" },
    defaultSize: { w: 475, h: 500 }, minSize: { w: 320, h: 260 }, render: (ctx) => ({ panelId: "task-board", ctx }) },
  { id: "activity-stream", title: "实时事件流", group: "core", icon: "⚡",
    whenToShow: "查看代理正在调用的工具、后台动作或 QA 验收过程时", focusSchema: { ticketId: "只看该工单的事件", kind: "事件类型过滤" },
    defaultSize: { w: 405, h: 410 }, minSize: { w: 280, h: 220 }, render: (ctx) => ({ panelId: "activity-stream", ctx }) },
];

/** Open-panel layout, live cursors, and the in-progress ticket draft. Pinned panels are sovereign. */
export class SurfaceController {
  private readonly panels = new Map<string, OpenPanel>();
  private readonly cursors = new Map<string, Record<string, unknown>>();
  private draft: Draft | null = null;
  private zCounter = 0;
  constructor(private readonly host: Host) {}

  present(panelId: string, opts: { focus?: Record<string, unknown>; pinned?: boolean } = {}): OpenPanel {
    const spec = this.host.getPanels().find((panel) => panel.id === panelId);
    if (!spec) throw new Error(`Panel is not registered: ${panelId}`);
    const open = this.panels.get(panelId);
    if (open) {
      open.focus = opts.focus ? { ...opts.focus } : open.focus;
      open.pinned = opts.pinned ?? open.pinned;
      open.zIndex = ++this.zCounter;
    } else this.panels.set(panelId, {
      panelId, pinned: opts.pinned ?? false, focus: opts.focus ? { ...opts.focus } : undefined,
      rect: this.allocate(spec), zIndex: ++this.zCounter,
    });
    this.touch("surface.changed"); return this.copyPanel(this.require(panelId));
  }

  dismiss(panelId?: string): string[] {
    const closed = (panelId ? [panelId] : [...this.panels.keys()]).filter((id) => this.panels.get(id)?.pinned === false);
    for (const id of closed) this.panels.delete(id);
    if (closed.length > 0) this.touch("surface.changed");
    return closed;
  }

  setPinned(panelId: string, pinned: boolean): OpenPanel {
    const panel = this.require(panelId); panel.pinned = pinned; this.touch("surface.changed");
    return this.copyPanel(panel);
  }

  movePanel(panelId: string, rect: Rect): OpenPanel {
    const panel = this.require(panelId);
    panel.rect = {
      x: finite(rect.x, panel.rect.x), y: finite(rect.y, panel.rect.y),
      w: finite(rect.w, panel.rect.w), h: finite(rect.h, panel.rect.h),
    };
    this.touch("surface.changed"); return this.copyPanel(panel);
  }

  getState(): State {
    return {
      panels: [...this.panels.values()].sort((a, b) => a.zIndex - b.zIndex).map((panel) => this.copyPanel(panel)),
      cursors: Object.fromEntries([...this.cursors].map(([actor, cursor]) => [actor, { ...cursor }])),
      liveDraft: this.draft ? { ...this.draft, fields: { ...this.draft.fields } } : null,
    };
  }

  describeCatalog(): Array<Pick<PanelProvider, "id" | "title" | "group" | "whenToShow" | "focusSchema">> {
    return this.host.getPanels().map(({ id, title, group, whenToShow, focusSchema }) => ({ id, title, group, whenToShow, focusSchema }));
  }

  setCursor(actor: string, cursor: Record<string, unknown> | null): void {
    const key = actor.trim(); if (!key) return;
    if (cursor === null) this.cursors.delete(key); else this.cursors.set(key, { ...cursor });
    this.touch("surface.cursor");
  }

  updateDraft(payload: Record<string, unknown>): void {
    const field = typeof payload.field === "string" ? payload.field : ""; if (!field) return;
    const ticketId = typeof payload.ticketId === "string" ? payload.ticketId : this.draft?.ticketId ?? "";
    if (!this.draft || this.draft.ticketId !== ticketId) this.draft = { ticketId, field, value: null, fields: {}, updatedAt: "" };
    this.draft.field = field; this.draft.value = payload.value; this.draft.fields[field] = payload.value;
    this.draft.updatedAt = new Date().toISOString(); this.touch("surface.draft");
  }

  private allocate(spec: PanelProvider): Rect {
    const occupied = [...this.panels.values()].map((panel) => panel.rect);
    const w0 = Math.min(Math.max(MIN_SIZE.w, spec.defaultSize.w), VIEWPORT.w / 2 - MARGIN * 2);
    const h0 = Math.min(Math.max(MIN_SIZE.h, spec.defaultSize.h), VIEWPORT.h - TOP - MARGIN);
    for (let step = 0; step < 12; step += 1) {
      const w = Math.max(MIN_SIZE.w, w0 - step * 16), h = Math.max(MIN_SIZE.h, h0 - step * 16);
      for (let side = 0; side < 2; side += 1) {
        const x = (side === 0) === (this.panels.size % 2 === 0) ? VIEWPORT.w - MARGIN - w : MARGIN;
        for (let y = TOP; y + h <= VIEWPORT.h - MARGIN; y += GAP) {
          if (!occupied.some((other) => overlaps({ x, y, w, h }, other))) return { x, y, w, h };
        }
      }
    }
    const index = occupied.length;
    return { x: Math.max(MARGIN, VIEWPORT.w - MARGIN - w0 - (index % 4) * 24), y: TOP + (index % 6) * 24, w: w0, h: h0 };
  }

  private require(panelId: string): OpenPanel {
    const panel = this.panels.get(panelId);
    if (!panel) throw new Error(`Panel is not open: ${panelId}`);
    return panel;
  }

  private copyPanel(panel: OpenPanel): OpenPanel { return { ...panel, focus: panel.focus ? { ...panel.focus } : undefined, rect: { ...panel.rect } }; }
  private touch(event: string): void { this.host.emit(event, this.getState()); }
}

const json = (value: unknown): string => { try { return JSON.stringify(value) ?? "null"; } catch { return "null"; } };
const sendJson = (res: Res, status: number, body: unknown): void => {
  res.statusCode = status; res.setHeader?.("content-type", "application/json; charset=utf-8");
  res.setHeader?.("cache-control", "no-store"); res.end?.(json(body));
};
const sendError = (res: Res, status: number, error: unknown): void => sendJson(res, status, { error: error instanceof Error ? error.message : String(error) });
const allow = (req: Req, res: Res, method: string): boolean => {
  if ((req.method ?? "GET").toUpperCase() === method) return true;
  res.setHeader?.("allow", method); sendJson(res, 405, { error: `Method ${req.method ?? ""} not allowed` });
  return false;
};
const toText = (chunk: unknown): string => typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
async function readJsonBody(req: Req): Promise<Record<string, unknown>> {
  let text = "";
  if (req.body !== undefined) text = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
  else for await (const chunk of req as AsyncIterable<unknown>) text += toText(chunk);
  let body: unknown = {};
  try { body = text.trim() ? JSON.parse(text) : {}; } catch { throw new Error("Invalid JSON body"); }
  if (!isRecord(body)) throw new Error("Request body must be a JSON object");
  return body;
}
const apiScript = (html: string): string => {
  const script = `<script>window.__DSH_WORKBENCH_V2_API__ = "${API_PREFIX}";</script>`;
  if (html.includes("__DSH_WORKBENCH_V2_API__")) return html;
  const head = html.search(/<\/head>/i);
  return head < 0 ? script + html : html.slice(0, head) + script + html.slice(head);
};

/** Register the JSON + SSE overlay & human control routes on DSH's native webServer surface. */
export function mountWebServerBridge(webServer: WebServer, deps: BridgeDeps): { paths: string[]; dispose: () => void } {
  if (typeof webServer?.register !== "function") throw new TypeError("mountWebServerBridge requires webServer.register");
  const clients = new Set<Res>(), disposers: Array<() => void> = [];
  let unsubscribe: (() => void) | void, stopped = false;
  const notifyCount = () => { try { deps.onClientsChanged?.(clients.size); } catch { /* ignore */ } };
  const stop = (): void => {
    if (stopped) return; stopped = true; deps.signal?.removeEventListener("abort", stop);
    if (typeof unsubscribe === "function") unsubscribe();
    unsubscribe = undefined;
    for (const client of clients) client.end?.();
    clients.clear();
    notifyCount();
  };
  if (deps.signal?.aborted) stop(); else deps.signal?.addEventListener("abort", stop, { once: true });

  const subscribe = (listener: Listener): (() => void) | void => {
    if (deps.onEvent.length >= 2) {
      const names = ["surface.changed", "surface.cursor", "surface.draft", "agent.cursor", "ticket.draft.field"];
      const offs = names.map((name) => deps.onEvent(name, (payload: unknown) => listener(name, payload)));
      return () => { for (const off of offs) if (typeof off === "function") (off as () => void)(); };
    }
    return deps.onEvent(listener);
  };
  const ensureEvents = (): void => {
    if (unsubscribe || stopped) return;
    unsubscribe = subscribe((event, payload) => {
      const name = event.replace(/[^a-zA-Z0-9_.-]/g, "") || "message";
      for (const client of clients) client.write?.(`event: ${name}\ndata: ${json(payload)}\n\n`);
    });
  };
  const postRoute = (fn?: (body: Record<string, unknown>) => unknown | Promise<unknown>) => async (req: Req, res: Res) => {
    if (!allow(req, res, "POST")) return;
    if (!fn) { sendError(res, 501, "Handler not configured"); return; }
    sendJson(res, 200, (await fn(await readJsonBody(req))) ?? { ok: true });
  };
  const eventsHandler = (req: Req, res: Res): void => {
    if (!allow(req, res, "GET")) return;
    res.statusCode = 200; res.setHeader?.("content-type", "text/event-stream; charset=utf-8");
    res.setHeader?.("cache-control", "no-cache, no-transform"); res.setHeader?.("connection", "keep-alive");
    if (stopped) { res.end?.(); return; }
    clients.add(res); notifyCount(); res.write?.("retry: 1000\n\n"); ensureEvents();
    const drop = (): void => { clients.delete(res); notifyCount(); };
    req.on?.("close", drop); res.on?.("close", drop);
  };
  const configHandler = async (req: Req, res: Res): Promise<void> => {
    const m = (req.method ?? "GET").toUpperCase();
    if (m === "GET") { sendJson(res, 200, deps.getConfig ? await deps.getConfig() : {}); return; }
    if (m === "POST") {
      if (!deps.updateConfig) { sendError(res, 501, "Config update not configured"); return; }
      sendJson(res, 200, (await deps.updateConfig(await readJsonBody(req))) ?? { ok: true });
      return;
    }
    res.setHeader?.("allow", "GET, POST"); sendJson(res, 405, { error: `Method ${m} not allowed` });
  };

  const entries: Array<[string, (req: Req, res: Res) => unknown]> = [
    ["/state", (req, res) => { if (allow(req, res, "GET")) sendJson(res, 200, deps.getState()); }],
    ["/parts", (req, res) => { if (allow(req, res, "GET")) sendJson(res, 200, deps.listParts()); }],
    ["/surface", postRoute(deps.handleSurface)],
    ["/events", eventsHandler],
    ["/parts/toggle", postRoute(deps.togglePart)],
    ["/config", configHandler],
    ["/bind", postRoute(deps.bindProject)],
    ["/tool", postRoute(deps.invokeTool)],
  ];
  for (const [suffix, handler] of entries) {
    const wrapped = async (req: Req, res: Res): Promise<void> => {
      try { await handler(req, res); } catch (error) { sendError(res, 400, error); }
    };
    const result = webServer.register({ kind: "exact", path: `${API_PREFIX}${suffix}`, handler: wrapped });
    if (typeof result === "function") disposers.push(result as () => void);
  }
  if (typeof webServer.tapIndex === "function") webServer.tapIndex(apiScript);

  return {
    paths: entries.map(([suffix]) => `${API_PREFIX}${suffix}`),
    dispose: () => { stop(); for (const dispose of disposers) dispose(); disposers.length = 0; },
  };
}

/** Update live SSE client count on chassis so wb_surface returns honest end-to-end render receipts. */
export function setActiveSurfaceClients(chassis: WorkbenchChassis, count: number): void {
  (chassis as unknown as Record<symbol, unknown>)[SURFACE_CLIENTS_KEY] = Math.max(0, count);
}

const mount = (chassis: WorkbenchChassis): void => {
  for (const panel of CORE_PANELS) chassis.registerPanel(panel);
  const controller = new SurfaceController(chassis);
  const getClients = (): number => {
    const v = (chassis as unknown as Record<symbol, unknown>)[SURFACE_CLIENTS_KEY];
    return typeof v === "number" ? v : -1;
  };
  chassis.on("agent.cursor", (payload) => {
    if (!isRecord(payload)) return;
    const actor = [payload.agent, payload.actor, payload.id].find((value): value is string => typeof value === "string" && value.length > 0);
    if (actor) controller.setCursor(actor, payload.cleared === true ? null : payload);
  });
  chassis.on("ticket.draft.field", (payload) => { if (isRecord(payload)) controller.updateDraft(payload); });

  chassis.registerTool({
    name: "wb_surface",
    description: "按语义把桌面面板递到用户眼前、自动收起、钉住或查询可用面板目录；会诚实回报前端视图是否真正挂载渲染。",
    roles: ["coordinator"],
    parameters: {
      action: { type: "string", description: "present | dismiss | pin | catalog", required: true },
      panelId: { type: "string", description: "Registered panel id." },
      focus: { type: "object", description: "Panel-specific focus payload." },
      pinned: { type: "boolean", description: "Pin so automatic dismiss never closes it." },
    },
    async execute(args) {
      const action = typeof args.action === "string" ? args.action : "";
      const panelId = typeof args.panelId === "string" ? args.panelId : "";
      if (action === "catalog") return controller.describeCatalog();
      if (action === "dismiss") return { closed: controller.dismiss(panelId || undefined), state: controller.getState() };
      if (!panelId) throw new Error(`wb_surface(${action || "unknown"}) requires panelId`);
      if (action === "present") {
        const panel = controller.present(panelId, {
          focus: isRecord(args.focus) ? args.focus : undefined,
          pinned: typeof args.pinned === "boolean" ? args.pinned : undefined,
        });
        const clients = getClients();
        if (clients === 0) {
          return { ...panel, rendered: false, activeClients: 0, warning: "当前无活跃 DSH 桌面视图连接，面板仅更新了状态、未在屏幕上渲染。" };
        }
        return clients > 0 ? { ...panel, rendered: true, activeClients: clients } : panel;
      }
      if (action === "pin") return controller.setPinned(panelId, typeof args.pinned === "boolean" ? args.pinned : true);
      throw new Error(`Unknown wb_surface action: ${action}`);
    },
  });
};

export const overlayDrawerPart: PartDefinition = {
  id: "overlay-drawer",
  name: "语义浮层抽屉与桥接",
  summary: "零侵入右下角轻胶囊与语义面板布局引擎，提供 DSH 原生 webServer 桥接、诚实渲染回执与人类设置控制路由。",
  requires: [],
  provides: ["tool:wb_surface", "panels:overlay-drawer", "bridge:overlay-drawer"],
  standalone: true,
  mount,
};

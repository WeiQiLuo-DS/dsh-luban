import type { PanelProvider, PartDefinition, WorkbenchChassis } from "../../core/contracts.ts";
export { API_PREFIX, mountWebServerBridge } from "./bridge.ts";
export type { BridgeDeps, WebServer } from "./bridge.ts";

const VIEWPORT = { w: 1440, h: 900 }, MARGIN = 16, TOP = 56, GAP = 12;
const MIN_SIZE = { w: 240, h: 160 };

type Rect = { x: number; y: number; w: number; h: number };
type OpenPanel = { panelId: string; pinned: boolean; focus?: Record<string, unknown>; rect: Rect; zIndex: number };
type Draft = { ticketId: string; field: string; value: unknown; fields: Record<string, unknown>; updatedAt: string };
type State = { panels: OpenPanel[]; cursors: Record<string, Record<string, unknown>>; liveDraft: Draft | null };
type Host = { getPanels: () => PanelProvider[]; emit: (event: string, payload: unknown) => void };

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
    defaultSize: { w: 420, h: 400 }, minSize: { w: 300, h: 220 }, render: (ctx) => ({ panelId: "prototype-preview", ctx }) },
  { id: "blueprint", title: "蓝图与草稿本", group: "core", icon: "📐",
    whenToShow: "查看正式蓝图、模块拆解，或记录与查看尚未定型的讨论草稿时", focusSchema: { tab: "blueprint | scratchpad", nodeId: "蓝图节点 id" },
    defaultSize: { w: 400, h: 430 }, minSize: { w: 300, h: 240 }, render: (ctx) => ({ panelId: "blueprint", ctx }) },
  { id: "task-board", title: "任务看板", group: "core", icon: "📋",
    whenToShow: "查看任务进度、主控实时填单过程，或中途插话改要求时", focusSchema: { ticketId: "工单 id", expand: "展开层级 0 | 1 | 2" },
    defaultSize: { w: 420, h: 460 }, minSize: { w: 320, h: 260 }, render: (ctx) => ({ panelId: "task-board", ctx }) },
  { id: "activity-stream", title: "实时事件流", group: "core", icon: "⚡",
    whenToShow: "查看代理正在调用的工具、后台动作或 QA 验收过程时", focusSchema: { ticketId: "只看该工单的事件", kind: "事件类型过滤" },
    defaultSize: { w: 380, h: 380 }, minSize: { w: 280, h: 220 }, render: (ctx) => ({ panelId: "activity-stream", ctx }) },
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

  dismiss(panelId?: string, opts?: { force?: boolean } | boolean): string[] {
    const force = typeof opts === "boolean" ? opts : opts?.force === true;
    const closed = (panelId ? [panelId] : [...this.panels.keys()]).filter((id) => {
      const panel = this.panels.get(id);
      return panel ? (force || panel.pinned === false) : false;
    });
    for (const id of closed) this.panels.delete(id);
    if (closed.length > 0) this.touch("surface.changed");
    return closed;
  }

  setPinned(panelId: string, pinned: boolean): OpenPanel {
    if (!this.panels.has(panelId)) return this.present(panelId, { pinned });
    const panel = this.require(panelId);
    panel.pinned = pinned;
    this.touch("surface.changed");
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
      for (let col = 0; col < 3; col += 1) {
        const x = VIEWPORT.w - MARGIN - w - col * (w + GAP);
        if (x < MARGIN) continue;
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

/** Update live SSE client count on chassis so wb_surface returns honest end-to-end render receipts. */
export function setActiveSurfaceClients(chassis: WorkbenchChassis, count: number): void {
  (chassis as unknown as Record<symbol, unknown>)[SURFACE_CLIENTS_KEY] = Math.max(0, count);
}

const mount = (chassis: WorkbenchChassis): void => {
  for (const panel of CORE_PANELS) chassis.registerPanel(panel);
  const controller = new SurfaceController(chassis);
  chassis.contributeState?.("surface", () => controller.getState());
  const getClients = (): number => {
    const v = (chassis as unknown as Record<symbol, unknown>)[SURFACE_CLIENTS_KEY];
    return typeof v === "number" ? v : -1;
  };
  chassis.on("agent.cursor", (payload) => {
    if (!isRecord(payload)) return;
    const actor = [payload.agentId, payload.agent, payload.actor, payload.id].find((value): value is string => typeof value === "string" && value.length > 0);
    if (actor) controller.setCursor(actor, payload.cleared === true ? null : payload);
  });
  chassis.on("ticket.draft.field", (payload) => { if (isRecord(payload)) controller.updateDraft(payload); });

  chassis.registerTool({
    name: "wb_surface",
    description: "按语义把桌面面板递到用户眼前、自动收起、钉住/取消钉住或查询可用面板目录；会诚实回报前端视图是否真正挂载渲染。",
    roles: ["coordinator"],
    parameters: {
      action: {
        type: "string",
        description: "操作类型：present（呈递面板）| dismiss（收起面板）| pin（钉住/取消钉住）| unpin（取消钉住）| catalog（查询可用面板目录）",
        required: true,
      },
      panelId: { type: "string", description: "已注册的面板 ID。" },
      focus: { type: "object", description: "面板聚焦上下文参数对象。" },
      pinned: { type: "boolean", description: "是否钉住；钉住后自动收起不会关闭该面板。" },
      force: { type: "boolean", description: "仅人类界面主动关闭（actor 为 ui）时生效，用于强制关闭已钉住面板并清除钉住状态。" },
    },
    async execute(args, callCtx) {
      const action = typeof args.action === "string" ? args.action : "";
      const panelId = typeof args.panelId === "string" ? args.panelId : "";
      const isUi = callCtx?.actor === "ui";
      if (action === "catalog") return controller.describeCatalog();
      if (action === "dismiss") {
        const forceDismiss = isUi && args.force !== false && args.forceDismiss !== false;
        return { closed: controller.dismiss(panelId || undefined, { force: forceDismiss }), state: controller.getState() };
      }
      if (!panelId) throw new Error(`wb_surface(${action || "unknown"}) 需要提供 panelId`);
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
      if (action === "unpin") return controller.setPinned(panelId, false);
      throw new Error(`未知的 wb_surface 操作：${action}`);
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

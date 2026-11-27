import type { PartDefinition, WorkbenchChassis } from "../../core/contracts.ts";

export { PreviewRegistry, createPreviewRegistry, previewRegistry } from "./preview.ts";
export type { PreviewDescriptor, PreviewRenderer, PreviewRenderResult, PreviewRequest } from "./preview.ts";

export const CURSOR_TTL_MS = 15_000;
const COLORS = ["#3370ff", "#7b61ff", "#00b42a", "#ff7d00", "#f53f3f", "#14c9c9"];

export interface CursorEvent {
  agentId?: string; agent?: string; id?: string; roleName?: string; name?: string; color?: string;
  anchorId?: string; anchor?: string; target?: string; action?: string; ticketId?: string; nodeId?: string;
  at?: string | number; [key: string]: unknown;
}
export interface CursorState {
  agentId: string; roleName: string; color: string; anchorId: string; anchor: string; action: string;
  ticketId?: string; nodeId?: string; updatedAt: number; lastSeen: number;
}
export interface CursorTrackerOptions { ttlMs?: number; ttl?: number; now?: () => number; }

const pick = (...values: unknown[]): string => {
  for (const value of values) if (typeof value === "string" && value.trim()) return value.trim();
  return "";
};
const timeOf = (value: unknown, fallback: number): number => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? fallback : parsed;
};

/** Semantic-anchor cursor state machine. Passive: pruning happens only on update/read, so a closed panel costs zero timers. */
export class CursorTracker {
  readonly ttlMs: number;
  private readonly clock: () => number;
  private readonly cursors = new Map<string, CursorState>();
  private colorIndex = 0;

  constructor(options: CursorTrackerOptions | number = {}) {
    const opts = typeof options === "number" ? { ttlMs: options } : options;
    this.ttlMs = opts.ttlMs ?? opts.ttl ?? CURSOR_TTL_MS;
    this.clock = opts.now ?? Date.now;
  }

  update(input: CursorEvent, now: number = this.clock()): CursorState {
    const agentId = pick(input.agentId, input.agent, input.id, input.roleName) || `agent-${this.cursors.size + 1}`;
    const previous = this.cursors.get(agentId);
    const anchorId = pick(input.anchorId, input.anchor, input.target);
    const state: CursorState = {
      agentId, roleName: pick(input.roleName, input.name, input.agent) || previous?.roleName || agentId,
      color: pick(input.color) || previous?.color || COLORS[this.colorIndex++ % COLORS.length],
      anchorId, anchor: anchorId, action: pick(input.action) || "move",
      ticketId: pick(input.ticketId) || undefined, nodeId: pick(input.nodeId) || undefined,
      updatedAt: now, lastSeen: now,
    };
    this.cursors.set(agentId, state);
    return state;
  }

  find(anchorId: string, now: number = this.clock()): CursorState | undefined {
    this.prune(now);
    let found: CursorState | undefined;
    for (const state of this.cursors.values()) {
      if (state.anchorId !== anchorId && state.anchor !== anchorId) continue;
      if (!found || state.lastSeen >= found.lastSeen) found = state;
    }
    return found;
  }
  findByAnchor(anchorId: string, now: number = this.clock()): CursorState | undefined { return this.find(anchorId, now); }
  get(agentId: string): CursorState | undefined { return this.cursors.get(agentId); }

  list(now: number = this.clock()): CursorState[] {
    this.prune(now);
    return [...this.cursors.values()].sort((a, b) => a.lastSeen - b.lastSeen);
  }
  prune(now: number = this.clock()): CursorState[] {
    for (const [agentId, state] of this.cursors) if (now - state.lastSeen > this.ttlMs) this.cursors.delete(agentId);
    return [...this.cursors.values()];
  }
  tick(now: number = this.clock()): CursorState[] { return this.prune(now); }
  clear(): void { this.cursors.clear(); }
  get size(): number { return this.cursors.size; }
}

export interface DraftFieldEvent {
  ticketId?: string; id?: string; field?: string; value?: unknown; fields?: Record<string, unknown>;
  nodeId?: string; roleId?: string; at?: string | number; [key: string]: unknown;
}
export interface DraftState {
  ticketId: string; nodeId?: string; roleId?: string;
  fields: Record<string, string>; lastField?: string; updatedAt: number;
}
const fieldValue = (value: unknown): string => {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try { return JSON.stringify(value); } catch { return String(value); }
};

/** Aggregates the streaming `ticket.draft.field` event stream into renderable live draft forms. */
export class LiveDraftReducer {
  private drafts = new Map<string, DraftState>();

  apply(event: DraftFieldEvent, now: number = Date.now()): DraftState {
    const ticketId = pick(event.ticketId, event.id) || "draft";
    const previous = this.drafts.get(ticketId);
    const fields: Record<string, string> = { ...(previous?.fields ?? {}) };
    if (event.fields && typeof event.fields === "object") {
      for (const [key, value] of Object.entries(event.fields)) fields[key] = fieldValue(value);
    }
    const field = pick(event.field);
    if (field) fields[field] = fieldValue(event.value);
    const state: DraftState = {
      ticketId, nodeId: pick(event.nodeId) || previous?.nodeId, roleId: pick(event.roleId) || previous?.roleId,
      fields, lastField: field || previous?.lastField, updatedAt: timeOf(event.at, now),
    };
    this.drafts.set(ticketId, state);
    return state;
  }
  reduce(event: DraftFieldEvent, now: number = Date.now()): DraftState { return this.apply(event, now); }
  get(ticketId: string): DraftState | undefined { return this.drafts.get(ticketId); }
  list(): DraftState[] { return [...this.drafts.values()]; }
  snapshot(): Record<string, DraftState> { return Object.fromEntries(this.drafts); }
  getDrafts(): Record<string, DraftState> { return this.snapshot(); }
  clear(ticketId?: string): this {
    if (ticketId) this.drafts.delete(ticketId);
    else this.drafts.clear();
    return this;
  }
  reset(): this { return this.clear(); }
}

const mount = (chassis: WorkbenchChassis): void => {
  const tracker = new CursorTracker();
  const drafts = new LiveDraftReducer();
  const snapshot = () => ({ cursors: tracker.list(), drafts: drafts.snapshot() });
  const offCursor = chassis.on("agent.cursor", (payload) => {
    tracker.update(payload as CursorEvent);
    chassis.emit("virtual-cursors.changed", snapshot());
  });
  const offDraft = chassis.on("ticket.draft.field", (payload) => {
    drafts.apply(payload as DraftFieldEvent);
    chassis.emit("virtual-cursors.changed", snapshot());
  });
  chassis.registerPanel({
    id: "virtual-cursors", title: "虚拟光标与实时填单", group: "core", icon: "🖱️",
    whenToShow: "主控代理拟单、执行代理填表或需要同时观察多代理光标时",
    focusSchema: { anchorId: "string", ticketId: "string" },
    defaultSize: { w: 520, h: 420 }, minSize: { w: 320, h: 240 },
    render: () => snapshot(),
  });
  chassis.signal?.addEventListener("abort", () => {
    offCursor();
    offDraft();
    tracker.clear();
    drafts.clear();
  }, { once: true });
};

export const virtualCursorsPart: PartDefinition = {
  id: "virtual-cursors",
  name: "Virtual Cursors & Live Drafts",
  summary:
    "Semantic-anchor virtual cursors, streaming live-draft aggregation, and a multimodal preview registry mounted through DSH shell.overlay.",
  requires: [],
  provides: [
    "panel:virtual-cursors", "preview:multimodal", "event:agent.cursor",
    "event:ticket.draft.field", "client:shell.overlay",
  ],
  standalone: true,
  mount,
};

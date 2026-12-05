import type { PartDefinition, WorkbenchChassis } from "../../core/contracts.ts";

export const CURSOR_TTL_MS = 15_000;
const COLORS = ["#3370ff", "#7b61ff", "#00b42a", "#ff7d00", "#f53f3f", "#14c9c9"];

/** Fixed theme colors per workbench role; unknown roles fall back to a rotating palette. */
export const ROLE_COLORS: Record<string, string> = {
  coordinator: "#3370ff",
  "worker.dev": "#7b61ff",
  "worker.research": "#14c9c9",
  qa: "#ff7d00",
  "qa.blackbox": "#ff7d00",
};

export type CursorPhase = "presence" | "intent" | "execution" | "review";

/** Human phases, keyed by the workbench tool that produced the action. */
const PHASE_BY_TOOL: Record<string, CursorPhase> = {
  wb_plan: "intent",
  wb_ticket: "intent",
  wb_submit: "execution",
  wb_review: "review",
  wb_role: "presence",
  wb_bridge: "presence",
  wb_surface: "presence",
  wb_sync: "execution",
  write: "execution",
  edit: "execution",
};

/** Workbench verbs → one human sentence. No raw tool name ever survives this table. */
const INTENT_BY_ACTION: Record<string, string> = {
  "wb_plan:annotate": "正在把批注写到蓝图章节上",
  "wb_plan:commit": "正在更新蓝图正文",
  "wb_plan:overview": "正在查看蓝图总纲与红线",
  "wb_plan:draft": "正在起草蓝图草稿",
  "wb_ticket:dispatch": "正在把施工切片派给执行代理",
  "wb_ticket:quick": "正在直派一步快单",
  "wb_ticket:release": "正在开闸放行待派工单",
  "wb_ticket:start": "正在启动执行代理",
  "wb_ticket:rework": "正在把工单退回返工",
  "wb_ticket:intervene": "正在把人类纠偏推进工单",
  "wb_ticket:defer": "正在把待裁决问题摆到人类面前",
  "wb_ticket:resolve_question": "正在记录人类裁决",
  "wb_ticket:snapshot": "正在刷新任务看板快照",
  "wb_submit": "正在交卷，等待黑盒 QA 验收",
  "wb_review": "正在以住户视角黑盒验收",
  "wb_role": "正在调整角色分工与工作流",
  "wb_bridge": "正在探测外部客户端的可用能力",
  "wb_surface": "正在把面板摆到桌面上",
  "wb_sync": "正在向主控同步进展",
  write: "正在改开工单对应的文件",
  edit: "正在修订工单对应的文件",
};

const TOOL_LABELS: Record<string, string> = {
  job_output: "后台读取",
  read: "后台读取",
  read_file: "后台读取",
  grep: "后台检索",
  glob: "后台检索",
  pwsh: "后台命令",
  bash: "后台命令",
};

const clean = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const head = (value: string): string => value.split(/\s*·\s*/)[0]?.trim() ?? "";

/** Translate a raw tool/action string into a human phase sentence (never echoes a low-level tool name). */
export function humanizeCursorAction(action: unknown): string {
  const raw = clean(action);
  if (!raw) return "正在推进工作台任务";
  const tool = head(raw);
  const verb = raw.includes("·") ? head(raw.slice(raw.indexOf("·") + 1)) : "";
  const direct = INTENT_BY_ACTION[tool];
  if (direct && !verb) return direct;
  const keyed = verb ? INTENT_BY_ACTION[`${tool}:${verb}`] : "";
  if (keyed) return keyed;
  if (direct) return direct;
  if (TOOL_LABELS[tool]) return "正在处理后台任务";
  return "正在推进工作台任务";
}

export function cursorPhase(action: unknown): CursorPhase {
  const tool = head(clean(action));
  const known = PHASE_BY_TOOL[tool];
  if (known) return known;
  if (TOOL_LABELS[tool]) return "execution";
  return "presence";
}

/** Stable role color: explicit roleId first, then a role-name heuristic, else a rotating palette. */
export function roleColor(roleId: unknown, roleName: unknown): string {
  const id = clean(roleId).toLowerCase();
  const name = clean(roleName).toLowerCase();
  if (id && ROLE_COLORS[id]) return ROLE_COLORS[id];
  for (const key of Object.keys(ROLE_COLORS)) if (id.startsWith(key)) return ROLE_COLORS[key];
  if (/qa|review|验收/.test(id) || /qa|review|验收/.test(name)) return ROLE_COLORS.qa;
  if (/research|科研/.test(id) || /research|科研/.test(name)) return ROLE_COLORS["worker.research"];
  if (/coordinator|lead|main|主控/.test(id) || /coordinator|lead|main|主控/.test(name)) return ROLE_COLORS.coordinator;
  if (/worker|dev|执行/.test(id) || /worker|dev|执行/.test(name)) return ROLE_COLORS["worker.dev"];
  return "";
}

export interface CursorEvent {
  agentId?: string; agent?: string; id?: string; roleName?: string; name?: string; color?: string;
  roleId?: string; badgeNo?: string; phase?: CursorPhase | string; intent?: string;
  anchorId?: string; anchor?: string; target?: string; action?: string; ticketId?: string; nodeId?: string;
  selector?: string; slotId?: string; x?: number; y?: number; click?: boolean;
  at?: string | number; [key: string]: unknown;
}
export interface CursorState {
  agentId: string; roleName: string; color: string; anchorId: string; anchor: string; action: string;
  roleId?: string; badgeNo: string; phase: CursorPhase; intent: string;
  selector?: string; slotId?: string; x?: number; y?: number; click?: boolean;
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
const coord = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** Semantic-anchor cursor state machine. Passive: pruning happens only on update/read, so a closed panel costs zero timers. */
export class CursorTracker {
  readonly ttlMs: number;
  private readonly clock: () => number;
  private readonly cursors = new Map<string, CursorState>();
  private readonly badges = new Map<string, string>();
  private colorIndex = 0;
  private badgeSeq = 0;

  constructor(options: CursorTrackerOptions | number = {}) {
    const opts = typeof options === "number" ? { ttlMs: options } : options;
    this.ttlMs = opts.ttlMs ?? opts.ttl ?? CURSOR_TTL_MS;
    this.clock = opts.now ?? Date.now;
  }

  private badgeFor(agentId: string, explicit: string): string {
    const given = explicit.startsWith("#") ? explicit : explicit ? `#${explicit}` : "";
    if (given && /^#\d+$/.test(given)) { this.badges.set(agentId, given); return given; }
    const existing = this.badges.get(agentId);
    if (existing) return existing;
    this.badgeSeq += 1;
    const next = `#${String(this.badgeSeq).padStart(2, "0")}`;
    this.badges.set(agentId, next);
    return next;
  }

  update(input: CursorEvent, now: number = this.clock()): CursorState {
    const agentId = pick(input.agentId, input.agent, input.id, input.roleName) || `agent-${this.cursors.size + 1}`;
    const previous = this.cursors.get(agentId);
    const roleId = pick(input.roleId) || previous?.roleId;
    const roleName = pick(input.roleName, input.name, input.agent) || previous?.roleName || agentId;
    const action = pick(input.action) || "move";
    const selector = pick(input.selector) || previous?.selector;
    const anchorId = pick(input.anchorId, input.anchor, input.target, selector) || previous?.anchorId || "";
    const theme = roleColor(roleId, roleName);
    const phase = (pick(input.phase) as CursorPhase) || previous?.phase || cursorPhase(action);
    const intent = pick(input.intent) || humanizeCursorAction(action);
    const state: CursorState = {
      agentId, roleName,
      color: pick(input.color) || previous?.color || theme || COLORS[this.colorIndex++ % COLORS.length],
      anchorId, anchor: anchorId, action,
      badgeNo: this.badgeFor(agentId, pick(input.badgeNo)),
      phase, intent,
      ...(roleId ? { roleId } : {}),
      ...(selector ? { selector } : {}),
      ...(pick(input.slotId) ? { slotId: pick(input.slotId) } : {}),
      ...(coord(input.x) !== undefined ? { x: coord(input.x) } : previous?.x !== undefined ? { x: previous.x } : {}),
      ...(coord(input.y) !== undefined ? { y: coord(input.y) } : previous?.y !== undefined ? { y: previous.y } : {}),
      ...(typeof input.click === "boolean" ? { click: input.click } : {}),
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
  clear(): void { this.cursors.clear(); this.badges.clear(); this.badgeSeq = 0; }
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
  chassis.signal?.addEventListener("abort", () => {
    offCursor();
    offDraft();
    tracker.clear();
    drafts.clear();
  }, { once: true });
};

export const virtualCursorsPart: PartDefinition = {
  id: "virtual-cursors",
  name: "虚拟光标、实时草稿与人类设置页",
  summary:
    "通过 DSH 原生 shell.overlay 与 settings.section 挂载桌面轻胶囊、虚拟光标、多模态预览与人类可点零件开关。",
  requires: [],
  provides: [
    "event:agent.cursor",
    "event:ticket.draft.field",
    "client:shell.overlay",
  ],
  standalone: true,
  mount,
};

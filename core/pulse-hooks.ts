/**
 * Hot-updatable pre/post-execute hook logic.
 *
 * The loader used to hard-code "which tool gets a cursor / which event text to fold back".
 * Those tables live here instead, so a rebuild + `pool.reloadAll` picks up a new hook shape
 * without touching the static shell. The loader keeps its own copy strictly as a fallback for
 * an older kernel that does not expose these functions yet.
 */
import { randomUUID } from "node:crypto";
import type { RoleProvider } from "./contracts.ts";

/** Tools that only read or run commands in the background: they must never drag a visible cursor. */
export const CURSOR_BACKGROUND_TOOLS = new Set([
  "job_output", "job_list", "job_kill", "read", "read_file", "grep", "glob", "pwsh", "bash", "shell",
  "exec", "web_fetch", "web_search", "web_call", "todo_write", "list_agents", "wait_agent",
  "session_list", "session_search", "session_event_read", "session_event_search", "session_trace",
]);

const CURSOR_PHASE_BY_TOOL: Record<string, string> = {
  wb_plan: "intent", wb_ticket: "intent", wb_submit: "execution", wb_review: "review",
  wb_role: "presence", wb_bridge: "presence", wb_surface: "presence", wb_sync: "execution",
  wb_python: "execution",
  write: "execution", edit: "execution",
  write_file: "execution", edit_file: "execution", replace_in_file: "execution", multi_edit: "execution", apply_patch: "execution",
};

const PLAN_INTENTS: Record<string, string> = {
  annotate: "正在把批注写到蓝图章节上", commit: "正在更新蓝图正文",
  overview: "正在查看蓝图总纲与红线", draft: "正在起草蓝图草稿",
};
const TICKET_INTENTS: Record<string, string> = {
  dispatch: "正在把施工切片派给执行代理", quick: "正在直派一步快单",
  release: "正在开闸放行待派工单", start: "正在启动执行代理",
  rework: "正在把工单退回返工", intervene: "正在把人类纠偏推进工单",
  defer: "正在把待裁决问题摆到人类面前", resolve_question: "正在记录人类裁决",
  snapshot: "正在刷新任务看板快照",
};
const TOOL_INTENTS: Record<string, string> = {
  wb_submit: "正在交卷，等待黑盒 QA 验收", wb_review: "正在以住户视角黑盒验收",
  wb_role: "正在调整角色分工与工作流", wb_bridge: "正在探测外部客户端的可用能力",
  wb_surface: "正在把面板摆到桌面上", wb_sync: "正在向主控同步进展",
  wb_python: "正在常驻 Python 中运算与验真",
  write: "正在改开工单对应的文件", edit: "正在修订工单对应的文件",
  write_file: "正在编写工单对应的文件", edit_file: "正在修订工单对应的文件",
  replace_in_file: "正在修订工单对应的文件", multi_edit: "正在批量修订工单文件", apply_patch: "正在应用代码补丁",
};

/** Every synthetic tool-result message must carry a producer-owned source.kind (never "plugin"). */
export const SYNC_PULSE_SOURCE = { kind: "workbench-sync-pulse", form: "notice", summary: "sync-pulse" } as const;

export interface PreExecuteCursorInput {
  sessionId?: string;
  toolName: string;
  args?: Record<string, unknown>;
  role?: { id?: string; name?: string; category?: RoleProvider["category"] } | null;
  ticketId?: string;
  at?: string;
}

export interface PreExecuteCursorResult {
  activity: { at: string; tool: string; phase: "start"; summary: string; ticketId?: string } | null;
  cursor: Record<string, unknown> | null;
}

const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** Semantic anchor: only workbench-surface tools get one; background reads and anchorless writes get "". */
export function cursorAnchorFor(toolName: string, args: Record<string, unknown> = {}): string {
  const ticketId = str(args.ticketId);
  const nodeId = str(args.nodeId);
  if (toolName === "wb_plan") return nodeId ? `node:${nodeId}` : "panel:blueprint";
  if (toolName === "wb_ticket" || toolName === "wb_submit" || toolName === "wb_review") {
    return ticketId ? `ticket:${ticketId}` : "panel:task-board";
  }
  if (toolName === "wb_role") return "panel:workbench.settings";
  if (toolName === "wb_bridge") return "panel:client-bridge";
  if (toolName === "wb_surface") return str(args.panelId) ? `panel:${str(args.panelId)}` : "";
  if (toolName === "wb_sync") return "panel:activity-stream";
  if (
    toolName === "write" ||
    toolName === "edit" ||
    toolName === "write_file" ||
    toolName === "edit_file" ||
    toolName === "replace_in_file" ||
    toolName === "multi_edit" ||
    toolName === "apply_patch" ||
    toolName === "wb_python"
  ) {
    return ticketId ? `ticket:${ticketId}` : "";
  }
  return "";
}

/** Human intent for a workbench tool; never leaks a raw tool name. */
export function cursorIntentFor(toolName: string, args: Record<string, unknown> = {}): string {
  const verb = str(args.action);
  if (toolName === "wb_plan") return PLAN_INTENTS[verb] || "正在整理蓝图与草稿";
  if (toolName === "wb_ticket") return TICKET_INTENTS[verb] || "正在更新任务看板";
  return TOOL_INTENTS[toolName] || "正在推进工作台任务";
}

/** Build the `agent.cursor` payload for one pre-execute hook, or null to stay silent. */
export function cursorEventFor(
  toolName: string,
  args: Record<string, unknown> = {},
  role: { id?: string; name?: string } = {},
  ticketId = "",
): Record<string, unknown> | null {
  const name = str(toolName);
  if (!name || CURSOR_BACKGROUND_TOOLS.has(name)) return null;
  // ticketId normally comes from the orchestrator snapshot, not from the tool args.
  const mergedArgs = ticketId && !str(args.ticketId) ? { ...args, ticketId } : args;
  const anchorId = cursorAnchorFor(name, mergedArgs);
  if (!anchorId) return null;
  const phase = CURSOR_PHASE_BY_TOOL[name] || "presence";
  const verb = str(args.action);
  const roleId = str(role.id);
  const payload: Record<string, unknown> = {
    roleId,
    roleName: str(role.name) || roleId,
    slotId: roleId,
    phase,
    intent: cursorIntentFor(name, args),
    action: verb ? `${name} · ${verb}` : name,
    anchorId,
    target: anchorId,
  };
  if (ticketId) payload.ticketId = ticketId;
  if (str(args.nodeId)) payload.nodeId = str(args.nodeId);
  return payload;
}

/**
 * One pre-execute decision: the live-activity record plus the cursor payload (both optional).
 * Returns null when there is no bound role, so the caller keeps its own behaviour untouched.
 */
export function buildPreExecuteCursor(input: PreExecuteCursorInput): PreExecuteCursorResult | null {
  const toolName = str(input?.toolName);
  const role = input?.role ?? null;
  if (!toolName || !role) return null;
  const args = input.args && typeof input.args === "object" ? input.args : {};
  const ticketId = str(input.ticketId);
  const at = typeof input.at === "string" && input.at.trim() ? input.at.trim() : new Date().toISOString();
  const detail = str(args.filePath) || str(args.path) || str(args.action);
  const activity = {
    at,
    tool: toolName,
    phase: "start" as const,
    summary: `${str(role.name) || str(role.id) || "代理"} 正在执行 ${toolName}${detail ? ` (${detail})` : ""}`,
    ...(ticketId ? { ticketId } : {}),
  };
  const cursor = cursorEventFor(toolName, args, { id: role.id, name: role.name }, ticketId);
  return { activity, cursor };
}

export interface RecipientIdentity {
  sessionId?: string;
  actor?: string;
  role?: string;
  roleId?: string;
  ticketId?: string;
}

const TICKET_ADDR_RE = /^t-\d+$/i;
const HUMAN_ADDR_TOKENS = new Set(["human", "ui", "user"]);

export function stripAtPrefix(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/^@+/, "") : "";
}

export function normalizeAddressToken(value: unknown): string {
  return stripAtPrefix(value).toLowerCase();
}

export function isHumanAddress(value: unknown): boolean {
  return HUMAN_ADDR_TOKENS.has(normalizeAddressToken(value));
}

export function isBroadcastAddress(value: unknown): boolean {
  const token = normalizeAddressToken(value);
  return !token || token === "broadcast" || token === "all";
}

/**
 * Match a `wb_sync` / dialogue `to` target against a recipient identity:
 * supports @coordinator/coordinator, @qa/@qa.blackbox/qa, @worker.<role>,
 * @T-xxxx (case-insensitive), @human/@ui/user, @all/all/broadcast, and exact sessionId.
 */
export function matchRecipient(to: string | undefined, recipient: RecipientIdentity): boolean {
  const rawNoAt = stripAtPrefix(to);
  const token = rawNoAt.toLowerCase();
  if (!token || token === "broadcast" || token === "all") return true;

  const sessionId = recipient.sessionId?.trim() || "";
  const actor = normalizeAddressToken(recipient.actor);
  const role = normalizeAddressToken(recipient.role);
  const roleId = normalizeAddressToken(recipient.roleId);
  const ticketId = normalizeAddressToken(recipient.ticketId);

  if (sessionId && rawNoAt === sessionId) return true;

  if (HUMAN_ADDR_TOKENS.has(token)) {
    return (
      HUMAN_ADDR_TOKENS.has(actor) ||
      HUMAN_ADDR_TOKENS.has(role) ||
      HUMAN_ADDR_TOKENS.has(roleId) ||
      HUMAN_ADDR_TOKENS.has(sessionId.toLowerCase())
    );
  }
  if (token === "coordinator") {
    return role === "coordinator" || roleId === "coordinator" || roleId.startsWith("coordinator.") || actor === "coordinator";
  }
  if (token === "qa") {
    return role === "qa" || roleId === "qa" || roleId.startsWith("qa.") || actor === "qa" || actor.startsWith("qa.");
  }
  if (token.startsWith("qa.")) {
    return roleId === token || actor === token || (role === "qa" && !roleId && actor === token);
  }
  if (token === "worker") {
    return role === "worker" || roleId === "worker" || roleId.startsWith("worker.") || actor === "worker";
  }
  if (token.startsWith("worker.")) {
    return roleId === token || role === token || actor === token;
  }
  if (TICKET_ADDR_RE.test(token)) {
    return ticketId === token || actor === token || sessionId.toLowerCase() === token;
  }
  return Boolean((actor && actor === token) || (roleId && roleId === token) || (role && role === token));
}

/** Wrap collected tool-result contexts into DSH Session Format v4 messages (synthetic, never human). */
export function wrapToolResultContexts(extras: string[]): { additionalContexts: unknown[] } {
  const cleaned = (Array.isArray(extras) ? extras : [])
    .filter((text): text is string => typeof text === "string" && text.trim().length > 0)
    .map((text) => text.trim());
  if (!cleaned.length) return { additionalContexts: [] };
  return {
    additionalContexts: cleaned.map((text) => ({
      id: randomUUID(),
      role: "user",
      source: { ...SYNC_PULSE_SOURCE },
      content: [{ type: "text", text }],
    })),
  };
}

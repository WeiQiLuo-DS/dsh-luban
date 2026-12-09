import type { LiveActivityEntry, SessionLiveActivity } from "./contracts.ts";

export interface ToolStartInput {
  sessionId: string;
  roleId?: string;
  ticketId?: string;
  toolName: string;
  summary?: string;
  at?: string;
}

export interface ToolEndInput {
  sessionId: string;
  roleId?: string;
  ticketId?: string;
  toolName: string;
  summary?: string;
  ok?: boolean;
  at?: string;
}

export interface TurnEventInput {
  sessionId: string;
  roleId?: string;
  ticketId?: string;
  turnState: "running" | "idle" | "idle_unsubmitted";
  at?: string;
}

export interface SessionBindingLike {
  roleId?: string;
  status?: string;
  activeTicketId?: string;
  boundAt?: string;
}

function cleanStr(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function cloneActivity(entry: SessionLiveActivity): SessionLiveActivity {
  return {
    sessionId: entry.sessionId,
    ...(entry.roleId ? { roleId: entry.roleId } : {}),
    ...(entry.ticketId ? { ticketId: entry.ticketId } : {}),
    ...(entry.activeTool ? { activeTool: { ...entry.activeTool } } : {}),
    ...(entry.lastTool ? { lastTool: { ...entry.lastTool } } : {}),
    turnState: entry.turnState,
    updatedAt: entry.updatedAt,
  };
}

function fallbackToolsFromFeed(feed: LiveActivityEntry[] | undefined): {
  activeTool?: SessionLiveActivity["activeTool"];
  lastTool?: SessionLiveActivity["lastTool"];
} {
  if (!Array.isArray(feed) || feed.length === 0) return {};
  let activeTool: SessionLiveActivity["activeTool"];
  let lastTool: SessionLiveActivity["lastTool"];
  for (const item of feed) {
    if (!item || typeof item !== "object" || !cleanStr(item.tool)) continue;
    const at = cleanStr(item.at) || new Date().toISOString();
    const summary = cleanStr(item.summary);
    if (item.phase === "start") {
      activeTool = { name: item.tool, summary: summary || item.tool, startedAt: at };
    } else if (item.phase === "end") {
      activeTool = undefined;
      lastTool = {
        name: item.tool,
        ...(summary ? { summary } : {}),
        finishedAt: at,
        ok: !summary.startsWith("失败"),
      };
    }
  }
  return { ...(activeTool ? { activeTool } : {}), ...(lastTool ? { lastTool } : {}) };
}

/** Tracks live per-session tool execution and projects `idle_unsubmitted` status. */
export class SessionActivityTracker {
  private readonly entries = new Map<string, SessionLiveActivity>();

  get(sessionId: string): SessionLiveActivity | undefined {
    const sid = cleanStr(sessionId);
    const existing = sid ? this.entries.get(sid) : undefined;
    return existing ? cloneActivity(existing) : undefined;
  }

  hasActiveTool(sessionId: string): boolean {
    const sid = cleanStr(sessionId);
    return Boolean(sid && this.entries.get(sid)?.activeTool);
  }

  onToolStart(input: ToolStartInput): SessionLiveActivity | null {
    const sessionId = cleanStr(input.sessionId);
    const toolName = cleanStr(input.toolName);
    if (!sessionId || !toolName) return null;
    const now = cleanStr(input.at) || new Date().toISOString();
    const prev = this.entries.get(sessionId);
    const roleId = cleanStr(input.roleId) || prev?.roleId;
    const ticketId = cleanStr(input.ticketId) || prev?.ticketId;
    const next: SessionLiveActivity = {
      sessionId,
      ...(roleId ? { roleId } : {}),
      ...(ticketId ? { ticketId } : {}),
      activeTool: { name: toolName, summary: cleanStr(input.summary) || toolName, startedAt: now },
      ...(prev?.lastTool ? { lastTool: { ...prev.lastTool } } : {}),
      turnState: "running",
      updatedAt: now,
    };
    this.entries.set(sessionId, next);
    return cloneActivity(next);
  }

  onToolEnd(input: ToolEndInput): SessionLiveActivity | null {
    const sessionId = cleanStr(input.sessionId);
    const toolName = cleanStr(input.toolName);
    if (!sessionId || !toolName) return null;
    const now = cleanStr(input.at) || new Date().toISOString();
    const prev = this.entries.get(sessionId);
    const roleId = cleanStr(input.roleId) || prev?.roleId;
    const ticketId = cleanStr(input.ticketId) || prev?.ticketId;
    const summary = cleanStr(input.summary);
    const next: SessionLiveActivity = {
      sessionId,
      ...(roleId ? { roleId } : {}),
      ...(ticketId ? { ticketId } : {}),
      lastTool: {
        name: toolName,
        ...(summary ? { summary } : {}),
        finishedAt: now,
        ok: input.ok !== false,
      },
      turnState: prev?.turnState === "idle" || prev?.turnState === "idle_unsubmitted" ? prev.turnState : "running",
      updatedAt: now,
    };
    this.entries.set(sessionId, next);
    return cloneActivity(next);
  }

  onTurnEvent(input: TurnEventInput): SessionLiveActivity | null {
    const sessionId = cleanStr(input.sessionId);
    if (!sessionId) return null;
    const now = cleanStr(input.at) || new Date().toISOString();
    const prev = this.entries.get(sessionId);
    const roleId = cleanStr(input.roleId) || prev?.roleId;
    const ticketId = cleanStr(input.ticketId) || prev?.ticketId;
    const keepActive = input.turnState === "running" ? prev?.activeTool : undefined;
    const next: SessionLiveActivity = {
      sessionId,
      ...(roleId ? { roleId } : {}),
      ...(ticketId ? { ticketId } : {}),
      ...(keepActive ? { activeTool: { ...keepActive } } : {}),
      ...(prev?.lastTool ? { lastTool: { ...prev.lastTool } } : {}),
      turnState: input.turnState,
      updatedAt: now,
    };
    this.entries.set(sessionId, next);
    return cloneActivity(next);
  }

  snapshot(
    sessions: Record<string, SessionBindingLike> = {},
    inProgressTickets: ReadonlySet<string> = new Set(),
    openQuestions: ReadonlySet<string> = new Set(),
    getSessionFeed?: (sessionId: string) => LiveActivityEntry[],
    getHostSessionTurnState?: (sessionId: string) => "running" | "idle" | "unknown",
  ): Record<string, SessionLiveActivity> {
    const out: Record<string, SessionLiveActivity> = {};
    const sids = new Set<string>([...this.entries.keys(), ...Object.keys(sessions ?? {})]);
    for (const sid of sids) {
      if (!cleanStr(sid)) continue;
      const existing = this.entries.get(sid);
      const binding = sessions?.[sid];
      const roleId = existing?.roleId ?? cleanStr(binding?.roleId);
      const bindingTicket = cleanStr(binding?.activeTicketId);
      const ticketId =
        bindingTicket || (binding && binding.status === "idle" ? "" : cleanStr(existing?.ticketId));
      const fallback = !existing?.activeTool && !existing?.lastTool && getSessionFeed
        ? fallbackToolsFromFeed(getSessionFeed(sid))
        : {};
      const activeTool = existing?.activeTool ? { ...existing.activeTool } : fallback.activeTool;
      const lastTool = existing?.lastTool ? { ...existing.lastTool } : fallback.lastTool;
      const hostState = getHostSessionTurnState?.(sid) ?? "unknown";

      let turnState: SessionLiveActivity["turnState"];
      if (activeTool || hostState === "running") {
        turnState = "running";
      } else {
        const isIdle =
          hostState === "idle" ||
          binding?.status === "idle" ||
          existing?.turnState === "idle" ||
          existing?.turnState === "idle_unsubmitted" ||
          (!binding && !existing?.turnState);
        if (isIdle && ticketId && inProgressTickets.has(ticketId) && !openQuestions.has(ticketId)) {
          turnState = "idle_unsubmitted";
        } else {
          turnState = isIdle ? "idle" : "running";
        }
      }

      const updatedAt =
        existing?.updatedAt ??
        activeTool?.startedAt ??
        lastTool?.finishedAt ??
        cleanStr(binding?.boundAt) ??
        new Date().toISOString();

      out[sid] = {
        sessionId: sid,
        ...(roleId ? { roleId } : {}),
        ...(ticketId ? { ticketId } : {}),
        ...(activeTool ? { activeTool } : {}),
        ...(lastTool ? { lastTool } : {}),
        turnState,
        updatedAt,
      };
    }
    return out;
  }
}
